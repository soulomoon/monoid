// The core's data: one SQLite database per signed-in account (db/account.ts, its tables in
// db/schema.ts), and the few values that are the device's (preferences, the changelog seen) in the host's storage.
// What is a station's or a workspace's is kept in the database of the account that reaches it (Workspaces' owner);
// what an account did is in its own. Signing out removes the account's database.
//
// Topics of this data have no value of their own: their value is read from here (`shared`), by query, when it goes
// out; each database's writer says which topics a burst changed, and the store pushes what changed (keyed deltas).
import { Deferred, Effect, Fiber, Queue, Semaphore } from "effect";
import { OVERVIEW_CHAT, OVERVIEW_PROFILED, OVERVIEW_SETTINGS, ROOM_BACK_PAGES } from "./db/schema.ts";
import { usageDetails } from "./db/usage-days.ts";
import { CLOSED_JOBS_KEPT } from "./db/jobs.ts";
import { Maint, type MaintEvent, type Quiet, type Task, errorKind, keptKey, keptOf, specOf } from "./db/maintenance.ts";
import { AccountDb, LIST_OF, MD_SHOWN_EVERY, foundOf, type ChatFound, type Changes, type Derive, type HeadRow, type ListKind, type LogTable, type MdPut, type MovedTo, type ProfilePaceRecord, type RowChange, frozen } from "./db/account.ts";
import {
  chatFindOutsideFallback,
  chatFindRankedFallback,
  chatFindRecentFallback,
  type ChatFindHit,
  type ChatFindMaker,
} from "./db/chat-find.ts";
import type { SharedMarkKind, SharedMarksSnapshot, SharedMeta, SharedSyncTags } from "./db/chats.ts";
import type { SyncTagRecord } from "./db/docs.ts";
import { KEPT as BESIDE, type AnyKept, type Kept, type Maker, type Owner } from "./db/kept.ts";
import {
  CHAT_READS,
  JOB_CHAT_READS,
  chatKeys,
  chatWindowRowCompare,
  visibleWindow,
  matchesChatGroupLatest,
  matchesChatWindow,
  type ChatGroupLatestMatchSpec,
  type ChatKeys,
  type ChatRead,
  type NamedMany,
  type ChatWindowFilter,
  type ChatWindowMatchSpec,
  type ReadKey,
} from "./db/chat-reads.ts";
import type { Host, Sql, SqlBudget, SqlRow, SqlValue } from "./host.ts";
import { HostError, SqlError, sqlError } from "./host.ts";
import { olderMdKeys, type MdStore } from "./markdown.ts";
import { topicKey, type Topic } from "./protocol.ts";
import { Marks, signal, tracking, untracked, type Source as ReactiveSource } from "./reactive.ts";
import type { Runner } from "./runtime.ts";
import { equal, get, isObject, parseJson, toJsonBytes, u64 } from "./util.ts";
import { readingsOf } from "./overview-readings.ts";
import * as model from "./shapes/model.ts";
import { MODEL_DELTA_FIELDS, exactModelKey, modelNames, mergeModelPatches, modelReplacements, type ModelPatch } from "./profile-model-edits.ts";
import { worded, type SharedSidecar, type Words } from "./chat-row.ts";
import { rowWords, type Marks as StationMarks } from "./station/rows-made.ts";
import { ofAddress } from "./workspace.ts";
import { connectPlatforms } from "./present.ts";
import { VERIFIED_KEPT_MOST } from "./vault/verified.ts";
import { glanced } from "./work.ts";

function trimVerified(t: Record<string, unknown>): void {
  const keys = Object.keys(t);
  for (let i = 0; i < keys.length - VERIFIED_KEPT_MOST; i++) delete t[keys[i]!];
}

export { frozen };
export type { ChatWindowFilter, ListKind, RowChange };

/// Memoizes `{ ...workspace, station_memberships }` by `(workspace, station_memberships)` identity for `Data.held`.
const workspaceHeldCache = new WeakMap<object, { sm: unknown; value: unknown }>();

/// Between the parts of a key: sorts before every character a part can hold.
export const SEP = "\u0001";

export function join(parts: (string | number)[]): string {
  return parts.join(SEP);
}

/// A number in a key, so keys sort as numbers do.
export function num(n: number): string {
  return String(n).padStart(12, "0");
}

/// How long a value changing as it is typed (a draft) waits before it is written.
export const SOON_MS = 300;
/// How long a station's event cursor (`heard`) written alone may wait for its commit (AccountDb `soon`): it is in the
/// burst of what its events changed, and an event that changed nothing else asks for no commit of its own.
export const HEARD_FLUSH_MS = 5_000;
/// How long what is put in a transcript nothing shows may wait for its commit (AccountDb `soon`): a burst of live
/// chunks of the agents at work is one commit.
export const TRANSCRIPT_FLUSH_MS = 2_000;

/// The topics whose values are held here.
const HELD = new Set(["workspace", "overview", "session", "chatRows", "sessions", "threads", "archivedRows", "jobs", "job", "slackApp", "stationUsage", "loginSessions", "draft", "prefs", "drive", "drivePlace"]);

/// What a folder of a station's drive is kept as among the station's documents (the `drive` topic).
export const driveDoc = (root: string, path: string) => `drive\n${root}\n${path}`;
/// What a station said beyond the tables (station/memory.ts) is kept among its documents as `memory\n<key>`.
const MEMORY = "memory\n";
/// Where a file of a drive was left (the `drivePlace` topic), scoped by workspace owner account so switching accounts never leaks places.
const placeOf = (owner: string, topic: Topic) => `${owner}\u0000${String(topic.station)}\u0000${String(topic.root)}\u0000${String(topic.path)}`;
/// The most places of files kept: the oldest go.
const PLACES_KEPT = 500;

/// Whether a topic's value is held here.
export function holds(topic: Topic): boolean {
  return HELD.has(topic.topic);
}

/// Where a station's overview has a sign-in for a new profile (`logins`): its job's state ("" with none); null, not
/// listed.
function loginAt(overview: unknown, id: string): string | null {
  const logins = get(overview, "logins");
  const login = Array.isArray(logins) ? logins.find((l) => isObject(l) && l.id === id) : undefined;
  if (!isObject(login)) return null;
  const state = get(login.job, "state");
  return typeof state === "string" ? state : "";
}

/// The workspace a station's address is in.
function workspaceOf(station: string): string {
  const at = station.indexOf("/");
  return at >= 0 ? station.slice(0, at) : station;
}

