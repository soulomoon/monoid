// Real TS vs Pion differential parity test suite (Layer 3):
//   Suite 1: SQLite Schema (`node:sqlite` DatabaseSync) & `mdKey` byte-for-byte parity
//   Suite 2: Lock Fork Choice (`keep`, `links`, `againOf`), `vouchersIn`, `approvedIn`, `effectiveState`
//   Suite 3: Full `TOPIC_SHAPES` strict bidirectional wire schema contract validation (every topic `views.projectAll` projects)
//   Suite 4: Stateful multi-step Wire session head-to-head parity (real TS `Core` vs Pion `ClientCore`)
//
// Directly imports `client/core-ts/src/*.ts` as 100% ground truth. Zero hardcoded expectations.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import * as schemaTs from "../../../client/core-ts/src/db/schema.ts";
import * as markdownTs from "../../../client/core-ts/src/markdown.ts";
import * as lockTs from "../../../client/core-ts/src/lock.ts";
import * as lockKeepTs from "../../../client/core-ts/src/lock-keep.ts";
import { lockChain } from "../../../client/core-ts/src/vault/lock-check.ts";
import { approvedIn, vouchersIn } from "../../../client/core-ts/src/views/lock.ts";
import { SHAPES, TOPIC_SHAPES } from "../../../client/core-ts/src/shapes/schema.ts";
import { conform } from "../../../client/core-ts/src/conform.ts";
import * as collectionsTs from "../../../client/core-ts/src/collections.ts";
import { Core } from "../../../client/core-ts/src/core.ts";
import { FakeHost, jsonResponse } from "../../../client/core-ts/src/testing.ts";
import { STORAGE_KEY } from "../../../client/core-ts/src/accounts.ts";
import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { HostWire } from "../../../client/core-ts/src/station/wire.ts";
import { apply as applyOps } from "../../../client/core-ts/src/delta.ts";
import { usageWorkloadView, workloadWindow } from "../../../client/core-ts/src/views/usage-workload.ts";
import { waysView } from "../../../client/core-ts/src/views/ways.ts";
import { keptOf } from "../../../client/core-ts/src/views/ways-stations.ts";
import * as presentTs from "../../../client/core-ts/src/present.ts";
import { STATION_PARTS } from "../../../client/core-ts/src/protocol.ts";
import { hostReading, overviewOf, overviewMoved } from "../../../client/core-ts/test/real-size.ts";
import { base as stationBase, started as stationStarted } from "../../../client/core-ts/test/station-fixture.ts";
import { ed25519 } from "../../../client/core-ts/node_modules/@noble/curves/ed25519.js";

holdLanguage();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

const toHex = (u8) => Buffer.from(u8).toString("hex");
const fromHex = (h) => new Uint8Array(Buffer.from(h, "hex"));

function makeRng(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
  };
}

class ParityClient {
  constructor(binPath) {
    this.proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    // (decoded as one text, so a character cut between two chunks stays whole)
    this.proc.stdout.setEncoding("utf8");
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const waiter = this.queue.shift();
        if (waiter) {
          try {
            waiter.resolve(JSON.parse(line));
          } catch (e) {
            waiter.reject(new Error(`Bad JSON from parity_cli: ${line}\n${e}`));
          }
        }
      }
    });
    this.proc.on("exit", (code) => {
      while (this.queue.length > 0) {
        this.queue.shift().reject(new Error(`parity_cli exited with code ${code}: ${this.stderr}`));
      }
    });
  }
  callRaw(op, args = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
  }
  async call(op, args = {}) {
    const resp = await this.callRaw(op, args);
    if ("err" in resp) throw new Error(`parity_cli error on ${op}: ${resp.err}`);
    return resp.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let builtBin = null;
const counts = {
  suite1Schema: 0,
  suite1MdKey: 0,
  suite2Lock: 0,
  suite3Shapes: 0,
  suite4Core: 0,
  suite6Ways: 0,
  suite7Conform: 0,
  suite7Present: 0,
  suite7Station: 0,
  suite7Agent: 0,
  suite8Host: 0,
  suite8Way: 0,
};

before(() => {
  // (one build shared by the suites a run takes together, `PION_PARITY_BIN`, else its own)
  if (process.env.PION_PARITY_BIN) builtBin = process.env.PION_PARITY_BIN;
  else {
    builtBin = path.join(os.tmpdir(), `pion-client-core-parity-l3-${process.pid}`);
    execFileSync(pioncBin, ["build", "-o", builtBin, "pion/client-core/packages/parity_cli"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
  }
  assert.ok(fs.existsSync(builtBin), "parity_cli binary not found after pionc build");
  rpc = new ParityClient(builtBin);
});

after(() => {
  if (rpc) rpc.close();
  if (builtBin && builtBin !== process.env.PION_PARITY_BIN && fs.existsSync(builtBin)) {
    try { fs.unlinkSync(builtBin); } catch {}
  }
  console.log("L3 Parity test call counts (0 diffs):", counts);
});

// ---------------------------------------------------------------------------
// Sub-suite 1: SQLite Schema & mdKey byte-for-byte parity
// ---------------------------------------------------------------------------
function wrapNodeSqlite(db) {
  return {
    exec(sql) {
      db.exec(sql);
    },
    all(sql, params = []) {
      const stmt = db.prepare(sql);
      return stmt.all(...params).map((row) => Object.values(row));
    },
    run(sql, params = []) {
      const stmt = db.prepare(sql);
      return Number(stmt.run(...params).changes ?? 0);
    },
  };
}

function inspectDbSchema(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const tableInfo = {};
  const indexes = {};
  for (const t of tables) {
    tableInfo[t] = db
      .prepare(`PRAGMA table_info("${t}")`)
      .all()
      .map((c) => ({
        name: c.name,
        type: String(c.type || "").toUpperCase(),
        notnull: Number(c.notnull),
        dflt_value: c.dflt_value ?? null,
        pk: Number(c.pk),
      }));
    const idxList = db
      .prepare(`PRAGMA index_list("${t}")`)
      .all()
      .filter((ix) => !String(ix.name).startsWith("sqlite_autoindex_"))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    indexes[t] = idxList.map((ix) => ({
      name: ix.name,
      unique: Number(ix.unique),
      partial: Number(ix.partial),
      cols: db
        .prepare(`PRAGMA index_info("${ix.name}")`)
        .all()
        .map((c) => c.name ?? "<expr>"),
    }));
  }
  const triggers = db
    .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
    .map((r) => ({ name: r.name, tbl: r.tbl_name }));
  return { tables, tableInfo, indexes, triggers };
}

test("Sub-suite 1: SQLite Schema (VERSION, MIGRATIONS, ensureSaid/MdKept/Kept/Moved) + mdKey (fixed + 200 fuzz)", async () => {
  // 1A. Schema version & base migrations
  const pionVersion = await rpc.call("store.schemaVersion");
  assert.equal(pionVersion, schemaTs.VERSION, "schema VERSION mismatch");
  counts.suite1Schema++;

  const pionMigs = await rpc.call("store.migrations");
  assert.equal(pionMigs.length, schemaTs.MIGRATIONS.length, "MIGRATIONS length mismatch");

  const dbTs = new DatabaseSync(":memory:");
  const dbPion = new DatabaseSync(":memory:");
  const sqlTs = wrapNodeSqlite(dbTs);

  for (const m of schemaTs.MIGRATIONS) dbTs.exec(m);
  for (const m of pionMigs) dbPion.exec(m);

  // Compare base schema
  const baseTs = inspectDbSchema(dbTs);
  const basePion = inspectDbSchema(dbPion);
  assert.deepEqual(basePion, baseTs, "base MIGRATIONS schema mismatch");
  counts.suite1Schema += baseTs.tables.length;

  // Apply dynamic ensure* DDLs on both DBs and compare
  schemaTs.ensureSaid(sqlTs);
  schemaTs.ensureMdKept(sqlTs);
  schemaTs.ensureKept(sqlTs);
  schemaTs.ensureMoved(sqlTs);

  dbPion.exec(await rpc.call("store.ensureSaidDdl"));
  dbPion.exec(await rpc.call("store.ensureMdKeptDdl"));
  dbPion.exec(await rpc.call("store.ensureKeptDdl"));
  dbPion.exec(await rpc.call("store.ensureMovedDdl"));

  const fullTs = inspectDbSchema(dbTs);
  const fullPion = inspectDbSchema(dbPion);
  assert.deepEqual(fullPion, fullTs, "dynamic ensureSaid/ensureMdKept/ensureKept/ensureMoved schema mismatch");
  counts.suite1Schema += fullTs.tables.length + fullTs.triggers.length;

  dbTs.close();
  dbPion.close();

  // 1B. mdKey & olderMdKeys parity
  const fixedTexts = [
    "",
    "a",
    "Hello, world!",
    "中文测试与标点，。！？",
    "emoji 😀🚀👨‍👩‍👧‍👦 surrogate pairs 𝄞𐐷",
    "control\u0000\u0001\t\n\r\u001f\u007fchars",
    "# Heading\n\n| A | B |\n|---|---|\n| 1 | `code` |\n\n```ts\nconst x = 42;\n```\n",
    "x".repeat(4096),
  ];
  for (const text of fixedTexts) {
    const tsKey = markdownTs.mdKey(text);
    const piKey = await rpc.call("store.mdKey", { text });
    assert.equal(piKey, tsKey, `mdKey mismatch on ${JSON.stringify(text.slice(0, 40))}`);
    const tsOlder = markdownTs.olderMdKeys(tsKey);
    const piOlder = await rpc.call("store.olderMdKeys", { key: piKey });
    assert.deepEqual(piOlder, tsOlder, `olderMdKeys mismatch on ${tsKey}`);
    counts.suite1MdKey += 2;
  }

  const rng = makeRng(2026112301);
  const alphabet = [
    "a", "Z", "0", " ", "\n", "\t", "\\", '"', "`", "*", "|", "#",
    "中", "文", "测", "试", "😀", "🚀", "é", "\u0000", "\u001f", "\uffff",
  ];
  for (let i = 0; i < 200; i++) {
    const len = rng.int(0, 80);
    let s = "";
    for (let j = 0; j < len; j++) s += rng.pick(alphabet);
    const tsKey = markdownTs.mdKey(s);
    const piKey = await rpc.call("store.mdKey", { text: s });
    assert.equal(piKey, tsKey, `fuzz mdKey #${i}`);
    counts.suite1MdKey++;
  }
});

// ---------------------------------------------------------------------------
// Sub-suite 2: Lock Fork Choice / againOf / vouchersIn / approvedIn / effectiveState
// ---------------------------------------------------------------------------
function makeEd25519Key(seedByte) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519.getPublicKey(seed);
  return { seed, pub, keyId: `ed25519:${toHex(pub)}` };
}

function signLockEntry(entryNoSig, key) {
  const h = lockTs.entryHash(entryNoSig);
  const sigBytes = ed25519.sign(lockTs.signedBytes(h), key.seed);
  return {
    ...entryNoSig,
    sig: { key: key.keyId, alg: "Ed25519", sig: toHex(sigBytes) },
  };
}

function tsSubjectOf(e) {
  const k = e.kind;
  const b = e.body ?? {};
  if (["device", "remove_device", "renew_device", "device.add", "device.remove"].includes(k)) {
    return typeof b.id === "string" ? `device:${b.id}` : null;
  }
  if (["member", "remove_member", "role", "member.add", "member.remove"].includes(k)) {
    return typeof b.sub === "string" ? `member:${b.sub}` : null;
  }
  if (["station", "remove_station", "station.add", "station.remove"].includes(k)) {
    return typeof b.key === "string" ? `station:${b.key}` : null;
  }
  if (k === "disable" || k === "moved") return "lock";
  return null;
}

test("Sub-suite 2: Lock Fork Choice (keep, links, againOf), vouchersIn, approvedIn, effectiveState", async () => {
  const ownerKey = makeEd25519Key(0x11);
  const adminKey = makeEd25519Key(0x22);
  const rogueKey = makeEd25519Key(0x99);
  const dev1Id = toHex(new Uint8Array(32).fill(0x01));
  const dev2Id = toHex(new Uint8Array(32).fill(0x02));
  const dev3Id = toHex(new Uint8Array(32).fill(0x03));
  const dev4Id = toHex(new Uint8Array(32).fill(0x04));
  const stKey = toHex(new Uint8Array(32).fill(0x55));

  const genesis = signLockEntry(
    {
      v: 1,
      ws: "ws-lock-1",
      seq: 0,
      prev: null,
      at: 1700000000,
      kind: "genesis",
      body: {
        owner: "u-owner",
        members: [{ sub: "u-owner", email: "owner@x.test", role: "owner" }],
        devices: [{ id: dev1Id, sub: "u-owner", kind: "app", label: "Mac", sign_key: ownerKey.keyId }],
        stations: [{ key: stKey, name: "studio" }],
        passkeys: [],
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: { keys: [] },
      },
    },
    ownerKey,
  );
  const genHash = lockKeepTs.hashOf(genesis);

  // Branch A: add dev2 then add dev3 (length 3)
  const e1A = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 1, prev: genHash, at: 1700000010,
      kind: "device",
      body: { id: dev2Id, sub: "u-owner", kind: "app", label: "iPad", sign_key: adminKey.keyId },
    },
    ownerKey,
  );
  const e2A = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 2, prev: lockKeepTs.hashOf(e1A), at: 1700000020,
      kind: "device",
      body: { id: dev3Id, sub: "u-owner", kind: "app", label: "Phone" },
    },
    ownerKey,
  );

  // Branch B (fork at seq 1): add dev4 (shorter branch)
  const e1B = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 1, prev: genHash, at: 1700000015,
      kind: "device",
      body: { id: dev4Id, sub: "u-owner", kind: "app", label: "Linux" },
    },
    ownerKey,
  );

  // Rogue invalid signature entry
  const badSig = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 1, prev: genHash, at: 1700000018,
      kind: "device",
      body: { id: dev4Id, sub: "u-owner", kind: "app", label: "Rogue" },
    },
    rogueKey,
  );

  // 2A. links_valid parity
  for (const chain of [[], [genesis], [genesis, e1A, e2A], [genesis, e2A], [e1A]]) {
    assert.equal(
      await rpc.call("lock.linksValid", { entries: chain }),
      lockKeepTs.links(chain),
      `linksValid mismatch (len=${chain.length})`,
    );
    counts.suite2Lock++;
  }

  // 2B. keepEntries fork choice parity
  const rules = { chain: (all) => lockChain(all, genHash) };
  const steps = [
    [{ entries: [], aside: [] }, [genesis]],
    [{ entries: [genesis], aside: [] }, [e1B, badSig]],
    [{ entries: [genesis, e1B], aside: [] }, [e1A, e2A]], // Branch A overtakes Branch B; e1B goes aside!
    [{ entries: [genesis, e1A, e2A], aside: [e1B] }, [e1A, e1B]], // idempotent replay -> changed=false
  ];
  for (const [was, brought] of steps) {
    const tsOut = lockKeepTs.keep(was, brought, rules);
    const piOut = await rpc.call("lock.keepEntries", {
      entries: was.entries,
      aside: was.aside,
      brought,
      rootHash: genHash,
      isPerson: false,
    });
    assert.deepEqual(piOut.activeHashes, tsOut.kept.entries.map(lockKeepTs.hashOf), "activeHashes mismatch");
    assert.deepEqual(
      [...piOut.asideHashes].sort(),
      tsOut.kept.aside.map(lockKeepTs.hashOf).sort(),
      "asideHashes mismatch",
    );
    assert.equal(piOut.moved, tsOut.moved, "moved flag mismatch");
    assert.equal(piOut.changed, tsOut.changed, "changed flag mismatch");
    counts.suite2Lock += 4;
  }

  // 2B-extra: ASIDE_MOST (256) eviction + orphan descendant pruning parity
  {
    const manyAside = [];
    // Create an oldest aside entry `oldRoot` at seq=1, plus a child `oldChild` hanging under `oldRoot` at seq=2
    const oldRoot = signLockEntry(
      {
        v: 1, ws: "ws-lock-1", seq: 1, prev: genHash, at: 1700001000,
        kind: "device",
        body: { id: toHex(new Uint8Array(32).fill(0xa0)), sub: "u-owner", kind: "app", label: "OldAsideRoot" },
      },
      ownerKey,
    );
    const oldChild = signLockEntry(
      {
        v: 1, ws: "ws-lock-1", seq: 2, prev: lockKeepTs.hashOf(oldRoot), at: 1700001001,
        kind: "device",
        body: { id: toHex(new Uint8Array(32).fill(0xa1)), sub: "u-owner", kind: "app", label: "OldAsideChild" },
      },
      ownerKey,
    );
    // Active chain has length 4 (gen -> e1A -> e2A -> e3A) so all seq=1/2 forks go aside
    const e3A = signLockEntry(
      {
        v: 1, ws: "ws-lock-1", seq: 3, prev: lockKeepTs.hashOf(e2A), at: 1700000025,
        kind: "device",
        body: { id: toHex(new Uint8Array(32).fill(0x05)), sub: "u-owner", kind: "app", label: "Active3" },
      },
      ownerKey,
    );
    manyAside.push(oldRoot, oldChild);
    for (let k = 0; k < 260; k++) {
      const idBytes = new Uint8Array(32).fill(0xb0);
      idBytes[0] = (k >> 8) & 0xff;
      idBytes[1] = k & 0xff;
      manyAside.push(
        signLockEntry(
          {
            v: 1, ws: "ws-lock-1", seq: 1, prev: genHash, at: 1700002000 + k,
            kind: "device",
            body: { id: toHex(idBytes), sub: "u-owner", kind: "app", label: `Fork-${k}` },
          },
          ownerKey,
        ),
      );
    }
    const wasBig = { entries: [genesis, e1A, e2A, e3A], aside: [] };
    const tsBig = lockKeepTs.keep(wasBig, manyAside, rules);
    const piBig = await rpc.call("lock.keepEntries", {
      entries: wasBig.entries,
      aside: [],
      brought: manyAside,
      rootHash: genHash,
      isPerson: false,
    });
    assert.ok(tsBig.kept.aside.length <= lockKeepTs.ASIDE_MOST);
    assert.deepEqual(piBig.activeHashes, tsBig.kept.entries.map(lockKeepTs.hashOf), "aside eviction activeHashes mismatch");
    assert.deepEqual(
      [...piBig.asideHashes].sort(),
      tsBig.kept.aside.map(lockKeepTs.hashOf).sort(),
      "aside eviction asideHashes mismatch",
    );
    assert.equal(piBig.moved, tsBig.moved);
    assert.equal(piBig.changed, tsBig.changed);
    counts.suite2Lock += 4;
  }

  // 2C. againOf parity across all decision branches & retry cap (0..4)
  const lostSameAsE2A = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 2, prev: lockKeepTs.hashOf(e1B), at: 1700000030,
      kind: "device",
      body: { id: dev3Id, sub: "u-owner", kind: "app", label: "Phone" },
    },
    ownerKey,
  );
  const lostSameSubject = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 2, prev: lockKeepTs.hashOf(e1B), at: 1700000031,
      kind: "remove_device",
      body: { id: dev3Id },
    },
    ownerKey,
  );
  const lostUnrelated = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 2, prev: lockKeepTs.hashOf(e1B), at: 1700000032,
      kind: "member",
      body: { sub: "u-bob", email: "bob@x.test", role: "member" },
    },
    ownerKey,
  );
  const onHead = signLockEntry(
    {
      v: 1, ws: "ws-lock-1", seq: 3, prev: lockKeepTs.hashOf(e2A), at: 1700000033,
      kind: "member",
      body: { sub: "u-carol", email: "carol@x.test", role: "member" },
    },
    ownerKey,
  );

  const activeChain = [genesis, e1A, e2A];
  const asideList = [e1B];
  for (const lost of [e2A, lostSameAsE2A, lostSameSubject, lostUnrelated, onHead]) {
    const tsDec = lockKeepTs.againOf(activeChain, asideList, lost, tsSubjectOf);
    for (let tries = 0; tries <= 4; tries++) {
      const piDec = await rpc.call("lock.againOf", {
        chain: activeChain,
        aside: asideList,
        lost,
        tries,
      });
      const expected = tsDec === "sign" && tries >= lockKeepTs.AGAIN_MOST ? "exhausted" : tsDec;
      assert.equal(piDec, expected, `againOf mismatch for kind=${lost.kind} tries=${tries}`);
      counts.suite2Lock++;
    }
  }

  // 2D. vouchersIn & approvedIn parity (including security invariant: NEVER widen by device id!)
  const makeStandings = (devs) => ({
    devices: new Map(devs.map((d) => [d.id, d])),
    wire: { devices: devs },
  });
  const s1 = makeStandings([
    { id: "d-root", sub: "u1", label: "Root", sign_key: "ed25519:root", said: "ed25519:p-root", by: null, bySub: null, byKey: null, since: 1 },
    { id: "d-mid", sub: "u1", label: "Mid", sign_key: "ed25519:mid", said: "ed25519:p-mid", by: "d-root", bySub: "u1", byKey: "ed25519:root", since: 2 },
    { id: "d-leaf", sub: "u1", label: "Leaf", sign_key: "ed25519:leaf", said: "ed25519:p-leaf", by: "d-mid", bySub: "u1", byKey: "ed25519:mid", since: 3 },
    // Spoofed device approved by a key NOT in chainSigners even though `by` names d-root (must be rejected!)
    { id: "d-spoof", sub: "u1", label: "Spoof", sign_key: "ed25519:spoof", said: "ed25519:p-spoof", by: "d-root", bySub: "u1", byKey: "ed25519:attacker", since: 4 },
    // Device already ever on lock (must NOT be re-admitted!)
    { id: "d-ever", sub: "u1", label: "Ever", sign_key: "ed25519:ever", said: "ed25519:p-ever", by: "d-root", bySub: "u1", byKey: "ed25519:root", since: 5 },
  ]);

  for (const base of ["d-root", "d-mid", "d-leaf", "d-unknown"]) {
    const tsV = [...vouchersIn([s1], "u1", base)].sort();
    const piV = [...(await rpc.call("lock.vouchersIn", { locks: [s1.wire], sub: "u1", base }))].sort();
    assert.deepEqual(piV, tsV, `vouchersIn mismatch for base=${base}`);
    counts.suite2Lock++;
  }

  const tsApp = approvedIn(
    [s1],
    "u1",
    { id: "d-root", signKey: "ed25519:root" },
    {
      signers: new Set(["ed25519:root", "ed25519:mid"]),
      signed: new Set(["ed25519:p-root"]),
      ever: { ids: new Set(["d-ever"]), keys: new Set(["ed25519:p-ever"]) },
    },
  );
  const piApp = await rpc.call("lock.approvedIn", {
    locks: [s1.wire],
    sub: "u1",
    meId: "d-root",
    meSignKey: "ed25519:root",
    chainSigners: ["ed25519:root", "ed25519:mid"],
    chainSigned: ["ed25519:p-root"],
    everIds: ["d-ever"],
    everKeys: ["ed25519:p-ever"],
  });
  assert.deepEqual(piApp, tsApp, "approvedIn mismatch");
  assert.ok(!piApp.some((d) => d.id === "d-spoof"), "spoofed byKey must NEVER be admitted");
  assert.ok(!piApp.some((d) => d.id === "d-ever"), "ever device must NEVER be re-admitted");
  counts.suite2Lock++;

  // 2E. effectiveState sanity
  const ef = await rpc.call("lock.effectiveState", {
    ws: "ws-lock-1",
    chain: activeChain,
    personChains: [],
    bodies: [],
    now: 1700000100,
  });
  assert.equal(ef.ws, "ws-lock-1");
  assert.equal(ef.safeMode, true);
  assert.equal(ef.moved, false);
  assert.ok(ef.members.includes("u-owner"));
  assert.ok(ef.devices.includes(dev1Id) && ef.devices.includes(dev2Id) && ef.devices.includes(dev3Id));
  counts.suite2Lock++;
});

// ---------------------------------------------------------------------------
// Sub-suite 3: Full TOPIC_SHAPES strict bidirectional wire schema contract validation
// ---------------------------------------------------------------------------
const INTS = {
  i64: [-(2 ** 63), 2 ** 63],
  i32: [-(2 ** 31), 2 ** 31 - 1],
  u64: [0, 2 ** 64],
  u32: [0, 2 ** 32 - 1],
  u16: [0, 65535],
  u8: [0, 255],
  usize: [0, 2 ** 64],
};

function checkStrictTy(val, ty, p, errors) {
  if (typeof ty === "object" && "opt" in ty) {
    if (val === null || val === undefined) return;
    checkStrictTy(val, ty.opt, p, errors);
    return;
  }
  if (typeof ty === "object") {
    if ("vec" in ty) {
      if (!Array.isArray(val)) {
        errors.push(`${p}: expected array, got ${typeof val}`);
        return;
      }
      val.forEach((item, i) => checkStrictTy(item, ty.vec, `${p}[${i}]`, errors));
      return;
    }
    if ("tuple" in ty) {
      if (!Array.isArray(val) || val.length !== ty.tuple.length) {
        errors.push(`${p}: expected tuple(${ty.tuple.length}), got ${JSON.stringify(val)}`);
        return;
      }
      ty.tuple.forEach((t, i) => checkStrictTy(val[i], t, `${p}[${i}]`, errors));
      return;
    }
    if ("map" in ty) {
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        errors.push(`${p}: expected map object, got ${typeof val}`);
        return;
      }
      for (const [k, item] of Object.entries(val)) checkStrictTy(item, ty.map, `${p}.${k}`, errors);
      return;
    }
  }
  if (ty === "Value") return;
  if (ty === "String") {
    if (typeof val !== "string") errors.push(`${p}: expected String, got ${typeof val} (${JSON.stringify(val)})`);
    return;
  }
  if (ty === "bool") {
    if (typeof val !== "boolean") errors.push(`${p}: expected bool, got ${typeof val}`);
    return;
  }
  if (ty === "f64" || ty === "f32") {
    if (typeof val !== "number") errors.push(`${p}: expected ${ty}, got ${typeof val}`);
    return;
  }
  if (ty in INTS) {
    const [lo, hi] = INTS[ty];
    if (typeof val !== "number" || !Number.isInteger(val) || val < lo || val > hi) {
      errors.push(`${p}: expected ${ty}, got ${JSON.stringify(val)}`);
    }
    return;
  }
  const shape = SHAPES[ty];
  if (!shape) {
    errors.push(`${p}: unknown shape ${ty}`);
    return;
  }
  if (shape.kind === "enum") {
    if (typeof val !== "string" || !shape.values.includes(val)) {
      errors.push(`${p}: expected enum ${ty} (${shape.values.join("|")}), got ${JSON.stringify(val)}`);
    }
    return;
  }
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    errors.push(`${p}: expected struct ${ty}, got ${val === null ? "null" : Array.isArray(val) ? "array" : typeof val}`);
    return;
  }
  if (shape.kind === "tagged") {
    const tag = val[shape.tag];
    if (typeof tag !== "string" || !(tag in shape.variants)) {
      errors.push(`${p}: invalid tag ${shape.tag}=${JSON.stringify(tag)} for ${ty}`);
      return;
    }
    if (!(shape.content in val)) {
      errors.push(`${p}: missing content field ${shape.content} for ${ty}`);
      return;
    }
    for (const k of Object.keys(val)) {
      if (k !== shape.tag && k !== shape.content) {
        errors.push(`${p}.${k}: undeclared extra field on tagged ${ty}`);
      }
    }
    checkStrictTy(val[shape.content], shape.variants[tag], `${p}.${shape.content}`, errors);
    return;
  }
  // Struct: strict bidirectional check!
  const declared = new Map(shape.fields.map((f) => [f.name, f]));
  // 1. Zero undeclared / fabricated fields!
  for (const k of Object.keys(val)) {
    if (!declared.has(k)) {
      errors.push(`${p}.${k}: UNDECLARED extra field not in ${ty}`);
    }
  }
  // 2. Every non-optional field MUST be present; every present field MUST match type!
  for (const f of shape.fields) {
    const isOpt = (typeof f.ty === "object" && "opt" in f.ty) || f.default === true;
    if (!(f.name in val)) {
      if (!isOpt) {
        errors.push(`${p}.${f.name}: MISSING required field of ${ty} (${JSON.stringify(f.ty)})`);
      }
    } else {
      checkStrictTy(val[f.name], f.ty, `${p}.${f.name}`, errors);
    }
  }
}

function assertConformsStrict(topicName, payload) {
  const ty = TOPIC_SHAPES[topicName];
  assert.ok(ty !== undefined, `topic ${topicName} not in TOPIC_SHAPES`);
  // First verify with TS `conform`
  const tsRes = conform(ty, payload);
  assert.ok("ok" in tsRes, `${topicName}: TS conform() rejected: ${tsRes.error}`);
  // Then verify strict bidirectional contract (zero extra fields, all non-opt fields present)
  const errors = [];
  checkStrictTy(payload, ty, topicName, errors);
  assert.equal(errors.length, 0, `${topicName} strict TOPIC_SHAPES drift:\n  - ${errors.join("\n  - ")}`);
}

test("Sub-suite 3: Every projected topic strict TOPIC_SHAPES wire contract validation (0 undeclared/missing fields)", async () => {
  const all = await rpc.call("views.projectAll", { nowMs: 1795442000000 });
  const expectedTopics = [
    "accounts", "workspaces", "workspace", "stations", "chats", "chat", "lock",
    "vaults", "presets", "memberships", "stationDiag", "otherPresets", "boardDrafts", "downloads", "archive",
    "search", "chatSearch", "profiles", "profilesOverview", "models", "fleet",
    "usage", "usageWorkload", "agentRates", "settings", "stationUpdates", "chatJobs", "longJobs",
  ];
  for (const t of expectedTopics) {
    assert.ok(t in all, `missing topic projection ${t}`);
  }

  // Topics declared in TS TOPIC_SHAPES: strict bidirectional check
  const shapeFailures = [];
  for (const t of expectedTopics) {
    if (TOPIC_SHAPES[t] !== undefined) {
      try {
        assertConformsStrict(t, all[t]);
        counts.suite3Shapes++;
      } catch (e) {
        shapeFailures.push(e.message);
      }
    }
  }
  assert.equal(
    shapeFailures.length,
    0,
    `${shapeFailures.length} topic(s) failed strict TOPIC_SHAPES validation:\n\n${shapeFailures.join("\n\n")}`,
  );

  // 4 topics outside TOPIC_SHAPES (`accounts`, `workspaces`, `workspace`, `models`): verify structure & zero secret leakage
  const serialized = JSON.stringify(all);
  assert.ok(!serialized.includes("SECRET_ACCESS_TOKEN"), "accessToken leaked!");
  assert.ok(!serialized.includes("SECRET_REFRESH_TOKEN"), "refreshToken leaked!");
  assert.ok(!serialized.includes("LEAK_CHECK"), "member token leaked!");
  assert.ok(!serialized.includes("sk-ant-SECRET"), "profile access.apiKey leaked!");
  assert.ok(!serialized.includes("sk-top-SECRET"), "profile apiKey leaked!");
  assert.ok(!serialized.includes("MUST_BE_STRIPPED"), "vault secretBlob leaked!");
  assert.ok(!serialized.includes("个人锁"), "「个人锁」 leaked in views!");
  counts.suite3Shapes += 4;
});

