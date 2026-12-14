// The recent chat_list: count and order the chats first, then read details only for those displayed. The count and
// ordering still consider every chat, but need neither each chat's people nor its merged messages.
import type { DatabaseSync } from "node:sqlite";
import { toThread, type Membership, type MessageRow, type SessionRow, type ThreadSummary } from "./rows.ts";

export type ChatListSession = Pick<SessionRow, "key" | "title" | "archivedAt" | "ws" | "runtime" | "model" | "effort" | "running" | "createdBy">;
export type ChatListThread = Pick<ThreadSummary, "thread" | "sessions" | "lastMessage" | "firstText">;
export type RecentChatList = { threads: ChatListThread[]; sessions: ChatListSession[]; total: number };
export type ChatListFilter = { model?: string; createdBy?: string; archived?: boolean; project?: string; offset?: number };

/// A chat with a home belongs there; otherwise it belongs to any of its sessions' workspaces, or the home workspace
/// when it has none. Unknown sessions, and sessions with no workspace, belong to the home workspace too.
const CHAT_FROM = `FROM threads t
  LEFT JOIN sessions h ON h.key = t.home
  LEFT JOIN thread_state s ON s.thread = t.id
  LEFT JOIN entries e ON e.thread = t.id AND e.n = s.said_n AND e.kind = 'message'`;
const CHAT_SCOPE = `?1 IS NULL OR CASE
    WHEN t.home IS NOT NULL THEN COALESCE(h.ws, ?2) = ?1
    WHEN NOT EXISTS (SELECT 1 FROM thread_sessions m WHERE m.thread = t.id) THEN ?2 = ?1
    ELSE EXISTS (SELECT 1 FROM thread_sessions m LEFT JOIN sessions a ON a.key = m.session
                 WHERE m.thread = t.id AND COALESCE(a.ws, ?2) = ?1)
  END`;
const SCOPED_CHATS = `${CHAT_FROM}\n  WHERE ${CHAT_SCOPE}`;
const CHAT_ORDER = "ORDER BY COALESCE(e.at, t.created_at) DESC, COALESCE(e.at, 0) DESC, t.created_at DESC, t.id DESC";
export const RECENT_CHAT_LIST = `SELECT t.id, COUNT(*) OVER () AS total ${SCOPED_CHATS} ${CHAT_ORDER} LIMIT ?3`;
const SEARCH_CHAT_MEMBERS = `(SELECT json_group_array(json_object('session', x.session, 'connect', x.connect, 'joinedAt', x.joined_at,
       'title', x.title, 'archivedAt', x.archived_at, 'ws', x.ws, 'runtime', x.runtime, 'model', x.model, 'effort', x.effort,
       'running', x.running, 'createdBy', x.created_by, 'present', x.present))
     FROM (SELECT m.session, m.connect, m.joined_at, a.title, a.archived_at, a.ws, a.runtime, a.model, a.effort, a.running, a.created_by, a.key IS NOT NULL AS present
       FROM thread_sessions m LEFT JOIN sessions a ON a.key = m.session WHERE m.thread = t.id
       ORDER BY m.joined_at, m.rowid) x) AS members`;
// Count and page the same narrow keys in one snapshot. An empty page still has the count row.
// The outer join must restore the order, including the final tie breaker.
const PAGE_ORDER = "ORDER BY p.stamp DESC, p.said DESC, p.created_at DESC, p.id DESC";
const SEARCH_CHAT_PAGE = `WITH scoped AS MATERIALIZED (
  SELECT t.id, COALESCE(e.at, t.created_at) AS stamp, COALESCE(e.at, 0) AS said, t.created_at
  ${CHAT_FROM}
  WHERE (${CHAT_SCOPE})
    AND (?3 IS NULL OR (CASE WHEN typeof(t.project) = 'text' THEN t.project ELSE '' END) = ?3)
    AND (?4 IS NULL OR (t.hidden_at IS NOT NULL OR
      (h.archived_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM thread_sessions m WHERE m.thread = t.id AND m.session = t.home))) = ?4)
), page AS MATERIALIZED (
  SELECT p.* FROM scoped p ${PAGE_ORDER} LIMIT ?5 OFFSET ?6
)
SELECT c.page_total, t.*, ${SEARCH_CHAT_MEMBERS}
FROM (SELECT COUNT(*) AS page_total FROM scoped) c
LEFT JOIN page p ON TRUE
LEFT JOIN threads t ON t.id = p.id
${PAGE_ORDER}`;
const SEARCH_CHAT_TEXTS_BATCH = `SELECT CAST(j.value AS INTEGER) AS id,
    CASE WHEN e.n IS NULL THEN NULL ELSE COALESCE((SELECT m.text FROM merged m WHERE m.thread = s.thread AND m.n = s.said_n), '') END AS said_text,
    (SELECT substr(m.text, 1, 300) FROM merged m WHERE m.thread = s.thread AND m.n = s.person_n) AS first_text
  FROM json_each(?) j
  LEFT JOIN thread_state s ON s.thread = CAST(j.value AS INTEGER)
  LEFT JOIN entries e ON e.thread = s.thread AND e.n = s.said_n AND e.kind = 'message'`;
