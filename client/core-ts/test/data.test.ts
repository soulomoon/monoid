// The core's data: a SQLite database per signed-in account (db/account.ts, db/schema.ts), reached
// through Data (data.ts). What it promises: real tables, written row by row and only where something changed, by one
// writer committing a burst at once and saying what it changed; lists loaded only when read, kept current from then
// on; versions and migrations; what a newer core wrote only read; no room left said, and what was done here kept; what
// the device kept before brought over once (the former records, the Rust core's chunks).
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { Data, HEARD_FLUSH_MS, TRANSCRIPT_FLUSH_MS, dbName, type RowChange } from "../src/data.ts";
import { CHUNK, importFormer } from "../src/db/import.ts";
import { placesFor, sameTurns } from "../src/db/account.ts";
import { outboxAsideKey } from "../src/db/docs.ts";
import { MIGRATIONS, VERSION, trimRoomStep } from "../src/db/schema.ts";
import { type Sql, type SqlRow, type SqlValue, SqlError } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import type { Topic } from "../src/protocol.ts";
import { observe } from "../src/reactive.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { run } from "./run.ts";
import { work, workSince } from "../src/work.ts";
import { VACUUM_FREE_OF } from "../src/db/schema.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const rows = (station: string): Topic => ({ topic: "chatRows", station });
const threads = (station: string): Topic => ({ topic: "threads", station });
const sessions = (station: string): Topic => ({ topic: "sessions", station });
const overview = (station: string): Topic => ({ topic: "overview", station });

/// A database that counts what is asked of it (and can be made to fail).
class Counted implements Sql {
  readonly inner: NodeSql;
  statements: string[] = [];
  reads: string[] = [];
  /// What fails, by the start of its SQL (a full disk).
  failing: ((sql: string) => SqlError | null) | null = null;
  constructor(inner: NodeSql) {
    this.inner = inner;
  }
  #fail(sql: string): void {
    const e = this.failing?.(sql);
    if (e) throw e;
  }
  exec(sql: string): void {
    this.statements.push(sql);
    this.#fail(sql);
    this.inner.exec(sql);
  }
  run(sql: string, params?: readonly SqlValue[]): number {
    this.statements.push(sql);
    this.#fail(sql);
    return this.inner.run(sql, params);
  }
  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    this.reads.push(sql);
    return this.inner.all(sql, params);
  }
  close(): void {}
  writes(): string[] {
    return this.statements.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s));
  }
  commits(): number {
    return this.statements.filter((s) => s === "COMMIT").length;
  }
}

/// A host whose accounts' databases are counted; owners as given (account → its workspaces).
function fresh(owners: Record<string, string[]> = { s1: ["w", "w1", "w2"] }) {
  const host = new FakeHost();
  const counted = new Map<string, Counted>();
  host.openDbHook = (name) => {
    let c = counted.get(name);
    if (!c) {
      const sql = new NodeSql(new DatabaseSync(":memory:"), true);
      host.sqls.set(name, sql);
      c = new Counted(sql);
      counted.set(name, c);
    }
    return c;
  };
  const runner = new Runner(host.time.clock);
  const owner = (ws: string) => Object.entries(owners).find(([, list]) => list.includes(ws))?.[0] ?? null;
  const data = new Data(host, runner, { owner });
  const told: Topic[] = [];
  data.onChange((t) => told.push(t));
  // Opened: every topic may have changed ("*"); what a test hears is what comes after.
  const open = async (subs = Object.keys(owners)) => {
    await run(data.open(subs));
    told.length = 0;
  };
  const db = (sub = "s1") => counted.get(dbName(sub))!;
  const again = async () => {
    const d = new Data(host, runner, { owner });
    await run(d.open(Object.keys(owners)));
    return d;
  };
  return { host, runner, data, told, open, db, again, counted, owner };
}

test("each_account_has_its_own_database_made_at_the_current_version", async () => {
  const { host, data, open, db, runner } = fresh({ s1: ["w1"], s2: ["w2"] });
  await open();
  assert.deepEqual([...host.sqls.keys()].sort(), [dbName("s1"), dbName("s2")]);
  assert.equal(db("s1").all("PRAGMA user_version")[0][0], VERSION);
  // A station's is kept by the account that reaches its workspace, and only there.
  data.set(rows("w1/a"), [{ id: "x" }]);
  data.set(rows("w2/b"), [{ id: "y" }]);
  data.set(rows("w3/c"), [{ id: "z" }]);
  await run(data.written);
  assert.deepEqual(db("s1").all("SELECT station, id FROM chat"), [["w1/a", "x"]]);
  assert.deepEqual(db("s2").all("SELECT station, id FROM chat"), [["w2/b", "y"]]);
  assert.equal(data.get(rows("w3/c")), undefined, "a workspace no account reaches keeps nothing");
  // Signing out removes the account's database.
  await run(data.accounts(["s1"]));
  assert.deepEqual([...host.sqls.keys()], [dbName("s1")]);
  assert.equal(data.get(rows("w2/b")), undefined);
  assert.deepEqual(data.get(rows("w1/a")), [{ id: "x" }]);
  runner.shutdown();
});

test("dbs_are_named_by_their_account_whatever_it_holds", () => {
  assert.equal(dbName("google-oauth2|123"), "account-google-oauth2_7c123");
  assert.equal(dbName("a/b.c"), "account-a_2fb_2ec");
});

test("a_database_a_newer_core_wrote_is_only_read_and_says_so", async () => {
  const { host, runner } = fresh();
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  sql.exec("PRAGMA user_version = 99; CREATE TABLE workspace (id TEXT PRIMARY KEY, json TEXT NOT NULL, confirmed INTEGER); INSERT INTO workspace VALUES ('w', '{\"id\":\"w\",\"name\":\"新\"}', 1);");
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  let noted = 0;
  data.onNote = () => noted++;
  await run(data.open(["s1"]));
  assert.deepEqual(data.get({ topic: "workspace", workspace: "w" }), { id: "w", name: "新" });
  assert.deepEqual([...data.notes.values()], [{ kind: "newer", detail: null }]);
  assert.equal(noted, 1);
  data.set({ topic: "workspace", workspace: "w" }, { id: "w", name: "旧" });
  await run(data.written);
  assert.deepEqual(data.get({ topic: "workspace", workspace: "w" }), { id: "w", name: "新" }, "nothing is written");
  assert.equal(sql.all("PRAGMA user_version")[0][0], 99);
  runner.shutdown();
});

test("a_database_another_process_holds_is_one_in_memory_this_run_and_says_so", async () => {
  const { host, runner } = fresh();
  host.openDbHook = () => new SqlError("database is locked", "busy");
  host.memoryDb = () => new NodeSql(new DatabaseSync(":memory:"));
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  assert.deepEqual([...data.notes.values()].map((n) => n.kind), ["busy"]);
  data.set(rows("w/a"), [{ id: "x" }]);
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x" }], "it works this run");
  runner.shutdown();
});

/// A host whose databases can be damaged: every statement on one marked damaged, but those `readable` lets through,
/// fails as SQLite's SQLITE_CORRUPT does.
function damageable() {
  const host = new FakeHost();
  const damaged = new Map<NodeSql, (sql: string) => boolean>();
  host.openDbHook = (name) => {
    let inner = host.sqls.get(name);
    if (!inner) {
      inner = new NodeSql(new DatabaseSync(":memory:"), true);
      host.sqls.set(name, inner);
    }
    const sql = inner;
    const check = (q: string) => {
      const readable = damaged.get(sql);
      if (readable && !readable(q)) throw new SqlError("SQLITE_CORRUPT: sqlite3 result code 11: database disk image is malformed", "corrupt");
    };
    return {
      exec: (q) => (check(q), sql.exec(q)),
      run: (q, p) => (check(q), sql.run(q, p)),
      all: (q, p) => (check(q), sql.all(q, p)),
      close: () => {},
    } satisfies Sql;
  };
  const runner = new Runner(host.time.clock);
  const damage = (sub: string, readable: (sql: string) => boolean) => damaged.set(host.sqls.get(dbName(sub))!, readable);
  return { host, runner, damage };
}

test("a_database_damaged_as_it_is_opened_is_made_again_with_what_was_done_here", async () => {
  const { host, runner, damage } = damageable();
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.set(rows("w/a"), [{ id: "x" }]);
  data.putLocal("outbox", "w/a", "7", [{ id: "out-1", text: "你好" }]);
  data.putLocal("pending", "w/a", "k1", { text: "新对话" });
  await run(data.written);
  // Only the outbox still reads.
  damage("s1", (q) => /^SELECT .* FROM outbox$/.test(q));
  const before = host.sqls.get(dbName("s1"));
  const next = new Data(host, runner, { owner: () => "s1" });
  await run(next.open(["s1"]));
  assert.notEqual(host.sqls.get(dbName("s1")), before, "a new file");
  assert.deepEqual([...next.notes.values()], [], "nothing to say: it works");
  assert.deepEqual(next.locals("outbox").map(([s, k, v]) => [s, k, (v as J)[0].text]), [["w/a", "7", "你好"]], "what was done here, as far as it read");
  assert.deepEqual(next.locals("pending"), [], "what did not read is lost with the file");
  assert.equal(next.get(rows("w/a")), undefined, "what the station sent comes again from it");
  assert.deepEqual(host.reported.map((e) => e.name), ["LocalDbMadeAgain"]);
  assert.match(host.reported[0]!.message, /malformed.*1 rows/);
  // Made again, it is no import's: what the device kept before was brought into the damaged one.
  assert.deepEqual(host.rows(dbName("s1"), "SELECT value FROM meta WHERE key = 'imported'"), [["made again"]]);
  next.putLocal("outbox", "w/a", "8", [{ id: "out-2", text: "再见" }]);
  await run(next.written);
  assert.equal(next.locals("outbox").length, 2, "and it is written");
  runner.shutdown();
});

test("a_database_found_damaged_as_the_core_runs_is_marked_and_made_again_as_it_next_opens", async () => {
  const { host, runner, damage } = damageable();
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.set(rows("w/a"), [{ id: "x" }]);
  data.putLocal("outbox", "w/a", "7", [{ id: "out-1", text: "你好" }]);
  await run(data.written);
  data.release(rows("w/a"));
  // A page of the chats is damaged: its read fails (the core ends on it), and the database is marked first.
  damage("s1", (q) => !/FROM chat\b/.test(q));
  assert.throws(() => data.get(rows("w/a")), /malformed/);
  await data.damageKept();
  assert.ok(host.storage.has(`db-damaged/${dbName("s1")}`));
  assert.equal(host.reported.length, 0, "nothing to report yet: it is made again as it next opens");
  // The core that follows.
  const next = new Data(host, runner, { owner: () => "s1" });
  await run(next.open(["s1"]));
  assert.deepEqual(next.locals("outbox").map(([, k]) => k), ["7"]);
  assert.equal(next.get(rows("w/a")), undefined);
  assert.ok(!host.storage.has(`db-damaged/${dbName("s1")}`), "the mark goes with it");
  assert.deepEqual(host.reported.map((e) => e.name), ["LocalDbMadeAgain"]);
  // Opened again: nothing more is made again.
  const third = new Data(host, runner, { owner: () => "s1" });
  await run(third.open(["s1"]));
  assert.deepEqual(third.locals("outbox").map(([, k]) => k), ["7"]);
  assert.equal(host.reported.length, 1);
  runner.shutdown();
});

test("a_database_that_cannot_be_opened_is_reported", async () => {
  const { host, runner } = fresh();
  host.openDbHook = () => new SqlError("unable to open database file", "other");
  host.memoryDb = () => new NodeSql(new DatabaseSync(":memory:"));
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  assert.deepEqual([...data.notes.values()].map((n) => n.kind), ["failed"]);
  assert.deepEqual(host.reported.map((e) => [e.name, e.message]), [["LocalDbFailed", "unable to open database file"]]);
  data.set(rows("w/a"), [{ id: "x" }]);
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x" }], "in memory this run");
  runner.shutdown();
});

test("a_burst_of_writes_is_one_transaction_and_tells_once_it_is_committed", async () => {
  const { data, told, open, db, runner } = fresh();
  await open();
  const before = db().commits();
  data.set(rows("w/a"), [{ id: "x", n: 1 }]);
  data.set(overview("w/a"), { connects: [] });
  data.putChat("w/a", { id: "y", n: 1 });
  // Read at once, before it is committed.
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x", n: 1 }, { id: "y", n: 1 }]);
  assert.equal(told.length, 0, "told once committed");
  await flush();
  assert.equal(db().commits() - before, 1, "one transaction");
  assert.deepEqual(told.map((t) => t.topic).sort(), ["chatRows", "overview"]);
  runner.shutdown();
});

test("a_list_read_again_writes_only_the_rows_that_changed", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  const list = Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, title: `第 ${i} 个`, lastActiveAt: 1000 - i }));
  data.set(rows("w/a"), list);
  await run(data.written);
  let writes = db().writes().length;
  // The same again: nothing written but when it was confirmed.
  data.set(rows("w/a"), list.map((r) => ({ ...r })));
  await run(data.written);
  assert.deepEqual(db().writes().slice(writes).map((s) => s.split(" ").slice(0, 3).join(" ")), ["INSERT INTO list"]);
  writes = db().writes().length;
  // A new chat on top and one changed: those two rows, and nothing else, though every row moved down.
  data.set(rows("w/a"), [{ id: "new", title: "新", lastActiveAt: 2000 }, ...list.map((r, i) => (i === 7 ? { ...r, title: "改了" } : r))]);
  await run(data.written);
  assert.equal(db().writes().slice(writes).filter((s) => /^INSERT (OR REPLACE )?INTO chat \(/.test(s)).length, 2);
  assert.deepEqual(
    (data.get(rows("w/a")) as J[]).slice(0, 3).map((r: J) => r.id),
    ["new", "c0", "c1"],
    "in the order the station gave",
  );
  // Gone from the list: deleted.
  data.set(rows("w/a"), [{ id: "new", title: "新", lastActiveAt: 2000 }]);
  await run(data.written);
  assert.deepEqual(db().all("SELECT id FROM chat"), [["new"]]);
  // Read and empty is known; never read is not.
  data.set(rows("w/a"), []);
  assert.deepEqual(data.get(rows("w/a")), []);
  assert.equal(data.get(rows("w/b")), undefined);
  runner.shutdown();
});

test("places_keep_the_rows_already_in_order_where_they_are", () => {
  assert.deepEqual(placesFor([null, null, null]), [0, 1, 2]);
  assert.deepEqual(placesFor([null, 0, 1, 2]), [-1, 0, 1, 2]);
  assert.deepEqual(placesFor([0, 2, 1]), [0, 0.5, 1], "the one moved goes between its neighbours");
  const moved = placesFor([0, 3, 1, 2]);
  assert.ok(moved[0] < moved[1] && moved[1] < moved[2] && moved[2] < moved[3]);
  assert.deepEqual([moved[0], moved[2], moved[3]], [0, 1, 2], "the run kept in order stays");
});

test("a_list_is_loaded_when_read_and_kept_current_by_the_writer", async () => {
  const { data, open, runner } = fresh();
  await open();
  data.set(rows("w/a"), [{ id: "x", n: 1 }, { id: "y", n: 1 }]);
  await run(data.written);
  data.release(rows("w/a"));
  assert.equal(data.loaded(rows("w/a")), false, "not loaded until read");
  const first = data.shared(rows("w/a")) as J[];
  assert.equal(data.loaded(rows("w/a")), true);
  assert.ok(Object.isFrozen(first[0]));
  data.putChat("w/a", { id: "y", n: 2 });
  const next = data.shared(rows("w/a")) as J[];
  assert.equal(next[0], first[0], "a row that did not change is the same object");
  assert.notEqual(next[1], first[1]);
  assert.deepEqual(next[1], { id: "y", n: 2 });
  data.release(rows("w/a"));
  assert.equal(data.loaded(rows("w/a")), false);
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x", n: 1 }, { id: "y", n: 2 }]);
  runner.shutdown();
});

test("what_it_holds_is_there_after_a_restart", async () => {
  const { data, open, again, runner } = fresh();
  await open();
  data.set(rows("w/s"), [{ id: "b", title: "二" }, { id: "a", title: "一" }]);
  data.set(overview("w/s"), { connects: [] });
  await run(data.written);
  const later = await again();
  // The order the station gave is kept.
  assert.deepEqual(later.get(rows("w/s")), [{ id: "b", title: "二" }, { id: "a", title: "一" }]);
  assert.deepEqual(later.get(overview("w/s")), { connects: [] });
  runner.shutdown();
});

test("a_read_position_is_updated_in_place_and_the_rows_follow", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  data.set(threads("w/a"), [{ id: 7, last: 10, read: 4, unread: 6, sessions: [{ session: "k1" }], lastMessage: { createdAt: 5 } }]);
  data.set(rows("w/a"), [{ id: "k1", session: "k1", thread: 7, unread: true, mine: true, last: { seq: 10 } }]);
  data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 0 }, turns: [], jobs: [], threads: [] });
  await run(data.written);
  const writes = db().writes().length;
  assert.equal(data.setRead("w/a", 7, 8), true, "something is still unread: the count is read again");
  await run(data.written);
  assert.deepEqual(db().writes().slice(writes).map((s) => s.split(" ").slice(0, 2).join(" ")), ["UPDATE thread"], "the thread's columns only");
  assert.equal((data.get(threads("w/a")) as J)[0].read, 8);
  assert.equal(data.setRead("w/a", 7, 10), false);
  const thread = (data.get(threads("w/a")) as J)[0];
  assert.deepEqual([thread.read, thread.unread], [10, 0]);
  assert.equal((data.get(rows("w/a")) as J)[0].unread, false);
  // The session's detail shows its threads as they are now.
  assert.equal((data.get({ topic: "session", station: "w/a", key: "k1" }) as J).threads[0].read, 10);
  runner.shutdown();
});

test("a_sessions_detail_holds_its_threads_as_their_rows_are", async () => {
  const { data, open, runner } = fresh();
  await open();
  data.set(sessions("w/a"), [{ key: "k1", turns: 1 }]);
  data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 1 }, turns: [{ kind: "chat" }], jobs: [], threads: [{ id: 9, sessions: [{ session: "k1" }], title: "旧" }] });
  data.putThread("w/a", { id: 9, sessions: [{ session: "k1" }], title: "新" });
  const detail = data.get({ topic: "session", station: "w/a", key: "k1" }) as J;
  assert.equal(detail.threads[0].title, "新");
  assert.equal(detail.session.key, "k1");
  // A session gone takes its threads that had no one else with it.
  data.dropSession("w/a", "k1");
  assert.equal(data.get({ topic: "session", station: "w/a", key: "k1" }), undefined);
  assert.equal(data.thread("w/a", 9), undefined);
  assert.deepEqual(data.get(sessions("w/a")), []);
  runner.shutdown();
});

test("a_session_event_says_whether_its_detail_is_to_be_read_again", async () => {
  const { data, open, runner } = fresh();
  await open();
  data.set(sessions("w/a"), [{ key: "k1", turns: 0, lastTurn: null }]);
  assert.equal(data.putSummary("w/a", { key: "k1", turns: 0, lastTurn: null }), true, "no detail held");
  data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 0, lastTurn: null }, turns: [], jobs: [], threads: [] });
  assert.equal(data.putSummary("w/a", { key: "k1", turns: 0, lastTurn: null, title: "x" }), false);
  assert.equal(data.putSummary("w/a", { key: "k1", turns: 1, lastTurn: { kind: "chat" } }), true);
  // New ones come first; archived ones leave the list.
  data.putSummary("w/a", { key: "k2", turns: 0 });
  assert.deepEqual((data.get(sessions("w/a")) as J[]).map((s) => s.key), ["k2", "k1"]);
  data.putSummary("w/a", { key: "k1", turns: 1, archivedAt: 5 });
  assert.deepEqual((data.get(sessions("w/a")) as J[]).map((s) => s.key), ["k2"]);
  assert.equal((data.get({ topic: "session", station: "w/a", key: "k1" }) as J).session.archivedAt, 5);
  runner.shutdown();
});