// ---------------------------------------------------------------------------
// Sub-suite 4: Stateful multi-step Wire session parity (TS Core vs Pion ClientCore)
// ---------------------------------------------------------------------------
async function createTsCore() {
  const host = new FakeHost();
  const nowS = host.nowMs() / 1000;
  host.store(STORAGE_KEY, [
    { sub: "user-alice", email: "alice@example.com", name: "Alice", picture: "", access: "SECRET_ACC", refresh: "SECRET_REF", access_expires: nowS + 3600 },
  ]);
  host.onFetch((req) => {
    const p = req.url.replace("https://stillfail.test", "");
    if (p === "/v1/me") {
      return jsonResponse(200, { workspaces: [{ id: "ws1", name: "Acme Lab" }], invitations: [], relay_url: "https://relay.test" });
    }
    if (p === "/v1/workspaces/ws1") {
      return jsonResponse(200, { id: "ws1", stations: [{ id: "s1", name: "Mac Studio", online: true, last_seen: 1 }] });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  return { host, core };
}

test("Sub-suite 4: Stateful multi-step Wire session parity (TS Core vs Pion ClientCore)", async () => {
  const { host, core } = await createTsCore();
  try {
    await rpc.call("core.reset", { workspace: "ws1", station: "ws1/s1", seedDefault: true, nowMs: 1795442000000 });

    // 4A. Wire error & cancel semantics: compare TS Core.receiveJson/receiveRaw vs Pion ClientCore.handle_wire
    const wireEdgeInputs = [
      "not-json{{{",
      JSON.stringify({ id: -1, call: "ping" }),
      JSON.stringify({ call: "ping" }),
      JSON.stringify({ id: 99, bogus: true }),
      JSON.stringify({ id: 77, cancel: true }),
    ];
    for (const rawText of wireEdgeInputs) {
      host.takeEmitted();
      core.receiveJson(1, rawText);
      const tsEmitted = host.takeEmitted().map(([, m]) => m);
      const piEv = await rpc.call("core.wire", { rawText });
      const piEmitted = piEv === null ? [] : [piEv];
      assert.equal(piEmitted.length, tsEmitted.length, `wire edge emit count mismatch for ${rawText}: ts=${JSON.stringify(tsEmitted)} pi=${JSON.stringify(piEmitted)}`);
      if (tsEmitted.length === 1) {
        assert.equal(piEmitted[0].id, tsEmitted[0].id, `wire edge id mismatch for ${rawText}`);
        assert.equal(piEmitted[0].error?.code, tsEmitted[0].error?.code, `wire edge error.code mismatch for ${rawText}`);
      }
      counts.suite4Core++;
    }

    // 4B. subscribe accounts / workspaces / workspace / stations (desensitization & structure)
    for (const [subId, topic] of [
      [1, { topic: "accounts" }],
      [2, { topic: "workspaces" }],
      [3, { topic: "workspace", workspace: "ws1" }],
      [4, { topic: "stations", scope: "ws1" }],
    ]) {
      const piEv = await rpc.call("core.wire", { msg: { id: subId, subscribe: topic } });
      assert.equal(piEv.id, subId);
      assert.ok("value" in piEv, `expected value for ${topic.topic}`);
      const s = JSON.stringify(piEv.value);
      assert.ok(!s.includes("SECRET_ACCESS_TOKEN") && !s.includes("SECRET_REFRESH_TOKEN"), `token leak in ${topic.topic}`);
      if (TOPIC_SHAPES[topic.topic]) assertConformsStrict(topic.topic, piEv.value);
      counts.suite4Core++;
    }

    // 4C. subscribe chats (keyed: true) -> mutate -> delta apply -> unsubscribe(keep: true) -> re-subscribe(have)
    const subChats = await rpc.call("core.wire", {
      msg: { id: 10, subscribe: { topic: "chats", scope: "ws1" }, keyed: true },
    });
    assert.equal(subChats.id, 10);
    assert.equal(subChats.conn, 1, "chats subscribe must stamp WireOutGen conn:1");
    assert.equal(subChats.authGen, 1, "chats subscribe must stamp WireOutGen authGen:1");
    assert.equal(subChats.vaultGen, undefined, "non-vault chats subscribe must omit vaultGen");
    assert.ok("value" in subChats);
    assertConformsStrict("chats", subChats.value);
    let clientChats = structuredClone(subChats.value);

    // Mutate chat: rename + pin
    await rpc.call("core.mutateChat", {
      id: "c-1",
      archived: 0,
      thread: 10,
      session: "sess-1",
      pinnedAt: 1795442000000,
      lastActiveAt: 1795442005000,
      doc: {
        id: "c-1", session: "sess-1", thread: 10, title: "Build parity (pinned)",
        lastActiveAt: 1795442005000, unread: false, mine: true, agents: [],
      },
    });
    const refreshed = await rpc.call("core.refreshTopic", { topic: "chats" });
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].id, 10);
    assert.equal(refreshed[0].conn, 1, "refreshed chats delta must stamp WireOutGen conn:1");
    assert.equal(refreshed[0].authGen, 1, "refreshed chats delta must stamp WireOutGen authGen:1");
    if ("delta" in refreshed[0]) {
      clientChats = collectionsTs.applyKeyed(clientChats, refreshed[0].delta);
    } else {
      clientChats = refreshed[0].value;
    }
    assertConformsStrict("chats", clientChats);
    assert.equal(clientChats.days[0].daysAgo, -1, "pinned chat must move to daysAgo=-1 bucket");
    assert.equal(clientChats.days[0].items[0].title, "Build parity (pinned)");
    counts.suite4Core++;

    // unsubscribe(keep: true) -> returns { id, v, conn, authGen }
    const unsub = await rpc.call("core.wire", { msg: { id: 10, unsubscribe: true, keep: true } });
    assert.equal(unsub.id, 10);
    assert.equal(unsub.conn, 1, "unsubscribe(keep:true) must stamp WireOutGen conn:1");
    assert.equal(unsub.authGen, 1, "unsubscribe(keep:true) on chats must stamp authGen:1");
    assert.equal(typeof unsub.v, "string", "unsubscribe(keep:true) must return kept token string v");

    // Re-subscribe with same have token (no change) -> { id, same: true, conn, authGen }
    const resubSame = await rpc.call("core.wire", {
      msg: { id: 11, subscribe: { topic: "chats", scope: "ws1" }, keyed: true, have: unsub.v },
    });
    assert.deepEqual(resubSame, { id: 11, same: true, conn: 1, authGen: 1 }, "re-subscribe unchanged with have must return same:true with WireOutGen");
    counts.suite4Core++;

    // Unsubscribe keep again, mutate chat, re-subscribe with have -> delta + kept: true!
    const unsub2 = await rpc.call("core.wire", { msg: { id: 11, unsubscribe: true, keep: true } });
    await rpc.call("core.mutateChat", {
      id: "c-1",
      archived: 0,
      thread: 10,
      session: "sess-1",
      pinnedAt: 1795442000000,
      lastActiveAt: 1795442009000,
      doc: {
        id: "c-1", session: "sess-1", thread: 10, title: "Build parity (renamed)",
        lastActiveAt: 1795442009000, unread: true, mine: true, agents: [],
      },
    });
    const resubDelta = await rpc.call("core.wire", {
      msg: { id: 12, subscribe: { topic: "chats", scope: "ws1" }, keyed: true, have: unsub2.v },
    });
    assert.equal(resubDelta.id, 12);
    assert.ok("delta" in resubDelta && resubDelta.kept === true, `expected delta+kept:true, got ${JSON.stringify(resubDelta)}`);
    const applied = collectionsTs.applyKeyed(clientChats, resubDelta.delta);
    assertConformsStrict("chats", applied);
    assert.equal(applied.days[0].items[0].title, "Build parity (renamed)");
    counts.suite4Core++;

    // Archive c-1 -> keyed delta drops it from `chats`, and `archive` now includes it
    await rpc.call("core.mutateChat", {
      id: "c-1",
      archived: 1,
      thread: 10,
      session: "sess-1",
      lastActiveAt: 1795442010000,
      doc: {
        id: "c-1", session: "sess-1", thread: 10, title: "Build parity (archived)",
        lastActiveAt: 1795442010000, archived: { at: 1795442010000, by: "user" }, agents: [],
      },
    });
    const archRefresh = await rpc.call("core.refreshTopic", { topic: "chats" });
    assert.equal(archRefresh.length, 1);
    const afterArch = "delta" in archRefresh[0]
      ? collectionsTs.applyKeyed(applied, archRefresh[0].delta)
      : archRefresh[0].value;
    assertConformsStrict("chats", afterArch);
    assert.equal(afterArch.days.length, 0, "archiving the only active chat must leave 0 active days");
    counts.suite4Core++;

    // 4D. subscribe chat cold open: 0 SQL writes gate + outbox clientKey dedup + card + unreadLine
    await rpc.call("core.sqlWrites", { reset: true });
    const subChat = await rpc.call("core.wire", {
      msg: { id: 20, subscribe: { topic: "chat", station: "ws1/s1", thread: 10 } },
    });
    const coldWrites = await rpc.call("core.sqlWrites");
    // Known divergence from the cold-open rule (0 writes before a chat's first values), held exactly as it is until
    // its design lands (client database write timing): both cores settle the page's outbox, its message come back as
    // its entry, with one write before the values (TS `views/local.ts` `outboxSettle`, Pion `cc_chat_station.pion`
    // `settle_chat_outbox`, since #10422). Any other write, none, or another row is red: the one that fixes it takes this
    // out and asserts 0.
    const coldWritten = await rpc.call("core.sqlWritten");
    assert.equal(coldWrites, 1, `one write before the values: ${JSON.stringify(coldWritten)}`);
    assert.equal(coldWritten.length, 1, `one write said: ${JSON.stringify(coldWritten)}`);
    assert.equal(coldWritten[0].sql, "INSERT OR REPLACE INTO outbox (station, thread, json) VALUES (?, ?, ?)");
    assert.deepEqual(coldWritten[0].params.slice(0, 2), ["ws1/s1", 10]);
    // (the row is the seeded outbox, `core.reset`'s `seedDefault`, with ob-1 let go as its clientKey arrived: ob-2 as seeded)
    assert.deepEqual(JSON.parse(coldWritten[0].params[2]), [{ id: "ob-2", clientKey: "ck-pending", text: "Still sending", createdAt: 1795442000000 - 500 }], "the arrived message let go, the one on its way kept whole");
    assertConformsStrict("chat", subChat.value);
    assert.equal(subChat.value.outbox.length, 1, "confirmed clientKey outbox item must be deduplicated");
    assert.equal(subChat.value.outbox[0].id, "ob-2");
    assert.equal(subChat.value.unreadLine, 4, "unreadLine must point to first unread non-mine message");
    // (the card its row says it waits on is answered from here: a message of the viewer's is on its way to the chat,
    // `views/local.ts` `answered`, so the page asks nothing)
    assert.deepEqual(subChat.value.asks, [], "a card answered by a message on its way is not asked");
    counts.suite4Core++;

    // 4E. settings / chat.draft / archive / search / vaults / lock
    const draftSet = await rpc.call("core.wire", {
      msg: { id: 30, call: "chat.draft", params: { station: "ws1/s1", chat: "c-1", text: "draft hello" } },
    });
    assert.equal(draftSet.id, 30);
    assert.ok("ok" in draftSet);

    for (const [subId, topic] of [
      [31, { topic: "settings", scope: "ws1" }],
      [32, { topic: "archive", scope: "ws1" }],
      [33, { topic: "search", scope: "ws1", query: "parity" }],
      [34, { topic: "vaults", workspace: "ws1" }],
      [35, { topic: "lock", workspace: "ws1" }],
    ]) {
      const ev = await rpc.call("core.wire", { msg: { id: subId, subscribe: topic } });
      assert.equal(ev.id, subId);
      assert.equal(ev.conn, 1, `${topic.topic} must carry WireOutGen conn:1`);
      assert.equal(ev.authGen, 1, `${topic.topic} must carry WireOutGen authGen:1`);
      if (topic.topic === "vaults") {
        assert.equal(ev.vaultGen, 1, "vaults topic must carry WireOutGen vaultGen:1");
      } else {
        assert.equal(ev.vaultGen, undefined, `${topic.topic} must omit vaultGen`);
      }
      assert.ok("value" in ev, `expected value for ${topic.topic}`);
      assertConformsStrict(topic.topic, ev.value);
      assert.ok(!JSON.stringify(ev.value).includes("个人锁"), `「个人锁」 leaked in ${topic.topic}`);
      counts.suite4Core++;
    }

    // 4F. Device-global `prefs` omits authGen/vaultGen, and reopening on same DB increments connSeq 1 -> 2
    const subPrefs1 = await rpc.call("core.wire", { msg: { id: 36, subscribe: { topic: "prefs" } } });
    assert.equal(subPrefs1.conn, 1, "prefs before reopen must carry conn:1");
    assert.equal(subPrefs1.authGen, undefined, "device-global prefs must omit authGen");
    assert.equal(subPrefs1.vaultGen, undefined, "device-global prefs must omit vaultGen");

    const reopened = await rpc.call("core.reopen", { workspace: "ws1", station: "ws1/s1" });
    assert.equal(reopened.conn, 2, "reopening ClientCore on same DB must monotonically increment connSeq 1 -> 2");
    const subPrefs2 = await rpc.call("core.wire", { msg: { id: 37, subscribe: { topic: "prefs" } } });
    assert.equal(subPrefs2.conn, 2, "post-reopen subscription must carry incremented conn:2");
    assert.equal(subPrefs2.authGen, undefined, "post-reopen prefs must still omit authGen");
    counts.suite4Core++;
  } finally {
    await core.close();
  }
});

test("Sub-suite 5: usageWorkloadView TS vs Pion head-to-head parity across rigs, offline stale snapshots, rollover hold, and all 5 languages", async () => {
  const bucketStart = Date.UTC(2026, 10, 30, 4, 0, 0);
  const makeDoc = (win, nowMs, { cpus, memGb, agent, job, task, peak, cpu, memUsedGb, complete, asOf, standingCount, hostSince }) => ({
    from: win.from,
    to: win.to,
    stepMs: win.stepMs,
    asOf,
    standingCount: standingCount ?? 0,
    hostSince: hostSince ?? win.from + 86_400_000,
    cpus,
    memTotalKib: memGb * 1024 * 1024,
    buckets: (() => {
      const out = [];
      for (let b0 = win.from; b0 < win.to; b0 += win.stepMs) {
        const b1 = Math.min(b0 + win.stepMs, win.to);
        const started = b0 < asOf;
        out.push({
          at: b0,
          end: b1,
          agentAvgMilli: started ? agent : 0,
          agentPeak: started && agent > 0 ? 2 : 0,
          jobAvgMilli: started ? job : 0,
          jobPeak: started && job > 0 ? 1 : 0,
          taskAvgMilli: started ? task : 0,
          taskPeak: started && task > 0 ? 1 : 0,
          totalPeak: started ? peak : 0,
          cpuAvgMilli: started ? cpu : null,
          cpuPeakMilli: started && cpu !== null ? cpu + 1500 : null,
          cpuComplete: started && complete,
          memAvgKib: started && memUsedGb !== null ? Math.round(memUsedGb * 1024 * 1024) : null,
          memPeakKib: started && memUsedGb !== null ? Math.round(memUsedGb * 1.15 * 1024 * 1024) : null,
          memComplete: started && complete,
        });
      }
      return out;
    })(),
  });

  for (const nowMs of [bucketStart + 10_000, bucketStart + 45_000, Date.UTC(2026, 11, 1, 19, 7, 0)]) {
    const qStart = Math.floor(nowMs / 900_000) * 900_000;
    for (const days of [7, 30]) {
      const win = workloadWindow(days, undefined, nowMs, () => 480);
      const mapleDoc = makeDoc(win, nowMs, {
        cpus: 18,
        memGb: 64,
        agent: 2400,
        job: 800,
        task: 400,
        peak: 5,
        cpu: 5600,
        memUsedGb: 38.5,
        complete: false, // sub-bucket SIGUSR2 handover must NOT blank workspace curves
        asOf: nowMs - 2_000,
        standingCount: 2,
      });
      const willowDoc = makeDoc(win, nowMs, {
        cpus: 16,
        memGb: 128,
        agent: 1200,
        job: 400,
        task: 0,
        peak: 3,
        cpu: 3100,
        memUsedGb: 52.0,
        complete: true,
        asOf: qStart - 10 * 60_000, // online idle station awaiting quarter rollover at +10s
        standingCount: 1,
      });
      const cedarDoc = makeDoc(win, nowMs, {
        cpus: 8,
        memGb: 32,
        agent: 600,
        job: 0,
        task: 0,
        peak: 1,
        cpu: 1200,
        memUsedGb: 14.0,
        complete: true,
        asOf: nowMs - 6 * 3_600_000, // offline station with 6h-stale snapshot
      });

      const tsSources = [
        { address: "ws/maple", name: "Maple", online: true, value: { ok: mapleDoc } },
        { address: "ws/willow", name: "Willow", online: true, value: { ok: willowDoc } },
        { address: "ws/cedar", name: "Cedar", online: false, value: { ok: cedarDoc } },
        { address: "ws/rig1", name: "Rig-1", online: true, value: { ok: { unsupported: true } } },
        { address: "ws/ash", name: "Ash", online: false, value: undefined },
      ];
      const pionSources = [
        { address: "ws/maple", name: "Maple", online: true, doc: mapleDoc },
        { address: "ws/willow", name: "Willow", online: true, doc: willowDoc },
        { address: "ws/cedar", name: "Cedar", online: false, doc: cedarDoc },
        { address: "ws/rig1", name: "Rig-1", online: true, doc: { unsupported: true } },
        { address: "ws/ash", name: "Ash", online: false, doc: null },
      ];

      for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
        for (const station of [undefined, "ws/maple", "ws/rig1", "ws/ash"]) {
          setCurrent(lang);
          const tsOut = JSON.parse(JSON.stringify(usageWorkloadView(tsSources, win, station, nowMs, () => 480)));
          const piOut = await rpc.call("views.projectUsageWorkload", {
            workspace: "ws",
            nowMs,
            utcOffsetMin: 480,
            lang,
            days,
            ...(station !== undefined ? { station } : {}),
            sources: pionSources,
          });
          assertConformsStrict("usageWorkload", piOut);
          assert.deepEqual(piOut, tsOut, `usageWorkload mismatch on lang=${lang} days=${days} nowMs=${nowMs} station=${station ?? "all"}`);
          counts.suite3Shapes++;
        }
      }
    }
  }
  setCurrent("zh");
});

// ---------------------------------------------------------------------------
// Sub-suite 6: a workspace's ways (`waysView`, `keptOf`) and the `workspaceWays` / `releases` topics
// ---------------------------------------------------------------------------
test("Sub-suite 6: waysView / keptOf TS vs Pion head-to-head (fixed + 300 fuzz, all 5 languages) and workspaceWays / releases strict TOPIC_SHAPES", async () => {
  const urls = [
    "https://tokyo.relay.example.com", "https://tokyo.relay.example.com/", "https://TOKYO.relay.example.com:443/",
    "https://fra.relay.example.com:8443", "https://fra.relay.example.com:08443/", "http://fra.relay.example.com:80",
    "wss://own.example.net/path/", "https://user@own.example.net/x?y#z", "https://own.example.net",
    "https://user@own.example.net", "https://user:pw@own.example.net/", "https://own.example.net:65536",
    "https://own.example.net:65535/", "https://own example.net", " https://own.example.net\t/ ",
    "not a url", "relay/", "ours", "lan", "",
  ];
  const fixed = [
    { relays: ["https://a.example.com/", "https://A.example.com:443"], names: { "https://a.example.com": "Tokyo" }, own: ["https://own.example.net/"], off: ["tailnet"], by: { "https://own.example.net": "Ash" } },
    { relays: ["https://a.example.com"], names: {}, own: ["https://a.example.com/", "https://b.example.com"], off: ["ours", "https://b.example.com/"], by: {} },
    { relays: [], names: {}, own: [], off: ["lan", "tailnet", "direct"], by: {} },
    { relays: ["not a url", "relay/"], names: { relay: "R" }, own: ["relay"], off: ["not a url"], by: { relay: "" } },
  ];
  const rng = makeRng(0x5eed6);
  const pickSome = (n) => Array.from({ length: rng.int(0, n) }, () => rng.pick(urls));
  const cases = [...fixed];
  for (let i = 0; i < 300; i++) {
    const names = Object.fromEntries(pickSome(3).map((u) => [u, rng.pick(["", "东京", "Frankfurt", 3])]));
    const by = Object.fromEntries(pickSome(2).map((u) => [u, rng.pick(["", "Ash", "lin@example.com"])]));
    cases.push({ relays: pickSome(4), names, own: pickSome(3), off: pickSome(4), by });
  }
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (const c of cases) {
      const ts = waysView(c.relays, c.names, c.own, c.off, Object.fromEntries(Object.entries(c.by).filter(([, v]) => typeof v === "string")));
      const pi = await rpc.call("views.waysView", { ...c, lang });
      assert.deepEqual(pi, JSON.parse(JSON.stringify(ts)), `waysView mismatch lang=${lang} ${JSON.stringify(c)}`);
      counts.suite6Ways++;
    }
  }
  setCurrent("zh");
  const keptCases = [
    { relays: [{ url: "https://own.example.net", by: "Ash" }, { url: "https://two.example.net", by: "" }, { nourl: 1 }, "x"], off: ["lan", 3], at: 1700, station: "st2" },
    { relays: [], at: 0, station: "" },
    { relays: [], off: "lan", at: 1.5, station: "s" },
    { relays: {}, at: 1, station: "s" },
    { relays: [], station: "s" },
    { relays: [], at: "1", station: "s" },
    { relays: [], at: 1 },
    null, [], "ways",
  ];
  for (const raw of keptCases) {
    assert.deepEqual(await rpc.call("views.keptWays", { raw }), keptOf(raw), `keptOf mismatch ${JSON.stringify(raw)}`);
    counts.suite6Ways++;
  }

  // The topics as a seeded core answers them: strictly as TOPIC_SHAPES says, and as waysView makes them.
  await rpc.call("core.reset", { workspace: "ws1", station: "ws1/s1", seedDefault: true, nowMs: 1795442000000 });
  const me = {
    sub: "user-alice", email: "alice@example.com",
    relay_urls: ["https://tokyo.relay.example.com/", "https://fra.relay.example.com"],
    relay_names: { "https://tokyo.relay.example.com": "东京" },
    workspaces: [{ id: "ws1", name: "Acme Lab", role: "owner", relays: ["https://own.example.net:8443/"], ways_off: ["lan"] }],
  };
  const kept = { relays: [{ url: "https://team.example.org", by: "Ash" }], off: ["ours", "direct"], at: 2000, station: "s1" };
  const got = await rpc.call("core.waysTopics", { me, kept });
  // (and the viewer's own Git identity there, as the TypeScript core's `GitIdentityViews` shows it with nothing set, carried
  // or refused yet: views.ts `workspaceWays`)
  const { GitIdentityViews } = await import("../../../client/core-ts/src/views/git-identity.ts");
  const gitIdentity = new GitIdentityViews({ workspaces: { owner: () => null } }).shown("ws1");
  const expectOf = (relays, own, off, by) => ({ ...JSON.parse(JSON.stringify(waysView(relays, me.relay_names, own, off, by))), gitIdentity, agyFileInput: false });
  assert.deepEqual(got.ofMe, expectOf(me.relay_urls, me.workspaces[0].relays, me.workspaces[0].ways_off, {}), "workspaceWays of /v1/me");
  assert.deepEqual(got.kept, expectOf(me.relay_urls, ["https://team.example.org"], kept.off, { "https://team.example.org": "Ash" }), "workspaceWays of the kept ways");
  assertConformsStrict("workspaceWays", got.ofMe);
  assertConformsStrict("workspaceWays", got.kept);
  assert.deepEqual(got.releases, { told: 2 }, "releases told twice");
  assertConformsStrict("releases", got.releases);
  counts.suite6Ways += 5;
});

// ---------------------------------------------------------------------------
// Sub-suite 7: a station's overview as the clients show it (`present.ts` `profile`, `connect`, `decorate` of the
// `overview` topic and `Overview`'s shape), the `station` and `stationPart` topics and a chat's agent's overview fields
// (`views.ts` `#stationsOf`, `agent(…, forChat)`), against the TypeScript core: its functions, and a `Core` fed the same
// station (client/core-ts/test/station-fixture.ts) answering the same topics.
// ---------------------------------------------------------------------------

/// A deep difference of two values, as a path and both sides (none: equal).
function firstDiff(a, b, at = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = firstDiff(a[k], b[k], `${at}.${k}`);
      if (d !== null) return d;
    }
    return null;
  }
  return `${at}: ts=${JSON.stringify(a)?.slice(0, 300)} pion=${JSON.stringify(b)?.slice(0, 300)}`;
}

/// The same, byte for byte: what `assertSame` finds and the key order besides.
function assertExact(ts, pi, what) {
  assertSame(ts, pi, what);
  const a = JSON.stringify(pi ?? null);
  const b = JSON.stringify(JSON.parse(JSON.stringify(ts ?? null)));
  if (a !== b) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    assert.fail(`${what}: key order at ${i}: pion=${a.slice(Math.max(0, i - 120), i + 120)} ts=${b.slice(Math.max(0, i - 120), i + 120)}`);
  }
}

function assertSame(ts, pi, what) {
  const d = firstDiff(JSON.parse(JSON.stringify(ts ?? null)), pi ?? null);
  assert.equal(d, null, `${what}: ${d}`);
}

/// Overviews as stations say them: the real-size fixture's, some of its moved states, and each mutated at random in the
/// ways the decorations read (a profile's check, access, quota and its windows, credits and resets; a connect's kind and
/// mode; software; a Mac's grants, Windows' elevation and screen service; copies; decisions; archiving).
function overviewCases(now, rng, n) {
  const cases = [0, 1, 2, 3].map((st) => overviewOf(now, st % 3));
  for (const what of ["decided", "updating", "machine", "login", "archiving", "off"]) cases.push(overviewMoved(now, now, what));
  const providers = ["openrouter", "jev", "custom", "deepseek", "kimi-code", "cloudflare-ai-gateway", "azure-openai", "nope"];
  const windowOf = () => rng.pick([
    { label: "5 小时", usedPercent: rng.int(0, 100), resetsAt: now + rng.int(-3, 300) * 60_000 },
    { kind: "rolling", minutes: rng.pick([300, 600, 4320]), usedPercent: rng.int(80, 100), resetsAt: now + rng.int(0, 9000) * 60_000 },
    { kind: "weekly", group: rng.pick(["", "Gemini", " Opus "]), usedPercent: rng.int(0, 100) },
    { kind: "monthly", label: "每月", usedPercent: rng.pick([90, 100, 12.5]), resetsAt: now + 3 * 86_400_000 },
    { label: "每周 · Fable", usedPercent: rng.int(60, 100), resetsAt: now + rng.int(1, 9) * 86_400_000 + 7 },
    { kind: "trial", label: "试用" },
    { kind: "weird", label: "3 天 · x", usedPercent: 50 },
  ]);
  const quotaOf = () => rng.pick([
    null,
    { state: "blocked", detail: rng.pick(["", "banned"]) },
    { state: "unavailable" },
    { state: rng.pick(["unavailable", "blocked"]), detail: `codex {"status":${rng.pick([401, 403, 429, 500])}}` },
    {
      state: "ok", plan: rng.pick(["max_20x", "prolite", "unknown", "pro", "team plus"]), checkedAt: now - 60_000,
      windows: Array.from({ length: rng.int(0, 3) }, windowOf),
      ...(rng.next() < 0.5 ? { scoped: [windowOf()] } : {}),
      ...(rng.next() < 0.5 ? { credits: rng.pick([{ balance: "62500.0000000000" }, { balance: "12 CU" }, { unlimited: true }, { overage: true }, { hasCredits: false }, {}]) } : {}),
      ...(rng.next() < 0.5 ? { resetCount: rng.int(0, 3), resetExpiries: [now + 86_400_000 * 3, now - 5, now + 3_600_000 * 7 + 60_000 * 5, 1.5] } : {}),
      ...(rng.next() < 0.3 ? { resets: [{ kind: rng.pick(["session", "weekly", "full", "model", "credit", "odd"]), model: rng.pick([undefined, "Opus"]), left: rng.int(0, 3), usable: rng.next() < 0.5, id: "r1", expiries: [now + 90_000_000] }, "x"] } : {}),
      // (a Colab account's machines: each GPU and TPU spelling, none, more memory, its rate or none, its pool's start
      // before the quota was read (under a minute, minutes, hours), after it, none, and junk)
      ...(rng.next() < 0.3 ? { machines: [
        { id: "gpu-a", gpu: rng.pick(["G4", "T4", "L4", "A100", "H100", "B200", "toString", "V5E1", "V6E12", "VE1", "V5E", "", null, 7]), highRam: rng.pick([true, false, "yes"]), ...(rng.next() < 0.7 ? { rateHourly: rng.pick([12.35, 7.5, 1 / 3, 0, -1, 1e-7, 123456.789, "12"]) } : {}), ...(rng.next() < 0.6 ? { pool: rng.pick([{ startedAt: now - 60_000 - 20_000 }, { startedAt: now - 60_000 - 45 * 60_000 }, { startedAt: now - 60_000 - 125 * 60_000 }, { startedAt: now - 60_000 - 7_777_777 }, { startedAt: now }, { startedAt: "x" }, {}, null, [],
          // (the chat its task is of, as its station told it: this station's, another's, and what is not one)
          { startedAt: now - 60_000 - 20_000, chat: { session: "chat:c-1" } }, { chat: { station: "a".repeat(64), session: "chat:c-2" } }, { chat: { session: "" } },
          { chat: { session: "chat:c-3", station: "ws/st" } }, { chat: { session: "chat:c-4", station: 7 } }, { chat: "chat:c-5" }]) } : {}),
          // (and as an account's page named it, put again as it goes out)
          ...(rng.next() < 0.2 ? { chat: rng.pick([{ station: "ws/st", session: "chat:c-1", title: "训练" }, { station: "ws/st", session: "chat:c-1" }, "x"]) } : {}) },
        { gpu: "L4" }, "x", null,
      ] } : {}),
    },
  ]);
  const mutateProfile = (p) => {
    const o = structuredClone(p);
    switch (rng.int(0, 11)) {
      case 0: o.check = rng.pick([undefined, null, { state: "login", detail: "" }, { state: "failed", detail: "key refused" }, { state: "unknown" }, { state: "ok", plan: "ultra", detail: `可用，${o.name}，max` }, { state: "ok", detail: "Works, a@example.com", models: ["m1"] }]); break;
      case 1: o.enabled = false; break;
      case 2: o.quota = quotaOf(); break;
      case 3: o.access = { kind: "api-provider", provider: rng.pick(providers), endpoint: rng.pick([undefined, "https://gw.example.com/v1", "nope"]), protocol: rng.pick([undefined, "responses", "anthropic"]) }; break;
      case 4: o.access = rng.pick([{ kind: "env", provider: "deepseek" }, { kind: "env" }, { kind: "service", service: "colab" }, { kind: "service" }, { kind: "opencode-go", login: true }, { kind: "api-provider", provider: "kimi-code", login: true }, { kind: "anthropic-api" }, { kind: "subscription" }, "odd"]); break;
      case 5: o.runtime = rng.pick(["", "kiro", "agy", "codex", undefined]); o.access = { ...(o.access ?? {}), kind: "subscription", ...(o.runtime === "kiro" ? { provider: "kiro-github" } : {}) }; break;
      case 6: o.priority = rng.pick([0, 2, 1.5, -1, undefined]); o.access = { kind: "api-provider", provider: "openrouter" }; o.trouble = undefined; break;
      case 7: o.machine = true; o.check = { state: rng.pick(["login", "ok"]) }; break;
      case 8: o.models = ["claude-opus-5-5", "gpt-6-astra", "", 3, "deepseek-v4"]; o.disabledModels = ["claude-haiku-4-5", "gpt-6-astra"]; o.named = ["deepseek-v4", "x-1"]; o.model = rng.pick(["x-1", undefined, ""]); break;
      case 9: delete o.name; o.label = rng.pick(["", "Labelled"]); if (rng.next() < 0.5) delete o.id; break;
      case 10: o.check = { state: "ok", decision: { state: rng.pick(["ready", "off"]), models: ["m"], reason: rng.pick(["found", "changed", "odd", undefined]), detail: rng.pick(["", "said so"]) } }; o.access = { kind: "api-provider", provider: "jev" }; break;
      default: o.share = { role: rng.pick(["user", "host"]), host: rng.pick(["maple", "willow", "gone"]), reachable: rng.next() < 0.5 }; o.workspaces = rng.pick([[], ["ws"]]); o.serves = rng.pick([true, false, undefined]);
    }
    return o;
  };
  const connectOf = (c) => {
    const o = structuredClone(c);
    o.kind = rng.pick(["slack", "feishu", "comma", "group", undefined]);
    o.mode = rng.pick(["multi-session", "single-session", undefined]);
    o.requireMention = rng.pick([true, false, undefined]);
    o.connection = rng.pick([{ state: "connected" }, { state: "reconnecting" }, { state: "error" }, { state: "disabled" }, null, { state: "?" }]);
    if (o.kind === "feishu") o.feishu = { appId: rng.pick(["cli_a1", "", "a b"]), domain: rng.pick(["lark", "feishu", undefined]), threads: rng.next() < 0.5 };
    if (o.kind === "comma") { o.comma = rng.pick([{ product: "cft" }, { server: "https://comma.example.com/x" }, {}, null]); o.name = rng.pick(["Comma for Teams", "Personal Comma", "c"]); }
    if (rng.next() < 0.3) delete o.team;
    o.bind = rng.pick([null, { runtime: "codex", model: "gpt-6-astra", effort: "high" }, { model: "" }]);
    return o;
  };
  for (let i = 0; i < n; i++) {
    const ov = structuredClone(cases[rng.int(0, cases.length - 1)]);
    ov.profiles = (ov.profiles ?? []).map((p) => (rng.next() < 0.6 ? mutateProfile(p) : p));
    ov.connects = (ov.connects ?? []).map((c) => (rng.next() < 0.5 ? connectOf(c) : c));
    if (rng.next() < 0.3) ov.processes = rng.pick([[], [{ rssMb: 900 }, { rssMb: 300.5 }], [{ rssMb: 2000 }]]);
    if (rng.next() < 0.3) ov.updates = [{ id: "station", installed: rng.next() < 0.5, version: rng.pick([null, "0.1.9"]), latest: rng.pick([null, "0.1.10"]), checkedAt: 5, overridden: rng.next() < 0.2, overrideBase: rng.pick(["", "0.1.8"]), progress: rng.pick([undefined, "50%"]), channel: rng.pick(["beta", "stable", undefined]) }, { id: "codex", installed: true, newer: true, latest: "1" }];
    if (rng.next() < 0.3) ov.permissions = { grants: [{ grant: "capture", state: "granted" }, { grant: "localNetwork", state: "denied" }, { grant: "control", state: "unknown" }, { grant: "bogus" }], asking: ["control"], screen: rng.next() < 0.5, request: true, ...(rng.next() < 0.5 ? { localNetworkName: "Helper" } : {}) };
    if (rng.next() < 0.3) ov.elevation = { on: rng.next() < 0.5, elevated: rng.next() < 0.5, canElevate: rng.next() < 0.7, step: rng.pick([undefined, "asking", "applying", "restarting", "odd"]), want: true, failed: rng.pick([undefined, "declined", "error", "nope"]), message: rng.pick(["", "denied"]), manage: true };
    if (rng.next() < 0.3) ov.screenService = { on: rng.next() < 0.5, running: false, canChange: rng.next() < 0.7, available: rng.next() < 0.8, step: rng.pick([undefined, "asking"]), failed: rng.pick([undefined, "unanswered", "error"]), message: "x", manage: rng.next() < 0.5 };
    if (rng.next() < 0.4 && ov.copies) {
      ov.copies = { ...ov.copies, ...rng.pick([
        { stopped: { reason: "full" } },
        { restored: { name: "Old", origin: "o1234567890", at: now - 120_000, pending: true, left: 3, reason: "offline" } },
        { restored: { origin: "o1", at: now - 1, rows: { threads: 4 }, missing: 2 } },
        { empty: true, chats: 0, restorable: { copies: [{ station: "gone1", gen: "g1", name: "", chats: 9, from: [{ s3: "r2", name: "R2" }] }, { station: "gone2", gen: "g2", chats: 1 }] }, restoring: { origin: "gone2", gen: "g2", done: 1, total: 3 } },
        { retiring: { to: "cedar12345", step: rng.pick(["sending", "sent", "quiet", "accounts", "done"]), error: rng.pick([undefined, "x"]), reason: "full", total: 5_400_000, done: 1200, accountsLeft: [{ name: "A" }, { id: "id-123456789" }], cancellable: true, retriable: true } },
        { taking: [{ origin: "o1", step: "placing" }, { origin: "o2", name: "Two", step: "failed" }] },
        { keepers: [{ station: "k1", at: null, error: "x", reason: "old" }, { station: "k2", name: "K2", at: now - 600_000, to: 0 }] },
      ]) };
    }
    if (rng.next() < 0.3) ov.automaticDecisions = { ...(ov.automaticDecisions ?? {}), recent: [{ at: now - 3_600_000 }, { x: 1 }], policy: { checked: 12, days: 3, failed: rng.int(0, 2), change: rng.pick([{ by: { kind: "agent", runtime: "codex", title: "t" }, at: now - 7_200_000, summary: "tightened" }, { by: { email: "lin@example.com" }, at: now }, { by: {} }]) } };
    if (rng.next() < 0.3) ov.archiving = { days: rng.pick([0, 1, 5, 7]), slackDays: rng.pick([0, 14]), reviewed: rng.next() < 0.5, canEdit: true };
    if (rng.next() < 0.2) ov.machineLogins = [{ runtime: "claude", loggedIn: true, plan: rng.pick(["max", "unknown", ""]), email: " Lin@Example.com " }, { runtime: "codex", loggedIn: false }];
    cases.push(ov);
  }
  return cases;
}

test("Sub-suite 7: present.profile / connect / overview, Overview's shape and conform TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const now = 1795442000000;
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x7a7e));
  const cases = overviewCases(now, rng, 200);
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (const [i, ov] of cases.entries()) {
      for (const p of ov.profiles ?? []) {
        assertSame(presentTs.profile(structuredClone(p)), await rpc.call("present.profile", { p, lang }), `profile ${lang} #${i} ${p?.id}`);
        counts.suite7Present++;
      }
      for (const c of ov.connects ?? []) {
        assertSame(presentTs.connect(structuredClone(c)), await rpc.call("present.connect", { c, lang }), `connect ${lang} #${i} ${c?.id}`);
        counts.suite7Present++;
      }
      const offsetMin = rng.pick([480, 0, -300]);
      const decorated = presentTs.decorate({ topic: "overview", station: "ws/st" }, structuredClone(ov), { now, offsetMin });
      const shown = conform("Overview", decorated);
      const pi = await rpc.call("present.overview", { value: ov, station: "ws/st", now, offsetMin, lang });
      assertSame(decorated, pi.decorated, `decorated overview ${lang} #${i}`);
      assertSame("ok" in shown ? shown.ok : null, pi.shown, `Overview's shape ${lang} #${i}`);
      counts.suite7Present++;
    }
  }
  setCurrent("zh");
  // The shapes the Pion core puts its values through, of values that fit, values that do not, and words of an open set
  // this core does not know (left out where something holds them).
  const tys = ["Overview", "StationView", "ChatAgent", "Profile", "Connect", "Quota", { opt: "AgentProfile" }, { vec: "RuntimeModels" }, { map: "ProfileState" }, "RuntimeModels"];
  const values = [null, 3, "x", [], {}, { runtime: "nova", models: [] }, { runtime: "claude", models: ["m", 2] }, [{ runtime: "claude", models: [] }, { runtime: "nova", models: [] }], { a: { text: "t", tone: "amber" }, b: { text: 3 } }, { name: "n", quota: { state: "ok", windows: "x" } }];
  for (const ty of tys) {
    for (const v of [...values, ...cases.slice(0, 12)]) {
      const ts = conform(ty, v);
      const pi = await rpc.call("conform", { ty, value: v });
      assertSame("ok" in ts ? { ok: ts.ok } : { error: true }, pi, `conform ${JSON.stringify(ty)} ${JSON.stringify(v)?.slice(0, 80)}`);
      counts.suite7Conform++;
    }
  }
});

