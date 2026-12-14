// Web WASM SQLite physical dirty-page regression tests (`WasmSql.pageStats().writes` via
// `SQLITE_DBSTATUS_CACHE_WRITE`):
// 1. Identical guarded replays on `entry`, `letter`, `job`, and `thread` produce 0 dirty-page growth.
// 2. Multi-row writes inside an explicit transaction flush dirty pages only at `COMMIT`, not per row.
// 3. Updating `session.summary` while a 120 KB `session_detail` row exists stays far below inline rewrite cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlMeter } from "../web/src/core/sql-meter.ts";
import { type WasmDb, WasmSql, WASM_PRAGMAS, wasmCapiOf } from "../web/src/core/wasm-sql.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);

let dbSeq = 0;

/// File-backed Emscripten MEMFS database with the TRUNCATE PRAGMAs `openWasmDb` opens with (`web/src/core/wasm-sql.ts`),
/// so SQLite's pager actually flushes dirty pages and increments `SQLITE_DBSTATUS_CACHE_WRITE`.
function openBackedWasmSql(): { sql: WasmSql; path: string } {
  assert.ok(capi?.cacheWrites, "sqlite-wasm must export SQLITE_DBSTATUS_CACHE_WRITE");
  const file = `/web-sql-write-amp-${++dbSeq}.sqlite3`;
  const raw = new sqlite3.oo1.DB(file) as unknown as WasmDb;
  raw.exec(WASM_PRAGMAS.truncate);
  return { sql: new WasmSql(raw, capi, new SqlMeter()), path: file };
}

test("guarded identical replays on entry, letter, job, and thread dirty 0 physical pages", () => {
  const { sql } = openBackedWasmSql();
  try {
    sql.exec(`
      CREATE TABLE entry (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID;
      CREATE TABLE letter (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID;
      CREATE TABLE job (station TEXT NOT NULL, id TEXT NOT NULL, open INTEGER NOT NULL DEFAULT 1, json TEXT NOT NULL, PRIMARY KEY (station, id));
      CREATE TABLE thread (station TEXT NOT NULL, id INTEGER NOT NULL, listed INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL, last INTEGER NOT NULL DEFAULT 0, read INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, id)) WITHOUT ROWID;
    `);

    const st = "ws/st-wasm";
    const N = 30;
    const entrySql =
      "INSERT OR REPLACE INTO entry (station, thread, n, json) " +
      "SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (" +
      "SELECT 1 FROM entry WHERE station = ?1 AND thread = ?2 AND n = ?3 AND json = ?4)";
    const letterSql =
      "INSERT OR REPLACE INTO letter (station, thread, n, json) " +
      "SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (" +
      "SELECT 1 FROM letter WHERE station = ?1 AND thread = ?2 AND n = ?3 AND json = ?4)";
    const jobSql =
      "INSERT OR REPLACE INTO job (station, id, open, json) " +
      "SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (" +
      "SELECT 1 FROM job WHERE station = ?1 AND id = ?2 AND open = ?3 AND json = ?4)";
    const threadInsertSql =
      "INSERT INTO thread (station, id, listed, json, last, read, unread) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
      "ON CONFLICT(station, id) DO UPDATE SET listed = excluded.listed, json = excluded.json, " +
      "last = excluded.last, read = excluded.read, unread = excluded.unread " +
      "WHERE listed IS NOT excluded.listed OR json IS NOT excluded.json " +
      "OR last IS NOT excluded.last OR read IS NOT excluded.read OR unread IS NOT excluded.unread";

    // Seed N rows of each table in one transaction.
    sql.exec("BEGIN IMMEDIATE");
    for (let i = 1; i <= N; i++) {
      sql.run(entrySql, [st, 7, i, JSON.stringify({ thread: 7, n: i, text: `entry ${i}`, at: 1000 + i })]);
      sql.run(letterSql, [st, 7, i, JSON.stringify({ n: i, text: `letter ${i}`, at: 2000 + i })]);
      sql.run(jobSql, [st, `job-${i}`, 1, JSON.stringify({ id: `job-${i}`, state: "running" })]);
      sql.run(threadInsertSql, [st, 100 + i, 1, JSON.stringify({ id: 100 + i, last: 10, read: 9, unread: 1 }), 10, 9, 1]);
    }
    sql.exec("COMMIT");

    const before = sql.pageStats()!;
    assert.ok(before.writes > 0, `seed commit must write >0 pages, got ${JSON.stringify(before)}`);

    // Replay all N identical rows (both autocommit and inside a transaction).
    for (let i = 1; i <= N; i++) {
      assert.equal(sql.run(entrySql, [st, 7, i, JSON.stringify({ thread: 7, n: i, text: `entry ${i}`, at: 1000 + i })]), 0);
      assert.equal(sql.run(letterSql, [st, 7, i, JSON.stringify({ n: i, text: `letter ${i}`, at: 2000 + i })]), 0);
      assert.equal(sql.run(jobSql, [st, `job-${i}`, 1, JSON.stringify({ id: `job-${i}`, state: "running" })]), 0);
      assert.equal(sql.run(threadInsertSql, [st, 100 + i, 1, JSON.stringify({ id: 100 + i, last: 10, read: 9, unread: 1 }), 10, 9, 1]), 0);
    }
    const afterReplay = sql.pageStats()!;
    const replayDelta = afterReplay.writes - before.writes;
    assert.equal(replayDelta, 0, `identical guarded replay must write 0 dirty pages, got ${replayDelta}`);

    // A real change must still flush dirty pages (proving pageStats().writes is active).
    assert.equal(sql.run(entrySql, [st, 7, 1, JSON.stringify({ thread: 7, n: 1, text: "entry 1 edited", at: 1001 })]), 1);
    const afterEdit = sql.pageStats()!;
    const editDelta = afterEdit.writes - afterReplay.writes;
    assert.ok(editDelta > 0, `real edit must flush >0 dirty pages, got ${editDelta}`);

    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ webWasmReplay: { seedWrites: before.writes, replayDelta, editDelta } }));
    }
  } finally {
    sql.close();
  }
});

