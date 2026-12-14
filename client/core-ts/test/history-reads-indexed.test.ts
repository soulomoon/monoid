import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { AccountDb } from "../src/db/account.ts";
import { ENTRY_COVERAGE } from "../src/db/logs.ts";
import { ENTRIES_FILL_BATCH } from "../src/db/sessions-threads.ts";
import { THREAD_UNREAD, ensureChatColumns, ensureLetters, ensureLogNumbers, migrate } from "../src/db/schema.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { HostWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import { chatDerive } from "../src/views/views.ts";
import { call } from "./helpers.ts";
import { base, entries, stationHost, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ST = "ws/st";

test("threadIds via FIRST_FOUND matches FIRST 1:1 on 1,050 threads and threadFirst keeps single-row PK path", () => {
  const host = new FakeHost();
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw);
  const runner = new Runner(host.time.clock);
  try {
    migrate(sql);
    ensureChatColumns(sql, () => ({ state: null, watched: false }));
    ensureLetters(sql);
    ensureLogNumbers(sql);

    const N = 1050;
    sql.exec("BEGIN");
    for (let id = 1; id <= N; id++) {
      const listed = id % 37 === 0 ? 0 : 1;
      const unread = id === 10 || id === 250 || id === 700 ? 3 : 0;
      const sortAt = Math.floor(id / 3) * 1000;
      const createdAt = Math.floor(id / 2) * 500;
      const json = JSON.stringify({ id, last: 5, unread, createdAt, lastMessage: { createdAt: sortAt } });
      sql.run(
        "INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, surface, first_member, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [ST, id, listed, 5, 0, unread, sortAt, createdAt, "chat", "s1", json],
      );
      const pinnedAt = id === 5 || id === 420 ? 9_000_000 + id : null;
      const archived = id === 12 ? 1 : 0;
      sql.run(
        "INSERT INTO chat (station, archived, id, ord, pinned_at, last_active, thread, session, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [ST, archived, `c-${id}`, id, pinnedAt, sortAt, id, "s1", "{}"],
      );
    }
    sql.exec("COMMIT");

    sql.exec("DROP INDEX IF EXISTS thread_unread");
    const noCloseSql: Sql = {
      exec: (stmt: string) => sql.exec(stmt),
      run: (stmt: string, params?: readonly SqlValue[]) => sql.run(stmt, params),
      all: (stmt: string, params?: readonly SqlValue[]): SqlRow[] => sql.all(stmt, params),
      close: () => {},
    };
    const dbFallback = new AccountDb("acct", "fallback", noCloseSql, runner, chatDerive);
    const baseFirst = dbFallback.threadIds(ST, 20, false);
    const baseOlder = dbFallback.threadIds(ST, 20, true);
    const probeIds = [1, 5, 10, 12, 37, 250, 420, 700, 1025, 1030, 1049, 1050];
    const baseChecks = probeIds.map((id) => [id, dbFallback.threadFirst(ST, id, 20)] as const);
    dbFallback.close();

    sql.exec(THREAD_UNREAD);
    const seenPlans: string[][] = [];
    let unreadIndexQueries = 0;
    const spyingSql: Sql = {
      exec: (stmt: string) => sql.exec(stmt),
      run: (stmt: string, params?: readonly SqlValue[]) => sql.run(stmt, params),
      all: (stmt: string, params?: readonly SqlValue[]): SqlRow[] => {
        if (stmt.includes("thread_unread")) {
          unreadIndexQueries++;
          seenPlans.push(sql.all(`EXPLAIN QUERY PLAN ${stmt}`, params).map((r) => String(r[3])));
        }
        return sql.all(stmt, params);
      },
      close: () => {},
    };
    const dbIndexed = new AccountDb("acct", "indexed", spyingSql, runner, chatDerive);
    try {
      const fastFirst = dbIndexed.threadIds(ST, 20, false);
      const fastOlder = dbIndexed.threadIds(ST, 20, true);
      assert.deepEqual(fastFirst, baseFirst, "older=false exact order match on 1,050 threads");
      assert.deepEqual(fastOlder, baseOlder, "older=true exact order match on 1,050 threads");
      assert.ok(fastFirst.includes(10) && fastFirst.includes(250) && fastFirst.includes(700), "unread threads in first");
      assert.ok(fastFirst.includes(5) && fastFirst.includes(420), "pinned threads in first");
      assert.ok(!fastFirst.includes(37) && !fastOlder.includes(37), "unlisted thread excluded from both");

      assert.equal(seenPlans.length, 2, "threadIds(false) and threadIds(true) both hit FIRST_FOUND");
      for (const plan of seenPlans) {
        const joined = plan.join("\n");
        assert.ok(!joined.includes("TEMP B-TREE"), `unexpected TEMP B-TREE in plan:\n${joined}`);
        assert.ok(!joined.includes("CORRELATED"), `unexpected CORRELATED subquery in plan:\n${joined}`);
        assert.ok(joined.includes("thread_unread") && joined.includes("chat_recent"), `missing expected indexes:\n${joined}`);
      }

      // Single-point `threadFirst` must keep the PK short path (0 `thread_unread` queries).
      unreadIndexQueries = 0;
      const fastChecks = probeIds.map((id) => [id, dbIndexed.threadFirst(ST, id, 20)] as const);
      assert.deepEqual(fastChecks, baseChecks, "threadFirst exact match");
      assert.equal(unreadIndexQueries, 0, "threadFirst must never materialize full-station thread_unread set");

      // Unordered `entriesFillBatch` preserves exact input order with zero TEMP B-TREE.
      const batch = dbIndexed.entriesFillBatch(ST, [50, 3, 99, 12]);
      assert.deepEqual(batch.map((b) => b.id), [50, 3, 99, 12], "entriesFillBatch preserves unordered input order");
    } finally {
      dbIndexed.close();
    }
  } finally {
    runner.shutdown();
    sql.close();
  }
});

