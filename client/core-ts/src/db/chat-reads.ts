// The reads of the `chat` table a view makes, declared once each: its statement, what bounds the work SQLite does for it
// (rows by a key, the first rows of an order through an index, counts of an index alone: held of each one's plan by
// test/chat-plans.test.ts, an index it needs made in schema.ts ensureChatColumns), the keys its answer is told by, and the
// keys a written row tells (before and after it was written). Data's accessor (`Data.chatRead`) reads by them and is
// told by them; Data.#committed tells each read what a burst wrote; nothing else reads the table to answer a view
// (scripts/whole-lists.ts refuses a view reading a station's chats whole). A new read is a declaration here.
//
// A read whose answer can change by a row coming into it or leaving it by a column it does not key by (the window as
// a row is hidden, made the viewer's, archived; a count as one is archived) is keyed by its station alone, and says what
// of a row its answer reads (`by`: what puts a row in it, its place in its order, what it counts of it): a row of the
// station written, listed (`archived` 0) or archived as the read is of, tells it only where that differs before and
// after, or the row came or went (an agent's state changing tells the window nothing: its rows and their order are as
// they were). Those keyed finer (one row by its id, its session, its thread, its key, an agent's session) are told by
// the row's own key before and after, so a row that leaves the key (its session another) tells the old key too.
// chat-told.test.ts holds every declaration to it: a write that changes an answer tells it.
//
// Rows a read finds come back as (station, archived, id) first, then its own columns; the records of those it shows
// are taken from the database's cache by those keys, their JSON read only where none is held (account.ts #byKey).
import { listCounts, projectCounts } from "./chat-counts.ts";
import type { SqlRow, SqlValue } from "../host.ts";
import { type ChatFound, foundOf } from "./collection.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// What a written chat row says that the reads are told by, of its record as the writer puts its columns (account.ts
/// #chatCols, rowColumns; `state` and `watched` as Derive says them; its place, `ord`): before or after it was written.
export type ChatKeys = RowColumns & {
  station: string;
  archived: boolean;
  id: string;
  /// It asks something of its person or is unread for them (its `tone` or `asks` column).
  marked: boolean;
  /// Unconditionally computed `tone === "wait" || asks === 1` so group headers refresh even without `$marked` subscribed.
  asking: boolean;
  /// Derived row tone (`"alert"` | `"done"` | null) matching SQLite `chat.tone`.
  tone: string | null;
  /// The row's `title` column (`schema.ts` `CHAT_COLUMNS`: string or null).
  title: string | null;
  /// The sessions among its agents (`chat_agent`).
  agents: readonly string[];
  /// The tags on this chat (`chat_tag`).
  tags: readonly string[];
  state: string | null;
  watched: boolean;
  waiting: boolean;
  /// Its place in its station's order (the `ord` column), as it was written.
  ord: number;
  /// The record as it was written (what a read shows of its JSON is compared whole).
  record: J;
};

/// The columns of a record as the writer puts them (account.ts #chatCols) and SQLite makes them of its JSON (schema.ts
/// CHAT_COLUMNS: `hidden`, `led`, `archived_mark`, `archived_at`, `project`; list-rows.test.ts holds the two to each other).
export type RowColumns = {
  thread: number | null;
  session: string | null;
  clientKey: string | null;
  lastActive: number;
  pinnedAt: number | null;
  mine: boolean;
  hidden: boolean;
  /// An agent leads it (chat_create for itself, its `opener.led`): in no list, reached from its opener's info alone.
  led: boolean;
  archivedMark: boolean;
  archivedAt: number | null;
  /// Project classification: null unclassified, "" cross-project, non-empty project name.
  project: string | null;
  /// External connect's origin thread id (`origin.thread`), when present.
  originThread: number | null;
};

/// A read's key: its station, then what else it is found by.
export type ReadKey = readonly [station: string, ...rest: (string | number)[]];

export type ChatRead<P> = {
  /// The topic its readers are told by (Data.#readQuery), with its key: its own (a read told by a name another shares is
  /// told by what tells that one).
  readonly name: string;
  /// What bounds the work SQLite does for it, held of its plan by chat-plans.test.ts: `one`, rows by a key (one, or
  /// each of a few keys given), every row of `chat` it reads found by that key through an index; `first`, the first
  /// rows of an order (LIMIT), walked in the order of an index so that the LIMIT stops the walk; `count`, counts,
  /// small aggregates or the keys of the rows marked so, made of an index alone (no row of the table read).
  readonly bound: "one" | "first" | "count";
  /// Whether what it finds are rows whose records are read with them (its first three columns: station, archived, id).
  readonly records: boolean;
  readonly sql: string;
  readonly visible?: ReturnType<typeof visiblePlan>;
  /// Use these statements after the rebuild. The original statement also supplies the invalidation key.
  readonly counted?: (p: P, stations: string[]) => [string, SqlValue[]];
  readonly emptyCount?: boolean;
  readonly params: (p: P) => SqlValue[];
  /// The keys an answer depends on.
  readonly keys: (p: P) => ReadKey[];
  /// The keys a written row (before or after) tells.
  readonly of: (c: ChatKeys) => ReadKey[];
  /// What of a row its answer reads (a station's read: whether the row is in it, its place in its order, what it counts
  /// of it), compared as JSON before and after it was written: told only where it differs, or the row came or went.
  /// None: told by every write `of` names.
  readonly by?: (c: ChatKeys) => unknown;
};

const u64 = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const listed = (c: ChatKeys) => !c.archived;
/// A station's rows, listed (or archived), told by the station: what reads a station's rows by their columns.
const station = (archived: boolean) => (c: ChatKeys): ReadKey[] => (c.archived === archived ? [[c.station]] : []);
const listedNonLed = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led ? [[c.station]] : []);
const listedNonLedMine = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led ? (c.mine ? [[c.station, 0], [c.station, 1]] : [[c.station, 0]]) : []);
const listedMine = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.mine ? [[c.station]] : []);
const listedVisible = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && !c.hidden ? [[c.station]] : []);
const listedWatched = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.watched ? [[c.station]] : []);
const listedHidden = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.hidden ? [[c.station]] : []);
const listedUnread = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.record?.unread === true ? [[c.station]] : []);
const listedUnreadMine = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.record?.unread === true ? (c.mine ? [[c.station, 0], [c.station, 1]] : [[c.station, 0]]) : []);
const listedByTag = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led ? c.tags.map((tag) => [c.station, tag] as ReadKey) : []);
const listedVisibleTagged = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && !c.hidden && c.tags.length > 0 ? [[c.station]] : []);
const listedUnreadByTag = (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.record?.unread === true ? c.tags.map((tag) => [c.station, tag] as ReadKey) : []);
/// Several stations' (`stations`, as one JSON array param: one statement whatever their number).
type Stations = { stations: string[] };
const each = (p: Stations): ReadKey[] => p.stations.map((s) => [s] as ReadKey);
/// Stations as one string bound once, each between U+0001s: a row's station in it by `instr`, its place in the order
/// given by where it is found (a JSON array looked up for each row walked cost the window a third of its steps).
const inOrder = (stations: readonly string[]): string => `\u0001${stations.join("\u0001")}\u0001`;
/// What the archive shows of each archived row it reads one station at a time (archive.ts `put`'s columns).
const COLS = `c.station, c.archived, c.id, coalesce(c.archived_at, 0) AS at, c.session, c.thread, c.title,
        CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') END,
        CASE json_type(c.json, '$.archived.by') WHEN 'text' THEN json_extract(c.json, '$.archived.by') END,
        json_type(c.json, '$.archived.alone') IS 'true', c.ord, json_type(c.json, '$.opened[0]') IS NOT NULL`;
/// Rows read apart (`station␁thread`, `station␁session`) as one string bound once, each `␁station␂key␁`: '' for none,
/// so that a read with none apart works out nothing of them for each row.
/// The key a chat of no project (`chat.project` NULL) is told by among a station's projects (`windowGroups`): no
/// project's name, which `prefs.ts` and the station never make empty of a NUL.
const NO_PROJECT = "\u0000";
const keyed = (apart: readonly string[]): string => (apart.length === 0 ? "" : `\u0001${apart.map((a) => a.replace("\u0001", "\u0002")).join("\u0001")}\u0001`);

/// A record's columns as the writer puts them and SQLite makes them (RowColumns).
export function rowColumns(record: J): RowColumns {
  const mark = isObject(record?.archived);
  const at = mark ? record.archived.at : undefined;
  return {
    thread: u64(record?.thread),
    session: str(record?.session),
    clientKey: str(record?.clientKey),
    lastActive: num(record?.lastActiveAt) ?? 0,
    pinnedAt: num(record?.pinned),
    mine: record?.mine === true,
    hidden: record?.hidden === true,
    led: isObject(record?.opener) && record.opener.led === true,
    archivedMark: mark,
    archivedAt: !mark ? null : at === undefined || at === null ? num(record?.lastActiveAt) : num(at),
    project: str(record?.project),
    originThread: isObject(record?.origin) ? u64(record.origin.thread) : null,
  };
}

/// The keys of a record as its row's columns say them (account.ts #chatCols): `marked`, as its `tone` and `asks` columns;
/// `state` and `watched` as Derive says them; `ord`, its place as written.
export function chatKeys(station: string, archived: boolean, id: string, record: J, marked: boolean, derived: { state: string | null; watched: boolean; waiting?: boolean; tone?: string | null; asking?: boolean }, ord: number): ChatKeys {
  const agents: string[] = [];
  for (const a of Array.isArray(record?.agents) ? record.agents : []) {
    const key = isObject(a) ? a.key : undefined;
    if (typeof key === "string") agents.push(key);
  }
  const tags: string[] = [];
  if (Array.isArray(record?.tags)) {
    for (const t of record.tags) {
      if (typeof t === "string" && t !== "" && !tags.includes(t)) tags.push(t);
    }
  }
  return { ...rowColumns(record), station, archived, id, marked, asking: derived.asking ?? false, tone: derived.tone ?? null, title: str(record?.title), agents, tags, state: derived.state, watched: derived.watched, waiting: derived.waiting ?? false, ord, record };
}

/// What puts a row in the window and the counts but the station and `archived` (its keys): whose it is, hidden, led,
/// watched, and the keys it is read apart by (`apart`, overlaid here).
const shown = (c: ChatKeys) => [c.mine, c.hidden, c.led, c.watched, c.thread, c.session];

// These statements are parts of window and windowMine. The complete read still owns their keys and invalidation.
// Limit the raw prefix before filtering, so even an entire unselected workspace cannot extend the walk.
function visiblePlan(mine: boolean) {
  // With exact counts, the input to this sort is already bounded by the window.
  const whole = `SELECT c.station,c.archived,c.id,c.pinned_at,c.last_active,c.ord FROM json_each(?1) k CROSS JOIN chat c INDEXED BY chat_visible
    WHERE c.station=k.value AND archived=0 AND coalesce(led,0)=0 AND coalesce(hidden,0)=0${mine ? " AND (mine=1)=1" : ""}
    ORDER BY c.pinned_at DESC,c.last_active DESC,k.key,c.ord,c.id LIMIT ?2`;
  const prefix = `SELECT station, archived, id, pinned_at, last_active, ord FROM (
      SELECT station, archived, id, pinned_at, last_active, ord, hidden, led
      FROM chat INDEXED BY ${mine ? "chat_mine" : "chat_recent"}
      WHERE archived = 0${mine ? " AND mine = 1 AND coalesce(led, 0) = 0" : ""}
      ORDER BY pinned_at DESC, last_active DESC LIMIT ?2)
    WHERE coalesce(led, 0) = 0 AND coalesce(hidden, 0) = 0 AND instr(?1, char(1) || station || char(1)) > 0`;
  // mine is NOT NULL. Its equality to 1 splits every value (even an older writer's 2) into exactly one stream.
  const visible = `SELECT station, archived, id, pinned_at, last_active, ord FROM chat INDEXED BY chat_visible
    WHERE station = ?1 AND archived = 0 AND coalesce(led, 0) = 0 AND coalesce(hidden, 0) = 0`;
  const station = visible + `
      AND (?2 = '' OR thread IS NULL OR instr(?2, char(1) || station || char(2) || thread || char(1)) = 0)
      AND (?3 = '' OR session IS NULL OR instr(?3, char(1) || station || char(2) || session || char(1)) = 0)
      AND (mine = 1) = `;
  const page = (mine ? "" : station + "0 UNION ALL ") + station + "1 ORDER BY pinned_at DESC, last_active DESC, ord, id LIMIT ?4 OFFSET ?5";
  const at = visible + " AND pinned_at IS ?2 AND last_active = ?3 AND (mine = 1) = ";
  const tied = (mine ? "" : at + "0 UNION ALL ") + at + "1 ORDER BY ord, id LIMIT ?4";
  const hit = `EXISTS (SELECT 1 FROM chat INDEXED BY chat_visible WHERE station = k.value AND archived = 0
    AND coalesce(led, 0) = 0 AND coalesce(hidden, 0) = 0 AND pinned_at IS ?2 AND last_active = ?3 AND (mine = 1) = `;
  const hits = "SELECT k.value FROM json_each(?1) k WHERE " + (mine ? "" : hit + "0) OR ") + hit + "1) ORDER BY k.key";
  return { whole, prefix, page, tied, hits, limitedHits: hits + " LIMIT ?4" };
}

