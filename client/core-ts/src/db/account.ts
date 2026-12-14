import { copyMdPart, mdLayout, MD_LAYOUT } from "./md-layout.ts";
import { ENTRY_THING_FILL_KEY, entryThingStep, openEntryThings } from "./entry-things.ts";
// One signed-in account's database: the tables of db/schema.ts, read by indexed queries, written by
// one writer. Everything here is synchronous (the host's SQLite is), on the core's one thread.
//
// The writer: every change opens the burst's transaction (BEGIN IMMEDIATE) if none is open and runs in it, so what
// is read next sees it; the database's write fiber commits the burst once the work at hand has run (a burst of
// events is one transaction), then tells what changed in it: the topics whose values changed, the chat rows before
// and after, the logs that grew. A write that may wait (`soon`: a station's event cursor, a transcript nothing shows)
// is run at once too, so every read sees it and it is in the burst of what it came with, but does not ask for the
// commit by itself: its burst is committed with the next write that may not wait, or as its wait ends. A row that did
// not change is not written. When the disk or the browser's quota is full, the burst is rolled back and what this
// device did itself (the outbox, chats asked for, drafts, …) is written again on its own; the rest comes again from
// the stations.
//
// Reads: a row asked for by key is kept (by identity, frozen) until it is written; a station's list a view shows (its
// chats, sessions, threads, jobs) is loaded by one indexed query the first time it is asked for and from then on kept
// current by the writer, row by row, until no topic reads it. Nothing is loaded at start.
import { Deferred, Effect, type Fiber, Queue } from "effect";
import type { Said } from "../elsewhere.ts";
import type { Sql, SqlBudget, SqlRow, SqlValue, SqlWithin } from "../host.ts";
import { SqlError, sqlError } from "../host.ts";
import { topicKey, type Topic } from "../protocol.ts";
import type { Runner } from "../runtime.ts";
import { timed } from "../spent.ts";
import { work } from "../work.ts";
import type { ChatRead } from "./chat-reads.ts";
import type { SharedSidecar } from "../chat-row.ts";
import { ChatsStore, type SharedMarkKind, type SharedMarksSnapshot, type SharedMeta, type SharedSyncTags } from "./chats.ts";
import {
  Cache,
  type Changes,
  type ChatFound,
  Collection,
  type DbEnv,
  type Derive,
  type HeadRow,
  type J,
  K,
  LIST_OF,
  type ListKind,
  type ListRow,
  type LogTable,
  MD_SHOWN_EVERY,
  type MdPut,
  type MovedTo,
  PRECIOUS,
  type RowChange,
  TOPIC_OF,
  foundOf,
  frozen,
  idText,
  membersOf,
  parse,
  placesFor,
} from "./collection.ts";
import { ensureProfilePace, ensureUsageBlocks } from "./schema.ts";
import { DocsStore, type SyncTagRecord, type UsageDocMeta } from "./docs.ts";
import { JobsStore } from "./jobs.ts";
import { type KeptHost, KEPT, KEPT_ALL, KeptValues } from "./kept.ts";
import { ChatFindState, type ChatFindMaker, type ChatFindMade, chatFindFillAt, chatFindFillPart, ensureChatFind } from "./chat-find.ts";
import { type CacheChat, type CacheUsageRead, cacheTitles, clearAllKept, KeptCacheStore } from "./kept-cache.ts";
import { LogsStore } from "./logs.ts";
import { CHAT_COUNTS_REMAKE } from "./chat-counts.ts";
import { CreatingAccount, type ChatColumnsMade, chatCountsMatch, rebuildChatCounts, CHAT_DERIVE, CHAT_MADE_KEY, CHAT_REMAKE, SAID_FILL, SAID_FILL_KEY, SLACK_FILL_KEY, SLACK_IDENTITY_FILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE, SLACK_SAID_BOT_BACKFILL_KEY, SLACK_WHO_FILL_KEY, THREAD_UNREAD_NAME, deriveChatStep, dropLogCountCursor, ensureChatColumns, ensureChatLater, ensureLetters, ensureLogNumberIndex, ensureLogNumbersOnOpen, ensureMdKeptBytes, ensureThreadUnreadOnOpen, mdKeptTriggers, migrate, readSchemaSnapshot, remakeChatTagsStep, roomRewritten, saidFillStep, slackIdentityFillStep, threadUnreadMade, vacuumAgainWorth, vacuumWorth, trimRoomStep, versionOf } from "./schema.ts";
import type { StepCtx, Stepped, Task } from "./maintenance.ts";
import { SessionsThreadsStore, counted, placeTurn, sameTurns } from "./sessions-threads.ts";
import { SlackSaidStore, type SlackSaidRange } from "./slack-said.ts";
export type { SlackSaidRange };

export type ProfilePaceRecord = {
  etag: string;
  rev: string;
  fromHour: number;
  maxHour: number;
  maxQuarter: number;
  body: string;
  updatedAt: number;
};

export {
  Collection,
  LIST_OF,
  MD_SHOWN_EVERY,
  counted,
  foundOf,
  frozen,
  idText,
  membersOf,
  placeTurn,
  placesFor,
  sameTurns,
  type Changes,
  type ChatFound,
  type Derive,
  type HeadRow,
  type ListKind,
  type ListRow,
  type LogTable,
  type MdPut,
  type MovedTo,
  type RowChange,
};

export class AccountDb {
  readonly sub: string;
  readonly name: string;
  readonly sql: Sql;
  /// Written by a newer core: read, never written.
  readonly readOnly: boolean;
  /// Its version as found (before migrating): 0 for a database made now.
  readonly found: number;
  /// What is made of a record and kept beside it (db/kept.ts): a chat list's rows, the overviews' verdicts, the
  /// accounts' rows.
  readonly kept: KeptValues;
  /// Incremental `chat_find` state: derivation log, bounded search cache, and settle/walk helpers.
  readonly chatFind = new ChatFindState();
  /// Whether `chat_find` and `chat_find_gram` were verified/created at open (false when read-only or disk-full rollback).
  readonly chatFindVerified: boolean = false;
  readonly #runner: Runner;
  /// The connection stores and kept values use: while a fresh account is created, its one transaction (`CreatingAccount`).
  #using: Sql;
  #inTx = false;
  /// The stations whose events wrote in this transaction. A write outside an event has no known station.
  #fromStation: string | null = null;
  #participants = new Set<string | null>();
  /// A station whose write was lost must resume from its last durable cursor before writing another. A lost
  /// unattributed write can have come from any station kept in this account.
  #lost = new Set<string | null>();
  #recovery: Fiber.Fiber<void, never> | null = null;
  onReplay: ((affected: (station: string) => boolean) => void) | null = null;
  /// The burst under way failed and no transaction could be begun again for the rest of it: nothing more of it is
  /// run until one can, so that no statement of it is committed alone.
  #noTx = false;
  /// The burst under way holds only writes that may wait (`soon`): no commit is asked for yet.
  #waits = false;
  /// How long the write being run may wait for its commit (`soon`); null: it is committed as the work at hand has run.
  #soonMs: number | null = null;
  /// The waits whose end is still to come, by their length: one timer each, whatever the bursts that pass.
  readonly #waitEnds = new Set<number>();
  /// What failed in this burst: it is rolled back.
  #failed: SqlError | null = null;
  /// A write that could not begin its transaction (`BEGIN IMMEDIATE` refused), not made: what the next `writtenDurable`
  /// says, let go of as one begins.
  #beginFailed: SqlError | null = null;
  #changes: Changes = { topics: new Map(), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] };
  /// The statements of this burst that are what the device did itself, to be written again if the burst fails.
  #precious: [string, readonly SqlValue[]][] = [];
  /// What could not be written even so, written again with the next burst.
  #unwritten: [string, readonly SqlValue[]][] = [];
  readonly #bursts: Queue.Queue<void>;
  readonly #writer: Fiber.Fiber<never, never>;
  #waiting: Deferred.Deferred<void>[] = [];
  /// Callers requiring a durable SQLite commit (fail if COMMIT + precious retry rolled back or `#unwritten` remains).
  #durableWaiting: Deferred.Deferred<void, SqlError>[] = [];
  readonly #cache = new Cache(4096);
  readonly #lists = new Map<string, Collection>();
  readonly #docs: DocsStore;
  readonly #chats: ChatsStore;
  readonly #sessions: SessionsThreadsStore;
  readonly #jobs: JobsStore;
  readonly #slack: SlackSaidStore;
  readonly #logs: LogsStore;
  readonly #keptCache: KeptCacheStore;
  #closed = false;
  /// Told after each burst is written, with what it changed.
  onCommit: (changes: Changes) => void = () => {};
  /// Told when a burst could not be written for want of room (true), and once one could again (false).
  onFull: (full: boolean, error: string | null) => void = () => {};
  #full = false;
  /// How the last commit of a burst went (`settle`).
  #lastCommit: "committed" | "rolledBack" = "committed";
  /// What deriving the chat columns again took as this database was opened (schema.ts ensureChatColumns).
  chatColumnsMade: ChatColumnsMade | null = null;
  /// Large-table indexes deferred on open because their tables already held rows (`Data.#ensureLogNumbers`).
  #pendingLogNumbers: string[] = [];
  /// What ensureChatColumns left to after the first views (its `later`), made before `#pendingLogNumbers`: the lists
  /// read `chat` first.
  #pendingChat: string[] = [];
  readonly #derive: Derive;
  /// The chat indexes of `#pendingChat` not made yet: reads naming them run without (schema.ts `asBuilt`).
  readonly #unbuilt = new Set<string>();
  #profilePaceTableChecked = false;
  #profilePaceTableExists = false;
  #profilePaceEnsured = false;

  chatIndexReady(index: string): boolean {
    return this.chatColumnsMade !== null && !this.#unbuilt.has(index);
  }
  /// What each step of this database's open took, ms (`Data` `OpenTiming`): zero where not timed (no `now`).
  readonly openSteps: Record<string, number> = {};
  /// Whether a resumable background `slack_said` `bot`/`group`/`comma` backfill is pending (`meta`).
  #pendingSlackBotBackfill = false;
  #pendingSlackFill = false;
  #pendingSlackWho = false;
  #pendingSlackIdentity = false;
  /// Whether a resumable background `said.fill` backfill is pending (`meta`).
  #pendingSaidFill = false;
  #pendingEntryThings = false;
  #pendingMd: ReturnType<typeof mdLayout> = null;
  #legacyEntryThings = false;