const SEARCH_CHAT_FIRST_TEXT = "SELECT substr(m.text, 1, 300) AS t FROM thread_state s JOIN merged m ON m.thread = s.thread AND m.n = s.person_n WHERE s.thread = ?";
const SEARCH_TEXT_BATCH_SIZE = 500;
// The search reads each scoped chat's narrow keys and its words once, with no order, no `t.*` and no members: the matched
// alone are ordered in memory (`hitOrder`), and only the page's rows read whole.
const SEARCH_SCAN_KEYS = "t.id, t.title, t.auto_title, t.created_by, t.created_at, COALESCE(e.at, t.created_at) AS stamp, COALESCE(e.at, 0) AS said";
// A schema missing a column the narrow scan names, or a filter SQL cannot take, reads `t.*`, filtered in memory as before.
const SEARCH_SCAN_WIDE = "t.*, COALESCE(e.at, t.created_at) AS stamp, COALESCE(e.at, 0) AS said";
const SEARCH_SCAN_TEXTS = `,
    CASE WHEN e.n IS NULL THEN NULL ELSE COALESCE((SELECT m.text FROM merged m WHERE m.thread = t.id AND m.n = s.said_n), '') END AS said_text,
    (SELECT substr(m.text, 1, 300) FROM merged m WHERE m.thread = t.id AND m.n = s.person_n) AS first_text`;
// The page read's filters (SEARCH_CHAT_PAGE), each with the parameter after the scope's.
const SEARCH_PROJECT_IS = "(CASE WHEN typeof(t.project) = 'text' THEN t.project ELSE '' END) = ?";
const SEARCH_ARCHIVED_IS = `(t.hidden_at IS NOT NULL OR
      (h.archived_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM thread_sessions m WHERE m.thread = t.id AND m.session = t.home))) = ?`;
export function searchScan(wide: boolean, texts: boolean, project: boolean, archived: boolean): string {
  let sql = `SELECT ${wide ? SEARCH_SCAN_WIDE : SEARCH_SCAN_KEYS}${texts ? SEARCH_SCAN_TEXTS : ""}\n  ${CHAT_FROM}\n  WHERE (${CHAT_SCOPE})`;
  let n = 3;
  if (project) sql += `\n    AND ${SEARCH_PROJECT_IS}${n++}`;
  if (archived) sql += `\n    AND ${SEARCH_ARCHIVED_IS}${n}`;
  return sql;
}
export const SEARCH_SCAN_LIST = searchScan(false, true, false, false);
export const SEARCH_SCAN_LIST_KEYS = searchScan(false, false, false, false);
export const SEARCH_SCAN_LIST_WIDE = searchScan(true, false, false, false);
// Who is in the scanned chats, in no order, without a correlated subquery: by their ids for a few, whole for many.
const SEARCH_MEMBERS_OF = `SELECT m.thread, m.session, m.joined_at, m.rowid, a.title, a.model, a.created_by, a.archived_at
  FROM json_each(?1) j
  JOIN thread_sessions m ON m.thread = CAST(j.value AS INTEGER)
  LEFT JOIN sessions a ON a.key = m.session`;
const SEARCH_MEMBERS_ALL = "SELECT thread, session, joined_at, rowid FROM thread_sessions";
const SEARCH_SESSION_TITLES = "SELECT key, title FROM sessions WHERE title IS NOT NULL";
const SEARCH_SESSION_FACTS = "SELECT key, title, model, created_by, archived_at FROM sessions";
// The page's rows read whole, by their ids.
const SEARCH_PAGE_ROWS = `SELECT t.*, ${SEARCH_CHAT_MEMBERS}
FROM json_each(?1) j
JOIN threads t ON t.id = CAST(j.value AS INTEGER)`;
const SEARCH_MEMBERS_BY_ID = 500;

