// Covering ended-turn index ordered by `(ended_at, id)` so `usageWorkload` never touches the wide `turns` table
// (which holds multi-KB `detail`/`wait_for`/`need` text columns) on 24h/7d/30d reads.
// On a small store (<= BATCH turns), Store.open populates it immediately; on a larger older store, Store.open installs
// empty WITHOUT ROWID tables and O(log N) write triggers in 0 ms, and `session-backfill` (`turn-workload-ended`) copies
// historical rows in bounded 64-row steps while `usageWorkload` seamlessly falls back to `turns INDEXED BY turns_ended`.
import type { DatabaseSync } from "node:sqlite";

export const VERSION = 1;
export const BATCH = 64;

const exists = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name) !== undefined;

const PRED =
  "id IS NOT NULL AND ended_at IS NOT NULL AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at";

const INSERT_COVERING_FOR_NEW = `INSERT OR REPLACE INTO turn_workload_ended(
    ended_at, id, session_key, started_at)
    SELECT ended_at, id, session_key, started_at
    FROM turns
    WHERE id = NEW.id AND ended_at = NEW.ended_at AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at;`;

const SCHEMA = `
  CREATE TABLE turn_workload_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
  CREATE TABLE turn_workload_by_id(id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE turn_workload_ended(
    ended_at INTEGER NOT NULL,
    id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (ended_at, id)
  ) WITHOUT ROWID;
  CREATE TRIGGER turn_workload_id_add AFTER INSERT ON turn_workload_by_id BEGIN
    ${INSERT_COVERING_FOR_NEW}
  END;
  CREATE TRIGGER turn_workload_id_drop AFTER DELETE ON turn_workload_by_id BEGIN
    DELETE FROM turn_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
  END;
  CREATE TRIGGER turn_workload_id_change AFTER UPDATE ON turn_workload_by_id BEGIN
    DELETE FROM turn_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
    ${INSERT_COVERING_FOR_NEW}
  END;
  CREATE TRIGGER turn_workload_add AFTER INSERT ON turns WHEN NEW.id IS NOT NULL BEGIN
    DELETE FROM turn_workload_by_id WHERE id = NEW.id;
    INSERT INTO turn_workload_by_id(id, ended_at)
      SELECT id, ended_at FROM turns WHERE id = NEW.id AND ${PRED};
  END;
  CREATE TRIGGER turn_workload_change AFTER UPDATE OF id, session_key, kind, started_at, ended_at ON turns
    WHEN (OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.kind IS NOT NEW.kind
      OR OLD.started_at IS NOT NEW.started_at OR OLD.ended_at IS NOT NEW.ended_at)
      AND (OLD.ended_at IS NOT NULL OR NEW.ended_at IS NOT NULL OR OLD.id IS NOT NEW.id) BEGIN
    DELETE FROM turn_workload_by_id WHERE id IN (OLD.id, NEW.id);
    INSERT INTO turn_workload_by_id(id, ended_at)
      SELECT id, ended_at FROM turns WHERE id IN (OLD.id, NEW.id) AND ${PRED};
  END;
  CREATE TRIGGER turn_workload_drop AFTER DELETE ON turns WHEN OLD.id IS NOT NULL AND OLD.ended_at IS NOT NULL BEGIN
    DELETE FROM turn_workload_by_id WHERE id = OLD.id;
  END;`;

const UPSERT = `INSERT INTO turn_workload_by_id(id, ended_at)
  SELECT id, ended_at FROM turns WHERE ${PRED}`;
const CONFLICT = "ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at";

function installed(db: DatabaseSync): boolean {
  if (!exists(db, "table", "turn_workload_meta")) return false;
  const row = db.prepare("SELECT version, complete FROM turn_workload_meta WHERE id=1").get() as
    { version: number; complete: number } | undefined;
  if (!row || row.version !== VERSION || (row.complete !== 0 && row.complete !== 1))
    throw new Error("the turns' workload lookup has an unsupported version");
  return true;
}

export function installTurnWorkloadEnded(db: DatabaseSync): void {
  if (installed(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db)) {
      db.exec(SCHEMA);
      if (db.prepare(`SELECT 1 FROM turns LIMIT 1 OFFSET ${BATCH}`).get() === undefined)
        db.exec(`${UPSERT} ${CONFLICT}; INSERT INTO turn_workload_meta VALUES (1, ${VERSION}, 1, NULL, NULL);`);
      else db.exec(`INSERT INTO turn_workload_meta VALUES (1, ${VERSION}, 0, NULL, (SELECT MAX(rowid) FROM turns));`);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

type Meta = { version: number; complete: number; cursor: string | null; end_id: string | null };
export const turnWorkloadEndedMeta = (db: DatabaseSync) => db.prepare(`SELECT version, complete, CAST(cursor AS TEXT) cursor,
  CAST(end_id AS TEXT) end_id FROM turn_workload_meta WHERE id=1`).get() as Meta | undefined;

export function hasTurnWorkloadEnded(db: DatabaseSync): boolean {
  return exists(db, "table", "turn_workload_meta") && exists(db, "table", "turn_workload_ended") && exists(db, "table", "turn_workload_by_id");
}

export function turnWorkloadEndedReady(db: DatabaseSync): boolean {
  if (!hasTurnWorkloadEnded(db)) return false;
  const m = turnWorkloadEndedMeta(db);
  return m !== undefined && m.version === VERSION && m.complete === 1;
}

export function turnWorkloadEndedNeedsWork(db: DatabaseSync): boolean {
  return hasTurnWorkloadEnded(db) && installed(db) && turnWorkloadEndedMeta(db)!.complete === 0;
}
