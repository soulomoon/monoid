// A chat's request for a rig (a station that only runs tasks, 2026-11-10; as a vault's grant and a phone's are asked): an agent asks with
// `station_use {station, reason}`, a card in its chat asks the rig's person (whoever added it), and they approve it for this
// chat for a time (idle or fixed, a vault's timeouts) or refuse it, from their app. What they approve is signed with
// a key on their own lock (client/core-ts/src/rig-form.ts) and brought to the rig, which checks it itself: this
// station only carries it, and a grant it wrote for itself is none there. Approved while the rig is not reached, the
// grant is kept here and brought again: with a backoff, as the rig is next heard, answers station_list, or the chat asks
// again (rigs/module.ts, rigs/carry.ts).
//
// The rig says when a grant ends (its time up, idle, taken back); this station says it in the chat and to the agent.
import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "effect";
import { type GrantBody, type RevokeBody, type Signed, type Timeout, TIMEOUT_DEFAULT, latest, timeoutRefusal, wellFormed } from "../../../shared/rig-form.ts";
import { UNDECIDED, threadAddress } from "../agents/instructions.ts";
import { Fibers } from "../ops/fibers.ts";
import { CodedRefusal } from "../ops/notice-code.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { CARD_OCCUPIED, cardPlace, postCard } from "../sessions/card-place.ts";
import type { Hub } from "../sessions/hub.ts";
import { INTERNAL_CONNECT } from "../sessions/internal.ts";
import { ensureConversationChat } from "../sessions/lifecycle.ts";
import { starterOf } from "../sessions/starter.ts";
import type { PartCards } from "../sessions/system-cards.ts";
import type { CardOutcomeSaver } from "../store/card-outbox.ts";
import { STILLFAIL_SURFACE, type SessionThread } from "../store/store.ts";

type PostedCard = { thread: number; ts: string | null };

export type Status = "pending" | "granted" | "denied" | "ended";
export type RigRequest = {
  id: string; ws: string; session: string; chat: string;
  /// The rig, as it was named when asked, and its person.
  rig: string; rigName: string; owner: string; ownerEmail: string;
  reason: string;
  /// What the agent asked for (the person may sign another).
  timeout: Timeout;
  at: number; status: Status; why?: string;
  /// The chat's title and who started it, as the card said them (what is signed names them).
  title: string; by: string;
  /// What the person's device signed as it approved this, with their own lock as that device has it: brought to the
  /// rig, which alone checks it. Carried, not read, here.
  signed?: Signed<GrantBody>; chain?: unknown[];
  /// Whether the rig took the grant (false: approved, the rig not reached yet), and until when it holds there at the
  /// latest (unix seconds).
  delivered?: boolean; until?: number;
  /// Its agent was told the rig was away as it was approved (told once).
  toldAway?: boolean;
  /// One of the rig's devices alone (devices/), and its name as asked: none, the rig itself.
  device?: string; deviceName?: string;
  /// When a parent chat asks on behalf of a direct child chat: the parent session holding the approval card
  /// (`cardSession`), and the child chat's station id when the child lives on another station (`targetStation`).
  cardSession?: string; targetStation?: string;
  thread?: number; cardTs?: string;
};

export type DelegateAsk = {
  /// The parent chat session where the approval card is posted.
  cardSession: string;
  /// Child chat's station id when it lives on another station (omit for same-station child).
  targetStation?: string;
  /// Child chat's metadata when it lives on another station (loaded from the child station).
  targetInfo?: { chat: string; title: string; by: string };
};

const SCHEMA = `CREATE TABLE IF NOT EXISTS rig_requests (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  session TEXT NOT NULL,
  rig TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rig_requests_by_session ON rig_requests (session, status);
CREATE INDEX IF NOT EXISTS rig_requests_by_rig ON rig_requests (rig, status);
CREATE INDEX IF NOT EXISTS rig_requests_by_owner ON rig_requests (owner, status);
CREATE INDEX IF NOT EXISTS rig_requests_by_status_at ON rig_requests (status, json_extract(body, '$.at'));`;

/// The most a statement with its person's lock takes (bytes of JSON): a lock is a chain of a person's devices.
const SIGNED_MAX = 512 * 1024;
/// A request no one decided is let go after a day, as a vault's.
const PENDING_SECS = 86400;
/// How many requests past their day are let go a step (one read of `rig_requests_by_status_at` each).
const DUE_PAGE = 64;
/// A sweep one of whose requests could not be let go (its card's outcome not saved) is tried again after this.
const DUE_RETRY_MS = 60_000;

/// (a `CodedRefusal`: a refusal that knows its code, as `named` says `notTaken`; its message is the text alone)
export class Refused extends CodedRefusal {}

