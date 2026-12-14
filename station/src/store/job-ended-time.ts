// Ended jobs indexed by (ended_at, id) without scanning the wide jobs table at startup or during workload reads.
// On a small store (<= BATCH jobs), Store.open populates it immediately; on a larger older store, Store.open installs
// empty WITHOUT ROWID tables and O(log N) write triggers in 0 ms, and `session-backfill` (`job-ended-time`) copies
// historical rows in bounded 64-row steps.
import type { DatabaseSync } from "node:sqlite";
import { jobWorkloadEndedReady } from "./job-workload-ended.ts";

export const VERSION = 1;
export const BATCH = 64;
export const JOB_ENDED_TIME_PENDING = "job ended time lookup pending";

const exists = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name) !== undefined;

const STAGED = "(SELECT id FROM job_ended_time_replaced)";
const reconcile = (ids: string) => `DELETE FROM job_ended_time_by_id WHERE id IN (${ids}) OR id IN ${STAGED};
  INSERT OR REPLACE INTO job_ended_time_by_id(id, ended_at)
    SELECT id, ended_at FROM jobs WHERE (id IN (${ids}) OR id IN ${STAGED}) AND id IS NOT NULL AND ended_at IS NOT NULL;
  DELETE FROM job_ended_time_replaced WHERE id IS NOT NULL;`;

const SCHEMA = `
  CREATE TABLE job_ended_time_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
  CREATE TABLE job_ended_time_by_id(id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE job_ended_by_time(ended_at INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (ended_at, id)) WITHOUT ROWID;
  CREATE TABLE job_ended_time_replaced(id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TRIGGER job_ended_time_id_add AFTER INSERT ON job_ended_time_by_id BEGIN
    INSERT OR IGNORE INTO job_ended_by_time(ended_at, id) VALUES (NEW.ended_at, NEW.id);
  END;
  CREATE TRIGGER job_ended_time_id_drop AFTER DELETE ON job_ended_time_by_id BEGIN
    DELETE FROM job_ended_by_time WHERE ended_at = OLD.ended_at AND id = OLD.id;
  END;
  CREATE TRIGGER job_ended_time_id_change AFTER UPDATE ON job_ended_time_by_id
    WHEN OLD.ended_at IS NOT NEW.ended_at OR OLD.id IS NOT NEW.id BEGIN
    DELETE FROM job_ended_by_time WHERE ended_at = OLD.ended_at AND id = OLD.id;
    INSERT OR IGNORE INTO job_ended_by_time(ended_at, id) VALUES (NEW.ended_at, NEW.id);
  END;
  CREATE TRIGGER job_ended_time_before_add BEFORE INSERT ON jobs
    WHEN EXISTS (SELECT 1 FROM job_ended_time_replaced) OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token) BEGIN
    DELETE FROM job_ended_time_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_ended_time_replaced SELECT id FROM jobs WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT NULL;
  END;
  CREATE TRIGGER job_ended_time_add AFTER INSERT ON jobs BEGIN ${reconcile("NEW.id")} END;
  CREATE TRIGGER job_ended_time_before_change BEFORE UPDATE OF id, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token OR EXISTS (SELECT 1 FROM job_ended_time_replaced) BEGIN
    DELETE FROM job_ended_time_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_ended_time_replaced SELECT id FROM jobs
      WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT OLD.id AND id IS NOT NULL;
  END;
  CREATE TRIGGER job_ended_time_change AFTER UPDATE OF id, ended_at, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.ended_at IS NOT NEW.ended_at
      OR EXISTS (SELECT 1 FROM job_ended_time_replaced) BEGIN ${reconcile("OLD.id, NEW.id")} END;
  CREATE TRIGGER job_ended_time_drop AFTER DELETE ON jobs WHEN OLD.id IS NOT NULL BEGIN
    DELETE FROM job_ended_time_by_id WHERE id = OLD.id;
  END;`;

const UPSERT = `INSERT INTO job_ended_time_by_id(id, ended_at)
  SELECT id, ended_at FROM jobs WHERE id IS NOT NULL AND ended_at IS NOT NULL`;
