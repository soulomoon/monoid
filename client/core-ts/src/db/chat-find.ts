// What finds each listed chat, kept beside its record (`chat_find`): its title and the rest of what a search reads of
// it, folded, what makes it eligible, and when it was last active, as `pion/client-core/packages/store/src/chat_find.pion`
// makes them. Both cores make the table, its index and its triggers by the same statements, so a database either
// core made is the other's without remaking anything; the triggers mark a row (`key` '') as any writer puts, changes,
// archives or deletes its record, and each core makes the rows marked under its own key (`ts/1/<lang>/` or
// `pion/1/<lang>/`) in bounded steps. Alternating opens between the two cores never drop or recreate the table.
import type { Sql, SqlValue } from "../host.ts";
import { schemaStep, type SchemaSnapshot } from "./schema.ts";

export const CHAT_FIND_TABLE =
  "CREATE TABLE chat_find (station TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, last_active INTEGER NOT NULL, gram_made INTEGER NOT NULL DEFAULT 0, thread INTEGER, flags INTEGER NOT NULL DEFAULT 0, session TEXT, agents TEXT, shared TEXT, title TEXT, rest TEXT, PRIMARY KEY (station, id))";

export const CHAT_FIND_INDEX = "CREATE INDEX chat_find_recent ON chat_find (key, last_active DESC, station, id)";

export const CHAT_FIND_GRAM_TABLE =
  "CREATE TABLE chat_find_gram (kind INTEGER NOT NULL, gram TEXT NOT NULL, cid INTEGER NOT NULL, PRIMARY KEY (kind, gram, cid)) WITHOUT ROWID";

/// Maximum global posting count for a gram to drive `chat_find_gram` (above this, fall back to `chat_find_recent`).
export const CHAT_FIND_GRAM_CAP = 40;

// (no conflict clause: a trigger's is overridden by its statement's, an upsert's of `chat` among them)
const mark = (row: "new" | "old") =>
  `UPDATE chat_find SET key = '', last_active = coalesce(${row}.last_active, 0) WHERE ${row}.archived = 0 AND station = ${row}.station AND id = ${row}.id; ` +
  `INSERT INTO chat_find (station, id, key, last_active) SELECT ${row}.station, ${row}.id, '', coalesce(${row}.last_active, 0) WHERE ${row}.archived = 0 AND NOT EXISTS (SELECT 1 FROM chat_find WHERE station = ${row}.station AND id = ${row}.id);`;

export const CHAT_FIND_TRIGGERS: [string, string][] = [
  ["chat_find_put", `CREATE TRIGGER chat_find_put AFTER INSERT ON chat BEGIN ${mark("new")} END`],
  ["chat_find_set", `CREATE TRIGGER chat_find_set AFTER UPDATE OF station, archived, id, json, last_active, thread ON chat BEGIN ${mark("old")} ${mark("new")} END`],
  ["chat_find_drop", `CREATE TRIGGER chat_find_drop AFTER DELETE ON chat BEGIN ${mark("old")} END`],
];

/// `meta`'s key saying how far the records already there were marked: the `rowid` of the last, '' none yet, `done` all.
export const CHAT_FIND_FILL = "chat_find fill";
/// Its version (`meta` `kept chat_find`).
export const CHAT_FIND_MAKING = "2";

/// Flags of a row: excluded where any a search asks to leave out is set (1:1 with `store/chat_find.pion`).
export const CHAT_FIND_PENDING = 1;
export const CHAT_FIND_LED = 2;
export const CHAT_FIND_HIDDEN = 4;
export const CHAT_FIND_UNTITLED = 8;
export const CHAT_FIND_ORIGIN = 16;
export const CHAT_FIND_OUTSIDE = 32;

const spaced = (s: string) => s.replace(/\s+/g, " ").trim();

/// The table, its index and triggers made where missing or not these (made again, every record to be marked again
/// from the start by the core that makes its rows), as `store::ensure_chat_find` makes them. Marks no record itself.
export function ensureChatFind(sql: Sql, snapshot?: SchemaSnapshot): void {
  const table = (name: string) => (snapshot ? snapshot.tables.get(name) : sql.all("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [name])[0]?.[0]);
  const index = (name: string) => (snapshot ? snapshot.indexes.get(name) : sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [name])[0]?.[0]);
  const trigger = (name: string) => (snapshot ? snapshot.triggers.get(name) : sql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", [name])[0]?.[0]);
  const same = (was: unknown, stmt: string) => was !== undefined && spaced(String(was)) === stmt;
  const making = sql.all("SELECT value FROM meta WHERE key = 'kept chat_find'")[0]?.[0];
  if (
    same(table("chat_find"), CHAT_FIND_TABLE) &&
    same(index("chat_find_recent"), CHAT_FIND_INDEX) &&
    same(table("chat_find_gram"), CHAT_FIND_GRAM_TABLE) &&
    making === CHAT_FIND_MAKING &&
    CHAT_FIND_TRIGGERS.every(([name, stmt]) => same(trigger(name), stmt))
  ) {
    return;
  }
  schemaStep(sql, () => {
    for (const [name] of CHAT_FIND_TRIGGERS) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
    sql.exec("DROP TABLE IF EXISTS chat_find_gram");
    sql.exec("DROP TABLE IF EXISTS chat_find");
    sql.exec(CHAT_FIND_TABLE);
    sql.exec(CHAT_FIND_INDEX);
    sql.exec(CHAT_FIND_GRAM_TABLE);
    for (const [, stmt] of CHAT_FIND_TRIGGERS) sql.exec(stmt);
    // (the records there to be marked from the start; none there, none to mark)
    sql.run("INSERT OR REPLACE INTO meta (key, value) SELECT ?, CASE WHEN EXISTS (SELECT 1 FROM chat WHERE rowid > 0) THEN '' ELSE 'done' END", [CHAT_FIND_FILL]);
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('kept chat_find', ?)", [CHAT_FIND_MAKING]);
  });
}

/// Where marking the records already there stands (`CHAT_FIND_FILL`): the `rowid` it goes on after, null all marked
/// (or none said: made before this marker was), as `store::chat_find_fill_at` reads it.
export function chatFindFillAt(sql: Sql): number | null {
  const v = sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_FIND_FILL])[0]?.[0];
  if (v === undefined || v === null || v === "done") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/// Mark the records of the next `most` rows of `chat` past `rowid` `at` (archived ones passed over) and where it stands
/// now, in the caller's transaction (a step of the register's `chat.find`), as `store::chat_find_fill_part`; whether
/// any are left.
export function chatFindFillPart(sql: Sql, at: number, most: number): boolean {
  const r = sql.all("SELECT max(rowid), count(*) FROM (SELECT rowid FROM chat WHERE rowid > ?1 ORDER BY rowid LIMIT ?2)", [at, most])[0];
  const last = r === undefined || r[0] === null ? at : Number(r[0]);
  const more = (r === undefined ? 0 : Number(r[1])) >= most;
  sql.run("INSERT OR IGNORE INTO chat_find (station, id, key, last_active) SELECT station, id, '', coalesce(last_active, 0) FROM chat WHERE rowid > ?1 AND rowid <= ?2 AND archived = 0", [at, last]);
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_FIND_FILL, more ? String(last) : "done"]);
  return more;
}