test("refreshing_sessions_does_not_read_unlisted_sessions_or_their_details", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  class SessionsRead extends Counted {
    rows: SqlRow[] | null = null;
    override all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
      const rows = super.all(sql, params);
      if (sql.startsWith("SELECT key, ord, summary, listed")) this.rows = rows;
      return rows;
    }
  }
  const sql = new SessionsRead(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.set(sessions("w/a"), [{ key: "live", turns: 0 }]);
  data.set({ topic: "session", station: "w/a", key: "live" }, { turns: [], jobs: [], note: "history".repeat(500) });
  await run(data.written);
  const detail = JSON.stringify({ turns: [], jobs: [], note: "history".repeat(500) });
  sql.exec("BEGIN");
  for (let i = 0; i < 1000; i++) {
    sql.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES (?, ?, 0, 0, ?, ?)", ["w/a", `old${i}`, JSON.stringify({ key: `old${i}` }), detail]);
  }
  sql.exec("COMMIT");
  data.set(sessions("w/a"), [{ key: "live", turns: 0 }, { key: "old17", turns: 0 }]);
  assert.equal(sql.rows?.length, 1, "only the already listed sessions need comparing");
  assert.ok(sql.rows?.every((row) => row.every((value) => typeof value !== "string" || value.length < 1000)), "the details are not read to compare the list");
  await run(data.written);
  assert.equal((data.get({ topic: "session", station: "w/a", key: "old17" }) as J).note, "history".repeat(500), "a previously unlisted session keeps its detail when listed again");
  assert.equal(sql.all("SELECT count(*) FROM session WHERE station = ? AND listed = 0", ["w/a"])[0]?.[0], 999, "unrelated unlisted sessions remain held");
  runner.shutdown();
});

test("finding_sessions_to_refresh_does_not_read_earlier_turns", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  class Observed extends Counted {
    observing = false;
    values: SqlRow[] = [];
    override all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
      const rows = super.all(sql, params);
      if (this.observing) this.values.push(...rows);
      return rows;
    }
  }
  const sql = new Observed(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  const last = { kind: "chat", outcome: "done", startedAt: 7, endedAt: 8 };
  const marker = "the old turn that should stay on disk ".repeat(1000);
  data.set(sessions("w/a"), [
    { key: "current", turns: 2, lastTurn: last },
    { key: "changed", turns: 2, lastTurn: last },
    { key: "missing", turns: 0, lastTurn: null },
    { key: "empty", turns: 0, lastTurn: null },
  ]);
  data.set({ topic: "session", station: "w/a", key: "current" }, { turns: [{ kind: "old", detail: marker }, last], threads: [] });
  data.set({ topic: "session", station: "w/a", key: "changed" }, { turns: [last], threads: [] });
  data.set({ topic: "session", station: "w/a", key: "empty" }, { turns: "not a list", threads: [] });
  await run(data.written);
  sql.observing = true;
  const need = data.sessionsToRead("w/a");
  sql.observing = false;
  assert.deepEqual(need, [["current", false], ["changed", true], ["missing", true], ["empty", false]]);
  assert.ok(sql.values.every((row) => row.every((value) => typeof value !== "string" || !value.includes(marker))), "earlier turns are not read to decide which sessions need refreshing");
  runner.shutdown();
});

test("the_sessions_to_refresh_match_their_held_turns_including_unusual_values", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  const sql = db();
  const variants: unknown[] = [[], null, "not a list", [null], [true], ["text"], [{ kind: "chat" }], [{ kind: "chat", outcome: "done" }, { kind: "end", detail: { a: 1 } }]];
  const last: unknown[] = [null, { kind: "chat" }, { kind: "end", detail: { a: 1 } }, "text"];
  const expected: [string, boolean][] = [];
  let n = 0;
  for (const turns of variants) {
    for (const end of last) {
      const key = `s${n++}`;
      const summary = { key, turns: Array.isArray(turns) ? turns.length : 0, lastTurn: end };
      sql.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES (?, ?, 1, ?, ?, ?)", ["w/a", key, n, JSON.stringify(summary), JSON.stringify({ turns })]);
      expected.push([key, !sameTurns(turns, summary)]);
    }
  }
  assert.deepEqual(data.sessionsToRead("w/a"), expected);
  assert.deepEqual(data.sessionsToRead("w/a", ["s2", "s17", "s31"]), [expected[2], expected[17], expected[31]]);
  runner.shutdown();
});

// Asked for some keys, each is sought by the primary key, never by walking `session_listed` (every listed session of
// the station in `ord`), which the planner chose without `ANALYZE`'s statistics; sessions alike in `ord` keep the whole
// list's order.
test("the_sessions_to_read_asked_by_key_are_sought_by_key_in_the_lists_order", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  class Asked extends Counted {
    asked: [string, readonly SqlValue[]][] = [];
    override all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
      this.asked.push([sql, params ?? []]);
      return super.all(sql, params);
    }
  }
  const sql = new Asked(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  const last = { kind: "chat", outcome: "done", startedAt: 7, endedAt: 8 };
  for (let i = 0; i < 400; i++) {
    const key = `k${String((i * 37) % 400).padStart(3, "0")}`;
    sql.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES (?, ?, 1, ?, ?, ?)", ["w/a", key, Math.floor(i / 4), JSON.stringify({ turns: 1, lastTurn: last }), i % 3 === 0 ? null : JSON.stringify({ turns: [last] })]);
  }
  sql.run("INSERT INTO session (station, key, listed, ord) VALUES ('w/b', 'k001', 1, 0), ('w/a', 'gone', 0, 0)");
  const keys = ["k399", "k000", "k037", "k074", "k111", "k148", "k001", "gone", "nothing"];
  const whole = data.sessionsToRead("w/a");
  const want = whole.filter(([k]) => keys.includes(k));
  assert.equal(want.length, 7);
  for (const stats of [false, true]) {
    if (stats) sql.exec("ANALYZE");
    sql.asked = [];
    assert.deepEqual(data.sessionsToRead("w/a", keys), want, `ANALYZE ${stats}`);
    const [q, params] = sql.asked.find(([s]) => s.includes("FROM session s"))!;
    const plan = sql.all(`EXPLAIN QUERY PLAN ${q}`, params).map((r) => String(r[3]));
    assert.ok(plan.some((d) => /^SEARCH s USING (INDEX sqlite_autoindex_session_1|PRIMARY KEY) \(station=\? AND key=\?\)$/.test(d)), plan.join(" | "));
    assert.ok(plan.every((d) => !d.includes("session_listed")), plan.join(" | "));
    assert.deepEqual(data.sessionsToRead("w/a"), whole, `the whole list, ANALYZE ${stats}`);
  }
  runner.shutdown();
});

test("a_sessions_detail_says_its_summary_as_the_station_last_said_it_in_its_list_too", async () => {
  const { data, open, again, runner } = fresh();
  await open();
  // Its detail, read before its station said what can be done to its context; its list, read since, says it.
  data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 1 }, turns: [{ kind: "chat" }], jobs: [], threads: [] });
  data.set(sessions("w/a"), [{ key: "k1", turns: 1, contextActions: ["compact", "clear"] }]);
  const actions = (d: Data) => (d.get({ topic: "session", station: "w/a", key: "k1" }) as J).session.contextActions;
  assert.deepEqual(actions(data), ["compact", "clear"]);
  await run(data.written);
  assert.deepEqual(actions(await again()), ["compact", "clear"], "as the device opens again");
  runner.shutdown();
});

test("a_burst_says_each_chat_row_before_and_after", async () => {
  const { data, open, runner } = fresh();
  await open();
  const heard: [string, RowChange[], boolean][] = [];
  data.onChats((station, changes, first) => heard.push([station, changes, first]));
  data.set(rows("w/a"), [{ id: "x", n: 1 }]);
  await flush();
  assert.deepEqual(heard, [["w/a", [{ id: "x", before: undefined, after: { id: "x", n: 1 } }], true]]);
  heard.length = 0;
  data.putChat("w/a", { id: "x", n: 2 });
  data.putChat("w/a", { id: "x", n: 3 });
  data.dropChat("w/a", "nothing");
  await flush();
  assert.deepEqual(heard, [["w/a", [{ id: "x", before: { id: "x", n: 1 }, after: { id: "x", n: 3 } }], false]]);
  runner.shutdown();
});

test("a_rolled_back_chat_row_does_not_announce_a_change", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    data.set(rows("w/a"), [{ id: "x", unread: false }]);
    await run(data.written);
    const heard: [string, RowChange[], boolean][] = [];
    data.onChats((station, changes, first) => heard.push([station, changes, first]));
    let fail = true;
    db().failing = (sql) => {
      if (sql !== "COMMIT" || !fail) return null;
      fail = false;
      return new SqlError("database or disk is full", "full");
    };
    data.putChat("w/a", { id: "x", unread: true });
    await run(data.written);
    assert.deepEqual(data.chat("w/a", "x"), { id: "x", unread: false });
    assert.deepEqual(heard, [], "a rolled-back row cannot create an unread notice");

    data.putChat("w/a", { id: "x", unread: true });
    await run(data.written);
    assert.deepEqual(heard, [["w/a", [{ id: "x", before: { id: "x", unread: false }, after: { id: "x", unread: true } }], false]]);
  } finally { runner.shutdown(); }
});

test("a_rolled_back_first_chat_list_does_not_start_noticing", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const heard: [string, RowChange[], boolean][] = [];
    data.onChats((station, changes, first) => heard.push([station, changes, first]));
    let fail = true;
    db().failing = (sql) => {
      if (sql !== "COMMIT" || !fail) return null;
      fail = false;
      return new SqlError("database or disk is full", "full");
    };
    data.set(rows("w/a"), [{ id: "x", unread: true }]);
    await run(data.written);
    assert.equal(data.listed("w/a", "chats"), false);
    assert.deepEqual(heard, [], "a rolled-back first list cannot initialize notices");

    data.set(rows("w/a"), [{ id: "x", unread: true }]);
    await run(data.written);
    assert.deepEqual(heard, [["w/a", [{ id: "x", before: undefined, after: { id: "x", unread: true } }], true]]);
  } finally { runner.shutdown(); }
});

test("the_rows_that_ask_something_and_the_first_screen_are_found_by_their_columns", async () => {
  const { host, runner } = fresh();
  const data = new Data(host, runner, { owner: () => "s1", derive: { tone: (r) => (r.unread === true && r.mine === true ? "done" : null), asks: (r) => r.decision !== undefined, state: () => null, watched: () => false } });
  await run(data.open(["s1"]));
  data.set(rows("w/a"), [
    { id: "old", lastActiveAt: 1 },
    { id: "pinned", lastActiveAt: 0, pinned: 50 },
    { id: "new", lastActiveAt: 9 },
    { id: "unread", lastActiveAt: 5, unread: true, mine: true },
    { id: "asks", lastActiveAt: 4, decision: { seq: 1 } },
  ]);
  data.set(rows("w/b"), [{ id: "b", lastActiveAt: 7 }]);
  assert.deepEqual(data.chatHead(["w/a", "w/b"], 3).map(([s, r]) => `${s} ${r.id}`), ["w/a pinned", "w/a new", "w/b b"]);
  assert.deepEqual(data.marked(["w/a"]).map(([, r]) => r.id).sort(), ["asks", "unread"]);
  data.setRead("w/a", 0, 0);
  data.putChat("w/a", { id: "unread", lastActiveAt: 5, unread: false, mine: true });
  assert.deepEqual(data.marked(["w/a"]).map(([, r]) => r.id), ["asks"]);
  runner.shutdown();
});

test("rows_kept_by_their_keys_are_not_read_from_the_database_again", async () => {
  // A list asked for again, the first screen read again, read every row's JSON across the bridge to take the row kept
  // by its key (account.ts #byKey): 2.5 ms for 80 rows in Hermes, every one of them kept (2026-11-11).
  const { data, open, again, db, runner } = fresh();
  try {
    await open();
    const chats = (st: string, from: number) => Array.from({ length: 30 }, (_, i) => ({ id: `${st}${i}`, title: `${st} ${i}`, lastActiveAt: from - i, unread: i % 3 === 0 }));
    data.set(rows("w/a"), chats("a", 1000));
    data.set(rows("w/b"), chats("b", 500));
    data.set(sessions("w/a"), Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, lastActiveAt: i })));
    data.set(threads("w/a"), Array.from({ length: 6 }, (_, i) => ({ id: i + 1, last: i, read: 0, unread: i, lastMessage: { createdAt: i }, sessions: [{ session: `k${i}` }] })));
    data.set({ topic: "jobs", station: "w/a" }, Array.from({ length: 6 }, (_, i) => ({ id: `j${i}`, chat: { id: `a${i}` } })));
    await run(data.written);
    const lists = [rows("w/a"), rows("w/b"), sessions("w/a"), threads("w/a"), { topic: "jobs", station: "w/a" }];
    const head = data.chatHead(["w/a", "w/b"], 40);
    const loaded = lists.map((topic) => data.shared(topic) as J[]);
    // Asked again with every row kept: no row's JSON read.
    let from = { ...work };
    const head2 = data.chatHead(["w/a", "w/b"], 40);
    assert.equal(workSince(from).rowJson, 0, "the first screen again");
    assert.deepEqual(head2.map(([s, r]) => `${s} ${r.id}`), head.map(([s, r]) => `${s} ${r.id}`));
    assert.ok(head2.every(([, r], i) => r === head[i][1]), "each the row kept");
    from = { ...work };
    for (const topic of lists) data.release(topic);
    const reloaded = lists.map((topic) => data.shared(topic) as J[]);
    assert.equal(workSince(from).rowJson, 0, "the lists loaded again");
    for (const [i, list] of reloaded.entries()) {
      assert.equal(list.length, loaded[i].length);
      assert.ok(list.every((r, j) => r === loaded[i][j]), `${lists[i].topic}: each the row kept, in order`);
    }
    // Read cold (another core on the same database): the rows as they were, the JSON of those not kept read once.
    const cold = await again();
    const sql = db();
    from = { ...work };
    let reads = sql.reads.length;
    const coldA = cold.shared(rows("w/a")) as J[];
    assert.equal(workSince(from).rowJson, 30, "a list read cold");
    assert.equal(sql.reads.slice(reads).filter((q) => /\bjson\b/.test(q)).length, 1, "by one query");
    assert.deepEqual(coldA, loaded[0]);
    // Its first screen: those of w/a kept, w/b's ten alone read, by their keys.
    from = { ...work };
    reads = sql.reads.length;
    const coldHead = cold.chatHead(["w/a", "w/b"], 40);
    assert.equal(workSince(from).rowJson, 10);
    assert.ok(sql.reads.slice(reads).some((q) => q.includes("json_each")), "by their keys");
    assert.deepEqual(coldHead, head);
    assert.ok(coldHead.slice(0, 30).every(([, r], i) => r === coldA[i]));
    // One row written: the rest kept, it alone as written.
    data.putChat("w/a", { id: "a1", title: "改了", lastActiveAt: 999 });
    await run(data.written);
    from = { ...work };
    const after = data.chatHead(["w/a"], 5);
    assert.equal(workSince(from).rowJson, 0);
    assert.deepEqual(after.map(([, r]) => r.title), ["a 0", "改了", "a 2", "a 3", "a 4"]);
    assert.equal(after[0][1], head[0][1]);
    // A thread's read position, a column of its own, is in its row as kept.
    data.setRead("w/a", 3, 2);
    await run(data.written);
    const threadRows = data.shared(threads("w/a")) as J[];
    assert.deepEqual(threadRows.find((t) => t.id === 3), { id: 3, last: 2, read: 2, unread: 0, lastMessage: { createdAt: 2 }, sessions: [{ session: "k2" }] });
  } finally {
    runner.shutdown();
  }
});

test("a_logs_items_are_written_once_and_read_by_range", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  const logs: string[] = [];
  data.onLogChange((table, station, id) => logs.push(`${table} ${station} ${id}`));
  data.putItems("entry", "w/a", "7", Array.from({ length: 100 }, (_, i) => [i + 1, { n: i + 1 }]));
  await flush();
  assert.deepEqual(logs, ["entry w/a 7"]);
  // Which items were put since a change is said (a reader that has read none reads it all).
  const first = data.logPutSince("entry", "w/a", "7", 0);
  assert.equal(first.put, null);
  const writes = db().writes().length;
  data.putItems("entry", "w/a", "7", [[50, { n: 50 }], [101, { n: 101 }]]);
  await flush();
  assert.equal(db().writes().length - writes, 1, "the one not held");
  const second = data.logPutSince("entry", "w/a", "7", first.rev);
  assert.deepEqual(second.put, [101], "only what was written");
  assert.deepEqual(data.logPutSince("entry", "w/a", "7", second.rev).put, [], "none since");
  assert.deepEqual(data.logSpan("entry", "w/a", "7"), { min: 1, max: 101, count: 101 });
  assert.deepEqual([...data.logRange("entry", "w/a", "7", 99, 200).keys()], [99, 100, 101]);
  assert.equal(data.logCount("entry", "w/a", "7", 1, 10), 10);
  // A transcript written anew from before its end is cut there.
  data.putItems("transcript", "w/a", "k1", [[0, { a: 1 }], [1, { a: 2 }], [2, { a: 3 }]]);
  data.putItems("transcript", "w/a", "k1", [[1, { a: 9 }]], 1);
  assert.deepEqual([...data.logRange("transcript", "w/a", "k1", 0, 10).values()], [{ a: 1 }, { a: 9 }]);
  data.dropThread("w/a", 7);
  assert.equal(data.logSpan("entry", "w/a", "7"), null);
  assert.equal(data.logPutSince("entry", "w/a", "7", second.rev).put, null, "what else changes a log is not known by item");
  runner.shutdown();
});

test("putItems_batches_multi_row_transcript_inserts", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  const before200 = db().writes().length;
  data.putItems("transcript", "w/a", "k-batch", Array.from({ length: 200 }, (_, i) => [i, { i, text: `item-${i}` }]));
  await flush();
  assert.ok(db().writes().length - before200 <= 2, `expected <= 2 writes for 200 rows, got ${db().writes().length - before200}`);
  assert.deepEqual(data.logSpan("transcript", "w/a", "k-batch"), { min: 0, max: 199, count: 200 });
  // Crosses the 200-row batch chunk boundary cleanly.
  const before450 = db().writes().length;
  data.putItems("transcript", "w/a", "k-batch-big", Array.from({ length: 450 }, (_, i) => [i, { i }]));
  await flush();
  assert.ok(db().writes().length - before450 <= 4, `expected <= 4 writes for 450 rows, got ${db().writes().length - before450}`);
  assert.deepEqual(data.logSpan("transcript", "w/a", "k-batch-big"), { min: 0, max: 449, count: 450 });
  assert.deepEqual(data.logRange("transcript", "w/a", "k-batch-big", 448, 449).get(449), { i: 449 });
  runner.shutdown();
});

test("what_is_kept_of_each_chat_is_counted_and_forgotten", async () => {
  const { data, open, runner } = fresh();
  await open();
  data.putThread("w/a", { id: 7, title: "大视频", sessions: [{ session: "k1" }] });
  data.putItems("entry", "w/a", "7", [[1, { text: "x".repeat(100) }], [2, { text: "y" }]]);
  data.putItems("transcript", "w/a", "k1", [[0, { a: "z".repeat(50) }]]);
  data.putItems("entry", "w/a", "8", [[1, { text: "other" }]]);
  data.keepFile("w/a", "k1", "a.png", "thumb", "image/png", "q".repeat(1000));
  await flush();
  await run(data.logsCounted());
  const usage = data.cacheUsage().sort((a, b) => a.thread - b.thread);
  assert.deepEqual(usage.map((u) => [u.thread, u.view?.title ?? null, u.sessions]), [[7, "大视频", ["k1"]], [8, null, []]]);
  assert.ok(usage[0]!.bytes > 1150, "its entries, its session's transcript and what it shows small");
  data.forgetChat("w/a", 7);
  await flush();
  assert.equal(data.logSpan("entry", "w/a", "7"), null);
  assert.equal(data.logSpan("transcript", "w/a", "k1"), null);
  assert.equal(data.keptFile("w/a", "k1", "a.png", "thumb"), null);
  assert.deepEqual(data.cacheUsage().map((u) => u.thread), [8]);
  runner.shutdown();
});

