// usage_files indexed by (session, path) without scanning the full table at startup or during handover chatPage reads.
// On a small store (<= BATCH rows), Store.open populates it immediately; on a larger older store, Store.open installs
// empty WITHOUT ROWID tables and O(log N) write triggers in 0 ms, and `session-backfill` (`usage-files-session`) copies
// historical rows in bounded 64-row steps while chatPage falls back to the original query until complete.
import type { DatabaseSync } from "node:sqlite";

export const VERSION = 1;
export const BATCH = 64;

export const USAGE_FILES_PAGE_INDEXED =
  "SELECT u.* FROM usage_files_by_session k CROSS JOIN usage_files u ON u.path = k.path AND u.session = k.session WHERE k.session = ? AND k.path > ? ORDER BY k.path LIMIT ?";
export const USAGE_FILES_PAGE_FALLBACK =
  "SELECT * FROM usage_files WHERE session = ? AND path > ? ORDER BY path LIMIT ?";

const exists = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name) !== undefined;

const reconcile = (paths: string) => `DELETE FROM usage_files_session_by_path WHERE path IN (${paths});
  INSERT OR REPLACE INTO usage_files_session_by_path(path, session)
    SELECT path, session FROM usage_files WHERE path IN (${paths}) AND path IS NOT NULL AND session IS NOT NULL;`;

// `usage_files_session_by_path` (path -> session) is needed because `INSERT OR REPLACE INTO usage_files` with default
// `recursive_triggers = OFF` skips `AFTER DELETE` and does not expose `OLD.session` to `AFTER INSERT`; this reverse
// lookup lets the trigger evict any superseded `(old_session, path)` row from `usage_files_by_session` in O(log N).
const SCHEMA = `
  CREATE TABLE usage_files_session_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
  CREATE TABLE usage_files_session_by_path(path TEXT PRIMARY KEY, session TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE usage_files_by_session(session TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (session, path)) WITHOUT ROWID;
  CREATE TRIGGER usage_files_session_path_add AFTER INSERT ON usage_files_session_by_path BEGIN
    INSERT OR IGNORE INTO usage_files_by_session(session, path) VALUES (NEW.session, NEW.path);
  END;
  CREATE TRIGGER usage_files_session_path_drop AFTER DELETE ON usage_files_session_by_path BEGIN
    DELETE FROM usage_files_by_session WHERE session = OLD.session AND path = OLD.path;
  END;
  CREATE TRIGGER usage_files_session_path_change AFTER UPDATE ON usage_files_session_by_path
    WHEN OLD.session IS NOT NEW.session OR OLD.path IS NOT NEW.path BEGIN
    DELETE FROM usage_files_by_session WHERE session = OLD.session AND path = OLD.path;
    INSERT OR IGNORE INTO usage_files_by_session(session, path) VALUES (NEW.session, NEW.path);
  END;
  CREATE TRIGGER usage_files_session_add AFTER INSERT ON usage_files BEGIN ${reconcile("NEW.path")} END;
  CREATE TRIGGER usage_files_session_change AFTER UPDATE OF path, session ON usage_files
    WHEN OLD.path IS NOT NEW.path OR OLD.session IS NOT NEW.session BEGIN ${reconcile("OLD.path, NEW.path")} END;
  CREATE TRIGGER usage_files_session_drop AFTER DELETE ON usage_files WHEN OLD.path IS NOT NULL BEGIN
    DELETE FROM usage_files_session_by_path WHERE path = OLD.path;
  END;`;

const UPSERT = `INSERT INTO usage_files_session_by_path(path, session)
  SELECT path, session FROM usage_files WHERE path IS NOT NULL AND session IS NOT NULL`;
const CONFLICT = "ON CONFLICT(path) DO UPDATE SET session = excluded.session";

function installed(db: DatabaseSync): boolean {
  if (!exists(db, "table", "usage_files_session_meta")) return false;
  const row = db.prepare("SELECT version, complete FROM usage_files_session_meta WHERE id=1").get() as
    { version: number; complete: number } | undefined;
  if (!row || row.version !== VERSION || (row.complete !== 0 && row.complete !== 1))
    throw new Error("the usage files' session lookup has an unsupported version");
  return true;
}

export function installUsageFilesSession(db: DatabaseSync): void {
  if (installed(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db)) {
      db.exec(SCHEMA);
      if (db.prepare(`SELECT 1 FROM usage_files LIMIT 1 OFFSET ${BATCH}`).get() === undefined)
        db.exec(`${UPSERT} ${CONFLICT}; INSERT INTO usage_files_session_meta VALUES (1, ${VERSION}, 1, NULL, NULL);`);
      else db.exec(`INSERT INTO usage_files_session_meta VALUES (1, ${VERSION}, 0, NULL, (SELECT MAX(rowid) FROM usage_files));`);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

type Meta = { version: number; complete: number; cursor: string | null; end_id: string | null };
export const usageFilesSessionMeta = (db: DatabaseSync) => db.prepare(`SELECT version, complete, CAST(cursor AS TEXT) cursor,
  CAST(end_id AS TEXT) end_id FROM usage_files_session_meta WHERE id=1`).get() as Meta | undefined;

export function hasUsageFilesSession(db: DatabaseSync): boolean {
  return exists(db, "table", "usage_files_session_meta")
    && exists(db, "table", "usage_files_by_session")
    && exists(db, "table", "usage_files_session_by_path");
}

export function usageFilesSessionReady(db: DatabaseSync): boolean {
  if (!hasUsageFilesSession(db)) return false;
  const m = usageFilesSessionMeta(db);
  return m?.version === VERSION && m.complete === 1;
}

export function usageFilesSessionNeedsWork(db: DatabaseSync): boolean {
  return hasUsageFilesSession(db) && installed(db) && usageFilesSessionMeta(db)!.complete === 0;
}