export type ChatFindPrev = {
  cid: number;
  gramMade: boolean;
  title: string;
  rest: string;
};

export type ChatFindRecord = {
  station: string;
  id: string;
  thread: number | null;
  lastActive: number;
  json: string | null;
  prev: ChatFindPrev;
};

export type ChatFindMade = {
  station: string;
  id: string;
  thread: number | null;
  lastActive: number;
  flags: number;
  session: string;
  agents: string;
  shared: string;
  title: string;
  rest: string;
};

export type ChatFound = {
  station: string;
  id: string;
  thread: number | null;
  lastActive: number;
  flags: number;
  session: string;
  agents: string;
  shared: string;
  title: string;
  rest: string;
};

export type ChatFindHit = {
  station: string;
  id: string;
  thread: number | null;
  lastActive: number;
  json: string;
  unread: boolean;
  raw?: unknown;
};

export type ChatFindWhich = "titled" | "rest" | "titledShared" | "titledUnshared";

const CHAT_FOUND_COLUMNS = "f.station, f.id, f.thread, f.last_active, f.flags, f.session, f.agents, f.shared, f.title, f.rest";

function rowToFound(r: unknown[]): ChatFound {
  return {
    station: String(r[0] ?? ""),
    id: String(r[1] ?? ""),
    thread: r[2] === null || r[2] === undefined ? null : Number(r[2]),
    lastActive: Number(r[3] ?? 0),
    flags: Number(r[4] ?? 0),
    session: String(r[5] ?? ""),
    agents: String(r[6] ?? ""),
    shared: String(r[7] ?? ""),
    title: String(r[8] ?? ""),
    rest: String(r[9] ?? ""),
  };
}

/// Whether any row is not made under `key` yet (none marked, none of another key): one index probe.
export function chatFindAllMade(sql: Sql, key: string): boolean {
  return sql.all("SELECT 1 FROM chat_find WHERE key < ?1 OR key > ?1 LIMIT 1", [key]).length === 0;
}

/// Whether any of `stations` has a row in `chat_find` at all (primary key probe: O(1) per station).
export function chatFindHasAny(sql: Sql, stations: readonly string[]): boolean {
  if (stations.length === 0) return false;
  const slots = stations.map((_, i) => `?${i + 1}`).join(",");
  return sql.all(`SELECT 1 FROM chat_find WHERE station IN (${slots}) LIMIT 1`, [...stations]).length > 0;
}

/// At most `most` rows not made under `key` (marked, or made under another), with their records and prior gram state.
export function chatFindUnmade(sql: Sql, key: string, most: number): ChatFindRecord[] {
  const rows = sql.all(
    "SELECT f.station, f.id, c.thread, c.last_active, c.json, f.rowid, f.gram_made, f.title, f.rest FROM chat_find AS f LEFT JOIN chat AS c ON c.station = f.station AND c.archived = 0 AND c.id = f.id WHERE (f.key < ?1 OR f.key > ?1) LIMIT ?2",
    [key, most],
  );
  return rows.map((r) => ({
    station: String(r[0] ?? ""),
    id: String(r[1] ?? ""),
    thread: r[2] === null || r[2] === undefined ? null : Number(r[2]),
    lastActive: Number(r[3] ?? 0),
    json: typeof r[4] === "string" ? r[4] : null,
    prev: {
      cid: Number(r[5]),
      gramMade: Number(r[6] ?? 0) !== 0,
      title: typeof r[7] === "string" ? r[7] : "",
      rest: typeof r[8] === "string" ? r[8] : "",
    },
  }));
}

/// Extract deduplicated 1-grams and adjacent 2-grams over Unicode scalar values (whitespace resets `prev`),
/// 1:1 with `store::chat_find_grams_into`.
export function chatFindGrams(s: string, out: Set<string> = new Set()): Set<string> {
  let prev: string | null = null;
  for (const ch of s) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      prev = null;
      continue;
    }
    out.add(ch);
    if (prev !== null) out.add(prev + ch);
    prev = ch;
  }
  return out;
}

/// Extract required query grams for a folded word (1 scalar -> `[c0]`, >=2 scalars -> deduplicated adjacent 2-grams),
/// 1:1 with `store::chat_find_query_grams`.
export function chatFindQueryGrams(word: string): string[] {
  const out = new Set<string>();
  let run: string[] = [];
  const flush = () => {
    if (run.length === 1) {
      out.add(run[0]!);
    } else if (run.length >= 2) {
      for (let i = 0; i + 1 < run.length; i++) {
        out.add(run[i]! + run[i + 1]!);
      }
    }
    run = [];
  };
  for (const ch of word) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      flush();
    } else {
      run.push(ch);
    }
  }
  flush();
  return [...out];
}

export type ChatFindDrive = { kind: "recent" } | { kind: "empty" } | { kind: "gram"; gramKind: 0 | 1; gram: string };

/// Pick the driving gram (or O(1) empty short-circuit / `chat_find_recent` fallback) for a walk.
export function chatFindDrive(
  sql: Sql,
  which: ChatFindWhich,
  key: string,
  words: readonly string[],
  names: readonly (readonly [string, string])[] = [],
): ChatFindDrive {
  if (words.length === 0) return { kind: "recent" };
  const gramKind: 0 | 1 = which === "rest" ? 1 : 0;
  const required = new Set<string>();
  for (const w of words) {
    if (which === "rest") {
      let matchedStation = false;
      for (const [, folded] of names) {
        if (folded.includes(w)) {
          matchedStation = true;
          break;
        }
      }
      if (matchedStation) continue;
    }
    for (const g of chatFindQueryGrams(w)) required.add(g);
  }
  if (required.size === 0) return { kind: "recent" };
  let bestGram = "";
  let bestCount = Number.MAX_SAFE_INTEGER;
  for (const g of required) {
    const r = sql.all(
      "SELECT count(*) FROM (SELECT 1 FROM chat_find_gram WHERE kind = ?1 AND gram = ?2 LIMIT 41)",
      [gramKind, g],
    )[0];
    const count = r === undefined ? 0 : Number(r[0] ?? 0);
    if (count === 0) return { kind: "empty" };
    if (count < bestCount) {
      bestCount = count;
      bestGram = g;
    }
  }
  if (bestCount > CHAT_FIND_GRAM_CAP) return { kind: "recent" };
  return { kind: "gram", gramKind, gram: bestGram };
}

function gramDiff(a: Set<string>, b: Set<string>): string[] {
  const out: string[] = [];
  for (const g of a) {
    if (!b.has(g)) out.push(g);
  }
  return out;
}

function gramDelete(sql: Sql, kind: 0 | 1, cid: number, grams: readonly string[]): void {
  if (grams.length === 0) return;
  sql.run(
    "DELETE FROM chat_find_gram WHERE kind = ?1 AND gram IN (SELECT value FROM json_each(?3)) AND cid = ?2",
    [kind, cid, JSON.stringify(grams)],
  );
}