export function recentChatIds(db: DatabaseSync, ws: string | null, home: string | null, limit: number): { ids: number[]; total: number } {
  if (limit === 0) return { ids: [], total: 0 };
  const rows = db.prepare(RECENT_CHAT_LIST).all(ws, home, limit) as { id: number; total: number }[];
  return { ids: rows.map((r) => r.id), total: rows[0]?.total ?? 0 };
}

type SearchMember = {
  session: string; connect: string; joinedAt: number; title: string | null; archivedAt: number | null; ws: string | null;
  runtime: string | null; model: string | null; effort: string | null; running: number | null; createdBy: string | null; present: number;
};
type SearchSummary = { saidText: string | null; firstText: string | null };

export function matchesChatFilter(
  thread: { hiddenAt: number | null; home: string | null; createdBy: string | null; project?: string | null },
  members: readonly { session: string; archivedAt: number | null; model: string | null; createdBy: string | null }[],
  filter?: ChatListFilter,
): boolean {
  if (!filter) return true;
  if (filter.archived !== undefined) {
    const archived = thread.hiddenAt !== null || (thread.home !== null && members.some((m) => m.session === thread.home && m.archivedAt !== null));
    if (filter.archived !== archived) return false;
  }
  if (filter.project !== undefined) {
    const cur = thread.project ?? null;
    if (filter.project === "") {
      if (cur !== null && cur !== "") return false;
    } else if (cur !== filter.project) {
      return false;
    }
  }
  if (filter.model) {
    const want = filter.model.toLowerCase();
    if (!members.some((m) => (m.model ?? "").toLowerCase().includes(want))) return false;
  }
  if (filter.createdBy) {
    const want = filter.createdBy.toLowerCase();
    const creators = [thread.createdBy, ...members.map((m) => m.createdBy)].filter((c): c is string => c !== null && c !== "");
    if (!creators.some((c) => c.toLowerCase().includes(want))) return false;
  }
  return true;
}

// Leave coercions and text / member matching to the original JS path.
function pageStatement(db: DatabaseSync, limit: number, filter?: ChatListFilter) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
    (filter !== undefined && (filter === null || typeof filter !== "object" || Array.isArray(filter))) ||
    filter?.model !== undefined || filter?.createdBy !== undefined ||
    (filter?.offset !== undefined && (!Number.isInteger(filter.offset) || filter.offset < 0 || filter.offset > 0x7fffffff)) ||
    (filter?.archived !== undefined && typeof filter.archived !== "boolean") ||
    (filter?.project !== undefined && (typeof filter.project !== "string" || !filter.project.isWellFormed()))) return null;
  try {
    return db.prepare(SEARCH_CHAT_PAGE);
  } catch (error) {
    // Only the two columns introduced by the page predicate may be missing on an old database.
    if (error instanceof Error && (error as { errcode?: number }).errcode === 1 &&
      (error.message === "no such column: t.project" || error.message === "no such column: t.hidden_at")) return null;
    throw error;
  }
}

type ScanMember = { session: unknown; joined: unknown; rowid: unknown; title: unknown; model: unknown; createdBy: unknown; archivedAt: unknown };
type ScanRow = Record<string, unknown>;

const sqlRank = (v: unknown) => v === null || v === undefined ? 0 : typeof v === "number" || typeof v === "bigint" ? 1 : typeof v === "string" ? 2 : 3;
/// SQLite's order of two values as ORDER BY sorts them (NULL, numbers, text by its bytes, BLOB).
function sqlOrder(a: unknown, b: unknown): number {
  const ra = sqlRank(a), rb = sqlRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
  if (ra === 2) return Buffer.compare(Buffer.from(a as string), Buffer.from(b as string));
  return 0;
}
/// The scan's order of two matched chats: `COALESCE(e.at, t.created_at) DESC, COALESCE(e.at, 0) DESC, t.created_at DESC, t.id DESC`.
const hitOrder = (a: ScanRow, b: ScanRow) =>
  sqlOrder(b.stamp, a.stamp) || sqlOrder(b.said, a.said) || sqlOrder(b.created_at, a.created_at) || sqlOrder(b.id, a.id);
const memberOrder = (a: ScanMember, b: ScanMember) => sqlOrder(a.joined, b.joined) || sqlOrder(a.rowid, b.rowid);