function counted(kind: "list" | "project" | "hidden" | "watched" | "unread" | "groups" | "groupsUnread") {
  const groups = kind === "groups" || kind === "groupsUnread";
  const unread = kind === "unread" || kind === "groupsUnread";
  const plain = listCounts(false, groups, unread);
  return (p: StationWindow & Partial<StationWindowProject>, stations: string[]): [string, SqlValue[]] => {
    const { threads, sessions } = p;
    const args: SqlValue[] = [JSON.stringify(stations), p.mine ? 1 : 0, kind === "hidden" ? 1 : p.hidden,
      kind === "watched" || p.watching ? 1 : 0, kind === "list" ? 0 : kind === "project" && !p.projectMode ? -1 : p.projectMode ?? 0, p.project ?? "", unread ? 1 : 0];
    if (!threads.length && !sessions.length) return [plain, args];
    return [plain, [...args, JSON.stringify(threads), JSON.stringify(sessions)]];
  };
}

const projectsSql = projectCounts(false);

// The two covering indexes also hold mine. Only the jobs projection reads it.
function namedPairsSql(mine: boolean): string {
  const columns = (key: string) => `SELECT c.station, c.archived, c.id, ${mine ? key : "json_extract(k.value, '$[1]')"} AS req_id, c.ord, c.title, ${mine ? "c.mine" : "c.thread, c.archived_mark"}`;
  return `${columns("c.id")}
        FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.archived IN (0, 1) AND c.id = json_extract(k.value, '$[1]')
      UNION ALL ${columns("c.session")}
        FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.session = json_extract(k.value, '$[1]')${mine ? " AND c.id <> c.session" : ""}`;
}