  constructor(sub: string, name: string, sql: Sql, runner: Runner, derive: Derive, now?: () => number) {
    const timed = <T>(step: string, f: () => T): T => {
      if (now === undefined) return f();
      const began = now();
      try {
        return f();
      } finally {
        this.openSteps[step] = (this.openSteps[step] ?? 0) + now() - began;
      }
    };
    this.sub = sub;
    this.name = name;
    this.sql = sql;
    this.#using = sql;
    this.#runner = runner;
    this.#derive = derive;
    this.found = versionOf(sql);
    const using = () => this.#using;
    const keptHost = {
      get sql() {
        return using();
      },
      write: (fn) => this.#write(fn),
      run: (q, params) => void this.#run(q, params),
      cache: this.#cache,
      held: (d, owner) => {
        const v = this.#cache.get(d.source.table === "chat" ? K("chat", owner[0], 0, owner[1]) : d.source.table === "station" ? K("st", owner[0], d.source.kind ?? "overview") : K("profiled", owner[0]));
        return v === null ? undefined : v;
      },
      record: (d, owner) => (d.source.table === "chat" ? this.chat(owner[0], owner[1]) : d.source.table === "station" ? this.stationDoc(owner[0], d.source.kind ?? "overview") : this.overviewProfiled(owner[0])),
    } satisfies KeptHost;
    this.kept = new KeptValues(keptHost);

    const fresh = this.found === 0 && sql.all("SELECT 1 FROM sqlite_master LIMIT 1").length === 0;
    if (fresh) sql.exec("BEGIN IMMEDIATE");
    try {
      const opening = fresh ? new CreatingAccount(sql) : sql;
      this.readOnly = !timed("migrate", () => migrate(opening));

      const env = {
        get sql() {
          return using();
        },
        readOnly: this.readOnly,
        kept: this.kept,
        cache: this.#cache,
        derive,
        unbuilt: this.#unbuilt,
        full: () => this.#full,
        failed: () => this.#failed !== null,
        write: (fn) => this.#write(fn),
        run: (q, params) => this.#run(q, params),
        tell: (topic) => this.#tell(topic),
        tellChat: (station, id, before, after) => this.#tellChat(station, id, before, after),
        tellChatRead: (station, archived, id, before, after, ordBefore, ordAfter) => this.#tellChatRead(station, archived, id, before, after, ordBefore, ordAfter),
        tellLogChange: (key, entry) => void this.#changes.logs.set(key, entry),
        tellFreed: (station, session) => void this.#changes.freed.push([station, session]),
        tellCame: (station, session) => void this.#changes.came.push([station, session]),
        listed: (station, list) => this.listed(station, list),
        markListed: (station, list, confirmed, changed) => this.#markListed(station, list, confirmed, changed),
        bumpRev: (station, list) => this.#bumpRev(station, list),
        loadedList: (station, kind) => this.#loadedList(station, kind),
        byKey: (found, all, byKey, keyOf, make) => this.#byKey(found, all, byKey, keyOf, make),
        cached: (key, json, make, read) => this.#cached(key, json, make, read),
      } satisfies DbEnv;

      this.#docs = new DocsStore(env);
      this.#slack = new SlackSaidStore(env);
      this.#logs = new LogsStore(env, this.#slack);
      this.#keptCache = new KeptCacheStore(env, this.#logs);
      this.#jobs = new JobsStore(env);
      this.#chats = new ChatsStore(env, (station, key) => this.#sessions.summary(station, key));
      this.#sessions = new SessionsThreadsStore(env, {
        summaryCame: (station, key, summary) => this.#chats.summaryCame(station, key, summary),
        readRows: (station, thread, n) => this.#chats.readRows(station, thread, n),
        tellLog: (table, station, id, put) => this.#logs.tellLog(table, station, id, put),
        forgetEntries: (station, thread) => this.#logs.forgetEntries(station, thread),
        forgetRevisions: (station, thread) => {
          this.dropStationDoc(station, `memory\nattachmentRevision/${thread}`, null);
          this.dropStationDoc(station, `memory\nattachmentPending/${thread}`, null);
        },
      });