test("batched transaction writes flush dirty pages only on COMMIT, not per statement", () => {
  const { sql } = openBackedWasmSql();
  try {
    sql.exec("CREATE TABLE entry (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID");
    const st = "ws/st-tx";
    const N = 50;

    // Warm up table root page.
    sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [st, 1, 0, JSON.stringify({ n: 0, text: "seed" })]);
    const w0 = sql.pageStats()!.writes;

    // 50 inserts inside one transaction: 0 pages written before COMMIT, all flushed once at COMMIT.
    sql.exec("BEGIN IMMEDIATE");
    for (let i = 1; i <= N; i++) {
      sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [
        st,
        1,
        i,
        JSON.stringify({ n: i, text: `batched payload #${i} `.padEnd(160, "a") }),
      ]);
    }
    const wMid = sql.pageStats()!.writes;
    assert.equal(wMid - w0, 0, `uncommitted transaction writes must flush 0 pages before COMMIT, got ${wMid - w0}`);

    sql.exec("COMMIT");
    const wCommit = sql.pageStats()!.writes;
    const txDelta = wCommit - w0;
    assert.ok(txDelta > 0 && txDelta <= 12, `50 batched inserts (~8 KB) must flush 1..12 pages at COMMIT, got ${txDelta}`);

    // Compare with 10 individual autocommit inserts: must flush significantly more pages per row than batched.
    const wAuto0 = sql.pageStats()!.writes;
    for (let i = 1; i <= 10; i++) {
      sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [
        st,
        2,
        i,
        JSON.stringify({ n: i, text: `autocommit payload #${i} `.padEnd(160, "b") }),
      ]);
    }
    const autoDelta = sql.pageStats()!.writes - wAuto0;
    assert.ok(autoDelta >= 10, `10 autocommit inserts must flush at least 10 pages, got ${autoDelta}`);
    assert.ok(txDelta / N < autoDelta / 10, `batched pages/row (${(txDelta / N).toFixed(2)}) must be strictly below autocommit (${(autoDelta / 10).toFixed(2)})`);

    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ webWasmTxBatch: { rows: N, midTxDelta: wMid - w0, txDelta, auto10Delta: autoDelta } }));
    }
  } finally {
    sql.close();
  }
});

test("split session_detail keeps session.summary updates below inline overflow rewrite cost", () => {
  const { sql } = openBackedWasmSql();
  try {
    sql.exec(`
      CREATE TABLE session (station TEXT NOT NULL, key TEXT NOT NULL, listed INTEGER NOT NULL DEFAULT 0, ord INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL, detail TEXT, PRIMARY KEY (station, key)) WITHOUT ROWID;
      CREATE TABLE session_detail (station TEXT NOT NULL, key TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (station, key)) WITHOUT ROWID;
    `);

    const st = "ws/st-sd";
    const bigDetail = JSON.stringify({ key: "s-big", payload: "x".repeat(122880) });
    sql.exec("BEGIN IMMEDIATE");
    sql.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES (?, ?, 1, 0, ?, NULL)", [
      st,
      "s-big",
      JSON.stringify({ key: "s-big", turns: 1, workMs: 100 }),
    ]);
    sql.run("INSERT INTO session_detail (station, key, detail) VALUES (?, ?, ?)", [st, "s-big", bigDetail]);
    sql.exec("COMMIT");

    const updates = 20;
    const w0 = sql.pageStats()!.writes;
    for (let i = 1; i <= updates; i++) {
      sql.run("UPDATE session SET summary = ? WHERE station = ? AND key = ?", [
        JSON.stringify({ key: "s-big", turns: 1 + i, workMs: 100 + i * 50 }),
        st,
        "s-big",
      ]);
    }
    const splitDelta = sql.pageStats()!.writes - w0;
    const pagesPerUpdate = splitDelta / updates;
    // Baseline measured: 20 dirty pages across 20 updates (1.00 page/update); ceiling: <= 5 pages/update.
    assert.ok(splitDelta > 0 && pagesPerUpdate <= 5, `split session.summary updates must dirty <=5 pages/update, got ${pagesPerUpdate.toFixed(2)} (total ${splitDelta})`);

    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ webWasmSessionDetailSplit: { updates, splitDelta, pagesPerUpdate } }));
    }
  } finally {
    sql.close();
  }
});