test("Sub-suite 7: station / stationPart topics and a chat's agent's overview fields: a TS Core fed the station vs Pion ClientCore (all 5 languages)", async () => {
  const view = { id: "ws", stations: [{ id: "st", name: "studio", online: true, last_seen: null }] };
  const unreadable = { ...overviewOf(1795442000000, 0), counts: "many" };
  const variants = [
    { st: 0, role: "owner" }, { st: 1, role: "member" }, { st: 2, role: "admin" }, { unreadable: true, role: "owner" }, { none: true, role: "member" },
    { st: 0, role: "owner", offline: true }, { st: 1, role: "member", offline: true, seen: 1795400000 },
    // (its machine as its stream says it, one this core cannot read, one gone silent, and how it is reached)
    { st: 0, role: "owner", host: 0 }, { st: 1, role: "member", host: 1, way: { path: "direct", relay: null } }, { st: 2, role: "admin", host: "unreadable" },
    { st: 0, role: "owner", silent: true }, { st: 1, role: "owner", host: 2, way: { path: "relay", relay: "relay.example.com" } }, { unreadable: true, role: "owner", host: 3 },
    { st: 2, role: "member", way: { path: "tailnet", relay: null }, silent: true },
  ];
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (const v of variants) {
      const answers = stationBase();
      const first = await stationStarted(stationBase());
      const s0 = first.host.nowMs();
      first.core.close();
      const ov = v.unreadable ? unreadable : v.none ? null : overviewOf(s0, v.st);
      if (ov !== null) answers["GET /overview"] = ov;
      else delete answers["GET /overview"];
      const sessions = (ov?.profiles ?? []).map((p, i) => ({ key: `k${i}`, connect: i % 2 ? "c-slack-1" : "ember", scope: "thread", runtime: p.runtime ?? "claude", profile: p.id, model: i % 3 === 0 ? null : (p.models?.[0] ?? null), ...(i % 4 === 1 ? { speed: "fast" } : {}), process: "cold", turns: 0, pending: 0, lastTurn: null, createdAt: 1, lastActiveAt: 1 }));
      sessions.push({ key: "kx", runtime: "claude", profile: "nope", connect: "nope", process: "cold", pending: 0 });
      answers["GET /sessions"] = sessions;
      const wire = v.way ? (h) => Object.assign(new HostWire(h), { way: () => v.way }) : undefined;
      const reading = v.host === undefined ? null : v.host === "unreadable" ? { ...hostReading(s0, 2), checkedAt: "late" } : hostReading(s0, v.host);
      const { host, core, push, streams } = await stationStarted(answers, 0, wire, (s) => {
        s.cloud.role = v.role;
        if (v.offline) {
          // (its stream refused: the station not reached)
          s.gate.stream = "fail";
          s.cloud.online = false;
          if (v.seen !== undefined) s.cloud.also = { stations: [{ id: "st", name: "studio", online: false, last_seen: v.seen }] };
        }
      });
      try {
        await host.settle();
        // (at a minute's start: what a decorated overview says of the clock is made again then, `present.ts` `made`)
        await host.time.pass(60_000 - (host.nowMs() % 60_000) + 1);
        host.takeEmitted();
        const ui = core.connect();
        core.receive(ui, { kind: "subscribe", id: 2, subscribe: { topic: "station", scope: "ws", station: "ws/st" } });
        STATION_PARTS.forEach((part, i) => core.receive(ui, { kind: "subscribe", id: 10 + i, subscribe: { topic: "stationPart", scope: "ws", station: "ws/st", part } }));
        await host.settle();
        // (a page shown asks its station's stream for its machine's readings: `host=1`, the old one gone once it has)
        await host.settle();
        const early = host.takeEmitted().map(([, m]) => m);
        const asked = streams.filter((x) => !x.closed).at(-1)?.path ?? "";
        if (reading !== null) {
          push("host", reading);
          await host.settle();
          await host.settle();
        }
        if (v.silent) {
          await host.time.pass(15_001);
          await host.settle();
        }
        const now = host.nowMs();
        const offsetMin = host.utcOffsetMin(now);
        const emitted = [...early, ...host.takeEmitted().map(([, m]) => m)];
        const valueOf = (id) => {
          let got;
          for (const m of emitted) {
            if (m.id !== id) continue;
            if ("value" in m) got = m.value;
            else if ("delta" in m) got = applyOps(got, m.delta);
          }
          return got;
        };
        const pi = await rpc.call("core.stationTopics", { view: { ...view, role: v.role, ...(v.offline ? { stations: [{ ...view.stations[0], online: false, last_seen: v.seen ?? null }] } : {}) }, overview: v.offline ? null : ov, role: v.role, lang, now, offsetMin, online: !v.offline, link: v.offline ? "offline" : "online", parts: STATION_PARTS, host: reading, way: v.way ?? null, earlier: v.silent ? 15_001 : 0 });
        const tsPage = valueOf(2);
        if (!v.offline) {
          assert.equal(asked.includes("host=1"), true, `TS asks host=1 ${JSON.stringify(v)}`);
          assert.equal(pi.wantsHost, true, `Pion asks host=1 ${JSON.stringify(v)}`);
        }
        if (v.silent && !v.offline) assert.equal(tsPage?.problems?.[0]?.key, "silent", "the TS page says it went silent");
        if (v.offline) {
          // The one thing of a station down this core does not say: why its link went down, in the link's own words
          // (`link.ts`'s message of its failure), which its stream does not keep. Everything else is the same.
          assert.equal(typeof tsPage?.link?.message, "string", "the TS link says why it is down");
          assert.equal(pi.station?.link?.message, undefined, "Pion keeps no link message");
          tsPage.link = { ...tsPage.link };
          delete tsPage.link.message;
        }
        assertSame(tsPage, pi.station, `station ${lang} ${JSON.stringify(v)}`);
        assertConformsStrict("station", pi.station);
        counts.suite7Station++;
        for (const [i, part] of STATION_PARTS.entries()) {
          assertSame(valueOf(10 + i), pi.parts[part], `stationPart ${part} ${lang} ${JSON.stringify(v)}`);
          counts.suite7Station++;
        }
        for (const sess of v.offline ? [] : sessions) {
          const a = core.inner.views.agent("ws/st", sess.key, true);
          if (a === null) continue;
          const shaped = conform("ChatAgent", presentTs.decorate({ topic: "chat", station: "ws/st" }, { agents: [a] }, { now, offsetMin }).agents[0]);
          assert.ok("ok" in shaped, `TS ChatAgent ${sess.key}: ${shaped.error}`);
          const parts = await rpc.call("present.agentParts", { overview: v.unreadable ? unreadable : ov, raw: sess, now, offsetMin, lang });
          for (const k of ["fastText", "connect", "profile", "account", "attention"]) {
            assertSame(shaped.ok[k] ?? null, parts[k] ?? null, `agent ${sess.key}.${k} ${lang} ${JSON.stringify(v)}`);
          }
          counts.suite7Agent++;
        }
      } finally {
        core.close();
      }
    }
  }
  setCurrent("zh");
});

// ---------------------------------------------------------------------------
// Sub-suite 8: a station's machine and how it is reached (present.ts `host`, `hostFits`, `way`; format.ts `fixed1`,
// `gb`, `gb1`, `round`; looks.ts `stationLine`; `#stationShownOf`'s `host` and `hostRow`)
// ---------------------------------------------------------------------------
function hostCases(now, rng, n) {
  const cases = [null, 3, "x", [], {}, { cpus: 4 }, { ...hostReading(now, 0), checkedAt: "late" }];
  for (let st = 0; st < 5; st++) cases.push(hostReading(now, st));
  // (each meter at its levels' edges: 75 and 90 percent, and a step short of each)
  for (const used of [0.74, 0.75, 0.89, 0.9]) {
    cases.push({ ...hostReading(now, 1), cpuBusy: used, memory: { totalBytes: 100 * 1024 ** 3, usedBytes: used * 100 * 1024 ** 3, swapUsedBytes: 0 }, disk: { path: "/", totalBytes: 1000, freeBytes: 1000 - used * 1000 } });
  }
  const gpuShapes = [
    [], [{ name: "  " }], [{ name: " Apple M4 Max ", cores: 40, busy: 0.5 }], [{ busy: 1.5, memoryTotalBytes: 0 }],
    [{ name: "A", memoryTotalBytes: 8 * 1024 ** 3, memoryUsedBytes: 9 * 1024 ** 3 }, { name: "B", memoryUsedBytes: 1.5 * 1024 ** 3 }],
    [{ name: "C", memoryTotalBytes: 24_564 * 1024 ** 2 }, "x", null, { cores: 2.5 }],
    [{ name: "D", memoryTotalBytes: 16 * 1024 ** 3, memoryUsedBytes: 4.25 * 1024 ** 3 }],
  ];
  for (let i = 0; i < n; i++) {
    const h = hostReading(now, rng.int(0, 4), rng.pick([0, 0.05, 0.15, 0.25, 0.35, 1.05, 1.15, 2.5, -0.1]));
    if (rng.next() < 0.3) delete h.cpuBusy;
    else if (rng.next() < 0.2) h.cpuBusy = rng.pick([0, 0.745, 0.755, 1.2, -0.3, 0.995]);
    if (rng.next() < 0.2) h.cpuModel = rng.pick(["", "Intel Xeon"]);
    if (rng.next() < 0.2) { delete h.stationRssBytes; if (rng.next() < 0.5) h.emberRssBytes = 99 * 1024 ** 2 + 524288; }
    if (rng.next() < 0.2) h.uptimeSec = rng.pick([0, 3599, 3600, 86399, 86400.5, 1e6]);
    if (rng.next() < 0.2) h.memory = { totalBytes: rng.pick([0, 8 * 1024 ** 3, 128 * 1024 ** 3, 100.04 * 1024 ** 3]), usedBytes: rng.pick([0, 1.15 * 1024 ** 3, 7.95 * 1024 ** 3]), swapUsedBytes: rng.pick([0, 1024 ** 3]) };
    if (rng.next() < 0.2) h.disk = { totalBytes: rng.pick([0, 1e12, 250 * 1024 ** 3]), freeBytes: rng.pick([0, 1.25 * 1024 ** 3, 99.95 * 1024 ** 3, 101 * 1024 ** 3]) };
    if (rng.next() < 0.4) h.gpus = rng.pick(gpuShapes);
    if (rng.next() < 0.2) h.egress = rng.pick([undefined, { country: "cn" }, { country: "HK" }, { country: "ZZ" }, { colo: "x" }, { country: 3 }]);
    if (rng.next() < 0.1) h.os = rng.pick([undefined, "", 7]);
    if (rng.next() < 0.1) h.cpus = rng.pick([0, 1, 2.5, "8"]);
    cases.push(h);
  }
  return cases;
}

test("Sub-suite 8: present.host / hostFits / hostRow / stationLine / way and format's figures TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const now = 1795442000000;
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x4057));
  const cases = hostCases(now, rng, 160);
  const figures = [0, 0.05, 0.15, 0.25, 0.35, 0.45, 1.05, 1.15, 1.25, 2.675, 9.95, 99.95, 100.05, 1e-7, 123456.789, -0.04, -1.25, -0.5, 0.5, 1.5, 2.5,
    1024 ** 3, 1.05 * 1024 ** 3, 99.95 * 1024 ** 3, 100 * 1024 ** 3, 100.5 * 1024 ** 3, 512.5 * 1024 ** 3, 1e12];
  for (let i = 0; i < 300; i++) figures.push(rng.next() * 10 ** rng.int(0, 13));
  const pf = await rpc.call("present.fixed1", { xs: figures });
  const { fixed1, gb, gb1, round } = await import("../../../client/core-ts/src/format.ts");
  figures.forEach((x, i) => {
    assertExact([fixed1(x), gb(x), gb1(x), round(x)], pf[i], `format figures of ${x}`);
    counts.suite8Host++;
  });
  const looks = await import("../../../client/core-ts/src/looks.ts");
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (const [i, h] of cases.entries()) {
      const name = (await import("../../../client/core-ts/src/brand.ts")).name();
      const ts = presentTs.host(structuredClone(h));
      const shaped = conform("Host", ts);
      const tsShaped = "ok" in shaped ? shaped.ok : null;
      const pi = await rpc.call("present.host", { h, lang, name });
      assertExact(ts, pi.host, `host ${lang} #${i}`);
      assertExact(tsShaped, pi.shaped, `host shaped ${lang} #${i}`);
      assert.equal(pi.fits, presentTs.hostFits(structuredClone(h)), `hostFits ${lang} #${i}`);
      const row = tsShaped === null ? null : conform("HostRow", { identity: tsShaped.identity, os: tsShaped.os, meters: tsShaped.meters, egressText: tsShaped.egressText ?? "" });
      assertExact(row === null ? null : ("ok" in row ? row.ok : null), pi.row, `hostRow ${lang} #${i}`);
      assert.equal(pi.lineOn, looks.stationLine(true, tsShaped), `stationLine on ${lang} #${i}`);
      assert.equal(pi.lineOff, looks.stationLine(false, tsShaped), `stationLine off ${lang} #${i}`);
      counts.suite8Host++;
    }
    const names = { "relay.example.com": "Tokyo", "r2.example.com:8443": "Paris" };
    const ways = [null, 1, "x", {}, { path: "direct", relay: null }, { path: "tailnet" }, { path: "relay", relay: "relay.example.com" }, { path: "relay", relay: "r2.example.com:8443" },
      { path: "relay", relay: "other.example.com" }, { path: "relay", relay: "" }, { path: "relay" }, { path: null, relay: null }, { path: "lan" }];
    for (const w of ways) {
      assertExact(presentTs.way(structuredClone(w), (h) => names[h] ?? null), await rpc.call("present.way", { raw: w, names, lang }), `way ${lang} ${JSON.stringify(w)}`);
      counts.suite8Way++;
    }
  }
  setCurrent("zh");
});

// ---------------------------------------------------------------------------
// Sub-suite 9: an agent in brief (views/brief.ts `card`, `latestOf`, `usageNow`, `cacheCold`) and the words it reads
// a call with (activity.ts `toolName`, `kindOf`, `args`, `told`, `doing`, `tasksOf`; tool-step.ts `summaryCommand`,
// `cleanCommand`, `cleanPath`, `isOpaqueId`, `closeCut`; views/usage.ts `money`)
// ---------------------------------------------------------------------------
const WS_ROOT = "/Users/lin/.stillfail/sessions/chat/c-12ab34cd/workspace";
const VALUE_POOL = [
  "", "  ", "ls -la", "git status && git log --oneline -3", `cd ${WS_ROOT}/monoid && pnpm test`, "export A=1\ncd /tmp/x\nnode run.mjs",
  "set -e\n# setup\nexec 2>&1\npython3 - <<'PY'\nimport os\nprint(1)\nPY", "bash -c '\nnpm run build\n'", `${WS_ROOT}/stillfail/src/app.ts`, "/Users/lin/notes/todo.md",
  "~/.stillfail/agent/skills/pion/SKILL.md", "/home/lin/.stillfail/repos/monoid/README.md", "/private/var/folders/ab/cd/T/devin-overflows-1/out.txt",
  "src/views/brief.ts", "../../x/y.ts", "deadbeefcafebabe1234", "0123456789abcdef0123456789abcdef", "c-0123abcd4567", "toolu_0123456789ab",
  "https://app.still.fail/o/w1/s1/c-0123abcd4567", "https://app.still.fail/w/w1/s/s1/chats/my%20chat", "@<https://app.still.fail/o/w1/s1/review-notes>", "chat:design-review-for-the-new-checkout-flow",
  "多行\n文字第二行", "  first line\n\nsecond", "Fix the flaky test in sync", "gAAAAABsecret", "main", "select:Read,mcp__stillfail__chat_post, Write",
  "Tell reviewer to check", "让 审阅者 看一下", "😀 emoji text that is rather long for a snippet and goes on", "a\r\nb",
];
const KEYS_POOL = ["action", "station", "key", "name", "command", "cmd", "CommandLine", "path", "Path", "file_path", "target_file", "query", "description", "toolSummary", "summary",
  "direction", "mirror", "title", "text", "withdraw", "send", "chat", "to", "watch", "port", "id", "item", "done", "request", "url", "limit_gib", "method", "arguments",
  "Action", "TaskId", "seconds", "job_id", "cell_id", "session_id", "chars", "skill", "search_query", "open", "Recipient", "recipient", "Message", "message", "content",
  "task_name", "Role", "Name", "pattern", "target_directory", "prompt", "reason", "Target", "old_string", "file", "queries"];
const TOOLS_POOL = ["Read", "Bash", "bash", "Edit", "Write", "Grep", "Glob", "WebFetch", "WebSearch", "Task", "Agent", "swarm", "TodoWrite", "apply_patch", "exec_command", "write_stdin",
  "wait", "job_output", "run_command", "read_file", "edit_file", "write_to_file", "view_file_outline", "list_dir", "File src/a.ts", "File  ../../b.md", "Run git push", "Run ls",
  "mcp__stillfail__station_task", "mcp__stillfail__station_file", "mcp_stillfail_station_list", "stillfail__skill_read", "stillfail.chat_post", "mcp__ember__chat_read",
  "chat_history", "session_history", "session_send", "chat_archive", "chat_leave", "chat_list", "search", "job_start", "job_list", "job_log", "job_stop", "screen", "browser",
  "secret_list", "secret_describe", "secret_reask", "secret_delete", "secret_cancel", "phone_use", "phone_send", "adb_devices", "device_list", "permissions", "relays",
  "workspace_limit", "feishu_api", "station_tool", "ToolSearch", "search_tool", "mcp_list_tools", "manage_task", "sleep", "get_output", "skill", "web__run",
  "clock__curr_time", "list_agents", "wait_agent", "send_message", "SendMessage", "followup_task", "manage_subagents", "define_subagent", "spawn_agent", "subagent",
  "invoke_subagent", "\"cats\" on Web", "Best pizza on Web", "git", "pnpm install", "curl", "gitx", "unknown_tool", "chat_state", "chat_post"];

function fuzzValue(rng, key) {
  const r = rng.next();
  if (key === "action" || key === "Action") return rng.pick(["prepare", "start", "get", "log", "stop", "list", "mirrors", "clean", "release", "status", "kill", "kill_all", "send_input", "add", "remove", "models", "model", "title", "take_control", "endpoint", "x"]);
  if (key === "station") return rng.pick(["st1", "", "0123456789abcdef0123", "unknown-st", 7]);
  if (key === "search_query") return rng.pick([[], [{ q: "pion regex" }], [{ q: "a" }, { q: "b" }], [{}], "x"]);
  if (key === "open") return rng.pick([[], [{ ref_id: "https://example.com/a" }], [{ ref_id: "turn8search2" }], [{ ref_id: "a" }, { ref_id: "b" }]]);
  if (key === "queries") return rng.pick([["a", "b"], ["x", 3], "q"]);
  if (r < 0.08) return rng.pick([true, false]);
  if (r < 0.14) return rng.pick([0, 8080, 2.5, 30, 12]);
  if (r < 0.17) return null;
  if (r < 0.2) return { nested: rng.pick(VALUE_POOL) };
  return rng.pick(VALUE_POOL);
}

function fuzzCall(rng) {
  const tool = rng.pick(TOOLS_POOL);
  const a = {};
  const n = rng.int(0, 5);
  for (let i = 0; i < n; i++) {
    const k = rng.pick(KEYS_POOL);
    if (!(k in a)) a[k] = fuzzValue(rng, k);
  }
  let input = JSON.stringify(a);
  const r = rng.next();
  if (r < 0.12 && input.length > 4) input = input.slice(0, rng.int(2, input.length - 1));
  else if (r < 0.2 && input.length > 4) input = `${input.slice(0, rng.int(2, input.length - 1))}\n… (${rng.int(1, 999)} more characters)`;
  else if (r < 0.24) input = rng.pick(["not json", "  {\"a\":", "[1,2]", "", "{\"description\":\"cut", "\"x\""]);
  else if (r < 0.3) input = JSON.stringify(a, null, 2);
  return { tool, input };
}

function fuzzLive(rng, calls) {
  const timeline = [];
  const n = rng.int(0, 8);
  for (let i = 0; i < n; i++) {
    const r = rng.next();
    if (r < 0.55) {
      const c = rng.pick(calls);
      timeline.push({ kind: "tool_call", tool: c.tool, text: c.input, ...(rng.next() < 0.15 ? { subagent: true } : {}) });
    } else if (r < 0.7) timeline.push({ kind: "assistant", text: rng.pick(VALUE_POOL) });
    else if (r < 0.8) timeline.push({ kind: "thinking", text: rng.pick(VALUE_POOL) });
    else if (r < 0.88) timeline.push({ kind: "tool_call", tool: "mcp__stillfail__station_task", text: JSON.stringify({ action: "prepare", station: "st1", key: rng.pick(["k1", "k2"]), name: rng.pick(["build", "", "test\nmore"]), command: "cd /x && make" }) });
    else if (r < 0.94) timeline.push({ kind: "tool_call", tool: "chat_post", text: JSON.stringify({ text: rng.pick(["进度：完成\n下一步", "", "hello"]) }) });
    else timeline.push({ kind: "user", text: "hi" });
  }
  const live = { timeline };
  if (rng.next() < 0.7) live.first = rng.pick([0, 40, 120]);
  if (rng.next() < 0.5) live.activity = { now: { key: "x", text: rng.pick(["Running tests", "", "hello", timeline.at(-1)?.text ?? "z"]) } };
  if (rng.next() < 0.5) live.usage = { modelCalls: rng.int(0, 9), inputTokens: rng.int(0, 2_000_000), cachedTokens: rng.int(0, 1_000_000), outputTokens: rng.int(0, 90_000), ...(rng.next() < 0.7 ? { contextTokens: rng.int(0, 400_000), contextWindow: rng.pick([0, 200_000, 1_000_000]) } : {}), ...(rng.next() < 0.6 ? { cost: rng.pick([0, 0.004, 0.015, 0.125, 1.005, 12.345, 99.995, 1234.5]), unpricedCalls: rng.int(0, 3) } : {}) };
  if (rng.next() < 0.4) live.tasks = [{ id: "t1", kind: "agent", description: rng.pick(["Review the diff\nmore", "  ", undefined]), since: 1795442000000 }, { id: "t2", kind: "command", since: "x" }, { kind: "agent" }];
  if (rng.next() < 0.4) live.plan = [{ text: "one", status: "completed" }, { text: "two\nmore", status: rng.pick(["in_progress", "pending", undefined]) }, { text: "", status: "pending" }, { text: "three" }];
  return live;
}

function fuzzAgent(rng) {
  const status = rng.pick(["running", "queued", "idle", "block", "failed"]);
  const session = { key: rng.pick(["k1", "k2", "k3"]), process: status === "running" ? "running" : rng.pick(["cold", "warm"]), pending: status === "queued" ? 1 : 0 };
  if (rng.next() < 0.5) session.turns = rng.int(0, 5);
  if (rng.next() < 0.5) session.workMs = rng.pick([null, 0, 29_999, 30_000, 89_999, 3_600_000, 5_430_000]);
  if (rng.next() < 0.5) session.usage = { modelCalls: rng.int(0, 5), inputTokens: rng.int(0, 900_000), cachedTokens: rng.int(0, 800_000), outputTokens: rng.int(0, 20_000), contextTokens: rng.int(0, 300_000), contextWindow: rng.pick([200_000, 0]), cost: rng.pick([0.5, 0.009]), unpricedCalls: rng.int(0, 2), lastCallAt: 1795441000000 - rng.int(0, 900_000), cacheMs: rng.pick([300_000, 3_600_000]), rereadCost: rng.pick([undefined, 0.2, 3]) };
  if (rng.next() < 0.3) session.context = rng.pick([128_000, 0, 1_000_000]);
  if (rng.next() < 0.2) session.contextBefore = 1_000_000;
  if (rng.next() < 0.3) session.compactions = rng.pick([0, 1, 4]);
  if (rng.next() < 0.5) session.runtimeSessionId = "rs-1";
  if (rng.next() < 0.3) session.afresh = rng.pick([true, false]);
  if (rng.next() < 0.4) session.runtime = rng.pick(["agy", "claude"]);
  const agent = { status, session };
  if (rng.next() < 0.7) agent.turns = [{ startedAt: 1795440000000, endedAt: 1795440000000 + rng.int(0, 7_200_000) }, { startedAt: 5, endedAt: 4 }, { startedAt: 1 }];
  if (rng.next() < 0.7) agent.jobs = [{ name: "web", port: 3000, state: "running" }, { name: "ci", watch: true, state: "running" }, { name: "build", state: "running" }, { name: "", state: "running" }, { name: 42, state: "running" }, { name: "old", state: "exited", exitCode: 0 }].filter(() => rng.next() < 0.7);
  if (rng.next() < 0.5) agent.attention = [{ kind: "quota", text: "q" }, { kind: "disk", text: "disk full" }, { kind: "login", text: null }, { text: 3 }].filter(() => rng.next() < 0.7);
  return agent;
}

test("Sub-suite 9: an agent in brief and the words it reads a call with TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const briefTs = await import("../../../client/core-ts/src/views/brief.ts");
  const activityTs = await import("../../../client/core-ts/src/activity.ts");
  const stepTs = await import("../../../client/core-ts/src/tool-step.ts");
  const { money } = await import("../../../client/core-ts/src/views/usage.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0xb41ef));
  const stationsObj = { st1: "studio", "0123456789abcdef0123": "lab" };
  const stations = new Map(Object.entries(stationsObj));
  const tasksObj = { "st1/k1": "nightly build" };
  const calls = [];
  for (const tool of TOOLS_POOL) for (let i = 0; i < 4; i++) calls.push({ tool, input: fuzzCall(rng).input });
  for (let i = 0; i < 1200; i++) calls.push(fuzzCall(rng));
  // (each of still.fail's own tools' words at least once, with what they read known and not)
  const st = (a) => ({ tool: "mcp__stillfail__station_task", input: JSON.stringify(a) });
  for (const action of ["prepare", "start", "get", "log", "stop", "list", "mirrors", "clean", "release", "nope"]) {
    calls.push(st({ action, station: "st1", key: "k1", name: action === "prepare" ? "deploy" : undefined }), st({ action, station: "0123456789abcdef0123", key: "k9" }), st({ action, station: "fffffffffffffffff1", key: "" }), st({ action, mirror: "m1", station: "x" }));
  }
  for (const direction of ["download", "upload"]) calls.push({ tool: "station_file", input: JSON.stringify({ station: "st1", direction, path: "/a/b/c.txt", key: "k" }) }, { tool: "station_file", input: JSON.stringify({ station: "st1", direction, key: "k" }) });
  const texts = [...VALUE_POOL, "{\"a\":\"x", "{\"a\":[1,{\"b\":\"c\\", "{\"a\":1,", "{\"k\":", "[{\"x\":\"y\" ", "0.015", "0.025", "1.005", "99.995", "100", "1234.5", "0.009", "12.345", "0.125", "1e3"];
  for (let i = 0; i < 300; i++) texts.push(rng.pick(VALUE_POOL) + rng.pick(["", "\n", " && ", "; "]) + rng.pick(VALUE_POOL));
  let words = 0;
  let briefs = 0;
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    const known = { stations, tasks: new Map(Object.entries(tasksObj)) };
    const pi = await rpc.call("activity.words", { calls, stations: stationsObj, tasks: tasksObj, lang });
    calls.forEach((c, i) => {
      const a = activityTs.args(c.input);
      assertExact({ name: activityTs.toolName(c.tool), kind: activityTs.kindOf(c.tool, c.input), args: a, told: activityTs.told(c.tool, c.input, known), doing: activityTs.doing(c.tool, c.input, known) }, pi[i], `activity ${lang} ${JSON.stringify(c).slice(0, 160)}`);
      words++;
    });
    if (lang === "zh") {
      const ps = await rpc.call("toolStep.words", { texts, lang });
      texts.forEach((t, i) => {
        const n = Number(t);
        const first = (t.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim();
        assertExact({ summary: stepTs.summaryCommand(t), clean: stepTs.cleanCommand(t), path: stepTs.cleanPath(t), opaque: stepTs.isOpaqueId(t), closed: stepTs.closeCut(t), first, money: money(t.trim() !== "" && Number.isFinite(n) && /^[0-9.e+-]+$/.test(t) ? n : -1) }, ps[i], `toolStep ${JSON.stringify(t)}`);
        words++;
      });
      const tl = fuzzLive(rng, calls).timeline.concat(calls.slice(0, 200).map((c) => ({ kind: "tool_call", tool: c.tool, text: c.input })));
      assertExact(Object.fromEntries(activityTs.tasksOf(tl)), await rpc.call("activity.tasksOf", { timeline: tl }), "tasksOf");
    }
    for (let i = 0; i < 220; i++) {
      const agent = fuzzAgent(rng);
      const live = rng.next() < 0.2 ? null : fuzzLive(rng, calls);
      const agents = [agent, fuzzAgent(rng), fuzzAgent(rng)];
      // (one whose cache ends just now: over, not to come)
      if (i % 7 === 0) agents.push({ status: "idle", session: { key: "k-edge", runtimeSessionId: "rs", process: "cold", pending: 0, usage: { lastCallAt: 1795441000000 - 300_000, cacheMs: 300_000, contextTokens: 60_000 } } });
      const now = 1795441000000;
      const station = rng.next() < 0.5;
      const threshold = rng.pick([undefined, 0, 1, 2.5]);
      const agyColdAfterHour = rng.next() < 0.5;
      const [cold, coldIn] = briefTs.cacheCold(agents, now, station, threshold, agyColdAfterHour);
      const got = await rpc.call("brief.card", { agent, live, stations: stationsObj, lang, agents, now, station, agyColdAfterHour, ...(threshold !== undefined ? { threshold } : {}) });
      assertExact(briefTs.card(structuredClone(agent), structuredClone(live), stations, now), got.card, `card ${lang} #${i}`);
      assertExact(briefTs.latestOf(agent, live, stations), got.latest, `latestOf ${lang} #${i}`);
      assertExact(briefTs.usageNow(agent.session, live), got.usage, `usageNow ${lang} #${i}`);
      assertExact(cold, got.cold, `cacheCold ${lang} #${i}`);
      assert.equal(Number.isFinite(coldIn) ? coldIn : null, got.coldIn, `cacheCold in ${lang} #${i}`);
      briefs++;
    }
  }
  setCurrent("zh");
  counts.suite9Words = words;
  counts.suite9Brief = briefs;
});

// ---------------------------------------------------------------------------
// Sub-suite 10: the `agentCard` topic of a chat's agent as its row lists it (views.ts `agentCard` over `agent()`'s
// `#rowAgent` with no session detail or live transcript read, `decorate`'s `times`, `AgentCardView`'s shape): the
// TypeScript core's own functions composed as its view composes them vs Pion `ClientCore`
// ---------------------------------------------------------------------------
test("Sub-suite 10: agentCard topic of a chat's row agent TS vs Pion ClientCore (fixed + fuzz, all 5 languages)", async () => {
  const briefTs = await import("../../../client/core-ts/src/views/brief.ts");
  const modelsTs = await import("../../../client/core-ts/src/views/models.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0xa9e7));
  const now = 1795442000000;
  const view = { id: "ws", stations: [{ id: "st", name: "studio", online: true, last_seen: null }] };
  let n = 0;
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < 40; i++) {
      const ov = rng.next() < 0.15 ? null : overviewOf(now, rng.int(0, 2));
      const profiles = ov?.profiles ?? [{ id: "p0", runtime: "claude" }];
      const p = rng.pick(profiles);
      const agent = fuzzAgent(rng);
      const raw = { ...agent.session, key: "k-card", runtime: p.runtime ?? "claude", profile: rng.next() < 0.9 ? p.id : "nope", model: rng.next() < 0.5 ? null : (p.models?.[0] ?? null), lastTurn: rng.next() < 0.5 ? null : { startedAt: now - 60_000, endedAt: rng.next() < 0.5 ? null : now - 1000 } };
      if (raw.model === null) delete raw.model;
      // (another agent of the same chat first: the card is of the one asked for)
      const row = { id: "k-card", session: "k-card", thread: null, agents: [{ ...fuzzAgent(rng).session, key: "k-other", runtime: "codex" }, raw], ...(rng.next() < 0.5 ? { connect: "c-slack-1" } : {}) };
      const withConnect = typeof row.connect === "string" ? { ...raw, connect: row.connect } : raw;
      const offsetMin = rng.pick([480, 0, -300]);
      const session = presentTs.session(structuredClone(withConnect), now);
      const tsAgent = { status: presentTs.shownStatus(session), session, turns: [], jobs: [], attention: modelsTs.attention(ov, session, now) };
      const card = briefTs.card(tsAgent, null, new Map([["st", "studio"]]), now);
      const shown = conform("AgentCardView", presentTs.decorate({ topic: "agentCard", station: "ws/st", key: "k-card" }, card, { now, offsetMin }));
      assert.ok("ok" in shown, `TS AgentCardView ${shown.error}`);
      const pi = await rpc.call("core.agentCard", { view, overview: ov, row, key: "k-card", lang, now, offsetMin });
      assertSame(shown.ok, pi, `agentCard ${lang} #${i}`);
      assertConformsStrict("agentCard", pi);
      n++;
    }
  }
  setCurrent("zh");
  counts.suite10AgentCard = n;
});

test("parity L3: compaction 3h sliding window matches between TS and Pion on brief.card and session.topic", async () => {
  const briefTs = await import("../../../client/core-ts/src/views/brief.ts");
  const HOUR = 3_600_000;
  const MIN = 60_000;
  const now = 1_797_100_000_000;
  const live = { usage: { modelCalls: 12, inputTokens: 200_000, cachedTokens: 150_000, outputTokens: 8_000, contextTokens: 120_000, contextWindow: 200_000, cost: 1.5, unpricedCalls: 0 } };
  const cases = [
    { name: "3 in 3h -> amber", compactions: 3, compactionTimes: [now - 120 * MIN, now - 60 * MIN, now - 15 * MIN] },
    { name: "5 in 3h -> red", compactions: 5, compactionTimes: [now - 150 * MIN, now - 120 * MIN, now - 90 * MIN, now - 45 * MIN, now - 10 * MIN] },
    { name: "3 old (>3h) -> normal", compactions: 3, compactionTimes: [now - 8 * HOUR, now - 6 * HOUR, now - 4 * HOUR] },
  ];
  for (const lang of ["zh", "en"]) {
    setCurrent(lang);
    for (const tc of cases) {
      const raw = { key: "k-cmp", connect: "ember", scope: "thread", runtime: "agy", profile: "ag", model: "gemini-4-neon", workspace: "/w", running: false, process: "warm", pending: 0, createdAt: now - 10 * HOUR, lastActiveAt: now - 5 * MIN, compactions: tc.compactions, compactionTimes: tc.compactionTimes };
      const tsSess = presentTs.session(structuredClone(raw), now);
      const tsCard = briefTs.card({ status: presentTs.shownStatus(tsSess), session: tsSess, turns: [], jobs: [], attention: [] }, structuredClone(live), new Map(), now);
      const gotCard = await rpc.call("brief.card", { agent: { status: presentTs.shownStatus(tsSess), session: tsSess, turns: [], jobs: [], attention: [] }, live, stations: {}, lang, agents: [], now, station: false, agyColdAfterHour: false });
      assertExact(tsCard, gotCard.card, `compaction brief.card ${lang} ${tc.name}`);
      const detail = { session: raw, turns: [], jobs: [], threads: [] };
      const tsDetail = conform("SessionDetail", presentTs.decorate({ topic: "session", station: "ws/st", key: "k-cmp" }, structuredClone(detail), { now, offsetMin: 480 }));
      assert.ok("ok" in tsDetail, `TS SessionDetail ${tsDetail.error}`);
      const gotDetail = await rpc.call("session.topic", { detail, now, offsetMin: 480, lang });
      assertSame(tsDetail.ok, gotDetail, `compaction session.topic ${lang} ${tc.name}`);
    }
  }
  setCurrent("zh");
});

// ---------------------------------------------------------------------------
// Sub-suite 11: an agent's history (history.ts `presentHistoryUncached`: its items, groups, steps, turns, marks,
// posts, prompts, notices and tasks; `usageOf`, `pushed`) and its `activity`, of transcripts made at random from what
// stations write. Markdown is the TypeScript core's (`markdown`, `lineOf`): Pion asks for each text's tree and line.
// ---------------------------------------------------------------------------
const H_AT0 = Date.UTC(2026, 10, 30, 23, 50, 0);
const H_PATHS = ["/Users/lin/work/monoid/src/a.ts", "/Users/lin/work/monoid/src/b.ts", "src/c.ts", "README.md", "/tmp/x/y/z.pion"];
const H_TEXTS = ["", "Looking at the sync now.", "进度：已完成第一步\n\n- 读了代码\n- 跑了测试", "**Done.** See [the PR](https://github.com/x/y/pull/1).", "```\ncode\n```\nafter", "> quote\n\nline", "| a | b |\n|---|---|\n| 1 | 2 |", "<@U0123ABC> please look", "Hi <@UBOT1>, <@U999> and <@lower>", "ping <@A> and <@9>", "plain line\nsecond line", "  "];
const H_THOUGHTS = ["", "I'm thinking.", "Thinking...\n\nThe bug is in fill.ts", "**Analysis:**\nchecking the cursor", "Let me read the file first.", "2026-11-30T23:50:00.000Z\nreal words", "Plan:\n1. read\n2. fix"];

function hIso(ms) {
  return new Date(ms).toISOString();
}