test("what_chats_show_small_is_kept_and_past_its_room_the_least_lately_shown_go", async () => {
  const { data, open, host, runner, again, db } = fresh();
  await open();
  const day = 86_400_000;
  const mib = "q".repeat(1024 * 1024);
  const kept = (name: string) => data.keptFile("w/a", "k1", name, "thumb") !== null;
  assert.equal(kept("0.png"), false);
  // Larger than a thumbnail is: not kept.
  data.keepFile("w/a", "k1", "big.png", "thumb", "image/png", `${mib}q`);
  for (let i = 0; i < 64; i++) {
    host.advance(day);
    data.keepFile("w/a", "k1", `${i}.png`, "thumb", "image/png", mib);
  }
  await flush();
  const writes = db().writes().length;
  assert.deepEqual(data.keptFile("w/a", "k1", "63.png", "thumb"), { type: "image/png", bytes: mib });
  assert.deepEqual([kept("big.png"), kept("63.png")], [false, true]);
  assert.equal(data.keptFile("w/a", "k1", "63.png", "poster"), null, "a thumbnail is not a poster");
  await flush();
  assert.equal(db().writes().length, writes, "shown the day it was kept: nothing written");
  // Shown a day later, 0 is the most lately shown; past 64 MiB, the least lately shown go until 80% of it is kept.
  host.advance(day);
  assert.ok(kept("0.png"));
  data.keepFile("w/a", "k1", "64.png", "thumb", "image/png", mib);
  await run(data.written);
  const left = Array.from({ length: 65 }, (_, i) => i).filter((i) => kept(`${i}.png`));
  assert.deepEqual(left, [0, ...Array.from({ length: 50 }, (_, i) => 15 + i)]);
  // Kept as the app starts anew.
  await run(data.written);
  const later = await again();
  assert.ok(later.keptFile("w/a", "k1", "64.png", "thumb") !== null);
  runner.shutdown();
});

test("what_agents_said_is_kept_read_as_the_app_starts_anew_and_let_go_with_its_chat", async () => {
  const { data, open, runner, again } = fresh();
  await open();
  data.putThread("w/a", { id: 7, title: "长回复", sessions: [{ session: "k1" }] });
  data.putThread("w/a", { id: 8, title: "另一个", sessions: [] });
  data.putItems("entry", "w/a", "8", [[1, { text: "other" }]]);
  const tree = JSON.stringify([["p", [[0, 3]]]]);
  const chat = data.mdStore("w/a", "t:7")!;
  assert.equal(chat.has("1.a"), false);
  assert.equal(chat.get("1.a"), null);
  chat.put("1.a", tree);
  data.mdStore("w/a", "s:k1")!.put("1.b", "[]");
  data.mdStore("w/a", "t:8")!.put("1.c", "[]");
  await flush();
  assert.equal(chat.get("1.a"), tree);
  assert.equal(data.mdStore("w/a", "t:8")!.has("1.a"), true, "by its text, whichever chat asks");
  assert.equal(data.mdStore("w/b", "t:7")!.has("1.a"), false, "a station's own");
  // Counted with the chat it was read for (an agent's, with its first chat): its entries' and its trees' characters.
  await run(data.logsCounted());
  assert.deepEqual(data.cacheUsage().map((u) => [u.thread, u.bytes]).sort((a, b) => a[0]! - b[0]!), [[7, tree.length + 2], [8, '{"text":"other"}'.length + 2]]);
  // Kept as the app starts anew.
  await run(data.written);
  const later = await again();
  assert.equal(later.mdStore("w/a", "t:7")!.get("1.a"), tree);
  // Its chat forgotten: what was read for it and its agent goes with it, the other chat's stays.
  later.forgetChat("w/a", 7);
  await flush();
  assert.deepEqual(["1.a", "1.b", "1.c"].map((k) => later.mdStore("w/a", "t:8")!.has(k)), [false, false, true]);
  runner.shutdown();
});

test("a_full_disk_is_said_and_what_was_done_here_is_kept", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  data.set(rows("w/a"), [{ id: "x" }]);
  await run(data.written);
  // The disk is full for one burst.
  let full = true;
  db().failing = (sql) => {
    if (sql !== "COMMIT" || !full) return null;
    full = false;
    return new SqlError("database or disk is full", "full");
  };
  data.set(rows("w/a"), [{ id: "x" }, { id: "y" }]);
  data.putLocal("outbox", "w/a", "7", [{ id: "out-1", text: "你好" }]);
  await flush();
  assert.deepEqual([...data.notes.values()].map((n) => n.kind), ["full"]);
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x" }], "what came from the station waits for it again");
  db().failing = null;
  // What was done here was written on its own.
  assert.deepEqual(data.locals("outbox").map(([s, k, v]) => [s, k, (v as J)[0].text]), [["w/a", "7", "你好"]]);
  data.set(rows("w/a"), [{ id: "x" }, { id: "y" }]);
  await flush();
  assert.deepEqual(data.notes.size, 0, "room again: no longer said");
  assert.deepEqual(data.get(rows("w/a")), [{ id: "x" }, { id: "y" }]);
  runner.shutdown();
});

test("retain_forgets_the_stations_no_one_reaches", async () => {
  const { data, open, db, runner } = fresh({ s1: ["w1", "w2"] });
  await open();
  data.set(rows("w1/s"), [{ id: "a" }]);
  data.set(rows("w2/s"), [{ id: "a" }]);
  data.set({ topic: "workspace", workspace: "w2" }, { id: "w2" });
  data.putItems("entry", "w2/s", "7", [[1, { n: 1 }]]);
  data.putItems("entry", "w1/s", "7", [[1, { n: 1 }]]);
  await run(data.written);
  data.retain((s) => s.startsWith("w1/"), new Set(["w1"]));
  await run(data.written);
  assert.deepEqual(db().all("SELECT DISTINCT station FROM chat"), [["w1/s"]]);
  assert.deepEqual(db().all("SELECT DISTINCT station FROM entry"), [["w1/s"]]);
  assert.deepEqual(db().all("SELECT id FROM workspace"), []);
  runner.shutdown();
});

test("what_was_said_is_found_by_its_words_as_its_entries_change", async () => {
  const { data, open, db, runner, again } = fresh();
  await open();
  const said = (n: number, text: string, at = n) => [n, { n, kind: "message", text, at }] as [number, J];
  const found = (d: Data, ...words: string[]) => d.findSaid(["w/a", "w/b"], words, 10).map((f) => `${f.station} ${f.thread} ${f.seq} ${f.text}`);
  data.putItems("entry", "w/a", "7", [said(1, "排查登录很慢"), said(2, "Deploy the LOGIN page"), [3, { n: 3, kind: "edit", target: 1, text: "排查注册很慢", at: 9 }]]);
  data.putItems("entry", "w/b", "8", [said(1, "登录好了", 5)]);
  data.putItems("entry", "w/c", "9", [said(1, "登录别处的")]);
  data.set(rows("w/c"), [{ id: "z" }]);
  await run(data.written);
  // The edit's words are the message's; newest first; only the stations asked about.
  assert.deepEqual(found(data, "登录"), ["w/b 8 1 登录好了"]);
  assert.deepEqual(found(data, "注册"), ["w/a 7 1 排查注册很慢"]);
  // Case aside, every word, through the index (three or more) and without it (shorter).
  assert.deepEqual(found(data, "login", "de"), ["w/a 7 2 Deploy the LOGIN page"]);
  assert.deepEqual(found(data, "login", "zz"), []);
  // An edit read before its message (older pages come later) keeps its words.
  data.putItems("entry", "w/b", "10", [[5, { n: 5, kind: "edit", target: 4, text: "新的说法", at: 6 }]]);
  data.putItems("entry", "w/b", "10", [said(4, "旧的说法", 4)]);
  await run(data.written);
  assert.deepEqual(found(data, "说法"), ["w/b 10 4 新的说法"]);
  assert.deepEqual(db().all("SELECT at FROM said WHERE thread = 10"), [[4]]);
  // A thread cut: the words of what went go with it, a message whose edit went has its own again.
  data.putItems("entry", "w/a", "7", [], 1);
  await run(data.written);
  assert.deepEqual(found(data, "login"), []);
  assert.deepEqual(found(data, "排查"), ["w/a 7 1 排查登录很慢"]);
  // A thread dropped, a station forgotten: all its words go.
  data.dropThread("w/b", 8);
  data.retain((s) => s !== "w/c", null);
  await run(data.written);
  assert.deepEqual(found(data, "登录"), ["w/a 7 1 排查登录很慢"]);
  assert.deepEqual(db().all("SELECT station, thread, seq FROM said ORDER BY station, thread, seq"), [["w/a", 7, 1], ["w/b", 10, 4]]);
  // A database from before (none of it) has it filled from the entries held when opened.
  db().exec("DROP TRIGGER said_put; DROP TRIGGER said_drop; DROP TABLE said;");
  const d = await again();
  await run(d.maintained);
  assert.deepEqual(found(d, "说法"), ["w/b 10 4 新的说法"]);
  assert.deepEqual(found(d, "排查"), ["w/a 7 1 排查登录很慢"]);
  runner.shutdown();
});

test("refreshing_open_jobs_does_not_read_the_stations_closed_jobs", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  class JobsRead extends Counted {
    jobIds: string[] = [];
    override all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
      const rows = super.all(sql, params);
      if (sql.startsWith("SELECT id, ord, json, chat, open FROM job WHERE station")) this.jobIds.push(...rows.map((r) => String(r[0])));
      return rows;
    }
  }
  const sql = new JobsRead(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  sql.exec("BEGIN");
  for (let i = 0; i < 1000; i++) {
    sql.run("INSERT INTO job (station, id, open, ord, json) VALUES (?, ?, 0, 0, ?)", ["w/a", `closed${i}`, JSON.stringify({ id: `closed${i}` })]);
  }
  sql.run("INSERT INTO job (station, id, open, ord, json) VALUES (?, ?, 1, 0, ?)", ["w/a", "live", JSON.stringify({ id: "live", state: "running" })]);
  sql.exec("COMMIT");
  data.set({ topic: "jobs", station: "w/a" }, [{ id: "live", state: "running" }, { id: "closed5", state: "running" }, { id: "new", state: "running" }]);
  assert.equal(sql.jobIds.length, 1, "only the already open jobs need to be compared");
  assert.deepEqual(sql.jobIds, ["live"], "only the already open jobs need to be compared");
  await run(data.written);
  assert.deepEqual(sql.all("SELECT id FROM job WHERE station = ? AND open = 1 ORDER BY id", ["w/a"]).map((r) => r[0]), ["closed5", "live", "new"]);
  assert.equal(sql.all("SELECT count(*) FROM job WHERE station = ? AND open = 0", ["w/a"])[0][0], 999, "unrelated closed jobs remain available");
  runner.shutdown();
});

test("transcripts_for_cleanup_are_ordered_by_their_latest_use_across_stations", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  const account = data.db("s1")!;
  const sql = db();
  assert.deepEqual(account.transcriptsByUse(50), []);
  for (const [station, session] of [["w/b", "last"], ["w/a", "first"], ["w/c", "unknown"], ["w/a", "late"], ["w/b", "first"], ["w/a", "unknown"]] as [string, string][]) {
    for (const i of [2, 5, 8]) sql.run("INSERT INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [station, session, i, "{}"]);
  }
  for (const [station, id, opened] of [["w/a", "first", 10], ["w/b", "first", 3], ["w/a", "late", 15]] as [string, string, number][]) {
    sql.run("INSERT INTO log_use (kind, station, id, opened) VALUES ('transcript', ?, ?, ?)", [station, id, opened]);
  }
  for (const [station, key, active] of [["w/a", "first", 2], ["w/b", "first", 10], ["w/a", "late", 20], ["w/b", "last", 30]] as [string, string, number][]) {
    sql.run("INSERT INTO session (station, key, last_active) VALUES (?, ?, ?)", [station, key, active]);
  }
  const ordered = [
    { station: "w/a", id: "unknown" }, { station: "w/c", id: "unknown" },
    { station: "w/a", id: "first" }, { station: "w/b", id: "first" },
    { station: "w/a", id: "late" }, { station: "w/b", id: "last" },
  ];
  assert.deepEqual(account.transcriptsByUse(0), []);
  assert.deepEqual(account.transcriptsByUse(3), ordered.slice(0, 3));
  assert.deepEqual(account.transcriptsByUse(50), ordered);
  sql.run("DELETE FROM transcript WHERE station = ? AND session = ?", ["w/a", "unknown"]);
  assert.deepEqual(account.transcriptsByUse(50), ordered.slice(1));
  runner.shutdown();
});

test("opening_a_chat_during_history_cleanup_keeps_its_history", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  class OnEvict extends Counted {
    onDelete: (id: string) => void = () => {};
    override run(sql: string, params?: readonly SqlValue[]): number {
      if (sql.startsWith("DELETE FROM transcript WHERE")) this.onDelete(String(params?.[1]));
      return super.run(sql, params);
    }
  }
  const sql = new OnEvict(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  // (three transcripts of some 10,000 characters each, past a room of 16 KB of them: data.ts TRANSCRIPTS_KEPT_DESKTOP)
  const data = new Data(host, runner, { owner: () => "s1", kept: 16 * 1024 });
  await run(data.open(["s1"]));
  const text = "字".repeat(10_000);
  for (const id of ["k1", "k2", "k3"]) data.putItems("transcript", "w/a", id, [[0, { text }]]);
  data.putItems("entry", "w/a", "1", Array.from({ length: 20 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text, at: i }] as [number, J]));
  const events: string[] = [];
  let opened!: () => void;
  let removedLast!: () => void;
  const didOpen = new Promise<void>((resolve) => { opened = resolve; });
  const didRemoveLast = new Promise<void>((resolve) => { removedLast = resolve; });
  sql.onDelete = (id) => {
    events.push(id);
    if (id === "k3") removedLast();
    if (events.length === 1) setImmediate(() => {
      events.push("opened");
      data.opened("transcript", "w/a", "k2", true);
      opened();
    });
  };
  await run(data.written);
  await Promise.all([didOpen, didRemoveLast]);
  assert.ok(events.includes("opened"), "the chat was opened while cleanup was in progress");
  assert.ok(!events.slice(0, events.indexOf("opened")).includes("k2"), "another chat can open before the next history is removed");
  assert.deepEqual(data.logRange("transcript", "w/a", "k2", 0, 0).get(0), { text }, "cleanup keeps the history that was opened");
  runner.shutdown();
});

test("signing_out_during_history_cleanup_stops_using_the_closed_database", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const defects: unknown[] = [];
  runner.onDefect = (error) => defects.push(error);
  class ClosingDb extends Counted {
    closed = false;
    afterClose = 0;
    deleted: string[] = [];
    signOut: () => void = () => {};
    override all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
      if (this.closed) this.afterClose++;
      return super.all(sql, params);
    }
    override run(sql: string, params?: readonly SqlValue[]): number {
      if (this.closed) this.afterClose++;
      if (sql.startsWith("DELETE FROM transcript WHERE")) {
        this.deleted.push(String(params?.[1]));
        if (this.deleted.length === 1) setImmediate(this.signOut);
      }
      return super.run(sql, params);
    }
    override close(): void { this.closed = true; }
  }
  const sql = new ClosingDb(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  // (three transcripts of some 10,000 characters each, past a room of 16 KB of them: data.ts TRANSCRIPTS_KEPT_DESKTOP)
  const data = new Data(host, runner, { owner: () => "s1", kept: 16 * 1024 });
  await run(data.open(["s1"]));
  const text = "字".repeat(10_000);
  for (const id of ["k1", "k2", "k3"]) data.putItems("transcript", "w/a", id, [[0, { text }]]);
  data.putItems("entry", "w/a", "1", Array.from({ length: 20 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text, at: i }] as [number, J]));
  const signedOut = new Promise<void>((resolve, reject) => {
    sql.signOut = () => { void run(data.accounts([])).then(resolve, reject); };
  });
  await signedOut;
  await flush();
  assert.deepEqual(sql.deleted, ["k1"], "cleanup yields before removing the next transcript");
  assert.equal(sql.closed, true);
  assert.equal(sql.afterClose, 0, "cleanup does not query the signed-out account");
  assert.deepEqual(defects, []);
  runner.shutdown();
});

test("past_its_room_agents_transcripts_least_recently_used_go_and_a_chats_messages_stay", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  // (a room of 4 KB of transcripts: some 8,000 characters of them, and many more of messages, which are not counted)
  const data = new Data(host, runner, { owner: () => "s1", kept: 4 * 1024 });
  await run(data.open(["s1"]));
  const big = "字".repeat(2000);
  const said = (thread: number) => Array.from({ length: 20 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text: `${thread} ${big}`, at: i }] as [number, J]);
  // Three transcripts, k1 the least recently used and k3 shown; and eight threads, more than the room alone.
  data.opened("transcript", "w/a", "k3", true);
  data.putItems("transcript", "w/a", "k1", [[0, { text: big }], [1, { text: big }]]);
  data.putItems("transcript", "w/a", "k2", [[0, { text: big }]]);
  data.putItems("transcript", "w/a", "k3", [[0, { text: big }]]);
  await run(data.written);
  for (let t = 1; t <= 8; t++) {
    host.advance(60_000);
    data.putItems("entry", "w/a", String(t), said(t));
    await run(data.written);
  }
  await run(data.written);
  await run(data.maintained);
  // The transcripts not shown went; every chat's messages stayed, and what was said in them is found.
  assert.deepEqual(sql.all("SELECT DISTINCT session FROM transcript"), [["k3"]]);
  assert.equal(data.evicted("transcript", "w/a", "k1"), true);
  assert.deepEqual(sql.all("SELECT DISTINCT thread FROM entry ORDER BY thread").map((r) => r[0]), [1, 2, 3, 4, 5, 6, 7, 8]);
  for (let t = 1; t <= 8; t++) assert.equal(data.evicted("entry", "w/a", String(t)), false);
  assert.equal(data.findSaid(["w/a"], [`1 字字字`], 50).length, 20);
  // Opened again: kept, and said to be brought back; let go no more after a restart either.
  assert.equal(data.opened("transcript", "w/a", "k1", true), true);
  assert.equal(data.evicted("transcript", "w/a", "k1"), false);
  await run(data.written);
  assert.deepEqual(sql.all("SELECT evicted FROM log_use WHERE kind = 'transcript' AND id = 'k1'"), [[0]]);
  runner.shutdown();
});

