// What Comma keeps of the workspace through a Comma connect, as a Comma station sends of its own (Cue's
// systems/station/src/stats and connector/task-index.ts), of this station and of the other stations of its workspace
// (read of them as `outflow.read`, peer.ts):
// - the Stats index (`stats.index`), source `stillfail`: what the agents spent, by day, chat, person, account and
//   model, and the chats they worked in;
// - the Task index (`task.index`): the chats as Comma lists the Tasks its stations host, which the Router reads and
//   writes in through the connect (`task.read`, `task.say`, surface.ts), each with what it asks of whom now
//   (`attention`, `waits_for`, `note`: read/outflow.ts attentionOf) and its link in the app (`url`), for Comma to
//   remind them by, and `router: true` when a Comma Router ever wrote in it (read/outflow.ts routerWrote), for
//   Comma's clients to list those alone.
// Both cover the last BUILD_DAYS, are kept per workspace under <data>/comma-indexes, numbered as their rows change, and each
// connection sends Comma what it does not hold yet, a page at a time.
//
// Built whole as Comma first connects and every hour (another station's changes reach it so, a station from before
// that says nothing of its spending among them); a second after a chat moves or someone reads one, those chats; a
// minute after the agents' spending was recorded here, or a second after another station says its own was, the
// spending of that station alone. One build at a time.
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { installStatsAge, statsAgeCandidates, statsAgeReady, statsAgeStep } from "./stats-age.ts";

type Json = any;

/// The days a build takes again: what can still change (a call recorded late, a chat going on).
export const BUILD_DAYS = 31;
const DAY_MS = 24 * 60 * 60_000;
/// How long spending settles before it is read (here) or told (to the workspace's other stations, peer.ts).
export const SETTLE_MS = 60_000;
export const FAST_SETTLE_MS = 1_000;
/// How long a statement on the statistics' database waits for another process's write (a handover's) before SQLite
/// refuses it.
export const BUSY_MS = 5000;
const EVERY_MS = 60 * 60_000;
export const UNREAD_RETRY_MS = 5_000;
export const UNREAD_RETRY_MAX_MS = 60_000;
export const UNREAD_RETRY_MAX_ATTEMPTS = 6;
// A writer that keeps committing while the old rows are classified can keep dirtying them indefinitely. After
// several such turns, apply the still-dirty rows with the original predicate instead of never finishing the build.
const ACTIVE_REPAIR_TURNS = 4;
/// The source the rows are of, as Comma's analysis names it.
export const SOURCE = "stillfail";
const SEP = "\u0000";
/// Comma keeps at most this many characters of a Task's title, and of its creator.
const MAX_TITLE = 120;
const MAX_TEXT = 200;

/// What one station of the workspace gave: its usage rows (`outflowUsage`'s, omitted when its spending was not read)
/// and chats (`outflowChats`'), and the people its rows name. `station`: another station's id; none for this one.
/// `gone`: given when it was read by key (`moved`), the chats asked that it no longer gives (outflow.ts `ChatKeys`;
/// none when only its spending was read); absent, its chats are all of the window's, and a chat of it not among them
/// is gone.
export type StationRows = { station?: string; usage?: Json; chats: Json[]; gone?: number[] };

/// What moved of one station's chats, as its store or its `comma.changed` said: those chats (`threads`) and the chats of
/// those sessions (`sessions`), or any of them (`whole`).
export type Moved = { threads: Set<number>; sessions: Set<string>; whole: boolean };

/// What moved, by station (`""`: this one): as the store or another station tells it (`station` the other's id).
/// `usage`: that station's spending changed too (its `comma.changed` said so), read of it alone.
export type MovedSaid = { station?: string; threads?: readonly number[]; sessions?: readonly string[]; usage?: boolean };

/// The most keys asked of one station. Past that, only this station is read whole.
export const MOVED_MOST = 64;

function readWhole(m: Moved): void {
  m.whole = true;
  m.threads.clear();
  m.sessions.clear();
}

/// Keep a station's distinct keys until its next read or notification must cover every chat.
export function noteMoved(m: Moved, keys?: MovedSaid): void {
  if (m.whole) return;
  if (keys?.threads === undefined && keys?.sessions === undefined) return readWhole(m);
  for (const t of keys.threads ?? []) {
    if (Number.isSafeInteger(t) && t > 0) m.threads.add(t);
    if (m.threads.size + m.sessions.size > MOVED_MOST) return readWhole(m);
  }
  for (const k of keys.sessions ?? []) {
    if (typeof k === "string") m.sessions.add(k);
    if (m.threads.size + m.sessions.size > MOVED_MOST) return readWhole(m);
  }
}

/// Whether a build reads 31-day usage (`outflowUsage`) of every station in addition to chats (`outflowChats`). Fast
/// chat/read nudges only refresh chats so active workspaces do not trigger full 31-day usage scans every second across
/// all peers. `moved`: only these stations (`""`: this one), each only the chats that moved unless `whole`.
/// `usageOf`: the usage of these stations too (read with no chats of them unless `moved` names them, or is none),
/// from `usageFrom` (default `from`) while chats keep `from`.
export type ReadOptions = { usage?: boolean; moved?: ReadonlyMap<string, Moved>; usageOf?: ReadonlySet<string>; usageFrom?: number };

/// What a build reads: this station's rows, and those of each other station of the workspace that answered
/// (`unread`, the ids of those that did not: their rows stay as they were).
export type Read = (from: number, to: number, options?: ReadOptions) => Promise<{ stations: StationRows[]; unread: string[]; valid?: () => boolean }>;

/// A row as an index keeps it.
export type IndexRow = { key: string; source: string; kind: string; rev: number; removed: boolean; json: string };

/// A chat as the Task index and the Router name it: its thread here, `<thread>@<station>` on another station.
export const chatRef = (thread: number, station?: string) => (station === undefined ? String(thread) : `${thread}@${station}`);

/// The chat a Task index ref names, as chatRef made it; null for anything else.
export function chatOf(ref: string): { thread: number; station: string | null } | null {
  const m = /^([0-9]+)(?:@(.+))?$/.exec(ref);
  const thread = m ? Number(m[1]) : NaN;
  return m && Number.isSafeInteger(thread) && thread > 0 ? { thread, station: m[2] ?? null } : null;
}

/// Who a person is, as Comma counts them: their email, so one heard in the app and in a chat app adds up to one, else
/// their name, else the station's reference.
function who(person: Json, ref: string | null): string | null {
  if (typeof person?.email === "string" && person.email !== "") return person.email;
  if (typeof person?.name === "string" && person.name !== "") return person.name;
  return ref;
}

const cut = (value: unknown, max: number): string | null => {
  if (typeof value !== "string" || value === "") return null;
  if (value.length <= max) return value;
  return [...value].slice(0, max).join("");
};

/// A chat's state as a Comma Task's status: at work, waiting for a person, done, archived.
function statusOf(chat: Json): string {
  if (chat.archived === true) return "archived";
  if (chat.state === "need_human") return "needs_review";
  if (chat.state === "all_done" || chat.state === "ended") return "done";
  return "in_progress";
}

/// Where a build reads from: the start (UTC) of the day BUILD_DAYS ago. Its first day is written whole and its rows of
/// that day no longer given are tombstoned (`apply`), so it is read whole: read from `now` less BUILD_DAYS, a build at
/// noon gave that day's afternoon alone and wrote it over the whole day's rows.
export const buildFrom = (now: number): number => Math.floor((now - BUILD_DAYS * DAY_MS) / DAY_MS) * DAY_MS;

/// Where a spending-only refresh reads usage from: yesterday's UTC midnight (two UTC days), keeping older days for the
/// hourly whole build (`buildFrom`) while avoiding 31-day scans on every minute's spend.
export const recentUsageFrom = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;

const BUILD_ROW_YIELD = 2_000;
const LOOKUP_BATCH = 500;
const KNOWN_CACHE_FLOOR = 100_000;
const utf8Bytes = (key: Uint8Array): string => Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString("utf8");
const hexBytes = (key: Uint8Array): string => Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString("hex");
const isDirectKey = (key: string): boolean => !key.includes("\uFFFD") && key.isWellFormed();

