// The rest of a station's history looked for by the tables' keys (1:1 with Pion `history_rest_scale_test.pion`): every
// other thread and session a page at a time by its key, never the station's whole list; a long thread (past
// COUNTED_MOST) summed without counting it (`count` -1) and its holes looked for a 512-number window at a time.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { dbName } from "../src/data.ts";
import { HostWire } from "../src/station/wire.ts";
import { base, entries, started, stationHost, threadView } from "./station-fixture.ts";
import { call } from "./helpers.ts";
import { AccountDb } from "../src/db/account.ts";
import { ENTRY_COVERAGE } from "../src/db/logs.ts";
import { ENTRIES_FILL_BATCH } from "../src/db/sessions-threads.ts";
import { ensureChatColumns, ensureLetters, ensureLogNumbers, migrate } from "../src/db/schema.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { chatDerive } from "../src/views/views.ts";

const ST = "ws/st";

function opened(seed: (sql: NodeSql) => void) {
  const host = new FakeHost();
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  const runner = new Runner(host.time.clock);
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  ensureLetters(sql);
  ensureLogNumbers(sql);
  sql.exec("BEGIN");
  seed(sql);
  sql.exec("COMMIT");
  const ran: string[] = [];
  const spying: Sql = {
    exec: (stmt: string) => sql.exec(stmt),
    run: (stmt: string, params?: readonly SqlValue[]) => sql.run(stmt, params),
    all: (stmt: string, params?: readonly SqlValue[]): SqlRow[] => {
      ran.push(stmt);
      return sql.all(stmt, params);
    },
    close: () => {},
  };
  const db = new AccountDb("acct", "paged", spying, runner, chatDerive);
  return { db, sql, ran, close: () => (db.close(), runner.shutdown(), sql.close()) };
}

test("every other thread and session is paged by its key, each page bounded, none missed nor read twice", () => {
  const t = opened((sql) => {
    for (let id = 1; id <= 200; id++) {
      sql.run("INSERT INTO thread (station, id, listed, last, sort_at, created_at, json) VALUES (?, ?, ?, 3, ?, ?, '{}')", [ST, id, id % 7 === 0 ? 0 : 1, (id * 37) % 200, id]);
      sql.run("INSERT INTO session (station, key, listed, ord, summary) VALUES (?, ?, ?, ?, '{}')", [ST, `k${String(id).padStart(4, "0")}`, id % 5 === 0 ? 0 : 1, id]);
    }
  });
  try {
    const ids: number[] = [];
    for (let before: number | null = null; ;) {
      const page = t.db.threadPage(ST, before, 64);
      assert.ok(page.length <= 64);
      ids.push(...page.filter(([, listed]) => listed === 1).map(([id]) => id));
      if (page.length < 64) break;
      before = page[page.length - 1]![0];
    }
    const listed = Array.from({ length: 200 }, (_, i) => 200 - i).filter((id) => id % 7 !== 0);
    assert.deepEqual(ids, listed, "every listed thread once, by its key, the highest first");
    const keys: string[] = [];
    for (let after: string | null = null; ;) {
      const page = t.db.sessionPage(ST, after, 32);
      keys.push(...page.filter(([, l]) => l === 1).map(([k]) => k));
      if (page.length < 32) break;
      after = page[page.length - 1]![0];
    }
    assert.equal(keys.length, 160);
    assert.deepEqual(keys, [...keys].sort());
    for (const q of t.ran) assert.ok(!/OFFSET|NOT IN/.test(q), `nothing of the whole station read: ${q}`);
    for (const q of ["SELECT id, listed FROM thread WHERE station = ? AND id < ? ORDER BY id DESC LIMIT ?", "SELECT key, listed FROM session WHERE station = ? AND key > ? ORDER BY key ASC LIMIT ?"]) {
      const plan = t.sql.all(`EXPLAIN QUERY PLAN ${q}`, [ST, q.includes("key >") ? "k" : 9, 64]).map((r) => String(r[3]));
      assert.ok(plan.every((d) => d.startsWith("SEARCH ") && !d.includes("TEMP B-TREE")), JSON.stringify(plan));
    }
  } finally {
    t.close();
  }
});

