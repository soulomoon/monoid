// What a person did here that their station has not confirmed yet (rules 3 and 4): messages on
// their way (the outbox), chats asked for and not made (pending), messages to an agent before it has a chat (firsts),
// chats renamed, pinned, kept or archived (changing). Each is held here and kept in its account's database
// (tables outbox, pending, first, changing: written again on their own if the rest could not be), so it shows at once,
// survives a restart, and goes on where it was; the views lay it over what the stations hold. Nothing here waits on
// the network: the calls that change it answer as their station has it, the views show it meanwhile.
// At most 32 confirmed restores also stay as quiet guards against older removal events arriving late; they have no
// overlay, are reconciled by their own chat on a tell or reconnect, and are discarded as newer guards take their place.
import { AgyFileTexts } from "../agy-file-input.ts";
import { undecided } from "../decisions.ts";
import type { Data } from "../data.ts";
import { join, SEP } from "../data.ts";
import type { AccountDb } from "../db/account.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { localId } from "../ids.ts";
import { ofAddress } from "../workspace.ts";
import { Marks } from "../reactive.ts";
import { arr as arrU, equal, get as getU, isObject } from "../util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

/// The prefix of the keys the core gives chats not made yet: no station's session key starts so.
export const PENDING_PREFIX = "new:";

/// A key for a chat asked for here: named as the core names what it makes here (localId), not by the clock: a recorded
/// new chat's key comes again in its replay.
export function pendingKeyMade(): string {
  return `${PENDING_PREFIX}${localId("chat")}`;
}

/// A chat asked for here (`chat.create`): until its station has made it, it is shown from what is known here.
export type Pending = {
  station: string;
  /// What `POST /sessions` is sent.
  ask: J;
  createdAt: number;
  /// What was sent to it before it was made, oldest first: as the outbox has them.
  queue: J[];
  /// Why it could not be made, the last time it was tried.
  failed: string | null;
  /// That refusal as its station's code (`errorCode`), to say it in the language then (notice-code.ts `codeWords`).
  failedCode?: unknown;
  /// Its session and thread, once made.
  made: [string, number] | null;
  /// Its station has listed it: from then on its row is the station's alone.
  listed: boolean;
  /// Asked for, not answered yet (a restart asks again).
  making: boolean;
  /// Not asked for: its station was down as it was to be (asked once the station is reached again).
  unsent?: boolean;
};

/// An agent's first messages, sent before it has a chat.
/// (`failedCode`: its failure as its station's code, as a pending chat's)
export type First = { queue: J[]; making: boolean; failed: string | null; failedCode?: unknown };

/// A chat changed from here (`chat.rename`, `chat.pin`, `chat.keep`, `chat.archive`), until its station's rows have it.
export type Change = {
  id: number;
  station: string;
  thread: number | null;
  session: string;
  /// What its station's row says once it is done.
  row: Record<string, unknown>;
  /// Out of the archive (or into it): what its page says meanwhile.
  archived: boolean | null;
  /// The last listed row, while an undo waits for its station to list it again.
  restore?: J;
  /// Confirmed present: the overlay is quiet, but a late removal still needs checking against the station.
  restoreGuard?: boolean;
  /// Done: how often its station's rows had changed when it answered (`undefined`: not answered); shown so until they
  /// change again.
  done?: { rev: number };
  /// An archive its station was not reached for: kept as it is (a restart keeps it too, forgetUnanswered) and asked of
  /// the station as it is reached again (calls.ts `stationBack`), until it answers.
  held?: true;
  /// A card closed from here (`decision.close`): its post, kept while its chat's row still asks it.
  seq?: number;
};

/// A `changing` record as it was kept, by either core: pion/client-core's (`local_outbox_changing.pion`) names its id
/// `opId` (its row's key is the same), and keeps no `row`, and no `thread` or `session` where it had none. Read as a
/// Change, so it is let go of, sent and removed by the key it is kept under; null where no id can be read of it.
function keptChange(station: string, key: string, kept: Record<string, unknown>): Change | null {
  const id = typeof kept.id === "number" ? kept.id : typeof kept.opId === "number" ? kept.opId : Number(key);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const c = kept as unknown as Change;
  if (c.id === id && typeof c.station === "string" && isObject(c.row) && c.thread !== undefined && typeof c.session === "string" && c.archived !== undefined) return c;
  return {
    ...(kept as object),
    id,
    station: typeof kept.station === "string" ? kept.station : station,
    thread: typeof kept.thread === "number" ? kept.thread : null,
    session: typeof kept.session === "string" ? kept.session : typeof kept.chat === "string" ? kept.chat : "",
    row: isObject(kept.row) ? (kept.row as Record<string, unknown>) : {},
    archived: typeof kept.archived === "boolean" ? kept.archived : null,
  } as Change;
}

/// What changed here: what read it is made again.
type LocalChange =
  | { kind: "outbox"; station: string; thread: number }
  | { kind: "pending"; key: string }
  | { kind: "first"; station: string; key: string }
  | { kind: "changing"; station: string }
  | { kind: "letGo"; station: string; thread: number }
  /// A vault request decided here (`request`): update its card in the chat and the pending list.
  | { kind: "vault"; request: string }
  /// A chat's migration failure dismissed locally on `station`.
  | { kind: "moveFailed"; station: string }
  | { kind: "moveAsked"; station: string };

/// How a vault request decided here went, as its station restates its card (station/src/vault/secrets.ts #settle).
export type VaultOutcome = { status: "granted" | "denied"; scope?: "once" | "hour" | "chat"; timeout?: { kind: "idle" | "fixed"; seconds: number }; browse?: { workspaces: number; items: number } };

/// The name a station keeps an upload under: the last part of its path, wherever it is moved.
const keptName = (path: string) => path.split("/").at(-1)!;
const OUTBOX = "outbox";
const PENDING = "pending";
const FIRST = "first";
const CHANGING = "changing";
const MOVE_FAILED_DISMISSED_META = "moveFailedDismissed";
const MOVE_FAILED_DISMISSED_LIMIT = 200;
export class Local {
  readonly #data: Data;
  readonly #now: () => number;
  #changes = 0;
  readonly #outbox = new Map<string, J[]>();
  readonly #pending = new Map<string, Pending>();
  readonly #pendingDb = new Map<string, AccountDb>();
  readonly #pendingByStation = new Map<string, Set<string>>();
  readonly #pendingByMade = new Map<string, Set<string>>();
  /// The station's session back to the key this device created it with, kept across restarts.
  readonly #made = new Map<string, string>();
  readonly #firsts = new Map<string, First>();
  readonly #changing: Change[] = [];
  /// Recent rows archived here, for the undo offered by the app after their station has dropped them from its list.
  readonly #archiveRows = new Map<string, J>();
  /// Recent outbox-to-message identities (the UI may skip the acknowledgement frame), by `station␁thread␁seq`.
  readonly delivered = new Map<string, string>();
  /// Files put up from here (from this device's bytes, or while their message waited), by the name the station keeps
  /// each under (unique; it keeps it as it moves the file into the chat's uploads): the upload each was here
  /// (`composer.add`'s id), whose picture this device still has (the latest few).
  readonly #uploadedFrom = new Map<string, string>();
  /// Messages sent from here that their station has taken: station, thread, seq.
  readonly #sentIn: [string, number, number][] = [];
  /// Cards let go from here (`decision.dismiss`): station, thread, seq, and once the station took it how often its rows
  /// had changed then (data.rowsRev).
  readonly #lettingGo: { station: string; thread: number; seq: number; done?: number }[] = [];
  /// Vault requests decided here (their cards' `vault`) and how: the latest few.
  readonly #vaultDecided: { request: string; outcome: VaultOutcome }[] = [];
  /// Dismissed chat migration failures by `station` -> (`session` -> dismissed `at`).
  readonly #moveFailedDismissed = new Map<string, Map<string, number>>();
  /// The chats whose move this device asked for and their station took (`move.start` of one chat), by station and the
  /// session named: where to, when, and the latest failure of it said before (`askMove`); in memory alone.
  readonly #movesAsked = new Map<string, { sub: string; sessions: Map<string, { to: string; at: number; failedBefore: number }> }>();
  /// Stations whose dismissed chat migration failures belong to each opened `AccountDb`.
  readonly #moveFailedDbStations = new WeakMap<AccountDb, Set<string>>();
  /// What reads each kind of it, by what it is of (reactive.ts Marks): made again as that changes. A chat's outbox and
  /// what is let go of in it by `station thread`; a chat asked for by its key; an agent's first messages by `station key`;
  /// a vault request by its id; the changes of a station by the station.
  readonly #seen = { outbox: new Marks(), pending: new Marks(), first: new Marks(), letGo: new Marks(), vault: new Marks(), changing: new Marks(), moveFailed: new Marks(), moveAsked: new Marks() };
  /// Single-pass per-DB snapshot captured during `opened(db)` so `resumeFor(db)` avoids re-reading and re-parsing
  /// `outbox`/`first`/`changing` tables a second time on startup and never collides across DBs.
  readonly #openedRows = new WeakMap<AccountDb, { changing: [string, number][]; firsts: [string, string][]; outboxes: [string, number, J[]][] }>();
  onMade: (station: string, key: string) => void = () => {};
  /// The words of messages sent as a file to read (agy-file-input.ts), kept beside what was done here.
  readonly agyTexts = new AgyFileTexts();