function gramInsert(sql: Sql, kind: 0 | 1, cid: number, grams: readonly string[]): void {
  if (grams.length === 0) return;
  sql.run(
    "INSERT OR IGNORE INTO chat_find_gram (kind, gram, cid) SELECT ?1, g.value, ?2 FROM json_each(?3) AS g",
    [kind, cid, JSON.stringify(grams)],
  );
}

/// Write `made` under `key` and delete `gone` in the caller's transaction, maintaining `chat_find_gram` with exact
/// primary-key diff point-deletes and zero-change skip when `(gram_made, title, rest)` is unchanged (including
/// `last_active`-only updates). When `prev` carries the prior state from `chatFindUnmade`, zero per-row `SELECT`s are
/// executed.
export function chatFindPutPart(
  sql: Sql,
  key: string,
  made: readonly ChatFindMade[],
  gone: readonly (readonly [string, string])[],
  prev?: ReadonlyMap<string, ChatFindPrev>,
): void {
  const lookup = (st: string, id: string): ChatFindPrev | null => {
    const hit = prev?.get(`${st}\u0001${id}`);
    if (hit !== undefined) return hit;
    const existing = sql.all("SELECT rowid, gram_made, title, rest FROM chat_find WHERE station = ? AND id = ?", [st, id])[0];
    if (existing === undefined) return null;
    return {
      cid: Number(existing[0]),
      gramMade: Number(existing[1] ?? 0) !== 0,
      title: typeof existing[2] === "string" ? existing[2] : "",
      rest: typeof existing[3] === "string" ? existing[3] : "",
    };
  };
  for (const m of made) {
    const p = lookup(m.station, m.id);
    if (p === null) continue;
    const cid = p.cid;
    const oldGramMade = p.gramMade;
    const oldTitle = p.title;
    const oldRest = p.rest;
    const sameGrams = oldGramMade && oldTitle === m.title && oldRest === m.rest;
    sql.run(
      "UPDATE chat_find SET key = ?, last_active = ?, gram_made = 1, thread = ?, flags = ?, session = ?, agents = ?, shared = ?, title = ?, rest = ? WHERE rowid = ?",
      [key, m.lastActive, m.thread, m.flags, m.session, m.agents, m.shared, m.title, m.rest, cid],
    );
    if (sameGrams) continue;
    const newK0 = chatFindGrams(m.title);
    const newK1 = new Set<string>(newK0);
    chatFindGrams(m.rest, newK1);
    if (oldGramMade) {
      let oldK0: Set<string>;
      if (oldTitle !== m.title) {
        oldK0 = chatFindGrams(oldTitle);
        gramDelete(sql, 0, cid, gramDiff(oldK0, newK0));
        gramInsert(sql, 0, cid, gramDiff(newK0, oldK0));
      } else {
        oldK0 = newK0;
      }
      const oldK1 = new Set<string>(oldK0);
      chatFindGrams(oldRest, oldK1);
      gramDelete(sql, 1, cid, gramDiff(oldK1, newK1));
      gramInsert(sql, 1, cid, gramDiff(newK1, oldK1));
    } else {
      gramInsert(sql, 0, cid, [...newK0]);
      gramInsert(sql, 1, cid, [...newK1]);
    }
  }
  for (const [st, id] of gone) {
    const p = lookup(st, id);
    if (p !== null) {
      if (p.gramMade) {
        const oldK0 = chatFindGrams(p.title);
        gramDelete(sql, 0, p.cid, [...oldK0]);
        chatFindGrams(p.rest, oldK0);
        gramDelete(sql, 1, p.cid, [...oldK0]);
      }
      sql.run("DELETE FROM chat_find WHERE rowid = ?", [p.cid]);
    }
  }
}

/// Walk `chat_find` under `key` for `stations` in `last_active DESC, station, id` order, stopping at `most`.
export function chatFindWalk(
  sql: Sql,
  which: ChatFindWhich,
  key: string,
  stations: readonly string[],
  words: readonly string[],
  exclude: string,
  leaveOut: number,
  most: number,
  names: readonly (readonly [string, string])[] = [],
  sharedWith = "",
): ChatFound[] {
  if (stations.length === 0 || most <= 0) return [];
  const drive = chatFindDrive(sql, which, key, words, names);
  if (drive.kind === "empty") return [];
  const params: SqlValue[] = [];
  const p = (v: SqlValue) => {
    params.push(v);
    return `?${params.length}`;
  };
  const inList = (xs: readonly string[]) => `(${xs.map((x) => p(x)).join(", ")})`;
  const kParam = p(key);
  let stmt =
    drive.kind === "gram"
      ? `SELECT ${CHAT_FOUND_COLUMNS} FROM chat_find_gram AS g CROSS JOIN chat_find AS f ON f.rowid = g.cid WHERE g.kind = ${p(drive.gramKind)} AND g.gram = ${p(drive.gram)} AND f.key = ${kParam} AND +f.station IN ${inList(stations)}`
      : `SELECT ${CHAT_FOUND_COLUMNS} FROM chat_find AS f INDEXED BY chat_find_recent WHERE f.key = ${kParam} AND +f.station IN ${inList(stations)}`;
  stmt += ` AND (f.flags & ${p(leaveOut)}) = 0`;
  if (exclude !== "") {
    const e = p(exclude);
    stmt += ` AND f.id <> ${e} AND f.session <> ${e} AND instr(f.agents, char(10) || ${e} || char(10)) = 0`;
  }
  const wordAt = words.map((w) => p(w));
  const titled = wordAt.length === 0 ? "1" : wordAt.map((at) => `instr(f.title, ${at}) > 0`).join(" AND ");
  if (which === "titled") {
    stmt += ` AND ${titled}`;
  } else if (which === "rest") {
    stmt += ` AND NOT (${titled})`;
    for (let k = 0; k < words.length; k++) {
      const w = words[k]!;
      const named: string[] = [];
      for (const [addr, folded] of names) {
        if (folded.includes(w)) named.push(addr);
      }
      stmt += ` AND (instr(f.title, ${wordAt[k]}) > 0 OR instr(f.rest, ${wordAt[k]}) > 0`;
      if (named.length > 0) stmt += ` OR f.station IN ${inList(named)}`;
      stmt += ")";
    }
  } else {
    const at = p(sharedWith);
    stmt += ` AND ${titled} AND instr(f.shared, char(10) || ${at} || char(10)) ${which === "titledShared" ? "> 0" : "= 0"}`;
  }
  stmt += ` ORDER BY f.last_active DESC, f.station, f.id LIMIT ${p(most)}`;
  return sql.all(stmt, params).map(rowToFound);
}

/// The rows made under `key` of the chats `opened` names (`[station, key]`, matching id, session, or agent key).
export function chatFindOpened(sql: Sql, key: string, opened: readonly (readonly [string, string])[]): ChatFound[] {
  if (opened.length === 0) return [];
  const rows = sql.all(
    // (the keys first, each row then sought by its primary key: never a walk of every row under `key`)
    `SELECT ${CHAT_FOUND_COLUMNS} FROM (` +
      "SELECT json_extract(o.value, '$[0]') AS st, json_extract(o.value, '$[1]') AS id FROM json_each(?2) AS o " +
      "UNION SELECT c.station, c.id FROM json_each(?2) AS o CROSS JOIN chat AS c ON c.station = json_extract(o.value, '$[0]') AND c.session = json_extract(o.value, '$[1]') AND c.archived = 0 " +
      "UNION SELECT a.station, a.id FROM json_each(?2) AS o CROSS JOIN chat_agent AS a ON a.station = json_extract(o.value, '$[0]') AND a.session = json_extract(o.value, '$[1]') AND a.archived = 0) AS k " +
      "CROSS JOIN chat_find AS f ON f.station = k.st AND f.id = k.id WHERE f.key = ?1",
    [key, JSON.stringify(opened)],
  );
  return rows.map(rowToFound);
}

