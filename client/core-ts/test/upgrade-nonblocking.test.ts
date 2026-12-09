import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Data, dbName } from "../src/data.ts";
import { SLACK_SAID_BOT_BACKFILL_DONE, SLACK_SAID_BOT_BACKFILL_KEY } from "../src/db/schema.ts";
import { Bridge, BridgeHost, type Native } from "../src/hosts/bridge.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import type { SqlValue } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { makeClientHubPqKey, toBase64, fromBase64 } from "../src/station/hub-wire.ts";
import { FakeHost } from "../src/testing.ts";
import { utf8 } from "../src/util.ts";
import { run } from "./run.ts";

const ST = "ws/st-upgrade";

function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}

function fromHex(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "hex"));
}

function mockNative(callSync: (op: string, json: string) => string): Native {
  return {
    call: () => {},
    callSync,
    emit: () => {},
    emitBytes: () => {},
    now: () => 0,
    monotonic: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  } as unknown as Native;
}

async function openData(sql: NodeSql) {
  const host = new FakeHost();
  host.openDbHook = (name) => (name === dbName("u1") ? sql : null);
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "u1" });
  await run(data.open(["u1"]));
  return { data, runner, host };
}

test("pre-#11144/#11187 non-empty DB upgrade defers large indexes and slack_said bot backfill off cold open, resumes across restart, and writes 0 on reopen", async () => {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);

  // 1. Seed a realistic non-empty DB then downgrade schema to pre-#11144 / pre-#11187 state.
  const first = await openData(sql);
  first.data.putItems(
    "entry",
    ST,
    "7",
    Array.from({ length: 40 }, (_, i) => [
      i + 1,
      {
        thread: 7,
        n: i + 1,
        kind: "message",
        ts: `${i + 1}.0`,
        authorKind: i % 2 === 0 ? "person" : "agent",
        author: i % 2 === 0 ? "alice@example.com" : "k1",
        text: `entry message ${i + 1}`,
        at: 1000 + i,
      },
    ]),
  );
  const bigBlob = "x".repeat(32_768);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="U_HUMAN" ts="100.0">hi human</message>' }],
    [1, { kind: "tool_result", output: bigBlob }],
    [2, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B_BOT" bot ts="101.0">bot alert</message>' }],
  ]);
  first.data.putItems("transcript", ST, "s2", [
    [0, { kind: "tool_result", output: bigBlob }],
    [1, { kind: "user", text: '<message via="group" thread="G1/2.0" from="U_GRP" ts="200.0">hello group</message>' }],
    [2, { kind: "user", text: '<message via="comma" thread="M1/3.0" from="U_COM" ts="201.0">hello comma</message>' }],
  ]);
  first.data.putItems("transcript", ST, "s3", [
    [0, { kind: "assistant", text: "plain assistant turn with no tags" }],
    [1, { kind: "user", text: '<message via="slack" thread="C2/4.0" from="B_BOT2" bot ts="300.0">second bot</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Inject one malformed JSON row into transcript (must never break SQL json_valid guard).
  sql.run("INSERT INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [ST, "s2", 99, "{not-valid-json"]);

  // Downgrade to pre-#11144 / pre-#11187: legacy 3-col entry_person, missing said_station_at/said_at/slack_said_at,
  // and slack_said without `bot` column (and without group/comma rows that were not parsed pre-#11187).
  sql.exec(`
    DROP INDEX IF EXISTS entry_person;
    CREATE INDEX entry_person ON entry (station, thread, n)
      WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person';
    DROP INDEX IF EXISTS said_station_at;
    DROP INDEX IF EXISTS said_at;
    DROP INDEX IF EXISTS slack_said_at;
    CREATE TABLE slack_said_old (
      station TEXT NOT NULL,
      session TEXT NOT NULL,
      i INTEGER NOT NULL,
      k INTEGER NOT NULL,
      out INTEGER NOT NULL,
      call TEXT,
      user TEXT,
      who TEXT,
      at INTEGER NOT NULL,
      dest TEXT NOT NULL,
      text TEXT NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      agent_identity TEXT,
      PRIMARY KEY (station, session, i, k)
    );
    INSERT INTO slack_said_old
      SELECT station, session, i, k, out, call, user, who, at, dest, text, failed, refused, agent_identity
      FROM slack_said
      WHERE dest LIKE 'C%';
    DROP TABLE slack_said;
    ALTER TABLE slack_said_old RENAME TO slack_said;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  // 2. Cold open on downgraded non-empty DB must NOT scan transcript rows or build any large-table index.
  const openExecs: string[] = [];
  const openReads: string[] = [];
  const origExec = sql.exec.bind(sql);
  const origAll = sql.all.bind(sql);
  sql.exec = (q: string) => {
    openExecs.push(q);
    origExec(q);
  };
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    openReads.push(q);
    return origAll(q, params);
  };

  const reopened = await openData(sql);
  sql.exec = origExec;
  sql.all = origAll;

  // No large-table index built synchronously on cold open.
  assert.equal(
    openExecs.some((q) => /CREATE INDEX.*(entry_person|said_station_at|said_at|slack_said_at)/.test(q)),
    false,
    `cold open must defer large-table indexes, saw: ${openExecs.join(" | ")}`,
  );
  // No transcript rows read into JS on cold open.
  assert.equal(
    openReads.some((q) => /\bFROM\s+transcript\b/i.test(q)),
    false,
    `cold open must not read transcript rows, saw: ${openReads.join(" | ")}`,
  );
  // `bot` column added and durable backfill marker recorded atomically.
  const cols = sql.all("PRAGMA table_info(slack_said)").map((r) => String(r[1]));
  assert.ok(cols.includes("bot"), "bot column added on upgrade");
  const marker = sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]);
  assert.deepEqual(marker, [], "done sentinel absent until background backfill finishes");
  // Queries still work before background steps finish.
  assert.equal(reopened.data.peopleOutline(ST, 7, 40).length, 20);
  assert.ok(reopened.data.slackSaid(ST, "s1").length >= 1);

  // Track transcript scans during background completion: 32 KB tool_result blobs must be filtered in SQL.
  let maxRowLen = 0;
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const rows = origAll(q, params);
    if (q.includes("FROM transcript WHERE station = ? AND session = ?")) {
      for (const r of rows) maxRowLen = Math.max(maxRowLen, String(r[1] ?? "").length);
    }
    return rows;
  };
  await run(reopened.data.logNumbersEnsured);
  sql.all = origAll;
  reopened.runner.shutdown();

  assert.ok(maxRowLen > 0 && maxRowLen < 1024, `32 KB tool_result blobs must be filtered out in SQL, max row was ${maxRowLen}`);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  const entryPersonDdl = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0]?.[0] ?? "");
  assert.ok(entryPersonDdl.includes("$.at") && entryPersonDdl.includes("$.fromBot"), `upgraded entry_person: ${entryPersonDdl}`);
  const idxs = sql
    .all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('said_station_at', 'slack_said_at') ORDER BY name")
    .map((r) => String(r[0]));
  assert.deepEqual(idxs, ["said_station_at", "slack_said_at"]);

  const rows = sql.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i");
  assert.deepEqual(rows, [
    ["s1", 0, "C1/1.0", "U_HUMAN", 0],
    ["s1", 2, "C1/1.0", "B_BOT", 1],
    ["s2", 1, "G1/2.0", "U_GRP", 0],
    ["s2", 2, "M1/3.0", "U_COM", 0],
    ["s3", 1, "C2/4.0", "B_BOT2", 1],
  ]);

  // 3. Simulate restart mid-backfill (cursor persisted after s1): only s2 & s3 are scanned, s1 is skipped.
  sql.exec(`
    DELETE FROM slack_said WHERE session IN ('s2', 's3');
    INSERT OR REPLACE INTO meta (key, value) VALUES ('${SLACK_SAID_BOT_BACKFILL_KEY}', '${JSON.stringify([ST, "s1"])}');
  `);
  const scannedSessions: string[] = [];
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const out = origAll(q, params);
    if (q.includes("FROM transcript WHERE station = ? AND session = ?")) {
      scannedSessions.push(String(params?.[1]));
    }
    return out;
  };
  const resumed = await openData(sql);
  await run(resumed.data.logNumbersEnsured);
  sql.all = origAll;
  resumed.runner.shutdown();

  assert.deepEqual(scannedSessions, ["s2", "s3"], "resumes from persisted cursor without rescanning s1");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  assert.deepEqual(sql.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i"), rows);

  // 4. Subsequent steady-state cold open performs 0 DDL writes.
  const writesOnSteadyOpen: string[] = [];
  sql.exec = (q: string) => {
    if (!/^\s*PRAGMA\b/i.test(q)) writesOnSteadyOpen.push(q);
    origExec(q);
  };
  const steady = await openData(sql);
  await run(steady.data.logNumbersEnsured);
  sql.exec = origExec;
  steady.runner.shutdown();
  assert.deepEqual(writesOnSteadyOpen, [], "steady-state reopen performs 0 DDL writes");
});

test("pre-agent_identity + pre-bot upgrade backfills agent_identity without transcript scan and schedules bot backfill", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await openData(sql);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B1" bot ts="10.0">bot</message>' }],
    [1, { kind: "user", text: '<message via="group" thread="G1/1.0" from="U2" ts="11.0">grp</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Recreate slack_said without agent_identity and without bot.
  sql.exec(`
    CREATE TABLE slack_said_legacy (
      station TEXT NOT NULL,
      session TEXT NOT NULL,
      i INTEGER NOT NULL,
      k INTEGER NOT NULL,
      out INTEGER NOT NULL,
      call TEXT,
      user TEXT,
      who TEXT,
      at INTEGER NOT NULL,
      dest TEXT NOT NULL,
      text TEXT NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (station, session, i, k)
    );
    INSERT INTO slack_said_legacy
      SELECT station, session, i, k, out, call, user, who, at, dest, text, failed, refused
      FROM slack_said
      WHERE dest LIKE 'C%';
    DROP TABLE slack_said;
    ALTER TABLE slack_said_legacy RENAME TO slack_said;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  const reopened = await openData(sql);
  const cols = sql.all("PRAGMA table_info(slack_said)").map((r) => String(r[1]));
  assert.ok(cols.includes("agent_identity") && cols.includes("bot"));
  await run(reopened.data.logNumbersEnsured);
  reopened.runner.shutdown();

  const rows = sql.all("SELECT i, dest, user, bot FROM slack_said ORDER BY i");
  assert.deepEqual(rows, [
    [0, "C1/1.0", "B1", 1],
    [1, "G1/1.0", "U2", 0],
  ]);
});

test("BridgeHost and makeClientHubPqKey delegate ML-DSA-87 keygen/sign to native shell ops and fall back cleanly", () => {
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = (i * 7 + 3) & 0xff;
  const reference = ml_dsa87.keygen(seed);
  const msg = "monoid-hub:v1:nonce123:client456:0:ws1";

  // 1. BridgeHost native path invokes crypto.mldsa87Keygen and crypto.mldsa87Sign with hex encoding matching shell/src/crypto.rs.
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const bridge = new Bridge(
    mockNative((op, json) => {
      const params = JSON.parse(json) as Record<string, unknown>;
      calls.push({ op, params });
      if (op === "crypto.mldsa87Keygen") {
        assert.deepEqual(fromHex(String(params.seed)), seed);
        return JSON.stringify({ value: { seed: toHex(seed), publicKey: toHex(reference.publicKey) } });
      }
      if (op === "crypto.mldsa87Sign") {
        assert.deepEqual(fromHex(String(params.seed)), seed);
        const m = fromHex(String(params.message));
        return JSON.stringify({ value: { signature: toHex(ml_dsa87.sign(m, reference.secretKey)) } });
      }
      return JSON.stringify({ error: `unexpected op ${op}` });
    }),
  );
  const host = new BridgeHost(bridge, "https://still.fail", true);

  const pqNative = makeClientHubPqKey(seed, host);
  const sigB64 = pqNative.sign(msg);
  assert.deepEqual(calls.map((c) => c.op), ["crypto.mldsa87Keygen", "crypto.mldsa87Sign"]);
  assert.equal(pqNative.publicKey, toBase64(reference.publicKey, true));
  assert.equal(ml_dsa87.verify(fromBase64(sigB64), utf8(msg), reference.publicKey), true);

  // 2. Fallback path when shell does not implement crypto.mldsa87*.
  const unsupported = new BridgeHost(
    new Bridge(mockNative(() => JSON.stringify({ error: "unknown op" }))),
    "https://still.fail",
    true,
  );
  const pqFallback = makeClientHubPqKey(seed, unsupported);
  assert.equal(pqFallback.publicKey, pqNative.publicKey);
  assert.equal(pqFallback.pkSha256, pqNative.pkSha256);
  const sigFallback = pqFallback.sign(msg);
  assert.equal(ml_dsa87.verify(fromBase64(sigFallback), utf8(msg), reference.publicKey), true);
});

test("already-migrated DB with bot column but missing done sentinel (killed mid-#11187 fill) heals in background and notifies slack log/query subscribers", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await openData(sql);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B_BOT" bot ts="100.0">bot</message>' }],
    [1, { kind: "user", text: '<message via="group" thread="G1/2.0" from="U_GRP" ts="101.0">grp</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Simulate #11187 having autocommitted `ALTER TABLE slack_said ADD COLUMN bot` and getting killed during `#fillSlackSaid()`:
  // `bot` column ALREADY exists, old rows still have bot=0, group row is missing, and meta done sentinel is absent.
  sql.exec(`
    DELETE FROM slack_said WHERE dest NOT LIKE 'C%';
    UPDATE slack_said SET bot = 0;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  const reopened = await openData(sql);
  const logEvents: [string, string, string][] = [];
  reopened.data.onLogChange((table, station, id) => logEvents.push([table, station, id]));
  // Read before backfill finishes so the reactive $slack-said cache is primed with stale data.
  const before = reopened.data.slackSaid(ST, "s1");
  assert.equal(before.length, 1);
  assert.equal(before[0]!.bot, false);

  await run(reopened.data.logNumbersEnsured);
  // Reactive slack log notification MUST have fired so views and caches refresh!
  assert.deepEqual(logEvents, [["slack", ST, "s1"]], "background backfill must emit slack log change notification");
  const after = reopened.data.slackSaid(ST, "s1");
  assert.equal(after.length, 2);
  assert.equal(after[0]!.bot, true);
  assert.equal(after[1]!.to, "G1/2.0");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  reopened.runner.shutdown();
});

test("ML-DSA-87 keygen matches Rust/OpenSSL test vector for 0x42*32 seed", () => {
  const seed42 = new Uint8Array(32).fill(0x42);
  const pq = makeClientHubPqKey(seed42);
  // Pinned against client/shell/src/tests.rs::mldsa87_matches_openssl_and_rejects_invalid_inputs (OpenSSL 3.5 + Rust ml-dsa).
  assert.equal(pq.pkSha256, "45a9a541defc3959ee916f5fa0a692dd5fb2141256e8ae59d700cf1fea16aafa");
});
