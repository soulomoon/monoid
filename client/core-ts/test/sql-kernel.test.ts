// The statement budget and meter on the web's host (hosts/wasm-sql.ts) over SQLite's official WASM build, the cases
// client/shell's sql_tests.rs, pion/client-core sqlite_shell's tests and the station's harness hold the other hosts to;
// and the fingerprint every host makes, held to the shared vectors.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fnv1aHex, normalizeSql, printOf } from "../src/hosts/sql-meter.ts";
import { type WasmDb, WasmSql, setWebSqlStrict, wasmCapiOf, webSqlError } from "../src/hosts/wasm-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { SqlError, SqlOutOfBudget, sqlError, type SqlWithin } from "../src/host.ts";
import * as kernel from "../src/host-sql.ts";

test("the host and the SQLite kernel share errors and their classification", () => {
  assert.equal(kernel.SqlError, SqlError);
  assert.equal(kernel.SqlOutOfBudget, SqlOutOfBudget);
  assert.equal(kernel.sqlError, sqlError);
  for (const [resultCode, kind] of [[13, "full"], [5, "busy"], [6, "busy"], [11, "corrupt"], [26, "corrupt"], [1, "other"]] as const) {
    const error = webSqlError({ resultCode: resultCode | 0x100 });
    assert.ok(error instanceof SqlError);
    assert.equal(error.kind, kind);
    assert.equal(sqlError(error), error);
  }
  const io = { resultCode: 10 | 0x100 };
  assert.equal(sqlError(io).kind, "other");
  assert.equal(webSqlError(io).kind, "full");
});

const ENDLESS = "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT count(*) FROM r";
const ENDLESS_WRITE = "INSERT INTO t (k) WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT 'w' || x FROM r";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);

function fresh(meter = new SqlMeter()): { sql: WasmSql; meter: SqlMeter } {
  const db = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb;
  const sql = new WasmSql(db, capi, meter);
  sql.exec("CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER)");
  return { sql, meter };
}

const by = <T>(w: SqlWithin<T>): string => ("done" in w ? "done" : "preempted" in w ? w.preempted.by : `refused:${w.refused}`);
const count = (sql: WasmSql) => sql.all("SELECT count(*) FROM t")[0]![0];

test("every host's fingerprint is the shared vectors'", () => {
  const vectors = JSON.parse(readFileSync(new URL("../../shell/tests/sql_fingerprints.json", import.meta.url), "utf8")) as { sql: string; text: string; fp: string }[];
  assert.ok(vectors.length > 10);
  for (const v of vectors) {
    assert.equal(normalizeSql(v.sql), v.text, v.sql);
    assert.equal(fnv1aHex(v.text), v.fp, v.sql);
  }
  // the station's harness says the same vectors (pion/station-test-harness sql_kernel_selftest.pion)
  const harness = readFileSync(new URL("../../../pion/station-test-harness/packages/station_readops_harness/src/sql_kernel_selftest.pion", import.meta.url), "utf8");
  for (const [, sql, text] of harness.matchAll(/\("((?:[^"\\]|\\.)*)", "((?:[^"\\]|\\.)*)"\),/g)) {
    const v = vectors.find((x) => x.sql === JSON.parse(`"${sql}"`));
    assert.ok(v, `the harness's ${sql} is a shared vector`);
    assert.equal(JSON.parse(`"${text}"`), v.text);
  }
  assert.ok(printOf("/* c */ -- d\n SELECT 1").select);
  assert.ok(!printOf("PRAGMA user_version").select);
  assert.ok(printOf("SELECT 1; DELETE FROM t").multi);
  assert.ok(!printOf("SELECT ';' ;  ").multi);
});