/// The records of `owners` (`[station, id]`) in one statement by their primary keys.
export function chatFindRecords(sql: Sql, owners: readonly (readonly [string, string])[]): ChatFindHit[] {
  if (owners.length === 0) return [];
  const rows = sql.all(
    "SELECT c.station, c.id, c.thread, c.last_active, c.json, c.unread FROM json_each(?1) AS k CROSS JOIN chat AS c ON c.station = json_extract(k.value, '$[0]') AND c.archived = 0 AND c.id = json_extract(k.value, '$[1]')",
    [JSON.stringify(owners)],
  );
  return rows.map((r) => ({
    station: String(r[0] ?? ""),
    id: String(r[1] ?? ""),
    thread: r[2] === null || r[2] === undefined ? null : Number(r[2]),
    lastActive: Number(r[3] ?? 0),
    json: String(r[4] ?? ""),
    unread: Number(r[5] ?? 0) !== 0,
  }));
}

export type ChatFindMaker = (r: ChatFindRecord) => ChatFindMade;

type ChatFindChange = { gen: number; station: string; id: string; made: ChatFindMade | null };
type ChatFindKept = { gen: number; rows: ChatFound[]; hits: ChatFindHit[]; split: number; rankedSource?: Sql };

const CHAT_FIND_INLINE = 64;
const CHAT_FIND_LOG = 512;
export const CHAT_FIND_KEPT_MOST = 32;

function foundRank(title: string, rest: string, stationName: string, words: readonly string[]): number {
  if (words.length === 0) return 1;
  let titled = true;
  for (const w of words) {
    if (!title.includes(w)) {
      titled = false;
      break;
    }
  }
  if (titled) return 2;
  for (const w of words) {
    if (!title.includes(w) && !stationName.includes(w) && !rest.includes(w)) return 0;
  }
  return 1;
}

function foundExcluded(id: string, session: string, agents: string, exclude: string): boolean {
  return exclude !== "" && (id === exclude || session === exclude || agents.includes(`\n${exclude}\n`));
}

function openedPlaces(opened: readonly (readonly [string, string])[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < opened.length; i++) {
    const [st, k] = opened[i]!;
    const key = `${st}\u0001${k}`;
    if (!m.has(key)) m.set(key, i);
  }
  return m;
}

function foundOpenedRank(places: Map<string, number>, maxOpen: number, f: ChatFound): number {
  if (places.size === 0) return maxOpen;
  let best = maxOpen;
  const check = (k: string) => {
    if (k === "") return;
    const p = places.get(`${f.station}\u0001${k}`);
    if (p !== undefined && p < best) best = p;
  };
  check(f.id);
  check(f.session);
  if (f.agents.length > 2) {
    for (const k of f.agents.split("\n")) check(k);
  }
  return best;
}

type Ranked = { rank: number; open: number; row: ChatFound };

function cmpRanked(a: Ranked, b: Ranked): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.open !== b.open) return a.open - b.open;
  if (a.row.lastActive !== b.row.lastActive) return b.row.lastActive - a.row.lastActive;
  if (a.row.station !== b.row.station) return a.row.station < b.row.station ? -1 : 1;
  return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
}

// SQLite orders UTF-8 before LIMIT. JS orders UTF-16 after it. A key made of code units below
// D800 compares the same way against *any* key, including one unseen just beyond either SQL walk.
// Test code units (no u flag), and reserve the owner separator used by the hit map.
function orderedOwner(row: ChatFound): boolean {
  return !/[\u0001\ud800-\uffff]/.test(row.station) && !/[\u0001\ud800-\uffff]/.test(row.id);
}

// Without opened rows the two SQL walks and cmpRanked agree on rank and activity. An insertion or
// promotion cannot expose a row below the old limit. Leave a tie at the cut to SQL: its UTF-8 order
// on station and id need not agree with JS string order, and it applies its LIMIT before we sort.
function updatedRanked(kept: ChatFindKept, change: ChatFindChange, matched: number, rankOf: (row: ChatFound) => number): ChatFound[] | null {
  const made = change.made;
  if (!made || made.station !== change.station || made.id !== change.id) return null;
  if (!orderedOwner(made)) return null;
  const rank = matched || rankOf(made);
  if (!rank) return null;
  const pool: Ranked[] = [];
  const next = { row: made, rank, open: 0 };
  let replaced = false;
  for (let i = 0; i < kept.rows.length; i++) {
    const row = kept.rows[i]!;
    const hit = kept.hits[i]!;
    if (row.station !== hit.station || row.id !== hit.id || row.thread !== hit.thread || row.lastActive !== hit.lastActive) return null;
    const old = { row, rank: rankOf(row), open: 0 };
    if (!old.rank) return null;
    if (row.station === made.station && row.id === made.id) {
      if (cmpRanked(next, old) > 0) return null;
      replaced = true;
      pool.push(next);
    } else {
      pool.push(old);
    }
  }
  if (!replaced) pool.push(next);
  pool.sort(cmpRanked);
  const last = pool[kept.rows.length - 1]!;
  const below = pool[kept.rows.length];
  if (below && last.rank === below.rank && last.row.lastActive === below.row.lastActive) return null;
  return pool.slice(0, kept.rows.length).map((x) => x.row);
}

/// Per-account `chat_find` state: incremental derivation log, bounded search result cache, and walk/settle helpers
/// (1:1 with `pion/client-core/packages/sync/src/cc_chat_find.pion`).
export class ChatFindState {
  #gen = 0;
  // Only an inline derivation has a known database and key here. A maintenance batch invalidates it.
  #inline: { sql: Sql; key: string } | null = null;
  #log: ChatFindChange[] = [];
  /// Bounded by `CHAT_FIND_KEPT_MOST`, the oldest first asked let go of first: a `Map` keeps its keys in the order first
  /// set, and setting one again leaves it where it was.
  readonly #kept = new Map<string, ChatFindKept>();
  #filled = false;
  owed = false;

  reset(): void {
    this.#filled = false;
    this.#gen = 0;
    this.#inline = null;
    this.#log = [];
    this.#kept.clear();
    this.owed = false;
  }