test("a_chats_messages_let_go_for_room_before_come_back_and_what_the_search_index_kept_of_them_goes", async () => {
  const { data, open, again, runner } = fresh();
  await open();
  const db = () => data.db("s1")!.sql;
  const text = (t: number, round: number) => `第 ${round} 遍 ${t} 号对话里说的话 ${"排查登录很慢".repeat(20)}`;
  // The full-text index of what was said an earlier core kept.
  db().exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS said_index USING fts5(text, content = 'said', content_rowid = 'id', tokenize = 'trigram');
    CREATE TRIGGER IF NOT EXISTS said_index_put AFTER INSERT ON said BEGIN INSERT INTO said_index (rowid, text) VALUES (new.id, new.text); END;
    CREATE TRIGGER IF NOT EXISTS said_index_drop AFTER DELETE ON said BEGIN INSERT INTO said_index (said_index, rowid, text) VALUES ('delete', old.id, old.text); END;
    CREATE TRIGGER IF NOT EXISTS said_index_set AFTER UPDATE OF text ON said WHEN old.text IS NOT new.text BEGIN
      INSERT INTO said_index (said_index, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO said_index (rowid, text) VALUES (new.id, new.text);
    END;
  `);
  // As that core did: a chat's messages let go for room and read again as it was opened, over and over; what the index
  // held of each went only as a deleted row's terms, kept until its segments merge.
  for (let round = 0; round < 30; round++) {
    for (let t = 1; t <= 20; t++) data.putItems("entry", "w/a", String(t), [[1, { n: 1, kind: "message", text: text(t, round), at: 1 }]]);
    await run(data.written);
    db().run("DELETE FROM entry WHERE station = 'w/a' AND thread > 1");
  }
  for (let t = 2; t <= 20; t++) db().run("INSERT INTO log_use (kind, station, id, evicted) VALUES ('entry', 'w/a', ?, 1)", [String(t)]);
  const before = data.db("s1")!.used();
  const d = await again();
  // Opened again: none is let go, so the sync brings them all; the room the index took is the database's again, and
  // what was said is found by scanning it.
  for (let t = 1; t <= 20; t++) assert.equal(d.evicted("entry", "w/a", String(t)), false, `thread ${t}`);
  const after = d.db("s1")!.used();
  assert.ok(after < before, `${after} of ${before}`);
  assert.deepEqual(db().all("SELECT name FROM sqlite_master WHERE name LIKE 'said_index%'"), []);
  assert.equal(d.findSaid(["w/a"], ["第 29 遍 1 号"], 5).length, 1);
  assert.equal(d.findSaid(["w/a"], ["第 28 遍"], 5).length, 0);
  runner.shutdown();
});

test("the_room_a_database_file_holds_and_no_longer_uses_is_given_back_to_the_device_at_open", async () => {
  // A file, as the app's: what the device counts is the database's file and its write-ahead log.
  const dir = mkdtempSync(join(tmpdir(), "data-room-"));
  const host = new FakeHost();
  host.openDbHook = (name) => {
    let sql = host.sqls.get(name) as NodeSql | undefined;
    if (!sql) host.sqls.set(name, (sql = NodeSql.file(join(dir, `${name}.db`))));
    return sql;
  };
  const runner = new Runner(host.time.clock);
  const owner = () => "s1";
  const data = new Data(host, runner, { owner });
  await run(data.open(["s1"]));
  await run(data.roomGivenBack);
  const sql = host.sqls.get(dbName("s1")) as NodeSql;
  const onDisk = () => [".db", ".db-wal"].reduce((n, end) => n + (existsSync(join(dir, dbName("s1") + end)) ? statSync(join(dir, dbName("s1") + end)).size : 0), 0);
  const free = () => Number(sql.all("PRAGMA freelist_count")[0]?.[0]) * Number(sql.all("PRAGMA page_size")[0]?.[0]);
  // As a phone's was: an earlier core's full-text index of what was said, taken away by the next (#2777), its pages left
  // free in the file.
  sql.exec(`
    CREATE VIRTUAL TABLE said_index USING fts5(text, content = 'said', content_rowid = 'id', tokenize = 'trigram');
    CREATE TRIGGER said_index_put AFTER INSERT ON said BEGIN INSERT INTO said_index (rowid, text) VALUES (new.id, new.text); END;
  `);
  for (let t = 1; t <= 40; t++) data.putItems("entry", "w/a", String(t), Array.from({ length: 50 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text: `${t} 号对话第 ${i} 条 ${"排查登录很慢为什么".repeat(30)}`, at: 1 }]));
  await run(data.written);
  sql.exec("DROP TRIGGER said_index_put; DROP TABLE said_index");
  // (and what else it kept, so that what is free is worth a rewrite: a quarter of the file, `vacuumWorth`)
  sql.exec("CREATE TABLE said_kept (x); INSERT INTO said_kept SELECT zeroblob(4096) FROM said; DROP TABLE said_kept");
  sql.all("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = onDisk();
  const freed = free();
  assert.ok(freed > 256 * 1024 && freed * VACUUM_FREE_OF >= Number(sql.all("PRAGMA page_count")[0]?.[0]) * Number(sql.all("PRAGMA page_size")[0]?.[0]), `${freed}`);
  const d = await again();
  // `open` does not block on vacuum/checkpoint: free pages remain until background reclamation runs.
  assert.ok(free() > 0, `expected free pages right after open, got ${free()}`);
  await run(d.roomGivenBack);
  // After background reclamation: the room the index took is the device's again; the messages stay.
  assert.equal(free(), 0);
  assert.ok(onDisk() <= before - freed, `${onDisk()} of ${before}, ${freed} free`);
  assert.equal(d.findSaid(["w/a"], ["40 号对话第 49 条"], 5).length, 1);
  // Opened yet again (nothing freed since): nothing to give back, nothing grows.
  const now = onDisk();
  const d2 = await again();
  await run(d2.roomGivenBack);
  assert.ok(onDisk() <= now, `${onDisk()} of ${now}`);
  runner.shutdown();
  rmSync(dir, { recursive: true, force: true });

  async function again() {
    const d = new Data(host, runner, { owner });
    await run(d.open(["s1"]));
    return d;
  }
});

test("trimRoomStep_stops_without_checkpoint_if_freelist_does_not_shrink", () => {
  const seen: string[] = [];
  const stub: Sql = {
    exec(q) {
      seen.push(q);
    },
    run() {
      return 0;
    },
    all(q) {
      seen.push(q);
      if (q === "PRAGMA auto_vacuum") return [[2]];
      if (q === "PRAGMA freelist_count") return [[10]];
      return [];
    },
    close() {},
  };
  const ctx = { within: <T>(fn: () => T) => ({ done: fn() }), alone: (q: string) => (seen.push(q), { done: 0 }) };
  assert.deepEqual(trimRoomStep(stub, 256, ctx), { more: false });
  assert.ok(seen.includes("PRAGMA incremental_vacuum(256)"));
  assert.ok(!seen.some((q) => q.includes("wal_checkpoint")), `should not checkpoint when no pages were freed: ${JSON.stringify(seen)}`);
});

test("model_selection_survives_old_events_and_finishes_without_reverting", async () => {
  const { data, open, again, runner } = fresh();
  await open();
  const topic = overview("w/s");
  // Named "a" and "b", and runs "c" its check found: "b" taken off.
  data.set(topic, { profiles: [{ id: "p", models: ["a", "b", "c"], named: ["a", "b"] }] });
  data.beginModels("w/s", "p", ["a"]);
  data.update(topic, (o) => ({ ...(o as J), name: "event while saving" }));
  assert.deepEqual((data.get(topic) as J).profiles[0].models, ["a", "b", "c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].models, ["a", "c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].named, ["a"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].modelsSaving, ["b"]);
  // Overlapping model edits merge onto the active optimistic overlay instead of failing.
  data.beginModels("w/s", "p", undefined, ["c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].models, ["a"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].named, ["a"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].disabledModels, ["c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].modelsSaving, ["b", "c"]);
  await run(data.written);
  const restart = await again();
  assert.deepEqual((restart.shown(topic) as J).profiles[0].models, ["a", "b", "c"]);
  data.set(topic, { profiles: [{ id: "p", models: ["a", "c"], named: ["a"] }] });
  assert.deepEqual((data.shown(topic) as J).profiles[0].modelsSaving, ["c"], "only the model whose change is not yet confirmed is marked");
  data.endModels("w/s", "p");
  assert.deepEqual((data.shown(topic) as J).profiles[0].models, ["a", "c"]);
  assert.equal((data.shown(topic) as J).profiles[0].modelsSaving, undefined);

  // Toggling disabledModels optimistically updates models, disabledModels, and modelsSaving.
  data.beginModels("w/s", "p", undefined, ["c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].models, ["a"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].disabledModels, ["c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].modelsSaving, ["c"]);
  // Subsequent disabledModels update replaces disabledModels immediately without losing optimistic state.
  data.beginModels("w/s", "p", undefined, ["a", "c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].models, []);
  assert.deepEqual((data.shown(topic) as J).profiles[0].disabledModels, ["a", "c"]);
  assert.deepEqual((data.shown(topic) as J).profiles[0].modelsSaving, ["a", "c"]);
  data.endModels("w/s", "p");
  runner.shutdown();
});

test("an_update_changes_what_is_known_only", async () => {
  const { data, open, runner } = fresh();
  await open();
  const topic = overview("w/s");
  data.update(topic, (v) => ({ ...(v as J), x: 1 }));
  assert.equal(data.get(topic), undefined);
  data.set(topic, { x: 0 });
  data.update(topic, (v) => ({ ...(v as J), x: 1 }));
  assert.deepEqual(data.get(topic), { x: 1 });
  assert.throws(() => data.update(rows("w/s"), (v) => v), /row by row/);
  runner.shutdown();
});

test("a_draft_is_there_at_once_and_written_after_its_last_change", async () => {
  const { host, data, open, db, runner } = fresh();
  await open();
  const topic = { topic: "draft", station: "w/s", chat: "new" };
  data.setSoon(topic, { text: "你" });
  data.setSoon(topic, { text: "你好" });
  assert.deepEqual(data.get(topic), { text: "你好" });
  assert.deepEqual(db().all("SELECT json FROM draft"), []);
  await host.time.pass(400);
  assert.deepEqual(db().all("SELECT json FROM draft"), [['{"text":"你好"}']]);
  data.forgetTopic(topic);
  await run(data.written);
  assert.deepEqual(db().all("SELECT json FROM draft"), []);
  runner.shutdown();
});

test("the_devices_values_are_its_own_not_an_accounts", async () => {
  const { host, data, open, again, runner } = fresh();
  await open();
  data.set({ topic: "prefs" }, { appearance: "dark" });
  data.put("choice", "last", "w/s");
  data.put("choice", "ws:w:last", "s");
  await host.time.pass(10);
  assert.ok(host.storage.has("device/prefs"));
  const later = await again();
  assert.deepEqual(later.get({ topic: "prefs" }), { appearance: "dark" });
  assert.equal(later.record("choice", "last"), "w/s");
  assert.equal(later.record("choice", "ws:w:last"), "s", "a workspace's picks are in its account's database");
  await run(later.accounts([]));
  assert.equal(later.record("choice", "ws:w:last"), undefined);
  assert.deepEqual(later.get({ topic: "prefs" }), { appearance: "dark" }, "signing out leaves the device's");
  runner.shutdown();
});

test("the_devices_values_are_read_in_one_wait_at_a_start_not_one_for_each_table", async () => {
  const { host, data, open, runner, owner } = fresh();
  await open();
  data.set({ topic: "prefs" }, { appearance: "dark" });
  data.put("choice", "last", "w/s");
  await host.time.pass(10);
  // (each read of the device's values answered 200 ms after it is asked, as a disk busy at a start answers)
  const get = host.storageGet.bind(host);
  host.storageGet = (k) => (k.startsWith("device/") ? Effect.flatMap(Effect.sleep("200 millis"), () => get(k)) : get(k));
  const later = new Data(host, runner, { owner });
  let opened = false;
  runner.fork(Effect.map(later.open([]), () => void (opened = true)));
  await host.time.pass(150);
  assert.equal(opened, false);
  await host.time.pass(100);
  assert.equal(opened, true, "its seven tables read in one wait of 200 ms");
  assert.deepEqual(later.get({ topic: "prefs" }), { appearance: "dark" });
  assert.equal(later.record("choice", "last"), "w/s");
  runner.shutdown();
});

// ── what the device kept before ──

const entry = (n: number) => ({ thread: 7, n, kind: "message", text: `m${n}` });

/// The former records store as the core before this one left it (data.ts then: one record per row, `list` the ids).
function formerRecords(host: FakeHost) {
  const put = (table: string, key: string, value: unknown) => host.legacyPut(table, key, value);
  put("me", "s1", { workspaces: [{ id: "w1" }], relay_url: "https://relay" });
  put("me", "s2", { workspaces: [{ id: "w1" }, { id: "w2" }] });
  put("workspace", "w1", { id: "w1", stations: [{ id: "a" }] });
  put("workspace", "w2", { id: "w2", stations: [{ id: "b" }] });
  put("overview", "w1/a", { connects: [] });
  put("list", "row\u0001w1/a", ["k2", "k1"]);
  put("row", "w1/a\u0001k1", { id: "k1", thread: 7, title: "一" });
  put("row", "w1/a\u0001k2", { id: "k2", title: "二" });
  put("list", "thread\u0001w1/a", [7]);
  put("thread", "w1/a\u00017", { id: 7, last: 3, read: 1, sessions: [{ session: "k1" }] });
  put("session", "w1/a\u0001k1", { session: { key: "k1" }, turns: [], jobs: [], threads: [] });
  put("entry", "w1/a\u00017\u0001000000000001", entry(1));
  put("entry", "w1/a\u00017\u0001000000000002", entry(2));
  put("transcript", "w1/a\u0001k1\u0001000000000000", { kind: "user" });
  put("outbox", "w1/a\u00017", [{ id: "out-3", text: "还没发出去", state: "sending" }]);
  put("draft", "w1/a\u0001new", { text: "写了一半" });
  put("choice", "ws:w1:last", "a");
  put("choice", "last", "w1/a");
  put("prefs", "device", { appearance: "dark" });
  put("confirmed", "list\u0001row\u0001w1/a", 1234);
  put("row", "w2/b\u0001z", { id: "z" });
  put("list", "row\u0001w2/b", ["z"]);
}

test("what_the_former_records_held_comes_over_once_each_account_taking_its_own", async () => {
  const { host, runner, counted } = fresh({ s1: ["w1"], s2: ["w2"] });
  formerRecords(host);
  const owners: Record<string, string> = { w1: "s1", w2: "s2" };
  const data = new Data(host, runner, { owner: (ws) => owners[ws] ?? null });
  data.onOpened = (db) => importFormer(host, runner, data, ["s1", "s2"], db);
  await run(data.open(["s1", "s2"]));
  await host.time.pass(50);
  await run(data.written);
  // s1 signed in first: w1 is its, with all of it; s2 has its own and w2.
  assert.deepEqual((data.get(rows("w1/a")) as J[]).map((r) => r.id), ["k2", "k1"]);
  assert.deepEqual(data.get(overview("w1/a")), { connects: [] });
  assert.equal((data.thread("w1/a", 7) as J).read, 1);
  assert.deepEqual([...data.logRange("entry", "w1/a", "7", 1, 9).values()], [entry(1), entry(2)]);
  assert.deepEqual([...data.logRange("transcript", "w1/a", "k1", 0, 9).values()], [{ kind: "user" }]);
  assert.deepEqual(data.get({ topic: "draft", station: "w1/a", chat: "new" }), { text: "写了一半" });
  assert.deepEqual(data.locals("outbox").map(([s, k]) => `${s} ${k}`), ["w1/a 7"]);
  assert.equal(data.record("choice", "ws:w1:last"), "a");
  assert.equal(data.record("choice", "last"), "w1/a");
  assert.deepEqual(data.get({ topic: "prefs" }), { appearance: "dark" });
  assert.deepEqual(data.get(rows("w2/b")), [{ id: "z" }]);
  assert.deepEqual(counted.get(dbName("s1"))!.all("SELECT station FROM chat GROUP BY station"), [["w1/a"]]);
  assert.deepEqual(counted.get(dbName("s2"))!.all("SELECT station FROM chat GROUP BY station"), [["w2/b"]]);
  assert.equal(counted.get(dbName("s1"))!.all("SELECT confirmed FROM list WHERE list = 'chats'")[0][0], 1234);
  // Left where it was (an older core still finds it); not brought again.
  assert.ok(host.db.size > 0);
  data.dropChat("w1/a", "k2");
  await run(data.written);
  const later = new Data(host, runner, { owner: (ws) => owners[ws] ?? null });
  later.onOpened = (db) => importFormer(host, runner, later, ["s1", "s2"], db);
  await run(later.open(["s1", "s2"]));
  await host.time.pass(50);
  assert.deepEqual((later.get(rows("w1/a")) as J[]).map((r) => r.id), ["k1"]);
  runner.shutdown();
});

function rustKept(host: FakeHost) {
  // Thread 7 of `w1/a` holds 250 ..= 300: chunk 0 (entries 1..=256) from 250, chunk 1 to 300.
  const put = (k: string, v: unknown) => host.storage.set(k, new TextEncoder().encode(JSON.stringify(v)));
  put("kept", {
    "thread/w1/a/7": { station: "w1/a", opened: 1, chunks: { 0: 10, 1: 10 } },
    "transcript/w1/a/k1": { station: "w1/a", opened: 1, chunks: { 0: 10 } },
    "thread/w1/a/8": { station: "w1/a", opened: 1, chunks: { 0: 10 } },
  });
  put("thread/w1/a/7/meta", { first: 250, last: 300 });
  put("thread/w1/a/7/0", Array.from({ length: CHUNK - 250 + 1 }, (_, i) => entry(250 + i)));
  put("thread/w1/a/7/1", Array.from({ length: 300 - 257 + 1 }, (_, i) => entry(257 + i)));
  put("transcript/w1/a/k1/meta", { first: 0, last: 2 });
  put("transcript/w1/a/k1/0", [{ kind: "user" }, { kind: "assistant" }, { kind: "result" }]);
  // A chunk out of place (an entry not where the meta says): not read.
  put("thread/w1/a/8/meta", { first: 1, last: 2 });
  put("thread/w1/a/8/0", [entry(1), entry(5)]);
}

test("what_the_rust_core_kept_in_chunks_comes_over_once", async () => {
  const { host, runner } = fresh({ s1: ["w1"] });
  host.legacyPut("me", "s1", { workspaces: [{ id: "w1" }] });
  rustKept(host);
  const data = new Data(host, runner, { owner: () => "s1" });
  data.onOpened = (db) => importFormer(host, runner, data, ["s1"], db);
  await run(data.open(["s1"]));
  await host.time.pass(50);
  assert.equal(data.logSpan("entry", "w1/a", "7")?.count, 51);
  assert.deepEqual(data.logRange("entry", "w1/a", "7", 250, 250).get(250), entry(250));
  assert.deepEqual(data.logRange("entry", "w1/a", "7", 300, 300).get(300), entry(300));
  assert.deepEqual([...data.logRange("transcript", "w1/a", "k1", 0, 9).keys()], [0, 1, 2]);
  assert.equal(data.logSpan("entry", "w1/a", "8"), null);
  assert.ok(host.storage.has("thread/w1/a/7/0"), "left as it was");
  runner.shutdown();
});

test("a_core_answers_its_first_view_from_the_database_before_any_network", async () => {
  const { Core } = await import("../src/core.ts");
  const { STORAGE_KEY } = await import("../src/accounts.ts");
  const { account, nowS, subscribe } = await import("./helpers.ts");
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "", "tok", "r0", nowS(host) + 3600)]);
  // What an earlier run kept: the account's workspace and a station's chats.
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.sqls.set(dbName("s1"), sql);
  const runner = new Runner(host.time.clock);
  const seed = new Data(host, runner, { owner: () => "s1" });
  await run(seed.open(["s1"]));
  seed.put("me", "s1", { workspaces: [{ id: "ws", name: "W" }], relay_url: null });
  seed.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", online: true }] });
  seed.set(rows("ws/st"), [{ id: "k1", session: "k1", title: "上次的对话", lastActiveAt: host.nowMs(), agents: [], mine: true, unread: false, last: null }]);
  await run(seed.written);
  runner.shutdown();
  // No network at all.
  host.onFetch(() => new Promise(() => {}));
  const core = await Core.create(host, { clock: host.time.clock });
  subscribe(core, 1, 1, { topic: "chats", scope: "ws", mine: false });
  await flush();
  const said = host.takeEmitted().map(([, m]) => m as J);
  const first = said.find((m) => m.id === 1 && "value" in m);
  assert.ok(first, `answered at once: ${JSON.stringify(said).slice(0, 500)}`);
  assert.deepEqual(first.value.days.flatMap((d: J) => d.items.map((i: J) => i.title)), ["上次的对话"]);
  core.close();
});

test("what_agents_said_in_slack_is_read_as_their_transcripts_are_written_kept_past_them_and_filled_once_where_missing", async () => {
  const { data, open, db, again, runner } = fresh();
  await open();
  const call = (to: string, text: string, callId: string) => ({ at: "1970-01-01T00:00:02Z", kind: "tool_call", tool: "mcp__stillfail__chat_post", text: JSON.stringify({ to, text }), callId });
  const told: string[] = [];
  data.onLogChange((table, station, id) => told.push(`${table} ${station} ${id}`));
  data.putItems("transcript", "w/a", "k1", [[0, { kind: "user", text: "hi" }], [1, call("C0OPS/1.2", "*好了*", "c1")]]);
  await flush();
  assert.deepEqual(data.slackSaid("w/a", "k1").map((s) => [s.i, s.to, s.text, s.failed]), [[1, "C0OPS/1.2", "**好了**", false]]);
  assert.ok(told.includes("slack w/a k1"));
  data.putItems("transcript", "w/a", "k1", [[2, { kind: "tool_result", text: "failed", ok: false, callId: "c1" }]]);
  await flush();
  assert.deepEqual(data.slackSaid("w/a", "k1").map((s) => s.failed), [true]);
  // Written again as it was: nothing read again (it stays failed).
  told.length = 0;
  data.putItems("transcript", "w/a", "k1", [[1, call("C0OPS/1.2", "*好了*", "c1")]]);
  await flush();
  assert.deepEqual([data.slackSaid("w/a", "k1").map((s) => s.failed), told], [[true], []]);
  assert.deepEqual(data.slackSaid("w/a", "k1").map((s) => s.refused), [true]);
  // A core before it held the transcript only: the table is made and filled as the database opens.
  db().run("DROP TABLE slack_said", []);
  let d = await again();
  await run(d.maintained);
  assert.deepEqual(d.slackSaid("w/a", "k1").map((s) => [s.i, s.failed]), [[1, true]]);
  // One whose table had no `refused` yet: it is added and the table filled again, so what it kept says which it was.
  db().run("DROP TABLE slack_said", []);
  db().run("CREATE TABLE slack_said (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT, user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k))", []);
  db().run("INSERT INTO slack_said VALUES ('w/a', 'k1', 1, 0, 1, 'c1', NULL, NULL, 2000, 'C0OPS/1.2', '**好了**', 1)", []);
  d = await again();
  await run(d.maintained);
  assert.deepEqual(d.slackSaid("w/a", "k1").map((s) => [s.i, s.failed, s.refused]), [[1, true, true]]);
  // Its transcript cut before it: it goes.
  d.putItems("transcript", "w/a", "k1", [], 0);
  await flush();
  assert.deepEqual(d.slackSaid("w/a", "k1"), []);
  // Per-message agentIdentity is stored in slack_said and backfilled atomically via PK lookup when upgrading from a
  // pre-agent_identity table (never full-scanning unrelated transcripts or rebuilding slack_who).
  const opus = { model: "claude-opus-5-5", effort: "high", runtime: "claude" };
  d.putItems("transcript", "w/a", "k1", [
    [1, { ...call("oc_demo1/om_1", "飞书旧回复", "c2"), agentIdentity: opus }],
    [2, { ...call("oc_demo1/om_1", "数组身份", "c3"), agentIdentity: ["bad"] }],
  ]);
  d.putItems("transcript", "w/a", "k_other", [[1, { kind: "assistant", text: "unrelated bulk transcript" }]]);
  await flush();
  assert.deepEqual(d.slackSaid("w/a", "k1").map((s) => [s.i, s.agentIdentity]), [[1, opus], [2, null]]);
  db().run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES ('w/a', 'k1', 3, '{malformed')", []);
  db().run("INSERT OR REPLACE INTO slack_who (station, user, first, who, at) VALUES ('w/a', 'U_KEPT', 1000, 'Kept', 1000)", []);
  db().run("DROP TABLE slack_said", []);
  db().run("CREATE TABLE slack_said (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT, user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0, refused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k))", []);
  db().run("INSERT INTO slack_said VALUES ('w/a', 'k1', 1, 0, 1, 'c2', NULL, NULL, 2000, 'oc_demo1/om_1', '飞书旧回复', 0, 0)", []);
  db().run("INSERT INTO slack_said VALUES ('w/a', 'k1', 2, 0, 1, 'c3', NULL, NULL, 2000, 'oc_demo1/om_1', '数组身份', 0, 0)", []);
  db().run("INSERT INTO slack_said VALUES ('w/a', 'k1', 3, 0, 1, 'c4', NULL, NULL, 2000, 'oc_demo1/om_1', '坏JSON', 0, 0)", []);
  db().run("INSERT INTO slack_said VALUES ('w/a', 'k1', 4, 0, 1, 'c5', NULL, NULL, 2000, 'oc_demo1/om_1', '已清理transcript', 0, 0)", []);
  db().reads = [];
  d = await again();
  assert.equal(db().reads.some((q) => /FROM transcript/i.test(q)), false, "agent_identity upgrade must not read transcript rows into JS");
  await run(d.maintained);
  assert.deepEqual(d.slackSaid("w/a", "k1").map((s) => [s.i, s.agentIdentity]), [[1, opus], [2, null], [3, null], [4, null]]);
  assert.deepEqual(d.slackNames("w/a"), [["U_KEPT", "Kept"]], "slack_who stays untouched during agent_identity upgrade");
  runner.shutdown();
});

test("the_slack_people_a_stations_agents_heard_from_are_named_by_their_slack_id_as_last_heard", async () => {
  const { data, open, runner } = fresh();
  await open();
  assert.deepEqual(data.slackNames("w/a"), []);
  const heard = (i: number, from: string, at: string) => [i, { at, kind: "user", text: `<message via="slack" thread="C0OPS/1.2" from="${from}" ts="${i}">hi</message>` }] as [number, J];
  data.putItems("transcript", "w/a", "k1", [heard(3, "Mia (U9)", "1970-01-01T00:00:03Z")]);
  await flush();
  assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia"]]);
  data.putItems("transcript", "w/a", "k2", [heard(4, "Mia Wu (U9)", "1970-01-01T00:00:04Z"), heard(5, "Bo (U8)", "1970-01-01T00:00:05Z")]);
  await flush();
  assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia Wu"], ["U8", "Bo"]]);
  data.putItems("transcript", "w/a", "k2", [], 3);
  await flush();
  assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia"]]);
  // A bot is said as its mention: named by the id in it, as a mention of it is written.
  data.putItems("transcript", "w/a", "k3", [heard(6, "GPT-Ember (<@UB2>)", "1970-01-01T00:00:06Z")]);
  await flush();
  assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia"], ["UB2", "GPT-Ember"]]);
  runner.shutdown();
});

test("a_rolled_back_transcript_does_not_leave_a_slack_name_in_the_cache", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const heard = (i: number, from: string) => [i, { at: `1970-01-01T00:00:0${i}Z`, kind: "user", text: `<message via="slack" thread="C0OPS/1.2" from="${from}" ts="${i}">hi</message>` }] as [number, J];
    data.putItems("transcript", "w/a", "k1", [heard(3, "Mia (U9)")]);
    await flush();
    assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia"]]);

    let fail = true;
    db().failing = (q) => {
      if (q !== "COMMIT" || !fail) return null;
      fail = false;
      return new SqlError("database or disk is full", "full");
    };
    data.putItems("transcript", "w/a", "k2", [heard(4, "Mia Wu (U9)")]);
    assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia Wu"]], "reads see the open transaction");
    await flush();
    assert.deepEqual(data.slackNames("w/a"), [["U9", "Mia"]], "the cache reflects the rolled-back database");
  } finally { runner.shutdown(); }
});


test("a_hot_logs_number_index_tracks_appends_holes_and_truncation_without_rescanning_sql", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const ns = (items: number[]): [number, unknown][] => items.map(n => [n, { n }]);
    data.putItems("transcript", "w/a", "large", ns(Array.from({ length: 5000 }, (_, i) => i + 100)));
    await flush();
    data.logNumbers("transcript", "w/a", "large");
    db().reads = [];
    for (let i = 5100; i < 5200; i++) {
      data.putItems("transcript", "w/a", "large", ns([i]));
      assert.equal(data.logSpan("transcript", "w/a", "large")?.max, i);
      assert.equal(data.logNumbers("transcript", "w/a", "large").length, i - 99);
      assert.equal(data.logCount("transcript", "w/a", "large", 5100, i), i - 5099);
    }
    assert.equal(db().reads.filter(q => q.startsWith("SELECT i FROM transcript") || q.includes("SELECT min(i)") || q.includes("SELECT count(*) FROM transcript")).length, 0, "metadata reads use the index, even after each append");
    data.putItems("transcript", "w/a", "large", ns([98, 96, 98, 99]));
    assert.deepEqual(data.logNumbers("transcript", "w/a", "large").slice(0, 5), [96, 98, 99, 100, 101]);
    assert.equal(data.logCount("transcript", "w/a", "large", 96, 100), 4);
    data.putItems("transcript", "w/a", "large", ns([97, 100]), 100);
    assert.deepEqual(data.logNumbers("transcript", "w/a", "large"), [96, 97, 98, 99, 100]);
    assert.equal(data.logCount("transcript", "w/a", "large", 100, 96), 0);
    data.forgetLog("transcript", "w/a", "large");
    assert.deepEqual(data.logNumbers("transcript", "w/a", "large"), []);
    assert.equal(data.logSpan("transcript", "w/a", "large"), null);
    data.putItems("transcript", "w/a", "large", ns([0, 1]));
    assert.deepEqual(data.logNumbers("transcript", "w/a", "large"), [0, 1]);
  } finally { runner.shutdown(); }
});

test("a_rolled_back_log_burst_drops_the_incrementally_updated_index", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    data.putItems("entry", "w/a", "7", [[1, { n: 1 }]]);
    await flush();
    data.logNumbers("entry", "w/a", "7");
    let fail = true;
    db().failing = q => {
      if (q !== "COMMIT" || !fail) return null;
      fail = false;
      return new SqlError("database or disk is full", "full");
    };
    data.putItems("entry", "w/a", "7", [[2, { n: 2 }]]);
    assert.deepEqual(data.logNumbers("entry", "w/a", "7"), [1, 2], "reads see the current transaction");
    await flush();
    assert.deepEqual(data.logNumbers("entry", "w/a", "7"), [1], "rollback removes the uncommitted number");
    assert.deepEqual(data.logSpan("entry", "w/a", "7"), { min: 1, max: 1, count: 1 });
    data.putItems("entry", "w/a", "7", [[3, { n: 3 }]]);
    assert.deepEqual(data.logNumbers("entry", "w/a", "7"), [1, 3]);
  } finally { runner.shutdown(); }
});


test("a_cached_window_reuses_payloads_without_reading_their_json_again_and_tracks_edits", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    data.putItems("entry", "w/a", "7", [[1, { n: 1, text: "before" }], [3, { n: 3, text: "other" }]]);
    data.logNumbers("entry", "w/a", "7");
    const first = data.logRange("entry", "w/a", "7", 1, 3);
    db().reads = [];
    const again = data.logRange("entry", "w/a", "7", 1, 3);
    assert.deepEqual([...again.keys()], [1, 3], "the known hole stays a hole");
    assert.equal(again.get(1), first.get(1), "parsed records keep their identity");
    assert.equal(db().reads.length, 0, "no payload or metadata query for the cached window");
    data.putItems("entry", "w/a", "7", [[1, { n: 1, text: "after" }], [2, { n: 2, text: "hole filled" }]]);
    assert.deepEqual([...data.logRange("entry", "w/a", "7", 1, 3).values()], [{ n: 1, text: "after" }, { n: 2, text: "hole filled" }, { n: 3, text: "other" }]);
    data.forgetLog("entry", "w/a", "7");
    assert.equal(data.logRange("entry", "w/a", "7", 1, 3).size, 0);
  } finally { runner.shutdown(); }
});

test("log_removal_paths_invalidate_their_number_indices_and_payload_windows", async () => {
  for (const action of ["evict", "chat", "station"]) {
    const { data, open, runner } = fresh();
    await open();
    try {
      data.putThread("w/a", { id: 7, sessions: [{ session: "k1" }] });
      data.putItems("entry", "w/a", "7", [[1, { n: 1 }]]);
      data.putItems("transcript", "w/a", "k1", [[0, { text: "held" }]]);
      data.logNumbers("entry", "w/a", "7"); data.logRange("entry", "w/a", "7", 1, 1);
      data.logNumbers("transcript", "w/a", "k1"); data.logRange("transcript", "w/a", "k1", 0, 0);
      if (action === "evict") data.of("w/a")!.evict("w/a", "k1");
      else if (action === "chat") data.forgetChat("w/a", 7);
      else data.of("w/a")!.forgetStation("w/a");
      // A transcript let go for room; a chat's messages never are.
      const entries = action === "evict" ? 1 : 0;
      assert.deepEqual(data.logNumbers("entry", "w/a", "7"), entries ? [1] : [], action);
      assert.deepEqual(data.logNumbers("transcript", "w/a", "k1"), [], action);
      assert.equal(data.logRange("entry", "w/a", "7", 1, 1).size, entries, action);
      assert.equal(data.logRange("transcript", "w/a", "k1", 0, 0).size, 0, action);
    } finally { runner.shutdown(); }
  }
});

test("overview_update_touching_unrelated_fields_does_not_rewrite_station_part", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const base = {
      counts: { running: 1 },
      profiles: [{ id: "p1", name: "Claude", models: ["claude-sonnet-5-5"] }],
      connects: [{ id: "c1", kind: "slack" }],
      copies: { to: 10 },
    };
    data.set(overview("w/a"), base);
    await run(data.written);
    // Attach an audit trigger on station_part to count physical UPDATEs fired by station_part_set.
    db().inner.exec("CREATE TEMP TABLE sp_updates (n INTEGER); CREATE TEMP TRIGGER sp_upd AFTER UPDATE ON station_part BEGIN INSERT INTO sp_updates VALUES (1); END;");
    // Changing only `copies.to` (not in station_part) must NOT fire an UPDATE on station_part.
    data.set(overview("w/a"), { ...base, copies: { to: 11 } });
    await run(data.written);
    assert.equal(db().inner.all("SELECT count(*) FROM sp_updates")[0]![0], 0, "station_part not rewritten for unrelated overview field");
    // Changing `counts.running` (in station_part.row) DOES update station_part.
    data.set(overview("w/a"), { ...base, copies: { to: 11 }, counts: { running: 2 } });
    await run(data.written);
    assert.equal(db().inner.all("SELECT count(*) FROM sp_updates")[0]![0], 1, "station_part updates when a part column changes");
  } finally { runner.shutdown(); }
});

test("session_detail_lives_apart_from_session_and_counted_putSummary_skips_reading_it", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const bigTurn = { id: "t1", kind: "chat", outcome: "done", detail: "x".repeat(4000) };
    data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 1, workMs: 100 }, turns: [bigTurn], threads: [] });
    await run(data.written);
    assert.equal(db().all("SELECT detail FROM session WHERE station = 'w/a' AND key = 'k1'")[0]![0], null, "detail is not stored inline on session");
    assert.equal(db().all("SELECT count(*) FROM session_detail WHERE station = 'w/a' AND key = 'k1'")[0]![0], 1);
    // Counted summary update must neither read detail JSON nor touch session_detail.
    db().reads = [];
    db().statements = [];
    const again = data.putSummary("w/a", { key: "k1", turns: 2, workMs: 250, title: "updated" });
    await run(data.written);
    assert.equal(again, false, "counted summary needs no detail refetch");
    assert.ok(!db().reads.some((q) => q.includes("SELECT detail FROM session")), `putSummary must not read detail payload: ${JSON.stringify(db().reads)}`);
    assert.ok(!db().writes().some((q) => q.includes("session_detail")), "summary update must not rewrite session_detail");
    assert.equal((data.get({ topic: "session", station: "w/a", key: "k1" }) as J).session.title, "updated");
    // Legacy inline detail migrates out of session on summary update.
    db().inner.run("DELETE FROM session_detail WHERE station = 'w/a' AND key = 'k1'");
    db().inner.run("UPDATE session SET detail = ? WHERE station = 'w/a' AND key = 'k1'", [JSON.stringify({ turns: [bigTurn], threadIds: [] })]);
    data.putSummary("w/a", { key: "k1", turns: 3, workMs: 400, title: "migrated" });
    await run(data.written);
    assert.equal(db().all("SELECT detail FROM session WHERE station = 'w/a' AND key = 'k1'")[0]![0], null, "legacy inline detail cleared");
    assert.equal(db().all("SELECT count(*) FROM session_detail WHERE station = 'w/a' AND key = 'k1'")[0]![0], 1, "legacy detail moved to session_detail");
  } finally { runner.shutdown(); }
});

test("kept_eviction_backs_off_when_transcripts_that_may_not_go_exceed_cap", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 128 * 1024 });
  await run(data.open(["s1"]));
  try {
    const big = "字".repeat(4000);
    // Write a transcript first, then a shown one past the 128 KB cap alone.
    data.putItems("transcript", "w/a", "k1", [[0, { text: "one" }]]);
    data.opened("transcript", "w/a", "pin", true);
    data.putItems("transcript", "w/a", "pin", Array.from({ length: 40 }, (_, i) => [i, { text: `${i} ${big}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.evicted("transcript", "w/a", "k1"), true, "initial pass evicts k1 and enters backoff");
    // 15 s later (within 10 min backoff), a newly written transcript is not immediately evicted.
    host.advance(15_000);
    data.putItems("transcript", "w/a", "k2", [[0, { text: "two" }]]);
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.evicted("transcript", "w/a", "k2"), false, "backoff prevents 10s thrashing loop");
    // Once the 10 min backoff expires, the next log write evicts k2.
    host.advance(10 * 60_000);
    data.putItems("transcript", "w/a", "k3", [[0, { text: "three" }]]);
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.evicted("transcript", "w/a", "k2"), true, "eviction resumes after backoff");
  } finally { runner.shutdown(); }
});