/// Who is in each of the scanned chats, by chat id, each chat's people as SEARCH_CHAT_MEMBERS orders them (`joined_at`,
/// then `rowid`). `facts`: their model, creator and archived mark too, not only their title. `narrowed`: the scan kept
/// only the chats a filter names, so a few are read by their ids; a scan of every chat reads them whole, at any size.
function scanMembers(db: DatabaseSync, rows: ScanRow[], facts: boolean, narrowed: boolean): Map<unknown, ScanMember[]> {
  const out = new Map<unknown, ScanMember[]>();
  const add = (thread: unknown, m: ScanMember) => {
    const ms = out.get(thread);
    if (ms) ms.push(m);
    else out.set(thread, [m]);
  };
  if (narrowed && rows.length <= SEARCH_MEMBERS_BY_ID) {
    for (const r of db.prepare(SEARCH_MEMBERS_OF).iterate(JSON.stringify(rows.map((row) => String(row.id))))) {
      add(r.thread, { session: r.session, joined: r.joined_at, rowid: r.rowid, title: r.title, model: r.model, createdBy: r.created_by, archivedAt: r.archived_at });
    }
  } else {
    // Most of the station: two scans joined here cost less than a lookup of each member.
    const known = new Map<unknown, Record<string, unknown>>();
    for (const r of db.prepare(facts ? SEARCH_SESSION_FACTS : SEARCH_SESSION_TITLES).iterate()) known.set(r.key, r);
    for (const r of db.prepare(SEARCH_MEMBERS_ALL).iterate()) {
      const s = known.get(r.session);
      add(r.thread, { session: r.session, joined: r.joined_at, rowid: r.rowid, title: s?.title ?? null, model: s?.model ?? null, createdBy: s?.created_by ?? null, archivedAt: s?.archived_at ?? null });
    }
  }
  for (const ms of out.values()) if (ms.length >= 2) ms.sort(memberOrder);
  return out;
}

const noChats = (): RecentChatList => ({ threads: [], sessions: [], total: 0 });