      this.#using = opening;
      this.chatFindVerified = this.#open(opening, derive, timed);
      if (fresh) opening.exec("COMMIT");
      this.#using = sql;
    } catch (error) {
      this.#using = sql;
      if (fresh) {
        try {
          sql.exec("ROLLBACK");
        } catch {
          // SQLite already rolled back.
        }
      }
      throw error;
    }
    this.#bursts = Effect.runSync(Queue.unbounded<void>());
    // The one write fiber: a burst is committed once what started it has run.
    this.#writer = runner.fork(Effect.forever(Effect.andThen(Queue.take(this.#bursts), Effect.andThen(Effect.yieldNow, Effect.sync(() => this.#commit())))));
  }

  #open(sql: Sql, derive: Derive, timed: <T>(step: string, f: () => T) => T): boolean {
    let verified = false;
    const snapshot = timed("readSchemaSnapshot", () => readSchemaSnapshot(sql));
    this.#legacyEntryThings = snapshot.indexes.has("entry_things");
    this.#profilePaceTableChecked = true;
    this.#profilePaceTableExists = snapshot.tables.has("profile_pace");
    let keptMakings: Map<string, unknown> | undefined;
    if (!this.readOnly) {
      try {
        sql.exec("PRAGMA journal_size_limit = 8388608");
      } catch {
        // Ignore on custom/mock Sql adapters that do not implement journal_size_limit.
      }
      ensureUsageBlocks(sql, snapshot);
      ensureProfilePace(sql, snapshot);
      this.#profilePaceEnsured = true;
      this.#profilePaceTableExists = true;
      // (what is kept beside records, as each was made: `kept <table>`, read here for `kept.open`)
      const keptKeys = KEPT_ALL.map((d) => `kept ${d.table}`);
      const metaKeys = [
        SLACK_SAID_BOT_BACKFILL_KEY,
        CHAT_REMAKE,
        CHAT_COUNTS_REMAKE,
        CHAT_MADE_KEY,
        SAID_FILL_KEY,
        ENTRY_THING_FILL_KEY,
        SLACK_FILL_KEY,
        SLACK_WHO_FILL_KEY,
        SLACK_IDENTITY_FILL_KEY,
        ...keptKeys,
      ];
      const metaRows = sql.all(`SELECT key, value FROM meta WHERE key IN ('account', ${metaKeys.map(() => "?").join(", ")})`, metaKeys);
      keptMakings = new Map(metaRows.filter((r) => keptKeys.includes(String(r[0]))).map((r) => [String(r[0]), r[1]]));
      let hadAccount = false;
      let botBackfillDone = false;
      let chatRemake = false;
      let chatMadeMeta: string | null = null;
      let saidFillPending = false;
      let slackFillPending = false;
      let slackWhoPending = false;
      let slackIdentityPending = false;
      for (const r of metaRows) {
        if (r[0] === "account") hadAccount = true;
        else if (r[0] === SLACK_SAID_BOT_BACKFILL_KEY && r[1] === SLACK_SAID_BOT_BACKFILL_DONE) botBackfillDone = true;
        else if (r[0] === CHAT_REMAKE) chatRemake = true;
        else if (r[0] === CHAT_MADE_KEY) chatMadeMeta = String(r[1]);
        else if (r[0] === SAID_FILL_KEY) saidFillPending = true;
        else if (r[0] === SLACK_FILL_KEY) slackFillPending = true;
        else if (r[0] === SLACK_WHO_FILL_KEY) slackWhoPending = true;
        else if (r[0] === SLACK_IDENTITY_FILL_KEY) slackIdentityPending = true;
      }
      if (!hadAccount) sql.run("INSERT INTO meta (key, value) VALUES ('account', ?)", [this.sub]);
      timed("ensureLetters", () => ensureLetters(sql, snapshot));
      try {
        this.#pendingLogNumbers = timed("ensureLogNumbersOnOpen", () => ensureLogNumbersOnOpen(sql, snapshot));
      } catch {
        // No room to make them: the logs' numbers are read by their primary keys this time.
      }
      timed("openMoved", () => this.#chats.openMoved(snapshot));
      timed("openSharedSidecar", () => this.#chats.openSharedSidecar(snapshot));
      for (const name of timed("openSaid", () => this.#logs.openSaid(false, snapshot))) {
        if (name === SAID_FILL) saidFillPending = true;
        else {
          this.#pendingLogNumbers.push(name);
          if (name === "entry_edit") this.#unbuilt.add(name);
        }
      }
      try {
        const ready = openEntryThings(sql, snapshot, false, metaRows.some(r => r[0] === ENTRY_THING_FILL_KEY));
        if (ready) this.#logs.markEntryThingsReady();
        this.#pendingEntryThings = !ready || this.#legacyEntryThings;
      } catch {
        // The install rolled back or could not begin. Read through entry until the next open.
      }
      this.#pendingSaidFill = saidFillPending;
      timed("openParts", () => this.#docs.openParts(false, snapshot));
      timed("openDetail", () => this.#sessions.openDetail(false, snapshot));
      try {
        if (timed("ensureThreadUnreadOnOpen", () => ensureThreadUnreadOnOpen(sql, snapshot))) this.#sessions.firstFound();
        else this.#pendingLogNumbers.unshift(THREAD_UNREAD_NAME);
      } catch {
        // No room to make it: the first threads are found by FIRST this time.
      }
      // (after the tables they are kept beside, station_part's: ensureOverviewParts)
      timed("kept.open", () => this.kept.open(KEPT_ALL, snapshot, keptMakings));
      try {
        // (what finds each chat, beside it: made by the Pion core, kept by the triggers here: chat-find.ts)
        timed("ensureChatFind", () => ensureChatFind(sql, snapshot));
        verified = true;
      } catch {
        // No room to make it: fall back cleanly without touching `chat_find` / `chat_find_gram`.
      }
      try {
        const later: string[] = [];
        this.chatColumnsMade = timed("ensureChatColumns", () => ensureChatColumns(sql, (agents) => ({ state: derive.state({ agents }), watched: derive.watched({ agents }), waiting: derive.waiting?.({ agents }) ?? false }), snapshot, later, chatMadeMeta));
        if (metaRows.some((r) => r[0] === CHAT_COUNTS_REMAKE) && !later.includes(CHAT_COUNTS_REMAKE)) later.push(CHAT_COUNTS_REMAKE);
        this.#chats.chatCountsReady = !later.includes(CHAT_COUNTS_REMAKE);
        this.#pendingChat = later;
        for (const name of later) if (name !== CHAT_COUNTS_REMAKE && name !== CHAT_REMAKE && name !== CHAT_DERIVE) this.#unbuilt.add(name);
      } catch (e) {
        // (a chat's document SQLite cannot read as JSON: the database is not as written, made again: `data.ts` `#openFile`)
        if (e instanceof Error && /malformed JSON/.test(e.message)) throw e;
        let hasRecent = false;
        try {
          hasRecent = snapshot.indexes.has("chat_recent") && sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'chat_recent'").length > 0;
        } catch {
          hasRecent = false;
        }
        if (!hasRecent) this.#unbuilt.add("chat_recent");
        // No room to derive them: the rows another core wrote are read by the columns they have, this time.
        console.error("still.fail core: a chat's columns could not be derived:", e instanceof Error ? e.message : String(e));
      }
      // (`chat_agent` and `chat_tag` marked to be made again at an open before, not yet made: made after the first views)
      if (chatRemake && !this.#pendingChat.includes(CHAT_REMAKE)) this.#pendingChat.push(CHAT_REMAKE);
      const slackOpened = timed("slack.open", () => this.#slack.open(snapshot, botBackfillDone));
      if (slackOpened.deferAtIndex) this.#pendingLogNumbers.push("slack_said_at");
      if (slackOpened.deferUserIndex) this.#pendingLogNumbers.push("slack_said_user");
      this.#pendingSlackBotBackfill = slackOpened.backfillBot;
      this.#pendingSlackFill = slackFillPending || slackOpened.fillSaid;
      this.#pendingSlackWho = slackWhoPending || slackOpened.fillWho;
      this.#pendingSlackIdentity = slackIdentityPending || slackOpened.backfillIdentity;
      timed("openEvicted", () => this.#logs.openEvicted(snapshot));
      timed("openLogBytes", () => this.#keptCache.openLogBytes(snapshot));
      this.#pendingMd = mdLayout(snapshot.tables, snapshot.indexes);
      timed("openMediaTables", () => this.#keptCache.openMediaTables(snapshot));
    } else {
      if (snapshot.tables.has("meta")) {
        const counts = chatCountsMatch(snapshot) && snapshot.indexes.get("chat_unmade")?.endsWith("WHERE made IS NULL") === true;
        const things = snapshot.tables.has("entry") && openEntryThings(sql, snapshot, true, false);
        if (counts || things) {
          try {
            const markers = sql.all("SELECT key, value FROM meta WHERE key IN (?, ?)", [CHAT_COUNTS_REMAKE, ENTRY_THING_FILL_KEY]);
            if (things && !markers.some(([key]) => key === ENTRY_THING_FILL_KEY)) this.#logs.markEntryThingsReady();
            this.#chats.chatCountsReady = counts && !markers.some(([key]) => key === CHAT_COUNTS_REMAKE) &&
              sql.all("SELECT 1 FROM chat INDEXED BY chat_unmade WHERE made IS NULL LIMIT 1").length === 0;
          } catch {
            // A newer schema may have changed its metadata or chat columns. Read the original rows.
          }
        }
      }
      if (!snapshot.indexes.has("chat_recent")) this.#unbuilt.add("chat_recent");
      this.#logs.openSaid(true, snapshot);
      this.#docs.openParts(true, snapshot);
      this.#sessions.openDetail(true, snapshot);
      if (threadUnreadMade(this.sql, snapshot) && snapshot.indexes.has("chat_recent")) this.#sessions.firstFound();
    }
    return verified;
  }

  // ── writing ──

  fromStation(station: string, write: () => void): void {
    const before = this.#fromStation;
    this.#fromStation = station;
    try {
      write();
    } finally {
      this.#fromStation = before;
    }
  }

  /// Runs `fn` in the burst's transaction (opened now if none is). A database only read does nothing.
  #write(fn: () => void): void {
    if (this.readOnly || this.#closed) return;
    try {
      const soon = this.#soonMs;
      if (!this.#inTx) {
        // (a burst is one only once its transaction began: where none can, nothing is left open, this write is not
        // made, as ever, and the next one tries again)
        this.sql.exec("BEGIN IMMEDIATE");
        this.#inTx = true;
        this.#beginFailed = null;
        if (soon === null) Queue.offerUnsafe(this.#bursts, undefined);
        else {
          this.#waits = true;
          this.#waitEnd(soon);
        }
      } else {
        if (this.#noTx) {
          this.sql.exec("BEGIN IMMEDIATE");
          this.#noTx = false;
        }
        if (soon === null) this.#hurry();
        else if (this.#waits) this.#waitEnd(soon);
      }
      this.#participants.add(this.#fromStation);
      fn();
    } catch (e) {
      if (!(e instanceof SqlError)) throw e;
      this.#lost.add(this.#fromStation);
      this.#missed(this.#participants);
      if (!this.#inTx) {
        // (a write that could not begin was not made: the next `writtenDurable` says so, never that it is on disk)
        this.#beginFailed = e;
        return this.#said(e);
      }
      // SQLite could not write (no room, the file gone): the burst is rolled back as it is committed, and said.
      this.#failed ??= e;
      // SQLite may have ended the transaction itself (a full disk does): what the burst still runs is run in one
      // begun again, rolled back with it, so that nothing of a burst that failed (a cursor past what it lost) is
      // committed alone. Where none can be begun, nothing more of it is run until one can.
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // Ended already.
      }
      this.#cache.clear();
      this.#docs.clearPreloaded();
      try {
        this.sql.exec("BEGIN IMMEDIATE");
        this.#noTx = false;
      } catch {
        this.#noTx = true;
      }
      this.#hurry();
    } finally {
      this.#logs.invalidateUsed();
      this.#keptCache.invalidate();
    }
  }

  /// What SQLite could not do, said: a full disk as the database's note (until a burst is written again), else logged.
  #said(error: SqlError): void {
    if (error.kind === "full" && !this.#full) {
      this.#full = true;
      this.onFull(true, error.message);
    } else if (error.kind !== "full") console.error("still.fail core: a write failed:", error.message);
  }

  #missed(participants: Set<string | null>): void {
    for (const station of participants) this.#lost.add(station);
    if (!this.onReplay || this.#recovery || this.#closed) return;
    const retry = Effect.gen({ self: this }, function* () {
      for (let wait = 1_000; ; wait = Math.min(60_000, wait * 2)) {
        yield* Effect.sleep(wait); // timer: back off retrying a lost SQLite write, including a replay that fills the disk again
        if (this.#closed || !this.onReplay || this.#lost.size === 0) break;
        this.commitNow();
        if (this.#inTx || !this.#canCommit()) continue;
        const lost = this.#lost;
        this.#lost = new Set();
        this.onReplay((station) => lost.has(null) || lost.has(station));
      }
    });
    this.#recovery = this.#runner.fork(Effect.ensuring(retry, Effect.sync(() => { this.#recovery = null; })));
  }

  /// Try the existing account row in a write transaction. A larger replay can still run out of room and back off.
  #canCommit(): boolean {
    try {
      this.sql.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (!(e instanceof SqlError)) throw e;
      return false;
    }
    try {
      this.sql.run("UPDATE meta SET value = value WHERE key = 'account'");
      this.sql.exec("COMMIT");
      return true;
    } catch (e) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back.
      }
      if (!(e instanceof SqlError)) throw e;
      return false;
    }
  }

  /// Runs `fn`, whose writes may wait `ms` for their commit: they are in the burst under way, or open one that is
  /// committed with the next write that may not wait, or after `ms` (one commit for a burst of them).
  soon(ms: number, fn: () => void): void {
    const was = this.#soonMs;
    this.#soonMs = ms;
    try {
      fn();
    } finally {
      this.#soonMs = was;
    }
  }

  /// A burst that waits is committed as the work at hand has run, as any other.
  #hurry(): void {
    if (!this.#inTx || !this.#waits) return;
    this.#waits = false;
    Queue.offerUnsafe(this.#bursts, undefined);
  }

  #waitEnd(ms: number): void {
    if (this.#waitEnds.has(ms)) return;
    this.#waitEnds.add(ms);
    this.#runner.fork(
      Effect.andThen(
        Effect.sleep(ms), // timer: debounce a burst of writes that may wait into one commit
        Effect.sync(() => {
          this.#waitEnds.delete(ms);
          this.#hurry();
        }),
      ),
    );
  }

  #run(sql: string, params: readonly SqlValue[]): number {
    // (a write that may wait is not what the device did itself: a station's cursor written again alone, its burst
    // rolled back, would say the events that burst lost were heard)
    if (this.#soonMs === null && PRECIOUS.test(sql)) this.#precious.push([sql, params]);
    return this.sql.run(sql, params);
  }

  /// The writer's turn for a burst that asked for its commit. One that waits asked for none: what is in the queue
  /// then is of a burst committed before its turn (`commitNow`, `close`), and the wait's end or the next write asks.
  #commit(): void {
    if (this.#inTx && this.#waits) return;
    this.#commitTimed();
  }

  #commitTimed(): void {
    timed("db.commit", () => this.#commitNow());
  }

  #commitNow(): void {
    if (!this.#inTx) return this.#settled();
    const changes = this.#changes;
    const precious = this.#precious;
    const participants = this.#participants;
    this.#participants = new Set();
    this.#changes = { topics: new Map(), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] };
    this.#precious = [];
    this.#inTx = false;
    this.#waits = false;
    this.#noTx = false;
    const failed = this.#failed;
    this.#failed = null;
    let durableErr: SqlError | null = null;
    try {
      if (failed) throw failed;
      // What could not be written before goes first.
      if (this.#unwritten.length > 0) {
        for (const [sql, params] of this.#unwritten) this.sql.run(sql, params);
      }
      this.sql.exec("COMMIT");
      this.#lastCommit = "committed";
      this.#unwritten = [];
      if (this.#full) {
        this.#full = false;
        this.onFull(false, null);
      }
    } catch (e) {
      const error = sqlError(e);
      this.#lastCommit = "rolledBack";
      this.#missed(participants);
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // Rolled back already.
      }
      // A row change tells noticing what was committed. The retry below only keeps this device's own tables, not
      // the station's chat rows, so none of the rolled-back rows or first-list marker can be announced.
      changes.chats.clear();
      changes.firstChats.clear();
      changes.rolledBack = true;
      // What was read is not what is kept any more.
      this.#cache.clear();
      this.#docs.clearPreloaded();
      this.kept.forget();
      this.#logs.onRollback();
      this.#keptCache.invalidate();
      this.#lists.clear();
      this.#chats.onRollback();
      this.#slack.onRollback();
      this.#keptCache.onRollback();
      const again = [...this.#unwritten, ...precious];
      this.#unwritten = [];
      if (again.length > 0) {
        try {
          this.sql.exec("BEGIN IMMEDIATE");
          for (const [sql, params] of again) this.sql.run(sql, params);
          this.sql.exec("COMMIT");
        } catch (e2) {
          try {
            this.sql.exec("ROLLBACK");
          } catch {
            // Rolled back already.
          }
          this.#unwritten = again;
          durableErr = sqlError(e2);
        }
      } else {
        durableErr = error;
      }
      this.#said(error);
    }
    this.#logs.invalidateUsed();
    this.#keptCache.invalidate();
    this.onCommit(changes);
    this.#settled(durableErr);
  }

  #settled(durableErr: SqlError | null = null): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const d of waiting) Deferred.doneUnsafe(d, Effect.void);
    const durable = this.#durableWaiting;
    this.#durableWaiting = [];
    const failErr = durableErr ?? (this.#unwritten.length > 0 ? new SqlError("database commit failed", "other") : null);
    for (const d of durable) {
      Deferred.doneUnsafe(d, failErr === null ? Effect.void : Effect.fail(failErr));
    }
  }

  /// Resolves once the burst under way is committed when it would be anyway: unlike `written`, a burst that may wait
  /// (`soon`) is not hurried.
  get committed(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (!this.#inTx) return Effect.void;
      return Effect.flatMap(Deferred.make<void>(), (d) => {
        this.#waiting.push(d);
        return Deferred.await(d);
      });
    });
  }

  /// Resolves once what was written so far is committed.
  get written(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (!this.#inTx) return Effect.void;
      this.#hurry();
      return Effect.flatMap(Deferred.make<void>(), (d) => {
        this.#waiting.push(d);
        return Deferred.await(d);
      });
    });
  }

  /// Resolves ONLY once pending precious writes are durably committed to SQLite; fails with `SqlError` if the commit
  /// rolled back and could not be persisted (e.g. disk full).
  get writtenDurable(): Effect.Effect<void, SqlError> {
    return Effect.suspend(() => {
      if (!this.#inTx && this.#beginFailed !== null) {
        const e = this.#beginFailed;
        this.#beginFailed = null;
        return Effect.fail(e);
      }
      if (!this.#inTx) {
        return this.#unwritten.length > 0 ? Effect.fail(new SqlError("database has uncommitted writes", "other")) : Effect.void;
      }
      this.#hurry();
      return Effect.flatMap(Deferred.make<void, SqlError>(), (d) => {
        this.#durableWaiting.push(d);
        return Deferred.await(d);
      });
    });
  }

  /// Whether a write is waiting for room.
  get full(): boolean {
    return this.#full;
  }

  /// Whether a write of the burst under way failed (it is rolled back as it is committed).
  failedWrite(): boolean {
    return this.#failed !== null;
  }

  #tell(topic: Topic): void {
    this.#changes.topics.set(topicKey(topic), topic);
  }

  #tellChat(station: string, id: string, before: J | undefined, after: J | undefined): void {
    let m = this.#changes.chats.get(station);
    if (!m) {
      m = new Map();
      this.#changes.chats.set(station, m);
    }
    const was = m.get(id);
    m.set(id, { id, before: was ? was.before : before, after });
  }

  #tellChatRead(station: string, archived: number, id: string, before: J | undefined, after: J | undefined, ordBefore: number | undefined, ordAfter: number | undefined): void {
    let rows = this.#changes.readChats.get(station);
    if (!rows) {
      rows = new Map();
      this.#changes.readChats.set(station, rows);
    }
    const key = K(String(archived), id);
    const was = rows.get(key);
    if (was) {
      if (was.after !== undefined) (was.between ??= []).push(was.after);
      was.after = after;
      was.ordAfter = ordAfter;
    } else rows.set(key, { id, archived: archived !== 0, before, after, ordBefore, ordAfter });
  }

  /// The numbers put in a log since change `since` (`rev` of an answer before; 0: none), and the change it is at now;
  /// `put` null where that is not known (it changed otherwise, or long ago): all of it is to be read again.
  logPutSince(table: LogTable, station: string, id: string, since: number): { rev: number; put: number[] | null } {
    return this.#logs.logPutSince(table, station, id, since);
  }

  /// Free pages waiting to be returned to the OS (`PRAGMA freelist_count`).
  freelistPages(): number {
    if (this.readOnly || this.#closed) return 0;
    try {
      return Number(this.sql.all("PRAGMA freelist_count")[0]?.[0] ?? 0);
    } catch {
      return 0;
    }
  }

  /// Releases idle SQLite page-cache memory (best effort; called when the UI leaves view).
  shrinkMemory(): void {
    if (this.#closed || this.#inTx) return;
    try {
      this.sql.exec("PRAGMA shrink_memory");
    } catch {
      // Ignore on custom/mock Sql adapters that do not implement shrink_memory.
    }
  }

  // ── what is kept up after the first views (maintenance.ts) ──

  /// The tasks this open left to after the first views, in the order they run: the indexes ensureChatColumns left to
  /// `later` (the lists read `chat` first), `chat_agent` and `chat_tag` made again, the large tables' indexes, the
  /// `slack_said` backfill. Asked once: a database only read keeps nothing up.
  maintTasks(): Task[] {
    if (this.readOnly || this.#closed) return [];
    const out: Task[] = [];
    for (const name of this.#pendingChat) {
      if (name === CHAT_REMAKE) out.push({ name: "chat.remake", step: (ctx) => this.#remakeStep(ctx) });
      else if (name === CHAT_COUNTS_REMAKE) out.push({ name: "chat.counts", step: (ctx) => this.#countsStep(ctx) });
      else if (name === CHAT_DERIVE) out.push({ name: "chat.derive", step: (ctx) => this.#deriveStep(ctx) });
      else out.push({ name: `index:${name}`, step: (ctx) => this.#indexStep(ctx, name, () => ensureChatLater(this.sql, name)) });
    }
    for (const name of this.#pendingLogNumbers) out.push({ name: `index:${name}`, step: (ctx) => this.#indexStep(ctx, name, () => ensureLogNumberIndex(this.sql, name, true)) });
    if (this.#pendingEntryThings) out.push({ name: "entry.things", step: (ctx) => {
      const w = ctx.within(() => entryThingStep(this.sql, ctx.n, this.#legacyEntryThings));
      if (!("done" in w)) return w;
      if (!w.done) this.#logs.markEntryThingsReady();
      return { more: w.done };
    } });
    this.#pendingEntryThings = false;
    const layout = this.#pendingMd;
    this.#pendingMd = null;
    if (layout === "copy") out.push({ name: "md.copy", step: (ctx) => {
      const w = ctx.within(() => copyMdPart(this.sql, ctx.n, () => this.#switchMd(true)));
      if (!("done" in w)) return w;
      return { more: w.done };
    } });
    if (layout) out.push({ name: "md.swap", step: (ctx) => {
      const w = ctx.within(() => {
        if (layout === "index") this.sql.exec(MD_LAYOUT.MD_REINDEX);
        // A failed or refused copy can also release the dependency. Only a committed end marker permits the switch.
        else if (this.sql.all(MD_LAYOUT.MD_CURSOR)[0]?.[0] === 1) this.#switchMd(false);
      });
      if (!("done" in w)) return w;
      return { more: false };
    } });
    if (this.#pendingSaidFill) out.push({ name: "said.fill", step: (ctx) => this.#saidFillStep(ctx) });
    if (this.#pendingSlackFill) out.push({ name: "slack.fill", step: (ctx) => this.#slackFillStep(ctx) });
    if (this.#pendingSlackWho) out.push({ name: "slack.who", step: (ctx) => this.#slackWhoStep(ctx) });
    if (this.#pendingSlackIdentity) out.push({ name: "slack.identity", step: (ctx) => this.#slackIdentityStep(ctx) });
    if (this.#pendingSlackBotBackfill) out.push({ name: "slack.bot", step: (ctx) => this.#slackBotStep(ctx) });
    if (this.chatFindVerified && chatFindFillAt(this.sql) !== null) out.push({ name: "chat.find", step: (ctx) => this.#chatFindStep(ctx) });
    this.#pendingChat = [];
    this.#pendingLogNumbers = [];
    this.#pendingSaidFill = false;
    this.#pendingSlackBotBackfill = false;
    this.#pendingSlackFill = false;
    this.#pendingSlackWho = false;
    this.#pendingSlackIdentity = false;
    return out;
  }

  /// Settle up to `CHAT_FIND_INLINE` dirty `chat_find` rows inline in the burst's transaction; returns whether rows
  /// are still left to derive via `chat.find` maintenance.
  chatFindSettle(key: string, maker: ChatFindMaker): boolean {
    if (!this.chatFindVerified || this.readOnly || this.#closed) return false;
    return this.chatFind.settle(this.sql, key, false, maker, (fn) => this.#write(fn));
  }

  /// Register task for `chat.find`: marks existing `chat` rows first (`chatFindFillPart`), then derives marked or
  /// foreign-keyed rows under `key()` in bounded steps (`chatFind.makePart`), calling `onSettled` once all are made
  /// if a search was answered while rows were left.
  chatFindTask(key: () => string, maker: ChatFindMaker, onSettled?: () => void): Task {
    return {
      name: "chat.find",
      step: (ctx) => {
        if (!this.chatFindVerified || this.readOnly || this.#closed) return { more: false };
        const at = chatFindFillAt(this.sql);
        if (at !== null) {
          const w = ctx.within(() => chatFindFillPart(this.sql, at, ctx.n));
          if (!("done" in w)) return w;
          return { more: true };
        }
        let made: ChatFindMade[] = [];
        let gone: [string, string][] = [];
        const w = ctx.within(() => {
          made = [];
          gone = [];
          const res = this.chatFind.makePart(this.sql, key(), ctx.n, maker);
          made = res.made;
          gone = res.gone;
          return res.more;
        });
        if (!("done" in w)) return w;
        this.chatFind.noted(made, gone);
        if (!w.done && this.chatFind.owed) {
          this.chatFind.owed = false;
          onSettled?.();
        }
        return { more: w.done };
      },
    };
  }

  /// One step of `chat.find`: `n` records already there marked (chat-find.ts `chatFindFillPart`). Replaced by
  /// `chatFindTask` once the views register the row maker.
  #chatFindStep(ctx: StepCtx): Stepped {
    const at = chatFindFillAt(this.sql);
    if (at === null) return { more: false };
    const w = ctx.within(() => chatFindFillPart(this.sql, at, ctx.n));
    if (!("done" in w)) return w;
    return { more: w.done };
  }

  /// A step under `budget` (none: as before budgets), in a transaction of its own (`Sql.step`; where the host has no
  /// budgets, one begun and committed here), and one statement alone outside any (`alone`: `VACUUM`, a checkpoint).
  /// Out of its budget, what was read of what it wrote is read again (`#steppedBack`).
  maintCtx(n: number, budget: SqlBudget | null): StepCtx {
    const sql = this.sql;
    const back = <T>(w: SqlWithin<T>): SqlWithin<T> => {
      if ("preempted" in w) this.#steppedBack();
      return w;
    };
    // (a host whose SQL runs no budget (a WASM build without its exports) says so of each: the step runs as it would
    // with none, never let go of for it, and that told once an open, `onNoBudgets`)
    const budgeted = <T>(w: SqlWithin<T>): SqlWithin<T> | null => {
      if (!("refused" in w) || w.refused !== "no_budgets") return back(w);
      if (!this.#noBudgets) {
        this.#noBudgets = true;
        this.onNoBudgets();
      }
      return null;
    };
    return {
      n,
      within: <T>(fn: () => T): SqlWithin<T> => {
        if (budget !== null && sql.step !== undefined && !this.#noBudgets) {
          let w: SqlWithin<T>;
          try {
            w = sql.step(budget, fn);
          } catch (e) {
            // (rolled back by the host before it throws: what was read of what it wrote is read again, as below)
            this.#steppedBack();
            throw e;
          }
          const said = budgeted(w);
          if (said !== null) return said;
        }
        sql.exec("BEGIN IMMEDIATE");
        try {
          const v = fn();
          sql.exec("COMMIT");
          return { done: v };
        } catch (e) {
          try {
            sql.exec("ROLLBACK");
          } catch {
            // Rolled back already.
          }
          this.#steppedBack();
          throw e;
        }
      },
      alone: (q: string): SqlWithin<number> => {
        if (budget !== null && sql.runWithin !== undefined && !this.#noBudgets) {
          const said = budgeted(sql.runWithin(budget, q));
          if (said !== null) return said;
        }
        sql.exec(q);
        return { done: 0 };
      },
    };
  }

  /// The host's SQL ran no budget a step asked for (`maintCtx`): told once an open (data.ts: `host.report`).
  onNoBudgets: () => void = () => {};
  #noBudgets = false;

  /// A step rolled back: what was read of what it wrote is read again.
  #steppedBack(): void {
    this.#slack.onRollback();
    this.#logs.invalidateUsed();
    this.#keptCache.invalidate();
    this.#keptCache.onRollback();
  }

  /// The burst under way committed now, so that a task's step begins with no transaction of another's open (`soon`):
  /// `clean` where none was, `committed`, or `rolledBack` where its commit failed (what it wrote let go of, its
  /// stations' cursors held: `#commitNow`), even where the device's own writes were written again after.
  settle(): "clean" | "committed" | "rolledBack" {
    if (this.#closed || !this.#inTx) return "clean";
    this.#commitTimed();
    return this.#lastCommit;
  }

  /// One index made (`whole`): its reads go by it from now on (`asBuilt`).
  #indexStep(ctx: StepCtx, name: string, make: () => unknown): Stepped {
    const w = ctx.within(make);
    if (!("done" in w)) return w;
    this.#unbuilt.delete(name);
    if (name === "entry_person") this.#logs.markEntryPersonReady();
    if (name === THREAD_UNREAD_NAME) this.#sessions.firstFound();
    return { more: false };
  }

  /// One page of `chat.derive` (`schema.ts` `deriveChatStep`): derives SQL and core columns together, telling views
  /// once done.
  #deriveStep(ctx: StepCtx): Stepped {
    const derive = this.#derive;
    const w = ctx.within(() =>
      deriveChatStep(this.sql, (agents) => ({ state: derive.state({ agents }), watched: derive.watched({ agents }), waiting: derive.waiting?.({ agents }) ?? false }), ctx.n),
    );
    if (!("done" in w)) return w;
    if (!w.done) {
      this.onCommit({ topics: new Map([["*", { topic: "*" }]]), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] });
    }
    return { more: w.done };
  }

  #countsStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => rebuildChatCounts(this.sql));
    if (!("done" in w)) return w;
    this.#chats.chatCountsReady = true;
    return { more: false };
  }

  /// One page of `chat.remake` (`schema.ts` `remakeChatTagsStep`): reconciles `chat_agent` and `chat_tag` a page at a
  /// time without clearing them first; every read of them read again once finished.
  #remakeStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => remakeChatTagsStep(this.sql, ctx.n));
    if (!("done" in w)) return w;
    if (!w.done) {
      this.onCommit({ topics: new Map([["*", { topic: "*" }]]), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] });
    }
    return { more: w.done };
  }

  /// One page of `said.fill` (`schema.ts` `saidFillStep`): backfills `said` from `entry` by composite key
  /// `(station, thread, n)`, telling search views once done.
  #saidFillStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => saidFillStep(this.sql, ctx.n));
    if (!("done" in w)) return w;
    if (!w.done) {
      this.onCommit({ topics: new Map([["*", { topic: "*" }]]), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] });
    }
    return { more: w.done };
  }

  /// One page of `slack.fill` (slack-said.ts `fillSaidStep`).
  #slackFillStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => this.#slack.fillSaidStep(ctx.n));
    if (!("done" in w)) return w;
    if (w.done.changed.length > 0) {
      this.#logs.invalidateUsed();
      this.#keptCache.invalidate();
      const changes: Changes = { topics: new Map(), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] };
      for (const [station, session] of w.done.changed) changes.logs.set(K("slack", station, session), ["slack", station, session]);
      this.onCommit(changes);
    }
    return { more: w.done.more };
  }

  /// One page of `slack.who` (slack-said.ts `fillWhoStep`).
  #slackWhoStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => this.#slack.fillWhoStep(ctx.n));
    if (!("done" in w)) return w;
    if (!w.done) {
      this.onCommit({ topics: new Map([["*", { topic: "*" }]]), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] });
    }
    return { more: w.done };
  }

  /// One page of `slack.identity` (schema.ts `slackIdentityFillStep`).
  #slackIdentityStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => slackIdentityFillStep(this.sql, ctx.n));
    if (!("done" in w)) return w;
    if (!w.done) {
      this.onCommit({ topics: new Map([["*", { topic: "*" }]]), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] });
    }
    return { more: w.done };
  }

  /// One session of the `slack_said` `bot` backfill (slack-said.ts `backfillBotStep`).
  #slackBotStep(ctx: StepCtx): Stepped {
    const w = ctx.within(() => this.#slack.backfillBotStep());
    if (!("done" in w)) return w;
    const res = w.done;
    if (res.changed !== null) {
      const [station, session] = res.changed;
      this.#logs.invalidateUsed();
      this.#keptCache.invalidate();
      const changes: Changes = { topics: new Map(), chats: new Map(), readChats: new Map(), logs: new Map(), firstChats: new Set(), freed: [], came: [] };
      changes.logs.set(K("slack", station, session), ["slack", station, session]);
      this.onCommit(changes);
    }
    return { more: res.status === "more" };
  }

  // The old table is the sole source of counts until this transaction. A completed count stays
  // exact across the switch. A partial one loses its cursor and starts over under log.bytes.
  // Where the counts' tables could not be made (openLogBytes), only the table moves.
  #switchMd(empty: boolean): void {
    const sql = this.sql;
    const counts = sql.all(MD_LAYOUT.MD_COUNTS)[0]?.[0] === 2;
    const counted = counts && !empty && sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = 'md_kept' AND station = ''").length > 0;
    dropLogCountCursor(sql, "md_kept");
    sql.exec(empty ? "DROP TABLE md_kept; " + MD_LAYOUT.MD_TABLE : MD_LAYOUT.MD_SWITCH);
    if (!counts) return;
    if (counted) {
      for (const [, stmt] of mdKeptTriggers()) sql.exec(stmt);
    } else {
      ensureMdKeptBytes(sql, new Map());
      this.#keptCache.forgetMdCount();
    }
  }

  /// The logs not counted yet counted, `n` rows of one station's a step (kept-cache.ts `countLogsStep`).
  logBytesTask(): Task | null {
    if (this.readOnly || this.#closed || !this.#keptCache.logsToCount()) return null;
    return {
      name: "log.bytes",
      step: (ctx) => {
        const w = ctx.within(() => this.#keptCache.countLogsStep(ctx.n));
        if (!("done" in w)) return w;
        return { more: w.done };
      },
    };
  }

  /// The logs' counts made again once where they may have been kept short (kept-cache.ts `recountLogs`): one step,
  /// `log.bytes:again`, before `log.bytes` counts them (data.ts `#recount`).
  logRecountTask(): Task | null {
    if (this.readOnly || this.#closed || !this.#keptCache.logsToRecount()) return null;
    return {
      name: "log.bytes:again",
      step: (ctx) => {
        const w = ctx.within(() => this.#keptCache.recountLogs());
        if (!("done" in w)) return w;
        return { more: false };
      },
    };
  }

  /// Lightweight existence check for `station(kind = 'usage')` rows without reading any `json` bytes.
  stationsWithUsage(addresses: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (addresses.length === 0) return out;
    const rows = this.sql.all(
      "SELECT address FROM station WHERE kind = 'usage' AND address IN (SELECT value FROM json_each(?))",
      [JSON.stringify(addresses)],
    );
    for (const r of rows) out.add(String(r[0]));
    return out;
  }

  /// Background backfill of missing `usage_rollup` / `usage_rollup_30` rows on upgraded or timezone-changed DBs, 1 station
  /// per step.
  usageRollupTask(
    onStationDone?: (address: string, fallback: boolean) => void,
    validate?: (built: J) => boolean,
  ): Task | null {
    if (this.readOnly || this.#closed) return null;
    let after = "";
    let lastKey = "";
    return {
      name: "usage.rollup",
      step: () => {
        const curKey = `${this.kept.makerKeyOf(KEPT.usageRollup) ?? ""}\u0001${this.kept.makerKeyOf(KEPT.usageRollup30) ?? ""}`;
        if (curKey !== lastKey) {
          lastKey = curKey;
          after = "";
        }
        // (a station's 7- and 30-day rollups made of its 60 days read once)
        const res = this.kept.backfillSome([KEPT.usageRollup, KEPT.usageRollup30], ([addr]) => this.stationDoc(addr, "usage"), after, validate);
        after = res.nextAfter;
        if (res.addr !== undefined) onStationDone?.(res.addr, res.fallback === true);
        return { more: res.more };
      },
    };
  }

  /// The jobs over past what is kept let go of, `n` a step from the `rowid` the last reached (jobs.ts `pruneClosed`),
  /// those `spared` kept; counted again from its first step on (`closedJobsWritten`).
  pruneTask(spared: (station: string, id: string) => boolean): Task | null {
    if (this.readOnly || this.#closed) return null;
    let after = 0;
    let begun = false;
    return {
      name: "jobs.prune",
      step: (ctx) => {
        // (counted again from its first step on, as it begins)
        if (!begun) {
          begun = true;
          this.#jobs.closedWritten = 0;
        }
        const found = this.#jobs.closedPast(after, ctx.n);
        if (found === null) return { more: false };
        const w = ctx.within(() => this.#jobs.pruneClosed(found, spared));
        if (!("done" in w)) return w;
        after = w.done;
        return { more: true };
      },
    };
  }

  /// The database rewritten once to keep its free pages at its end (`auto_vacuum` INCREMENTAL, `VACUUM`: `whole`), where
  /// it was made before that (schema.ts `roomRewritten`).
  vacuumTask(): Task | null {
    if (this.readOnly || this.#closed || roomRewritten(this.sql)) return null;
    return {
      name: "room.vacuum",
      step: (ctx) => {
        // (too little free to be worth rewriting the file: looked at again at the next open, after what that lets go of)
        if (!vacuumWorth(this.sql)) return { more: false };
        this.sql.exec("PRAGMA auto_vacuum = INCREMENTAL");
        const w = ctx.alone("VACUUM");
        if (!("done" in w)) return w;
        // (a checkpoint answers a row: read, as `giveBackRoom` reads it; one that cannot be made is made at the next)
        try {
          this.sql.all("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // The log is truncated at the next checkpoint.
        }
        this.#logs.invalidateUsed();
        this.#keptCache.invalidate();
        return { more: false };
      },
    };
  }

  /// The database rewritten (`room.vacuum`, `whole`) after chats were let go of, where most of it is free (schema.ts
  /// `vacuumAgainWorth`): again where it keeps its free pages at its end (`cache.clear`, `cache.clearAll`), a first time
  /// too where every chat was let go of (`first`: `cache.clearAll`, its free pages kept at its end from then on). A few
  /// MB written where cutting the free pages off a part at a time (`room.trim`) moves each page in use. Interrupted
  /// once, it is let go of (refused): `room.trim`, which waits on it, gives the room back instead.
  roomAgainTask(web: boolean, first = false): Task | null {
    if (this.readOnly || this.#closed || !vacuumAgainWorth(this.sql, web, first)) return null;
    return {
      name: "room.vacuum",
      step: (ctx) => {
        if (!vacuumAgainWorth(this.sql, web, first)) return { more: false };
        if (!roomRewritten(this.sql)) this.sql.exec("PRAGMA auto_vacuum = INCREMENTAL");
        const w = ctx.alone("VACUUM");
        if ("preempted" in w) return { refused: "preempted" };
        if (!("done" in w)) return w;
        try {
          this.sql.all("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // The log is truncated at the next checkpoint.
        }
        this.#logs.invalidateUsed();
        this.#keptCache.invalidate();
        return { more: false };
      },
    };
  }

  /// The free pages at the file's end cut off, `n` a step, the log truncated once none is left, where at least
  /// `minFree` are free (schema.ts `trimRoomStep`).
  trimTask(minFree: number): Task | null {
    if (this.readOnly || this.#closed || this.freelistPages() < Math.max(1, minFree)) return null;
    return {
      name: "room.trim",
      step: (ctx) => {
        const s = trimRoomStep(this.sql, ctx.n, ctx);
        this.#logs.invalidateUsed();
        this.#keptCache.invalidate();
        return s;
      },
    };
  }

  /// The burst under way committed now, not as its writer next runs: what a core closing wrote (Data.closing).
  commitNow(): void {
    if (this.#inTx && !this.#closed) this.#commitTimed();
  }

  close(): void {
    if (this.#closed) return;
    if (this.#inTx) this.#commitTimed();
    this.#closed = true;
    if (this.#recovery) this.#runner.interrupt(this.#recovery);
    this.#runner.interrupt(this.#writer as Fiber.Fiber<unknown, unknown>);
    this.#docs.clearPreloaded();
    this.sql.close();
  }

  // ── documents: one JSON value by key ──

  accountDoc(name: string): J { return this.#docs.accountDoc(name); }
  /// True when the document was accepted by SQLite. The burst can still roll back.
  putAccountDoc(name: string, value: J, confirmed: number | null, topic: Topic | null): boolean { return this.#docs.putAccountDoc(name, value, confirmed, topic); }
  dropAccountDoc(name: string, topic: Topic | null): void { this.#docs.dropAccountDoc(name, topic); }
  dropAdminDocs(): void {
    if (this.readOnly || this.#closed) return;
    try {
      for (const [name] of this.sql.all("SELECT name FROM account_doc WHERE name GLOB 'admin/*'")) {
        this.dropAccountDoc(String(name), null);
      }
    } catch (e) {
      if (!(e instanceof SqlError)) throw e;
    }
  }
  workspace(id: string): J { return this.#docs.workspace(id); }
  workspaceMemberships(id: string): J { return this.#docs.workspaceMemberships(id); }
  putWorkspace(id: string, value: J, confirmed: number | null): void { this.#docs.putWorkspace(id, value, confirmed); }
  dropWorkspace(id: string): void {
    this.#docs.dropWorkspace(id);
    this.dropWorkspaceProfilePace(id);
  }
  workspaceIds(): string[] { return this.#docs.workspaceIds(); }
  stationDoc(station: string, kind: string): J { return this.#docs.stationDoc(station, kind); }
  preloadWorkspaceStationDocs(workspace: string, kind: string, addresses: readonly string[]): void { this.#docs.preloadWorkspaceStationDocs(workspace, kind, addresses); }
  nearestWindowDocs(addresses: readonly string[], prefix: string, from: number, to: number, stepMs: number): Map<string, J> { return this.#docs.nearestWindowDocs(addresses, prefix, from, to, stepMs); }
  stationConfirmed(station: string, kind: string): number | null { return this.#docs.stationConfirmed(station, kind); }
  allStationsWithUsage(): string[] {
    const rows = this.sql.all("SELECT address FROM station WHERE kind = 'usage'", []);
    const out: string[] = [];
    for (let i = 0; i < rows.length; i++) out.push(String(rows[i]![0]));
    return out;
  }
  stationUsageMeta(station: string): UsageDocMeta | null { return this.#docs.stationUsageMeta(station); }
  usageConfirmedWhole(station: string, heldFrom: number | null): { confirmed: number | null; wholeAt: number | null; tz: number | null } { return this.#docs.usageConfirmedWhole(station, heldFrom); }
  usageDocRev(station: string): number { return this.#docs.usageDocRev(station); }
  touchStationConfirmed(station: string, kind: "overview" | "usage", confirmed: number, tag?: SyncTagRecord | null): void { this.#docs.touchStationConfirmed(station, kind, confirmed, tag); }
  touchStationConfirmedIfTagMatches(station: string, kind: "overview" | "usage", confirmed: number, sentEtag: string, sentScope: string) {
    return this.#docs.touchStationConfirmedIfTagMatches(station, kind, confirmed, sentEtag, sentScope, this.readOnly);
  }
  putStationDoc(station: string, kind: string, value: J, confirmed: number | null, topic: Topic | null, cache = true, tag?: SyncTagRecord | null, reuseFrozen = false): void { this.#docs.putStationDoc(station, kind, value, confirmed, topic, cache, tag, reuseFrozen); }
  syncTag(station: string, kind: string): SyncTagRecord | null { return this.#docs.syncTag(station, kind); }
  clearSyncTag(station: string, kind: string): void { this.#docs.clearSyncTag(station, kind); }
  dropStationDoc(station: string, kind: string, topic: Topic | null): void { this.#docs.dropStationDoc(station, kind, topic); }
  overviewPart(station: string): J { return this.#docs.overviewPart(station); }
  overviewRow(station: string): J { return this.#docs.overviewRow(station); }
  overviewChat(station: string): J { return this.#docs.overviewChat(station); }
  overviewFormerly(station: string): J { return this.#docs.overviewFormerly(station); }
  overviewSoftware(station: string): J { return this.#docs.overviewSoftware(station); }
  overviewProfiled(station: string): J { return this.#docs.overviewProfiled(station); }
  overviewConnects(station: string): J { return this.#docs.overviewConnects(station); }
  overviewSettings(station: string): J { return this.#docs.overviewSettings(station); }
  overviewOrigin(station: string): J { return this.#docs.overviewOrigin(station); }
  overviewAlerts(station: string): J { return this.#docs.overviewAlerts(station); }
  overviewProfile(station: string, id: string): J { return this.#docs.overviewProfile(station, id); }
  overviewHeld(station: string): boolean { return this.#docs.overviewHeld(station); }
  overviewModelFields(station: string): J { return this.#docs.overviewModelFields(station); }
  boundStationDocs(station: string, prefix: string, most: number): void { this.#docs.boundStationDocs(station, prefix, most); }
  dropWorkspaceStationDocs(workspace: string | null, prefix: string): void { this.#docs.dropWorkspaceStationDocs(workspace, prefix); }

  #hasProfilePaceTable(): boolean {
    if (!this.#profilePaceTableChecked) {
      this.#profilePaceTableChecked = true;
      this.#profilePaceTableExists = this.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_pace'").length > 0;
    }
    return this.#profilePaceTableExists;
  }

  profilePace(station: string): ProfilePaceRecord | undefined {
    if (!this.#hasProfilePaceTable()) return undefined;
    const rows = this.sql.all(
      "SELECT etag, rev, from_hour, max_hour, max_quarter, body, updated_at FROM profile_pace WHERE address = ?",
      [station],
    );
    if (rows.length === 0) return undefined;
    const r = rows[0]!;
    return {
      etag: String(r[0] ?? ""),
      rev: String(r[1] ?? ""),
      fromHour: Number(r[2] ?? 0),
      maxHour: Number(r[3] ?? 0),
      maxQuarter: Number(r[4] ?? 0),
      body: String(r[5] ?? ""),
      updatedAt: Number(r[6] ?? 0),
    };
  }

  putProfilePace(station: string, rec: ProfilePaceRecord, dropLegacy = false): void {
    this.#write(() => {
      if (!this.#profilePaceEnsured) {
        ensureProfilePace(this.sql);
        this.#profilePaceEnsured = true;
        this.#profilePaceTableChecked = true;
        this.#profilePaceTableExists = true;
      }
      this.sql.run(
        "INSERT OR REPLACE INTO profile_pace (address, etag, rev, from_hour, max_hour, max_quarter, body, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [station, rec.etag, rec.rev, rec.fromHour, rec.maxHour, rec.maxQuarter, rec.body, rec.updatedAt],
      );
      if (dropLegacy) {
        // Clean up legacy hot-table row once migrated into dedicated `profile_pace`.
        this.sql.run("DELETE FROM station WHERE address = ? AND kind = 'memory\nprofilePace'", [station]);
        this.#cache.delete(K("st", station, "memory\nprofilePace"));
      }
    });
  }

  dropProfilePace(station: string): void {
    if (!this.#hasProfilePaceTable()) return;
    this.#write(() => {
      this.sql.run("DELETE FROM profile_pace WHERE address = ?", [station]);
    });
  }

  dropWorkspaceProfilePace(workspace: string | null): void {
    if (!this.#hasProfilePaceTable()) return;
    this.#write(() => {
      if (workspace === null) {
        this.sql.run("DELETE FROM profile_pace");
      } else {
        this.sql.run("DELETE FROM profile_pace WHERE address >= ? AND address < ?", [`${workspace}/`, `${workspace}0`]);
      }
    });
  }
  slackApp(station: string, connect: string): J { return this.#docs.slackApp(station, connect); }
  putSlackApp(station: string, connect: string, value: J, confirmed: number | null): void { this.#docs.putSlackApp(station, connect, value, confirmed); }
  draft(station: string, chat: string): J { return this.#docs.draft(station, chat); }
  putDraft(station: string, chat: string, value: J | undefined): void { this.#docs.putDraft(station, chat, value); }
  workspacePref(workspace: string, key: string): J { return this.#docs.workspacePref(workspace, key); }
  putWorkspacePref(workspace: string, key: string, value: J | undefined, topic: Topic | null = null): void { this.#docs.putWorkspacePref(workspace, key, value, topic); }
  /// Where the device is in a station's events, kept as a workspace's value: its commit may wait up to `ms` (`soon`),
  /// until a lost event for this station has been requested again from the previous cursor.
  putCursor(ms: number, station: string, workspace: string, key: string, value: J, topic: Topic | null = null): void {
    if (this.#lost.has(null) || this.#lost.has(station)) return;
    this.fromStation(station, () => this.soon(ms, () => this.#docs.putWorkspacePref(workspace, key, value, topic)));
  }
  locals(table: "outbox" | "pending" | "first" | "changing"): [string, string, J][] { return this.#docs.locals(table); }
  putLocal(table: "outbox" | "pending" | "first" | "changing", station: string, key: string, value: J | undefined): void { this.#docs.putLocal(table, station, key, value); }

  // ── lists ──

  /// Whether a station's list has been read (else it is not known: undefined, not empty).
  listed(station: string, list: ListKind, withPart = false): boolean {
    return this.#hasList(station, list, withPart);
  }

  #hasList(station: string, list: ListKind | "attachmentRevisions", withPart = false): boolean {
    const key = K("listed", station, list);
    if (this.#cache.has(key)) return this.#cache.get(key) === true;
    const joined = withPart && list === "chats" ? this.#docs.chatListWithPart(station) : undefined;
    const known = joined ?? this.sql.all("SELECT 1 FROM list WHERE station = ? AND list = ?", [station, list]).length > 0;
    this.#cache.set(key, known);
    return known;
  }

  /// A core that kept a cursor before it knew about attachment revisions could already
  /// have acknowledged a correction. Only a station with cached messages needs a check.
  needsAttachmentCheck(station: string): boolean {
    return this.listed(station, "threads") && !this.#hasList(station, "attachmentRevisions") &&
      (this.sql.all("SELECT 1 FROM entry WHERE station = ? LIMIT 1", [station]).length > 0 ||
       this.sql.all("SELECT 1 FROM letter WHERE station = ? LIMIT 1", [station]).length > 0);
  }

  /// Keep this with the list's pending revisions, without announcing a new list to views.
  checkedAttachments(station: string): void {
    if (this.#lost.has(null) || this.#lost.has(station) || this.#hasList(station, "attachmentRevisions")) return;
    this.#write(() => {
      this.#run("INSERT INTO list (station, list) VALUES (?, 'attachmentRevisions')", [station]);
      this.#cache.set(K("listed", station, "attachmentRevisions"), true);
    });
  }

  /// How often a station's sidebar rows changed (what a change made here waits on: views/local.ts).
  rowsRev(station: string): number {
    const key = K("rowsRev", station);
    if (this.#cache.has(key)) return this.#cache.get(key) as number;
    const v = this.sql.all("SELECT rev FROM list WHERE station = ? AND list = 'chats'", [station])[0]?.[0];
    const rev = typeof v === "number" ? v : 0;
    this.#cache.set(key, rev);
    return rev;
  }

  #markListed(station: string, list: ListKind, confirmed: number | null, changed: boolean): void {
    const known = this.listed(station, list);
    this.#run("INSERT INTO list (station, list, confirmed, rev) VALUES (?, ?, ?, ?) ON CONFLICT (station, list) DO UPDATE SET confirmed = coalesce(excluded.confirmed, confirmed), rev = rev + ?", [station, list, confirmed, changed ? 1 : 0, changed ? 1 : 0]);
    this.#cache.set(K("listed", station, list), true);
    if (list === "chats" && changed) this.#cache.delete(K("rowsRev", station));
    if (!known) {
      this.#tell({ topic: TOPIC_OF[list], station });
      if (list === "chats") this.#changes.firstChats.add(station);
    }
  }

  #bumpRev(station: string, list: ListKind): void {
    this.#run("INSERT INTO list (station, list, confirmed, rev) VALUES (?, ?, NULL, 1) ON CONFLICT (station, list) DO UPDATE SET rev = rev + 1", [station, list]);
    if (list === "chats") this.#cache.delete(K("rowsRev", station));
  }

  /// A list as a topic shows it: its rows in order, undefined while it was never read. Loaded the first time.
  list(station: string, kind: ListKind): J[] | undefined {
    if (!this.listed(station, kind)) return undefined;
    return this.#collection(station, kind).array();
  }

  /// Lets go of a list nobody reads (its topic went).
  release(station: string, kind: ListKind): void {
    this.#lists.delete(K(kind, station));
  }

  /// Whether a list is loaded (a view reads it at once).
  loaded(station: string, kind: ListKind): boolean {
    return this.#lists.has(K(kind, station));
  }

  #collection(station: string, kind: ListKind): Collection {
    const key = K(kind, station);
    let c = this.#lists.get(key);
    if (c) return c;
    c = new Collection(kind === "threads");
    switch (kind) {
      case "chats":
      case "archived": {
        // (each kept row as it is kept: account.ts #byKey)
        const a = kind === "archived" ? 1 : 0;
        const found = this.sql.all("SELECT station, id, ord FROM chat WHERE station = ? AND archived = ?", [station, a]);
        const made = this.#chats.chatRowsFound(found, a, () => this.sql.all("SELECT station, id, json, unread FROM chat WHERE station = ? AND archived = ?", [station, a]));
        found.forEach((r, i) => {
          if (made[i] !== undefined) c.set(String(r[1]), made[i], [r[2] as number]);
        });
        break;
      }
      case "sessions": {
        const found = this.sql.all("SELECT key, ord FROM session WHERE station = ? AND listed = 1", [station]);
        const key = (r: SqlRow) => K("sum", station, String(r[0]));
        const made = this.#byKey(
          found.map((r) => [key(r), r[0]]),
          () => this.sql.all("SELECT key, summary FROM session WHERE station = ? AND listed = 1", [station]),
          (keys) => this.sql.all("SELECT s.key, s.summary FROM json_each(?) AS k CROSS JOIN session AS s WHERE s.station = ? AND s.key = k.value", [keys, station]),
          key,
          (r) => this.#cached(key(r), r[1]),
        );
        found.forEach((r, i) => c.set(String(r[0]), made[i], [r[1] as number]));
        break;
      }
      case "threads": {
        const found = this.sql.all("SELECT id, sort_at, created_at FROM thread WHERE station = ? AND listed = 1", [station]);
        const made = this.#sessions.threadsFound(station, found, () => this.sql.all("SELECT id, json, last, read, unread FROM thread WHERE station = ? AND listed = 1", [station]));
        found.forEach((r, i) => {
          if (made[i] !== undefined) c.set(String(r[0]), made[i], [r[1] as number, r[2] as number, r[0] as number]);
        });
        break;
      }
      case "jobs": {
        const found = this.sql.all("SELECT id, ord FROM job WHERE station = ? AND open = 1", [station]);
        const key = (r: SqlRow) => K("jobitem", station, String(r[0]));
        const made = this.#byKey(
          found.map((r) => [key(r), r[0]]),
          () => this.sql.all("SELECT id, json, chat FROM job WHERE station = ? AND open = 1", [station]),
          (keys) => this.sql.all("SELECT j.id, j.json, j.chat FROM json_each(?) AS k CROSS JOIN job AS j WHERE j.station = ? AND j.id = k.value", [keys, station]),
          key,
          (r) => this.#jobs.jobItem(station, String(r[0]), r[1], r[2]),
        );
        found.forEach((r, i) => {
          if (made[i] !== undefined) c.set(String(r[0]), made[i], [r[1] as number]);
        });
        break;
      }
    }
    this.#lists.set(key, c);
    return c;
  }

  /// The rows a query found by their keys alone (`found`: each one's key in the cache, and what `byKey` finds it again
  /// by), in its order, undefined where none was read: each one kept by its key as it is kept, read from the database
  /// only where none is. A list asked for again, a workspace's mark made again, read every row's JSON to take the one
  /// kept (5.6 ms in Hermes for a mark of 123 rows, every one kept, 2026-11-11). The JSON of those not kept is read by one
  /// more query: where they are most of what was found (more than half: a list read cold), `all`, the query again with
  /// its JSON, so that a cold read costs one query more of keys alone; otherwise `byKey`, given their keys as one JSON
  /// array (json_each: one statement whatever their number, never near SQLite's variable limit, and one statement kept
  /// prepared), each found by its primary key. Each row read: `keyOf` its key, `make` it into the row (which keeps it).
  #byKey(found: [string, unknown][], all: () => SqlRow[], byKey: (keys: string) => SqlRow[], keyOf: (r: SqlRow) => string, make: (r: SqlRow) => J): (J | undefined)[] {
    const out: (J | undefined)[] = found.map(([key]) => this.#cache.get(key) ?? undefined);
    let missing = 0;
    for (const v of out) if (v === undefined) missing++;
    if (missing === 0) return out;
    const whole = missing * 2 > found.length;
    const rows = whole ? all() : byKey(JSON.stringify(found.flatMap(([, at], i) => (out[i] === undefined ? [at] : []))));
    const read = new Map<string, SqlRow>();
    for (const r of rows) read.set(keyOf(r), r);
    for (let i = 0; i < found.length; i++) {
      if (out[i] !== undefined) {
        // (read again with the rest, for nothing)
        if (whole && read.has(found[i][0])) work.rowJson++;
        continue;
      }
      const r = read.get(found[i][0]);
      if (r !== undefined) out[i] = make(r);
    }
    return out;
  }

  #loadedList(station: string, kind: ListKind): Collection | undefined {
    return this.#lists.get(K(kind, station));
  }

  /// A row parsed once and kept by its key until written. `json` as read from the database (counted: work.rowJson, read
  /// for nothing where the row is kept), else as written here (`read` false).
  #cached(key: string, json: SqlValue, make?: (parsed: J) => J, read = true): J {
    if (read && typeof json === "string") work.rowJson++;
    const hit = this.#cache.get(key);
    if (hit !== undefined && hit !== null) return hit;
    const v = frozen(make ? make(parse(json)) : parse(json));
    this.#cache.set(key, v);
    return v;
  }

  // ── chats & moved chats ──

  setChats(station: string, archived: boolean, rows: J[], confirmed: number | null, places?: readonly number[]): void { this.#chats.setChats(station, archived, rows, confirmed, places); }
  mergeArchivedPage(station: string, pageRows: J[], opts: { seen: ReadonlySet<string>; prevOrd: number | null; upperBound: number | null; lowerBound: number | null; clearBefore: boolean; done: boolean; confirmed: number | null }): number | null { return this.#chats.mergeArchivedPage(station, pageRows, opts); }
  putChat(station: string, row: J, place?: number): void { this.#chats.putChat(station, row, place); }
  dropChat(station: string, id: string): void { this.#chats.dropChat(station, id); }
  sharedMeta(station: string): SharedMeta | null { return this.#chats.sharedMeta(station); }
  setSharedNoRouteBuild(station: string, build: string | null): void { this.#chats.setSharedNoRouteBuild(station, build); }
  sharedDigests(station: string): Map<string, string> { return this.#chats.sharedDigests(station); }
  sharedSidecar(station: string, id: string): SharedSidecar | null { return this.#chats.sharedSidecar(station, id); }
  sharedSidecars(station: string): Map<string, SharedSidecar> { return this.#chats.sharedSidecars(station); }
  clearSharedBaseline(station: string): void { this.#chats.clearSharedBaseline(station); }
  sharedMarksSnapshot(station: string) { return this.#chats.sharedMarksSnapshot(station); }
  setSharedChats(station: string, rows: J[], confirmed: number | null, places: readonly number[], sidecars: ReadonlyMap<string, SharedSidecar>, marks: SharedMarksSnapshot, meta: SharedMeta, tags?: SharedSyncTags): void { this.#chats.setSharedChats(station, rows, confirmed, places, sidecars, marks, meta, tags); }
  putSharedChat(station: string, row: J, place: number, sidecar: SharedSidecar | null): void { this.#chats.putSharedChat(station, row, place, sidecar); }
  putSharedBatch(station: string, updates: readonly { row: J; place: number; sidecar: SharedSidecar | null }[], drops: readonly string[], markUpdates: readonly { kind: SharedMarkKind; k: string; v: string | null }[], scopedMarks: { scope: { sessions: readonly string[]; threads: readonly number[] }; marks: SharedMarksSnapshot } | null): void { this.#chats.putSharedBatch(station, updates, drops, markUpdates, scopedMarks); }
  applySharedChanged(station: string, changed: readonly { row: J; place: number; sidecar: SharedSidecar }[], gone: readonly string[], reprojectAll: boolean, reproject: (row: J, sidecar: SharedSidecar) => { row: J; place: number }, newMarks: SharedMarksSnapshot, confirmed: number | null, meta: SharedMeta, extraReproject?: { ids?: Iterable<string>; threads?: Iterable<number> }, tags?: SharedSyncTags): void { this.#chats.applySharedChanged(station, changed, gone, reprojectAll, reproject, newMarks, confirmed, meta, extraReproject, tags); }
  moved(station: string, session: string): MovedTo | undefined { return this.#chats.moved(station, session); }
  movedThread(station: string, thread: number): string | undefined { return this.#chats.movedThread(station, thread); }
  movedFrom(station: string): string[] { return this.#chats.movedFrom(station); }
  putMoved(station: string, session: string, to: MovedTo | null): boolean { return this.#chats.putMoved(station, session, to); }
  dropChatsOf(station: string, session: string): void { this.#chats.dropChatsOf(station, session); }
  chatFound<P>(read: ChatRead<P>, p: P, wants: (cols: SqlRow) => boolean = () => true): ChatFound[] { return this.#chats.chatFound(read, p, wants); }
  chatRecords(found: ChatFound[]): void { this.#chats.chatRecords(found); }
  countStations<P extends { station: string }>(read: ChatRead<P>, p: P, stations: string[]): Map<string, SqlRow[]> {
    if (this.#chats.chatCountsReady && read.counted && stations.length > 1) return this.#chats.countStations(read, p, stations);
    return new Map(stations.map((station) => [station, this.chatCounted(read, { ...p, station })]));
  }

  chatCounted<P>(read: ChatRead<P>, p: P, params?: readonly SqlValue[]): SqlRow[] { return this.#chats.chatCounted(read, p, params); }
  heldChat(station: string, id: string): J { return this.#chats.heldChat(station, id); }
  chat(station: string, id: string): J { return this.#chats.chat(station, id); }
  chatCached(station: string, id: string): J { return this.#chats.chatCached(station, id); }
  chatFromJson(station: string, id: string, json: string, unread: boolean): J { return this.#chats.chatFromJson(station, id, json, unread); }
  chatOfThread(station: string, thread: number): J { return this.#chats.chatOfThread(station, thread); }
  chatsOfOriginThread(station: string, thread: number): J[] { return this.#chats.chatsOfOriginThread(station, thread); }
  chatsOf(station: string, of: { thread: number } | { session: string }): J[] { return this.#chats.chatsOf(station, of); }
  chatOfSession(station: string, session: string): J { return this.#chats.chatOfSession(station, session); }
  chatOfAgent(station: string, session: string): J { return this.#chats.chatOfAgent(station, session); }
  chatOfClientKey(station: string, key: string): J { return this.#chats.chatOfClientKey(station, key); }
  chatHead(stations: string[], limit: number, mine = false): [string, J][] { return this.#chats.chatHead(stations, limit, mine); }
  listHead(stations: string[], limit: number, mine: boolean, keys: Map<string, string>): HeadRow[] { return this.#chats.listHead(stations, limit, mine, keys); }
  chatCount(stations: string[]): number { return this.#chats.chatCount(stations); }
  marked(stations: string[]): [string, J][] { return this.#chats.marked(stations); }
  recentThreads(station: string, since: number, most: number): number[] { return this.#chats.recentThreads(station, since, most); }

  // ── sessions & threads ──

  summary(station: string, key: string): J { return this.#sessions.summary(station, key); }
  listedSummary(station: string, key: string): J { return this.#sessions.listedSummary(station, key); }
  setSessions(station: string, list: J[], confirmed: number | null, changed?: ReadonlySet<string>): void { this.#sessions.setSessions(station, list, confirmed, changed); }
  putSummary(station: string, summary: J): boolean { return this.#sessions.putSummary(station, summary); }
  dropSession(station: string, key: string): void { this.#sessions.dropSession(station, key); }
  detail(station: string, key: string): J { return this.#sessions.detail(station, key); }
  hasDetail(station: string, key: string): boolean { return this.#sessions.hasDetail(station, key); }
  setDetail(station: string, key: string, answer: J): void { this.#sessions.setDetail(station, key, answer); }
  patchDetail(station: string, key: string, change: (detail: J) => void): void { this.#sessions.patchDetail(station, key, change); }
  sessionKeys(station: string, first: number, older = false): string[] { return this.#sessions.sessionKeys(station, first, older); }
  sessionsToRead(station: string, keys?: readonly string[]): [string, boolean][] { return this.#sessions.sessionsToRead(station, keys); }
  thread(station: string, id: number): J { return this.#sessions.thread(station, id); }
  listedThread(station: string, id: number): J { return this.#sessions.listedThread(station, id); }
  listedThreadForSession(station: string, session: string): number | null { return this.#sessions.listedThreadForSession(station, session); }
  threadOf(station: string, session: string): number | null { return this.#sessions.threadOf(station, session); }
  threadIds(station: string, first: number, older = false): number[] { return this.#sessions.threadIds(station, first, older); }
  entriesFillBatch(station: string, ids: readonly number[]): { id: number; last: number; count: number; min: number; max: number }[] { return this.#sessions.entriesFillBatch(station, ids); }
  numbersBelow(station: string, id: number, top: number, most: number): number[] { return this.#sessions.numbersBelow(station, id, top, most); }
  priorityThreads(station: string, first: number): number[] { return this.#sessions.priorityThreads(station, first); }
  unreadPage(station: string, before: number, most: number): number[] { return this.#sessions.unreadPage(station, before, most); }
  threadPage(station: string, before: number | null, most: number): [number, number][] { return this.#sessions.threadPage(station, before, most); }
  sessionPage(station: string, after: string | null, most: number): [string, number][] { return this.#sessions.sessionPage(station, after, most); }
  threadsBehindBatch(station: string, ids: readonly number[]): number[] { return this.#sessions.threadsBehindBatch(station, ids); }
  threadsBehind(station: string, first: number): number[] { return this.#sessions.threadsBehind(station, first); }
  threadFirst(station: string, id: number, first: number): boolean { return this.#sessions.threadFirst(station, id, first); }
  threadLast(station: string, id: number): number { return this.#sessions.threadLast(station, id); }
  setThreads(station: string, list: J[], confirmed: number | null, changed?: ReadonlySet<string>): void { this.#sessions.setThreads(station, list, confirmed, changed); }
  putThread(station: string, view: J): void { this.#sessions.putThread(station, view); }
  dropThread(station: string, id: number): void { this.#sessions.dropThread(station, id); }
  raiseLast(station: string, id: number, n: number): void { this.#sessions.raiseLast(station, id, n); }
  setRead(station: string, id: number, n: number): boolean { return this.#sessions.setRead(station, id, n); }
  readPosition(station: string, id: number): number | null { return this.#sessions.readPosition(station, id); }
  threadSessions(station: string, thread: number): string[] { return this.#sessions.threadSessions(station, thread); }

  // ── jobs ──

  jobForMove(station: string, id: string): J { return this.#jobs.jobForMove(station, id); }
  job(station: string, id: string): J { return this.#jobs.job(station, id); }
  setJobs(station: string, list: J[], confirmed: number | null): void { this.#jobs.setJobs(station, list, confirmed); }
  putJob(station: string, job: J, open: boolean, keepClosed = true): boolean { return this.#jobs.putJob(station, job, open, keepClosed); }
  /// Jobs written over since the last let go of them began (`take`: counted from now on).
  closedJobsWritten(take = false): number {
    const n = this.#jobs.closedWritten;
    if (take) this.#jobs.closedWritten = 0;
    return n;
  }
  dropJob(station: string, id: string): boolean { return this.#jobs.dropJob(station, id); }
  closeSessionJobs(station: string, session: string): void { this.#jobs.closeSessionJobs(station, session); }

  // ── logs, search, eviction & slack_said ──

  findSaid(stations: string[], terms: string[], limit: number): { station: string; thread: number; seq: number; at: number | null; text: string }[] { return this.#logs.findSaid(stations, terms, limit); }
  saidFoundKept(stations: string[], terms: string[], limit: number): ReturnType<LogsStore["saidFoundKept"]> { return this.#logs.saidFoundKept(stations, terms, limit); }
  findSaidInThreads(targets: readonly { station: string; thread: number }[], terms: string[]): Map<string, { seq: number; at: number | null; text: string }> { return this.#logs.findSaidInThreads(targets, terms); }
  messageAt(station: string, thread: number, ts: string): number | null { return this.#logs.messageAt(station, thread, ts); }
  findInThread(station: string, thread: number, terms: string[]): { seq: number; text: string }[] { return this.#logs.findInThread(station, thread, terms); }
  used(): number { return this.#logs.used(this.readOnly); }
  evicted(kind: LogTable, station: string, id: string): boolean { return this.#logs.evicted(kind, station, id); }
  opened(kind: LogTable, station: string, id: string, at: number): boolean { return this.#logs.opened(kind, station, id, at); }
  openedHere(kind: LogTable, station: string, id: string): boolean { return this.#logs.openedHere(kind, station, id); }
  noteOpened(kind: LogTable, station: string, id: string, at: number): void { this.#logs.noteOpened(kind, station, id, at); }
  transcriptsByUse(limit: number): { station: string; id: string }[] { return this.#logs.transcriptsByUse(limit); }
  evict(station: string, session: string): void { this.#logs.evict(station, session); }
  /// A transcript let go of in a step of the register's own (`room.keep`), under its budget, never in the burst.
  evictStep(ctx: StepCtx, station: string, session: string): Stepped {
    const w = ctx.within(() => this.#logs.evictIn(station, session));
    if (!("done" in w)) return w;
    this.#logs.letGo(station, session, w.done);
    return { more: true };
  }
  logNumbers(table: LogTable, station: string, id: string): readonly number[] { return this.#logs.logNumbers(table, station, id); }
  logEnds(table: LogTable, station: string, id: string): { min: number; max: number } | null { return this.#logs.logEnds(table, station, id); }
  logNumbersBetween(table: LogTable, station: string, id: string, from: number, to: number, desc = false): number[] { return this.#logs.logNumbersBetween(table, station, id, from, to, desc); }
  logGrown(table: LogTable, station: string, id: string): number { return this.#logs.logGrown(table, station, id); }
  logUnbrokenLowStep(table: LogTable, station: string, id: string): { done: true; low: number } | { done: false } { return this.#logs.logUnbrokenLowStep(table, station, id); }
  logRange(table: LogTable, station: string, id: string, from: number, to: number): Map<number, J> { return this.#logs.logRange(table, station, id, from, to); }
  thingsSnapshot(station: string, thread: number, to: number): ReturnType<LogsStore["thingsSnapshot"]> { return this.#logs.thingsSnapshot(station, thread, to); }
  logThings(station: string, thread: number, to: number): Map<number, J> { return this.#logs.logThings(station, thread, to); }
  peopleEntries(station: string, thread: number, upTo: number): { held: Map<number, J>; edits: Map<number, number[]> } { return this.#logs.peopleEntries(station, thread, upTo); }
  peopleOutline(station: string, thread: number, upTo: number, low = 1): { seq: number; at: number | null; author: string }[] { return this.#logs.peopleOutline(station, thread, upTo, low); }
  peopleEntriesOf(station: string, thread: number, upTo: number, seqs: readonly number[]): { held: Map<number, J>; edits: Map<number, number[]> } { return this.#logs.peopleEntriesOf(station, thread, upTo, seqs); }
  logSpan(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null { return this.#logs.logSpan(table, station, id); }
  primeLogSpan(table: LogTable, station: string, id: string, span: { min: number; max: number; count: number } | null): void { this.#logs.primeLogSpan(table, station, id, span); }
  logSpanKept(table: LogTable, station: string, id: string): { min: number; max: number; count: number } | null | undefined { return this.#logs.logSpanKept(table, station, id); }
  entryPresent(station: string, id: string, from: number, to: number): boolean { return this.#logs.entryPresent(station, id, from, to); }
  logCount(table: LogTable, station: string, id: string, from: number, to: number): number { return this.#logs.logCount(table, station, id, from, to); }
  putLog(table: LogTable, station: string, id: string, items: [number, J][], cutAfter: number | null = null, keep = false, replaced?: (n: number) => void): void { this.#logs.putLog(table, station, id, items, cutAfter, keep, false, replaced); }
  rewriteOf(table: string, station: string, id: string): number { return this.#logs.rewriteOf(table, station, id); }
  reviseHeld(table: "entry" | "letter", station: string, id: string, items: [number, J][]): void {
    this.#logs.putLog(table, station, id, items, null, false, true);
  }
  /// As `putLog`, its commit waiting up to `ms` (`soon`).
  putLogSoon(ms: number, table: LogTable, station: string, id: string, items: [number, J][]): void { this.soon(ms, () => this.#logs.putLog(table, station, id, items, null)); }
  discardTranscriptFrom(ms: number, station: string, id: string, start: number): void {
    // An append needs no write. The primary key finds the first stale item without reading the transcript.
    if (this.sql.all("SELECT 1 FROM transcript WHERE station = ? AND session = ? AND i >= ? LIMIT 1", [station, id, start]).length === 0) return;
    this.soon(ms, () => this.#logs.putLog("transcript", station, id, [], start - 1));
  }
  forgetLog(table: LogTable, station: string, id: string): void { this.#logs.forgetLog(table, station, id); }
  slackSaid(station: string, session: string): Said[] { return this.#slack.slackSaid(station, session); }
  slackSaidRange(station: string, session: string, opts?: SlackSaidRange): readonly Said[] { return this.#slack.slackSaidRange(station, session, opts); }
  slackNames(station: string): [string, string][] { return this.#slack.slackNames(station); }

  // ── kept media, markdown cache & cache usage ──

  keptFile(station: string, session: string, name: string, kind: string, at: number): { type: string; bytes: string } | null { return this.#keptCache.keptFile(station, session, name, kind, at); }
  dropKeptFile(station: string, session: string, name: string, kind: string): void { this.#keptCache.dropKeptFile(station, session, name, kind); }
  hasKeptFile(station: string, session: string, name: string, kind: string): boolean { return this.#keptCache.hasKeptFile(station, session, name, kind); }
  keepFile(station: string, session: string, name: string, kind: string, type: string, bytes: string, at: number): void { this.#keptCache.keepFile(station, session, name, kind, type, bytes, at); }
  hasMd(station: string, key: string): boolean { return this.#keptCache.hasMd(station, key); }
  hasMdMany(station: string, keys: readonly string[]): Set<string> { return this.#keptCache.hasMdMany(station, keys); }
  oldMdOwners(reading: number, after: { station: string; of: string }): { station: string; of: string }[] { return this.#keptCache.oldMdOwners(reading, after); }
  oldMdKeys(station: string, of: string, reading: number): Set<string> { return this.#keptCache.oldMdKeys(station, of, reading); }
  mdSourcePage(station: string, of: string, before: number): { n: number; json: unknown }[] { return this.#keptCache.mdSourcePage(station, of, before); }
  keptMd(station: string, key: string): { used: number; json: string } | null { return this.#keptCache.keptMd(station, key); }
  keptMdMany(station: string, keys: readonly string[]): Map<string, { used: number; json: string }> { return this.#keptCache.keptMdMany(station, keys); }
  keepMd(station: string, of: string, key: string, json: string, at: number, replaces?: string): void { this.#keptCache.keepMd(station, of, key, json, at, replaces); }
  flushMd(station: string, puts: readonly MdPut[], touches: readonly { key: string; at: number }[], allowEvict = true): boolean { return this.#keptCache.flushMd(station, puts, touches, allowEvict); }
  mdEvicting(): boolean { return this.#keptCache.mdEvicting(); }
  transcriptsCounted(): boolean { return this.#keptCache.transcriptsCounted(); }
  transcriptsUsed(): number | null { return this.#keptCache.transcriptsUsed(); }
  transcriptBytes(station: string, session: string): number { return this.#keptCache.transcriptBytes(station, session); }
  cacheUsage(): CacheChat[] { return this.#keptCache.cacheUsage(); }
  /// `cacheUsage` read a step at a time (`cache.usage`).
  cacheUsageRead(): CacheUsageRead { return this.#keptCache.cacheUsageRead(); }
  /// The titles of `chats[from, from + most)` read (`cacheTitles`).
  cacheTitles(chats: readonly CacheChat[], from: number, most: number): void { cacheTitles(this.sql, chats, from, most); }
  forgetChat(station: string, thread: number): void { this.#keptCache.forgetChat(station, thread); }
  /// What every chat keeps let go of at once (`cache.clearAll`): the burst settled first, then all of it in a
  /// transaction of its own (kept-cache.ts `clearAllKept`: the tables emptied whole, or with every trigger standing
  /// where one is not known, `md.copy` under way), what was held of it let go of once it is committed; nothing of it, an
  /// error answered, where it could not be written. A database only read keeps what it keeps.
  clearAllKept(): "cleared" | "kept" | SqlError {
    if (this.readOnly || this.#closed) return "kept";
    this.settle();
    let done: ReturnType<typeof clearAllKept>;
    try {
      done = clearAllKept(this.sql);
    } catch (e) {
      if (!(e instanceof SqlError)) throw e;
      return e;
    }
    this.#cache.clear();
    this.#logs.clearedAll(done.things);
    this.#keptCache.clearedAll(done.counted);
    // (the backfill's cursor gone with the tables: none left to fill; kept where they were emptied row by row)
    if (done.whole) this.#pendingSaidFill = false;
    return "cleared";
  }

  // ── what goes ──

  /// Every station this database holds anything of.
  stations(): string[] {
    const out = new Set<string>();
    for (const [table, column] of [["station", "address"], ["list", "station"], ["chat", "station"], ["session", "station"], ["thread", "station"], ["job", "station"], ["slack_app", "station"], ["outbox", "station"], ["pending", "station"], ["first", "station"], ["changing", "station"], ["draft", "station"]]) {
      for (const r of this.sql.all(`SELECT DISTINCT ${column} FROM ${table}`)) out.add(String(r[0]));
    }
    return [...out].sort();
  }

  /// What is held of a station goes, every table of it.
  forgetStation(station: string): void {
    this.#write(() => {
      for (const [table, column] of [["station", "address"], ["slack_app", "station"], ["list", "station"], ["chat", "station"], ["session", "station"], ["thread", "station"], ["thread_member", "station"], ["entry", "station"], ["letter", "station"], ["transcript", "station"], ["job", "station"], ["outbox", "station"], ["pending", "station"], ["first", "station"], ["changing", "station"], ["draft", "station"]]) {
        this.sql.run(`DELETE FROM ${table} WHERE ${column} = ?`, [station]);
      }
      if (this.sql.all("SELECT 1 FROM sqlite_master WHERE name = 'log_use'").length > 0) this.sql.run("DELETE FROM log_use WHERE station = ?", [station]);
      if (this.sql.all("SELECT 1 FROM sqlite_master WHERE name = 'sync_tag'").length > 0) this.sql.run("DELETE FROM sync_tag WHERE station = ?", [station]);
      if (this.#hasProfilePaceTable()) this.sql.run("DELETE FROM profile_pace WHERE address = ?", [station]);
      this.#slack.forgetStation(station, (session) => this.#logs.tellLog("slack", station, session));
      this.#sessions.forgetStation(station);
      this.#keptCache.forgetStation(station);
      this.#logs.forgetStation(station);
      this.kept.forgetStation(station);
      this.#docs.forgetStation(station);
      this.#cache.clear();
      for (const key of [...this.#lists.keys()]) if (key.endsWith(`\u0001${station}`)) this.#lists.delete(key);
      this.#chats.forgetStation(station);
      this.#tell({ topic: "$station-reset", station });
      for (const topic of ["overview", "stationUsage", "chatRows", "archivedRows", "sessions", "threads", "jobs"]) this.#tell({ topic, station });
    });
  }

  // ── the meta table ──

  meta(key: string): string | null {
    const v = this.sql.all("SELECT value FROM meta WHERE key = ?", [key])[0]?.[0];
    return typeof v === "string" ? v : null;
  }

  setMeta(key: string, value: string): void {
    this.#write(() => void this.sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, value]));
  }

  /// A `meta` key written (`null`: deleted) and committed at once where no burst is under way, in it otherwise (what the
  /// register keeps of a task: maintenance.ts `Kept`).
  putMetaNow(key: string, value: string | null): boolean {
    if (this.readOnly || this.#closed) return false;
    const put = () => void (value === null ? this.sql.run("DELETE FROM meta WHERE key = ?", [key]) : this.sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, value]));
    if (this.#inTx) {
      this.#write(put);
      return this.#failed === null;
    }
    try {
      put();
      return true;
    } catch {
      // No room: what it counts is counted again next time.
      return false;
    }
  }

  /// Several writes as one (an import): run now, in the burst's transaction.
  batch(fn: () => void): void {
    this.#write(fn);
  }

  /// A read only database's error, for a test.
  static isSqlError(e: unknown): e is SqlError {
    return e instanceof SqlError;
  }
}
