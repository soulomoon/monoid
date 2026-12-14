// Covering ended-compute-job index ordered by `(ended_at, id)` so `usageWorkload` never touches the wide `jobs` table
// (which holds multi-KB shell commands) on 24h/7d/30d reads.
// On a small store (<= BATCH jobs), Store.open populates it immediately; on a larger older store, Store.open installs
// empty WITHOUT ROWID tables and O(log N) write triggers in 0 ms, and `session-backfill` (`job-workload-ended`) copies
// historical rows in bounded 64-row steps while `usageWorkload` seamlessly falls back to `job_ended_by_time`.
import type { DatabaseSync } from "node:sqlite";

export const VERSION = 1;
export const BATCH = 64;

const exists = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name) !== undefined;

const PRED = "id IS NOT NULL AND ended_at IS NOT NULL AND COALESCE(watch, 0) = 0 AND port IS NULL";
// Exact SQL equivalent of `remoteWs(session_key)` (`/^remote:([^:/]+):[^:/]+:.+$/`): returns the valid workspace id or ''.
const R1 = "substr(session_key, 8)";
const C1 = `instr(${R1}, ':')`;
const WS = `substr(${R1}, 1, ${C1} - 1)`;
const R2 = `substr(session_key, 8 + ${C1})`;
const C2 = `instr(${R2}, ':')`;
const ST = `substr(${R2}, 1, ${C2} - 1)`;
const SCOPE_EXPR = `CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN
    CASE WHEN ${C1} > 1 AND instr(${WS}, '/') = 0 AND ${C2} > 1 AND ${C2} < length(${R2}) AND instr(${ST}, '/') = 0
      THEN ${WS} ELSE '' END
  ELSE session_key END`;
const INSERT_COVERING_FOR_NEW = `INSERT OR REPLACE INTO job_workload_ended(
    ended_at, id, is_remote, scope, rr_session, started_at, ran_at, restarts, exited_or_code)
    SELECT ended_at, id,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN 1 ELSE 0 END,
      ${SCOPE_EXPR},
      CASE WHEN substr(session_key, 1, 7) = 'remote:' AND ran_at IS NULL AND COALESCE(restarts, 0) = 0 THEN session_key ELSE NULL END,
      started_at, ran_at, COALESCE(restarts, 0),
      CASE WHEN state = 'exited' OR exit_code IS NOT NULL THEN 1 ELSE 0 END
    FROM jobs WHERE id = NEW.id AND ended_at = NEW.ended_at AND COALESCE(watch, 0) = 0 AND port IS NULL;`;

const STAGED = "(SELECT id FROM job_workload_replaced)";
const reconcile = (ids: string) => `DELETE FROM job_workload_by_id WHERE id IN (${ids}) OR id IN ${STAGED};
  INSERT OR REPLACE INTO job_workload_by_id(id, ended_at)
    SELECT id, ended_at FROM jobs WHERE (id IN (${ids}) OR id IN ${STAGED}) AND ${PRED};
  DELETE FROM job_workload_replaced WHERE id IS NOT NULL;`;

