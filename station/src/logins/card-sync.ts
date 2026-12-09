// A login card waits on its login (store/card-kinds.ts: a system card), which runs in this station's memory alone
// (index.ts `#entries`): gone with a restart, or ended on another station that told this one once (`login.told`) and
// was not heard. So a card is kept only while its login is known to run (sessions/system-cards.ts `holds`):
// - one of this station's: while it runs here (as the station starts, none does);
// - one of another station's (`card.station`): while that station is of the workspace and has not said it ended. What
//   a login here tells another station's agent (`login.told`) is told again with a backoff until that station takes
//   it, and at once as it is heard from; and as another station is heard from, the cards here waiting on its logins
//   are asked of it (`login.state`): one it says ended, or does not know, is closed. A station from before answers no
//   `login.state`: its cards wait as before.
// Mirrored by the Pion station's host_sessions `logins_cards.pion`.
import type { Json } from "../store/store.ts";
import { Refused } from "../mesh/bus.ts";
import { log } from "../ops/log.ts";
import type { Fibers } from "../ops/fibers.ts";
import type { SystemCards, WaitingCard } from "../sessions/system-cards.ts";
import type { Login } from "./index.ts";

/// How long a told end waits before it is told again, doubling (a retry after a failure, with a backoff).
export const TOLD_AGAIN_MS = 1_000;
export const TOLD_AGAIN_MOST_MS = 5 * 60_000;
/// How many times a tell is tried before it is left to the other station's asking (`login.state`) as it is heard.
export const TOLD_TRIES = 12;
/// A station heard from has the cards waiting on its logins asked of it at most this often.
export const ASKED_EVERY_MS = 10 * 60_000;

/// What a login on this station says of itself to another station asking (`login.state`).
export function loginState(login: Login | null, workspace: string | null): "live" | "ended" | "unknown" | "elsewhere" {
  if (login === null) return "unknown";
  // (asked in another workspace than its own: not said, so a card of it is never closed for that)
  if (workspace !== null && login.workspace && login.workspace !== workspace) return "elsewhere";
  return login.endedAt === undefined ? "live" : "ended";
}

export type CardSyncDeps = {
  cards: SystemCards;
  fibers: Fibers;
  /// This station's id ("" not known yet).
  here: () => string;
  /// The stations of the workspaces this one is in; null while they are not known.
  stations: () => Set<string> | null;
  /// The login under way or ended here of that id.
  login: (id: string) => Login | null;
  /// The workspace of a session here.
  workspaceOf: (session: string) => string | null;
  /// Asks another station (mesh bus `ask`).
  ask: (station: string, request: Json) => Promise<Json>;
};

type Owed = { station: string; request: Json; tries: number; stop: (() => void) | null };

export class LoginCardSync {
  readonly #d: CardSyncDeps;
  /// What is still to be told to other stations' agents, by station, login and whether it ended.
  readonly #owed = new Map<string, Owed>();
  /// When the cards waiting on a station's logins were last asked of it.
  readonly #asked = new Map<string, number>();
  #closed = false;

  constructor(deps: CardSyncDeps) {
    this.#d = deps;
  }

  /// The stations of the workspaces this one is in (null: not known now).
  stations(): Set<string> | null {
    return this.#d.stations();
  }

  /// Whether a login card still waits (sessions/system-cards.ts `holds`).
  holds(card: WaitingCard): boolean {
    const there = card.request.station;
    const here = this.#d.here();
    if (there === undefined || there === here) {
      const login = this.#d.login(card.request.id);
      return login !== null && login.endedAt === undefined;
    }
    // One of a station no longer of the workspace is told nothing more.
    const stations = this.#d.stations();
    return stations === null || stations.has(there);
  }

