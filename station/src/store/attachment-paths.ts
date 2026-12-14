import type { DatabaseSync } from "node:sqlite";

export type UploadTransfer = { thread: number; from: string; to: string; owner: string };

// Only local deletion needs these paths. The last entry and letter stay in the chat.
export const EVICTED_ATTACHMENTS_DDL = `
CREATE TABLE IF NOT EXISTS evicted_attachments (
  thread INTEGER NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (thread, path)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS evicted_attachments_delete AFTER DELETE ON threads BEGIN
  DELETE FROM evicted_attachments WHERE thread = OLD.id;
END;
-- REPLACE can skip DELETE triggers when recursive triggers are off.
CREATE TRIGGER IF NOT EXISTS evicted_attachments_insert AFTER INSERT ON threads BEGIN
  DELETE FROM evicted_attachments WHERE thread = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS evicted_attachments_restore AFTER UPDATE OF cloud_evicted_at ON threads
WHEN NEW.cloud_evicted_at IS NULL BEGIN
  DELETE FROM evicted_attachments WHERE thread = OLD.id;
END;
`;

// Page by message number even when a page has no attachments. A bad record cannot authorize a deletion.
function visitPaths(db: DatabaseSync, thread: number, add: (path: string) => void, before?: [number, number]): boolean {
  let complete = true;
  for (const table of ["entries", "letters"] as const) {
    const limit = before?.[table === "entries" ? 0 : 1];
    const read = db.prepare(`SELECT n, attachments FROM ${table} WHERE thread = ? AND n > ?${limit === undefined ? "" : " AND n < ?"} ORDER BY n LIMIT 500`);
    let after = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const page = read.all(thread, after, ...(limit === undefined ? [] : [limit]));
      for (const row of page) {
        after = Number(row.n);
        if (row.attachments == null || row.attachments === "[]") continue;
        let items: unknown;
        try {
          items = JSON.parse(String(row.attachments));
        } catch {
          complete = false;
          continue;
        }
        if (!Array.isArray(items)) { complete = false; continue; }
        for (const item of items) {
          const path = item?.path;
          if (typeof path !== "string" || path.includes("\0")) complete = false;
          else if (path !== "") add(path);
        }
      }
      if (page.length < 500) break;
    }
  }
  return complete;
}

export function keepEvictedPaths(db: DatabaseSync, thread: number, before: [number, number]): void {
  const put = db.prepare("INSERT OR IGNORE INTO evicted_attachments(thread, path) VALUES (?, ?)");
  visitPaths(db, thread, (path) => put.run(thread, path), before);
}

export function collectAttachmentPaths(db: DatabaseSync, thread: number, paths: Set<string>): boolean {
  const complete = visitPaths(db, thread, (path) => paths.add(path));
  const read = db.prepare("SELECT path FROM evicted_attachments WHERE thread = ? AND path > ? ORDER BY path LIMIT 500");
  let after = "";
  for (;;) {
    const page = read.all(thread, after);
    for (const row of page) {
      after = String(row.path);
      paths.add(after);
    }
    if (page.length < 500) return complete;
  }
}