test("session_detail_invalidates_when_older_core_writes_or_deletes_session", async () => {
  const host = new FakeHost();
  const raw = new DatabaseSync(":memory:");
  const makeData = () => {
    const runner = new Runner(host.time.clock);
    host.openDbHook = () => new NodeSql(raw, true);
    const data = new Data(host, runner, { owner: () => "s1" });
    return { data, runner };
  };

  // 1. New core writes detail v1 into session_detail (session.detail is NULL).
  const first = makeData();
  await run(first.data.open(["s1"]));
  try {
    first.data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 1 }, turns: [{ id: "v1" }], threads: [] });
    await run(first.data.written);
    assert.equal(raw.prepare("SELECT detail FROM session WHERE station = 'w/a' AND key = 'k1'").get()?.detail, null);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM session_detail WHERE station = 'w/a' AND key = 'k1'").get()?.n, 1);
  } finally { first.runner.shutdown(); }

  // 2. Older core updates session.detail to v2 directly on the same database.
  raw.prepare("UPDATE session SET detail = ? WHERE station = 'w/a' AND key = 'k1'").run(JSON.stringify({ turns: [{ id: "v2" }], threadIds: [] }));
  assert.equal(raw.prepare("SELECT count(*) AS n FROM session_detail WHERE station = 'w/a' AND key = 'k1'").get()?.n, 0, "trigger clears stale session_detail on legacy UPDATE");

  // 3. New core reopens and must read v2, not stale v1.
  const second = makeData();
  await run(second.data.open(["s1"]));
  try {
    const got = second.data.get({ topic: "session", station: "w/a", key: "k1" }) as J;
    assert.equal(got.turns[0].id, "v2", "new core reads legacy v2");
    assert.equal(second.data.hasDetail("w/a", "k1"), true);
    // Write v3 from new core into session_detail again.
    second.data.set({ topic: "session", station: "w/a", key: "k1" }, { session: { key: "k1", turns: 3 }, turns: [{ id: "v3" }], threads: [] });
    await run(second.data.written);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM session_detail WHERE station = 'w/a' AND key = 'k1'").get()?.n, 1);
  } finally { second.runner.shutdown(); }

  // 4. Older core deletes the session row directly.
  raw.prepare("DELETE FROM session WHERE station = 'w/a' AND key = 'k1'").run();
  assert.equal(raw.prepare("SELECT count(*) AS n FROM session_detail WHERE station = 'w/a' AND key = 'k1'").get()?.n, 0, "trigger clears session_detail on legacy DELETE");

  // 5. New core reopens and must report no detail.
  const third = makeData();
  await run(third.data.open(["s1"]));
  try {
    assert.equal(third.data.hasDetail("w/a", "k1"), false, "deleted session has no detail");
    assert.equal(third.data.get({ topic: "session", station: "w/a", key: "k1" }), undefined);
  } finally { third.runner.shutdown(); }
});