test("a 5,000-entry thread is summed without counting it and its hole found a 512-number window at a time", () => {
  const t = opened((sql) => {
    sql.run("INSERT INTO thread (station, id, listed, last, json) VALUES (?, 1, 1, 5000, '{}'), (?, 2, 1, 300, '{}')", [ST, ST]);
    for (let n = 1; n <= 5000; n++) if (n !== 1000) sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, 1, ?, '{}')", [ST, n]);
    for (let n = 1; n <= 300; n++) sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, 2, ?, '{}')", [ST, n]);
  });
  try {
    const [long, small] = t.db.entriesFillBatch(ST, [1, 2]);
    assert.deepEqual(long, { id: 1, last: 5000, count: -1, min: 1, max: 5000 }, "a long thread never counted");
    assert.deepEqual(small, { id: 2, last: 300, count: 300, min: 1, max: 300 }, "a small one counted");
    const plan = t.sql.all(`EXPLAIN QUERY PLAN ${ENTRIES_FILL_BATCH}`, ["[1,2]", ST]).map((r) => String(r[3]));
    assert.ok(plan.every((d) => !d.includes("TEMP B-TREE") && (d.startsWith("SEARCH ") || d.startsWith("CORRELATED") || d === "SCAN k VIRTUAL TABLE INDEX 1:")), JSON.stringify(plan));
    // (each window as `#holeWindow` reads it, from its highest down)
    let top = 5000;
    let windows = 0;
    let hole: number | null = null;
    while (hole === null) {
      const win = t.db.numbersBelow(ST, 1, top, 512);
      windows++;
      assert.ok(win.length <= 512);
      let expected = top;
      for (const n of win) {
        if (n === expected) expected--;
        else {
          hole = expected;
          break;
        }
      }
      top = expected;
    }
    assert.equal(hole, 1000);
    assert.equal(windows, 8, "8 windows of 512 down to the hole");
  } finally {
    t.close();
  }
});

for (const each of [false, true]) {
  test("real history sweep resumes below the last committed page, legacy=" + each, async () => {
    const answers = { ...base(), "GET /threads": [threadView(7, 20001)] } as Record<string, unknown>;
    answers["GET /threads/7/entries?after=20000&limit=50"] = { last: 20001, entries: entries(20001, 20001) };
    for (const to of [19000, 18950, 18900]) {
      answers["GET /threads/7/entries?from=" + (to - 49) + "&to=" + to] = { last: 20001, entries: entries(to - 49, to) };
    }
    const { host, batches } = stationHost(answers);
    batches.on = !each;
    const release = host.hold("/admin/api/threads?archived=0");
    const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    try {
      const ui = core.connect();
      call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
      await host.time.pass(300, 10);
      const sql = host.sqls.get(dbName("s1"))!;
      sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<20000) INSERT INTO entry(station,thread,n,json) SELECT 'ws/st',7,n,'{}' FROM seq WHERE n NOT BETWEEN 18851 AND 19000");
      const all = sql.all.bind(sql);
      const tops: number[] = [];
      let scans = 0;
      const spans: string[] = [];
      sql.all = (q, params) => {
        if (q.startsWith("SELECT id, listed FROM thread")) scans++;
        if (q.startsWith("SELECT n FROM entry") && q.includes("BETWEEN") && q.endsWith("DESC")) tops.push(Number(params?.[3]));
        if (q === ENTRY_COVERAGE || q.includes("SELECT min(n), max(n), count(*) FROM entry")) spans.push(q);
        return all(q, params);
      };
      release();
      await host.time.pass(5000, 5);
      const link = core.inner.stations.link(ST)!;
      assert.equal(link.historyFirstDone, link.historySweep);
      assert.equal(link.idleHistoryOwed, false);
      assert.equal(link.holeProbes.length + link.idleHistory.length, 0);
      assert.equal(link.batchRefused !== null, each);
      assert.equal(scans, 1);
      assert.deepEqual(spans, []);
      assert.deepEqual(tops.slice(0, 5), [20001, 19489, 18950, 18900, 18850]);
      assert.equal(new Set(tops).size, tops.length);
      assert.equal(all("SELECT count(*) FROM entry WHERE station = ? AND thread = 7", [ST])[0]![0], 20001);
    } finally {
      core.close();
    }
  });
}