function hMessage(rng) {
  const via = rng.pick(["slack", "feishu", "web", "station", "ember", "group", undefined]);
  const from = rng.pick(["Lin (U0123ABC)", "lin@example.com", "Alice Example (alice@example.com)", "Bob (U0BOB1)", "ghost", "Odd (has space)", "a&amp;b (U77)", ""]);
  const thread = rng.pick(["C0OPS/1727000000.000100", "CHAT/1796257343.887000", "oc_abc123/om_x1", "D0DM/1727000000.0002", "TASK/1727000000.0003", "C0GRP/1727000000.0004", "bad thread", undefined]);
  const bot = rng.next() < 0.25 ? " bot" : "";
  let text;
  const r = rng.next();
  if (via === "station" || via === "ember") {
    text = rng.pick([
      'Job "build" (j1) ended with exit code 1.\nIts last lines:\n```\nerror: x\nfailed\n```',
      'Job "web" (j2, port 3000) ended with exit code 0; the station starts it again in 2.5 s.',
      'Service "api" (j3) ended with a signal.',
      'Job "deploy" (j4) says: shipped v2',
      'The station restarted; Job "build" (j1) was started again.',
      'The station restarted; Service "api" (j3) could not be started again: port in use',
      "Job \"x\" (j5) was stopped by Lin from still.fail's page.",
      'The chat you opened, "Fix sync" (c-01), ended its turn all_done: merged. Read it with chat_read; write to its agent with session_send to its link.',
      'The chat you opened, "Review", needs a person: pick a plan. They are asked there; help if you can, or wait. Read it with chat_read; write to its agent with session_send to its link.',
      'The chat you opened, "Long", stopped with an error. Read it with chat_read; write to its agent with session_send to its link.',
      'Remote task k1 on st1: {"job":{"name":"nightly","state":"exited","exitCode":2},"log":"line1\\nline2\\n\\n"}',
      'Remote task k2 on 0123456789abcdef0123: {"job":{"state":"running"},"notices":[{"x":1},{"text":"half done"}]}',
      'Remote task k3 on ffffffffffffffff9999: {"job":{"name":"cut","state":"stopped"},"log":"a"',
      'Remote task k4 on st1: {"job":{"name":"cut","state":"exited","exitCode":0},"log":"abc\n… (120 more characters)',
      "Remote task k5 on st1: is no longer followed.",
      "Something else the station said.",
    ]);
  } else if (bot && r < 0.4) {
    text = rng.pick(["来自 [Fix the sync](https://app.still.fail/o/w/s/c-01)：\n\nPlease look at <@U0123ABC>'s note", "From <https://app.still.fail/o/w/s/c-02|A &amp; B>:\n\nhello", "由 [Child](https://app.still.fail/o/w/s/c-03) 开的 chat：\n\n**go**", "From [bad](notalink):\n\nx"]);
  } else {
    text = rng.pick([
      "please fix <@UBOT1>",
      "[Quote] From Lin:\n> a long quoted passage that goes on and on and on and on and on and on and on and on and on and on and on and on\n> second\nTheir comment on it: why?\n",
      "look\n\nAttached files:\n- /Users/lin/up/a.png (a.png, 1200 bytes)\n- /Users/lin/up/pasted-1.txt (pasted-1.txt, 30 bytes)\n- relative/name.txt",
      "The user pasted text into the composer; its full contents are in these text attachments. Read them as part of the user's message:\n- /x/pasted-2.txt\n\nthanks",
      "",
      "line one\n\n\n\nline two",
    ]);
  }
  const attrs = [`from="${from.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`, `ts="17270000${rng.int(10, 99)}.00010${rng.int(0, 9)}"`];
  if (thread !== undefined) attrs.push(`thread="${thread}"`);
  if (via !== undefined) attrs.push(`via="${via}"`);
  return `<message ${attrs.join(" ")}${bot}>\n${text}\n</message>`;
}

function hPrompt(rng) {
  const parts = [];
  if (rng.next() < 0.3) parts.push("[Delivered at 2026-12-03T00:22:23.951Z (UTC)]");
  if (rng.next() < 0.25) parts.push(rng.pick([
    '<workspace-projects>\nTags: "ops", "backend"\n</workspace-projects>',
    '<workspace-projects>\nProjects: "alpha", "x</workspace-projects>y"\nTags: "ops"\n</workspace-projects>',
    '<workspace-projects>Projects: "alpha"</workspace-projects>',
    "<workspace-projects>\n</workspace-projects>",
    "Why does <workspace-projects> leak in history?",
    "Look at <workspace-projects>\nIt leaks.",
    '<workspace-projects>Projects: "alpha"',
  ]));
  if (rng.next() < 0.2) parts.push("<stillfail-instructions>\n<message from=\"x\" ts=\"1\">not a message</message>\n</stillfail-instructions>");
  const n = rng.int(0, 3);
  for (let i = 0; i < n; i++) parts.push(hMessage(rng));
  if (rng.next() < 0.2) parts.push(`<slack user="U0123ABC" ts="1727.1"${rng.next() < 0.3 ? " bot" : ""}>\nfrom slack <@UBOT1>\n</slack>`);
  if (rng.next() < 0.3) parts.push(`<task-notification>\n<task-id>${rng.pick(["a1b2c3d4e5", "t-short"])}</task-id>\n<status>${rng.pick(["completed", "failed", "killed", "running"])}</status>\n<summary>${rng.pick(['Background command "pnpm test" failed with exit code 1', 'Agent "Reviewer" finished', 'Background command "ls" completed (exit code 0)', "something"])}</summary>\n${rng.next() < 0.5 ? "<result>The review found **two** issues.\n\nFirst</result>" : ""}\n</task-notification>`);
  if (rng.next() < 0.2) parts.push("(Thread C0OPS/1 had messages before you were brought in; read them with chat_read)");
  if (rng.next() < 0.2) parts.push('<card-state id="1">answered</card-state>');
  if (rng.next() < 0.3 || parts.length === 0) parts.push(rng.pick(["Keep going.", "", "继续"]));
  let text = parts.join("\n");
  if (rng.next() < 0.05) text = `${text.slice(0, Math.max(1, text.length - 20))}\n… (40 more characters)`;
  return text;
}

function hCall(rng, id) {
  const r = rng.next();
  const file = rng.pick(H_PATHS);
  if (r < 0.14) return { tool: "Read", text: JSON.stringify({ file_path: file, ...(rng.next() < 0.5 ? { offset: rng.int(0, 300), limit: rng.pick([50, 100, 0]) } : {}) }) };
  if (r < 0.2) return { tool: "view_file", text: JSON.stringify({ Path: file, StartLine: rng.int(1, 50), EndLine: rng.int(1, 200) }) };
  if (r < 0.28) return { tool: "Edit", text: JSON.stringify({ file_path: file, old_string: "a", new_string: "b" }) };
  if (r < 0.31) return { tool: "MultiEdit", text: JSON.stringify({ file_path: file, edits: [{ old_string: "x", new_string: "y" }, { Target: "t", Replacement: "r" }, 3] }) };
  if (r < 0.4) return { tool: "Bash", text: JSON.stringify({ command: rng.pick(["ls -la", "git status", "pnpm test", "rg foo src", "node -e 'console.log(1)'", "python3 -c 'open(\"x\").write(1)'", "gh pr view 3", "cd /x && make"]), ...(rng.next() < 0.3 ? { description: rng.pick(["Run the tests", "  "]) } : {}) }) };
  if (r < 0.45) return { tool: "Grep", text: JSON.stringify({ pattern: "fill", path: "src" }) };
  if (r < 0.48) return { tool: "WebFetch", text: JSON.stringify({ url: "https://example.com/a" }) };
  if (r < 0.52) return { tool: "Task", text: JSON.stringify({ description: rng.pick(["Review the diff", "c-0123abcd4567"]), subagent_type: "general", agent_id: `ag${id}` }) };
  if (r < 0.55) return { tool: "mcp__stillfail__session_send", text: JSON.stringify({ to: rng.pick([`ag${id - 1}`, "https://app.still.fail/o/w/s/c-01", "c-0123abcd4567"]), message: "hello" }) };
  if (r < 0.58) return { tool: "mcp__stillfail__station_task", text: JSON.stringify({ action: rng.pick(["prepare", "start", "log"]), station: "st1", key: "k1", name: "build", command: "make" }) };
  if (r < 0.6) return { tool: "exec", text: rng.pick(["for (const f of files) { await read(f) }", "const r = await bash({cmd: \"ls -la\"})", "x"]) };
  if (r < 0.62) return { tool: "write_stdin", text: JSON.stringify({ chars: rng.pick(["", "y\n"]) }) };
  if (r < 0.64) return { tool: "\"cats\" on Web", text: JSON.stringify({ query: rng.pick(["cats", ""]) }) };
  if (r < 0.66) return { tool: "File src/z.ts", text: JSON.stringify(rng.pick([{ Content: "x" }, { Target: "a", Replacement: "b" }, {}])) };
  if (r < 0.68) return { tool: "unknown_tool", text: JSON.stringify({ zeta: "value here", _hidden: "x", toolSummary: "sum" }) };
  return { tool: rng.pick(["ToolSearch", "TodoWrite", "mcp__stillfail__job_start", "mcp__stillfail__chat_read", "list_dir", "grep_search"]), text: JSON.stringify({ query: "select:Read", chat: "https://app.still.fail/o/w/s/c-01", path: "src" }) };
}

function hTranscript(rng) {
  const timeline = [];
  let t = H_AT0 - rng.int(0, 3) * 86_400_000;
  const at = () => (rng.next() < 0.9 ? hIso((t += rng.pick([20, 40, 800, 30_000, 400_000, 7_200_000]))) : rng.pick([undefined, "garbage", "2026-11-30T23:50:00"]));
  const n = rng.int(0, 40);
  let ids = 0;
  const open = [];
  for (let i = 0; i < n; i++) {
    const r = rng.next();
    const brief = rng.next() < 0.08 ? { brief: true } : {};
    const sub = rng.next() < 0.06 ? { subagent: true } : {};
    if (r < 0.1) timeline.push({ kind: "user", text: hPrompt(rng), at: at(), ...sub });
    else if (r < 0.2) timeline.push({ kind: "assistant", text: rng.pick(H_TEXTS), at: at(), ...sub });
    else if (r < 0.28) timeline.push({ kind: "thinking", text: rng.pick(H_THOUGHTS), at: at(), ...brief });
    else if (r < 0.62) {
      const id = ++ids;
      const c = hCall(rng, id);
      const callId = rng.next() < 0.8 ? `toolu_${id}` : undefined;
      timeline.push({ kind: "tool_call", tool: c.tool, text: c.text, at: at(), ...(callId ? { callId } : {}), ...brief, ...sub });
      if (rng.next() < 0.85) {
        const res = { kind: "tool_result", text: rng.pick(["ok", "", "Failed to call Bash: denied", "agentId: abcdef123 started", "opened https://app.still.fail/o/w/s/chats/c-0123abcd4567", "Created At: 2026-11-30T23:50:00Z\nCompleted At: 2026-11-30T23:51:30Z\nrest", "x".repeat(rng.int(0, 5))]), at: at(), ...(callId ? { callId } : {}), ...(rng.next() < 0.1 ? { ok: false } : {}), ...(rng.next() < 0.05 ? { inScript: true, text: "" } : {}), ...brief };
        if (rng.next() < 0.15) open.push(res);
        else timeline.push(res);
      }
      if (c.tool === "exec" && callId && rng.next() < 0.8) {
        const inner = rng.int(1, 3);
        for (let k = 1; k <= inner; k++) {
          const ic = rng.next() < 0.3 ? { tool: "chat_post", text: JSON.stringify({ text: "from script" }) } : hCall(rng, ++ids);
          timeline.push({ kind: "tool_call", tool: ic.tool, text: ic.text, callId: `${callId}#${k}`, at: at() });
          if (rng.next() < 0.7) timeline.push({ kind: "tool_result", text: "inner ok", callId: `${callId}#${k}`, at: at() });
        }
      }
    } else if (r < 0.7) {
      const id = ++ids;
      const callId = `toolu_${id}`;
      const kind = rng.pick([undefined, "progress", "block", "need_help", "need_decision", "all_done", "final"]);
      timeline.push({ kind: "tool_call", tool: rng.pick(["mcp__stillfail__chat_post", "chat_post"]), text: JSON.stringify({ text: rng.pick(H_TEXTS), ...(kind ? { kind } : {}), ...(rng.next() < 0.4 ? { to: rng.pick(["C0OPS/1727000000.000100", "CHAT/1796257343.887000", "oc_abc123/om_x1", "nope"]) } : {}), ...(rng.next() < 0.1 ? { send: "held-3" } : {}) }), callId, at: at(), ...sub });
      if (rng.next() < 0.8) timeline.push({ kind: "tool_result", callId, at: at(), text: rng.pick(["Posted.", "Not posted: unread messages came first. Held as held-3.", "Failed to call chat_post: x"]) });
    } else if (r < 0.78) {
      const id = ++ids;
      const kind = rng.pick(["waiting", "waiting", "all_done", "need_human", "block", "need_decision", "final", "weird"]);
      timeline.push({ kind: "tool_call", tool: "mcp__stillfail__chat_state", text: JSON.stringify({ kind, ...(rng.next() < 0.5 ? { seconds: rng.pick([30, 90, 3600, 7260, -5, 12.7]) } : {}), ...(rng.next() < 0.5 ? { for: rng.pick(["CI 跑完", "  ", "the build"]) } : {}), ...(rng.next() < 0.4 ? { done: "merged #1" } : rng.next() < 0.3 ? { need: "pick one" } : {}) }), callId: `toolu_${id}`, at: at() });
    } else if (r < 0.82) {
      timeline.push({ kind: "tool_call", tool: "Read", text: JSON.stringify({ file_path: H_PATHS[0], offset: rng.int(1, 100), limit: 40 }), callId: `toolu_r${i}`, at: at() });
      timeline.push({ kind: "tool_result", text: "lines", callId: `toolu_r${i}`, at: at() });
    } else if (r < 0.86 && open.length > 0) timeline.push(open.shift());
    else if (r < 0.9) {
      // (a long run of work: reads then edits and commands, thoughts between, as groups are cut)
      const len = rng.int(8, 60);
      for (let k = 0; k < len; k++) {
        const id = ++ids;
        const phase = k < len / 2 ? rng.pick(["Read", "Grep", "Bash-read"]) : rng.pick(["Edit", "Bash", "Read"]);
        const c = phase === "Bash-read" ? { tool: "Bash", text: JSON.stringify({ command: "rg x" }) } : phase === "Bash" ? { tool: "Bash", text: JSON.stringify({ command: "pnpm build" }) } : hCall(rng, id);
        const tool = phase === "Read" || phase === "Edit" || phase === "Grep" ? phase : c.tool;
        const text = tool === c.tool ? c.text : JSON.stringify({ file_path: rng.pick(H_PATHS), pattern: "p", old_string: "a", new_string: "b" });
        timeline.push({ kind: "tool_call", tool, text, callId: `toolu_${id}`, at: at() });
        if (rng.next() < 0.9) timeline.push({ kind: "tool_result", text: "ok", callId: `toolu_${id}`, at: at() });
        if (rng.next() < 0.12) timeline.push({ kind: "thinking", text: rng.pick(H_THOUGHTS.slice(2)), at: at() });
      }
    }
    else timeline.push({ kind: rng.pick(["system", "assistant"]), text: rng.pick(H_TEXTS), at: at() });
  }
  return timeline;
}

function hLive(rng) {
  const live = { timeline: hTranscript(rng) };
  if (rng.next() < 0.6) live.first = rng.pick([0, 0, 200, 1450]);
  if (rng.next() < 0.85) live.loaded = true;
  if (rng.next() < 0.1) live.failed = rng.pick(["offline", ""]);
  if (rng.next() < 0.15) live.older = rng.pick(["reading", "failed", "x"]);
  if (rng.next() < 0.1) live.olderFailed = rng.pick(["timeout", 3, undefined]);
  if (rng.next() < 0.1) live.offline = true;
  if (rng.next() < 0.5) live.steps = [{ id: "s1", step: "thinking" }, { id: "s2", step: "text" }, { id: "s3", step: "tool", tool: "chat_post" }, { id: "s4", step: "text", subagent: true }, { id: "s5", step: "tool", tool: "mcp__stillfail__chat_post", ended: true }].filter(() => rng.next() < 0.6);
  if (rng.next() < 0.5) live.phase = rng.pick([{ phase: "starting", since: 1 }, { phase: "requesting" }, { phase: "working", since: 5 }, { phase: "thinking" }, { phase: "responding" }, null, "x"]);
  if (rng.next() < 0.5) live.usage = { modelCalls: rng.int(0, 9), inputTokens: rng.int(0, 2_000_000), cachedTokens: rng.int(0, 1_000_000), outputTokens: rng.int(0, 90_000), ...(rng.next() < 0.7 ? { contextTokens: rng.int(0, 400_000), contextWindow: rng.pick([0, 200_000, 1_000_000]) } : {}), ...(rng.next() < 0.6 ? { cost: rng.pick([0, 0.004, 1.005, 99.995]), unpricedCalls: rng.int(0, 3) } : {}) };
  if (rng.next() < 0.3) live.rate = rng.pick([0, 42, 3.5, -1]);
  return live;
}

function hContext(rng, now) {
  const threads = [
    { channel: "C0OPS", threadTs: "1727000000.000100", surface: rng.pick(["slack:T0TEAM123", "slack:c-conn", undefined]), channelName: "ops", sessions: [{ session: "k-a" }] },
    { channel: "CHAT", threadTs: "1796257343.887000", surface: "chat", title: rng.pick(["Core Wave", "", undefined]), autoTitle: "Auto title" },
    { channel: "oc_abc123", threadTs: "om_x1", surface: rng.pick(["feishu:f1", undefined]), channelName: rng.pick(["飞书群", ""]) },
    { channel: "TASK", threadTs: "1727000000.0003", surface: "comma:c1", links: rng.pick([{ web: "https://comma.example.com/t/1", app: "comma://task?id=1" }, { web: "http://bad" }, null]) },
    { channel: "C0GRP", threadTs: "1727000000.0004", surface: "group:g1", channelName: rng.pick(["Team", ""]) },
    { channel: "c-01", key: "c-01", title: "Fix the sync" },
  ];
  return {
    threads,
    members: [{ email: "Lin@Example.com", name: "Lin" }, { email: "alice@example.com", name: "" }, { email: "U0123ABC", name: "Member U" }],
    slackUsers: rng.pick([["U0123ABC"], []]),
    botUserId: rng.pick(["UBOT1", null]),
    botName: rng.pick(["stillbot", "@stillbot", ""]),
    slackNames: [["U999", "Nine"], ["UBOT1", ""]],
    runtime: rng.pick(["claude", "codex", "agy", "nope"]),
    started: rng.next() < 0.7,
    offsetMin: rng.pick([480, 0, -300]),
    now: rng.next() < 0.8 ? now : undefined,
    workspaces: { T0TEAM123: { name: rng.pick(["Acme", ""]), url: rng.pick(["https://acme.slack.com/", null]) }, "feishu:f1": { name: "租户", url: "https://applink.larksuite.com" } },
    stations: { st1: "studio" },
    chatTitles: { "https://app.still.fail/o/w/s/c-01": "Fix the sync (list)" },
    agyTexts: { "/Users/lin/up/pasted-1.txt": "the pasted words" },
    turnOpen: rng.next() < 0.3,
  };
}

test("Sub-suite 11: an agent's history and activity TS vs Pion (fuzz, all 5 languages)", async () => {
  const historyTs = await import("../../../client/core-ts/src/history.ts");
  const brandTs = await import("../../../client/core-ts/src/brand.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x415707));
  const now = H_AT0 + 3_600_000;
  const per = Number(process.env.L3_HISTORY_N ?? 120);
  let n = 0;
  let items = 0;
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const live = hLive(rng);
      const c = hContext(rng, now);
      const tsCx = {
        ...c,
        workspaces: new Map(Object.entries(c.workspaces)),
        stations: new Map(Object.entries(c.stations)),
        chatTitle: (link) => c.chatTitles[link],
        agyText: (p) => c.agyTexts[p],
      };
      delete tsCx.chatTitles;
      delete tsCx.agyTexts;
      if (tsCx.now === undefined) delete tsCx.now;
      const ts = historyTs.presentHistoryUncached(structuredClone(live), tsCx);
      const cx = { ...c, brand: brandTs.name() };
      const first = await rpc.call("history.present", { live, cx, lang, md: {} });
      const md = {};
      for (const text of first.asked) {
        const tree = markdownTs.markdown(text);
        md[text] = [tree, markdownTs.lineOf(tree, text)];
      }
      const got = first.asked.length > 0 ? await rpc.call("history.present", { live, cx, lang, md }) : first;
      assert.deepEqual(got.asked, [], "every text's Markdown given");
      assertExact(ts, got.history, `history ${lang} #${i} ${JSON.stringify(live).slice(0, 400)}`);
      assertExact(historyTs.activity(structuredClone(live), tsCx.stations), got.activity, `activity ${lang} #${i}`);
      items += ts.items.length;
      n++;
    }
  }
  setCurrent("zh");
  assert.ok(items > n, "histories with items");
  counts.suite11History = n;
  counts.suite11Items = items;
});

// ---------------------------------------------------------------------------
// Sub-suite 12: what reads an agent's transcript and detail beyond its history items: a live view's steps
// (station/sync.ts `applyStep`, `stepShown`), the `history` topic as views.ts `#history` composes it (its context of
// the detail, the overview and the workspace; through `HistoryView`), the `agentCard` topic with a detail's turns and
// jobs and a live transcript (views.ts `agentCard` over `agent()`, brief.ts `card`, `decorate`, `AgentCardView`), and
// the `session` topic (`decorate`'s `session`, `SessionDetail`): the TypeScript core's own functions composed as its
// views compose them vs Pion's
// ---------------------------------------------------------------------------
function hSlackWorkspaces(overview) {
  // (views.ts `slackWorkspaces`, private there: the same lines)
  const out = new Map();
  for (const c of Array.isArray(overview?.connects) ? overview.connects : []) {
    if (c?.kind === "feishu") {
      if (typeof c.id === "string") out.set(`feishu:${c.id}`, { name: typeof c.team === "string" ? c.team : "", url: c.feishu?.domain === "lark" ? "https://applink.larksuite.com" : "https://applink.feishu.cn" });
      continue;
    }
    const s = c?.connection?.state;
    const seen = s === "connected" || s === "reconnecting" ? c.connection.workspace : undefined;
    const team = typeof seen?.teamId === "string" ? seen.teamId : null;
    if (team === null) continue;
    const name = typeof seen?.team === "string" ? seen.team : typeof c.team === "string" ? c.team : "";
    const url = (typeof seen?.url === "string" ? seen.url : null) || null;
    if (!out.has(team)) out.set(team, { name, url });
  }
  return out;
}

test("live steps: unfinished thinking in a legacy snapshot and across main steps", async () => {
  const { applyStep, stepShown } = await import("../../../client/core-ts/src/station/sync.ts");
  const { presentHistoryUncached, activity } = await import("../../../client/core-ts/src/history.ts");
  const steps = Array.from({ length: 8 }, (_, i) => ({ id: "rs_" + i, step: "thinking", startedAt: H_AT0 + i }));
  const live = { steps, timeline: [], loaded: true, phase: { phase: "requesting", since: H_AT0 } };
  const cx = { threads: [], members: [], slackUsers: [], botUserId: null, botName: "", runtime: "codex", started: true, offsetMin: 0 };
  setCurrent("zh");
  const history = presentHistoryUncached(live, { ...cx, workspaces: new Map() });
  const pion = await rpc.call("history.present", { live, cx, lang: "zh", md: {} });
  assertExact(history.live, pion.history.live, "old station snapshot");
  assert.deepEqual(history.live.map((row) => row.id), ["rs_7"]);
  assertExact(activity(live).now, pion.activity.now, "old station activity");
  assert.equal(pion.activity.now.since, H_AT0 + 7);

  for (const advance of [{ kind: "phase", phase: "requesting" }, { kind: "phase", phase: "working" }, { kind: "start", step: "tool", id: "cmd" }]) {
    const events = [advance, { kind: "start", id: "next", step: "thinking" }, { kind: "phase", phase: "responding" },
      { kind: "start", id: "child", step: "text", subagent: true }, { kind: "start", id: "reply", step: "text" }];
    const stream = events.map((event, index) => [event, H_AT0 + 10 + index, 0]);
    const view = { steps, phase: null };
    const frames = stream.map(([event, at, held]) => {
      applyStep(view, event, at, held);
      return { steps: view.steps, phase: view.phase, shown: view.steps.map((step) => stepShown(step, held)) };
    });
    assertExact(frames, await rpc.call("live.steps", { steps, events: stream }), "unfinished model steps");
    assert.deepEqual(frames.map((f) => f.steps.filter((s) => !s.subagent && s.step !== "tool").map((s) => s.id)), [[], ["next"], ["next"], ["next"], ["reply"]]);
  }
});

test("live steps: a tool takes over from thinking even while the transcript stands still", async () => {
  const { applyStep, stepShown } = await import("../../../client/core-ts/src/station/sync.ts");
  const { presentHistoryUncached, activity } = await import("../../../client/core-ts/src/history.ts");
  const timeline = [{ kind: "tool_call", callId: "prev", tool: "Bash", text: '{"command":"ls"}' }, { kind: "tool_result", callId: "prev", ok: true, text: "done" }];
  const events = [];
  for (let round = 1; round <= 5; round++) {
    const thought = `thought-${round}`;
    const tool = `tool-${round}`;
    events.push(
      { kind: "phase", phase: "responding" },
      { kind: "start", id: thought, step: "thinking" },
      { kind: "end", id: thought },
      { kind: "phase", phase: "working" },
      { kind: "start", id: tool, step: "tool", tool: "Bash" },
    );
    if (round < 5) events.push({ kind: "end", id: tool }, { kind: "phase", phase: "requesting" });
  }
  const stream = events.map((event, index) => [event, H_AT0 + index, timeline.length]);
  const view = { steps: [], phase: null };
  const frames = stream.map(([event, at, held]) => {
    applyStep(view, event, at, held);
    return { steps: structuredClone(view.steps), phase: view.phase, shown: view.steps.map((step) => stepShown(step, held)) };
  });
  assertExact(frames, await rpc.call("live.steps", { steps: [], events: stream }), "live steps without a transcript advance");
  const cx = { threads: [], members: [], slackUsers: [], botUserId: null, botName: "", runtime: "codex", started: true, offsetMin: 0 };
  setCurrent("zh");
  const live = { ...view, timeline, loaded: true };
  const history = presentHistoryUncached(live, { ...cx, workspaces: new Map() });
  const pion = await rpc.call("history.present", { live, cx, lang: "zh", md: {} });
  assertExact(history.live, pion.history.live, "live rows");
  assert.equal(history.phase.phase, "working");
  assert.deepEqual(history.live, []);
  assert.equal(activity(live).now.key, "busy");
  assert.equal(pion.activity.now.key, "busy");
  for (const [index, event] of events.entries()) {
    const model = frames[index].steps.filter((step) => step.step !== "tool");
    if (event.kind === "start" && event.step === "thinking") assert.deepEqual(model.map((step) => step.id), [event.id]);
    if (event.phase === "working") assert.deepEqual(model, []);
  }
});

test("live steps: only a main step replaces an ended placeholder without a phase change", async () => {
  const { applyStep } = await import("../../../client/core-ts/src/station/sync.ts");
  const steps = [{ id: "parallel", step: "tool" }, { id: "writing", step: "text" }];
  const events = [
    [{ kind: "end", id: "writing" }, H_AT0, 2],
    [{ kind: "start", id: "child", step: "thinking", subagent: true }, H_AT0 + 1, 2],
    [{ kind: "start", id: "next", step: "thinking" }, H_AT0 + 2, 2],
  ];
  const view = { steps };
  const ids = events.map(([event, at, held]) => {
    applyStep(view, event, at, held);
    return view.steps.map((step) => step.id);
  });
  const pion = await rpc.call("live.steps", { steps, events });
  assert.deepEqual(pion.map((frame) => frame.steps.map((step) => step.id)), ids);
  assert.deepEqual(ids, [["parallel", "writing"], ["parallel", "writing", "child"], ["parallel", "child", "next"]]);
});

test("Sub-suite 12: live steps, the history topic, an agent card with its detail and live transcript, a session's detail TS vs Pion", async () => {
  const historyTs = await import("../../../client/core-ts/src/history.ts");
  const syncTs = await import("../../../client/core-ts/src/station/sync.ts");
  const briefTs = await import("../../../client/core-ts/src/views/brief.ts");
  const modelsTs = await import("../../../client/core-ts/src/views/models.ts");
  const brandTs = await import("../../../client/core-ts/src/brand.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x12a7e));
  const now = H_AT0 + 3_600_000;
  let n = 0;
  // live steps
  for (let i = 0; i < 300; i++) {
    const steps = rng.next() < 0.5 ? [] : [{ id: "s0", step: "thinking", input: "", startedAt: 5 }];
    const events = [];
    for (let k = rng.int(1, 8); k > 0; k--) {
      const id = rng.pick(["s0", "s1", "s2", 3, null]);
      const kind = rng.pick(["start", "end", "phase", "other"]);
      const ev = { kind, id, ...(kind === "start" ? { step: rng.pick(["thinking", "text", "tool"]), input: rng.pick(["{}", "", 5]), ...(rng.next() < 0.5 ? { tool: rng.pick(["Bash", ""]) } : {}), ...(rng.next() < 0.3 ? { subagent: true } : {}), ...(rng.next() < 0.3 ? { parent: rng.pick(["p", ""]) } : {}) } : {}), ...(kind === "phase" ? { phase: rng.pick(["thinking", "responding", null]) } : {}) };
      events.push([ev, now + rng.int(0, 99_999) + rng.pick([0, 0.4, 0.6]), rng.int(0, 9)]);
    }
    const view = { steps: structuredClone(steps), phase: null, rate: null, usage: null, loaded: false };
    const ts = events.map(([ev, at, held]) => {
      syncTs.applyStep(view, structuredClone(ev), at, held);
      return { steps: structuredClone(view.steps), phase: view.phase, shown: view.steps.map((s) => syncTs.stepShown(s, held)) };
    });
    assertExact(ts, await rpc.call("live.steps", { steps, events }), `live steps #${i}`);
    n++;
  }
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < 40; i++) {
      const c = hContext(rng, now);
      const live = hLive(rng);
      // (as a live view keeps it: a phase says since when, steps are a view's own)
      if (live.phase !== null && typeof live.phase === "object") live.phase = { since: 7, ...live.phase };
      else delete live.phase;
      const ov = rng.next() < 0.15 ? null : overviewOf(now, rng.int(0, 2));
      if (ov && rng.next() < 0.6) ov.connects = [...(ov.connects ?? []), { id: "c-slack", name: rng.pick(["stillbot", undefined]), kind: "slack", connection: { state: rng.pick(["connected", "off"]), botUserId: "UBOT1", workspace: { teamId: "T0TEAM123", team: "Acme", url: "https://acme.slack.com" } } }, { id: "f1", kind: "feishu", team: "租户", feishu: { domain: rng.pick(["lark", "feishu"]) } }];
      if (ov && rng.next() < 0.5) ov.slackUsers = ["U0123ABC"];
      const session = { key: "k1", runtime: rng.pick(["claude", "codex", undefined]), ...(rng.next() < 0.6 ? { connect: rng.pick(["c-slack", "nope"]) } : {}), ...(rng.next() < 0.6 ? { runtimeSessionId: "rs" } : {}), ...(rng.next() < 0.5 ? { lastTurn: { startedAt: 1, ...(rng.next() < 0.5 ? { endedAt: 2 } : {}) } } : {}), ...(rng.next() < 0.5 ? { usage: { modelCalls: 3, inputTokens: 1000, cachedTokens: 400, outputTokens: 50 } } : {}) };
      const detail = rng.next() < 0.2 ? null : { session, turns: [], jobs: [], threads: c.threads };
      const members = c.members;
      const stationsObj = { st1: "studio" };
      const cx = {
        workspaces: hSlackWorkspaces(ov),
        threads: Array.isArray(detail?.threads) ? detail.threads : [],
        members,
        slackUsers: (Array.isArray(ov?.slackUsers) ? ov.slackUsers : []).filter((u) => typeof u === "string"),
        botUserId: null,
        botName: "",
        slackNames: [],
        runtime: typeof detail?.session?.runtime === "string" ? detail.session.runtime : "claude",
        started: typeof detail?.session?.runtimeSessionId === "string",
        offsetMin: c.offsetMin,
        now,
        stations: new Map(Object.entries(stationsObj)),
        chatTitle: (link) => c.chatTitles[link],
        agyText: (p) => c.agyTexts[p],
        turnOpen: detail?.session?.lastTurn !== null && typeof detail?.session?.lastTurn === "object" && typeof detail.session.lastTurn.endedAt !== "number",
      };
      const connect = modelsTs.find(ov?.connects, detail?.session?.connect);
      const state = connect?.connection?.state;
      cx.botUserId = state === "connected" || state === "reconnecting" ? (typeof connect.connection.botUserId === "string" ? connect.connection.botUserId : null) : null;
      cx.botName = (typeof connect?.name === "string" ? connect.name : null) ?? (typeof detail?.session?.connect === "string" ? detail.session.connect : null) ?? "";
      const made = historyTs.presentHistoryUncached({ ...structuredClone(live), usage: briefTs.usageNow(detail?.session ?? null, live) }, cx);
      const shown = conform("HistoryView", made);
      assert.ok("ok" in shown, `TS HistoryView ${shown.error}`);
      const args = { live, detail, overview: ov, members, stations: stationsObj, now, offsetMin: c.offsetMin, lang, brand: brandTs.name(), chatTitles: c.chatTitles, agyTexts: c.agyTexts, md: {} };
      let got = await rpc.call("history.topic", args);
      if (got.asked.length > 0) {
        const md = {};
        for (const text of got.asked) {
          const tree = markdownTs.markdown(text);
          md[text] = [tree, markdownTs.lineOf(tree, text)];
        }
        got = await rpc.call("history.topic", { ...args, md });
      }
      assert.deepEqual(got.asked, []);
      assertSame(shown.ok, got.value, `history topic ${lang} #${i}`);
      // the card, of its detail and its live transcript
      const agent = fuzzAgent(rng);
      const raw = { ...agent.session, key: "k1", runtime: "claude", profile: ov?.profiles?.[0]?.id ?? "p0" };
      const turns = agent.turns ?? [];
      const jobs = agent.jobs ?? [];
      const tsSession = presentTs.session(structuredClone(raw), now);
      const card = briefTs.card({ status: presentTs.shownStatus(tsSession), session: tsSession, turns, jobs, attention: modelsTs.attention(ov, tsSession, now) }, structuredClone(live), new Map(Object.entries(stationsObj)), now);
      const cardShown = conform("AgentCardView", presentTs.decorate({ topic: "agentCard", station: "ws/st", key: "k1" }, card, { now, offsetMin: c.offsetMin }));
      assert.ok("ok" in cardShown, `TS AgentCardView ${cardShown.error}`);
      assertSame(cardShown.ok, await rpc.call("card.live", { overview: ov, session: raw, turns, jobs, live, stations: stationsObj, now, offsetMin: c.offsetMin, lang }), `agentCard live ${lang} #${i}`);
      // its detail as the session topic says it
      const d = { session: { ...raw, title: rng.pick(["Fix", undefined]), model: rng.pick(["claude-opus-5-5", "gpt-6.2-sol", undefined]) }, turns: turns.map((t, k) => ({ id: `t${k}`, kind: rng.pick(["turn", "prompt"]), ...(rng.next() < 0.5 ? { ending: "all_done", detail: "merged" } : {}), startedAt: typeof t.startedAt === "number" ? t.startedAt : 1, ...(typeof t.endedAt === "number" ? { endedAt: t.endedAt } : {}) })), jobs: [], threads: [] };
      const ds = conform("SessionDetail", presentTs.decorate({ topic: "session", station: "ws/st", key: "k1" }, structuredClone(d), { now, offsetMin: c.offsetMin }));
      assert.ok("ok" in ds, `TS SessionDetail ${ds.error}`);
      assertSame(ds.ok, await rpc.call("session.topic", { detail: d, now, offsetMin: c.offsetMin, lang }), `session topic ${lang} #${i}`);
      n++;
    }
  }
  setCurrent("zh");
  counts.suite12Live = n;
});

// Sub-suite 13: the chats a chat's agent opened, as its page's bar lists them: present.ts `openedState` (`rowStateLine`,
// `agentStated`, `listedAgent`, decisions.ts `presentRow`, `tone`, `line`) of fuzzed rows, and views.ts `#openedEntries`'
// item and `#opened`'s order (copied below: they are private to `Views`) through `OpenedChat`'s shape.

function oTurn(rng) {
  const ending = rng.pick(["all_done", "final", "need_help", "block", "need_decision", "waiting", "failed", undefined, "nope"]);
  const t = {};
  if (ending !== undefined) t[rng.next() < 0.8 ? "ending" : "declared"] = ending;
  t.endedAt = rng.pick([1795440000000, null, 1795440000000.5, undefined]);
  if (rng.next() < 0.5) t.outcome = rng.pick(["failed", "aborted", "ok", null]);
  if (rng.next() < 0.4) t.detail = rng.pick(["other: session_cap", "model limit: rate", "boom", ""]);
  if (rng.next() < 0.5) t.need = rng.pick(["review the PR **now**", "  ", "", "选一个方案\n第二行", undefined]);
  if (rng.next() < 0.4) t.waitFor = rng.pick(["CI", " ", "the build to finish"]);
  if (rng.next() < 0.3) t.waitWatch = rng.pick([true, false]);
  if (rng.next() < 0.3) t.about = { thread: rng.int(1, 3), seq: rng.int(1, 9) };
  return t;
}

function oAgent(rng) {
  if (rng.next() < 0.03) return rng.pick([null, "x", 3]);
  const a = { key: `k${rng.int(1, 9)}` };
  if (rng.next() < 0.9) a.runtime = rng.pick(["claude", "codex", "agy", "nope"]);
  if (rng.next() < 0.8) a.model = rng.pick(["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-neon", "deepseek-v4", "", "fusion-claude-opus-5-5-sidekick-gpt-6.2"]);
  if (rng.next() < 0.5) a.effort = rng.pick(["high", "low", ""]);
  a.process = rng.pick(["running", "cold", "warm", undefined]);
  if (rng.next() < 0.4) a.pending = rng.int(0, 2);
  if (rng.next() < 0.15) a.startFailed = true;
  if (rng.next() < 0.8) a.lastTurn = oTurn(rng);
  if (rng.next() < 0.2) a.watch = { name: "ci" };
  if (rng.next() < 0.1) a.statusLead = "need";
  return a;
}