test("closing_last_view_of_shown_transcript_clears_kept_backoff_for_next_write", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 128 * 1024 });
  await run(data.open(["s1"]));
  try {
    const big = "字".repeat(4000);
    // Open the only large transcript so it exceeds the cap while shown and triggers backoff.
    data.opened("transcript", "w/a", "big", true);
    data.putItems("transcript", "w/a", "big", Array.from({ length: 40 }, (_, i) => [i, { text: `${i} ${big}` }] as [number, J]));
    await run(data.written);
    await flush();
    assert.equal(data.evicted("transcript", "w/a", "big"), false, "shown transcript is kept");
    // Close the last view of that transcript well within the 10 min backoff window.
    host.advance(5_000);
    data.opened("transcript", "w/a", "big", false);
    // The very next log write must evict the closed transcript instead of staying backed off for 10 min.
    data.putItems("entry", "w/a", "1", [[1, { n: 1, kind: "message", text: "ping", at: 1 }]]);
    await run(data.written);
    await flush();
    assert.equal(data.evicted("transcript", "w/a", "big"), true, "closing last view clears backoff and allows immediate eviction");
  } finally { runner.shutdown(); }
});

test("overview projections preserve nulls, types and empty arrays across updates and invalid input", async () => {
  const { open, db, runner } = fresh();
  await open();
  try {
    const sql = db().inner;
    const put = (json: string) => sql.run("INSERT INTO station(address,kind,json) VALUES ('w/a','overview',?) ON CONFLICT(address,kind) DO UPDATE SET json=excluded.json", [json]);
    const parts = () => sql.all("SELECT row,chat,settings,json_type(connects,'$.profiled'),profiled FROM station_part JOIN station_part_profiles USING(address) WHERE address='w/a'");
    put('{"disk":null,"drive":null,"features":null,"autoChats":null,"viewer":null,"counts":null,"profiles":[],"archiving":null}');
    assert.deepEqual(parts(), [['{"viewer":null,"counts":null}', '{"disk":null,"features":null}', '{"archiving":null}', "false", '{"autoChats":null,"profiles":[]}']]);
    for (const suffix of [', "shareAllowAuto":true', ', "shareAllowAuto":1', ', "shareAllowAuto":null', '']) {
      const json = '{"profiles":[null]' + suffix + '}';
      put(json);
      assert.deepEqual(parts(), [["{}", "{}", "{}", "true", JSON.stringify(JSON.parse(json))]]);
    }
    put("broken");
    assert.deepEqual(parts(), []);
    assert.deepEqual(sql.all("SELECT address FROM station_part_profiles WHERE address='w/a'"), []);
    put("{}");
    assert.deepEqual(parts(), [["{}", "{}", "{}", "false", "{}"]]);
  } finally { runner.shutdown(); }
});

test("hot_overview_updates_do_not_rewrite_station_part_profiles_and_profile_updates_do_not_rewrite_station_part", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const base = {
      counts: { running: 1 },
      disk: { freeBytes: 94 * 1024 ** 3, totalBytes: 1858 * 1024 ** 3 },
      profiles: [{ id: "p1", name: "Claude", models: ["claude-sonnet-5-5"], extra: "x".repeat(4000) }],
      connects: [{ id: "c1", kind: "slack" }],
      mesh: { name: "station-a" },
    };
    data.set({ topic: "overview", station: "w/a" }, base);
    await run(data.written);

    db().inner.exec(`
      CREATE TEMP TABLE _t_sp (n INTEGER);
      CREATE TEMP TRIGGER _t_sp_upd AFTER UPDATE ON station_part BEGIN INSERT INTO _t_sp VALUES (1); END;
      CREATE TEMP TABLE _t_spp (n INTEGER);
      CREATE TEMP TRIGGER _t_spp_upd AFTER UPDATE ON station_part_profiles BEGIN INSERT INTO _t_spp VALUES (1); END;
    `);

    // Hot field changes (counts.running, disk.freeBytes) touch station_part, never station_part_profiles.
    data.set({ topic: "overview", station: "w/a" }, { ...base, counts: { running: 3 }, disk: { freeBytes: 93 * 1024 ** 3, totalBytes: 1858 * 1024 ** 3 } });
    await run(data.written);
    assert.equal(db().all("SELECT count(*) FROM _t_sp")[0]![0], 1, "hot update updates station_part");
    assert.equal(db().all("SELECT count(*) FROM _t_spp")[0]![0], 0, "hot update leaves station_part_profiles untouched");

    // Profile change updates station_part_profiles and leaves station_part untouched.
    data.set({ topic: "overview", station: "w/a" }, {
      ...base,
      counts: { running: 3 },
      disk: { freeBytes: 93 * 1024 ** 3, totalBytes: 1858 * 1024 ** 3 },
      profiles: [{ id: "p1", name: "Claude Renamed", models: ["claude-sonnet-5-5"], extra: "x".repeat(4000) }],
    });
    await run(data.written);
    assert.equal(db().all("SELECT count(*) FROM _t_sp")[0]![0], 1, "profile-only update leaves station_part untouched");
    assert.equal(db().all("SELECT count(*) FROM _t_spp")[0]![0], 1, "profile-only update updates station_part_profiles");
    assert.equal((data.overviewProfile("w/a", "p1") as J)?.name, "Claude Renamed");
  } finally { runner.shutdown(); }
});

test("a station's whitelist turned on, or its shares able to follow it, alone reaches the profiles' part", async () => {
  const { data, open, runner } = fresh();
  await open();
  try {
    const base = { profiles: [{ id: "p1", name: "Claude" }], sharing: true, mesh: { name: "station-a" }, autoChats: { enabled: false, canEdit: true } };
    data.set({ topic: "overview", station: "w/a" }, base);
    await run(data.written);
    assert.equal((data.overviewProfiled("w/a") as J)?.autoChats?.enabled, false);
    // (only `autoChats` changed: nothing else the profiles read)
    data.set({ topic: "overview", station: "w/a" }, { ...base, autoChats: { enabled: true, canEdit: true } });
    await run(data.written);
    assert.equal((data.overviewProfiled("w/a") as J)?.autoChats?.enabled, true, "the whitelist turned on reaches the part");
    // (only `shareAllowAuto` changed)
    data.set({ topic: "overview", station: "w/a" }, { ...base, autoChats: { enabled: true, canEdit: true }, shareAllowAuto: true });
    await run(data.written);
    assert.equal((data.overviewProfiled("w/a") as J)?.shareAllowAuto, true, "a share able to follow it reaches the part");
  } finally { runner.shutdown(); }
});

test("chat_agent_trigger_skips_delete_rewrite_when_agents_unchanged", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const row = {
      id: "c1",
      session: "s1",
      thread: 1,
      title: "Chat 1",
      agents: [{ key: "s1", name: "a1" }, { key: "s2", name: "a2" }],
    };
    data.set(rows("w/a"), [row]);
    await run(data.written);

    db().inner.exec(`
      CREATE TEMP TABLE _t_ca_del (n INTEGER);
      CREATE TEMP TRIGGER _t_ca_del_t AFTER DELETE ON chat_agent BEGIN INSERT INTO _t_ca_del VALUES (1); END;
    `);
    const rowidBefore = db().all("SELECT rowid FROM chat WHERE station = 'w/a' AND id = 'c1'")[0]![0];

    // Updating title/preview with identical agents keeps rowid (ON CONFLICT DO UPDATE) and deletes 0 chat_agent rows.
    data.putChat("w/a", { ...row, title: "Chat 1 updated" });
    await run(data.written);
    assert.equal(db().all("SELECT rowid FROM chat WHERE station = 'w/a' AND id = 'c1'")[0]![0], rowidBefore, "putChat preserves rowid");
    assert.equal(db().all("SELECT count(*) FROM _t_ca_del")[0]![0], 0, "unchanged agents cause 0 chat_agent deletes");
    assert.deepEqual(db().all("SELECT session FROM chat_agent WHERE station = 'w/a' AND id = 'c1' ORDER BY session").map((r) => r[0]), ["s1", "s2"]);

    // Updating an agent's running flag without changing agent keys also deletes 0 chat_agent rows.
    data.putChat("w/a", { ...row, agents: [{ key: "s1", name: "a1", running: true }, { key: "s2", name: "a2" }] });
    await run(data.written);
    assert.equal(db().all("SELECT rowid FROM chat WHERE station = 'w/a' AND id = 'c1'")[0]![0], rowidBefore, "putChat preserves rowid on agent state change");
    assert.equal(db().all("SELECT count(*) FROM _t_ca_del")[0]![0], 0, "same agent keys cause 0 chat_agent deletes");

    // Replacing s2 with s3 deletes only s2 and inserts s3.
    data.putChat("w/a", { ...row, agents: [{ key: "s1", name: "a1" }, { key: "s3", name: "a3" }] });
    await run(data.written);
    assert.equal(db().all("SELECT count(*) FROM _t_ca_del")[0]![0], 1, "removed agent deleted once");
    assert.deepEqual(db().all("SELECT session FROM chat_agent WHERE station = 'w/a' AND id = 'c1' ORDER BY session").map((r) => r[0]), ["s1", "s3"]);

    // A legacy in-place UPDATE of json (leaving `made` untouched) still fires chat_made_set and marks `made = NULL`.
    db().inner.exec(`UPDATE chat SET json = json_set(json, '$.title', 'legacy title') WHERE station = 'w/a' AND id = 'c1'`);
    const afterLegacy = db().all("SELECT title, made FROM chat WHERE station = 'w/a' AND id = 'c1'")[0]!;
    assert.deepEqual(afterLegacy, ["legacy title", null], "legacy json UPDATE still fires chat_made_set");
  } finally { runner.shutdown(); }
});

test("transcriptOverBudget_flags_unshown_transcripts_while_those_that_may_not_go_exceed_cap", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 128 * 1024 });
  await run(data.open(["s1"]));
  try {
    assert.equal(data.transcriptOverBudget("w/a", "bg"), false, "under budget initially");
    const big = "字".repeat(4000);
    // (a chat's messages past it count nothing)
    for (let t = 1; t <= 5; t++) {
      data.putItems("entry", "w/a", String(t), Array.from({ length: 10 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text: `${t} ${big}`, at: i }] as [number, J]));
    }
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.transcriptOverBudget("w/a", "bg"), false, "messages take no room of the transcripts'");
    host.advance(15_000);
    data.opened("transcript", "w/a", "pin", true);
    data.putItems("transcript", "w/a", "pin", Array.from({ length: 40 }, (_, i) => [i, { text: `${i} ${big}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.transcriptOverBudget("w/a", "bg"), true, "unshown transcript flagged over budget");
    data.opened("transcript", "w/a", "bg", true);
    assert.equal(data.transcriptOverBudget("w/a", "bg"), false, "shown transcript never flagged over budget");
    data.opened("transcript", "w/a", "bg", false);
  } finally { runner.shutdown(); }
});

test("an_older_core_s_drop_trigger_and_whole_made_index_leave_no_profiles_behind_and_no_partial_index_under_its_name", async () => {
  const { data, open, db, again, runner } = fresh();
  await open();
  try {
    data.set({ topic: "overview", station: "w/a" }, { counts: { running: 1 }, profiles: [{ id: "p1", name: "Claude" }] });
    await run(data.written);
    assert.equal(db().all("SELECT count(*) FROM station_part_profiles WHERE address = 'w/a'")[0]![0], 1);
    assert.deepEqual(db().all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('chat_made', 'chat_unmade')").map((r) => r[0]), ["chat_unmade"]);
    // A core from before the profiles' table opens it: its own `station_part_drop` and `chat_made` in place of these.
    db().inner.exec(`
      DROP TRIGGER station_part_drop;
      CREATE TRIGGER station_part_drop AFTER DELETE ON station WHEN old.kind = 'overview' BEGIN DELETE FROM station_part WHERE address = old.address; END;
      CREATE INDEX IF NOT EXISTS chat_made ON chat (made);
      DELETE FROM station WHERE address = 'w/a' AND kind = 'overview';
    `);
    assert.equal(db().all("SELECT count(*) FROM station_part_profiles WHERE address = 'w/a'")[0]![0], 0, "the profiles went with the overview");
    await again();
    assert.deepEqual(db().all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('chat_made', 'chat_unmade')").map((r) => r[0]), ["chat_unmade"]);
  } finally { runner.shutdown(); }
});

test("a skipped transcript edit drops the stale suffix in the same commit as the stream cursor", async () => {
  const { data, open, again, db, runner } = fresh();
  await open();
  try {
    data.putItems("transcript", "w/a", "bg", [[0, "first"], [1, "old"], [2, "last"]]);
    await run(data.written);
    await run(data.roomGivenBack);
    db().statements.length = 0;
    data.skipTranscript("w/a", "bg", 3, 5);
    assert.equal(db().writes().length, 0, "a skipped append leaves the cache alone");
    data.skipTranscript("w/a", "bg", 1, 3);
    data.put("heard", "w/a", "run.3");
    assert.equal(db().commits(), 0);
    await run(data.written);
    assert.equal(db().commits(), 1);
    const reopened = await again();
    assert.deepEqual([...reopened.logRange("transcript", "w/a", "bg", 0, 2).values()], ["first"]);
    assert.equal(reopened.record("heard", "w/a"), "run.3");
  } finally { runner.shutdown(); }
});

test("a_cursor_and_unread_transcripts_are_written_at_once_and_committed_once_with_what_they_came_with", async () => {
  const { data, open, db, host, runner } = fresh();
  await open();
  try {
    // (what opening began is over: a write that may wait joins a burst under way, and giving room back commits one)
    await run(data.written);
    await run(data.roomGivenBack);
    db().statements.length = 0;
    data.put("heard", "w/a", "run.1");
    data.put("heard", "w/a", "run.2");
    data.put("heard", "w/a", "run.3");
    data.putItemsSoon("w/a", "bg1", [[0, { text: "a" }]]);
    data.putItemsSoon("w/a", "bg1", [[1, { text: "b" }]]);
    data.putItemsSoon("w/a", "bg1", [[2, { text: "c" }]]);
    await flush();
    // In SQLite at once, so every read is of the one place (none of them made of a copy in memory).
    assert.equal(data.record("heard", "w/a"), "run.3");
    assert.equal(db().all("SELECT count(*) FROM transcript WHERE station = 'w/a' AND session = 'bg1'")[0]![0], 3);
    assert.deepEqual(data.logSpan("transcript", "w/a", "bg1"), { min: 0, max: 2, count: 3 });
    assert.deepEqual(data.logRange("transcript", "w/a", "bg1", 0, 2).get(1), { text: "b" });
    assert.equal(db().commits(), 0, "no commit asked for by these alone");
    await host.time.pass(TRANSCRIPT_FLUSH_MS);
    await flush();
    assert.equal(db().commits(), 1, "one commit: the cursor is in the write of what its events changed");
    await host.time.pass(HEARD_FLUSH_MS);
    await flush();
    assert.equal(db().commits(), 1, "nothing left to commit");

    // A write that may not wait takes those waiting with it, at once.
    data.put("heard", "w/a", "run.4");
    data.putItemsSoon("w/a", "bg1", [[3, { text: "d" }]]);
    data.set({ topic: "overview", station: "w/a" }, { counts: { running: 1 } });
    await flush();
    assert.equal(db().commits(), 2);
    assert.equal(db().statements.filter((q) => q === "BEGIN IMMEDIATE").length, 2);

    // What is shown is committed as before, and so is what `written` waits for.
    data.opened("transcript", "w/a", "bg2", true);
    data.putItemsSoon("w/a", "bg2", [[0, { text: "x" }]]);
    await flush();
    assert.equal(db().commits(), 3, "a shown transcript does not wait");
    data.opened("transcript", "w/a", "bg2", false);
    data.put("heard", "w/a", "run.5");
    await run(data.written);
    assert.equal(db().commits(), 4, "`written` does not wait for the wait to end");
  } finally { runner.shutdown(); }
});

test("a_cursor_is_never_committed_before_a_transcript_item_its_events_brought", async () => {
  const { data, open, db, host, runner } = fresh();
  await open();
  try {
    // (what opening began is over: a write that may wait joins a burst under way, and giving room back commits one)
    await run(data.written);
    await run(data.roomGivenBack);
    db().statements.length = 0;
    data.put("heard", "w/a", "run.10");
    await host.time.pass(HEARD_FLUSH_MS - 500);
    await flush();
    assert.equal(db().commits(), 0);
    // An item and the cursor past it, half a second before the cursor's wait ends.
    data.putItemsSoon("w/a", "bg", [[0, { text: "late" }]]);
    data.put("heard", "w/a", "run.11");
    await host.time.pass(500);
    await flush();
    assert.equal(db().commits(), 1);
    const at = db().statements.lastIndexOf("COMMIT");
    const burst = db().statements.slice(db().statements.lastIndexOf("BEGIN IMMEDIATE"), at);
    assert.ok(burst.some((q) => /INTO transcript/.test(q)) && burst.some((q) => /INTO workspace_pref/.test(q)), "one transaction holds both, whenever it is committed");
  } finally { runner.shutdown(); }
});

test("a_session_removed_takes_the_items_still_waiting_and_none_come_back", async () => {
  const { data, open, db, host, runner } = fresh();
  await open();
  try {
    data.putItemsSoon("w/a", "gone", [[0, { text: "a" }]]);
    data.dropSession("w/a", "gone");
    assert.deepEqual(data.logNumbers("transcript", "w/a", "gone"), []);
    await host.time.pass(TRANSCRIPT_FLUSH_MS);
    await flush();
    assert.equal(db().all("SELECT count(*) FROM transcript WHERE station = 'w/a' AND session = 'gone'")[0]![0], 0);
  } finally { runner.shutdown(); }
});

test("what_waits_is_in_the_database_of_the_account_that_heard_it_when_the_workspace_goes_to_another", async () => {
  const owners: Record<string, string[]> = { s1: ["w"], s2: [] };
  const { data, open, db, host, runner } = fresh(owners);
  await open();
  try {
    data.put("heard", "w/a", "s1-only.5");
    data.putItemsSoon("w/a", "bg", [[0, { text: "a" }]]);
    owners.s1 = [];
    owners.s2 = ["w"];
    await host.time.pass(HEARD_FLUSH_MS);
    await run(data.written);
    assert.equal(db("s2").all("SELECT count(*) FROM workspace_pref WHERE key = 'heard:w/a'")[0]![0], 0, "no cursor of another account's stream");
    assert.equal(db("s2").all("SELECT count(*) FROM transcript")[0]![0], 0);
    assert.equal(data.record("heard", "w/a"), undefined);
  } finally { runner.shutdown(); }
});

test("a_database_only_read_shows_nothing_it_cannot_keep", async () => {
  const { host, runner } = fresh();
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  sql.exec("PRAGMA user_version = 99; CREATE TABLE workspace_pref (workspace TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (workspace, key)); CREATE TABLE transcript (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, session, i));");
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  try {
    data.put("heard", "w/a", "phantom.1");
    data.putItemsSoon("w/a", "bg", [[0, { text: "a" }]]);
    assert.equal(data.record("heard", "w/a"), undefined);
    assert.deepEqual(data.logNumbers("transcript", "w/a", "bg"), []);
  } finally { runner.shutdown(); }
});

test("opening_a_transcript_writes_nothing_and_a_long_one_is_not_read_again_for_an_item_put_on_it", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    data.putItems("transcript", "w/a", "long", Array.from({ length: 1000 }, (_, i) => [i, { text: String(i) }] as [number, J]));
    await run(data.written);
    const held = data.logNumbers("transcript", "w/a", "long");
    const before = work.logNumbers;
    db().reads.length = 0;
    data.putItemsSoon("w/a", "long", [[1000, { text: "new" }]]);
    assert.equal(data.logNumbers("transcript", "w/a", "long"), held, "the index it had, the number put on its end");
    assert.equal(held.length, 1001);
    assert.equal(work.logNumbers, before, "no number read of SQLite again");
    assert.ok(!db().reads.some((q) => /SELECT i FROM transcript/.test(q)));
    db().statements.length = 0;
    data.opened("transcript", "w/a", "long", true);
    data.logSpan("transcript", "w/a", "long");
    data.slackSaid("w/a", "long");
    assert.deepEqual(db().statements, [], "showing it runs no statement that writes");
    data.opened("transcript", "w/a", "long", false);
  } finally { runner.shutdown(); }
});

test("a_transcript_whose_slack_messages_a_chat_shows_is_not_left_for_want_of_room_and_room_again_is_told", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 128 * 1024 });
  await run(data.open(["s1"]));
  try {
    const again: boolean[] = [];
    data.onRoomAgain = (kept) => again.push(kept("w/a"));
    // Past its room by a transcript shown, which is not let go, no other there to let go.
    data.opened("transcript", "w/a", "pin", true);
    data.putItems("transcript", "w/a", "pin", Array.from({ length: 40 }, (_, i) => [i, { text: `${i} ${"字".repeat(4000)}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.transcriptOverBudget("w/a", "bg"), true);
    // A chat's page reads what its agent said in Slack, the agent's history not open.
    const stop = observe(() => void data.slackSaid("w/a", "bg"), () => {});
    assert.equal(data.transcriptOverBudget("w/a", "bg"), false, "read on a page: taken as it comes");
    assert.equal(data.transcriptOverBudget("w/a", "other"), true);
    stop();
    assert.deepEqual(again, []);
    // A history shown and closed meanwhile lets go of the wait before the next try, not of what is owed.
    data.opened("transcript", "w/a", "other", true);
    data.opened("transcript", "w/a", "other", false);
    data.putItems("transcript", "w/a", "pin", [], -1);
    await run(data.written);
    assert.equal(data.db("s1")!.transcriptsUsed(), 0, "what filled it is gone");
    assert.deepEqual(again, [true], "room again, told by the commit that made it, no log written and no time passed");
    data.set({ topic: "overview", station: "w/a" }, { counts: { running: 2 } });
    await run(data.written);
    assert.deepEqual(again, [true], "told once");
    assert.equal(data.transcriptOverBudget("w/a", "bg"), false);
  } finally { runner.shutdown(); }
});

