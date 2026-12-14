import { ENTRY_THING_PRED, ENTRY_THING_ROWS } from "./entry-things.ts";
// Thread entries, letters, session transcripts, log caches/spans/revisions, room eviction, and message search (account.ts).
import type { SqlValue } from "../host.ts";
import { publicEntry, splitEntry } from "../inline-previews.ts";
import { lowerBound, upperBound } from "../ordered.ts";
import { equal, get, isObject } from "../util.ts";
import { work } from "../work.ts";
import { Cache, type DbEnv, type J, K, type LogTable, frozen, like, logColumns, logId, parse } from "./collection.ts";
import { LogIndex, LogIndices } from "./log-index.ts";
import { type SchemaSnapshot, asBuilt, ensureKept, ensureSaidOnOpen } from "./schema.ts";
import type { SlackSaidStore } from "./slack-said.ts";

/// One count and two endpoint seeks in the same snapshot (Pion store's entry_coverage).
export const ENTRY_COVERAGE = "SELECT count(*), (SELECT min(n) FROM entry WHERE station = ?1 AND thread = ?2), (SELECT max(n) FROM entry WHERE station = ?1 AND thread = ?2) FROM entry WHERE station = ?1 AND thread = ?2 HAVING count(*) > 0";

/// How many items of a log a read takes from SQLite one by one, beside those parsed already; more, it reads the range.
const LOG_READ_ALONE = 16;
/// How many entries a statement reads by their numbers at once (`peopleEntries`): a few hundred parameters, well within
/// what any SQLite of the hosts binds.
const PEOPLE_READ_AT_ONCE = 400;
/// How many searches' messages found are kept (`findSaid`).
const SAID_FOUND_KEPT = 4;
/// What a search's messages found were, as of which change of the entries (`#saidRev`).
type SaidKept = { rev: number; found: { station: string; thread: number; seq: number; at: number | null; text: string }[] };
/// A search's messages found are kept by: its stations in any order (as its rows are), its words and how many.
const saidKey = (stations: string[], terms: string[], limit: number) => JSON.stringify([[...stations].sort(), terms, limit]);

// Search also renders the author. Keep the scan only when everything outside
// the attachments is identical, including fields added by a newer station.
function filesOnly(was: SqlValue, value: unknown, thread: number, n: number): boolean {
  if (!isObject(value) || value.thread !== thread || value.n !== n ||
      typeof value.author !== "string" || typeof value.authorKind !== "string" ||
      typeof value.at !== "number" || (value.text !== null && typeof value.text !== "string")) return false;
  if (value.kind !== "message" && !(value.kind === "edit" && typeof value.target === "number" &&
      Number.isSafeInteger(value.target) && value.target > 0 && value.target < n)) return false;
  const before = parse(was);
  if (!isObject(before)) return false;
  const { attachments: oldFiles, ...oldRow } = before;
  const { attachments: files, ...row } = value;
  return (oldFiles === undefined || Array.isArray(oldFiles)) && (files === undefined || Array.isArray(files)) &&
    (oldFiles !== undefined || files !== undefined) && equal(oldRow, row);
}

/// How many changes of a log are kept said (`logPutSince`), and of how many logs.
const LOG_PUTS_KEPT = 64;
const LOG_PUTS_LOGS = 512;
/// Bounded descending probe window for `logUnbrokenLowStep` (at most 1 window per turn).
const UNBROKEN_PROBE_WINDOW = 512;
const UNBROKEN_CACHE_LIMIT = 256;

type UnbrokenState =
  | { kind: "empty" }
  | { kind: "resolved"; lo: number; hi: number; low: number }
  | { kind: "probing"; lo: number; hi: number; cursor: number };

/// Lightweight per-message metadata for a chat's outline (`peopleOutline`): read solely from covering `entry_person`
/// without touching `entry.json`, edits, or JSON.parse.
export type PersonMeta = { seq: number; at: number | null; author: string };

/// A fixed end in the private append-only candidate buffer. No link to
/// previous snapshots. A replacement (including an edit) starts a new buffer.
export class ThingsSnapshot {
  readonly #rows: [number, J][];
  readonly size: number;
  #items?: Map<number, J>;

  constructor(rows: [number, J][]) {
    this.#rows = rows;
    this.size = rows.length;
    Object.freeze(this);
  }

  readonly read = () => this;

