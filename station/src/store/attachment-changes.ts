// Log edits append. A corrected upload instead changes the attachments of an existing row.
// Keep just its latest revision, in the same transaction. No insert trigger or history scan.
// Cloud eviction deletes rows temporarily. Only deleting the thread retires its revisions.
// Installed together, also by station_store::install_attachment_changes on the same database.
import type { DatabaseSync } from "node:sqlite";

export function installAttachmentChanges(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment_changes'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS attachment_changes (
        rev INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, letter INTEGER NOT NULL, n INTEGER NOT NULL,
        UNIQUE(thread, letter, n)
      );
      CREATE INDEX IF NOT EXISTS attachment_changes_page ON attachment_changes(thread, letter, rev);
      CREATE TRIGGER IF NOT EXISTS attachment_changes_thread AFTER DELETE ON threads BEGIN
        DELETE FROM attachment_changes WHERE thread = OLD.id;
      END;
    `);
    for (const [table, letter] of [["entries", 0], ["letters", 1]] as const) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS attachment_changes_${table} AFTER UPDATE OF attachments ON ${table}
        WHEN OLD.attachments IS NOT NEW.attachments BEGIN
          INSERT INTO attachment_changes(thread, letter, n) VALUES(NEW.thread, ${letter}, NEW.n)
          ON CONFLICT(thread, letter, n) DO UPDATE SET rev = excluded.rev;
        END;
      `);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