  constructor(data: Data, now: () => number) {
    this.#data = data;
    this.#now = now;
  }

  /// What was kept in the accounts' databases: each as it was left, the counters past what it used.
  load(): void {
    for (const db of this.#data.dbs()) this.opened(db);
  }

  /// What an account's database keeps of what was done here (it was opened: at start, or signed in).
  opened(db: AccountDb): void {
    this.agyTexts.opened(db);
    const outboxes: [string, number, J[]][] = [];
    for (const [station, thread, list] of db.locals(OUTBOX)) {
      if (Array.isArray(list) && list.length > 0) {
        this.#outbox.set(join([station, thread]), list);
        outboxes.push([station, Number(thread), list]);
      }
    }
    for (const [, key, chat] of db.locals(PENDING)) if (isObject(chat)) {
      const pending = chat as unknown as Pending;
      this.#setPending(key, pending);
      this.#pendingDb.set(key, db);
      if (pending.made) this.#made.set(join([pending.station, pending.made[0]]), key);
    }
    const firsts: [string, string][] = [];
    for (const [station, key, first] of db.locals(FIRST)) if (isObject(first)) {
      const f = first as unknown as First;
      this.#firsts.set(join([station, key]), f);
      if (f.making) firsts.push([station, key]);
    }
    const changing: [string, number][] = [];
    for (const [station, key, change] of db.locals(CHANGING)) if (isObject(change)) {
      const c = keptChange(station, key, change);
      if (c === null) continue;
      changing.push([c.station, c.id]);
      if (!this.#changing.some((x) => x.station === c.station && x.id === c.id)) this.#changing.push(c);
    }
    for (const c of this.#changing) this.#changes = Math.max(this.#changes, c.id);
    const prevMoveStations = this.#moveFailedDbStations.get(db);
    if (prevMoveStations !== undefined) {
      for (const st of prevMoveStations) this.#moveFailedDismissed.delete(st);
      prevMoveStations.clear();
    }
    const rawMoveDismissed = db.meta(MOVE_FAILED_DISMISSED_META);
    if (rawMoveDismissed !== null) {
      try {
        const parsed = JSON.parse(rawMoveDismissed) as unknown;
        if (Array.isArray(parsed)) {
          const stations = prevMoveStations ?? new Set<string>();
          this.#moveFailedDbStations.set(db, stations);
          for (const item of parsed) {
            if (!Array.isArray(item) || item.length < 3) continue;
            const [st, sess, ts] = item;
            if (typeof st !== "string" || typeof sess !== "string" || typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) continue;
            let bySession = this.#moveFailedDismissed.get(st);
            if (bySession === undefined) {
              bySession = new Map();
              this.#moveFailedDismissed.set(st, bySession);
            }
            if (ts > (bySession.get(sess) ?? 0)) bySession.set(sess, ts);
            stations.add(st);
          }
        }
      } catch {
        // Ignore malformed persisted dismissals.
      }
    }
    this.#openedRows.set(db, { changing, firsts, outboxes });
  }

  /// Releases the single-pass `opened(db)` snapshot once `resumeFor(db)` finishes.
  clearOpenedFor(db: AccountDb): void {
    this.#openedRows.delete(db);
  }

  #changed(change: LocalChange): void {
    const seen = this.#seen;
    switch (change.kind) {
      case "outbox": return seen.outbox.touch(`${change.station} ${change.thread}`);
      case "pending": return seen.pending.touch(change.key);
      case "first": return seen.first.touch(`${change.station} ${change.key}`);
      case "letGo": return seen.letGo.touch(`${change.station} ${change.thread}`);
      case "vault": return seen.vault.touch(change.request);
      case "changing": return seen.changing.touch(change.station);
      case "moveFailed": return seen.moveFailed.touch(change.station);
      case "moveAsked": return seen.moveAsked.touch(change.station);
    }
  }

  #nextId(): string {
    return localId("out");
  }

  // ── chats asked for here ──

  #indexPending(key: string, chat: Pending): void {
    let byStation = this.#pendingByStation.get(chat.station);
    if (byStation === undefined) this.#pendingByStation.set(chat.station, (byStation = new Set()));
    byStation.add(key);
    if (chat.made !== null) {
      const madeKey = join([chat.station, chat.made[1]]);
      let byMade = this.#pendingByMade.get(madeKey);
      if (byMade === undefined) this.#pendingByMade.set(madeKey, (byMade = new Set()));
      byMade.add(key);
    }
  }

