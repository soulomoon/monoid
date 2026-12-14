// Bounded background TTL pruning of ended ordinary jobs (`station/src/store/job-ttl-prune.ts`):
// - deletes >30d `exited`/`stopped`/`failed` non-port, non-watch jobs in oldest-first batches;
// - preserves <30d ended jobs, `running` jobs, `port IS NOT NULL` services (including `exited`),
//   and `watch != 0` jobs;
// - leaves 0 orphan rows in `job_ends`, `job_workload_ended`, `job_workload_by_id`, and `job_notices`;
// - proves zero `SCAN jobs` / `SCAN job_notices` via EXPLAIN QUERY PLAN;
// - skips safely when `job_workload_meta.complete = 0` or missing;
// - performs 0 writes and opens 0 write transactions when empty or no rows are expired (proven under
//   an active `BEGIN IMMEDIATE` write lock on a second connection);
// - verifies `resolveJobsTtlMs` env parsing and `Upkeep.run()` integration.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Upkeep } from "../src/ops/storage.ts";
import {
  JOBS_PRUNE_BATCH,
  JOBS_PRUNE_DELETE_JOB_SQL,
  JOBS_PRUNE_DELETE_NOTICES_SQL,
  JOBS_PRUNE_SELECT_SQL,
  JOBS_TTL_MS,
  pruneExpiredJobs,
  resolveJobsTtlMs,
} from "../src/store/job-ttl-prune.ts";
import { Store } from "../src/store/store.ts";

const DAY_MS = 86_400_000;
const NOW = 1_800_000_000_000;

function insertJob(
  db: DatabaseSync,
  id: string,
  opts: {
    session?: string;
    state?: string;
    startedAt?: number;
    endedAt?: number | null;
    port?: number | null;
    watch?: number;
    notice?: string;
  } = {},
): void {
  db.prepare(
    `INSERT INTO jobs
       (id, session_key, name, command, cwd, port, token, state, started_at, ended_at, restarts, log, watch)
     VALUES (?, ?, 'n', 'echo hi', '/tmp', ?, ?, ?, ?, ?, 0, '/tmp/j.log', ?)`,
  ).run(
    id,
    opts.session ?? "s1",
    opts.port ?? null,
    `tok-${id}`,
    opts.state ?? "exited",
    opts.startedAt ?? NOW - 40 * DAY_MS,
    opts.endedAt === undefined ? NOW - 35 * DAY_MS : opts.endedAt,
    opts.watch ?? 0,
  );
  if (opts.notice !== undefined) {
    db.prepare("INSERT INTO job_notices (job_id, at, text) VALUES (?, ?, ?)").run(id, NOW - 35 * DAY_MS, opts.notice);
  }
}

function eqpDetails(db: DatabaseSync, sql: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return rows.map((r) => r.detail).join(" | ");
}

