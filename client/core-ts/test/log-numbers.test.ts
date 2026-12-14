// What a log holds read of its numbers alone (db/schema.ts LOG_NUMBERS): a log's numbers, span and counts (logs.ts
// `logNumbers`, `logSpan`, `logCount`, what channels.ts asks of every chat a burst names) are read of covering indexes,
// never of the rows whose pages hold each item's JSON; made once, as a core opens a database, and never again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Channels } from "../src/channels/channels.ts";
import { ENTRY_COVERAGE } from "../src/db/logs.ts";
import { entriesOf, heldIn } from "../src/station/channel-kinds.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { Data, dbName } from "../src/data.ts";
import type { SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { LOG_NUMBERS } from "../src/db/schema.ts";
import { run } from "./run.ts";

const ST = "ws/st";

async function opened(sql: NodeSql) {
  const host = new FakeHost();
  host.openDbHook = (name) => (name === dbName("s1") ? sql : null);
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  return { data, runner };
}

test("a log's numbers, span and counts are read of its numbers alone, for entries, letters and transcripts", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  const big = "x".repeat(4000);
  for (const table of ["entry", "letter", "transcript"] as const) data.putItems(table, ST, table === "transcript" ? "k1" : "7", Array.from({ length: 30 }, (_, i) => [i + 1, { n: i + 1, text: big }]));
  await run(data.written);
  const asked: [string, readonly SqlValue[]][] = [];
  const all = sql.all.bind(sql);
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    asked.push([q, params ?? []]);
    return all(q, params);
  };
  for (const table of ["entry", "letter", "transcript"] as const) {
    const id = table === "transcript" ? "k1" : "7";
    // (each before what it reads is kept: the span, the count of a range, then every number)
    assert.deepEqual(data.logSpan(table, ST, id), { min: 1, max: 30, count: 30 });
    assert.equal(data.logCount(table, ST, id, 3, 9), 7);
    assert.equal(data.logNumbers(table, ST, id).length, 30);
  }
  sql.all = all;
  assert.deepEqual(asked[0], [ENTRY_COVERAGE, [ST, 7]]);
  assert.equal(asked.length, 9, `${asked.length} reads`);
  for (const [q, params] of asked) {
    const plan = sql.all(`EXPLAIN QUERY PLAN ${q}`, params).map((r) => String(r[3]));
    assert.ok(plan.some((p) => /USING COVERING INDEX (entry|letter|transcript)_n\b/.test(p)), `${q}: ${plan.join("; ")}`);
  }
  runner.shutdown();
});

test("the indexes are made once: a database opened again makes none", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await opened(sql);
  const made = sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('entry_n', 'letter_n', 'transcript_n') ORDER BY name");
  assert.deepEqual(made.map((r) => [r[0], r[1]]), [...LOG_NUMBERS].map(([name, statement]) => [name, statement.replace(" IF NOT EXISTS", "")]).sort());
  first.runner.shutdown();
  const execs: string[] = [];
  const exec = sql.exec.bind(sql);
  sql.exec = (q: string) => {
    execs.push(q);
    return exec(q);
  };
  const again = await opened(sql);
  assert.deepEqual(execs.filter((q) => /CREATE INDEX/.test(q) && /_n ON/.test(q)), []);
  again.runner.shutdown();
});

