// Bounded O(1)-per-turn cold transcript `unbrokenLow` probing in TS `Channels` + `LogsStore` (1:1 with Pion).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Deferred, Effect } from "effect";
import { Channels } from "../src/channels/channels.ts";
import type { CoreError } from "../src/error.ts";
import { Data, dbName } from "../src/data.ts";
import type { SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { started, entries } from "./station-fixture.ts";
import { subscribe } from "./helpers.ts";
import { TRANSCRIPT, entriesOf, transcriptOf, heldIn } from "../src/station/channel-kinds.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { FakeHost } from "../src/testing.ts";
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

function seedTranscript(sql: NodeSql, station: string, session: string, start: number, count: number, skip = -1) {
  sql.run("BEGIN");
  for (let i = start; i < start + count; i++) {
    if (i === skip) continue;
    sql.run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [station, session, i, '{"kind":"user","text":"m"}']);
  }
  sql.run("COMMIT");
}

test("10,000-row cold transcript bring uses bounded 512-row windows with turn() yields and 0 full logNumbers/logSpan SQL", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  seedTranscript(sql, ST, "k-10k", 10, 10000);
  seedTranscript(sql, ST, "k-hole", 0, 10000, 7500);

  const ranSql: string[] = [];
  const origAll = sql.all.bind(sql);
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    ranSql.push(q);
    return origAll(q, params);
  };

  let yields = 0;
  const asked: string[] = [];
  const tasks: Effect.Effect<void, unknown>[] = [];
  const channels = new Channels(heldIn(data, () => false, () => true), {
    read: (_st, path) => Effect.sync(() => { asked.push(path); return { start: 0, end: 0, entries: [] }; }),
    reached: () => true,
    enqueue: (_st, _task, _pri, work) => {
      const d = Deferred.makeUnsafe<void, CoreError>();
      tasks.push(Effect.ensuring(Effect.ignore(work), Deferred.succeed(d, undefined)));
      return d;
    },
    later: () => {},
    now: () => 0,
    firstWaiting: () => false,
    turn: () => Effect.sync(() => { yields++; }),
    answered: (_c, error) => assert.equal(error, null),
  });

  // 1) 10,000-row contiguous cold bring (10..10009): must yield between 512-row windows and ask before=10
  channels.bring({ kind: TRANSCRIPT, station: ST, id: "k-10k" }, Priority.shown, "whole");
  while (tasks.length > 0) await run(tasks.shift()!);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]!.includes("before=10"), `expected before=10, got ${asked[0]}`);
  assert.ok(yields >= 18, `expected >=18 turn() yields across 10,000 rows, got ${yields}`);

  // 2) 10,000-row transcript with hole at 7500: must discover before=7501 in bounded windows
  asked.length = 0;
  const yieldsBeforeHole = yields;
  channels.bring({ kind: TRANSCRIPT, station: ST, id: "k-hole" }, Priority.shown, "whole");
  while (tasks.length > 0) await run(tasks.shift()!);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]!.includes("before=7501"), `expected before=7501, got ${asked[0]}`);
  assert.ok(yields - yieldsBeforeHole >= 4 && yields - yieldsBeforeHole <= 6, `expected 4..6 yields for hole at 7500, got ${yields - yieldsBeforeHole}`);

  // 3) Zero full `SELECT i FROM transcript ... ORDER BY i` and zero `SELECT min(i), max(i), count(*)`
  const fullNumbers = ranSql.filter((q) => q === "SELECT i FROM transcript WHERE station = ? AND session = ? ORDER BY i");
  const fullSpans = ranSql.filter((q) => q.includes("SELECT min(i), max(i), count(*) FROM transcript"));
  assert.equal(fullNumbers.length, 0, "must never run O(N) logNumbers on cold transcript");
  assert.equal(fullSpans.length, 0, "must never run O(N) logSpan on cold transcript");

  sql.all = origAll;
});

test("live and real channel answers use endpoints on a cold transcript and a 10,000-entry thread", async () => {
  const { core, host } = await started();
  try {
    const sql = host.sqls.get(dbName("s1"))!;
    sql.exec("WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<19999) INSERT INTO transcript(station,session,i,json) SELECT 'ws/st','k1',i,'{}' FROM seq");
    sql.exec("INSERT INTO entry(station,thread,n,json) SELECT station,17,i+1,json FROM transcript WHERE i<10000");
    const all = sql.all.bind(sql);
    const ran: string[] = [];
    sql.all = (q, params) => { ran.push(q); return all(q, params); };
    const sync = core.inner.stations;
    const link = sync.link(ST)!;
    const topic = { topic: "live", station: ST, key: "k1" };
    subscribe(core, core.connect(), 1, topic);
    const read = sync.channels.batchedAs(transcriptOf(ST, "k1"), { after: 20000 });
    read.took({ _tag: "Success", success: { start: 20000, end: 20000, entries: [] } });
    assert.equal(link.lives.get("k1")?.loaded, true);
    assert.ok(core.inner.stationTopics.compute(topic));
    const page = sync.channels.batchedAs(entriesOf(ST, 17), { after: 10000 });
    assert.equal(page.took({ _tag: "Success", success: { last: 10001, entries: entries(10001, 10001).map((e) => ({ ...e, thread: 17 })) } }), 1);
    assert.ok(ran.some((q) => q.includes("FROM transcript")));
    assert.ok(ran.some((q) => q.includes("FROM entry")));
    assert.deepEqual(ran.filter((q) => /SELECT min\([in]\), max\([in]\), count\(\*\) FROM (entry|transcript)/i.test(q)), []);
  } finally {
    core.close();
  }
});

test("a busy transcript probe retries the same window and survives completed-cache eviction", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const { data, runner } = await opened(sql);
  try {
    seedTranscript(sql, ST, "active", 5, 600);
    const all = sql.all.bind(sql);
    const step = () => data.logUnbrokenLowStep("transcript", ST, "active");
    sql.all = (q, p) => {
      if (q.startsWith("SELECT i FROM transcript")) throw new Error("SQLITE_BUSY");
      return all(q, p);
    };
    assert.throws(step, /SQLITE_BUSY/);
    sql.all = all;
    assert.deepEqual(step(), { done: false });
    for (let i = 0; i < 260; i++) data.logUnbrokenLowStep("transcript", ST, "empty-" + i);
    assert.deepEqual(step(), { done: true, low: 5 });
  } finally {
    runner.shutdown();
    sql.close();
  }
});