const SCHEMA = `
  CREATE TABLE job_workload_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
  CREATE TABLE job_workload_by_id(id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE job_workload_ended(
    ended_at INTEGER NOT NULL,
    id TEXT NOT NULL,
    is_remote INTEGER NOT NULL,
    scope TEXT NOT NULL,
    rr_session TEXT,
    started_at INTEGER NOT NULL,
    ran_at INTEGER,
    restarts INTEGER NOT NULL,
    exited_or_code INTEGER NOT NULL,
    PRIMARY KEY (ended_at, id)
  ) WITHOUT ROWID;
  CREATE TABLE job_workload_replaced(id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TRIGGER job_workload_id_add AFTER INSERT ON job_workload_by_id BEGIN
    ${INSERT_COVERING_FOR_NEW}
  END;
  CREATE TRIGGER job_workload_id_drop AFTER DELETE ON job_workload_by_id BEGIN
    DELETE FROM job_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
  END;
  CREATE TRIGGER job_workload_id_change AFTER UPDATE ON job_workload_by_id BEGIN
    DELETE FROM job_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
    ${INSERT_COVERING_FOR_NEW}
  END;
  CREATE TRIGGER job_workload_before_add BEFORE INSERT ON jobs
    WHEN EXISTS (SELECT 1 FROM job_workload_replaced) OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token) BEGIN
    DELETE FROM job_workload_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_workload_replaced SELECT id FROM jobs WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT NULL;
  END;
  CREATE TRIGGER job_workload_add AFTER INSERT ON jobs
    WHEN (NEW.ended_at IS NOT NULL AND COALESCE(NEW.watch, 0) = 0 AND NEW.port IS NULL)
      OR EXISTS (SELECT 1 FROM job_workload_replaced) BEGIN ${reconcile("NEW.id")} END;
  CREATE TRIGGER job_workload_before_change BEFORE UPDATE OF id, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token OR EXISTS (SELECT 1 FROM job_workload_replaced) BEGIN
    DELETE FROM job_workload_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_workload_replaced SELECT id FROM jobs
      WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT OLD.id AND id IS NOT NULL;
  END;
  CREATE TRIGGER job_workload_change AFTER UPDATE OF id, token, session_key, port, state, exit_code, started_at, ended_at, restarts, watch, ran_at ON jobs
    WHEN (OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.port IS NOT NEW.port
      OR OLD.state IS NOT NEW.state OR OLD.exit_code IS NOT NEW.exit_code OR OLD.started_at IS NOT NEW.started_at
      OR OLD.ended_at IS NOT NEW.ended_at OR OLD.restarts IS NOT NEW.restarts OR OLD.watch IS NOT NEW.watch
      OR OLD.ran_at IS NOT NEW.ran_at OR EXISTS (SELECT 1 FROM job_workload_replaced))
      AND (OLD.ended_at IS NOT NULL OR NEW.ended_at IS NOT NULL OR EXISTS (SELECT 1 FROM job_workload_replaced)) BEGIN ${reconcile("OLD.id, NEW.id")} END;
  CREATE TRIGGER job_workload_drop AFTER DELETE ON jobs WHEN OLD.id IS NOT NULL AND OLD.ended_at IS NOT NULL BEGIN
    DELETE FROM job_workload_by_id WHERE id = OLD.id;
  END;`;

const UPSERT = `INSERT INTO job_workload_by_id(id, ended_at)
  SELECT id, ended_at FROM jobs WHERE ${PRED}`;
const CONFLICT = "ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at";

function installed(db: DatabaseSync): boolean {
  if (!exists(db, "table", "job_workload_meta")) return false;
  const row = db.prepare("SELECT version, complete FROM job_workload_meta WHERE id=1").get() as
    { version: number; complete: number } | undefined;
  if (!row || row.version !== VERSION || (row.complete !== 0 && row.complete !== 1))
    throw new Error("the jobs' workload lookup has an unsupported version");
  return true;
}

export function installJobWorkloadEnded(db: DatabaseSync): void {
  if (installed(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db)) {
      db.exec(SCHEMA);
      if (db.prepare(`SELECT 1 FROM jobs LIMIT 1 OFFSET ${BATCH}`).get() === undefined)
        db.exec(`${UPSERT} ${CONFLICT}; INSERT INTO job_workload_meta VALUES (1, ${VERSION}, 1, NULL, NULL);`);
      else db.exec(`INSERT INTO job_workload_meta VALUES (1, ${VERSION}, 0, NULL, (SELECT MAX(rowid) FROM jobs));`);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

type Meta = { version: number; complete: number; cursor: string | null; end_id: string | null };
export const jobWorkloadEndedMeta = (db: DatabaseSync) => db.prepare(`SELECT version, complete, CAST(cursor AS TEXT) cursor,
  CAST(end_id AS TEXT) end_id FROM job_workload_meta WHERE id=1`).get() as Meta | undefined;

export function hasJobWorkloadEnded(db: DatabaseSync): boolean {
  return exists(db, "table", "job_workload_meta") && exists(db, "table", "job_workload_ended") && exists(db, "table", "job_workload_by_id");
}

export function jobWorkloadEndedReady(db: DatabaseSync): boolean {
  if (!hasJobWorkloadEnded(db)) return false;
  const m = jobWorkloadEndedMeta(db);
  return m !== undefined && m.version === VERSION && m.complete === 1;
}

export function jobWorkloadEndedNeedsWork(db: DatabaseSync): boolean {
  return hasJobWorkloadEnded(db) && installed(db) && jobWorkloadEndedMeta(db)!.complete === 0;
}