test("non-empty upgrading log tables defer LOG_NUMBERS index builds to the background without blocking open", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await opened(sql);
  first.data.putItems("entry", ST, "7", Array.from({ length: 20 }, (_, i) => [i + 1, { n: i + 1 }]));
  first.data.putItems("transcript", ST, "k1", Array.from({ length: 10 }, (_, i) => [i + 1, { i: i + 1 }]));
  await run(first.data.written);
  first.runner.shutdown();
  // Simulate a database from before LOG_NUMBERS: entry & transcript hold rows, letter is empty.
  for (const [name] of LOG_NUMBERS) sql.exec(`DROP INDEX IF EXISTS ${name}`);
  const execs: string[] = [];
  const exec = sql.exec.bind(sql);
  sql.exec = (q: string) => {
    execs.push(q);
    return exec(q);
  };
  const { data, runner } = await opened(sql);
  const createdOnOpen = execs.filter((q) => /CREATE INDEX/.test(q) && /_n ON/.test(q));
  assert.deepEqual(createdOnOpen.map((q) => q.match(/(\w+_n) ON/)?.[1]), ["letter_n"], "only empty table index built synchronously on open");
  // Queries still work via PK fallback before background indexing completes.
  assert.deepEqual(data.logSpan("entry", ST, "7"), { min: 1, max: 20, count: 20 });
  assert.equal(data.entryPresent(ST, "7", 20, 20), true);
  assert.equal(data.entryPresent(ST, "7", 21, 30), false);
  assert.equal(data.logCount("transcript", ST, "k1", 2, 5), 4);
  assert.equal(data.logNumbers("entry", ST, "7").length, 20);
  // Background step creates the remaining indexes after first views.
  await run(data.logNumbersEnsured);
  sql.exec = exec;
  const made = sql.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('entry_n', 'letter_n', 'transcript_n') ORDER BY name").map((r) => String(r[0]));
  assert.deepEqual(made, ["entry_n", "letter_n", "transcript_n"]);
  for (const [q, params] of [
    ["SELECT min(n), max(n), count(*) FROM entry WHERE station = ? AND thread = ?", [ST, 7]],
    [ENTRY_COVERAGE, [ST, 7]],
    ["SELECT 1 FROM entry WHERE station = ? AND thread = ? AND n BETWEEN ? AND ? LIMIT 1", [ST, 7, 2, 8]],
    ["SELECT i FROM transcript WHERE station = ? AND session = ? ORDER BY i", [ST, "k1"]],
  ] as [string, readonly SqlValue[]][]) {
    const plan = sql.all(`EXPLAIN QUERY PLAN ${q}`, params).map((r) => String(r[3]));
    if (q === ENTRY_COVERAGE) assert.equal(plan.filter((p) => p.includes("USING COVERING INDEX entry_n")).length, 3, plan.join("; "));
    assert.ok(plan.some((p) => /USING COVERING INDEX (entry|transcript)_n\b/.test(p)), `${q}: ${plan.join("; ")}`);
  }
  runner.shutdown();
});

test("a window read to a log's end keeps its numbers: read again, or after a new item, or a page before it, none is read twice", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  data.putItems("entry", ST, "7", Array.from({ length: 300 }, (_, i) => [i + 1, { n: i + 1 }]));
  await run(data.written);
  const numbersRead: number[] = [];
  const all = sql.all.bind(sql);
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const rows = all(q, params);
    if (/^SELECT n FROM entry/.test(q)) numbersRead.push(rows.length);
    return rows;
  };
  assert.deepEqual([...data.logRange("entry", ST, "7", 251, 300).keys()], Array.from({ length: 50 }, (_, i) => 251 + i));
  assert.deepEqual(numbersRead, [50], "the window's numbers");
  data.putItems("entry", ST, "7", [[301, { n: 301 }]]);
  assert.equal(data.logRange("entry", ST, "7", 252, 301).size, 50);
  assert.deepEqual(numbersRead, [50], "a new item: none read again");
  // (a page before it: those before what is kept alone)
  assert.equal(data.logRange("entry", ST, "7", 201, 301).size, 101);
  assert.deepEqual(numbersRead, [50, 50]);
  // (a page in the middle, not to its end: read, not kept)
  assert.equal(data.logRange("entry", ST, "7", 101, 150).size, 50);
  assert.equal(data.logRange("entry", ST, "7", 201, 301).size, 101);
  assert.deepEqual(numbersRead, [50, 50, 50]);
  // (what is kept of its end alone never says the log whole)
  assert.deepEqual(data.logSpan("entry", ST, "7"), { min: 1, max: 301, count: 301 });
  assert.equal(data.logCount("entry", ST, "7", 1, 100), 100);
  assert.equal(data.logNumbers("entry", ST, "7").length, 301);
  sql.all = all;
  runner.shutdown();
});

test("a cut below where a window's kept numbers start lets them go: the next window to the end keeps its own again", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  data.putItems("entry", ST, "7", Array.from({ length: 300 }, (_, i) => [i + 1, { n: i + 1 }]));
  await run(data.written);
  const numbersRead: number[] = [];
  const all = sql.all.bind(sql);
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const rows = all(q, params);
    if (/^SELECT n FROM entry/.test(q)) numbersRead.push(rows.length);
    return rows;
  };
  assert.equal(data.logRange("entry", ST, "7", 251, 300).size, 50);
  assert.deepEqual(numbersRead, [50]);
  // (the log cut back to 100 and told on from there)
  data.putItems("entry", ST, "7", [], 100);
  data.putItems("entry", ST, "7", Array.from({ length: 20 }, (_, i) => [101 + i, { n: 101 + i, again: true }]));
  numbersRead.length = 1;
  assert.deepEqual([...data.logRange("entry", ST, "7", 71, 120).keys()], Array.from({ length: 50 }, (_, i) => 71 + i));
  assert.deepEqual(numbersRead.slice(1), [50], "the new window's numbers, kept");
  data.putItems("entry", ST, "7", [[121, { n: 121 }]]);
  assert.equal(data.logRange("entry", ST, "7", 72, 121).size, 50);
  assert.deepEqual(numbersRead.slice(1), [50], "a new item after it: none read again");
  assert.deepEqual(data.logSpan("entry", ST, "7"), { min: 1, max: 121, count: 121 });
  sql.all = all;
  runner.shutdown();
});