test("the WASM build exports what a budget and the meter take", () => {
  assert.ok(capi, "sqlite3_progress_handler, sqlite3_stmt_status, sqlite3_db_status");
  // (what is tested here is the core's own; the web's worker loads the root's: one version, or a build without these
  // exports would ship with this test green)
  const version = (at: string) =>
    (JSON.parse(readFileSync(new URL(at, import.meta.url), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> });
  const of = (p: ReturnType<typeof version>) => p.dependencies?.["@sqlite.org/sqlite-wasm"] ?? p.devDependencies?.["@sqlite.org/sqlite-wasm"];
  const own = of(version("../package.json")), web = of(version("../../../package.json"));
  assert.ok(own, "client/core-ts declares @sqlite.org/sqlite-wasm");
  assert.equal(own, web, "the core's @sqlite.org/sqlite-wasm is the web's (the repository root's package.json)");
  // Before 3.54, opfs-sahpool always reported a reserved lock. SQLite skipped the hot journal after a worker stopped mid-commit.
  assert.ok(sqlite3.capi.sqlite3_libversion_number() >= 3054000, "OPFS must recover interrupted commits (test/browser/opfs-recovery.mjs)");
});

test("a budget interrupts an endless read by steps and by time; giving way is the native hosts' alone", () => {
  const { sql } = fresh();
  const out = sql.allWithin!({ steps: 50_000 }, ENDLESS);
  assert.equal(by(out), "steps");
  assert.ok("preempted" in out && out.preempted.steps >= 50_000 && out.preempted.steps <= 51_000, JSON.stringify(out));
  assert.equal(by(sql.allWithin!({ ms: 0 }, ENDLESS)), "ms");
  // (the worker sees no page's message while SQLite runs: a budget that gives way runs to its steps)
  assert.equal(by(sql.allWithin!({ yield: true, steps: 20_000 }, ENDLESS)), "steps");
  assert.deepEqual(sql.allWithin!({ steps: 1000 }, "SELECT 1"), { done: [[1]] });
});

test("an interrupted write rolls back, and a step out of its budget rolls back whole and holds till it ends", () => {
  const { sql } = fresh();
  sql.run("INSERT INTO t (k) VALUES ('a')");
  assert.equal(by(sql.runWithin!({ steps: 30_000 }, ENDLESS_WRITE)), "steps");
  assert.equal(count(sql), 1);
  const after: string[] = [];
  const w = sql.step!({ steps: 30_000 }, () => {
    sql.run("INSERT INTO t (k) VALUES ('in-step')");
    try {
      sql.run(ENDLESS_WRITE);
    } catch (e) {
      after.push((e as Error).message);
    }
    try {
      sql.run("INSERT INTO t (k) VALUES ('after')");
      after.push("ran after");
    } catch (e) {
      after.push((e as Error).message);
    }
  });
  assert.equal(by(w), "steps");
  assert.deepEqual(after, ["out of its budget (steps)", "out of its budget (steps)"]);
  assert.equal(count(sql), 1);
  assert.deepEqual(sql.step!({ steps: 1_000_000 }, () => sql.run("INSERT INTO t (k) VALUES ('fits')")), { done: 1 });
  assert.equal(count(sql), 2);
});

test("a budget never rolls back another transaction, and runs one statement alone", () => {
  const { sql } = fresh();
  sql.exec("BEGIN IMMEDIATE");
  sql.run("INSERT INTO t (k) VALUES ('pending')");
  const b = { steps: 30_000 };
  assert.equal(by(sql.runWithin!(b, "INSERT INTO t (k) VALUES ('x')")), "refused:in_transaction");
  assert.equal(by(sql.allWithin!(b, "PRAGMA user_version")), "refused:in_transaction");
  assert.equal(by(sql.allWithin!(b, "SAVEPOINT s")), "refused:in_transaction");
  assert.equal(by(sql.step!(b, () => 1)), "refused:in_transaction");
  assert.equal(by(sql.allWithin!(b, ENDLESS)), "steps");
  assert.deepEqual(sql.allWithin!(b, "/* lead */ -- line\n WITH x(k) AS (SELECT k FROM t) SELECT k FROM x"), { done: [["pending"]] });
  sql.exec("COMMIT");
  assert.equal(count(sql), 1);
  assert.equal(by(sql.allWithin!(b, "SELECT 1; DELETE FROM t")), "refused:multiple_statements");
  const bare = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb);
  assert.equal(by(bare.allWithin!(b, "SELECT 1")), "refused:no_budgets");
});

test("every statement is measured as SQLite counts it, its values never told; a turn sums by fingerprint", () => {
  const { sql, meter } = fresh();
  sql.run("INSERT INTO t VALUES (?, ?)", ["secret-param", 1]);
  const q = "SELECT k, n FROM t WHERE n >= ? OR k = 'secret-text' ORDER BY n";
  // (kept and run again: each run counts its own steps alone)
  sql.all(q, [0]);
  sql.all(q, [0]);
  const table = meter.table(true);
  const told = JSON.stringify(table);
  assert.ok(!told.includes("secret"), told);
  const e = table.entries.find((x) => x.text === "SELECT k, n FROM t WHERE n >= ? OR k = ? ORDER BY n")!;
  assert.equal(e.calls, 2);
  const own = new sqlite3.oo1.DB(":memory:");
  own.exec("CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER); INSERT INTO t VALUES ('secret-param', 1)");
  const st = own.prepare(q);
  st.bind([0]);
  while (st.step());
  const steps = sqlite3.capi.sqlite3_stmt_status(st.pointer!, 4, 0);
  const sorts = sqlite3.capi.sqlite3_stmt_status(st.pointer!, 2, 0);
  st.finalize();
  assert.equal(e.steps, steps * 2);
  assert.equal(e.stepsMax, steps);
  assert.equal(e.sorts, sorts * 2);
  assert.equal(e.fp.length, 16);
  for (let i = 0; i < 50; i++) sql.all("SELECT k FROM t WHERE k = ?", [String(i)]);
  const top = meter.turn(0);
  assert.equal(top.top.find((x) => x.text === "SELECT k FROM t WHERE k = ?")?.calls, 50, JSON.stringify(top));
});

