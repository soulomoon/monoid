// The share table keeps lapsed grants so another workspace can be told why access ended. Prepare their deadlines in
// bounded batches; an older station's writes only journal keys and never parse a chat's shares in its transaction.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { type Json, NO_EXPIRY_USED, XSHARE_IDLE_MS, shareLive, toChatShare } from "./rows.ts";

export const VERSION = 1;
const EXISTS = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_share_index_meta'";
const DIRTY_LIMIT = 64;
const SHARE_CHARS_LIMIT = 16_384;
const SHARE_TARGET_LIMIT = 16;
// Store reads are frequent; compiling the readiness and lookup statements on each one would penalize stations with
// few shares even before an index is needed. A connection keeps only these fixed statements for its own lifetime.
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
export const presence = new WeakMap<DatabaseSync, boolean>();
function statement(db: DatabaseSync, sql: string): StatementSync {
  let cached = statements.get(db);
  if (cached === undefined) { cached = new Map(); statements.set(db, cached); }
  let result = cached.get(sql);
  if (result === undefined) { result = db.prepare(sql); cached.set(sql, result); }
  return result;
}
export const dirty = (key: string) => `INSERT INTO chat_share_dirty (session)
  SELECT ${key} WHERE ${key} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM chat_share_dirty d WHERE d.session = ${key});`;
export const conflicts = `INSERT INTO chat_share_dirty (session)
  SELECT s.session FROM chat_shares s WHERE s.rowid = NEW.rowid AND s.session IS NOT NEW.session
    AND s.session IS NOT NULL AND NOT EXISTS (SELECT 1 FROM chat_share_dirty d WHERE d.session = s.session);`;

export const SHARE_DIRTY = "SELECT session FROM chat_share_dirty ORDER BY session LIMIT ?";
export const SHARE_MANY = "SELECT 1 FROM chat_shares LIMIT 1 OFFSET 32";
const OVERLAY = `SELECT c.* FROM (SELECT session FROM chat_share_dirty UNION SELECT session FROM chat_share_uncertain) k
  CROSS JOIN chat_shares c ON c.session = k.session`;
const CLEAN = "NOT EXISTS (SELECT 1 FROM chat_share_dirty d WHERE d.session = t.session)";
export const SHARE_LIVE = `WITH keys AS (
  SELECT t.session FROM chat_share_targets t INDEXED BY chat_share_target_time WHERE t.used > ?1 AND ${CLEAN}
  UNION SELECT session FROM chat_share_dirty UNION SELECT session FROM chat_share_uncertain
)
SELECT c.* FROM keys k CROSS JOIN chat_shares c ON c.session = k.session ORDER BY c.rowid`;
export const SHARE_DUE = `WITH keys AS (
  SELECT t.session FROM chat_share_targets t INDEXED BY chat_share_target_time WHERE t.used > ?1 AND t.used <= ?2 AND ${CLEAN}
  UNION SELECT session FROM chat_share_dirty UNION SELECT session FROM chat_share_uncertain
)
SELECT c.* FROM keys k CROSS JOIN chat_shares c ON c.session = k.session ORDER BY c.rowid`;
export const SHARE_NEXT_TIME = `SELECT t.used FROM chat_share_targets t INDEXED BY chat_share_target_time
  WHERE t.used > ? AND ${CLEAN} ORDER BY t.used LIMIT 1`;
export const SHARE_LAPSED_WORKSPACE = `SELECT 1 FROM chat_share_targets t INDEXED BY chat_share_target_workspace
  WHERE t.workspace = ? AND t.used <= ? AND ${CLEAN} LIMIT 1`;

export function hasChatShareIndex(db: DatabaseSync): boolean {
  const known = presence.get(db);
  if (known !== undefined) return known;
  const found = statement(db, EXISTS).get() !== undefined;
  presence.set(db, found);
  return found;
}

/// The worker installs the schema on another connection; refresh the cached absence once it has finished.
export function refreshChatShareIndex(db: DatabaseSync): boolean {
  presence.delete(db);
  return hasChatShareIndex(db);
}

export function chatShareIndexReady(db: DatabaseSync): boolean {
  return hasChatShareIndex(db) && statement(db, `SELECT 1 FROM chat_share_index_meta WHERE id = 1 AND version = ? AND phase = 1
    AND NOT EXISTS (SELECT 1 FROM chat_share_dirty LIMIT 1)`).get(VERSION) !== undefined;
}

