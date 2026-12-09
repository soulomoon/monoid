// This browser's push subscription, given to the app as its push token (src/mbui/core.ts subscribePush): once the
// browser lets the page notify, subscribed to the cloud's key. One that failed on the way (the key not fetched, the
// push service not reached) is kept waiting and tried again with bounded backoff while online, as well as when the
// browser comes back online (`online`) or the page becomes visible again (`onVisible`), so the app still gets its token
// (sfbase notices.pion `notices_frame` registers a token come since through `push_sync`) without reloading.

/** Bounded automatic retry delays (ms) while the browser stays online after a transient failure. */
export const PUSH_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000] as const;

/** What subscribing takes of the browser and the page (src/mbui/core.ts gives the real ones). */
export interface PushWays {
  /** Whether the page may notify (and the browser has pushes at all). */
  allowed(): boolean;
  /** The subscription to `key` (the cloud's VAPID key) as JSON, made anew when the one there is is to another key. */
  subscribe(key: Uint8Array<ArrayBuffer>): Promise<unknown>;
  /** The cloud's VAPID key (base64url), or null when it gave none. */
  key(): Promise<string | null>;
  /** The app's token, given. */
  give(token: string): void;
  /** Hears the browser come back online. */
  onOnline(listener: () => void): void;
  /** Optional: hears the page become visible again. */
  onVisible?(listener: () => void): void;
  /** Optional: schedules a delayed retry, returning a cancel function. */
  schedule?(fn: () => void, ms: number): () => void;
}

export class PushSubscriber {
  #ways: PushWays;
  /** A subscription failed on the way: tried again on backoff, online, or page visibility. */
  #waiting = false;
  #running: Promise<void> | null = null;
  #again = false;
  #onlineDuringAttempt = false;
  #backoffStep = 0;
  #cancelTimer: (() => void) | null = null;

  constructor(ways: PushWays) {
    this.#ways = ways;
    const nudge = () => {
      this.#backoffStep = 0;
      if (this.#running) this.#onlineDuringAttempt = true;
      else if (this.#waiting) void this.#run();
    };
    ways.onOnline(nudge);
    ways.onVisible?.(nudge);
  }

  /** Whether a subscription that failed waits to be tried again. */
  get waiting(): boolean {
    return this.#waiting;
  }

  /** Subscribes (once at a time: one asked while one runs runs after it). */
  subscribe(): Promise<void> {
    this.#backoffStep = 0;
    return this.#run();
  }

  #clearTimer(): void {
    if (this.#cancelTimer !== null) {
      const cancel = this.#cancelTimer;
      this.#cancelTimer = null;
      cancel();
    }
  }

  #run(): Promise<void> {
    this.#clearTimer();
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#once().finally(() => {
      this.#running = null;
      // The browser can come back online or become visible before the failed request settles.
      const retry = this.#again || (this.#waiting && this.#onlineDuringAttempt);
      this.#again = false;
      this.#onlineDuringAttempt = false;
      if (retry) {
        void this.#run();
      } else if (this.#waiting && this.#ways.schedule && this.#backoffStep < PUSH_RETRY_DELAYS_MS.length) {
        const delay = PUSH_RETRY_DELAYS_MS[this.#backoffStep++]!;
        this.#cancelTimer = this.#ways.schedule(() => {
          this.#cancelTimer = null;
          if (this.#waiting) void this.#run();
        }, delay);
      }
    });
    return this.#running;
  }

  async #once(): Promise<void> {
    if (!this.#ways.allowed()) {
      this.#waiting = false;
      this.#backoffStep = 0;
      this.#clearTimer();
      return;
    }
    try {
      const vapid = await this.#ways.key();
      if (vapid === null) throw new Error("no push key");
      const key = Uint8Array.from(atob(vapid.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      const subscription = await this.#ways.subscribe(key);
      this.#waiting = false;
      this.#backoffStep = 0;
      this.#clearTimer();
      this.#ways.give(JSON.stringify(subscription));
    } catch {
      // Not now: the page shows notices alone while it is open, and tries again on backoff, online, or visibility.
      this.#waiting = true;
    }
  }
}
