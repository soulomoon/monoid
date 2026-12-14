// What opening a chat reads of SQLite beside its first values: the chats its links name (`named`, `namedMany`: of
// covering indexes alone, schema.ts ensureChatColumns `chat_session`, `chat_named_id`) and an agent's threads
// (sessions-threads.ts #detailThreads: each found by its key, never a walk of the station's threads).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AccountDb } from "../src/db/account.ts";
import { ensureChatColumns, migrate } from "../src/db/schema.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { chatDerive } from "../src/views/views.ts";
import { run } from "./run.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// A database's statements as they are run: what each read and with what.
class SeenSql implements Sql {
  readonly inner: NodeSql;
  readonly execs: string[] = [];
  readonly runs: string[] = [];
  readonly reads: [string, readonly SqlValue[]][] = [];
  constructor(inner: NodeSql) {
    this.inner = inner;
  }
  exec(sql: string): void {
    this.execs.push(sql);
    this.inner.exec(sql);
  }
  run(sql: string, params?: readonly SqlValue[]): number {
    this.runs.push(sql);
    return this.inner.run(sql, params);
  }
  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    this.reads.push([sql, params ?? []]);
    return this.inner.all(sql, params);
  }
  close(): void {}
  reset(): void {
    this.execs.length = 0;
    this.runs.length = 0;
    this.reads.length = 0;
  }
}

const indexSql = (sql: Sql, name: string): string | undefined => {
  const r = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [name])[0];
  return r === undefined ? undefined : String(r[0]);
};
const derive = () => ({ state: null, watched: false });

test("a_database_from_before_gets_covering_chat_session_chat_thread_and_chat_named_id_and_opens_again_with_nothing_written", () => {
  const inner = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(inner);
  // (as the first schema made it, which every core still makes where it is missing)
  assert.match(indexSql(inner, "chat_session")!, /ON chat \(station, session\)$/);
  assert.match(indexSql(inner, "chat_thread")!, /ON chat \(station, thread\) WHERE/);
  assert.equal(indexSql(inner, "chat_named_id"), undefined);
  ensureChatColumns(inner, derive);
  assert.match(indexSql(inner, "chat_thread")!, /\(station, thread, archived, ord, id\) WHERE thread IS NOT NULL/);
  assert.match(indexSql(inner, "chat_session")!, /\(station, session, archived, ord, id, title, thread, mine, archived_mark\)/);
  assert.match(indexSql(inner, "chat_named_id")!, /\(station, archived, id, ord, title, thread, mine, archived_mark\)/);

  // Opened again: read only, no transaction, nothing made.
  const seen = new SeenSql(inner);
  ensureChatColumns(seen, derive);
  assert.deepEqual(seen.execs, [], "a steady open runs no transaction or DDL");
  assert.deepEqual(seen.runs, []);

  // An older core opens it: makes `chat_session` where it is missing, as its schema says. This one makes it again
  // covering, and `chat_named_id` where that core dropped nothing.
  inner.exec("DROP INDEX chat_session; CREATE INDEX chat_session ON chat (station, session); DROP INDEX chat_thread; CREATE INDEX chat_thread ON chat (station, thread) WHERE thread IS NOT NULL; DROP INDEX chat_named_id");
  seen.reset();
  ensureChatColumns(seen, derive);
  assert.ok(seen.execs.some((s) => /DROP INDEX chat_session/.test(s)), "the narrow chat_session is made again");
  assert.ok(seen.execs.some((s) => /DROP INDEX chat_thread/.test(s)), "the narrow chat_thread is made again");
  assert.match(indexSql(inner, "chat_session")!, /archived_mark\)$/);
  assert.match(indexSql(inner, "chat_thread")!, /archived, ord, id\)/);
  assert.ok(indexSql(inner, "chat_named_id") !== undefined);
  seen.reset();
  ensureChatColumns(seen, derive);
  assert.deepEqual(seen.execs, []);
  assert.deepEqual(seen.runs, []);

  // Covering but as it was made before it kept a session's chats in their order (`id` before `ord`, beside which the
  // Pion core kept `chat_session_order`): made again so ordered, once.
  inner.exec("DROP INDEX chat_session; CREATE INDEX chat_session ON chat (station, session, archived, id, ord, title, thread, mine, archived_mark)");
  seen.reset();
  ensureChatColumns(seen, derive);
  assert.ok(seen.execs.some((s) => /DROP INDEX chat_session/.test(s)), "the unordered chat_session is made again");
  assert.match(indexSql(inner, "chat_session")!, /\(station, session, archived, ord, id, title, thread, mine, archived_mark\)$/);
  assert.match(inner.all("EXPLAIN QUERY PLAN SELECT station, archived, id, title FROM chat WHERE station = ? AND session = ? AND archived = 0 ORDER BY ord, id LIMIT 1", ["s", "x"]).map((r) => String(r[3])).join(" | "), /^SEARCH chat USING COVERING INDEX chat_session \(station=\? AND session=\? AND archived=\?\)$/, "a chat found by its session in its order: no sort");
  seen.reset();
  ensureChatColumns(seen, derive);
  assert.deepEqual(seen.execs, []);
  assert.deepEqual(seen.runs, []);
});