export const CHAT_READS = {
  /// A listed chat by its id.
  row: {
    name: "$chat-row", bound: "one", records: true,
    sql: "SELECT station, archived, id FROM chat WHERE station = ? AND archived = 0 AND id = ?",
    params: (p: { station: string; id: string }) => [p.station, p.id],
    keys: (p: { station: string; id: string }): ReadKey[] => [[p.station, p.id]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) ? [[c.station, c.id]] : []),
  } satisfies ChatRead<{ station: string; id: string }>,
  /// A listed chat by its agent's session (the first in the list's order), with its title.
  session: {
    name: "$chat-session", bound: "one", records: true,
    // (found by its session, `chat_session`, in its order: no sort, no walk of the station's rows; store's
    // `sql_chat_named_by_session` the same)
    sql: "SELECT station, archived, id, title FROM chat WHERE station = ? AND session = ? AND archived = 0 ORDER BY ord, id LIMIT 1",
    params: (p: { station: string; session: string }) => [p.station, p.session],
    keys: (p: { station: string; session: string }): ReadKey[] => [[p.station, p.session]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && c.session !== null ? [[c.station, c.session]] : []),
  } satisfies ChatRead<{ station: string; session: string }>,
  /// A listed chat by its thread.
  thread: {
    name: "$chat-thread", bound: "one", records: true,
    // (`+archived`: found by its thread, `chat_thread`, as `session` is)
    sql: "SELECT station, archived, id FROM chat WHERE station = ? AND +archived = 0 AND thread = ? ORDER BY ord, id LIMIT 1",
    params: (p: { station: string; thread: number }) => [p.station, p.thread],
    keys: (p: { station: string; thread: number }): ReadKey[] => [[p.station, p.thread]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && c.thread !== null ? [[c.station, c.thread]] : []),
  } satisfies ChatRead<{ station: string; thread: number }>,
  /// The single open chat kept visible in a collapsed project group, by its thread, under the list's own filters.
  openThread: {
    name: "$chat-open-thread", bound: "one", records: false,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c
      WHERE c.station = ?1 AND +c.archived = 0 AND c.thread = ?2
        AND coalesce(c.led, 0) = 0
        AND (?3 = 0 OR c.mine = 1)
        AND (?4 = 2 OR coalesce(c.hidden, 0) = ?4)
        AND (?5 = 0 OR c.watched = 1)
        AND (?6 = 0 OR c.unread = 1)
        AND (?7 = '' OR EXISTS (SELECT 1 FROM chat_tag AS t WHERE t.tag = ?7 AND t.archived = 0 AND t.station = c.station AND t.id = c.id))
        AND (?8 = '' OR c.thread IS NULL OR instr(?8, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?9 = '' OR c.session IS NULL OR instr(?9, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.ord, c.id LIMIT 1`,
    params: (p: { station: string; thread: number; mine: boolean; hidden: 0 | 1 | 2; watching: boolean; unread: boolean; tag: string; threads: string[]; sessions: string[] }) => [
      p.station, p.thread, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.unread ? 1 : 0, p.tag, keyed(p.threads), keyed(p.sessions),
    ],
    keys: (p: { station: string; thread: number }): ReadKey[] => [[p.station, p.thread]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && !c.led && c.thread !== null ? [[c.station, c.thread]] : []),
    by: (c: ChatKeys) => [c.pinnedAt, c.lastActive, c.ord, c.mine, c.hidden, c.led, c.watched, c.record?.unread === true, c.tags, c.thread, c.session],
  } satisfies ChatRead<{ station: string; thread: number; mine: boolean; hidden: 0 | 1 | 2; watching: boolean; unread: boolean; tag: string; threads: string[]; sessions: string[] }>,
  /// The single open chat kept visible in a collapsed project group, by its session, under the list's own filters.
  openSession: {
    name: "$chat-open-session", bound: "one", records: false,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c
      WHERE c.station = ?1 AND +c.archived = 0 AND c.session = ?2
        AND coalesce(c.led, 0) = 0
        AND (?3 = 0 OR c.mine = 1)
        AND (?4 = 2 OR coalesce(c.hidden, 0) = ?4)
        AND (?5 = 0 OR c.watched = 1)
        AND (?6 = 0 OR c.unread = 1)
        AND (?7 = '' OR EXISTS (SELECT 1 FROM chat_tag AS t WHERE t.tag = ?7 AND t.archived = 0 AND t.station = c.station AND t.id = c.id))
        AND (?8 = '' OR c.thread IS NULL OR instr(?8, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?9 = '' OR c.session IS NULL OR instr(?9, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.ord, c.id LIMIT 1`,
    params: (p: { station: string; session: string; mine: boolean; hidden: 0 | 1 | 2; watching: boolean; unread: boolean; tag: string; threads: string[]; sessions: string[] }) => [
      p.station, p.session, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.unread ? 1 : 0, p.tag, keyed(p.threads), keyed(p.sessions),
    ],
    keys: (p: { station: string; session: string }): ReadKey[] => [[p.station, p.session]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && !c.led && c.session !== null ? [[c.station, c.session]] : []),
    by: (c: ChatKeys) => [c.pinnedAt, c.lastActive, c.ord, c.mine, c.hidden, c.led, c.watched, c.record?.unread === true, c.tags, c.thread, c.session],
  } satisfies ChatRead<{ station: string; session: string; mine: boolean; hidden: 0 | 1 | 2; watching: boolean; unread: boolean; tag: string; threads: string[]; sessions: string[] }>,
  /// Listed external-connect chats without a home thread (`thread IS NULL`), by their `origin.thread`.
  originThread: {
    name: "$chat-origin-thread", bound: "one", records: true,
    sql: "SELECT station, archived, id FROM chat WHERE station = ? AND archived = 0 AND thread IS NULL AND origin_thread = ? ORDER BY ord, id",
    params: (p: { station: string; thread: number }) => [p.station, p.thread],
    keys: (p: { station: string; thread: number }): ReadKey[] => [[p.station, p.thread]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && c.thread === null && c.originThread !== null ? [[c.station, c.originThread]] : []),
  } satisfies ChatRead<{ station: string; thread: number }>,
  /// A listed chat by the key it was asked for here by (views/local.ts).
  client: {
    name: "$chat-client", bound: "one", records: true,
    // (`+archived`: found by its key, `chat_client`, as `session` is)
    sql: "SELECT station, archived, id FROM chat WHERE station = ? AND +archived = 0 AND client_key = ? LIMIT 1",
    params: (p: { station: string; key: string }) => [p.station, p.key],
    keys: (p: { station: string; key: string }): ReadKey[] => [[p.station, p.key]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) && c.clientKey !== null ? [[c.station, c.clientKey]] : []),
  } satisfies ChatRead<{ station: string; key: string }>,
  /// The chat a link names (its id, else its agent's session), listed before archived, by its id before its session;
  /// with its title, whether it is the viewer's own (`mine`), its thread and whether its record is marked archived
  /// (`archived_mark`: a row of the archive's list without the mark is one gone).
  named: {
    name: "$chat-named", bound: "one", records: true,
    // (by its id, listed or archived, through `chat_named_id`, and by its session through `chat_session`, each covering
    // every column named here (schema.ts ensureChatColumns): the two found apart, so that neither walks the station's
    // rows nor reads a row of the table; one found both ways is the same first either way)
    sql: `SELECT station, archived, id, title, mine, thread, archived_mark FROM (
        SELECT station, archived, id, title, mine, thread, archived_mark, ord FROM chat WHERE station = ? AND archived IN (0, 1) AND id = ?
        UNION ALL SELECT station, archived, id, title, mine, thread, archived_mark, ord FROM chat WHERE station = ? AND session = ?)
      ORDER BY archived, id IS NOT ?, ord, id LIMIT 1`,
    params: (p: { station: string; id: string }) => [p.station, p.id, p.station, p.id, p.id],
    keys: (p: { station: string; id: string }): ReadKey[] => [[p.station, p.id]],
    of: (c: ChatKeys): ReadKey[] => [[c.station, c.id], ...(c.session !== null && c.session !== c.id ? [[c.station, c.session] as ReadKey] : [])],
    // (columns returned by the statement plus match/order keys: runtime state/activity updates leave these unchanged)
    by: (c: ChatKeys) => [c.archived, c.id, c.session, c.ord, c.title, c.mine, c.thread, c.archivedMark],
  } satisfies ChatRead<{ station: string; id: string }>,
  /// The chats many links name at once (each `pairs` entry a station and an id, as `named` is asked by), every candidate
  /// `named` chooses among: by its id, listed or archived, and by its session; with the id it was asked by and its place
  /// (`ord`), for Data.chatNamedMany to choose each one's first as `named` orders them; and its title and thread, of their
  /// columns, so that a chat that leads others shows its archived ones without reading their records. One statement for a
  /// chat's opened chats rather than one for each (a chat that leads others opens hundreds).
  namedMany: {
    name: "$chat-named-many", bound: "one", records: true,
    // (each pair's rows found through `chat_named_id` and `chat_session`, as `named` finds one's: of the indexes alone)
    // (CROSS JOIN: the pairs walked, each looked up in `chat`, never the other way)
    sql: namedPairsSql(false),
    params: (p: NamedMany) => {
      const allowed = new Set(p.stations);
      return [JSON.stringify(p.pairs.filter(([station]) => allowed.has(station)))];
    },
    keys: (p: NamedMany): ReadKey[] => p.pairs.map(([station, id]) => [station, id] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => [[c.station, c.id], ...(c.session !== null && c.session !== c.id ? [[c.station, c.session] as ReadKey] : [])],
    // (columns returned by the statement plus match/order keys: sub-chat runtime state updates skip SQL re-execution)
    by: (c: ChatKeys) => [c.archived, c.id, c.session, c.ord, c.title, c.thread, c.archivedMark],
  } satisfies ChatRead<NamedMany>,
  /// The listed chat an agent's session is among the agents of, the first in the list's order (`chat_agent`), with its
  /// title and whether it is the viewer's own (`mine`).
  agent: {
    name: "$chat-agent", bound: "one", records: true,
    sql: "SELECT c.station, c.archived, c.id, c.title, c.mine FROM chat_agent AS a JOIN chat AS c ON c.station = a.station AND c.archived = a.archived AND c.id = a.id WHERE a.station = ? AND a.session = ? AND a.archived = 0 ORDER BY c.ord, c.id LIMIT 1",
    params: (p: { station: string; session: string }) => [p.station, p.session],
    keys: (p: { station: string; session: string }): ReadKey[] => [[p.station, p.session]],
    of: (c: ChatKeys): ReadKey[] => (listed(c) ? c.agents.map((k) => [c.station, k] as ReadKey) : []),
  } satisfies ChatRead<{ station: string; session: string }>,
  /// The chats of `stations` (listed, or archived) a thread's or a session's on its station matches (`apart`, each
  /// `station␁thread` or `station␁session`: what is changing, archived or asked here, views/local.ts), read as their
  /// lists read them: few, by their keys (a thread's through `chat_thread`, a session's through `chat_session`), in the
  /// order of `stations` and then each station's; with each one's place in its station's order (`ord`).
  overlaid: {
    name: "$chat-overlaid", bound: "one", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.ord FROM chat AS c
      WHERE c.rowid IN (
          SELECT k.rowid FROM json_each(?) AS t JOIN chat AS k ON k.station = substr(t.value, 1, instr(t.value, char(1)) - 1)
            AND k.thread = CAST(substr(t.value, instr(t.value, char(1)) + 1) AS INTEGER) AND +k.archived = ?
          UNION SELECT k.rowid FROM json_each(?) AS t JOIN chat AS k ON k.station = substr(t.value, 1, instr(t.value, char(1)) - 1)
            AND k.session = substr(t.value, instr(t.value, char(1)) + 1) AND +k.archived = ?)
        AND c.station IN (SELECT value FROM json_each(?))
      ORDER BY (SELECT s.key FROM json_each(?) AS s WHERE s.value = c.station), c.ord, c.id`,
    params: (p: Overlaid) => [JSON.stringify(p.threads), p.archived ? 1 : 0, JSON.stringify(p.sessions), p.archived ? 1 : 0, JSON.stringify(p.stations), JSON.stringify(p.stations)],
    keys: each,
    of: (c: ChatKeys): ReadKey[] => [[c.station]],
    // (the keys it is found by; its place)
    by: (c) => [c.thread, c.session, c.ord],
  } satisfies ChatRead<Overlaid>,
  /// The first `limit` rows of the chat list over `stations`, in its order (the pinned by when, then the latest active;
  /// in a tie, by station as given, then the station's order), of those it shows by their columns (`mine`, its
  /// visibility, `watching`; never one an agent leads, `led`: a search finds those, read whole), but those `apart` (overlaid here: read apart, views.ts #chats); with its place in its
  /// station's order (`ord`). Found of columns alone, walking `chat_recent` in its order (`pinned_at DESC` puts the
  /// pinned first, NULL being the least), the station's place among `stations` and its own order sorted only among the
  /// rows tied on those; the stations and those apart found in strings bound once (`inOrder`, `keyed`), a station's
  /// place its place in its string: no table of them made, nor looked up, for each row walked. Whether a row is kept beside each
  /// (views.ts #window) is asked of `chat_row` by their keys apart, so that the answer is of `chat` alone (`by`). Its
  /// order is by `last_active`, the list's by each row's local day first (views.ts #days): the two differ only where a
  /// zone's clock went back across midnight (a day-saving change at 24:00) between two rows, both within that hour; the
  /// list sorts what this gives by its own rule.
  window: {
    visible: visiblePlan(false),
    name: "$chat-window", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_recent
      WHERE c.archived = 0 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?5 = '' OR c.thread IS NULL OR instr(?5, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?6 = '' OR c.session IS NULL OR instr(?6, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?7`,
    params: (p: ListWindow) => [inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedNonLed,
    // (whether it is in it; its order: pinned, last active, its place, its id the key)
    by: (c) => (c.led ? false : [shown(c), c.pinnedAt, c.lastActive, c.ord]),
  } satisfies ChatRead<ListWindow>,
  /// Cross-station chat list window filtered to viewer's own chats (`mine = 1`), walking partial covering index
  /// `chat_mine` so multi-user workspaces never scan non-mine or `led = 1` rows and non-mine updates never invalidate
  /// `mine = true` lists.
  windowMine: {
    visible: visiblePlan(true),
    name: "$chat-window-mine", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_mine
      WHERE c.archived = 0 AND c.mine = 1 AND coalesce(c.led, 0) = 0 AND (?2 = 2 OR coalesce(c.hidden, 0) = ?2) AND (?3 = 0 OR c.watched = 1)
        AND (?4 = 0 OR (?4 = 1 AND (c.project IS NULL OR c.project = '')) OR (?4 = 2 AND c.project = ?5))
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?8`,
    params: (p: ListWindowUnread) => [inOrder(p.stations), p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedMine,
    by: (c) => (!c.led && c.mine ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowUnread>,
  /// Cross-station chat list window filtered to watched chats (`watched = 1`), walking partial covering index
  /// `chat_watched` so rare watched lists never scan tens of thousands of unwatched rows in `chat_recent` and
  /// unrelated non-watched updates never invalidate watched lists.
  windowWatched: {
    name: "$chat-window-watched", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_watched
      WHERE c.archived = 0 AND c.watched = 1 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3)
        AND (?4 = 0 OR (?4 = 1 AND (c.project IS NULL OR c.project = '')) OR (?4 = 2 AND c.project = ?5))
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?8`,
    params: (p: ListWindowUnread) => [inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedWatched,
    by: (c) => (!c.led && c.watched ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowUnread>,
  /// Cross-station chat list window filtered to hidden chats (`hidden = 1`), walking partial covering index
  /// `chat_hidden` so hidden lists never scan visible chats in `chat_recent` and visible updates never invalidate them.
  windowHidden: {
    name: "$chat-window-hidden", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_hidden
      WHERE c.archived = 0 AND c.hidden = 1 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 0 OR c.watched = 1)
        AND (?4 = 0 OR (?4 = 1 AND (c.project IS NULL OR c.project = '')) OR (?4 = 2 AND c.project = ?5))
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?8`,
    params: (p: ListWindowUnread) => [inOrder(p.stations), p.mine ? 1 : 0, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedHidden,
    by: (c) => (!c.led && c.hidden ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowUnread>,
  /// Of the same rows of one station (the window's but its limit), its count, whether one of them runs (`state`) and how
  /// many: of `chat_listed` alone. A station's alone, read and kept by itself (Data #chatRows), so that one chat of one
  /// station starting or ending its work reads that station's count again, not every station's of the list.
  counts: {
    counted: counted("list"), emptyCount: true,
    name: "$chat-counts", bound: "count", records: false,
    sql: `SELECT count(*), max(c.state IS 'run'), sum(c.state IS 'run')
      FROM chat AS c INDEXED BY chat_listed
      WHERE c.station = ?1 AND c.archived = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND coalesce(c.led, 0) = 0 AND (?4 = 0 OR c.watched = 1)
        AND (?5 = '' OR c.thread IS NULL OR instr(?5, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?6 = '' OR c.session IS NULL OR instr(?6, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    // (those apart of its own station alone: what another station has overlaid changes nothing of its answer, nor of
    // the key it is kept by)
    params: (p: StationWindow) => [p.station, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindow): ReadKey[] => [[p.station, p.mine ? 1 : 0]],
    of: listedNonLedMine,
    // (whether it is in them, and whether it runs)
    by: (c) => (c.led ? false : [shown(c), c.state === "run"]),
  } satisfies ChatRead<StationWindow>,
  /// Per-station counts filtered to watched chats (`watched = 1`), covering partial index `chat_watched`.
  countsWatched: {
    counted: counted("watched"), emptyCount: true,
    name: "$chat-counts-watched", bound: "count", records: false,
    sql: `SELECT count(*), max(c.state IS 'run'), sum(c.state IS 'run')
      FROM chat AS c INDEXED BY chat_watched
      WHERE c.archived = 0 AND c.watched = 1 AND c.station = ?1 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3)
        AND (?4 = 0 OR (?4 = 1 AND (c.project IS NULL OR c.project = '')) OR (?4 = 2 AND c.project = ?5))
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.hidden, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station]],
    of: listedWatched,
    by: (c) => (!c.led && c.watched ? [shown(c), c.project, c.state === "run"] : false),
  } satisfies ChatRead<StationWindowProject>,
  /// Per-station counts filtered to hidden chats (`hidden = 1`), covering partial index `chat_hidden`.
  countsHidden: {
    counted: counted("hidden"), emptyCount: true,
    name: "$chat-counts-hidden", bound: "count", records: false,
    sql: `SELECT count(*), max(c.state IS 'run'), sum(c.state IS 'run')
      FROM chat AS c INDEXED BY chat_hidden
      WHERE c.archived = 0 AND c.hidden = 1 AND c.station = ?1 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 0 OR c.watched = 1)
        AND (?4 = 0 OR (?4 = 1 AND (c.project IS NULL OR c.project = '')) OR (?4 = 2 AND c.project = ?5))
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station]],
    of: listedHidden,
    by: (c) => (!c.led && c.hidden ? [shown(c), c.project, c.state === "run"] : false),
  } satisfies ChatRead<StationWindowProject>,
  /// Cross-station chat list window filtered by an exact project (`""` cross-project or non-empty project name),
  /// walking covering index `chat_project` in `(pinned_at DESC, last_active DESC)` order with last-3-terms tie-break (matching `window`).
  windowProject: {
    name: "$chat-window-project", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_project
      WHERE c.archived = 0 AND c.project = ?1 AND coalesce(c.led, 0) = 0 AND (?3 = 0 OR c.mine = 1) AND (?4 = 2 OR coalesce(c.hidden, 0) = ?4) AND (?5 = 0 OR c.watched = 1)
        AND instr(?2, char(1) || c.station || char(1)) > 0
        AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?2, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?8`,
    params: (p: ListWindowProject) => [p.project, inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowProject): ReadKey[] => p.stations.map((s) => [s, p.project, p.mine ? 1 : 0] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.project !== null ? (c.mine ? [[c.station, c.project, 0], [c.station, c.project, 1]] : [[c.station, c.project, 0]]) : []),
    by: (c) => (!c.led && c.project !== null ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowProject>,
  /// Cross-station chat list window filtered to unclassified chats (`project IS NULL`), walking `chat_project` covering index.
  windowUnclassified: {
    name: "$chat-window-unclassified", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_project
      WHERE c.archived = 0 AND c.project IS NULL AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?5 = '' OR c.thread IS NULL OR instr(?5, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?6 = '' OR c.session IS NULL OR instr(?6, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?7`,
    params: (p: ListWindow) => [inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindow): ReadKey[] => p.stations.map((s) => [s, p.mine ? 1 : 0] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && c.project === null ? (c.mine ? [[c.station, 0], [c.station, 1]] : [[c.station, 0]]) : []),
    by: (c) => (!c.led && c.project === null ? [shown(c), c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindow>,
  /// Cross-station chat list window filtered by tag (and optionally project or unclassified), walking `chat_tag_window`.
  windowTag: {
    name: "$chat-window-tag", bound: "first", records: true,
    sql: `SELECT t.station, t.archived, t.id, t.pinned_at, t.last_active, t.ord
      FROM chat_tag AS t INDEXED BY chat_tag_window
      WHERE t.archived = 0 AND t.tag = ?1 AND t.led = 0 AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND (?5 = 0 OR t.watched = 1)
        AND instr(?2, char(1) || t.station || char(1)) > 0
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)
      ORDER BY t.pinned_at DESC, t.last_active DESC, instr(?2, char(1) || t.station || char(1)), t.ord, t.id LIMIT ?10`,
    params: (p: ListWindowTag) => [p.tag, inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowTag): ReadKey[] => p.stations.map((s) => [s, p.tag] as ReadKey),
    of: listedByTag,
    by: (c) => (!c.led && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowTag>,
  /// Per-station counts filtered by project or unclassified (`projectMode`: 1 = IS NULL OR '', 2 = exact `project`), covering `chat_group`.
  countsProject: {
    counted: counted("project"), emptyCount: true,
    name: "$chat-counts-project", bound: "count", records: false,
    sql: `SELECT count(*), max(c.state IS 'run'), sum(c.state IS 'run')
      FROM chat AS c INDEXED BY chat_group
      WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND ((?5 = 1 AND (c.project IS NULL OR c.project = '')) OR (?5 = 2 AND c.project = ?6))
        AND (?7 = '' OR c.thread IS NULL OR instr(?7, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?8 = '' OR c.session IS NULL OR instr(?8, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station, p.projectMode === 1 ? "" : (p.project ?? ""), p.mine ? 1 : 0]],
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led ? (c.mine ? [[c.station, c.project ?? "", 0], [c.station, c.project ?? "", 1]] : [[c.station, c.project ?? "", 0]]) : []),
    by: (c) => (c.led ? false : [shown(c), c.project, c.state === "run"]),
  } satisfies ChatRead<StationWindowProject>,
  /// Per-station counts filtered by tag (and optional project/unclassified), covering `chat_tag_station`.
  countsTag: {
    name: "$chat-counts-tag", bound: "count", records: false,
    sql: `SELECT count(*), max(t.state IS 'run'), sum(t.state IS 'run')
      FROM chat_tag AS t INDEXED BY chat_tag_station
      WHERE t.station = ?1 AND t.archived = 0 AND t.tag = ?2 AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND t.led = 0 AND (?5 = 0 OR t.watched = 1)
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)`,
    params: (p: StationWindowTag) => [p.station, p.tag, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowTag): ReadKey[] => [[p.station, p.tag]],
    of: listedByTag,
    by: (c) => (!c.led && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.state === "run"] : false),
  } satisfies ChatRead<StationWindowTag>,
  /// Per-station project summary (`GROUP BY project`) using `chat_group` covering index alone (no `led = 1`, no temp B-tree).
  projectSummary: {
    counted: (_p: { station: string }, stations: string[]): [string, SqlValue[]] => [projectsSql, [JSON.stringify(stations)]],
    name: "$chat-project-summary", bound: "count", records: false,
    sql: `SELECT c.project, count(*), sum(c.state IS 'run'), max(c.last_active),
        sum(c.tone IS 'alert'),
        sum(c.asks = 1),
        sum(c.tone IS 'done'),
        sum(coalesce(c.waiting = 1, 0))
      FROM chat AS c INDEXED BY chat_group
      WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.hidden, 0) = 0 AND coalesce(c.led, 0) = 0
      GROUP BY c.project`,
    params: (p: { station: string }) => [p.station],
    keys: (p: { station: string }): ReadKey[] => [[p.station]],
    of: listedVisible,
    by: (c) => (c.hidden || c.led ? false : [c.project, c.state === "run", c.waiting, c.tone === "alert", c.asking, c.tone === "done", c.lastActive]),
  } satisfies ChatRead<{ station: string }>,
  /// Per-station tag summary (`GROUP BY tag`) using `chat_tag_station` covering index alone.
  tagSummary: {
    name: "$chat-tag-summary", bound: "count", records: false,
    sql: `SELECT t.tag, count(*)
      FROM chat_tag AS t INDEXED BY chat_tag_station
      WHERE t.station = ?1 AND t.archived = 0 AND t.hidden = 0 AND t.led = 0
      GROUP BY t.tag`,
    params: (p: { station: string }) => [p.station],
    keys: (p: { station: string }): ReadKey[] => [[p.station]],
    of: listedVisibleTagged,
    by: (c) => (c.hidden || c.led || c.tags.length === 0 ? false : c.tags),
  } satisfies ChatRead<{ station: string }>,
  /// Per-station full-scope project-group header counts (`GROUP BY c.project`; `NULL` and `""` merged into `unclassified`
  /// in JS) under the active list filter, excluding overlaid rows, using `chat_group` partial covering index alone (no
  /// `led = 1`, no temp B-tree). Excludes `max(last_active)` so streaming `lastActive` ticks run 0 `groupSummary` SQL.
  groupSummary: {
    counted: counted("groups"),
    name: "$chat-group-summary", bound: "count", records: false,
    sql: `SELECT
        c.project,
        count(*),
        sum(c.state IS 'run'),
        sum(c.asks = 1),
        sum(c.tone IS 'done'),
        sum(c.tone IS 'alert'),
        sum(c.state IS NOT NULL OR coalesce(c.asks, 0) = 1 OR c.pinned_at IS NOT NULL)
      FROM chat AS c INDEXED BY chat_group
      WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.led, 0) = 0
        AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND (?5 = 0 OR (?5 = 1 AND (c.project IS NULL OR c.project = '')) OR (?5 = 2 AND c.project = ?6))
        AND (?7 = '' OR c.thread IS NULL OR instr(?7, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?8 = '' OR c.session IS NULL OR instr(?8, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      GROUP BY c.project`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station, p.mine ? 1 : 0]],
    of: listedNonLedMine,
    by: (c) => (c.led ? false : [shown(c), c.project, c.state === "run", c.tone === "alert", c.asking, c.tone === "done", c.state !== null || c.asking || c.pinnedAt !== null]),
  } satisfies ChatRead<StationWindowProject>,
  /// Per-station `max(last_active)` for each project present in `groupSummary`, fetched in O(P log N) via 1-row
  /// correlated covering-index seeks on `chat_group (station, archived, project, last_active DESC, ...)`.
  groupLatest: {
    name: "$chat-group-latest", bound: "count", records: false,
    sql: `SELECT NULL, (
        SELECT c.last_active FROM chat AS c INDEXED BY chat_group
        WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.led, 0) = 0 AND c.project IS NULL
          AND (?3 = 0 OR c.mine = 1) AND (?4 = 2 OR coalesce(c.hidden, 0) = ?4) AND (?5 = 0 OR c.watched = 1)
          AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
          AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
        ORDER BY c.last_active DESC LIMIT 1
      ) WHERE ?8 = 1
      UNION ALL
      SELECT k.value, (
        SELECT c.last_active FROM chat AS c INDEXED BY chat_group
        WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.led, 0) = 0 AND c.project = k.value
          AND (?3 = 0 OR c.mine = 1) AND (?4 = 2 OR coalesce(c.hidden, 0) = ?4) AND (?5 = 0 OR c.watched = 1)
          AND (?6 = '' OR c.thread IS NULL OR instr(?6, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
          AND (?7 = '' OR c.session IS NULL OR instr(?7, char(1) || c.station || char(2) || c.session || char(1)) = 0)
        ORDER BY c.last_active DESC LIMIT 1
      ) FROM json_each(?2) AS k`,
    params: (p: StationGroupLatest) => [p.station, JSON.stringify(p.projects), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station)), p.hasNull ? 1 : 0],
    keys: (p: StationGroupLatest): ReadKey[] => [[p.station, p.mine ? 1 : 0]],
    of: listedNonLedMine,
    by: (c) => (c.led ? false : [shown(c), c.project, c.lastActive]),
  } satisfies ChatRead<StationGroupLatest>,
  /// Per-station full-scope project-group header summary when filtered by tag, using `chat_tag_station` covering index alone.
  groupSummaryTag: {
    name: "$chat-group-summary-tag", bound: "count", records: false,
    sql: `SELECT
        CASE WHEN t.project IS NULL OR t.project = '' THEN 1 ELSE 2 END AS grp,
        CASE WHEN t.project IS NULL OR t.project = '' THEN '' ELSE t.project END AS proj,
        count(*),
        sum(t.state IS 'run'),
        sum(t.asks = 1),
        sum(t.tone IS 'done'),
        max(t.last_active),
        sum(t.tone IS 'alert'),
        sum(t.state IS NOT NULL OR coalesce(t.asks, 0) = 1 OR t.pinned_at IS NOT NULL)
      FROM chat_tag AS t INDEXED BY chat_tag_station
      WHERE t.station = ?1 AND t.archived = 0 AND t.tag = ?2
        AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND t.led = 0 AND (?5 = 0 OR t.watched = 1)
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)
      GROUP BY grp, proj`,
    params: (p: StationWindowTag) => [p.station, p.tag, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowTag): ReadKey[] => [[p.station, p.tag]],
    of: listedByTag,
    by: (c) => (!c.led && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.state === "run", c.tone === "alert", c.asking, c.tone === "done", c.lastActive, c.state !== null || c.asking || c.pinnedAt !== null] : false),
  } satisfies ChatRead<StationWindowTag>,
  /// Cross-station chat list window filtered to unread chats (`unread = 1`, optionally narrowed by project or unclassified),
  /// walking partial covering index `chat_unread` in `(pinned_at DESC, last_active DESC)` order.
  windowUnread: {
    name: "$chat-window-unread", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM chat AS c INDEXED BY chat_unread
      WHERE c.archived = 0 AND c.unread = 1 AND coalesce(c.led, 0) = 0 AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND instr(?1, char(1) || c.station || char(1)) > 0
        AND (?5 = 0 OR (?5 = 1 AND (c.project IS NULL OR c.project = '')) OR (?5 = 2 AND c.project = ?6))
        AND (?7 = '' OR c.thread IS NULL OR instr(?7, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?8 = '' OR c.session IS NULL OR instr(?8, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      ORDER BY c.pinned_at DESC, c.last_active DESC, instr(?1, char(1) || c.station || char(1)), c.ord, c.id LIMIT ?9`,
    params: (p: ListWindowUnread) => [inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedUnread,
    by: (c) => (!c.led && c.record?.unread === true ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowUnread>,
  /// Cross-station chat list window filtered by tag and unread (`unread = 1`), walking `chat_tag_unread`.
  windowTagUnread: {
    name: "$chat-window-tag-unread", bound: "first", records: true,
    sql: `SELECT t.station, t.archived, t.id, t.pinned_at, t.last_active, t.ord
      FROM chat_tag AS t INDEXED BY chat_tag_unread
      WHERE t.archived = 0 AND t.unread = 1 AND t.tag = ?1 AND t.led = 0 AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND (?5 = 0 OR t.watched = 1)
        AND instr(?2, char(1) || t.station || char(1)) > 0
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)
      ORDER BY t.pinned_at DESC, t.last_active DESC, instr(?2, char(1) || t.station || char(1)), t.ord, t.id LIMIT ?10`,
    params: (p: ListWindowTag) => [p.tag, inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowTag): ReadKey[] => p.stations.map((s) => [s, p.tag] as ReadKey),
    of: listedUnreadByTag,
    by: (c) => (!c.led && c.record?.unread === true && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowTag>,
  /// The first `limit` rows of each of a list's project groups (`groups`: each a project, null the unclassified, as
  /// `chat.project` says it; views.ts `GroupPaging`), in one statement whatever the groups: each group its own walk of
  /// covering index `chat_project` by its project, in the list's order, stopped by its LIMIT; each row with its group's
  /// place among `groups` (the last column). A list grouped by project shows each group's first rows, its window spent
  /// group by group: one statement a database, its steps those of the rows it gives.
  windowGroups: {
    name: "$chat-window-groups", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?1) AS g JOIN chat AS c ON c.rowid IN (
        SELECT k.rowid FROM chat AS k INDEXED BY chat_project
        WHERE k.archived = 0 AND k.project IS g.value AND coalesce(k.led, 0) = 0 AND (?3 = 0 OR k.mine = 1) AND (?4 = 2 OR coalesce(k.hidden, 0) = ?4) AND (?5 = 0 OR k.watched = 1)
          AND instr(?2, char(1) || k.station || char(1)) > 0
          AND (?6 = '' OR k.thread IS NULL OR instr(?6, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?7 = '' OR k.session IS NULL OR instr(?7, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?2, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?8)`,
    params: (p: ListWindowGroups) => [JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowGroups): ReadKey[] => p.stations.flatMap((s) => p.groups.map((g) => [s, g ?? NO_PROJECT, p.mine ? 1 : 0] as ReadKey)),
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led ? (c.mine ? [[c.station, c.project ?? NO_PROJECT, 0], [c.station, c.project ?? NO_PROJECT, 1]] : [[c.station, c.project ?? NO_PROJECT, 0]]) : []),
    by: (c) => (c.led ? false : [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord]),
  } satisfies ChatRead<ListWindowGroups>,
  /// `windowGroups` of the unread (`unread = 1`): each group its own walk of `chat_unread`, its project taken there.
  windowGroupsUnread: {
    name: "$chat-window-groups-unread", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?1) AS g JOIN chat AS c ON c.rowid IN (
        SELECT k.rowid FROM chat AS k INDEXED BY chat_unread
        WHERE k.archived = 0 AND k.unread = 1 AND k.project IS g.value AND coalesce(k.led, 0) = 0 AND (?3 = 0 OR k.mine = 1) AND (?4 = 2 OR coalesce(k.hidden, 0) = ?4) AND (?5 = 0 OR k.watched = 1)
          AND instr(?2, char(1) || k.station || char(1)) > 0
          AND (?6 = '' OR k.thread IS NULL OR instr(?6, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?7 = '' OR k.session IS NULL OR instr(?7, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?2, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?8)`,
    params: (p: ListWindowGroups) => [JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: listedUnread,
    by: (c) => (!c.led && c.record?.unread === true ? [shown(c), c.project, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowGroups>,
  /// `windowGroups` of a tag: each group its own walk of `chat_tag_window` by its project, its chat's row by its key.
  windowGroupsTag: {
    name: "$chat-window-groups-tag", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?2) AS g JOIN chat AS c ON c.rowid IN (
        SELECT r.rowid FROM chat_tag AS k INDEXED BY chat_tag_window CROSS JOIN chat AS r ON r.station = k.station AND r.archived = 0 AND r.id = k.id
        WHERE k.archived = 0 AND k.tag = ?1 AND k.led = 0 AND k.project IS g.value AND (?4 = 0 OR k.mine = 1) AND (?5 = 2 OR k.hidden = ?5) AND (?6 = 0 OR k.watched = 1)
          AND instr(?3, char(1) || k.station || char(1)) > 0
          AND (?7 = '' OR k.thread IS NULL OR instr(?7, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?8 = '' OR k.session IS NULL OR instr(?8, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?3, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?9)`,
    params: (p: ListWindowGroupsTag) => [p.tag, JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowGroupsTag): ReadKey[] => p.stations.map((s) => [s, p.tag] as ReadKey),
    of: listedByTag,
    by: (c) => (!c.led && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowGroupsTag>,
  /// `windowGroups` of a tag and the unread: each group its own walk of `chat_tag_unread` by its project.
  windowGroupsTagUnread: {
    name: "$chat-window-groups-tag-unread", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?2) AS g JOIN chat AS c ON c.rowid IN (
        SELECT r.rowid FROM chat_tag AS k INDEXED BY chat_tag_unread CROSS JOIN chat AS r ON r.station = k.station AND r.archived = 0 AND r.id = k.id
        WHERE k.archived = 0 AND k.unread = 1 AND k.tag = ?1 AND k.led = 0 AND k.project IS g.value AND (?4 = 0 OR k.mine = 1) AND (?5 = 2 OR k.hidden = ?5) AND (?6 = 0 OR k.watched = 1)
          AND instr(?3, char(1) || k.station || char(1)) > 0
          AND (?7 = '' OR k.thread IS NULL OR instr(?7, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?8 = '' OR k.session IS NULL OR instr(?8, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?3, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?9)`,
    params: (p: ListWindowGroupsTag) => [p.tag, JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.limit],
    keys: (p: ListWindowGroupsTag): ReadKey[] => p.stations.map((s) => [s, p.tag] as ReadKey),
    of: listedUnreadByTag,
    by: (c) => (!c.led && c.record?.unread === true && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.pinnedAt, c.lastActive, c.ord] : false),
  } satisfies ChatRead<ListWindowGroupsTag>,
  /// Priority (pinned / non-stopped / asking) rows of each project group in `groups`, walking partial covering index
  /// `chat_project_active` (supports both all and `unread = 1`). Stopped chat updates never invalidate this read.
  windowGroupsActive: {
    name: "$chat-window-groups-active", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?1) AS g JOIN chat AS c ON c.rowid IN (
        SELECT k.rowid FROM chat AS k INDEXED BY chat_project_active
        WHERE k.archived = 0 AND coalesce(k.led, 0) = 0
          AND (k.pinned_at IS NOT NULL OR k.state IS NOT NULL OR coalesce(k.asks, 0) = 1)
          AND coalesce(k.project, '') = coalesce(g.value, '') AND (?3 = 0 OR k.mine = 1) AND (?4 = 2 OR coalesce(k.hidden, 0) = ?4) AND (?5 = 0 OR k.watched = 1)
          AND (?8 = 0 OR k.unread = 1)
          AND instr(?2, char(1) || k.station || char(1)) > 0
          AND (?6 = '' OR k.thread IS NULL OR instr(?6, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?7 = '' OR k.session IS NULL OR instr(?7, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?2, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?9)`,
    params: (p: ListWindowGroupsActive) => [JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.unread ? 1 : 0, p.limit],
    keys: (p: ListWindowGroupsActive): ReadKey[] => p.stations.flatMap((s) => p.groups.map((g) => [s, g ?? "", p.mine ? 1 : 0] as ReadKey)),
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && (c.state !== null || c.asking || c.pinnedAt !== null) ? (c.mine ? [[c.station, c.project ?? "", 0], [c.station, c.project ?? "", 1]] : [[c.station, c.project ?? "", 0]]) : []),
    by: (c) => (!c.led && (c.state !== null || c.asking || c.pinnedAt !== null) ? [shown(c), c.project, c.state, c.asking, c.pinnedAt, c.lastActive, c.ord, c.record?.unread === true] : false),
  } satisfies ChatRead<ListWindowGroupsActive>,
  /// Priority rows of each project group filtered by tag (and optional `unread = 1`), walking `chat_tag_active`.
  windowGroupsTagActive: {
    name: "$chat-window-groups-tag-active", bound: "first", records: true,
    sql: `SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord, g.key
      FROM json_each(?2) AS g JOIN chat AS c ON c.rowid IN (
        SELECT r.rowid FROM chat_tag AS k INDEXED BY chat_tag_active CROSS JOIN chat AS r ON r.station = k.station AND r.archived = 0 AND r.id = k.id
        WHERE k.archived = 0 AND coalesce(k.led, 0) = 0
          AND (k.pinned_at IS NOT NULL OR k.state IS NOT NULL OR coalesce(k.asks, 0) = 1)
          AND k.tag = ?1 AND coalesce(k.project, '') = coalesce(g.value, '') AND (?4 = 0 OR k.mine = 1) AND (?5 = 2 OR k.hidden = ?5) AND (?6 = 0 OR k.watched = 1)
          AND (?9 = 0 OR k.unread = 1)
          AND instr(?3, char(1) || k.station || char(1)) > 0
          AND (?7 = '' OR k.thread IS NULL OR instr(?7, char(1) || k.station || char(2) || k.thread || char(1)) = 0)
          AND (?8 = '' OR k.session IS NULL OR instr(?8, char(1) || k.station || char(2) || k.session || char(1)) = 0)
        ORDER BY k.pinned_at DESC, k.last_active DESC, instr(?3, char(1) || k.station || char(1)), k.ord, k.id LIMIT ?10)`,
    params: (p: ListWindowGroupsTagActive) => [p.tag, JSON.stringify(p.groups), inOrder(p.stations), p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, keyed(p.threads), keyed(p.sessions), p.unread ? 1 : 0, p.limit],
    keys: (p: ListWindowGroupsTagActive): ReadKey[] => p.stations.map((s) => [s, p.tag] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => (!c.archived && !c.led && (c.state !== null || c.asking || c.pinnedAt !== null) ? c.tags.map((tag) => [c.station, tag] as ReadKey) : []),
    by: (c) => (!c.led && c.tags.length > 0 && (c.state !== null || c.asking || c.pinnedAt !== null) ? [shown(c), c.project, c.tags, c.state, c.asking, c.pinnedAt, c.lastActive, c.ord, c.record?.unread === true] : false),
  } satisfies ChatRead<ListWindowGroupsTagActive>,
  /// Per-station counts filtered to unread (`unread = 1`, and optional project/unclassified), covering `chat_listed`.
  countsUnread: {
    counted: counted("unread"), emptyCount: true,
    name: "$chat-counts-unread", bound: "count", records: false,
    sql: `SELECT count(*), max(c.state IS 'run'), sum(c.state IS 'run')
      FROM chat AS c INDEXED BY chat_listed
      WHERE c.station = ?1 AND c.archived = 0 AND c.unread = 1
        AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND coalesce(c.led, 0) = 0 AND (?4 = 0 OR c.watched = 1)
        AND (?5 = 0 OR (?5 = 1 AND (c.project IS NULL OR c.project = '')) OR (?5 = 2 AND c.project = ?6))
        AND (?7 = '' OR c.thread IS NULL OR instr(?7, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?8 = '' OR c.session IS NULL OR instr(?8, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station, p.mine ? 1 : 0]],
    of: listedUnreadMine,
    by: (c) => (!c.led && c.record?.unread === true ? [shown(c), c.project, c.state === "run"] : false),
  } satisfies ChatRead<StationWindowProject>,
  /// Per-station counts filtered by tag and unread (`unread = 1`), covering `chat_tag_station`.
  countsTagUnread: {
    name: "$chat-counts-tag-unread", bound: "count", records: false,
    sql: `SELECT count(*), max(t.state IS 'run'), sum(t.state IS 'run')
      FROM chat_tag AS t INDEXED BY chat_tag_station
      WHERE t.station = ?1 AND t.archived = 0 AND t.tag = ?2 AND t.unread = 1
        AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND t.led = 0 AND (?5 = 0 OR t.watched = 1)
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)`,
    params: (p: StationWindowTag) => [p.station, p.tag, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowTag): ReadKey[] => [[p.station, p.tag]],
    of: listedUnreadByTag,
    by: (c) => (!c.led && c.record?.unread === true && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.state === "run"] : false),
  } satisfies ChatRead<StationWindowTag>,
  /// Per-station full-scope project-group header summary when filtered to unread (`unread = 1`), covering `chat_group` (no `led = 1`, no temp B-tree).
  groupSummaryUnread: {
    counted: counted("groupsUnread"),
    name: "$chat-group-summary-unread", bound: "count", records: false,
    sql: `SELECT
        c.project,
        count(*),
        sum(c.state IS 'run'),
        sum(c.asks = 1),
        sum(c.tone IS 'done'),
        max(c.last_active),
        sum(c.tone IS 'alert'),
        sum(c.state IS NOT NULL OR coalesce(c.asks, 0) = 1 OR c.pinned_at IS NOT NULL)
      FROM chat AS c INDEXED BY chat_group
      WHERE c.station = ?1 AND c.archived = 0 AND coalesce(c.led, 0) = 0 AND c.unread = 1
        AND (?2 = 0 OR c.mine = 1) AND (?3 = 2 OR coalesce(c.hidden, 0) = ?3) AND (?4 = 0 OR c.watched = 1)
        AND (?5 = 0 OR (?5 = 1 AND (c.project IS NULL OR c.project = '')) OR (?5 = 2 AND c.project = ?6))
        AND (?7 = '' OR c.thread IS NULL OR instr(?7, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?8 = '' OR c.session IS NULL OR instr(?8, char(1) || c.station || char(2) || c.session || char(1)) = 0)
      GROUP BY c.project`,
    params: (p: StationWindowProject) => [p.station, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowProject): ReadKey[] => [[p.station, p.mine ? 1 : 0]],
    of: listedUnreadMine,
    by: (c) => (!c.led && c.record?.unread === true ? [shown(c), c.project, c.state === "run", c.tone === "alert", c.asking, c.tone === "done", c.lastActive, c.state !== null || c.asking || c.pinnedAt !== null] : false),
  } satisfies ChatRead<StationWindowProject>,
  /// Per-station full-scope project-group header summary when filtered by tag and unread (`unread = 1`), covering `chat_tag_station`.
  groupSummaryTagUnread: {
    name: "$chat-group-summary-tag-unread", bound: "count", records: false,
    sql: `SELECT
        CASE WHEN t.project IS NULL OR t.project = '' THEN 1 ELSE 2 END AS grp,
        CASE WHEN t.project IS NULL OR t.project = '' THEN '' ELSE t.project END AS proj,
        count(*),
        sum(t.state IS 'run'),
        sum(t.asks = 1),
        sum(t.tone IS 'done'),
        max(t.last_active),
        sum(t.tone IS 'alert'),
        sum(t.state IS NOT NULL OR coalesce(t.asks, 0) = 1 OR t.pinned_at IS NOT NULL)
      FROM chat_tag AS t INDEXED BY chat_tag_station
      WHERE t.station = ?1 AND t.archived = 0 AND t.tag = ?2 AND t.unread = 1
        AND (?3 = 0 OR t.mine = 1) AND (?4 = 2 OR t.hidden = ?4) AND t.led = 0 AND (?5 = 0 OR t.watched = 1)
        AND (?6 = 0 OR (?6 = 1 AND (t.project IS NULL OR t.project = '')) OR (?6 = 2 AND t.project = ?7))
        AND (?8 = '' OR t.thread IS NULL OR instr(?8, char(1) || t.station || char(2) || t.thread || char(1)) = 0)
        AND (?9 = '' OR t.session IS NULL OR instr(?9, char(1) || t.station || char(2) || t.session || char(1)) = 0)
      GROUP BY grp, proj`,
    params: (p: StationWindowTag) => [p.station, p.tag, p.mine ? 1 : 0, p.hidden, p.watching ? 1 : 0, p.projectMode, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationWindowTag): ReadKey[] => [[p.station, p.tag]],
    of: listedUnreadByTag,
    by: (c) => (!c.led && c.record?.unread === true && c.tags.length > 0 ? [shown(c), c.project, c.tags, c.state === "run", c.tone === "alert", c.asking, c.tone === "done", c.lastActive, c.state !== null || c.asking || c.pinnedAt !== null] : false),
  } satisfies ChatRead<StationWindowTag>,
  /// Of a station's listed chats, those whose agents run (`state`: their ids and sessions), and whether any was last
  /// active from `from` to before `to` (fleet.ts: the chats at work, the stations used today): of `chat_listed` alone.
  /// In the order of their ids (after the row that says whether any was active): the index's own order goes by columns
  /// that say nothing of the answer (`mine`, `hidden`), which would be told to it only for their order. `INDEXED BY`: to
  /// give them by id SQLite would else walk the station's rows by their key, each row's page read.
  atWork: {
    name: "$chat-at-work", bound: "count", records: false,
    sql: "SELECT id, session, NULL FROM chat INDEXED BY chat_listed WHERE station = ? AND archived = 0 AND state IS 'run' UNION ALL SELECT NULL, NULL, EXISTS (SELECT 1 FROM chat WHERE station = ? AND archived = 0 AND last_active >= ? AND last_active < ?) ORDER BY 1",
    params: (p: { station: string; from: number; to: number }) => [p.station, p.station, p.from, p.to],
    keys: (p: { station: string }): ReadKey[] => [[p.station]],
    of: station(false),
    // (whether it runs, and then its session; when it was last active)
    by: (c) => [c.state === "run", c.state === "run" ? c.session : null, c.lastActive],
  } satisfies ChatRead<{ station: string; from: number; to: number }>,
  /// The rows that ask something of their person or are unread (views/marks.ts), excluding agent-led sub-chats:
  /// their columns say which, and `chat_marks` holds those alone.
  marked: {
    name: "$marked", bound: "count", records: true,
    sql: "SELECT station, archived, id FROM chat WHERE archived = 0 AND coalesce(led, 0) = 0 AND station IN (SELECT value FROM json_each(?)) AND (tone IS NOT NULL OR asks = 1)",
    params: (p: Stations) => [JSON.stringify(p.stations)],
    keys: each,
    of: (c: ChatKeys): ReadKey[] => (listed(c) && !c.led && c.marked ? [[c.station]] : []),
  } satisfies ChatRead<Stations>,
  /// The archived chats of `stations` marked so, the newest `limit` by when they were archived (archive.ts: in a tie, by
  /// station as given, then the station's order), with what the archive shows of each (SQLite reading it of their JSON:
  /// the rows and the limit found of columns alone, the inner select, walking `chat_archive` in its order as the window
  /// walks `chat_recent`, so that only theirs is read); but those `apart` (overlaid here, as the window's). `INDEXED BY`:
  /// the native apps' SQLite (3.50.2) walked `chat_recent` and sorted every archived row of the device whole once its
  /// parameters were bound, where the tests' (Node's) took `chat_archive`.
  archived: {
    name: "$chat-archived", bound: "first", records: false,
    sql: `SELECT c.station, c.archived, c.id, w.at, c.session, c.thread, c.title,
        CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') END, CASE json_type(c.json, '$.archived.by') WHEN 'text' THEN json_extract(c.json, '$.archived.by') END, json_type(c.json, '$.archived.alone') IS 'true', c.ord, json_type(c.json, '$.opened[0]') IS NOT NULL
      FROM (SELECT c.rowid AS r, coalesce(c.archived_at, 0) AS at, instr(?1, char(1) || c.station || char(1)) AS pos, c.ord AS ord, c.id AS id
        FROM chat AS c INDEXED BY chat_archive
        WHERE c.archived = 1 AND c.archived_mark = 1 AND instr(?1, char(1) || c.station || char(1)) > 0
          AND (?2 = '' OR c.thread IS NULL OR instr(?2, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
          AND (?3 = '' OR c.session IS NULL OR instr(?3, char(1) || c.station || char(2) || c.session || char(1)) = 0)
        ORDER BY at DESC, pos, ord, id LIMIT ?4) AS w
      JOIN chat AS c ON c.rowid = w.r
      ORDER BY w.at DESC, w.pos, w.ord, w.id`,
    params: (p: Archived) => [inOrder(p.stations), keyed(p.threads), keyed(p.sessions), p.limit],
    keys: each,
    of: station(true),
    // (whether it is in it; what it shows of it is read of its JSON, so a row in it written tells it, with its place)
    by: (c) => (c.archivedMark ? [c.ord, c.record] : null),
  } satisfies ChatRead<Archived>,
  /// How many those are of a station (the archive's but its limit; the row with no day); and how many of its archived
  /// chats marked so were archived on each local day from `from` on (a day's number: its start `offset` ms east of UTC,
  /// in days of `day` ms; format.ts localDay): of `chat_archived_at` alone. A station's by itself, as `counts` is: a
  /// chat archived on one station counts none of the others again.
  archivedCount: {
    name: "$chat-archived-count", bound: "count", records: false,
    sql: `SELECT station, NULL, count(*) FROM chat WHERE station = ?1 AND archived = 1 AND archived_mark = 1
        AND (?2 = '' OR thread IS NULL OR instr(?2, char(1) || station || char(2) || thread || char(1)) = 0)
        AND (?3 = '' OR session IS NULL OR instr(?3, char(1) || station || char(2) || session || char(1)) = 0)
        GROUP BY station
      UNION ALL SELECT station, CAST((archived_at + ?4) / ?5 AS INTEGER) AS day, count(*) FROM chat WHERE station = ?1 AND archived = 1 AND archived_mark = 1 AND archived_at >= ?6 GROUP BY station, day`,
    // (those apart of its own station alone, as `counts`)
    params: (p: StationArchivedCount) => [p.station, keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station)), p.offset, p.day, p.from],
    keys: (p: StationArchivedCount): ReadKey[] => [[p.station]],
    of: station(true),
    // (whether it is counted, read apart, and on which day)
    by: (c) => (c.archivedMark ? [c.thread, c.session, c.archivedAt] : null),
  } satisfies ChatRead<StationArchivedCount>,
  /// Per-station archived search prefiltered in SQL by up to 3 longest safe lowercased words (walking
  /// `chat_station_archive` in archive order with zero temp B-tree): uses NUL-safe `instr(lower(replace(...)))`
  /// against `title` and `last.text` (folding U+0130 `İ` → `i` and U+212A `K` → `k`) so unmatched rows never cross
  /// SQLite into JS while preserving full Unicode case-folding and embedded-NUL correctness.
  stationArchivedSearch: {
    name: "$chat-station-archived-search", bound: "first", records: false,
    sql: `SELECT c.station, c.archived, c.id, coalesce(c.archived_at, 0) AS at, c.session, c.thread, c.title,
        CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') END,
        CASE json_type(c.json, '$.archived.by') WHEN 'text' THEN json_extract(c.json, '$.archived.by') END,
        json_type(c.json, '$.archived.alone') IS 'true', c.ord, json_type(c.json, '$.opened[0]') IS NOT NULL
      FROM chat AS c INDEXED BY chat_station_archive
      WHERE c.station = ?1 AND c.archived = 1 AND c.archived_mark = 1
        AND (?2 = '' OR c.thread IS NULL OR instr(?2, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?3 = '' OR c.session IS NULL OR instr(?3, char(1) || c.station || char(2) || c.session || char(1)) = 0)
        AND (?4 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?4) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?4) > 0)
        AND (?5 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?5) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?5) > 0)
        AND (?6 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?6) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?6) > 0)
      ORDER BY coalesce(c.archived_at, 0) DESC, c.ord, c.id LIMIT ?7`,
    params: (p: StationArchivedSearch) => [p.station, keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station)), p.p1, p.p2, p.p3, p.limit],
    keys: (p: StationArchivedSearch): ReadKey[] => [[p.station]],
    of: station(true),
    by: (c) => (c.archivedMark ? [c.ord, c.archivedAt, c.session, c.thread, c.title, typeof c.record?.last?.text === "string" ? c.record.last.text : null, typeof c.record?.archived?.by === "string" ? c.record.archived.by : null, c.record?.archived?.alone === true, Array.isArray(c.record?.opened) && c.record.opened.length > 0] : null),
  } satisfies ChatRead<StationArchivedSearch>,
  /// Per-station archived rows matched remotely by `stationSearch` message hits, fetched by primary key `(station, archived, id)`.
  /// Includes `c.project` and raw `$.tags` so filtered archive searches can enforce active project/tag constraints.
  stationArchivedByIds: {
    name: "$chat-station-archived-by-ids", bound: "one", records: false,
    sql: `SELECT c.station, c.archived, c.id, coalesce(c.archived_at, 0) AS at, c.session, c.thread, c.title,
        CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') END,
        CASE json_type(c.json, '$.archived.by') WHEN 'text' THEN json_extract(c.json, '$.archived.by') END,
        json_type(c.json, '$.archived.alone') IS 'true', c.ord,
        c.project, CASE json_type(c.json, '$.tags') WHEN 'array' THEN json_extract(c.json, '$.tags') END, json_type(c.json, '$.opened[0]') IS NOT NULL
      FROM json_each(?2) AS k
      CROSS JOIN chat AS c
      WHERE c.station = ?1 AND c.archived = 1 AND c.id = k.value AND c.archived_mark = 1
        AND (?3 = '' OR c.thread IS NULL OR instr(?3, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?4 = '' OR c.session IS NULL OR instr(?4, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationArchivedByIds) => [p.station, JSON.stringify(p.ids), keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationArchivedByIds): ReadKey[] => p.ids.map((id) => [p.station, id] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => (c.archived ? [[c.station, c.id]] : []),
    by: (c) => (c.archivedMark ? [c.ord, c.archivedAt, c.session, c.thread, c.title, typeof c.record?.last?.text === "string" ? c.record.last.text : null, typeof c.record?.archived?.by === "string" ? c.record.archived.by : null, c.record?.archived?.alone === true, Array.isArray(c.record?.opened) && c.record.opened.length > 0, c.project, Array.isArray(c.record?.tags) ? c.record.tags : null] : null),
  } satisfies ChatRead<StationArchivedByIds>,
  /// Per-station archived rows matched remotely by `stationSearch` thread hits, fetched via `chat_thread`.
  /// Includes `c.project` and raw `$.tags` so filtered archive searches can enforce active project/tag constraints.
  stationArchivedByThreads: {
    name: "$chat-station-archived-by-threads", bound: "one", records: false,
    sql: `SELECT c.station, c.archived, c.id, coalesce(c.archived_at, 0) AS at, c.session, c.thread, c.title,
        CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') END,
        CASE json_type(c.json, '$.archived.by') WHEN 'text' THEN json_extract(c.json, '$.archived.by') END,
        json_type(c.json, '$.archived.alone') IS 'true', c.ord,
        c.project, CASE json_type(c.json, '$.tags') WHEN 'array' THEN json_extract(c.json, '$.tags') END, json_type(c.json, '$.opened[0]') IS NOT NULL
      FROM json_each(?2) AS k
      CROSS JOIN chat AS c
      WHERE c.station = ?1 AND c.thread = k.value AND +c.archived = 1 AND c.archived_mark = 1
        AND (?3 = '' OR c.thread IS NULL OR instr(?3, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?4 = '' OR c.session IS NULL OR instr(?4, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationArchivedByThreads) => [p.station, JSON.stringify(p.threadIds), keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationArchivedByThreads): ReadKey[] => p.threadIds.map((th) => [p.station, th] as ReadKey),
    of: (c: ChatKeys): ReadKey[] => (c.archived && c.thread !== null ? [[c.station, c.thread]] : []),
    by: (c) => (c.archivedMark ? [c.ord, c.archivedAt, c.session, c.thread, c.title, typeof c.record?.last?.text === "string" ? c.record.last.text : null, typeof c.record?.archived?.by === "string" ? c.record.archived.by : null, c.record?.archived?.alone === true, Array.isArray(c.record?.opened) && c.record.opened.length > 0, c.project, Array.isArray(c.record?.tags) ? c.record.tags : null] : null),
  } satisfies ChatRead<StationArchivedByThreads>,
  /// Per-station archive of one project (`project`: "" the unclassified, as the list's filter: null or "" alike),
  /// walking `chat_station_archive_project` in archive order (no temp B-tree): its newest `limit` alone where no words
  /// are looked for (counted by `stationArchivedProjectCount`), and prefiltered in SQL by up to 3 longest safe words
  /// (`p1..p3`) via NUL-safe `instr(lower(replace(...)))` against `title` and `last.text` only.
  stationArchivedProject: {
    name: "$chat-station-archived-project", bound: "first", records: false,
    sql: `SELECT ${COLS}
      FROM chat AS c INDEXED BY chat_station_archive_project
      WHERE c.station = ?1 AND c.archived = 1 AND c.archived_mark = 1 AND coalesce(c.project, '') = ?2
        AND (?3 = '' OR c.thread IS NULL OR instr(?3, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?4 = '' OR c.session IS NULL OR instr(?4, char(1) || c.station || char(2) || c.session || char(1)) = 0)
        AND (?5 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?5) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?5) > 0)
        AND (?6 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?6) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?6) > 0)
        AND (?7 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?7) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?7) > 0)
      ORDER BY coalesce(c.archived_at, 0) DESC, c.ord, c.id LIMIT ?8`,
    params: (p: StationArchivedFiltered) => [p.station, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station)), p.p1 ?? "", p.p2 ?? "", p.p3 ?? "", p.limit],
    // (told by a row of its project, as it was and as it is: `of` of both)
    keys: (p: StationArchivedFiltered): ReadKey[] => [[p.station, p.project ?? ""]],
    of: (c: ChatKeys): ReadKey[] => (c.archived ? [[c.station, c.project ?? ""]] : []),
    // (whether it is in it, what it shows of it, and what SQL prefilter reads of it)
    by: (c) => (c.archivedMark ? [c.ord, c.archivedAt, c.session, c.thread, c.title, typeof c.record?.last?.text === "string" ? c.record.last.text : null, typeof c.record?.archived?.by === "string" ? c.record.archived.by : null, c.record?.archived?.alone === true, Array.isArray(c.record?.opened) && c.record.opened.length > 0, c.project] : null),
  } satisfies ChatRead<StationArchivedFiltered>,
  /// Per-station archive of one tag (and of one project too where `project` is given), walking `chat_tag_archive` in
  /// archive order (no temp B-tree, no scan of untagged archived rows) and fetching only the matching `limit` rows from
  /// `chat` via `chat_named_id`, with optional NUL-safe SQL prefiltering (`p1..p3`) against `title` and `last.text` only.
  stationArchivedTag: {
    name: "$chat-station-archived-tag", bound: "first", records: false,
    sql: `SELECT ${COLS}
      FROM chat_tag AS g INDEXED BY chat_tag_archive
      CROSS JOIN chat AS c INDEXED BY chat_named_id ON c.station = g.station AND c.archived = 1 AND c.id = g.id
      WHERE g.station = ?1 AND g.archived = 1 AND g.archived_mark = 1 AND g.tag = ?2
        AND (?3 = 0 OR coalesce(g.project, '') = ?4)
        AND (?5 = '' OR g.thread IS NULL OR instr(?5, char(1) || g.station || char(2) || g.thread || char(1)) = 0)
        AND (?6 = '' OR g.session IS NULL OR instr(?6, char(1) || g.station || char(2) || g.session || char(1)) = 0)
        AND (?7 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?7) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?7) > 0)
        AND (?8 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?8) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?8) > 0)
        AND (?9 = '' OR instr(lower(replace(replace(coalesce(c.title, ''), char(304), 'i'), char(8490), 'k')), ?9) > 0 OR instr(lower(replace(replace(CASE json_type(c.json, '$.last.text') WHEN 'text' THEN json_extract(c.json, '$.last.text') ELSE '' END, char(304), 'i'), char(8490), 'k')), ?9) > 0)
      ORDER BY coalesce(g.archived_at, 0) DESC, g.ord, g.id LIMIT ?10`,
    params: (p: StationArchivedFiltered) => [p.station, p.tag ?? "", p.project === undefined ? 0 : 1, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station)), p.p1 ?? "", p.p2 ?? "", p.p3 ?? "", p.limit],
    // (told by a row of its tag, as it was and as it is)
    keys: (p: StationArchivedFiltered): ReadKey[] => [[p.station, p.tag ?? ""]],
    of: (c: ChatKeys): ReadKey[] => (c.archived ? c.tags.map((tag) => [c.station, tag] as ReadKey) : []),
    // (whether it is in it, what it shows of it, and what SQL prefilter reads of it)
    by: (c) => (c.archivedMark ? [c.ord, c.archivedAt, c.session, c.thread, c.title, typeof c.record?.last?.text === "string" ? c.record.last.text : null, typeof c.record?.archived?.by === "string" ? c.record.archived.by : null, c.record?.archived?.alone === true, Array.isArray(c.record?.opened) && c.record.opened.length > 0, c.project, c.tags] : null),
  } satisfies ChatRead<StationArchivedFiltered>,
  /// How many of a station's archived chats are of one project (`project`: "" the unclassified), those read apart left
  /// out as `stationArchivedProject` leaves them: of `chat_station_archive_project` alone.
  stationArchivedProjectCount: {
    name: "$chat-station-archived-project-count", bound: "count", records: false,
    sql: `SELECT count(*)
      FROM chat AS c INDEXED BY chat_station_archive_project
      WHERE c.station = ?1 AND c.archived = 1 AND c.archived_mark = 1 AND coalesce(c.project, '') = ?2
        AND (?3 = '' OR c.thread IS NULL OR instr(?3, char(1) || c.station || char(2) || c.thread || char(1)) = 0)
        AND (?4 = '' OR c.session IS NULL OR instr(?4, char(1) || c.station || char(2) || c.session || char(1)) = 0)`,
    params: (p: StationArchivedFiltered) => [p.station, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationArchivedFiltered): ReadKey[] => [[p.station, p.project ?? ""]],
    of: (c: ChatKeys): ReadKey[] => (c.archived ? [[c.station, c.project ?? ""]] : []),
    // (whether it is counted, read apart, and of which project)
    by: (c) => (c.archivedMark ? [c.thread, c.session, c.project] : null),
  } satisfies ChatRead<StationArchivedFiltered>,
  /// How many of a station's archived chats have one tag (and are of one project too, where `project` is given), those
  /// read apart left out as `stationArchivedTag` leaves them: of `chat_tag_archive` alone.
  stationArchivedTagCount: {
    name: "$chat-station-archived-tag-count", bound: "count", records: false,
    sql: `SELECT count(*)
      FROM chat_tag AS g INDEXED BY chat_tag_archive
      WHERE g.station = ?1 AND g.archived = 1 AND g.archived_mark = 1 AND g.tag = ?2
        AND (?3 = 0 OR coalesce(g.project, '') = ?4)
        AND (?5 = '' OR g.thread IS NULL OR instr(?5, char(1) || g.station || char(2) || g.thread || char(1)) = 0)
        AND (?6 = '' OR g.session IS NULL OR instr(?6, char(1) || g.station || char(2) || g.session || char(1)) = 0)`,
    params: (p: StationArchivedFiltered) => [p.station, p.tag ?? "", p.project === undefined ? 0 : 1, p.project ?? "", keyed(ofStation(p.threads, p.station)), keyed(ofStation(p.sessions, p.station))],
    keys: (p: StationArchivedFiltered): ReadKey[] => [[p.station, p.tag ?? ""]],
    of: (c: ChatKeys): ReadKey[] => (c.archived ? c.tags.map((tag) => [c.station, tag] as ReadKey) : []),
    // (whether it is counted, read apart, and of which project and tags)
    by: (c) => (c.archivedMark ? [c.thread, c.session, c.project, c.tags] : null),
  } satisfies ChatRead<StationArchivedFiltered>,
  /// The projects a station's archived chats are of, each with how many ("" the unclassified, null or "" alike), in
  /// their order: what the archive's filter offers, whatever it is filtered by now (`chat_station_archive_project` alone).
  stationArchivedProjects: {
    name: "$chat-station-archived-projects", bound: "count", records: false,
    sql: `SELECT coalesce(c.project, ''), count(*)
      FROM chat AS c INDEXED BY chat_station_archive_project
      WHERE c.station = ?1 AND c.archived = 1 AND c.archived_mark = 1
      GROUP BY coalesce(c.project, '')`,
    params: (p: { station: string }) => [p.station],
    keys: (p: { station: string }): ReadKey[] => [[p.station]],
    of: station(true),
    // (whether it is counted, and in which project)
    by: (c) => (c.archivedMark ? [c.project ?? ""] : null),
  } satisfies ChatRead<{ station: string }>,
  /// The tags a station's archived chats have, each with how many, in their order: what the archive's filter offers
  /// (`chat_tag_archive` alone).
  stationArchivedTags: {
    name: "$chat-station-archived-tags", bound: "count", records: false,
    sql: `SELECT g.tag, count(*)
      FROM chat_tag AS g INDEXED BY chat_tag_archive
      WHERE g.station = ?1 AND g.archived = 1 AND g.archived_mark = 1
      GROUP BY g.tag`,
    params: (p: { station: string }) => [p.station],
    keys: (p: { station: string }): ReadKey[] => [[p.station]],
    // (told by an archived row with tags, as it was and as it is)
    of: (c: ChatKeys): ReadKey[] => (c.archived && c.tags.length > 0 ? [[c.station]] : []),
    // (whether it is counted, and its tags: as a set, their order none of its answer)
    by: (c) => (c.archivedMark && c.tags.length > 0 ? [...new Set(c.tags)].sort() : null),
  } satisfies ChatRead<{ station: string }>,
} as const;

// The same keys and revisions as the single reads. Only the binding and row layout change.
export const JOB_CHAT_READS = {
  named: {
    ...CHAT_READS.named,
    params: CHAT_READS.namedMany.params,
    keys: CHAT_READS.namedMany.keys,
    sql: namedPairsSql(true),
  },
  agent: {
    ...CHAT_READS.agent,
    params: CHAT_READS.namedMany.params,
    keys: CHAT_READS.namedMany.keys,
    records: false,
    // IN (0, 0) still selects only live chats and keeps SQLite on the covering chat_named_id index.
    sql: "SELECT a.station, a.session, c.id, c.ord, c.title, c.mine FROM json_each(?1) AS k CROSS JOIN chat_agent AS a CROSS JOIN chat AS c WHERE a.station = json_extract(k.value, '$[0]') AND a.session = json_extract(k.value, '$[1]') AND a.archived = 0 AND c.station = a.station AND c.archived IN (0, 0) AND c.id = a.id",
  },
} satisfies Record<"named" | "agent", ChatRead<NamedMany>>;

export type ListWindow = Stations & {
  mine: boolean;
  /// 0 the visible, 1 the hidden, 2 both.
  hidden: 0 | 1 | 2;
  watching: boolean;
  limit: number;
} & Apart;

/// The window's terms for one station (`counts`): its threads and sessions apart given as the window's, every station's,
/// of which its own are taken.
export type StationWindow = Omit<ListWindow, "stations" | "limit"> & { station: string };
export type ListWindowProject = ListWindow & { project: string };
/// A list's project groups (`windowGroups*`): each a project, null the unclassified; `limit` rows of each.
export type ListWindowGroups = ListWindow & { groups: (string | null)[] };
export type ListWindowGroupsTag = ListWindowGroups & { tag: string };
export type ListWindowGroupsActive = ListWindowGroups & { unread: boolean };
export type ListWindowGroupsTagActive = ListWindowGroupsTag & { unread: boolean };
export type ListWindowUnread = ListWindow & { projectMode: 0 | 1 | 2; project?: string };
export type ListWindowTag = ListWindow & { tag: string; projectMode: 0 | 1 | 2; project?: string };
export type StationWindowProject = StationWindow & { projectMode: 0 | 1 | 2; project?: string };
export type StationGroupLatest = StationWindow & { projects: readonly string[]; hasNull: boolean };
export type StationWindowTag = StationWindow & { tag: string; projectMode: 0 | 1 | 2; project?: string };
/// Of rows apart (`station␁key`), those of `station`.
const ofStation = (apart: readonly string[], station: string): string[] => apart.filter((a) => a.startsWith(`${station}\u0001`));

/// Rows read apart from a read by their keys on their station (`station␁thread`, `station␁session`).
type Apart = { threads: string[]; sessions: string[] };
export type Overlaid = Stations & Apart & { archived: boolean };
/// The links `namedMany` is asked by (station, id), of `stations` (those of other databases read in theirs).
export type NamedMany = Stations & { pairs: readonly (readonly [station: string, id: string])[] };
export type Archived = Stations & Apart & { limit: number };
export type StationArchivedCount = { station: string; from: number; offset: number; day: number } & Apart;
export type StationArchivedSearch = { station: string; p1: string; p2: string; p3: string; limit: number } & Apart;
export type StationArchivedByIds = { station: string; ids: readonly string[] } & Apart;
export type StationArchivedByThreads = { station: string; threadIds: readonly number[] } & Apart;
/// The archive's filter on one station (the page's project and tag): `project` "" the unclassified.
export type StationArchivedFiltered = { station: string; project?: string; tag?: string; p1?: string; p2?: string; p3?: string; limit: number } & Apart;

/// Filter predicate matching a declared `CHAT_READS.window*` SQL query (`projectMode`: 0 = any, 1 = null or `""`,
/// 2 = exact `project` including `""`, 3 = `project IS NULL` only for `windowUnclassified`).
/// Co-located with `CHAT_READS` so any SQL predicate change updates the live `Data.chatWindow` matcher together;
/// verified 1:1 against raw SQLite by `client/core-ts/test/chats-window-memo.test.ts`.
export type ChatWindowFilter = {
  readonly mine: boolean;
  readonly hidden: 0 | 1 | 2;
  readonly watching: boolean;
  readonly unread: boolean;
  readonly tag?: string;
  readonly projectMode: 0 | 1 | 2 | 3;
  readonly project?: string;
  readonly threads: readonly string[];
  readonly sessions: readonly string[];
  readonly limit: number;
};

export type ChatWindowMatchSpec = {
  readonly mine: boolean;
  readonly hidden: 0 | 1 | 2;
  readonly watching: boolean;
  readonly unread: boolean;
  readonly tag: string | null;
  readonly projectMode: 0 | 1 | 2 | 3;
  readonly project: string;
  readonly apartThreads: ReadonlySet<string>;
  readonly apartSessions: ReadonlySet<string>;
};

export type ChatGroupLatestMatchSpec = {
  readonly mine: boolean;
  readonly hidden: 0 | 1 | 2;
  readonly watching: boolean;
  readonly hasNull: boolean;
  readonly projects: ReadonlySet<string>;
  readonly apartThreads: ReadonlySet<string>;
  readonly apartSessions: ReadonlySet<string>;
};

/// Exact JS equivalent of the `WHERE` predicates in `CHAT_READS.window*` (minus station membership).
export function matchesChatWindow(c: ChatKeys | undefined, e: ChatWindowMatchSpec): boolean {
  if (c === undefined || c.archived || c.led) return false;
  if (e.mine && !c.mine) return false;
  if (e.hidden !== 2 && (c.hidden ? 1 : 0) !== e.hidden) return false;
  if (e.watching && !c.watched) return false;
  if (e.unread && c.record?.unread !== true) return false;
  if (e.tag !== null && !c.tags.includes(e.tag)) return false;
  if (e.projectMode === 1) {
    if (c.project !== null && c.project !== "") return false;
  } else if (e.projectMode === 2) {
    if (c.project !== e.project) return false;
  } else if (e.projectMode === 3) {
    if (c.project !== null) return false;
  }
  if (e.apartThreads.size > 0 && c.thread !== null && e.apartThreads.has(`${c.station}\u0001${c.thread}`)) return false;
  if (e.apartSessions.size > 0 && c.session !== null && e.apartSessions.has(`${c.station}\u0001${c.session}`)) return false;
  return true;
}

function compareTime(a: readonly SqlValue[], b: readonly SqlValue[]): number {
  const pa = typeof a[0] === "number";
  const pb = typeof b[0] === "number";
  if (pa !== pb) return pa ? -1 : 1;
  if (pa && a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
  const la = typeof a[1] === "number" ? a[1] : 0;
  const lb = typeof b[1] === "number" ? b[1] : 0;
  return lb - la;
}

/// Exact JS equivalent of the `ORDER BY c.pinned_at DESC, c.last_active DESC, station_place, c.ord, c.id` in `CHAT_READS.window*`.
export function chatWindowRowCompare(
  a: { readonly station: string; readonly id: string; readonly cols: readonly SqlValue[] },
  b: { readonly station: string; readonly id: string; readonly cols: readonly SqlValue[] },
  place: ReadonlyMap<string, number>,
): number {
  const time = compareTime(a.cols, b.cols);
  if (time !== 0) return time;
  const sa = place.get(a.station) ?? -1;
  const sb = place.get(b.station) ?? -1;
  if (sa !== sb) return sa - sb;
  const oa = typeof a.cols[2] === "number" ? a.cols[2] : 0;
  const ob = typeof b.cols[2] === "number" ? b.cols[2] : 0;
  if (oa !== ob) return oa - ob;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/// The default and mine windows. Limit work to a prefix and a merge of indexed station streams. Skip only
/// stations the very same count found empty. Even those remain in the live window's keys and match set.
export function visibleWindow(
  plan: ReturnType<typeof visiblePlan>,
  filter: ChatWindowFilter,
  stations: readonly string[],
  counts: ReadonlyMap<string, { n: number }> | undefined,
  prefixReady: boolean,
  query: (sql: string, params: SqlValue[]) => SqlRow[],
): ChatFound[] {
  const read = (sql: string, params: SqlValue[]) => foundOf(query(sql, params));
  const { limit } = filter;
  const place = new Map<string, number>();
  let total = 0;
  for (const station of stations) {
    const n = counts?.get(station)?.n;
    if (n === 0 || place.has(station)) continue;
    place.set(station, place.size);
    total += n ?? Infinity;
  }
  if (place.size === 0 || limit <= 0) return [];
  const threads = keyed(filter.threads);
  const sessions = keyed(filter.sessions);
  const compare = (a: ChatFound, b: ChatFound) => chatWindowRowCompare(a, b, place);
  const plain = place.size > 1 && !threads && !sessions;
  if (plain && total <= limit) return read(plan.whole, [JSON.stringify([...place.keys()]), limit]);
  if (plain && prefixReady) {
    let selected = [...place.keys()];
    const rows = read(plan.prefix, [inOrder(selected), limit + 1]);
    if (rows.length === total) return rows.sort(compare).slice(0, limit);
    if (rows.length === limit + 1) {
      // The outer SELECT has no order. Only the oldest time group can continue past the raw prefix.
      let last = rows[0]!;
      let ties = 1;
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i]!;
        const time = compareTime(row.cols, last.cols);
        if (time > 0) {
          last = row;
          ties = 1;
        } else if (time === 0) ties++;
      }
      if (ties === 1) return rows.sort(compare).slice(0, limit);
      const out = rows.filter((r) => compareTime(r.cols, last.cols) < 0).sort(compare);
      const pin = last.cols[0] ?? null, active = last.cols[1]!;
      let probed = false;
      for (let i = 0; i < selected.length;) {
        const group = read(plan.tied, [selected[i++]!, pin, active, limit - out.length]);
        for (const row of group) out.push(row);
        if (out.length === limit) return out;
        // Only after a miss, skip the remaining stations without this key in one round trip.
        // Each hit supplies at least one row. Never fetch more station names than open slots.
        if (!probed && !group.length && selected.length - i > 1) {
          const slots = limit - out.length;
          const params: SqlValue[] = [JSON.stringify(selected.slice(i)), pin, active];
          const cap = selected.length - i > slots;
          if (cap) params.push(slots);
          selected = query(cap ? plan.limitedHits : plan.hits, params).map((r) => String(r[0]));
          i = 0;
          probed = true;
        }
      }
    }
  }

  // One head per station. An even split needs one page each. Only exhausting a page buys another, at most
  // as many rows as this station already contributed. O(limit + stations) rows cross the host boundary.
  // Reaching those rows may also walk excluded overlays again at each doubled offset.
  const first = Math.min(limit, Math.floor(limit / place.size) + 1);
  const page = (station: string, offset: number) => {
    const size = Math.min(offset || first, limit - offset);
    const rows = read(plan.page, [station, threads, sessions, size, offset]);
    const end = offset + rows.length;
    const more = rows.length === size && end < Math.min(limit, counts?.get(station)?.n ?? limit);
    return { rows, at: 0, next: more ? end : 0 };
  };
  const heap: ReturnType<typeof page>[] = [];
  for (const station of place.keys()) {
    const p = page(station, 0);
    if (p.rows.length) heap.push(p);
  }
  const head = (i: number) => heap[i]!.rows[heap[i]!.at]!;
  const down = (i: number) => {
    for (let j = 2 * i + 1; j < heap.length; j = 2 * i + 1) {
      if (j + 1 < heap.length && compare(head(j + 1), head(j)) < 0) j++;
      if (compare(head(i), head(j)) <= 0) break;
      [heap[i], heap[j]] = [heap[j]!, heap[i]!];
      i = j;
    }
  };
  for (let i = Math.floor(heap.length / 2) - 1; i >= 0; i--) down(i);
  const out: ChatFound[] = [];
  while (heap.length > 0) {
    const row = head(0);
    out.push(row);
    if (out.length === limit) break;
    let p = heap[0]!;
    if (++p.at === p.rows.length) {
      if (p.next) p = page(row.station, p.next);
      if (p.at < p.rows.length) heap[0] = p;
      else {
        const last = heap.pop()!;
        if (heap.length) heap[0] = last;
      }
    }
    down(0);
  }
  return out;
}

/// Exact JS equivalent of the `WHERE` predicate in `CHAT_READS.groupLatest` (minus station membership).
export function matchesChatGroupLatest(c: ChatKeys | undefined, e: ChatGroupLatestMatchSpec): boolean {
  if (c === undefined || c.archived || c.led) return false;
  if (e.mine && !c.mine) return false;
  if (e.hidden !== 2 && (c.hidden ? 1 : 0) !== e.hidden) return false;
  if (e.watching && !c.watched) return false;
  if (e.apartThreads.size > 0 && c.thread !== null && e.apartThreads.has(`${c.station}\u0001${c.thread}`)) return false;
  if (e.apartSessions.size > 0 && c.session !== null && e.apartSessions.has(`${c.station}\u0001${c.session}`)) return false;
  return c.project === null ? e.hasNull : e.projects.has(c.project);
}
