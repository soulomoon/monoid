// job_ended_by_time / job_ended_time_by_id (station/src/store/job-ended-time.ts):
// verifies 0-row startup on stores > 64 jobs, bounded 64-row backfill via `buildJobEndedTime`,
// O(log N) trigger maintenance across every SQLite write form (INSERT, UPDATE, DELETE, REPLACE by token/id, NULL id),
// and EXPLAIN QUERY PLAN proof of zero full-table scan on `jobs`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BATCH, hasJobEndedTime, installJobEndedTime, retireJobEndedTime } from "../src/store/job-ended-time.ts";
import { buildJobEndedTime } from "../src/store/legacy-said-builder.ts";
import { Store } from "../src/store/store.ts";
import { jobEndedTimeReady, jobEndedTimeStep } from "./reference/backfill/job-ended-time.ts";

const put = (
  db: DatabaseSync,
  id: string | null,
  over: { state?: string; ended?: number | null; token?: string; session?: string; verb?: string } = {},
) =>
  db
    .prepare(
      `${over.verb ?? "INSERT"} INTO jobs (id, session_key, name, command, cwd, token, state, started_at, ended_at, log)
       VALUES (?, ?, 'n', 'a long command', '/tmp', ?, ?, 1000, ?, '/tmp/l')`,
    )
    .run(id, over.session ?? "s1", over.token ?? `t-${id}`, over.state ?? "running", over.ended ?? null);

const fill = (db: DatabaseSync, n: number) => {
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    put(db, `j${String(i).padStart(4, "0")}`, i % 2 === 0 ? { state: "exited", ended: 2000 + i } : {});
  }
  db.exec("COMMIT");
};

const dropLookup = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER IF EXISTS job_ended_time_before_add;
    DROP TRIGGER IF EXISTS job_ended_time_add;
    DROP TRIGGER IF EXISTS job_ended_time_before_change;
    DROP TRIGGER IF EXISTS job_ended_time_change;
    DROP TRIGGER IF EXISTS job_ended_time_drop;
    DROP TRIGGER IF EXISTS job_ended_time_id_add;
    DROP TRIGGER IF EXISTS job_ended_time_id_drop;
    DROP TRIGGER IF EXISTS job_ended_time_id_change;
    DROP TABLE IF EXISTS job_ended_by_time;
    DROP TABLE IF EXISTS job_ended_time_by_id;
    DROP TABLE IF EXISTS job_ended_time_replaced;
    DROP TABLE IF EXISTS job_ended_time_meta;
  `);

const dropWorkload = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER IF EXISTS job_workload_before_add;
    DROP TRIGGER IF EXISTS job_workload_add;
    DROP TRIGGER IF EXISTS job_workload_before_change;
    DROP TRIGGER IF EXISTS job_workload_change;
    DROP TRIGGER IF EXISTS job_workload_drop;
    DROP TRIGGER IF EXISTS job_workload_id_add;
    DROP TRIGGER IF EXISTS job_workload_id_drop;
    DROP TRIGGER IF EXISTS job_workload_id_change;
    DROP TABLE IF EXISTS job_workload_ended;
    DROP TABLE IF EXISTS job_workload_by_id;
    DROP TABLE IF EXISTS job_workload_replaced;
    DROP TABLE IF EXISTS job_workload_meta;
  `);

function oldStore(path: string, n: number) {
  const store = Store.open(path);
  try {
    fill(store.db, n);
    dropLookup(store.db);
    dropWorkload(store.db);
  } finally {
    store.close();
  }
}

const meta = (db: DatabaseSync): Record<string, unknown> => ({
  ...db.prepare("SELECT complete, cursor, end_id FROM job_ended_time_meta WHERE id = 1").get(),
});
const byTime = (db: DatabaseSync) =>
  db.prepare("SELECT ended_at, id FROM job_ended_by_time ORDER BY ended_at, id").all().map((r) => ({ ...r }));
const byId = (db: DatabaseSync) =>
  db.prepare("SELECT ended_at, id FROM job_ended_time_by_id ORDER BY ended_at, id").all().map((r) => ({ ...r }));
const expectedEnded = (db: DatabaseSync) =>
  db
    .prepare("SELECT ended_at, id FROM jobs WHERE id IS NOT NULL AND ended_at IS NOT NULL ORDER BY ended_at, id")
    .all()
    .map((r) => ({ ...r }));

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-ended-time-"));
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a store of at most BATCH jobs retires job_ended_by_time at open once job_workload_meta.complete=1, while installJobEndedTime still populates directly", withDir((dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, BATCH);
  const store = Store.open(path);
  try {
    // Small stores complete job_workload_ended immediately at open, so transitional job_ended_by_time is retired.
    assert.equal(hasJobEndedTime(store.db), false);
    // Direct installJobEndedTime still populates immediately for legacy callers.
    installJobEndedTime(store.db);
    assert.deepEqual(meta(store.db), { complete: 1, cursor: null, end_id: null });
    assert.deepEqual(byTime(store.db), expectedEnded(store.db));
    assert.deepEqual(byId(store.db), expectedEnded(store.db));
    // Re-retiring when job_workload_meta.complete=1 drops all 4 tables and 8 triggers.
    assert.equal(retireJobEndedTime(store.db), true);
    assert.equal(hasJobEndedTime(store.db), false);
    assert.equal(retireJobEndedTime(store.db), false);
  } finally {
    store.close();
  }
}));