test("pruneExpiredJobs deletes >30d ordinary ended jobs in batches, preserves protected jobs, and leaves 0 orphan side rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-job-ttl-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath);
  try {
    const db = store.db;

    // 70 expired ordinary jobs across all 3 terminal states (`exited`, `stopped`, `failed`).
    const states = ["exited", "stopped", "failed"] as const;
    for (let i = 0; i < 70; i++) {
      insertJob(db, `exp-${String(i).padStart(3, "0")}`, {
        state: states[i % 3],
        startedAt: NOW - (110 - i) * DAY_MS,
        endedAt: NOW - (100 - i) * DAY_MS, // all strictly older than 30d (oldest = 100d, newest = 31d)
        notice: `notice-${i}`,
      });
    }

    // Protected jobs that must NEVER be pruned:
    insertJob(db, "keep-recent", { state: "exited", endedAt: NOW - 29 * DAY_MS, notice: "recent" });
    insertJob(db, "keep-boundary", { state: "stopped", endedAt: NOW - JOBS_TTL_MS, notice: "boundary" });
    insertJob(db, "keep-running", { state: "running", endedAt: null, notice: "running" });
    insertJob(db, "keep-exited-port", { state: "exited", endedAt: NOW - 60 * DAY_MS, port: 8080, notice: "port" });
    insertJob(db, "keep-watch", { state: "exited", endedAt: NOW - 60 * DAY_MS, watch: 1, notice: "watch" });

    // Batch 1: capped at default JOBS_PRUNE_BATCH (64), deletes oldest 64 expired jobs.
    const d1 = store.pruneExpiredJobs(NOW);
    assert.equal(d1, JOBS_PRUNE_BATCH);

    // Oldest 64 gone, 6 newest expired still remain for next tick.
    const remAfter1 = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'exp-%'").get() as { n: number }).n;
    assert.equal(remAfter1, 6);
    assert.equal(db.prepare("SELECT 1 FROM jobs WHERE id = 'exp-000'").get(), undefined);
    assert.notEqual(db.prepare("SELECT 1 FROM jobs WHERE id = 'exp-069'").get(), undefined);

    // Batch 2: drains remaining 6 expired jobs.
    const d2 = store.pruneExpiredJobs(NOW);
    assert.equal(d2, 6);

    // Batch 3: nothing left to prune -> 0.
    const d3 = store.pruneExpiredJobs(NOW);
    assert.equal(d3, 0);

    // All protected jobs remain intact with their notices.
    const kept = (db.prepare("SELECT id FROM jobs ORDER BY id").all() as { id: string }[]).map((r) => r.id);
    assert.deepEqual(kept, ["keep-boundary", "keep-exited-port", "keep-recent", "keep-running", "keep-watch"]);

    // 0 orphan rows in job_ends, job_workload_ended, job_workload_by_id, job_notices.
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM job_ends WHERE id NOT IN (SELECT id FROM jobs)").get() as { n: number }).n,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM job_workload_ended WHERE id NOT IN (SELECT id FROM jobs)").get() as { n: number }).n,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM job_workload_by_id WHERE id NOT IN (SELECT id FROM jobs)").get() as { n: number }).n,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM job_notices WHERE job_id NOT IN (SELECT id FROM jobs)").get() as { n: number }).n,
      0,
    );
    // Protected jobs' notices were preserved.
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM job_notices").get() as { n: number }).n, 5);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EXPLAIN QUERY PLAN proves zero SCAN jobs and zero SCAN job_notices across all prune statements", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-job-ttl-eqp-"));
  const store = Store.open(join(dir, "stillfail.db"));
  try {
    const db = store.db;
    const selectPlan = eqpDetails(db, JOBS_PRUNE_SELECT_SQL);
    assert.match(selectPlan, /SEARCH job_workload_ended USING PRIMARY KEY \(ended_at<\?\)/);
    assert.doesNotMatch(selectPlan, /\bSCAN jobs\b/);
    assert.doesNotMatch(selectPlan, /\bTEMP B-TREE\b/);

    const deleteJobPlan = eqpDetails(db, JOBS_PRUNE_DELETE_JOB_SQL);
    assert.match(deleteJobPlan, /SEARCH jobs USING INDEX sqlite_autoindex_jobs_1 \(id=\?\)/);
    assert.doesNotMatch(deleteJobPlan, /\bSCAN jobs\b/);

    const deleteNoticesPlan = eqpDetails(db, JOBS_PRUNE_DELETE_NOTICES_SQL);
    assert.match(deleteNoticesPlan, /SEARCH job_notices USING INDEX job_notices_by_job \(job_id=\?\)/);
    assert.doesNotMatch(deleteNoticesPlan, /\bSCAN job_notices\b/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips safely when job_workload_meta.complete = 0 and performs 0 writes / 0 transactions when empty or no expired rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-job-ttl-noop-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath);
  const locker = new DatabaseSync(dbPath);
  try {
    const db = store.db;
    db.exec("PRAGMA busy_timeout = 0");

    // Hold an exclusive write lock on a second connection: if pruneExpiredJobs attempts
    // `BEGIN IMMEDIATE`, SQLite throws SQLITE_BUSY immediately.
    locker.exec("BEGIN IMMEDIATE");
    try {
      // 1. Empty store -> 0 writes, 0 transactions.
      assert.equal(pruneExpiredJobs(db, NOW), 0);
    } finally {
      locker.exec("ROLLBACK");
    }

    // Seed only a recent (<30d) ended job.
    insertJob(db, "recent-1", { state: "exited", endedAt: NOW - 5 * DAY_MS, notice: "ok" });

    locker.exec("BEGIN IMMEDIATE");
    try {
      // 2. No expired rows -> 0 writes, 0 transactions.
      assert.equal(pruneExpiredJobs(db, NOW), 0);
    } finally {
      locker.exec("ROLLBACK");
    }

    // Seed an expired job, then simulate incomplete backfill (`complete = 0`).
    insertJob(db, "old-1", { state: "exited", endedAt: NOW - 45 * DAY_MS, notice: "old" });
    db.exec("UPDATE job_workload_meta SET complete = 0 WHERE id = 1");

    locker.exec("BEGIN IMMEDIATE");
    try {
      // 3. Incomplete backfill -> skips without touching `jobs` or opening a write tx.
      assert.equal(pruneExpiredJobs(db, NOW), 0);
    } finally {
      locker.exec("ROLLBACK");
    }
    assert.notEqual(db.prepare("SELECT 1 FROM jobs WHERE id = 'old-1'").get(), undefined);

    // Once backfill completes (`complete = 1`), the expired row is pruned.
    db.exec("UPDATE job_workload_meta SET complete = 1 WHERE id = 1");
    assert.equal(pruneExpiredJobs(db, NOW), 1);
    assert.equal(db.prepare("SELECT 1 FROM jobs WHERE id = 'old-1'").get(), undefined);
  } finally {
    locker.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveJobsTtlMs parses STILLFAIL_JOBS_TTL_DAYS safely and Upkeep.run() invokes pruneJobs", async () => {
  assert.equal(resolveJobsTtlMs(undefined), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs(""), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("   "), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("-5"), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("14.5"), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("abc"), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("999999999999999999"), JOBS_TTL_MS);
  assert.equal(resolveJobsTtlMs("0"), 0);
  assert.equal(resolveJobsTtlMs(" 7 "), 7 * DAY_MS);

  const dir = mkdtempSync(join(tmpdir(), "sf-job-ttl-upkeep-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const upkeep = new Upkeep({
    data: dir,
    pruneJobs: (now) => store.pruneExpiredJobs(now, { ttlMs: 14 * DAY_MS }),
  });
  try {
    const now = Date.now();
    insertJob(store.db, "u-old", { state: "failed", endedAt: now - 20 * DAY_MS, notice: "old" });
    insertJob(store.db, "u-new", { state: "failed", endedAt: now - 5 * DAY_MS, notice: "new" });
    await upkeep.run();
    assert.equal(store.db.prepare("SELECT 1 FROM jobs WHERE id = 'u-old'").get(), undefined);
    assert.notEqual(store.db.prepare("SELECT 1 FROM jobs WHERE id = 'u-new'").get(), undefined);
  } finally {
    await upkeep.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
