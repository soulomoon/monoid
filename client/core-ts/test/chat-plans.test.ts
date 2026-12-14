// The bound each read of the `chat` table declares (db/chat-reads.ts `bound`) holds for the work SQLite does for it, not
// only for what it returns: held of its plan (EXPLAIN QUERY PLAN) on a database made as a core opens one (data.ts open:
// its schema, its migrations, the indexes made at every open), for every declaration in CHAT_READS, a new one with no
// code here.
//
// - `one`: every row of `chat` it reads is found through an index by a key beyond its station (and whether it is
//   archived): never a walk of a station's rows, nor of every row the device has.
// - `first`: it has a LIMIT, and its rows come walked in the order of an index, so the LIMIT stops the walk: no walk of
//   `chat` is sorted whole (`USE TEMP B-TREE FOR ORDER BY`; `FOR LAST n TERMS OF ORDER BY` sorts only the rows tied on
//   the index's terms).
// - `count`: `chat` is read of covering indexes alone: no row of the table (each row's page holds its JSON) touched.
//
// A plan depends on the indexes and the statement, not on what the database holds: the core never runs ANALYZE (no
// `sqlite_stat1`, which the test holds too), so the plan here is the one a device's SQLite makes with no statistics.
// But it is Node's SQLite that plans it here, and the native apps bundle another (rusqlite's, 3.50.2 on 2026-11-12; the
// web's is sqlite-wasm's): a statement whose plan could go either way is given one, by an index more of its terms
// match, a `+` on a term, or INDEXED BY (chat-reads.ts `archived`, which 3.50.2 planned otherwise with its parameters
// bound). One that cannot hold yet is in OVER_PLAN with why; it only falls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Data, dbName } from "../src/data.ts";
import { overlayRows, overlayLatest } from "../src/db/chat-counts.ts";
import { CHAT_READS, JOB_CHAT_READS, type ChatRead } from "../src/db/chat-reads.ts";
import { asBuilt, ensureChatColumns, ensureChatLater, migrate } from "../src/db/schema.ts";
import type { SqlRow } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { WasmSql, wasmCapiOf, type WasmDb } from "../src/hosts/wasm-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { run } from "./run.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// The reads whose bound their plan does not hold yet, with why. Only falls.
const OVER_PLAN: Record<string, string> = {};

/// What a read is asked with, each parameter any declaration takes, as a list of real size asks it: two stations, one
/// thread and one session overlaid, a window of 30.
const ASKED: J = {
  station: "ws/maple",
  stations: ["ws/maple", "ws/willow"],
  id: "k-maple-1",
  session: "k-maple-1",
  thread: 7,
  key: "ck-1",
  keys: { "ws/maple": "1.a", "ws/willow": "1.b" },
  mine: false,
  hidden: 0,
  watching: false,
  unread: false,
  threads: ["ws/maple\u00017"],
  sessions: ["ws/willow\u0001k-willow-2"],
  pairs: [["ws/maple", "k-maple-1"], ["ws/willow", "k-willow-2"]],
  limit: 30,
  archived: false,
  from: 1_790_000_000_000,
  to: 1_790_086_400_000,
  offset: 480 * 60_000,
  day: 86_400_000,
  project: "monoid",
  projects: ["monoid", ""],
  groups: ["monoid", null, ""],
  hasNull: true,
  projectMode: 2,
  tag: "bug",
  p1: "%chat%",
  p2: "",
  p3: "",
  ids: ["k-maple-1"],
  threadIds: [7],
};

type Step = { id: number; parent: number; detail: string };
/// An access to a table in a plan: its name (or alias), how, and the columns it is searched by with `=` (or IN).
type Access = { step: Step; of: string; covering: boolean; byRowid: boolean; index: boolean; equal: string[] };

function access(step: Step): Access | null {
  const m = /^(SEARCH|SCAN) (\S+)(?: USING (COVERING INDEX|INDEX|INTEGER PRIMARY KEY|PRIMARY KEY)(?: ([^\s(]+))?(?: \((.*)\))?)?/.exec(step.detail);
  if (m === null) return null;
  const terms = (m[5] ?? "").split(" AND ").map((t) => t.trim());
  const equal = terms.filter((t) => /^[\w<>]+=\?$/.test(t)).map((t) => t.slice(0, -2));
  return { step, of: m[2], covering: m[3] === "COVERING INDEX", byRowid: m[3] === "INTEGER PRIMARY KEY" && terms.includes("rowid=?"), index: m[3] !== undefined, equal };
}

/// The names `chat` (and its tag index table `chat_tag`) goes by in a statement: its own and its aliases (`chat AS c`,
/// `chat_tag AS t`), not `chat_row` and the like.
function chatNames(sql: string): Set<string> {
  const out = new Set<string>();
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+(?:chat(?!_)|chat_tag\b)(?:\s+AS\s+(\w+))?/gi)) out.add(m[1] ?? (m[0].toLowerCase().includes("chat_tag") ? "chat_tag" : "chat"));
  return out;
}