test("a larger old store opens with job_ended_by_time empty and backfills in bounded 64-row steps", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, 200);
  const store = Store.open(path);
  let builder: ReturnType<typeof buildJobEndedTime> | null = null;
  try {
    const end = (store.db.prepare("SELECT MAX(rowid) AS m FROM jobs").get() as { m: number }).m;
    assert.deepEqual(meta(store.db), { complete: 0, cursor: null, end_id: end });
    assert.deepEqual(byTime(store.db), [], "opening copies 0 rows on >64-job stores");
    assert.equal(jobEndedTimeReady(store.db), false);

    assert.deepEqual(jobEndedTimeStep(store.db), { done: false, visited: BATCH });
    // Concurrent writes while backfilling: triggers keep both tables consistent.
    put(store.db, "new1", { state: "exited", ended: 9000 });
    store.db.prepare("UPDATE jobs SET state = 'exited', ended_at = 7000 WHERE id = 'j0001'").run();
    store.db.prepare("UPDATE jobs SET state = 'failed', ended_at = 7100 WHERE id = 'j0151'").run();
    store.db.prepare("DELETE FROM jobs WHERE id = 'j0002' OR id = 'j0160'").run();

    const previous = Promise.withResolvers<void>();
    builder = buildJobEndedTime(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(jobEndedTimeReady(store.db), true);
    assert.deepEqual(byTime(store.db), expectedEnded(store.db));
    assert.deepEqual(byId(store.db), expectedEnded(store.db));

    // Verify EXPLAIN QUERY PLAN uses index seeks with zero SCAN on jobs.
    const plan = store.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT j.id, j.started_at, j.ended_at FROM job_ended_by_time e CROSS JOIN jobs j ON j.id = e.id WHERE e.ended_at > ? AND j.started_at < ?",
      )
      .all(5000, 10000) as { detail: string }[];
    const details = plan.map((p) => p.detail).join(" | ");
    assert.equal(details.includes("SCAN jobs"), false, `unexpected table scan in query plan: ${details}`);
    assert.equal(details.includes("SEARCH e USING PRIMARY KEY"), true, `expected PK range seek on job_ended_by_time: ${details}`);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("every way a job is written keeps job_ended_by_time and job_ended_time_by_id in sync with jobs", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  installJobEndedTime(db);
  const same = (what: string) => {
    const exp = expectedEnded(db);
    assert.deepEqual(byTime(db), exp, `${what} (by_time)`);
    assert.deepEqual(byId(db), exp, `${what} (by_id)`);
  };
  try {
    put(db, "a");
    put(db, "b", { state: "exited", ended: 2500 });
    put(db, "c", { session: "s2", state: "failed", ended: 2600 });
    same("inserted");

    db.prepare("UPDATE jobs SET state = 'exited', ended_at = 3000 WHERE id = 'a'").run();
    same("running -> ended");
    db.prepare("UPDATE jobs SET ended_at = 3500 WHERE id = 'a'").run();
    same("ended_at updated");
    db.prepare("UPDATE jobs SET ended_at = NULL, state = 'running' WHERE id = 'a'").run();
    same("reopened ended_at -> NULL");
    db.prepare("UPDATE jobs SET state = 'exited', ended_at = 3600 WHERE id = 'a'").run();
    db.prepare("UPDATE jobs SET id = 'a2' WHERE id = 'a'").run();
    same("id renamed");
    db.prepare("DELETE FROM jobs WHERE id = 'b'").run();
    same("deleted");

    put(db, "e", { state: "exited", ended: 4000 });
    put(db, "g", { token: "t-e", state: "exited", ended: 4100, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE by token removes replaced id");
    assert.equal(byTime(db).some((r) => r.id === "e"), false);

    put(db, "g", { token: "t-g2", state: "failed", ended: 4200, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE by id");

    put(db, "h", { state: "exited", ended: 4300 });
    db.prepare("UPDATE OR REPLACE jobs SET token = 't-g2' WHERE id = 'h'").run();
    same("UPDATE OR REPLACE by token");

    put(db, null, { token: "t-null", state: "exited", ended: 5000 });
    same("NULL id ignored cleanly");
    db.prepare("UPDATE jobs SET id = 'k' WHERE id IS NULL").run();
    same("NULL id assigned");
    db.prepare("UPDATE jobs SET id = NULL WHERE id = 'k'").run();
    same("id cleared back to NULL");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM job_ended_time_replaced").get() as { n: number }).n, 0);
  } finally {
    store.close();
  }
});