const dbSanctioned = new WeakMap<DatabaseSync, number>();
const getSanctioned = (db: DatabaseSync): number => dbSanctioned.get(db) ?? 0;
function addSanctioned(db: DatabaseSync, delta: number): number {
  const next = getSanctioned(db) + delta;
  dbSanctioned.set(db, next);
  return next;
}
const readTotalChanges = (db: DatabaseSync): number =>
  (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
const readDataVersion = (db: DatabaseSync): number =>
  (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
const readSchemaVersion = (db: DatabaseSync): number =>
  (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;

function noteOwnWrite<T>(db: DatabaseSync, fn: () => T): T {
  const before = readTotalChanges(db);
  const result = fn();
  const delta = readTotalChanges(db) - before;
  if (delta > 0) addSanctioned(db, delta);
  return result;
}

function addStatsUsageRow(
  r: Json,
  fromDay: string,
  at: string[],
  station: Json,
  people: Json,
  rows: Map<string, { kind: string; json: string }>,
): void {
  if (typeof r?.day !== "string" || typeof r?.session !== "string" || r.day < fromDay) return;
  const row = {
    day: r.day, session: r.session, thread: r.thread ?? null, person: who(typeof r.person === "string" && Object.hasOwn(people, r.person) ? people[r.person] : null, r.person ?? null), personRef: r.person ?? null,
    account: r.account ?? null, runtime: r.runtime, model: r.model ?? null, calls: r.calls, input: r.input, cacheRead: r.cacheRead,
    cacheWrite: r.cacheWrite, output: r.output, cost: r.cost ?? null, fast: r.fast === true, ...station,
  };
  // Keyed as the station groups them (usagegroups.pion: day, session, thread, person, account, runtime, model, Fast):
  // two chats of one session, or its Fast and standard calls, on one day are two rows, never one written over the other.
  const key = [SOURCE, "usage", ...at, r.day, r.session, String(r.thread ?? ""), r.person ?? "", r.account ?? "", r.runtime, r.model ?? "", r.fast === true ? "1" : "0"];
  rows.set(key.join(SEP), { kind: "usage", json: JSON.stringify(row) });
}

function addStatsChatRow(c: Json, at: string[], station: Json, rows: Map<string, { kind: string; json: string }>): void {
  if (typeof c?.thread !== "number") return;
  const row = {
    thread: c.thread, surface: c.surface ?? "unknown", title: c.title ?? "", state: c.state ?? null,
    creator: c.creator === null || c.creator === undefined ? null : who(c.creator, c.creator.ref ?? null),
    createdAt: c.createdAt ?? 0, lastActiveAt: c.lastActiveAt ?? 0, archived: c.archived === true, agents: c.agents ?? [], ...station,
  };
  rows.set([SOURCE, "task", ...at, String(c.thread)].join(SEP), { kind: "task", json: JSON.stringify(row) });
}

function fillStatsRows(given: StationRows, fromDay: string, rows: Map<string, { kind: string; json: string }>): void {
  const at = given.station === undefined ? [] : [`@${given.station}`];
  const station = given.station === undefined ? {} : { station: given.station };
  const people = given.usage?.people ?? {};
  for (const r of Array.isArray(given.usage?.rows) ? given.usage.rows : []) addStatsUsageRow(r, fromDay, at, station, people, rows);
  for (const c of given.chats) addStatsChatRow(c, at, station, rows);
}

/// One station's Stats index rows, by key.
export function statsRowsOf(given: StationRows, fromDay: string): Map<string, { kind: string; json: string }> {
  const rows = new Map<string, { kind: string; json: string }>();
  fillStatsRows(given, fromDay, rows);
  return rows;
}

/// What a Task asks of someone, as Comma takes it: Comma's bounds on whom (`waits_for`), its sentence, its card kind and its link.
const ATTENTION = ["need", "done", "failed"];
const CARD_KINDS = ["options", "text", "login", "secret", "device", "rig", "signin"];
const MAX_WAITS = 8;
const MAX_PARTICIPANTS = 32;
const MAX_ROUTER_CONNECTS = 32;
const MAX_NOTE = 300;
const MAX_URL = 500;

/// Canonical connect scope key: `<stationId>/<connectId>` when `stationId` is non-empty, else `<connectId>`.
export function connectScope(stationId: string | null | undefined, connectId: string): string {
  return typeof stationId === "string" && stationId !== "" ? `${stationId}/${connectId}` : connectId;
}

/// Whether a stored connect scope entry matches a given `(connectId, stationId)`.
export function connectMatches(entry: string, connectId: string, stationId?: string | null): boolean {
  if (entry.includes("/")) {
    return typeof stationId === "string" && stationId !== "" && entry === `${stationId}/${connectId}`;
  }
  return entry === connectId;
}

/// Validates and normalizes an optional `requester_email` from `task.say` (trimmed lowercase email, <= MAX_TEXT, no `:`).
export function validRequesterEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= MAX_TEXT && !email.includes(":") ? email : undefined;
}

/// What a chat asks of whom now as a Task index row's fields (outflow.ts attentionOf): none for an archived chat, or
/// a station from before that says nothing; who it is for each a lowercase email, distinct, at most MAX_WAITS.
function attentionFields(chat: Json): Json {
  const a = chat.attention;
  if (chat.archived === true || typeof a?.kind !== "string" || !ATTENTION.includes(a.kind)) return {};
  const waits = new Set<string>();
  for (const w of Array.isArray(a.waitsFor) ? a.waitsFor : []) {
    const email = typeof w === "string" ? w.trim().toLowerCase() : "";
    if (/^[^\s@]+@[^\s@]+$/.test(email) && email.length <= MAX_TEXT && waits.size < MAX_WAITS) waits.add(email);
  }
  const note = cut(typeof a.note === "string" ? a.note.trim() : null, MAX_NOTE);
  const card = a.kind === "need" && typeof a.card === "string" && CARD_KINDS.includes(a.card) ? a.card : null;
  return {
    attention: a.kind,
    ...(waits.size > 0 ? { waits_for: [...waits] } : {}),
    ...(note === null ? {} : { note }),
    ...(card === null ? {} : { card }),
  };
}

/// Human participants of a chat as a Task index row's `participants`: each a lowercase email, distinct, at most
/// MAX_PARTICIPANTS; absent when missing or empty after normalization.
function participantsFields(chat: Json): Json {
  if (!Array.isArray(chat.participants)) return {};
  const participants = new Set<string>();
  for (const p of chat.participants) {
    const email = typeof p === "string" ? p.trim().toLowerCase() : "";
    if (/^[^\s@]+@[^\s@]+$/.test(email) && email.length <= MAX_TEXT && participants.size < MAX_PARTICIPANTS) participants.add(email);
  }
  return participants.size > 0 ? { participants: [...participants] } : {};
}

/// Normalized connect scopes that wrote in this chat via Comma Router (`router_connects`), absent when empty/missing.
function routerConnectsFields(chat: Json): Json {
  if (!Array.isArray(chat.routerConnects)) return {};
  const connects = new Set<string>();
  for (const c of chat.routerConnects) {
    const trimmed = typeof c === "string" ? c.trim() : "";
    if (trimmed !== "" && trimmed.length <= MAX_TEXT && connects.size < MAX_ROUTER_CONNECTS) connects.add(trimmed);
  }
  return connects.size > 0 ? { router_connects: [...connects] } : {};
}

/// Per-connect participant emails recorded via `task.say` (`connect_participants`), absent when empty/missing.
function connectParticipantsFields(chat: Json): Json {
  const raw = chat.connectParticipants;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  let scopes = 0;
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    if (scopes >= MAX_ROUTER_CONNECTS) break;
    const scope = key.trim();
    if (scope === "" || scope.length > MAX_TEXT || !Array.isArray(list)) continue;
    const emails = new Set<string>();
    for (const item of list) {
      const email = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (/^[^\s@]+@[^\s@]+$/.test(email) && email.length <= MAX_TEXT && !email.includes(":") && emails.size < MAX_PARTICIPANTS) {
        emails.add(email);
      }
    }
    if (emails.size > 0) {
      out[scope] = [...emails];
      scopes++;
    }
  }
  return scopes > 0 ? { connect_participants: out } : {};
}

/// A chat's link in the app, as Comma takes one: https, at most MAX_URL.
const urlOf = (url: unknown): Json => (typeof url === "string" && url.startsWith("https://") && url.length <= MAX_URL ? { url } : {});

function addTaskRow(c: Json, stationId: string | undefined, rows: Map<string, { kind: string; json: string }>): void {
  if (typeof c?.thread !== "number") return;
  const ref = chatRef(c.thread, stationId);
  const agent = Array.isArray(c.agents) ? c.agents[0] : undefined;
  const row = {
    task: ref, title: cut(c.title, MAX_TITLE) ?? "", status: statusOf(c), surface: c.surface ?? "unknown",
    created_by: cut(c.creator === null || c.creator === undefined ? null : who(c.creator, c.creator.ref ?? null), MAX_TEXT),
    created_at: c.createdAt ?? 0, last_activity_at: c.lastActiveAt ?? c.createdAt ?? 0,
    runtime: cut(agent?.runtime, 40), model: cut(agent?.model, 120), ...(stationId === undefined ? {} : { station: stationId }),
    ...attentionFields(c), ...urlOf(c.url), ...(c.router === true ? { router: true } : {}), ...participantsFields(c),
    ...routerConnectsFields(c), ...connectParticipantsFields(c),
  };
  rows.set(ref, { kind: "task", json: JSON.stringify(row) });
}

function fillTaskRows(given: StationRows, rows: Map<string, { kind: string; json: string }>): void {
  for (const c of given.chats) addTaskRow(c, given.station, rows);
}

/// One station's Task index rows, by their chat's ref: what Comma lists of a Task, never its messages.
export function taskRowsOf(given: StationRows): Map<string, { kind: string; json: string }> {
  const rows = new Map<string, { kind: string; json: string }>();
  fillTaskRows(given, rows);
  return rows;
}

/// An index Comma keeps a copy of: rows numbered by `rev` within an `epoch`, a row gone leaving a tombstone until
/// every connection's Comma holds it.
export class RevIndex {
  readonly #db: DatabaseSync;
  readonly #name: string;
  readonly #listeners = new Set<() => void>();
  /// What each connection's Comma holds: tombstones go once every one holds them.
  readonly #held = new Map<string | symbol, number>();
  #guarded = false;
  #cacheDataVersion = -1;
  #cacheSchemaVersion = -1;
  #cacheRev = -1;
  #cacheTotalChanges = -1;
  #cacheSanctioned = -1;
  #txPending = false;
  #complete = false;
  #orderDirty = false;
  #maxRowid = 0n;
  readonly #known = new Map<string, { rowid: bigint; keyBytes: Uint8Array | null; json: string }>();
  readonly ready: Promise<void>;

  constructor(db: DatabaseSync, name: string, ready: Promise<void> = Promise.resolve()) {
    this.#db = db;
    this.#name = name;
    this.ready = ready;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${name} (key TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, rev INTEGER NOT NULL,
        json TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS ${name}_rev ON ${name} (rev);`);
  }

  invalidateCache(): void {
    this.#cacheDataVersion = -1;
    this.#cacheSchemaVersion = -1;
    this.#cacheRev = -1;
    this.#cacheTotalChanges = -1;
    this.#cacheSanctioned = -1;
    this.#txPending = false;
    this.#complete = false;
    this.#orderDirty = false;
    this.#maxRowid = 0n;
    this.#known.clear();
  }

  /// Marks a cache populated inside a caller-managed transaction as committed. If `write()` ran inside a transaction
  /// that never calls `commitCache()` (for example after an external `ROLLBACK`), the next `write()` invalidates.
  commitCache(): void {
    if (!this.#txPending) return;
    if ((readTotalChanges(this.#db) - this.#cacheTotalChanges) !== (getSanctioned(this.#db) - this.#cacheSanctioned)) {
      this.invalidateCache();
      return;
    }
    this.#txPending = false;
  }

  /// Install after the old process exits: taking a schema write lock during startup could prevent handover itself.
  /// Once installed, the persistent trigger also records tombstones pruned by an older binary after a downgrade.
  #guardPrunes(): void {
    if (this.#guarded) return;
    const name = this.#name;
    this.#db.exec(`CREATE TRIGGER IF NOT EXISTS ${name}_pruned AFTER DELETE ON ${name}
      WHEN OLD.removed = 1 AND OLD.rev > COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = '${name}.pruned'), 0)
      BEGIN
        INSERT INTO meta (key, value) VALUES ('${name}.pruned', CAST(OLD.rev AS TEXT))
          ON CONFLICT (key) DO UPDATE SET value = excluded.value;
      END;`);
    this.#guarded = true;
  }

  epoch(): string {
    let epoch = this.#meta("epoch");
    if (epoch === null) {
      epoch = randomBytes(16).toString("hex");
      noteOwnWrite(this.#db, () => this.#setMeta("epoch", epoch!));
    }
    // Earlier senders truncated the NUL-delimited stats keys. A new wire epoch makes Comma rebuild its copy, while
    // an older process still handing over continues to see its own epoch in the shared database.
    // Earlier versions did not keep the prune floor. Reset their copies once, including any already missing a delete.
    return this.#name === "stats_index" ? `${epoch}.keys1.gc1` : `${epoch}.gc1`;
  }

  rev(): number {
    return Number(this.#meta("rev") ?? 0);
  }

  /// The rows of these keys that are not removed (a build's candidates to remove).
  activeRows(keys: readonly string[]): { key: Uint8Array; json: string }[] {
    const out: { key: Uint8Array; json: string }[] = [];
    for (let off = 0; off < keys.length; off += LOOKUP_BATCH) {
      const slice = keys.slice(off, off + LOOKUP_BATCH);
      const stmt = this.#db.prepare(`SELECT CAST(key AS BLOB) AS key, json FROM ${this.#name} WHERE removed = 0 AND key IN (${slice.map(() => "?").join(",")})`);
      out.push(...(stmt.all(...slice) as { key: Uint8Array; json: string }[]));
    }
    return out;
  }

  since(since: number, limit: number, omitRemovedBodies = false): IndexRow[] {
    // The built-in wire encoders never use a removed row's old body. Other readers still receive it.
    const body = omitRemovedBodies ? "CASE WHEN removed IS NOT 0 THEN '' ELSE json END AS json" : "json";
    return (this.#db.prepare(`SELECT CAST(key AS BLOB) AS key, source, kind, rev, removed, ${body} FROM ${this.#name} WHERE rev > ? ORDER BY rev LIMIT ?`).all(since, limit) as Json[]).map((r) => ({
      key: Buffer.from(r.key).toString("utf8"), source: r.source, kind: r.kind, rev: r.rev, removed: r.removed !== 0, json: r.json,
    }));
  }

  /// What connection `host`'s Comma holds now; tombstones every one holds go.
  held(host: string | symbol, through: number): void {
    this.#guardPrunes();
    this.#held.set(host, through);
    const throughAll = Math.min(...this.#held.values());
    // The trigger records the highest tombstone actually removed in the same statement's transaction, including
    // deletes from older processes. Avoid a separate search of all acknowledged rows when there is nothing to delete.
    noteOwnWrite(this.#db, () => {
      this.#db.prepare(`DELETE FROM ${this.#name} WHERE removed = 1 AND rev <= ?`).run(throughAll);
    });
  }

  /// A socket is a distinct reader even when it is replacing a previous socket of the same connect.
  following(): symbol { this.#guardPrunes(); const token = Symbol(); this.#held.set(token, 0); return token; }
  observed(token: symbol, through: number): void { if (this.#held.has(token)) this.#held.set(token, through); }

  /// Greatest revision of a tombstone already pruned; it survives disconnected senders and process restarts.
  pruned(): number { return Number(this.#meta("pruned") ?? 0); }

  /// Capture the floor, revision and page rows in one snapshot; callers encode only after the snapshot is released.
  snapshot<T>(read: () => T): T {
    this.#db.exec("SAVEPOINT comma_index_page");
    try { return read(); } finally { this.#db.exec("RELEASE comma_index_page"); }
  }

  /// A connection gone: what it held no longer keeps tombstones.
  gone(host: string | symbol): void {
    this.#held.delete(host);
  }

  listen(changed: () => void): () => void {
    this.#listeners.add(changed);
    return () => void this.#listeners.delete(changed);
  }

  /// The rows `given`, written where they changed; a row not given is tombstoned where `drop` says. Inside the
  /// caller's transaction; how many rows changed.
  write(given: Map<string, { kind: string; json: string }>, drop: (row: Json) => boolean,
    candidates?: () => { key: Uint8Array; json: string }[]): number {
    let rev = this.rev();
    const dv = readDataVersion(this.#db);
    const sv = readSchemaVersion(this.#db);
    const tcBefore = readTotalChanges(this.#db);
    const sanctionedBefore = getSanctioned(this.#db);
    if (
      this.#txPending
      || this.#cacheDataVersion !== dv
      || this.#cacheSchemaVersion !== sv
      || this.#cacheRev !== rev
      || this.#cacheTotalChanges < 0
      || (tcBefore - this.#cacheTotalChanges) !== (sanctionedBefore - this.#cacheSanctioned)
    ) {
      this.invalidateCache();
    }

    let changed = 0;
    let put: ReturnType<DatabaseSync["prepare"]> | null = null;
    const putStmt = () => (put ??= this.#db.prepare(
      `INSERT INTO ${this.#name} (key, source, kind, rev, json, removed) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (key) DO UPDATE SET rev = excluded.rev, json = excluded.json, removed = 0`,
    ));
    let getRowid: ReturnType<DatabaseSync["prepare"]> | null = null;
    const readRowid = (key: string): bigint => {
      if (getRowid === null) {
        getRowid = this.#db.prepare(`SELECT rowid AS id FROM ${this.#name} WHERE key = ?`);
        getRowid.setReadBigInts(true);
      }
      return (getRowid.get(key) as { id: bigint }).id;
    };
    let tombstone: ReturnType<DatabaseSync["prepare"]> | null = null;
    const tombstoneStmt = () => (tombstone ??= this.#db.prepare(`UPDATE ${this.#name} SET removed = 1, rev = ? WHERE key = CAST(? AS TEXT)`));
    const finishCache = () => {
      const tcAfter = readTotalChanges(this.#db);
      const sanctionedAfter = addSanctioned(this.#db, tcAfter - tcBefore);
      this.#cacheDataVersion = dv;
      this.#cacheSchemaVersion = sv;
      this.#cacheRev = rev;
      this.#cacheTotalChanges = tcAfter;
      this.#cacheSanctioned = sanctionedAfter;
      this.#txPending = Boolean(this.#db.isTransaction);
    };

    try {
      let allGivenDirect = true;
      for (const key of given.keys()) {
        if (!isDirectKey(key)) { allGivenDirect = false; break; }
      }

      // Warm complete-table fast path (e.g. steady-state task_index): 0 table scans (only PK rowid lookups on newly added keys).
      if (this.#complete && candidates === undefined && allGivenDirect) {
        for (const [key, row] of given) {
          const cur = this.#known.get(key);
          if (cur !== undefined && cur.json === row.json) continue;
          putStmt().run(key, SOURCE, row.kind, ++rev, row.json);
          changed++;
          if (cur !== undefined) {
            cur.json = row.json;
          } else {
            const rowid = readRowid(key);
            if (rowid < this.#maxRowid) this.#orderDirty = true;
            else this.#maxRowid = rowid;
            this.#known.set(key, { rowid, keyBytes: null, json: row.json });
          }
        }
        if (this.#known.size > given.size) {
          if (this.#orderDirty) {
            const ordered = [...this.#known.entries()].sort((a, b) => (a[1].rowid < b[1].rowid ? -1 : a[1].rowid > b[1].rowid ? 1 : 0));
            this.#known.clear();
            for (const [k, v] of ordered) this.#known.set(k, v);
            this.#orderDirty = false;
          }
          for (const [key, entry] of this.#known) {
            if (given.has(key)) continue;
            if (!drop(JSON.parse(entry.json))) continue;
            tombstoneStmt().run(++rev, entry.keyBytes ?? Buffer.from(key, "utf8"));
            this.#known.delete(key);
            changed++;
          }
        }
        if (changed > 0) this.#setMeta("rev", String(rev));
        finishCache();
        return changed;
      }

      // Cold or scoped path: read active candidates before writing so unchanged rows compare in memory.
      // Rows not in `given` are untouched by `put`, so the tombstone candidate set and rowid order are identical.
      let kept: { key: Uint8Array; json: string }[];
      let allKeptDirect = true;
      const keptDecoded: (string | null)[] = [];
      if (candidates === undefined) {
        this.#known.clear();
        this.#complete = false;
        this.#orderDirty = false;
        this.#maxRowid = 0n;
        const scanStmt = this.#db.prepare(`SELECT rowid AS id, CAST(key AS BLOB) AS key, json FROM ${this.#name} WHERE removed = 0 ORDER BY rowid`);
        scanStmt.setReadBigInts(true);
        const rows = scanStmt.all() as { id: bigint; key: Uint8Array; json: string }[];
        kept = rows;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          const dk = utf8Bytes(row.key);
          if (dk.includes("\uFFFD")) {
            keptDecoded.push(null);
            allKeptDirect = false;
          } else {
            keptDecoded.push(dk);
            this.#known.set(dk, { rowid: row.id, keyBytes: row.key, json: row.json });
            if (row.id > this.#maxRowid) this.#maxRowid = row.id;
          }
        }
      } else {
        kept = candidates();
        for (let i = 0; i < kept.length; i++) {
          const row = kept[i]!;
          const dk = utf8Bytes(row.key);
          if (dk.includes("\uFFFD")) {
            keptDecoded.push(null);
            allKeptDirect = false;
          } else {
            keptDecoded.push(dk);
            const prev = this.#known.get(dk);
            if (prev !== undefined) {
              prev.keyBytes = row.key;
              prev.json = row.json;
            } else {
              this.#known.set(dk, { rowid: 0n, keyBytes: row.key, json: row.json });
            }
          }
        }
      }

      let get: ReturnType<DatabaseSync["prepare"]> | null = null;
      if (candidates !== undefined && given.size > 0) {
        // `candidates()` may omit active rows (e.g. stats task rows or chats-only builds); batch-lookup only uncached ones.
        const missing: string[] = [];
        for (const key of given.keys()) {
          if (isDirectKey(key) && !this.#known.has(key)) missing.push(key);
        }
        if (missing.length > 0) {
          let batchStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
          const placeholders = (n: number) => Array(n).fill("?").join(",");
          for (let off = 0; off < missing.length; off += LOOKUP_BATCH) {
            const end = Math.min(off + LOOKUP_BATCH, missing.length);
            const size = end - off;
            if (size <= 8) {
              get ??= this.#db.prepare(`SELECT json, removed FROM ${this.#name} WHERE key = ?`);
              for (let i = off; i < end; i++) {
                const key = missing[i]!;
                const had = get.get(key) as { json: string; removed: number } | undefined;
                if (had !== undefined && had.removed === 0) {
                  this.#known.set(key, { rowid: 0n, keyBytes: null, json: had.json });
                }
              }
              continue;
            }
            const stmt = size === LOOKUP_BATCH
              ? (batchStmt ??= this.#db.prepare(`SELECT CAST(key AS BLOB) AS key, json FROM ${this.#name} WHERE removed = 0 AND key IN (${placeholders(LOOKUP_BATCH)})`))
              : this.#db.prepare(`SELECT CAST(key AS BLOB) AS key, json FROM ${this.#name} WHERE removed = 0 AND key IN (${placeholders(size)})`);
            const slice = missing.slice(off, end);
            for (const r of stmt.all(...slice) as { key: Uint8Array; json: string }[]) {
              this.#known.set(utf8Bytes(r.key), { rowid: 0n, keyBytes: r.key, json: r.json });
            }
          }
        }
      }

      const trackComplete = candidates === undefined && allKeptDirect && allGivenDirect;
      let fallbackHex: Set<string> | null = null;
      for (const [key, row] of given) {
        if (!isDirectKey(key)) {
          fallbackHex ??= new Set();
          fallbackHex.add(Buffer.from(key).toString("hex"));
          get ??= this.#db.prepare(`SELECT json, removed FROM ${this.#name} WHERE key = ?`);
          const had = get.get(key) as { json: string; removed: number } | undefined;
          if (had !== undefined && had.removed === 0 && had.json === row.json) continue;
          putStmt().run(key, SOURCE, row.kind, ++rev, row.json);
          changed++;
          continue;
        }
        const cur = this.#known.get(key);
        if (cur !== undefined && cur.json === row.json) continue;
        putStmt().run(key, SOURCE, row.kind, ++rev, row.json);
        changed++;
        if (cur !== undefined) {
          cur.json = row.json;
        } else if (trackComplete) {
          const rowid = readRowid(key);
          if (rowid < this.#maxRowid) this.#orderDirty = true;
          else this.#maxRowid = rowid;
          this.#known.set(key, { rowid, keyBytes: null, json: row.json });
        } else {
          this.#known.set(key, { rowid: 0n, keyBytes: null, json: row.json });
        }
      }

      for (let i = 0; i < kept.length; i++) {
        const k = kept[i]!;
        const dk = keptDecoded[i];
        if (dk !== null ? given.has(dk) : (fallbackHex !== null && fallbackHex.has(hexBytes(k.key)))) continue;
        if (!drop(JSON.parse(k.json))) continue;
        tombstoneStmt().run(++rev, k.key);
        if (dk !== null) this.#known.delete(dk);
        changed++;
      }

      if (changed > 0) this.#setMeta("rev", String(rev));
      this.#complete = trackComplete;
      if (!this.#complete && this.#known.size > Math.max(given.size * 2, KNOWN_CACHE_FLOOR)) {
        for (const key of this.#known.keys()) {
          if (!given.has(key)) this.#known.delete(key);
        }
      }
      finishCache();
      return changed;
    } catch (e) {
      this.invalidateCache();
      throw e;
    }
  }

  /// Tells those listening, after the transaction that changed it.
  changed(): void {
    for (const l of this.#listeners) l();
  }

  #meta(key: string): string | null {
    return (this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(`${this.#name}.${key}`) as { value: string } | undefined)?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.#db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(`${this.#name}.${key}`, value);
  }
}

/// Tells when the agents spent here (`fast` false) or chats moved (`fast`, with what moved when it is known: none, every
/// chat of every station), until the function it answers is called.
export type Changes = (changed: (fast?: boolean, moved?: MovedSaid) => void) => () => void;

export type UnreadRetryOptions = {
  baseMs?: number;
  maxMs?: number;
  maxAttempts?: number;
  after?: (ms: number, f: () => void) => () => void;
};

export class CommaStats {
  readonly #db: DatabaseSync;
  /// The Stats index and the Task index.
  readonly stats: RevIndex;
  readonly tasks: RevIndex;
  #building: Promise<void> | null = null;
  #again = false;
  #againUsage = false;
  #stops: (() => void)[] | null = null;
  #nudge: ((moved?: MovedSaid) => void) | null = null;
  #closed = false;
  #stopRetry: (() => void) | null = null;
  #stopUnreadRetry: (() => void) | null = null;
  #unreadRetryAttempts = 0;
  #hasUnread = false;
  #unreadNeedsUsage = false;
  readonly #retryMs: number;
  readonly #retryMaxMs: number;
  readonly #retryMaxAttempts: number;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #read: Read;
  readonly #changes: Changes;
  /// What moved since the build under way began, by station (`""`: this one); `#movedAll`: of every station;
  /// `#spent`: the stations whose spending changed.
  #moved = new Map<string, Moved>();
  #movedAll = false;
  #spent = new Set<string>();

  /// `changes`: tells when the agents spent or a chat moved, until the function it answers is called. `busyMs`: how long
  /// a statement waits for another's write before it is refused (`BUSY_MS`; a test holding the database's lock to see
  /// what is tried again gives less, each try else 5 s of its time).
  constructor(path: string, read: Read, changes: Changes, ready: Promise<void> = Promise.resolve(), busyMs = BUSY_MS, retry: UnreadRetryOptions = {}) {
    this.#read = read;
    this.#changes = changes;
    this.#retryMs = retry.baseMs ?? UNREAD_RETRY_MS;
    this.#retryMaxMs = retry.maxMs ?? UNREAD_RETRY_MAX_MS;
    this.#retryMaxAttempts = retry.maxAttempts ?? UNREAD_RETRY_MAX_ATTEMPTS;
    this.#after = retry.after ?? ((ms, f) => wall.after(ms, f));
    // Shared with the process serving as a new one starts beside it (a handover): another's write waited for, as the
    // store's is, not refused at once ("database is locked" stopped a station's next process as it made this).
    this.#db = new DatabaseSync(path, { timeout: busyMs });
    this.#db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.stats = new RevIndex(this.#db, "stats_index", ready);
    this.tasks = new RevIndex(this.#db, "task_index", ready);
    this.#db.exec("CREATE TABLE IF NOT EXISTS said (key TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  /// The message the Router's write `key` made here, if it made one: asked again, it is the same one.
  said(key: string): number | null {
    return (this.#db.prepare("SELECT n FROM said WHERE key = ?").get(key) as { n: number } | undefined)?.n ?? null;
  }

  /// A Task's current title, if it is in the index. A removed Task has no title for the Router.
  taskTitle(ref: string): Json {
    const row = this.#db.prepare("SELECT CAST(key AS BLOB) AS key, json FROM task_index WHERE key = ? AND rev > 0 AND removed = 0").get(ref) as { key: Uint8Array; json: string } | undefined;
    // The binding of an unpaired surrogate becomes U+FFFD; the ordered reader compared the decoded key to ref.
    return row === undefined || Buffer.from(row.key).toString("utf8") !== ref ? "" : JSON.parse(row.json).title;
  }

  /// Remembers what `key` made, for BUILD_DAYS (a write asked again later than that is not one Comma retries).
  remember(key: string, n: number): void {
    const now = wall.now();
    noteOwnWrite(this.#db, () => {
      this.#db.prepare("INSERT INTO said (key, n, at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING").run(key, n, now);
      this.#db.prepare("DELETE FROM said WHERE at < ?").run(now - BUILD_DAYS * DAY_MS);
    });
  }

  /// The directories the indexes are kept in (`at`'s and `inWorkspace`'s), made once off the main thread before either.
  static async makeDirs(data: string): Promise<void> {
    await mkdir(data, { recursive: true });
    await mkdir(join(data, "comma-indexes"), { recursive: true, mode: 0o700 });
  }

  static at(data: string, read: Read, changes: Changes, ready?: Promise<void>, busyMs?: number, retry?: UnreadRetryOptions): CommaStats {
    return new CommaStats(join(data, "comma-stats.db"), read, changes, ready, busyMs, retry);
  }

  /// A workspace's index is never taken from the old, unscoped index: its owner is not known after a home change.
  static inWorkspace(data: string, workspace: string, read: Read, changes: Changes, retry?: UnreadRetryOptions): CommaStats {
    const dir = join(data, "comma-indexes");
    // Preserve JavaScript's whole string, including lone surrogates, rather than folding them to U+FFFD in UTF-8.
    const name = createHash("sha256").update(workspace, "utf16le").digest("hex");
    return new CommaStats(join(dir, `${name}.db`), read, changes, undefined, undefined, retry);
  }

  /// Once Comma is connected first: builds now, a second after a chat moves (chats only, skipping 31-day usage),
  /// a minute after spending changes here (this station's usage alone), and every hour (with usage), until close.
  start(): void {
    if (this.#closed || this.#stops !== null) return;
    let chatsSettle: (() => void) | null = null;
    let usageSettle: (() => void) | null = null;
    const schedule = (fast = false, moved?: MovedSaid) => {
      if (fast === true) {
        this.#note(moved);
        if (chatsSettle !== null) return;
        chatsSettle = this.#after(FAST_SETTLE_MS, () => { // timer: burst debouncing
          chatsSettle = null;
          if (!this.#unreadNeedsUsage) this.#unreadRetryAttempts = 0;
          this.build(false);
        });
        return;
      }
      if (usageSettle !== null) return;
      usageSettle = this.#after(SETTLE_MS, () => { // timer: burst debouncing
        usageSettle = null;
        chatsSettle?.();
        chatsSettle = null;
        // (a whole build's retries, spent on a station not answering, are not begun again by this one's spending)
        if (!this.#unreadNeedsUsage) this.#unreadRetryAttempts = 0;
        this.#spent.add("");
        this.build(false);
      });
    };
    const stopChanges = this.#changes(schedule);
    this.#nudge = (moved) => schedule(true, moved);
    const tick = () => {
      chatsSettle?.();
      chatsSettle = null;
      usageSettle?.();
      usageSettle = null;
      this.#unreadRetryAttempts = 0;
      this.build(true);
      hourly = this.#after(EVERY_MS, tick); // timer: fallback periodic sync
    };
    let hourly = this.#after(EVERY_MS, tick); // timer: fallback periodic sync
    this.#stops = [stopChanges, () => chatsSettle?.(), () => usageSettle?.(), () => hourly()];
    this.build(true);
  }

  /// Schedules a fast chats-only build once started (for peer chat-change pushes): of what moved, when it is said.
  nudge(moved?: MovedSaid): void {
    this.#nudge?.(moved);
  }

  /// Keeps what moved for the next chats-only build: none said, every chat of every station; a station's with neither
  /// chats nor sessions, every chat of it; and the station whose spending it says changed.
  #note(moved?: MovedSaid): void {
    if (moved === undefined) { this.#movedAll = true; return; }
    const at = moved.station ?? "";
    if (moved.usage === true) this.#spent.add(at);
    let m = this.#moved.get(at);
    if (m === undefined) { m = { threads: new Set(), sessions: new Set(), whole: false }; this.#moved.set(at, m); }
    noteMoved(m, moved);
  }

  /// What moved since it was last taken, now taken.
  #takeMoved(): { all: boolean; by: Map<string, Moved>; spent: Set<string> } {
    const taken = { all: this.#movedAll, by: this.#moved, spent: this.#spent };
    this.#movedAll = false;
    this.#moved = new Map();
    this.#spent = new Set();
    return taken;
  }

  /// What a build took and did not read, kept again for the next one.
  #keepMoved(all: boolean, by: ReadonlyMap<string, Moved>, spent: Iterable<string> = []): void {
    if (all) this.#movedAll = true;
    for (const at of spent) this.#spent.add(at);
    for (const [at, m] of by) {
      if (m.whole) { this.#note({ station: at === "" ? undefined : at }); continue; }
      this.#note({ ...(at === "" ? {} : { station: at }), threads: [...m.threads], sessions: [...m.sessions] });
    }
  }

  /// Rebuilds immediately when the previous build left peers unread or failed (for example on Comma reconnect).
  rebuildIfUnread(): void {
    if (this.#closed || !this.#hasUnread) return;
    this.#unreadRetryAttempts = 0;
    this.#stopUnreadRetry?.();
    this.#stopUnreadRetry = null;
    this.build(this.#unreadNeedsUsage);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#nudge = null;
    this.#stopRetry?.();
    this.#stopUnreadRetry?.();
    this.#stopUnreadRetry = null;
    for (const stop of this.#stops ?? []) stop();
    this.#stops = null;
    this.#db.close();
  }

  /// A build, after the one under way when there is one. `includeUsage`: false for 1-second chat/read refreshes and
  /// a station's spending, which read only the chats that moved and the usage of the stations whose spending changed,
  /// keeping every other usage row untouched.
  build(includeUsage = true): void {
    if (this.#closed) return;
    if (this.#building !== null) {
      this.#again = true;
      if (includeUsage) this.#againUsage = true;
      return;
    }
    if (includeUsage || !this.#unreadNeedsUsage) {
      this.#stopUnreadRetry?.();
      this.#stopUnreadRetry = null;
    }
    const now = wall.now();
    const from = buildFrom(now);
    // Unknown changes and full usage builds cover all stations. Otherwise each station has its own key limit.
    const taken = this.#takeMoved();
    let moved: Map<string, Moved> | undefined;
    const usageOf = includeUsage || taken.spent.size === 0 ? undefined : taken.spent;
    if (!includeUsage && !taken.all && (taken.by.size > 0 || usageOf !== undefined)) {
      // A station said to have moved nothing (keys, none of them) is not read for its chats; nothing left to read,
      // nothing is built. One never noted (a retry, `rebuildIfUnread`) is read whole.
      const by = new Map([...taken.by].filter(([, m]) => m.whole || m.threads.size + m.sessions.size > 0));
      if (by.size === 0 && usageOf === undefined) return;
      moved = by;
    }
    const usageFrom = !includeUsage && usageOf !== undefined ? recentUsageFrom(now) : from;
    this.#building = this.#read(from, now, {
      usage: includeUsage,
      ...(moved === undefined ? {} : { moved }),
      ...(usageOf === undefined ? {} : { usageOf, usageFrom }),
    })
      .then(async ({ stations, unread, valid }) => {
        await this.#applyBuild(stations, unread, usageFrom, valid, includeUsage, moved);
        if (this.#closed || (valid !== undefined && !valid())) return;
        // A station not read this time is read again: what moved of it, or all of it after a build of every station's
        // chats; its spending, when that was what was read of it.
        for (const at of unread) {
          const m = moved === undefined ? { threads: new Set<number>(), sessions: new Set<string>(), whole: true } : moved.get(at);
          this.#keepMoved(false, m === undefined ? new Map() : new Map([[at, m]]), usageOf?.has(at) === true ? [at] : []);
        }
        if (unread.length > 0) {
          this.#hasUnread = true;
          if (includeUsage) this.#unreadNeedsUsage = true;
          this.#scheduleUnreadRetry(unread.length);
        } else if (includeUsage) {
          this.#hasUnread = false;
          this.#unreadNeedsUsage = false;
          this.#unreadRetryAttempts = 0;
        } else if (!this.#unreadNeedsUsage) {
          this.#hasUnread = false;
          this.#unreadRetryAttempts = 0;
        } else if (this.#stopUnreadRetry === null) {
          this.#scheduleUnreadRetry();
        }
      })
      .catch((e) => {
        log.info("comma", "the statistics were not read this time", { error: (e as Error).message });
        if (!this.#closed) {
          this.#keepMoved(taken.all, taken.by, usageOf ?? []);
          this.#hasUnread = true;
          if (includeUsage) this.#unreadNeedsUsage = true;
          this.#scheduleUnreadRetry();
        }
      })
      .finally(() => {
        this.#building = null;
        if (this.#again && !this.#closed) {
          const nextUsage = this.#againUsage;
          this.#again = false;
          this.#againUsage = false;
          this.build(nextUsage);
        }
      });
  }

  #scheduleUnreadRetry(unreadCount?: number): void {
    if (this.#closed || this.#stops === null || this.#again) return;
    if (this.#unreadRetryAttempts >= this.#retryMaxAttempts) return;
    const delay = Math.min(this.#retryMs * (2 ** this.#unreadRetryAttempts), this.#retryMaxMs);
    this.#unreadRetryAttempts++;
    if (unreadCount !== undefined) {
      log.info("comma", "some workspace stations could not be read; retrying", { unread: unreadCount, retryInMs: delay });
    }
    this.#stopUnreadRetry?.();
    this.#stopUnreadRetry = this.#after(delay, () => { // timer: retry unread peer read with backoff
      this.#stopUnreadRetry = null;
      this.build(this.#unreadNeedsUsage);
    });
  }

  /// Settles once the build under way (tests).
  async settled(): Promise<void> {
    while (this.#building !== null) await this.#building;
  }

  async #buildRows(stations: StationRows[], from: number, valid: () => boolean): Promise<{ fromDay: string; stats: Map<string, { kind: string; json: string }>; tasks: Map<string, { kind: string; json: string }> } | null> {
    const fromDay = new Date(Math.floor(from / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
    const stats = new Map<string, { kind: string; json: string }>();
    const tasks = new Map<string, { kind: string; json: string }>();
    let processed = 0;
    const maybeYield = async (): Promise<boolean> => {
      if (++processed < BUILD_ROW_YIELD) return true;
      processed = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return !this.#closed && valid();
    };
    for (const s of stations) {
      const at = s.station === undefined ? [] : [`@${s.station}`];
      const station = s.station === undefined ? {} : { station: s.station };
      const people = s.usage?.people ?? {};
      for (const r of Array.isArray(s.usage?.rows) ? s.usage.rows : []) {
        addStatsUsageRow(r, fromDay, at, station, people, stats);
        if (!(await maybeYield())) return null;
      }
      for (const c of s.chats) {
        addStatsChatRow(c, at, station, stats);
        addTaskRow(c, s.station, tasks);
        if (!(await maybeYield())) return null;
      }
    }
    return { fromDay, stats, tasks };
  }

  // Prepare only as a build needs it. Each batch commits and yields so a first build on an old database does not
  // parse its whole history in one turn; another station's older writer is followed by the index's triggers.
  // A build of some stations' spending (not `includeUsage`) writes usage rows of those alone (`spentBy`).
  async #applyBuild(stations: StationRows[], unread: string[], from: number, valid: () => boolean = () => true, includeUsage = true, moved?: ReadonlyMap<string, Moved>): Promise<void> {
    const built = await this.#buildRows(stations, from, valid);
    const gone = moved === undefined ? undefined : this.#goneOf(stations, unread);
    const spentBy = includeUsage ? undefined : new Set(stations.filter((s) => s.usage !== undefined).map((s) => s.station ?? ""));
    const withUsage = spentBy === undefined || spentBy.size > 0;
    if (built === null || this.#closed || !valid()) return;
    let installed = false;
    let retryMs = 25;
    let version: number | null = null;
    let activeTurns = 0;
    while (!this.#closed && valid()) {
      try {
        if (!withUsage) {
          if (!valid()) return;
          if (this.#apply(built, unread, false, 0, false, gone) !== null) return;
        } else {
          if (!installed) { noteOwnWrite(this.#db, () => installStatsAge(this.#db)); installed = true; }
          const ready = statsAgeReady(this.#db, 0) || noteOwnWrite(this.#db, () => statsAgeStep(this.#db)).done;
          // Apply as soon as a batch has caught up. Yielding here would let a steady older writer dirty one row on
          // every turn and keep the build waiting even though each batch had finished all of its work.
          let dirtyLimit: number | null = 0;
          if (!ready && statsAgeReady(this.#db, null)) {
            const current = (this.#db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
            activeTurns = version !== null && current !== version ? activeTurns + 1 : 0;
            version = current;
            // Unchanged old rows still use the index; a sustained writer's remaining dirty rows are read as before.
            if (activeTurns >= ACTIVE_REPAIR_TURNS) dirtyLimit = null;
          } else if (!ready) { version = null; activeTurns = 0; }
          // A read can become obsolete while the age index is prepared over several turns.
          if (!valid()) return;
          if ((ready || dirtyLimit === null) && this.#apply(built, unread, true, dirtyLimit, true, gone, spentBy) !== null) return;
        }
        retryMs = 25;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (code === undefined || ((code & 0xff) !== 5 && (code & 0xff) !== 6)) throw error;
        // A previous station can still have the database locked during handover. Retrying the finite work after a
        // backoff keeps that lock from making this build silently disappear.
        await new Promise<void>((resolve) => {
          const finish = () => { this.#stopRetry = null; resolve(); };
          const stop = wall.after(retryMs, finish);
          this.#stopRetry = () => { stop(); finish(); };
        });
        retryMs = Math.min(retryMs * 2, 2_000);
      }
    }
  }

  /// The stations' rows from the day of `from` on, written where they changed. A usage row of those days no longer
  /// given is tombstoned (unless `includeUsage` is false), and so is a chat no longer among them, but not one of a
  /// station not read this time. How many rows of each index changed.
  apply(stations: StationRows[], unread: string[], from: number, includeUsage = true): { stats: number; tasks: number } {
    const fromDay = new Date(Math.floor(from / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
    const stats = new Map<string, { kind: string; json: string }>();
    const tasks = new Map<string, { kind: string; json: string }>();
    for (const s of stations) {
      fillStatsRows(s, fromDay, stats);
      fillTaskRows(s, tasks);
    }
    return this.#apply({ fromDay, stats, tasks }, unread, false, 0, includeUsage)!;
  }

  /// What a build of some stations (`moved`) takes away of the Task index: each station read whole, every chat of it not
  /// given; each read by key, the chats it says are gone. `candidates`: the Task rows that could go, when none was read
  /// whole (else every row is looked at).
  #goneOf(stations: StationRows[], unread: string[]): { drop: (row: Json) => boolean; candidates?: () => { key: Uint8Array; json: string }[] } {
    const skipped = new Set(unread);
    const byStation = new Map<string, StationRows>();
    for (const s of stations) byStation.set(s.station ?? "", s);
    const refs = new Set<string>();
    let whole = false;
    for (const s of stations) {
      if (s.gone === undefined) { whole = true; continue; }
      for (const t of s.gone) refs.add(chatRef(t, s.station));
    }
    const drop = (row: Json) => {
      const at = typeof row?.station === "string" ? row.station : "";
      if (skipped.has(at)) return false;
      const s = byStation.get(at);
      if (s === undefined) return false;
      return s.gone === undefined || refs.has(row.task);
    };
    return whole ? { drop } : { drop, candidates: () => this.tasks.activeRows([...refs]) };
  }

  /// `spentBy`: the stations whose usage was read, when not every station's was: a usage row of another is kept.
  #apply(built: { fromDay: string; stats: Map<string, { kind: string; json: string }>; tasks: Map<string, { kind: string; json: string }> }, unread: string[], indexed: boolean, dirtyLimit: number | null = 0, includeUsage = true,
    gone?: { drop: (row: Json) => boolean; candidates?: () => { key: Uint8Array; json: string }[] }, spentBy?: ReadonlySet<string>): { stats: number; tasks: number } | null {
    const { fromDay, stats, tasks } = built;
    const skipped = new Set(unread);
    const read = (row: Json) => !skipped.has(row.station ?? "");
    const usageRead = spentBy === undefined ? read : (row: Json) => spentBy.has(row.station ?? "");
    let changed = { stats: 0, tasks: 0 };
    // (the write taken first: begun deferred, its read then write was refused at once while the process beside it wrote)
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck in this transaction's snapshot. If preparation is no longer usable, classify again without writing a
      // partial build; any dirty rows allowed here are included and checked by the original predicate.
      if (includeUsage && indexed && !statsAgeReady(this.#db, dirtyLimit)) {
        this.#db.exec("ROLLBACK");
        return null;
      }
      changed = {
        stats: includeUsage
          ? this.stats.write(stats, (row) => row.day !== undefined && row.day >= fromDay && usageRead(row),
              indexed ? () => statsAgeCandidates(this.#db, fromDay) : undefined)
          : this.stats.write(stats, () => false, () => []),
        tasks: gone === undefined ? this.tasks.write(tasks, read) : this.tasks.write(tasks, gone.drop, gone.candidates),
      };
      this.#db.exec("COMMIT");
      this.stats.commitCache();
      this.tasks.commitCache();
    } catch (e) {
      this.#db.exec("ROLLBACK");
      this.stats.invalidateCache();
      this.tasks.invalidateCache();
      throw e;
    }
    if (changed.stats > 0) this.stats.changed();
    if (changed.tasks > 0) this.tasks.changed();
    return changed;
  }
}

// ── the pages a connection sends ───────────────────────────────────────────────────────────────────────────────────

/// What Comma holds of an index.
export type Held = { epoch: string | null; through: number };

/// A `stats.index` or `task.index` page.
export type Page = { epoch: string; reset: boolean; since: number; through: number; rows: Json[] };

/// Comma's bounds on a page: rows, and bytes of its rows as JSON.
export const PAGE_ROWS = 200;
export const PAGE_BYTES = 60 * 1024;

/// The page that only asks what Comma holds: applying it changes nothing.
export function probePage(index: RevIndex): Page {
  const rev = index.rev();
  return { epoch: index.epoch(), reset: false, since: rev, through: rev, rows: [] };
}

/// A Stats index row as `stats.index` carries it.
export function statsWire(row: IndexRow): Json | null {
  // Keys are opaque to Comma; PostgreSQL text cannot contain NUL and its key is limited to 512 bytes.
  const key = `sf1:${createHash("sha256").update(row.key).digest("hex")}`;
  if (row.removed) return { key, source: row.source, kind: row.kind, rev: row.rev, removed: true };
  try {
    return { key, source: row.source, kind: row.kind, rev: row.rev, row: JSON.parse(row.json) };
  } catch {
    return null;
  }
}

function encodeTaskWire(row: IndexRow, scope?: { connectId: string; stationId: string | null }): Json | null {
  if (row.removed) return { thread: row.key, rev: row.rev, removed: true };
  try {
    const t = JSON.parse(row.json);
    const labels = t?.attention === "need" && typeof t.card === "string" && CARD_KINDS.includes(t.card) ? [`card:${t.card}`] : [];
    let router = false;
    if (scope !== undefined) {
      if (Array.isArray(t.router_connects)) {
        router = t.router_connects.some((e: unknown) => typeof e === "string" && connectMatches(e, scope.connectId, scope.stationId));
      } else {
        router = t.router === true;
      }
    } else {
      router = t.router === true;
    }
    let participants: string[] | undefined;
    if (scope !== undefined) {
      const merged = new Set<string>();
      const add = (value: unknown) => {
        const email = typeof value === "string" ? value.trim().toLowerCase() : "";
        if (/^[^\s@]+@[^\s@]+$/.test(email) && email.length <= MAX_TEXT && merged.size < MAX_PARTICIPANTS) merged.add(email);
      };
      if (Array.isArray(t.participants)) for (const p of t.participants) add(p);
      const cp = t.connect_participants;
      if (cp !== null && typeof cp === "object" && !Array.isArray(cp)) {
        for (const [entry, list] of Object.entries(cp as Record<string, unknown>)) {
          if (!connectMatches(entry, scope.connectId, scope.stationId) || !Array.isArray(list)) continue;
          for (const p of list) add(p);
        }
      }
      if (merged.size > 0) participants = [...merged];
    } else if (Array.isArray(t.participants) && t.participants.length > 0) {
      participants = t.participants;
    }
    return {
      thread: row.key, rev: row.rev, task: t.task, title: t.title, status: t.status, created_by: t.created_by, created_at: t.created_at,
      last_activity_at: t.last_activity_at, runtime: t.runtime, model: t.model, labels,
      ...(typeof t.attention === "string" ? { attention: t.attention } : {}),
      ...(typeof t.attention === "string" && Array.isArray(t.waits_for) && t.waits_for.length > 0 ? { waits_for: t.waits_for } : {}),
      ...(typeof t.attention === "string" && typeof t.note === "string" ? { note: t.note } : {}),
      ...(typeof t.url === "string" ? { url: t.url } : {}),
      ...(router ? { router: true } : {}),
      ...(participants !== undefined ? { participants } : {}),
    };
  } catch {
    return null;
  }
}

/// A Task index row as `task.index` carries it: the Task's facts, never its messages; what it asks of whom only when it
/// asks something, its agent's one sentence of it, its link when there is one, and `router` only when a Comma Router
/// wrote in it (a station from before says nothing: absent is not known to be false).
export function taskWire(row: IndexRow): Json | null {
  return encodeTaskWire(row);
}

const builtinWires = new WeakSet<(row: IndexRow) => Json | null>([statsWire, taskWire]);
const isBuiltinWire = (wire: (row: IndexRow) => Json | null): boolean => builtinWires.has(wire);

/// A Task index wire encoder scoped to a specific Comma connect (`connectId`, optional `stationId`), isolating
/// `router: true` and merging connect-scoped `task.say` participants for that connect alone.
export function taskWireFor(connectId: string, stationId: string | null = null): (row: IndexRow) => Json | null {
  const wire = (row: IndexRow) => encodeTaskWire(row, { connectId, stationId });
  builtinWires.add(wire);
  return wire;
}

/// The next page to send after Comma answered `held`; null once it holds all of the index.
export function nextPage(index: RevIndex, held: Held, wire: (row: IndexRow) => Json | null = statsWire,
  resetIf?: (floor: number, rev: number, epoch: string) => boolean): Page | null {
  return readNextPage(index, held, wire, resetIf, PAGE_ROWS).page;
}

/// One snapshot per page, with an optional lower row limit for a sender that has recently seen large wire rows.
function readNextPage(index: RevIndex, held: Held, wire: (row: IndexRow) => Json | null,
  resetIf: ((floor: number, rev: number, epoch: string) => boolean) | undefined, requestedRows: number):
  { page: Page | null; limit: number; taken: number; byteLimited: boolean; rowLimited: boolean } {
  // A different connection can prune between reads. The floor, revision and rows must describe the same database
  // snapshot; release it before parsing and encoding the bodies, so those operations do not hold a SQLite read lock.
  const slice = index.snapshot(() => {
    const epoch = index.epoch();
    const rev = index.rev();
    // A restored or damaged database may have a floor ahead of its current revision; never restart a reset forever.
    const floor = Math.min(index.pruned(), rev);
    const forced = resetIf?.(floor, rev, epoch) === true;
    const reset = held.epoch !== epoch || forced;
    const since = reset ? 0 : held.through;
    let limit = reset ? PAGE_ROWS : requestedRows;
    const omitRemoved = isBuiltinWire(wire);
    let changed = !reset && since >= rev ? null : index.since(since, limit + 1, omitRemoved);
    // Do not introduce an earlier boundary within equal revisions: the receiver acknowledges only a revision.
    // Fall back in this same snapshot to the original page size when the adaptive boundary would split one.
    if (changed !== null && limit < PAGE_ROWS && changed.length > limit && changed[limit - 1].rev === changed[limit].rev) {
      limit = PAGE_ROWS;
      changed = index.since(since, limit + 1, omitRemoved);
    }
    return { epoch, rev, reset, since, limit, changed };
  });
  const { epoch, rev, reset, since, limit, changed } = slice;
  if (changed === null) return { page: null, limit, taken: 0, byteLimited: false, rowLimited: false };
  const rows: Json[] = [];
  let bytes = 2;
  let taken = 0;
  let last = since;
  let byteLimited = false;
  for (const row of changed.slice(0, limit)) {
    const sent = wire(row);
    const size = sent === null ? 0 : Buffer.byteLength(JSON.stringify(sent)) + 1;
    if (rows.length > 0 && bytes + size > PAGE_BYTES) { byteLimited = true; break; }
    if (sent !== null) rows.push(sent);
    bytes += size;
    taken += 1;
    last = row.rev;
  }
  // A page short of the end brings Comma to its last row; the last page to the index's rev, past pruned tombstones.
  const through = taken < changed.length ? last : rev;
  return { page: { epoch, reset, since, through, rows }, limit, taken, byteLimited,
    rowLimited: !byteLimited && taken === limit && changed.length > limit };
}

/// One socket following an index. A reset clears the receiver only on its first page; while it is paging, the socket
/// holds its acknowledged position so another sender cannot prune a tombstone it still needs.
export class IndexSync {
  readonly #index: RevIndex;
  readonly #wire: (row: IndexRow) => Json | null;
  readonly #token: symbol;
  #resetting = false;
  #resetFloor = 0;
  #pageRows = PAGE_ROWS;

  constructor(index: RevIndex, wire: (row: IndexRow) => Json | null = statsWire) {
    this.#index = index;
    this.#wire = wire;
    this.#token = index.following();
  }

  next(held: Held): Page | null {
    const index = this.#index;
    index.observed(this.#token, held.epoch === index.epoch() ? held.through : 0);
    let floor = 0;
    const resetIf = (seen: number, rev: number, epoch: string) => {
      floor = seen;
      return held.epoch === epoch && (held.through > rev ||
        (held.through < seen && (!this.#resetting || seen > this.#resetFloor)));
    };
    let result = readNextPage(index, held, this.#wire, resetIf, this.#pageRows);
    if (isBuiltinWire(this.#wire) && result.limit < PAGE_ROWS && result.rowLimited) {
      // Small rows have arrived. Discard the tentative page and read a complete page in a new snapshot, so the
      // receiver does not pay an extra page wait and no rows from different snapshots are combined.
      result = readNextPage(index, held, this.#wire, resetIf, PAGE_ROWS);
    }
    const page = result.page;
    if (isBuiltinWire(this.#wire)) {
      // Learn from wire size, not stored JSON size: a large Task body can make a small wire row.
      if (result.byteLimited) this.#pageRows = Math.min(PAGE_ROWS, Math.max(8, 2 * (result.taken + 1)));
      else this.#pageRows = PAGE_ROWS;
    }
    if (page?.reset === true) {
      this.#resetting = true;
      this.#resetFloor = floor;
      index.observed(this.#token, 0);
    } else if (page === null) {
      this.#resetting = false;
      index.held(this.#token, held.through);
    }
    return page;
  }

  close(): void { this.#index.gone(this.#token); }
}

/// Comma's answer to a page, or null when it is not one.
export function heldFrom(result: unknown): Held | null {
  if (typeof result !== "object" || result === null) return null;
  const { epoch, through } = result as Record<string, unknown>;
  if (epoch !== null && epoch !== undefined && typeof epoch !== "string") return null;
  return { epoch: (epoch as string | null | undefined) ?? null, through: typeof through === "number" && through >= 0 ? through : 0 };
}