/// Search needs the titles and latest words of every chat in scope, but not its people, unread count or letters. Keep
/// only matched chats for the page, and count the rest without sending all of their details back to the hub.
export function searchChats(db: DatabaseSync, ws: string | null, home: string | null, limit: number, query: string,
  last: (id: number) => MessageRow | null, summary?: (id: number) => SearchSummary, filter?: ChatListFilter): RecentChatList {
  if (limit === 0) return noChats();
  const offset = typeof filter?.offset === "number" && Number.isFinite(filter.offset) && filter.offset > 0 ? Math.trunc(filter.offset) : 0;
  const threads: ChatListThread[] = [];
  const sessions = new Map<string, ChatListSession>();
  let firstTextStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  const list = (row: Record<string, unknown>, found: string | null) => {
    const thread = toThread(row);
    const members = JSON.parse(row.members as string) as SearchMember[];
    let firstText = found;
    if (query === "" && thread.title === null && thread.autoTitle === null) {
      if (summary) firstText = summary(thread.id).firstText;
      else {
        firstTextStmt ??= db.prepare(SEARCH_CHAT_FIRST_TEXT);
        firstText = (firstTextStmt.get(thread.id) as { t: string | null } | undefined)?.t ?? null;
      }
    }
    for (const m of members) {
      if (m.present) {
        sessions.set(m.session, {
          key: m.session, title: m.title, archivedAt: m.archivedAt, ws: m.ws,
          runtime: m.runtime ?? "", model: m.model, effort: m.effort, running: Boolean(m.running), createdBy: m.createdBy,
        });
      }
    }
    threads.push({ thread, sessions: members.map((m): Membership => ({ thread: thread.id, session: m.session, connect: m.connect, joinedAt: m.joinedAt })), lastMessage: last(thread.id), firstText });
  };
  const page = query === "" ? pageStatement(db, limit, filter) : null;
  if (page) {
    let total = 0;
    for (const row of page.iterate(ws, home, filter?.project ?? null, filter?.archived === undefined ? null : Number(filter.archived), limit, offset)) {
      total = row.page_total as number;
      if (row.id !== null) list(row, null);
    }
    return { threads, sessions: [...sessions.values()], total };
  }
  const hasFilter = filter !== undefined && (filter.archived !== undefined || filter.project !== undefined || Boolean(filter.model) || Boolean(filter.createdBy));
  const needTextsInSql = summary === undefined && query !== "" && !hasFilter;
  const useBatchTexts = summary === undefined && query !== "" && hasFilter;
  // 1. The scoped chats' narrow keys, the page read's filters in SQL where SQL can take them as the page read does.
  const project = filter?.project, archived = filter?.archived;
  const inSql = (project === undefined || (typeof project === "string" && project.isWellFormed())) && (archived === undefined || typeof archived === "boolean");
  let wide = !inSql;
  let rows: ScanRow[];
  if (inSql) {
    const args: unknown[] = [ws, home];
    if (project !== undefined) args.push(project);
    if (archived !== undefined) args.push(Number(archived));
    try {
      rows = db.prepare(searchScan(false, needTextsInSql, project !== undefined, archived !== undefined)).all(...(args as [])) as ScanRow[];
    } catch (error) {
      // An old schema: the original read of `t.*`, filtered in memory.
      if (!(error instanceof Error && (error as { errcode?: number }).errcode === 1 && error.message.startsWith("no such column: t."))) throw error;
      wide = true;
    }
  }
  if (wide) rows = db.prepare(searchScan(true, needTextsInSql, false, false)).all(ws, home) as ScanRow[];
  if (rows!.length === 0) return noChats();
  // 2. Who is in them, only where the match or a filter reads it.
  const archivedHere = wide && archived !== undefined;
  const facts = Boolean(filter?.model) || Boolean(filter?.createdBy) || archivedHere;
  const membersOf = query !== "" || facts ? scanMembers(db, rows!, facts, !wide && (project !== undefined || archived !== undefined)) : new Map<unknown, ScanMember[]>();
  const memberFilter = wide ? filter : filter && { model: filter.model, createdBy: filter.createdBy };
  const candidates: { row: ScanRow; members: ScanMember[] }[] = [];
  for (const row of rows!) {
    const members = membersOf.get(row.id) ?? [];
    if (memberFilter && !matchesChatFilter(
      wide ? toThread(row) : { hiddenAt: null, home: null, createdBy: row.created_by as string | null },
      members as { session: string; archivedAt: number | null; model: string | null; createdBy: string | null }[], memberFilter)) continue;
    candidates.push({ row, members });
  }
  const batchTexts = new Map<number, SearchSummary>();
  if (useBatchTexts && candidates.length > 0) {
    const stmt = db.prepare(SEARCH_CHAT_TEXTS_BATCH);
    for (let start = 0; start < candidates.length; start += SEARCH_TEXT_BATCH_SIZE) {
      const ids = candidates.slice(start, start + SEARCH_TEXT_BATCH_SIZE).map((c) => String(c.row.id));
      for (const r of stmt.all(JSON.stringify(ids)) as { id: number; said_text: string | null; first_text: string | null }[]) {
        batchTexts.set(r.id, { saidText: r.said_text, firstText: r.first_text });
      }
    }
  }
  // 3. Match in memory, order only the matched, read only the page whole.
  const hits: ScanRow[] = [];
  const foundFirst = new Map<unknown, string | null>();
  for (const { row, members } of candidates) {
    if (query !== "") {
      const id = row.id as number;
      const found = summary ? summary(id) : useBatchTexts ? (batchTexts.get(id) ?? { saidText: null, firstText: null }) : undefined;
      const firstText = found === undefined ? row.first_text as string | null : found.firstText;
      const titles = [row.title, row.auto_title, firstText, ...members.map((m) => m.title ?? null)].filter((x) => x !== null);
      const saidText = found === undefined ? row.said_text : found.saidText;
      const haystack = `${titles.join(" ")} ${saidText ?? ""} ${members.map((m) => m.session).join(" ")}`.toLowerCase();
      if (!haystack.includes(query)) continue;
      foundFirst.set(row.id, firstText);
    }
    hits.push(row);
  }
  const ids: string[] = [];
  if (offset < hits.length) {
    hits.sort(hitOrder);
    for (let i = offset; i < hits.length && ids.length < limit; i++) ids.push(String(hits[i]!.id));
  }
  if (ids.length > 0) {
    const whole = new Map<string, Record<string, unknown>>();
    for (const row of db.prepare(SEARCH_PAGE_ROWS).iterate(JSON.stringify(ids))) whole.set(String(row.id), row);
    for (const id of ids) {
      const row = whole.get(id);
      if (row) list(row, (foundFirst.get(row.id) ?? null) as string | null);
    }
  }
  return { threads, sessions: [...sessions.values()], total: hits.length };
}