export function effectiveShareUsed(t: { used: number; idleMs: number }): number | null {
  if (!Number.isSafeInteger(t.used) || !Number.isSafeInteger(t.idleMs) || t.idleMs < 0) return null;
  if (t.idleMs === 0) return NO_EXPIRY_USED;
  const end = t.used + t.idleMs;
  const eff = end - XSHARE_IDLE_MS;
  if (!Number.isSafeInteger(end) || !Number.isSafeInteger(eff) || eff >= NO_EXPIRY_USED) return null;
  return eff;
}

export function shareValues(row: Json): ReturnType<typeof toChatShare>["to"] | null {
  try {
    if (typeof row.shared !== "string" || row.shared.length > SHARE_CHARS_LIMIT) return null;
    let raw: unknown = [];
    try { raw = JSON.parse(row.shared); } catch {}
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item?.workspace === "string" && item.idleMs !== undefined && item.idleMs !== null) {
          if (typeof item.idleMs !== "number" || !Number.isSafeInteger(item.idleMs) || item.idleMs < 0) return null;
        }
      }
    }
    const values = toChatShare(row).to;
    return values.length <= SHARE_TARGET_LIMIT && values.every((t) => effectiveShareUsed(t) !== null)
      ? values : null;
  } catch { return null; }
}

function snapshot<T>(db: DatabaseSync, now: number, read: () => T): T | null {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(now - XSHARE_IDLE_MS) || now - XSHARE_IDLE_MS >= NO_EXPIRY_USED || !hasChatShareIndex(db)) return null;
  db.exec("BEGIN");
  try {
    const prepared = statement(db, "SELECT 1 FROM chat_share_index_meta WHERE id = 1 AND version = ? AND phase = 1").get(VERSION);
    const dirtyKeys = statement(db, SHARE_DIRTY).all(DIRTY_LIMIT + 1) as { session: string }[];
    // An old SQLite table can contain a null primary key. Preserve the old answer until it is removed.
    const nullKey = statement(db, "SELECT 1 FROM chat_shares WHERE session IS NULL LIMIT 1").get();
    const uncertain = statement(db, "SELECT 1 FROM chat_share_uncertain LIMIT 1").get();
    if (prepared === undefined || dirtyKeys.length > DIRTY_LIMIT || nullKey !== undefined || uncertain !== undefined) {
      db.exec("COMMIT"); return null;
    }
    const source = statement(db, "SELECT * FROM chat_shares WHERE session = ?");
    for (const { session } of dirtyKeys) {
      const row = source.get(session) as Json | undefined;
      if (row !== undefined && shareValues(row) === null) { db.exec("COMMIT"); return null; }
    }
    const result = read();
    db.exec("COMMIT");
    return result;
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

export function liveChatShareRows(db: DatabaseSync, now: number): Json[] | null {
  return snapshot(db, now, () => statement(db, SHARE_LIVE).all(now - XSHARE_IDLE_MS) as Json[]);
}

export function dueChatShareRows(db: DatabaseSync, since: number, now: number): { rows: Json[]; next: number | null } | null {
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(since - XSHARE_IDLE_MS)) return null;
  return snapshot(db, now, () => {
    const rows = statement(db, SHARE_DUE).all(since - XSHARE_IDLE_MS, now - XSHARE_IDLE_MS) as Json[];
    const earliest = statement(db, SHARE_NEXT_TIME).get(now - XSHARE_IDLE_MS) as { used: number } | undefined;
    return { rows, next: earliest === undefined || earliest.used >= NO_EXPIRY_USED ? null : earliest.used + XSHARE_IDLE_MS };
  });
}

/// Only guests already known to the sharing service can be forgotten; seek each one's earliest retained grant.
export function lapsedChatShareWorkspaces(db: DatabaseSync, workspaces: readonly string[], now: number): Set<string> | null {
  return snapshot(db, now, () => {
    const found = new Set<string>();
    const wanted = new Set(workspaces);
    const lookup = statement(db, SHARE_LAPSED_WORKSPACE);
    for (const workspace of wanted) if (lookup.get(workspace, now - XSHARE_IDLE_MS) !== undefined) found.add(workspace);
    for (const row of statement(db, OVERLAY).all() as Json[]) for (const t of toChatShare(row).to)
      if (wanted.has(t.workspace) && !shareLive(t, now)) found.add(t.workspace);
    return found;
  });
}