const thread = (id: number, sortAt: number, createdAt: number, sessions: string[]): J => ({
  id,
  createdAt,
  lastMessage: { createdAt: sortAt },
  sessions: sessions.map((session) => ({ session })),
});

test("an_agents_threads_are_those_it_is_a_member_of_and_those_its_detail_named_each_once_in_order_by_their_keys", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const inner = new NodeSql(new DatabaseSync(":memory:"), true);
  const seen = new SeenSql(inner);
  const st = "ws/st";
  try {
    const first = new AccountDb("s1", "account-s1", seen, runner, chatDerive);
    // Listed threads: 1, 5, 6 of a1; 4 of b1; 7 of nobody here (one of many the station has).
    first.setThreads(st, [
      thread(1, 100, 1, ["a1"]),
      thread(4, 400, 4, ["b1"]),
      thread(5, 300, 20, ["a1"]),
      thread(6, 300, 20, ["a1"]),
      thread(7, 500, 7, ["z9"]),
    ], 1000);
    // a1's detail names 2 (also of a1: once), 3 (not of a1) and 999, gone since.
    first.setDetail(st, "a1", { key: "a1", threads: [thread(2, 300, 10, ["a1"]), thread(3, 200, 3, []), thread(999, 50, 1, [])] });
    first.dropThread(st, 999);
    first.setDetail(st, "b1", { key: "b1", threads: [] });
    first.setDetail(st, "c1", { key: "c1", threads: [thread(3, 200, 3, [])] });
    first.setDetail(st, "d1", { key: "d1", threads: [] });
    await run(first.written);
    first.close();

    // Read cold: a database opened again, nothing of it cached.
    const again = new AccountDb("s1", "account-s1", seen, runner, chatDerive);
    const ids = (key: string): number[] => (again.detail(st, key) as J).threads.map((t: J) => t.id);
    seen.reset();
    // sort_at DESC, created_at DESC, id DESC; 2 once; 999 and 4, 7 not.
    assert.deepEqual(ids("a1"), [6, 5, 2, 3, 1]);
    const asked = seen.reads.filter(([s]) => /FROM json_each\(\?\) AS k CROSS JOIN thread AS t/.test(s));
    assert.ok(asked.length > 0, "a1's threads are read by their keys");
    for (const [s, params] of asked) {
      const plan = inner.all(`EXPLAIN QUERY PLAN ${s}`, params).map((r) => String(r[3])).join("\n");
      assert.match(plan, /SEARCH t USING (?:INDEX|PRIMARY KEY) sqlite_autoindex_thread_1 \(station=\? AND id=\?\)/, plan);
      assert.doesNotMatch(plan, /\(station=\?\)/, `never a walk of the station's threads: ${plan}`);
      assert.doesNotMatch(plan, /SCAN t\b/, plan);
    }
    assert.ok(!seen.reads.some(([s]) => /FROM thread WHERE station = \? AND \(id IN/.test(s)), "the walk by `OR id IN` is gone");
    assert.deepEqual(ids("b1"), [4], "only its membership");
    assert.deepEqual(ids("c1"), [3], "only what its detail named");
    seen.reset();
    assert.deepEqual(ids("d1"), [], "neither");
    assert.ok(!seen.reads.some(([s]) => /\bthread AS t\b/.test(s)), "nothing to look up: no read of `thread`");
    again.close();
  } finally {
    runner.shutdown();
  }
});

test("chat_spec_keys_opened_by_station_and_session_for_minimal_deltas", async () => {
  const { diffKeyed, applyKeyed, specOf } = await import("../src/collections.ts");
  const spec = specOf({ topic: "chat", station: "ws/st", thread: 1 });
  assert.ok(spec !== null);
  const before = {
    messages: [],
    outbox: [],
    opened: [
      { station: "ws/st", session: "s1", title: "Sub 1", mark: "run" },
      { station: "ws/st", session: "s2", title: "Sub 2", mark: "done" },
    ],
  };
  const after = {
    messages: [],
    outbox: [],
    opened: [
      { station: "ws/st", session: "s1", title: "Sub 1", mark: "done" },
      { station: "ws/st", session: "s2", title: "Sub 2", mark: "done" },
    ],
  };
  const ops = diffKeyed(before, after, spec);
  assert.equal(ops.length, 1);
  assert.ok("patch" in ops[0]!);
  assert.deepEqual(applyKeyed(before, ops), after);
});