/// Whether an access to `chat` walks rows: not by rowid, and searched by no column beyond the station and whether it is
/// archived (so every row of a station, or of the device, it does not stop by).
const walks = (a: Access): boolean => !a.byRowid && a.equal.every((c) => c === "station" || c === "archived");

/// What of a read's plan breaks its bound, as lines to print (none: it holds).
function faults(read: ChatRead<J>, steps: Step[]): string[] {
  const names = chatNames(read.sql);
  const chat = steps.map(access).filter((a): a is Access => a !== null && names.has(a.of));
  const out: string[] = [];
  if (chat.length === 0) out.push("reads no `chat` in its plan: is it a read of the chat table?");
  if (read.bound === "one") {
    for (const a of chat) if (walks(a)) out.push(`walks rows not found by its key: ${a.step.detail}`);
  } else if (read.bound === "first") {
    if (!/\bLIMIT\b/i.test(read.sql)) out.push("has no LIMIT to stop its walk");
    for (const a of chat) if (walks(a) && !a.index) out.push(`walks the table in no index's order: ${a.step.detail}`);
    for (const s of steps) {
      if (s.detail !== "USE TEMP B-TREE FOR ORDER BY") continue;
      const beside = chat.filter((a) => a.step.parent === s.parent && walks(a));
      for (const a of beside) out.push(`sorts a walk whole before its LIMIT: ${a.step.detail}`);
    }
    // (one that names no JSON is of columns alone: walked of a covering index, no row of the table read for each row it
    // passes, the window's rows of other stations, of agents' leading, of others' among them)
    // One that reads its rows' JSON by their rowids after its walk (the archive: its first rows found of an index, then
    // what it shows of each read of the table) walks of a covering index all the same: the rows it walks past (another
    // station's, one read apart, those past its LIMIT tied on its order) read no page of the table, only those it found.
    const byRowid = chat.some((a) => a.byRowid);
    if (!/\bjson\b/i.test(read.sql) || byRowid) for (const a of chat) if (!a.byRowid && !a.covering) out.push(`reads rows of the table as it walks: ${a.step.detail}`);
  } else {
    for (const a of chat) if (!a.covering) out.push(`reads rows of the table: ${a.step.detail}`);
  }
  return out;
}

async function opened(sql: NodeSql | WasmSql) {
  const host = new FakeHost();
  host.openDbHook = (name) => (name === dbName("s1") ? sql : null);
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  return { data, runner };
}

const planOf = (sql: NodeSql, read: ChatRead<J>): Step[] =>
  sql.all(`EXPLAIN QUERY PLAN ${read.sql}`, read.params(ASKED)).map((r: SqlRow) => ({ id: Number(r[0]), parent: Number(r[1]), detail: String(r[3]) }));

const shown = (steps: Step[]): string => {
  const depth = new Map<number, number>([[0, 0]]);
  return steps.map((s) => {
    const d = (depth.get(s.parent) ?? 0) + 1;
    depth.set(s.id, d);
    return `${"  ".repeat(d)}${s.detail}`;
  }).join("\n");
};