test("historyStart defers rest preparation (0 older-thread SQL while first batch is held) and cold reconnect batches entry spans", async () => {
  const n = 100;
  const answers: J = { ...base(), "GET /threads": Array.from({ length: n }, (_, i) => threadView(i + 1, 3)) };
  for (let id = 1; id <= n; id++) {
    answers[`GET /threads/${id}/entries?limit=50`] = { last: 3, entries: entries(1, 3).map((e) => ({ ...e, thread: id })) };
  }
  const s = stationHost(answers);
  let olderSqlDuringFirst = 0;
  let batchFillQueries = 0;
  let perThreadSpanQueries = 0;
  let trackingFirst = true;
  const origOpenDb = s.host.openDb.bind(s.host);
  s.host.openDb = (name: string) =>
    Effect.map(origOpenDb(name), (dbSql) => {
      const origAll = dbSql.all.bind(dbSql);
      dbSql.all = (stmt: string, params?: readonly SqlValue[]): SqlRow[] => {
        if (trackingFirst && (stmt.includes("NOT IN") || stmt.includes("NOT (COALESCE"))) olderSqlDuringFirst++;
        if (stmt === ENTRIES_FILL_BATCH) batchFillQueries++;
        if (stmt === ENTRY_COVERAGE || stmt.startsWith("SELECT min(n), max(n), count(*) FROM entry")) perThreadSpanQueries++;
        return origAll(stmt, params);
      };
      return dbSql;
    });
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  try {
    const ui = core.connect();
    const releaseBatch = s.host.hold("/admin/api/batch");
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(1_000, 10);

    const link = core.inner.stations.link(ST)!;
    assert.ok(link, "station link exists");
    assert.equal(link.idleHistoryOwed, true, "rest stays owed during first batch");
    assert.deepEqual(link.idleHistory.snapshot(), [], "rest queue not populated eagerly");
    assert.equal(olderSqlDuringFirst, 0, "zero older-thread SQL while first batch is held");
    assert.ok(batchFillQueries >= 1, `expected batched entriesFillBatch during first prepare, got ${batchFillQueries}`);

    trackingFirst = false;
    releaseBatch();
    await s.host.time.pass(4_000, 10);
    assert.equal(link.idleHistoryOwed, false, "rest prepared and drained once first finished");
    // 100 threads (20 first + 80 rest, 64-thread slices) should use <= 4 batch fill queries, never 100 per-thread span scans.
    assert.ok(batchFillQueries >= 3 && batchFillQueries <= 5, `expected 3..5 batch fill queries, got ${batchFillQueries}`);
    assert.ok(perThreadSpanQueries <= 10, `expected batched priming to eliminate per-thread span scans, got ${perThreadSpanQueries}`);
    for (let id = 1; id <= n; id++) {
      assert.deepEqual(core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3], `thread ${id} filled`);
    }
  } finally {
    core.close();
  }
});

