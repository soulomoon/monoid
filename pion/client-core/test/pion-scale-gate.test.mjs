// What the Pion core runs of its database as each way the app asks a topic is first answered, held to what it sends as
// the workspace grows (scripts/scale-gate.ts), as topic-work.test.ts holds the TypeScript core's: the same workspace at
// the same sizes (client/core-ts/test/real-size.ts's `Size`, 1 and each knob three times), made by the TypeScript core's
// own rig (pion-scale-corpus.mjs, kept by what it is made of) and opened by this core (the two cores' databases are byte for byte the same schema), each statement counted
// by the statement kernel (its `sql.*` answered by SQLite's WASM build with the meter, wasm-sql-support.mjs).
//
// A run of the corpus is replayed once (its steps: what the stations and the cloud said, the app's calls), then each way
// it asks is subscribed and let go in turn, each counted from its subscribe to its first answer. What the gate finds
// over now is in pion-scale-known.mjs (`KNOWN_RUN`, `GROWS_RUN`, `FULLSCAN`, `WHY`), which only fall.
//
//   PIONC=<pionc> node --test pion/client-core/test/pion-scale-gate.test.mjs
//   PION_SCALE_PRINT=1 ... (every violation, the tables as they would be, and each step's time)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { dropOneFails, held, judge, said, wouldBe } from "../../../scripts/scale-gate.ts";
import { Pion } from "./parity-b6d2-budgets-support.mjs";
import { FACTOR, KNOBS, SIZES, corpusDir, corpusIn } from "./pion-scale-corpus.mjs";
import { FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./pion-scale-known.mjs";
import { Replay, loadRealSize, seedOf } from "./real-size-replay.mjs";
import { migrate, ensureChatColumns } from "../../../client/core-ts/src/db/schema.ts";
import { projectCounts, listCounts } from "../../../client/core-ts/src/db/chat-counts.ts";
import { countBuckets, byChatBuckets } from "./chat-counts-scale.ts";
import { wasmSql } from "./wasm-sql-support.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/// The daily run's ten times (`SCALE_FACTOR=10`): held to `KNOWN_TEN` alone, every entry to its number and taken out once
/// nothing fails it, the tables kept at three only to their whys.
const DAILY = FACTOR !== 3;
/// How many sizes are made and replayed at once: a runner's two cores.
const AT_ONCE = Number(process.env.PION_SCALE_AT_ONCE ?? "2");
const print = process.env.PION_SCALE_PRINT === "1";

let dir;
let bin;

function pionc() {
  const real = process.env.PION_CI_COMPILER ?? process.env.PIONC;
  if (real) return real;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-scale-gate-"));
  bin = process.env.PION_PARITY_BIN ?? path.join(dir, "parity_cli");
  if (!process.env.PION_PARITY_BIN) execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// The corpus of the workspace at `realSize`, copied to `to` from where corpora are kept (pion-scale-corpus.mjs), made
/// there first where none of the same is.
async function corpusAt(realSize, to) {
  const t0 = Date.now();
  fs.cpSync(await corpusIn(corpusDir(), realSize), to, { recursive: true });
  if (print) console.log(`[timing] corpus ${JSON.stringify(realSize)}: ${Date.now() - t0} ms`);
}

const sumsOf = (table) => Object.fromEntries(table.entries.map((e) => [e.fp, [e.calls, e.steps, e.fullscan, e.sorts, e.autoindex, e.stepsMax]]));

/// Each way the corpus at `realSize` asks, first answered by this core: what it ran (by fingerprint) and sent (bytes);
/// and each fingerprint's text.
async function measured(name, realSize) {
  const at = path.join(dir, name);
  await corpusAt(realSize, at);
  const seeds = pathToFileURL(`${at}/`);
  const corpus = loadRealSize(seeds);
  const runs = {};
  const text = {};
  for (const [run, r] of Object.entries(corpus.runs)) {
    const begun = Date.now();
    const pion = new Pion(bin);
    let meter, buckets;
    const rp = new Replay(pion, seedOf(run, at, seeds), (file) => {
      const db = wasmSql(file);
      meter = db.meter;
      const all = db.all;
      db.all = (statement, args = []) => {
        const rows = all(statement, args);
        if (buckets) countBuckets(buckets, statement, args[0], db.raw.selectValue);
        return rows;
      };
      return db;
    });
    try {
      await rp.steps(r.steps.map(({ op, args, ref }) => ({ op, args: args ?? corpus.said[ref] })));
      await rp.advanceTo(r.at);
      if (print) console.log(`[timing] ${name} ${run}: replayed in ${Date.now() - begun} ms`);
      for (const { name: way, id, subscribe } of r.asked) {
        buckets = {};
        meter.table(true);
        const frame = await rp.wire({ id: 3000 + id, subscribe, keyed: true });
        const t = meter.table(true);
        assert.equal(t.other.calls, 0, `${way}: the meter spilled statements into other`);
        for (const e of t.entries) text[e.fp] = e.text;
        const value = frame && "value" in frame ? frame.value : frame;
        runs[way] = { sql: sumsOf(t), buckets, out: Buffer.byteLength(JSON.stringify(value ?? null)) };
        buckets = undefined;
        await rp.wire({ id: 3000 + id, unsubscribe: true });
      }
    } finally {
      rp.close();
      pion.close();
    }
  }
  return { runs, text };
}

test("what the Pion core runs answering each way the app asks follows what it sends, not how much the device holds", async () => {
  // (`AT_ONCE` sizes at a time, the costliest first: each makes or copies its corpus and replays it on a Pion core of
  // its own)
  const sizes = {};
  const queue = [...SIZES].reverse();
  const next = async () => {
    for (let s; (s = queue.shift()); ) sizes[s[0]] = await measured(s[0].replace(/\W/g, ""), s[1]);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  const text = Object.assign({}, ...Object.values(sizes).map((s) => s.text));
  const one = sizes["k = 1"].runs;
  const violations = [];
  for (const knob of Object.keys(KNOBS)) {
    for (const [way, a] of Object.entries(one)) {
      const b = sizes[knob].runs[way];
      if (b !== undefined) violations.push(...judge(way, knob, a, byChatBuckets(way, a, b, a.buckets, b.buckets)));
    }
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set(Object.keys(one)), (fp) => text[fp], others);
  if (print) console.log(`${violations.map((v) => said(v, (fp) => text[fp])).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set(Object.keys(one)), others), "a table less one entry passes: the gate would let it in");
});

test("wasmSql external writes invalidate warm hot-table row_caches and list_caches", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    const ws = "ws-wasm";
    const st = "ws-wasm/maple";
    await pion.call(sql, "budget.open", { workspace: ws, station: st, email: "lin@example.com", sub: "s1", openAccount: true });
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      ws, JSON.stringify({ id: ws, name: "W-Wasm-V1", role: "owner", stations: [{ id: "maple", name: "Wasm-V1", online: true }] }),
    ]);
    const first = (await pion.call(sql, "core.wire", { msg: { id: 920, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(first.find((r) => r.id === "maple")?.name, "Wasm-V1");
    const list1 = (await pion.call(sql, "core.wire", { msg: { id: 922, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list1.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V1");

    sql.run("UPDATE workspace SET json=? WHERE id=?", [
      JSON.stringify({ id: ws, name: "W-Wasm-V2", role: "owner", stations: [{ id: "maple", name: "Wasm-V2", online: true }] }),
      ws,
    ]);
    const second = (await pion.call(sql, "core.wire", { msg: { id: 921, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(second.find((r) => r.id === "maple")?.name, "Wasm-V2");
    const list2 = (await pion.call(sql, "core.wire", { msg: { id: 923, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list2.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V2");
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("TS and Pion count steps stay flat at 200 and 2,000 chats in the same 64 buckets", () => {
  const sql = wasmSql("");
  try {
    migrate(sql);
    ensureChatColumns(sql, () => ({ state: null, watched: false }));
    const ids = JSON.stringify(["s"]);
    const baseline = new Map();
    for (const size of [200, 2000]) {
      sql.exec("DELETE FROM chat");
      sql.exec(`WITH RECURSIVE x(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM x WHERE i<${size - 1})
        INSERT INTO chat(station,id,archived,ord,last_active,project,mine,hidden,watched,unread,state,waiting,led,asks,tone,json,made)
        SELECT 's','c'||i,0,i,i,CASE i%4 WHEN 0 THEN NULL WHEN 1 THEN '' WHEN 2 THEN 'Red' ELSE 'Blue' END,
          (i/4)%2,(i/8)%2,(i/16)%2,(i/32)%2,CASE i%3 WHEN 0 THEN 'run' ELSE 'idle' END,
          i%2,0,i%2,CASE i%3 WHEN 0 THEN 'done' ELSE 'alert' END,'{}',5 FROM x`);
      assert.deepEqual(sql.all("SELECT count(*),sum(n) FROM chat_counts"), [[64, size]]);
      for (const pion of [false, true]) {
        const args = [ids, 0, 0, 0, 0, "", 0];
        for (const [q, params] of [[listCounts(pion, false, false), args], [listCounts(pion, true, pion), args], [projectCounts(pion), [ids]]]) {
          const plan = sql.all("EXPLAIN QUERY PLAN " + q, params).map((row) => row[3]).join("\n");
          assert.match(plan, /SEARCH (b|chat_counts) USING PRIMARY KEY/);
          if (q.includes("SELECT l.last_active")) {
            assert.match(plan, /SCAN b\nCORRELATED SCALAR SUBQUERY \d+\nSEARCH l USING COVERING INDEX chat_group/);
          }
          sql.meter.table(true);
          assert.ok(sql.all(q, params).length > 0);
          const [e] = sql.meter.table(true).entries;
          assert.equal(e.calls, 1);
          assert.equal(e.fullscan, 0);
          assert.equal(e.autoindex, 0);
          if (size === 200) baseline.set(e.fp, e.steps);
          else assert.ok(e.steps <= baseline.get(e.fp) * 1.05, `${e.fp} grew from ${baseline.get(e.fp)} to ${e.steps}`);
        }
      }
    }
    assert.equal(baseline.size, 6);
  } finally {
    sql.close();
  }
});