  #note(station: string, id: string, made: ChatFindMade | null): void {
    this.#gen++;
    if (this.#log.length >= CHAT_FIND_LOG) {
      this.#log = this.#log.slice(CHAT_FIND_LOG >> 1);
    }
    this.#log.push({ gen: this.#gen, station, id, made });
  }

  #moved(gen: number, rows: readonly ChatFound[], takes: (m: ChatFindMade) => boolean): boolean {
    if (gen === this.#gen) return false;
    if (this.#log.length === 0 || this.#log[0]!.gen > gen + 1) return true;
    const held = new Set<string>();
    for (const r of rows) held.add(`${r.station}\u0001${r.id}`);
    for (const c of this.#log) {
      if (c.gen <= gen) continue;
      if (held.has(`${c.station}\u0001${c.id}`)) return true;
      if (c.made !== null && takes(c.made)) return true;
    }
    return false;
  }

  #standing(asked: string, takes: (m: ChatFindMade) => boolean, sql?: Sql): ChatFindKept | null {
    const k = this.#kept.get(asked);
    if (k === undefined || (k.rankedSource && k.rankedSource !== sql)) return null;
    if (this.#moved(k.gen, k.rows, takes)) return null;
    k.gen = this.#gen;
    return k;
  }

  #keep(asked: string, gen: number, rows: ChatFound[], hits: ChatFindHit[], split: number, rankedSource?: Sql): void {
    if (!this.#kept.has(asked)) {
      while (this.#kept.size >= CHAT_FIND_KEPT_MOST) {
        const oldest = this.#kept.keys().next().value;
        if (oldest === undefined) break;
        this.#kept.delete(oldest);
      }
    }
    this.#kept.set(asked, { gen, rows, hits, split, rankedSource });
  }

  filling(sql: Sql): boolean {
    if (this.#filled) return false;
    const f = chatFindFillAt(sql) !== null;
    if (!f) this.#filled = true;
    return f;
  }

  hasLeft(sql: Sql, key: string): boolean {
    return this.filling(sql) || !chatFindAllMade(sql, key);
  }

  /// Derive at most `most` unmade rows in the caller's transaction; returns `{ made, gone, more }` (caller calls
  /// `noted` after commit).
  makePart(sql: Sql, key: string, most: number, maker: ChatFindMaker): { made: ChatFindMade[]; gone: [string, string][]; more: boolean } {
    const records = chatFindUnmade(sql, key, most);
    const made: ChatFindMade[] = [];
    const gone: [string, string][] = [];
    const prev = new Map<string, ChatFindPrev>();
    for (const r of records) {
      prev.set(`${r.station}\u0001${r.id}`, r.prev);
      if (r.json === null) gone.push([r.station, r.id]);
      else made.push(maker(r));
    }
    if (records.length > 0) chatFindPutPart(sql, key, made, gone, prev);
    return { made, gone, more: records.length >= most };
  }

  noted(made: readonly ChatFindMade[], gone: readonly (readonly [string, string])[]): void {
    this.#inline = null;
    for (const m of made) this.#note(m.station, m.id, m);
    for (const [st, id] of gone) this.#note(st, id, null);
  }

  /// Settle up to `CHAT_FIND_INLINE` dirty rows inline before a search; returns `true` if rows are still left
  /// (caller should schedule `chat.find` maintenance and mark `reading: true`).
  settle(sql: Sql, key: string, readOnly: boolean, maker: ChatFindMaker, inTx: (fn: () => void) => void): boolean {
    if (readOnly) return false;
    if (!this.hasLeft(sql, key)) return false;
    if (!this.filling(sql)) {
      let made: ChatFindMade[] = [];
      let gone: [string, string][] = [];
      inTx(() => {
        const res = this.makePart(sql, key, CHAT_FIND_INLINE, maker);
        made = res.made;
        gone = res.gone;
      });
      this.noted(made, gone);
      if (made.length === 1 && gone.length === 0) this.#inline = { sql, key };
    }
    const left = this.hasLeft(sql, key);
    if (left) this.owed = true;
    return left;
  }

  /// Ranked word search over `chat_find` (`chatSearch`, `search`, `shareIn`), bounded by `limit`.
  ranked(
    sql: Sql,
    key: string,
    briefs: readonly { address: string; name: string }[],
    words: readonly string[],
    exclude: string,
    limit: number,
    picker: boolean,
    opened: readonly (readonly [string, string])[],
    extraLeaveOut = 0,
    cached?: (station: string, id: string) => unknown,
    parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
    settled = false,
  ): ChatFindHit[] {
    if (limit <= 0 || briefs.length === 0) return [];
    const stations: string[] = [];
    const names: [string, string][] = [];
    const nameOf = new Map<string, string>();
    for (const b of briefs) {
      const folded = b.name.toLowerCase();
      stations.push(b.address);
      names.push([b.address, folded]);
      nameOf.set(b.address, folded);
    }
    // Keep words, station names and opened pairs distinct even with empty strings or embedded separators.
    const asked = JSON.stringify(["ranked", key, exclude, limit, picker, extraLeaveOut, words, names, opened]);
    const leaveOut = CHAT_FIND_PENDING | (picker ? CHAT_FIND_LED : 0) | extraLeaveOut;
    const rankOf = (row: ChatFound) => {
      const name = nameOf.get(row.station);
      if (name === undefined || (row.flags & leaveOut) !== 0 || foundExcluded(row.id, row.session, row.agents, exclude)) return 0;
      return foundRank(row.title, row.rest, name, words);
    };
    // #moved checks the changed row's eligibility only if it wasn't in the old answer.
    let matched = 0;
    const standing = this.#standing(asked, (row) => {
      matched = rankOf(row);
      return matched > 0;
    }, sql);
    if (standing !== null) return standing.hits;
    const gen = this.#gen;
    const source = settled && this.#filled && !this.owed && opened.length === 0 &&
      words.length > 0 && nameOf.size === stations.length ? sql : undefined;
    const kept = this.#kept.get(asked);
    if (
      source && kept?.rankedSource === source && kept.gen + 1 === gen && kept.rows.length === limit && kept.hits.length === limit &&
      this.#inline?.sql === source && this.#inline.key === key
    ) {
      const change = this.#log[this.#log.length - 1];
      const rows = change?.gen === gen ? updatedRanked(kept, change, matched, rankOf) : null;
      if (rows) {
        const hits = this.#hitsInOrder(sql, rows, cached, parseRaw);
        if (hits.length === limit && this.#gen === gen && this.#kept.get(asked) === kept) {
          this.#keep(asked, gen, rows, hits, hits.length, source);
          return hits;
        }
      }
    }
    if (!chatFindHasAny(sql, stations)) return [];
    const places = openedPlaces(opened);
    const maxOpen = opened.length;
    const pool: Ranked[] = [];
    const seen = new Set<string>();
    const add = (f: ChatFound) => {
      const k = `${f.station}\u0001${f.id}`;
      if (seen.has(k)) return;
      const rank = rankOf(f);
      if (rank > 0) {
        seen.add(k);
        pool.push({ rank, open: foundOpenedRank(places, maxOpen, f), row: f });
      }
    };
    if (opened.length > 0) {
      for (const f of chatFindOpened(sql, key, opened)) add(f);
    }
    const most = limit + pool.length;
    const titled = chatFindWalk(sql, "titled", key, stations, words, exclude, leaveOut, most, names);
    for (const f of titled) add(f);
    if (words.length > 0 && titled.length < most) {
      for (const f of chatFindWalk(sql, "rest", key, stations, words, exclude, leaveOut, most, names)) add(f);
    }
    pool.sort(cmpRanked);
    const rows = pool.slice(0, limit).map((x) => x.row);
    const hits = this.#hitsInOrder(sql, rows, cached, parseRaw);
    const reusable = source && rows.length === limit && hits.length === limit && rows.every(orderedOwner);
    this.#keep(asked, gen, rows, hits, hits.length, reusable ? source : undefined);
    return hits;
  }

  /// Bounded title-only search of another workspace's stations (`#outsideFound`).
  outside(
    sql: Sql,
    key: string,
    briefs: readonly { address: string; name: string }[],
    words: readonly string[],
    limit: number,
    wsScope: string,
    opened: readonly (readonly [string, string])[],
    cached?: (station: string, id: string) => unknown,
    parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
  ): { shared: ChatFindHit[]; rest: ChatFindHit[] } {
    if (words.length === 0 || limit <= 0 || briefs.length === 0) return { shared: [], rest: [] };
    const stations = briefs.map((b) => b.address);
    const stationSet = new Set(stations);
    const parts: string[] = ["outside", key, wsScope, String(limit), ...words, "", ...stations, ""];
    for (const [st, k] of opened) parts.push(st, k);
    const asked = parts.join("\u0002");
    const leaveOut = CHAT_FIND_PENDING | CHAT_FIND_LED | CHAT_FIND_UNTITLED;
    const takes = (m: ChatFindMade) =>
      stationSet.has(m.station) && (m.flags & leaveOut) === 0 && foundRank(m.title, m.rest, "", words) === 2;
    const standing = this.#standing(asked, takes);
    if (standing !== null) {
      return { shared: standing.hits.slice(0, standing.split), rest: standing.hits.slice(standing.split) };
    }
    if (!chatFindHasAny(sql, stations)) return { shared: [], rest: [] };
    const places = openedPlaces(opened);
    const maxOpen = opened.length;
    const gen = this.#gen;
    const openedRows = opened.length > 0 ? chatFindOpened(sql, key, opened) : [];
    const buildPool = (isShared: boolean, walked: readonly ChatFound[]) => {
      const pool: { rank: number; open: number; row: ChatFound }[] = [];
      const seen = new Set<string>();
      const add = (f: ChatFound) => {
        const k = `${f.station}\u0001${f.id}`;
        if (seen.has(k) || !stationSet.has(f.station) || (f.flags & leaveOut) !== 0) return;
        if (f.shared.includes(`\n${wsScope}\n`) !== isShared) return;
        if (foundRank(f.title, f.rest, "", words) === 2) {
          seen.add(k);
          pool.push({ rank: 2, open: foundOpenedRank(places, maxOpen, f), row: f });
        }
      };
      for (const f of openedRows) add(f);
      for (const f of walked) add(f);
      pool.sort(cmpRanked);
      return pool.slice(0, limit).map((x) => x.row);
    };
    const sharedOpenCount = buildPool(true, []).length;
    const restOpenCount = buildPool(false, []).length;
    const sharedWalked = chatFindWalk(sql, "titledShared", key, stations, words, "", leaveOut, limit + sharedOpenCount, [], wsScope);
    const restWalked = chatFindWalk(sql, "titledUnshared", key, stations, words, "", leaveOut, limit + restOpenCount, [], wsScope);
    const sharedRows = buildPool(true, sharedWalked);
    const restRows = buildPool(false, restWalked);
    const rows = [...sharedRows, ...restRows];
    const hits = this.#hitsInOrder(sql, rows, cached, parseRaw);
    const sharedKeys = new Set(sharedRows.map((r) => `${r.station}\u0001${r.id}`));
    let split = 0;
    for (const h of hits) {
      if (sharedKeys.has(`${h.station}\u0001${h.id}`)) split++;
    }
    this.#keep(asked, gen, rows, hits, split);
    return { shared: hits.slice(0, split), rest: hits.slice(split) };
  }

  /// Most recent `limit` chats for `stations` leaving out `leaveOut` flags (empty-query `chatSearch` / `search` / `shareIn`).
  recent(
    sql: Sql,
    key: string,
    stations: readonly string[],
    exclude: string,
    leaveOut: number,
    limit: number,
    opened: readonly (readonly [string, string])[] = [],
    cached?: (station: string, id: string) => unknown,
    parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
  ): ChatFindHit[] {
    if (limit <= 0 || stations.length === 0) return [];
    const stationSet = new Set(stations);
    const parts: string[] = ["recent", key, exclude, String(leaveOut), String(limit), ...stations, ""];
    for (const [st, k] of opened) parts.push(st, k);
    const asked = parts.join("\u0002");
    const takes = (m: ChatFindMade) =>
      stationSet.has(m.station) && (m.flags & leaveOut) === 0 && !foundExcluded(m.id, m.session, m.agents, exclude);
    const standing = this.#standing(asked, takes);
    if (standing !== null) return standing.hits;
    if (!chatFindHasAny(sql, stations)) return [];
    const places = openedPlaces(opened);
    const maxOpen = opened.length;
    const pool: { rank: number; open: number; row: ChatFound }[] = [];
    const seen = new Set<string>();
    const add = (f: ChatFound) => {
      const k = `${f.station}\u0001${f.id}`;
      if (seen.has(k) || !stationSet.has(f.station) || (f.flags & leaveOut) !== 0 || foundExcluded(f.id, f.session, f.agents, exclude)) return;
      seen.add(k);
      pool.push({ rank: 1, open: foundOpenedRank(places, maxOpen, f), row: f });
    };
    const gen = this.#gen;
    if (opened.length > 0) {
      for (const f of chatFindOpened(sql, key, opened)) add(f);
    }
    const most = limit + pool.length;
    for (const f of chatFindWalk(sql, "titled", key, stations, [], exclude, leaveOut, most)) add(f);
    pool.sort(cmpRanked);
    const rows = pool.slice(0, limit).map((x) => x.row);
    const hits = this.#hitsInOrder(sql, rows, cached, parseRaw);
    this.#keep(asked, gen, rows, hits, hits.length);
    return hits;
  }

  #hitsInOrder(
    sql: Sql,
    rows: readonly ChatFound[],
    cached?: (station: string, id: string) => unknown,
    parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
  ): ChatFindHit[] {
    if (rows.length === 0) return [];
    const byKey = new Map<string, ChatFindHit>();
    const missing: [string, string][] = [];
    for (const r of rows) {
      const k = `${r.station}\u0001${r.id}`;
      if (byKey.has(k)) continue;
      const raw = cached?.(r.station, r.id);
      if (raw !== undefined) {
        byKey.set(k, { station: r.station, id: r.id, thread: r.thread, lastActive: r.lastActive, json: "", unread: false, raw });
      } else {
        missing.push([r.station, r.id]);
      }
    }
    if (missing.length > 0) {
      for (const r of chatFindRecords(sql, missing)) {
        const raw = parseRaw?.(r.station, r.id, r.json, r.unread);
        byKey.set(`${r.station}\u0001${r.id}`, raw !== undefined ? { ...r, raw } : r);
      }
    }
    const out: ChatFindHit[] = [];
    for (const r of rows) {
      const hit = byKey.get(`${r.station}\u0001${r.id}`);
      if (hit !== undefined) out.push(hit);
    }
    return out;
  }
}