  /// Tells another station's agent of a login here, again with a backoff until it is taken.
  tell(station: string, request: Json): void {
    if (this.#closed) return;
    const key = `${station}\0${String(request.login)}\0${request.ended === true ? 1 : 0}`;
    this.#owed.get(key)?.stop?.();
    const owed: Owed = { station, request, tries: 0, stop: null };
    this.#owed.set(key, owed);
    this.#try(key, owed);
  }

  #try(key: string, owed: Owed): void {
    owed.stop = null;
    owed.tries++;
    this.#d.ask(owed.station, owed.request).then(
      () => {
        if (this.#owed.get(key) === owed) this.#owed.delete(key);
      },
      (error) => {
        if (this.#closed || this.#owed.get(key) !== owed) return;
        // (refused there, that station's word: never told again; not reached: again with a backoff)
        if (error instanceof Refused || owed.tries >= TOLD_TRIES) {
          this.#owed.delete(key);
          log.warn("logins", "another station's agent was not told of its login", { login: String(owed.request.login), station: owed.station, error: (error as Error).message });
          return;
        }
        const wait = Math.min(TOLD_AGAIN_MOST_MS, TOLD_AGAIN_MS * 2 ** (owed.tries - 1));
        // timer: a retry after a failure, with a backoff (another station not reached)
        owed.stop = this.#d.fibers.after(wait, () => this.#try(key, owed));
      },
    );
  }

  /// Another station was heard from: what is owed to it is told now, and the cards here waiting on its logins asked of
  /// it (at most every ASKED_EVERY_MS).
  heard(station: string): void {
    if (this.#closed) return;
    for (const [key, owed] of this.#owed) {
      if (owed.station !== station || owed.stop === null) continue;
      owed.stop();
      this.#try(key, owed);
    }
    const now = this.#d.fibers.now();
    const last = this.#asked.get(station);
    if (last !== undefined && now - last < ASKED_EVERY_MS) return;
    this.#asked.set(station, now);
    void this.askOf(station);
  }

  /// Asks `station` of the logins the cards here wait on there; closes those it says ended or does not know. How many.
  async askOf(station: string): Promise<number> {
    const waiting = this.#d.cards.waiting(["login"]).filter((c) => c.request.station === station);
    let closed = 0;
    for (const card of waiting) {
      if (this.#closed) break;
      let state: unknown;
      try {
        const answer = await this.#d.ask(station, { method: "login.state", workspace: this.#d.workspaceOf(card.author), login: card.request.id });
        state = answer?.state;
      } catch {
        // (a station from before, or not reached: its cards wait as before)
        return closed;
      }
      if (state === "ended" || state === "unknown") if (this.#d.cards.close(card)) closed++;
    }
    return closed;
  }

  close(): void {
    this.#closed = true;
    for (const owed of this.#owed.values()) owed.stop?.();
    this.#owed.clear();
  }
}

/// What the station's logins part (module.ts) wires of this: the cards of its logins kept only while they run
/// (`holds`), those of a station gone from the workspace closed as its roster changes, another station heard from told
/// what is owed to it and asked of its logins' cards; and what a login here says of itself (`login.state`), in the
/// workspace it is asked in.
export type LoginCardsWiring = {
  cards: SystemCards;
  fibers: Fibers;
  here: () => string;
  login: (id: string) => Login | null;
  workspaceOf: (session: string) => string | null;
  cloud: {
    readonly peersCurrent: boolean;
    memberships(): { workspace: string; peers: ({ id?: unknown } | null | undefined)[] }[];
    rigs(workspace: string): ({ id?: unknown } | null | undefined)[];
    listen(f: () => void): () => void;
  };
  bus: { ask(station: string, request: Json): Promise<Json>; heard(f: (peer: string) => void): void };
};

export function wireLoginCards(w: LoginCardsWiring): { sync: LoginCardSync; live: (id: string, station: string | null) => boolean; state: (id: unknown, workspace: string | null) => ReturnType<typeof loginState>; close: () => void } {
  const stations = () => w.cloud.peersCurrent
    ? new Set(w.cloud.memberships().flatMap((m) => [...m.peers, ...w.cloud.rigs(m.workspace)].map((p) => p?.id).filter((id): id is string => typeof id === "string")))
    : null;
  const sync = new LoginCardSync({ cards: w.cards, fibers: w.fibers, here: w.here, stations, login: w.login, workspaceOf: w.workspaceOf, ask: (station, request) => w.bus.ask(station, request) });
  w.bus.heard((peer) => sync.heard(peer));
  // As the station starts none of its own logins runs: their cards are closed (quietly: system-cards.ts `start`).
  w.cards.holds("login", (card) => sync.holds(card));
  // A station gone from the workspace never says its logins ended: their cards here are closed as it goes.
  let roster = "";
  const unlisten = w.cloud.listen(() => {
    if (!w.cloud.peersCurrent) return;
    const now = [...(stations() ?? [])].sort().join(",");
    if (now === roster) return;
    roster = now;
    w.cards.settle(["login"]);
  });
  return {
    sync,
    live: (id, station) => sync.holds({ thread: 0, n: 0, ts: null, author: "", at: 0, request: { kind: "login", id, ...(station ? { station } : {}) } }),
    state: (id, workspace) => loginState(typeof id === "string" ? w.login(id) : null, workspace),
    close: () => { unlisten(); sync.close(); },
  };
}