test("mid-batch yield during historyReads does not re-prime stale logSpan or skip a cleared thread", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [
      { ...threadView(1, 50), lastMessage: { ...threadView(1, 50).lastMessage, createdAt: 2000 } },
      { ...threadView(2, 50), lastMessage: { ...threadView(2, 50).lastMessage, createdAt: 1000 } },
    ],
    "GET /threads/1/entries?limit=50": { last: 50, entries: entries(1, 50).map((e) => ({ ...e, thread: 1 })) },
    "GET /threads/2/entries?limit=50": { last: 50, entries: entries(1, 50).map((e) => ({ ...e, thread: 2 })) },
  };
  const s = stationHost(answers);
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  try {
    const ui = core.connect();
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(2_000, 10);
    // Both threads 1 and 2 are now complete (1..50) on disk.
    assert.deepEqual(core.inner.data.logSpan("entry", ST, "2"), { min: 1, max: 50, count: 50 });

    // Force a mid-batch yield right after thread 1 is inspected on the next sweep, and clear thread 2's entries
    // during that yield window via the real `putLog(..., [], 0)` invalidation path.
    let batchSeen = false;
    let clearedDuringYield = false;
    const origBatch = core.inner.data.entriesFillBatch.bind(core.inner.data);
    core.inner.data.entriesFillBatch = (station: string, ids: readonly number[]) => {
      const res = origBatch(station, ids);
      if (station === ST && ids.includes(1) && ids.includes(2)) batchSeen = true;
      return res;
    };
    const origMono = core.inner.host.monotonicMs.bind(core.inner.host);
    core.inner.host.monotonicMs = () => origMono() + (batchSeen && !clearedDuringYield ? 100 : 0);
    const origTurn = core.inner.store.turn.bind(core.inner.store);
    core.inner.store.turn = () =>
      Effect.andThen(origTurn(), Effect.sync(() => {
        if (batchSeen && !clearedDuringYield) {
          clearedDuringYield = true;
          core.inner.data.of(ST)!.putLog("entry", ST, "2", [], 0);
        }
      }));

    // Hold POST /batch so we can inspect logSpan before the refill response arrives, then release it.
    const releaseBatch = s.host.hold("/admin/api/batch");
    const beforeBatches = s.host.requests.filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch")).length;
    // Trigger a fresh reconnect sweep.
    core.inner.stations.snapshot(ST);
    await s.host.time.pass(1_000, 10);

    assert.equal(clearedDuringYield, true, "mid-batch yield fired and cleared thread 2");
    assert.equal(core.inner.data.logSpan("entry", ST, "2"), null, "thread 2 logSpan must stay null (never overwritten with stale 1..50)");
    const newBatches = s.host.requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch"))
      .slice(beforeBatches)
      .map((r) => JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]);
    assert.ok(
      newBatches.some((gets) => gets.includes("/threads/2/entries?limit=50")),
      `cleared thread 2 must be queued for refill, got batches=${JSON.stringify(newBatches)}`,
    );

    releaseBatch();
    await s.host.time.pass(2_000, 10);
    assert.deepEqual(core.inner.data.logSpan("entry", ST, "2"), { min: 1, max: 50, count: 50 }, "thread 2 refilled cleanly");
  } finally {
    core.close();
  }
});