test("threadOf seeks the station and first member and sorts only their matches", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const meter = new SqlMeter();
  const wasm = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite3), meter);
  const plans = new Set<string>();
  const steps: number[][] = [];
  for (const sql of [new NodeSql(new DatabaseSync(":memory:")), wasm]) {
    const { data, runner } = await opened(sql);
    try {
      const db = data.of("ws/a")!;
      assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'"), []);
      const put = (id: number, sort: number, created: number, surface: string, listed = 1, station = "ws/a") =>
        sql.run(
          "INSERT INTO thread (station, id, listed, sort_at, created_at, surface, first_member, json) VALUES (?, ?, ?, ?, ?, ?, 'shared', '{}')",
          [station, id, listed, sort, created, surface],
        );
      put(9, 20, 20, "chat", 0);
      put(8, 19, 19, "slack");
      put(7, 18, 18, "chat", 1, "ws/b");
      const shared = () => db.threadOf("ws/a", "shared");
      assert.equal(shared(), null);
      assert.equal(db.threadOf("ws/b", "shared"), 7);
      put(7, -3, -1, "chat");
      assert.equal(shared(), 7);
      put(6, -2, -4, "ember");
      assert.equal(shared(), 6);
      put(4, -2, -3, "stillfail");
      assert.equal(shared(), 4);
      put(5, -2, -3, "chat");
      assert.equal(shared(), 5);

      // Keep both ends of thread_listed fixed. Only unrelated threads are added between them.
      sql.exec(`INSERT INTO thread (station, id, listed, sort_at, surface, first_member, json) VALUES
        ('ws/a', 1, 1, 20000, 'chat', 'first', '{}'), ('ws/a', 2, 1, -100, 'chat', 'last', '{}')`);
      const all = sql.all.bind(sql);
      const reads: Parameters<typeof all>[] = [];
      sql.all = (...args) => {
        reads.push(args);
        const rows = all(...args);
        assert.ok(rows.length <= 1);
        return rows;
      };
      for (const [from, n] of [[1, 50], [51, 10000]]) {
        sql.run(
          `WITH RECURSIVE ids(i) AS (VALUES(?) UNION ALL SELECT i + 1 FROM ids WHERE i < ?)
           INSERT INTO thread (station, id, listed, sort_at, surface, first_member, json)
           SELECT 'ws/a', i + 10, 1, i, 'chat', 'k' || i, '{}' FROM ids`,
          [from, n],
        );
        const counts: number[] = [];
        for (const [key, expected] of [["first", 1], ["last", 2], ["missing", null], ["shared", 5]] as const) {
          reads.length = 0;
          meter.table(true);
          assert.equal(db.threadOf("ws/a", key), expected);
          assert.equal(reads.length, 1);
          const [query, params] = reads[0];
          if (sql === wasm) {
            const { entries } = meter.table(true);
            assert.equal(entries.length, 1);
            assert.equal(entries[0].calls, 1);
            assert.ok(entries[0].steps > 0);
            counts.push(entries[0].steps);
          }
          const plan = all("EXPLAIN QUERY PLAN " + query, params).map((r) => r[3]).join("\n");
          plans.add(plan);
          if (process.env.CHAT_PLANS_PRINT) console.log("threadOf", sql.constructor.name, n, key, counts.at(-1) ?? "unmetered", query, plan);
        }
        if (sql === wasm) steps.push(counts);
      }
      sql.all = all;
      sql.exec("DROP INDEX thread_first");
      assert.equal(shared(), 5);
      assert.equal(db.threadOf("ws/a", "missing"), null);
    } finally {
      runner.shutdown();
      sql.close();
    }
  }
  for (const plan of plans) assert.match(plan, /SEARCH thread USING INDEX thread_first \(station=\? AND first_member=\?\)/);
  assert.deepEqual(steps[1], steps[0], "first, tail, miss and shared cost the same as unrelated threads grow");
});