type FallbackItem = { rank: number; open: number; row: ChatFound; hit: ChatFindHit };

/// Rows of `chat` a fallback reads a statement at a time: a page walks `chat_recent`'s order, so a walk that has what
/// it answers stops after its first page whatever the stations hold.
export const CHAT_FALLBACK_PAGE = 64;

const FALLBACK_COLUMNS = "c.station, c.id, c.thread, c.last_active, c.json, c.unread, c.ord";

function fallbackItem(r: readonly unknown[], maker: ChatFindMaker): { found: ChatFound; hit: ChatFindHit } {
  const station = String(r[0] ?? "");
  const id = String(r[1] ?? "");
  const thread = r[2] === null || r[2] === undefined ? null : Number(r[2]);
  const lastActive = Number(r[3] ?? 0);
  const json = typeof r[4] === "string" ? r[4] : "";
  const unread = Number(r[5] ?? 0) !== 0;
  const made = maker({ station, id, thread, lastActive, json, prev: { cid: 0, gramMade: false, title: "", rest: "" } });
  return { found: made, hit: { station, id, thread, lastActive, json, unread } };
}

/// The rows of `chat` of the chats `opened` names (`[station, key]`, matching id, session, or agent key), by their
/// keys: what `chatFindOpened` finds of `chat_find`, read where that table is not to be read. The keys found come
/// first (`k`), each row then read by `chat`'s primary key.
function chatFallbackOpened(
  sql: Sql,
  stations: readonly string[],
  opened: readonly (readonly [string, string])[],
  maker: ChatFindMaker,
): { found: ChatFound; hit: ChatFindHit }[] {
  const theirs = opened.filter(([st]) => stations.includes(st));
  if (theirs.length === 0) return [];
  const rows = sql.all(
    `SELECT ${FALLBACK_COLUMNS} FROM (` +
      "SELECT json_extract(o.value, '$[0]') AS station, json_extract(o.value, '$[1]') AS id FROM json_each(?1) AS o " +
      "UNION SELECT s.station, s.id FROM json_each(?1) AS o CROSS JOIN chat AS s ON s.station = json_extract(o.value, '$[0]') AND s.session = json_extract(o.value, '$[1]') AND s.archived = 0 " +
      "UNION SELECT a.station, a.id FROM json_each(?1) AS o CROSS JOIN chat_agent AS a ON a.station = json_extract(o.value, '$[0]') AND a.session = json_extract(o.value, '$[1]') AND a.archived = 0" +
      ") AS k CROSS JOIN chat AS c ON c.station = k.station AND c.archived = 0 AND c.id = k.id",
    [JSON.stringify(theirs)],
  );
  return rows.map((r) => fallbackItem(r, maker));
}