test("a_transcript_let_go_for_room_is_taken_again_while_a_page_reads_what_it_said_in_slack_and_is_not_let_go_then", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 128 * 1024 });
  await run(data.open(["s1"]));
  try {
    const big = "字".repeat(4000);
    data.putItems("transcript", "w/a", "bg", Array.from({ length: 60 }, (_, i) => [i, { kind: "user", text: `${i} ${big}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.evicted("transcript", "w/a", "bg"), true, "past its room, not shown: let go");
    const stop = observe(() => void data.slackSaid("w/a", "bg"), () => {});
    assert.equal(data.evicted("transcript", "w/a", "bg"), false, "read on a page: the sync takes its items again");
    data.putItems("transcript", "w/a", "bg", Array.from({ length: 60 }, (_, i) => [i, { kind: "user", text: `${i} ${big}` }] as [number, J]));
    await host.time.pass(60_000, 10_000);
    data.putItems("entry", "w/a", "1", [[1, { n: 1, kind: "message", text: "a", at: 1 }]]);
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.logNumbers("transcript", "w/a", "bg").length, 60, "nothing a page reads is let go");
    stop();
  } finally { runner.shutdown(); }
});

for (const [how, at] of [
  ["no_transaction_could_begin", (q: string) => q === "BEGIN IMMEDIATE"],
  ["a_statement_failed_for_want_of_room", (q: string) => /INTO station /.test(q)],
  ["its_commit_failed", (q: string) => q === "COMMIT"],
] as const) {
  test(`a_cursor_is_not_kept_past_an_event_whose_write_was_lost_when_${how}_and_what_the_device_did_is`, async () => {
    const { data, open, db, runner } = fresh();
    await open();
    try {
      const heard = () => JSON.parse(String(db().all("SELECT json FROM workspace_pref WHERE key = 'heard:w/a'")[0]![0]));
      data.set({ topic: "overview", station: "w/a" }, { name: "before" });
      data.put("heard", "w/a", "abc.1");
      await run(data.written);
      await run(data.roomGivenBack);
      let fail = true;
      db().failing = (q) => {
        if (!at(q) || !fail) return null;
        fail = false;
        return new SqlError("database or disk is full", "full");
      };
      // One event: what it changed, then where the device is. Its write is lost.
      data.set({ topic: "overview", station: "w/a" }, { name: "after" });
      data.put("heard", "w/a", "abc.2");
      data.putLocal("outbox", "w/a", "1", { text: "x" });
      await run(data.written);
      await flush();
      await run(data.maintained);
      assert.equal(fail, false, "the failure happened");
      assert.equal(String(db().all("SELECT json FROM station WHERE address = 'w/a' AND kind = 'overview'")[0]![0]), '{"name":"before"}');
      assert.equal(heard(), "abc.1", "not past the event that was lost");
      assert.equal(db().all("SELECT count(*) FROM outbox WHERE station = 'w/a'")[0]![0], 1, "what the device did is kept");
      // Nor past it by a later event: the next core takes up from before what was lost.
      data.put("heard", "w/a", "abc.3");
      await run(data.written);
      assert.equal(heard(), "abc.1");
    } finally { runner.shutdown(); }
  });
}

test("a rolled-back burst reopens its stations and keeps other stations' cursors moving", async () => {
  const { data, db, open, host, runner } = fresh({ s1: ["w"], s2: ["v"] });
  const stations = ["w/a", "w/b", "w/c", "v/d"];
  const replays: string[][] = [];
  data.onReplay = (affected) => replays.push(stations.filter(affected));
  await open();
  try {
    const event = (station: string, n: number) => data.of(station)!.fromStation(station, () => {
      data.set(overview(station), { name: String(n) });
      data.put("heard", station, `abc.${n}`);
    });
    for (const station of stations) event(station, 1);
    await run(data.written);
    let fail = true;
    db("s1").failing = (sql) => {
      if (sql !== "COMMIT" || !fail) return null;
      fail = false;
      return new SqlError("database or disk is full", "full");
    };
    event("w/a", 2);
    event("w/b", 2);
    await run(data.written);
    for (const station of stations) event(station, 3);
    await run(data.written);
    assert.deepEqual(stations.map((station) => data.record("heard", station)), ["abc.1", "abc.1", "abc.3", "abc.3"]);
    await host.time.pass(1_500, 50);
    assert.deepEqual(replays, [["w/a", "w/b"]]);

    fail = true;
    data.putLocal("outbox", "w/a", "1", { text: "from this device" });
    await run(data.written);
    data.put("heard", "v/d", "abc.4");
    await run(data.written);
    assert.equal(data.record("heard", "v/d"), "abc.4");
    await host.time.pass(3_000, 50);
    assert.deepEqual(replays[1], ["w/a", "w/b", "w/c"], "an unattributed write affects only its account");
    assert.equal(db("s1").all("SELECT count(*) FROM outbox WHERE station = 'w/a'")[0]![0], 1);
  } finally {
    runner.shutdown();
  }
});

test("room_is_made_past_fifty_transcripts_a_page_reads_and_room_again_is_not_told_by_another_account_s_commit", async () => {
  const owners: Record<string, string[]> = { s1: ["w"], s2: ["v"] };
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  host.openDbHook = () => new NodeSql(new DatabaseSync(":memory:"), true);
  const data = new Data(host, runner, { owner: (ws) => Object.entries(owners).find(([, l]) => l.includes(ws))?.[0] ?? null, kept: 256 * 1024 });
  await run(data.open(["s1", "s2"]));
  try {
    // Fifty small transcripts a page reads, used before one large one nothing reads.
    const stops: (() => void)[] = [];
    for (let i = 0; i < 50; i++) {
      const id = `r${String(i).padStart(2, "0")}`;
      data.putItems("transcript", "w/a", id, [[0, { kind: "user", text: "a" }]]);
      stops.push(observe(() => void data.slackSaid("w/a", id), () => {}));
    }
    data.putItems("transcript", "w/a", "zz-large", Array.from({ length: 120 }, (_, i) => [i, { kind: "user", text: `${i} ${"字".repeat(4000)}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.logNumbers("transcript", "w/a", "zz-large").length, 0, "the one nothing reads is let go, though fifty before it are read");
    assert.equal(data.logNumbers("transcript", "w/a", "r00").length, 1);
    // Room owed in one account's database is not told as another's commits.
    const again: number[] = [];
    data.onRoomAgain = () => again.push(1);
    data.opened("transcript", "w/a", "pin", true);
    data.putItems("transcript", "w/a", "pin", Array.from({ length: 80 }, (_, i) => [i, { kind: "user", text: `${i} ${"字".repeat(4000)}` }] as [number, J]));
    await run(data.written);
    await host.time.pass(60_000, 10_000);
    data.putItems("entry", "w/a", "1", [[2, { n: 2, kind: "message", text: "b", at: 2 }]]);
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.transcriptOverBudget("w/a", "bg"), true);
    // (its room made in a burst not committed yet, which may still be rolled back)
    data.db("s1")!.soon(60_000, () => data.putItems("transcript", "w/a", "pin", [], -1));
    data.putItems("entry", "v/a", "1", [[1, { n: 1, kind: "message", text: "a", at: 1 }]]);
    await run(data.db("s2")!.written);
    assert.deepEqual(again, [], "another database's commit says nothing of this one");
    await run(data.written);
    assert.deepEqual(again, [1], "its own commit does");
    for (const stop of stops) stop();
  } finally { runner.shutdown(); }
});

test("db_used_caches_pragma_reads_across_repeated_over_budget_checks_and_invalidates_on_write", async () => {
  const { host, data, open, db, runner } = fresh({ s1: ["w"] });
  // Open with a tiny 1 MiB budget by reusing the same counted DB in a fresh Data with `kept: 1024 * 1024`.
  await open();
  const counted = db();
  const capped = new Data(host, runner, { owner: (ws) => (ws === "w" ? "s1" : null), kept: 128 * 1024 });
  await run(capped.open(["s1"]));
  try {
    // Fill past 128 KB with a shown transcript so `#keptUntil` is armed and `transcriptOverBudget` runs `db.used()`.
    capped.opened("transcript", "w/a", "pin", true);
    capped.putItems("transcript", "w/a", "pin", Array.from({ length: 40 }, (_, i) => [i, { text: `${i} ${"字".repeat(4000)}` }] as [number, J]));
    await run(capped.written);
    await host.time.pass(60_000, 10_000);
    capped.putItems("entry", "w/a", "1", [[2, { n: 2, kind: "message", text: "b", at: 2 }]]);
    await run(capped.written);
    await flush();

    // First over-budget check measures `used()`; the next 50 checks must run zero PRAGMA queries.
    assert.equal(capped.transcriptOverBudget("w/a", "bg0"), true);
    const pragmasBefore = counted.reads.filter((q) => q.startsWith("PRAGMA "));
    for (let i = 1; i <= 50; i++) assert.equal(capped.transcriptOverBudget("w/a", `bg${i}`), true);
    const pragmasAfter = counted.reads.filter((q) => q.startsWith("PRAGMA "));
    assert.deepEqual(pragmasAfter.slice(pragmasBefore.length), [], "repeated over-budget checks must hit cached used()");

    // After a write drops the DB back below budget, `used()` re-measures without re-querying `PRAGMA page_size`.
    const beforeWrite = counted.reads.length;
    capped.putItems("transcript", "w/a", "pin", [], -1);
    assert.equal(capped.transcriptOverBudget("w/a", "bg-after"), false);
    const afterWritePragmas = counted.reads.slice(beforeWrite).filter((q) => q.startsWith("PRAGMA "));
    assert.deepEqual(afterWritePragmas, ["PRAGMA page_count", "PRAGMA freelist_count"]);
  } finally { runner.shutdown(); }
});

test("job keys and missing agents stay in their own database, tied agents use ord then id", async () => {
  const { data, open, runner } = fresh({ s1: ["w1"], s2: ["w2"] });
  await open();
  try {
    const a = "w1/a", b = "w2/a", gone = "hidden/a";
    const row = (id: string, title: string) => ({ id, session: id, title, thread: 1, lastActiveAt: 1000, mine: true, agents: [{ key: id }, { key: "helper" }] });
    const queries: [string, string, string[][]][] = [];
    for (const station of [a, b]) {
      data.set(rows(station), [row("z", station), row("a", station)]);
      const sql = (data.of(station) as J).sql;
      const all = sql.all.bind(sql);
      sql.all = (q: string, params: J) => {
        if (q.includes("AS req_id") || q.includes("chat_agent AS a")) {
          queries.push([station, q.includes("chat_agent") ? "agent" : "named", JSON.parse(params[0])]);
        }
        return all(q, params);
      };
    }
    const batch = () => data.chatsOfJobs([[a, "z"], [a, "helper"], [a, "helper"], [b, "helper"], [b, "a"], [gone, "helper"]]);
    const check = () => {
      const found = batch();
      assert.equal(found(a, "z")?.title, a);
      assert.equal(found(b, "a")?.title, b);
      assert.equal(found(gone, "helper"), undefined);
      assert.equal(found(a, "helper")?.id, "z");
      assert.equal(found(b, "helper")?.title, b);
      const calls = queries.splice(0);
      assert.equal(calls.length, 4);
      for (const station of [a, b]) {
        const named = station === a ? [[a, "z"], [a, "helper"]] : [[b, "helper"], [b, "a"]];
        assert.deepEqual(calls.filter(([st]) => st === station), [
          [station, "named", named], [station, "agent", [[station, "helper"]]],
        ]);
      }
    };
    check();
    const stop = observe(check, (run) => run());
    stop();
    data.putChat(a, row("a", a), 0);
    assert.equal(batch()(a, "helper")?.id, "a");
  } finally { runner.shutdown(); }
});

test("job lookup removes a duplicate id hit only within the same request and archive side", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const st = "w/a";
    const row = (id: string, session: string, title: string) => ({ id, session, title, thread: 1, lastActiveAt: 1000, mine: true });
    data.set(rows(st), [row("alias", "same", "alias"), row("same", "same", "direct"), row("local", "other", "listed")]);
    data.set({ topic: "archivedRows", station: st }, [row("same", "same", "old"), row("other", "other", "archived")]);
    const sql = db();
    const all = sql.all.bind(sql);
    const hits: unknown[][] = [];
    sql.all = (q, params) => {
      const result = all(q, params);
      if (q.includes("AS req_id") && q.includes("c.mine")) {
        for (const r of result) {
          assert.equal(r.length, 7);
          hits.push([r[1], r[2], r[3]]);
        }
      }
      return result;
    };
    const found = data.chatsOfJobs([[st, "same"], [st, "alias"], [st, "other"], [st, "local"], [st, "same"]]);
    assert.deepEqual(hits.sort(), [
      [0, "alias", "alias"], [0, "alias", "same"], [0, "same", "same"], [1, "same", "same"],
      [0, "local", "local"], [0, "local", "other"], [1, "other", "other"],
    ].sort());
    for (const name of ["same", "alias", "other", "local"]) {
      const f = found(st, name)!;
      assert.deepEqual({ id: f.id, archived: f.archived, title: f.title }, data.chatTitled(st, name));
    }
    assert.equal(found(st, "same")!.title, "direct");
    assert.equal(found(st, "other")!.title, "listed");
  } finally { runner.shutdown(); }
});

test("multi_db_station_grouping_and_overlay_detection_work_across_accounts", async () => {
  const { host, runner } = fresh({ s1: ["w1"], s2: ["w2"] });
  const data = new Data(host, runner, {
    owner: (ws) => (ws === "w1" ? "s1" : ws === "w2" ? "s2" : null),
    derive: { tone: (r) => (r.unread === true && r.mine === true ? "done" : null), asks: () => false, state: () => null, watched: () => false },
  });
  await run(data.open(["s1", "s2"]));
  try {
    const stations = ["w1/a", "w1/b", "w2/a", "w2/b", "missing/z"];
    for (const [i, st] of stations.slice(0, 4).entries()) {
      data.set(rows(st), [
        { id: `c${i}-1`, thread: i + 1, title: `Chat ${st}`, lastActiveAt: 100 + i, unread: i % 2 === 0, mine: true },
        { id: `c${i}-2`, thread: i + 10, title: `Chat ${st} second`, lastActiveAt: 200 + i, unread: false, mine: true },
      ]);
      data.set(overview(st), { profiles: [{ id: "p1", models: ["m1", "m2"], named: ["m1", "m2"] }] });
      data.putItems("entry", st, String(i + 1), [[1, { n: 1, kind: "message", text: `needle in ${st}`, at: 500 + i }]]);
    }
    await run(data.written);

    assert.equal(data.chatCount(stations), 8);
    assert.equal(data.chatHead(stations, 10).length, 8);
    assert.equal(data.listHead(stations, 10, false, new Map()).length, 8);
    assert.deepEqual(data.marked(stations).map(([st, r]) => `${st}:${r.id}`).sort(), ["w1/a:c0-1", "w2/a:c2-1"]);
    assert.deepEqual(data.findSaid(stations, ["needle"], 10).map((f) => f.station), ["w2/b", "w2/a", "w1/b", "w1/a"]);

    data.beginModels("w1/a", "p1", ["m1"]);
    assert.deepEqual((data.shown(overview("w1/a")) as J).profiles[0].models, ["m1"]);
    assert.deepEqual((data.shown(overview("w1/b")) as J).profiles[0].models, ["m1", "m2"]);
    assert.deepEqual((data.shown(overview("w2/a")) as J).profiles[0].models, ["m1", "m2"]);
    data.endModels("w1/a", "p1");
    assert.deepEqual((data.shown(overview("w1/a")) as J).profiles[0].models, ["m1", "m2"]);
  } finally { runner.shutdown(); }
});