/// An account's database's name: its subject, with what a file name cannot hold as `_xx`.
export function dbName(sub: string): string {
  return `account-${[...new TextEncoder().encode(sub)].map((b) => (/[A-Za-z0-9-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, "0")}`)).join("")}`;
}

/// The device's own values (not an account's): kept in the host's storage, one storage value per table, read at start.
/// (`verified`: signatures checked on this device, vault/verified.ts; `keys`: this device's own keys' public halves as last read,
/// shown while they are read again at start, views/lock.ts `KEYS_SHOWN`)
export const DEVICE_TABLES = ["prefs", "changelog", "choice", "chat_ref", "drive_place", "verified", "keys", "auth"] as const;
/// The record (by the approving account's sub) and the account document it is kept as: the new devices approved face to
/// face whose approval did not finish (views/pair.ts).
export const PAIR_PENDING_TABLE = "pairPending";
export const PAIR_PENDING_DOC = "pair-pending-joins";
export type DeviceTable = (typeof DEVICE_TABLES)[number];

/// Compact immutable snapshot of the recovery-relevant fields read from disk `device/choice` before in-memory
/// mutations merge over them; holds already-frozen references (no deep clone) and is cleared once recovery finishes.
export type ChoiceRecoverySnapshot = {
  readonly pendingMe: Record<string, unknown> | null;
  readonly pendingMeSessions: Record<string, string> | null;
  readonly accountSessions: Record<string, string> | null;
  readonly workspaceOwners: Record<string, unknown> | null;
  readonly credWorkspaces: ReadonlyMap<string, readonly string[]>;
};

function extractChoiceRecovery(v: Record<string, unknown>): ChoiceRecoverySnapshot | null {
  const pendingMe = isObject(v.pendingMe) ? (frozen(v.pendingMe) as Record<string, unknown>) : null;
  const pendingMeSessions = isObject(v.pendingMeSessions) ? (frozen(v.pendingMeSessions) as Record<string, string>) : null;
  const accountSessions = isObject(v.accountSessions) ? (frozen(v.accountSessions) as Record<string, string>) : null;
  const workspaceOwners = isObject(v.workspaceOwners) ? (frozen(v.workspaceOwners) as Record<string, unknown>) : null;
  const credWorkspaces = new Map<string, readonly string[]>();
  for (const key of Object.keys(v)) {
    if (key.startsWith("credWorkspaces/") && Array.isArray(v[key])) {
      const sub = key.slice("credWorkspaces/".length);
      if (sub.length > 0) credWorkspaces.set(sub, frozen(v[key]) as readonly string[]);
    }
  }
  if (!pendingMe && !pendingMeSessions && !accountSessions && !workspaceOwners && credWorkspaces.size === 0) return null;
  return { pendingMe, pendingMeSessions, accountSessions, workspaceOwners, credWorkspaces };
}

class Device {
  readonly #host: Host;
  readonly #runner: Runner;
  readonly #tables = new Map<string, Record<string, unknown>>();
  readonly #dirty = new Set<string>();
  /// Tables whose initial `storageGet` failed (distinct from reading `null`/empty): never overwritten on disk until
  /// a retry read (`reload`) succeeds and merges existing keys.
  readonly #unloaded = new Set<string>();
  /// Single-flight in-progress `reload` per table (owned by `#runner` so interrupting one waiter never cancels others).
  readonly #reloading = new Map<string, Deferred.Deferred<boolean>>();
  #authWrittenOnce = false;
  /// Compact pre-merge recovery snapshot of disk `device/choice`, cleared once recovery & concurrent verifications end.
  #choiceRecovery: ChoiceRecoverySnapshot | null = null;
  readonly #tableSeq = new Map<string, number>();
  readonly #writes: Queue.Queue<string>;
  readonly #writer: Fiber.Fiber<never, never>;
  onChange: (table: string, key: string) => void = () => {};
  /// Called synchronously inside the Runner-owned reload fiber right after an unloaded table loads, BEFORE waiters wake.
  onTableReloaded: (table: string) => void = () => {};

  constructor(host: Host, runner: Runner) {
    this.#host = host;
    this.#runner = runner;
    this.#writes = Effect.runSync(Queue.unbounded<string>());
    // One writer: a table's latest value, in the order they changed. A write once begun is finished, though the core
    // closes: `close` writes what is left after it. One that fails leaves its table to be written again (by the next
    // change, or `close`, which says it failed).
    this.#writer = runner.fork(
      Effect.forever(
        Effect.flatMap(Queue.take(this.#writes), (table) =>
          Effect.uninterruptible(Effect.suspend(() => (this.#dirty.has(table) && !this.#unloaded.has(table) ? Effect.ignore(this.#write(table), { log: "Unhandled", message: "table written" }) : Effect.void))),
        ),
      ),
    );
  }

  /// Whether `table`'s initial disk read failed and has not yet been successfully reloaded.
  isUnloaded(table: string): boolean {
    return this.#unloaded.has(table);
  }

  /// Compact pre-merge recovery snapshot of disk `device/choice` (null if none or already released).
  choiceRecovery(): ChoiceRecoverySnapshot | null {
    return this.#choiceRecovery;
  }

  /// Releases the pre-merge recovery snapshot once startup/reload recovery and concurrent verifications have finished.
  clearChoiceRecovery(): void {
    this.#choiceRecovery = null;
  }

  #applyLoadedTable(table: string, bytes: Uint8Array | null): void {
    this.#unloaded.delete(table);
    const v = bytes ? parseJson(bytes) : undefined;
    if (isObject(v)) {
      if (table === "choice") this.#choiceRecovery = extractChoiceRecovery(v);
      const cur = this.#tables.get(table) ?? {};
      const merged: Record<string, unknown> = {};
      for (const key of Object.keys(v)) merged[key] = frozen(v[key]);
      for (const key of Object.keys(cur)) {
        if (
          table === "choice"
          && (key === "pendingMe" || key === "pendingMeSessions" || key === "accountSessions")
          && isObject(merged[key])
          && isObject(cur[key])
        ) {
          merged[key] = frozen({ ...(merged[key] as Record<string, unknown>), ...(cur[key] as Record<string, unknown>) });
        } else if (
          table === "choice"
          && (key === "pendingCredentialDeletes" || key.startsWith("credWorkspaces/"))
          && Array.isArray(merged[key])
          && Array.isArray(cur[key])
        ) {
          merged[key] = frozen([...new Set([...(merged[key] as unknown[]), ...(cur[key] as unknown[])])]);
        } else if (table === "auth" && key === "connSeq") {
          const diskVal = Number(merged[key] ?? 0);
          const memVal = Number(cur[key] ?? 0);
          merged[key] = frozen(Math.max(Number.isFinite(diskVal) ? diskVal : 0, Number.isFinite(memVal) ? memVal : 0));
        } else if (table === "auth" && key.startsWith("capRev:")) {
          const dRec = isObject(merged[key]) ? (merged[key] as Record<string, unknown>) : undefined;
          const mRec = isObject(cur[key]) ? (cur[key] as Record<string, unknown>) : undefined;
          const dRevRaw = Number(dRec?.rev ?? 0);
          const mRevRaw = Number(mRec?.rev ?? 0);
          const dRev = Number.isFinite(dRevRaw) ? dRevRaw : 0;
          const mRev = Number.isFinite(mRevRaw) ? mRevRaw : 0;
          if (mRec?.denied === true) {
            merged[key] = frozen({ rev: Math.max(dRev, mRev) + 1, denied: true });
          } else {
            merged[key] = mRev >= dRev ? cur[key] : merged[key];
          }
        } else {
          merged[key] = cur[key];
        }
      }
      if (table === "verified" && this.#dirty.has("verified")) trimVerified(merged);
      this.#tables.set(table, merged);
    }
    if (this.#dirty.has(table)) Queue.offerUnsafe(this.#writes, table);
  }

  /// Retries reading an unloaded device table from host storage (single-flight per table, owned by `#runner` while
  /// open so cancelling one waiter never cancels reload or post-load recovery) and merges any in-memory mutations on
  /// top of the persisted keys without clobbering existing keys (such as `pendingMe`). Returns true once loaded.
  reload(table: string, runHook = true): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      if (!this.#unloaded.has(table)) return Effect.succeed(true);
      if (this.#runner.closed) {
        return Effect.gen({ self: this }, function* () {
          const r = yield* Effect.result(this.#host.storageGet(`device/${table}`));
          if (r._tag === "Success" && this.#unloaded.has(table)) {
            this.#applyLoadedTable(table, r.success);
            if (runHook) this.onTableReloaded(table);
            return true;
          }
          return !this.#unloaded.has(table);
        });
      }
      let d = this.#reloading.get(table);
      if (!d) {
        d = Deferred.makeUnsafe<boolean>();
        this.#reloading.set(table, d);
        const done = d;
        let ok = false;
        this.#runner.fork(
          Effect.ensuring(
            Effect.gen({ self: this }, function* () {
              const r = yield* Effect.result(this.#host.storageGet(`device/${table}`));
              if (r._tag === "Success" && this.#unloaded.has(table)) {
                this.#applyLoadedTable(table, r.success);
                if (runHook) this.onTableReloaded(table);
                ok = true;
              } else if (!this.#unloaded.has(table)) {
                ok = true;
              }
            }),
            Effect.sync(() => {
              this.#reloading.delete(table);
              Deferred.doneUnsafe(done, Effect.succeed(ok));
            }),
          ),
        );
      }
      return Deferred.await(d);
    });
  }

  /// A table's latest value written; `#dirty` is cleared only after `storageSet` succeeds (and no newer `put` occurred).
  /// Refuses to overwrite a table whose original persisted contents have not been read yet.
  /// For `"auth"`, reads latest persisted `"device/auth"` first and merges monotonically so concurrent Cores never clobber each other's `connSeq` or `capRev:*` records.
  #write(table: string): Effect.Effect<void, HostError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#unloaded.has(table)) return yield* Effect.fail(new HostError(`device/${table} has not been read`));
      if (table === "auth" && (this.#authWrittenOnce || Object.keys(this.#tables.get("auth") ?? {}).some((k) => k.startsWith("capRev:")))) {
        const diskRes = yield* Effect.result(this.#host.storageGet("device/auth"));
        if (diskRes._tag === "Success" && diskRes.success !== null) {
          const parsed = parseJson(diskRes.success);
          if (isObject(parsed)) {
            const disk = parsed as Record<string, unknown>;
            const cur = this.#tables.get("auth") ?? {};
            const merged: Record<string, unknown> = {};
            for (const key of Object.keys(disk)) merged[key] = frozen(disk[key]);
            for (const key of Object.keys(cur)) {
              if (key === "connSeq") {
                const dVal = Number(merged[key] ?? 0);
                const mVal = Number(cur[key] ?? 0);
                merged[key] = frozen(Math.max(Number.isFinite(dVal) ? dVal : 0, Number.isFinite(mVal) ? mVal : 0));
              } else if (key.startsWith("capRev:")) {
                const dRec = isObject(merged[key]) ? (merged[key] as Record<string, unknown>) : undefined;
                const mRec = isObject(cur[key]) ? (cur[key] as Record<string, unknown>) : undefined;
                const dRevRaw = Number(dRec?.rev ?? 0);
                const mRevRaw = Number(mRec?.rev ?? 0);
                const dRev = Number.isFinite(dRevRaw) ? dRevRaw : 0;
                const mRev = Number.isFinite(mRevRaw) ? mRevRaw : 0;
                if (dRec === undefined || mRev > dRev) merged[key] = cur[key];
                else if (dRev > mRev) merged[key] = merged[key];
                else if (dRec.denied === true || mRec?.denied === true) merged[key] = frozen({ rev: mRev, denied: true });
                else merged[key] = cur[key];
              } else {
                merged[key] = cur[key];
              }
            }
            this.#tables.set("auth", merged);
          }
        }
      }
      if (table === "verified") {
        const t = this.#tables.get("verified");
        if (t) trimVerified(t);
      }
      const seq = this.#tableSeq.get(table) ?? 0;
      const bytes = toJsonBytes(this.#tables.get(table) ?? {});
      yield* this.#host.storageSet(`device/${table}`, bytes);
      if (table === "auth") this.#authWrittenOnce = true;
      if ((this.#tableSeq.get(table) ?? 0) === seq) this.#dirty.delete(table);
    });
  }

  /// Immediately writes `table` to host storage if dirty (used for crash-safe monotonic `device/auth` persistence).
  flushTable(table: string): Effect.Effect<void, HostError> {
    return Effect.suspend(() => (this.#dirty.has(table) ? this.#write(table) : Effect.void));
  }

  /// Stops the writer (once the write it began is done) and writes each table changed since: what a core closing does
  /// before its runner stops (Core.close). Fails with every table that could not be written.
  close(): Effect.Effect<void, HostError> {
    return Effect.gen({ self: this }, function* () {
      yield* Fiber.interrupt(this.#writer);
      const failed: string[] = [];
      for (const table of [...this.#dirty]) {
        if (this.#unloaded.has(table)) yield* this.reload(table);
        const written = yield* Effect.result(this.#write(table));
        if (written._tag === "Failure") failed.push(`device/${table}: ${written.failure.message}`);
      }
      if (failed.length > 0) return yield* Effect.fail(new HostError(failed.join("; ")));
    });
  }

  load(host: Host): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // (read together and taken in order: at a start each read waits its turn on the host's disk behind what else is read
      // or written then, and the first view waits on all of them; core.start `ms.db`)
      const read = yield* Effect.all(
        DEVICE_TABLES.map((table) => Effect.result(host.storageGet(`device/${table}`))),
        { concurrency: "unbounded" },
      );
      for (const [i, table] of DEVICE_TABLES.entries()) {
        const r = read[i];
        if (r._tag === "Failure") {
          this.#unloaded.add(table);
          continue;
        }
        this.#unloaded.delete(table);
        const bytes = r.success;
        const v = bytes ? parseJson(bytes) : undefined;
        if (!isObject(v) || this.#tables.has(table)) continue;
        if (table === "choice") this.#choiceRecovery = extractChoiceRecovery(v);
        // Each value frozen, as `put` keeps it: shared by whoever reads it (`shared`).
        for (const key of Object.keys(v)) frozen(v[key]);
        this.#tables.set(table, v as Record<string, unknown>);
      }
    });
  }

  get(table: string, key: string): unknown {
    return this.#tables.get(table)?.[key];
  }

  /// Puts a value (undefined: none); whether it changed.
  put(table: string, key: string, value: unknown): boolean {
    let t = this.#tables.get(table);
    if (!t) {
      t = {};
      this.#tables.set(table, t);
    }
    if (value === undefined) {
      if (!(key in t)) return false;
      delete t[key];
    } else {
      if (equal(t[key], value)) return false;
      t[key] = frozen(structuredClone(value));
    }
    this.#tableSeq.set(table, (this.#tableSeq.get(table) ?? 0) + 1);
    this.#dirty.add(table);
    Queue.offerUnsafe(this.#writes, table);
    this.onChange(table, key);
    return true;
  }

  keys(table: string): string[] {
    return Object.keys(this.#tables.get(table) ?? {});
  }
}

export type DataOptions = {
  /// The signed-in account that reaches a workspace (Workspaces' owner): its database keeps the workspace's.
  owner: (workspace: string) => string | null;
  /// Whether `workspace`'s current owner is verified against sign-in order (no earlier deferred account remaining).
  ownerVerified?: (workspace: string) => boolean;
  derive?: Derive;
  /// The most the agents' transcripts of an account's database may take on the device (by default TRANSCRIPTS_KEPT_PHONE
  /// on a phone, TRANSCRIPTS_KEPT_DESKTOP elsewhere).
  kept?: number;
  /// Whether the device is a phone (prefs.ts `devicePhone`), asked as room is looked at.
  phone?: () => boolean;
};

/// How much room the agents' transcripts of an account's database may take on the device: past it, those least recently
/// used go, down to KEPT_TO of it. Counted of the transcripts alone (`log_bytes`, db/kept-cache.ts `transcriptsUsed`):
/// measured of the whole file, a chat's messages (always kept: messages let go to make room for what could not go left
/// 33 of 1388 chats on a Mac, each opened waiting for the station), the files and Markdown trees kept beside them took
/// the room, and every transcript went. A transcript let go is read again once its history is opened. The room it left
/// in the database's file is given back to the device at the next open (schema.ts giveBackRoom).
export const TRANSCRIPTS_KEPT_PHONE = 256 * 1024 * 1024;
export const TRANSCRIPTS_KEPT_DESKTOP = 1024 * 1024 * 1024;
const KEPT_TO = 0.8;
/// How often, at most, the room taken is looked at as logs are written.
const KEPT_CHECK_MS = 10_000;
/// When the transcripts that may not go (shown, read) alone take the room, back off before re-scanning for newly
/// arrived transcripts.
const KEPT_FULL_BACKOFF_MS = 10 * 60_000;
/// Minimum interval between runtime room-reclamation runs triggered by eviction (startup always runs once).
const ROOM_BACK_EVERY_MS = 5 * 60_000;
/// How many jobs over one step of letting them go looks at at most (`jobs.prune`, db/maintenance.json): a transaction
/// of a few hundred rows.
export const CLOSED_JOBS_STEP = specOf("jobs.prune").n;

/// What a database's state says through the `status` topic: a burst not written for want of room, a database a newer
/// core wrote (read only), one another process holds.
export type DbNote = { kind: "full" | "newer" | "busy" | "failed"; detail: string | null };

/// Where a database found damaged as the core ran is marked (the host's storage), to be made again as it is next
/// opened: a damaged page is found by a read, which ends the core (its next start opens it again).
const damagedKey = (name: string) => `db-damaged/${name}`;

/// What this device did itself, brought over from a damaged database to the one made again in its place (as far as it
/// can be read): the columns of each table, in schema.ts's order. The rest comes again from the stations and the cloud.
const RESCUED: [string, string[]][] = [
  ["outbox", ["station", "thread", "json"]],
  ["pending", ["key", "station", "json"]],
  ["first", ["station", "session", "json"]],
  ["changing", ["station", "id", "json"]],
  ["draft", ["station", "chat", "json"]],
  ["workspace_pref", ["workspace", "key", "json"]],
];

type Rescued = [table: string, columns: string[], rows: SqlRow[]][];

/// What of RESCUED a damaged database still gives: each table as far as it reads, none of one that does not.
function rescue(sql: Sql): Rescued {
  const out: Rescued = [];
  for (const [table, columns] of RESCUED) {
    try {
      out.push([table, columns, sql.all(`SELECT ${columns.join(", ")} FROM ${table}`)]);
    } catch {
      // Unreadable: lost with the file.
    }
  }
  // (and the text of every outbox row that could not be read, set aside beside them: `docs.ts` `#outboxAside`)
  try {
    out.push(["meta", ["key", "value"], sql.all(RESCUED_ASIDE)]);
  } catch {
    // Unreadable: lost with the file.
  }
  return out;
}

/// What of `meta` a rebuild keeps (`account_recovery.pion` `rescued_aside_sql`): an unreadable outbox row's text.
const RESCUED_ASIDE = "SELECT key, value FROM meta WHERE key LIKE 'outbox-aside:%'";

/// A document the database keeps that SQLite cannot read as JSON (`malformed JSON`), met by what opening it makes of its
/// rows (a chat's columns, its tags, its agents): it is not as it was written, so it is made again as a damaged one is,
/// what this device did itself kept (`account_recovery.pion` `unreadable_rows`). Said only of an open: none of its
/// statements is given anything from outside, so the document is the database's own.
function unreadableRows(error: SqlError): SqlError {
  return error.kind === "other" && /malformed JSON/.test(error.message) ? new SqlError(error.message, "corrupt") : error;
}

/// An account's database as the core uses it: a damaged file (SQLITE_CORRUPT, SQLITE_NOTADB) found by any statement is
/// told (`onDamaged`), and the statement fails as it would.
class Watched implements Sql {
  readonly #inner: Sql;
  readonly #onDamaged: (error: SqlError) => void;

  get entryGeneration(): number | undefined { return this.#inner.entryGeneration; }

  /// The host's budgets, carried where it has them (host-of.ts `Sql.allWithin`, `runWithin`, `step`): what the
  /// database keeps up runs under them (db/maintenance.ts), damage found by them told as by any statement.
  readonly allWithin?: Sql["allWithin"];
  readonly runWithin?: Sql["runWithin"];
  readonly step?: Sql["step"];

  constructor(inner: Sql, onDamaged: (error: SqlError) => void) {
    this.#inner = inner;
    this.#onDamaged = onDamaged;
    if (inner.allWithin) {
      this.allWithin = (budget, sql, params) => {
        try {
          return inner.allWithin!(budget, sql, params);
        } catch (e) {
          return this.#saw(e);
        }
      };
    }
    if (inner.runWithin) {
      this.runWithin = (budget, sql, params) => {
        try {
          return inner.runWithin!(budget, sql, params);
        } catch (e) {
          return this.#saw(e);
        }
      };
    }
    if (inner.step) {
      this.step = <T>(budget: SqlBudget, fn: () => T) => {
        try {
          return inner.step!(budget, fn);
        } catch (e) {
          return this.#saw(e);
        }
      };
    }
  }

  #saw(e: unknown): never {
    const error = sqlError(e);
    if (error.kind === "corrupt") this.#onDamaged(error);
    throw e;
  }

  exec(sql: string): void {
    try {
      this.#inner.exec(sql);
    } catch (e) {
      this.#saw(e);
    }
  }

  run(sql: string, params?: readonly SqlValue[]): number {
    try {
      return this.#inner.run(sql, params);
    } catch (e) {
      return this.#saw(e);
    }
  }

  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    try {
      const rows = this.#inner.all(sql, params);
      rowsRead.count += rows.length;
      if (rowsRead.by) rowsRead.by.set(sql, (rowsRead.by.get(sql) ?? 0) + rows.length);
      return rows;
    } catch (e) {
      return this.#saw(e);
    }
  }

  close(): void {
    this.#inner.close();
  }
}

/// How many rows the core read from its databases: what a page opening read of what the device holds (test/
/// chat-open-lookup.test.ts: a chat opens by what it shows, not by what the device holds besides).
export const rowsRead: { count: number; by?: Map<string, number> } = { count: 0 };

/// An account's database opened, or why not (`sql`: the file opened, its tables not read).
type Opened = { db: AccountDb; sql: Sql } | { db: null; sql: Sql | null; error: SqlError | HostError };

const NO_DERIVE: Derive = { tone: () => null, asks: () => false, state: () => null, watched: () => false, waiting: () => false };
/// Every declared read of the chat table (db/chat-reads.ts).
const CHAT_READ_LIST: readonly ChatRead<never>[] = Object.values(CHAT_READS) as readonly ChatRead<never>[];
/// Direct string key for a declared chat read (avoids allocating a Topic object and `toJson` key-sorting).
/// Always begins with `$`, disjoint from `topicKey` JSON objects (`{...}`).
function readKeyStr(name: string, k: ReadKey): string {
  if (k.length === 1) return `${name}\u0000${k[0]}\u0000`;
  if (k.length === 2) return `${name}\u0000${k[0]}\u0000${k[1]}`;
  if (k.length === 3) return `${name}\u0000${k[0]}\u0000${k[1]}${SEP}${k[2]}`;
  return `${name}\u0000${k[0]}\u0000${k.slice(1).join(SEP)}`;
}
const stationResetKey = (station: string): string => `$sr\u0000${station}`;
/// Fast `#queryReads` key: internal `$*` topics use direct delimiter-separated keys instead of `topicKey`.
function queryTopicKey(topic: Topic): string {
  const name = topic.topic;
  if (name === "$station-reset") return `$sr\u0000${String(topic.station)}`;
  if (name.startsWith("$chat-") || name === "$marked") return `${name}\u0000${String(topic.station)}\u0000${String(topic.key ?? "")}`;
  if (name === "$log") return `$log\u0000${String(topic.table)}\u0000${String(topic.station)}\u0000${String(topic.id)}`;
  if (name === "$slack-said") return `$ss\u0000${String(topic.station)}\u0000${String(topic.session)}`;
  if (name.startsWith("$overview-") || name === "$said") return `${name}\u0000${String(topic.station)}`;
  return topicKey(topic);
}
/// What a chat's record a read found is told by (its station, whether archived, its id): every write of it.
const CHAT_RECORD = "$chat-record";
/// How many declared reads' answers are kept as their statements gave them, read again only as their keys are told
/// (a list's counts one a station: `counts`). A workspace of many stations holds several a station at once (`counts`,
/// `atWork`, `archivedCount`, the chats each names): fewer than those, each write read them all again in turn.
const CHAT_ANSWERS_KEPT = 1024;
/// How many per-pair `namedMany` winners are cached by `(db, station, req_id)` so growing `opened` lists (`400 -> 401`)
/// or archiving/renaming 1 sub-chat queries SQLite only for the changed/new pairs rather than all N pairs.
const NAMED_PAIRS_KEPT = 2048;

type NamedBest = { station: string; archived: boolean; id: string; ord: number; title: string | null; thread: number | null; archivedMark: boolean; mine: boolean };

type WindowCacheEntry = ChatWindowMatchSpec & {
  readonly db: AccountDb;
  readonly stationSet: ReadonlySet<string>;
  readonly place: ReadonlyMap<string, number>;
  readonly limit: number;
  readonly signal: ReactiveSource<number>;
  revision: number;
  dirty: boolean;
  rows: ChatFound[];
};

type GroupLatestEntry = ChatGroupLatestMatchSpec & {
  readonly db: AccountDb;
  readonly station: string;
  readonly signal: ReactiveSource<number>;
  revision: number;
  dirty: boolean;
  maxByProj: Map<string | null, number | null>;
  rows: SqlRow[];
};

type MarkedStationEntry = {
  readonly db: AccountDb;
  readonly station: string;
  readonly signal: ReactiveSource<number>;
  revision: number;
  dirty: boolean;
  rows: Map<string, any>;
  list: any[];
};

const EMPTY_MARKED: readonly any[] = Object.freeze([]);

function rebuildMarkedList(rows: Map<string, any>): any[] {
  const keys = [...rows.keys()].sort();
  const out = new Array<any>(keys.length);
  for (let i = 0; i < keys.length; i++) out[i] = rows.get(keys[i]!);
  return out;
}

function rebuildGroupLatestRows(maxByProj: Map<string | null, number | null>): SqlRow[] {
  const out: SqlRow[] = [];
  for (const [proj, max] of maxByProj) out.push([proj, max]);
  return out;
}

/// Whether a row `namedMany` found for the id `asked` comes before another as CHAT_READS.named orders them (`ORDER BY
/// archived, id IS NOT ?, ord, id`): listed first, its id the one asked, its place, its id (compared as SQLite's TEXT).
function namedBefore(a: { archived: boolean; id: string }, aOrd: number, b: { archived: boolean; id: string }, bOrd: number, asked: string): boolean {
  if (a.archived !== b.archived) return !a.archived;
  if ((a.id === asked) !== (b.id === asked)) return a.id === asked;
  if (aOrd !== bOrd) return aOrd < bOrd;
  return a.id < b.id;
}

/// What opening the databases at a start took, ms: `ensureMs` the `AccountDb` constructors whole, `steps` each of their
/// steps summed by name (`AccountDb.openSteps`), said as `stillfail.ensure.<step>` of `core.start` (core.ts).
export type OpenTiming = { openMs: number; ensureMs: number; importMs: number; steps?: Record<string, number> };

/// Each step of an opened database added to `timing.steps`.
function addSteps(timing: OpenTiming, db: AccountDb): void {
  const steps = (timing.steps ??= {});
  for (const [step, ms] of Object.entries(db.openSteps)) steps[step] = (steps[step] ?? 0) + ms;
}

export class Data {
  readonly #host: Host;
  readonly #runner: Runner;
  readonly #owner: (workspace: string) => string | null;
  readonly #ownerVerified: (workspace: string) => boolean;
  readonly #derive: Derive;
  readonly #dbs = new Map<string, AccountDb>();
  /// Ephemeral in-memory fallback DBs opened via `host.memoryDb()` (do not persist across restarts).
  readonly #ephemeral = new WeakSet<AccountDb>();
  /// Signed-in account order, preserved by `dbs()`, `mes()`, and `locals()` even when an active account's database
  /// opens ahead of others on cold start.
  #order: string[] = [];
  /// True once `setOrder` or `accounts` has established the authoritative signed-in list (so empty `#order` means
  /// signed out, never unrestricted).
  #ordered = false;
  /// Accounts whose database open is deferred until after the first screen's topics answer.
  readonly #deferred = new Set<string>();
  /// Account-owned in-flight database opens by sub and generation: individual caller interruption never cancels the
  /// account's open task, and waiters observe the real published DB (re-checking generation on sign-out/re-sign-in).
  readonly #opening = new Map<string, { gen: number; done: Deferred.Deferred<AccountDb | undefined> }>();
  /// Per-account FIFO mutex serializing open, sign-out cleanup (`deleteDb`), and re-sign-in on the same DB file.
  readonly #subLocks = new Map<string, Semaphore.Semaphore>();
  /// Monotonic per-sub generation bumped on sign-out and sign-in so stale opens never publish into a newer session.
  readonly #subGen = new Map<string, number>();
  /// Drafts written or flushed while their owning account DB was still deferred: flushed once verified ownership
  /// resolves, and discarded if any potentially owning account signs out.
  readonly #pendingDrafts = new Map<string, { topic: Topic; value: unknown; deferred: ReadonlySet<string>; provisional: string | null }>();
  #closed = false;
  readonly device: Device;
  readonly #changed: ((topic: Topic) => void)[] = [];
  readonly #logChanged: ((table: string, station: string, id: string) => void)[] = [];
  /// An older drawable Markdown tree was shown; its current reading is made in the background.
  onOldMd: ((station: string, of: string, text: string) => void) | null = null;
  readonly #chatsChanged: ((station: string, changes: RowChange[], first: boolean) => void)[] = [];
  /// What reads what is kept of a thread's or a session's read Markdown (`mdStore`), by `station of`.
  readonly #mdSeen = new Marks();
  /// Moved as every chat kept was let go of (`clearAllKept`): a Markdown store made before reads the device again.
  #mdGen = 0;
  readonly #clearedAllHeard: (() => void)[] = [];
  /// The trees read and shown since they were last written (`flushMd`), by station: what showing a chat would write,
  /// written after what pages wait for, never as it is shown (with `#shownWrites`).
  readonly #mdPending = new Map<string, { puts: Map<string, MdPut>; touches: Map<string, number> }>();
  #mdFlushing = false;
  /// What showing a page notes besides (a log opened: `opened`), by what it notes: written with the trees (`flushMd`).
  readonly #shownWrites = new Map<string, () => void>();
  /// When what is pending of the trees is written (`flushMd`): after what pages wait for (core.ts: store.ts `turn`).
  mdTurn: () => Effect.Effect<void> = () => Effect.yieldNow;
  /// Indexed reads can follow changes without loading a whole topic or keeping a network watch open.
  readonly #queryReads = new Map<string, { signal: ReactiveSource<number>; revision: number }>();
  /// What each read's revision is taken from (`#queryReads`): one count for all, so that a read let go of and read
  /// again never has a revision it had before.
  #revisions = 0;
  /// Each declared read's answer as its statement gave it, by its database, statement and parameters, with the
  /// revisions of its keys it was read at (`at`): taken again, no statement run, while those are the same (#chatRows).
  readonly #chatAnswers = new Map<string, { at: string; rows: readonly SqlRow[] }>();
  /// Per-read, per-pair cache for chat links and jobs, validated by each pair's `#queryReads` revision and its
  /// station's `$station-reset` revision so incremental growth or 1-chat edits query SQLite only for stale pairs.
  readonly #namedPairs = new Map<string, { rev: number; resetRev: number; best: NamedBest | null }>();
  /// Per-query live top-K window caches (`chatWindow`), auto-cleaned when no reactive view reads them.
  readonly #chatWindows = new Map<string, WindowCacheEntry>();
  /// Per-station live `groupLatest` caches (`chatGroupLatest`), auto-cleaned when no reactive view reads them.
  readonly #chatGroupLatests = new Map<string, GroupLatestEntry>();
  /// Per-station live `marked` caches (`markedOf`), auto-cleaned when no reactive view reads them.
  readonly #markedStations = new Map<string, MarkedStationEntry>();
  /// Per-station cached archived project & tag counts (`archiveFiltersOf`), shared between the reactive `archive`
  /// topic and non-reactive `archive.filters` calls so repeated search/pagination executes 0 `GROUP BY` queries.
  /// `projects` and `tags` invalidate independently so untagged writes never re-run `$chat-station-archived-tags`.
  readonly #archiveFilters = new Map<string, { db: AccountDb; rev: number; projects?: readonly [string, number][]; tags?: readonly [string, number][] }>();
  readonly #listReads = new Map<string, { signal: ReactiveSource<boolean>; station: string; kind: ListKind }>();
  readonly #slackNamesReads = new Map<string, { signal: ReactiveSource<number>; revision: number; names: [string, string][]; sawDifferent: boolean }>();
  /// Each station's readings held over its overview kept (`overview-readings.ts`), never written, and the overview
  /// shown of them, made again only as either moves.
  readonly #readings = new Map<string, Readonly<Record<string, unknown>>>();
  readonly #readingsShown = new Map<string, { kept: unknown; readings: unknown; shown: unknown }>();
  readonly #modelEdits = new Map<string, readonly ModelPatch[]>();
  /// How the views make what is kept beside a record (makes; db/kept.ts).
  readonly #makers = new Map<AnyKept, Maker<unknown>>();
  /// Sign-ins for new profiles as their station answered a step of them (`login.new`, `login.code`), by station and
  /// login: shown in its overview's `logins` while the overview still has the login where the step found it (`from`: the
  /// state it moved on from; null, not listed yet). A code sent showed its field again, empty, until the station's next
  /// overview came, most of a minute while the link came back (2026-10-25).
  readonly #loginSteps = new Map<string, { id: string; job: unknown; from: string | null }>();
  /// How far sessions' transcripts go as streams and reads said, past what their summaries say (`transcriptHead`).
  readonly #transcriptHeads = new Map<string, { last: number; skipped: number }>();
  /// Values as typed, there at once and written a moment after their last change (drafts), bound to the owning
  /// account session generation so sign-out cannot flush a draft into a different account's database.
  readonly #soon = new Map<string, { topic: Topic; value: unknown; sub: string | null; gen: number; db: AccountDb | undefined; deferred: ReadonlySet<string> }>();
  #flushing = false;
  /// What each database's state says, by account.
  readonly notes = new Map<string, DbNote>();
  onNote: () => void = () => {};
  /// Told of an account signed out, with its last `/v1/me`, before its database goes.
  onSignedOut: (sub: string, me: unknown) => void = () => {};
  /// What is held of workspace `ws` of account `sub` went (the workspace gone, or the account left it).
  onWorkspaceDropped: (sub: string, ws: string) => void = () => {};
  /// A database is within its room again after it was past it with nothing left to let go (`transcriptOverBudget`):
  /// told whether a station is kept in it, so the transcripts left as they were are read again (station/sync.ts).
  onRoomAgain: (kept: (station: string) => boolean) => void = () => {};
  onReplay: ((affected: (station: string) => boolean) => void) | null = null;
  /// Told once an account's database is opened (a sign-in), to bring in what it may (db/import.ts) before publishing.
  onOpened: (db: AccountDb) => Effect.Effect<void> = () => Effect.void;
  /// Told once an opened database is published in `#dbs` and readable by views.
  onPublished: (db: AccountDb) => void = () => {};
  /// Told once what was held of a station is gone (`retain`), so what is kept of it in memory goes too.
  onForgotten: (station: string) => void = () => {};
  /// Told when a deferred account clears without publishing a DB (unrecoverable open failure) so callers can re-verify owners.
  onDeferredCleared: (sub: string) => void = () => {};
  /// Told after an account database settles a commit without being full (used to retry unpersisted `#liveMe`).
  onDbCommitted: (db: AccountDb) => void = () => {};
  /// The marks of databases found damaged as the core ran, as they are written (damageKept).
  readonly #damaged = new Map<string, Promise<void>>();

  /// The most a database's transcripts may take (`options.kept`, else by the device: `#cap`); the logs a UI shows now,
  /// with how many show each; when room was last looked at.
  readonly #kept: number | undefined;
  readonly #phone: () => boolean;
  readonly #shown = new Map<string, number>();
  /// Per-db backoff timestamp when the transcripts that may not go alone exceed the room.
  readonly #keptUntil = new WeakMap<AccountDb, number>();
  /// Last time letting transcripts go gave the room back for each db (`room.trim`).
  readonly #gaveBackAt = new WeakMap<AccountDb, number>();
  /// The databases a transcript was left as it was for want of room in (`transcriptOverBudget`): told once they have
  /// room again (`onRoomAgain`), as any commit finds it.
  readonly #roomOwed = new Set<AccountDb>();
  #keptAt = -Infinity;

  constructor(host: Host, runner: Runner, options: DataOptions) {
    this.#host = host;
    this.#runner = runner;
    this.#kept = options.kept;
    this.#phone = options.phone ?? (() => false);
    this.#owner = options.owner;
    this.#ownerVerified = options.ownerVerified ?? ((ws) => this.#owner(ws) !== null);
    this.#derive = options.derive ?? NO_DERIVE;
    this.device = new Device(host, runner);
    this.device.onChange = (table, key) => this.#tellQuery({ topic: "$device-record", table, key });
  }

  // ── the databases ──

  /// Releases idle SQLite page-cache memory across open account databases.
  shrinkMemory(): void {
    for (const db of this.#dbs.values()) db.shrinkMemory();
  }

  /// Loads the device's own tables from host storage (`DEVICE_TABLES`).
  loadDevice(): Effect.Effect<void> {
    return this.device.load(this.#host);
  }

  /// Records the full signed-in account order and which accounts are deferred for background open.
  setOrder(subs: readonly string[], deferred: readonly string[] = []): void {
    this.#order = [...subs];
    this.#ordered = true;
    this.#deferred.clear();
    for (const sub of deferred) this.#deferred.add(sub);
  }

  /// Whether `sub`'s database open is currently deferred.
  isDeferred(sub: string): boolean {
    return this.#deferred.has(sub);
  }

  /// Whether any account's database open is still deferred.
  hasDeferred(): boolean {
    return this.#deferred.size > 0;
  }

  /// Current login generation for `sub` (bumped on sign-out and sign-in).
  accountGen(sub: string): number {
    return this.#subGen.get(sub) ?? 0;
  }

  /// Snapshots signed-in account generations (for `subs` if given, else all signed-in accounts) so an async
  /// operation awaiting owner verification or IO can abort if a relevant account signs out mid-wait.
  accountSessionSnapshot(subs?: Iterable<string>): { gens: Map<string, number> } {
    const gens = new Map<string, number>();
    const list = subs ? [...subs] : this.#order;
    for (const sub of list) gens.set(sub, this.#subGen.get(sub) ?? 0);
    return { gens };
  }

  /// Whether any account present in `snapshot` has since signed out or changed login generation.
  accountSignedOutSince(snapshot: { gens: Map<string, number> }): boolean {
    if (this.#closed) return true;
    for (const [sub, gen] of snapshot.gens) {
      if (!this.#allowed(sub) || (this.#subGen.get(sub) ?? 0) !== gen) return true;
    }
    return false;
  }

  /// Whether `sub` is still permitted to open/publish according to the signed-in order.
  #allowed(sub: string): boolean {
    return !this.#ordered || this.#order.includes(sub);
  }

  #lockOf(sub: string): Semaphore.Semaphore {
    let lock = this.#subLocks.get(sub);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      this.#subLocks.set(sub, lock);
    }
    return lock;
  }

  /// Opens one account's database (skipping if already open or no longer signed in), returning the live `AccountDb`
  /// if published. Runs the open in an account-owned fiber serialized per sub so cancelling a single waiter never
  /// aborts the open or clears `isDeferred` prematurely.
  openAccount(sub: string, timing?: OpenTiming): Effect.Effect<AccountDb | undefined> {
    return Effect.gen({ self: this }, function* () {
      while (!this.#closed) {
        if (!this.#allowed(sub)) {
          this.#deferred.delete(sub);
          return undefined;
        }
        const live = this.#dbs.get(sub);
        if (live) {
          this.#deferred.delete(sub);
          return live;
        }
        const gen = this.#subGen.get(sub) ?? 0;
        let entry = this.#opening.get(sub);
        if (!entry || entry.gen !== gen) {
          const done = Deferred.makeUnsafe<AccountDb | undefined>();
          entry = { gen, done };
          this.#opening.set(sub, entry);
          const cur = entry;
          this.#runner.fork(
            Effect.gen({ self: this }, function* () {
              let result: AccountDb | undefined = undefined;
              yield* Effect.ensuring(
                this.#lockOf(sub).withPermits(1)(
                  Effect.map(this.#openLocked(sub, gen, timing), (db) => {
                    result = db;
                  }),
                ),
                Effect.sync(() => {
                  if (this.#opening.get(sub) === cur) this.#opening.delete(sub);
                  Deferred.doneUnsafe(done, Effect.succeed(result));
                }),
              );
            }),
          );
        }
        const db = yield* Deferred.await(entry.done);
        if (this.#closed) return undefined;
        // Generation changed while awaiting (sign-out + re-sign-in): loop to acquire the current generation's open.
        if ((this.#subGen.get(sub) ?? 0) !== gen) continue;
        return db ?? this.#dbs.get(sub);
      }
      return undefined;
    });
  }

  /// Opens the given accounts' databases in order, skipping any already open or no longer signed in.
  openAccounts(subs: readonly string[], timing?: OpenTiming): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      for (const sub of subs) {
        if (this.#closed) return;
        yield* this.openAccount(sub, timing);
      }
    });
  }

  /// Opens the signed-in accounts' databases (and reads the device's values): what the first view is answered from.
  open(subs: string[]): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      yield* this.loadDevice();
      this.setOrder(subs);
      yield* this.openAccounts(subs);
    });
  }

  /// Reads the persisted `/v1/me` document for a not-yet-opened account being signed out so its workspace credentials
  /// can still be cleaned up cleanly.
  #readUnopenedMe(sub: string): Effect.Effect<unknown> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#host.openDb) return undefined;
      const opened = yield* Effect.result(this.#host.openDb(dbName(sub)));
      if (opened._tag === "Failure") return undefined;
      const sql = opened.success;
      try {
        const rows = sql.all("SELECT json FROM account_doc WHERE name = 'me'");
        return rows.length > 0 && typeof rows[0][0] === "string" ? parseJson(rows[0][0]) : undefined;
      } catch {
        return undefined;
      } finally {
        try {
          sql.close();
        } catch {
          // Already closed.
        }
      }
    });
  }

  /// The accounts signed in now: a new one's database is opened; one signed out has its database removed.
  /// Intentionally deferred accounts still present in `subs` stay deferred (e.g. token refreshes firing `accounts.onChange`).
  accounts(subs: string[], explicitlyRemoved?: readonly string[]): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (this.#closed) return;
      const prevOrder = new Set(this.#order);
      const removed = new Set<string>();
      for (const sub of this.#order) if (!subs.includes(sub)) removed.add(sub);
      for (const sub of this.#dbs.keys()) if (!subs.includes(sub)) removed.add(sub);
      for (const sub of this.#deferred) if (!subs.includes(sub)) removed.add(sub);
      for (const sub of this.#opening.keys()) if (!subs.includes(sub)) removed.add(sub);
      if (explicitlyRemoved) for (const sub of explicitlyRemoved) if (!subs.includes(sub)) removed.add(sub);
      this.#order = [...subs];
      this.#ordered = true;
      // (an account let go of: every station's readings held go, told again within seconds)
      if (removed.size > 0) {
        this.#readings.clear();
        this.#readingsShown.clear();
      }
      for (const sub of removed) {
        this.#deferred.delete(sub);
        this.#subGen.set(sub, (this.#subGen.get(sub) ?? 0) + 1);
      }
      if (removed.size > 0 && this.#pendingDrafts.size > 0) {
        for (const [key, entry] of [...this.#pendingDrafts]) {
          if ([...removed].some((sub) => entry.deferred.has(sub) || entry.provisional === sub)) {
            this.#pendingDrafts.delete(key);
            this.#tell(entry.topic);
          }
        }
      }
      if (removed.size > 0 && this.#soon.size > 0) {
        for (const [key, entry] of [...this.#soon]) {
          // Once bound to a verified DB, only signing out THAT owning account discards the draft; unrelated deferred
          // accounts signing out must never drop a verified owner's debounced draft.
          const affected = entry.db !== undefined
            ? removed.has(entry.db.sub)
            : (entry.sub !== null && removed.has(entry.sub)) || [...removed].some((sub) => entry.deferred.has(sub));
          if (affected) {
            this.#soon.delete(key);
            this.#tell(entry.topic);
          }
        }
      }
      for (const sub of subs) {
        if (!prevOrder.has(sub)) this.#subGen.set(sub, (this.#subGen.get(sub) ?? 0) + 1);
      }
      // Serialize each removed account's close + `deleteDb` through its per-sub mutex concurrently so every removed
      // account enters its FIFO lock before any subsequent re-sign-in can open the same DB filename.
      if (removed.size > 0) {
        yield* Effect.forEach(
          [...removed],
          (sub) =>
            this.#lockOf(sub).withPermits(1)(
              Effect.gen({ self: this }, function* () {
                if (this.#closed) return;
                const db = this.#dbs.get(sub);
                let me: unknown;
                if (db) {
                  me = db.accountDoc("me");
                  this.#dbs.delete(sub);
                  this.#stopMaint(db);
                  this.#setNote(sub, null);
                  db.close();
                } else {
                  me = yield* this.#readUnopenedMe(sub);
                  this.#setNote(sub, null);
                }
                this.onSignedOut(sub, me);
                if (this.#host.deleteDb) yield* Effect.ignore(this.#host.deleteDb(dbName(sub)), { log: "Unhandled", message: "database deleted" });
                this.#tellAll();
              }),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }
      for (const sub of subs) {
        if (!this.#dbs.has(sub) && !this.#deferred.has(sub)) {
          yield* this.openAccount(sub);
        }
      }
    });
  }

  /// Opens one account DB while holding `#lockOf(sub)` for generation `gen`. Returns the published `AccountDb` or
  /// `undefined`, and clears `#deferred` only when `gen` still matches at publish or unrecoverable failure.
  #openLocked(sub: string, gen: number, timing?: OpenTiming): Effect.Effect<AccountDb | undefined> {
    return Effect.gen({ self: this }, function* () {
      const stillValid = () => !this.#closed && !this.#dbs.has(sub) && (this.#subGen.get(sub) ?? 0) === gen && this.#allowed(sub);
      if (!stillValid()) return this.#dbs.get(sub);
      let unstored: AccountDb | Sql | null = null;
      const closeUnstored = () => {
        if (unstored === null) return;
        const u = unstored;
        unstored = null;
        try {
          u.close();
        } catch {
          // Let go however it can be.
        }
      };
      return yield* Effect.ensuring(
        Effect.gen({ self: this }, function* () {
          if (!stillValid()) return undefined;
          const name = dbName(sub);
          let sql: Sql | null = null;
          let db: AccountDb | null = null;
          let note: DbNote | null = null;
          if (this.#host.openDb) {
            let opened = yield* this.#openFile(sub, name, timing);
            unstored = opened.db ?? opened.sql;
            // Damaged (found so now, or as an earlier core ran): made again, with what this device did itself.
            const tMark = timing ? this.#host.monotonicMs() : 0;
            const mark = yield* Effect.orElseSucceed(this.#host.storageGet(damagedKey(name)), () => null);
            if (timing) timing.openMs += this.#host.monotonicMs() - tMark;
            const damaged = opened.db === null ? opened.error instanceof SqlError && opened.error.kind === "corrupt" : mark !== null;
            if (damaged) {
              unstored = null;
              opened = yield* this.#makeAgain(sub, name, opened, opened.db === null ? opened.error.message : `as it ran: ${String(get(mark ? parseJson(mark) : null, "error") ?? "")}`);
              unstored = opened.db ?? opened.sql;
            }
            if (opened.db !== null) db = opened.db;
            else {
              closeUnstored();
              const busy = opened.error instanceof SqlError && opened.error.kind === "busy";
              note = { kind: busy ? "busy" : "failed", detail: opened.error.message };
              this.#report(busy ? "LocalDbBusy" : "LocalDbFailed", opened.error.message);
            }
          }
          if (db === null) {
            // Nothing to keep it in (another process holds it, or this host keeps nothing): kept in memory this run.
            const tMem = timing ? this.#host.monotonicMs() : 0;
            try {
              sql = this.#host.memoryDb?.() ?? null;
            } catch {
              sql = null;
            }
            if (timing) timing.openMs += this.#host.monotonicMs() - tMem;
            if (sql === null) {
              if (stillValid()) {
                this.#deferred.delete(sub);
                if (note) this.#setNote(sub, note);
                this.onDeferredCleared(sub);
              }
              return undefined;
            }
            unstored = sql;
            const tEnsure = timing ? this.#host.monotonicMs() : 0;
            try {
              db = new AccountDb(sub, name, sql, this.#runner, this.#derive, timing ? () => this.#host.monotonicMs() : undefined);
              if (timing) addSteps(timing, db);
              this.#ephemeral.add(db);
              unstored = db;
            } catch (e) {
              closeUnstored();
              if (stillValid()) {
                this.#deferred.delete(sub);
                this.#setNote(sub, { kind: "failed", detail: e instanceof Error ? e.message : String(e) });
                this.onDeferredCleared(sub);
              }
              return undefined;
            }
            if (timing) timing.ensureMs += this.#host.monotonicMs() - tEnsure;
          }
          if (!stillValid()) {
            closeUnstored();
            return undefined;
          }
          if (db.readOnly) note = { kind: "newer", detail: null };
          db.onCommit = (changes) => this.#committed(db, changes);
          if (this.onReplay) db.onReplay = (affected) => this.onReplay?.((station) => this.of(station) === db && affected(station));
          for (const [d, maker] of this.#makers) db.kept.made(d, maker);
          db.onFull = (full, error) => {
            this.#setNote(sub, full ? { kind: "full", detail: error } : null);
            if (!full) this.#maints.get(db)?.wake();
          };
          // Run legacy import before publishing `db` to `#dbs`, so sign-out cannot close `db` mid-import.
          const tImp = timing ? this.#host.monotonicMs() : 0;
          yield* this.onOpened(db);
          if (timing) timing.importMs += this.#host.monotonicMs() - tImp;
          if (!stillValid()) {
            closeUnstored();
            return undefined;
          }
          this.#dbs.set(sub, db);
          this.#deferred.delete(sub);
          unstored = null;
          this.#setNote(sub, note);
          this.onPublished(db);
          this.#startMaint(db);
          this.#keepWithin(db);
          this.#tellAll();
          return db;
        }),
        Effect.sync(closeUnstored),
      );
    });
  }

  /// An account's database file opened and read as the core uses it (Watched), or why not.
  #openFile(sub: string, name: string, timing?: OpenTiming): Effect.Effect<Opened> {
    return Effect.gen({ self: this }, function* () {
      const tOpen = timing ? this.#host.monotonicMs() : 0;
      const opened = yield* Effect.result(this.#host.openDb!(name));
      if (timing) timing.openMs += this.#host.monotonicMs() - tOpen;
      if (opened._tag === "Failure") return { db: null, sql: null, error: opened.failure };
      const sql = opened.success;
      const tEnsure = timing ? this.#host.monotonicMs() : 0;
      try {
        const db = new AccountDb(sub, name, new Watched(sql, (error) => this.#sawDamage(name, error)), this.#runner, this.#derive, timing ? () => this.#host.monotonicMs() : undefined);
        if (timing) {
          timing.ensureMs += this.#host.monotonicMs() - tEnsure;
          addSteps(timing, db);
        }
        return { db, sql };
      } catch (e) {
        if (timing) timing.ensureMs += this.#host.monotonicMs() - tEnsure;
        return { db: null, sql, error: unreadableRows(sqlError(e)) };
      }
    });
  }

  /// A damaged database made again: what this device did itself read from it as far as it can be, the file removed, a
  /// new one made with that in it. The rest comes again from the stations and the cloud, as for a new sign-in; what the
  /// device kept before the databases was brought into the damaged one already, and is not again.
  #makeAgain(sub: string, name: string, damaged: Opened, why: string): Effect.Effect<Opened> {
    return Effect.gen({ self: this }, function* () {
      const kept = damaged.sql ? rescue(damaged.sql) : [];
      try {
        if (damaged.db) damaged.db.close();
        else damaged.sql?.close();
      } catch {
        // Let go however it can be.
      }
      if (this.#host.deleteDb) {
        const gone = yield* Effect.result(this.#host.deleteDb(name));
        if (gone._tag === "Failure") return { db: null, sql: null, error: gone.failure };
      }
      const opened = yield* this.#openFile(sub, name);
      if (opened.db === null) return opened;
      let owned: AccountDb | Sql | null = opened.db;
      const closeOwned = () => {
        if (owned === null) return;
        const h = owned;
        owned = null;
        try {
          h.close();
        } catch {
          // Already closed.
        }
      };
      return yield* Effect.onInterrupt(
        Effect.gen({ self: this }, function* () {
          const sql = opened.sql;
          let rows = 0;
          try {
            sql.exec("BEGIN IMMEDIATE");
            for (const [table, columns, found] of kept) {
              const insert = `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
              for (const row of found) rows += sql.run(insert, row);
            }
            sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('imported', ?)", ["made again"]);
            sql.exec("COMMIT");
          } catch {
            try {
              sql.exec("ROLLBACK");
            } catch {
              // Rolled back already.
            }
          }
          // The mark goes, after any made as the damaged one was read here.
          const marking = this.#damaged.get(name);
          if (marking) yield* Effect.promise(() => marking);
          this.#damaged.delete(name);
          yield* Effect.ignore(this.#host.storageDelete(damagedKey(name)), { log: "Unhandled", message: "damage mark removed" });
          this.#report("LocalDbMadeAgain", `${why}; ${rows} rows of this device's kept`);
          owned = null;
          return opened;
        }),
        () => Effect.sync(closeOwned),
      );
    });
  }

  /// A damaged database found as the core ran: marked (once) to be made again as it is next opened. The core that found
  /// it waits for the mark before it ends (damageKept).
  #sawDamage(name: string, error: SqlError): void {
    if (this.#damaged.has(name)) return;
    this.#damaged.set(name, this.#runner.run(Effect.ignore(this.#host.storageSet(damagedKey(name), toJsonBytes({ error: error.message })), { log: "Unhandled", message: "damage mark kept" })));
  }

  /// Resolves once every damaged database found is marked so: what a core ending on a bug waits for (the hosts'
  /// onDefect), as the read that found the damage is what ends it.
  damageKept(): Promise<void> {
    return Promise.all(this.#damaged.values()).then(() => undefined);
  }

  /// An error the core goes on after, to the host's error tracking (`name` is what it is grouped by).
  #report(name: string, message: string): void {
    this.#host.report?.(Object.assign(new Error(message), { name }));
  }

  #setNote(sub: string, note: DbNote | null): void {
    const was = this.notes.get(sub);
    if (note === null ? was === undefined : equal(was, note)) return;
    if (note === null) this.notes.delete(sub);
    else this.notes.set(sub, note);
    this.onNote();
  }

  /// The database of an account.
  db(sub: string): AccountDb | undefined {
    return this.#dbs.get(sub);
  }

  /// Whether `db` is a writable persistent disk DB (not absent, not read-only, and not an ephemeral memory fallback).
  isPersistentDb(db: AccountDb | undefined): db is AccountDb {
    return db !== undefined && !db.readOnly && !this.#ephemeral.has(db);
  }

  /// Whether the station's owning account DB is a writable persistent DB (false on read-only or ephemeral fallback DBs).
  isStationWritable(station: string): boolean {
    return this.isPersistentDb(this.of(station));
  }

  /// Whether the workspace's owning account DB is a writable persistent DB (false on read-only or ephemeral fallback DBs).
  isWorkspaceWritable(workspace: string): boolean {
    return this.isPersistentDb(this.#ofWorkspace(workspace));
  }

  /// The databases open now, in signed-in account order.
  dbs(): AccountDb[] {
    if (!this.#ordered) return [...this.#dbs.values()];
    const out: AccountDb[] = [];
    for (const sub of this.#order) {
      const db = this.#dbs.get(sub);
      if (db !== undefined) out.push(db);
    }
    return out;
  }

  #ofWorkspace(workspace: string): AccountDb | undefined {
    const sub = this.#owner(workspace);
    return sub === null ? undefined : this.#dbs.get(sub);
  }

  /// The database that keeps a station's.
  of(station: string): AccountDb | undefined {
    return this.#ofWorkspace(workspaceOf(station));
  }

  #committed(db: AccountDb, changes: Changes): void {
    if (!db.full && !this.#closed) this.onDbCommitted(db);
    // (asked at each commit of its own while one is owed, a few numbers of SQLite's: the commit that made the room
    // may be the last for long; never as another database commits, its own burst maybe still to be rolled back)
    if (this.#roomOwed.has(db)) {
      if (this.#dbs.get(db.sub) !== db) this.#roomOwed.delete(db);
      else if (!this.#transcriptsPast(db, this.#cap())) {
        this.#roomOwed.delete(db);
        this.onRoomAgain((station) => this.of(station) === db);
      }
    }
    const maint = this.#maints.get(db);
    if (maint !== undefined && db.closedJobsWritten() >= CLOSED_JOBS_KEPT && !maint.has("jobs.prune")) this.#prune(db, maint);
    // (a write written again after one that failed: an executor paused for it goes on)
    maint?.wake();
    if (changes.logs.size > 0) {
      const now = this.#host.nowMs();
      if (now - this.#keptAt >= KEPT_CHECK_MS) {
        this.#keptAt = now;
        for (const db of this.#dbs.values()) {
          if (now >= (this.#keptUntil.get(db) ?? -Infinity)) this.#keepWithin(db);
        }
      }
    }
    for (const topic of changes.topics.values()) {
      if (topic.topic.startsWith("$")) this.#tellQuery(topic);
      else this.#tell(topic);
    }
    const slackStations = new Set<string>();
    for (const [table, station, id] of changes.logs.values()) {
      this.#tellQuery({ topic: "$log", table, station, id });
      if (table === "slack") {
        this.#tellQuery({ topic: "$slack-said", station, session: id });
        slackStations.add(station);
      }
      for (const l of this.#logChanged) l(table, station, id);
    }
    for (const station of slackStations) this.#refreshSlackNames(station);
    // On SQLite rollback (e.g. disk full), `readChats` holds uncommitted before/after diffs: mark all live caches for
    // `db` dirty so subscribers re-read durable SQLite state instead of applying rolled-back deltas into RAM.
    if (changes.rolledBack) {
      for (const entry of this.#chatWindows.values()) {
        if (entry.db === db) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      for (const entry of this.#chatGroupLatests.values()) {
        if (entry.db === db) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      for (const entry of this.#markedStations.values()) {
        if (entry.db === db) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      for (const [st, entry] of this.#archiveFilters) {
        if (entry.db === db) this.#archiveFilters.delete(st);
      }
    }
    // Each declared read told by the keys a written row says, before and after (db/chat-reads.ts `of`), one with `by`
    // only where what of a row its answer reads differs before and after (or the row came or went); the records a read
    // found by their own keys (CHAT_RECORD); whether it is marked worked out only while the station's marks are read.
    for (const [station, rows] of changes.readChats) {
      const markedEntry = !changes.rolledBack ? this.#markedStations.get(`${db.name}${SEP}${station}`) : undefined;
      const trackMarked = markedEntry !== undefined && markedEntry.db === db && !markedEntry.dirty;
      const markedRead = this.#queryReads.has(readKeyStr(CHAT_READS.marked.name, [station])) || trackMarked;
      const told = new Set<string>();
      const tellKey = (key: string) => {
        if (told.has(key)) return;
        told.add(key);
        this.#tellQueryKey(key);
      };
      const trackLiveCaches = !changes.rolledBack && (this.#chatWindows.size > 0 || this.#chatGroupLatests.size > 0);
      const cachePairs: [ChatKeys | undefined, ChatKeys | undefined][] | null = trackLiveCaches ? [] : null;
      let markedTouched = false;
      for (const row of rows.values()) {
        tellKey(readKeyStr(CHAT_RECORD, [station, row.archived ? 1 : 0, row.id]));
        const keysOf = (value: unknown, ord: number | undefined) => {
          const tone = !row.archived ? this.#derive.tone(value) : null;
          const asks = !row.archived && this.#derive.asks(value);
          return chatKeys(
            station,
            row.archived,
            row.id,
            value,
            markedRead && !row.archived && (tone !== null || asks),
            { state: this.#derive.state(value), watched: this.#derive.watched(value), waiting: this.#derive.waiting?.(value) ?? false, tone, asking: !row.archived && (tone === "wait" || asks) },
            ord ?? 0,
          );
        };
        const before = row.before === undefined ? undefined : keysOf(row.before, row.ordBefore);
        const after = row.after === undefined ? undefined : keysOf(row.after, row.ordAfter);
        if (cachePairs !== null) cachePairs.push([before, after]);
        if (trackMarked && !row.archived) {
          const inAfter = after !== undefined && !after.led && after.marked;
          if (inAfter) {
            const rec = after!.record;
            if (markedEntry!.rows.get(row.id) !== rec) {
              markedEntry!.rows.set(row.id, rec);
              markedTouched = true;
            }
          } else if (markedEntry!.rows.delete(row.id)) {
            markedTouched = true;
          }
        }
        const between = (row.between ?? []).map((v) => keysOf(v, row.ordAfter));
        for (const read of CHAT_READ_LIST) {
          if (read.by !== undefined && before !== undefined && after !== undefined && equal(read.by(before), read.by(after))) continue;
          const isArchProj = read === CHAT_READS.stationArchivedProjects;
          const isArchTag = read === CHAT_READS.stationArchivedTags;
          for (const c of read.by !== undefined ? [before, after] : [before, after, ...between]) {
            if (c !== undefined) {
              for (const k of read.of(c)) {
                if (isArchProj || isArchTag) {
                  const hit = this.#archiveFilters.get(station);
                  if (hit !== undefined) {
                    if (isArchProj) hit.projects = undefined;
                    if (isArchTag) hit.tags = undefined;
                  }
                }
                tellKey(readKeyStr(read.name, k));
              }
            }
          }
        }
      }
      if (markedTouched && markedEntry !== undefined) {
        markedEntry.list = rebuildMarkedList(markedEntry.rows);
        markedEntry.signal.set((markedEntry.revision = ++this.#revisions));
      }
      if (cachePairs !== null && cachePairs.length > 0) this.#updateLiveChatCaches(db, station, cachePairs);
    }
    for (const [station, rows] of changes.chats) {
      const list = [...rows.values()];
      for (const l of this.#chatsChanged) l(station, list, changes.firstChats.has(station));
    }
    for (const [station, session] of changes.freed) for (const l of this.#freed) l(station, session);
    for (const [station, session] of changes.came) {
      this.#movedSeen.touch(station);
      for (const l of this.#came) l(station, session);
    }
  }

  // ── chats moved to another station ──

  readonly #freed: ((station: string, session: string) => void)[] = [];
  readonly #came: ((station: string, session: string) => void)[] = [];
  readonly #movedSeen = new Marks();

  /// Hears a chat the station it went to said came from `station` (db/account.ts `#came`), after the burst that wrote it.
  onCame(listener: (station: string, session: string) => void): void {
    this.#came.push(listener);
  }

  /// Hears a chat that came back to `station` (db/account.ts Changes `freed`): its rows to be made again.
  onFreed(listener: (station: string, session: string) => void): void {
    this.#freed.push(listener);
  }

  /// Where `station` said its chat of `session` went (undefined: it did not, or it came back); read so, made again as
  /// that changes.
  moved(station: string, session: string): MovedTo | undefined {
    this.#movedSeen.read(station);
    return this.of(station)?.moved(station, session);
  }

  /// The session of `station`'s chat of `thread` that it said went elsewhere.
  movedThread(station: string, thread: number): string | undefined {
    this.#movedSeen.read(station);
    return this.of(station)?.movedThread(station, thread);
  }

  /// The sessions `station` said went elsewhere.
  movedFrom(station: string): string[] {
    return this.of(station)?.movedFrom(station) ?? [];
  }

  /// `station` says its chat of `session` went to `to` (null: came back): whether that changed what was known.
  putMoved(station: string, session: string, to: MovedTo | null): boolean {
    const changed = this.of(station)?.putMoved(station, session, to) ?? false;
    if (changed) this.#movedSeen.touch(station);
    return changed;
  }

  /// Where a chat of `station` is now (by its session, or its thread there), as the stations said it went, station by
  /// station: its station, session and thread there; null where none said it went, or what they said goes round.
  chatNow(station: string, by: { session: string } | { thread: number }): { station: string; session: string; thread: number | null } | null {
    const session = "session" in by ? by.session : this.movedThread(station, by.thread);
    if (session === undefined) return null;
    const first = this.moved(station, session);
    if (first === undefined || first.station === station) return null;
    let at = first.station;
    let thread: number | null = first.there;
    const second = this.moved(at, session);
    if (second === undefined) return { station: at, session, thread };
    if (second.station === station || second.station === at) return null;
    const seen = new Set<string>([station, at, second.station]);
    at = second.station;
    thread = second.there;
    for (;;) {
      const to = this.moved(at, session);
      if (to === undefined) break;
      if (seen.has(to.station)) return null;
      seen.add(to.station);
      at = to.station;
      thread = to.there;
    }
    return { station: at, session, thread };
  }


  /// Hears every held topic that changes.
  onChange(listener: (topic: Topic) => void): void {
    this.#changed.push(listener);
  }

  /// Hears the entries or transcript items of a log that changed.
  onLogChange(listener: (table: string, station: string, id: string) => void): void {
    this.#logChanged.push(listener);
  }

  /// Hears a station's sidebar rows that changed in a burst, before and after (`first`: they were read for the first
  /// time).
  onChats(listener: (station: string, changes: RowChange[], first: boolean) => void): void {
    this.#chatsChanged.push(listener);
  }

  #tell(topic: Topic): void {
    if (topic.topic === "*") {
      this.#namedPairs.clear();
      for (const entry of this.#chatWindows.values()) {
        entry.dirty = true;
        entry.signal.set((entry.revision = ++this.#revisions));
      }
      for (const entry of this.#chatGroupLatests.values()) {
        entry.dirty = true;
        entry.signal.set((entry.revision = ++this.#revisions));
      }
      for (const entry of this.#markedStations.values()) {
        entry.dirty = true;
        entry.signal.set((entry.revision = ++this.#revisions));
      }
      this.#archiveFilters.clear();
      for (const read of this.#queryReads.values()) read.signal.set((read.revision = ++this.#revisions));
      for (const read of this.#listReads.values()) read.signal.set(this.of(read.station)?.listed(read.station, read.kind) ?? false);
      for (const station of this.#slackNamesReads.keys()) this.#refreshSlackNames(station);
    } else {
      this.#tellQuery(topic);
      const kind = LIST_OF[topic.topic];
      if (kind !== undefined && typeof topic.station === "string") {
        const list = this.#listReads.get(`${kind}\u0000${topic.station}`);
        if (list) list.signal.set(this.of(list.station)?.listed(list.station, list.kind) ?? false);
      }
    }
    for (const l of this.#changed) l(topic);
  }

  #tellQueryKey(key: string): void {
    const read = this.#queryReads.get(key);
    if (read) read.signal.set((read.revision = ++this.#revisions));
  }

  #tellQuery(topic: Topic): void {
    if (topic.topic === "$station-reset" && typeof topic.station === "string") {
      const st = topic.station;
      for (const entry of this.#chatWindows.values()) {
        if (entry.stationSet.has(st)) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      for (const entry of this.#chatGroupLatests.values()) {
        if (entry.station === st) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      for (const entry of this.#markedStations.values()) {
        if (entry.station === st) {
          entry.dirty = true;
          entry.signal.set((entry.revision = ++this.#revisions));
        }
      }
      this.#archiveFilters.delete(st);
    }
    this.#tellQueryKey(queryTopicKey(topic));
  }

  #updateLiveChatCaches(db: AccountDb, station: string, pairs: readonly [ChatKeys | undefined, ChatKeys | undefined][]): void {
    for (const entry of this.#chatWindows.values()) {
      if (entry.db !== db || !entry.stationSet.has(station) || entry.dirty || entry.limit <= 0) continue;
      let touched = false;
      for (let pi = 0; pi < pairs.length; pi++) {
        const [before, after] = pairs[pi]!;
        const inBefore = matchesChatWindow(before, entry);
        const inAfter = matchesChatWindow(after, entry);
        if (!inBefore && !inAfter) continue;
        const id = (after ?? before)!.id;
        let idx = -1;
        for (let i = 0; i < entry.rows.length; i++) {
          const r = entry.rows[i]!;
          if (r.station === station && r.id === id) {
            idx = i;
            break;
          }
        }
        if (inBefore && inAfter) {
          const b = before!;
          const a = after!;
          const pinSame = b.pinnedAt === a.pinnedAt;
          if (idx >= 0) {
            if (!pinSame) {
              entry.dirty = true;
              touched = true;
              break;
            }
            if (a.lastActive === b.lastActive && a.ord === b.ord) continue;
            if (a.lastActive > b.lastActive || (a.lastActive === b.lastActive && a.ord <= b.ord)) {
              const cur = entry.rows[idx]!;
              entry.rows = entry.rows.slice();
              entry.rows[idx] = { station: cur.station, archived: cur.archived, id: cur.id, cols: [a.pinnedAt, a.lastActive, a.ord], record: undefined };
              entry.rows.sort((x, y) => chatWindowRowCompare(x, y, entry.place));
              touched = true;
            } else {
              entry.dirty = true;
              touched = true;
              break;
            }
          } else {
            if (pinSame && a.lastActive === b.lastActive && a.ord === b.ord) continue;
            if (entry.rows.length === entry.limit) {
              // An eligible row outside a full window can displace only its tail. Keep the old array
              // intact and use the new cutoff for the very next change in this burst.
              const next: ChatFound = { station, archived: a.archived, id, cols: [a.pinnedAt, a.lastActive, a.ord], record: undefined };
              const tail = entry.limit - 1;
              if (chatWindowRowCompare(next, entry.rows[tail]!, entry.place) >= 0) continue;
              let lo = 0, hi = tail;
              while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (chatWindowRowCompare(next, entry.rows[mid]!, entry.place) < 0) hi = mid;
                else lo = mid + 1;
              }
              entry.rows = entry.rows.slice(0, tail);
              entry.rows.splice(lo, 0, next);
              touched = true;
              continue;
            }
            entry.dirty = true;
            touched = true;
            break;
          }
        } else if (!inBefore && inAfter) {
          const a = after!;
          if (idx === -1 && entry.rows.length === entry.limit && a.pinnedAt === null) {
            const tail = entry.rows[entry.limit - 1]!;
            const tailPin = typeof tail.cols[0] === "number";
            const tailLa = typeof tail.cols[1] === "number" ? tail.cols[1] : 0;
            if (tailPin || a.lastActive < tailLa) continue;
          }
          entry.dirty = true;
          touched = true;
          break;
        } else {
          if (idx === -1) continue;
          entry.dirty = true;
          touched = true;
          break;
        }
      }
      if (touched) entry.signal.set((entry.revision = ++this.#revisions));
    }
    for (const entry of this.#chatGroupLatests.values()) {
      if (entry.db !== db || entry.station !== station || entry.dirty) continue;
      let touched = false;
      let mutated = false;
      for (let pi = 0; pi < pairs.length; pi++) {
        const [before, after] = pairs[pi]!;
        const inBefore = matchesChatGroupLatest(before, entry);
        const inAfter = matchesChatGroupLatest(after, entry);
        if (!inBefore && !inAfter) continue;
        if (inBefore && inAfter && before!.project === after!.project) {
          const proj = after!.project;
          const curMax = entry.maxByProj.get(proj);
          if (typeof curMax !== "number") {
            entry.dirty = true;
            touched = true;
            break;
          }
          if (after!.lastActive === before!.lastActive) continue;
          if (after!.lastActive > curMax) {
            entry.maxByProj.set(proj, after!.lastActive);
            mutated = true;
            touched = true;
          } else if (before!.lastActive < curMax && after!.lastActive <= curMax) {
            continue;
          } else {
            entry.dirty = true;
            touched = true;
            break;
          }
        } else if (!inBefore && inAfter) {
          const proj = after!.project;
          const curMax = entry.maxByProj.get(proj);
          if (typeof curMax === "number") {
            if (after!.lastActive <= curMax) continue;
            entry.maxByProj.set(proj, after!.lastActive);
            mutated = true;
            touched = true;
          } else {
            entry.dirty = true;
            touched = true;
            break;
          }
        } else if (inBefore && !inAfter) {
          const proj = before!.project;
          const curMax = entry.maxByProj.get(proj);
          if (typeof curMax === "number" && before!.lastActive < curMax) continue;
          entry.dirty = true;
          touched = true;
          break;
        } else {
          entry.dirty = true;
          touched = true;
          break;
        }
      }
      if (mutated && !entry.dirty) entry.rows = rebuildGroupLatestRows(entry.maxByProj);
      if (touched) entry.signal.set((entry.revision = ++this.#revisions));
    }
  }

  /// Registers a reactive read dependency on `record(name, sub)` without querying SQLite (used when an authoritative
  /// in-memory `/v1/me` is already held in `#liveMe`).
  trackAccountRecord(sub: string, name: string): void {
    this.#readQuery({ topic: "$account-record", account: sub, name });
  }

  /// Notifies reactive readers subscribed to `record(name, sub)` when an account's in-memory record changes without a
  /// live DB commit (e.g. authoritative `/v1/me` retained in memory while disk DB open failed and no memoryDb exists).
  notifyAccountRecord(sub: string, name: string): void {
    this.#tellQuery({ topic: "$account-record", account: sub, name });
  }

  #trackKey(key: string): { signal: ReactiveSource<number>; revision: number } {
    let read = this.#queryReads.get(key);
    if (!read) {
      const revision = ++this.#revisions;
      const node = signal(revision, () => this.#queryReads.delete(key));
      read = { signal: node, revision };
      this.#queryReads.set(key, read);
    }
    read.signal.get();
    return read;
  }

  #readQuery(topic: Topic): void {
    if (!tracking()) return;
    this.#trackKey(queryTopicKey(topic));
    if (typeof topic.station === "string") this.#trackKey(stationResetKey(topic.station));
  }

  #readKey(name: string, k: ReadKey): void {
    if (!tracking()) return;
    this.#trackKey(readKeyStr(name, k));
    this.#trackKey(stationResetKey(k[0]));
  }

  #refreshSlackNames(station: string): void {
    const read = this.#slackNamesReads.get(station);
    if (!read) return;
    const names = this.of(station)?.slackNames(station) ?? [];
    if (!read.sawDifferent && equal(read.names, names)) return;
    read.names = names;
    read.sawDifferent = false;
    read.signal.set(++read.revision);
  }

  /// Every held topic may have changed (a database opened or gone): those live are read again.
  #tellAll(): void {
    this.#tell({ topic: "*" });
  }

  /// Resolves once every write asked for so far is committed (what showing noted too, written now: `flushMd`).
  get written(): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.flushMd();
      return Effect.all([...this.#dbs.values()].map((db) => db.written), { discard: true });
    });
  }

  /// Resolves ONLY once the owning account database for `ws` durably commits to SQLite; fails with `SqlError` on
  /// rollback / disk full (or if no owning database is open).
  writtenDurableForWorkspace(ws: string): Effect.Effect<void, SqlError> {
    return Effect.suspend(() => {
      const db = this.#ofWorkspace(ws);
      if (db === undefined) return Effect.fail(new SqlError("workspace account database unavailable", "other"));
      // (one kept in memory alone, its file not opened: nothing written to it outlives the app)
      if (!this.isPersistentDb(db)) return Effect.fail(new SqlError("workspace account database is not on disk", "other"));
      return db.writtenDurable;
    });
  }

  /// Resolves ONLY once the account database for `sub` commits pending writes to SQLite; fails with `SqlError` on
  /// rollback / disk full (or if no persistent database is open for `sub`).
  writtenDurableForAccount(sub: string): Effect.Effect<void, SqlError> {
    return Effect.suspend(() => {
      const db = this.#dbs.get(sub);
      if (db === undefined) return Effect.fail(new SqlError("account database unavailable", "other"));
      // (one kept in memory alone, its file not opened, or read-only: nothing written to it outlives the app)
      if (!this.isPersistentDb(db)) return Effect.fail(new SqlError("account database is not on disk", "other"));
      return db.writtenDurable;
    });
  }

  // ── held topics ──

  /// A held topic's value, kept as it is (frozen: shared, the same object while it does not change); undefined while
  /// nothing is known of it. A list is loaded the first time it is asked for.
  shared(topic: Topic): unknown {
    // (read in a computed, it is made again as the topic changes: #tell)
    this.#readQuery(topic);
    const s = (k: string) => String(topic[k]);
    if (topic.topic === "prefs") return this.device.get("prefs", "device");
    if (topic.topic === "drivePlace") {
      const owner = typeof topic.station === "string" ? this.of(topic.station)?.sub : undefined;
      return owner ? this.device.get("drive_place", placeOf(owner, topic)) : undefined;
    }
    if (topic.topic === "draft") {
      const key = `${s("station")}${SEP}${s("chat")}`;
      const soon = this.#soon.get(key);
      if (soon) return soon.value;
      const pending = this.#pendingDrafts.get(key);
      if (pending) return pending.value;
      return this.verifiedOf(s("station"))?.draft(s("station"), s("chat"));
    }
    if (topic.topic === "loginSessions") return this.#dbs.get(s("account"))?.accountDoc("login_sessions");
    if (topic.topic === "workspace") return this.#ofWorkspace(s("workspace"))?.workspace(s("workspace"));
    const station = typeof topic.station === "string" ? topic.station : null;
    if (station === null) return undefined;
    const db = this.of(station);
    if (!db) return undefined;
    const kind = LIST_OF[topic.topic];
    if (kind) return db.list(station, kind);
    switch (topic.topic) {
      case "overview":
        if (this.#overlaid(station)) return this.shown(topic);
        return this.#rawOverview(topic);
      case "stationUsage":
        return usageDetails(db, station);
      case "drive":
        return db.stationDoc(station, driveDoc(s("root"), s("path")));
      case "session":
        return db.detail(station, s("key"));
      case "job":
        return db.job(station, s("id"));
      case "slackApp":
        return db.slackApp(station, s("connect"));
    }
    return undefined;
  }

  /// A held topic's value as sent directly to a subscribed UI (`Store.setHeld`): for `workspace`, reattaches
  /// `station_memberships` kept beside it so internal views reading `shared` never pay to read repeated peer owner lists.
  held(topic: Topic): unknown {
    const v = this.shared(topic);
    if (topic.topic !== "workspace" || !isObject(v) || "station_memberships" in v) return v;
    const sm = this.workspaceMemberships(String(topic.workspace));
    if (sm === undefined) return v;
    const hit = workspaceHeldCache.get(v);
    if (hit && hit.sm === sm) return hit.value;
    const value = frozen({ ...v, station_memberships: sm });
    workspaceHeldCache.set(v, { sm, value });
    return value;
  }

  /// Cross-workspace `station_memberships` stored beside `workspace` (`db/docs.ts` `workspaceMemberships`).
  workspaceMemberships(workspace: string): unknown {
    return this.#ofWorkspace(workspace)?.workspaceMemberships(workspace);
  }

  /// A held topic's value, a copy to change.
  get(topic: Topic): unknown {
    const v = topic.topic === "overview" ? this.#rawOverview(topic) : this.held(topic);
    return v === undefined ? undefined : structuredClone(v);
  }

  /// Whether a station's overview is shown with what is being done to it here (a profile's models being saved, a
  /// sign-in's step): `shared` gives it so, made anew, not as it is held.
  #overlaid(station: string): boolean {
    const prefix = station + SEP;
    for (const k of this.#modelEdits.keys()) if (k.startsWith(prefix)) return true;
    for (const k of this.#loginSteps.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }

  /// The overview kept, its readings held over it (`overview-readings.ts`), as `{ ...overview, ...readings }`.
  #rawOverview(topic: Topic): unknown {
    const station = String(topic.station);
    const kept = this.of(station)?.stationDoc(station, "overview");
    const readings = this.#readings.get(station);
    if (readings === undefined || !isObject(kept)) return kept;
    const was = this.#readingsShown.get(station);
    if (was !== undefined && was.kept === kept && was.readings === readings) return was.shown;
    const shown = frozen({ ...kept, ...readings });
    this.#readingsShown.set(station, { kept, readings, shown });
    return shown;
  }

  /// A station's readings moved, nothing else of its overview: what reads its overview whole reads it again, and
  /// nothing kept is made again (1:1 with `overview_readings.pion` `overview_readings_changed`).
  #overviewReadingsWritten(station: string): void {
    this.#tell({ topic: "overview", station });
  }

  /// Applies a top-level `overview-patch` (`set` / `del` / `profilesPatch`) onto the stored raw overview without baking
  /// temporary optimistic overlays (`#modelEdits` / `#loginSteps`) into SQLite. Returns false when no base overview is
  /// held yet or when `profilesPatch` cannot be applied cleanly against the held profiles list (fail-open refetch).
  patchOverview(
    station: string,
    set: Record<string, unknown> | null,
    del: readonly string[] | null,
    profilesPatch: { set: readonly unknown[] } | null = null,
  ): boolean {
    const topic: Topic = { topic: "overview", station };
    const kept = this.of(station)?.stationDoc(station, "overview");
    const prev = this.#rawOverview(topic);
    if (!isObject(prev) || !isObject(kept)) return false;
    let patchedProfiles: unknown[] | undefined;
    if (profilesPatch !== null && profilesPatch.set.length > 0) {
      if (del !== null && del.includes("profiles")) return false;
      const baseProfiles = set !== null && Object.prototype.hasOwnProperty.call(set, "profiles") ? set.profiles : prev.profiles;
      if (!Array.isArray(baseProfiles)) return false;
      const pending = new Map<string, unknown>();
      for (const item of profilesPatch.set) {
        if (!isObject(item) || typeof item.id !== "string" || item.id === "") return false;
        pending.set(item.id, item);
      }
      // Only the first occurrence in the base is replaced. Never edit the held snapshot or the caller's set.
      const nextProfiles = baseProfiles.slice();
      for (let i = 0; i < baseProfiles.length; i++) {
        const row = baseProfiles[i];
        if (!isObject(row) || typeof row.id !== "string") continue;
        const item = pending.get(row.id);
        if (item === undefined) continue;
        nextProfiles[i] = item;
        pending.delete(row.id);
        if (pending.size === 0) break;
      }
      if (pending.size > 0) return false;
      patchedProfiles = nextProfiles;
    }
    // (a station tells its machine's, disk's, processes' and copies' raw values with every patch, `OVERVIEW_REFRESH_KEYS`:
    // where they and the rest are as held, nothing is written, rather than the whole overview made into text, written,
    // its parts made again by SQLite's triggers and parsed back on the core's thread)
    const setSame = set === null || Object.entries(set).every(([k, v]) => Object.prototype.hasOwnProperty.call(prev, k) && equal(prev[k], v));
    const delSame = del === null || del.every((k) => !Object.prototype.hasOwnProperty.call(prev, k));
    const profilesPatchSame = patchedProfiles === undefined || (Object.prototype.hasOwnProperty.call(prev, "profiles") && equal(prev.profiles, patchedProfiles));
    if (setSame && delSame && profilesPatchSame) return true;
    // (none but its readings moved: held over the overview kept, nothing written, `overview-readings.ts`)
    const moved = patchedProfiles === undefined || (Object.prototype.hasOwnProperty.call(kept, "profiles") && equal(kept.profiles, patchedProfiles)) ? readingsOf(kept, set, del) : null;
    if (moved !== null) {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(this.#readings.get(station) ?? {})) {
        if ((set === null || !Object.prototype.hasOwnProperty.call(set, k)) && (del === null || !del.includes(k))) next[k] = v;
      }
      Object.assign(next, moved);
      if (Object.keys(next).length === 0) this.#readings.delete(station);
      else this.#readings.set(station, frozen(next));
      this.#overviewReadingsWritten(station);
      return true;
    }
    const next: Record<string, unknown> = { ...prev };
    if (set !== null) for (const [k, v] of Object.entries(set)) next[k] = v;
    if (del !== null) for (const k of del) delete next[k];
    if (patchedProfiles !== undefined) next.profiles = patchedProfiles;
    this.set(topic, next);
    return true;
  }

  /// Whether a list topic's rows are loaded (a view reads them at once), or it holds none.
  loaded(topic: Topic): boolean {
    const kind = LIST_OF[topic.topic];
    const station = typeof topic.station === "string" ? topic.station : null;
    if (!kind || station === null) return true;
    const db = this.of(station);
    return !db || !db.listed(station, kind) || db.loaded(station, kind);
  }

  /// A topic nobody reads any more: what was loaded for it goes.
  release(topic: Topic): void {
    const kind = LIST_OF[topic.topic];
    const station = typeof topic.station === "string" ? topic.station : null;
    if (kind && station !== null) this.of(station)?.release(station, kind);
  }

  /// The visible selection over confirmed data (a profile's named models being saved shown as named).
  shown(topic: Topic): unknown {
    const value = topic.topic === "overview" ? structuredClone(this.#rawOverview(topic)) : this.get(topic);
    if (value === undefined) return undefined;
    if (topic.topic === "overview" && isObject(value) && Array.isArray(value.profiles)) {
      for (const p of value.profiles) {
        if (!isObject(p)) continue;
        this.#overlayProfileModels(String(topic.station), p);

      }
    }
    if (topic.topic === "overview" && isObject(value)) {
      const station = String(topic.station);
      for (const [key, step] of this.#loginSteps) {
        if (!key.startsWith(station + SEP) || loginAt(value, step.id) !== step.from) continue;
        const logins: unknown[] = Array.isArray(value.logins) ? value.logins : (value.logins = []);
        const i = logins.findIndex((l) => isObject(l) && l.id === step.id);
        if (i < 0) logins.push({ id: step.id, runtime: get(step.job, "runtime"), job: step.job, created: null, error: null });
        else logins[i] = { ...(logins[i] as object), job: step.job };
      }
    }
    return value;
  }

  #overlayProfileModels(station: string, p: Record<string, unknown>): void {
    const patches = this.#modelEdits.get(join([station, typeof p.id === "string" ? p.id : ""]));
    if (patches === undefined) return;
    if (patches.some((patch) => patch.modelPolicy !== undefined)) {
      // A policy change may take a fresh catalog snapshot. Keep the confirmed selection visible until it arrives.
      p.modelsSaving = [...new Set(patches.flatMap((patch) => MODEL_DELTA_FIELDS.flatMap((field) => modelNames(patch[field]))))];
      return;
    }
    const keyOf = p.modelPolicy === "allowlist" ? exactModelKey : model.key;
    const edit: ModelPatch = {};
    let profile: unknown = p;
    for (const patch of patches) {
      const next = modelReplacements(profile, patch);
      Object.assign(edit, next);
      profile = {
        modelPolicy: p.modelPolicy,
        check: p.check,
        named: next.models ?? get(profile, "named"),
        disabledModels: next.disabledModels ?? get(profile, "disabledModels"),
      };
    }
    const changed = new Set<unknown>();
    const wasNamed: unknown[] = Array.isArray(p.named) ? p.named : [];
    const wasDisabled: unknown[] = Array.isArray(p.disabledModels) ? p.disabledModels : [];
    const nextNamed: unknown[] = edit.models !== undefined ? (Array.isArray(edit.models) ? edit.models : []) : wasNamed;
    const nextDisabled: unknown[] = edit.disabledModels !== undefined ? (Array.isArray(edit.disabledModels) ? edit.disabledModels : []) : wasDisabled;
    const symmetric = (before: unknown[], after: unknown[]) => {
      const was = new Set(before);
      const next = new Set(after);
      for (const m of was) if (!next.has(m)) changed.add(m);
      for (const m of next) if (!was.has(m)) changed.add(m);
    };
    if (edit.models !== undefined) {
      symmetric(wasNamed, nextNamed);
      p.named = nextNamed as never;
    }
    if (edit.disabledModels !== undefined) {
      symmetric(wasDisabled, nextDisabled);
      if (nextDisabled.length > 0) p.disabledModels = nextDisabled as never;
      else delete p.disabledModels;
    }
    p.modelsSaving = [...changed];
    const wasNamedSet = new Set(wasNamed);
    const baseRest = (Array.isArray(p.models) ? p.models : []).filter((m) => !wasNamedSet.has(m));
    const namedKeys = new Set(nextNamed.filter((m): m is string => typeof m === "string").map(keyOf));
    const removedNamedKeys = new Set(wasNamed.filter((m): m is string => typeof m === "string").map(keyOf).filter((k) => !namedKeys.has(k)));
    const keptWasDisabled = wasDisabled.filter((m) => !(typeof m === "string" && removedNamedKeys.has(keyOf(m))));
    const checkModels = isObject(p.check) && Array.isArray(p.check.models) ? p.check.models : [];
    const pool = [...nextNamed, ...baseRest, ...keptWasDisabled, ...checkModels];
    const seen = new Set<string>();
    const disKeys = new Set(nextDisabled.filter((m): m is string => typeof m === "string").map(keyOf));
    const merged: unknown[] = [];
    for (const m of pool) {
      if (typeof m === "string") {
        const k = keyOf(m);
        if (seen.has(k) || disKeys.has(k)) continue;
        seen.add(k);
        merged.push(m);
      } else if (!merged.some((x) => equal(x, m))) {
        merged.push(m);
      }
    }
    p.models = merged as never;
  }

  /// A step of a sign-in for a new profile as its station answered it (`job`), taken from the state `from` (one of them,
  /// where several; null: the login not listed yet): shown while the overview still has it there. No job (dropped): let go.
  stepLogin(station: string, id: string, job: unknown, from: string | readonly string[] | null): void {
    const key = join([station, id]);
    this.#loginSteps.delete(key);
    const was = loginAt(this.#rawOverview({ topic: "overview", station }), id);
    const took = Array.isArray(from) ? was !== null && from.includes(was) : was === from;
    if (isObject(job) && took) this.#loginSteps.set(key, { id, job, from: was });
    this.#tell({ topic: "overview", station });
    this.#tellQuery({ topic: "$overview-fit", station });
    this.#tellQuery({ topic: "$overview-chat", station });
    this.#tellQuery({ topic: "$overview-profiles", station });
    this.#tellQuery({ topic: "$overview-profiled", station });
    this.#tellQuery({ topic: "$overview-connects", station });
    this.#tellQuery({ topic: "$overview-settings", station });
  }

  /// What hears each station's overview as it is written (views/moving-gate.ts: the moves asked here it settles).
  readonly overviewHeard: ((station: string, overview: unknown) => void)[] = [];

  /// The steps an overview of the station has gone past (or that it no longer has where they were): let go; and what
  /// hears the overview told of it (`overviewHeard`).
  #loginsMoved(station: string, overview: unknown): void {
    for (const heard of this.overviewHeard) heard(station, overview);
    for (const [key, step] of [...this.#loginSteps]) if (key.startsWith(station + SEP) && loginAt(overview, step.id) !== step.from) this.#loginSteps.delete(key);
  }

  beginModels(station: string, id: string, models?: unknown, disabledModels?: unknown): void {
    const key = join([station, id]);
    const patch = { ...(models === undefined ? {} : { models }), ...(disabledModels === undefined ? {} : { disabledModels }) };
    this.showModelPatches(station, id, [mergeModelPatches(this.#modelEdits.get(key)?.[0] ?? {}, patch)]);
  }

  showModelPatches(station: string, id: string, patches: readonly ModelPatch[]): void {
    const key = join([station, id]);
    if (patches.length === 0) this.#modelEdits.delete(key);
    else this.#modelEdits.set(key, patches);
    this.#tell({ topic: "overview", station });
    this.#tellQuery({ topic: "$overview-fit", station });
    this.#tellQuery({ topic: "$overview-chat", station });
    this.#tellQuery({ topic: "$overview-profiles", station });
    this.#tellQuery({ topic: "$overview-profiled", station });
    this.#tellQuery({ topic: "$overview-connects", station });
    this.#tellQuery({ topic: "$overview-settings", station });
  }

  endModels(station: string, id: string): void {
    this.showModelPatches(station, id, []);
  }

  /// A held topic's new value (read, or as an event left it). `confirmed`: it came from its source just now (else it
  /// is the core's own change). `changed`: of a list of sessions or threads, the keys of the rows its station said
  /// changed from those held (sync.ts #whole), the rest as held (none: any of them may have).
  set(topic: Topic, value: unknown, confirmed = true, changed?: ReadonlySet<string>): void {
    const s = (k: string) => String(topic[k]);
    const at = confirmed ? this.#host.nowMs() : null;
    if (topic.topic === "prefs") {
      if (this.device.put("prefs", "device", value)) this.#tell(topic);
      return;
    }
    if (topic.topic === "drivePlace") {
      const owner = typeof topic.station === "string" ? this.of(topic.station)?.sub : undefined;
      if (!owner) return;
      if (this.device.put("drive_place", placeOf(owner, topic), value)) this.#tell(topic);
      const keys = this.device.keys("drive_place");
      if (keys.length > PLACES_KEPT) {
        const changed = (k: string) => Number(get(this.device.get("drive_place", k), "changed") ?? 0);
        for (const k of keys.sort((a, b) => changed(a) - changed(b)).slice(0, keys.length - PLACES_KEPT)) this.device.put("drive_place", k, undefined);
      }
      return;
    }
    if (topic.topic === "draft") {
      const station = s("station");
      const chat = s("chat");
      const key = `${station}${SEP}${chat}`;
      // A direct write supersedes this draft's pending edit.
      this.#soon.delete(key);
      const atSlash = station.indexOf("/");
      const ws = atSlash >= 0 ? station.slice(0, atSlash) : station;
      const db = this.verifiedOf(station);
      if (db) {
        this.#pendingDrafts.delete(key);
        return db.putDraft(station, chat, value);
      }
      if (this.hasDeferred()) {
        this.#pendingDrafts.set(key, {
          topic,
          value: frozen(structuredClone(value)),
          deferred: new Set(this.#deferred),
          provisional: this.#owner(ws),
        });
      }
      return;
    }
    if (topic.topic === "loginSessions") return void this.#dbs.get(s("account"))?.putAccountDoc("login_sessions", value, at, topic);
    if (topic.topic === "workspace") return this.#ofWorkspace(s("workspace"))?.putWorkspace(s("workspace"), value, at);
    const station = typeof topic.station === "string" ? topic.station : null;
    if (station === null) return;
    const db = this.of(station);
    if (!db) return;
    const list = Array.isArray(value) ? value : [];
    switch (topic.topic) {
      case "chatRows":
      case "archivedRows":
        glanced.chatRowsWorded += list.length;
        return db.setChats(station, topic.topic === "archivedRows", list.map(inWords), at);
      case "sessions":
        return db.setSessions(station, list, at, changed);
      case "threads":
        return db.setThreads(station, list, at, changed);
      case "jobs":
        return db.setJobs(station, list, at);
      case "overview":
        this.#loginsMoved(station, value);
        // (written whole, it says its readings as they are now: none held over it after)
        this.#readings.delete(station);
        return db.putStationDoc(station, "overview", value, at, topic);
      case "stationUsage":
        this.#clearUsageRollupFallback(station);
        return db.putStationDoc(station, "usage", value, at, topic);
      case "drive":
        return db.putStationDoc(station, driveDoc(s("root"), s("path")), value, at, topic);
      case "session":
        return db.setDetail(station, s("key"), value);
      case "job":
        return void db.putJob(station, value, false);
      case "slackApp":
        return db.putSlackApp(station, s("connect"), value, at);
    }
  }

  /// A held value as it is typed (a draft): there at once, written a moment after its last change.
  setSoon(topic: Topic, value: unknown): void {
    const station = String(topic.station);
    const key = `${station}${SEP}${String(topic.chat)}`;
    const was = this.#soon.get(key)?.value ?? this.shared(topic);
    if (was !== undefined && equal(was, value)) return;
    const atSlash = station.indexOf("/");
    const ws = atSlash >= 0 ? station.slice(0, atSlash) : station;
    const db = this.verifiedOf(station);
    const sub = db ? db.sub : this.#owner(ws);
    const gen = sub !== null ? (this.#subGen.get(sub) ?? 0) : 0;
    const deferred = db !== undefined ? new Set<string>() : new Set(this.#deferred);
    this.#soon.set(key, { topic, value: frozen(structuredClone(value)), sub, gen, db, deferred });
    this.#tell(topic);
    if (this.#flushing) return;
    this.#flushing = true;
    this.#runner.fork(
      Effect.sleep(SOON_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.#flushing = false;
            const soon = [...this.#soon.values()];
            this.#soon.clear();
            for (const entry of soon) this.#writeSoonEntry(entry);
          }),
        ),
      ),
    );
  }

  #writeSoonEntry(entry: { topic: Topic; value: unknown; sub: string | null; gen: number; db: AccountDb | undefined; deferred: ReadonlySet<string> }): void {
    const station = String(entry.topic.station);
    const atSlash = station.indexOf("/");
    const ws = atSlash >= 0 ? station.slice(0, atSlash) : station;
    if (entry.sub !== null) {
      if (this.#owner(ws) !== entry.sub || (this.#subGen.get(entry.sub) ?? 0) !== entry.gen) return;
      if (entry.db !== undefined && this.#dbs.get(entry.sub) !== entry.db) return;
    }
    this.set(entry.topic, entry.value, false);
  }

  /// What is held to be written a moment after its last change (setSoon), written now: the app's attention moved (a
  /// chat left, the app put behind), and the app may be gone before the moment is.
  flushSoon(): void {
    const soon = [...this.#soon.values()];
    this.#soon.clear();
    for (const entry of soon) this.#writeSoonEntry(entry);
  }

  /// Changes a held document in place (an event); does nothing while nothing is known of it.
  update(topic: Topic, change: (value: unknown) => unknown): void {
    if (LIST_OF[topic.topic]) throw new Error(`a list is changed row by row: ${topic.topic}`);
    const value = this.get(topic);
    if (value === undefined) return;
    const next = change(value);
    this.set(topic, next === undefined ? value : next);
  }

  /// The database of `station`'s workspace only once its owner is verified against sign-in order.
  verifiedOf(station: string): AccountDb | undefined {
    const at = station.indexOf("/");
    const ws = at >= 0 ? station.slice(0, at) : station;
    if (!this.#ownerVerified(ws)) return undefined;
    return this.of(station);
  }

  /// Flushes any drafts buffered while their owning account DB was deferred once verified ownership resolves.
  flushPendingDrafts(): void {
    if (this.#pendingDrafts.size === 0) return;
    for (const [key, entry] of [...this.#pendingDrafts]) {
      const station = String(entry.topic.station);
      const db = this.verifiedOf(station);
      if (db) {
        this.#pendingDrafts.delete(key);
        db.putDraft(station, String(entry.topic.chat), entry.value);
      } else if (!this.hasDeferred()) {
        this.#pendingDrafts.delete(key);
      }
    }
  }

  /// A held topic known no more (a draft sent or emptied).
  forgetTopic(topic: Topic): void {
    if (topic.topic === "stationUsage") {
      const station = String(topic.station);
      const db = this.of(station);
      this.#clearUsageRollupFallback(station);
      db?.batch(() => {
        db.dropStationDoc(station, "usage_index", topic);
        db.dropStationDoc(station, "usage", topic);
      });
      return;
    }
    if (topic.topic === "drive") {
      const station = String(topic.station);
      const kind = driveDoc(String(topic.root), String(topic.path));
      const db = this.of(station);
      if (db && db.stationDoc(station, kind) !== undefined) db.dropStationDoc(station, kind, topic);
      return;
    }
    if (topic.topic !== "draft") return;
    const key = `${String(topic.station)}${SEP}${String(topic.chat)}`;
    const soon = this.#soon.delete(key);
    const pending = this.#pendingDrafts.delete(key);
    const station = String(topic.station);
    const db = this.verifiedOf(station);
    if (db && db.draft(station, String(topic.chat)) !== undefined) db.putDraft(station, String(topic.chat), undefined);
    else if (soon || pending) this.#tell(topic);
  }

  // ── what a station said beyond the tables (station/memory.ts), among its documents ──

  stationMemory(station: string, key: string): unknown {
    return this.of(station)?.stationDoc(station, `${MEMORY}${key}`);
  }

  profilePace(station: string): ProfilePaceRecord | undefined {
    return this.of(station)?.profilePace(station);
  }

  putProfilePace(station: string, rec: ProfilePaceRecord, dropLegacy = false): void {
    this.of(station)?.putProfilePace(station, rec, dropLegacy);
  }

  dropProfilePace(station: string): void {
    this.of(station)?.dropProfilePace(station);
  }

  preloadStationMemory(workspace: string, key: string, addresses: readonly string[]): void {
    if (addresses.length === 0) return;
    this.of(workspace)?.preloadWorkspaceStationDocs(workspace, `${MEMORY}${key}`, addresses);
  }

  /// Each station's kept workload window nearest `[from, to)` of `stepMs` (docs.ts `nearestWindowDocs`), by address:
  /// what a window just moved on shows while it is read.
  /// Read once a workspace and window for every station asked (each station's kept, as found: none too); a station's
  /// read again as a window of its that could be nearest this one is written (`keepStationMemory`), so stations
  /// answering one by one read it no more.
  nearestStationWindows(workspace: string, addresses: readonly string[], from: number, to: number, stepMs: number): Map<string, unknown> {
    if (addresses.length === 0) return new Map();
    const window = `${from}\n${to}\n${stepMs}`;
    const at = `${workspace}\u0001${window}`;
    let known = this.#nearestWindows.get(at);
    if (known === undefined) {
      if (this.#nearestWindows.size >= 16) this.#nearestWindows.delete(this.#nearestWindows.keys().next().value!);
      this.#nearestWindows.set(at, (known = { ws: workspace, window, from, to, stepMs, found: new Map(), asked: new Set() }));
    }
    const ask = addresses.filter((a) => !known!.asked.has(a));
    if (ask.length > 0) {
      const found = this.of(workspace)?.nearestWindowDocs(ask, `${MEMORY}workload\n`, from, to, stepMs) ?? new Map();
      for (const a of ask) {
        known.asked.add(a);
        if (found.has(a)) known.found.set(a, found.get(a));
      }
    }
    const out = new Map<string, unknown>();
    for (const a of addresses) if (known.found.has(a)) out.set(a, known.found.get(a));
    return out;
  }

  readonly #nearestWindows = new Map<string, { ws: string; window: string; from: number; to: number; stepMs: number; found: Map<string, unknown>; asked: Set<string> }>();

  /// `station`'s nearest windows let go of where one of its could be another now: every one (`window` null), or those
  /// of the workspace and step a window of `window` (`<from>\n<to>\n<step>`) overlaps on their grid.
  #nearestForget(station: string, window: string | null): void {
    const ws = ofAddress(station);
    const [wFrom, wTo, wStep] = window === null ? [NaN, NaN, NaN] : window.split("\n").map(Number);
    for (const e of this.#nearestWindows.values()) {
      if (e.ws !== ws) continue;
      if (window !== null && (e.window === window || e.stepMs !== wStep || !(wFrom! < e.to && wTo! > e.from) || (wFrom! - e.from) % wStep! !== 0)) continue;
      e.asked.delete(station);
      e.found.delete(station);
    }
  }

  /// `undefined`: none any more.
  keepStationMemory(station: string, key: string, value: unknown, soonMs?: number): void {
    const db = this.of(station);
    if (!db) return;
    // (a window of the station kept anew that could be nearest another: that one is read again, of this station alone)
    if (key.startsWith("workload\n")) this.#nearestForget(station, key.slice("workload\n".length));
    if (value !== undefined) {
      const write = () => db.putStationDoc(station, `${MEMORY}${key}`, value, this.#host.nowMs(), null, false);
      if (soonMs !== undefined) db.soon(soonMs, write);
      else write();
    } else if (db.stationDoc(station, `${MEMORY}${key}`) !== undefined) db.dropStationDoc(station, `${MEMORY}${key}`, null);
  }

  boundStationMemory(station: string, prefix: string, most: number): void {
    this.of(station)?.boundStationDocs(station, `${MEMORY}${prefix}`, most);
    if ("workload\n".startsWith(prefix) || prefix.startsWith("workload")) this.#nearestForget(station, null);
  }

  /// Best-effort cleanup of persisted station memory entries matching any of `prefixes` across `ws` (or all workspaces when `ws === null`).
  clearStationMemory(ws: string | null, prefixes: readonly string[]): void {
    const clearPace = prefixes.some((p) => p === "" || "profilePace".startsWith(p));
    for (const db of this.#dbs.values()) {
      for (const prefix of prefixes) {
        db.dropWorkspaceStationDocs(ws, `${MEMORY}${prefix}`);
      }
      if (clearPace) db.dropWorkspaceProfilePace(ws);
    }
    // (the windows found nearest gone with what they were found of)
    if (prefixes.some((p) => "workload\n".startsWith(p) || p.startsWith("workload"))) {
      for (const [at, e] of this.#nearestWindows) if (ws === null || e.ws === ws) this.#nearestWindows.delete(at);
    }
  }

  // ── records by table and key: the account's own and the device's ──

  /// A value the core keeps itself: `me` by account; a new chat's picks (`choice`), chats' links and the chats opened
  /// (`chat_ref`), a workspace's in its account's database (`ws:<id>:…`, `links:<id>`, `opened:<id>`), a station's
  /// (`place`, `link`) too; the rest the device's; the changelog's.
  record(table: string, key: string): unknown {
    const [db, k] = this.#recordAt(table, key);
    this.#readQuery(this.#recordTopic(table, key, db, k));
    if (db === "device") return this.device.get(table, key);
    if (db === null) return undefined;
    if (table === "me") return db.accountDoc("me");
    if (table === PAIR_PENDING_TABLE) return db.accountDoc(PAIR_PENDING_DOC);
    return db.workspacePref(k[0], k[1]);
  }

  put(table: string, key: string, value: unknown, confirmed = true): void {
    const [db, k] = this.#recordAt(table, key);
    if (db === "device") return void this.device.put(table, key, value);
    if (db === null && table === "presetRecords") throw new Error("presetRecords: no database");
    if (db === null) return;
    const topic = this.#recordTopic(table, key, db, k);
    if (table === "me") return void db.putAccountDoc("me", value, confirmed ? this.#host.nowMs() : null, topic);
    if (table === PAIR_PENDING_TABLE) return void db.putAccountDoc(PAIR_PENDING_DOC, value, null, topic);
    // (where the device is in a station's events: in the write of what they changed, never one of its own)
    if (table === "heard" && value !== undefined) return db.putCursor(HEARD_FLUSH_MS, key, k[0], k[1], value, topic);
    db.putWorkspacePref(k[0], k[1], value, topic);
  }

  forgetRecord(table: string, key: string): void {
    const [db, k] = this.#recordAt(table, key);
    if (db === "device") return void this.device.put(table, key, undefined);
    if (db === null) return;
    const topic = this.#recordTopic(table, key, db, k);
    if (table === "me") return db.dropAccountDoc("me", topic);
    if (table === PAIR_PENDING_TABLE) return db.dropAccountDoc(PAIR_PENDING_DOC, topic);
    db.putWorkspacePref(k[0], k[1], undefined, topic);
  }

  #recordTopic(table: string, key: string, db: AccountDb | "device" | null, k: [string, string]): Topic {
    if (table === "me") return { topic: "$account-record", account: key, name: "me" };
    if (table === PAIR_PENDING_TABLE) return { topic: "$account-record", account: key, name: PAIR_PENDING_DOC };
    if (db === "device") return { topic: "$device-record", table, key };
    return { topic: "$workspace-pref", workspace: k[0], key: k[1] };
  }

  #recordAt(table: string, key: string): [AccountDb | "device" | null, [string, string]] {
    if (table === "me") return [this.#dbs.get(key) ?? null, ["", ""]];
    // The new devices a person here approved face to face whose approval did not finish (views/pair.ts `pending`): in
    // the approving account's own, by its sub.
    if (table === PAIR_PENDING_TABLE) return [this.#dbs.get(key) ?? null, ["", ""]];
    if (table === "choice" && key.startsWith("ws:")) {
      const at = key.indexOf(":", 3);
      const ws = at < 0 ? key.slice(3) : key.slice(3, at);
      return [this.#ofWorkspace(ws) ?? null, [ws, `choice:${at < 0 ? "" : key.slice(at + 1)}`]];
    }
    if (table === "chat_ref" && key.startsWith("links:")) {
      const ws = key.slice(6);
      return [this.#ofWorkspace(ws) ?? null, [ws, "links"]];
    }
    // The chats opened on this device in a workspace, the latest last (refs.ts opened).
    if (table === "chat_ref" && key.startsWith("opened:")) {
      const ws = key.slice(7);
      return [this.#ofWorkspace(ws) ?? null, [ws, "opened"]];
    }
    // The team's replies on bug reports from the workspace's chats, as the cloud gives them, and the ones dismissed here (feedback-replies.ts).
    if (table === "feedback" || table === "feedbackDismissed") return [this.#ofWorkspace(key) ?? null, [key, table]];
    // A workspace's lock as the cloud keeps it (views/lock.ts): in the workspace's, by its id.
    if (table === "lock") return [this.#ofWorkspace(key) ?? null, [key, "lock"]];
    // Beside it, once its chain moved to its people's logs: the person logs and the statements' bodies its stations
    // gave (views/lock.ts `lockLogs`, `lockBodies`); whom the person here added and as what (`lockAdded`); whether the
    // lock held says it is in safe mode, a few bytes (`lockSafe`); which of its stations last said to this device that
    // they serve what a moved chain is made of (`lockServes`).
    if (table === "lockLogs" || table === "lockBodies" || table === "lockAdded" || table === "lockSafe" || table === "lockServes") return [this.#ofWorkspace(key) ?? null, [key, table]];
    // The workspaces its chats' sharing has yet to tell to trust their stations (views/xshare.ts `owe`): in the
    // workspace's, by its id.
    if (table === "xshareOwed") return [this.#ofWorkspace(key) ?? null, [key, "xshareOwed"]];
    // A workspace's ways as its stations keep them (views/ways-stations.ts): in the workspace's, by its id.
    if (table === "ways") return [this.#ofWorkspace(key) ?? null, [key, "ways"]];
    // Its stations' names and marks as they keep them (views/station-marks.ts): in the workspace's, by its id.
    if (table === "stationMarks") return [this.#ofWorkspace(key) ?? null, [key, "stationMarks"]];
    // The systems its stations run on as their host readings said (station-os.ts): in the workspace's, by its id.
    if (table === "stationOs") return [this.#ofWorkspace(key) ?? null, [key, "stationOs"]];
    // Its person's presets as the device carries them, and what it owes each station (presets-kept.ts):
    // in the workspace's, by its id.
    if (table === "presetRecords") return [this.#ofWorkspace(key) ?? null, [key, "presetRecords"]];
    // Its person's drafts of 待派发 as the device carries them (views/board-drafts.ts): in the workspace's, by its id.
    if (table === "boardDrafts") return [this.#ofWorkspace(key) ?? null, [key, "boardDrafts"]];
    // How its person's agents are asked for progress, as the device carries it (views/progress.ts): in the workspace's, by its id.
    if (table === "progressPrefs") return [this.#ofWorkspace(key) ?? null, [key, "progressPrefs"]];
    // Per-person inbox triage state (dismissed + snoozed), carried across stations (views/inbox-state.ts).
    if (table === "inboxState") return [this.#ofWorkspace(key) ?? null, [key, "inboxState"]];
    // Persistent recent notices ring buffer (50 items per workspace, notices.ts).
    if (table === "noticesHistory") return [this.#ofWorkspace(key) ?? null, [key, "noticesHistory"]];
    // Its person's Git commit identity (user.name / user.email) as the device carries it across their stations (views/git-identity.ts): in the workspace's, by its id.
    if (table === "gitIdentityPrefs") return [this.#ofWorkspace(key) ?? null, [key, "gitIdentityPrefs"]];
    // Workspace-wide settings as its stations keep them (views/workspace-settings.ts): in the workspace's, by its id.
    if (table === "workspaceSettings") return [this.#ofWorkspace(key) ?? null, [key, "workspaceSettings"]];
    // A workspace's vaults as its stations hold them (views/vault.ts): the vaults, box certificates and requests by the
    // workspace's id; each vault's items by `<workspace>/<vault>`.
    if (table === "vault") return [this.#ofWorkspace(key) ?? null, [key, "vault"]];
    // Beside them, where the workspace's chain moved: what of the state in force took each version (`vaultTook`).
    if (table === "vaultTook") return [this.#ofWorkspace(key) ?? null, [key, "vaultTook"]];
    if (table === "vaultItems") {
      const ws = ofAddress(key);
      return [this.#ofWorkspace(ws) ?? null, [ws, `vaultItems:${key.slice(ws.length + 1)}`]];
    }
    if (table === "place" || table === "link" || table === "heard" || table === "memberships" || table === "keepsMarks") {
      // A station's own, kept by its address (`<workspace>/<station>…`), in its workspace's: where a chat was left
      // (`place`, `<address>/<thread>`), how its link was last time (`link`), the last event its stream told (`heard`,
      // written with what it told), the workspaces it is in (`memberships`, views/memberships.ts). Read with what shows
      // them, not on the way.
      const ws = ofAddress(key);
      return [this.#ofWorkspace(ws) ?? null, [ws, `${table}:${key}`]];
    }
    return ["device", ["", ""]];
  }

  /// What is held of a workspace goes (it is gone, or the account left it).
  dropWorkspace(id: string): void {
    for (const db of this.#dbs.values()) {
      if (db.workspace(id) === undefined) continue;
      db.dropWorkspace(id);
      this.onWorkspaceDropped(db.sub, id);
    }
  }

  /// Every account's `me`, by account (in signed-in order).
  mes(): [string, unknown][] {
    return this.dbs().flatMap((db) => {
      const me = db.accountDoc("me");
      return me === undefined ? [] : [[db.sub, me] as [string, unknown]];
    });
  }

  /// Keeps only the stations `keep` picks and, where given, the `workspaces`, each in the database of the account
  /// that reaches it: what no signed-in account reaches goes.
  retain(keep: (station: string) => boolean, workspaces: Set<string> | null): void {
    for (const [sub, db] of this.#dbs) {
      if (db.readOnly) continue;
      for (const id of db.workspaceIds()) {
        if ((workspaces !== null && !workspaces.has(id)) || (this.#owner(id) !== null && this.#owner(id) !== sub)) {
          db.dropWorkspace(id);
          this.onWorkspaceDropped(sub, id);
        }
      }
      for (const station of db.stations()) {
        const owner = this.#owner(workspaceOf(station));
        if (!keep(station) || (owner !== null && owner !== sub)) {
          db.forgetStation(station);
          this.#readings.delete(station);
          this.#readingsShown.delete(station);
          this.onForgotten(station);
        }
      }
    }
  }

  // ── what this device did and its station has not confirmed (views/local.ts) ──

  /// Every row of one of those tables, of every account: [station, key, value].
  locals(table: "outbox" | "pending" | "first" | "changing"): [string, string, unknown][] {
    return this.dbs().flatMap((db) => db.locals(table));
  }

  putLocal(table: "outbox" | "pending" | "first" | "changing", station: string, key: string, value: unknown): void {
    this.of(station)?.putLocal(table, station, key, value);
  }

  // ── a station's rows ──

  /// Whether a station's list has been read.
  listed(station: string, kind: ListKind, withPart = false): boolean {
    const known = this.of(station)?.listed(station, kind, withPart) ?? false;
    if (tracking()) {
      const key = `${kind}\u0000${station}`;
      let read = this.#listReads.get(key);
      if (!read) {
        const node = signal(known, () => this.#listReads.delete(key));
        read = { signal: node, station, kind };
        this.#listReads.set(key, read);
      }
      void read.signal.get();
    }
    return known;
  }

  /// A sidebar row as an event has it; at `place` where its list says each row's (rows-made.ts `sharedPlace`).
  putChat(station: string, row: unknown, place?: number): void {
    this.of(station)?.putChat(station, inWords(row), place);
  }

  /// A station's sidebar as it was made whole, each row at the place `places` says (rows-made.ts `sharedPlace`): what
  /// `set` does of a `chatRows`, but where the list says each row's place.
  setChatsAt(station: string, rows: readonly unknown[], places: readonly number[]): void {
    glanced.chatRowsWorded += rows.length;
    this.of(station)?.setChats(station, false, rows.map(inWords) as Record<string, any>[], this.#host.nowMs(), places);
  }

  /// Applies one page of a station's archived chats incrementally (sync.ts `#archivedFrom`).
  mergeArchivedPage(
    station: string,
    pageRows: readonly unknown[],
    opts: { seen: ReadonlySet<string>; prevOrd: number | null; upperBound: number | null; lowerBound: number | null; clearBefore: boolean; done: boolean },
  ): number | null {
    glanced.chatRowsWorded += pageRows.length;
    return this.of(station)?.mergeArchivedPage(station, pageRows.map(inWords) as Record<string, any>[], { ...opts, confirmed: this.#host.nowMs() }) ?? opts.prevOrd;
  }

  dropChat(station: string, id: string): void {
    this.of(station)?.dropChat(station, id);
  }

  syncTag(station: string, kind: "overview" | "marks" | "shared" | "usage"): SyncTagRecord | null {
    return this.of(station)?.syncTag(station, kind) ?? null;
  }

  stationConfirmed(station: string, kind: string): number | null {
    return this.of(station)?.stationConfirmed(station, kind) ?? null;
  }

  stationUsageMeta(station: string): import("./db/docs.ts").UsageDocMeta | null {
    return this.of(station)?.stationUsageMeta(station) ?? null;
  }

  usageDocRev(station: string): number {
    return this.of(station)?.usageDocRev(station) ?? 0;
  }

  touchStationConfirmed(station: string, kind: "overview" | "usage", confirmed: number, tag?: SyncTagRecord | null): void {
    this.of(station)?.touchStationConfirmed(station, kind, confirmed, tag);
  }

  touchStationConfirmedIfTagMatches(station: string, kind: "overview" | "usage", confirmed: number, sentEtag: string, sentScope: string): "matched" | "mismatch" | "error" {
    return this.of(station)?.touchStationConfirmedIfTagMatches(station, kind, confirmed, sentEtag, sentScope) ?? "mismatch";
  }

  /// Stations whose local 60d usage doc could not produce a rollup covering `today` (keyed by `${station}\0${offset}\0${today}`).
  readonly #usageRollupFallback = new Set<string>();

  isUsageRollupFallback(station: string, offset: number, today: string): boolean {
    return this.#usageRollupFallback.has(`${station}\0${offset}\0${today}`);
  }

  #clearUsageRollupFallback(station: string): void {
    const prefix = `${station}\0`;
    for (const k of this.#usageRollupFallback) {
      if (k.startsWith(prefix)) this.#usageRollupFallback.delete(k);
    }
  }

  /// Lightweight existence check for `station(kind = 'usage')` rows across `addresses` (reads 0 bytes of `json`).
  stationsWithUsage(addresses: readonly string[]): Set<string> {
    const out = new Set<string>();
    const byDb = new Map<AccountDb, string[]>();
    for (const addr of addresses) {
      const db = this.of(addr);
      if (!db) continue;
      let list = byDb.get(db);
      if (list === undefined) {
        list = [];
        byDb.set(db, list);
      }
      list.push(addr);
    }
    for (const [db, list] of byDb) {
      for (const hit of db.stationsWithUsage(list)) out.add(hit);
    }
    return out;
  }

  #usageRollupTaskFor(db: AccountDb): Task | null {
    return db.usageRollupTask(
      (addr, fallback) => {
        if (fallback) {
          const now = this.#host.nowMs();
          const off = this.#host.utcOffsetMin(now);
          const local = Math.trunc(now) + off * 60_000;
          const start = local - (((local % 86_400_000) + 86_400_000) % 86_400_000);
          const today = new Date(start).toISOString().slice(0, 10);
          this.#usageRollupFallback.add(`${addr}\0${off}\0${today}`);
        } else {
          this.#clearUsageRollupFallback(addr);
        }
        this.#tell({ topic: "stationUsage", station: addr });
      },
      (built) => {
        const md = (built as { maxDay?: unknown } | null)?.maxDay;
        if (typeof md !== "string" || md === "") return true;
        const now = this.#host.nowMs();
        const off = this.#host.utcOffsetMin(now);
        const local = Math.trunc(now) + off * 60_000;
        const start = local - (((local % 86_400_000) + 86_400_000) % 86_400_000);
        const today = new Date(start).toISOString().slice(0, 10);
        return today >= md;
      },
    );
  }

  /// Whether `station`'s account DB is writable and has an active maintainer that can backfill `usage.rollup`, the table of
  /// the window of `days` made (a 30 days' one that could not be made reads the 60 days as before, never waits on it).
  canBackfillUsageRollup(station: string, days = 7): boolean {
    const db = this.of(station);
    return (
      db !== undefined &&
      !db.readOnly &&
      !db.full &&
      !db.failedWrite() &&
      db.kept.keeps(days === 30 ? BESIDE.usageRollup30 : BESIDE.usageRollup) &&
      this.#maints.has(db) &&
      !this.#usageRollupFailed.has(db)
    );
  }

  /// Re-enqueue `usage.rollup` maintenance for the account(s) owning `addresses` (e.g. upgraded DB or timezone change).
  kickUsageRollup(addresses: readonly string[]): void {
    const seen = new Set<AccountDb>();
    for (const addr of addresses) {
      const db = this.of(addr);
      if (!db || seen.has(db) || this.#usageRollupFailed.has(db)) continue;
      seen.add(db);
      const maint = this.#maints.get(db);
      if (!maint) continue;
      const task = this.#usageRollupTaskFor(db);
      if (task !== null) maint.add(task);
    }
  }

  /// Whether it was written down (false: no database for it, one only read, or SQLite refused it). `whole`: read whole then, in that zone,
  /// said in a few bytes beside the 60 days (`usage_meta`, in their transaction; nothing made of them says it), the 60
  /// days kept as the station said them; a part leaves it as it is.
  putUsageWithTag(station: string, value: unknown, confirmed = true, tag?: SyncTagRecord | null, reuseFrozen = false, whole?: { at: number; tz: number }): boolean {
    const db = this.of(station);
    if (!db) return false;
    this.#clearUsageRollupFallback(station);
    const from = isObject(value) && typeof get(value, "from") === "number" ? (get(value, "from") as number) : null;
    const at = confirmed ? this.#host.nowMs() : null;
    // (the two rows in the one transaction: neither is written where it cannot begin; taken only where SQLite took
    // them, so a write refused leaves what it would have covered pending)
    let applied = false;
    db.batch(() => {
      if (whole !== undefined && from !== null) db.putStationDoc(station, "usage_meta", { wholeAt: whole.at, tz: whole.tz, from }, null, null, false);
      db.putStationDoc(station, "usage", value, at, { topic: "stationUsage", station }, true, tag, reuseFrozen);
      applied = !db.failedWrite();
    });
    if (applied) this.#usageRollupFailed.delete(db);
    return applied;
  }

  /// When `station`'s usage was confirmed, and when what is held (`heldFrom` its `from`) was last read whole and in what
  /// zone (`docs.ts` `usageConfirmedWhole`): read as a read of it is decided, never as it is written.
  usageConfirmedWhole(station: string, heldFrom: number | null): { confirmed: number | null; wholeAt: number | null; tz: number | null } {
    return this.of(station)?.usageConfirmedWhole(station, heldFrom) ?? { confirmed: null, wholeAt: null, tz: null };
  }

  hasOverviewDoc(station: string): boolean {
    return this.of(station)?.overviewHeld(station) === true;
  }

  putOverviewWithTag(station: string, value: unknown, confirmed = true, tag?: SyncTagRecord | null): void {
    const db = this.of(station);
    if (!db) return;
    const at = confirmed ? this.#host.nowMs() : null;
    this.#loginsMoved(station, value);
    this.#readings.delete(station);
    db.putStationDoc(station, "overview", value, at, { topic: "overview", station }, true, tag);
  }

  sharedMarksSnapshot(station: string): { me: string; marks: StationMarks } | null {
    const db = this.of(station);
    const meta = db?.sharedMeta(station);
    if (!db || !meta) return null;
    const raw = db.sharedMarksSnapshot(station);
    return {
      me: meta.me,
      marks: {
        selves: [...meta.selves],
        reads: Object.fromEntries([...raw.reads].map(([k, v]) => [String(k), v])),
        pins: Object.fromEntries(raw.pins),
        kept: [...raw.kept],
        ...(meta.hiddenKnown ? { hidden: [...raw.hidden] } : {}),
        ...(meta.mutedKnown ? { muted: [...raw.muted] } : {}),
        dismissed: [...raw.dismissed],
      },
    };
  }

  sharedMeta(station: string): SharedMeta | null {
    return this.of(station)?.sharedMeta(station) ?? null;
  }

  setSharedNoRouteBuild(station: string, build: string | null): void {
    this.of(station)?.setSharedNoRouteBuild(station, build);
  }

  sharedDigests(station: string): Map<string, string> {
    return this.of(station)?.sharedDigests(station) ?? new Map();
  }

  sharedSidecar(station: string, id: string): SharedSidecar | null {
    return this.of(station)?.sharedSidecar(station, id) ?? null;
  }

  clearSharedBaseline(station: string): void {
    this.of(station)?.clearSharedBaseline(station);
  }

  setSharedChats(station: string, rows: readonly unknown[], places: readonly number[], sidecars: ReadonlyMap<string, SharedSidecar>, marks: SharedMarksSnapshot, meta: SharedMeta, tags?: SharedSyncTags): void {
    glanced.chatRowsWorded += rows.length;
    this.of(station)?.setSharedChats(station, rows.map(inWords) as Record<string, any>[], this.#host.nowMs(), places, sidecars, marks, meta, tags);
  }

  putSharedChat(station: string, row: unknown, place: number, sidecar: SharedSidecar | null): void {
    this.of(station)?.putSharedChat(station, inWords(row), place, sidecar);
  }

  putSharedBatch(
    station: string,
    updates: readonly { row: unknown; place: number; sidecar: SharedSidecar | null }[],
    drops: readonly string[],
    markUpdates: readonly { kind: SharedMarkKind; k: string; v: string | null }[],
    scopedMarks: { scope: { sessions: readonly string[]; threads: readonly number[] }; marks: SharedMarksSnapshot } | null,
  ): void {
    this.of(station)?.putSharedBatch(
      station,
      updates.map((u) => ({ row: inWords(u.row), place: u.place, sidecar: u.sidecar })),
      drops,
      markUpdates,
      scopedMarks,
    );
  }

  applySharedChanged(
    station: string,
    changed: readonly { row: unknown; place: number; sidecar: SharedSidecar }[],
    gone: readonly string[],
    reprojectAll: boolean,
    reproject: (row: Record<string, any>, sidecar: SharedSidecar) => { row: Record<string, any>; place: number },
    newMarks: SharedMarksSnapshot,
    meta: SharedMeta,
    extraReproject?: { ids?: Iterable<string>; threads?: Iterable<number> },
    tags?: SharedSyncTags,
  ): void {
    glanced.chatRowsWorded += changed.length;
    this.of(station)?.applySharedChanged(
      station,
      changed.map((c) => ({ row: inWords(c.row), place: c.place, sidecar: c.sidecar })),
      gone,
      reprojectAll,
      reproject,
      newMarks,
      this.#host.nowMs(),
      meta,
      extraReproject,
      tags,
    );
  }

  /// What a declared read of the chat table finds (db/chat-reads.ts), across the databases of the stations it reads (its
  /// `station`, or its `stations` each in theirs): read in a computed, it is made again as its keys are told, its
  /// statement run again only then (#chatRows), each record it reads (`wants`, by the read's own columns) told by its own
  /// key.
  chatFound<P extends { station: string } | { stations: string[] }>(read: ChatRead<P>, p: P, wants: (cols: SqlRow) => boolean = () => true): ChatFound[] {
    const out: ChatFound[] = [];
    for (const [db, rows] of this.#chatRead(read, p)) {
      const found = foundOf(rows);
      if (read.records) this.#records(db, found.filter((f) => wants(f.cols)));
      out.push(...found);
    }
    return out;
  }

  /// What a declared read of counts or columns answers (db/chat-reads.ts), across the databases as chatFound's.
  chatCounted<P extends { station: string } | { stations: string[] }>(read: ChatRead<P>, p: P): SqlRow[] {
    return this.#chatRead(read, p).flatMap(([, rows]) => rows);
  }

  /// Batch cold stations per account. Keep the existing keys so a change on one station reads only that station.
  chatCountsByStation<P extends { station: string }>(read: ChatRead<P>, stations: readonly string[], make: (station: string) => P): Map<string, readonly SqlRow[]> {
    const out = new Map<string, readonly SqlRow[]>();
    const watch = tracking();
    for (const [db, addresses] of this.#stationsByDb(stations)) {
      const missing: string[] = [];
      const save = new Map<string, { key: string; at: string }>();
      for (const station of addresses) {
        if (watch) {
          const p = make(station);
          const refs = read.keys(p).map((k) => this.#trackKey(readKeyStr(read.name, k)));
          refs.push(this.#trackKey(stationResetKey(station)));
          const hit = this.#chatAnswer(db, read, read.params(p), refs);
          if (hit.rows !== undefined) {
            out.set(station, hit.rows);
            continue;
          }
          save.set(station, hit);
        }
        missing.push(station);
      }
      if (!missing.length) continue;
      const byStation = db.countStations(read, make(missing[0]!), missing);
      for (const station of missing) {
        const rows = byStation.get(station)!;
        const entry = save.get(station);
        if (entry) this.#keepChatAnswer(entry.key, entry.at, rows);
        out.set(station, rows);
      }
    }
    return out;
  }

  /// Cached per-station archived project & tag counts (`stationArchivedProjects` + `stationArchivedTags`), shared
  /// between the reactive `archive` topic and non-reactive `archive.filters` calls so live typing and pagination
  /// execute 0 repeated `GROUP BY` queries while tracking invalidation accurately.
  archiveFiltersOf(station: string): { rev: number; projects: readonly [string, number][]; tags: readonly [string, number][] } {
    const db = this.of(station);
    if (tracking()) {
      this.#trackKey(readKeyStr(CHAT_READS.stationArchivedProjects.name, [station]));
      this.#trackKey(readKeyStr(CHAT_READS.stationArchivedTags.name, [station]));
      if (db === undefined) this.#trackKey(stationResetKey(station));
    }
    if (db === undefined) return { rev: 0, projects: [], tags: [] };
    let entry = this.#archiveFilters.get(station);
    if (entry === undefined || entry.db !== db) {
      entry = { db, rev: 0 };
      this.#archiveFilters.set(station, entry);
    }
    let refreshed = false;
    if (entry.projects === undefined) {
      const projects: [string, number][] = [];
      for (const r of db.chatCounted(CHAT_READS.stationArchivedProjects, { station })) {
        projects.push([String(r[0] ?? ""), Number(r[1])]);
      }
      entry.projects = projects;
      refreshed = true;
    }
    if (entry.tags === undefined) {
      const tags: [string, number][] = [];
      for (const r of db.chatCounted(CHAT_READS.stationArchivedTags, { station })) {
        const name = String(r[0] ?? "");
        if (name !== "") tags.push([name, Number(r[1])]);
      }
      entry.tags = tags;
      refreshed = true;
    }
    if (refreshed) entry.rev = ++this.#revisions;
    return { rev: entry.rev, projects: entry.projects, tags: entry.tags };
  }

  /// Live-maintained top-K chat list window (`CHAT_READS.window*`): filters below-cutoff and non-matching writes
  /// without waking subscribers or querying SQLite, and maintains promotions into or within the window in RAM.
  chatWindow<P extends { stations: string[] }>(read: ChatRead<P>, p: P, filter: ChatWindowFilter, counts?: ReadonlyMap<string, { n: number }>): ChatFound[] {
    const query = (db: AccountDb, sub: P, params?: SqlValue[]) => {
      if (read.visible && db.chatIndexReady("chat_visible") && filter.hidden === 0 && !filter.watching && !filter.unread && filter.tag === undefined && filter.projectMode === 0) {
        return visibleWindow(read.visible, filter, sub.stations, counts, db.chatIndexReady(filter.mine ? "chat_mine" : "chat_recent"), (sql, values) => db.chatCounted({ ...read, sql }, sub, values));
      }
      return foundOf(db.chatCounted(read, sub, params));
    };
    const by = this.#stationsByDb(p.stations);
    if (!tracking()) {
      const out: ChatFound[] = [];
      for (const [db, stations] of by) out.push(...query(db, { ...p, stations }));
      return out;
    }
    for (let i = 0; i < p.stations.length; i++) {
      const st = p.stations[i]!;
      if (this.of(st) === undefined) this.#trackKey(stationResetKey(st));
    }
    const out: ChatFound[] = [];
    for (const [db, stations] of by) {
      const subP = { ...p, stations };
      const params = read.params(subP);
      const key = `${db.name}${SEP}${read.sql}${SEP}${JSON.stringify(params)}`;
      let entry = this.#chatWindows.get(key);
      if (entry === undefined || entry.db !== db) {
        const revision = ++this.#revisions;
        const stationSet = new Set(stations);
        const place = new Map<string, number>();
        for (let i = 0; i < stations.length; i++) if (!place.has(stations[i]!)) place.set(stations[i]!, i);
        const apartThreads = new Set<string>();
        for (let i = 0; i < filter.threads.length; i++) apartThreads.add(filter.threads[i]!);
        const apartSessions = new Set<string>();
        for (let i = 0; i < filter.sessions.length; i++) apartSessions.add(filter.sessions[i]!);
        const created: WindowCacheEntry = {
          db,
          stationSet,
          place,
          mine: filter.mine,
          hidden: filter.hidden,
          watching: filter.watching,
          unread: filter.unread,
          tag: filter.tag ?? null,
          projectMode: filter.projectMode,
          project: filter.project ?? "",
          apartThreads,
          apartSessions,
          limit: filter.limit,
          signal: signal(revision, () => {
            if (this.#chatWindows.get(key) === created) this.#chatWindows.delete(key);
          }),
          revision,
          dirty: true,
          rows: [],
        };
        entry = created;
        this.#chatWindows.set(key, entry);
      }
      if (entry.dirty) {
        entry.rows = query(db, subP, params);
        entry.dirty = false;
      }
      entry.signal.get();
      for (let i = 0; i < entry.rows.length; i++) {
        const f = entry.rows[i]!;
        out.push({ station: f.station, archived: f.archived, id: f.id, cols: f.cols, record: undefined });
      }
    }
    return out;
  }

  /// Live-maintained per-station `CHAT_READS.groupLatest` cache: ignores below-max and non-matching writes without
  /// waking subscribers or querying SQLite, and maintains monotonic max increases in RAM.
  chatGroupLatest(p: { station: string; mine: boolean; hidden: 0 | 1 | 2; watching: boolean; projects: string[]; hasNull: boolean; threads: string[]; sessions: string[] }): SqlRow[] {
    const db = this.of(p.station);
    if (db === undefined) {
      if (tracking()) this.#trackKey(stationResetKey(p.station));
      return [];
    }
    if (!tracking()) return db.chatCounted(CHAT_READS.groupLatest, p);
    const params = CHAT_READS.groupLatest.params(p);
    const key = `${db.name}${SEP}${JSON.stringify(params)}`;
    let entry = this.#chatGroupLatests.get(key);
    if (entry === undefined || entry.db !== db) {
      const revision = ++this.#revisions;
      const prefix = `${p.station}\u0001`;
      const apartThreads = new Set<string>();
      for (let i = 0; i < p.threads.length; i++) if (p.threads[i]!.startsWith(prefix)) apartThreads.add(p.threads[i]!);
      const apartSessions = new Set<string>();
      for (let i = 0; i < p.sessions.length; i++) if (p.sessions[i]!.startsWith(prefix)) apartSessions.add(p.sessions[i]!);
      const created: GroupLatestEntry = {
        db,
        station: p.station,
        mine: p.mine,
        hidden: p.hidden,
        watching: p.watching,
        hasNull: p.hasNull,
        projects: new Set(p.projects),
        apartThreads,
        apartSessions,
        signal: signal(revision, () => {
          if (this.#chatGroupLatests.get(key) === created) this.#chatGroupLatests.delete(key);
        }),
        revision,
        dirty: true,
        maxByProj: new Map(),
        rows: [],
      };
      entry = created;
      this.#chatGroupLatests.set(key, entry);
    }
    if (entry.dirty) {
      const raw = db.chatCounted(CHAT_READS.groupLatest, p, params);
      const maxByProj = new Map<string | null, number | null>();
      for (let i = 0; i < raw.length; i++) {
        const r = raw[i]!;
        const proj = typeof r[0] === "string" ? r[0] : null;
        const max = typeof r[1] === "number" ? r[1] : null;
        maxByProj.set(proj, max);
      }
      entry.maxByProj = maxByProj;
      entry.rows = raw;
      entry.dirty = false;
    }
    entry.signal.get();
    return entry.rows;
  }

  #groupByDb<T>(items: readonly T[], stationOf: (item: T) => string): Map<AccountDb, T[]> {
    const by = new Map<AccountDb, T[]>();
    for (const item of items) {
      const db = this.of(stationOf(item));
      if (!db) continue;
      const bucket = by.get(db);
      if (bucket) bucket.push(item);
      else by.set(db, [item]);
    }
    return by;
  }

  #stationsByDb(stations: readonly string[]): Map<AccountDb, string[]> {
    return this.#groupByDb(stations, (s) => s);
  }

  /// The records of rows a read found (their `record`), each told by its own key: read as chatFound reads them.
  chatRecords(found: ChatFound[]): void {
    for (const [db, of] of this.#groupByDb(found, (f) => f.station)) this.#records(db, of);
  }

  #records(db: AccountDb, found: ChatFound[]): void {
    if (tracking()) {
      const seen = new Set<string>();
      for (let i = 0; i < found.length; i++) {
        const f = found[i]!;
        this.#trackKey(readKeyStr(CHAT_RECORD, [f.station, f.archived ? 1 : 0, f.id]));
        if (!seen.has(f.station)) {
          seen.add(f.station);
          this.#trackKey(stationResetKey(f.station));
        }
      }
    }
    db.chatRecords(found);
  }

  #chatRead<P extends { station: string } | { stations: string[] }>(read: ChatRead<P>, p: P): [AccountDb, readonly SqlRow[]][] {
    if (!tracking()) {
      if ("station" in p) {
        const db = this.of(p.station);
        return db === undefined ? [] : [[db, db.chatCounted(read, p)]];
      }
      const by = this.#stationsByDb(p.stations);
      return [...by].map(([db, stations]) => [db, db.chatCounted(read, { ...p, stations })]);
    }
    const keys = read.keys(p);
    const tracked: [string, { signal: ReactiveSource<number>; revision: number }][] = [];
    const resets = new Map<string, { signal: ReactiveSource<number>; revision: number }>();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const station = String(k[0]);
      tracked.push([station, this.#trackKey(readKeyStr(read.name, k))]);
      if (!resets.has(station)) {
        resets.set(station, this.#trackKey(stationResetKey(station)));
      }
    }
    if ("station" in p) {
      const db = this.of(p.station);
      if (db === undefined) return [];
      const reads: { revision: number }[] = [];
      for (const [, r] of tracked) reads.push(r);
      for (const r of resets.values()) reads.push(r);
      return [[db, this.#chatRows(db, read, p, reads)]];
    }
    const by = this.#stationsByDb(p.stations);
    // (each database's answer kept by the keys of its own stations: another's written tells it nothing; one with no
    // key of its own kept by them all, never by none)
    return [...by].map(([db, stations]) => {
      const reads: { revision: number }[] = [];
      if (by.size === 1) {
        for (const [, r] of tracked) reads.push(r);
        for (const r of resets.values()) reads.push(r);
      } else {
        const own = new Set(stations);
        for (const [st, r] of tracked) if (own.has(st)) reads.push(r);
        for (const [st, r] of resets) if (own.has(st)) reads.push(r);
        if (reads.length === 0) {
          for (const [, r] of tracked) reads.push(r);
          for (const r of resets.values()) reads.push(r);
        }
      }
      return [db, this.#chatRows(db, read, { ...p, stations }, reads)];
    });
  }

  /// A declared read's answer in one database: as its statement gave it while its keys' revisions (and their stations'
  /// resets) are what they were, else read and kept. Only in a computed, whose reading made those keys' revisions.
  #chatRows<P>(db: AccountDb, read: ChatRead<P>, p: P, reads: readonly { revision: number }[]): readonly SqlRow[] {
    const params = read.params(p);
    const hit = this.#chatAnswer(db, read, params, reads);
    if (hit.rows !== undefined) return hit.rows;
    const rows = db.chatCounted(read, p, params);
    this.#keepChatAnswer(hit.key, hit.at, rows);
    return rows;
  }

  #chatAnswer<P>(db: AccountDb, read: ChatRead<P>, params: readonly SqlValue[], reads: readonly { revision: number }[]) {
    const revs = new Array<number>(reads.length);
    for (let i = 0; i < reads.length; i++) revs[i] = reads[i]!.revision;
    const at = revs.join(",");
    const key = `${db.name}${SEP}${read.sql}${SEP}${JSON.stringify(params)}`;
    const kept = this.#chatAnswers.get(key);
    if (kept !== undefined && kept.at === at) {
      // Refresh LRU recency so active quiet stations' counts/groupSummary answers are not evicted by unrelated queries.
      this.#chatAnswers.delete(key);
      this.#chatAnswers.set(key, kept);
      return { key, at, rows: kept.rows };
    }
    return { key, at, rows: undefined };
  }

  #keepChatAnswer(key: string, at: string, rows: readonly SqlRow[]): void {
    this.#chatAnswers.delete(key);
    this.#chatAnswers.set(key, { at, rows });
    if (this.#chatAnswers.size > CHAT_ANSWERS_KEPT) this.#chatAnswers.delete(this.#chatAnswers.keys().next().value!);
  }

  /// A listed chat's record where it is held in memory now (read or written this run), else undefined: nothing read.
  heldChat(station: string, id: string): unknown {
    this.#readKey(CHAT_READS.row.name, [station, id]);
    return this.of(station)?.heldChat(station, id);
  }

  /// Batched `heldChat` for rows found by `#window`: resolves each station's database and tracks `$station-reset` once
  /// per unique station rather than once per row.
  heldChats(found: readonly ChatFound[]): void {
    const isTracking = tracking();
    const dbs = new Map<string, AccountDb | undefined>();
    for (let i = 0; i < found.length; i++) {
      const f = found[i]!;
      let db = dbs.get(f.station);
      if (db === undefined && !dbs.has(f.station)) {
        db = this.of(f.station);
        dbs.set(f.station, db);
        if (isTracking) this.#trackKey(stationResetKey(f.station));
      }
      if (isTracking) this.#trackKey(readKeyStr(CHAT_READS.row.name, [f.station, f.id]));
      f.record = db?.heldChat(f.station, f.id);
    }
  }

  chat(station: string, id: string): unknown {
    void this.listed(station, "chats");
    this.#readKey(CHAT_READS.row.name, [station, id]);
    return this.of(station)?.chat(station, id);
  }

  chatNamed(station: string, id: string): { row: unknown; archived: boolean } | undefined {
    void this.listed(station, "chats");
    void this.listed(station, "archived");
    const f = this.chatFound(CHAT_READS.named, { station, id })[0];
    return f?.record === undefined ? undefined : { row: f.record, archived: f.archived };
  }

  /// The chats many links name (as chatNamed finds each), by `${station}\u0001${id}`, only those found with a record (or,
  /// archived where `archivedRecords` is false, with their columns alone):
  /// one statement for them all in each database (none while none of their keys was told), and their records read
  /// together. A chat that leads others names hundreds it opened, and read one by one they were twice as many statements.
  /// Each with its title and thread, of their columns. `archivedRecords` false: an archived one's record is not read (its
  /// JSON neither read, parsed nor held), given by its columns alone: a chat that has long led others has mostly archived
  /// ones, which its list shows by their titles alone, and reading them was most of opening it (54-119 ms on a phone).
  /// Resolves `CHAT_READS.namedMany` winners per `(station, req_id)`, reusing per-pair cached results validated by each
  /// pair's `#queryReads` revision and its station's `$station-reset` revision so incremental `opened` growth or 1-chat
  /// updates query SQLite only for missing/stale pairs.
  #namedManyResolve(targets: readonly (readonly [station: string, id: string])[], read: ChatRead<NamedMany> = CHAT_READS.namedMany): Map<string, NamedBest> {
    const agents = read === JOB_CHAT_READS.agent;
    const links = read === CHAT_READS.namedMany;
    const best = new Map<string, NamedBest>();
    const pairs: [string, string][] = [];
    const asked = new Set<string>();
    const stationSet = new Set<string>();
    const stations: string[] = [];
    for (let i = 0; i < targets.length; i++) {
      const [station, id] = targets[i]!;
      const k = `${station}\u0001${id}`;
      if (asked.has(k)) continue;
      asked.add(k);
      pairs.push([station, id]);
      if (!stationSet.has(station)) {
        stationSet.add(station);
        stations.push(station);
      }
    }
    if (pairs.length === 0) return best;
    if (!agents) {
      for (const st of stations) {
        void this.listed(st, "chats");
        void this.listed(st, "archived");
      }
    }
    const collectRows = (rows: readonly SqlRow[], into: Map<string, NamedBest>) => {
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const st = String(r[0]);
        const archived = !agents && r[1] === 1;
        const id = String(r[2]);
        const reqId = String(r[agents ? 1 : 3]);
        const ord = Number(r[agents ? 3 : 4]);
        const k = `${st}\u0001${reqId}`;
        const was = into.get(k);
        // An agent match has no preferred id. Order only by ord and id.
        if (was === undefined || (agents ? ord < was.ord || (ord === was.ord && id < was.id) : namedBefore({ archived, id }, ord, was, was.ord, reqId))) {
          const title = r[agents ? 4 : 5];
          into.set(k, {
            station: st,
            archived,
            id,
            ord,
            title: typeof title === "string" ? title : null,
            thread: links ? u64(r[6]) ?? null : null,
            archivedMark: links && r[7] === 1,
            mine: !links && r[agents ? 5 : 6] === 1,
          });
        }
      }
    };
    if (!tracking()) {
      for (const [db, list] of this.#stationsByDb(stations)) {
        collectRows(db.chatCounted(read, { stations: list, pairs }), best);
      }
      return best;
    }
    const stationDb = new Map<string, AccountDb | undefined>();
    const stationReset = new Map<string, { revision: number }>();
    for (let i = 0; i < stations.length; i++) {
      const st = stations[i]!;
      stationDb.set(st, this.of(st));
      stationReset.set(st, this.#trackKey(stationResetKey(st)));
    }
    const missesByDb = new Map<AccountDb, { stations: Set<string>; pairs: [string, string][] }>();
    const missMeta: [string, string, number, number][] = [];
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i]!;
      const st = pair[0];
      const id = pair[1];
      const keyRead = this.#trackKey(readKeyStr(read.name, [st, id]));
      const db = stationDb.get(st);
      if (db === undefined) continue;
      const resetRev = stationReset.get(st)!.revision;
      const cacheKey = `${read.name}\u0000${db.name}\u0000${st}\u0000${id}`;
      const cached = this.#namedPairs.get(cacheKey);
      if (cached !== undefined && cached.rev === keyRead.revision && cached.resetRev === resetRev) {
        if (this.#namedPairs.size > NAMED_PAIRS_KEPT / 2) {
          this.#namedPairs.delete(cacheKey);
          this.#namedPairs.set(cacheKey, cached);
        }
        if (cached.best !== null) best.set(`${st}\u0001${id}`, cached.best);
        continue;
      }
      let bucket = missesByDb.get(db);
      if (bucket === undefined) {
        bucket = { stations: new Set(), pairs: [] };
        missesByDb.set(db, bucket);
      }
      bucket.stations.add(st);
      bucket.pairs.push(pair);
      missMeta.push([`${st}\u0001${id}`, cacheKey, keyRead.revision, resetRev]);
    }
    if (missMeta.length > 0) {
      const fresh = new Map<string, NamedBest>();
      for (const [db, bucket] of missesByDb) {
        collectRows(db.chatCounted(read, { stations: [...bucket.stations], pairs: bucket.pairs }), fresh);
      }
      for (let i = 0; i < missMeta.length; i++) {
        const [k, cacheKey, rev, resetRev] = missMeta[i]!;
        const winner = fresh.get(k) ?? null;
        this.#namedPairs.delete(cacheKey);
        this.#namedPairs.set(cacheKey, { rev, resetRev, best: winner });
        if (this.#namedPairs.size > NAMED_PAIRS_KEPT) this.#namedPairs.delete(this.#namedPairs.keys().next().value!);
        if (winner !== null) best.set(k, winner);
      }
    }
    return best;
  }

  chatNamedMany(
    targets: readonly (readonly [station: string, id: string])[],
    opts?: { archivedRecords?: boolean; records?: boolean },
  ): Map<string, { id: string; row?: unknown; title: string | null; thread: number | null; archived: boolean }> {
    const out = new Map<string, { id: string; row?: unknown; title: string | null; thread: number | null; archived: boolean }>();
    const wantRecords = opts?.records !== false;
    const wantArchived = wantRecords && opts?.archivedRecords !== false;
    const best = this.#namedManyResolve(targets);
    if (best.size === 0) return out;
    const winners = new Map<string, ChatFound>();
    if (wantRecords) {
      for (const f of best.values()) {
        if (f.archived && !wantArchived) continue;
        const key = `${f.station}\u0001${f.archived ? 1 : 0}\u0001${f.id}`;
        if (!winners.has(key)) winners.set(key, { station: f.station, archived: f.archived, id: f.id, cols: [], record: undefined });
      }
      if (winners.size > 0) this.chatRecords([...winners.values()]);
    }
    for (const [k, f] of best) {
      if (!wantRecords || (f.archived && !wantArchived)) {
        out.set(k, { id: f.id, title: f.title, thread: f.thread, archived: f.archived });
        continue;
      }
      const w = winners.get(`${f.station}\u0001${f.archived ? 1 : 0}\u0001${f.id}`)!;
      if (w.record !== undefined) out.set(k, { id: f.id, row: w.record, title: f.title, thread: f.thread, archived: w.archived });
    }
    return out;
  }

  /// The chat a link names (as chatNamed finds it): its id, its title and whether it is archived, of their columns, no
  /// record read.
  chatTitled(station: string, id: string): { id: string; title: string | null; archived: boolean } | undefined {
    void this.listed(station, "chats");
    void this.listed(station, "archived");
    const f = this.chatFound(CHAT_READS.named, { station, id }, () => false)[0];
    return f === undefined ? undefined : { id: f.id, title: typeof f.cols[0] === "string" ? f.cols[0] : null, archived: f.archived };
  }

  /// The chat a link names (as chatNamed finds it), as a link to it is drawn: its title, its thread, whether it is
  /// archived and whether its record is marked so (`archivedMark`), of their columns, no record read. A chat linked from
  /// a message read its record whole for these (its JSON parsed and frozen), five to ten of them each time a chat that
  /// leads others was made again.
  chatLinked(station: string, id: string): { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean } | undefined {
    void this.listed(station, "chats");
    void this.listed(station, "archived");
    const f = this.chatFound(CHAT_READS.named, { station, id }, () => false)[0];
    if (f === undefined) return undefined;
    return { id: f.id, title: typeof f.cols[0] === "string" ? f.cols[0] : null, thread: u64(f.cols[2]), archived: f.archived, archivedMark: f.cols[3] === 1 };
  }

  /// Batched `chatLinked` for all chat links referenced across a chat's visible messages: one covering-index
  /// `CHAT_READS.namedMany` statement per database instead of one query per link, reading zero JSON records.
  chatLinkedMany(
    targets: readonly (readonly [station: string, id: string])[],
  ): Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean }> {
    const out = new Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean }>();
    const best = this.#namedManyResolve(targets);
    for (const [k, f] of best) {
      out.set(k, {
        id: f.id,
        title: f.title,
        thread: f.thread ?? undefined,
        archived: f.archived,
        archivedMark: f.archivedMark,
      });
    }
    return out;
  }

  // ── generic chat-find engine (by words / recent, batch by id, batch by link) ──

  #chatFind: { key: () => string; maker: ChatFindMaker; onSettled: () => void } | null = null;

  /// Register the row maker and key for `chat_find` derivation; schedules `chat.find` on any already-open DB with rows left.
  setChatFindMaker(key: () => string, maker: ChatFindMaker, onSettled: () => void): void {
    this.#chatFind = { key, maker, onSettled };
    const k = key();
    for (const db of this.#dbs.values()) {
      if (!db.readOnly && db.chatFindVerified && db.chatFind.hasLeft(db.sql, k)) {
        this.maintain(db, db.chatFindTask(key, maker, onSettled));
      }
    }
  }

  #settleChatFind(db: AccountDb): { key: string; reading: boolean } | null {
    const cf = this.#chatFind;
    if (cf === null || !db.chatFindVerified) return null;
    const key = cf.key();
    const left = db.chatFindSettle(key, cf.maker);
    if (left) this.maintain(db, db.chatFindTask(cf.key, cf.maker, cf.onSettled));
    return { key, reading: left };
  }

  /// Entry 1 (by words): ranked search over `chat_find` for `briefs`' stations, bounded by `limit`.
  chatFindRanked(
    briefs: readonly { address: string; name: string }[],
    words: readonly string[],
    exclude: string,
    limit: number,
    picker: boolean,
    opened: readonly (readonly [string, string])[],
    extraLeaveOut = 0,
  ): { hits: ChatFindHit[]; reading: boolean } {
    if (briefs.length === 0 || limit <= 0) return { hits: [], reading: false };
    const byDb = new Map<AccountDb, { address: string; name: string }[]>();
    for (const b of briefs) {
      this.#readQuery({ topic: "chatRows", station: b.address });
      const db = this.of(b.address);
      if (db === undefined) continue;
      let xs = byDb.get(db);
      if (xs === undefined) {
        xs = [];
        byDb.set(db, xs);
      }
      xs.push(b);
    }
    const cf = this.#chatFind;
    if (cf === null) return { hits: [], reading: false };
    let reading = false;
    const hits: ChatFindHit[] = [];
    for (const [db, dbBriefs] of byDb) {
      const settled = this.#settleChatFind(db);
      const found =
        settled === null
          ? chatFindRankedFallback(
              db.sql,
              cf.maker,
              dbBriefs,
              words,
              exclude,
              limit,
              picker,
              opened,
              extraLeaveOut,
              (st, id) => db.chatCached(st, id),
              (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
            )
          : (() => {
              if (settled.reading) reading = true;
              return db.chatFind.ranked(
                db.sql,
                settled.key,
                dbBriefs,
                words,
                exclude,
                limit,
                picker,
                opened,
                extraLeaveOut,
                (st, id) => db.chatCached(st, id),
                (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
                !settled.reading && !db.readOnly,
              );
            })();
      for (const h of found) hits.push(h);
    }
    return { hits, reading };
  }

  /// Entry 1 (outside workspaces): bounded title-only search over `chat_find` for another workspace's stations.
  chatFindOutside(
    briefs: readonly { address: string; name: string }[],
    words: readonly string[],
    limit: number,
    wsScope: string,
    opened: readonly (readonly [string, string])[],
  ): { shared: ChatFindHit[]; rest: ChatFindHit[]; reading: boolean } {
    if (briefs.length === 0 || words.length === 0 || limit <= 0) return { shared: [], rest: [], reading: false };
    const byDb = new Map<AccountDb, { address: string; name: string }[]>();
    for (const b of briefs) {
      this.#readQuery({ topic: "chatRows", station: b.address });
      const db = this.of(b.address);
      if (db === undefined) continue;
      let xs = byDb.get(db);
      if (xs === undefined) {
        xs = [];
        byDb.set(db, xs);
      }
      xs.push(b);
    }
    const cf = this.#chatFind;
    if (cf === null) return { shared: [], rest: [], reading: false };
    let reading = false;
    const shared: ChatFindHit[] = [];
    const rest: ChatFindHit[] = [];
    for (const [db, dbBriefs] of byDb) {
      const settled = this.#settleChatFind(db);
      const r =
        settled === null
          ? chatFindOutsideFallback(
              db.sql,
              cf.maker,
              dbBriefs,
              words,
              limit,
              wsScope,
              opened,
              (st, id) => db.chatCached(st, id),
              (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
            )
          : (() => {
              if (settled.reading) reading = true;
              return db.chatFind.outside(
                db.sql,
                settled.key,
                dbBriefs,
                words,
                limit,
                wsScope,
                opened,
                (st, id) => db.chatCached(st, id),
                (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
              );
            })();
      for (const h of r.shared) shared.push(h);
      for (const h of r.rest) rest.push(h);
    }
    return { shared, rest, reading };
  }

  /// Entry 1 (recent / empty query): top `limit` chats in `last_active DESC` order leaving out `leaveOut` flags.
  chatFindRecent(
    stations: readonly string[],
    exclude: string,
    leaveOut: number,
    limit: number,
    opened: readonly (readonly [string, string])[] = [],
  ): { hits: ChatFindHit[]; reading: boolean } {
    if (stations.length === 0 || limit <= 0) return { hits: [], reading: false };
    const byDb = new Map<AccountDb, string[]>();
    for (const st of stations) {
      this.#readQuery({ topic: "chatRows", station: st });
      const db = this.of(st);
      if (db === undefined) continue;
      let xs = byDb.get(db);
      if (xs === undefined) {
        xs = [];
        byDb.set(db, xs);
      }
      xs.push(st);
    }
    const cf = this.#chatFind;
    if (cf === null) return { hits: [], reading: false };
    let reading = false;
    const hits: ChatFindHit[] = [];
    for (const [db, dbStations] of byDb) {
      const settled = this.#settleChatFind(db);
      const found =
        settled === null
          ? chatFindRecentFallback(
              db.sql,
              cf.maker,
              dbStations,
              exclude,
              leaveOut,
              limit,
              opened,
              (st, id) => db.chatCached(st, id),
              (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
            )
          : (() => {
              if (settled.reading) reading = true;
              return db.chatFind.recent(
                db.sql,
                settled.key,
                dbStations,
                exclude,
                leaveOut,
                limit,
                opened,
                (st, id) => db.chatCached(st, id),
                (st, id, json, unread) => db.chatFromJson(st, id, json, unread),
              );
            })();
      for (const h of found) hits.push(h);
    }
    return { hits, reading };
  }

  /// Entry 2 (batch lookup by id): resolve many `(station, id)` pairs in one batched statement (`chatNamedMany`),
  /// optionally falling back to `chatForSession` for secondary-agent session keys (`includeAgent`).
  chatFindByIds(
    targets: readonly (readonly [station: string, id: string])[],
    opts?: { archivedRecords?: boolean; columnsOnly?: boolean; includeAgent?: boolean },
  ): Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean; row?: unknown }> {
    const out = new Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean; row?: unknown }>();
    if (targets.length === 0) return out;
    if (opts?.columnsOnly === true) {
      const linked = this.chatLinkedMany(targets);
      if (opts.includeAgent !== true) return linked;
      for (const [k, v] of linked) out.set(k, v);
    } else {
      const named = this.chatNamedMany(targets, { archivedRecords: opts?.archivedRecords ?? false });
      for (const [k, v] of named) {
        const raw = v.row as Record<string, unknown> | undefined;
        out.set(k, {
          id: v.id,
          title: typeof raw?.title === "string" ? raw.title : v.title,
          thread: typeof raw?.thread === "number" ? raw.thread : (v.thread ?? undefined),
          archived: v.archived,
          archivedMark: v.archived,
          row: v.row,
        });
      }
    }
    if (opts?.includeAgent === true) {
      for (const [st, id] of targets) {
        const k = `${st}\u0001${id}`;
        if (out.has(k)) continue;
        const row = this.chatForSession(st, id) as Record<string, unknown> | undefined;
        if (row !== undefined) {
          out.set(k, {
            id: typeof row.id === "string" ? row.id : id,
            title: typeof row.title === "string" ? row.title : null,
            thread: typeof row.thread === "number" ? row.thread : undefined,
            archived: row.archived === true,
            archivedMark: row.archived === true,
            row,
          });
        }
      }
    }
    return out;
  }

  /// Entry 3 (batch lookup by link): parse links via `parse`, batch-resolve via `chatFindByIds`, keyed by original link.
  chatFindByLinks(
    links: readonly string[],
    parse: (link: string) => { station: string; id: string } | null,
    opts?: { archivedRecords?: boolean; columnsOnly?: boolean; includeAgent?: boolean },
  ): Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean; row?: unknown }> {
    const out = new Map<string, { id: string; title: string | null; thread: number | undefined; archived: boolean; archivedMark: boolean; row?: unknown }>();
    const parsed: [string, string, string][] = [];
    const targets: [string, string][] = [];
    for (const link of links) {
      const p = parse(link);
      if (p === null) continue;
      parsed.push([link, p.station, p.id]);
      targets.push([p.station, p.id]);
    }
    if (targets.length === 0) return out;
    const found = this.chatFindByIds(targets, opts);
    for (const [link, st, id] of parsed) {
      const hit = found.get(`${st}\u0001${id}`);
      if (hit !== undefined) out.set(link, hit);
    }
    return out;
  }

  /// The chats named by jobs. Only sessions without a named chat depend on chat_agent.
  chatsOfJobs(targets: readonly (readonly [station: string, session: string])[]) {
    const byStation = new Map<string, [string, string][]>();
    for (const [station, session] of targets) {
      const list = byStation.get(station);
      if (list) list.push([station, session]);
      else byStation.set(station, [[station, session]]);
    }
    const found = new Map<string, NamedBest>();
    for (const list of byStation.values()) {
      const named = this.#namedManyResolve(list, JOB_CHAT_READS.named);
      for (const [key, row] of named) found.set(key, row);
      const missing = list.filter(([station, session]) => !named.has(`${station}\u0001${session}`));
      if (missing.length > 0) {
        for (const [key, row] of this.#namedManyResolve(missing, JOB_CHAT_READS.agent)) found.set(key, row);
      }
    }
    return (station: string, session: string) => found.get(`${station}\u0001${session}`);
  }

  chatOfThread(station: string, thread: number): unknown {
    if (!Number.isInteger(thread)) return undefined;
    void this.listed(station, "chats");
    this.#readKey(CHAT_READS.thread.name, [station, thread]);
    return this.of(station)?.chatOfThread(station, thread);
  }

  chatsOfOriginThread(station: string, thread: number): unknown[] {
    if (!Number.isInteger(thread)) return [];
    return this.of(station)?.chatsOfOriginThread(station, thread) ?? [];
  }

  /// The sidebar rows a thread's or a session's changes touch (account.ts `chatsOf`), for what the station's stream tells.
  chatsOf(station: string, of: { thread: number } | { session: string }): unknown[] {
    return this.of(station)?.chatsOf(station, of) ?? [];
  }

  chatOfSession(station: string, session: string): unknown {
    void this.listed(station, "chats");
    this.#readKey(CHAT_READS.session.name, [station, session]);
    return this.of(station)?.chatOfSession(station, session);
  }

  /// The anchor session key of `session`'s conversation (`conv ?? session`), from its summary (or detail when unlisted).
  conversationOf(station: string, session: string): string {
    this.#readQuery({ topic: "session", station, key: session });
    const db = this.of(station);
    const summary = db?.summary(station, session);
    const src = summary !== undefined ? summary : (db?.detail(station, session) as Record<string, unknown> | undefined)?.session;
    const conv = src !== null && typeof src === "object" ? (src as Record<string, unknown>).conv : undefined;
    return typeof conv === "string" && conv !== "" ? conv : session;
  }

  /// The listed chat row of a session: first check exact row id / session (zero session-table read on the common anchor
  /// path), then resolve its conversation anchor (`conv ?? session`) by row id / session, and finally fall back to
  /// `chat_agent` when no distinct `conv` is declared (legacy stations without `conv`).
  chatForSession(station: string, session: string): unknown {
    const direct = this.chat(station, session) ?? this.chatOfSession(station, session);
    if (direct !== undefined) return direct;
    const conv = this.conversationOf(station, session);
    if (conv !== session) return this.chat(station, conv) ?? this.chatOfSession(station, conv);
    this.#readKey(CHAT_READS.agent.name, [station, session]);
    return this.of(station)?.chatOfAgent(station, session);
  }

  /// The listed chat an agent's session is in: its own (chatOfSession), else the first it is among the agents of
  /// (`chat_agent`), as the station names a session's chat.
  chatOfAgent(station: string, session: string): unknown {
    const own = this.chatOfSession(station, session);
    if (own !== undefined) return own;
    this.#readKey(CHAT_READS.agent.name, [station, session]);
    return this.of(station)?.chatOfAgent(station, session);
  }

  /// The listed chat an agent's session is in (as chatOfAgent finds it): its id and title alone, of their columns, no
  /// record read.
  chatNamedOfAgent(station: string, session: string): { id: string; title: string | null } | undefined {
    void this.listed(station, "chats");
    for (const read of [CHAT_READS.session, CHAT_READS.agent]) {
      const f = this.chatFound(read, { station, session }, () => false)[0];
      if (f !== undefined) return { id: f.id, title: typeof f.cols[0] === "string" ? f.cols[0] : null };
    }
    return undefined;
  }

  chatOfClientKey(station: string, key: string): unknown {
    void this.listed(station, "chats");
    this.#readKey(CHAT_READS.client.name, [station, key]);
    return this.of(station)?.chatOfClientKey(station, key);
  }

  /// How often a station's sidebar rows changed.
  rowsRev(station: string): number {
    return this.of(station)?.rowsRev(station) ?? 0;
  }

  /// The rows of these stations a list shows first, across their databases (`mine`: of the viewer's own alone).
  chatHead(stations: string[], limit: number, mine = false): [string, any][] {
    return [...this.#stationsByDb(stations)].flatMap(([db, list]) => db.chatHead(list, limit, mine));
  }

  /// What the chat list reads of a station's overview (account.ts overviewPart): read in a computed, it is made again
  /// only as that part changes, not with the rest of the overview.
  overviewPart(station: string): unknown {
    this.#readQuery({ topic: "$overview-part", station });
    return this.of(station)?.overviewPart(station);
  }

  /// What a station's row reads of its overview (account.ts overviewRow), kept beside it apart from the list's part:
  /// read in a computed, it is made again only as that changes.
  overviewRow(station: string): unknown {
    this.#readQuery({ topic: "$overview-row", station });
    return this.of(station)?.overviewRow(station);
  }

  /// A station's active cloud origin (`mesh.origin` when not `removed`, account.ts overviewOrigin), kept apart so
  /// readers like `lockView` do not re-run on chat/count overview ticks.
  overviewOrigin(station: string): unknown {
    this.#readQuery({ topic: "$overview-origin", station });
    return this.of(station)?.overviewOrigin(station);
  }

  /// Lightweight summary of station-level connect/profile alerts (`station_part.alerts`), read by `workspaceMarks`
  /// without touching `station_part_profiles` or full overviews.
  overviewAlerts(station: string): unknown {
    this.#readQuery({ topic: "$overview-alerts", station });
    return this.of(station)?.overviewAlerts(station);
  }

  /// What a chat's page reads of a station's overview (account.ts overviewChat, schema.ts OVERVIEW_CHAT), kept beside
  /// it: read in a computed, it is made again only as that changes, not with the rest of the overview. Where the
  /// overview is shown with what is being done to it here (overlaid), made of that, anew.
  overviewChat(station: string): unknown {
    this.#readQuery({ topic: "$overview-chat", station });
    if (!this.#overlaid(station)) return this.of(station)?.overviewChat(station);
    const shown = this.shown({ topic: "overview", station });
    if (!isObject(shown)) return undefined;
    const out: Record<string, unknown> = {};
    for (const k of OVERVIEW_CHAT) if (k in shown) out[k] = shown[k];
    return frozen(out);
  }

  confirmedProfile(station: string, id: string): unknown {
    return this.of(station)?.overviewProfile(station, id) ?? undefined;
  }

  overviewModelFields(station: string): unknown {
    return this.of(station)?.overviewModelFields(station);
  }

  /// Profile `id` of a station's overview (account.ts overviewProfile), alone: read in a computed, it is made again as
  /// the station's profiles change. Where the overview is shown with what is being done to it here (overlaid), that
  /// one of what is shown.
  overviewProfile(station: string, id: string): unknown {
    this.#readQuery({ topic: "$overview-profiles", station });
    const profile = this.confirmedProfile(station, id);
    if (!this.#modelEdits.has(join([station, id])) || !isObject(profile)) return profile;
    const shown = { ...profile };
    this.#overlayProfileModels(station, shown);
    return frozen(shown);
  }

  /// What the workspace's profiles read of a station's overview (account.ts overviewProfiled, schema.ts
  /// OVERVIEW_PROFILED), kept beside it: read in a computed, it is made again only as that changes, not with the rest of
  /// the overview. Where the overview is shown with what is being done to it here (overlaid), made of that, anew.
  overviewProfiled(station: string): unknown {
    this.#readQuery({ topic: "$overview-profiled", station });
    if (!this.#overlaid(station)) return this.of(station)?.overviewProfiled(station);
    const shown = this.shown({ topic: "overview", station });
    if (!isObject(shown)) return undefined;
    const out: Record<string, unknown> = {};
    // (in the overview's order, as SQLite keeps the part: json_each)
    for (const k of Object.keys(shown)) if ((OVERVIEW_PROFILED as readonly string[]).includes(k)) out[k] = shown[k];
    return frozen(out);
  }

  /// What the connects' list and a connect's page read of a station's overview (account.ts overviewConnects, schema.ts
  /// overviewConnectsOf), kept beside it: read in a computed, it is made again only as that changes, not with the rest
  /// of the overview. Where the overview is shown with what is being done to it here (overlaid), made of that, anew.
  overviewConnects(station: string): unknown {
    this.#readQuery({ topic: "$overview-connects", station });
    if (!this.#overlaid(station)) return this.of(station)?.overviewConnects(station);
    const shown = this.shown({ topic: "overview", station });
    if (shown === undefined) return undefined;
    if (!isObject(shown)) return frozen({ connects: [], slackApps: [], profiled: true, connectRuntimeChange: false, directory: [], platforms: ["slack"] });
    const list = (v: unknown) => (Array.isArray(v) ? v : []);
    return frozen({ connects: list(shown.connects), slackApps: list(shown.slackApps), profiled: list(shown.profiles).length > 0, connectRuntimeChange: shown.connectRuntimeChange === true, directory: list(shown.connectDirectory), platforms: connectPlatforms(shown) });
  }

  /// What the settings' automatic decisions and archiving read of a station's overview (account.ts overviewSettings,
  /// schema.ts OVERVIEW_SETTINGS), kept beside it: read in a computed, it is made again only as that changes. Where the
  /// overview is shown with what is being done to it here (overlaid), made of that, anew.
  overviewSettings(station: string): unknown {
    this.#readQuery({ topic: "$overview-settings", station });
    if (!this.#overlaid(station)) return this.of(station)?.overviewSettings(station);
    const shown = this.shown({ topic: "overview", station });
    if (!isObject(shown)) return undefined;
    const out: Record<string, unknown> = {};
    // (in the overview's order, as SQLite keeps the part: json_each)
    for (const k of Object.keys(shown)) if ((OVERVIEW_SETTINGS as readonly string[]).includes(k)) out[k] = shown[k];
    return frozen(out);
  }

  /// The stations a station took the place of (account.ts overviewFormerly), kept beside its overview: read in a
  /// computed, it is made again only as that changes.
  overviewFormerly(station: string): unknown {
    this.#readQuery({ topic: "$overview-formerly", station });
    return this.of(station)?.overviewFormerly(station);
  }

  /// A station's own software as its overview lists it (account.ts overviewSoftware), kept beside it: read in a
  /// computed, it is made again only as that changes.
  overviewSoftware(station: string): unknown {
    this.#readQuery({ topic: "$overview-software", station });
    return this.of(station)?.overviewSoftware(station);
  }

  /// How the views make a declaration's values (db/kept.ts), for each database to make them as their records are
  /// written and keep them beside them.
  makes<V>(d: Kept<V>, maker: Maker<V> | null): void {
    if (maker === null) this.#makers.delete(d as AnyKept);
    else this.#makers.set(d as AnyKept, maker as Maker<unknown>);
    for (const db of this.#dbs.values()) db.kept.made(d, maker);
  }

  /// An owner's value kept beside its record under `key` (the key in force where none is given), across the databases
  /// (db/kept.ts `one`): undefined where none is, or its record is shown otherwise than it is held (`overlaid`). Read in
  /// a computed, it is made again as its record's writer tells (`told`).
  kept<V>(d: Kept<V>, owner: Owner, key?: string): V | undefined {
    if (d.told !== undefined) this.#readQuery({ topic: d.told, station: owner[0] });
    if (d.overlaid === true && this.#overlaid(owner[0])) return undefined;
    return this.of(owner[0])?.kept.one(d, owner, key);
  }

  /// The values of `owners` kept under their keys (`keys`), across their databases (db/kept.ts `many`).
  keptMany<V>(d: Kept<V>, owners: readonly Owner[], keys: readonly string[]): (V | undefined)[] {
    if (d.told !== undefined) {
      for (const owner of owners) this.#readQuery({ topic: d.told, station: owner[0] });
    }
    const out: (V | undefined)[] = owners.map(() => undefined);
    const by = new Map<AccountDb, number[]>();
    for (let i = 0; i < owners.length; i++) {
      const db = this.of(owners[i]![0]);
      if (!db) continue;
      const bucket = by.get(db);
      if (bucket) bucket.push(i);
      else by.set(db, [i]);
    }
    for (const [db, at] of by) db.kept.many(d, at.map((i) => owners[i]), at.map((i) => keys[i])).forEach((v, j) => (out[at[j]] = v));
    return out;
  }

  /// A value a reader made of `record` as it read it, kept beside it while that is the record held (db/kept.ts `keep`).
  keep<V>(d: Kept<V>, owner: Owner, record: unknown, key: string, value: V): void {
    this.of(owner[0])?.kept.keep(d, owner, record, key, value);
  }

  /// The rows of these stations a list shows first, each its row kept beside it under its station's key (`keys`), else
  /// its record (account.ts listHead), across their databases.
  listHead(stations: string[], limit: number, mine: boolean, keys: Map<string, string>): HeadRow[] {
    return [...this.#stationsByDb(stations)].flatMap(([db, list]) => db.listHead(list, limit, mine, keys));
  }

  /// Whether this core can read a station's overview as kept beside it (db/kept.ts KEPT.overviewFit): undefined, none held; null,
  /// nothing kept for this core's shapes, or what is shown is not what is held (overlaid): to be judged as it is read
  /// (and kept). Read in a computed, it is made again as the overview changes.
  overviewFit(station: string): boolean | null | undefined {
    const fit = this.kept(BESIDE.overviewFit, [station]);
    if (fit !== undefined) return fit;
    return this.of(station)?.overviewHeld(station) === true ? null : undefined;
  }

  /// How many sidebar rows these stations have.
  chatCount(stations: string[]): number {
    let total = 0;
    for (const [db, list] of this.#stationsByDb(stations)) total += db.chatCount(list);
    return total;
  }

  /// The rows of these stations that ask something of their person or have something unread.
  marked(stations: string[]): [string, any][] {
    const by = new Map<AccountDb, string[]>();
    for (const s of stations) {
      void this.listed(s, "chats");
      this.#readKey(CHAT_READS.marked.name, [s]);
      const db = this.of(s);
      if (!db) continue;
      const bucket = by.get(db);
      if (bucket) bucket.push(s);
      else by.set(db, [s]);
    }
    return [...by].flatMap(([db, list]) => db.marked(list));
  }

  /// Live-maintained per-station marked rows (`CHAT_READS.marked`): queries SQLite once per station, then applies
  /// committed non-led marked row diffs in RAM without waking subscribers on unmarked or agent-led writes.
  markedOf(station: string): readonly any[] {
    void this.listed(station, "chats");
    const db = this.of(station);
    if (db === undefined) {
      if (tracking()) this.#trackKey(stationResetKey(station));
      return EMPTY_MARKED;
    }
    if (!tracking()) {
      const rows = new Map<string, any>();
      for (const [, rec] of db.marked([station])) {
        const id = typeof rec?.id === "string" ? rec.id : String(rec?.id ?? "");
        if (id !== "") rows.set(id, rec);
      }
      return rebuildMarkedList(rows);
    }
    const key = `${db.name}${SEP}${station}`;
    let entry = this.#markedStations.get(key);
    if (entry === undefined || entry.db !== db) {
      const revision = ++this.#revisions;
      const created: MarkedStationEntry = {
        db,
        station,
        signal: signal(revision, () => {
          if (this.#markedStations.get(key) === created) this.#markedStations.delete(key);
        }),
        revision,
        dirty: true,
        rows: new Map(),
        list: [],
      };
      entry = created;
      this.#markedStations.set(key, entry);
    }
    if (entry.dirty) {
      entry.rows.clear();
      for (const [, rec] of db.marked([station])) {
        const id = typeof rec?.id === "string" ? rec.id : String(rec?.id ?? "");
        if (id !== "") entry.rows.set(id, rec);
      }
      entry.list = rebuildMarkedList(entry.rows);
      entry.dirty = false;
    }
    entry.signal.get();
    return entry.list;
  }

  /// The messages of one thread that have all of `terms`, oldest first (AccountDb.findInThread).
  findInThread(station: string, thread: number, terms: string[]): ReturnType<AccountDb["findInThread"]> {
    this.#readQuery({ topic: "$log", table: "entry", station, id: String(thread) });
    return this.of(station)?.findInThread(station, thread, terms) ?? [];
  }

  /// The messages of these stations that have all of `terms`, newest first, across their databases (AccountDb.findSaid).
  findSaid(stations: string[], terms: string[], limit: number): ReturnType<AccountDb["findSaid"]> {
    return this.#said(stations, terms, limit, (db, list) => db.findSaid(list, terms, limit))!;
  }

  /// `findSaid` as found last (`now`: nothing said since), without looking; null where its databases were never looked
  /// through for these (each scan reads the whole of what they keep was said).
  saidFoundKept(stations: string[], terms: string[], limit: number): { found: ReturnType<AccountDb["findSaid"]>; now: boolean } | null {
    let now = true;
    const found = this.#said(stations, terms, limit, (db, list) => {
      const kept = db.saidFoundKept(list, terms, limit);
      if (kept !== null && !kept.now) now = false;
      return kept?.found ?? null;
    });
    return found === null ? null : { found, now };
  }

  #said(stations: string[], terms: string[], limit: number, of: (db: AccountDb, stations: string[]) => ReturnType<AccountDb["findSaid"]> | null): ReturnType<AccountDb["findSaid"]> | null {
    for (const station of stations) this.#readQuery({ topic: "$said", station });
    const by = this.#stationsByDb(stations);
    const found: ReturnType<AccountDb["findSaid"]> = [];
    for (const [db, list] of by) {
      const one = of(db, list);
      if (one === null) return null;
      found.push(...one);
    }
    return by.size > 1 ? found.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity)).slice(0, limit) : found;
  }

  /// The latest matching message in each of `targets` whose latest text has every one of `terms`, across their databases.
  findSaidInThreads(targets: readonly { station: string; thread: number }[], terms: string[]): ReturnType<AccountDb["findSaidInThreads"]> {
    const out: ReturnType<AccountDb["findSaidInThreads"]> = new Map();
    if (targets.length === 0 || terms.length === 0) return out;
    const by = new Map<AccountDb, { station: string; thread: number }[]>();
    for (const target of targets) {
      this.#readQuery({ topic: "$log", table: "entry", station: target.station, id: String(target.thread) });
      const db = this.of(target.station);
      if (!db) continue;
      const list = by.get(db);
      if (list) list.push(target);
      else by.set(db, [target]);
    }
    for (const [db, list] of by) {
      for (const [k, v] of db.findSaidInThreads(list, terms)) out.set(k, v);
    }
    return out;
  }

  // ── what is kept within the device's room ──

  /// Whether a log's items were let go for room and nothing shows or reads it: the sync leaves it as it is.
  evicted(kind: LogTable, station: string, id: string): boolean {
    if (kind === "transcript" ? this.#transcriptRead(station, id) : this.#shown.has(`${kind}\u0001${station}\u0001${id}`)) return false;
    return this.of(station)?.evicted(kind, station, id) ?? false;
  }

  /// Whether something reads a session's transcript now: its history is shown, or a query reads its items or what it
  /// said in Slack (a chat's page shows that of its agents without their histories open).
  transcriptRead(station: string, id: string): boolean {
    return this.#transcriptRead(station, id);
  }

  /// Whether a query reads what a session said in Slack now (a chat's page, views.ts `#sentElsewhere`): its transcript
  /// is then gone back in, a page each time it is brought, down to its first entry (channel-kinds.ts `whole`).
  slackSaidRead(station: string, id: string): boolean {
    return this.#queryReads.has(`$ss\u0000${station}\u0000${id}`);
  }

  #transcriptRead(station: string, id: string): boolean {
    return this.#shown.has(`transcript\u0001${station}\u0001${id}`) ||
      this.#queryReads.has(`$log\u0000transcript\u0000${station}\u0000${id}`) ||
      this.#queryReads.has(`$ss\u0000${station}\u0000${id}`);
  }

  /// Whether `station`'s database is past its room with no transcript left to let go (what is never let go alone is
  /// past it) and nothing reads this one: the sync leaves it as it is, as one let go, rather than write what the next
  /// check lets go again. Read again when its history is opened, and when there is room again (`onRoomAgain`).
  transcriptOverBudget(station: string, id: string): boolean {
    if (this.#transcriptRead(station, id)) return false;
    const db = this.of(station);
    if (db === undefined || !this.#keptUntil.has(db) || !this.#transcriptsPast(db, this.#cap())) return false;
    // (owed a reading again once there is room, whatever becomes of the wait before the next try to make some)
    this.#roomOwed.add(db);
    return true;
  }

  /// A UI shows a log's chat (`open`), or no longer does: shown, it is the most recently opened and not let go. Answers
  /// whether its items had been let go (the sync is to bring them back).
  opened(kind: LogTable, station: string, id: string, open: boolean): boolean {
    const key = `${kind}\u0001${station}\u0001${id}`;
    const count = (this.#shown.get(key) ?? 0) + (open ? 1 : -1);
    if (count > 0) this.#shown.set(key, count);
    else this.#shown.delete(key);
    const db = this.of(station);
    if (db === undefined || db.readOnly) return false;
    // Closing the last view of a transcript can unlock eviction after a cap-full backoff.
    if (!open && count <= 0 && kind === "transcript" && this.#keptUntil.delete(db)) this.#keptAt = -Infinity;
    // (when it was opened written after what pages wait for, as what showing it reads of Markdown is: `flushMd`)
    const was = db.openedHere(kind, station, id);
    const at = this.#host.nowMs();
    this.#afterShown(`opened\u0001${kind}\u0001${station}\u0001${id}`, () => db.noteOpened(kind, station, id, at));
    return was && open;
  }

  /// The most a database's transcripts may take on this device.
  #cap(): number {
    return this.#kept ?? (this.#phone() ? TRANSCRIPTS_KEPT_PHONE : TRANSCRIPTS_KEPT_DESKTOP);
  }

  // ── what each database keeps up after its first views (db/maintenance.ts) ──

  /// Each open database's executor of what it keeps up.
  readonly #maints = new Map<AccountDb, Maint>();
  readonly #usageRollupFailed = new Set<AccountDb>();
  /// Whether the device is idle for a task of one statement (`Quiet`): none told, as for a database alone, nothing asks.
  maintQuiet: () => Quiet = () => null;
  /// The first views out (core.ts: store.ts `firstViews`); with no core, a background step's turn.
  maintFirst: () => Effect.Effect<void> = () => this.mdTurn();
  /// A step's turn: what pages wait for sent, and no page subscribed waiting for its first value (core.ts: store.ts
  /// `turn` and `firstAnswered`); with no core, a background step's turn.
  maintTurn: () => Effect.Effect<void> = () => this.mdTurn();
  /// A task of one statement ended (`core.maint`).
  maintTold: (event: MaintEvent) => void = () => {};

  /// `db`'s executor, made as it is published: what its open left to after the first views, the jobs over let go of,
  /// the room given back.
  #startMaint(db: AccountDb): void {
    if (db.readOnly || this.#maints.has(db)) return;
    // (its kind alone, once an open: a host with no budgets runs the steps unbudgeted, never stops them)
    db.onNoBudgets = () => this.#host.report?.(new Error("a database's upkeep runs unbudgeted: this host's SQL runs no budgets"));
    const maint = new Maint(
      {
        readOnly: db.readOnly,
        open: () => this.#dbs.get(db.sub) === db && !this.#closed,
        settle: () => db.settle(),
        writable: () => !db.full && !db.failedWrite(),
        ctx: (n, budget) => db.maintCtx(n, budget),
        kept: (name) => keptOf(db.meta(keptKey(name))),
        keep: (name, kept) => db.putMetaNow(keptKey(name), kept === null ? null : JSON.stringify(kept)),
      },
      {
        firstValues: () => this.maintFirst(),
        turn: () => this.maintTurn(),
        quiet: () => this.maintQuiet(),
        now: () => this.#host.monotonicMs(),
        yields: this.#host.sqlYields === true,
        told: (event) => {
          if (event.task === "usage.rollup" && (event.outcome === "failed" || event.outcome === "refused")) {
            this.#usageRollupFailed.add(db);
            for (const addr of db.allStationsWithUsage()) {
              this.#tell({ topic: "stationUsage", station: addr });
            }
          }
          this.maintTold(event);
        },
        // (its kind alone: an error's words may name what it was about)
        failed: (task, error) => this.#host.report?.(new Error(`a database's upkeep failed: ${task} (${errorKind(error)})`)),
      },
    );
    this.#maints.set(db, maint);
    for (const task of db.maintTasks()) {
      if (task.name === "chat.find" && this.#chatFind !== null) continue;
      if (task.name === "md.swap") maint.add({ ...task, ended: () => maint.add(db.logBytesTask()) });
      else maint.add(task);
    }
    if (this.#chatFind !== null && !db.readOnly && db.chatFindVerified && db.chatFind.hasLeft(db.sql, this.#chatFind.key())) {
      maint.add(db.chatFindTask(this.#chatFind.key, this.#chatFind.maker, this.#chatFind.onSettled));
    }
    this.#prune(db, maint);
    const rollupTask = this.#usageRollupTaskFor(db);
    if (rollupTask !== null) maint.add(rollupTask);
    maint.add(db.vacuumTask());
    maint.add(db.trimTask(1));
    this.#runner.fork(Effect.ensuring(maint.run(), Effect.sync(() => this.#maints.get(db) === maint && this.#maints.delete(db))));
  }

  /// The jobs over past what is kept let go of (`jobs.prune`), the room they took given back after (`room.trim`).
  #prune(db: AccountDb, maint: Maint): void {
    const task = db.pruneTask((station, id) => this.jobShown(station, id));
    if (task === null) return;
    maint.add({ ...task, step: task.step, ended: () => maint.add(db.trimTask(ROOM_BACK_PAGES)) });
  }

  /// `db` closed: its executor ends.
  #stopMaint(db: AccountDb): void {
    this.#maints.get(db)?.stop();
    this.#maints.delete(db);
    this.#usageRollupFailed.delete(db);
  }

  /// Something an executor waits on may have changed (a page shown or not: `Quiet`).
  maintWake(): void {
    for (const m of this.#maints.values()) m.wake();
  }

  /// A task of another part's (md-ahead.ts) registered with `db`'s executor.
  maintain(db: AccountDb, task: Task): void {
    this.#maints.get(db)?.add(task);
  }

  /// Resolves once no task `names` names is pending in any open database.
  #maintUntil(names: readonly string[]): Effect.Effect<void> {
    return Effect.suspend(() => Effect.asVoid(Effect.all([...this.#maints.values()].map((m) => m.until(names)))));
  }

  /// Whether a database's transcripts take more than `bound`: of their counts, or, where they cannot be counted (no
  /// room to keep the counts), of what the whole database takes. A database within `bound` whole needs no count.
  #transcriptsPast(db: AccountDb, bound: number): boolean {
    const whole = db.used();
    return whole > bound && (db.transcriptsUsed() ?? whole) > bound;
  }

  /// Past its room: the agents' transcripts not shown, least recently used first, let go down to KEPT_TO, one a step
  /// of `db`'s executor (`room.keep`), after their counts are made where they are not yet (`log.bytes`), so the app and
  /// the other accounts are answered while room is made. A database within the room whole has its transcripts within
  /// it: nothing counted.
  #keepWithin(db: AccountDb): void {
    const maint = this.#maints.get(db);
    if (db.readOnly || maint === undefined || maint.has("room.keep") || db.used() <= this.#cap()) return;
    // (the transcripts' counts made first where they are not yet: what the room reads)
    this.#recount(db, maint);
    if (!db.transcriptsCounted()) maint.add(db.logBytesTask());
    let left: number | null | undefined;
    const gone = new Set<string>();
    // (how many are asked for at once: more where all of those are shown or read, until none is left to ask for)
    let most = 50;
    let queue: { station: string; id: string }[] = [];
    let evicted = false;
    let exhausted = false;
    const ended = () => {
      if (this.#dbs.get(db.sub) !== db) return;
      const now = this.#host.nowMs();
      if (exhausted && this.#transcriptsPast(db, this.#cap())) this.#keptUntil.set(db, now + KEPT_FULL_BACKOFF_MS);
      else this.#keptUntil.delete(db);
      if (evicted && now - (this.#gaveBackAt.get(db) ?? -Infinity) >= ROOM_BACK_EVERY_MS) {
        this.#gaveBackAt.set(db, now);
        maint.add(db.trimTask(ROOM_BACK_PAGES));
      }
    };
    maint.add({
      name: "room.keep",
      // (however it ends, done, refused or failed: the room it gave back is trimmed after, as `#prune`)
      ended,
      step: (ctx) => {
        if (left === undefined) {
          if (!this.#transcriptsPast(db, this.#cap())) return { more: false };
          // (the logs opened lately written first: they go last, by when they were opened; committed before this task's
          // own steps, which never write into the burst)
          this.flushMd();
          if (db.settle() === "rolledBack") return { refused: "rolledBack" };
          // What the transcripts take, counted once and less each one let go by its own count (`log_bytes` by its
          // key): summed again after each, a few thousand transcripts were a sum of all of them each (null: not
          // counted here, what the whole database takes asked again).
          left = db.transcriptsUsed();
        }
        const to = this.#cap() * KEPT_TO;
        if (queue.length === 0) {
          const asked = db.transcriptsByUse(most);
          queue = asked.filter((l) => {
            const key = `transcript\u0001${l.station}\u0001${l.id}`;
            return !this.#shown.has(key) && !gone.has(key) && !this.#transcriptRead(l.station, l.id);
          });
          if (queue.length === 0) {
            if (asked.length >= most) {
              most *= 4;
              return { more: true };
            }
            exhausted = true;
            return { more: false };
          }
        }
        const l = queue[0]!;
        // A chat may have opened since this list was read.
        if (this.#transcriptRead(l.station, l.id)) return (queue.shift(), { more: true });
        // (its items deleted in a step of its own, under the budget: one out of it is tried again)
        const bytes = left !== null ? db.transcriptBytes(l.station, l.id) : 0;
        const stepped = db.evictStep(ctx, l.station, l.id);
        if (!("more" in stepped)) return stepped;
        queue.shift();
        gone.add(`transcript\u0001${l.station}\u0001${l.id}`);
        if (left !== null) left -= bytes;
        evicted = true;
        if (left !== null ? left <= to : !this.#transcriptsPast(db, to)) return { more: false };
        return { more: true };
      },
    });
  }

  /// Resolves once the jobs over past what is kept are let go of (`jobs.prune`) in every open database.
  get closedJobsLetGo(): Effect.Effect<void> {
    return this.#maintUntil(["jobs.prune"]);
  }

  /// Resolves once what the opens left to after the first views is made in every open database: the chat indexes,
  /// `chat_agent`, `chat_tag` and `chat_counts` made again, the large tables' indexes, the `slack_said` backfill.
  get logNumbersEnsured(): Effect.Effect<void> {
    return this.#maintUntil(["index", "entry.things", "chat.remake", "chat.counts", "slack.bot"]);
  }

  /// Resolves once the room every open database no longer uses is given back to the device (`room.vacuum`,
  /// `room.trim`).
  get roomGivenBack(): Effect.Effect<void> {
    return this.#maintUntil(["room.vacuum", "room.trim"]);
  }

  /// Resolves once nothing is pending of what any open database keeps up (a test's).
  get maintained(): Effect.Effect<void> {
    return Effect.suspend(() => Effect.asVoid(Effect.all([...this.#maints.values()].map((m) => m.until()))));
  }

  /// Resolves once every open database's logs are counted (`log.bytes`: `cache.usage`).
  logsCounted(): Effect.Effect<void> {
    return Effect.suspend(() => {
      for (const db of this.#dbs.values()) {
        const maint = this.#maints.get(db);
        if (maint === undefined) continue;
        this.#recount(db, maint);
        maint.add(db.logBytesTask());
      }
      return this.#maintUntil(["log.bytes"]);
    });
  }

  /// The logs' counts made again once first where they may have been kept short (`log.bytes:again`: schema.ts
  /// `recountLogs`), looked at only as they are first read (`cache.usage`, the room), never as the database opens;
  /// counted anew after (`log.bytes`), registered as it ends, so that what waits on `log.bytes` waits on both.
  #recount(db: AccountDb, maint: Maint): void {
    const task = db.logRecountTask();
    if (task !== null) maint.add({ ...task, ended: () => maint.add(db.logBytesTask()) });
  }

  putSummary(station: string, summary: unknown): boolean {
    return this.of(station)?.putSummary(station, summary) ?? false;
  }

  dropSession(station: string, key: string): void {
    this.of(station)?.dropSession(station, key);
  }

  summary(station: string, key: string): unknown {
    return this.of(station)?.summary(station, key);
  }

  /// How far a session's transcript goes as far as is known (0: nothing says): its summary's `transcriptLength`, or
  /// further where a stream or a read said so since (`raiseTranscript`, kept while the core runs: the next stream says
  /// where each session at work stands again).
  transcriptHead(station: string, key: string): number {
    const length = get(this.summary(station, key), "transcriptLength");
    const said = typeof length === "number" && Number.isInteger(length) && length > 0 ? length - 1 : 0;
    return Math.max(said, this.#transcriptHeads.get(`${station}\n${key}`)?.last ?? 0);
  }

  raiseTranscript(station: string, key: string, n: number): void {
    const k = `${station}\n${key}`;
    const head = this.#transcriptHeads.get(k);
    if (head) head.last = Math.max(head.last, n);
    else if (n > 0) this.#transcriptHeads.set(k, { last: n, skipped: 0 });
  }

  /// The station wrote the transcript anew from `start` while its items were spared. Drop the stale suffix with the
  /// stream cursor, so opening the chat can fill it even after a restart.
  skipTranscript(station: string, key: string, start: number, end: number): void {
    this.of(station)?.discardTranscriptFrom(TRANSCRIPT_FLUSH_MS, station, key, start);
    const k = `${station}\n${key}`;
    const head = this.#transcriptHeads.get(k);
    this.#transcriptHeads.set(k, { last: Math.max(head?.last ?? 0, end - 1), skipped: (head?.skipped ?? 0) + 1 });
  }

  transcriptRevision(station: string, key: string): number {
    return this.#transcriptHeads.get(`${station}\n${key}`)?.skipped ?? 0;
  }

  detail(station: string, key: string): unknown {
    return this.of(station)?.detail(station, key);
  }

  hasDetail(station: string, key: string): boolean {
    return this.of(station)?.hasDetail(station, key) ?? false;
  }

  patchDetail(station: string, key: string, change: (detail: any) => void): void {
    this.of(station)?.patchDetail(station, key, change);
  }

  /// The station's `first` listed sessions at work last (`older`: every other; station/sync.ts PRIORITY_SESSIONS).
  sessionKeys(station: string, first: number, older = false): string[] {
    return this.of(station)?.sessionKeys(station, first, older) ?? [];
  }

  sessionsToRead(station: string, keys?: readonly string[]): [string, boolean][] {
    return this.of(station)?.sessionsToRead(station, keys) ?? [];
  }

  listedThread(station: string, id: number): any {
    if (!Number.isInteger(id)) return undefined;
    void this.listed(station, "threads");
    this.#readQuery({ topic: "thread", station, thread: id });
    return this.of(station)?.listedThread(station, id);
  }

  listedSummary(station: string, key: string): unknown {
    void this.listed(station, "sessions");
    this.#readQuery({ topic: "session", station, key });
    return this.of(station)?.listedSummary(station, key);
  }

  thread(station: string, id: number): unknown {
    if (!Number.isInteger(id)) return undefined;
    this.#readQuery({ topic: "thread", station, thread: id });
    return this.of(station)?.thread(station, id);
  }

  threadOf(station: string, session: string): number | null {
    void this.listed(station, "threads");
    this.#readQuery({ topic: "session", station, key: session });
    return this.of(station)?.threadOf(station, session) ?? null;
  }

  /// The station's listed threads the sync brings first (its `first` latest, and those with something unread; `older`:
  /// every other), latest first (db/sessions-threads.ts `threadIds`).
  threadIds(station: string, first: number, older = false): number[] {
    return this.of(station)?.threadIds(station, first, older) ?? [];
  }

  /// Batch summary of `ids`'s `thread.last` and held `entry` span, preserving input order (`sessions-threads.ts` `entriesFillBatch`).
  entriesFillBatch(station: string, ids: readonly number[]): { id: number; last: number; count: number; min: number; max: number }[] {
    return this.of(station)?.entriesFillBatch(station, ids) ?? [];
  }

  /// Of a thread's entries at or below `top`, the highest `most` numbers (`sessions-threads.ts` `numbersBelow`).
  numbersBelow(station: string, id: number, top: number, most: number): number[] {
    return this.of(station)?.numbersBelow(station, id, top, most) ?? [];
  }

  /// A page of a station's threads by their key, `[id, listed]` (`sessions-threads.ts` `threadPage`).
  priorityThreads(station: string, first: number): number[] { return this.of(station)?.priorityThreads(station, first) ?? []; }
  unreadPage(station: string, before: number, most: number): number[] { return this.of(station)?.unreadPage(station, before, most) ?? []; }
  threadPage(station: string, before: number | null, most: number): [number, number][] {
    return this.of(station)?.threadPage(station, before, most) ?? [];
  }

  /// A page of a station's sessions by their key, `[key, listed]` (`sessions-threads.ts` `sessionPage`).
  sessionPage(station: string, after: string | null, most: number): [string, number][] {
    return this.of(station)?.sessionPage(station, after, most) ?? [];
  }

  /// Of those, the ones the device has yet to bring the latest of (db/sessions-threads.ts `threadsBehind`).
  threadsBehindBatch(station: string, ids: readonly number[]): number[] { return this.of(station)?.threadsBehindBatch(station, ids) ?? []; }
  threadsBehind(station: string, first: number): number[] {
    return this.of(station)?.threadsBehind(station, first) ?? [];
  }

  /// Whether a listed thread is one the sync brings first (`threadIds`).
  threadFirst(station: string, id: number, first: number): boolean {
    return this.of(station)?.threadFirst(station, id, first) ?? false;
  }

  threadLast(station: string, id: number): number {
    if (!Number.isInteger(id)) return 0;
    return this.of(station)?.threadLast(station, id) ?? 0;
  }

  putThread(station: string, view: unknown): void {
    this.of(station)?.putThread(station, view);
  }

  dropThread(station: string, id: number): void {
    this.of(station)?.dropThread(station, id);
  }

  raiseLast(station: string, id: number, n: number): void {
    if (!Number.isInteger(id)) return;
    this.of(station)?.raiseLast(station, id, n);
  }

  setRead(station: string, id: number, n: number): boolean {
    if (!Number.isInteger(id)) return false;
    return this.of(station)?.setRead(station, id, n) ?? false;
  }

  readPosition(station: string, id: number): number | null {
    if (!Number.isInteger(id)) return null;
    return this.of(station)?.readPosition(station, id) ?? null;
  }

  job(station: string, id: string): unknown {
    return this.of(station)?.job(station, id);
  }

  /// A job as it is now (`keepClosed`: one over is written though none was held: see db/jobs.ts `putJob`).
  putJob(station: string, job: unknown, open: boolean, keepClosed = true): boolean {
    return this.of(station)?.putJob(station, job, open, keepClosed) ?? false;
  }

  /// Whether a job's own topic is shown now (station/sync.ts): what of it is held stays, and a job over that a station
  /// tells of is written.
  jobShown: (station: string, id: string) => boolean = () => false;

  dropJob(station: string, id: string): boolean {
    return this.of(station)?.dropJob(station, id) ?? false;
  }

  closeSessionJobs(station: string, session: string): void {
    this.of(station)?.closeSessionJobs(station, session);
  }

  // ── logs: a thread's entries, a session's transcript ──

  logNumbers(table: LogTable, station: string, id: string): readonly number[] {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logNumbers(table, station, id) ?? [];
  }

  logEnds(table: LogTable, station: string, id: string): { min: number; max: number } | null {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logEnds(table, station, id) ?? null;
  }

  logNumbersBetween(table: LogTable, station: string, id: string, from: number, to: number, desc = false): number[] {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logNumbersBetween(table, station, id, from, to, desc) ?? [];
  }

  logGrown(table: LogTable, station: string, id: string): number {
    return this.of(station)?.logGrown(table, station, id) ?? 0;
  }

  logUnbrokenLowStep(table: LogTable, station: string, id: string): { done: true; low: number } | { done: false } {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logUnbrokenLowStep(table, station, id) ?? { done: true, low: 0 };
  }

  /// The numbers put in a log since change `since`, and the change it is at now (AccountDb.logPutSince); `put` null:
  /// not known, all of it to be read again.
  logPutSince(table: LogTable, station: string, id: string, since: number): { rev: number; put: number[] | null } {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logPutSince(table, station, id, since) ?? { rev: 0, put: null };
  }

  /// The number of the message of thread `thread` said at `ts`, where the device holds it (AccountDb.messageAt).
  messageAt(station: string, thread: number, ts: string): number | null {
    this.#readQuery({ topic: "$log", table: "entry", station, id: String(thread) });
    return this.of(station)?.messageAt(station, thread, ts) ?? null;
  }

  /// What people said in chat `thread` up to entry `upTo` (AccountDb.peopleEntries), told as its log is.
  peopleEntries(station: string, thread: number, upTo: number): { held: Map<number, unknown>; edits: Map<number, number[]> } {
    this.#readQuery({ topic: "$log", table: "entry", station, id: String(thread) });
    return this.of(station)?.peopleEntries(station, thread, upTo) ?? { held: new Map(), edits: new Map() };
  }

  /// People's `(seq, at, author)` metadata in chat `thread` up to `upTo` from covering index `entry_person`.
  peopleOutline(station: string, thread: number, upTo: number, low = 1): { seq: number; at: number | null; author: string }[] {
    this.#readQuery({ topic: "$log", table: "entry", station, id: String(thread) });
    return this.of(station)?.peopleOutline(station, thread, upTo, low) ?? [];
  }

  /// Targeted person messages and their edits for `seqs` up to `upTo` (`chat.outline.rows`, batched `chat.said.mine`).
  peopleEntriesOf(station: string, thread: number, upTo: number, seqs: readonly number[]): { held: Map<number, unknown>; edits: Map<number, number[]> } {
    this.#readQuery({ topic: "$log", table: "entry", station, id: String(thread) });
    return this.of(station)?.peopleEntriesOf(station, thread, upTo, seqs) ?? { held: new Map(), edits: new Map() };
  }

  logRange(table: LogTable, station: string, id: string, from: number, to: number): Map<number, unknown> {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logRange(table, station, id, from, to) ?? new Map();
  }

  thingsSnapshot(station: string, id: string, to: number): ReturnType<AccountDb["thingsSnapshot"]> | undefined {
    this.#readQuery({ topic: "$log", table: "entry", station, id });
    return this.of(station)?.thingsSnapshot(station, Number(id), to);
  }

  /// A chat's entries that may say something besides words (AccountDb.logThings), read as its log is.
  logThings(station: string, id: string, to: number): Map<number, unknown> {
    this.#readQuery({ topic: "$log", table: "entry", station, id });
    return this.of(station)?.logThings(station, Number(id), to) ?? new Map();
  }

  /// What a session said in Slack and heard from it, as read from its transcript when it was written (elsewhere.ts).
  slackSaid(station: string, session: string): ReturnType<AccountDb["slackSaid"]> {
    this.#readQuery({ topic: "$slack-said", station, session });
    return this.of(station)?.slackSaid(station, session) ?? [];
  }

  /// Window- and thread-filtered `slack_said` read backed by `slack_said_at` and per-session query caching.
  slackSaidRange(station: string, session: string, opts?: Parameters<AccountDb["slackSaidRange"]>[2]): ReturnType<AccountDb["slackSaidRange"]> {
    this.#readQuery({ topic: "$slack-said", station, session });
    return this.of(station)?.slackSaidRange(station, session, opts) ?? [];
  }

  /// The Slack people a station's agents heard from, by Slack id: their names, for mentions (`<@U…>`).
  slackNames(station: string): [string, string][] {
    const names = this.of(station)?.slackNames(station) ?? [];
    if (tracking()) {
      let read = this.#slackNamesReads.get(station);
      if (!read) {
        const node = signal(0, () => this.#slackNamesReads.delete(station));
        read = { signal: node, revision: 0, names, sawDifferent: false };
        this.#slackNamesReads.set(station, read);
      } else if (!equal(read.names, names)) read.sawDifferent = true;
      read.signal.get();
    }
    return names;
  }

  logSpan(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logSpan(table, station, id) ?? null;
  }

  /// Seed the cached log span from a batched read when uncached (`logs.ts` `primeLogSpan`).
  primeLogSpan(table: LogTable, station: string, id: string, span: { min: number; max: number; count: number } | null): void {
    this.of(station)?.primeLogSpan(table, station, id, span);
  }

  /// A log's span as kept, undefined where none is (`logs.ts` `logSpanKept`): no SQL.
  logSpanKept(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null | undefined {
    return this.of(station)?.logSpanKept(table, station, id);
  }

  entryPresent(station: string, id: string, from: number, to: number): boolean {
    this.#readQuery({ topic: "$log", table: "entry", station, id });
    return this.of(station)?.entryPresent(station, id, from, to) ?? false;
  }

  logCount(table: LogTable, station: string, id: string, from: number, to: number): number {
    this.#readQuery({ topic: "$log", table, station, id });
    return this.of(station)?.logCount(table, station, id, from, to) ?? 0;
  }

  /// Items into a log, by number (an entry's `n`, a transcript item's index). `cutAfter`: nothing past it is kept.
  putItems(table: LogTable, station: string, id: string, items: [number, unknown][], cutAfter: number | null = null, replaced?: (n: number) => void): void {
    this.of(station)?.putLog(table, station, id, items, cutAfter, false, replaced);
  }

  /// Items onto a transcript as the sync brings them: where nothing reads it, their commit may wait
  /// (TRANSCRIPT_FLUSH_MS), so a burst of chunks is one; they are written at once either way, and read as any other.
  putItemsSoon(station: string, id: string, items: [number, unknown][]): void {
    if (this.#transcriptRead(station, id)) return this.putItems("transcript", station, id, items);
    this.of(station)?.putLogSoon(TRANSCRIPT_FLUSH_MS, "transcript", station, id, items);
  }

  forgetLog(table: LogTable, station: string, id: string): void {
    this.of(station)?.forgetLog(table, station, id);
  }



  /// The sessions of a chat (AccountDb.threadSessions).
  threadSessions(station: string, thread: number): string[] {
    return this.of(station)?.threadSessions(station, thread) ?? [];
  }

  /// What every account's database keeps of each chat (AccountDb.cacheUsage).
  cacheUsage(): ReturnType<AccountDb["cacheUsage"]> {
    return this.dbs().flatMap((db) => db.cacheUsage());
  }

  /// Every account's database's `cacheUsage` read a step at a time (`cache.usage`), each with what reads its titles.
  cacheUsageReads(): { read: ReturnType<AccountDb["cacheUsageRead"]>; titles: AccountDb["cacheTitles"] }[] {
    return this.dbs().map((db) => ({ read: db.cacheUsageRead(), titles: (chats, from, most) => db.cacheTitles(chats, from, most) }));
  }

  /// Forgets what is kept of a chat (AccountDb.forgetChat), the room it took given back after (`#roomBack`).
  forgetChat(station: string, thread: number): void {
    const db = this.of(station);
    if (db === undefined) return;
    db.forgetChat(station, thread);
    this.#roomBack(db);
  }

  /// What every chat keeps let go of in each database signed in (`cache.clearAll`, AccountDb.clearAllKept): each
  /// database's whole or none of it. Once one is committed, what was held of it here goes too (the trees waiting to be
  /// written, `mdStore`'s reads, those read ahead: `onClearedAll`), what reads its logs shown is told (the `$log` and
  /// `$said` reads held now, never a walk of what was kept), and the room it took is given back (`#roomBack`). The first
  /// that could not be written answered (`failed`; every other let go of all the same), whether any was let go of
  /// (`any`), and of which stations (`cleared`: those of a database let go of, never one rolled back).
  clearAllKept(): { failed: SqlError | null; any: boolean; cleared: (station: string) => boolean } {
    let failed: SqlError | null = null;
    const cleared = new Set<AccountDb>();
    for (const db of this.dbs()) {
      const done = db.clearAllKept();
      if (done instanceof SqlError) failed ??= done;
      if (done !== "cleared") continue;
      cleared.add(db);
      this.#clearedAll(db);
      this.#roomBack(db, true);
    }
    return { failed, any: cleared.size > 0, cleared: (station) => { const db = this.of(station); return db !== undefined && cleared.has(db); } };
  }

  /// What was held of database `db`'s chats let go of after `clearAllKept` committed, and their readers told.
  #clearedAll(db: AccountDb): void {
    for (const [station, p] of this.#mdPending) {
      if (this.of(station) !== db) continue;
      // (kept as the same object, emptied: a store made before goes on putting in it, `flushMd`)
      p.puts.clear();
      p.touches.clear();
    }
    this.#mdGen++;
    this.#keptUntil.delete(db);
    for (const key of [...this.#queryReads.keys()]) {
      const [name, a, b, c] = key.split("\u0000");
      if (name === "$log" && (a === "entry" || a === "letter" || a === "transcript") && b !== undefined && c !== undefined && this.of(b) === db) {
        this.#tellQueryKey(key);
        for (const l of this.#logChanged) l(a, b, c);
      } else if (name === "$said" && a !== undefined && this.of(a) === db) this.#tellQueryKey(key);
    }
    this.#mdSeen.touchAll();
    for (const l of this.#clearedAllHeard) l();
  }

  /// Hears what every chat kept let go of (`clearAllKept`): what reads ahead or keeps trees in memory lets go of its own.
  onClearedAll(listener: () => void): void {
    this.#clearedAllHeard.push(listener);
  }

  /// The room `db`'s chats took given back after they were let go of: the file rewritten where most of it is free
  /// (`roomAgainTask`: again where it keeps its free pages at its end; a first time too where every chat was let go of,
  /// `all`), and the free pages cut off a part at a time (`room.trim`) after it or instead, as the device is idle
  /// (`whole`, `force: never`). The first rewrite an open asks (`vacuumTask`) is never asked here.
  #roomBack(db: AccountDb, all = false): void {
    const maint = this.#maints.get(db);
    if (maint === undefined) return;
    // (the web's worker, whose budget does not give way, rewrites in memory: maintenance.ts `budgetOf`)
    maint.add(db.roomAgainTask(this.#host.sqlYields !== true, all));
    maint.add(db.trimTask(ROOM_BACK_PAGES));
  }

  /// What a chat shows small, as kept on the device (AccountDb.keptFile), noted as shown now.
  keptFile(station: string, session: string, name: string, kind: string): { type: string; bytes: string } | null {
    return this.of(station)?.keptFile(station, session, name, kind, this.#host.nowMs()) ?? null;
  }

  dropKeptFile(station: string, session: string, name: string, kind: string): void {
    this.of(station)?.dropKeptFile(station, session, name, kind);
  }

  /// Whether what a chat shows small is kept on the device (AccountDb.hasKeptFile).
  hasKeptFile(station: string, session: string, name: string, kind: string): boolean {
    return this.of(station)?.hasKeptFile(station, session, name, kind) ?? false;
  }

  /// Keeps what a chat shows small (AccountDb.keepFile).
  keepFile(station: string, session: string, name: string, kind: string, type: string, bytes: string): void {
    this.of(station)?.keepFile(station, session, name, kind, type, bytes, this.#host.nowMs());
  }

  /// What `of` (a thread's, `t:<id>`; a session's, `s:<key>`) keeps of read Markdown was read again in the background
  /// (md-ahead.ts): what showed it is made again.
  mdChanged(station: string, of: string): void {
    this.#mdSeen.touch(`${station} ${of}`);
  }

  /// Where the trees of the Markdown `station`'s agents said for `of` (a chat, `t:<thread>`; an agent, `s:<session>`) are
  /// kept on the device (AccountDb.keptMd): none without its account's database. It only reads: a tree read afresh, or
  /// one shown that was not noted shown lately, is pending here (read back at once) and written after what pages wait
  /// for (`flushMd`), so a chat's page opening writes nothing. `preload` reads a page's trees in one statement.
  mdStore(station: string, of: string): MdStore | undefined {
    // (read again in the background, what it keeps changes: md-ahead.ts `mdChanged`)
    this.#mdSeen.read(`${station} ${of}`);
    const db = this.of(station);
    if (db === undefined) return undefined;
    // (when each was last used: no time a reader's words change by)
    const now = () => untracked(() => this.#host.nowMs());
    const pending = this.#mdPendingOf(station);
    // What this store read of the device (`preload`): found, or not there (null); let go of as every chat kept was
    // (`clearAllKept`).
    const read = new Map<string, { used: number; json: string } | null>();
    let gen = this.#mdGen;
    const fresh = () => {
      if (gen === this.#mdGen) return;
      gen = this.#mdGen;
      read.clear();
    };
    const kept = (key: string): { used: number; json: string } | null => {
      fresh();
      let r = read.get(key);
      if (r === undefined) {
        r = db.keptMd(station, key);
        read.set(key, r);
      }
      return r;
    };
    const refresh = this.onOldMd === null ? null : (text: string) => this.onOldMd?.(station, of, text);
    return {
      // (one not kept is remembered so, as `preload` remembers it: an older reading's key looked for again as each
      // text is drawn (markdown.ts `oldMdKey`) asks the database once, as store's md.pion `has` does; what was
      // remembered let go of once every chat was, `fresh`)
      has: (key) => {
        fresh();
        if (pending.puts.has(key)) return true;
        if (read.has(key)) return read.get(key) !== null;
        const there = db.hasMd(station, key);
        if (!there) read.set(key, null);
        return there;
      },
      hasMany: (keys) => {
        fresh();
        const out = new Set<string>();
        const rest: string[] = [];
        for (const k of keys) {
          if (pending.puts.has(k)) out.add(k);
          else if (read.has(k)) {
            if (read.get(k) !== null) out.add(k);
          } else rest.push(k);
        }
        if (rest.length > 0) {
          for (const k of db.hasMdMany(station, rest)) out.add(k);
        }
        return out;
      },
      get: (key) => {
        const put = pending.puts.get(key);
        if (put !== undefined) return put.json;
        const r = kept(key);
        if (r === null) return null;
        const at = Math.floor(now());
        if (at - r.used >= MD_SHOWN_EVERY && !pending.touches.has(key)) {
          pending.touches.set(key, at);
          this.#mdLater();
        }
        return r.json;
      },
      put: (key, json, replaces) => {
        fresh();
        pending.puts.set(key, { of, key, json, at: Math.floor(now()), ...(replaces === undefined ? {} : { replaces }) });
        pending.touches.delete(key);
        if (replaces !== undefined) {
          pending.puts.delete(replaces);
          read.set(replaces, null);
        }
        read.delete(key);
        this.#mdLater();
      },
      preload: (keys) => {
        fresh();
        const rest = keys.filter((k) => !pending.puts.has(k) && !read.has(k));
        if (rest.length === 0) return;
        const found = db.keptMdMany(station, rest);
        for (const k of rest) read.set(k, found.get(k) ?? null);
        // Those not kept as this reading reads them: an older reading's tree drawn while it is read again (markdown.ts
        // `oldMdKey`), looked for in one statement too.
        if (refresh === null) return;
        const older = rest.filter((k) => !found.has(k)).flatMap((k) => olderMdKeys(k)).filter((k) => !pending.puts.has(k) && !read.has(k));
        if (older.length === 0) return;
        const old = db.keptMdMany(station, older);
        for (const k of older) read.set(k, old.get(k) ?? null);
      },
      ...(refresh === null ? {} : { refresh }),
    };
  }

  #mdPendingOf(station: string): { puts: Map<string, MdPut>; touches: Map<string, number> } {
    let p = this.#mdPending.get(station);
    if (p === undefined) {
      p = { puts: new Map(), touches: new Map() };
      this.#mdPending.set(station, p);
    }
    return p;
  }

  /// A write of what showing a page notes, after what pages wait for (`#mdLater`); the last of each `what` alone.
  #afterShown(what: string, write: () => void): void {
    this.#shownWrites.delete(what);
    this.#shownWrites.set(what, write);
    this.#mdLater();
  }

  /// What is pending of the trees written once what pages wait for has gone (`mdTurn`): one write for all of it.
  #mdLater(): void {
    if (this.#mdFlushing) return;
    this.#mdFlushing = true;
    this.#runner.fork(Effect.andThen(this.mdTurn(), Effect.sync(() => this.flushMd())));
  }

  /// The core closing (core.ts `close`): what is pending of the trees written and every database's burst committed,
  /// so what was read is kept by the core that follows.
  closing(): void {
    this.#closed = true;
    this.flushSoon();
    this.flushMd(false);
    for (const db of this.#dbs.values()) db.commitNow();
  }

  /// Writes what is pending of the trees (`mdStore`), a transaction a station's database, and what showing a page noted.
  /// When `allowEvict` is true, evicts at most one bounded page per database and schedules another turn via `#mdLater`
  /// while any database still has hysteresis eviction work remaining.
  flushMd(allowEvict = true): void {
    this.#mdFlushing = false;
    const writes = [...this.#shownWrites.values()];
    this.#shownWrites.clear();
    for (const write of writes) write();
    const evictedDbs = new Set<AccountDb>();
    let more = false;
    // (each station's pending kept as the same object, emptied: a store made before goes on putting in it)
    for (const [station, p] of this.#mdPending) {
      if (p.puts.size === 0 && p.touches.size === 0) continue;
      const puts = [...p.puts.values()];
      const touches = [...p.touches].map(([key, at]) => ({ key, at }));
      p.puts.clear();
      p.touches.clear();
      const db = this.of(station);
      const canEvict = allowEvict && db !== undefined && !evictedDbs.has(db);
      if (canEvict && db !== undefined) evictedDbs.add(db);
      if (db?.flushMd(station, puts, touches, canEvict)) more = true;
    }
    if (allowEvict) {
      for (const db of this.#dbs.values()) {
        if (!evictedDbs.has(db) && db.mdEvicting()) {
          evictedDbs.add(db);
          if (db.flushMd("", [], [], true)) more = true;
        }
      }
    }
    if (allowEvict && more && !this.#closed) this.#mdLater();
  }

  /// The chats `station`'s agents last spoke in (AccountDb.recentThreads).
  recentThreads(station: string, since: number, most: number): number[] {
    return this.of(station)?.recentThreads(station, since, most) ?? [];
  }

  /// What a host error is, as a note's detail.
  static detail(e: unknown): string {
    return e instanceof HostError || e instanceof Error ? e.message : String(e);
  }
}

/// A chat's row as its station gives it (station/src/read/views.ts `chats`: what names it, `named`, and a last message
/// that only quotes, marked so) in this device's words; one a station from before worded itself, as it is. A frozen row
/// (as the sync makes them, rows-made.ts RowsMemo) is what it was while it is the same object: in the same words it is
/// the same object here too (`wordedRows`), frozen, and so taken as written (account.ts `setChats`). Any other is worded
/// anew.
const wordedRows = new WeakMap<object, { words: Words; row: unknown }>();
export function inWords(row: unknown): unknown {
  if (!isObject(row)) return row;
  const words = rowWords();
  if (!Object.isFrozen(row)) return worded(row as Record<string, any>, words);
  const was = wordedRows.get(row);
  if (was?.words === words) return was.row;
  const out = Object.freeze(worded(row as Record<string, any>, words));
  wordedRows.set(row, { words, row: out });
  return out;
}
