// A system card (a login, a vault's secret, a password, a rig, a sign-in, a phone, a plugin install: store/card-kinds.ts,
// the last asked only by the Pion station, whose `host_plugins` holds them) waits on a
// request this station holds, and on nothing else: a person's message never closes it. So each one waiting
// (pending_system_cards) must have its request still waiting here, or it waits for ever and its chat with it (a blue
// dot nobody can take away, 2026-12-07: login cards eleven days old, their logins gone with a restart). Each part that
// holds such requests says which of its cards still wait (`holds`); the cards whose request does not are closed here:
// once the station has taken up what the process before left (`start`, after `hub.takeUp`), quietly (none of those
// chats is woken: what was left days ago is no one's to answer now), then each part's deadlines begin (`onStart`); and
// for a chat that came from another station (its requests stayed there), its agent told. A request settling closes
// its own card as before; this only closes those nothing else will. Mirrored by the Pion station's host_sessions
// `system_cards.pion`.
import { log } from "../ops/log.ts";
import type { Store } from "../store/store.ts";

export type SystemCardKind = "login" | "vault" | "password" | "rig" | "signin" | "adb" | "plugin";
export const SYSTEM_CARD_KINDS: readonly SystemCardKind[] = ["login", "vault", "password", "rig", "signin", "adb", "plugin"];

