import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { Data } from "../src/data.ts";
import { SqlError } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { run } from "./run.ts";

const PAYLOAD_60K = `"${"x".repeat(60 * 1024 - 2)}"`; // 61,440 chars (60 KiB)
const TARGET_BYTES = 32 * 1024 * 1024 * 0.8;

function freshData() {
  const host = new FakeHost();
  let rawSql: NodeSql | null = null;
  host.openDbHook = (name) => {
    if (rawSql === null) {
      rawSql = new NodeSql(new DatabaseSync(":memory:"), true);
      host.sqls.set(name, rawSql);
    }
    return rawSql;
  };
  const runner = new Runner(host.time.clock);
  const open = async () => {
    const data = new Data(host, runner, { owner: () => "s1" });
    await run(data.open(["s1"]));
    return data;
  };
  return { host, runner, open, sql: () => rawSql! };
}

function countRows(sql: NodeSql): number {
  return Number(sql.all("SELECT count(*) FROM md_kept")[0]?.[0] ?? 0);
}

function totalBytes(sql: NodeSql): number {
  return Number(sql.all("SELECT coalesce(sum(size), 0) FROM md_kept")[0]?.[0] ?? 0);
}

test("AccountDb.flushMd evicts at most 128 rows per turn across cooperative rounds and respects allowEvict=false", async () => {
  const env = freshData();
  const data = await env.open();
  const db = data.of("ws1/st1")!;
  const sql = env.sql();
  const puts = [];
  for (let i = 0; i < 600; i++) {
    puts.push({ of: "t:1", key: `16.1.k${i}`, json: PAYLOAD_60K, at: 1000 + i });
  }

  // 1) allowEvict=false writes all 600 rows (~36.86 MiB > 32 MiB) without evicting, leaving mdEvicting() === true.
  const more0 = db.flushMd("ws1/st1", puts, [], false);
  assert.equal(more0, true);
  assert.equal(db.mdEvicting(), true);
  assert.equal(countRows(sql), 600);

  // 2) Turn 1 (no new puts): evicts exact 128 rows (remaining 472), mdEvicting() still true.
  const more1 = db.flushMd("ws1/st1", [], [], true);
  assert.equal(more1, true);
  assert.equal(db.mdEvicting(), true);
  assert.equal(countRows(sql), 600 - 128);

  // 3) Turn 2 (no new puts): evicts remaining rows down to <= 25.6 MiB and clears mdEvicting().
  const more2 = db.flushMd("ws1/st1", [], [], true);
  assert.equal(more2, false);
  assert.equal(db.mdEvicting(), false);
  assert.ok(totalBytes(sql) <= TARGET_BYTES, `expected <= ${TARGET_BYTES}, got ${totalBytes(sql)}`);
  assert.ok(countRows(sql) > 400 && countRows(sql) < 472);
  data.closing();
});

test("Data.flushMd cooperatively reschedules via mdTurn until converged and Data.closing does not evict", async () => {
  const env = freshData();
  const data = await env.open();
  const db = data.of("ws1/st1")!;
  const sql = env.sql();
  let turnCount = 0;
  data.mdTurn = () =>
    Effect.andThen(
      Effect.yieldNow,
      Effect.sync(() => {
        turnCount += 1;
      }),
    );

  const md = data.mdStore("ws1/st1", "t:1")!;
  for (let i = 0; i < 600; i++) {
    md.put(`16.1.d${i}`, PAYLOAD_60K);
  }
  await flush();
  await run(data.written);
  for (let step = 0; step < 10 && db.mdEvicting(); step++) {
    await flush();
  }
  assert.equal(db.mdEvicting(), false, "Data.flushMd converged via cooperative mdTurn");
  assert.ok(turnCount >= 2, `expected >= 2 cooperative turns, got ${turnCount}`);
  assert.ok(totalBytes(sql) <= TARGET_BYTES, `expected <= ${TARGET_BYTES}, got ${totalBytes(sql)}`);

  // Push over 32 MiB again and immediately call closing(): must write pending puts with 0 evictions.
  const beforeCloseCount = countRows(sql);
  const md2 = data.mdStore("ws1/st1", "t:2")!;
  for (let i = 0; i < 200; i++) {
    md2.put(`16.1.c${i}`, PAYLOAD_60K);
  }
  data.closing();
  assert.equal(countRows(sql), beforeCloseCount + 200, "Data.closing flushes pending puts without evicting");
});

test("AccountDb.flushMd fails closed on SQL error while mdEvicting without spinning and recovers cleanly", async () => {
  const env = freshData();
  const data = await env.open();
  const db = data.of("ws1/st1")!;
  const sql = env.sql();
  const puts = [];
  for (let i = 0; i < 600; i++) {
    puts.push({ of: "t:1", key: `16.1.err${i}`, json: PAYLOAD_60K, at: 1000 + i });
  }
  assert.equal(db.flushMd("ws1/st1", puts, [], false), true);
  assert.equal(db.mdEvicting(), true);
  db.commitNow();

  // Inject a SqlError on DELETE during eviction: flushMd must fail closed (return false, mdEvicting === false).
  const origRun = sql.run.bind(sql);
  let failDeletes = true;
  sql.run = (stmt, params) => {
    if (failDeletes && stmt.startsWith("DELETE FROM md_kept")) {
      throw new SqlError("database is locked", "busy");
    }
    return origRun(stmt, params);
  };
  try {
    const moreOnErr = db.flushMd("ws1/st1", [], [], true);
    assert.equal(moreOnErr, false, "flushMd returns false on SqlError instead of spinning");
    assert.equal(db.mdEvicting(), false, "mdEvicting resets to false on SqlError");
  } finally {
    failDeletes = false;
    sql.run = origRun;
    db.commitNow();
  }

  // After the transient SqlError clears, a subsequent put recounts #mdSize from SQLite and evicts cleanly.
  const moreRecover1 = db.flushMd("ws1/st1", [{ of: "t:1", key: "16.1.rec", json: PAYLOAD_60K, at: 9999 }], [], true);
  assert.equal(moreRecover1, true, "recount triggers eviction after recovery");
  const moreRecover2 = db.flushMd("ws1/st1", [], [], true);
  assert.equal(moreRecover2, false, "second cooperative turn finishes convergence");
  assert.ok(totalBytes(sql) <= TARGET_BYTES, `expected <= ${TARGET_BYTES}, got ${totalBytes(sql)}`);
  data.closing();
});