test("duplicate idle batches keep a busy hole probe for the next focus without restarting the sweep", async () => {
  const { core, host } = await started();
  try {
    const ui = core.connect();
    const focus = async (id: number, workspace: string) => {
      call(core, ui, id, "client.focus", { visible: true, focused: true, workspace });
      await host.time.pass(600, 10);
    };
    await focus(1, "other-ws");
    const link = core.inner.stations.link(ST)!;
    const sql = host.sqls.get(dbName("s1"))!;
    sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<513) INSERT INTO entry(station,thread,n,json) SELECT 'ws/st',8,n,'{}' FROM seq UNION ALL SELECT 'ws/st',8,-1,'{}'");
    const all = sql.all.bind(sql);
    let busy = true;
    let windows = 0;
    let scans = 0;
    sql.all = (q, params) => {
      if (q.startsWith("SELECT id, listed FROM thread")) scans++;
      if (q.startsWith("SELECT n FROM entry") && q.includes("BETWEEN")) {
        if (busy) throw new Error("SQLITE_BUSY");
        windows++;
      }
      return all(q, params);
    };
    const duplicate = { path: "/duplicate", apply: () => null };
    link.historyAsked.add(duplicate.path);
    for (let i = 0; i < 45; i++) link.idleHistory.push(duplicate);
    link.holeProbes.push(8);
    link.holeProbes.push(8);
    await focus(2, "ws");
    assert.equal(link.idleHistory.length, 0);
    assert.equal(link.holeProbes.length, 1);
    await focus(3, "other-ws");
    busy = false;
    await focus(4, "ws");
    assert.equal(link.holeProbes.length, 0);
    assert.equal(windows, 2);
    assert.equal(scans, 0);
    assert.equal(link.idleHistoryOwed, false);
    assert.ok(!link.historyAsked.has("/threads/8/entries?from=0&to=0"));
  } finally {
    core.close();
  }
});

test("a station's 3,200 unread IDs are read at most 64 at a time", () => {
  const t = opened((sql) => {
    sql.exec("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<3200) INSERT INTO thread(station,id,listed,last,unread,json) SELECT 'ws/st',i,1,1,1,'{}' FROM seq");
  });
  try {
    let before = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < 50; i++) {
      const page = t.db.unreadPage(ST, before, 64);
      assert.deepEqual(page, Array.from({ length: 64 }, (_, j) => 3200 - i * 64 - j));
      before = page[63]!;
    }
    assert.deepEqual(t.db.unreadPage(ST, before, 64), []);
    assert.equal(t.db.priorityThreads(ST, 20).length, 20);
  } finally {
    t.close();
  }
});

test("two long threads share one window in their batch answer and resume on focus", async () => {
  const ids = [7, 8];
  const answers: Record<string, unknown> = { ...base(), "GET /threads": ids.map((id) => threadView(id, 1025)) };
  for (const id of ids) {
    answers["GET /threads/" + id + "/entries?after=1024&limit=50"] = { last: 1025, entries: entries(1025, 1025).map((e) => ({ ...e, thread: id })) };
  }
  const { host } = stationHost(answers);
  const release = host.hold("/admin/api/threads?archived=0");
  const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  try {
    const ui = core.connect();
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await host.time.pass(5000, 25);
    const sql = host.sqls.get(dbName("s1"))!;
    for (const id of ids) {
      sql.run("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1024) INSERT INTO entry(station,thread,n,json) SELECT 'ws/st',?,n,'{}' FROM seq", [id]);
    }
    const all = sql.all.bind(sql);
    const tops: number[] = [];
    sql.all = (q, params) => {
      if (q.startsWith("SELECT n FROM entry") && q.includes("BETWEEN") && q.endsWith("DESC")) tops.push(Number(params?.[3]));
      return all(q, params);
    };
    release();
    await host.time.pass(5000, 25);
    const link = core.inner.stations.link(ST)!;
    assert.deepEqual(tops, [1025]);
    assert.equal(link.holeProbes.length, 2);
    call(core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await host.time.pass(2000, 10);
    assert.deepEqual(tops.sort((a, b) => b - a), [1025, 1025, 513, 513, 1, 1]);
    assert.equal(link.holeProbes.length, 0);
    assert.equal(link.idleHistoryOwed, false);
  } finally {
    core.close();
  }
});