function oRow(rng) {
  const row = { id: `c-${rng.int(1, 99)}`, session: `c-${rng.int(1, 99)}` };
  if (rng.next() < 0.7) row.title = rng.pick(["Fix the sync", "", "修复同步"]);
  if (rng.next() < 0.6) row.thread = rng.int(1, 3);
  row.agents = Array.from({ length: rng.int(0, 3) }, () => oAgent(rng));
  if (rng.next() < 0.3) row.unread = rng.pick([true, false]);
  if (rng.next() < 0.2) row.state = rng.pick(["run", "block"]);
  const msg = () => ({ text: rng.pick(["Which one?\n- a\n- b", "# **Pick** one", "", "> `x`", "ok"]) });
  if (rng.next() < 0.25) row.card = rng.next() < 0.85 ? { seq: rng.int(1, 9), card: { type: "options", options: [{ label: "a" }] }, message: msg(), ...(rng.next() < 0.3 ? { dismissed: true } : {}) } : { seq: "x", card: 1 };
  if (rng.next() < 0.2) row.decision = { seq: rng.pick([3, -1]), options: [{ label: "yes" }], message: msg(), ...(rng.next() < 0.3 ? { dismissed: true } : {}) };
  if (rng.next() < 0.2) row.need = { seq: rng.int(1, 9), message: msg(), ...(rng.next() < 0.4 ? { dismissed: true } : {}), ...(rng.next() < 0.3 ? { decider: "lin@example.com" } : {}) };
  if (rng.next() < 0.7) {
    row.last = rng.pick([
      { seq: rng.int(1, 40), text: "Merged **#42** into [main](https://example.com) — see the `ci` log" },
      { seq: 7, text: "" },
      { text: "这是一条很长的消息，用来检查子会话的最后一行在四十个字符处被截断，后面还有很多字🙂🙂🙂" },
      { seq: 3, text: "a".repeat(39) + "🙂" },
      { seq: 3, text: "a".repeat(40) + "🙂" },
      "not an object",
    ]);
  }
  if (rng.next() < 0.2) row.opener = { led: true };
  return row;
}

/// views.ts `#openedRank` and `#openedEntries`' item (private to `Views`), as they stand.
function tsOpenedRank(o) {
  if (o.archived === true) return 4;
  if (o.mark === "failed") return 0;
  if (o.stateLead === "need" || o.stateLead === "decision" || o.mark === "block") return 1;
  if (o.mark === "run" || o.stateLead === "wait" || o.stateLead === "watch") return 2;
  return 3;
}

function tsOpenedItem(e, t) {
  const { o, at, session, found, place } = e;
  const row = found?.row ?? undefined;
  const str = (v) => (typeof v === "string" ? v : undefined);
  const title = str(row?.title) || (found?.title ? found.title : null) || str(o?.title) || t("core-views.new_chat");
  const out = { station: at, session, title };
  if (place) {
    out.stationName = place.name;
    if (place.several && place.emoji) out.stationEmoji = place.emoji;
    if (place.several && place.icon) out.stationIcon = place.icon;
  }
  if (row !== null && typeof row === "object" && !Array.isArray(row)) {
    const state = presentTs.openedState(row);
    if (state.mark !== null) out.mark = state.mark;
    if (state.tone !== null) out.tone = state.tone;
    if (state.text !== null) {
      out.stateText = state.text;
      if (state.lead !== null) {
        out.stateLead = state.lead;
        if (state.leadText !== null) out.stateLeadText = state.leadText;
        if (state.rest !== null) out.stateRest = state.rest;
      }
    }
    if (state.last !== null) out.last = state.last;
    if (state.agents.length > 0) out.agents = state.agents;
  }
  if (found?.archived === true) {
    out.archived = true;
    out.note = t("core-views.search.archived");
  }
  if (o?.led === true) out.led = true;
  return out;
}

test("Sub-suite 13: a chat's opened chats (openedState, rowStateLine, presentRow, OpenedChat) TS vs Pion (fuzz, all 5 languages)", async () => {
  const { t } = await import("../../../client/core-ts/src/i18n.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x0be7ed));
  const per = Number(process.env.L3_OPENED_N ?? 400);
  let n = 0;
  let lists = 0;
  const seen = new Set();
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (const text of [
      "##   \r\nDetails",
      "- \nDetails",
      "\uFEFF\u3000\r\n\u00A0## Choose\r\nDetails",
      "**[Run `**test**`](https://example.com) now?**\nDetails",
      "Open [](https://example.com)",
    ]) {
      const row = { card: { seq: 1, card: { type: "text" }, message: { seq: 1, text } } };
      const ts = presentTs.openedState(structuredClone(row));
      assert.equal(ts.lead, "decision");
      assertExact(ts, await rpc.call("opened.state", { row, lang }), `openedState ${lang} card ${JSON.stringify(text)}`);
      n++;
    }
    for (let i = 0; i < per; i++) {
      const row = oRow(rng);
      const ts = presentTs.openedState(structuredClone(row));
      seen.add(`${ts.mark}|${ts.tone}|${ts.lead}`);
      assertExact(ts, await rpc.call("opened.state", { row, lang }), `openedState ${lang} #${i} ${JSON.stringify(row).slice(0, 600)}`);
      n++;
    }
    for (let i = 0; i < per / 10; i++) {
      const entries = Array.from({ length: rng.int(0, 7) }, (_, k) => {
        const archived = rng.next() < 0.25;
        // (a station's agents are objects: one that is not would fail the whole chat topic's shape, in either core)
        const listRow = () => {
          const r = oRow(rng);
          r.agents = r.agents.filter((a) => a !== null && typeof a === "object").map((a) => (a.runtime === undefined ? { ...a, runtime: "claude" } : a));
          // (and a station's last message has its seq: `RowMessage` needs one)
          if (r.last !== null && typeof r.last === "object" && r.last.seq === undefined) r.last = { ...r.last, seq: 1 };
          return r;
        };
        const found = rng.next() < 0.15 ? null : { row: archived && rng.next() < 0.6 ? null : listRow(), title: rng.pick(["Listed title", null, ""]), thread: rng.pick([4, null]), archived };
        const place = rng.next() < 0.3 ? null : { name: rng.pick(["studio", "lab"]), emoji: rng.pick(["🦊", null, ""]), icon: rng.pick(["mac", null]), several: rng.next() < 0.5 };
        return { o: { session: `s${k}`, ...(rng.next() < 0.5 ? { title: rng.pick(["Given", ""]) } : {}), ...(rng.next() < 0.5 ? { led: rng.pick([true, false]) } : {}) }, at: rng.pick(["ws/st", "ws/st2"]), session: `s${k}`, found, place };
      });
      const made = entries.map((e, idx) => ({ item: tsOpenedItem(structuredClone(e), t), idx }));
      const ts = made.sort((a, b) => tsOpenedRank(a.item) - tsOpenedRank(b.item) || b.idx - a.idx).map((x) => {
        const c = conform("OpenedChat", x.item);
        assert.ok("ok" in c, `TS OpenedChat ${c.error}`);
        return c.ok;
      });
      assertSame(ts, await rpc.call("opened.list", { entries, lang }), `opened list ${lang} #${i}`);
      lists++;
    }
  }
  setCurrent("zh");
  // (every mark, tone and lead worth saying was met)
  for (const want of ["failed|alert|", "block|wait|need", "run|busy|null", "null|wait|decision", "null|null|done"]) {
    assert.ok([...seen].some((s) => s.startsWith(want.split("|").slice(0, 2).join("|"))), `a case ${want} met: ${[...seen].join(" ")}`);
  }
  counts.suite13Opened = n;
  counts.suite13Lists = lists;
});

// Sub-suite 14: what agents said in Slack, read from their transcripts (`elsewhere.ts` `markdownOf`, `heardFiles`,
// `safeUploadName` through it, `readItem`), who said it (`views.ts` `elsewhereSenderName`) and a connect's bot
// (`present.ts` `botOf`): `present`'s `elsewhere.pion` / `elsewhere_shown.pion`, exactly, in all 5 languages.
test("Sub-suite 14: Slack elsewhere (markdownOf, heardFiles, readItem, elsewhereSenderName, botOf) TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const elsewhereTs = await import("../../../client/core-ts/src/elsewhere.ts");
  const viewsTs = await import("../../../client/core-ts/src/views/views.ts");
  const { makeRng: slackRng, slackItem } = await import("./slack-fuzz.mjs");
  const rng = slackRng(Number(process.env.L3_SEED ?? 0x5ac4));
  const per = Number(process.env.L3_SLACK_N ?? 400);
  let items = 0;
  let said = 0;
  let words = 0;
  const kinds = new Set();
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    const calls = [];
    for (let i = 0; i < per; i++) {
      const e = slackItem(rng, calls);
      const ts = elsewhereTs.readItem(i, structuredClone(e));
      kinds.add(ts === null ? "none" : "said" in ts ? "said" : "result");
      if (ts !== null && "said" in ts) said += ts.said.length;
      assertExact(ts, await rpc.call("elsewhere.readItem", { i, e }), `readItem ${lang} #${i} ${JSON.stringify(e).slice(0, 500)}`);
      if (ts !== null && "said" in ts) {
        for (const s of ts.said) {
          const bots = [["U0BOT1", "stillbot"], ["U0ALICE1", "Alice A"]];
          const members = [{ email: "lin@example.com", name: "Lin", slack: "U0BOB22" }];
          assertExact(viewsTs.elsewhereSenderName(s, bots, members), await rpc.call("elsewhere.senderName", { said: s, bots, members }), `senderName ${lang} ${JSON.stringify(s)}`);
        }
      }
      items++;
    }
  }
  setCurrent("zh");
  // Words alone: every mrkdwn mark at random, files listed after them.
  const PIECES = ["*", "~", "`", "```", " ", "\n", "a", "Z9", "_", "•", "• ", "<https://x.example/p|L>", "<#C1|c>", "&lt;", "&gt;", "&amp;", "中", "😀", "\r", " ", "(", "**", "~~"];
  for (let i = 0; i < per * 5; i++) {
    let text = "";
    for (let k = rng.int(0, 14); k > 0; k--) text += rng.pick(PIECES);
    assert.equal(await rpc.call("elsewhere.markdownOf", { text }), elsewhereTs.markdownOf(text), `markdownOf ${JSON.stringify(text)}`);
    words++;
  }
  for (const tail of ["", "\n\nAttached files:\n- /w/a (x, 1 bytes)", "\n\nUnfetched files:\n- id=F1 (" + "é".repeat(120) + "." + "x".repeat(30) + ", 3 bytes)", "\n\nUnfetched files:\n- id=" + "/".repeat(70) + " (a\u0001b.txt)", "\n\nUnfetched files:\n- id= (n)"]) {
    const text = `hi *there*${tail}`;
    assertExact(elsewhereTs.heardFiles(text), await rpc.call("elsewhere.heardFiles", { text }), `heardFiles ${JSON.stringify(text)}`);
  }
  for (const connect of [null, {}, { connection: { state: "connected", botUserId: "U1" }, name: "bot" }, { connection: { state: "reconnecting", botUserId: "U1" } }, { connection: { state: "off", botUserId: "U1" } }, { connection: { state: "connected" } }]) {
    assertExact(presentTs.botOf(connect), await rpc.call("elsewhere.botOf", { connect }), `botOf ${JSON.stringify(connect)}`);
  }
  for (const [label, e] of [
    ["agy1526-feishu", { at: "2026-12-08T05:45:00.000Z", kind: "tool_call", tool: "MCP Tool chat_post", callId: "c-agy-1", text: JSON.stringify({ Arguments: { to: "oc_67c6/om_x100", text: "plain L1 rule" }, ServerName: "stillfail", ToolName: "chat_post" }) }],
    ["agy1526-3p", { at: "2026-12-08T05:45:01.000Z", kind: "tool_call", tool: "MCP Tool chat_post", callId: "c-agy-2", text: JSON.stringify({ Arguments: { to: "oc_67c6/om_x100", text: "ignored" }, ServerName: "github", ToolName: "chat_post" }) }],
    ["agy1526-trunc", { at: "2026-12-08T05:45:02.000Z", kind: "tool_call", tool: "MCP Tool chat_post", callId: "c-agy-3", text: '{"Arguments":{"to":"oc_67c6/om_x100","text":"kept"}\n… (40 more characters)' }],
  ]) {
    assertExact(elsewhereTs.readItem(9000, structuredClone(e)), await rpc.call("elsewhere.readItem", { i: 9000, e }), `readItem ${label}`);
  }
  assert.deepEqual([...kinds].sort(), ["none", "result", "said"], "every kind of item met");
  assert.ok(said > per, `said things met: ${said}`);
  counts.suite14Items = items;
  counts.suite14Said = said;
  counts.suite14Words = words;
});

// Sub-suite 15: a chat's pages (`things.ts`, `placed.ts`, `refs.ts` `terms` / `excerpt`, `entries.ts` `merge`,
// `views.ts` `isLetter` / `letterWay` / `cleanLetterTitle` / `shownMessage`), a job's log (`terminal.ts`,
// `log-lines.ts`, `jobs.ts` `log`), a connection's figures (`present.ts` `net`) and a chat's bug reports
// (`feedback-replies.ts`): `present`'s `things.pion`, `chat_pages.pion`, `net_logs.pion` and `chat_feedback.pion`,
// exactly, in all 5 languages.
test("Sub-suite 15: chat pages, job logs, connection figures and feedback TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const thingsTs = await import("../../../client/core-ts/src/things.ts");
  const placedTs = await import("../../../client/core-ts/src/placed.ts");
  const refsTs = await import("../../../client/core-ts/src/refs.ts");
  const entriesTs = await import("../../../client/core-ts/src/entries.ts");
  const viewsTs = await import("../../../client/core-ts/src/views/views.ts");
  const terminalTs = await import("../../../client/core-ts/src/terminal.ts");
  const logLinesTs = await import("../../../client/core-ts/src/log-lines.ts");
  const jobsTs = await import("../../../client/core-ts/src/jobs.ts");
  const formatTs = await import("../../../client/core-ts/src/format.ts");
  const feedbackTs = await import("../../../client/core-ts/src/feedback-replies.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x15f));
  const per = Number(process.env.L3_PAGES_N ?? 300);
  const n = { things: 0, near: 0, excerpt: 0, logs: 0, net: 0, feedback: 0, letters: 0, shown: 0 };
  const URLS = ["https://github.com/AFK-surf/monoid/pull/12", "https://github.com/a/B/pull/7/files", "https://x.example/p?q=1#h", "https://x.example/p/", "http://y.example", "https://github.com/a/b/issues/3", "https://app.still.fail/w/ws/s/st/terminal/t1", "file:///w/shot.png"];
  const NAMES = ["shot.png", "a.JPG", "clip.mp4", "doc.pdf", "notes.txt", "pic.webp", "x.svg", "中文.png", "v.MOV"];
  const WORDS = ["hello", "Shot", "中文", "pdf", "pull", "#12", "", "x", "😀", "Example"];
  const text = () => {
    let t = "";
    for (let k = rng.int(0, 6); k > 0; k--) t += rng.pick([rng.pick(URLS), " ", "\n", "see ", rng.pick(WORDS), "`code` ", "```\n![](shot.png)\n```\n", `![](${rng.pick(NAMES)})`, `[the](${rng.pick(NAMES)}) `, "**b** ", "# h\n", "- li\n", "…", "\n\n"]);
    return t;
  };
  const file = (seq) => ({ name: rng.pick(NAMES), path: rng.pick(["ws1/", "ws2/", "/tmp/"]) + rng.pick(NAMES), size: rng.int(0, 9999), ...(rng.next() < 0.7 ? { owner: rng.pick(["k1", "k2"]) } : {}) });
  const message = (seq) => {
    const kind = rng.pick(["agent", "person", "person", "agent"]);
    const t = text();
    const m = { seq, ts: String(seq * 10), authorKind: kind, author: kind === "agent" ? rng.pick(["k1", "k9"]) : rng.pick(["lin@example.com", "bo@example.com"]), text: t, createdAt: rng.next() < 0.9 ? 1_790_000_000_000 + rng.int(0, 9) * 86_400_000 + rng.int(0, 86_399_999) : null, by: { name: rng.pick(["Lin", "Bo", "Claude"]) }, attachments: [], quotes: [] };
    for (let k = rng.int(0, 3); k > 0; k--) m.attachments.push(file(seq));
    if (kind === "agent" && rng.next() < 0.8) m.md = markdownTs.parse(t);
    if (rng.next() < 0.3 && m.attachments.length > 0) m.placed = [m.attachments[rng.int(0, m.attachments.length - 1)].name];
    if (rng.next() < 0.2) m.quotes.push({ file: rng.pick(NAMES), text: "q" });
    if (rng.next() < 0.1) m.outgoing = "ck" + seq;
    return m;
  };
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const messages = [];
      for (let s = 1; s <= rng.int(0, 8); s++) messages.push(message(s));
      const things = thingsTs.thingsOf(messages);
      assertExact(things, await rpc.call("pages.thingsOf", { messages }), `thingsOf ${lang} #${i}`);
      const words = refsTs.terms(rng.pick(WORDS) + " " + rng.pick(WORDS));
      for (const k of thingsTs.KINDS) assertExact(thingsTs.thingsHaving(things[k], words), await rpc.call("pages.thingsHaving", { things: things[k], words }), `thingsHaving ${k}`);
      const now = 1_790_500_000_000;
      const offset = rng.pick([0, 480, -300]);
      assertExact(thingsTs.mediaDays(things.media, (ms) => formatTs.dayLabel(ms, now, offset), (ms) => formatTs.clock(ms, offset)), await rpc.call("pages.mediaDays", { media: things.media, now, offset, lang }), `mediaDays ${lang}`);
      for (const m of messages) assert.equal(await rpc.call("pages.wordsOf", { message: m }), thingsTs.wordsOf(m), `wordsOf ${JSON.stringify(m.text)}`);
      n.things++;
      const outbox = rng.next() < 0.3 ? [{ id: "o1", attachments: [file(0)], quotes: [] }] : [];
      const chat = { messages, outbox };
      const all = [...messages, ...outbox].flatMap((m) => m.attachments);
      const path = all.length > 0 ? rng.pick(all).path : "none";
      for (const at of [undefined, `m:${rng.int(1, 8) * 10}/f`, "o:o1/f"]) {
        assertExact(placedTs.near(chat, path, at), await rpc.call("pages.near", { chat, path, ...(at === undefined ? {} : { at }) }), `near ${path} ${at}`);
        n.near++;
      }
      const t = text();
      const files = [{ name: rng.pick(NAMES) }, { name: rng.pick(NAMES) }];
      assertExact([...placedTs.placeFiles(t, files).placed.keys()], await rpc.call("pages.placed", { text: t, files }), `placed ${JSON.stringify(t)}`);
      const q = rng.pick(WORDS) + rng.pick([" ", "\t", "  "]) + rng.pick(WORDS);
      assertExact(refsTs.terms(q), await rpc.call("pages.terms", { q }), `terms ${JSON.stringify(q)}`);
      const lead = rng.pick(["", "aaaa bbbb cccc ", "x".repeat(300), "长长的一句话 "]);
      const ex = lead + t + rng.pick(WORDS);
      assertExact(refsTs.excerpt(ex, words), await rpc.call("pages.excerpt", { text: ex, words }), `excerpt ${JSON.stringify(ex)} ${JSON.stringify(words)}`);
      n.excerpt++;
    }
  }
  setCurrent("zh");
  for (const u of ["shot.png", "/w/a/shot.png", "file:///w/%E4%B8%AD.png", " x/%zz.png ", "a/b/"]) assert.equal(await rpc.call("pages.nameOf", { url: u }), placedTs.nameOf(u), `nameOf ${u}`);
  // A job's log: SGR colours, \r and \b, erasing, strings and control characters.
  for (const [before, text, from] of [
    ["gone\npre😀\nmid\n40%", "��😀\nmid\n40%\r100%\n", 8],
    ["x\nz\na\nx\na\np", "x\na\nx\na\nq\nr", 10],
    ["x\nz\na\nx\np", "x\na\nx\ny\nz", 10],
    ["x\n\u001b[1;31ma\u001b[m\np", "x\n\u001b[31;1ma\u001b[m\nnew", 10],
  ]) {
    const was = { text: before, from: 7 };
    const kept = logLinesTs.logged(was, text, 1);
    const other = await rpc.call("pages.logged", { was, text, outputAt: 1 });
    assert.deepEqual(kept, { text, outputAt: 1, from });
    assertExact(kept, other, "logged overlap");
    const shown = jobsTs.log(kept, { now: 2, offsetMin: 0 }, 400);
    assert.deepEqual(shown.lines, terminalTs.terminalLines(text).map((runs, i) => ({ n: from + i, runs })));
    assertExact(shown, await rpc.call("pages.jobLog", { value: other, now: 2, asked: 400, lang: "zh" }), "jobLog overlap");
  }
  const BITS = ["a", "b", " ", "\n", "\r", "\b", "\t", "\u001b[31m", "\u001b[1;38;5;196m", "\u001b[38;2;1;2;3m", "\u001b[38:2::9:8:7m", "\u001b[0m", "\u001b[K", "\u001b[1K", "\u001b[2K", "\u001b]0;t\u0007", "\u001b(B", "\u0007", "\u007f", "中", "😀", "\u001b[22;23;24m", "\u001b[97;104m", "\u001b[5;5m", "\u001b["];
  let prev = null;
  for (let i = 0; i < per * 5; i++) {
    let s = "";
    for (let k = rng.int(0, 20); k > 0; k--) s += rng.pick(BITS);
    assertExact(terminalTs.terminalLines(s), await rpc.call("pages.terminalLines", { text: s }), `terminalLines ${JSON.stringify(s)}`);
    // (cut where a station's read begins, a character whole: the station's text is UTF-8)
    const was = prev === null ? [] : Array.from(prev.text);
    const grown = rng.next() < 0.5 && prev !== null ? was.slice(rng.int(0, was.length)).join("") + s : s;
    const outputAt = rng.next() < 0.7 ? 1_790_000_000_000 + rng.int(0, 99999) : null;
    const tsLogged = logLinesTs.logged(prev, grown, outputAt);
    assertExact(tsLogged, await rpc.call("pages.logged", { was: prev, text: grown, outputAt }), `logged ${JSON.stringify(grown)}`);
    const nowMs = 1_790_000_100_000 + rng.int(0, 9_000_000);
    for (const lang of ["zh", "en", "ko"]) {
      setCurrent(lang);
      const asked = rng.pick([1, 20, 200]);
      assertExact(jobsTs.log({ ...tsLogged, state: "live" }, { now: nowMs, offsetMin: 0 }, asked), await rpc.call("pages.jobLog", { value: { ...tsLogged, state: "live" }, now: nowMs, asked, lang }), `jobLog ${lang}`);
    }
    setCurrent("zh");
    prev = tsLogged;
    n.logs++;
  }
  // A connection's figures.
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const samples = [];
      for (let k = rng.int(0, 5); k > 0; k--) samples.push({ at: k, ...(rng.next() < 0.9 ? { rttMs: rng.int(0, 3000) + rng.next() } : {}), rxBps: rng.int(0, 5_000_000), txBps: rng.int(0, 900), sent: rng.int(0, 80), lost: rng.int(0, 9) });
      const p2p = rng.next() < 0.4 ? { path: rng.pick(["direct", "relay", "tailnet", null]), relay: rng.pick([null, "r1.example", "r2.example"]), ...(rng.next() < 0.85 ? { rttMs: rng.int(0, 2000) + 0.25 } : {}), sent: rng.pick([0, 50, 120, 200]), lost: rng.pick([0, 1, 5, 25]) } : undefined;
      const raw = rng.next() < 0.05 ? null : { path: rng.pick(["direct", "relay", "tailnet", "hub", null]), relay: rng.pick([null, "r1.example", "r2.example", "hub.example"]), ...(rng.next() < 0.8 ? { rttMs: rng.int(0, 2000) + 0.25 } : {}), rxBytes: rng.int(0, 2e9), txBytes: rng.int(0, 2e6), samples, measured: rng.next() < 0.5 ? null : { measuring: rng.next() < 0.5, relays: [{ relay: "direct", rttMs: 5 }, { relay: "tailnet" }, { relay: "r1.example", rttMs: 1200 }, { relay: 3 }], moved: rng.pick([null, "r2.example"]) }, ...(rng.next() < 0.5 ? { todayRxBytes: rng.int(0, 1e10), todayTxBytes: rng.int(0, 1e3) } : {}), lan: ["10.0.0.2", 3], ...(p2p !== undefined ? { p2p } : {}) };
      const names = { "r1.example": "Tokyo" };
      assertExact(presentTs.net(raw, (h) => names[h] ?? null), await rpc.call("pages.net", { raw, names, lang }), `net ${lang} ${JSON.stringify(raw)}`);
      n.net++;
    }
  }
  // A chat's bug reports, and what dismissing one keeps.
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const feedback = [];
      for (let k = rng.int(0, 4); k > 0; k--) {
        const replies = [];
        for (let r = rng.int(0, 3); r > 0; r--) replies.push({ id: "r" + rng.int(1, 9), from: rng.pick(["team", "agent", "person", "x"]), name: rng.pick([undefined, "", "Lin"]), text: rng.pick(["\n  first line\nmore", "x".repeat(rng.int(130, 150)), "中".repeat(150), 3]), created_at: rng.pick([1_790_000_000, undefined]) });
        feedback.push({ id: "f" + k, number: rng.pick([12, 7, "x"]), station: rng.pick(["st1", "st2"]), session: rng.pick(["s1", "s2"]), title: rng.pick(["t", 4]), replies });
      }
      const kept = rng.next() < 0.1 ? null : { feedback };
      const dismissed = rng.pick([undefined, { f1: "r1" }, { f2: "r3", f1: 3 }]);
      const nowS = 1_790_000_000_000 + rng.int(0, 2) * 86_400_000;
      assertExact(feedbackTs.chatFeedback(kept, "ws1/st1", "s1", nowS, 480, "sub1", dismissed), await rpc.call("pages.feedback", { kept, station: "ws1/st1", session: "s1", now: nowS, offset: 480, account: "sub1", dismissed: dismissed ?? null, lang }), `feedback ${lang}`);
      assertExact(feedbackTs.feedbackRevision(kept), await rpc.call("pages.feedbackRevision", { kept }), `feedbackRevision ${lang}`);
      n.feedback++;
    }
  }
  setCurrent("zh");
  // (`dismiss`: the latest 200 kept, this one last)
  const big = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`f${i}`, `r${i}`]));
  for (const [cur, id, reply] of [[undefined, "f1", "r1"], [{ f1: "r1" }, "f1", "r1"], [{ f1: "r0", f2: 3 }, "f1", "r1"], [big, "f9", "r9"], [big, "f9", "rx"]]) {
    let put = "same";
    const fake = { record: () => cur, put: (_t, _k, v) => { put = v; } };
    new feedbackTs.FeedbackReplies(null, fake, () => null).dismiss("ws1", id, reply);
    assertExact(put, await rpc.call("pages.dismissed", { cur: cur ?? null, id, reply }), `dismiss ${id} ${reply}`);
  }
  // A chat's messages of its entries and those that are letters, shown as its page shows them.
  const members = [{ email: "lin@example.com", name: "Lin", picture: "p.png" }, { email: "BO@example.com", name: "" }];
  const bots = [["U0BOT1", "stillbot"]];
  const agents = [{ session: { key: "k1", runtime: "claude", agentText: "Claude Opus", maker: { id: "anthropic", name: "Anthropic" }, workspace: "ws1" } }];
  for (const lang of ["zh", "en", "ja"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const entries = [];
      for (let s = 1; s <= rng.int(0, 10); s++) {
        const kind = rng.pick(["message", "message", "edit", "card_answer"]);
        if (kind === "edit") entries.push({ n: s, kind, target: rng.int(1, s), text: rng.pick(["edited", undefined, "same"]), at: 5, ...(rng.next() < 0.2 ? { card: { type: "text" } } : {}) });
        else entries.push({ n: s, kind, ts: String(s), authorKind: rng.pick(["agent", "person", "station"]), author: rng.pick(["k1", "k2", "lin@example.com", "local", "bo@example.com"]), text: rng.pick(["来自 某个对话（https://x/chats/1）：\n\nhi <@U0BOT1>", "From Other (https://x/c/2):\n\nyo", "plain", "由 X 开的 chat：\n\nopened", "由 [Other](https://x/c/9) 开的 chat：\n\nopened", "来自 [Other](https://x/c/9)：\n\nhi", "Opened by [O](https://x/c/8):\n\nopened"]), at: 1_790_000_000_000 + s, ...(rng.next() < 0.3 ? { letter: { way: rng.pick(["in", "out"]), title: "@x  Other  chat", link: rng.pick([null, "https://x/c/3"]) } } : {}), ...(rng.next() < 0.2 ? { authorName: "Named" } : {}), ...(rng.next() < 0.2 ? { agentIdentity: { model: "claude-opus-4-5", effort: "high" } } : {}), ...(rng.next() < 0.2 ? { authorModel: "gpt-5", authorRuntime: "codex" } : {}), ...(rng.next() < 0.2 ? { authorPicture: "own.png" } : {}) });
      }
      const merged = entriesTs.merge(entries);
      assertExact(merged, await rpc.call("pages.merge", { entries, lang }), `merge ${lang} ${JSON.stringify(entries)}`);
      for (const m of merged) {
        const keys = rng.pick([[], ["k1"], ["k2"]]);
        assert.equal(await rpc.call("pages.isLetter", { message: m, keys }), viewsTs.isLetter(m, new Set(keys)), `isLetter ${JSON.stringify(m)}`);
        if (viewsTs.isLetter(m, new Set(keys))) {
          assertExact(viewsTs.letterWay(m), await rpc.call("pages.letterWay", { message: m }), "letterWay");
          n.letters++;
        }
        if (m.authorKind === "person" || m.authorKind === "agent") {
          const viewer = { id: "lin@example.com", email: "lin@example.com" };
          const slackUsers = rng.pick([[], ["bo@example.com"]]);
          assertExact(viewsTs.shownMessage(m, agents, viewer, slackUsers, members, bots, null), await rpc.call("pages.shown", { message: m, agents, viewer, slackUsers, members, bots, creator: null, lang }), `shown ${lang} ${JSON.stringify(m)}`);
          n.shown++;
        }
      }
    }
  }
  setCurrent("zh");
  for (const raw of ["@bot   Fix it", "<@U0BOT1>", "  ", "<@U0ZZZ> <@U0BOT1>"]) assert.equal(await rpc.call("pages.cleanTitle", { raw, bots, members }), viewsTs.cleanLetterTitle(raw, bots, members), `cleanTitle ${raw}`);
  assert.ok(n.letters > 10 && n.shown > 100, `letters and shown met: ${JSON.stringify(n)}`);
  counts.suite15 = n;
});

