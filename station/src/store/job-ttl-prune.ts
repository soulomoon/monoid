// Bounded background TTL pruning of ended ordinary jobs (`state IN ('exited', 'stopped', 'failed')`,
// `port IS NULL`, `COALESCE(watch, 0) = 0`) older than `JOBS_TTL_MS` (default 30 days, matching the
// 7d/30d `usageWorkload` window ceiling).
//
// Invariants:
// - Never scans `jobs`: selects candidate ids in O(batch) via `job_workload_ended`'s `(ended_at, id)`
//   WITHOUT ROWID primary key.
// - Skips safely (0 reads of `jobs`, 0 writes, 0 transactions) when `job_workload_ended` is missing
//   or not yet backfilled (`job_workload_meta.complete != 1`).
// - 0 writes and 0 transactions when there are no expired candidates or when disabled (`ttlMs <= 0`).
// - Re-checks safety predicates on `DELETE FROM jobs WHERE id = ?1 ...` inside a single short
//   `BEGIN IMMEDIATE` transaction, deletes matching `job_notices` only for rows actually deleted,
//   and relies on existing AFTER DELETE triggers (`job_ends_drop`, `job_workload_drop`, etc.) to
//   keep all side tables orphan-free.
import type { DatabaseSync } from "node:sqlite";
import { jobWorkloadEndedReady } from "./job-workload-ended.ts";

const DAY_MS = 86_400_000;
export const JOBS_TTL_DAYS_DEFAULT = 30;
export const JOBS_TTL_MS = JOBS_TTL_DAYS_DEFAULT * DAY_MS;
export const JOBS_PRUNE_BATCH = 64;
export const JOBS_TTL_ENV = "STILLFAIL_JOBS_TTL_DAYS";

export const JOBS_PRUNE_SELECT_SQL =
  "SELECT id FROM job_workload_ended WHERE ended_at < ?1 ORDER BY ended_at, id LIMIT ?2";

export const JOBS_PRUNE_DELETE_JOB_SQL =
  "DELETE FROM jobs WHERE id = ?1 AND state IN ('exited', 'stopped', 'failed') AND ended_at IS NOT NULL AND ended_at < ?2 AND port IS NULL AND COALESCE(watch, 0) = 0";

export const JOBS_PRUNE_DELETE_NOTICES_SQL =
  "DELETE FROM job_notices WHERE job_id = ?1";

/// Parses `STILLFAIL_JOBS_TTL_DAYS` (or an explicit raw string):
/// - unset / empty / invalid -> default 30 days (`JOBS_TTL_MS`)
/// - `0` -> `0` (disables TTL pruning)
/// - positive integer -> `days * 86_400_000` ms
export function resolveJobsTtlMs(raw: string | undefined = process.env[JOBS_TTL_ENV]): number {
  if (raw === undefined) return JOBS_TTL_MS;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) return JOBS_TTL_MS;
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days < 0) return JOBS_TTL_MS;
  if (days === 0) return 0;
  const ms = days * DAY_MS;
  return Number.isSafeInteger(ms) ? ms : JOBS_TTL_MS;
}

/// Deletes at most `limit` (default 64) ended non-port, non-watch jobs whose `ended_at < nowMs - ttlMs`.
/// Returns the number of `jobs` rows deleted. Opens no write transaction when skipped or empty.
export function pruneExpiredJobs(
  db: DatabaseSync,
  nowMs: number,
  options?: { ttlMs?: number; limit?: number },
): number {
  const ttlMs = options?.ttlMs ?? JOBS_TTL_MS;
  const limit = options?.limit ?? JOBS_PRUNE_BATCH;
  if (ttlMs <= 0 || limit <= 0) return 0;
  if (!jobWorkloadEndedReady(db)) return 0;
  const cutoff = nowMs - ttlMs;
  const candidates = db.prepare(JOBS_PRUNE_SELECT_SQL).all(cutoff, limit) as { id: string }[];
  if (candidates.length === 0) return 0;
  const delJob = db.prepare(JOBS_PRUNE_DELETE_JOB_SQL);
  const delNotices = db.prepare(JOBS_PRUNE_DELETE_NOTICES_SQL);
  let deleted = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of candidates) {
      const res = delJob.run(row.id, cutoff);
      if (Number(res.changes) > 0) {
        delNotices.run(row.id);
        deleted++;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
  return deleted;
}