/// What a system card names: its kind, the request (the login's id, a request's id), and for a login the station it runs
/// on when that is another one (`station`, its id). Null: no system card.
export type CardRequest = { kind: SystemCardKind; id: string; station?: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function cardRequest(card: unknown): CardRequest | null {
  if (!isObject(card)) return null;
  if (card.type === "login") {
    if (typeof card.login !== "string") return null;
    return { kind: "login", id: card.login, ...(typeof card.station === "string" && card.station !== "" ? { station: card.station } : {}) };
  }
  for (const kind of ["vault", "password", "rig", "adb", "plugin"] as const) {
    const of = card[kind];
    if (isObject(of)) return typeof of.request === "string" ? { kind, id: of.request } : { kind, id: "" };
  }
  if (isObject(card.signin)) return { kind: "signin", id: typeof card.signin.id === "string" ? card.signin.id : "" };
  return null;
}

/// A card waiting, as `holds` is asked of it.
export type WaitingCard = { thread: number; n: number; ts: string | null; author: string; at: number; request: CardRequest };

/// A card left this long (ms) or more is closed with no word to its agent as the station starts (`start`): one posted
/// since may have its agent waiting on it (a login started minutes before a restart).
export const QUIET_AFTER_MS = 86_400_000;

/// Whether the request a card names still waits here: `true` keeps the card, `false` closes it.
export type Holds = (card: WaitingCard) => boolean;

/// What a part holding requests is given of SystemCards.
export type PartCards = Pick<SystemCards, "holds" | "onStart" | "started" | "quiet" | "settle">;

/// How many waiting cards are looked at a step (one read of the store's index each).
export const PAGE = 64;

/// Whether plugin install ask `id` still waits in this store (`plugin_asks`, made and answered by the Pion station's
/// host_plugins): pending and not past its time. The Node station answers no ask, but holds what one left in the same
/// store as the engines hand it to each other; a chat handed in from another station has no row here and its card is
/// closed, its agent told. A store with no such table holds none.
export function pluginAskWaits(store: Store, id: string): boolean {
  if (id === "") return false;
  try {
    const row = store.db.prepare("SELECT status, expires_at FROM plugin_asks WHERE id = ?").get(id) as { status: string; expires_at: number } | undefined;
    return row !== undefined && row.status === "pending" && store.now() < Number(row.expires_at) * 1000;
  } catch {
    return false;
  }
}

/// What the agent whose card was closed is told (in its words: notices to agents are not translated).
export function strandedNotice(card: WaitingCard): string {
  const what = card.request.kind === "login" ? `login ${card.request.id}` : `${card.request.kind} request${card.request.id ? ` ${card.request.id}` : ""}`;
  return `Your card for ${what} was closed: what it asked no longer waits on this station (it ended or expired, or was lost as the station restarted or the chat moved). Ask again, with a new card, only if it is still needed.`;
}

export class SystemCards {
  readonly #store: Store;
  readonly #notify: (session: string, text: string) => void;
  readonly #holds = new Map<SystemCardKind, Holds>();
  readonly #onStart: (() => void)[] = [];
  #started = false;
  #quiet = false;

  constructor(store: Store, notify: (session: string, text: string) => void) {
    this.#store = store;
    this.#notify = notify;
  }

  /// A part says which of its kind's cards still wait (`holds`). Said again (a part started again) it replaces the one
  /// before; said after the start, that kind's cards are looked at now.
  holds(kind: SystemCardKind, holds: Holds): void {
    this.#holds.set(kind, holds);
    if (this.#started) this.settle([kind]);
  }

  /// What a part does once the station started (its deadlines armed, those past let go, quietly): now if it has.
  onStart(f: () => void): void {
    if (this.#started) f();
    else this.#onStart.push(f);
  }

  /// Whether the station has taken up what the process before left (agents.ts `start`).
  get started(): boolean {
    return this.#started;
  }

  /// Whether what is closed now is closed quietly (the start's pass): its agent not told, its chat not woken.
  get quiet(): boolean {
    return this.#quiet;
  }

  /// The station has taken up what the process before left: the cards whose request does not wait here closed, then
  /// each part's deadlines (those past let go), all quietly. Once.
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#quiet = true;
    try {
      // (one that fails keeps neither the parts' deadlines nor the station from starting)
      try {
        const closed = this.settle();
        if (closed > 0) log.info("cards", "closed cards whose request no longer waits, as the station started", { closed });
      } catch (error) {
        log.warn("cards", "the cards waiting were not settled as the station started", { error: (error as Error).message });
      }
      for (const f of this.#onStart.splice(0)) {
        try {
          f();
        } catch (error) {
          log.warn("cards", "a part's deadlines did not start", { error: (error as Error).message });
        }
      }
    } finally {
      this.#quiet = false;
    }
  }

  /// Closes the waiting cards of these kinds (all those said) whose request does not wait here, of one chat or all;
  /// how many. A kind no part said is left alone (its part may not run on this station); none before the start.
  settle(kinds: readonly SystemCardKind[] = [...this.#holds.keys()], thread: number | null = null): number {
    const asked = kinds.filter((k) => this.#holds.has(k));
    if (!this.#started || asked.length === 0) return 0;
    let closed = 0;
    for (const card of this.waiting(asked, thread)) {
      let kept = true;
      try {
        kept = this.#holds.get(card.request.kind)!(card);
      } catch (error) {
        log.warn("cards", "whether a card's request still waits was not known", { kind: card.request.kind, error: (error as Error).message });
      }
      if (kept) continue;
      try {
        if (this.close(card)) closed++;
      } catch (error) {
        log.warn("cards", "a card whose request no longer waits was not closed", { kind: card.request.kind, error: (error as Error).message });
      }
    }
    return closed;
  }

  /// The cards of these kinds waiting, of one chat or all.
  waiting(kinds: readonly SystemCardKind[], thread: number | null = null): WaitingCard[] {
    const out: WaitingCard[] = [];
    let after: [number, number] = thread === null ? [-1, -1] : [thread, -1];
    for (;;) {
      const page = this.#store.waitingSystemCards(after, PAGE, thread);
      for (const row of page) {
        const request = cardRequest(row.card);
        if (request !== null && kinds.includes(request.kind)) out.push({ thread: row.thread, n: row.n, ts: row.ts, author: row.author, at: row.at, request });
      }
      if (page.length < PAGE) return out;
      const last = page[page.length - 1]!;
      after = [last.thread, last.n];
    }
  }

  /// Closes one card whose request no longer waits here, and tells its agent (one archived is not woken).
  close(card: WaitingCard): boolean {
    if (!this.#store.closeStrandedCard(card.thread, card.n, card.author)) return false;
    log.info("cards", "closed a card whose request no longer waits", { kind: card.request.kind, request: card.request.id, thread: card.thread, n: card.n });
    const row = this.#quiet && this.#store.now() - card.at >= QUIET_AFTER_MS ? null : this.#store.getSession(card.author);
    if (row !== null && row.archivedAt === null) {
      try {
        this.#notify(card.author, strandedNotice(card));
      } catch (error) {
        log.warn("cards", "an agent was not told its card was closed", { session: card.author, error: (error as Error).message });
      }
    }
    return true;
  }
}