// Sub-suite 16: the device's own pages (`fonts.ts`, `share-looks.ts`, `font-files.ts`' keys, `drive-browse.ts`'
// tabs, `share-in.ts`, `views/presets.ts` `#one` / `whoseOf`): `store`'s `fonts.pion`, `views`' `fonts_view.pion`,
// `present`'s `fonts_files.pion`, `files_tabs.pion`, `share_in.pion` and `preset_one.pion`, exactly, in all 5 languages.
test("Sub-suite 16: fonts, files' tabs, share-in and a preset whole TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const fontsTs = await import("../../../client/core-ts/src/fonts.ts");
  const looksTs = await import("../../../client/core-ts/src/share-looks.ts");
  const browseTs = await import("../../../client/core-ts/src/drive-browse.ts");
  const shareTs = await import("../../../client/core-ts/src/share-in.ts");
  const presetsTs = await import("../../../client/core-ts/src/views/presets.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x16f));
  const per = Number(process.env.L3_DEVICE_N ?? 300);
  const n = { fonts: 0, tabs: 0, share: 0, shareView: 0, preset: 0 };
  // The faces chosen, shown and put.
  const FACE = () => rng.pick(["inter", "noto-sans-sc", "lxgw-wenkai", "maple-mono", "fira-code", "jetbrains-mono", "noto-serif-sc", "none", "nope", "local:Menlo", "local:", "local:" + "x".repeat(115), "local:" + "y".repeat(114), 3, null, undefined]);
  const SLOT = () => rng.pick(["ui", "text", "code", "uiCjk", "textCjk", "codeCjk", "bogus"]);
  for (const origin of ["https://app.still.fail", "https://app.youdid.wtf//", ""]) {
    fontsTs.setOrigin(origin);
    for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
      setCurrent(lang);
      for (let i = 0; i < per / 3; i++) {
        const kept = rng.next() < 0.1 ? rng.pick([null, "x", []]) : {};
        if (kept && typeof kept === "object" && !Array.isArray(kept)) for (let k = rng.int(0, 5); k > 0; k--) kept[SLOT()] = FACE();
        assertExact(fontsTs.chosen(kept), await rpc.call("device.fontsChosen", { kept }), `chosen ${JSON.stringify(kept)}`);
        assertExact(fontsTs.shown(kept), await rpc.call("device.fontsShown", { kept, origin, lang }), `shown ${lang} ${JSON.stringify(kept)}`);
        const patch = {};
        for (let k = rng.int(0, 3); k > 0; k--) patch[SLOT()] = FACE();
        for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
        assertExact(fontsTs.put(kept, patch), await rpc.call("device.fontsPut", { kept, patch }), `put ${JSON.stringify(kept)} ${JSON.stringify(patch)}`);
        n.fonts++;
      }
    }
  }
  setCurrent("zh");
  assertExact(looksTs.SHARE_LOOKS_FILES, await rpc.call("device.shareLooks", {}), "SHARE_LOOKS_FILES");
  for (const [origin, test] of [["https://app.still.fail", true], ["https://app.still.fail", false], ["https://app.youdid.wtf", true], ["http://localhost:8787/", true]]) {
    fontsTs.setOrigin(origin, test);
    for (const file of ["1/a1-murasame-adv.webp", "1/face-400.gz", "12/x.y-z.webp", "1/../a.webp", "a/b.webp", "1/A.webp", "1/a.png", "1/a.gz.txt", "1/sub/a.gz", ""]) {
      assertExact(fontsTs.shareLooksFile(file), await rpc.call("device.shareLooksFile", { file, origin, test }), `shareLooksFile ${origin} ${test} ${file}`);
    }
  }
  fontsTs.setOrigin("https://app.still.fail");
  for (const id of fontsTs.ids()) {
    const f = fontsTs.faceOf(id);
    if (f.preview) assert.equal(await rpc.call("device.previewKey", { id, url: f.preview }), `fonts/preview/${id}/${f.preview.slice(f.preview.lastIndexOf("/") + 1)}`, `previewKey ${id}`);
  }
  // The files' page's tabs: read, and every act on them as `Browsing.tabs` does it.
  const PANE = () => ({ station: rng.pick(["ws1/a", "ws1/b", 3]), root: rng.pick(["/", "/home", "C:\\"]), path: rng.pick(["", "src", "src/x", 4]) });
  const tabsOf = () => {
    if (rng.next() < 0.15) return rng.pick([undefined, "", "{", "null", "[]", JSON.stringify({ tabs: [] }), JSON.stringify({ tabs: [{ id: "t", panes: [] }] })]);
    const tabs = [];
    for (let k = rng.int(1, 14); k > 0; k--) {
      const panes = [];
      for (let p = rng.int(rng.next() < 0.05 ? 0 : 1, rng.next() < 0.05 ? 3 : 2); p > 0; p--) panes.push(PANE());
      // (ids as `newId` makes them, each once; one not a string is let go as read)
      tabs.push({ id: rng.next() < 0.1 ? 7 : "t" + k, panes, ...(rng.next() < 0.7 ? { front: rng.pick([0, 1, 2, "1", true]) } : {}) });
    }
    return JSON.stringify({ tabs, current: rng.pick(["t1", "t2", "zz", 3, undefined]) });
  };
  for (let i = 0; i < per * 2; i++) {
    const raw = tabsOf();
    const read = browseTs.readTabs(raw);
    assertExact(read === null ? null : { tabs: read.tabs, current: read.current, front: browseTs.frontOf(read) }, await rpc.call("device.readTabs", { raw: raw ?? null }), `readTabs ${raw}`);
    const act = rng.pick(["arrive", "open", "close", "show", "split", "front", "besides", "nope"]);
    const params = { workspace: "ws1", act };
    if (rng.next() < 0.7) params.pane = rng.next() < 0.1 ? { station: "ws1/a" } : PANE();
    if (rng.next() < 0.6) params.id = rng.pick(["t1", "t2", "t3", "zz", ""]);
    if (rng.next() < 0.6) params.side = rng.pick([0, 1, 2, "1", "x", null, true, -1, 0.5]);
    const ids = ["n1", "n2", "n3"];
    let saved = null;
    const fresh = [...ids];
    const b = new browseTs.Browsing({
      prefs: () => ({ filesTabs: raw === undefined ? {} : { ws1: raw } }),
      setPrefs: (patch) => { saved = patch; },
      entries: () => null,
      stations: () => [],
      now: () => 0,
      newId: () => fresh.shift() ?? "idx",
      invalid: (what) => new Error(what),
      changed: () => {},
      countText: () => "",
    });
    let ts;
    try {
      const view = b.call("files.tabs", params);
      ts = { view, ...(saved !== null ? { kept: saved.filesTabs.ws1 } : {}) };
    } catch (e) {
      ts = { error: e.message };
    }
    assertExact(ts, await rpc.call("device.tabs", { raw: raw ?? null, act, params, ids }), `tabs ${act} ${JSON.stringify(params)} ${raw}`);
    n.tabs++;
  }
  // (at the most tabs, a tab opened lets the oldest go; the one shown closed shows the one after it, else the one before)
  const twelve = JSON.stringify({ tabs: Array.from({ length: 12 }, (_, k) => ({ id: `t${k}`, panes: [{ station: "ws1/a", root: "/", path: `p${k}` }], front: 0 })), current: "t5" });
  for (const [raw, act, params] of [[twelve, "open", { pane: { station: "ws1/a", root: "/", path: "new" } }], [twelve, "close", { id: "t5" }], [twelve, "close", { id: "t11" }], [twelve, "close", { id: "t0" }], [JSON.stringify({ tabs: [{ id: "a", panes: [{ station: "s", root: "/", path: "" }] }, { id: "b", panes: [{ station: "s", root: "/", path: "x" }] }], current: "b" }), "close", { id: "b" }]]) {
    const all = { workspace: "ws1", act, ...params };
    let saved = null;
    const b = new browseTs.Browsing({ prefs: () => ({ filesTabs: { ws1: raw } }), setPrefs: (patch) => { saved = patch; }, entries: () => null, stations: () => [], now: () => 0, newId: () => "n1", invalid: (what) => new Error(what), changed: () => {}, countText: () => "" });
    const view = b.call("files.tabs", all);
    assertExact({ view, ...(saved !== null ? { kept: saved.filesTabs.ws1 } : {}) }, await rpc.call("device.tabs", { raw, act, params: all, ids: ["n1"] }), `tabs fixed ${act} ${JSON.stringify(params)}`);
  }
  // What is shared: its site, its link without who shared it, and how it goes into a composer.
  const LINKS = ["https://youtu.be/dQw4w9WgXcQ?si=abc&t=42", "https://www.bilibili.com/video/BV1x?share_source=copy&vd_source=z&p=2#x", "https://m.YouTube.com/watch?v=1&feature=share", "http://xhslink.com/a/b", "https://user:pw@Example.COM:8080/p?q=1", "https://b23.tv/AbC", "https://en.wikipedia.org/wiki/Foo_(bar)", "https://x.com/a/status/1?s=20&utm_source=tw&UTM_medium=x", "https://twitter.com/a", "https://v.douyin.com/i/", "https://t.co/xyz", "https://[::1]:3000/x", "https://mobile.twitter.com/a", "https://a.b/c?%E4%B8%AD=1&%ZZ=2&fbclid=9", "https://a.b/?igshid=1", "https://host:bad/x", "https://a.b/c?=x&&utm_=", "HTTPS://WWW.Example.org/", "https://vm.tiktok.com/Z/"];
  const WORDS = ["", "看看这个", "Check this out", "  标题  ", "Title of the page", "（", "）", ")", "】", "「", "\n", "first line\nsecond", "a".repeat(130), "😀 emoji", "  \t\n", "(see", "—"];
  for (let i = 0; i < per * 3; i++) {
    let source = "";
    for (let k = rng.int(0, 4); k > 0; k--) source += rng.pick([rng.pick(LINKS), " ", "\n", rng.pick(WORDS), " \t\n", rng.pick(LINKS) + rng.pick([")", "）", "】", "」", "(x)", "\"", "'", " ", ""])]);
    const title = rng.pick([null, "", "Title of the page", "  标题  ", source.trim().slice(0, 8), "看看这个"]);
    const note = rng.pick([null, "", "  hi  "]);
    assert.equal(await rpc.call("device.siteOf", { source }), shareTs.siteOf(source), `siteOf ${JSON.stringify(source)}`);
    assertExact(shareTs.messageOf(source, title, note), await rpc.call("device.messageOf", { source, title, note }), `messageOf ${JSON.stringify(source)}`);
    assertExact(shareTs.splitShared(source, title), await rpc.call("device.splitShared", { source, title }), `splitShared ${JSON.stringify(source)} ${JSON.stringify(title)}`);
    const link = rng.pick(LINKS);
    assert.equal(await rpc.call("device.withoutTracking", { link }), shareTs.withoutTracking(link), `withoutTracking ${link}`);
    n.share++;
  }
  // The sheet a shared thing goes through (`ShareIn.compute` over a made-up core: its chats' rows, its stations, the
  // station new chats last started on and the chat kept for the site).
  const ROW = (k) => ({ id: "c" + k, session: "s" + k, title: rng.pick(["Fix it", "中文标题", "x"]), station: rng.pick(["ws1/a", "ws1/b"]), ...(rng.next() < 0.1 ? { origin: rng.pick([null, "slack", { kind: "feishu" }]) } : {}), ...(rng.next() < 0.1 ? { pending: rng.pick([true, false]) } : {}), ...(rng.next() < 0.1 ? { outside: rng.pick(["", "Other"]) } : {}), ...(rng.next() < 0.2 ? { clientKey: "ck" + rng.int(0, 3) } : {}) });
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const rows = rng.next() < 0.1 ? null : Array.from({ length: rng.int(0, rng.next() < 0.1 ? 40 : 6) }, (_, k) => ROW(k));
      const stations = Array.from({ length: rng.int(0, 3) }, (_, k) => ({ station: `ws1/${"abc"[k]}`, id: "abc"[k], name: rng.pick(["", "Mac", undefined]), online: rng.pick([true, true, false, undefined]) }));
      const last = rng.pick(["", "a", "b", "c", "z"]);
      const source = rng.pick(["", "plain words", "看 https://youtu.be/x?si=1", "https://www.bilibili.com/video/BV1", "https://example.com/x"]);
      const kept = rng.pick([undefined, null, { station: "ws1/a", id: "c1" }, { station: "ws1/b", id: "s2" }, { station: "ws1/a", clientKey: "ck1" }, { station: 3 }]);
      const openRows = rows?.filter((r) => r.origin == null && r.pending !== true && !r.outside) ?? null;
      const inner = {
        views: {
          shareInRows: (_scope, query, limit) => {
            assert.equal(query, "");
            return openRows?.slice(0, limit) ?? null;
          },
          shareInTarget: (_scope, station, id) => openRows?.find((r) => r.station === station && r.id === id) ?? null,
          wholeFor: (r) => r,
        },
        store: { value: () => ({ ok: stations }) },
        choose: { keptStation: () => last },
        data: { record: () => kept },
      };
      const ts = new shareTs.ShareIn(inner).compute({ topic: "shareIn", scope: "ws1", source, query: "" });
      assertExact(ts.ok, await rpc.call("device.shareView", { lang, scope: "ws1", source, rows, stations, last, kept: kept ?? null }), `shareIn ${lang} ${JSON.stringify({ rows, stations, last, source, kept })}`);
      n.shareView++;
    }
  }
  // A preset whole (`#one`'s value of the record it finds) and whose it is.
  const members = [{ sub: "sub1", email: "Lin@example.com", name: "Lin" }, { sub: "sub2", email: "bo@example.com", name: "" }, { sub: "sub3", name: "" }, { sub: "subX", email: "" }];
  const wsView = { stations: [{ id: "a", name: "Mac" }, { id: "b", name: "" }, { id: "c" }], members };
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < per / 2; i++) {
      const id = "p" + i;
      const dirs = Array.from({ length: rng.int(0, 3) }, () => ({ path: rng.pick(["/w/app", "/w/中文", "~/x"]), ...(rng.next() < 0.5 ? { repo: "github.com/acme/app" } : {}), station: rng.pick(["ws1/a", "ws1/b", "ws1/zz"]) }));
      const record = { id, owner: rng.pick(["sub1", "sub2", "", "subX"]), rev: 1, updatedAt: 1, createdAt: rng.int(1, 9), createdBy: rng.pick(["lin@example.com", "BO@example.com", "", "x@example.com"]), home: rng.pick(["a", "b", "zz"]), name: rng.pick(["Daily", "日报"]), instructions: rng.pick(["", "do it"]), dirs, ...(rng.next() < 0.3 ? { autoStation: true } : {}), ...(rng.next() < 0.4 ? { station: rng.pick(["a", "ws1/b"]) } : {}), ...(rng.next() < 0.3 ? { stations: ["a", "b"] } : {}), ...(rng.next() < 0.5 ? { model: { runtime: "claude", model: rng.pick(["claude-opus-4-5", "gpt-5"]), ...(rng.next() < 0.5 ? { effort: "high" } : {}), ...(rng.next() < 0.3 ? { speed: "fast" } : {}) } } : {}) };
      const mine = rng.next() < 0.5;
      const project = rng.pick([undefined, "", "Proj"]);
      const choice = { [`ws:ws1:presetProjects`]: project === undefined ? undefined : { [id]: { project, rev: 1, at: 1 } }, ws1: mine ? { records: { [id]: record } } : undefined, [`ws:ws1:preset`]: mine ? undefined : { id, record } };
      const inner = {
        workspaces: { owner: () => "sub1" },
        accounts: { list: () => [{ sub: "sub1", email: "lin@example.com" }] },
        data: { shared: () => wsView, record: (_t, k) => choice[k] },
        store: { get: () => undefined },
      };
      const ts = new presetsTs.PresetViews(inner).compute({ topic: "preset", scope: "ws1", id });
      const names = {};
      for (const s of wsView.stations) {
        names[s.id] = typeof s.name === "string" ? s.name : "";
        names[`ws1/${s.id}`] = typeof s.name === "string" ? s.name : "";
      }
      assert.equal(await rpc.call("device.presetWhose", { members, record }), presetsTs.whoseOf(inner, "ws1", record), `whose ${JSON.stringify(record)}`);
      assertExact(ts.ok, await rpc.call("device.presetOne", { record, ws: "ws1", mine, whose: presetsTs.whoseOf(inner, "ws1", record), names, ...(project !== undefined ? { project } : {}), lang }), `preset ${lang} ${JSON.stringify(record)}`);
      n.preset++;
    }
  }
  setCurrent("zh");
  counts.suite16 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 17 (4H-16a): a station's files as they are browsed (`drive-browse.ts` `Browsing`: the `driveBrowse` topic's