/// What it needs of the station: the chats (`hub`), the workspace's rigs, and how a statement reaches a rig.
export type RequestsDeps = {
  db: DatabaseSync;
  cardOutcomes?: CardOutcomeSaver;
  hub: {
    internal?: unknown;
    nextTs?: () => string;
    store: {
      getSession(key: string): { archivedAt?: number | null; createdBy?: string | null; ws: string | null } | null;
      starter(session: string): string | null;
      latestThread(session: string): SessionThread | null;
      latestThreadIfReady?(session: string): SessionThread | null | undefined;
      sessionThreadById(session: string, thread: number): SessionThread | null;
      homeChat?(session: string): { id: number; hiddenAt?: number | null } | null;
      manuallyArchived?(thread: number): boolean;
      joinThread?(thread: number, session: string, connect: string): void;
      pendingCardHeader(thread: number): [{ ts: string }, unknown] | null;
      pendingCardHeaderIfReady?(thread: number): [{ ts: string }, unknown] | null | undefined;
      insertMessage(m: Record<string, unknown>): number[];
      withdrawCard(agent: string, thread: number, ts: string): boolean;
      restateCard(agent: string, thread: number, ts: string, card: (was: any) => any): boolean;
      subscribe(f: (c: { type: string; key?: string; id?: number; ws?: string | null }) => void): void;
    };
    prepareLatestThreads?: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null;
    prepareCardPosts?: ((threads: readonly number[], signal?: AbortSignal) => Promise<void>) | null;
    chat(connect: string): { post(where: { channel: string; threadTs: string }, text: string, files: string[]): Promise<string> };
    shared(thread: number, n: number, session: string, text: string): void;
    notify(session: string, text: string): void;
    /// The email a platform said of a session's starter (hub.ts `memberEmailOf`, sessions/starter.ts).
    memberEmailOf?(session: string): string | null;
    /// The hub's clock: a pending request's day is waited on it (none: let go only as it is read).
    clock?: Clock.Clock;
    /// Told which rig cards still wait on a request here (sessions/system-cards.ts).
    systemCards?: PartCards;
  };
  /// The station's home workspace (sessions from before workspace membership was recorded), and its own id.
  home(): string | null;
  self(): string;
  /// The chat's current name, or null before it has one.
  title(r: { session: string; chat: string }): string | null;
  /// A grant brought to its rig: until when it holds there (unix seconds). Rejects with a `Refused` when the rig
  /// refused it (final), anything else when it was not reached.
  bring(r: RigRequest): Promise<{ until: number }>;
  /// A grant approved did not reach its rig this time: it is brought again later (rigs/carry.ts); `reached`: it did
  /// (the rig took or refused it).
  unreached?(r: RigRequest): void;
  reached?(r: RigRequest): void;
  /// A grant given back, or one taken back by its person, told to its rig (kept and told again when not reached).
  release(r: RigRequest, revoke: { signed: Signed<RevokeBody>; chain?: unknown[] } | null): void;
  now(): number;
  /// A request changed: who shows the rigs is told.
  told?(r: RigRequest): void;
  id?(): string;
};

/// Why a grant ended, in the station's language (`station.rig.ended.*`; `rigs/module.ts` words the rig's own reasons).
export const endedWhy = (why: "archived" | "unattended" | "expired" | "idle" | "revoked" | "released" | "closed" | "over"): string => tr(stationLang(), `station.rig.ended.${why}`);

export class RigRequests {
  readonly #d: RequestsDeps;
  /// The grants being brought to their rigs now, by request: one brought again meanwhile waits for the same.
  readonly #bringing = new Map<string, Promise<boolean>>();
  readonly #fibers: Fibers | null;
  /// The day of the request pending longest, waited on: when it ends (ms) and how it is called off.
  #due: { at: number; cancel: () => void } | null = null;
  /// Letting go those past their day (each settled re-arms after, not as it goes).
  #sweeping = false;