test("entry coverage counts zero, keeps empty and sparse spans and reuses a window for presence", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  data.putItems("entry", ST, "7", [[0, { n: 0 }]]);
  data.putItems("entry", ST, "8", [[0, { n: 0 }], [4, { n: 4 }]]);
  data.putItems("entry", ST, "10", [[1, { n: 1 }], [2, { n: 2 }]]);
  await run(data.written);
  assert.deepEqual(sql.all(ENTRY_COVERAGE, [ST, 9]), []);
  const asked: string[] = [];
  const all = sql.all.bind(sql);
  sql.all = () => { throw new Error("coverage read failed"); };
  assert.throws(() => data.logSpan("entry", ST, "10"), /coverage read failed/);
  sql.all = (q, params) => {
    asked.push(q);
    return all(q, params);
  };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(data.logSpan("entry", ST, "10"), { min: 1, max: 2, count: 2 });
    assert.equal(data.logSpan("entry", ST, "9"), null);
    assert.deepEqual(data.logSpan("entry", ST, "7"), { min: 0, max: 0, count: 1 });
    assert.deepEqual(data.logSpan("entry", ST, "8"), { min: 0, max: 4, count: 2 });
  }
  assert.deepEqual(asked, Array(4).fill(ENTRY_COVERAGE));
  assert.equal(data.entryPresent(ST, "7", 0, 0), true);
  assert.equal(data.entryPresent(ST, "8", 1, 3), false);
  assert.equal(data.entryPresent(ST, "8", 1, 4), true);
  assert.equal(data.logCount("entry", ST, "8", 0, 4), 2);
  data.logRange("entry", ST, "8", 2, 4);
  asked.length = 0;
  assert.equal(data.entryPresent(ST, "8", 2, 3), false);
  assert.equal(data.entryPresent(ST, "8", 4, 4), true);
  assert.deepEqual(asked, []);
  assert.equal(data.entryPresent(ST, "8", 0, 1), true);
  assert.equal(asked.length, 1, "below the window, ask SQLite");
  data.logNumbers("entry", ST, "8");
  asked.length = 0;
  assert.equal(data.entryPresent(ST, "8", 0, 4), true);
  assert.deepEqual(data.logSpan("entry", ST, "8"), { min: 0, max: 4, count: 2 });
  assert.deepEqual(asked, []);
  sql.all = all;
  runner.shutdown();
});

test("a held push asks only for its key and a batch checks for the first entry in its gap", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  data.putItems("entry", ST, "7", [[1, { n: 1 }], [5, { n: 5 }]]);
  await run(data.written);
  const unexpected = (): never => assert.fail("unexpected station work");
  const channels = new Channels(heldIn(data), {
    read: unexpected, reached: unexpected, enqueue: unexpected, later: unexpected,
    now: unexpected, firstWaiting: unexpected, turn: unexpected, answered: () => {},
  });
  const asked: [string, readonly SqlValue[]][] = [];
  const all = sql.all.bind(sql);
  sql.all = (q, params) => {
    if (q.includes("FROM entry ")) asked.push([q, params ?? []]);
    return all(q, params);
  };
  const c = entriesOf(ST, 7);
  await run(channels.pushed(c, 5, Priority.focused));
  assert.deepEqual(asked, [["SELECT 1 FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 5]]]);
  for (const n of [5, 3]) {
    const batch = channels.batchedAs(c, { from: 2, to: 4 });
    batch.took({ _tag: "Success", success: { entries: [{ n }] } });
    assert.equal(batch.progressed, n === 3);
    assert.deepEqual(asked.at(-1), ["SELECT 1 FROM entry WHERE station = ? AND thread = ? AND n BETWEEN ? AND ? LIMIT 1", [ST, 7, 2, 4]]);
  }
  sql.all = all;
  runner.shutdown();
});