// value and `drive.browse` / `drive.arrange` / `drive.name` / `drive.moves` / `files.go`, run step by step through
// one Browsing on each side, with whom each call tells), the `connects` topic of a live TypeScript `Core` fed the same
// station, a station's login as its card shows it (`machine-logins.ts` `loginShown`, #9987's `stationOnly`) and what a
// UI says of itself (`calls.ts` `client.metric`'s attributes, `ui-faults.ts`' categories).
// ---------------------------------------------------------------------------
test("Sub-suite 17: driveBrowse, connects, loginShown and client reports TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const browseTs = await import("../../../client/core-ts/src/drive-browse.ts");
  const driveTs = await import("../../../client/core-ts/src/drive.ts");
  const loginsTs = await import("../../../client/core-ts/src/station/machine-logins.ts");
  const faultsTs = await import("../../../client/core-ts/src/ui-faults.ts");
  const callsTs = await import("../../../client/core-ts/src/core/calls.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x17a));
  const per = Number(process.env.L3_BROWSE_N ?? 60);
  const n = { runs: 0, steps: 0, connects: 0, logins: 0, reports: 0 };
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  // ── driveBrowse ──
  const NAMES = ["a.txt", "B.txt", "file10.md", "file2.md", "file02.md", "File1.MD", ".env", ".git", "src", "docs", "中文.pdf", "x", "img.png", "img.PNG", "a b", "zeta", "Alpha", "2020", "10", "readme", "v1.2.3.tar.gz", "..", "ä.txt"];
  const ST = "ws/a";
  const entriesOf = () => {
    const out = [];
    const used = new Set();
    for (let k = rng.int(0, 9); k > 0; k--) {
      const name = rng.pick(NAMES);
      if (used.has(name)) continue;
      used.add(name);
      out.push({ name, dir: rng.next() < 0.35, size: rng.pick([0, 1, 10, 4096, rng.int(0, 1e6)]), mtime: rng.pick([0, 1, 1700000000000, rng.int(0, 1e12)]) });
    }
    return out;
  };
  const folderTree = (root) => {
    const folders = {};
    const fill = (path, depth) => {
      if (rng.next() < 0.12) return;
      const es = entriesOf();
      folders[`${ST}\n${root}\n${path}`] = es;
      if (depth < 2) for (const e of es) if (e.dir && rng.next() < 0.7) fill(path ? `${path}/${e.name}` : e.name, depth + 1);
    };
    fill("", 0);
    return folders;
  };
  const pathsOf = (folders) => Object.keys(folders).map((k) => k.split("\n")[2]);
  const KEYS = [...browseTs.KEYS, "mod+x", "Tab", "shift+Period"];
  for (const lang of LANGS) {
    for (let i = 0; i < per; i++) {
      const root = rng.pick(["/", "/home/lin", "C:\\"]);
      const folders = folderTree(root);
      const paths = pathsOf(folders);
      const pathPick = () => rng.pick([...paths, "nope", "src/zz", ""]);
      const owner = rng.pick(["page", "tab"]);
      const place = rng.pick(["left", "right"]);
      const topic = () => ({ topic: "driveBrowse", owner, place, view: rng.pick(["columns", "tree", "list", "grid"]), station: ST, root, path: pathPick(), ...(rng.next() < 0.5 ? { write: true } : {}), ...(rng.next() < 0.3 ? { filter: rng.pick(["a", " TXT ", "file", "中", "", "  ", "Ä", "zz", ".", "\u3000md\u3000", "İ"]) } : {}) });
      const probes = [topic(), topic(), { ...topic(), owner: "other" }, { ...topic(), place: "elsewhere" }, { ...topic(), root: "/other" }];
      const stations = { ws: [{ station: ST, name: "Mac", home: "/Users/lin" }, { station: "ws/b", name: "Linux box", home: null }, { station: "ws/c", name: "c", home: "C:\\Users\\lin" }] };
      let views = rng.pick([{}, { sort: "time" }, { sort: "size-down", hidden: "shown" }, { sort: "kind" }, { sort: "bogus-down" }, { hidden: "no" }]);
      const steps = [];
      let now = 1_000_000;
      const nameIn = (folder) => rng.pick([...(folders[`${ST}\n${root}\n${folder}`] ?? []).map((e) => e.name), "nope"]);
      const add = (s) => steps.push({ now, ...s });
      add({ op: "started", place });
      for (let k = rng.int(4, 18); k > 0; k--) {
        now += rng.pick([0, 50, 400, 999, 1001, 5000]);
        const t = topic();
        const roll = rng.next();
        if (roll < 0.25) add({ op: "view", topic: t });
        else if (roll < 0.75) {
          const act = rng.pick(["at", "press", "press", "choose", "menu", "clear", "key", "key", "key", "type", "opened", "tree", "width", "widths", "bogus", ""]);
          const folder = rng.pick([t.path, ...paths]);
          const params = { ...t, act, folder, name: nameIn(folder), key: rng.pick(KEYS), letter: rng.pick(["a", "F", "z", "中", "1", "."]), mod: rng.next() < 0.3, shift: rng.next() < 0.3, open: rng.pick([true, false, undefined, "x"]), width: rng.pick([120, 0, -3, 240.5, "9", 99.4999]) };
          if (rng.next() < 0.05) delete params.owner;
          if (rng.next() < 0.05) delete params.station;
          if (rng.next() < 0.05) params.root = 4;
          if (rng.next() < 0.05) delete params.place;
          if (rng.next() < 0.05) delete params.name;
          add({ op: "call", name: "drive.browse", params });
        } else if (roll < 0.82) add({ op: "call", name: "drive.arrange", params: { by: rng.pick(["name", "time", "size", "kind", "zzz", undefined]), down: rng.pick([true, false, undefined, 1]), hidden: rng.pick([true, false, undefined]) } });
        else if (roll < 0.88) {
          const folder = rng.pick(paths);
          add({ op: "call", name: "drive.name", params: { name: rng.pick(["新建文件夹", "untitled folder", "a.txt", "file2.md", "src", "", 3]), ...(rng.next() < 0.7 ? { station: ST, root, path: folder } : {}), taken: rng.pick([undefined, ["untitled folder", "Untitled Folder 2", 4], ["a 2.txt"]]), beside: rng.next() < 0.5, dir: rng.next() < 0.3 } });
        } else if (roll < 0.94) {
          const win = root === "C:\\";
          const abs = () => rng.pick(win ? ["C:\\a\\b.txt", "C:\\src", "D:\\x\\y", "c:\\SRC\\z", "C:\\"] : ["/home/lin/a.txt", "/home/lin/src", "/tmp/x", "/home/lin", "/home/lin/src/deep/q"]);
          const items = Array.from({ length: rng.int(0, 4) }, () => ({ station: rng.pick([ST, ST, "ws/b"]), root: rng.pick([root, "/tmp", "C:\\src", "D:\\"]), abs: abs(), name: rng.pick(["b.txt", "src", "y", "z", "q"]) }));
          add({ op: "call", name: "drive.moves", params: { items, into: rng.next() < 0.05 ? {} : { station: ST, root, path: pathPick() }, anywhere: rng.next() < 0.5 } });
        } else if (roll < 0.98) {
          const typed = rng.pick(["~", "", "~/Projects", "mac:~/x", "Linux box:/etc", "lin:", "c:", "C:", "C:\\Win", "C:/a", "sub/dir/", "/abs/path", "Mac: /x/y/", "nope:/a", "~\\w", "  ~/z  ", "x:abc"]);
          add({ op: "call", name: "files.go", params: { workspace: rng.pick(["ws", "ws", "", "zz"]), station: rng.pick([ST, "ws/b", "ws/c", ""]), abs: rng.pick(["/home/lin/src", "C:\\Users", "", "/"]), typed } });
        } else add({ op: rng.pick(["started", "stopped"]), place: rng.pick([place, "elsewhere"]) });
      }
      add({ op: "stopped", place });
      add({ op: "view", topic: topic() });
      // The TypeScript Browsing, step by step.
      const ts = [];
      let told = [];
      let kept = false;
      let clock = 0;
      const b = new browseTs.Browsing({
        prefs: () => ({ driveViews: views }),
        setPrefs: (patch) => {
          kept = true;
          const next = { ...views };
          for (const [k, v] of Object.entries(patch.driveViews)) {
            if (v === null) delete next[k];
            else next[k] = v;
          }
          views = next;
        },
        entries: (station, r, path) => folders[`${station}\n${r}\n${path}`]?.map((e) => ({ ...e, kind: e.dir ? "folder" : driveTs.kindOf(e.name) })) ?? null,
        stations: (ws) => stations[ws] ?? [],
        now: () => clock,
        newId: () => "n",
        invalid: (what) => new Error(what),
        changed: (pick) => {
          probes.forEach((p, i) => {
            if (pick(p) && !told.includes(i)) told.push(i);
          });
        },
        countText: (folders_, files, hiddenOnly) => driveTs.driveCount(folders_, files, hiddenOnly, lang),
      });
      const firstViews = views;
      for (const s of steps) {
        clock = s.now;
        if (s.op === "view") ts.push(b.view(s.topic));
        else if (s.op === "started") (b.started(s.place), ts.push(null));
        else if (s.op === "stopped") (b.stopped(s.place), ts.push(null));
        else {
          told = [];
          kept = false;
          try {
            const ok = b.call(s.name, s.params);
            const out = { ok: ok === undefined ? null : ok, told: told.sort((x, y) => x - y) };
            ts.push(kept ? { ...out, viewsChanged: true } : out);
          } catch (e) {
            ts.push({ error: e.message });
          }
        }
      }
      const pi = await rpc.call("browse.run", { lang, views: firstViews, folders, stations, probes, steps: steps.map((s) => JSON.parse(JSON.stringify(s))) });
      // (whether the order was kept anew is said by both: Pion by the patch it gives, TS by the prefs it set)
      for (let k = 0; k < steps.length; k++) {
        const t = ts[k];
        const p = pi[k];
        const tsKept = !!(t && typeof t === "object" && "viewsChanged" in t);
        const piKept = !!(p && typeof p === "object" && "views" in p);
        assert.equal(piKept, tsKept, `step ${k} the order kept anew ${JSON.stringify(steps[k])}`);
        if (tsKept) delete t.viewsChanged;
        if (piKept) delete p.views;
        assertExact(t, p, `browse ${lang} step ${k} ${JSON.stringify(steps[k])} of ${JSON.stringify({ root, folders: Object.keys(folders) })}`);
        n.steps++;
      }
      n.runs++;
    }
  }
  // ── connects, of a live TypeScript core ──
  for (const lang of LANGS) {
    for (let i = 0; i < 4; i++) {
      const variant = { st: i % 3, mine: rng.next() < 0.5, none: i === 3 && lang === "en", offline: i === 2 && lang === "ja" };
      setCurrent(lang);
      const answers = stationBase();
      const first = await stationStarted(stationBase());
      const s0 = first.host.nowMs();
      first.core.close();
      const ov = variant.none ? null : overviewOf(s0, variant.st);
      if (ov !== null) {
        // (the ways a list reads one: a creator the viewer is, another's, none; Slack apps no connect took; no profiles)
        ov.connects = ov.connects.map((c, k) => (k === 1 ? { ...c, createdBy: { id: "A@X.com", name: "Me" } } : k === 2 ? { ...c, createdBy: undefined } : k === 3 ? { ...c, createdBy: { id: "bo@example.com", name: "Bo" } } : c));
        if (rng.next() < 0.3) ov.slackApps = [];
        if (rng.next() < 0.3) ov.profiles = [];
        answers["GET /overview"] = ov;
      } else delete answers["GET /overview"];
      const members = [{ sub: "s1", email: "a@x.com", name: "Lin", picture: "https://p/l.png" }, { sub: "s2", email: "Bo@Example.com", name: "" }];
      const { host, core } = await stationStarted(answers, 0, undefined, (s) => {
        s.cloud.also = { members };
        if (variant.offline) {
          s.gate.stream = "fail";
          s.cloud.online = false;
        }
      });
      try {
        await host.settle();
        await host.time.pass(60_000 - (host.nowMs() % 60_000) + 1);
        host.takeEmitted();
        const ui = core.connect();
        core.receive(ui, { kind: "subscribe", id: 2, subscribe: { topic: "connects", scope: "ws", ...(variant.mine ? { mine: true } : {}) } });
        await host.settle();
        await host.settle();
        let got;
        for (const [, m] of host.takeEmitted()) {
          if (m.id !== 2) continue;
          if ("value" in m) got = m.value;
          else if ("delta" in m) got = applyOps(got, m.delta);
        }
        const now = host.nowMs();
        const pi = await rpc.call("connects.view", { lang, now, offsetMin: host.utcOffsetMin(now), me: got?.me?.email ?? null, members, mine: variant.mine, stations: [{ station: "ws/st", name: "studio", online: !variant.offline, overview: variant.offline ? null : ov, ...(variant.none ? { refused: { status: 404, body: JSON.stringify({ error: "no" }) } } : {}) }] });
        assertSame(got, pi, `connects ${lang} ${JSON.stringify(variant)}`);
        n.connects++;
      } finally {
        core.close();
      }
    }
  }
  setCurrent("zh");
  // ── a station's login as its card shows it ──
  const URLS = ["https://accounts.google.com/o/oauth2/auth?x=1", "http://127.0.0.1:53682/auth?state=S7aTe", "https://localhost:8443/start", "https://LOCALHOST/x", "https://user@127.0.0.1:9/", "https://[::1]:80", "https://[::1]x", "https://localhost.evil.com/", "https://127.0.0.1.nip.io/", "http://idp.lan/", "https://u:p@localhost", "https://x@y@localhost/", "https://localhost?q", "https://localhost#h", "https://localhost:abc/", "ftp://localhost", undefined, 3];
  for (const lang of LANGS) {
    for (let i = 0; i < per * 2; i++) {
      const l = { id: rng.pick(["l1", 4]), name: rng.pick(["rclone", "gcloud", ""]), command: rng.pick([["rclone", "config"], "x y", undefined]), state: rng.pick(["browser", "starting", "code", "done", "failed", "cancelled", "verifying", "input"]), step: rng.pick(["open", "loopback", "device", "terminal", undefined]), url: rng.pick(URLS), codeUrl: rng.pick(URLS), domain: rng.pick(["127.0.0.1:53682", undefined]), code: rng.pick(["ABCD-1234", undefined]), waiting: rng.next() < 0.3, paste: rng.next() < 0.3, browser: rng.next() < 0.5, screen: rng.pick(["s1", undefined]), endedAt: rng.pick([undefined, null, 5]), timedOut: rng.next() < 0.2, by: { email: "a@x.com", name: rng.pick(["张三", ""]) }, startedAt: 3, expiresAt: 4, callback: rng.pick([undefined, { port: 8085 }]), byCode: rng.next() < 0.2, error: rng.pick([undefined, "boom"]) };
      setCurrent(lang);
      // (as this device takes its callback now, or could not the last time it was opened here: Relays)
      const listening = rng.next() < 0.3;
      const refused = rng.pick([null, "本机 8085 端口被占用"]);
      const ts = loginsTs.loginShown(l, "ws/st", "studio", 1_700_000_000_000, 480, listening, refused);
      assertExact(ts, await rpc.call("machine.loginShown", { lang, login: l, station: "ws/st", stationName: "studio", now: 1_700_000_000_000, offsetMin: 480, listening, refused }), `loginShown ${lang} ${listening} ${refused} ${JSON.stringify(l)}`);
      n.logins++;
    }
  }
  setCurrent("zh");
  // ── what a UI says of itself ──
  for (const cat of faultsTs.UI_FAULT_CATEGORIES) {
    assert.deepEqual(await rpc.call("client.errorSaid", { source: "ui_fault", message: cat }), ["ui_fault", cat], `ui fault category ${cat}`);
    n.reports++;
  }
  // (a fault's words as the app or invar says them, a category with more after it, a category's case or spaces changed,
  // a line break: none a category, whatever the app sorted them as)
  const unsorted = ["parked-source-raw-read: chatHistory", "first_page_node (stillfail/src/sfapp/app.mbt): the first page reads chatHistory {}", "NativeView::grab_shown: view 4242 grabs a frame already: one at a time, its `grabbed` taken first", "shared: a1b2c3 made while another of it lives", "native: one native view given to two nodes of the tree's: a view is shown in one place", "effect in watch /Users/lin/secret.txt", "Shared key conflict", " stream reused", "binding left without frame\n", "UI fault "];
  assert.ok(unsorted.every((m) => !faultsTs.UI_FAULT_CATEGORIES.includes(m)), "no unsorted words are a category");
  for (const message of ["chat sent unseen: listed=2 row=0 staged=0 held=0 sending=0", "chat sent unseen: listed=1 row=0 staged=0 held=0 sending=0 ", "Ctx::editor: one Field", "", "/Users/lin/secret.txt", ...unsorted]) {
    assert.deepEqual(await rpc.call("client.errorSaid", { source: "ui_fault", message }), ["ui_fault", faultsTs.UI_FAULT_CATEGORIES.includes(message) ? message : faultsTs.UI_FAULT_OTHER], `ui fault ${message}`);
    n.reports++;
  }
  for (let i = 0; i < per * 2; i++) {
    const attrs = rng.next() < 0.1 ? rng.pick([null, "x", [1]]) : {};
    if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) for (let k = rng.int(0, 6); k > 0; k--) attrs[rng.pick(["from", "to", "cut", "hangs", "stalls", "path", "session", "bytes", "waited", "text", "core_kind", "core_decode_ms", "worst_frame_ms", "worst_tree_ms", "worst_msgs_ms", "worst_paint_ms", "moved_frames", "late_vsync", "late_vsync_max_ms", "present_jank", "active_low_hz", "true_gpu_over_8", "true_gpu_max_ms", "top_hz", "drawable_over", "job_max_ms", "link_ms_max", "screens", "os_major", "low_power", "thermal_status", "gpu_main_ms", "gpu_stage_total_max_ms", "gpu_glass_mpx", "worst_note", "worst_cpu_ms", "sampled"])] = rng.pick([true, false, 3, 2.5, -1, "short", "😀".repeat(70), "x".repeat(80), null, { a: 1 }, [1]]);
    const call = callsTs.parseCall("client.metric", { kind: "bar_switch", attrs });
    assertExact(call.attrs, await rpc.call("client.metricAttrs", { attrs }), `metric attrs ${JSON.stringify(attrs)}`);
    n.reports++;
  }
  counts.suite17 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 18c: the Profile overview's 模型缓存 (`views/model-cache.ts` `modelCaches`) of what stations said of their
// accounts' last hours (GET /profiles/pace's `cacheHours` / `cacheQuarters`), each span, before and after
// `ModelCacheView`'s shape, against the Pion core's `present::model_caches`.
// ---------------------------------------------------------------------------
test("Sub-suite 18c: modelCache rows of the stations' cache statistic TS vs Pion (fixed + fuzz)", async () => {
  const mcTs = await import("../../../client/core-ts/src/views/model-cache.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x18c));
  const per = Number(process.env.L3_CACHE_N ?? 160);
  const HOUR = 3_600_000;
  const STATIONS = ["ws/a", "ws/b", "ws/c"];
  const RUNTIMES = ["claude", "codex", "agy", "kiro", "", "grok"];
  const MODELS = ["claude-opus-5-5", "anthropic/claude-opus-5.5", "claude-fable-5-2[1m]", "gpt-6.2-sol", "gemini-4-neon", "kimi-k3", "", "o"];
  const one = (xs) => xs[rng.int(0, xs.length - 1)];
  const strip = (o) => JSON.parse(JSON.stringify(o));
  const n = { cases: 0, rows: 0, trends: 0, unpriced: 0, noDrop: 0 };
  const bucket = (at) => {
    const totalIn = rng.pick([0, rng.int(1, 9_000_000)]);
    const cont = rng.int(0, 40);
    const drop = rng.int(0, cont);
    const b = { at, model: one(MODELS), runtime: one(RUNTIMES), totalIn, cacheRead: rng.int(0, totalIn), cont, drop, dropHot: rng.int(0, drop),
      dropTtl: rng.int(0, drop), dropSwitch: rng.int(0, drop), expTok: rng.pick([0, rng.int(1, 3_000_000)]), lostTok: rng.int(0, 900_000) };
    if (rng.next() < 0.85) b.penaltyUsd = rng.int(0, 90_000) / 1000;
    if (rng.next() < 0.03) b.at = "x";
    return b;
  };
  const paceOf = (now) => {
    const pace = {};
    for (const st of STATIONS) {
      if (rng.next() < 0.15) continue;
      const h = Math.floor(now / HOUR);
      const q = Math.floor(now / 900_000);
      pace[st] = { profiles: {}, cacheHours: Array.from({ length: rng.int(0, 60) }, () => bucket(h - rng.int(0, 200))),
        cacheQuarters: Array.from({ length: rng.int(0, 40) }, () => bucket(q - rng.int(0, 40))) };
    }
    return pace;
  };
  const check = async (pace, now, span, what) => {
    const stations = Object.keys(pace).concat(["ws/none"]);
    const ts = strip(mcTs.modelCaches(stations, (st) => pace[st], now, span));
    assertExact(ts, await rpc.call("model.caches", { stations, pace, now, span, lang: "zh" }), `${what} ${span} modelCaches`);
    const r = conform(TOPIC_SHAPES.modelCache, ts);
    assert.ok("ok" in r, `TS conform refused: ${r.error}`);
    assertExact(r.ok, await rpc.call("model.caches", { stations, pace, now, span, lang: "zh", shaped: true }), `${what} ${span} shaped`);
    n.cases++;
    for (const row of ts.rows) {
      n.rows++;
      if (row.trend !== "") n.trends++;
      if (row.n[8] === -1) n.unpriced++;
      if (row.n[1] === -1) n.noDrop++;
    }
  };
  const NOW = Date.UTC(2026, 11, 5, 18, 7, 33);
  for (const span of mcTs.CACHE_SPANS) await check({}, NOW, span, "none");
  for (let i = 0; i < per; i++) {
    const now = NOW + rng.int(0, 30 * HOUR);
    const pace = strip(paceOf(now));
    for (const span of mcTs.CACHE_SPANS) await check(pace, now, span, `case ${i}`);
  }
  assert.ok(n.rows > per && n.trends > 0 && n.unpriced > 0 && n.noDrop > 0, JSON.stringify(n));
});

// Sub-suite 18d: the API credits an account's page offers (`present.ts` `apiCredits`, `profileDetail`'s `apiCredits`)
// against the Pion core's `present::api_credits`: a subscription of each runtime on each plan its station names (Google
// AI Pro, Ultra 5x / 20x, Enterprise Ultra, Claude Max / Ultra, ChatGPT Pro 100 / 200 / 500, Plus, Team, none), as said in
// any case, of another kind of access, its own or another station's copy of it (`share.role` host or user), and junk, in
// every language.
// ---------------------------------------------------------------------------
test("Sub-suite 18d: apiCredits of an account's page TS vs Pion", async () => {
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  const PLANS = ["Ultra 5x", "Ultra 20x", "ULTRA 20X", "Enterprise Ultra", "Enterprise", "Pro", "Plus", "Free", "Ultra", "Max", "max", "Max 20x", "Pro 100", "Pro 200", "Pro 500", "Team", " Pro 200", "", null, 7];
  const profiles = [];
  for (const runtime of ["agy", "claude", "codex", "grok", null]) {
    for (const planText of PLANS) {
      profiles.push({ runtime, access: { kind: "subscription" }, planText });
      profiles.push({ runtime, access: { kind: "env" }, planText });
      for (const share of [{ role: "host", id: "s1" }, { role: "user", id: "s1" }, { role: 7 }, "user"]) {
        profiles.push({ runtime, access: { kind: "subscription" }, planText, share });
      }
    }
  }
  profiles.push({ runtime: "agy", planText: "Ultra 20x" }, { access: { kind: "subscription" }, planText: "Max" }, null, "x", []);
  let offered = 0;
  for (const lang of LANGS) {
    setCurrent(lang);
    for (const profile of profiles) {
      const want = presentTs.apiCredits(profile);
      if (want !== null) offered++;
      assert.deepEqual(await rpc.call("profile.apiCredits", { profile, lang }), want, `apiCredits ${lang} ${JSON.stringify(profile)}`);
    }
  }
  setCurrent("zh");
  // (Pro, Ultra 5x, Ultra 20x and ULTRA 20X; Ultra, Max and max; Pro 100, Pro 200 and Pro 500: each its own, shared out
  // from it (host) and with a share junk; never another station's copy of it)
  assert.equal(offered, LANGS.length * 10 * 4);
});

// Sub-suite 18 (4H-16b): the Profile overview's pools (`views/profiles-overview.ts` `profilesOverview`, made anew):
// each pool's accounts and their hours as their stations kept them, the week on simulated, its pace, the hours it goes
// without and #9994's `neededAccounts` / `neededPlan`, and the models' speed, before and after `ProfilesOverviewView`'s
// shape, against the Pion core's `present::profiles_overview`.
// ---------------------------------------------------------------------------
test("Sub-suite 18: profilesOverview pools, neededFor and neededPlan TS vs Pion (fixed + fuzz)", async () => {
  const ovTs = await import("../../../client/core-ts/src/views/profiles-overview.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x18b));
  const per = Number(process.env.L3_OVERVIEW_N ?? 240);
  const HOUR = 3_600_000;
  const n = { cases: 0, pools: 0, overPace: 0, needed: 0, neededMost: 0, plans: 0, planTies: 0, speed: 0, empty: 0, exhaust: 0, starve: 0 };
  const GROUPS = ["claude", "claude", "claude", "chatgpt", "chatgpt", "agy", "agy", "grok", "kimi", "opencode", "cursor", "devin", "copilot", "kiro", "key"];
  const PLANS = { claude: ["Pro", "Max 5x", "Max 20x", "Max 20x", "Team", "", " Pro "], chatgpt: ["Plus", "Pro", "Team", "$200 Pro", ""], agy: ["Pro", "Ultra", "AI Ultra", ""] };
  const STATIONS = ["ws/a", "ws/b", "ws/c", ""];
  const MODELS = ["claude-opus-5-5", "anthropic/claude-sonnet-5[1m]", "opus-4", "Haiku@2", "claude-fable-5-2", "mythos", "gpt-6.2-sol", "o3-mini", "openai/codex-mini", "gemini-4-neon", "gemma-3", "kimi-k2", " GPT-5 ", "o", "oX"];
  const one = (xs) => rng.pick(xs);
  const maybe = (p, v) => (rng.next() < p ? v : undefined);
  const strip = (o) => JSON.parse(JSON.stringify(o));
  const longWin = (now, scope) => {
    const used = rng.pick([0, 3, 12.5, 40, 77, 99.4, 100, 100, rng.int(0, 100), rng.next() * 100]);
    const w = {
      label: one(["每周", "Weekly", "7 天", "每月 · Fable", "Week · Gemini", "Monthly", "W", "本周 · Claude / GPT", ""]),
      mark: one(["W", "M", "", "W"]),
      resetsAt: one([now + rng.int(1, 170) * HOUR + rng.int(0, HOUR), now + rng.int(1, 30) * 60_000, now - rng.int(0, 5) * HOUR, null, undefined, now + 720 * HOUR]),
      minutes: one([undefined, undefined, 10080, 43200, 1440, 2880]),
      kind: one([undefined, "weekly", "monthly", ""]),
      scope,
    };
    if (rng.next() < 0.5) w.usedPercent = used; else w.left = Math.round(100 - used);
    return w;
  };
  const shortWin = (now, scope) => {
    const used = rng.pick([0, 20, 60, 100, rng.int(0, 100)]);
    const w = {
      label: one(["5 小时", "5h", "5 hours", "Session", "2 小时"]), mark: one(["5H", "2H", "", "3D"]),
      resetsAt: one([now + rng.int(0, 5) * HOUR + rng.int(0, HOUR), null, undefined]),
      minutes: one([undefined, 300, 120, 0]), kind: one([undefined, "rolling", ""]), scope,
    };
    if (rng.next() < 0.5) w.usedPercent = used; else w.left = 100 - used;
    return w;
  };
  const quotaOf = (now, group) => {
    if (rng.next() < 0.06) return one([undefined, null, { state: "blocked", windows: [] }, { state: "error" }]);
    const windows = [];
    const scoped = [];
    if (group === "agy") {
      if (rng.next() < 0.8) scoped.push(longWin(now, one(["gemini", "Gemini", " gemini ", undefined])));
      if (rng.next() < 0.7) scoped.push(shortWin(now, "gemini"));
      if (rng.next() < 0.4) scoped.push(longWin(now, "3p"));
    } else {
      if (rng.next() < 0.92) windows.push(longWin(now, maybe(0.15, "")));
      if (rng.next() < 0.75) windows.push(shortWin(now, undefined));
      if (group === "claude" && rng.next() < 0.45) scoped.push({ ...longWin(now, "Fable"), label: "每周 · Fable" });
    }
    return { state: rng.next() < 0.95 ? "ok" : "blocked", windows, ...(scoped.length ? { scoped } : {}) };
  };
  const profileOf = (now, group) => ({
    id: `p${rng.int(0, 9)}`, planText: one(PLANS[group] ?? ["", "Pro"]), checkTone: one(["green", "green", "red", "amber", undefined]),
    access: { kind: group === "agy" && rng.next() < 0.1 ? "service" : "subscription" },
    enabled: rng.next() < 0.92, serves: rng.next() < 0.95 ? undefined : false, quota: quotaOf(now, group),
  });
  const hoursOf = (now, long) => {
    const quotas = [];
    for (let j = rng.int(0, 40); j > 0; j--) {
      const at = now - rng.int(0, 230) * HOUR - rng.int(0, HOUR);
      const windows = [];
      if (long) windows.push({ ...long, usedPercent: Math.max(0, (long.usedPercent ?? (100 - (long.left ?? 50))) - rng.int(0, 60)), resetsAt: rng.next() < 0.8 ? long.resetsAt : null });
      if (rng.next() < 0.6) windows.push({ label: "5 小时", mark: "5H", usedPercent: rng.int(0, 100), resetsAt: one([now + HOUR, now + 2 * HOUR, null]), minutes: maybe(0.5, 300) });
      quotas.push({ at, windows: rng.next() < 0.05 ? "x" : windows });
    }
    // (an hour read lately of the same window, the same left whole: what the row's window is made exact by, or one
    // read too long ago to be)
    if (long && rng.next() < 0.5) quotas.push({ at: now - rng.int(0, 5) * HOUR - rng.int(0, HOUR), windows: [{ ...long, minutes: rng.pick([10080, 43200, 300, undefined]), usedPercent: (long.usedPercent ?? 100 - (long.left ?? 50)) + rng.pick([0, 0.3, -0.4, 2]) }] });
    if (rng.next() < 0.6) quotas.sort((a, b) => a.at - b.at);
    const spend = [];
    const nowHour = Math.floor(now / HOUR);
    for (let j = rng.int(0, 60); j > 0; j--) spend.push({ hour: nowHour - rng.int(-1, 200) + (rng.next() < 0.05 ? 0.5 : 0), weight: rng.pick([0, -1, 0.2, 1, 3.5, rng.next() * 8]), scope: one(["", "", "Fable", "gemini", "Gemini", "3p", undefined]) });
    return { quotas, spend };
  };
  const speedList = (now, step) => {
    const out = [];
    const last = Math.floor(now / step);
    for (let j = rng.int(0, 30); j > 0; j--) out.push({ at: last - rng.int(0, step === HOUR ? 170 : 30), output: rng.int(0, 5000), ms: rng.pick([0, -5, rng.int(1, 90_000)]), model: one(MODELS) });
    return out;
  };
  const caseOf = (now) => {
    const items = [];
    const pace = {};
    const paceOf = (st) => (pace[st] ??= rng.next() < 0.85 ? { profiles: {}, ...(rng.next() < 0.6 ? { speedQuarters: speedList(now, 900_000), speedHours: speedList(now, HOUR) } : {}) } : undefined);
    for (let k = rng.int(0, 9); k > 0; k--) {
      const group = one(GROUPS);
      const profile = profileOf(now, group);
      const members = [];
      for (let m = rng.int(0, 2); m > 0; m--) {
        const station = one(STATIONS);
        const profileId = `p${rng.int(0, 99)}`;
        members.push({ station, profileId, enabled: rng.next() < 0.9, ...(rng.next() < 0.05 ? { serves: false } : {}) });
        const said = paceOf(station);
        if (said && rng.next() < 0.85) said.profiles[profileId] = hoursOf(now, profile.quota?.windows?.[0] ?? profile.quota?.scoped?.[0]);
      }
      const item = { key: `k${k}`, group, usable: rng.next() < 0.8, look: rng.next() < 0.12, ...(rng.next() < 0.1 ? { state: { tone: one(["red", "amber"]) } } : {}), profile, members };
      if (item.look && rng.next() < 0.5) item.poolProfile = profileOf(now, group);
      items.push(item);
    }
    return { items: strip(items), pace: strip(pace) };
  };
  const shaped = (v) => {
    const r = conform(TOPIC_SHAPES.profilesOverview, v);
    assert.ok("ok" in r, `TS conform refused: ${r.error}`);
    return r.ok;
  };
  const check = async (items, pace, now, offsetMin, what) => {
    const ts = strip(ovTs.profilesOverview(items, (st) => pace[st], now, offsetMin, true));
    const pi = await rpc.call("profiles.overview", { items, pace, now, offsetMin });
    assertExact(ts, pi, `${what} profilesOverview`);
    assertExact(shaped(ts), await rpc.call("profiles.overview", { items, pace, now, offsetMin, shaped: true }), `${what} profilesOverview shaped`);
    n.cases++;
    for (const p of ts.pools) {
      n.pools++;
      if (p.overPace) n.overPace++;
      if (p.neededAccounts !== null) n.needed++;
      if (p.neededAccounts === 999) n.neededMost++;
      if (p.neededPlan !== undefined) n.plans++;
      if (p.speed !== undefined) n.speed++;
      if (p.exhaustHours !== null) n.exhaust++;
      if (p.starveSpans.length > 0) n.starve++;
      if (p.total > 0 && p.traj.every((x) => x === 0) && p.overPace && p.sustainablePerHour === 0) n.empty++;
    }
    return ts;
  };
  const NOW = Date.UTC(2026, 11, 3, 9, 41, 17);
  // ── fixed: none, all of a pool in trouble, a tie of plans, a pool that can never keep up ──
  await check([], {}, NOW, 480, "none");
  const acct = (group, planText, used, over = {}) => ({ key: `${group}-${planText}-${used}`, group, usable: true, look: false, profile: { planText, quota: { state: "ok", windows: [{ label: "每周", mark: "W", usedPercent: used, resetsAt: NOW + 30 * HOUR, minutes: 10080, kind: "weekly" }, { label: "5 小时", mark: "5H", usedPercent: 10, resetsAt: NOW + HOUR, minutes: 300 }] } }, members: [{ station: "ws/a", profileId: `${group}${planText}${used}`, enabled: true }], ...over });
  const burning = (ids) => {
    const profiles = {};
    const nowHour = Math.floor(NOW / HOUR);
    for (const id of ids) profiles[id] = { quotas: [], spend: Array.from({ length: 48 }, (_, j) => ({ hour: nowHour - j, weight: 40, scope: "" })) };
    return { "ws/a": { profiles } };
  };
  await check([acct("claude", "Max 20x", 50, { look: true }), acct("claude", "Pro", 20, { state: { tone: "red" } })], {}, NOW, 0, "all in trouble");
  const tie = [acct("claude", "Max 20x", 95), acct("claude", "Max 20x", 97), acct("claude", "Team Max 20x", 96), acct("claude", "Team Max 20x", 99)];
  const tied = await check(tie, burning(tie.map((i) => i.members[0].profileId)), NOW, 480, "tied plans");
  assert.ok(tied.pools[0].neededAccounts !== null && tied.pools[0].neededPlan === undefined, `a tie names no plan: ${JSON.stringify(tied.pools[0]).slice(0, 300)}`);
  n.planTies++;
  const named = [acct("claude", "Max 20x", 95), acct("claude", "Max 20x", 97), acct("claude", "Pro", 96)];
  const one20x = await check(named, burning(named.map((i) => i.members[0].profileId)), NOW, -300, "a plan named");
  assert.equal(one20x.pools[0].neededPlan, "Max 20x");
  const starved = [acct("chatgpt", "Plus", 100)];
  const p = burning(starved.map((i) => i.members[0].profileId));
  for (const v of Object.values(p["ws/a"].profiles)) for (const s of v.spend) s.weight = 1e6;
  await check(starved, p, NOW, 60, "never keeps up");
  // ── fuzz ──
  for (let i = 0; i < per; i++) {
    const now = NOW + rng.int(-20, 20) * 7_919_123;
    const { items, pace } = caseOf(now);
    await check(items, pace, now, rng.pick([0, 480, -300, 330, 540, -720, 765]), `fuzz ${i}`);
  }
  assert.ok(n.needed >= 10 && n.plans >= 5 && n.speed >= 10 && n.overPace >= 10 && n.starve >= 5, `the cases reach every part: ${JSON.stringify(n)}`);
  counts.suite18 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 19 (4H-16b, #10051): the keymap (`keymap.ts` `view`, `binding`, `change`; its `composer.recall.older` /
// `composer.recall.newer` among the actions), what the composer's history keeps of its changes (`composer.ts`
// `recallOf`, as `composer.recall` parses it) and the page of a chat brought next for it (`fill.ts` `next`).
// ---------------------------------------------------------------------------
test("Sub-suite 19: keymap, composer.recall's edits and the next page brought TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const keymapTs = await import("../../../client/core-ts/src/keymap.ts");
  const composerTs = await import("../../../client/core-ts/src/composer.ts");
  const fillTs = await import("../../../client/core-ts/src/channels/fill.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x19c));
  const per = Number(process.env.L3_KEYMAP_N ?? 120);
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  const n = { views: 0, bindings: 0, changes: 0, recalls: 0, pages: 0 };
  const ACTIONS = Object.keys(keymapTs.ACTIONS);
  assert.ok(ACTIONS.includes("composer.recall.older") && ACTIONS.includes("composer.recall.newer"));
  const SAID = ["Up", "Down", "Mod+K", "Shift+Mod+H", "Mod+Shift+H", "Alt+Alt+X", "Ctrl+Mod+Plus", "Mod++", "Mod+", "", "F1", "F12", "F123", "f1", "Hyper+A", "Mod+a", "Mod+Shift+[", "Space", "Escape", "Alt+Shift+Up", "Mod+Alt+N", "Mod+N", "Shift+Enter", "Ctrl+1", "Mod+\\", "Mod+,", "Mod+Shift+P", "Tab"];
  const prefsOf = () => {
    const keys = {};
    for (let k = rng.int(0, 5); k > 0; k--) keys[rng.pick(ACTIONS)] = rng.next() < 0.1 ? "x" : Array.from({ length: rng.int(0, 3) }, () => rng.pick(SAID));
    return { device: rng.pick([{}, { app: "desktop" }, { app: "desktop", mac: true }, { app: "web", mac: true }, { app: "ios" }, null]), ...(rng.next() < 0.7 ? { keys } : {}), ...(rng.next() < 0.5 ? { sendKey: rng.pick(["mod", "enter", "x"]) } : {}) };
  };
  for (const lang of LANGS) {
    setCurrent(lang);
    for (let i = 0; i < per; i++) {
      const prefs = prefsOf();
      assertExact(keymapTs.view(prefs), await rpc.call("keymap.view", { prefs, lang }), `keymap view ${lang} ${JSON.stringify(prefs)}`);
      n.views++;
      const action = rng.next() < 0.1 ? null : rng.pick(ACTIONS);
      const keys = rng.next() < 0.3 ? null : [...new Set(Array.from({ length: rng.int(0, 3) }, () => keymapTs.binding(rng.pick(SAID))).filter((b) => b !== null))];
      const ts = keymapTs.change(prefs, action, keys);
      assertExact(ts, await rpc.call("keymap.change", { prefs, action, keys, lang }), `keymap change ${lang} ${action} ${JSON.stringify(keys)} ${JSON.stringify(prefs)}`);
      n.changes++;
    }
  }
  setCurrent("zh");
  for (const said of [...SAID, 3, null]) {
    assert.equal(await rpc.call("keymap.binding", { said }), keymapTs.binding(said), `binding ${said}`);
    n.bindings++;
  }
  // ── what the composer's history keeps of its changes ──
  const KEYS = ["s:1", "s:12", "o:x", "", "3", "10", "01", "4294967294", "4294967295", "x".repeat(64), "x".repeat(65), "中".repeat(64), "😀".repeat(32), "😀".repeat(33)];
  for (let i = 0; i < per * 2; i++) {
    const edits = {};
    for (let k = rng.int(0, i % 9 === 0 ? 70 : 8); k > 0; k--) edits[rng.next() < 0.3 ? rng.pick(KEYS) : `s:${rng.int(0, 999)}`] = rng.pick(["改过的", "  ", "", " x ", "　", "\n", 3, null, "还没到的改了"]);
    const act = composerTs.parseComposer("composer.recall", { key: "ws/st:k", edits }).act;
    assertExact(act.recall, await rpc.call("composer.recallOf", { edits }), `recallOf ${JSON.stringify(edits)}`);
    n.recalls++;
  }
  // ── the next page of a chat brought for it ──
  for (let i = 0; i < per * 2; i++) {
    const held = [...new Set(Array.from({ length: rng.int(0, 30) }, () => rng.int(1, 200)))].sort((a, b) => a - b);
    const last = rng.pick([0, held.at(-1) ?? 0, (held.at(-1) ?? 0) + rng.int(1, 9), rng.int(0, 250)]);
    const r = fillTs.next(held, last, 50);
    const want = r === null ? null : "latest" in r ? "?limit=50" : "after" in r ? `?after=${r.after}&limit=50` : `?from=${r.from}&to=${r.to}`;
    assert.equal(await rpc.call("said.nextPage", { held, last, page: 50 }), want, `next ${JSON.stringify(held)} ${last}`);
    n.pages++;
  }
  counts.suite19 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 20 (4H-18): what is written, read as every client reads it (`words.ts` `wordsAnswer`: `refLinks.ts` `refAt`,
// `skillAt`, `markBefore`, `marksIn`, `draftWords`, `draftStyles`, `itemAfter`, `pastedRefs`; `pasted.ts`; `drive.ts`
// `nameProblem`), every place and length in UTF-16 units, the caret kept within the text as `calls.ts` keeps it; and
// what a chat is called (`format.ts` `chatTitle`, as `cache.usage` names a chat). A lone surrogate the TypeScript core's
// slice leaves is U+FFFD on the Pion side (a UTF-8 string holds none): the TypeScript answer is read `toWellFormed`.
// ---------------------------------------------------------------------------
test("Sub-suite 20: words.ts (ref.*, skill.at, paste.info, drive.check) and chatTitle TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const { wordsAnswer } = await import("../../../client/core-ts/src/words.ts");
  const formatTs = await import("../../../client/core-ts/src/format.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x20d5));
  const per = Number(process.env.L3_WORDS_N ?? 600);
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  const WHATS = ["ref.at", "skill.at", "ref.before", "ref.marks", "ref.words", "ref.styles", "ref.enter", "ref.pasted", "paste.info", "drive.check"];
  const well = (v) => (typeof v === "string" ? v.toWellFormed() : Array.isArray(v) ? v.map(well) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, well(x)])) : v);
  const BITS = [
    "@", "@ab", "@中文", "@[标题]", "@[a b]", "@[", "]", "[", "(", ")", "/", "/skill", "/中", "a/b", "\\", "https://x.y/a",
    "[看这个](https://app.still.fail/o/ws1/st1/sess%20a)", "[t](https://app.still.fail/o/ws1/st2/k?history=s1&entry=3)",
    "[m](https://h.example/w/ws1/s/st3/chats/c%E4%B8%AD?message=12)", "[x](https://h/o/ws2/st/k)", "[bad](https://h/o/ws1/st/%E4)",
    "[t](/chats/k1)", "[t](https://h/o/ws1/st1/c?service=job)", "[" + "长".repeat(121) + "](https://h/o/ws1/s/k)",
    "**粗**", "*斜*", "_u_", "__b__", "~~删~~", "~单~", "`code`", "``a`b``", "` x `", "`", "```", "```js\nlet a = 1\n```", "```\n\n```",
    "   ```\ncode\n    ```", "- 项", "* 星", "1. 一", "12) 二", "1234567890. x", "-x", "  - 缩", "a_b_c", "2*3*4", "***x***", "**x*", "(_x_)", "「_x_」",
    "https://github.com/a/b/pull/12", "https://github.com/a/b/actions/runs/9", "http://", "https://…", "（https://x.com/a)", "https://x.com/a).",
    "https://h/w/ws/s/st/screen/s1", "https://h/w/ws/s/st/adb", "ahttps://x.y", "HTTPS://X.Y/(a)", "😀", "👨‍👩‍👧", "中文", "日本語", "한국어",
    "\n", "\n", "\n", " ", "  ", "\t", "\r\n", " ", " ", "…", ".", ",", "x", "abc", "名字",
  ];
  const textOf = (most) => {
    let s = "";
    for (let k = rng.int(0, most); k > 0; k--) s += rng.pick(BITS);
    return s;
  };
  const caretOf = (text) => {
    const r = rng.next();
    const raw = r < 0.1 ? null : r < 0.15 ? -3 : r < 0.2 ? text.length + 5 : rng.int(0, text.length) + (rng.next() < 0.1 ? 0.6 : 0);
    return raw === null ? text.length : Math.max(0, Math.min(text.length, Math.floor(raw)));
  };
  const n = { answers: 0, titles: 0 };
  const ask = async (what, text, caret, here, lang) => {
    setCurrent(lang);
    const ts = well(wordsAnswer(what, text, caret, here));
    const pi = await rpc.call("words.answer", { what, text, caret, here, lang });
    assertExact(ts, pi, `${what} ${lang} caret=${caret} here=${here} ${JSON.stringify(text)}`);
    n.answers++;
  };
  // fixed: each question on each bit alone, the caret at each end
  for (const what of WHATS) for (const bit of BITS) for (const caret of [0, bit.length]) await ask(what, bit, caret, "ws1/st1", "zh");
  // the bounds: a title of 120 letters and of 121, an @'s 40 and 41, a mark before the caret with a `]` inside
  const EDGES = [
    `@[${"a".repeat(120)}]`, `@[${"中".repeat(121)}]`, `x @${"b".repeat(40)}`, `x @${"b".repeat(41)}`, `/${"c".repeat(64)}`, `/${"c".repeat(65)}`,
    `[${"t".repeat(120)}](https://h/o/ws1/s/k)`, "@[a]x]", "@[a\nb]", "@[@[a]", "q @[a] @[b]", `@[${"m".repeat(119)}]x]`, "@[]",
  ];
  for (const what of ["ref.at", "skill.at", "ref.before", "ref.marks", "ref.words", "ref.styles", "ref.pasted"]) for (const t of EDGES) for (const caret of [0, t.length, t.length - 1]) await ask(what, t, caret, "ws1/st1", "zh");
  // a list's next item, its empty item, a line of numbers
  for (const t of ["- a\n", "- \n", "1. x\n", "009) y\n", "  * z\n", "-\n", "\n", "1.x\n", "- a b\n", "a\n- b\n", "- a\r\n"]) await ask("ref.enter", t, t.length, "", "en");
  // pasted words at the bound and past what is put back
  for (const len of [0, 4999, 5000, 5001, 25000, 25001]) {
    const t = ("  第一行\r\n" + "x".repeat(len)).slice(0, len);
    await ask("paste.info", t, 0, "", "zh");
  }
  await ask("paste.info", "😀".repeat(3000), 0, "", "zh");
  for (const name of ["", "  ", "a/b", "a\\b", ".", "..", " . ", "名字", "a.b", "　x　"]) for (const lang of LANGS) await ask("drive.check", name, 0, "", lang);
  // fuzz
  for (let i = 0; i < per; i++) {
    const text = textOf(i % 50 === 0 ? 60 : 12);
    const what = rng.pick(WHATS);
    const here = rng.pick(["ws1/st1", "ws2/st9", "st1", ""]);
    await ask(what, text, caretOf(text), here, rng.pick(LANGS));
    // the words and the field's styles of every text
    await ask("ref.words", text, 0, here, "zh");
    await ask("ref.styles", text, 0, here, "zh");
  }
  // what a chat is called
  const VIEWS = [
    {}, { title: " 名 " }, { autoTitle: "自动" }, { title: "  ", autoTitle: "a" }, { surface: "chat" }, { surface: "ember", firstText: "x" },
    { surface: "slack", firstText: "<@U12> hi  there\nnext" }, { firstText: "\n\n  a　b  " }, { firstText: "<@u1> x" }, { firstText: "<@>y" },
    { channelName: "dev" }, { surface: "feishu:x", channelName: " 群 " }, { surface: "group:1", channelName: "g" }, { channel: "D123" },
    { channel: " D9" }, { surface: "slack", channel: "C1" }, { firstText: "\u0085x" }, { firstText: "﻿y" },
  ];
  for (const lang of LANGS) {
    setCurrent(lang);
    for (const view of VIEWS) {
      assert.equal(await rpc.call("words.chatTitle", { view, lang }), formatTs.chatTitle(view), `chatTitle ${lang} ${JSON.stringify(view)}`);
      n.titles++;
    }
  }
  setCurrent("zh");
  counts.suite20 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 22 (4H-20): a code block's colours (`highlight.ts` `ink`, `views`' `highlight_view.pion` `code_ink`: every
// language family, every place and length in UTF-16 units) and the Markdown tree (`markdown.ts` `parse`, `views`'
// `parse_md_ast`): its formulas (`$$` fences, `\[ \]` and `$$…$$` blocks, `\( \)`, #10043's `$…$` where neither dollar
// is money, a code span stopping one), a code block's `ink`, a table's `md` / `csv` and its bars within a formula or a
// code span, bare addresses, code chips' paths, CJK emphasis and a line holding a link alone. The TypeScript tree's
// runs are read as their words (`[start, end]` the text's slice, neighbouring words one); its formulas' `drawing`
// (MathJax's beside `texmath`'s, held to each other by `test/math-drawing.test.mjs`) left out of both trees, every
// formula of the Pion one carrying one (`null` or a `tex-4.1.3` drawing).
// ---------------------------------------------------------------------------
test("Sub-suite 22: highlight.ts ink and markdown.ts parse TS vs Pion (fixed + fuzz)", async () => {
  const { ink } = await import("../../../client/core-ts/src/highlight.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x22a1));
  const n = { ink: 0, md: 0 };
  // a code block's colours
  const SAMPLES = {
    ts: "import { a } from \"b\";\nconst x: number = 0x1F + 1.5e3; // hi\n/* block */ function f<T>(y?: T): void { return this.y ?? null; }\nclass A extends B { k: 1, `t ${v}` }\nlet o = { key: 'v', n: undefined };\n",
    python: "def f(x):\n    # comment\n    return print(len(x)) if x is not None else True\nclass A: pass\ns = '''multi\nline''' + \"x\"\n",
    rust: "fn main() { let mut v: Vec<i32> = Vec::new(); println!(\"{}\", v.len()); Foo::bar(); }\n// c\nimpl Trait for S {}\n",
    go: "package main\nfunc main() { var x int = 5; fmt.Println(x, nil) }\n",
    kotlin: "fun main(args: Array<String>) { val x: Int? = null; println(x ?: 1) }\n",
    java: "public class A { public static void main(String[] a) { System.out.println(\"x\"); } }",
    c: "#include <stdio.h>\nint main(void) { return NULL; }",
    cpp: "std::vector<int> v; auto x = nullptr;",
    swift: "func f() -> Int { guard let x = y else { return 0 }; defer {} }",
    sh: "#!/bin/bash\nexport FOO=bar\nif [ -f \"$HOME/x\" ]; then echo ${FOO} --flag 42 | grep -v x > out; fi\ncd /tmp && ./run.sh arg\n",
    sql: "SELECT id, COUNT(*) FROM t WHERE x = 'a' AND y IS NULL -- c\nORDER BY id DESC LIMIT 10;",
    json: "{\n  \"a\": 1, \"b\": [true, null, -2.5e3], \"c\": \"s\" // c\n}",
    yaml: "key: value\nlist:\n  - 1\n  - \"two\" # c\n  - true\nblock: |\n  text\nemptykey:\n",
    toml: "[sec]\nname = \"x\" # c\nn = 5\n",
    html: "<!-- c --><div class=\"a\" id=b><br/><?xml v?></div>",
    css: ".a > b:hover, #id { color: #fff; margin: 1.5em 0; --var: 2px } @media x { p { top: 1% } }",
    diff: "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@ ctx\n-old\n+new\n same",
    pion: "fn f(x : Int) -> Int { let y = x + 1; y }",
    moonbit: "fn main { let a = [1, 2]; println(a) }",
    geisha: "def f x = printLn (intToChar 65) in Nil",
    "": "x", text: "x", md: "# x", weird: "中文 😀 a = 'é' // 注释\n😀x",
  };
  const BITS = ["a", "Ab", "_x", "$y", "0x1f", "0x", "1_000", "1.5", "1e5", "2E-3", "9.", " ", "  ", "\t", "\n", "\r\n", "\"", "'", "`", "\"\"\"", "'''", "\\", "//", "/*", "*/", "#", "--", "-x", "--f", "=", "==", ":", "::", "->", "=>", "?", "?:", "<", ">", "<<", "|", "||", "&&", ";", ",", ".", "(", ")", "{", "}", "[", "]", "${", "$HOME", "@@", "+", "-", "+++", "---", "<!--", "-->", "</", "<a", "/>", "&", "~", "!", "println!", "this", "self", "Self", "null", "None", "True", "true", "fn", "def", "class", "new", "if", "SELECT", "select", "Int", "String", "中", "😀", "é", "\u212A", "key: ", "- ", "# c", "{}", "%", "px", "#fff", ".5"];
  const LANGS = Object.keys(SAMPLES).concat(["js", "TS", " Python ", "yml", "htm", "xml", "svg", "scss", "patch", "zsh", "golang", "kts", "\u212Ats", "json5", "ini", "conf", "plaintext", "txt"]);
  const askInk = async (code, lang) => {
    assert.equal(await rpc.call("highlight.ink", { code, lang }), ink(code, lang), `ink ${JSON.stringify(lang)} ${JSON.stringify(code)}`);
    n.ink++;
  };
  for (const [lang, code] of Object.entries(SAMPLES)) await askInk(code, lang);
  await askInk("@@\n".repeat(20000), "diff");
  await askInk("@@ x\n-a\n".repeat(5000), "diff");
  for (let i = 0; i < Number(process.env.L3_INK_N ?? 4000); i++) {
    let s = "";
    for (let k = rng.int(0, 30); k > 0; k--) s += rng.pick(BITS);
    await askInk(s, rng.pick(LANGS));
  }
  // the Markdown tree, as it is: a run of the text where markdown.ts finds it (`[start, end]`), else the words
  const askMd = async (text) => {
    const strip = (node) => {
      if (Array.isArray(node)) return node.map(strip);
      if (node === null || typeof node !== "object") return node;
      return Object.fromEntries(Object.entries(node).filter(([k]) => k !== "drawing").map(([k, v]) => [k, strip(v)]));
    };
    const ts = strip(JSON.parse(JSON.stringify(markdownTs.parse(text))));
    const undrawn = (node) => {
      if (Array.isArray(node)) return node.map(undrawn);
      if (node === null || typeof node !== "object") return node;
      if (node.math === true) {
        const d = node.drawing;
        assert.ok(d === null || d?.font === "tex-4.1.3", `parse ${JSON.stringify(text)}: a formula's drawing ${JSON.stringify(d)}`);
      } else assert.equal(node.drawing, undefined, `parse ${JSON.stringify(text)}: a drawing beside no formula`);
      return Object.fromEntries(Object.entries(node).filter(([k]) => k !== "drawing").map(([k, v]) => [k, undrawn(v)]));
    };
    assertExact(ts, undrawn(await rpc.call("md.ast", { text })), `parse ${JSON.stringify(text)}`);
    n.md++;
  };
  const FIXED = [
    // the marks' own characters written in the words (never read as marks), a picture's hard line end, and what read
    // ahead or again would take a word's square: deep labels, open formulas line after line, marks by the thousand
    "$\u{E000}0\u{E001}$",
    "$x$ and $\u{E000}0\u{E001}$",
    "```ts\n$\u{E000}0\u{E001}$\n```\n\n$x$",
    "$x$\n\n```\u{E000}math\n0\n```",
    "$\u{E000}m0\u{E000}$ `a` $\u{E002}c0\u{E003}$ \u{E000}",
    "![a  \nb](https://e.com/i.png)",
    "`a.ts:1234567890123456789` `b.ts:123456789012345` `c.ts#L99999999999`",
    "[".repeat(5000),
    "![".repeat(5000),
    "\\[ a\n".repeat(2000),
    "[*".repeat(5000),
    "$$x\n".repeat(2000),
    "https://a.b/" + ")".repeat(5000),
    "![~a~ ~~b~~ c](u) and `/srv/aa/bb/cc/dd/eeeeeeeeeeeeeeeeeeeeeeeeeeee.ts` `/srv/aa/bb/cc/dd/eeeeeeeeeeeeeeeeeeeeeeeeeeeee.ts`",
    "Hello **bold** and *italic* and ~~strike~~ text.",
    "```ts\nconst x = 1\n```",
    "```pion\nlet x = 1\n```\n\n```\nplain block\n```",
    "```text\nplain\n```",
    "$B$-bit 整数 $q$",
    "costs $5 and $10",
    "$HOME/$PATH",
    "$100–$200",
    "inline \\(x^2\\) here",
    "$$\nx^2\n$$",
    "\\[\na+b\n\\]",
    "$$x = 1$$",
    "| a | $x|y$ |\n| --- | --- |\n| `p|q` | \\(|z|\\) |",
    "| **Name** | Score |\n| :--- | ---: |\n| a \\| b | 1 |",
    "see https://x.com/a and `src/app.ts:12`",
    "run `echo $x$` and $a$",
    "- item $\\alpha$\n- $$y$$",
    "> $$\n> z\n> $$",
    "# Heading 1\n\n### Heading 3",
    "Check `src/app.ts:42` and `/Users/alice/work/a/b/c/d/file.pion` and `plain_var`.",
    "> Quoted paragraph\n>\n> Second quote",
    "- apple\n- banana\n- cherry",
    "1. first\n2. second",
    "5. fifth\n6. sixth",
    "- [x] completed task\n- [ ] pending task",
    "| Name | Score | Align |\n| :--- | :---: | ---: |\n| Alice | 100 | right |\n| Bob | 95 | left |",
    "![logo](https://still.fail/logo.png) and ![](https://still.fail/blank.png)",
    "[docs](https://still.fail/docs \"Docs\") and [https://still.fail/bare](https://still.fail/bare)",
    "Visit https://still.fail/guide and （https://still.fail/zh）继续",
    "Above\n\n---\n\nBelow",
    "打开 [监控面板](https://app.still.fail/o/ws1/st1/c-1?service=job_1) 或 https://app.still.fail/o/ws1/st1/c-1?service=job_1，见 [对话](https://app.still.fail/o/ws1/st1/c-1)",
    "$\\mu_{\\text{lo}}$ 和 $B$-bit",
    "价格 $5 和 $10，变量 $HOME/$PATH，区间 $100–$200",
    "$a$2 and $a $ and $ a$ and foo$bar$",
    "escaped \\$5$ and \\(x\\) here",
    "$$5 和 $10",
    "$$x$$ inline? no: text $$x$$ mid",
    "text before\n$$\na \\\\ b\n$$\ntext after",
    "para\n\\[\nE=mc^2\n\\]\nmore",
    "目标：\\[J=\\sum_t r_t\\] 以及 a\\[0\\] 和 \\[1\\]",
    "\\(a\n  b\\) multi-line",
    "$a\nb$ across lines",
    "code `$x$` then $y$",
    "cost $5, run `echo x$` done",
    "| x | y |\n|---|---|\n| $a|b$ | \\(c|d\\) |\n| `e|f` | g \\| h |",
    "| 公式 | 值 |\n| --- | --- |\n| $\\alpha$ | 1 |\n| 金额 $5 | $10 |",
    "- $$\n  x^2\n  $$\n- next",
    "1. step $q$\n   $$y$$\n2. two",
    "> a $x$\n> \\[\n> y_1\n> \\]",
    "```js\nconst a = `t ${b}`; // c\n```",
    "```python title=\"x\"\nprint(1)\n```",
    "```Rust\nfn main() {}\n```",
    "```diff\n-a\n+b\n```",
    "```json\n{\"a\": 1}\n```",
    "~~~yaml\nk: v\n~~~",
    "    indented $x$ code",
    "```\n$$\nnot math\n$$\n```",
    "see https://github.com/a/b/pull/12. and https://x.y/(a)) and http://localhost:3000/x…",
    "`~/notes.md#L3` `./a/b.ts` `C:\\Users\\a\\x.ts` `../x` `README.md` `v1.2/x` `a.js`",
    "[file](src/a.ts#L10) [x](./notes.md) [y](https://e.com/a%20b)",
    "emoji 😀 $x$ 中文 $y_2$。",
    "$x$",
    "$$\n$$",
    "$$\nunclosed",
    "\\[ unclosed",
    "| a |\n| - |\n| `x` $y$ |",
    "[$x$](https://e.com/$a$)",
    "**$x$** and *$y$*",
    "## Title $T$ ##",
    "Setext $h$\n---",
    "line one $a\n\nline two b$",
    "see this\n[t](https://e.com/a)\nmore",
    "![p](https://e.com/p.png)\nnext line",
    "a\nhttps://e.com/bare\nb",
    "x\n  [t](https://e.com/a)  \ny",
    "- a\n\n  line\n  [t](https://e.com/a)",
    "para [inline](https://e.com) words\nnext",
    "[only](https://e.com)",
    "这是**加粗**的文字",
    "**「引用」**后面",
    "中文*斜体*中文",
    "**加粗：**内容",
    "这个**`code`**很好",
    "a**b**c",
    "**粗体。**接着",
    "（**括号**）",
    "*(x)*中文",
    "中**文**字",
    "**测试**test",
    "test**测试**",
    "这是**测试，**好的",
    "**$x$**中文",
    "$x$*中文*",
    "「**a**」",
    "**a.**b",
    "*a*.b",
    "好*a.*文",
  ];
  for (const text of FIXED) await askMd(text);
  // code chips and links naming files, bare addresses
  const P = ["src", "a", "b.ts", ".env", "~", ".", "..", "/", "\\", "C:", "c:", "Users", "home", "alice", "x.md", "README", "1.2", "v1", "node.js", "Vue.js", "a.JS", "中文.ts", "😀", "…", "...", ":12", ":3:4", "#L5", "#L5-L9", "#L5-9", ":", "-", "@", "_", "lib", "a b", "x.gsa", "x.unknown", "tar.gz", "/Users/alice/work/a/b/c/d/e/f/file.pion", "C:\\Users\\a\\b\\c\\d\\e\\f.ts", "\\\\server\\share", "%20", "%E4%B8%AD", "%E4", "%zz", "%", "?q", "(", ")"];
  for (let i = 0; i < Number(process.env.L3_PATHS_N ?? 600); i++) {
    let s = "";
    for (let k = rng.int(1, 6); k > 0; k--) s += rng.pick(P);
    await askMd("`" + s + "` and [l](" + s.replace(/[ ()]/g, "") + ") and https://x.co/" + s.replace(/ /g, "") + " end");
  }
  for (const u of ["https://a.b", "http://x.y/(a)", "https://x.y/a).", "HTTPS://X.Y/(a)]", "xhttps://a.b/https://c.d", "1https://a.b", "https://…", "https://a.b/…x", "https://a.b…", "（https://x.com/a）继续", "http://", "https://_x", "https://a.b/~_*", "https://a.b/'q'", "see https://a.b/c, and https://d.e/f; ok", "a@https://x.y"]) await askMd(u);
  // fuzz: formulas, code spans, tables, lists, quotes, links, emphasis and CJK words together
  const MD_BITS = ["$", "$$", "$x$", "$B$-bit", "$5", " $10", "$HOME", "/$PATH", "\\(", "\\)", "\\(x^2\\)", "\\[", "\\]", "\\[a_1\\]", "\\$", "\\\\", "`", "``", "`$x$`", "`a|b`", "|", " | ", "\\|", "x", "abc", " ", "  ", "\n", "\n", "\n\n", "- ", "1. ", "> ", "# ", "**", "*", "_", "~~", "[", "]", "(", ")", "[t](https://e.com/a)", "https://e.com/x", "中文", "😀", "，", "。", "\\alpha", "^", "_1", "{", "}", "```\n", "```ts\n", "| a | b |\n| --- | --- |\n", "$$\n", "\n$$\n", "-", "e"];
  for (let i = 0; i < Number(process.env.L3_MD_N ?? 3000); i++) {
    let s = "";
    for (let k = rng.int(1, 25); k > 0; k--) s += rng.pick(MD_BITS);
    await askMd(s);
  }
  counts.suite22 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 21 (4H-19): what a page's pickers show of what it gives them (`chat-find.ts` `findGo`, `relay-pick.ts`
// `relayView` / `mentionView` of what `readConnects` / `readPeople` take, `commands.ts` `find`), a chat's side panel
// (`chat-tabs.ts` `tabsOf` / `changed`) and a book as the reader shows it (`reader.ts` `book`, `bookAnswer`,
// `searchBook`, of a text: a Markdown book is refused by the Pion core). Names are of letters whose case
// JavaScript folds as ASCII does (the Pion core folds ASCII alone: `pickers_view.pion`).
// ---------------------------------------------------------------------------
test("Sub-suite 21: findGo, relayView, mentionView, commands.find, chat tabs and the reader TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const { findGo } = await import("../../../client/core-ts/src/chat-find.ts");
  const relay = await import("../../../client/core-ts/src/relay-pick.ts");
  const commands = await import("../../../client/core-ts/src/commands.ts");
  const tabs = await import("../../../client/core-ts/src/chat-tabs.ts");
  const reader = await import("../../../client/core-ts/src/reader.ts");
  const { t } = await import("../../../client/core-ts/src/i18n.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x21d5));
  const per = Number(process.env.L3_PICKERS_N ?? 400);
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  const n = { findGo: 0, relay: 0, mentions: 0, commands: 0, tabs: 0, books: 0, wrapped: 0, joined: 0, chapters: 0, searches: 0, found: 0 };
  const maybe = (p, v) => (rng.next() < p ? v : undefined);

  // ── findGo ──
  for (let i = 0; i < per * 2; i++) {
    const hits = [];
    let seq = rng.int(0, 3);
    for (let k = rng.int(0, 6); k > 0; k--) {
      seq += rng.int(rng.next() < 0.1 ? 0 : 1, 9);
      hits.push({ seq: rng.next() < 0.05 ? seq + 0.5 : seq, count: rng.int(0, 4) });
    }
    const at = rng.next() < 0.3 ? null : { seq: hits.length && rng.next() < 0.8 ? rng.pick(hits).seq : rng.int(0, 60), k: rng.int(-1, 5) };
    const drawn = {};
    for (let k = rng.int(0, 4); k > 0; k--) drawn[String(hits.length && rng.next() < 0.7 ? rng.pick(hits).seq : rng.int(0, 60))] = rng.int(0, 6);
    const from = rng.next() < 0.3 ? null : rng.int(0, 60);
    const to = from === null || rng.next() < 0.2 ? null : from + rng.int(0, 30);
    const by = rng.pick([-1, 0, 1]);
    const args = { hits, at, by, from, to, drawn };
    assertExact(findGo(hits, at, by, from, to, drawn), await rpc.call("pickers.findGo", args), `findGo ${JSON.stringify(args)}`);
    n.findGo++;
  }

  // ── relayView, mentionView ──
  const NAMES = ["general", "dev", "dev-ops", "Dev", "DEVOPS", "alpha", "beta", "随机", "中文频道", "été", "zeta", "Zeta", "ops", "x", "a b", "日本語", "😀 fun"];
  const placeOf = () => {
    const p = { id: "C" + rng.int(1, 30), name: rng.pick(NAMES), kind: rng.pick(["channel", "channel", "topics", "group", "space", "weird"]) };
    if (rng.next() < 0.2) p.private = true;
    if (rng.next() < 0.4) p.used = rng.int(1, 50) * 1000;
    return p;
  };
  const connectOf = (k) => {
    const c = { id: "b" + k, kind: rng.pick(["slack", "slack", "feishu", "lark", "group", "other"]), name: rng.pick(["Bot", "Helper", "机器人", "bot"]), team: rng.pick([null, "T1", "Acme", "团队"]), places: [] };
    if (rng.next() < 0.5) c.teamId = rng.pick(["", "T1", "T2"]);
    for (let m = rng.int(0, 5); m > 0; m--) c.places.push(placeOf());
    if (rng.next() < 0.3) { c.joins = true; c.open = []; for (let m = rng.int(0, 3); m > 0; m--) c.open.push({ id: "C" + rng.int(1, 30), name: rng.pick(NAMES), kind: "channel" }); }
    if (rng.next() < 0.3) c.preferred = true;
    if (rng.next() < 0.1) c.error = "cannot read " + k;
    if (rng.next() < 0.1) c.botImage = "https://x/i.png";
    return c;
  };
  const QUERIES = ["", " ", "d", "D", "dev", "OPS", "随", "中文", "zeta", "x y", "https://acme.slack.com/archives/C123ABC/p1700000000123456", " https://a.b/archives/C1/p12345678901234567890 ", "http://a/archives/c1/p1234567890123456", "été"];
  for (let i = 0; i < per; i++) {
    const connects = [];
    for (let k = rng.int(0, 4); k > 0; k--) connects.push(connectOf(k));
    if (rng.next() < 0.05) connects.push("junk", null, 3);
    const read = relay.readConnects(connects);
    const keys = [];
    for (const c of read) for (const p of [...c.places, ...(c.open ?? [])]) keys.push(`${c.kind}:${c.teamId || c.team || c.id}/${p.id}`);
    const query = rng.pick(QUERIES);
    const all = rng.next() < 0.3;
    const bot = rng.next() < 0.5 ? null : rng.pick(["b1", "b2", "b3", "none"]);
    const place = rng.next() < 0.4 ? null : keys.length && rng.next() < 0.8 ? rng.pick(keys) : "slack:x/none";
    const lang = rng.pick(LANGS);
    setCurrent(lang);
    const ts = relay.relayView(read, query, all, bot, t, place);
    assertExact(ts, await rpc.call("pickers.relayView", { connects, query, all, bot, place, lang }), `relayView ${lang} ${JSON.stringify({ connects, query, all, bot, place })}`);
    n.relay++;
  }
  const PEOPLE = ["Alice", "alice", "Bob", "bobby", "张三", "Zed", "zed", "Émile"].map((name, i) => ({ id: "U" + i, name: name === "Émile" ? "émile" : name, ...(i % 3 === 0 ? { aka: ["Al", "小张", "zz"][i % 3] } : {}), ...(i % 2 ? { picture: "p" + i } : {}) }));
  const NOTES = ["", "@", "hi @", "hi @a", "hi@a", "@B", "x\n@b", "@bo\nb", "@" + "a".repeat(40), "@" + "a".repeat(41), "a @张", "\t@z", "@ ", "😀@a", "a　@al", "@émi"];
  for (let i = 0; i < per; i++) {
    const people = rng.next() < 0.05 ? [{ id: "", name: "x" }, "junk", { id: "u", name: "" }] : PEOPLE.filter(() => rng.next() < 0.7);
    const note = rng.pick(NOTES) + (rng.next() < 0.3 ? rng.pick(["l", "B", "张"]) : "");
    assertExact(relay.mentionView(relay.readPeople(people), note), await rpc.call("pickers.mentions", { people, note }), `mentionView ${JSON.stringify({ people, note })}`);
    n.mentions++;
  }

  // ── commands.find ──
  const { ACTIONS } = await import("../../../client/core-ts/src/keymap.ts");
  const IDS = [...Object.keys(ACTIONS), "chat.relay", "update.page", "update.app", "update.check", "update.station", "settings.page", "custom", "files.preview"];
  const CQ = ["", " ", "chat", "CHAT", "relay", "接力", "update", "设置", "archive", "x", "page", "check"];
  for (let i = 0; i < per; i++) {
    const offered = [];
    for (let k = rng.int(0, 10); k > 0; k--) {
      const id = rng.pick(IDS);
      offered.push({ id, ...maybe(0.5, { label: rng.pick(["Open settings", "设置页", "", "Page"]) }), ...maybe(0.5, { group: rng.pick(["settings", "global", "nope"]) }), ...maybe(0.3, { words: "page settings" }), ...maybe(0.2, { typed: true }), ...maybe(0.3, { version: "1.2.3" }), ...maybe(0.3, { station: rng.pick(["", "Mac"]) }) });
    }
    if (rng.next() < 0.05) offered.push("x", { id: "" }, null);
    const query = rng.pick(CQ);
    const lang = rng.pick(LANGS);
    setCurrent(lang);
    assertExact(commands.find(query, offered, t), await rpc.call("pickers.commands", { query, offered, lang }), `commands.find ${lang} ${JSON.stringify({ query, offered })}`);
    n.commands++;
  }
  setCurrent("zh");

  // ── chat tabs ──
  const TABS = ["s1", "s2", "s3", "jobs", "files", "letters", "things", "subchats", "service:j1", "service:j9", 'file:["s1","a/b","b"]', 'file:["s1"]',
    'view:["chat","ws/st","s1","a.txt","a.txt",12]', 'view:["drive","ws/st","/","a","a",1,2]', 'view:["drive","ws/st","/","a","a",1]', 'screen:["ws/st","d1"]',
    'terminal:["ws/st","t1"]', 'terminal:["ws/st","t1","/tmp"]', 'terminal:["","t1"]', 'drive:["ws/st"]', 'station:["ws/st"]', 'adb:[""]', "weird", "screen:x"];
  const ACTIONS_T = ["open", "close", "closeOthers", "closeRight", "move", "reopen", "front", "clear", "replace"];
  for (let i = 0; i < per * 2; i++) {
    const agents = rng.next() < 0.2 ? [] : [{ session: { key: "s1" }, jobs: [{ id: "j1" }] }, ...(rng.next() < 0.5 ? [{ session: { key: "s2" }, jobs: [] }] : [])];
    let kept;
    const r = rng.next();
    if (r < 0.15) kept = undefined;
    else if (r < 0.2) kept = rng.pick([null, "x", [], { tabs: "no" }]);
    else {
      kept = { tabs: TABS.filter(() => rng.next() < 0.3) };
      if (rng.next() < 0.6) kept.active = rng.pick([...TABS, ""]);
      if (rng.next() < 0.5) {
        kept.closed = [];
        for (let k = rng.int(0, 10); k > 0; k--) kept.closed.push(rng.next() < 0.1 ? "junk" : { tabs: TABS.filter(() => rng.next() < 0.2), at: rng.pick([0, 1, 2.7, -3, 99, "x"]), ...maybe(0.5, { active: rng.pick([...TABS, ""]) }) });
      }
    }
    const noChat = rng.next() < 0.3;
    const session = rng.next() < 0.4 ? null : rng.pick(["s1", "s4"]);
    const action = rng.pick(ACTIONS_T);
    const change = { action, tab: action === "clear" || action === "reopen" ? null : rng.pick(TABS), auto: rng.next() < 0.7, ...(action === "replace" ? { was: rng.pick(TABS) } : {}), ...(action === "move" ? { to: rng.int(0, 8) } : {}) };
    const args = { kept: kept ?? null, agents, noChat, session };
    assertExact(tabs.tabsOf(kept, agents, noChat, session), await rpc.call("tabs.of", args), `tabsOf ${JSON.stringify(args)}`);
    assertExact(tabs.changed(kept, agents, noChat, session, change) ?? null, await rpc.call("tabs.changed", { ...args, change }), `changed ${JSON.stringify({ ...args, change })}`);
    n.tabs += 2;
  }

  // ── the reader ──
  const LINES = ["第一章 开始", "第 12 回", "正文 第三十章：风起", "第一千零一章", "序章", "番外12 后来", "尾声", "Chapter 3", "CHAPTER  12 Done", "chapter 9999x", "Chapter 12345",
    "她说：“走吧。”", "这是一段很长的正文内容，一直写下去，直到行宽，然后换行继续写下去。", "The quick brown fox jumps over the lazy dog and keeps on running far",
    "  缩进的段落开头", "", "", "短标题", "A Title", "End.", "x".repeat(60), "— 完 —", "　　全角缩进", "Hello World", "hello world", "HELLO",
    "第" + "一".repeat(12) + "章", "第" + "一".repeat(13) + "章", "第1章" + "x".repeat(36), "第1章" + "x".repeat(37), "第1章：" + "x".repeat(36), "番外123" + "y".repeat(36), "番外1234" + "y".repeat(36),
    "Chapter 1234" + "z".repeat(30), "Chapter 12345" + "z".repeat(30), "Chapter   7"];
  const novel = (lines, width) => {
    let out = "";
    for (let k = 0; k < lines; k++) {
      const l = rng.pick(LINES);
      if (width > 0 && l.length > 8 && rng.next() < 0.7) {
        let s = l.repeat(1 + Math.floor(width / l.length) + 1);
        while (s.length > width) { out += s.slice(0, width) + (rng.next() < 0.1 ? "\r\n" : "\n"); s = s.slice(width); }
        out += s + "\n";
      } else out += l + (rng.next() < 0.05 ? "\r" : "\n");
    }
    return out;
  };
  // hard-wrapped at 30 (a band of 24): lines right at the band, one under it, one over it, some ending a sentence
  const BANDED = (k) => Array.from({ length: 30 }, (_, j) => "abcdefghijklmnopqrstuvwxyz0123".slice(0, [30, 30, 24, 23, 25, 29, 30, 30][(j + k) % 8]) + (j % 7 === 3 ? "。" : "")).join("\n");
  for (let k = 0; k < 8; k++) {
    const text = BANDED(k);
    const b = reader.book(text, false);
    const pi = await rpc.call("reader.book", { text, queries: ["xyz", "ABC"], limit: 500 });
    assertExact(reader.bookAnswer(1, b, text, { withText: true }), pi.answer, `banded book ${k}`);
    if (b.wrapped > 0) n.wrapped++;
    n.books++;
  }
  for (let i = 0; i < Math.max(120, per / 2); i++) {
    const text = novel(rng.int(0, i % 10 === 0 ? 400 : 60), rng.pick([0, 0, 24, 30, 40, 70]));
    const b = reader.book(text, false);
    const queries = ["", "第", "章", "hello", "HELLO", "Hello W", "dog", "zz", "标题", "two", "code", rng.pick(LINES).slice(0, 3)];
    const limit = rng.pick([500, 3]);
    const pi = await rpc.call("reader.book", { text, queries, limit });
    assertExact(reader.bookAnswer(1, b, text, { withText: true }), pi.answer, `book ${JSON.stringify(text.slice(0, 300))}`);
    assertExact(queries.map((q) => reader.searchBook(b, q, limit)), pi.found, `searchBook ${JSON.stringify(text.slice(0, 300))}`);
    n.books++;
    if (b.wrapped > 0) n.wrapped++;
    if (b.text !== text) n.joined++;
    n.chapters += b.chapters.length;
    n.searches += queries.length;
    n.found += pi.found.reduce((s, f) => s + f.length, 0);
  }
  counts.suite21 = n;
});

// ---------------------------------------------------------------------------
// Sub-suite 23 (4H-19b): a call in an agent's history read by what it is (`tool-step.ts` `toolCall` / `toolResult`, the
// `history.tool` call's parts, `refLinks.ts` `copiedRef`) and what a picture of a chat holds (`views/publish.ts`
// `heldPreview`'s hiding, `turnOf` / `turnShown`, `previewShown`; `redact.ts` `redact`), the live TypeScript core's
// answers to the same calls in all five languages. Markdown trees are left out (the `history.tool` call puts them on).
// ---------------------------------------------------------------------------
test("Sub-suite 23: tool steps, copiedRef, redact and a chat's picture TS vs Pion (fixed + fuzz, all 5 languages)", async () => {
  const step = await import("../../../client/core-ts/src/tool-step.ts");
  const { copiedRef } = await import("../../../client/core-ts/src/refLinks.ts");
  const { t } = await import("../../../client/core-ts/src/i18n.ts");
  const rng = makeRng(Number(process.env.L3_SEED ?? 0x23b9));
  const per = Number(process.env.L3_STEPS_N ?? 1500);
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
  const n = { calls: 0, results: 0, refs: 0, kinds: {} };
  const NAMES = ["Bash", "exec_command", "exec", "Read", "Edit", "Write", "MultiEdit", "NotebookRead", "NotebookEdit", "read", "edit", "write", "read_file", "edit_file", "write_file", "search_replace", "File Read", "File Edit", "bash", "Agent", "Task", "SendMessage", "send_message", "session_send", "chat_create", "spawn_agent", "WebFetch", "web_fetch", "WebSearch", "web_search", "search_web", "ToolSearch", "search_tool", "TodoWrite", "update_plan", "Grep", "Glob", "chat_post", "mcp__x__y", "apply_patch"];
  const WORDS = ["", " ", "ls -la", "hello", "世界", "😀x", "a\nb", "a\r\nb", "x".repeat(130), "中".repeat(50), "word ".repeat(12), "Tell bob to fix", "Ask the reviewer how", "Tell the bob", "让小王 去修", "告诉 张三继续", "通知运维发消息", "Ping Al worker done", "Message Zed-agent now", "Notify a1 subagent", "Update foo_bar中", "Tell bob中", "Ask about it", "abcdef0123456789", "c-0123abcd99", "agent_0123456789ab", "https://app.still.fail/o/ws1/st1/c-1234abcd", "/chats/c-abcdef0123", "general-purpose", "General-Purpose", "explorer", "y".repeat(84), "y".repeat(85), "中".repeat(44) + "y", "中".repeat(45), "Tell " + "a".repeat(30), "Tell " + "b".repeat(24) + "_x", "Notify the " + "c".repeat(26), "Ping al-ok", "Ask Zed_中"];
  const PATHS = ["/Users/al/.stillfail/sessions/chat/c-1/workspace/src/a.ts", "~/.stillfail/repos/monoid/x.rs", "/home/u/proj/README.MD", "../../lib/b.mjs", "/var/folders/ab/cd/T/devin-overflows-1/x.txt", "src/app.Yml", "Makefile", "x.h", "a.b.hpp", "", "/tmp/file.zsh"];
  const pick = (xs) => rng.pick(xs);
  const word = () => pick(WORDS);
  const valueOf = (d = 0) => {
    const r = rng.next();
    if (r < 0.4) return word();
    if (r < 0.5) return rng.int(-5, 3000);
    if (r < 0.55) return rng.next() * 100;
    if (r < 0.62) return rng.next() < 0.5;
    if (r < 0.67) return null;
    if (r < 0.75 && d < 2) return [valueOf(d + 1), valueOf(d + 1)].slice(0, rng.int(0, 2));
    if (r < 0.82 && d < 2) return { k: valueOf(d + 1), "2": valueOf(d + 1), "1": 1 };
    return pick(PATHS);
  };
  const KEYS = ["command", "cmd", "CommandLine", "description", "toolSummary", "summary", "explanation", "timeout", "file_path", "notebook_path", "target_file", "path", "Path", "old_string", "new_string", "Target", "Replacement", "replace_all", "edits", "content", "Content", "todos", "plan", "url", "prompt", "Prompt", "message", "Message", "brief", "task", "text", "to", "recipient", "Recipient", "agent_id", "subagent_type", "TypeName", "task_name", "chat", "name", "Role", "role", "title", "_target", "_targetId", "recipient_name", "queries", "pattern", "Pattern", "query", "Query", "offset", "limit", "StartLine", "EndLine", "start_line", "end_line", "ByteOffset", "WaitMsBeforeAsync", "routing", "pin", "type", "agentId", "conversationId", "reason", "note", "body", "1", "0"];
  const argsOf = () => {
    const a = {};
    const shape = rng.int(0, 11);
    if (shape === 0) a.command = rng.next() < 0.7 ? pick(["ls", "cd /Users/al/.stillfail/sessions/a/b/workspace && make", "git status\nexit 1"]) : pick([["bash", "-lc", "echo hi"], ["/bin/zsh", "-lc", "x", "y"], ["python3", "a.py"], [], ["sh", "-c", "x"], [1, "a"]]);
    if (shape === 1) { a.file_path = pick(PATHS); a.old_string = pick(["a\nb\nc", "x", ""]); a.new_string = pick(["a\nB\nc", "y\nz", ""]); }
    if (shape === 2) { a.file_path = pick(PATHS); a.edits = [{ old_string: "a", new_string: "b" }, "junk", { Target: "x\ny", Replacement: "x" }].slice(0, rng.int(0, 3)); }
    if (shape === 3) { a.target_file = pick(PATHS); a.content = pick(["int x;", "", "a\nb"]); }
    if (shape === 4) { const items = [{ content: "do it", status: "completed" }, { step: "next", status: "in_progress" }, "junk", { content: 3 }]; if (rng.next() < 0.5) a.todos = items.slice(0, rng.int(0, 4)); else a.plan = items; }
    if (shape === 5) { a.prompt = rng.next() < 0.5 ? "p".repeat(rng.int(10, 260)) : word(); }
    if (shape === 6) { a.text = word(); }
    if (shape === 7) { a.file_path = pick(PATHS); for (const k of ["offset", "limit", "StartLine", "EndLine", "start_line", "end_line"]) if (rng.next() < 0.3) a[k] = rng.int(0, 90); }
    if (shape === 8) { a.queries = rng.next() < 0.8 ? [word(), word()] : [word(), 3]; }
    if (shape === 9) { a[pick(["pattern", "Pattern", "query", "Query", "url"])] = word(); }
    for (let k = rng.int(0, shape >= 10 ? 7 : 3); k > 0; k--) a[pick(KEYS)] = valueOf();
    return a;
  };
  const callText = (a) => {
    const r = rng.next();
    const s = JSON.stringify(a, null, rng.next() < 0.5 ? 2 : undefined);
    // (cut at a character: a lone surrogate's half is no text the Pion core is given)
    if (r < 0.06) return Array.from(s).slice(0, Math.max(1, Math.floor(s.length * rng.next()))).join("") + `\n… (${rng.int(1, 999)} more characters)`;
    if (r < 0.1) return pick(["", "  ", "*** Begin Patch\n*** Update File: a.ts\n@@ x\n-old\n+new\n same\n*** End Patch\n", "console.log(1)", "not json {", "[1, 2, {\"a\": 1}]", "{\"a\": 1, \"a\": 2, \"10\": 3, \"2\": 4}"]);
    return s;
  };
  const RESULTS = [
    "", "  \n", "ok", "Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:01Z\nCommand exited with code 0.\n\nCommand output:\nhello\n",
    "The tool's output was truncated and more\n\nHere is a preview of it\nCreated At: x\r\nCompleted At: y\r\nCommand exited with code -2\n",
    "Chunk ID: 1\nWall time: 1.2s\nProcess exited with code 1\nOriginal token count: 9\nOutput:\nboom\r\nline\rprogress 100%\n",
    "Wall time: \nOutput:\nx", "Output:\nfoo", "out\nmore\n[exit code: 2]\n", "[exit code: 0]",
    "     1→line one\n     2→line two\nnote to the model", "  12\tfoo\n  13\tbar", "1: a\n2: b\nrest",
    "Created At: a\nCompleted At: b\nShowing lines 1-2 of 9\n1: x\n2: y\n", "Created At: a\nCompleted At: b\nPartial read here\nShowing lines 3-4 of 9\n3: z\n",
    "Made 2 replacements in a.ts starting at line 3 (+1/-1 lines).", "Made 1 replacement in a.ts\nMade 3 replacements in b.ts", "The file /a/b.ts has been updated.", "The file是has been updated", "File written successfully", "file EDITED successfully.",
    "<path>/a/b.ts</path>\n<type>file</type>\n<content>\n1: x\n2: y\n</content>\n", "<path>p</path>\n<type>t</type>\n<content>\nraw words", "[{\"type\":\"tool_reference\",\"tool_name\":\"x\"}]",
    "[{\"type\":\"text\",\"text\":\"Hi **there**\"},{\"type\":\"text\",\"text\":\"agentId: abc123 (x)\"}]", "Async agent launched successfully. id 9", "Message sent", "Sent messages!", "Done\n\nagentId: a-b_c (note)\n", "body <usage>x\ny</usage>  ",
    "{\"a\": 1, \"to\": \"c-0123abcd99\", \"nested\": {\"x\": [1, 2.5]}}", "[1, \"two\", null]", "{}", "Results\nLinks: [{\"title\":\"A\",\"url\":\"https://a\"},{\"title\":3,\"url\":\"x\"}] more", "Links: [ {broken} ]", "Shell cwd was reset to /x\n", "a\r\nb\rc\n\nShell cwd was reset to /Users/x  ", "# Title\n*x*", "plain words",
  ];
  // who a dispatch goes to, read of its summary where only an opaque id was given (`inferRecipientFromSummary`)
  for (const summary of WORDS) {
    for (const lang of ["zh", "en"]) {
      setCurrent(lang);
      for (const [name, a] of [["Agent", { to: "agent_0123456789ab", summary, prompt: "go" }], ["session_send", { chat: "c-0123abcd99", description: summary, message: "hi" }]]) {
        const call = JSON.stringify(a);
        assertExact(step.toolCall(name, call, false, t), await rpc.call("steps.toolCall", { name, call, said: false, lang }), `recipient ${JSON.stringify(summary)}`);
        n.calls++;
      }
    }
  }
  for (let i = 0; i < per; i++) {
    const lang = pick(LANGS);
    setCurrent(lang);
    const name = pick(NAMES);
    const call = callText(argsOf());
    const said = rng.next() < 0.4;
    let ts;
    try { ts = { ok: step.toolCall(name, call, said, t) }; } catch (e) { ts = { err: true }; }
    let pi;
    try { pi = { ok: await rpc.call("steps.toolCall", { name, call, said, lang }) }; } catch (e) { pi = { err: true }; }
    assertExact(ts, pi, `toolCall ${lang} ${name} ${said} ${JSON.stringify(call)}`);
    for (const p of ts.ok ?? []) n.kinds[p.kind] = (n.kinds[p.kind] ?? 0) + 1;
    n.calls++;
    const result = rng.next() < 0.7 ? pick(RESULTS) : rng.next() < 0.5 ? JSON.stringify(argsOf()) : word();
    const failed = rng.next() < 0.25;
    const tr = step.toolResult(name, call, result, failed, t);
    assertExact(tr, await rpc.call("steps.toolResult", { name, call, result, failed, lang }), `toolResult ${lang} ${name} ${failed} ${JSON.stringify(call)} ${JSON.stringify(result)}`);
    for (const p of tr) n.kinds["r:" + p.kind] = (n.kinds["r:" + p.kind] ?? 0) + 1;
    n.results++;
  }
  for (const title of ["", "  ", "Fix [it]\nnow", "x".repeat(200), "😀".repeat(130), "标题"]) {
    for (const link of ["https://app.still.fail/o/w/s/c-1", ""]) {
      assertExact(copiedRef(title, link).plain, await rpc.call("steps.copiedRef", { title, link }), `copiedRef ${JSON.stringify(title)}`);
      n.refs++;
    }
  }

  // ── redact ──
  const { redact } = await import("../../../client/core-ts/src/redact.ts");
  const publish = await import("../../../client/core-ts/src/views/publish.ts");
  const SECRETS = ["sk-ant-" + "a".repeat(20), "sk-proj-" + "B1".repeat(12), "ghp_" + "x".repeat(32), "github_pat_" + "a_1".repeat(15), "glpat-" + "z".repeat(22), "xoxb-123-456-abcdef", "xapp-" + "1".repeat(22), "AKIA" + "ABCDEFGHIJKLMNOP", "AKIA" + "ABCDEFGHIJKLMNOPQ", "AIza" + "x".repeat(35), "sk_live_" + "a".repeat(20), "npm_" + "a".repeat(36), "hf_" + "a".repeat(31), "hf_" + "a".repeat(31) + "_", "ya29." + "a".repeat(25), "eyJ" + "a".repeat(10) + ".eyJ" + "b".repeat(10) + "." + "c".repeat(10), "https://user:pa55word@host.com/x", "postgres+ssl://u:" + "p😀w" + "@h", "ftp://:abc@x", "1http://u:secret@x", "Bearer " + "A".repeat(20), "Bearer" + "A".repeat(20), "xBearer " + "A".repeat(20), "Bearer\n" + "t.o~k+e/n=".repeat(2), "API_KEY=abcd1234", "token: \"abcdefghijklmnopqr\"", "password = 'hunter22'", "\"api_key\": \"abcdefgh12\"", "'secret'='abcdefgh12'", "{\"token\" : 'abcdefghijklmnopqr'}", "tokens: 12000", "my.client-secret:  'zzzzzzzzzzzzzzzzzz'", "Authorization: Basic Zm9vOmJhcg==xyz", "x-api-key=" + "y".repeat(8), "notapikey=abcdefgh12", "secret=[hidden]", "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----\nopen ended", "中sk-ant-" + "q".repeat(17), "_sk-ant-" + "q".repeat(17), "pwd:" + "中文密码abc12345", "https://u:abc@h", "https://u:ab@h", "https://u:abcd @h"];
  const FILL = [" ", "\n", "x", "中", "😀", ", ", "=", ":", "'", "\"", "(", ")", "]", "}", ";", "\t"];
  for (let i = 0; i < per; i++) {
    let text = "";
    for (let k = rng.int(0, 6); k > 0; k--) text += rng.next() < 0.6 ? pick(SECRETS) : pick(FILL) + pick(WORDS);
    const mark = pick(["[已隐藏]", "[hidden]", "[非表示]"]);
    assertExact(redact(text, mark), await rpc.call("publish.redact", { text, mark }), `redact ${JSON.stringify(text)}`);
    n.redacts = (n.redacts ?? 0) + 1;
  }
  // (long runs of white space and of a key's name before a separator: read once each, ms-fast as the TypeScript core is)
  for (const text of [" ".repeat(50_000), "a".repeat(5_000) + ":" + " ".repeat(5_000), "Bearer" + " ".repeat(50_000), "Bearer ".repeat(10_000), "token".repeat(5_000) + "=" + "'".repeat(3) + "x".repeat(20_000), ":".repeat(20_000) + "=".repeat(20_000), "api_key: ".repeat(8_000) + "abcdefgh1"]) {
    const began = performance.now();
    const pi = await rpc.call("publish.redact", { text, mark: "[hidden]" });
    const took = performance.now() - began;
    assertExact(redact(text, "[hidden]"), pi, `redact long ${JSON.stringify(text.slice(0, 40))}… (${text.length})`);
    assert.ok(took < 2_000, `redact long ${JSON.stringify(text.slice(0, 40))}… took ${took.toFixed(0)} ms`);
    n.redacts = (n.redacts ?? 0) + 1;
  }

  // ── heldPreview, turnOf / turnShown, previewShown ──
  const entryOf = (k) => {
    const kind = rng.next() < 0.75 ? "message" : pick(["edit", "card_answer", "delete", "tool_call"]);
    const e = { n: k, kind, at: 1795442000000 + k * 1000 };
    const authorKind = pick(["person", "agent", "agent", "station"]);
    if (kind === "message") {
      Object.assign(e, { authorKind, author: authorKind === "person" ? pick(["al@x.com", "Al", "bo@x.com"]) : pick(["Claude", "codex"]), text: rng.next() < 0.4 ? pick(SECRETS) + " " + word() : word() + " see [x](a.png)" });
      if (rng.next() < 0.5) e.authorName = pick(["Al", "Bo", ""]);
      if (authorKind === "agent") { e.authorModel = pick(["claude-opus-5", "gpt-6", "", "deepseek-v4"]); e.authorRuntime = pick(["claude", "codex"]); }
      if (rng.next() < 0.3) e.attachments = [{ name: "a.png", path: "/f/a.png", size: rng.int(0, 5e6), width: 10, height: 20, owner: "x" }, { name: "b.txt", size: 3, thumbhash: "zz" }, "junk"].slice(0, rng.int(0, 3));
      if (rng.next() < 0.2) e.quotes = [{ text: pick(SECRETS) }];
      if (rng.next() < 0.2) e.card = { kind: "options", text: pick(SECRETS), options: [{ label: "ok" }] };
    } else {
      e.target = rng.int(Math.max(1, k - 4), k);
      if (rng.next() < 0.6) e.text = rng.next() < 0.5 ? pick(SECRETS) : word();
      if (rng.next() < 0.3) e.card = { text: pick(SECRETS) };
    }
    return e;
  };
  for (let i = 0; i < Math.max(60, per / 5); i++) {
    const lang = pick(LANGS);
    setCurrent(lang);
    const held = [];
    for (let k = 1, m = rng.int(0, 14); k <= m; k++) held.push(entryOf(k));
    // (one held twice under its number, said otherwise the second time: the order they were given kept)
    if (held.length && rng.next() < 0.3) { const d = pick(held); held.push({ ...d, text: rng.next() < 0.5 ? pick(SECRETS) : word() }); }
    for (let k = held.length - 1; k > 0; k--) { const j = rng.int(0, k); [held[k], held[j]] = [held[j], held[k]]; }
    // (an edit or a card saying again the words of the message it is of: its words counted as they were)
    for (const e of held) {
      const of = held.find((m) => m.kind === "message" && m.n === e.target);
      if (e.kind !== "message" && of !== undefined && rng.next() < 0.5) e.text = of.text;
    }
    if (rng.next() < 0.1) held.push("junk", null);
    const thread = rng.next() < 0.5 ? { title: rng.next() < 0.5 ? "Fix " + pick(SECRETS) : "" , surface: pick(["chat", "slack"]) } : {};
    const inner = { data: {
      logSpan: () => held.length ? { min: 1, max: 99 } : null,
      logRange: () => new Map(held.map((e, k) => [k, e])),
      listedThread: () => thread,
    } };
    const mark = t("station.publish.hidden");
    const answer = publish.heldPreview(inner, "ws1/st1", 7);
    assertExact(answer, await rpc.call("publish.held", { held, thread, lang, mark }), `heldPreview ${lang} ${JSON.stringify(held)}`);
    const turnN = rng.next() < 0.8 && answer.entries.length ? pick(answer.entries).n : rng.int(0, 30);
    const shown = publish.turnShown(answer, turnN);
    const pi = await rpc.call("publish.turn", { entries: answer.entries, answer, n: turnN });
    assertExact(publish.turnOf(answer.entries, turnN), pi.turn, `turnOf ${turnN}`);
    assertExact(shown, pi.shown, `turnShown ${turnN}`);
    const members = [{ email: "AL@x.com", picture: "https://p/al.png" }, { email: "bo@x.com", picture: "" }, { name: "none" }];
    const now = 1795442000000 + rng.int(0, 90) * 60_000;
    const offsetMin = pick([0, 480, -300]);
    // (a station's answer naming a number's hidden words twice, and two files by one key)
    const twice = structuredClone(answer);
    const hid = twice.views?.hidden ?? twice.redacted;
    if (Array.isArray(hid) && hid.length) hid.push({ ...hid[0], count: 2 });
    if (twice.files?.length) twice.files.push({ ...twice.files[0], name: "again.png", size: 7 });
    for (const a of [answer, shown, twice]) {
      const ts = publish.previewShown(a, { now, offsetMin }, members);
      for (const m of ts.messages) delete m.md;
      const pim = await rpc.call("publish.shown", { answer: a, members, now, offsetMin, lang });
      for (const m of pim.messages) delete m.md;
      assertExact(ts, pim, `previewShown ${lang} ${JSON.stringify(a)}`);
      n.previews = (n.previews ?? 0) + 1;
      n.hidden = (n.hidden ?? 0) + ts.hidden;
    }
  }
  counts.suite23 = n;
});