/// One part of a walk of `chat_recent`: what follows the row last read (`after`, its columns as `FALLBACK_COLUMNS`
/// then `pinned_at`) at one level of its order, as a condition and its parameters.
type FallbackStep = { readonly cond: string; readonly order: string; readonly params: (after: readonly SqlValue[]) => SqlValue[] };

const TIE_ORDER = "c.station, c.ord, c.id";
const ACTIVE_ORDER = `c.last_active DESC, ${TIE_ORDER}`;
const PINNED_ORDER = `c.pinned_at DESC, ${ACTIVE_ORDER}`;

/// The pinned, after a row: of its `pinned_at` and `last_active` the rest of the tie, then of its `pinned_at` the
/// less active, then the pinned before.
const PINNED_STEPS: readonly FallbackStep[] = [
  { cond: "c.pinned_at = ?2 AND c.last_active = ?3 AND (c.station, c.ord, c.id) > (?4, ?5, ?6)", order: TIE_ORDER, params: (a) => [a[7]!, a[3]!, a[0]!, a[6]!, a[1]!] },
  { cond: "c.pinned_at = ?2 AND c.last_active < ?3", order: ACTIVE_ORDER, params: (a) => [a[7]!, a[3]!] },
  { cond: "c.pinned_at < ?2", order: PINNED_ORDER, params: (a) => [a[7]!] },
];
/// The rest, after a row: of its `last_active` the rest of the tie, then the less active.
const ACTIVE_STEPS: readonly FallbackStep[] = [
  { cond: "c.pinned_at IS NULL AND c.last_active = ?2 AND (c.station, c.ord, c.id) > (?3, ?4, ?5)", order: TIE_ORDER, params: (a) => [a[3]!, a[0]!, a[6]!, a[1]!] },
  { cond: "c.pinned_at IS NULL AND c.last_active < ?2", order: ACTIVE_ORDER, params: (a) => [a[3]!] },
];

/// Walks the unarchived chats of `stations` in `chat_recent`'s order a page (`CHAT_FALLBACK_PAGE`) at a time, each
/// page sought in the index from the row the last ended at, a level of the order after another (`PINNED_STEPS`,
/// `ACTIVE_STEPS`), so that no row is read twice however many share a time: the pinned first (all of them: as few as
/// people pin), then the rest by `last_active DESC`. After each full page of the rest, `enough(below)` is asked,
/// `below` the `last_active` no row still to come is above; the walk stops when it answers true.
function walkChatFallback(
  sql: Sql,
  stations: readonly string[],
  maker: ChatFindMaker,
  visit: (found: ChatFound, hit: ChatFindHit) => void,
  enough: (below: number) => boolean,
): void {
  const inOrder = `\u0001${stations.join("\u0001")}\u0001`;
  const where = "c.archived = 0 AND instr(?1, char(1) || c.station || char(1)) > 0";
  const select = `SELECT ${FALLBACK_COLUMNS}, c.pinned_at FROM chat AS c WHERE ${where}`;
  const segments: readonly [first: string, order: string, steps: readonly FallbackStep[], asks: boolean][] = [
    ["c.pinned_at IS NOT NULL", PINNED_ORDER, PINNED_STEPS, false],
    ["c.pinned_at IS NULL", ACTIVE_ORDER, ACTIVE_STEPS, true],
  ];
  for (const [first, firstOrder, steps, asks] of segments) {
    let after: readonly SqlValue[] | null = null;
    for (;;) {
      let page: SqlValue[][] = [];
      if (after === null) {
        page = sql.all(`${select} AND ${first} ORDER BY ${firstOrder} LIMIT ${CHAT_FALLBACK_PAGE}`, [inOrder]) as SqlValue[][];
      } else {
        for (const step of steps) {
          const left = CHAT_FALLBACK_PAGE - page.length;
          const rows = sql.all(`${select} AND ${step.cond} ORDER BY ${step.order} LIMIT ${left}`, [inOrder, ...step.params(after)]);
          for (const r of rows) page.push(r as SqlValue[]);
          if (page.length === CHAT_FALLBACK_PAGE) break;
        }
      }
      for (const r of page) {
        const { found, hit } = fallbackItem(r, maker);
        visit(found, hit);
      }
      if (page.length < CHAT_FALLBACK_PAGE) break;
      after = page[page.length - 1]!;
      if (asks && enough(Number(after[3] ?? 0))) return;
    }
  }
}