const CONFLICT = "ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at";

function installed(db: DatabaseSync): boolean {
  if (!exists(db, "table", "job_ended_time_meta")) return false;
  const row = db.prepare("SELECT version, complete FROM job_ended_time_meta WHERE id=1").get() as
    { version: number; complete: number } | undefined;
  if (!row || row.version !== VERSION || (row.complete !== 0 && row.complete !== 1))
    throw new Error("the jobs' ended-time lookup has an unsupported version");
  return true;
}

export function installJobEndedTime(db: DatabaseSync): void {
  if (installed(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db)) {
      db.exec(SCHEMA);
      if (db.prepare(`SELECT 1 FROM jobs LIMIT 1 OFFSET ${BATCH}`).get() === undefined)
        db.exec(`${UPSERT} ${CONFLICT}; INSERT INTO job_ended_time_meta VALUES (1, ${VERSION}, 1, NULL, NULL);`);
      else db.exec(`INSERT INTO job_ended_time_meta VALUES (1, ${VERSION}, 0, NULL, (SELECT MAX(rowid) FROM jobs));`);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

type Meta = { version: number; complete: number; cursor: string | null; end_id: string | null };
export const jobEndedTimeMeta = (db: DatabaseSync) => db.prepare(`SELECT version, complete, CAST(cursor AS TEXT) cursor,
  CAST(end_id AS TEXT) end_id FROM job_ended_time_meta WHERE id=1`).get() as Meta | undefined;

export function hasJobEndedTime(db: DatabaseSync): boolean {
  return exists(db, "table", "job_ended_time_meta") && exists(db, "table", "job_ended_by_time") && exists(db, "table", "job_ended_time_by_id");
}

export function jobEndedTimeReady(db: DatabaseSync): boolean {
  return hasJobEndedTime(db) && jobEndedTimeMeta(db)?.complete === 1;
}

export function jobEndedTimeNeedsWork(db: DatabaseSync): boolean {
  return hasJobEndedTime(db) && installed(db) && jobEndedTimeMeta(db)!.complete === 0;
}

const RETIRED_TRIGGERS = [
  "job_ended_time_before_add",
  "job_ended_time_add",
  "job_ended_time_before_change",
  "job_ended_time_change",
  "job_ended_time_drop",
  "job_ended_time_id_add",
  "job_ended_time_id_drop",
  "job_ended_time_id_change",
] as const;

const RETIRED_TABLES = [
  "job_ended_by_time",
  "job_ended_time_by_id",
  "job_ended_time_replaced",
  "job_ended_time_meta",
] as const;

function hasAnyJobEndedTimeObject(db: DatabaseSync): boolean {
  return db.prepare(
    `SELECT 1 FROM sqlite_master WHERE (type = 'trigger' AND name GLOB 'job_ended_time_*')
      OR (type = 'table' AND name IN ('job_ended_by_time', 'job_ended_time_by_id', 'job_ended_time_replaced', 'job_ended_time_meta'))
      LIMIT 1`,
  ).get() !== undefined;
}

/// Safely retire the transitional `job_ended_by_time` lookup tables and triggers once
/// `job_workload_ended` (`job_workload_meta.complete = 1`) has fully taken over `usageWorkload`.
/// Databases still backfilling (`complete = 0` or missing) are left untouched.
export function retireJobEndedTime(db: DatabaseSync): boolean {
  if (!jobWorkloadEndedReady(db) || !hasAnyJobEndedTimeObject(db)) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!jobWorkloadEndedReady(db) || !hasAnyJobEndedTimeObject(db)) {
      db.exec("COMMIT");
      return false;
    }
    const ddl = [
      ...RETIRED_TRIGGERS.map((name) => `DROP TRIGGER IF EXISTS ${name};`),
      ...RETIRED_TABLES.map((name) => `DROP TABLE IF EXISTS ${name};`),
    ].join(" ");
    db.exec(ddl);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