  constructor(d: RequestsDeps) {
    this.#d = d;
    d.db.exec(SCHEMA);
    d.hub.store.subscribe((c) => {
      if ((c.type === "sessionRemoved" || c.type === "session") && typeof c.key === "string" && this.#gone(c.key)) {
        for (const r of this.#bySession(c.key)) {
          if (r.targetStation === undefined) this.#end(r, endedWhy("archived"), true, false);
        }
        // Pending delegated requests whose parent card-holder chat was archived can no longer be approved there.
        for (const r of this.#load("SELECT body FROM rig_requests WHERE status = 'pending' AND json_extract(body, '$.cardSession') = ? LIMIT 64", c.key)) {
          this.#end(r, endedWhy("archived"), false, false);
        }
      }
    });
    this.#fibers = d.hub.clock === undefined ? null : new Fibers("rig requests", d.hub.clock);
    // (a card waits while its request is asked, or approved and not yet settled: `decide` before `deliver` settles it)
    d.hub.systemCards?.holds("rig", (card) => {
      const r = this.get(card.request.id);
      return r !== null && (r.status === "pending" || (r.status === "granted" && r.delivered !== true && r.toldAway !== true));
    });
    // (once the station has taken up what the process before left: those past their day let go quietly, then armed)
    if (d.hub.systemCards) d.hub.systemCards.onStart(() => this.#letGo());
    else this.#arm();
  }

  /// The day of the request pending longest waited on, so one nobody reads is let go as it ends (its card closed,
  /// its agent told), not left waiting for ever. (Its first sweep runs after the constructor: what `told` reaches may
  /// not be there before.)
  #arm(retry = 0): void {
    if (this.#fibers === null || this.#sweeping || this.#d.hub.systemCards?.started === false) return;
    const row = this.#d.db.prepare("SELECT json_extract(body, '$.at') AS at FROM rig_requests WHERE status = 'pending' ORDER BY json_extract(body, '$.at') LIMIT 1").get() as { at: unknown } | undefined;
    // (an `at` that is no number: let go at once, as #live does)
    const at = row === undefined ? null : Math.max(((typeof row.at === "number" && Number.isFinite(row.at) ? row.at : 0) + PENDING_SECS) * 1000, this.#d.now() + retry);
    if (this.#due !== null && this.#due.at === at) return;
    this.#due?.cancel();
    this.#due = null;
    if (at === null) return;
    // timer: a deadline (a pending request's 24 h)
    const cancel = this.#fibers.after(at - this.#d.now(), () => {
      this.#due = null;
      this.#letGo();
    });
    this.#due = { at, cancel };
  }

  /// The requests past their day let go (`#live`), a page at a time; then the next day waited on.
  #letGo(): void {
    let failed = false;
    this.#sweeping = true;
    try {
      this.#sweep(() => (failed = true));
    } finally {
      this.#sweeping = false;
    }
    this.#arm(failed ? DUE_RETRY_MS : 0);
  }