/// A fallback's best-first pool, holding at most twice `most` before it trims to `most`; `full` says whether the
/// `most` it keeps are what it answers, no row still to come (of `rank` at most `rankMost`, not opened, active at most
/// `below`) going before any of them.
class FallbackPool {
  readonly #items: FallbackItem[] = [];
  readonly #most: number;
  readonly #maxOpen: number;
  constructor(most: number, maxOpen: number) {
    this.#most = most;
    this.#maxOpen = maxOpen;
  }
  add(item: FallbackItem): void {
    this.#items.push(item);
    if (this.#items.length >= this.#most * 2) this.#trim();
  }
  #trim(): void {
    this.#items.sort(cmpRanked);
    if (this.#items.length > this.#most) this.#items.length = this.#most;
  }
  full(rankMost: number, below: number): boolean {
    this.#trim();
    if (this.#items.length < this.#most) return false;
    // A row still to come at its best: of `rankMost`, not opened, active `below`, first in a tie (station "").
    const ghost = { rank: rankMost, open: this.#maxOpen, row: { lastActive: below, station: "", id: "" } as ChatFound };
    return cmpRanked(this.#items[this.#most - 1]!, ghost) < 0;
  }
  taken(): FallbackItem[] {
    this.#trim();
    return this.#items;
  }
}

/// The opened rows, each given to `take`, and the walk after them, each row of it given to `take` but those opened
/// (the walk meets each row once: the opened are the only rows it can meet twice). What is held is the pool's and
/// the opened keys alone.
function fallbackWalk(
  sql: Sql,
  stations: readonly string[],
  opened: readonly (readonly [string, string])[],
  maker: ChatFindMaker,
  take: (found: ChatFound, hit: ChatFindHit) => void,
  enough: (below: number) => boolean,
): void {
  const openedSeen = new Set<string>();
  for (const { found, hit } of chatFallbackOpened(sql, stations, opened, maker)) {
    openedSeen.add(`${found.station}\u0001${found.id}`);
    take(found, hit);
  }
  walkChatFallback(
    sql,
    stations,
    maker,
    (found, hit) => {
      if (openedSeen.size === 0 || !openedSeen.has(`${found.station}\u0001${found.id}`)) take(found, hit);
    },
    enough,
  );
}

function hydrateFallbackHits(
  items: readonly { hit: ChatFindHit }[],
  cached?: (station: string, id: string) => unknown,
  parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
): ChatFindHit[] {
  return items.map(({ hit }) => {
    const raw = cached?.(hit.station, hit.id) ?? parseRaw?.(hit.station, hit.id, hit.json, hit.unread);
    return raw !== undefined ? { ...hit, raw } : hit;
  });
}

/// Direct `chat` fallback for `ranked` when `chat_find` is unavailable (read-only DB or disk-full migration rollback):
/// the opened by their keys, then `chat_recent`'s walk, stopping once `limit` titled rows no later row can pass.
export function chatFindRankedFallback(
  sql: Sql,
  maker: ChatFindMaker,
  briefs: readonly { address: string; name: string }[],
  words: readonly string[],
  exclude: string,
  limit: number,
  picker: boolean,
  opened: readonly (readonly [string, string])[],
  extraLeaveOut = 0,
  cached?: (station: string, id: string) => unknown,
  parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
): ChatFindHit[] {
  if (limit <= 0 || briefs.length === 0) return [];
  const stations: string[] = [];
  const nameOf = new Map<string, string>();
  for (const b of briefs) {
    stations.push(b.address);
    nameOf.set(b.address, b.name.toLowerCase());
  }
  const leaveOut = CHAT_FIND_PENDING | (picker ? CHAT_FIND_LED : 0) | extraLeaveOut;
  const places = openedPlaces(opened);
  const maxOpen = opened.length;
  const pool = new FallbackPool(limit, maxOpen);
  const take = (f: ChatFound, hit: ChatFindHit) => {
    if ((f.flags & leaveOut) !== 0 || foundExcluded(f.id, f.session, f.agents, exclude)) return;
    const rank = foundRank(f.title, f.rest, nameOf.get(f.station) ?? "", words);
    if (rank > 0) pool.add({ rank, open: foundOpenedRank(places, maxOpen, f), row: f, hit });
  };
  fallbackWalk(sql, stations, opened, maker, take, (below) => pool.full(words.length === 0 ? 1 : 2, below));
  return hydrateFallbackHits(pool.taken(), cached, parseRaw);
}

/// Direct `chat` fallback for `outside` when `chat_find` is unavailable: as `ranked`'s, stopping once both the shared
/// and the rest hold `limit` no later row can pass.
export function chatFindOutsideFallback(
  sql: Sql,
  maker: ChatFindMaker,
  briefs: readonly { address: string; name: string }[],
  words: readonly string[],
  limit: number,
  wsScope: string,
  opened: readonly (readonly [string, string])[],
  cached?: (station: string, id: string) => unknown,
  parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
): { shared: ChatFindHit[]; rest: ChatFindHit[] } {
  if (words.length === 0 || limit <= 0 || briefs.length === 0) return { shared: [], rest: [] };
  const stations = briefs.map((b) => b.address);
  const leaveOut = CHAT_FIND_PENDING | CHAT_FIND_LED | CHAT_FIND_UNTITLED;
  const places = openedPlaces(opened);
  const maxOpen = opened.length;
  const sharedPool = new FallbackPool(limit, maxOpen);
  const restPool = new FallbackPool(limit, maxOpen);
  const take = (f: ChatFound, hit: ChatFindHit) => {
    if ((f.flags & leaveOut) !== 0) return;
    if (foundRank(f.title, f.rest, "", words) !== 2) return;
    const item = { rank: 2, open: foundOpenedRank(places, maxOpen, f), row: f, hit };
    if (f.shared.includes(`\n${wsScope}\n`)) sharedPool.add(item);
    else restPool.add(item);
  };
  fallbackWalk(sql, stations, opened, maker, take, (below) => sharedPool.full(2, below) && restPool.full(2, below));
  return {
    shared: hydrateFallbackHits(sharedPool.taken(), cached, parseRaw),
    rest: hydrateFallbackHits(restPool.taken(), cached, parseRaw),
  };
}

/// Direct `chat` fallback for `recent` when `chat_find` is unavailable: stops once it holds `limit` no later row can pass.
export function chatFindRecentFallback(
  sql: Sql,
  maker: ChatFindMaker,
  stations: readonly string[],
  exclude: string,
  leaveOut: number,
  limit: number,
  opened: readonly (readonly [string, string])[] = [],
  cached?: (station: string, id: string) => unknown,
  parseRaw?: (station: string, id: string, json: string, unread: boolean) => unknown,
): ChatFindHit[] {
  if (limit <= 0 || stations.length === 0) return [];
  const places = openedPlaces(opened);
  const maxOpen = opened.length;
  const pool = new FallbackPool(limit, maxOpen);
  const take = (f: ChatFound, hit: ChatFindHit) => {
    if ((f.flags & leaveOut) !== 0 || foundExcluded(f.id, f.session, f.agents, exclude)) return;
    pool.add({ rank: 1, open: foundOpenedRank(places, maxOpen, f), row: f, hit });
  };
  fallbackWalk(sql, stations, opened, maker, take, (below) => pool.full(1, below));
  return hydrateFallbackHits(pool.taken(), cached, parseRaw);
}