  after(older?: ThingsSnapshot): J[] | null {
    if (older && (older.#rows !== this.#rows || older.size > this.size)) return null;
    const added: J[] = [];
    for (let i = older?.size ?? 0; i < this.size; i++) added.push(this.#rows[i]![1]);
    return added;
  }

  items(): Map<number, J> {
    return this.#items ??= new Map(this.#rows.slice(0, this.size));
  }
}

export class LogsStore {
  /// Only after ensureLogBytes has made the table and its triggers. Otherwise the file reader has the attachment.
  entryPreviews = false;
  readonly #env: DbEnv;
  readonly #slack: SlackSaidStore;
  /// Whether what was said can be found (`said` is there; it could not be made without room).
  #said = false;
  /// Whether `entry_person` exists (either legacy or current covering); false only while a missing index is deferred.
  #hasEntryPerson = true;
  /// SQLite `PRAGMA page_size` (immutable for an opened database) and last measured `used()` bytes, cleared on write/commit/vacuum.
  #pageSize: number | null = null;
  #used: number | null = null;
  /// The logs let go for room (`log_use`), by K(kind, station, id).
  readonly #evicted = new Set<string>();
  readonly #logCache = new Cache(8192);
  readonly #logIndices = new LogIndices();
  /// Each log's span (`logSpan`) as read, kept as items are put in it (putLog), let go as anything else changes it:
  /// a long chat's count was read from SQLite again on every view of it (four times to open one, 2026-11-08).
  readonly #logSpans = new Map<string, { min: number; max: number; count: number } | null>();
  /// An active cursor survives eviction from the 256-slot LRU of completed probes.
  readonly #probing = new Map<string, UnbrokenState>();
  readonly #unbrokenLow = new Map<string, UnbrokenState>();
  #hasEntryThings = false;
  #entryThingsReady = false;
  #entryGeneration: number | undefined;
  /// Each chat's things last read (`logThings`), up to which entry, let go of as its log changes (as `#logSpans`).
  readonly #thingsRead = new Map<string, { to: number; rev: number; rows: [number, J][]; snapshot: ThingsSnapshot; ordered: boolean }>();
  /// Net rows added to each log this run (`putLog` added minus cut), avoiding O(N) `logSpan` count checks.
  readonly #logGrown = new Map<string, number>();
  /// What was put in each log lately (`logPutSince`), so what is made of a long log reads again only what changed: by
  /// the log, each change's number (`#logRev`, one count for every log) and the numbers it put (null: another change,
  /// a cut or a delete). Of the changes before `from` (a log's, else `#logPutsFrom`) nothing is known.
  #logRev = 1;
  /// Appends leave earlier pages valid. An in-place change supersedes reads already in flight.
  readonly #rewrites = new Map<string, number>();
  rewriteOf(table: string, station: string, id: string): number {
    return this.#rewrites.get(K(table, station, id)) ?? 0;
  }
  #logPutsFrom = 0;
  /// What `findSaid` found last and for what, kept while no searchable fields changed (`#saidRev`): a search is made
  /// again as each station answers and as the sidebar's rows change, and each scan reads the whole of `said`.
  #saidRev = 0;
  /// (a few: each search shown, and the one typed before, keeps its own)
  readonly #saidFound = new Map<string, SaidKept>();
  readonly #logPuts = new Map<string, { from: number; puts: { rev: number; put: number[] | null }[] }>();

  constructor(env: DbEnv, slack: SlackSaidStore) {
    this.#env = env;
    this.#slack = slack;
    this.#entryGeneration = env.sql.entryGeneration;
  }

  // Core writes advance the generation together with their incremental cache updates.
  // An unaccounted write has no such proof, even if it left the maximum unchanged.
  #checkEntries(): void {
    const gen = this.#env.sql.entryGeneration;
    if (gen === this.#entryGeneration) return;
    this.#entryGeneration = gen;
    this.logPutsForgotten();
    this.#thingsRead.clear();
    this.#logSpans.clear();
    this.#logIndices.clear();
    this.#logCache.clear();
    for (const map of [this.#unbrokenLow, this.#probing]) {
      for (const k of map.keys()) if (k.startsWith("entry\u0001")) map.delete(k);
    }
  }

  openSaid(readOnly: boolean, snapshot?: SchemaSnapshot): string[] {
    const sql = this.#env.sql;
    this.#hasEntryThings = snapshot ? snapshot.indexes.has("entry_things") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'entry_things'").length > 0;
    if (!readOnly) {
      try {
        const deferred = ensureSaidOnOpen(sql, snapshot);
        this.#said = true;
        this.#hasEntryPerson = !deferred.includes("entry_person") || (snapshot !== undefined && snapshot.indexes.has("entry_person"));
        return deferred;
      } catch {
        // No room to make it: messages are not found by their words this time.
        this.#hasEntryPerson = snapshot ? snapshot.indexes.has("entry_person") : true;
        return [];
      }
    }
    if (snapshot ? snapshot.tables.has("said") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'said'").length > 0) {
      this.#said = true;
    }
    this.#hasEntryPerson = snapshot ? snapshot.indexes.has("entry_person") : true;
    return [];
  }

  /// The migration committed its final page.
  markEntryThingsReady(): void { this.#entryThingsReady = true; }

  markEntryPersonReady(): void {
    this.#hasEntryPerson = true;
  }

  openEvicted(snapshot?: SchemaSnapshot): void {
    const sql = this.#env.sql;
    try {
      ensureKept(sql, snapshot);
      // A chat's messages are no longer let go for room: those an earlier core let go are the sync's to bring again.
      const rows = sql.all("SELECT kind, station, id FROM log_use WHERE evicted = 1");
      let hadEntry = false;
      for (const r of rows) {
        if (r[0] === "entry") hadEntry = true;
        else this.#evicted.add(K(String(r[0]), String(r[1]), String(r[2])));
      }
      if (hadEntry) sql.run("UPDATE log_use SET evicted = 0 WHERE kind = 'entry' AND evicted = 1");
    } catch {
      // No room to make it: nothing is let go this time.
    }
  }

  onRollback(): void {
    this.#used = null;
    this.#saidRev++;
    this.#logCache.clear();
    this.#logIndices.clear();
    this.#logSpans.clear();
    this.#thingsRead.clear();
    this.#unbrokenLow.clear();
    this.#probing.clear();
    this.logPutsForgotten();
  }

  invalidateUsed(): void {
    this.#used = null;
  }

  clearLogCache(): void {
    this.#logCache.clear();
  }

  forgetStation(station: string): void {
    this.#saidRev++;
    for (const key of [...this.#evicted]) if (key.split("\u0001")[1] === station) this.#evicted.delete(key);
    this.logPutsForgotten();
    this.#logCache.clear();
    this.#logIndices.clear();
    this.#logSpans.clear();
    this.#thingsRead.clear();
    this.#unbrokenLow.clear();
    this.#probing.clear();
    for (const key of this.#rewrites.keys()) if (key.split("\u0001")[1] === station) this.#rewrites.delete(key);
    for (const key of [...this.#logGrown.keys()]) if (key.split("\u0001")[1] === station) this.#logGrown.delete(key);
  }

  /// Every log's items let go of at once (`cache.clearAll`, committed): what was held of any of them let go, as
  /// `forgetStation` lets go of a station's (but what was let go for room, `log_use`, which `forgetChat` keeps too); no
  /// log told, its readers told by the core (data.ts `clearAllKept`). `things`: `entry_thing` stands, nothing left for
  /// `entry.things` to fill: read of it from now on.
  clearedAll(things: boolean): void {
    this.#saidRev++;
    this.#saidFound.clear();
    this.logPutsForgotten();
    this.#logCache.clear();
    this.#logIndices.clear();
    this.#logSpans.clear();
    this.#thingsRead.clear();
    this.#unbrokenLow.clear();
    this.#probing.clear();
    this.#rewrites.clear();
    this.#logGrown.clear();
    this.#used = null;
    if (things) this.#entryThingsReady = true;
  }

  /// A log changed: `put` the numbers put in it, null for anything else.
  tellLog(table: string, station: string, id: string, put: number[] | null = null, attachmentsOnly = false): void {
    if (table === "entry" && !attachmentsOnly) {
      this.#saidRev++;
      this.#env.tell({ topic: "$said", station });
    }
    this.#logIndices.delete(K(table, station, id));
    this.#logSpans.delete(K(table, station, id));
    this.#thingsRead.delete(K(table, station, id));
    this.#unbrokenLow.delete(K(table, station, id));
    this.#probing.delete(K(table, station, id));
    this.#env.tellLogChange(K(table, station, id), [table, station, id]);
    if (table === "slack") this.#slack.onSlackTold(station);
    const key = K(table, station, id);
    const was = this.#logPuts.get(key);
    const log = was ?? { from: this.#logPutsFrom, puts: [] };
    log.puts.push({ rev: ++this.#logRev, put });
    if (log.puts.length > LOG_PUTS_KEPT) log.from = log.puts.shift()!.rev;
    this.#logPuts.delete(key);
    this.#logPuts.set(key, log);
    // (the least lately changed logs' let go: of every log's changes up to theirs nothing is known then)
    while (this.#logPuts.size > LOG_PUTS_LOGS) {
      const [oldest, gone] = this.#logPuts.entries().next().value!;
      this.#logPuts.delete(oldest);
      this.#logPutsFrom = Math.max(this.#logPutsFrom, gone.puts[gone.puts.length - 1]?.rev ?? 0);
    }
  }

  /// Nothing known of what was put in any log until now (what is held changed otherwise: rolled back, a station forgotten).
  logPutsForgotten(): void {
    this.#logPuts.clear();
    this.#logPutsFrom = ++this.#logRev;
  }

  /// The numbers put in a log since change `since` (`rev` of an answer before; 0: none), and the change it is at now;
  /// `put` null where that is not known (it changed otherwise, or long ago): all of it is to be read again.
  logPutSince(table: LogTable, station: string, id: string, since: number): { rev: number; put: number[] | null } {
    if (table === "entry") this.#checkEntries();
    const rev = this.#logRev;
    const log = this.#logPuts.get(K(table, station, id));
    if (since <= 0 || since < (log?.from ?? this.#logPutsFrom)) return { rev, put: null };
    const put = new Set<number>();
    for (const p of log?.puts ?? []) {
      if (p.rev <= since) continue;
      if (p.put === null) return { rev, put: null };
      for (const n of p.put) put.add(n);
    }
    return { rev, put: [...put] };
  }

  // ── what was said ──

  /// The messages of these stations whose latest text has every one of `terms` (case aside), newest first.
  /// Terms that require Unicode case folding (non-ASCII cased characters, or ASCII `i`/`k` which can match `İ`/`K`)
  /// are prefiltered inside SQLite (exact ASCII runs + Unicode preimage char checks) and scanned via indexed
  /// per-station row-value cursors over `said_station_at (station, at DESC, seq DESC)` with geometric page growth.
  findSaid(stations: string[], terms: string[], limit: number): { station: string; thread: number; seq: number; at: number | null; text: string }[] {
    if (!this.#said || stations.length === 0 || terms.length === 0 || limit <= 0) return [];
    const key = saidKey(stations, terms, limit);
    const kept = this.#saidFound.get(key);
    if (kept !== undefined && kept.rev === this.#saidRev) return this.#saidUsed(key, kept).found;
    const plan = planSearchTerms(terms);
    let found: { station: string; thread: number; seq: number; at: number | null; text: string }[];
    if (plan.postTerms.length === 0) {
      const baseWhere = [`s.station IN (${stations.map(() => "?").join(", ")})`, ...plan.where];
      found = this.#env.sql
        .all(`SELECT s.station, s.thread, s.seq, s.at, s.text FROM said s WHERE ${baseWhere.join(" AND ")} ORDER BY s.at IS NULL, s.at DESC, s.seq DESC, s.station ASC, s.id ASC LIMIT ?`, [...stations, ...plan.params, limit])
        .map((r) => ({ station: String(r[0]), thread: Number(r[1]), seq: Number(r[2]), at: typeof r[3] === "number" ? r[3] : null, text: String(r[4]) }));
    } else {
      type SaidHit = { station: string; thread: number; seq: number; at: number | null; text: string; id: number };
      type Cursor = {
        station: string;
        phase: "nonNull" | "nonNullTie" | "null" | "nullTie" | "done";
        pageSize: number;
        cursorAt: number | null;
        cursorSeq: number | null;
        tieAt: number | null;
        tieSeq: number;
        tieId: number;
        buf: SaidHit[];
        idx: number;
      };
      const MAX_PAGE = 256;
      const initPage = Math.min(Math.max(limit * 4, 16), MAX_PAGE);
      const uniqueStations = [...new Set(stations)];
      const extraWhere = plan.where.length > 0 ? ` AND ${plan.where.join(" AND ")}` : "";
      const sqlNonNullFirst = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at IS NOT NULL${extraWhere} ORDER BY s.at DESC, s.seq DESC, s.id ASC LIMIT ?`;
      const sqlNonNullNext = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at IS NOT NULL${extraWhere} AND (s.at, s.seq) < (?, ?) ORDER BY s.at DESC, s.seq DESC, s.id ASC LIMIT ?`;
      const sqlNonNullTie = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at = ? AND s.seq = ?${extraWhere} AND s.id > ? ORDER BY s.id ASC LIMIT ?`;
      const sqlNullFirst = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at IS NULL${extraWhere} ORDER BY s.seq DESC, s.id ASC LIMIT ?`;
      const sqlNullNext = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at IS NULL${extraWhere} AND s.seq < ? ORDER BY s.seq DESC, s.id ASC LIMIT ?`;
      const sqlNullTie = `SELECT s.station, s.thread, s.seq, s.at, s.text, s.id FROM said s WHERE s.station = ? AND s.at IS NULL AND s.seq = ?${extraWhere} AND s.id > ? ORDER BY s.id ASC LIMIT ?`;
      const matches = (text: string): boolean => {
        const lower = text.toLowerCase();
        return plan.postTerms.every((w) => lower.includes(w));
      };
      const pushMatches = (buf: SaidHit[], rows: SqlValue[][]) => {
        for (const r of rows) {
          const text = String(r[4]);
          if (matches(text)) {
            buf.push({ station: String(r[0]), thread: Number(r[1]), seq: Number(r[2]), at: typeof r[3] === "number" ? r[3] : null, text, id: Number(r[5]) });
          }
        }
      };
      const refill = (c: Cursor) => {
        c.buf = [];
        c.idx = 0;
        while (c.buf.length === 0 && c.phase !== "done") {
          if (c.phase === "nonNull") {
            const rows: SqlValue[][] = c.cursorAt === null
              ? this.#env.sql.all(sqlNonNullFirst, [c.station, ...plan.params, c.pageSize])
              : this.#env.sql.all(sqlNonNullNext, [c.station, ...plan.params, c.cursorAt, c.cursorSeq!, c.pageSize]);
            pushMatches(c.buf, rows);
            if (rows.length < c.pageSize) {
              c.phase = "null";
              c.cursorAt = null;
              c.cursorSeq = null;
              c.pageSize = initPage;
            } else {
              const tail = rows[rows.length - 1]!;
              c.tieAt = Number(tail[3]);
              c.tieSeq = Number(tail[2]);
              c.tieId = Number(tail[5]);
              c.phase = "nonNullTie";
              c.pageSize = Math.min(c.pageSize * 4, MAX_PAGE);
            }
          } else if (c.phase === "nonNullTie") {
            const rows: SqlValue[][] = this.#env.sql.all(sqlNonNullTie, [c.station, c.tieAt!, c.tieSeq, ...plan.params, c.tieId, c.pageSize]);
            pushMatches(c.buf, rows);
            if (rows.length < c.pageSize) {
              c.cursorAt = c.tieAt;
              c.cursorSeq = c.tieSeq;
              c.phase = "nonNull";
            } else {
              c.tieId = Number(rows[rows.length - 1]![5]);
              c.pageSize = Math.min(c.pageSize * 4, MAX_PAGE);
            }
          } else if (c.phase === "null") {
            const rows: SqlValue[][] = c.cursorSeq === null
              ? this.#env.sql.all(sqlNullFirst, [c.station, ...plan.params, c.pageSize])
              : this.#env.sql.all(sqlNullNext, [c.station, ...plan.params, c.cursorSeq, c.pageSize]);
            pushMatches(c.buf, rows);
            if (rows.length < c.pageSize) {
              c.phase = "done";
            } else {
              const tail = rows[rows.length - 1]!;
              c.tieSeq = Number(tail[2]);
              c.tieId = Number(tail[5]);
              c.phase = "nullTie";
              c.pageSize = Math.min(c.pageSize * 4, MAX_PAGE);
            }
          } else {
            const rows: SqlValue[][] = this.#env.sql.all(sqlNullTie, [c.station, c.tieSeq, ...plan.params, c.tieId, c.pageSize]);
            pushMatches(c.buf, rows);
            if (rows.length < c.pageSize) {
              c.cursorSeq = c.tieSeq;
              c.phase = "null";
            } else {
              c.tieId = Number(rows[rows.length - 1]![5]);
              c.pageSize = Math.min(c.pageSize * 4, MAX_PAGE);
            }
          }
        }
      };
      const peek = (c: Cursor): SaidHit | null => {
        if (c.idx >= c.buf.length) refill(c);
        return c.idx < c.buf.length ? c.buf[c.idx]! : null;
      };
      const better = (a: SaidHit, b: SaidHit): boolean => {
        const aNull = a.at === null ? 1 : 0;
        const bNull = b.at === null ? 1 : 0;
        if (aNull !== bNull) return aNull < bNull;
        if (a.at !== b.at) return a.at! > b.at!;
        if (a.seq !== b.seq) return a.seq > b.seq;
        if (a.station !== b.station) return a.station < b.station;
        return a.id < b.id;
      };
      const cursors: Cursor[] = uniqueStations.map((station) => ({
        station,
        phase: "nonNull",
        pageSize: initPage,
        cursorAt: null,
        cursorSeq: null,
        tieAt: null,
        tieSeq: 0,
        tieId: 0,
        buf: [],
        idx: 0,
      }));
      found = [];
      while (found.length < limit) {
        let bestIdx = -1;
        let bestHit: SaidHit | null = null;
        for (let i = 0; i < cursors.length; i++) {
          const h = peek(cursors[i]!);
          if (h !== null && (bestHit === null || better(h, bestHit))) {
            bestHit = h;
            bestIdx = i;
          }
        }
        if (bestHit === null) break;
        cursors[bestIdx]!.idx++;
        found.push({ station: bestHit.station, thread: bestHit.thread, seq: bestHit.seq, at: bestHit.at, text: bestHit.text });
      }
    }
    this.#saidFound.delete(key);
    this.#saidFound.set(key, { rev: this.#saidRev, found });
    if (this.#saidFound.size > SAID_FOUND_KEPT) this.#saidFound.delete(this.#saidFound.keys().next().value!);
    return found;
  }

  /// What `findSaid` found for these last (`now`: nothing said since), null where it was never looked for.
  saidFoundKept(stations: string[], terms: string[], limit: number): { found: { station: string; thread: number; seq: number; at: number | null; text: string }[]; now: boolean } | null {
    if (!this.#said || stations.length === 0 || terms.length === 0) return { found: [], now: true };
    const key = saidKey(stations, terms, limit);
    const kept = this.#saidFound.get(key);
    return kept === undefined ? null : { found: this.#saidUsed(key, kept).found, now: kept.rev === this.#saidRev };
  }

  /// A search's messages found read: the last let go of when room is wanted.
  #saidUsed(key: string, kept: SaidKept): SaidKept {
    this.#saidFound.delete(key);
    this.#saidFound.set(key, kept);
    return kept;
  }

  /// The number of the message of thread `thread` said at `ts` (its `ts`, as a quote names it), where it is held; null
  /// where not. Of that thread's entries alone (its key's prefix), a quote's press's.
  messageAt(station: string, thread: number, ts: string): number | null {
    const row = this.#env.sql.all("SELECT n FROM entry WHERE station = ? AND thread = ? AND json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.ts') = ? ORDER BY n LIMIT 1", [station, thread, ts])[0];
    return row ? Number(row[0]) : null;
  }

  /// The messages of one thread whose latest text has every one of `terms` (case aside), oldest first, with their
  /// words (a chat's own find: all of them, as `findSaid` looks). Terms requiring Unicode case folding are scanned in
  /// bounded 256-row indexed batches (`s.seq > ? LIMIT 256`) and verified with JS `toLowerCase()`.
  findInThread(station: string, thread: number, terms: string[]): { seq: number; text: string }[] {
    if (!this.#said || terms.length === 0) return [];
    const plan = planSearchTerms(terms);
    const where = ["s.station = ?", "s.thread = ?", ...plan.where];
    if (plan.postTerms.length === 0) {
      return this.#env.sql
        .all(`SELECT s.seq, s.text FROM said s WHERE ${where.join(" AND ")} ORDER BY s.seq`, [station, thread, ...plan.params])
        .map((r) => ({ seq: Number(r[0]), text: String(r[1]) }));
    }
    const BATCH = 256;
    const firstSql = `SELECT s.seq, s.text FROM said s WHERE ${where.join(" AND ")} ORDER BY s.seq LIMIT ?`;
    const nextSql = `SELECT s.seq, s.text FROM said s WHERE ${[...where, "s.seq > ?"].join(" AND ")} ORDER BY s.seq LIMIT ?`;
    const out: { seq: number; text: string }[] = [];
    let cursorSeq: number | null = null;
    while (true) {
      const rows: SqlValue[][] = cursorSeq === null
        ? this.#env.sql.all(firstSql, [station, thread, ...plan.params, BATCH])
        : this.#env.sql.all(nextSql, [station, thread, ...plan.params, cursorSeq, BATCH]);
      for (const r of rows) {
        const text = String(r[1]);
        const lower = text.toLowerCase();
        if (plan.postTerms.every((w) => lower.includes(w))) {
          out.push({ seq: Number(r[0]), text });
        }
      }
      if (rows.length < BATCH) break;
      cursorSeq = Number(rows[rows.length - 1]![0]);
    }
    return out;
  }

  /// The latest matching message in each of `targets` whose latest text has every one of `terms` (case aside), keyed
  /// by `${station}\u0001${thread}`. Queries each (station, thread) via `said`'s UNIQUE (station, thread, seq) index
  /// so unrelated threads are never scanned, using bounded keyset pages when Unicode post-filtering is needed.
  findSaidInThreads(targets: readonly { station: string; thread: number }[], terms: string[]): Map<string, { seq: number; at: number | null; text: string }> {
    const out = new Map<string, { seq: number; at: number | null; text: string }>();
    if (!this.#said || targets.length === 0 || terms.length === 0) return out;
    const plan = planSearchTerms(terms);
    const baseWhere = ["s.station = ?", "s.thread = ?", ...plan.where];
    if (plan.postTerms.length === 0) {
      const sql = `SELECT s.seq, s.at, s.text FROM said s WHERE ${baseWhere.join(" AND ")} ORDER BY s.seq DESC LIMIT 1`;
      for (const { station, thread } of targets) {
        const key = `${station}\u0001${thread}`;
        if (out.has(key)) continue;
        const rows = this.#env.sql.all(sql, [station, thread, ...plan.params]);
        if (rows.length > 0) {
          const r = rows[0]!;
          out.set(key, { seq: Number(r[0]), at: typeof r[1] === "number" ? r[1] : null, text: String(r[2]) });
        }
      }
      return out;
    }
    const firstSql = `SELECT s.seq, s.at, s.text FROM said s WHERE ${baseWhere.join(" AND ")} ORDER BY s.seq DESC LIMIT ?`;
    const nextSql = `SELECT s.seq, s.at, s.text FROM said s WHERE ${[...baseWhere, "s.seq < ?"].join(" AND ")} ORDER BY s.seq DESC LIMIT ?`;
    for (const { station, thread } of targets) {
      const key = `${station}\u0001${thread}`;
      if (out.has(key)) continue;
      let pageSize = 16;
      let cursorSeq: number | null = null;
      while (true) {
        const rows: SqlValue[][] = cursorSeq === null
          ? this.#env.sql.all(firstSql, [station, thread, ...plan.params, pageSize])
          : this.#env.sql.all(nextSql, [station, thread, ...plan.params, cursorSeq, pageSize]);
        let matched = false;
        for (const r of rows) {
          const text = String(r[2]);
          const lower = text.toLowerCase();
          if (!plan.postTerms.every((w) => lower.includes(w))) continue;
          out.set(key, { seq: Number(r[0]), at: typeof r[1] === "number" ? r[1] : null, text });
          matched = true;
          break;
        }
        if (matched || rows.length < pageSize) break;
        cursorSeq = Number(rows[rows.length - 1]![0]);
        pageSize = Math.min(pageSize * 4, 256);
      }
    }
    return out;
  }

  // ── what is kept within the device's room ──

  /// How much of the database is in use (its pages less the free ones), in bytes. Cached until the next write, commit,
  /// rollback, or incremental vacuum so repeated room checks (`transcriptOverBudget`) avoid redundant PRAGMA calls.
  used(readOnly = false): number {
    if (!readOnly && this.#used !== null) return this.#used;
    const n = (q: string) => Number(this.#env.sql.all(q)[0]?.[0] ?? 0);
    if (this.#pageSize === null) {
      const size = n("PRAGMA page_size");
      if (size <= 0) return 0;
      this.#pageSize = size;
    }
    const bytes = (n("PRAGMA page_count") - n("PRAGMA freelist_count")) * this.#pageSize;
    if (!readOnly) this.#used = bytes;
    return bytes;
  }

  /// Whether a log's items were let go for room (and not brought back since).
  evicted(kind: LogTable, station: string, id: string): boolean {
    return this.#evicted.has(K(kind, station, id));
  }

  /// A log's chat opened here: the most recently opened, and kept again (its items brought back by the sync). Answers
  /// whether they had been let go.
  opened(kind: LogTable, station: string, id: string, at: number): boolean {
    const was = this.openedHere(kind, station, id);
    this.noteOpened(kind, station, id, at);
    return was;
  }

  /// `opened` as the chat is shown, writing nothing: whether its items had been let go, kept from now on.
  openedHere(kind: LogTable, station: string, id: string): boolean {
    return this.#evicted.delete(K(kind, station, id));
  }

  /// `opened` written: when the log was opened, kept.
  noteOpened(kind: LogTable, station: string, id: string, at: number): void {
    this.#env.write(() => {
      this.#env.sql.run("INSERT INTO log_use (kind, station, id, opened, evicted) VALUES (?, ?, ?, ?, 0) ON CONFLICT (kind, station, id) DO UPDATE SET opened = excluded.opened, evicted = 0", [kind, station, id, at]);
    });
  }

  /// The agents' transcripts held, least recently used first: by when their history was last opened here or their agent
  /// last active, whichever is later. (A chat's messages are never let go: they are the chat, and small.)
  transcriptsByUse(limit: number): { station: string; id: string }[] {
    // Seek to each next session in the transcript primary key; DISTINCT would scan every item of every transcript.
    return this.#env.sql
      .all(
        `WITH RECURSIVE x(station, session) AS (
           SELECT station, session FROM (SELECT station, session FROM transcript ORDER BY station, session LIMIT 1)
           UNION ALL
           SELECT t.station, t.session FROM x JOIN transcript t ON (t.station, t.session, t.i) = (
             SELECT z.station, z.session, z.i FROM transcript z WHERE z.station = x.station AND z.session > x.session
             ORDER BY z.station, z.session, z.i LIMIT 1
           )
           UNION ALL
           SELECT t.station, t.session FROM x JOIN transcript t ON (t.station, t.session, t.i) = (
             SELECT z.station, z.session, z.i FROM transcript z WHERE z.station > x.station
             ORDER BY z.station, z.session, z.i LIMIT 1
           ) WHERE NOT EXISTS (SELECT 1 FROM transcript z WHERE z.station = x.station AND z.session > x.session)
         )
         SELECT x.station, x.session FROM x
         LEFT JOIN log_use u ON u.kind = 'transcript' AND u.station = x.station AND u.id = x.session
         LEFT JOIN session s ON s.station = x.station AND s.key = x.session
         ORDER BY max(coalesce(u.opened, 0), coalesce(s.last_active, 0)), x.station, x.session LIMIT ?`,
        [limit],
      )
      .map((r) => ({ station: String(r[0]), id: String(r[1]) }));
  }

  /// A transcript's items let go for room: they are read again when its history is opened. Its session stays.
  evict(station: string, session: string): void {
    this.#env.write(() => this.letGo(station, session, this.evictIn(station, session)));
  }

  /// A transcript's items deleted and it marked let go of, in the caller's transaction (a step of the register's:
  /// `AccountDb.evictStep`): how many went. What is kept of it in memory goes once that is committed (`letGo`).
  evictIn(station: string, session: string): number {
    const n = this.#env.sql.run("DELETE FROM transcript WHERE station = ? AND session = ?", [station, session]);
    this.#env.sql.run("INSERT INTO log_use (kind, station, id, evicted) VALUES ('transcript', ?, ?, 1) ON CONFLICT (kind, station, id) DO UPDATE SET evicted = 1", [station, session]);
    return n;
  }

  /// A transcript let go of (`evictIn`, `gone` its items deleted): what is kept of it in memory let go of too.
  letGo(station: string, session: string, gone: number): void {
    this.#evicted.add(K("transcript", station, session));
    // (its items alone: every chat's messages read lately stay)
    this.#logCache.deletePrefix(`${K("transcript", station, session)}\u0001`);
    if (gone > 0) this.tellLog("transcript", station, session);
  }

  // ── a thread's entries and a session's transcript ──

  /// The numbers of a log's items held, in order.
  logNumbers(table: LogTable, station: string, id: string): readonly number[] {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const hit = this.#logIndices.get(cacheKey);
    if (hit?.whole) return hit.numbers;
    const [key, col] = logColumns(table);
    const numbers = this.#env.sql.all(`SELECT ${col} FROM ${table} WHERE station = ? AND ${key} = ? ORDER BY ${col}`, [station, logId(table, id)]).map((r) => r[0] as number);
    work.logNumbers += numbers.length;
    this.#logIndices.set(cacheKey, new LogIndex(numbers));
    return numbers;
  }

  /// A log's items `from ..= to` held, by number.
  logRange(table: LogTable, station: string, id: string, from: number, to: number): Map<number, J> {
    if (table === "entry") this.#checkEntries();
    const [key, col] = logColumns(table);
    const out = new Map<number, J>();
    // Which numbers it holds there: from its index where one is kept that says them, else asked of SQLite (the numbers
    // alone, not their JSON). A read that goes to the log's end (a chat's window, read again on each new message) keeps
    // those of `from` on as its index, or adds those before what is kept, so what was read is not read again, as a log
    // kept whole is not. (A chat's window read from SQLite on each of its new messages was much of what one cost,
    // 2026-11-08; a long log's every number is not read to open it.)
    const cacheKey = K(table, station, id);
    const kept = this.#logIndices.get(cacheKey);
    let numbers: readonly number[];
    if (kept?.covers(from)) numbers = kept.numbers;
    else {
      const tail = kept !== undefined ? to >= kept.from - 1 : to >= (this.logEnds(table, station, id)?.max ?? -Infinity);
      const upTo = kept !== undefined && tail ? kept.from - 1 : to;
      const read = this.#env.sql.all(`SELECT ${col} FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} >= ?${tail && kept === undefined ? "" : ` AND ${col} <= ?`} ORDER BY ${col}`, tail && kept === undefined ? [station, logId(table, id), from] : [station, logId(table, id), from, upTo]).map((r) => r[0] as number);
      work.logNumbers += read.length;
      if (!tail) numbers = read;
      else {
        const index = new LogIndex(kept === undefined ? read : [...read, ...kept.numbers.slice(lowerBound(kept.numbers, kept.from))], from);
        this.#logIndices.set(cacheKey, index);
        numbers = index.numbers;
      }
    }
    const first = lowerBound(numbers, from);
    const end = upperBound(numbers, to);
    const missing: number[] = [];
    for (let i = first; i < end; i++) {
      const n = numbers[i]!;
      const item = this.#logCache.get(K(table, station, id, n));
      if (item === undefined) missing.push(n);
      else out.set(n, item);
    }
    // A hot window is already parsed: do not copy its JSON strings out of SQLite on every view update; what is not (a
    // new item, one let go from the cache) read alone.
    if (missing.length === 0) return out;
    if (missing.length <= LOG_READ_ALONE) {
      const rows = this.#env.sql.all(`SELECT t.${col}, t.json FROM json_each(?) AS k CROSS JOIN ${table} AS t WHERE t.station = ? AND t.${key} = ? AND t.${col} = k.value`, [JSON.stringify(missing), station, logId(table, id)]);
      work.logRows += rows.length;
      const read = new Map(rows.map((r) => [r[0] as number, this.#logItem(table, station, id, r[0] as number, r[1])]));
      // (in order of number, as the range reads: those read alone put in their places)
      const ordered = new Map<number, J>();
      for (let i = first; i < end; i++) {
        const n = numbers[i]!;
        const item = out.get(n) ?? read.get(n);
        if (item !== undefined) ordered.set(n, item);
      }
      return ordered;
    }
    out.clear();
    const rows = this.#env.sql.all(`SELECT ${col}, json FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} BETWEEN ? AND ? ORDER BY ${col}`, [station, logId(table, id), from, to]);
    work.logRows += rows.length;
    for (const r of rows) {
      const n = r[0] as number;
      out.set(n, this.#logItem(table, station, id, n, r[1]));
    }
    return out;
  }

  /// A chat's entries `1..to` that may say something besides words or change what another says (a web address, files,
  /// an edit), then the messages those edits change that were not among them, in order (pion `entry_things_rows`,
  /// `entry_rows_at`): a long chat's plain words never leave SQLite nor are parsed. A superset of what `#thingsMade`
  /// keeps once merged.
  logThings(station: string, thread: number, to: number): Map<number, J> {
    return this.thingsSnapshot(station, thread, to).items();
  }

  thingsSnapshot(station: string, thread: number, to: number): ThingsSnapshot {
    this.#checkEntries();
    if (to <= 0) return new ThingsSnapshot([]);
    const cacheKey = K("entry", station, String(thread));
    const kept = this.#thingsRead.get(cacheKey);
    this.#thingsRead.delete(cacheKey);
    const { rev, put } = this.logPutSince("entry", station, String(thread), kept?.rev ?? 0);
    const keep = (rows: [number, J][], ordered: boolean, snapshot = new ThingsSnapshot(rows)) => {
      this.#thingsRead.set(cacheKey, { to, rev, rows, snapshot, ordered });
      if (this.#thingsRead.size > 6) this.#thingsRead.delete(this.#thingsRead.keys().next().value!);
      return snapshot;
    };
    if (kept && kept.to === to && put?.length === 0) return keep(kept.rows, kept.ordered, kept.snapshot);
    const prefix = kept?.ordered && put && kept.to + put.length === to && put.every((n, i) => n === kept.to + i + 1) ? kept : undefined;
    const out = new Map<number, J>();
    const rows = this.#env.sql.all(
      this.#entryThingsReady ? ENTRY_THING_ROWS : `SELECT n, json FROM entry${this.#hasEntryThings ? " INDEXED BY entry_things" : ""} WHERE station = ? AND thread = ? AND n BETWEEN ? AND ? AND (${ENTRY_THING_PRED}) ORDER BY n`,
      [station, thread, (prefix?.to ?? 0) + 1, to],
    );
    work.logRows += rows.length;
    for (const r of rows) out.set(r[0] as number, this.#logItem("entry", station, String(thread), r[0] as number, r[1]));
    if (prefix) {
      if (!out.size) return keep(prefix.rows, true, prefix.snapshot);
      for (const [n, item] of out) {
        if (get(item, "kind") !== "message" || get(item, "n") !== n) return this.thingsSnapshot(station, thread, to);
      }
      for (const row of out) prefix.rows.push(row);
      return keep(prefix.rows, true);
    }
    const missing = new Set<number>();
    for (const item of out.values()) {
      if (get(item, "kind") !== "edit") continue;
      const n = get(item, "target");
      if (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= to && !out.has(n)) missing.add(n);
    }
    const ordered = [...out].every(([n, item]) => get(item, "n") === n);
    if (missing.size === 0) return keep([...out], ordered);
    const more = this.#env.sql.all("SELECT n, json FROM entry WHERE station = ? AND thread = ? AND n IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY n", [station, thread, JSON.stringify([...missing])]);
    work.logRows += more.length;
    for (const r of more) out.set(r[0] as number, this.#logItem("entry", station, String(thread), r[0] as number, r[1]));
    const items = [...out.entries()].sort((a, b) => a[0] - b[0]);
    return keep(items, ordered && items.every(([n, item]) => get(item, "n") === n));
  }

  /// People's messages in a chat up to entry `upTo`, returning only `(seq, at, author)` from covering index
  /// `entry_person` (zero `entry` table reads, zero `JSON.parse`, zero edit lookups), excluding external bots (`fromBot`).
  peopleOutline(station: string, thread: number, upTo: number, low = 1): PersonMeta[] {
    if (upTo < low) return [];
    const from = this.#hasEntryPerson ? "FROM entry INDEXED BY entry_person" : "FROM entry";
    const rows = this.#env.sql.all(
      `SELECT n, json_extract(json, '$.at'), json_extract(json, '$.author'), json_extract(json, '$.fromBot') ${from} WHERE station = ? AND thread = ? AND n BETWEEN ? AND ? AND json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person' ORDER BY n`,
      [station, thread, low, upTo],
    );
    work.logNumbers += rows.length;
    const out: PersonMeta[] = [];
    for (const r of rows) {
      if (r[3] === 1) continue;
      const seq = r[0] as number;
      const rawAt = r[1];
      const at = typeof rawAt === "number" && Number.isInteger(rawAt) && rawAt >= 0 && rawAt <= Number.MAX_SAFE_INTEGER ? rawAt : null;
      const author = typeof r[2] === "string" ? r[2] : "";
      out.push({ seq, at, author });
    }
    return out;
  }

  /// Targeted person messages and their edits for a bounded set of `seqs` up to entry `upTo` (`chat.outline.rows` and
  /// batched `chat.said.mine`), reading only the requested entries by PK and their edits via `entry_edit` (no temp B-tree).
  peopleEntriesOf(station: string, thread: number, upTo: number, seqs: readonly number[]): { held: Map<number, J>; edits: Map<number, number[]> } {
    const held = new Map<number, J>();
    const edits = new Map<number, number[]>();
    if (upTo <= 0 || seqs.length === 0) return { held, edits };
    const id = String(thread);
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const s of seqs) {
      if (Number.isInteger(s) && s >= 1 && s <= upTo && !seen.has(s)) {
        seen.add(s);
        unique.push(s);
      }
    }
    if (unique.length === 0) return { held, edits };
    const missing: number[] = [];
    const candidates = new Map<number, J>();
    for (const n of unique) {
      const item = this.#logCache.get(K("entry", station, id, n));
      if (item === undefined) missing.push(n);
      else candidates.set(n, item);
    }
    for (let i = 0; i < missing.length; i += PEOPLE_READ_AT_ONCE) {
      const some = missing.slice(i, i + PEOPLE_READ_AT_ONCE);
      const rows = this.#env.sql.all(
        "SELECT e.n, e.json FROM json_each(?) AS k CROSS JOIN entry AS e WHERE e.station = ? AND e.thread = ? AND e.n = k.value AND e.n BETWEEN 1 AND ? AND json_extract(e.json, '$.kind') = 'message' AND json_extract(e.json, '$.authorKind') = 'person'",
        [JSON.stringify(some), station, thread, upTo],
      );
      work.logRows += rows.length;
      for (const r of rows) candidates.set(r[0] as number, this.#logItem("entry", station, id, r[0] as number, r[1]));
    }
    const personSeqs: number[] = [];
    for (const n of unique) {
      const item = candidates.get(n);
      if (item !== undefined && get(item, "kind") === "message" && get(item, "authorKind") === "person" && get(item, "fromBot") !== true && get(item, "fromBot") !== 1) {
        held.set(n, item);
        personSeqs.push(n);
      }
    }
    if (personSeqs.length === 0) return { held, edits };
    for (let i = 0; i < personSeqs.length; i += PEOPLE_READ_AT_ONCE) {
      const some = personSeqs.slice(i, i + PEOPLE_READ_AT_ONCE);
      const rows = this.#env.sql.all(
        asBuilt(
          "SELECT e.n, e.json FROM json_each(?) AS k CROSS JOIN entry AS e INDEXED BY entry_edit WHERE e.station = ? AND e.thread = ? AND json_extract(e.json, '$.kind') = 'edit' AND json_extract(e.json, '$.target') = k.value AND e.n BETWEEN 1 AND ?",
          this.#env.unbuilt,
        ),
        [JSON.stringify(some), station, thread, upTo],
      );
      work.logRows += rows.length;
      for (const r of rows) {
        const n = r[0] as number;
        const item = this.#logItem("entry", station, id, n, r[1]);
        const target = get(item, "target");
        if (typeof target !== "number") continue;
        const list = edits.get(target);
        if (list === undefined) edits.set(target, [n]);
        else if (!list.includes(n)) list.push(n);
        held.set(n, item);
      }
    }
    for (const list of edits.values()) {
      if (list.length > 1) list.sort((a, b) => a - b);
    }
    return { held, edits };
  }

  /// What people said in a chat up to entry `upTo`, as its outline reads it (views.ts #peopleSaid): its people's messages
  /// (`entry_person`) and the edits of those (`entry_edit`) held, by number, and every edit's number by the message it
  /// edits (`edits`, in order). Found by those indexes alone, the JSON read only of those not parsed already: not the
  /// chat's every entry, its agents' replies most of its bytes (672 KB read for an outline of a few, 2026-11-18).
  peopleEntries(station: string, thread: number, upTo: number): { held: Map<number, J>; edits: Map<number, number[]> } {
    const id = String(thread);
    const from = this.#hasEntryPerson ? "FROM entry INDEXED BY entry_person" : "FROM entry";
    const people = this.#env.sql.all(
      `SELECT n ${from} WHERE station = ? AND thread = ? AND n BETWEEN 1 AND ? AND json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person' ORDER BY n`,
      [station, thread, upTo],
    ).map((r) => r[0] as number);
    const editRows = this.#env.sql.all(
      asBuilt(
        "SELECT n, json_extract(json, '$.target') FROM entry INDEXED BY entry_edit WHERE station = ? AND thread = ? AND json_extract(json, '$.kind') = 'edit' AND n BETWEEN 1 AND ? ORDER BY n",
        this.#env.unbuilt,
      ),
      [station, thread, upTo],
    );
    work.logNumbers += people.length + editRows.length;
    const edits = new Map<number, number[]>();
    const said = new Set(people);
    const wanted = [...people];
    for (const [n, target] of editRows) {
      if (typeof target !== "number") continue;
      const of = edits.get(target);
      if (of === undefined) edits.set(target, [n as number]);
      else of.push(n as number);
      if (said.has(target)) wanted.push(n as number);
    }
    const held = new Map<number, J>();
    const missing: number[] = [];
    for (const n of wanted) {
      const item = this.#logCache.get(K("entry", station, id, n));
      if (item === undefined) missing.push(n);
      else held.set(n, item);
    }
    for (let i = 0; i < missing.length; i += PEOPLE_READ_AT_ONCE) {
      const some = missing.slice(i, i + PEOPLE_READ_AT_ONCE);
      const rows = this.#env.sql.all("SELECT e.n, e.json FROM json_each(?) AS k CROSS JOIN entry AS e WHERE e.station = ? AND e.thread = ? AND e.n = k.value", [JSON.stringify(some), station, thread]);
      work.logRows += rows.length;
      for (const r of rows) held.set(r[0] as number, this.#logItem("entry", station, id, r[0] as number, r[1]));
    }
    return { held, edits };
  }

  #logItem(table: string, station: string, id: string, n: number, json: SqlValue): J {
    const key = K(table, station, id, n);
    const hit = this.#logCache.get(key);
    if (hit !== undefined) return hit;
    const v = frozen(parse(json));
    this.#logCache.set(key, v);
    return v;
  }

  /// The lowest and highest numbers a log holds (null when empty), O(log N) via two PK/index seeks without `count(*)`.
  logEnds(table: LogTable, station: string, id: string): { min: number; max: number } | null {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const index = this.#logIndices.get(cacheKey);
    if (index?.whole) return index.span === null ? null : { min: index.span.min, max: index.span.max };
    const kept = this.#logSpans.get(cacheKey);
    if (kept !== undefined) return kept === null ? null : { min: kept.min, max: kept.max };
    const [key, col] = logColumns(table);
    const r = this.#env.sql.all(
      `SELECT (SELECT ${col} FROM ${table} WHERE station = ?1 AND ${key} = ?2 ORDER BY ${col} LIMIT 1), (SELECT ${col} FROM ${table} WHERE station = ?1 AND ${key} = ?2 ORDER BY ${col} DESC LIMIT 1)`,
      [station, logId(table, id)],
    )[0];
    if (!r || r[0] === null || r[1] === null) return null;
    return { min: r[0] as number, max: r[1] as number };
  }

  /// Bounded window of held item numbers in `[from ..= to]` (ASC or DESC), never scanning the full log.
  logNumbersBetween(table: LogTable, station: string, id: string, from: number, to: number, desc = false): number[] {
    if (to < from) return [];
    const [key, col] = logColumns(table);
    const rows = this.#env.sql.all(
      `SELECT ${col} FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} BETWEEN ? AND ? ORDER BY ${col}${desc ? " DESC" : ""}`,
      [station, logId(table, id), from, to],
    );
    work.logNumbers += rows.length;
    return rows.map((r) => r[0] as number);
  }

  /// Net rows added to this log in the current run.
  logGrown(table: LogTable, station: string, id: string): number {
    return this.#logGrown.get(K(table, station, id)) ?? 0;
  }

  #putUnbroken(cacheKey: string, state: UnbrokenState): void {
    this.#unbrokenLow.delete(cacheKey);
    if (state.kind === "probing") {
      this.#probing.set(cacheKey, state);
      return;
    }
    this.#probing.delete(cacheKey);
    this.#unbrokenLow.set(cacheKey, state);
    while (this.#unbrokenLow.size > UNBROKEN_CACHE_LIMIT) {
      const oldest = this.#unbrokenLow.keys().next().value;
      if (oldest === undefined) break;
      this.#unbrokenLow.delete(oldest);
    }
  }

  /// One bounded O(1) step toward the lowest index of the unbroken stretch ending at the log's highest held item.
  /// Scans at most 1 descending 512-row window per call, returning `{ done: false }` with a saved cursor when
  /// contiguous rows continue past `from > lo`.
  logUnbrokenLowStep(table: LogTable, station: string, id: string): { done: true; low: number } | { done: false } {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const hit = this.#probing.get(cacheKey) ?? this.#unbrokenLow.get(cacheKey);
    let probe: { lo: number; hi: number; cursor: number } | null = null;
    if (hit !== undefined) {
      this.#putUnbroken(cacheKey, hit);
      if (hit.kind === "empty") return { done: true, low: 0 };
      if (hit.kind === "resolved") return { done: true, low: hit.low };
      probe = { lo: hit.lo, hi: hit.hi, cursor: hit.cursor };
    }
    if (probe === null) {
      const ends = this.logEnds(table, station, id);
      if (ends === null) {
        this.#putUnbroken(cacheKey, { kind: "empty" });
        return { done: true, low: 0 };
      }
      probe = { lo: table === "entry" || table === "letter" ? Math.max(1, ends.min) : ends.min, hi: ends.max, cursor: ends.max };
    }
    const { lo, hi, cursor: top } = probe;
    const from = Math.max(lo, top - UNBROKEN_PROBE_WINDOW + 1);
    const nums = this.logNumbersBetween(table, station, id, from, top, true);
    if (nums.length === 0 || nums[0] !== top) {
      if (top < hi) {
        const low = top + 1;
        this.#putUnbroken(cacheKey, { kind: "resolved", lo, hi, low });
        return { done: true, low };
      }
      return { done: true, low: 0 };
    }
    let expected = top;
    for (const n of nums) {
      if (n === expected) expected--;
      else if (n < expected) {
        const low = expected + 1;
        this.#putUnbroken(cacheKey, { kind: "resolved", lo, hi, low });
        return { done: true, low };
      }
    }
    if (expected >= from) {
      const low = expected + 1;
      this.#putUnbroken(cacheKey, { kind: "resolved", lo, hi, low });
      return { done: true, low };
    }
    if (from <= lo) {
      this.#putUnbroken(cacheKey, { kind: "resolved", lo, hi, low: lo });
      return { done: true, low: lo };
    }
    this.#putUnbroken(cacheKey, { kind: "probing", lo, hi, cursor: from - 1 });
    return { done: false };
  }

  /// The highest and lowest numbers a log holds, and how many (null when it holds none).
  logSpan(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const index = this.#logIndices.get(cacheKey);
    if (index?.whole) return index.span;
    const kept = this.#logSpans.get(cacheKey);
    if (kept !== undefined) return kept === null ? null : { ...kept };
    let span: { min: number; max: number; count: number } | null;
    if (table === "entry") {
      const r = this.#env.sql.all(ENTRY_COVERAGE, [station, Number(id)])[0];
      span = r && r[0] !== 0 ? { min: r[1] as number, max: r[2] as number, count: r[0] as number } : null;
    } else {
      const [key, col] = logColumns(table);
      const r = this.#env.sql.all(`SELECT min(${col}), max(${col}), count(*) FROM ${table} WHERE station = ? AND ${key} = ?`, [station, logId(table, id)])[0];
      span = r && r[2] !== 0 ? { min: r[0] as number, max: r[1] as number, count: r[2] as number } : null;
    }
    work.logSpans += span?.count ?? 0;
    this.#logSpans.set(cacheKey, span);
    return span === null ? null : { ...span };
  }

  /// A log's span as kept (`#logSpans`, a whole index), undefined where none is: no SQL.
  logSpanKept(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null | undefined {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const index = this.#logIndices.get(cacheKey);
    if (index?.whole) return index.span;
    return this.#logSpans.get(cacheKey);
  }

  /// Seed `#logSpans` from a batched summary read when neither a whole index nor a span is cached yet.
  primeLogSpan(table: LogTable, station: string, id: string, span: { min: number; max: number; count: number } | null): void {
    if (table === "entry") this.#checkEntries();
    const cacheKey = K(table, station, id);
    const index = this.#logIndices.get(cacheKey);
    if (index?.whole || this.#logSpans.has(cacheKey)) return;
    this.#logSpans.set(cacheKey, span === null ? null : { ...span });
  }

  /// Whether any entry is held in the inclusive range. Stop at its first key.
  entryPresent(station: string, id: string, from: number, to: number): boolean {
    this.#checkEntries();
    const index = this.#logIndices.get(K("entry", station, id));
    if (index?.covers(from)) return index.count(from, to) > 0;
    const sql = this.#env.sql;
    return from === to
      ? sql.all("SELECT 1 FROM entry WHERE station = ? AND thread = ? AND n = ?", [station, Number(id), from]).length > 0
      : sql.all("SELECT 1 FROM entry WHERE station = ? AND thread = ? AND n BETWEEN ? AND ? LIMIT 1", [station, Number(id), from, to]).length > 0;
  }

  /// How many of `from ..= to` a log holds.
  logCount(table: LogTable, station: string, id: string, from: number, to: number): number {
    if (table === "entry") this.#checkEntries();
    const index = this.#logIndices.get(K(table, station, id));
    if (index?.covers(from)) return index.count(from, to);
    const [key, col] = logColumns(table);
    return (this.#env.sql.all(`SELECT count(*) FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} BETWEEN ? AND ?`, [station, logId(table, id), from, to])[0]?.[0] as number) ?? 0;
  }

  /// Items into a log, by number; those it holds the same are not written. `cutAfter`: nothing past it is kept.
  /// `keep`: what is held stays (an import: what the sync brought is newer).
  /// `revise`: correct just the rows already here. A page may name two numbers a whole history apart.
  putLog(table: LogTable, station: string, id: string, items: [number, J][], cutAfter: number | null = null, keep = false, revise = false, replaced?: (n: number) => void): void {
    if (table === "entry" && id !== String(Number(id))) {
      this.putLog(table, station, String(Number(id)), items, cutAfter, keep, revise, replaced);
      return;
    }
    if (table === "entry") this.#checkEntries();
    if (revise) this.#rewrites.set(K(table, station, id), ++this.#logRev);
    if (items.length === 0 && cutAfter === null) return;
    this.#env.write(() => {
      const cacheKey = K(table, station, id);
      const index = this.#logIndices.get(cacheKey);
      const span = this.#logSpans.get(cacheKey);
      const unbroken = this.#probing.get(cacheKey) ?? this.#unbrokenLow.get(cacheKey);
      // A failed SQL write must never leave a cached index (or span) of a different transaction state.
      this.#logIndices.delete(cacheKey);
      this.#logSpans.delete(cacheKey);
      const prefix = this.#thingsRead.get(cacheKey);
      this.#thingsRead.delete(cacheKey);
      this.#unbrokenLow.delete(cacheKey);
      this.#probing.delete(cacheKey);
      const added: number[] = [];
      let cutCount = 0;
      const [key, col] = logColumns(table);
      const k: SqlValue = logId(table, id);
      let changed = false;
      let attachmentsOnly = table === "entry" && cutAfter === null;
      const written: [number, J][] = [];
      if (items.length > 0) {
        let lo = Infinity;
        let hi = -Infinity;
        for (const [n] of items) {
          lo = Math.min(lo, n);
          hi = Math.max(hi, n);
        }
        const held = new Map<number, SqlValue>();
        const previous = revise
          ? this.#env.sql.all(`SELECT l.${col}, l.json FROM json_each(?) AS q CROSS JOIN ${table} AS l WHERE l.station = ? AND l.${key} = ? AND l.${col} = q.value`, [JSON.stringify(items.map(([n]) => n)), station, k])
          : this.#env.sql.all(`SELECT ${col}, json FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} BETWEEN ? AND ?`, [station, k, lo, hi]);
        for (const r of previous) held.set(r[0] as number, r[1]);
        const toWrite: [number, string][] = [];
        const previews = table === "entry" && this.entryPreviews;
        const metadataOnly = table === "entry" && !previews;
        let originals: Map<number, string> | undefined;
        for (const [n, item] of items) {
          if (revise && !held.has(n)) continue;
          const split = previews ? splitEntry(item, n) : undefined;
          const value = metadataOnly ? publicEntry(item) : split ? split[0] : item;
          const json = JSON.stringify(value);
          const was = held.get(n);
          if (was === json || (keep && was !== undefined)) continue;
          if (attachmentsOnly && (was === undefined || !filesOnly(was, value, Number(id), n))) attachmentsOnly = false;
          // INSERT OR REPLACE applies a batch in order. Compare repeated
          // entry numbers against the preceding write, including A → B → A.
          // An import protects only rows held before the batch began.
          if (table === "entry" && !keep) held.set(n, json);
          toWrite.push([n, json]);
          if (table === "entry") {
            if (split?.[1]) (originals ??= new Map()).set(n, split[1]);
            else originals?.delete(n);
          }
          this.#logCache.delete(K(table, station, id, n));
          if (was === undefined) added.push(n);
          else replaced?.(n);
          written.push([n, value]);
          changed = true;
        }
        // Batch multi-row INSERTs (200 rows * 4 params = 800 <= 999 SQLite parameter cap). An item held as it is never
        // gets here (`was === json` above), so one said again writes no row and runs no trigger, as Pion's guarded
        // `store::sql_log_put` does a row at a time; a `WHERE NOT EXISTS` over a multi-row batch would read the table
        // as it was before the batch and drop the last of A → B → A at one number.
        for (let i = 0; i < toWrite.length; i += 200) {
          const chunk = toWrite.slice(i, i + 200);
          const placeholders = chunk.map(() => "(?, ?, ?, ?)").join(", ");
          const params: SqlValue[] = [];
          for (const [n, json] of chunk) params.push(station, k, n, json);
          this.#env.sql.run(`INSERT OR REPLACE INTO ${table} (station, ${key}, ${col}, json) VALUES ${placeholders}`, params);
        }
        // Put only each number's last originals after all entry replacements have retired older ones.
        if (originals?.size) {
          const sources = [...originals];
          for (let i = 0; i < sources.length; i += 200) {
            const chunk = sources.slice(i, i + 200);
            const params: SqlValue[] = [];
            for (const [n, text] of chunk) params.push(station, k, n, text);
            this.#env.sql.run("INSERT OR REPLACE INTO entry_preview (station, thread, n, json) VALUES " + chunk.map(() => "(?, ?, ?, ?)").join(", "), params);
          }
        }
      }
      if (cutAfter !== null) {
        for (const r of this.#env.sql.all(`SELECT ${col} FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} > ?`, [station, k, cutAfter])) this.#logCache.delete(K(table, station, id, r[0] as number));
        cutCount = this.#env.sql.run(`DELETE FROM ${table} WHERE station = ? AND ${key} = ? AND ${col} > ?`, [station, k, cutAfter]);
        if (cutCount > 0) changed = true;
      }
      if (table === "entry") this.#entryGeneration = this.#env.sql.entryGeneration;
      if (table === "transcript" && this.#slack.hasSlackSaid()) {
        let said = false;
        if (cutAfter !== null && this.#slack.forgetSaid(station, "session = ? AND i > ?", [id, cutAfter])) said = true;
        if (written.length > 0 && this.#slack.readSlackSaid(station, id, written)) said = true;
        if (said) this.tellLog("slack", station, id);
      }
      // (what was put, unless something was cut too)
      if (changed) {
        this.tellLog(table, station, id, cutAfter === null ? written.map(([n]) => n) : null, attachmentsOnly);
        if (!revise && table !== "transcript" && written.length > added.length) this.#rewrites.set(cacheKey, this.#logRev);
      }
      // Publish the old read only if every write added a distinct number.
      // logPutSince checks that the run continues exactly at the old end.
      if (prefix && cutAfter === null && written.length === added.length && (items.length === 1 || new Set(items.map(([n]) => n)).size === items.length)) this.#thingsRead.set(cacheKey, prefix);
      // (a cut below where a window's index starts leaves it nothing to say: it goes, the next window read makes it anew)
      if (index && (cutAfter === null || index.whole || cutAfter >= index.from)) {
        index.put(written.map(([n]) => n), cutAfter);
        this.#logIndices.set(cacheKey, index);
      }
      const uniqueAdded = [...new Set(added)];
      const moved = uniqueAdded.length - cutCount;
      if (moved !== 0) this.#logGrown.set(cacheKey, (this.#logGrown.get(cacheKey) ?? 0) + moved);
      // (only what was put in: a cut is read again)
      if (span !== undefined && cutAfter === null) {
        let next = span === null ? null : { ...span };
        for (const n of uniqueAdded) next = next === null ? { min: n, max: n, count: 1 } : { min: Math.min(next.min, n), max: Math.max(next.max, n), count: next.count + 1 };
        this.#logSpans.set(cacheKey, next);
      }
      if (unbroken !== undefined && cutAfter === null) {
        const numbers = table === "entry" || table === "letter" ? uniqueAdded.filter(n => n > 0) : uniqueAdded;
        if (numbers.length === 0) {
          this.#putUnbroken(cacheKey, unbroken);
        } else {
          let fMin = numbers[0]!;
          let fMax = numbers[0]!;
          for (let i = 1; i < numbers.length; i++) {
            const n = numbers[i]!;
            if (n < fMin) fMin = n;
            if (n > fMax) fMax = n;
          }
          const fContig = fMax - fMin + 1 === numbers.length;
          if (unbroken.kind === "empty") {
            if (fContig) this.#putUnbroken(cacheKey, { kind: "resolved", lo: fMin, hi: fMax, low: fMin });
          } else if (unbroken.kind === "resolved") {
            if (fContig && fMin === unbroken.hi + 1) {
              this.#putUnbroken(cacheKey, { kind: "resolved", lo: unbroken.lo, hi: fMax, low: unbroken.low });
            } else if (fContig && fMax === unbroken.low - 1) {
              if (fMin <= unbroken.lo) this.#putUnbroken(cacheKey, { kind: "resolved", lo: fMin, hi: unbroken.hi, low: fMin });
              else this.#putUnbroken(cacheKey, { kind: "probing", lo: unbroken.lo, hi: unbroken.hi, cursor: fMin - 1 });
            } else if (fMax < unbroken.low - 1) {
              this.#putUnbroken(cacheKey, { kind: "resolved", lo: Math.min(unbroken.lo, fMin), hi: unbroken.hi, low: unbroken.low });
            }
          } else if (fContig && fMin === unbroken.hi + 1) {
            this.#putUnbroken(cacheKey, { kind: "probing", lo: unbroken.lo, hi: fMax, cursor: unbroken.cursor });
          }
        }
      }
    });
  }

  forgetEntries(station: string, thread: number): void {
    this.#rewrites.delete(K("entry", station, thread));
    this.#rewrites.delete(K("letter", station, thread));
    if (this.#env.sql.run("DELETE FROM entry WHERE station = ? AND thread = ?", [station, thread]) > 0) this.tellLog("entry", station, String(thread));
    if (this.#env.sql.run("DELETE FROM letter WHERE station = ? AND thread = ?", [station, thread]) > 0) this.tellLog("letter", station, String(thread));
  }

  /// A log known no more.
  forgetLog(table: LogTable, station: string, id: string): void {
    this.#env.write(() => {
      if (table === "entry") this.forgetEntries(station, Number(id));
      else if (table === "letter") {
        if (this.#env.sql.run("DELETE FROM letter WHERE station = ? AND thread = ?", [station, Number(id)]) > 0) this.tellLog("letter", station, id);
      } else {
        if (this.#env.sql.run("DELETE FROM transcript WHERE station = ? AND session = ?", [station, id]) > 0) this.tellLog("transcript", station, id);
        if (this.#slack.hasSlackSaid() && this.#slack.forgetSaid(station, "session = ?", [id])) this.tellLog("slack", station, id);
      }
    });
  }
}

/// True when `w` contains at least one non-ASCII character and every character is case-invariant across all of Unicode
/// (ASCII non-letters, CJK Unified Ideographs, Hiragana/Katakana, or Hangul), so SQLite `instr(s.text, w) > 0` is
/// exact without JS case folding.
function isCaseInvariantNonAscii(w: string): boolean {
  let hasNonAscii = false;
  for (const ch of w) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) {
      if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return false;
    } else {
      hasNonAscii = true;
      const cjk = (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af);
      if (!cjk) return false;
    }
  }
  return hasNonAscii;
}

/// Exhaustive map of Unicode lowercase output characters whose preimage under `String.prototype.toLowerCase()`
/// includes a character beyond `{ch, ch.toUpperCase()}` and Greek Extended `0x1F80..0x1FA7` (`+8`), verified over
/// all Unicode scalar values `U+0000..U+10FFFF`.
const EXTRA_LOWER_PREIMAGES = new Map<string, readonly string[]>([
  ["i", ["\u0130"]], ["k", ["\u212a"]], ["\u00e5", ["\u212b"]], ["\u0307", ["\u0130"]],
  ["\u01c6", ["\u01c5"]], ["\u01c9", ["\u01c8"]], ["\u01cc", ["\u01cb"]], ["\u01f3", ["\u01f2"]],
  ["\u03b8", ["\u03f4"]], ["\u03c9", ["\u2126"]], ["\u00df", ["\u1e9e"]],
  ["\u1fb3", ["\u1fbc"]], ["\u1fc3", ["\u1fcc"]], ["\u1ff3", ["\u1ffc"]],
]);

function unicodeLowerPreimages(ch: string): string[] {
  const out = new Set<string>([ch]);
  const up = ch.toUpperCase();
  if ([...up].length === 1) out.add(up);
  const cp = ch.codePointAt(0)!;
  if ((cp >= 0x1f80 && cp <= 0x1f87) || (cp >= 0x1f90 && cp <= 0x1f97) || (cp >= 0x1fa0 && cp <= 0x1fa7)) {
    out.add(String.fromCodePoint(cp + 8));
  }
  const extra = EXTRA_LOWER_PREIMAGES.get(ch);
  if (extra) for (const c of extra) out.add(c);
  return [...out];
}

/// Maximal contiguous ASCII substrings of `w` containing neither `i` nor `k` (so SQLite ASCII `LIKE` is 100% exact).
function exactAsciiRuns(w: string): string[] {
  const runs: string[] = [];
  let cur = "";
  for (const ch of w) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80 && ch !== "i" && ch !== "k") {
      cur += ch;
    } else {
      if (cur.length > 0) runs.push(cur);
      cur = "";
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

/// Splits search `terms` into exact SQL predicates vs. prefiltered predicates that require JS `toLowerCase()`
/// verification (non-ASCII cased terms, and ASCII terms containing `i` or `k` which can match `İ` U+0130 or `K` U+212A).
function planSearchTerms(terms: string[]): { where: string[]; params: SqlValue[]; postTerms: string[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const postTerms: string[] = [];
  let needsNonAsciiPrefilter = false;
  const seenNonAscii = new Set<string>();
  const seenRuns = new Set<string>();
  for (const raw of terms) {
    const w = raw.toLowerCase();
    if (/^[\x00-\x7f]*$/.test(w)) {
      const hasK = w.includes("k");
      const hasI = w.includes("i");
      if (!hasK && !hasI) {
        where.push("s.text LIKE ? ESCAPE '\\'");
        params.push(like(w));
      } else {
        const parts = ["s.text LIKE ? ESCAPE '\\'"];
        params.push(like(w));
        if (hasK) parts.push("instr(s.text, '\u212a') > 0");
        if (hasI) parts.push("instr(s.text, '\u0130') > 0");
        where.push(`(${parts.join(" OR ")})`);
        for (const run of exactAsciiRuns(w)) {
          if (run.length >= 2 && !seenRuns.has(run)) {
            seenRuns.add(run);
            where.push("s.text LIKE ? ESCAPE '\\'");
            params.push(like(run));
          }
        }
        postTerms.push(w);
      }
    } else if (isCaseInvariantNonAscii(w)) {
      where.push("instr(s.text, ?) > 0");
      params.push(w);
    } else {
      needsNonAsciiPrefilter = true;
      for (const run of exactAsciiRuns(w)) {
        if (!seenRuns.has(run)) {
          seenRuns.add(run);
          where.push("s.text LIKE ? ESCAPE '\\'");
          params.push(like(run));
        }
      }
      for (const ch of w) {
        if (seenNonAscii.size >= 4) break;
        if (ch.codePointAt(0)! >= 0x80 && !seenNonAscii.has(ch)) {
          seenNonAscii.add(ch);
          const pre = unicodeLowerPreimages(ch);
          where.push(`(${pre.map(() => "instr(s.text, ?) > 0").join(" OR ")})`);
          for (const p of pre) params.push(p);
        }
      }
      postTerms.push(w);
    }
  }
  if (needsNonAsciiPrefilter) where.push("length(CAST(s.text AS BLOB)) > length(s.text)");
  return { where, params, postTerms };
}