test("every_declared_read_of_the_chat_table_does_the_work_its_bound_says_in_sqlite", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { runner } = await opened(sql);
  try {
    assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'"), [], "no statistics: the core never runs ANALYZE, and a plan is made without them");
    if (process.env.CHAT_PLANS_PRINT) console.log(`SQLite ${sql.all("SELECT sqlite_version()")[0][0]}`);
    const failed: string[] = [];
    for (const [name, read] of Object.entries(CHAT_READS) as [string, ChatRead<J>][]) {
      const steps = planOf(sql, read);
      const found = faults(read, steps);
      if (process.env.CHAT_PLANS_PRINT) console.log(`== ${name} (${read.bound})\n${shown(steps)}`);
      if (name in OVER_PLAN) {
        if (found.length === 0) failed.push(`${name}: holds its bound now: take it out of OVER_PLAN`);
        continue;
      }
      if (found.length > 0) failed.push(`${name} (${read.bound}):\n    ${found.join("\n    ")}\n  its plan:\n${shown(steps)}`);
    }
    for (const name of Object.keys(OVER_PLAN)) if (!(name in CHAT_READS)) failed.push(`${name}: no such read: take it out of OVER_PLAN`);
    assert.equal(failed.join("\n"), "");
    for (const read of [CHAT_READS.window, CHAT_READS.windowMine]) {
      assert.equal("counted" in read && read.counted !== undefined, false);
      const prefix = shown(planOf(sql, { ...read, sql: read.visible.prefix, params: () => ["ws/maple", 31] }));
      assert.match(prefix, /USING COVERING INDEX chat_(recent|mine)/, prefix);
      assert.doesNotMatch(prefix, /TEMP B-TREE/, prefix);
      const page = shown(planOf(sql, { ...read, sql: read.visible.page, params: () => ["ws/maple", "", "", 30, 0] }));
      assert.equal((page.match(/USING COVERING INDEX chat_visible \(station=\? AND <expr>=\?\)/g) ?? []).length, read === CHAT_READS.window ? 2 : 1, page);
      assert.doesNotMatch(page, /TEMP B-TREE/, page);
      const tied = shown(planOf(sql, { ...read, sql: read.visible.tied, params: () => ["ws/maple", null, 42, 30] }));
      assert.equal((tied.match(/USING COVERING INDEX chat_visible \(station=\? AND <expr>=\? AND pinned_at=\? AND last_active=\?\)/g) ?? []).length, read === CHAT_READS.window ? 2 : 1, tied);
      assert.doesNotMatch(tied, /TEMP B-TREE/, tied);
      for (const stmt of [read.visible.hits, read.visible.limitedHits]) {
        const args: SqlRow = ['["ws/maple"]', null, 42];
        if (stmt === read.visible.limitedHits) args.push(30);
        const hits = shown(planOf(sql, { ...read, sql: stmt, params: () => args }));
        assert.equal((hits.match(/USING COVERING INDEX chat_visible \(station=\? AND <expr>=\? AND pinned_at=\? AND last_active=\?\)/g) ?? []).length, read === CHAT_READS.window ? 2 : 1, hits);
      }
      const whole = shown(planOf(sql, { ...read, sql: read.visible.whole, params: () => ['["ws/maple"]', 30] }));
      assert.match(whole, /SEARCH c USING COVERING INDEX chat_visible \(station=\?/, whole);
    }
    // Explicit regression assertions: atWork keeps exact (station, archived, state) seek; new project/tag reads all use COVERING INDEX.
    const atWorkPlan = shown(planOf(sql, CHAT_READS.atWork));
    assert.match(atWorkPlan, /station=\? AND archived=\? AND state=\?/, `atWork must seek (station, archived, state): ${atWorkPlan}`);
    for (const key of ["windowMine", "windowWatched", "windowHidden", "countsWatched", "countsHidden", "windowProject", "windowUnclassified", "windowUnread", "windowTag", "windowTagUnread", "countsProject", "countsUnread", "countsTag", "countsTagUnread", "projectSummary", "tagSummary", "groupSummary", "groupLatest", "groupSummaryUnread", "groupSummaryTagUnread"] as const) {
      const p = shown(planOf(sql, CHAT_READS[key]));
      assert.match(p, /USING COVERING INDEX/, `${key} must use COVERING INDEX: ${p}`);
    }
    for (const key of ["groupSummary", "groupLatest", "groupSummaryUnread", "projectSummary"] as const) {
      const p = shown(planOf(sql, CHAT_READS[key]));
      assert.doesNotMatch(p, /USE TEMP B-TREE/, `${key} must avoid TEMP B-TREE: ${p}`);
    }
    // A link's chat, by its id and by its session, of the indexes alone: no row of the table (its title at the end of a
    // row whose JSON goes on in overflow pages) read.
    const agents = shown(planOf(sql, JOB_CHAT_READS.agent));
    assert.match(agents, /SEARCH a USING PRIMARY KEY \(station=\? AND session=\? AND archived=\?\)/, agents);
    assert.match(agents, /SEARCH c USING COVERING INDEX chat_named_id/, agents);
    assert.doesNotMatch(agents, /TEMP B-TREE/, agents);
    for (const [key, read] of [["named", CHAT_READS.named], ["namedMany", CHAT_READS.namedMany], ["jobs", JOB_CHAT_READS.named]] as const) {
      const names = chatNames(read.sql);
      const chat = planOf(sql, read).map(access).filter((a): a is Access => a !== null && names.has(a.of));
      const p = shown(planOf(sql, read));
      assert.equal(chat.length, 2, `${key}: by its id and by its session: ${p}`);
      for (const a of chat) assert.ok(a.covering, `${key} reads rows of the table: ${a.step.detail}`);
      assert.match(p, /COVERING INDEX chat_named_id \(station=\? AND archived=\? AND id=\?\)/, `${key} by its id: ${p}`);
      assert.match(p, /COVERING INDEX chat_session \(station=\? AND session=\?\)/, `${key} by its session: ${p}`);
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("a_plan_that_walks_a_station_or_sorts_a_walk_whole_is_found", () => {
  // (the rules find what they are for: plans of the statements as they were before chat-plans.test.ts)
  const one = { bound: "one", sql: "SELECT station FROM chat WHERE station = ? AND archived = 0 AND session = ? ORDER BY ord LIMIT 1" } as ChatRead<J>;
  assert.equal(faults(one, [{ id: 2, parent: 0, detail: "SEARCH chat USING INDEX chat_ord (station=? AND archived=?)" }, { id: 3, parent: 0, detail: "USE TEMP B-TREE FOR LAST TERM OF ORDER BY" }]).length, 1);
  assert.deepEqual(faults(one, [{ id: 2, parent: 0, detail: "SEARCH chat USING INDEX chat_session (station=? AND session=?)" }, { id: 3, parent: 0, detail: "USE TEMP B-TREE FOR ORDER BY" }]), []);
  const first = { bound: "first", sql: "SELECT c.id FROM json_each(?) AS s JOIN chat AS c ON c.station = s.value ORDER BY c.last_active DESC LIMIT ?" } as ChatRead<J>;
  assert.ok(faults(first, [{ id: 2, parent: 0, detail: "SEARCH c USING COVERING INDEX chat_recent (archived=?)" }, { id: 9, parent: 0, detail: "SCAN s VIRTUAL TABLE INDEX 1:" }, { id: 10, parent: 0, detail: "USE TEMP B-TREE FOR ORDER BY" }]).some((f) => f.startsWith("sorts a walk whole")));
  assert.deepEqual(faults(first, [{ id: 2, parent: 0, detail: "SEARCH c USING COVERING INDEX chat_recent (archived=?)" }, { id: 10, parent: 0, detail: "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY" }]), []);
  assert.equal(faults(first, [{ id: 2, parent: 0, detail: "SEARCH c USING INDEX chat_recent (archived=?)" }, { id: 10, parent: 0, detail: "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY" }]).length, 1);
  // (the archive's, its JSON read by rowid after a walk of an index that is not covering: chat_archive before 2026-11-19)
  const looked = { bound: "first", sql: "SELECT json_extract(c.json, '$.x') FROM (SELECT c.rowid AS r FROM chat AS c WHERE c.archived = 1 ORDER BY coalesce(c.archived_at, 0) DESC LIMIT ?) AS w JOIN chat AS c ON c.rowid = w.r" } as ChatRead<J>;
  assert.equal(faults(looked, [{ id: 2, parent: 0, detail: "CO-ROUTINE w" }, { id: 3, parent: 2, detail: "SEARCH c USING INDEX chat_archive (archived=?)" }, { id: 4, parent: 0, detail: "SCAN w" }, { id: 5, parent: 0, detail: "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)" }]).length, 1);
  assert.deepEqual(faults(looked, [{ id: 2, parent: 0, detail: "CO-ROUTINE w" }, { id: 3, parent: 2, detail: "SEARCH c USING COVERING INDEX chat_archive (archived=? AND archived_mark=?)" }, { id: 4, parent: 0, detail: "SCAN w" }, { id: 5, parent: 0, detail: "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)" }]), []);
  const count = { bound: "count", sql: "SELECT count(*) FROM chat WHERE station = ? AND archived = 0" } as ChatRead<J>;
  assert.equal(faults(count, [{ id: 2, parent: 0, detail: "SEARCH chat USING INDEX chat_ord (station=? AND archived=?)" }]).length, 1);
  assert.deepEqual(faults(count, [{ id: 2, parent: 0, detail: "SEARCH chat USING COVERING INDEX chat_listed (station=? AND archived=?)" }]), []);
});

test("job lookups keep the same winners with fewer SQLite steps on the covering indexes", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const meter = new SqlMeter();
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite3), meter);
  const { data, runner } = await opened(sql);
  try {
    sql.exec(`INSERT INTO chat(station,id,session,archived,ord,title,mine,json) VALUES
      ('ws/a','一','一',0,5,'exact',1,'{}'), ('ws/a','alias','一',0,1,'alias',0,'{}'),
      ('ws/b','一',NULL,0,2,'other',0,'{}'), ('ws/a','old','共用',1,0,'archive',1,'{}'),
      ('ws/a','x','共用',0,4,'later',1,'{}'), ('ws/a','y','共用',0,3,'first',0,'{}'),
      ('ws/a','empty','',0,6,'empty',1,'{}')`);
    const pairs = [["ws/a", "一"], ["ws/b", "一"], ["ws/a", "共用"], ["ws/a", "old"], ["ws/a", ""], ["ws/b", "missing"]] as const;
    const links = data.chatLinkedMany(pairs);
    const jobs = data.chatsOfJobs(pairs);
    for (const [station, id] of pairs) {
      const link = links.get(`${station}\u0001${id}`);
      const job = jobs(station, id);
      assert.deepEqual(job && [job.id, job.title, job.archived], link && [link.id, link.title, link.archived]);
    }
    assert.deepEqual(pairs.map(([st, id]) => jobs(st, id)?.title), ["exact", "other", "first", "archive", "empty", undefined]);
    const read = JOB_CHAT_READS.named;
    const params = read.params({ stations: ["ws/a", "ws/b"], pairs });
    const measure = (stmt: string) => {
      meter.table(true);
      const rows = sql.all(stmt, params);
      const { entries } = meter.table(true);
      assert.equal(entries.length, 1);
      const { steps, sorts, autoindex } = entries[0]!;
      assert.deepEqual([sorts, autoindex], [0, 0]);
      return { rows, steps };
    };
    // The previous seven-column read took its request key from JSON on both branches.
    const before = measure(CHAT_READS.namedMany.sql.replaceAll("c.thread, c.archived_mark", "c.mine") + " AND c.id <> json_extract(k.value, '$[1]')");
    const after = measure(read.sql);
    assert.deepEqual(after.rows, before.rows);
    assert.ok(after.steps > 0 && after.steps < before.steps, `${before.steps} -> ${after.steps}`);
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("visible windows resume a tied boundary in station order even with the prefix reversed", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const meter = new SqlMeter();
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite3), meter);
  const { data, runner } = await opened(sql);
  try {
    const db = data.of("ws/a")!;
    sql.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO chat(station,id,archived,ord,pinned_at,last_active,mine,json)
      SELECT CASE WHEN i=1 THEN 'ws/c' WHEN i=2 OR i BETWEEN 4 AND 7 THEN 'ws/b' ELSE 'ws/a' END,
        printf('%05d',i),0,i%7,NULL,CASE WHEN i=1 THEN 102 WHEN i<=3 THEN 101 ELSE 42 END,
        CASE WHEN i<=7 THEN 1 ELSE i%3 END,'{}' FROM seq`);
    const all = sql.all.bind(sql);
    let prefixes = 0;
    sql.all = (stmt, params) => {
      const rows = all(stmt, params);
      if (stmt !== CHAT_READS.window.visible.prefix && stmt !== CHAT_READS.windowMine.visible.prefix) return rows;
      prefixes++;
      return rows.slice().reverse(); // The outer SELECT promises no order.
    };
    const stations = ["ws/b", "ws/a", "ws/c"];
    for (const pin of ["NULL", "100"]) {
      sql.exec("UPDATE chat SET pinned_at=" + pin);
      for (const mine of [false, true]) for (const limit of [1, 2, 3, 4, 30, 90, 512]) {
        const p = { stations, mine, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit };
        const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
        const expected = db.chatCounted(read, p);
        const counts = new Map(stations.map((station) => [station, { n: Number(db.chatCounted(CHAT_READS.counts, { ...p, station })[0]![0]) }]));
        prefixes = 0;
        meter.table(true);
        const actual = data.chatWindow(read, p, { ...p, unread: false }, counts);
        const { entries } = meter.table(true);
        assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
        assert.equal(prefixes, 1);
        assert.equal(entries.reduce((sum, e) => sum + e.calls, 0), limit === 1 || limit === 3 ? 1 : limit <= 4 ? 2 : 3);
        const steps = entries.reduce((sum, e) => sum + e.steps, 0);
        assert.ok(steps > 0 && steps < limit * 100 + 500, String(steps));
      }
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("visible windows skip stations without the boundary key only after a miss", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const meter = new SqlMeter();
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite3), meter);
  const { data, runner } = await opened(sql);
  try {
    const db = data.of("ws/hot")!;
    sql.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO chat(station,id,archived,ord,last_active,mine,json)
      SELECT CASE WHEN i<200 THEN 'ws/'||i ELSE 'ws/hot' END,printf('%05d',i),0,i%7,
        CASE WHEN i<199 THEN 41 ELSE 42 END,CASE WHEN i<200 THEN 1 ELSE i%3 END,'{}' FROM seq`);
    let hits = 0;
    let limited = false;
    const all = sql.all.bind(sql);
    sql.all = (stmt, params) => {
      const rows = all(stmt, params);
      if (stmt.startsWith("SELECT k.value FROM json_each")) {
        limited = stmt.includes("LIMIT");
        hits += rows.length;
      }
      return rows;
    };
    for (const front of [false, true]) for (const mine of [false, true]) {
      const stations = Array.from({ length: 199 }, (_, i) => "ws/" + (i + 1));
      stations.push("ws/199", "ws/hot");
      if (front) stations.unshift("ws/hot");
      const p = { stations, mine, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit: 90 };
      const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
      const expected = db.chatCounted(read, p);
      meter.table(true);
      const actual = data.chatWindow(read, p, { ...p, unread: false });
      const { entries } = meter.table(true);
      assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
      assert.equal(entries.reduce((sum, e) => sum + e.calls, 0), front ? 2 : 5);
      const steps = entries.reduce((sum, e) => sum + e.steps, 0);
      assert.ok(steps > 0 && steps < 23500, String(steps));
      assert.equal(hits, front ? 0 : 2);
      hits = 0;
    }
    // 89 earlier rows leave one slot. All 199 remaining stations have that boundary key.
    sql.exec("UPDATE chat SET last_active=42 WHERE station!='ws/1'");
    sql.exec("UPDATE chat SET last_active=43,mine=1 WHERE id BETWEEN '00200' AND '00288'");
    const stations = Array.from({ length: 199 }, (_, i) => "ws/" + (i + 1));
    stations.push("ws/hot");
    for (const mine of [false, true]) for (const limit of [90, 287, 288, 289, 512]) {
      const p = { stations, mine, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit };
      const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
      const expected = db.chatCounted(read, p);
      const actual = data.chatWindow(read, p, { ...p, unread: false });
      assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
      assert.equal(hits, Math.min(199, limit - 89));
      assert.equal(limited, 199 > limit - 89, "limit only when fewer slots than stations");
      hits = 0;
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("visible windows read the whole selection only when exact counts fit", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite3), new SqlMeter());
  const { data, runner } = await opened(sql);
  try {
    const db = data.of("ws/a")!;
    sql.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<90)
      INSERT INTO chat(station,id,archived,ord,thread,session,pinned_at,last_active,mine,json)
      SELECT CASE i%2 WHEN 0 THEN 'ws/a' ELSE 'ws/b' END,printf('%05d',i),0,i%3,i,i,
        CASE WHEN i<=44 THEN 100 END,42,1,'{}' FROM seq`);
    const all = sql.all.bind(sql);
    let direct = 0;
    sql.all = (stmt, params) => {
      if (stmt.includes("json_each(?1) k CROSS JOIN chat c INDEXED BY chat_visible")) {
        assert.match(stmt, /LIMIT \?2$/);
        direct++;
      }
      return all(stmt, params);
    };
    for (const mine of [false, true]) for (const order of [["ws/a", "ws/b"], ["ws/b", "ws/a"]]) {
      const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
      const stations = [...order, order[0]!, "ws/empty"];
      for (const limit of [89, 90, 91]) for (const mode of ["both", "missing", "none", "single", "thread", "session"]) {
        const p = { stations: mode === "single" ? ["ws/a", "ws/a", "ws/empty"] : stations,
          mine, hidden: 0 as const, watching: false, projectMode: 0 as const,
          threads: mode === "thread" ? ["ws/a\u00012"] : [], sessions: mode === "session" ? ["ws/b\u00013"] : [], limit };
        const expected = db.chatCounted(read, p);
        const counts = new Map(p.stations.map((station) => [station, { n: Number(db.chatCounted(CHAT_READS.counts, { ...p, station })[0]![0]) }]));
        if (mode === "missing") counts.delete("ws/b");
        direct = 0;
        const actual = data.chatWindow(read, p, { ...p, unread: false }, mode === "none" ? undefined : counts);
        assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
        assert.equal(direct, Number(mode === "both" && limit >= 90), "read all only with complete counts");
      }
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("chat_counts seeks the selected stations, then only overlay rowids and the latest project rows", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { runner } = await opened(sql);
  try {
    for (const read of Object.values(CHAT_READS) as ChatRead<J>[]) {
      if (!read.counted) continue;
      for (const request of [ASKED, { ...ASKED, threads: [], sessions: [] }]) {
        const [q, params] = read.counted(request, ASKED.stations);
        const plan = sql.all("EXPLAIN QUERY PLAN " + q, params.slice(0, 7)).map((r) => r[3]).join("\n");
        assert.match(plan, /SEARCH (b|chat_counts) USING PRIMARY KEY \(station=\?\)/);
        assert.doesNotMatch(plan, /USE TEMP B-TREE/);
        if (params.length > 7) {
          const points = sql.all("EXPLAIN QUERY PLAN " + overlayRows, params).map((r) => r[3]).join("\n");
          assert.match(points, /SEARCH c USING (?:COVERING )?INDEX chat_thread \(station=\? AND thread=\?/);
          assert.match(points, /SEARCH c USING (?:COVERING )?INDEX chat_session \(station=\? AND session=\?/);
          assert.doesNotMatch(points, /SCAN c\b|USE TEMP B-TREE/);
          const latest = sql.all("EXPLAIN QUERY PLAN " + overlayLatest, params.slice(0, 7)).map((r) => r[3]).join("\n");
          assert.match(latest, /SEARCH l USING COVERING INDEX chat_group/);
          assert.doesNotMatch(latest, /USE TEMP B-TREE/);
        }
        if (q.includes("SELECT l.last_active")) {
          assert.match(plan, /SCAN b\nCORRELATED SCALAR SUBQUERY \d+\nSEARCH l USING COVERING INDEX chat_group \(station=\? AND archived=\? AND project=\?\)/);
        }
      }
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("deferred chat index upgrade keeps old indexes on populated DB until atomic swap and prevents chat_ord fallback", () => {
  const derive = () => ({ state: null, watched: false, waiting: false });
  const seed = (populate: boolean) => {
    const sql = new NodeSql(new DatabaseSync(":memory:"), true);
    migrate(sql);
    ensureChatColumns(sql, derive);
    if (populate) {
      sql.run(
        "INSERT INTO chat (station, id, archived, ord, thread, session, last_active, json) VALUES ('ws/maple', 'k-maple-1', 0, 1, 7, 'k-maple-1', 100, '{\"title\":\"t\"}')",
      );
      ensureChatColumns(sql, derive);
    }
    sql.exec(`
      DROP INDEX IF EXISTS chat_session;
      DROP INDEX IF EXISTS chat_session_order;
      DROP INDEX IF EXISTS chat_listed;
      DROP INDEX IF EXISTS chat_group;
      DROP INDEX IF EXISTS chat_thread;
      DROP INDEX IF EXISTS chat_recent;
      DROP INDEX IF EXISTS chat_marks;
      DROP INDEX IF EXISTS chat_marked;
      CREATE INDEX chat_session ON chat (station, session, archived, id, title, thread, mine, archived_mark);
      CREATE INDEX chat_session_order ON chat (station, session, archived, ord, id);
      CREATE INDEX chat_listed ON chat (station, archived, state);
      CREATE INDEX chat_group ON chat (station, archived, project, last_active DESC) WHERE archived = 0 AND coalesce(led, 0) = 0;
      CREATE INDEX chat_thread ON chat (station, thread) WHERE thread IS NOT NULL;
      CREATE INDEX chat_recent ON chat (archived, last_active DESC, station, ord, id);
      CREATE INDEX chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
      CREATE INDEX chat_marked ON chat (station) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
    `);
    return sql;
  };

  const sql = seed(true);
  try {
    const later: string[] = [];
    ensureChatColumns(sql, derive, undefined, later);
    const unbuilt = new Set(later);
    for (const name of ["chat_recent", "chat_group", "chat_listed", "chat_marks", "chat_session", "chat_thread"]) {
      assert.ok(unbuilt.has(name), `expected ${name} in later`);
    }
    const existing = new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
    for (const keep of ["chat_session", "chat_session_order", "chat_listed", "chat_group", "chat_thread", "chat_recent", "chat_marks", "chat_marked"]) {
      assert.ok(existing.has(keep), `${keep} must stay on disk before idle maintenance`);
    }

    // Both namedMany and named must hit chat_session (never chat_ord or SCAN chat) during the deferred window.
    for (const [label, read] of [["namedMany", CHAT_READS.namedMany], ["named", CHAT_READS.named]] as const) {
      const q = asBuilt(read.sql, unbuilt);
      const plan = sql.all("EXPLAIN QUERY PLAN " + q, read.params(ASKED as J)).map((r) => String(r[3])).join("\n");
      assert.match(plan, /SEARCH (?:c|chat) USING (?:COVERING )?INDEX chat_session/, `${label}: must use chat_session during deferred window\n${plan}`);
      assert.doesNotMatch(plan, /chat_ord|SCAN (?:c|chat)\b/, `${label}: must never scan chat_ord or chat\n${plan}`);
    }

    // Rollback inside a swap transaction wrapping real ensureChatLater leaves old chat_session + chat_session_order intact.
    sql.exec("BEGIN IMMEDIATE");
    try {
      ensureChatLater(sql, "chat_session");
      throw new Error("simulated step failure");
    } catch {
      sql.exec("ROLLBACK");
    }
    const afterRollback = new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
    assert.ok(afterRollback.has("chat_session"), "rollback keeps legacy chat_session intact");
    assert.ok(afterRollback.has("chat_session_order"), "rollback keeps legacy chat_session_order intact");
    assert.doesNotMatch(
      String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_session'")[0]?.[0] ?? ""),
      /\(station,\s*session,\s*archived,\s*ord,\s*id/,
      "rolled-back chat_session stays at legacy definition",
    );

    // Atomic swap via ensureChatLater upgrades chat_session and retires chat_session_order + chat_marked.
    for (const name of later) ensureChatLater(sql, name);
    const after = new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
    assert.ok(!after.has("chat_session_order"));
    assert.ok(!after.has("chat_marked"));
    const sessionDdl = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_session'")[0]?.[0] ?? "");
    assert.match(sessionDdl, /\(station,\s*session,\s*archived,\s*ord,\s*id/);

    // Second cold open has empty later.
    const later2: string[] = [];
    ensureChatColumns(sql, derive, undefined, later2);
    assert.deepEqual(later2, []);
  } finally {
    sql.close();
  }

  // Empty table cold open upgrades immediately with empty later.
  const emptySql = seed(false);
  try {
    const laterEmpty: string[] = [];
    ensureChatColumns(emptySql, derive, undefined, laterEmpty);
    assert.deepEqual(laterEmpty, []);
    const names = new Set(emptySql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
    assert.ok(!names.has("chat_marked"));
    assert.match(String(emptySql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_session'")[0]?.[0] ?? ""), /\(station,\s*session,\s*archived,\s*ord,\s*id/);
  } finally {
    emptySql.close();
  }
});