test("setThreads_batches_existing_row_reads_for_full_and_incremental_updates", async () => {
  const { data, open, db, runner } = fresh({ s1: ["w"] });
  await open();
  try {
    const mk = (id: number, title: string, sessionsList: string[] = [`k${id}`]): J => ({
      id,
      title,
      surface: "chat",
      createdAt: id,
      lastMessage: { createdAt: id },
      sessions: sessionsList.map((session) => ({ session })),
      last: id,
      read: 0,
      unread: 0,
    });

    const initial = Array.from({ length: 80 }, (_, i) => mk(i + 1, `t${i + 1}`, [`k${i + 1}`, `shared${i + 1}`]));
    data.set(threads("w/a"), initial);
    await run(data.written);

    const counted = db();
    // Pre-existing unlisted thread 999 with member old-m that will be re-listed with new-m only.
    counted.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, surface, first_member, json) VALUES (?, ?, 0, 1, 0, 0, 1, 1, 'chat', 'old-m', ?)",
      ["w/a", 999, JSON.stringify({ id: 999, title: "archived", surface: "chat", createdAt: 1, lastMessage: { createdAt: 1 }, sessions: [{ session: "old-m" }] })],
    );
    counted.run("INSERT INTO thread_member (station, session, thread) VALUES (?, ?, ?)", ["w/a", "old-m", 999]);

    const told: Topic[] = [];
    data.onChange((topic) => told.push(topic));

    // Full refresh: 75 unchanged/updated (10 changed titles), 5 dropped (76..80), 1 re-listed (999) + 4 brand new (101..104).
    const next = [
      ...initial.slice(0, 10).map((t) => mk(t.id, `${t.title}-edited`, [`k${t.id}`])),
      ...initial.slice(10, 75),
      mk(999, "restored", ["new-m"]),
      ...Array.from({ length: 4 }, (_, i) => mk(101 + i, `new${i}`)),
    ];
    const readsBeforeFull = counted.reads.length;
    data.set(threads("w/a"), next);
    const fullThreadSelects = counted.reads.slice(readsBeforeFull).filter((q) => /\bFROM\s+(?:json_each\(\?\)\s+AS\s+k\s+CROSS\s+JOIN\s+)?thread\b/i.test(q));
    assert.ok(fullThreadSelects.length <= 2, `expected <= 2 thread SELECTs for full setThreads, got ${fullThreadSelects.length}: ${fullThreadSelects.join(" | ")}`);
    await run(data.written);

    const members999 = counted.all("SELECT session FROM thread_member WHERE station = ? AND thread = ? ORDER BY session", ["w/a", 999]).map((r) => r[0]);
    assert.deepEqual(members999, ["new-m"], "re-listed thread replaces old member with new member");
    assert.ok(told.some((t) => t.topic === "session" && t.key === "old-m"), "removed member of re-listed thread is notified");
    assert.ok(told.some((t) => t.topic === "session" && t.key === "k80"), "member of unlisted thread is notified");

    // Incremental refresh with changed subset: 10 changed + 10 newly unlisted (66..75), with cache cleared for unlisted check.
    told.length = 0;
    const incremental = [
      ...next.slice(0, 10).map((t) => mk(t.id, `${t.title}-v2`, [`k${t.id}`])),
      ...next.slice(10, 65),
      ...next.slice(75),
    ];
    const readsBeforeInc = counted.reads.length;
    data.db("s1")!.setThreads("w/a", incremental, 2, new Set(Array.from({ length: 10 }, (_, i) => String(i + 1))));
    const incThreadSelects = counted.reads.slice(readsBeforeInc).filter((q) => /\bFROM\s+(?:json_each\(\?\)\s+AS\s+k\s+CROSS\s+JOIN\s+)?thread\b/i.test(q));
    assert.ok(incThreadSelects.length <= 3, `expected <= 3 thread SELECTs for incremental setThreads, got ${incThreadSelects.length}: ${incThreadSelects.join(" | ")}`);
    await run(data.written);
    assert.ok(told.some((t) => t.topic === "session" && t.key === "k75"), "member of incrementally unlisted thread is notified");
    assert.equal((data.get(threads("w/a")) as J[]).length, incremental.length);
  } finally { runner.shutdown(); }
});

test("removing a disabled hand-added model does not optimistically put it back into models", async () => {
  const { data, open, runner } = fresh();
  await open();
  try {
    data.set({ topic: "overview", station: "w/a" }, {
      profiles: [{
        id: "p1",
        models: ["claude-opus-5-5"],
        named: ["custom-model"],
        disabledModels: ["custom-model"],
        check: { models: ["claude-opus-5-5"] },
      }],
    });
    await run(data.written);
    data.beginModels("w/a", "p1", { models: [], disabledModels: [] }, { models: [], disabledModels: [] });
    const shown = (data.shown({ topic: "overview", station: "w/a" }) as J).profiles[0];
    assert.deepEqual(shown.models, ["claude-opus-5-5"]);
    assert.deepEqual(shown.named, []);
    assert.equal(shown.disabledModels, undefined);
  } finally { runner.shutdown(); }
});

test("the_room_is_the_transcripts_alone_messages_past_it_let_none_go_and_one_let_go_keeps_every_chats_messages_read", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new Counted(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 64 * 1024 });
  await run(data.open(["s1"]));
  try {
    const big = "字".repeat(4000);
    // A chat's messages, many times the room, and a small transcript: nothing goes (a database measured whole let it go).
    data.putItems("transcript", "w/a", "small", [[0, { text: "one" }]]);
    for (let t = 1; t <= 8; t++) data.putItems("entry", "w/a", String(t), Array.from({ length: 10 }, (_, i) => [i + 1, { n: i + 1, kind: "message", text: `${t} ${big}`, at: i }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.ok(data.db("s1")!.used() > 64 * 1024 * 3, "the database is past the room many times");
    assert.equal(data.evicted("transcript", "w/a", "small"), false, "messages take none of the transcripts' room");
    // Read a chat's messages (held in memory after), then a large transcript goes for room: they are not read again.
    for (let t = 1; t <= 8; t++) assert.equal(data.logRange("entry", "w/a", String(t), 1, 10).size, 10);
    host.advance(15_000);
    data.putItems("transcript", "w/a", "large", Array.from({ length: 20 }, (_, i) => [i, { text: `${i} ${big}` }] as [number, J]));
    await run(data.written);
    await flush();
    await run(data.maintained);
    assert.equal(data.evicted("transcript", "w/a", "large"), true, "past its room by transcripts: let go");
    const reads = sql.reads.length;
    for (let t = 1; t <= 8; t++) assert.equal(data.logRange("entry", "w/a", String(t), 1, 10).size, 10);
    assert.deepEqual(sql.reads.slice(reads).filter((q) => /json/.test(q) && /\bentry\b/.test(q)), [], "every chat's messages read stay parsed: none read again");
  } finally { runner.shutdown(); }
});

test("letting_many_transcripts_go_counts_what_they_take_once_not_once_for_each", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new Counted(new NodeSql(new DatabaseSync(":memory:"), true));
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1", kept: 16 * 1024 });
  await run(data.open(["s1"]));
  try {
    const text = "字".repeat(2000);
    // Forty transcripts of some 2,000 characters each, five times the room: most of them go.
    for (let i = 0; i < 40; i++) data.putItems("transcript", "w/a", `k${String(i).padStart(2, "0")}`, [[0, { text }]]);
    const from = sql.reads.length;
    await run(data.written);
    // (a turn between each let go)
    for (let i = 0; i < 20; i++) await flush();
    const gone = Array.from({ length: 40 }, (_, i) => data.evicted("transcript", "w/a", `k${String(i).padStart(2, "0")}`)).filter(Boolean).length;
    assert.ok(gone >= 30, `${gone} let go`);
    const sums = sql.reads.slice(from).filter((q) => /sum\(bytes\)/.test(q) && /log_bytes/.test(q)).length;
    assert.ok(sums <= 2, `${sums} sums of every transcript's count for ${gone} let go`);
  } finally { runner.shutdown(); }
});

/// An account an older core wrote (the base schema alone, none of the tables, columns and triggers made at open), one
/// of its chats' documents broken JSON, its queued message and draft beside it (`dirty_db_test.pion`'s twin).
function olderWithBrokenChat(host: FakeHost, sub: string): void {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.sqls.set(dbName(sub), sql);
  sql.exec(MIGRATIONS[0]!);
  sql.exec(`PRAGMA user_version = ${VERSION}`);
  for (let i = 0; i < 4; i++) {
    const doc = i === 3 ? "{" : JSON.stringify({ id: `c-${i}`, session: `k-${i}`, thread: 100 + i, title: `Chat ${i}`, lastActiveAt: 2000 + i * 10 });
    sql.run("INSERT INTO chat (station, id, archived, ord, thread, session, last_active, unread, json) VALUES (?, ?, 0, ?, ?, ?, ?, 0, ?)",
      ["w/a", `c-${i}`, i, 100 + i, `k-${i}`, 2000 + i * 10, doc]);
  }
  sql.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["w/a", 101, JSON.stringify([{ id: "out-1", text: "queued while away" }])]);
  sql.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["w/a", 102, "{"]);
  sql.run("INSERT INTO draft (station, chat, json) VALUES (?, ?, ?)", ["w/a", "c-2", JSON.stringify({ text: "half written" })]);
  // (an unreadable outbox row's text set aside before: `docs.ts` `#outboxAside`)
  sql.run("INSERT INTO meta (key, value) VALUES (?, ?)", [outboxAsideKey("w/a", 103, "{"), "{"]);
}

test("an_account_whose_chat_document_is_broken_json_is_made_again_with_what_was_done_here_never_locked_out", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  olderWithBrokenChat(host, "s1");
  const before = host.sqls.get(dbName("s1"));
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  assert.deepEqual([...data.notes.values()], [], "the account opens on its file, not in memory this run");
  assert.notEqual(host.sqls.get(dbName("s1")), before, "made again, as a damaged one is");
  assert.deepEqual(host.reported.map((e) => e.name), ["LocalDbMadeAgain"]);
  assert.match(host.reported[0]!.message, /malformed JSON/);
  // What was done here is kept as it was, the unreadable outbox row's text too; the chats come again from the station.
  assert.deepEqual(host.rows(dbName("s1"), "SELECT thread, json FROM outbox ORDER BY thread"),
    [[101, JSON.stringify([{ id: "out-1", text: "queued while away" }])], [102, "{"]]);
  assert.deepEqual(data.locals("outbox").map(([, k, v]) => [k, Array.isArray(v)]), [["101", true], ["102", false]], "the unreadable row is not read as messages");
  assert.deepEqual(host.rows(dbName("s1"), "SELECT json FROM draft"), [[JSON.stringify({ text: "half written" })]]);
  assert.deepEqual(host.rows(dbName("s1"), "SELECT count(*) FROM chat"), [[0]]);
  assert.deepEqual(host.rows(dbName("s1"), "SELECT key, value FROM meta WHERE key LIKE 'outbox-aside:%'"), [[outboxAsideKey("w/a", 103, "{"), "{"]], "what was set aside is kept too");
  runner.shutdown();
});

test("an_outbox_row_that_cannot_be_read_is_set_aside_whole_never_written_over_by_the_next_message", async () => {
  for (const raw of ["{", JSON.stringify({ id: "out-0", text: "a lone object no core writes" })]) {
    const host = new FakeHost();
    const runner = new Runner(host.time.clock);
    const data = new Data(host, runner, { owner: () => "s1" });
    await run(data.open(["s1"]));
    host.sqls.get(dbName("s1"))!.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["w/a", 102, raw]);
    assert.deepEqual(data.locals("outbox").map(([, k, v]) => [k, v === undefined || !Array.isArray(v)]), [["102", true]], "read as no list, never thrown");
    data.putLocal("outbox", "w/a", "102", [{ id: "out-2", text: "sent after it" }]);
    await run(data.written);
    assert.deepEqual(host.rows(dbName("s1"), "SELECT json FROM outbox WHERE thread = 102"), [[JSON.stringify([{ id: "out-2", text: "sent after it" }])]]);
    assert.deepEqual(host.rows(dbName("s1"), "SELECT key, value FROM meta WHERE key LIKE 'outbox-aside:%'"), [[outboxAsideKey("w/a", 102, raw), raw]], "the unreadable text kept whole beside it");
    // (its last message confirmed: the row deleted, what was set aside stays)
    data.putLocal("outbox", "w/a", "102", undefined);
    await run(data.written);
    assert.equal(host.rows(dbName("s1"), "SELECT key FROM meta WHERE key LIKE 'outbox-aside:%'").length, 1);
    runner.shutdown();
  }
});

test("an_outbox_aside_key_is_the_pion_cores", () => {
  // (`dirty_db_test.pion` holds the same two)
  assert.equal(outboxAsideKey("w/a", 102, "{"), "outbox-aside:w/a:102:021fb596db81e6d0");
  assert.equal(outboxAsideKey("ws/st", 7, "中文"), "outbox-aside:ws/st:7:72726d8818f69306");
});

test("a_patch_of_a_station's_readings_alone_writes_and_reads_nothing_and_shows_them_over_the_overview_kept", async () => {
  const readings = (cpu: number, freeGb: number, formerly: string[] = []) => ({
    machine: { cpu, memory: cpu * 3 },
    disk: { freeBytes: freeGb * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
    processes: [{ name: "node", rssMb: cpu * 7 }],
    copies: { to: cpu, formerly },
  });
  for (const size of [50, 500]) {
    const { data, open, db, told, runner } = fresh();
    await open();
    try {
      const notes = Array.from({ length: size }, (_, i) => `note ${i} of what a station says of itself, long enough to weigh`);
      data.set(overview("w/a"), { id: "a", name: "Station A", notes, ...readings(1, 500) });
      await run(data.written);
      const kept = () => JSON.parse(String(db().all("SELECT json FROM station WHERE address = 'w/a' AND kind = 'overview'")[0]![0]));
      const before = db().statements.length;
      const reads = db().reads.length;
      told.length = 0;
      assert.equal(data.patchOverview("w/a", readings(2, 501), null), true);
      assert.equal(data.patchOverview("w/a", readings(3, 502), null), true);
      await run(data.written);
      assert.equal(db().statements.length, before, "nothing written");
      assert.equal(db().reads.length, reads, "nothing read: the overview kept is in memory");
      assert.ok(told.some((t) => t.topic === "overview" && t.station === "w/a"), "its overview told");
      assert.ok(!told.some((t) => t.topic.startsWith("$overview-")), "nothing made of the overview kept told");
      assert.deepEqual((data.get(overview("w/a")) as J).machine, { cpu: 3, memory: 9 }, "shown: the latest");
      assert.deepEqual(kept().machine, { cpu: 1, memory: 3 }, "kept: the readings of its last write");
      for (const k of ["machine", "disk", "processes", "copies"]) assert.ok(k in kept(), `an older core reads ${k} of what is kept`);
      // (anything else: written whole with the readings it says now)
      assert.equal(data.patchOverview("w/a", { ...readings(4, 502), name: "Station A, renamed" }, null), true);
      await run(data.written);
      assert.deepEqual(kept().machine, { cpu: 4, memory: 12 });
      assert.equal(kept().name, "Station A, renamed");
      // (a disk across its step, 50 GiB of 1000 under a tenth, is written; within it, not)
      const w1 = db().writes().length;
      data.patchOverview("w/a", readings(4, 50), null);
      await run(data.written);
      assert.ok(db().writes().length > w1, "a disk across its step is written");
      const w2 = db().writes().length;
      data.patchOverview("w/a", readings(4, 51), null);
      await run(data.written);
      assert.equal(db().writes().length, w2, "a disk within its step is not written");
      // (the stations a copy took the place of)
      data.patchOverview("w/a", readings(4, 51, ["w/old"]), null);
      await run(data.written);
      assert.deepEqual(kept().copies.formerly, ["w/old"]);
    } finally { runner.shutdown(); }
  }
});

test("a_reading_the_overview_kept_never_had_taken_off_again_is_not_shown", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    data.set(overview("w/a"), { id: "a", name: "Station A", machine: { cpu: 1 } });
    await run(data.written);
    const writes = db().writes().length;
    data.patchOverview("w/a", { machine: { cpu: 2 }, copies: { to: 1 } }, null);
    assert.deepEqual((data.get(overview("w/a")) as J).copies, { to: 1 }, "shown: its copies");
    data.patchOverview("w/a", null, ["copies"]);
    await run(data.written);
    assert.equal("copies" in (data.get(overview("w/a")) as J), false, "taken off: not shown");
    assert.deepEqual((data.get(overview("w/a")) as J).machine, { cpu: 2 });
    assert.deepEqual(db().writes().slice(writes).filter((w) => /station/.test(w)), [], "nothing written of the station");
  } finally { runner.shutdown(); }
});

test("cold chat lists keep the actual parts by account, with misses, rollback and a station removed", async () => {
  const { data, db, open, again, runner } = fresh({ s1: ["w1"], s2: ["w2"] });
  await open();
  const a = "w1/a", b = "w1/b", missing = "w1/missing", c = "w2/a", d = "w2/b";
  const stations = [a, b, a, missing, c, d, "other/x"];
  const doc = (running: number) => ({ counts: { running }, slackUsers: ["one", "two"] });
  try {
    for (const st of [a, b, c, d]) {
      data.set(rows(st), []);
      data.set(overview(st), doc(4));
    }
    data.set(overview(missing), doc(5));
    await run(data.written);
    const cold = await again();
    db().run("DELETE FROM station_part WHERE address = ?", [b]);
    const text = db().all("SELECT part FROM station_part WHERE address = ?", [a])[0]![0] as string;
    const reads: string[] = [];
    for (const account of ["s1", "s2"]) {
      const sql = db(account);
      const all = sql.all.bind(sql);
      sql.all = (q, params) => {
        if (q.includes("SELECT p.part FROM list")) reads.push(String(params![0]));
        return all(q, params);
      };
    }
    const before = { ...work };
    for (const st of stations) cold.listed(st, "chats", true);
    assert.deepEqual(reads, [a, b, missing, c, d]);
    assert.equal(workSince(before).overviewParts, 3);
    assert.equal(workSince(before).overviewPartChars, text.length * 3);
    assert.equal(cold.listed(missing, "chats"), false);
    assert.equal(cold.listed(b, "chats"), true);
    const part = cold.overviewPart(a);
    assert.deepEqual(part, JSON.parse(text));
    assert.ok(Object.isFrozen(part));
    assert.deepEqual(cold.overviewPart(b), part);
    assert.equal((cold.overviewPart(missing) as J).running, 5);
    const count = db().reads.length;
    for (const st of stations) cold.listed(st, "chats", true);
    assert.equal(cold.overviewPart(a), part);
    assert.equal(db().reads.length, count);
    cold.set(overview(a), doc(6));
    assert.equal((cold.overviewPart(a) as J).running, 6);
    assert.equal((cold.overviewPart(b) as J).running, 4);
    await run(cold.written);
    db().failing = (q) => {
      if (q !== "COMMIT") return null;
      db().failing = null;
      return new SqlError("database or disk is full", "full");
    };
    cold.set(overview(a), doc(9));
    assert.equal((cold.overviewPart(a) as J).running, 9);
    await flush();
    cold.listed(a, "chats", true);
    assert.equal((cold.overviewPart(a) as J).running, 6);
    cold.retain((st) => st !== a, null);
    await run(cold.written);
    assert.equal(cold.listed(a, "chats"), false);
    assert.equal(cold.overviewPart(a), undefined);
    assert.equal(cold.listed(b, "chats"), true);
  } finally { runner.shutdown(); }
});


test("cold chat lists join only two cold keys, retry errors and keep listed reactive", async () => {
  const { data, open, db, runner } = fresh();
  await open();
  try {
    const a = "w/a", b = "w/b", c = "w/c";
    const sql = db();
    const all = sql.all.bind(sql);
    let calls = 0;
    sql.all = (q, params) => {
      if (q.includes("SELECT p.part FROM list") && ++calls === 1) throw new Error("read failed");
      return all(q, params);
    };
    data.listed(a, "chats");
    data.overviewPart(b);
    assert.equal(data.listed(a, "chats", true), false);
    assert.equal(data.listed(b, "chats", true), false);
    assert.equal(calls, 0);
    assert.throws(() => data.listed(c, "chats", true), /read failed/);
    const history: boolean[] = [];
    const stop = observe(() => { history.push(data.listed(c, "chats", true)); }, (run) => run());
    data.set(rows(c), []);
    await run(data.written);
    stop();
    assert.deepEqual(history, [false, true]);
    assert.equal(calls, 2);
  } finally { runner.shutdown(); }
});