test("a test's ceiling fails a statement over it, naming its fingerprint; a step's budget and its own stand", () => {
  const { sql } = fresh();
  setWebSqlStrict(10_000);
  try {
    assert.throws(() => sql.all(ENDLESS), (e: Error) => e.message.startsWith("over the test budget of 10000 steps: ") && e.message.endsWith("SELECT count(*) FROM r"));
    assert.deepEqual(sql.all("SELECT 1"), [[1]]);
    // a budget of its own is the statement's, not the ceiling
    assert.equal(by(sql.allWithin!({ steps: 30_000 }, ENDLESS)), "steps");
  } finally {
    setWebSqlStrict(0);
  }
  assert.equal(by(sql.allWithin!({ steps: 30_000 }, ENDLESS)), "steps");
});

test("a take begins the table again: past its 512 fingerprints, a new one has its own entry after", () => {
  const { sql, meter } = fresh();
  meter.table(true);
  for (let i = 0; i < 520; i++) sql.all(`SELECT 1 AS c_${i}`);
  meter.table(true);
  assert.deepEqual(meter.turn(0).top, [], "the last statements let go of with the take");
  sql.all("SELECT 2 AS fresh");
  sql.all("SELECT 1 AS c_519");
  const after = meter.table(true);
  assert.ok(after.entries.some((e) => e.text === "SELECT ? AS fresh") && after.entries.some((e) => e.text === "SELECT ? AS c_519"), JSON.stringify(after));
  assert.equal(after.other.calls, 0);
});

test("a step whose budget is spent as it begins runs no BEGIN and is out, nothing written", () => {
  const { sql } = fresh();
  const write = () => sql.run("INSERT INTO t (k) VALUES ('spent')");
  for (const [budget, by] of [[{ steps: 0 }, "steps"], [{ ms: 0 }, "ms"]] as const) {
    const out = sql.step!(budget, write);
    assert.ok("preempted" in out && out.preempted.by === by, JSON.stringify(out));
    assert.equal(count(sql), 0);
  }
  // giving way is never spent here: the worker sees no message of the page's wait (`Armed`)
  assert.deepEqual(sql.step!({ yield: true }, () => 2), { done: 2 });
  assert.deepEqual(sql.step!({ steps: 1_000_000 }, write), { done: 1 });
  assert.equal(count(sql), 1);
});

test("a table full and never taken spills: a new fingerprint's turn says its own", () => {
  const { sql, meter } = fresh();
  for (let i = 0; i < 600; i++) sql.all(`SELECT 1 AS c_${i}`);
  // (the last, a new fingerprint of more steps than any: first in the turn)
  sql.all("WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 2000) SELECT count(*) AS spilled FROM r");
  const top = meter.turn(0).top;
  assert.ok(top[0]!.text.endsWith("SELECT count(*) AS spilled FROM r"), JSON.stringify(top));
  assert.ok(top.some((e) => e.text.startsWith("SELECT ? AS c_")), JSON.stringify(top));
  const table = meter.table(true);
  assert.ok(table.entries.some((e) => e.text.endsWith("AS spilled FROM r")));
  assert.ok(table.other.calls >= 511, JSON.stringify(table.other));
});

test("paired SQL steps share callback state, cleanup and VM counters", () => {
  const { sql, meter } = fresh();
  const budget = { steps: 100_000 };
  const boom = new Error("aborted callback");
  assert.throws(() => sql.step(budget, () => {
    assert.deepEqual(sql.beginStep(budget), { refused: "step_open" });
    sql.run("INSERT INTO t(k) VALUES('aborted')");
    throw boom;
  }), (e: unknown) => e === boom);
  assert.equal(sql.inTransaction(), false);
  assert.equal(count(sql), 0);
  assert.deepEqual(sql.beginStep(budget), { done: null });
  assert.deepEqual(sql.step(budget, () => 1), { refused: "step_open" });
  const query = "WITH RECURSIVE i(k) AS (VALUES(0) UNION ALL SELECT k+1 FROM i WHERE k<500) SELECT max(k) FROM i";
  meter.table(true);
  sql.all(query);
  sql.all(query);
  const end = sql.endStep(true);
  const calls = meter.table(true).entries[0]!;
  assert.equal(calls.calls, 2);
  // SQLite samples its progress every 1000 VM steps, once per statement.
  assert.ok("steps" in end && end.steps > 0 && Math.abs(end.steps - calls.steps) < 2000);
  assert.deepEqual(sql.beginStep({ steps: 1000 }), { done: null });
  sql.run("INSERT INTO t(k) VALUES('before')");
  assert.throws(() => sql.exec(query), (e: unknown) => {
    assert.ok(e instanceof SqlOutOfBudget && e instanceof SqlError);
    assert.match(e.message, /out of its budget/);
    assert.equal(webSqlError(e), e);
    return true;
  });
  const ended = sql.endStep(false);
  assert.ok("preempted" in ended && ended.preempted.by === "steps");
  assert.equal(count(sql), 0);
  assert.equal(by(sql.step({ steps: 1000 }, () => sql.all(ENDLESS))), "steps");
  assert.equal(sql.inTransaction(), false);
  sql.close();
});
