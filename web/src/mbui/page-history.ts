// The tab's history and address kept the same as the app's own history, both ways (the app's side:
// pion/app/packages/sfbase/src/web_history.pion). Each entry the app has is an entry of the tab's, numbered in its
// state (`sf`), so which way and how far the person went with the browser's back and forward is the numbers' difference.
//
// - The app says where it is (`place`): `push` adds an entry at its address, `replace` puts the address in the entry
//   now, `go` moves the tab `by` entries (the app's own back and forward keys) and puts the address there as it lands.
// - The person goes back or forward (`popped`): the app is told how far (`go`) and the address there (`link`: one of
//   the app's links, "" for its own page), and goes along its own history, or opens the address where it has no such
//   entry (the page loaded again since). An entry with no number (an address typed over this one) is one further on.
//
// Neither drives the other round: the tab moves only as the app says `push` or `go`, which it says of the person's
// acts in the app alone; the app is told only of a move the tab did not ask for (`go`'s own landing is awaited).

export interface HistoryPort {
  /** The entry's state now (history.state). */
  state(): unknown;
  /** The address now: its path, query and fragment. */
  here(): string;
  push(state: unknown, to: string): void;
  replace(state: unknown, to: string): void;
  go(by: number): void;
}

export interface Place {
  readonly kind: "push" | "replace" | "go";
  readonly path: string;
  readonly by: number;
}

/** What the app is told of the person's own move: how many entries, and the app's link there ("" its own page). */
export interface Went {
  readonly go: number;
  readonly link: string;
}

const numberOf = (state: unknown): number | null => {
  const n = (state as { sf?: unknown } | null)?.sf;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : null;
};

const LANDING_TIMEOUT_MS = 1_000;

/** Whether an entry's state (history.state) is one the app numbered: the page loaded again on it, or come back to. */
export const isNumbered = (state: unknown): boolean => numberOf(state) !== null;

/** What the app said of where it is (`stillfail.page.place`'s JSON): null for what is none. */
export function placeOf(said: string): Place | null {
  try {
    const p = JSON.parse(said) as { kind?: unknown; path?: unknown; by?: unknown };
    if ((p.kind !== "push" && p.kind !== "replace" && p.kind !== "go") || typeof p.path !== "string" || !p.path.startsWith("/") || p.path.startsWith("//")) return null;
    return { kind: p.kind, path: p.path, by: typeof p.by === "number" && Number.isSafeInteger(p.by) ? p.by : 0 };
  } catch {
    return null;
  }
}

export class PageHistory {
  readonly #port: HistoryPort;
  readonly #went: (went: Went) => void;
  readonly #linkAt: () => string;
  /** The number of the entry the tab is at. */
  #at: number;
  /** Where a `go` the app asked for lands, till it has. */
  #landing: { at: number; path: string; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Changes the app asked for while the browser is still moving to another entry. */
  readonly #queued: Place[] = [];

  /** `linkAt`: the address now as a link the app opens ("" for its own page). */
  constructor(port: HistoryPort, went: (went: Went) => void, linkAt: () => string) {
    this.#port = port;
    this.#went = went;
    this.#linkAt = linkAt;
    this.#at = numberOf(port.state()) ?? 0;
  }

  /** Whether the entry now is one the app numbered: the page loaded again on it, or come back to. */
  get known(): boolean {
    return isNumbered(this.#port.state());
  }

  #put(path: string): void {
    const state = this.#port.state();
    if (this.#port.here() === path && numberOf(state) === this.#at) return;
    this.#port.replace({ ...(typeof state === "object" && state !== null ? state : {}), sf: this.#at }, path);
  }

  /** The app says where it is. */
  place(place: Place): void {
    this.#queued.push(place);
    this.#drain();
  }

  #drain(): void {
    while (this.#landing === null && this.#queued.length > 0) this.#placeNow(this.#queued.shift()!);
  }

  #placeNow(place: Place): void {
    if (place.kind === "go" && place.by !== 0) {
      // The browser may resolve another history.go against the same entry until this one lands.
      this.#port.go(place.by);
      const timer = setTimeout(() => {
        // A traversal the browser ignores, for example past the end, never sends popstate.
        this.#landing = null;
        this.#drain();
      }, LANDING_TIMEOUT_MS);
      this.#landing = { at: this.#at + place.by, path: place.path, timer };
      return;
    }
    if (place.kind === "push") {
      this.#at += 1;
      this.#port.push({ sf: this.#at }, place.path);
      return;
    }
    this.#put(place.path);
  }

  /** The tab came to another entry (popstate). */
  popped(): void {
    const landing = this.#landing;
    if (landing !== null) clearTimeout(landing.timer);
    this.#landing = null;
    const at = numberOf(this.#port.state());
    if (landing !== null && at === landing.at) {
      this.#at = at;
      this.#put(landing.path);
      this.#drain();
      return;
    }
    // A browser move to a different entry invalidates changes based on the expected landing.
    this.#queued.length = 0;
    if (at === null) {
      // (an entry the app never numbered: an address typed over this one, one further on; numbered as the app says
      // where it is then)
      this.#at += 1;
      this.#went({ go: 0, link: this.#linkAt() });
      return;
    }
    const by = at - this.#at;
    // (the entry it is at already: nothing went anywhere)
    if (by === 0) return;
    this.#at = at;
    this.#went({ go: by, link: this.#linkAt() });
  }
}