  #sweep(failed: () => void): void {
    for (;;) {
      const rows = this.#load(
        "SELECT body FROM rig_requests WHERE status = 'pending' AND json_extract(body, '$.at') <= ? ORDER BY json_extract(body, '$.at') LIMIT ?",
        this.#secs() - PENDING_SECS, DUE_PAGE,
      );
      let gone = 0;
      for (const r of rows) {
        try {
          if (!this.#live(r)) gone++;
        } catch {
          failed();
        }
      }
      if (rows.length < DUE_PAGE || gone === 0) break;
    }
  }

  /// Stops waiting on the requests' days.
  async close(): Promise<void> {
    this.#due = null;
    await this.#fibers?.close();
  }

  #secs(): number {
    return Math.floor(this.#d.now() / 1000);
  }

  #gone(session: string): boolean {
    const row = this.#d.hub.store.getSession(session);
    return row === null || row.archivedAt != null;
  }

  #save(r: RigRequest) {
    this.#d.db
      .prepare("INSERT INTO rig_requests (id, ws, session, rig, owner, status, body) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET status = excluded.status, body = excluded.body")
      .run(r.id, r.ws, r.session, r.rig, r.owner, r.status, JSON.stringify(r));
  }

  #load(sql: string, ...args: (string | number)[]): RigRequest[] {
    return (this.#d.db.prepare(sql).all(...args) as { body: string }[]).map((row) => JSON.parse(row.body) as RigRequest);
  }

  get(id: string): RigRequest | null {
    return this.#load("SELECT body FROM rig_requests WHERE id = ?", id)[0] ?? null;
  }

  #bySession(session: string): RigRequest[] {
    return this.#load("SELECT body FROM rig_requests WHERE session = ? AND status IN ('pending', 'granted')", session);
  }

  /// A pending request nobody decided within a day is let go as it is read or its day ends (`#arm`); a granted one past
  /// its last second ended.
  #live(r: RigRequest): boolean {
    const now = this.#secs();
    if (r.status === "pending" && now - r.at >= PENDING_SECS) {
      this.#end(r, endedWhy("unattended"), false);
      return false;
    }
    if (r.status === "granted" && r.signed !== undefined && r.signed.body.exp <= now) {
      this.#end(r, endedWhy("expired"), false);
      return false;
    }
    return r.status === "pending" || r.status === "granted";
  }

  /// A chat's requests for `rig` (or, `device` named, for that device of it alone) still open (asked, or granted).
  of(session: string, rig: string, device?: string, targetStation?: string): RigRequest[] {
    const wantStation = targetStation ?? "";
    return this.#bySession(session).filter((r) => r.rig === rig && r.device === device && (r.targetStation ?? "") === wantStation && this.#live(r));
  }

  /// The requests of a workspace's rig still open, every chat's (who lists the rig shows them).
  ofRig(ws: string, rig: string): RigRequest[] {
    return this.#load("SELECT body FROM rig_requests WHERE rig = ? AND status IN ('pending', 'granted')", rig).filter((r) => r.ws === ws && this.#live(r));
  }

  /// The granted ones the rig has not taken yet (it was away as they were approved).
  undelivered(ws: string, rig: string): RigRequest[] {
    return this.ofRig(ws, rig).filter((r) => r.status === "granted" && r.delivered !== true);
  }

  /// station_use: a request asked in the session's chat, of the rig's person; not waited for (the agent's turn goes on),
  /// its decision told to the session. One already open for the rig is said again, not asked twice; one approved that
  /// has not reached the rig yet is brought to it again first (the agent asking is a sign it is wanted now).
  async ask(session: string, rig: { id: string; name: string; owner: string; owner_email: string }, ws: string, reason: string, timeout: Timeout | undefined, signal?: AbortSignal, device?: { id: string; name: string }, delegate?: DelegateAsk): Promise<RigRequest> {
    signal?.throwIfAborted();
    const cardSession = delegate?.cardSession ?? session;
    const targetStation = delegate?.targetStation;
    if (this.#gone(cardSession)) throw new Refused("this chat is archived or gone");
    if (targetStation === undefined && this.#gone(session)) throw new Refused("this chat is archived or gone");
    const open = this.of(session, rig.id, device?.id, targetStation)[0];
    if (open !== undefined && open.status === "granted" && open.delivered !== true) {
      await this.deliver(open);
      return this.get(open.id) ?? open;
    }
    if (open !== undefined) return open;
    if (reason.trim() === "") throw new Refused(device === undefined ? "say what you will run on that station and why (reason)" : "say what you will do with the device and why (reason)");
    if (timeout !== undefined) {
      const why = timeoutRefusal(timeout);
      if (why !== null) throw new Refused(why);
    }
    let thread: SessionThread | null;
    const prepare = this.#d.hub.prepareLatestThreads;
    const ready = this.#d.hub.store.latestThreadIfReady;
    if (prepare && ready) {
      const needPrepare = targetStation === undefined && cardSession !== session ? [cardSession, session] : [cardSession];
      const missing = needPrepare.filter((s) => ready.call(this.#d.hub.store, s) === undefined);
      if (missing.length > 0) {
        await prepare(missing, signal);
        signal?.throwIfAborted();
        if (this.#gone(cardSession) || (targetStation === undefined && this.#gone(session))) throw new Refused("this chat is archived or gone");
        return this.ask(session, rig, ws, reason, timeout, signal, device, delegate);
      }
      thread = ready.call(this.#d.hub.store, cardSession) ?? null;
    } else thread = this.#d.hub.store.latestThread(cardSession);
    if (thread === null) throw new Refused("this session has no chat to ask in");
    let targetChat: string;
    let targetTitle: string;
    let targetBy: string;
    if (targetStation !== undefined) {
      targetChat = delegate?.targetInfo?.chat || session;
      targetTitle = delegate?.targetInfo?.title || "";
      targetBy = delegate?.targetInfo?.by || starterOf(this.#d.hub, cardSession) || "";
    } else if (cardSession !== session) {
      const childThread = (ready ? ready.call(this.#d.hub.store, session) : this.#d.hub.store.latestThread(session)) ?? null;
      targetChat = childThread !== null ? threadAddress(childThread.thread.channel, childThread.thread.threadTs) : session;
      targetTitle = this.#d.title({ session, chat: targetChat }) ?? "";
      targetBy = starterOf(this.#d.hub, session) ?? starterOf(this.#d.hub, cardSession) ?? "";
    } else {
      targetChat = threadAddress(thread.thread.channel, thread.thread.threadTs);
      targetTitle = this.#d.title({ session, chat: targetChat }) ?? "";
      targetBy = starterOf(this.#d.hub, session) ?? "";
    }
    const r: RigRequest = {
      id: this.#d.id?.() ?? `r_${this.#d.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      ws, session, chat: targetChat, rig: rig.id, rigName: rig.name, owner: rig.owner, ownerEmail: rig.owner_email.toLowerCase(), reason: reason.trim(),
      timeout: timeout ?? TIMEOUT_DEFAULT, at: this.#secs(), status: "pending",
      title: targetTitle, by: targetBy,
      ...(device !== undefined ? { device: device.id, deviceName: device.name } : {}),
      ...(cardSession !== session ? { cardSession } : {}),
      ...(targetStation !== undefined ? { targetStation } : {}),
    };
    this.#save(r);
    this.#arm();
    const posted = await this.#post(cardSession, thread, r, signal);
    if (posted.ts !== null) {
      const current = this.get(r.id);
      if (current !== null && current.status === "pending") {
        current.thread = posted.thread;
        current.cardTs = posted.ts;
        this.#save(current);
        r.thread = posted.thread;
        r.cardTs = posted.ts;
      }
    }
    const latest = this.get(r.id) ?? r;
    this.#d.told?.(latest);
    return latest;
  }

  /// Adopt a grant signed on a parent station for a local child session and bring it to the rig from here.
  async adopt(input: {
    id: string; ws: string; session: string; chat: string; rig: string; rigName: string; owner: string; ownerEmail: string;
    reason: string; timeout: Timeout; at: number; title: string; by: string; signed: Signed<GrantBody>; chain?: unknown[];
  }): Promise<RigRequest> {
    if (this.#gone(input.session)) throw new Refused("this chat is archived or gone");
    if (JSON.stringify([input.signed, input.chain ?? null]).length > SIGNED_MAX) throw new Refused("not a rig's grant");
    const existing = this.get(input.id);
    if (existing !== null) {
      if (existing.ws !== input.ws || existing.session !== input.session || existing.rig !== input.rig) {
        throw new Refused("grant id belongs to another request");
      }
      if (existing.status === "granted" && existing.delivered !== true) {
        await this.deliver(existing);
        return this.get(existing.id) ?? existing;
      }
      return existing;
    }
    const alreadyGranted = this.of(input.session, input.rig).find((r) => r.status === "granted");
    if (alreadyGranted !== undefined) {
      throw new Refused(`child chat already holds grant ${alreadyGranted.id}`);
    }
    const r: RigRequest = {
      id: input.id, ws: input.ws, session: input.session, chat: input.chat,
      rig: input.rig, rigName: input.rigName, owner: input.owner, ownerEmail: input.ownerEmail.toLowerCase(),
      reason: input.reason, timeout: input.timeout, at: input.at, status: "granted",
      title: input.title, by: input.by, signed: input.signed,
      ...(Array.isArray(input.chain) ? { chain: input.chain } : {}),
      delivered: false,
    };
    this.#save(r);
    await this.deliver(r);
    return this.get(r.id) ?? r;
  }

  /// The session's still.fail home chat, created on demand when a rig request starts from an external surface
  /// (Feishu, Slack, group, Comma), so opening the chat in the still.fail app shows the interactive approval card
  /// immediately. Returns null when internal chat is unavailable, the session has ended, or its home chat is hidden.
  #appCardThread(session: string, decider: string | undefined): SessionThread | null {
    const hub = this.#d.hub;
    if (!hub.internal) return null;
    const row = hub.store.getSession(session);
    if (row === null || row.archivedAt != null) return null;
    const creator = row.createdBy || decider?.trim().toLowerCase() || "";
    const home = ensureConversationChat(hub as unknown as Hub, session, creator, null);
    if (home.hiddenAt != null || hub.store.manuallyArchived?.(home.id)) return null;
    const joined = hub.store.sessionThreadById(session, home.id);
    if (joined !== null) return joined;
    hub.store.joinThread?.(home.id, session, INTERNAL_CONNECT);
    return { connect: INTERNAL_CONNECT, thread: home };
  }

  async #post(session: string, thread: SessionThread, r: RigRequest, signal?: AbortSignal): Promise<PostedCard> {
    const stillfail = thread.thread.surface === STILLFAIL_SURFACE;
    const whose = r.ownerEmail || r.owner;
    const lang = stationLang();
    const delegated = r.cardSession !== undefined && r.cardSession !== r.session;
    const title = r.device === undefined
      ? (delegated
        ? tr(lang, "station.rig.card.titleRigForChild", { child: r.title || r.session, rig: r.rigName, reason: r.reason })
        : tr(lang, "station.rig.card.titleRig", { rig: r.rigName, reason: r.reason }))
      : tr(lang, "station.rig.card.titleDevice", { device: r.deviceName ?? r.device, rig: r.rigName, reason: r.reason });
    const card = {
      type: "options",
      options: [{ label: tr(lang, "station.rig.card.allow"), detail: tr(lang, r.device === undefined ? "station.rig.card.allowRigDetail" : "station.rig.card.allowDeviceDetail"), recommended: true }, { label: tr(lang, "station.rig.card.deny"), detail: tr(lang, "station.rig.card.denyDetail") }],
      assignee: r.ownerEmail,
      // The request as the app draws it, with what its person's device signs to approve it; its outcome added
      // once decided.
      rig: {
        request: r.id, rig: r.rig, name: r.rigName, owner: r.owner, reason: r.reason, timeout: r.timeout, ws: r.ws, station: r.targetStation ?? this.#d.self(), session: r.session, chat: r.chat, title: r.title, by: r.by,
        ...(r.targetStation !== undefined ? { targetStation: r.targetStation } : {}),
        ...(r.device !== undefined ? { device: r.device, deviceName: r.deviceName ?? "" } : {}),
      },
    };
    if (stillfail) {
      const ts = await postCard(this.#d.hub, session, thread, title, card, null, undefined, signal);
      return { thread: thread.thread.id, ts };
    }
    const notice = [title, tr(lang, "station.rig.card.hintOwner", { owner: whose })].join("\n\n");
    await postCard(this.#d.hub, session, thread, notice, null, null, undefined, signal);
    if (this.get(r.id)?.status !== "pending") {
      return { thread: thread.thread.id, ts: null };
    }
    const appThread = this.#appCardThread(session, r.ownerEmail);
    if (appThread === null) {
      return { thread: thread.thread.id, ts: null };
    }
    const ts = await postCard(this.#d.hub, session, appThread, title, card, null, undefined, signal);
    return { thread: appThread.thread.id, ts };
  }

  #outcome(r: RigRequest): Record<string, unknown> {
    return {
      status: r.status, ...(r.why ? { why: r.why } : {}),
      ...(r.status === "granted" ? { timeout: r.signed?.body.timeout ?? r.timeout, delivered: r.delivered === true, ...(r.until !== undefined ? { until: r.until } : {}) } : {}),
    };
  }

  #saveAndRestate(r: RigRequest, close: boolean) {
    const cardAgent = r.cardSession ?? r.session;
    if (r.thread !== undefined && r.cardTs !== undefined && this.#d.cardOutcomes) {
      this.#d.cardOutcomes.save({ thread: r.thread, ts: r.cardTs, agent: cardAgent, field: "rig", close, outcome: this.#outcome(r) }, () => this.#save(r));
      return;
    }
    this.#save(r);
    if (r.thread !== undefined && r.cardTs !== undefined) {
      if (close) this.#d.hub.store.withdrawCard(cardAgent, r.thread, r.cardTs);
      const outcome = this.#outcome(r);
      this.#d.hub.store.restateCard(cardAgent, r.thread, r.cardTs, (card) => ({ ...card, rig: { ...card?.rig, outcome } }));
    }
  }

  /// Whether the request's card still waits in its chat; null on a surface without one.
  cardPending(r: RigRequest): boolean | null {
    const place = cardPlace(this.#d.hub.store, r.cardSession ?? r.session, r.thread, r.cardTs);
    if (place === undefined || place === null) return null;
    if (place.state === "other") throw new Refused(CARD_OCCUPIED);
    return place.state === "same";
  }

  /// The rig's person (`sub`) decides request `id`: `signed` (with their lock, `chain`) grants it, none refuses it.
  /// Why it is not taken, or null. Granted, it is brought to the rig at once (`delivered` says whether it got there).
  async decide(sub: string, id: string, workspace: string, signed: unknown, chain: unknown): Promise<string | null> {
    const r = this.get(id);
    if (r === null || r.ws !== workspace) return "no such request";
    if (r.owner !== sub) return "only the rig's owner decides who uses it";
    if (r.status !== "pending") return `the request is ${r.status} already`;
    if (signed === undefined || signed === null) {
      this.#settle(r, "denied");
      return null;
    }
    if (r.targetStation === undefined && this.#gone(r.session)) return "the chat is archived";
    if (!wellFormed("grant", signed) || JSON.stringify([signed, chain ?? null]).length > SIGNED_MAX) return "not a rig's grant";
    const s = signed as Signed<GrantBody>;
    const b = s.body;
    const expectedStation = r.targetStation ?? this.#d.self();
    if (r.targetStation !== undefined && b.station === this.#d.self() && b.station !== r.targetStation) {
      return "your app version does not support approving cross-station child rig requests yet: update the app and try again";
    }
    if (b.sub !== sub || b.ws !== r.ws || b.rig !== r.rig || b.station !== expectedStation || b.session !== r.session || b.chat !== r.chat || b.request !== r.id || b.title !== r.title || b.by !== r.by || b.device !== r.device) return "signed for something else than this request";
    if (b.exp > latest(b.at, b.timeout)) return "signed for longer than its timeout";
    if (b.exp <= this.#secs()) return "the grant has expired";
    r.signed = s;
    if (Array.isArray(chain)) r.chain = chain;
    r.delivered = false;
    r.status = "granted";
    this.#save(r);
    await this.deliver(r);
    return null;
  }

  /// A granted request brought to its rig. Taken: its agent told it may use the rig. Refused there (what was signed
  /// does not hold for the rig): the request ends as refused, with why. Not reached: it waits, its agent told so once,
  /// and is brought again later (`unreached`). Whether the rig was reached (it took or refused it). One brought while
  /// it is being brought already waits for that, so the rig is not asked twice at once nor the agent told twice.
  deliver(given: RigRequest): Promise<boolean> {
    let going = this.#bringing.get(given.id);
    if (going === undefined) {
      going = this.#deliver(given).finally(() => this.#bringing.delete(given.id));
      this.#bringing.set(given.id, going);
    }
    return going;
  }

  async #deliver(given: RigRequest): Promise<boolean> {
    const reached = await this.#bringOnce(given);
    if (reached) this.#d.reached?.(given);
    return reached;
  }

  async #bringOnce(given: RigRequest): Promise<boolean> {
    let r = given;
    try {
      const { until } = await this.#d.bring(r);
      const now = this.get(r.id);
      if (now === null || now.status !== "granted" || now.delivered === true) return true;
      r = now;
      r.delivered = true;
      r.until = until;
      this.#settle(r, "granted");
      return true;
    } catch (error) {
      const now = this.get(r.id);
      if (now === null || now.status !== "granted" || now.delivered === true) return error instanceof Refused;
      r = now;
      if (error instanceof Refused) {
        r.why = tr(stationLang(), "station.rig.refused", { said: error.message });
        delete r.signed;
        delete r.chain;
        this.#settle(r, "denied");
        return true;
      }
      // Not reached: said once, as it was approved; brought again later (with a backoff, or as the rig is heard).
      if (r.toldAway !== true) {
        r.toldAway = true;
        this.#settle(r, "granted");
      }
      this.#d.unreached?.(r);
      return false;
    }
  }

  /// The rig's person takes a grant (signed: the rig takes it back on that) or a request still asked (no signature
  /// needed to refuse) of their rig back.
  revoke(sub: string, id: string, workspace: string, signed: unknown, chain: unknown): string | null {
    const r = this.get(id);
    if (r === null || r.ws !== workspace) return "no such request";
    if (r.owner !== sub) return "only the rig's owner takes a grant of it back";
    if (r.status === "pending") {
      r.why = tr(stationLang(), "station.rig.ownerDenied");
      this.#settle(r, "denied");
      return null;
    }
    if (r.status !== "granted") return `the request is ${r.status} already`;
    if (!wellFormed("revoke", signed)) return "not a rig's revoke";
    const s = signed as Signed<RevokeBody>;
    if (s.body.sub !== sub || s.body.ws !== r.ws || s.body.rig !== r.rig || s.body.request !== r.id) return "signed for something else than this grant";
    this.#end(r, endedWhy("revoked"), false, true, { signed: s, ...(Array.isArray(chain) ? { chain } : {}) });
    return null;
  }

  /// The chat's agent is done with the rig (`station_use {done: true}`): its grant, or a request still asked, ends.
  /// `device`: that device's alone (undefined: the rig's, with no device; null: either; "*": any device's, none of a
  /// rig itself).
  release(session: string, rig: string | null, device: string | null | undefined = null, targetStation?: string, tell = true): RigRequest[] {
    const wantStation = targetStation ?? "";
    const ended = this.#bySession(session).filter((r) => (r.targetStation ?? "") === wantStation && (rig === null || r.rig === rig) && (device === null || (device === "*" ? r.device !== undefined : r.device === device)) && this.#live(r));
    for (const r of ended) this.#end(r, endedWhy("released"), tell, false);
    return ended;
  }

  /// End one specific open request by id (used by `rig.delegate.release` so sibling grants of the same rig stay untouched).
  releaseById(session: string, id: string, targetStation?: string, tell = true): RigRequest | null {
    const r = this.get(id);
    const wantStation = targetStation ?? "";
    if (r === null || r.session !== session || (r.targetStation ?? "") !== wantStation || !this.#live(r)) return null;
    this.#end(r, endedWhy("released"), tell, false);
    return r;
  }

  /// All open requests of `session` for `rig` (or all rigs when `rig === null`) scoped to `targetStation`.
  openOf(session: string, rig: string | null, device: string | null | undefined = null, targetStation?: string): RigRequest[] {
    const wantStation = targetStation ?? "";
    return this.#bySession(session).filter((r) => (r.targetStation ?? "") === wantStation && (rig === null || r.rig === rig) && (device === null || (device === "*" ? r.device !== undefined : r.device === device)) && this.#live(r));
  }

  /// The rig says a grant ended there (`why`: its time up, idle, taken back), or no longer lists one this station
  /// brought it.
  endedThere(id: string, why: string): void {
    const r = this.get(id);
    if (r === null || r.status !== "granted" || r.delivered !== true) return;
    this.#end(r, why, false);
  }

  /// The rig's own word on a grant it holds: until when, if the chat uses it no more.
  heldThere(id: string, until: number): void {
    const r = this.get(id);
    if (r === null || r.status !== "granted" || r.delivered !== true || r.until === until) return;
    r.until = until;
    this.#saveAndRestate(r, false);
    this.#d.told?.(r);
  }

  /// `tell`: whether the rig is told (it is not when it said so itself). `revoke`: what its person signed taking it back.
  #end(r: RigRequest, why: string, tell: boolean, notify = true, revoke: { signed: Signed<RevokeBody>; chain?: unknown[] } | null = null) {
    if (r.status !== "granted" && r.status !== "pending") return;
    const was = r.status;
    r.why = why;
    if (was === "granted" && (tell || revoke !== null)) this.#d.release(r, revoke);
    this.#settle(r, was === "pending" ? "denied" : "ended", notify);
  }

  #settle(r: RigRequest, status: Status, notify = true) {
    r.status = status;
    if (status === "ended" || status === "denied") {
      delete r.signed;
      delete r.chain;
    }
    this.#saveAndRestate(r, true);
    if (notify && !this.#d.hub.systemCards?.quiet) {
      if (r.targetStation === undefined) {
        try {
          this.#d.hub.notify(r.session, said(r));
        } catch {
          // The session is gone: nobody to tell.
        }
      }
      if (r.cardSession !== undefined && r.cardSession !== r.session) {
        try {
          this.#d.hub.notify(r.cardSession, saidForParent(r));
        } catch {
          // The parent session is gone: nobody to tell.
        }
      }
    }
    this.#d.told?.(r);
    this.#arm();
  }
}

/// How long a timeout is, in words an agent reads.
export function lasting(t: Timeout): string {
  const minutes = t.seconds / 60;
  const span = minutes % 1440 === 0 ? `${minutes / 1440} d` : minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
  return t.kind === "idle" ? `until this chat has used it for nothing for ${span} (a task of yours still running there is use)` : `for ${span}`;
}

/// What the parent chat is told when a request it made on behalf of a child chat settles.
export function saidForParent(r: RigRequest): string {
  const child = r.title ? `“${r.title}” (${r.session})` : r.session;
  const whose = r.ownerEmail || r.owner;
  switch (r.status) {
    case "granted":
      if (r.delivered !== true) return `Your request ${r.id} for child chat ${child} to use ${r.rigName} was approved by ${whose}, but could not be delivered yet: it will be delivered automatically when reachable.`;
      return `Your request ${r.id} for child chat ${child} to use ${r.rigName} was granted by ${whose} (${lasting(r.signed?.body.timeout ?? r.timeout)}): that child chat can now use ${r.rigName}.`;
    case "denied":
      return `Your request ${r.id} for child chat ${child} to use ${r.rigName} was refused${r.why ? ` (${r.why})` : ""}.`;
    case "ended":
      return `The grant ${r.id} for child chat ${child} to use ${r.rigName} ended (${r.why ?? "ended"}).`;
    default:
      return `Your request ${r.id} for child chat ${child} to use ${r.rigName} waits for its owner ${whose} to approve it on the card in your chat. ${UNDECIDED}`;
  }
}

/// What the agent is told of its request.
export function said(r: RigRequest): string {
  const whose = r.ownerEmail || r.owner;
  if (r.device !== undefined) return deviceSaid(r, whose);
  switch (r.status) {
    case "granted":
      if (r.delivered !== true) return `Your request ${r.id} for the tasks-only station ${r.rigName} was approved by ${whose}, but it is not reached now: the grant is brought to it when it is back, and you are told then. Do not ask again.`;
      return `Your request ${r.id} for the tasks-only station ${r.rigName} was granted by ${whose} (${lasting(r.signed?.body.timeout ?? r.timeout)}): use it as any station, by its name, with station_task, station_file, peer_forward and secret_use's station. Done with it, call station_use with done: true.`;
    case "denied":
      return `Your request ${r.id} for the tasks-only station ${r.rigName} was refused${r.why ? ` (${r.why})` : ""}.`;
    case "ended":
      return `Your grant ${r.id} of the tasks-only station ${r.rigName} ended (${r.why ?? "ended"}): what this chat ran there was stopped, and it takes nothing more from this chat. What a task left there (its log, files to bring back) is still read with station_task and station_file. Ask again with station_use if it is still needed.`;
    default:
      return `Your request ${r.id} for the tasks-only station ${r.rigName} waits for its owner ${whose} to approve it on the card in your chat. ${UNDECIDED}`;
  }
}

/// What the agent is told of its request for one of a rig's devices.
function deviceSaid(r: RigRequest, whose: string): string {
  const what = `the device ${r.deviceName ?? r.device} (on the tasks-only station ${r.rigName})`;
  switch (r.status) {
    case "granted":
      if (r.delivered !== true) return `Your request ${r.id} for ${what} was approved by ${whose}, but that station is not reached now: the grant is brought to it when it is back, and you are told then. Do not ask again.`;
      return `Your request ${r.id} for ${what} was granted by ${whose} (${lasting(r.signed?.body.timeout ?? r.timeout)}): call device_use again with the device for where it is reached here. Done with it, call device_use with done: true.`;
    case "denied":
      return `Your request ${r.id} for ${what} was refused${r.why ? ` (${r.why})` : ""}.`;
    case "ended":
      return `Your grant ${r.id} of ${what} ended (${r.why ?? "ended"}): its port here is closed. Ask again with device_use if it is still needed.`;
    default:
      return `Your request ${r.id} for ${what} waits for its owner ${whose} to approve it on the card in your chat. ${UNDECIDED}`;
  }
}