  #unindexPending(key: string, chat: Pending): void {
    const byStation = this.#pendingByStation.get(chat.station);
    if (byStation !== undefined) {
      byStation.delete(key);
      if (byStation.size === 0) this.#pendingByStation.delete(chat.station);
    }
    if (chat.made !== null) {
      const madeKey = join([chat.station, chat.made[1]]);
      const byMade = this.#pendingByMade.get(madeKey);
      if (byMade !== undefined) {
        byMade.delete(key);
        if (byMade.size === 0) this.#pendingByMade.delete(madeKey);
      }
    }
  }

  #setPending(key: string, chat: Pending): void {
    const prev = this.#pending.get(key);
    if (prev !== undefined) this.#unindexPending(key, prev);
    this.#pending.set(key, chat);
    this.#indexPending(key, chat);
  }

  #deletePending(key: string): void {
    const prev = this.#pending.get(key);
    if (prev === undefined) return;
    this.#unindexPending(key, prev);
    this.#pending.delete(key);
  }

  #setPendingMade(key: string, chat: Pending, made: [string, number]): void {
    if (chat.made !== null) {
      const oldKey = join([chat.station, chat.made[1]]);
      const oldSet = this.#pendingByMade.get(oldKey);
      if (oldSet !== undefined) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.#pendingByMade.delete(oldKey);
      }
    }
    chat.made = made;
    const madeKey = join([chat.station, made[1]]);
    let byMade = this.#pendingByMade.get(madeKey);
    if (byMade === undefined) this.#pendingByMade.set(madeKey, (byMade = new Set()));
    byMade.add(key);
  }

  #savePending(key: string): void {
    const chat = this.#pending.get(key);
    if (chat) this.#data.putLocal(PENDING, chat.station, key, chat);
  }

  /// Refuse durable local outbox/pending mutations when the station's account DB fell back to an ephemeral memory DB.
  #requireDurable(station: string): void {
    const db = this.#data.of(station);
    if (db !== undefined && !this.#data.isPersistentDb(db)) {
      throw new CoreError("sql_error", "local account database is temporary");
    }
  }

  /// `key`: the one the page named it by as its first words were sent (the `newChat` topic's `next`), else one made now.
  pendingNew(station: string, ask: J, key: string = pendingKeyMade()): string {
    if (!key.startsWith(PENDING_PREFIX) || this.#pending.has(key)) throw CoreError.invalid("newChat.create: a key already used");
    this.#requireDurable(station);
    const now = this.#now();
    this.#setPending(key, { station, ask, createdAt: now, queue: [], failed: null, made: null, listed: false, making: false });
    const db = this.#data.of(station);
    if (db) this.#pendingDb.set(key, db);
    this.#savePending(key);
    this.#changed({ kind: "pending", key });
    return key;
  }

  /// A chat asked for here, on this station: undefined when it is none; null while not made; its thread once made.
  pendingThread(station: string, key: string): number | null | undefined {
    this.#seen.pending.read(key);
    const chat = this.#pending.get(key);
    if (!chat || chat.station !== station) return undefined;
    return chat.made ? chat.made[1] : null;
  }

  pending(key: string): Pending | undefined {
    this.#seen.pending.read(key);
    return this.#pending.get(key);
  }

  /// A made chat's original key, from either name, only in the account that keeps this station now.
  pendingKey(station: string, session: string): string | undefined {
    this.#seen.pending.read();
    const key = this.#made.get(join([station, session])) ?? session;
    const pending = this.#pending.get(key);
    const db = this.#data.of(station);
    return db && this.#pendingDb.get(key) === db && pending?.station === station && pending.made ? key : undefined;
  }

  /// The chats asked for and not answered: what a restart asks for again.
  unmade(): string[] {
    this.#seen.pending.read();
    return [...this.#pending].filter(([, c]) => c.made === null && c.making).map(([k]) => k);
  }

  /// Unmade chats belonging to `db` alone (used when resuming a deferred account database).
  unmadeFor(db: AccountDb): string[] {
    this.#seen.pending.read();
    return [...this.#pending].filter(([k, c]) => this.#pendingDb.get(k) === db && c.made === null && c.making).map(([k]) => k);
  }

  /// What to ask its station for, the chat set to be tried (again): its queue is `sending` once more. The ask carries
  /// its key here (`clientKey`): the station's rows say it of the chat made from it.
  pendingTry(key: string): [string, J] | null {
    const chat = this.#pending.get(key);
    if (!chat || chat.made) return null;
    chat.failed = null;
    chat.failedCode = undefined;
    chat.making = true;
    chat.unsent = undefined;
    for (const m of chat.queue) {
      m.state = "sending";
      m.error = null;
      delete m.errorCode;
      delete m.unreached;
    }
    this.#savePending(key);
    this.#changed({ kind: "pending", key });
    const ask = isObject(chat.ask) ? { ...chat.ask, clientKey: key } : chat.ask;
    return [chat.station, ask];
  }

  pendingQueue(key: string, message: J): string | null {
    const chat = this.#pending.get(key);
    if (!chat || chat.made) return null;
    this.#requireDurable(chat.station);
    const id = this.#nextId();
    chat.queue.push({ ...message, id, after: 0, createdAt: Math.round(this.#now()), state: chat.failed !== null ? "failed" : "sending", error: chat.failed, ...(chat.failed !== null && chat.failedCode !== undefined ? { errorCode: chat.failedCode } : {}), ...(chat.failed !== null && chat.unsent === true ? { unreached: true } : {}) });
    this.#savePending(key);
    this.#changed({ kind: "pending", key });
    return id;
  }

  /// Drops a message waiting for its chat to be made, returning any pending uploads it held so the caller can release
  /// them; a chat whose every message is dropped after it failed is given up.
  pendingDiscard(key: string, id: string): { id: string }[] {
    const chat = this.#pending.get(key);
    if (!chat || chat.made) return [];
    const removed = chat.queue.find((m) => m.id === id);
    const uploads = removed ? (arr(get(removed, "uploads")) as { id: string }[]) : [];
    chat.queue = chat.queue.filter((m) => m.id !== id);
    const gone = chat.queue.length === 0 && chat.failed !== null;
    if (gone) {
      this.#deletePending(key);
      this.#pendingDb.delete(key);
      this.#data.putLocal(PENDING, chat.station, key, undefined);
    } else this.#savePending(key);
    this.#changed({ kind: "pending", key });
    return uploads;
  }

  /// Gives up a chat asked for here that its station has not made and is not being asked to make (archived from its
  /// row): it and what waited for it are dropped, the files those messages carried answered to be let go of. Its
  /// station never knew it, so nothing is asked of the station. Undefined when it is no such chat.
  pendingGiveUp(key: string): { id: string }[] | undefined {
    const chat = this.#pending.get(key);
    if (!chat || chat.made || chat.making) return undefined;
    const uploads = chat.queue.flatMap((m) => arr(get(m, "uploads")) as { id: string }[]);
    this.#deletePending(key);
    this.#pendingDb.delete(key);
    this.#data.putLocal(PENDING, chat.station, key, undefined);
    this.#changed({ kind: "pending", key });
    return uploads;
  }

  pendingFailedNow(key: string): boolean {
    this.#seen.pending.read(key);
    const chat = this.#pending.get(key);
    return !!chat && chat.made === null && chat.failed !== null;
  }

  /// `unsent`: it was not asked for (its station down), and is once the station is reached again.
  pendingFailed(key: string, error: string, unsent = false, code?: unknown): void {
    const chat = this.#pending.get(key);
    if (chat && !chat.made) {
      chat.failed = error;
      chat.failedCode = code;
      chat.making = false;
      chat.unsent = unsent || undefined;
      for (const m of chat.queue) {
        m.state = "failed";
        m.error = error;
        if (code !== undefined) m.errorCode = code;
        else delete m.errorCode;
        if (unsent) m.unreached = true;
        else delete m.unreached;
      }
      this.#savePending(key);
    }
    this.#changed({ kind: "pending", key });
  }

  /// Its station made it: what waited goes to the chat's outbox, in order, and is answered (id, message) to send.
  pendingMade(key: string, session: string, thread: number): [string, J][] {
    const chat = this.#pending.get(key);
    if (!chat || chat.made) return [];
    this.#setPendingMade(key, chat, [session, thread]);
    this.#made.set(join([chat.station, session]), key);
    chat.making = false;
    const queue = chat.queue;
    chat.queue = [];
    this.#savePending(key);
    this.onMade(chat.station, key);
    const sends = queue.map((m) => [String(m.id ?? ""), sentAs(m)] as [string, J]);
    if (queue.length > 0) this.#outboxPut(chat.station, thread, [...this.outbox(chat.station, thread), ...queue]);
    this.#changed({ kind: "pending", key });
    this.#changed({ kind: "outbox", station: chat.station, thread });
    return sends;
  }

  /// The rows of the chats asked for here on a station that its rows do not have yet.
  pendingRows(station: string): J[] {
    this.#seen.pending.read();
    const out: J[] = [];
    const keys = this.#pendingByStation.get(station);
    if (keys === undefined) return out;
    for (const key of keys) {
      const chat = this.#pending.get(key);
      if (chat === undefined) continue;
      const theirs: J = chat.made ? this.#data.chat(station, chat.made[0]) : this.#data.chatOfClientKey(station, key);
      if (theirs !== undefined) {
        if (chat.made && !chat.listed) {
          chat.listed = true;
          this.#savePending(key);
        }
        continue;
      }
      if (chat.listed) continue;
      if (this.#firstOf(chat) === undefined && chat.made === null) continue;
      const [id, thread] = chat.made ? [chat.made[0], chat.made[1]] : [key, null];
      const row: J = {
        id,
        session: id,
        thread,
        // named by no one yet: what its station will call it till then (views.ts chatTitle)
        title: t("core-views.new_chat"),
        agents: [],
        last: null,
        unread: false,
        mine: true,
        lastActiveAt: Math.round(chat.createdAt),
        connect: null,
        origin: null,
        clientKey: key,
      };
      if (chat.made === null) row.pending = true;
      if (typeof get(chat.ask, "project") === "string") row.project = chat.ask.project;
      out.push(row);
    }
    return out;
  }

  #firstOf(chat: Pending): J {
    return chat.queue[0] ?? (chat.made ? this.outbox(chat.station, chat.made[1])[0] : undefined);
  }

  // ── an agent's first messages ──

  #firstKey(station: string, key: string): string {
    return join([station, key]);
  }

  #saveFirst(k: string): void {
    const first = this.#firsts.get(k);
    const at = k.indexOf(SEP);
    this.#data.putLocal(FIRST, k.slice(0, at), k.slice(at + 1), first);
  }

  /// A message sent to an agent with no chat yet: its id, and whether its chat is to be asked for now.
  firstQueue(station: string, key: string, message: J): [string, boolean] {
    this.#requireDurable(station);
    const k = this.#firstKey(station, key);
    const id = this.#nextId();
    let first = this.#firsts.get(k);
    if (!first) {
      first = { queue: [], making: false, failed: null };
      this.#firsts.set(k, first);
    }
    first.queue.push({ ...message, id, after: 0, createdAt: Math.round(this.#now()), state: "sending" });
    const ask = !first.making;
    this.#saveFirst(k);
    if (ask) this.firstTry(station, key);
    else this.#changed({ kind: "first", station, key });
    return [id, ask];
  }

  firstTry(station: string, key: string): boolean {
    const k = this.#firstKey(station, key);
    const first = this.#firsts.get(k);
    if (!first || first.queue.length === 0) return false;
    first.making = true;
    first.failed = null;
    first.failedCode = undefined;
    for (const m of first.queue) {
      m.state = "sending";
      m.error = null;
      delete m.errorCode;
    }
    this.#saveFirst(k);
    this.#changed({ kind: "first", station, key });
    return true;
  }

  firstWaits(station: string, key: string): boolean {
    this.#seen.first.read(`${station} ${key}`);
    return (this.#firsts.get(this.#firstKey(station, key))?.queue.length ?? 0) > 0;
  }

  /// The agents whose chats were asked for and not answered: what a restart asks for again.
  firstsMaking(): [string, string][] {
    this.#seen.first.read();
    return [...this.#firsts].filter(([, f]) => f.making).map(([k]) => {
      const at = k.indexOf(SEP);
      return [k.slice(0, at), k.slice(at + 1)];
    });
  }

  /// Agents whose chats are still being made in `db` alone (reuses `opened(db)` snapshot to avoid re-scanning SQLite).
  firstsMakingFor(db: AccountDb): [string, string][] {
    this.#seen.first.read();
    const snap = this.#openedRows.get(db);
    if (snap) return snap.firsts.filter(([station, key]) => this.#firsts.get(join([station, key]))?.making === true);
    const out: [string, string][] = [];
    for (const [station, key] of db.locals(FIRST)) {
      const f = this.#firsts.get(join([station, key]));
      if (f?.making) out.push([station, key]);
    }
    return out;
  }

  /// `code`: the station's refusal as a code, kept beside the words (`errorCode`) as an outbox message's.
  firstFailed(station: string, key: string, error: string, code?: unknown): void {
    const k = this.#firstKey(station, key);
    const first = this.#firsts.get(k);
    if (first) {
      first.making = false;
      first.failed = error;
      first.failedCode = code;
      for (const m of first.queue) {
        m.state = "failed";
        m.error = error;
        if (code !== undefined) m.errorCode = code;
        else delete m.errorCode;
      }
      this.#saveFirst(k);
    }
    this.#changed({ kind: "first", station, key });
  }

  firstDiscard(station: string, key: string, id: string): { id: string }[] {
    const k = this.#firstKey(station, key);
    const first = this.#firsts.get(k);
    let uploads: { id: string }[] = [];
    if (first) {
      const removed = first.queue.find((m) => m.id === id);
      if (removed) uploads = arr(get(removed, "uploads")) as { id: string }[];
      first.queue = first.queue.filter((m) => m.id !== id);
      if (first.queue.length === 0 && !first.making) this.#firsts.delete(k);
      this.#saveFirst(k);
    }
    this.#changed({ kind: "first", station, key });
    return uploads;
  }

  firstMade(station: string, key: string, thread: number): [string, J][] {
    const k = this.#firstKey(station, key);
    const queue = this.#firsts.get(k)?.queue ?? [];
    this.#firsts.delete(k);
    this.#saveFirst(k);
    const sends = queue.map((m) => [String(m.id ?? ""), sentAs(m)] as [string, J]);
    if (queue.length > 0) this.#outboxPut(station, thread, [...this.outbox(station, thread), ...queue]);
    this.#changed({ kind: "first", station, key });
    this.#changed({ kind: "outbox", station, thread });
    return sends;
  }

  firstOutbox(station: string, key: string): J[] {
    this.#seen.first.read(`${station} ${key}`);
    return structuredClone(this.#firsts.get(this.#firstKey(station, key))?.queue ?? []);
  }

  // ── the outbox ──

  #outboxPut(station: string, thread: number, list: J[]): void {
    const k = join([station, thread]);
    if (list.length === 0) {
      if (this.#outbox.delete(k)) this.#data.putLocal(OUTBOX, station, String(thread), undefined);
      return;
    }
    this.#outbox.set(k, list);
    this.#data.putLocal(OUTBOX, station, String(thread), list);
  }

  /// What waits to go into a chat, oldest first.
  outbox(station: string, thread: number): J[] {
    this.#seen.outbox.read(`${station} ${thread}`);
    return this.#outbox.get(join([station, thread])) ?? [];
  }

  /// A station's messages that failed as it was not reached, oldest first in each chat; and its chats asked for here and
  /// not asked of it, its having been down: what goes once it is reached again.
  unreached(station: string): { messages: [number, string][]; chats: string[] } {
    this.#seen.pending.read();
    const messages: [number, string][] = [];
    for (const [s, thread, list] of this.outboxes()) {
      if (s !== station) continue;
      for (const m of list) if (m.state === "failed" && m.unreached === true && m.final !== true) messages.push([thread, String(m.id)]);
    }
    const chats: string[] = [];
    for (const key of this.#pendingByStation.get(station) ?? []) {
      const c = this.#pending.get(key);
      if (c !== undefined && c.made === null && !c.making && c.unsent === true) chats.push(key);
    }
    return { messages, chats };
  }

  /// Every chat with something in its outbox: what a restart sends again.
  outboxes(): [string, number, J[]][] {
    this.#seen.outbox.read();
    return [...this.#outbox].map(([k, list]) => {
      const at = k.indexOf(SEP);
      return [k.slice(0, at), Number(k.slice(at + 1)), list];
    });
  }

  /// Chats with pending outboxes stored in `db` alone (reuses `opened(db)` snapshot to avoid re-scanning SQLite).
  outboxesFor(db: AccountDb): [string, number, J[]][] {
    this.#seen.outbox.read();
    const snap = this.#openedRows.get(db);
    if (snap) return snap.outboxes;
    const out: [string, number, J[]][] = [];
    for (const [station, thread, list] of db.locals(OUTBOX)) {
      if (Array.isArray(list) && list.length > 0) out.push([station, Number(thread), list]);
    }
    return out;
  }

  /// A station's chats with a message that failed to go, each with the first such (`unsent` of each of its chats).
  failedOutboxes(station: string): Map<number, J> {
    this.#seen.outbox.read();
    const out = new Map<number, J>();
    for (const [k, list] of this.#outbox) {
      const at = k.indexOf(SEP);
      if (k.slice(0, at) !== station) continue;
      const failed = list.find((m) => m.state === "failed");
      if (failed !== undefined) out.set(Number(k.slice(at + 1)), failed);
    }
    return out;
  }

  /// A station's chats made here (asked for and made: `pendingMade`) with a message in the outbox that did not fail: its
  /// first words on their way, by thread (a chat made from the board, its draft's words sent as it is made).
  goingFirsts(station: string): Set<number> {
    this.#seen.pending.read();
    this.#seen.outbox.read();
    const out = new Set<number>();
    for (const key of this.#pendingByStation.get(station) ?? []) {
      const chat = this.#pending.get(key);
      if (chat === undefined || chat.made === null) continue;
      const thread = chat.made[1];
      if ((this.#outbox.get(join([station, thread])) ?? []).some((m) => m.state !== "failed")) out.add(thread);
    }
    return out;
  }

  /// Puts back a chat's outbox as its view found it (what arrived goes).
  outboxSettle(station: string, thread: number, list: J[]): void {
    if (equal(list, this.outbox(station, thread))) return;
    this.#outboxPut(station, thread, list);
  }

  /// A message on its way to a chat: shown in it at once, as `sending`. `after`: the chat's newest entry then.
  outboxAdd(station: string, thread: number, message: J, after: number): string {
    this.#requireDurable(station);
    const id = this.#nextId();
    this.#outboxPut(station, thread, [...this.outbox(station, thread), { ...message, id, after, createdAt: Math.round(this.#now()), state: "sending" }]);
    this.#changed({ kind: "outbox", station, thread });
    return id;
  }

  /// A queued message cannot be acknowledged by equal text until its own POST has started.
  outboxDelivering(station: string, thread: number, id: string): void {
    this.#outboxPut(station, thread, this.outbox(station, thread).map((m) => m.id === id ? { ...m, queued: false } : m));
  }

  /// A message sent while its chat is archived must restore it before delivery. Keep that intention with the outbox
  /// through a restart; once restored, a retry of the message must not restore it a second time.
  outboxRestore(station: string, thread: number, id: string, session: string | null): void {
    this.#outboxPut(station, thread, this.outbox(station, thread).map((m) => {
      if (m.id !== id) return m;
      const { restore: _, ...rest } = m;
      return session === null ? rest : { ...rest, restore: session };
    }));
  }

  /// Every message already waiting behind a successful restore can go without restoring the same chat again.
  outboxRestored(station: string, thread: number): void {
    this.#outboxPut(station, thread, this.outbox(station, thread).map((m) => {
      const { restore: _, ...rest } = m;
      return rest;
    }));
  }

  /// Persist resolved attachments before delivery, so a retry/restart never needs their source Blobs again.
  outboxUploaded(station: string, thread: number, id: string, files: J[]): void {
    const uploads = this.outboxGet(station, thread, id)?.uploads;
    files.forEach((f, i) => this.uploadedHere(station, get(f, "path"), get(arr(uploads)[i], "id")));
    this.#outboxPut(station, thread, this.outbox(station, thread).map((m) => m.id === id ? { ...m, attachments: [...(m.attachments ?? []), ...files], uploads: [] } : m));
    this.#changed({ kind: "outbox", station, thread });
  }

  /// A file went up to `station` from here as upload `from` (`composer.add`'s id) and is kept there at `path`: its
  /// messages say so (`uploadOf`), the latest 64.
  uploadedHere(station: string, path: unknown, from: unknown): void {
    if (typeof from !== "string" || typeof path !== "string") return;
    const key = `${station}\n${keptName(path)}`;
    this.#uploadedFrom.delete(key);
    this.#uploadedFrom.set(key, from);
    while (this.#uploadedFrom.size > 64) this.#uploadedFrom.delete(this.#uploadedFrom.keys().next().value!);
  }

  /// The upload (`composer.add`'s id) a file of `station` kept at `path` was here (`uploadedHere`).
  uploadOf(station: string, path: unknown): string | undefined {
    return typeof path === "string" ? this.#uploadedFrom.get(`${station}\n${keptName(path)}`) : undefined;
  }

  outboxGet(station: string, thread: number, id: string): J | undefined {
    return this.outbox(station, thread).find((m) => m.id === id);
  }

  /// The first message sent here into a chat that did not go (failed: waiting to be sent again or dropped), for its
  /// row to say so: by its thread, or, a chat asked for here and not made yet, by its key.
  unsent(station: string, thread: number | null, key: string | null): J | undefined {
    if (key !== null) this.#seen.pending.read(key);
    const pending = key !== null ? this.#pending.get(key) : undefined;
    const queue = thread !== null ? this.outbox(station, thread) : pending?.station === station ? pending.queue : [];
    return queue.find((m) => m.state === "failed");
  }

  /// Marks an outgoing message `sending` again, or `failed` with the error's message (`final`: refused as it is, not to
  /// be sent again).
  /// `unreached`: it failed as its station was not reached (sent again once it is: its idempotency key makes it go once).
  /// `code`: the station's refusal as a code, kept beside the words (`errorCode`) to say them again in the language then
  /// (views.ts `drawn`); a message kept before it has none, and says its words.
  outboxState(station: string, thread: number, id: string, failed: string | null, final = false, unreached = false, code?: unknown): void {
    const list = this.outbox(station, thread).map((m) => (m.id === id ? { ...m, state: failed !== null ? "failed" : "sending", error: failed, errorCode: failed !== null ? code : undefined, final: failed !== null && final ? true : undefined, unreached: failed !== null && unreached ? true : undefined } : m));
    this.#outboxPut(station, thread, list);
    this.#changed({ kind: "outbox", station, thread });
  }

  /// The station has the message as entry `seq`: it is `sent`, and stays until the chat's entries reach it. `shown`:
  /// whether a page shows the chat (else it goes now, but for a chat asked for here, whose page is on its way to it).
  outboxSent(station: string, thread: number, id: string, seq: number, shown: boolean): void {
    this.#sentIn.push([station, thread, seq]);
    if (this.#sentIn.length > 256) this.#sentIn.shift();
    const madeHere = (this.#pendingByMade.get(join([station, thread]))?.size ?? 0) > 0;
    if (!madeHere && !shown) return this.outboxRemove(station, thread, id);
    this.#outboxPut(station, thread, this.outbox(station, thread).map((m) => (m.id === id ? { ...m, seq, state: "sent" } : m)));
    this.#changed({ kind: "outbox", station, thread });
  }

  outboxRemove(station: string, thread: number, id: string): void {
    this.#outboxPut(station, thread, this.outbox(station, thread).filter((m) => m.id !== id));
    this.#changed({ kind: "outbox", station, thread });
  }

  /// What an upload has come to after the message it goes with was sent: an image's size (a big one takes a while to
  /// read), so its row holds the image's own shape before it is up, not a fixed box that changes once it is; how much of
  /// it the station has, so its card says how far it has gone. That message's upload takes it wherever it waits.
  uploadChanged(upload: string, patch: { width?: number; height?: number; sent?: number }): void {
    const changes = (u: J) => get(u, "id") === upload && Object.entries(patch).some(([k, v]) => get(u, k) !== v);
    const changed = (list: J[]): J[] | null => {
      if (!list.some((m) => arr(get(m, "uploads")).some(changes))) return null;
      return list.map((m) => arr(get(m, "uploads")).some((u) => get(u, "id") === upload)
        ? { ...m, uploads: arr(get(m, "uploads")).map((u) => get(u, "id") === upload ? { ...u, ...patch } : u) }
        : m);
    };
    for (const [k, list] of this.#outbox) {
      const next = changed(list);
      if (!next) continue;
      const at = k.indexOf(SEP);
      const [station, thread] = [k.slice(0, at), Number(k.slice(at + 1))];
      this.#outboxPut(station, thread, next);
      this.#changed({ kind: "outbox", station, thread });
    }
    for (const [key, chat] of this.#pending) {
      const next = changed(chat.queue);
      if (!next) continue;
      chat.queue = next;
      this.#savePending(key);
      this.#changed({ kind: "pending", key });
    }
    for (const [k, first] of this.#firsts) {
      const next = changed(first.queue);
      if (!next) continue;
      first.queue = next;
      this.#saveFirst(k);
      const at = k.indexOf(SEP);
      this.#changed({ kind: "first", station: k.slice(0, at), key: k.slice(at + 1) });
    }
  }

  /// Whether the card at `seq` in a chat is answered from here: something sent is on its way into it (not failed), or
  /// went in after the card.
  answered(station: string, thread: number, seq: number): boolean {
    this.#seen.outbox.read(`${station} ${thread}`);
    return this.outbox(station, thread).some((m) => m.state !== "failed") || this.#sentIn.some(([s, t, n]) => s === station && t === thread && n > seq);
  }

  /// A card let go from here (`decision.dismiss`): removed from the pending list at once. Refused (`ok` false), it is back; taken,
  /// it stays off until its station's rows change from how they were then (`rev`), which then say it is dismissed.
  letGo(station: string, thread: number, seq: number): void {
    this.#lettingGo.push({ station, thread, seq });
    this.#changed({ kind: "letGo", station, thread });
  }

  letGoEnded(station: string, thread: number, seq: number, ok: boolean, rev: number): void {
    const i = this.#lettingGo.findIndex((l) => l.station === station && l.thread === thread && l.seq === seq && l.done === undefined);
    if (i < 0) return;
    if (ok && this.#stillAsks(station, thread, null, seq)) this.#lettingGo[i] = { ...this.#lettingGo[i], done: rev };
    else {
      this.#lettingGo.splice(i, 1);
      this.#changed({ kind: "letGo", station, thread });
    }
  }

  /// Whether the card at `seq` in a chat is let go (`decision.dismiss`) or closed (`decision.close`) from here, until its
  /// own row catches up (pion/client-core `MarksChanging::card_settled`).
  cardSettled(station: string, thread: number, seq: number): boolean {
    if (this.lettingGo(station, thread, seq)) return true;
    this.#seen.changing.read(station);
    return this.#changing.some((c) => c.station === station && c.thread === thread && c.seq === seq);
  }

  /// Whether the card at `seq` in a chat is let go from here.
  lettingGo(station: string, thread: number, seq: number): boolean {
    this.#seen.letGo.read(`${station} ${thread}`);
    return this.#lettingGo.some((l) => l.station === station && l.thread === thread && l.seq === seq);
  }

  /// A vault request approved or turned down here (`outcome`): the pending list and its card in the chat say
  /// how it went, at once (its station says so as it tells it).
  vaultDecided(request: string, outcome: VaultOutcome): void {
    if (this.decidedVault(request)) return;
    this.#vaultDecided.push({ request, outcome });
    if (this.#vaultDecided.length > 64) {
      const evicted = this.#vaultDecided.shift();
      if (evicted !== undefined) this.#changed({ kind: "vault", request: evicted.request });
    }
    this.#changed({ kind: "vault", request });
  }

  decidedVault(request: string): boolean {
    return this.vaultOutcome(request) !== undefined;
  }

  /// How a vault request decided here went (none: not decided here).
  vaultOutcome(request: string): VaultOutcome | undefined {
    this.#seen.vault.read(request);
    return this.#vaultDecided.find((d) => d.request === request)?.outcome;
  }

  // ── archiving and changing ──

  /// Whether nothing done here changes how a station's rows show (none of its chats being archived or changed from here):
  /// a list's rows made before are then as they would be made again (views.ts keptBetween).
  rowsQuiet(station: string): boolean {
    this.#seen.changing.read(station);
    return !this.#changing.some((c) => c.station === station && !c.restoreGuard);
  }

  beingArchived(station: string, row: J): boolean {
    this.#seen.changing.read(station);
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (!c.restoreGuard && Local.#matchesRow(c, station, row) && c.archived !== null) return c.archived === true;
    }
    return false;
  }

  changing(station: string, thread: number | null, session: string, row: Record<string, unknown>, archived: boolean | null, seq?: number): number {
    const id = ++this.#changes;
    const listed = thread === null && session !== "" ? this.#data.chatForSession(station, session) : thread !== null ? this.#data.chatOfThread(station, thread) : undefined;
    const resolvedThread = thread ?? (typeof get(listed, "thread") === "number" ? (get(listed, "thread") as number) : null);
    const resolvedSession = resolvedThread === null && session !== ""
      ? (typeof get(listed, "session") === "string" ? (get(listed, "session") as string)
        : typeof get(listed, "id") === "string" ? (get(listed, "id") as string)
        : this.#data.conversationOf(station, session))
      : session;
    const key = join([station, resolvedThread === null ? `s:${resolvedSession}` : `t:${resolvedThread}`]);
    if (archived === true) {
      const remembered = this.archivedChanging(station, resolvedThread, resolvedSession) === false ? this.#archiveRows.get(key) : undefined;
      this.#archiveRows.delete(key);
      if (listed !== undefined || remembered !== undefined) this.#archiveRows.set(key, listed ?? remembered);
      if (this.#archiveRows.size > 32) this.#archiveRows.delete(this.#archiveRows.keys().next().value!);
    }
    const restore = archived === false ? this.#archiveRows.get(key) : undefined;
    const change: Change = { id, station, thread: resolvedThread, session: resolvedSession, row, archived, ...(restore === undefined ? {} : { restore }), ...(seq === undefined ? {} : { seq }) };
    this.#changing.push(change);
    this.#data.putLocal(CHANGING, station, String(id), change);
    this.#changed({ kind: "changing", station });
    return id;
  }

  /// Answered: refused (`ok` false), as it was at once; done, shown so until its station's rows change from how they
  /// were then (`rev`: how often they had changed, data.rowsRev).
  changed(id: number, ok: boolean, rev: number): void {
    const i = this.#changing.findIndex((c) => c.id === id);
    if (i < 0) return;
    const change = this.#changing[i];
    if (ok && (change.seq === undefined || this.#stillAsks(change.station, change.thread, change.session, change.seq))) {
      delete change.held;
      change.done = { rev };
      this.#data.putLocal(CHANGING, change.station, String(id), change);
      return;
    }
    this.#changing.splice(i, 1);
    this.#data.putLocal(CHANGING, change.station, String(id), undefined);
    this.#changed({ kind: "changing", station: change.station });
  }

  /// Whether `station` has any completed local decision/change waiting to settle against `data.rowsRev(station)`.
  hasPendingSettle(station: string): boolean {
    if (this.#lettingGo.length === 0 && this.#changing.length === 0) return false;
    for (let i = 0; i < this.#lettingGo.length; i++) {
      const l = this.#lettingGo[i]!;
      if (l.station === station && l.done !== undefined) return true;
    }
    for (let i = 0; i < this.#changing.length; i++) {
      const c = this.#changing[i]!;
      if (c.station === station && c.done !== undefined) return true;
    }
    return false;
  }

  /// Lets go of what is done that its station's rows have had since. A restore with a saved row is settled separately
  /// by a scoped station read, never by an unrelated row's revision.
  settle(station: string, rev: number): void {
    for (let i = this.#lettingGo.length - 1; i >= 0; i--) {
      const l = this.#lettingGo[i];
      if (l.station === station && l.done !== undefined && l.done !== rev && !this.#stillAsks(station, l.thread, null, l.seq)) this.#lettingGo.splice(i, 1);
    }
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (c.station !== station || c.done === undefined) continue;
      const listed = c.archived === null ? undefined : c.thread === null
        ? this.#data.chatForSession(station, c.session)
        : this.#data.chatOfThread(station, c.thread);
      if (c.done.rev !== rev && (c.archived !== false || (c.restore === undefined && listed !== undefined)) && (c.seq === undefined || !this.#stillAsks(station, c.thread, c.session, c.seq))) {
        this.#changing.splice(i, 1);
        this.#data.putLocal(CHANGING, c.station, String(c.id), undefined);
      }
    }
  }

  /// Whether a chat's row still asks the card at `seq` undecided: another chat's row may move its station's rows first,
  /// and what was let go or closed of it stays so until its own row catches up.
  #stillAsks(station: string, thread: number | null, session: string | null, seq: number): boolean {
    const row = thread !== null ? this.#data.chatOfThread(station, thread) : session ? this.#data.chatForSession(station, session) : undefined;
    if (row === undefined || row === null) return false;
    return undecided(row as Record<string, unknown>).some((d) => d.seq === seq);
  }

  /// Completed restores still waiting for the station's list, reconciled by their own keys on a tell or reconnect.
  restores(station: string): readonly Change[] {
    return this.#changing.filter((c) => c.station === station && c.archived === false && c.done !== undefined && c.restore !== undefined);
  }

  /// A tell of a confirmed restore may be an older event still in flight: keep its row until the station is read.
  activateRestoreGuards(station: string, match: { session?: string; thread?: number; row?: string }): void {
    let changed = false;
    for (const c of this.#changing) {
      if (c.station !== station || !c.restoreGuard) continue;
      if (match.session !== undefined && c.session !== match.session) continue;
      if (match.thread !== undefined && c.thread !== match.thread) continue;
      if (match.row !== undefined && get(c.restore, "id") !== match.row) continue;
      c.restoreGuard = false;
      this.#data.putLocal(CHANGING, station, String(c.id), c);
      changed = true;
    }
    if (changed) this.#changed({ kind: "changing", station });
  }

  /// A read confirms this chat is visible. Keep only a quiet, bounded guard for a delayed older removal.
  guardRestore(station: string, id: number): void {
    const c = this.#changing.find((x) => x.station === station && x.id === id && x.archived === false && x.done !== undefined);
    if (!c) return;
    if (c.restoreGuard) return;
    this.#dropOlderArchives(c);
    c.restoreGuard = true;
    this.#data.putLocal(CHANGING, station, String(id), c);
    const guards = this.#changing.filter((x) => x.restoreGuard);
    while (guards.length > 32) {
      const old = guards.shift()!;
      this.#changing.splice(this.#changing.indexOf(old), 1);
      this.#data.putLocal(CHANGING, old.station, String(old.id), undefined);
    }
    this.#changed({ kind: "changing", station });
  }

  #dropOlderArchives(current: Change): void {
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (c.id >= current.id || c.done === undefined || c.archived === null || !Local.#matches(c, current.station, current.thread, current.session)) continue;
      this.#changing.splice(i, 1);
      this.#data.putLocal(CHANGING, c.station, String(c.id), undefined);
    }
  }

  /// Let one completed restore go once its station confirms it; a later local action stays in place.
  restoreSettled(station: string, id: number): void {
    const current = this.#changing.find((c) => c.station === station && c.id === id && c.archived === false && c.done !== undefined);
    if (!current) return;
    this.#dropOlderArchives(current);
    this.#changing.splice(this.#changing.indexOf(current), 1);
    this.#data.putLocal(CHANGING, station, String(id), undefined);
    this.#changed({ kind: "changing", station });
  }

  /// Whether any change of a station's is done and waits for its rows to have it.
  settling(station: string): boolean {
    this.#seen.changing.read(station);
    return this.#changing.some((c) => c.station === station && c.done !== undefined && !c.restoreGuard);
  }

  static #matches(c: Change, station: string, thread: number | null, session: string | null): boolean {
    return c.station === station && (c.thread !== null ? thread === c.thread : session === c.session);
  }

  static #matchesRow(c: Change, station: string, row: J): boolean {
    if (c.station !== station) return false;
    const thread = typeof get(row, "thread") === "number" ? (row.thread as number) : null;
    if (c.thread !== null) {
      if (thread === c.thread) return true;
      if (thread === null) {
        const origin = get(row, "origin");
        return typeof get(origin, "thread") === "number" && (get(origin, "thread") as number) === c.thread;
      }
      return false;
    }
    return get(row, "session") === c.session || get(row, "id") === c.session;
  }

  /// A station's row as the changes from here have it, oldest first (a copy when any applies).
  asChanging(station: string, row: J): J {
    this.#seen.changing.read(station);
    let out = row;
    for (const c of this.#changing) {
      if (c.restoreGuard || !Local.#matchesRow(c, station, row)) continue;
      if (out === row) out = { ...row };
      Object.assign(out, c.row);
    }
    return out;
  }

  /// The tags the changes from here put on a station's chats and its rows do not say yet, by thread, the latest
  /// asked winning (a chat whose station's tags no longer name what it shows).
  tagsChanging(station: string): Map<number, string[]> {
    this.#seen.changing.read(station);
    const out = new Map<number, string[]>();
    for (const c of this.#changing) {
      if (c.station !== station || c.restoreGuard || c.thread === null || !Array.isArray(c.row.tags)) continue;
      out.set(c.thread, (c.row.tags as unknown[]).filter((x): x is string => typeof x === "string"));
    }
    return out;
  }

  /// Whether a chat's page is being taken out of the archive (false) or put in it (true), from here.
  archivedChanging(station: string, thread: number | null, session: string | null): boolean | null {
    this.#seen.changing.read(station);
    const anchor = thread === null && session !== null && session !== "" ? this.#data.conversationOf(station, session) : session;
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (!c.restoreGuard && (Local.#matches(c, station, thread, session) || (anchor !== session && Local.#matches(c, station, thread, anchor))) && c.archived !== null) return c.archived;
    }
    return null;
  }

  restoring(station: string, row: J): boolean {
    this.#seen.changing.read(station);
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (!c.restoreGuard && Local.#matchesRow(c, station, row) && c.archived !== null) return c.archived === false;
    }
    return false;
  }

  /// Rows brought back by an undo, until the station lists them again.
  restoringRows(station: string): J[] {
    this.#seen.changing.read(station);
    const rows = new Map<string, J>();
    for (const c of this.#changing) {
      if (c.station !== station || c.restoreGuard || c.archived !== false || c.restore === undefined ||
          this.archivedChanging(station, c.thread, c.session) !== false) continue;
      rows.set(c.thread === null ? `s:${c.session}` : `t:${c.thread}`, c.restore);
    }
    return [...rows.values()];
  }

  /// The threads and sessions of a station's chats whose rows show otherwise here than their records say: changed or
  /// being archived from here (asChanging, beingArchived, restoring: matched by these), or made from a chat asked for
  /// here (pendingKey: its key here, by its session). What reads rows by their columns reads these apart, by their keys,
  /// as their lists read them (views.ts #chats, archive.ts). More than those may be named, never fewer.
  overlaid(station: string): { threads: number[]; sessions: string[] } {
    this.#seen.changing.read(station);
    this.#seen.pending.read();
    const threads: number[] = [];
    const sessions: string[] = [];
    const add = (thread: number | null, session: string | null) => {
      if (thread !== null) threads.push(thread);
      else if (session !== null) sessions.push(session);
    };
    for (const c of this.#changing) if (c.station === station && !c.restoreGuard) add(c.thread, c.session);
    for (const key of this.#pendingByStation.get(station) ?? []) {
      const chat = this.#pending.get(key);
      if (chat === undefined || !chat.made) continue;
      sessions.push(chat.made[0], key);
    }
    return { threads, sessions };
  }

  /// An archive whose station was not reached: held for it (Change `held`), the row out of the lists meanwhile.
  hold(id: number): void {
    const c = this.#changing.find((x) => x.id === id);
    if (c === undefined || c.held) return;
    c.held = true;
    this.#data.putLocal(CHANGING, c.station, String(id), c);
  }

  /// The archives held for a station (`hold`), oldest first.
  held(station: string): Change[] {
    return this.#changing.filter((c) => c.station === station && c.held === true && c.done === undefined);
  }

  /// The stations with archives held for them among what `db` kept (`opened`, until `clearOpenedFor`).
  heldStationsFor(db: AccountDb): string[] {
    const stations = new Set<string>();
    for (const [station] of this.#openedRows.get(db)?.changing ?? []) if (this.held(station).length > 0) stations.add(station);
    return [...stations];
  }

  /// An undo of an archive held for its station and not being asked of it now (`asking`): it goes here alone, as if it
  /// was never done, its station never told. Whether there was one.
  unhold(station: string, thread: number | null, session: string, asking: (id: number) => boolean): boolean {
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (c.station !== station || !c.held || c.done !== undefined || c.archived !== true || asking(c.id)) continue;
      if (!((thread !== null && c.thread === thread) || (session !== "" && c.session === session))) continue;
      this.#changing.splice(i, 1);
      this.#data.putLocal(CHANGING, station, String(c.id), undefined);
      this.#changed({ kind: "changing", station });
      return true;
    }
    return false;
  }

  /// A station no longer of its workspace (data.ts `retain`, which drops its rows of every table): what was done here
  /// to its chats goes, held archives too.
  forgetStation(station: string): void {
    this.movesCurrent(station);
    if (this.#movesAsked.delete(station)) this.#changed({ kind: "moveAsked", station });
    const before = this.#changing.length;
    for (let i = this.#changing.length - 1; i >= 0; i--) if (this.#changing[i].station === station) this.#changing.splice(i, 1);
    if (this.#changing.length !== before) this.#changed({ kind: "changing", station });
  }

  /// Changes not answered when the core last stopped: their answers will not come; refused, as they were. An archive
  /// held for its station stays held (`hold`).
  forgetUnanswered(): void {
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (c.done !== undefined || c.held) continue;
      this.#changing.splice(i, 1);
      this.#data.putLocal(CHANGING, c.station, String(c.id), undefined);
    }
  }

  /// Unanswered changing overlays stored in `db` alone (reuses `opened(db)` snapshot to avoid re-scanning SQLite).
  forgetUnansweredFor(db: AccountDb): void {
    const keys = new Set<string>();
    const snap = this.#openedRows.get(db);
    if (snap) {
      for (const [station, id] of snap.changing) keys.add(`${station}${SEP}${id}`);
    } else {
      for (const [station, id] of db.locals(CHANGING)) keys.add(`${station}${SEP}${id}`);
    }
    if (keys.size === 0) return;
    for (let i = this.#changing.length - 1; i >= 0; i--) {
      const c = this.#changing[i];
      if (c.done !== undefined || c.held || !keys.has(`${c.station}${SEP}${c.id}`)) continue;
      this.#changing.splice(i, 1);
      db.putLocal(CHANGING, c.station, String(c.id), undefined);
    }
  }

  // ── a chat that went to another station ──

  /// What was done here to the chat of `session` on `from` (its thread there `thread`) and is not confirmed yet, aimed
  /// at its copy on `to` (its thread there `there`; views/moved.ts): its outbox, the first messages sent to its agent, a
  /// chat asked for here that became it, its renames, pins, archives and the like laid over its row. What was aimed
  /// goes from there as it would have from here. The messages of its outbox to be sent: their ids.
  moved(from: string, session: string, thread: number | null, to: string, there: number | null): string[] {
    const sends: string[] = [];
    if (thread !== null && there !== null) {
      const list = this.#outbox.get(join([from, thread]));
      if (list !== undefined && list.length > 0) {
        this.#outboxPut(from, thread, []);
        this.#outboxPut(to, there, [...this.outbox(to, there), ...list]);
        for (const m of list) if (m.state === "sending" && (m.seq === undefined || m.seq === null)) sends.push(String(m.id));
        this.#changed({ kind: "outbox", station: from, thread });
        this.#changed({ kind: "outbox", station: to, thread: there });
      }
    }
    const k = this.#firstKey(from, session);
    const first = this.#firsts.get(k);
    if (first !== undefined) {
      const there_ = this.#firstKey(to, session);
      const was = this.#firsts.get(there_);
      this.#firsts.delete(k);
      this.#firsts.set(there_, was === undefined ? first : { ...was, queue: [...was.queue, ...first.queue] });
      this.#saveFirst(k);
      this.#saveFirst(there_);
      this.#changed({ kind: "first", station: from, key: session });
      this.#changed({ kind: "first", station: to, key: session });
    }
    for (const key of [...(this.#pendingByStation.get(from) ?? [])]) {
      const chat = this.#pending.get(key);
      if (chat === undefined || chat.made?.[0] !== session) continue;
      this.#setPending(key, { ...chat, station: to, made: there === null ? chat.made : [session, there] });
      this.#pendingDb.set(key, this.#data.of(to) ?? this.#pendingDb.get(key)!);
      this.#made.delete(join([from, session]));
      this.#made.set(join([to, session]), key);
      this.#savePending(key);
      this.#changed({ kind: "pending", key });
    }
    const of = (station: string, t: number | null, s: string) => station === from && (t !== null && thread !== null ? t === thread : s === session);
    let changing = false;
    for (const [i, c] of this.#changing.entries()) {
      if (!of(c.station, c.thread, c.session)) continue;
      const aimed: Change = { ...c, station: to, thread: c.thread !== null ? there : null };
      this.#changing[i] = aimed;
      this.#data.putLocal(CHANGING, from, String(c.id), undefined);
      this.#data.putLocal(CHANGING, to, String(c.id), aimed);
      changing = true;
    }
    if (changing) {
      this.#changed({ kind: "changing", station: from });
      this.#changed({ kind: "changing", station: to });
    }
    return sends;
  }

  /// The identity of an entry sent from here, once it arrived.
  remember(station: string, thread: number, seq: number, id: string): void {
    const k = join([station, thread, seq]);
    if (this.delivered.has(k)) return;
    this.delivered.set(k, id);
    if (this.delivered.size > 512) this.delivered.delete(this.delivered.keys().next().value!);
  }

  outgoing(station: string, thread: number, seq: number): string | undefined {
    return this.delivered.get(join([station, thread, seq]));
  }

  /// Dismisses a chat's failed migration notice locally (persisted in `AccountDb` meta until a newer `at` arrives).
  dismissMoveFailed(station: string, session: string, at: number): void {
    let bySession = this.#moveFailedDismissed.get(station);
    if (bySession === undefined) {
      bySession = new Map();
      this.#moveFailedDismissed.set(station, bySession);
    }
    const prev = bySession.get(session) ?? 0;
    if (at <= prev) return;
    bySession.set(session, at);
    const db = this.#data.of(station);
    if (db !== undefined) {
      let stations = this.#moveFailedDbStations.get(db);
      if (stations === undefined) {
        stations = new Set();
        this.#moveFailedDbStations.set(db, stations);
      }
      stations.add(station);
      if (!db.readOnly) {
        const entries: [string, string, number][] = [];
        for (const st of stations) {
          const map = this.#moveFailedDismissed.get(st);
          if (map === undefined) continue;
          for (const [sess, ts] of map) entries.push([st, sess, ts]);
        }
        entries.sort((a, b) => b[2] - a[2]);
        const kept = entries.slice(0, MOVE_FAILED_DISMISSED_LIMIT);
        if (kept.length < entries.length) {
          for (const st of stations) this.#moveFailedDismissed.delete(st);
          stations.clear();
          for (const [st, sess, ts] of kept) {
            let m = this.#moveFailedDismissed.get(st);
            if (m === undefined) {
              m = new Map();
              this.#moveFailedDismissed.set(st, m);
            }
            m.set(sess, ts);
            stations.add(st);
          }
        }
        db.setMeta(MOVE_FAILED_DISMISSED_META, JSON.stringify(kept));
      }
    }
    this.#changed({ kind: "moveFailed", station });
  }

  // The station can already own the move while its last progress still belongs to the previous connection.
  readonly #moveChecks = new Map<string, { sub: string; after: number }>();

  checkMoves(station: string): number {
    const sub = this.#data.of(station)?.sub;
    const after = ++this.#moveSeq;
    if (sub !== undefined) {
      this.#moveChecks.set(station, { sub, after });
      this.#changed({ kind: "moveAsked", station });
    }
    return after;
  }

  checkingMoves(station: string): boolean {
    this.#seen.moveAsked.read(station);
    return this.#moveChecks.has(station);
  }

  movesCurrent(station: string, began = this.#moveSeq): void {
    const check = this.#moveChecks.get(station);
    if (check === undefined || check.after > began) return;
    this.#moveChecks.delete(station);
    this.#changed({ kind: "moveAsked", station });
  }

  /// Sequence of the last acceptance or connection. A read can only confirm what preceded it.
  #moveSeq = 0;

  moveSequence(): number {
    return this.#moveSeq;
  }

  /// Discard only local acceptances belonging to the departing account. The new owner's overview stands on its own.
  forgetMoves(sub: string, workspace?: string): void {
    for (const [station, check] of this.#moveChecks) {
      if (check.sub === sub && (workspace === undefined || ofAddress(station) === workspace)) this.movesCurrent(station);
    }
    for (const [station, asked] of this.#movesAsked) {
      if (asked.sub !== sub || (workspace !== undefined && ofAddress(station) !== workspace)) continue;
      this.#movesAsked.delete(station);
      this.#changed({ kind: "moveAsked", station });
    }
  }

  askMove(station: string, sessions: string[], to: string, failedBefore: number): void {
    const sub = this.#data.of(station)?.sub;
    if (sub === undefined) return;
    const prior = this.#movesAsked.get(station);
    const bySession = prior?.sub === sub ? prior.sessions : new Map();
    this.#movesAsked.set(station, { sub, sessions: bySession });
    const accepted = { to, at: ++this.#moveSeq, failedBefore };
    for (const session of sessions) bySession.set(session, accepted);
    this.#changed({ kind: "moveAsked", station });
  }

  /// The move of `station`'s chat of `session` asked here (`askMove`), let go of: on handover.
  letGoMoveAsked(station: string, session: string): void {
    const bySession = this.#movesAsked.get(station)?.sessions;
    const asked = bySession?.get(session);
    if (bySession === undefined || asked === undefined) return;
    for (const [key, move] of bySession) if (move === asked) bySession.delete(key);
    if (bySession.size === 0) this.#movesAsked.delete(station);
    this.#changed({ kind: "moveAsked", station });
  }

  /// `station`'s overview read whole in a read begun at move sequence `began`: the moves asked here of its chats
  /// before it are let go of. A station lists each chat it took in its overview's `move.chats` from then on till it
  /// went or stayed, so that overview says them now: listed, its own word from now on; not listed, over. (A station from
  /// before lists none before its hand-over begins: none is held for it past this read.)
  confirmAsked(station: string, began: number): void {
    this.movesCurrent(station, began);
    const bySession = this.#movesAsked.get(station)?.sessions;
    if (bySession === undefined) return;
    let changed = false;
    for (const [session, asked] of [...bySession]) {
      if (asked.at > began) continue;
      bySession.delete(session);
      changed = true;
    }
    if (bySession.size === 0) this.#movesAsked.delete(station);
    if (changed) this.#changed({ kind: "moveAsked", station });
  }

  /// What `station`'s overview's move part `move` says of the moves asked here of its chats: one it lists moving is its
  /// word from now on, one failed past the failure said before it was asked is over; both let go of.
  overviewHeard(station: string, move: unknown): void {
    const bySession = this.#movesAsked.get(station)?.sessions;
    if (bySession === undefined) return;
    const listed = new Set<string>();
    for (const c of arr(get(move, "chats"))) for (const k of arr(get(c, "sessions"))) if (typeof k === "string") listed.add(k);
    const failedAt = new Map<string, number>();
    for (const f of arr(get(move, "failed"))) {
      const at = get(f, "at");
      if (typeof at !== "number") continue;
      for (const k of arr(get(f, "sessions"))) if (typeof k === "string" && at > (failedAt.get(k) ?? 0)) failedAt.set(k, at);
    }
    const settled = new Set<number>();
    for (const [session, asked] of bySession) {
      if (listed.has(session) || (failedAt.get(session) ?? 0) > asked.failedBefore) settled.add(asked.at);
    }
    if (settled.size === 0) return;
    for (const [session, asked] of bySession) if (settled.has(asked.at)) bySession.delete(session);
    if (bySession.size === 0) this.#movesAsked.delete(station);
    this.#changed({ kind: "moveAsked", station });
  }

  /// The move asked here (`askMove`) of the chat of any session in `keys` of `station`: the latest; null where none is.
  moveAsked(station: string, keys: readonly string[]): { to: string; at: number; failedBefore: number } | null {
    this.#seen.moveAsked.read(station);
    const bySession = this.#movesAsked.get(station)?.sessions;
    if (bySession === undefined) return null;
    let best: { to: string; at: number; failedBefore: number } | null = null;
    for (const k of keys) {
      const asked = k === "" ? undefined : bySession.get(k);
      if (asked !== undefined && (best === null || asked.at > best.at)) best = asked;
    }
    return best;
  }

  /// Whether any move of `station`'s chats is asked here (what a call's gate looks at before it reads which chat a call
  /// names).
  anyMoveAsked(station: string): boolean {
    this.#seen.moveAsked.read(station);
    return this.#movesAsked.has(station);
  }

  /// The moves asked here of `station`'s chats in words that change as they do (what a list's kept rows are made again
  /// by).
  movesAskedKey(station: string): string {
    this.#seen.moveAsked.read(station);
    const bySession = this.#movesAsked.get(station)?.sessions;
    return bySession === undefined ? "" : JSON.stringify([...bySession].map(([k, a]) => [k, a.to, a.at]));
  }

  /// Locally dismissed migration failure timestamps for `station`, keyed by session.
  moveFailedDismissed(station: string): ReadonlyMap<string, number> {
    this.#seen.moveFailed.read(station);
    return this.#moveFailedDismissed.get(station) ?? EMPTY_NUM_MAP;
  }
}

const EMPTY_NUM_MAP: ReadonlyMap<string, number> = new Map();

/// What an outbox entry sends to its station: its words, files and quotes, and the app it was sent from if said.
/// One whose words go as a file (`inlineUpload`, agy-file-input.ts) sends none of its own: its station keeps them in it.
export function sentAs(entry: J): J {
  const message: J = { text: typeof entry.inlineUpload === "string" ? "" : (entry.text ?? null), attachments: entry.attachments ?? null, quotes: entry.quotes ?? null };
  if (typeof entry.client === "string") message.client = entry.client;
  if (Array.isArray(entry.cc) && entry.cc.length > 0) message.cc = entry.cc;
  return message;
}
