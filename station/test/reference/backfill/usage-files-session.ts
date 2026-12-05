// Reference step for `usage-files-session` (`station/src/store/usage-files-session.ts`), matching `station/mb/src/legacy`
// `usage_files_session_step` and `pion/station` `builders_legacy` `usage-files-session`.
import type { DatabaseSync } from "node:sqlite";
import { BATCH, hasUsageFilesSession, usageFilesSessionMeta, VERSION } from "../../../src/store/usage-files-session.ts";

export * from "../../../src/store/usage-files-session.ts";

export function usageFilesSessionStep(db: DatabaseSync): { done: boolean; visited: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hasUsageFilesSession(db)) { db.exec("COMMIT"); return { done: true, visited: 0 }; }
    const m = usageFilesSessionMeta(db);
    if (!m || m.version !== VERSION || (m.complete !== 0 && m.complete !== 1))
      throw new Error("unsupported preparation of the usage files' sessions");
    if (m.complete === 1 || m.end_id === null) {
      if (m.complete === 0) db.prepare("UPDATE usage_files_session_meta SET complete=1 WHERE id=1").run();
      db.exec("COMMIT");
      return { done: true, visited: 0 };
    }
    const rows = (m.cursor === null
      ? db.prepare("SELECT CAST(rowid AS TEXT) id FROM usage_files WHERE rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.end_id, BATCH)
      : db.prepare("SELECT CAST(rowid AS TEXT) id FROM usage_files WHERE rowid>CAST(? AS INTEGER) AND rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.cursor, m.end_id, BATCH)) as { id: string }[];
    const put = db.prepare(`INSERT INTO usage_files_session_by_path(path, session) SELECT u.path, u.session FROM usage_files u
      WHERE u.rowid=CAST(? AS INTEGER) AND u.path IS NOT NULL AND u.session IS NOT NULL
      ON CONFLICT(path) DO UPDATE SET session=excluded.session`);
    for (const r of rows) put.run(r.id);
    const done = rows.length < BATCH || rows.at(-1)?.id === m.end_id;
    db.prepare("UPDATE usage_files_session_meta SET cursor=CAST(? AS INTEGER),complete=? WHERE id=1").run(rows.at(-1)?.id ?? m.cursor, done ? 1 : 0);
    db.exec("COMMIT");
    return { done, visited: rows.length };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}
