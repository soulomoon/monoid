import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hasJobEndedTime, installJobEndedTime, retireJobEndedTime } from "../src/store/job-ended-time.ts";
import { SESSION_JOBS_DEFAULT_LIMIT } from "../src/store/rows.ts";
import { MODELS_USED_BY, Store } from "../src/store/store.ts";
import { jobTools } from "../src/tools/jobs.ts";

function withTempDb(fn: (path: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw1-store-slimming-"));
    try {
      await fn(join(dir, "stillfail.db"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("listJobs and job_list enforce bounded default limit 100 and support pagination", async () => {
  const store = Store.open(":memory:");
  try {
    const ins = store.db.prepare(
      "INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES (?, ?, ?, 'true', '/tmp', ?, 'exited', ?, '/tmp/l')",
    );
    store.db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 150; i++) {
      ins.run(`s1-j${i}`, "s1", `job-${i}`, `tok-s1-${i}`, 1000 + i);
      ins.run(`s2-j${i}`, "s2", `job-${i}`, `tok-s2-${i}`, 2000 + i);
    }
    store.db.exec("COMMIT");

    const s1Default = store.listJobs("s1");
    assert.equal(s1Default.length, SESSION_JOBS_DEFAULT_LIMIT);
    assert.equal(s1Default[0]?.id, "s1-j149");
    assert.equal(s1Default[99]?.id, "s1-j50");

    const s1Page2 = store.listJobs("s1", 25, 100);
    assert.equal(s1Page2.length, 25);
    assert.equal(s1Page2[0]?.id, "s1-j49");
    assert.equal(s1Page2[24]?.id, "s1-j25");

    const allDefault = store.listJobs(null);
    assert.equal(allDefault.length, SESSION_JOBS_DEFAULT_LIMIT);
    assert.equal(allDefault[0]?.id, "s2-j149");

    const allPage = store.listJobs(null, 10, 150);
    assert.equal(allPage.length, 10);
    assert.equal(allPage[0]?.id, "s1-j149");

    const listTool = jobTools(
      { store, view: (j: { id: string; state: string }) => ({ id: j.id, state: j.state }) } as never,
      () => "/tmp",
    ).find((t) => t.name === "job_list")!;
    const outDefault = JSON.parse(await listTool.run("s1", {})) as { id: string }[];
    assert.equal(outDefault.length, 100);
    assert.equal(outDefault[0]?.id, "s1-j149");
    const outPaged = JSON.parse(await listTool.run("s1", { limit: 15, offset: 140 })) as { id: string }[];
    assert.equal(outPaged.length, 10);
    assert.equal(outPaged[0]?.id, "s1-j9");
    assert.equal(outPaged[9]?.id, "s1-j0");
  } finally {
    store.close();
  }
});

test("retireJobEndedTime drops transitional tables/triggers when job_workload_meta.complete=1 and preserves them when complete=0", withTempDb((path) => {
  const s1 = Store.open(path);
  try {
    // Seed > 64 jobs and simulate an older DB with job_ended_by_time present and job_workload_meta.complete=0.
    const ins = s1.db.prepare(
      "INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, ended_at, log) VALUES (?, 's1', 'n', 'true', '/tmp', ?, 'exited', 1000, ?, '/tmp/l')",
    );
    s1.db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 80; i++) ins.run(`j${i}`, `tok-${i}`, 2000 + i);
    s1.db.exec("COMMIT");
    installJobEndedTime(s1.db);
    s1.db.exec("UPDATE job_workload_meta SET complete = 0 WHERE id = 1");
    assert.equal(retireJobEndedTime(s1.db), false);
    assert.equal(hasJobEndedTime(s1.db), true);
  } finally {
    s1.close();
  }

  // Reopen with complete=0: job_ended_by_time must remain intact.
  const s2 = Store.open(path);
  try {
    assert.equal(hasJobEndedTime(s2.db), true);
    // Mark job_workload_meta.complete = 1 -> next open safely retires job_ended_by_time.
    s2.db.exec("UPDATE job_workload_meta SET complete = 1 WHERE id = 1");
  } finally {
    s2.close();
  }

  const s3 = Store.open(path);
  try {
    assert.equal(hasJobEndedTime(s3.db), false);
    const left = s3.db.prepare(
      "SELECT name FROM sqlite_master WHERE (type = 'trigger' AND name GLOB 'job_ended_time_*') OR (type = 'table' AND name IN ('job_ended_by_time', 'job_ended_time_by_id', 'job_ended_time_replaced', 'job_ended_time_meta'))",
    ).all();
    assert.deepEqual(left, []);
  } finally {
    s3.close();
  }
}));

test("sessions_by_creator and jobs_ended are absent on fresh stores, dropped on legacy reopen, jobs_state is kept, and MODELS_USED_BY uses sessions_models", withTempDb((path) => {
  const s1 = Store.open(path);
  try {
    const idx = (name: string) => s1.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
    assert.equal(idx("sessions_by_creator"), false);
    assert.equal(idx("jobs_ended"), false);
    assert.equal(idx("jobs_state"), true);
    assert.equal(s1.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_project_index_meta'").get() !== undefined, true);

    // Simulate legacy store having both retired indexes.
    s1.db.exec("CREATE INDEX sessions_by_creator ON sessions (created_by, created_at); CREATE INDEX jobs_ended ON jobs (ended_at);");
    assert.equal(idx("sessions_by_creator"), true);
    assert.equal(idx("jobs_ended"), true);
  } finally {
    s1.close();
  }

  const s2 = Store.open(path);
  try {
    const idx = (name: string) => s2.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
    assert.equal(idx("sessions_by_creator"), false);
    assert.equal(idx("jobs_ended"), false);
    assert.equal(idx("jobs_state"), true);

    const plan = (s2.db.prepare(`EXPLAIN QUERY PLAN ${MODELS_USED_BY}`).all("lin@example.com", 0) as { detail: string }[]).map((r) => r.detail);
    assert.ok(plan.some((d) => d.includes("sessions_models")), `expected sessions_models index seek, got: ${plan.join(" | ")}`);
    assert.ok(!plan.some((d) => d.startsWith("SCAN sessions")), `unexpected table scan: ${plan.join(" | ")}`);
  } finally {
    s2.close();
  }
}));

test("Store statement cache is bounded to 512 entries with LRU eviction", () => {
  const store = Store.open(":memory:");
  try {
    assert.equal(Store.STATEMENT_CACHE_LIMIT, 512);
    const fillCount = Store.STATEMENT_CACHE_LIMIT;
    const s0 = store.prepareCached("SELECT 0 AS v");
    const s1 = store.prepareCached("SELECT 1 AS v");
    for (let i = 2; i < fillCount; i++) {
      store.prepareCached(`SELECT ${i} AS v`);
    }
    assert.equal(store.statementCacheSize, Store.STATEMENT_CACHE_LIMIT);
    // Refresh SQL 0 so SQL 1 becomes the least-recently-used entry.
    assert.equal(store.prepareCached("SELECT 0 AS v"), s0, "SELECT 0 should be a cache hit");
    // Inserting one more distinct SQL must evict SQL 1, not SQL 0.
    store.prepareCached(`SELECT ${fillCount + 1} AS v`);
    assert.equal(store.statementCacheSize, Store.STATEMENT_CACHE_LIMIT);
    assert.equal(store.prepareCached("SELECT 0 AS v"), s0, "refreshed SQL 0 must remain cached");
    assert.notEqual(store.prepareCached("SELECT 1 AS v"), s1, "LRU entry SQL 1 must have been evicted");
  } finally {
    store.close();
  }
});

test("recentConnectPeople short-circuits when connect has no threads", () => {
  const store = Store.open(":memory:");
  try {
    for (let i = 0; i < 20; i++) {
      const id = store.openThread("slack:T", "C", String(i), null, null).id;
      store.joinThread(id, "agent", "other");
    }
    let scannedThreads = false;
    const db = store.db;
    Object.defineProperty(store, "db", {
      configurable: true,
      value: new Proxy(db, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (sql.includes("FROM threads")) scannedThreads = true;
              return target.prepare(sql);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    });
    try {
      assert.deepEqual(store.recentConnectPeople("absent-connect", 200), []);
      assert.equal(scannedThreads, false, "expected short-circuit without scanning threads");
    } finally {
      Object.defineProperty(store, "db", { configurable: true, value: db });
    }
  } finally {
    store.close();
  }
});
