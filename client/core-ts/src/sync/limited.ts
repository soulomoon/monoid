// An account the cloud turned away for too many asks (429): a gate an account, closed until the time the cloud said
// (`Retry-After`), which the account's background reads wait behind instead of asking on. The cloud counts an account's
// asks by the minute, one minute for each of its buckets (cloud/src/account.ts `charge`): each bucket is one wall, and
// each read retrying by itself hit it again and again until the minute turned (2026-12-10: 41 workspaces' views asked
// again every 10 s, 206 asks refused in a minute). So a gate is kept a bucket (`sync/cloud.ts` `limits`, `lockLimits`),
// one bucket's refusal never holding back another's reads. What waits is asked again once, as its gate opens, by the
// gate's one timer. What a person asks (`Priority.asked`, a write, a reply) is no read in the background: it goes as
// ever and says what the cloud answered. `pion/client-core/packages/sync/src/cc_account_limited.pion` is 1:1 with it.
import { Effect, type Fiber } from "effect";
import type { CoreError } from "../error.ts";
import type { Runner } from "../runtime.ts";

/// How long an account waits where the cloud said nothing of it: a cloud from before, or the account provider in its
/// place (station/src/cloud/provider.ts, the contract shared with Comma).
export const LIMITED_MS = 10_000;
/// The most an account waits, whatever the cloud said: its asks are counted by the minute.
export const LIMITED_MOST_MS = 60_000;
/// The least an account waits.
export const LIMITED_LEAST_MS = 1_000;

/// How long a refusal says to wait (`CoreError.retryAfterMs`, its `Retry-After`), within an account's minute.
export function limitedFor(error: CoreError): number {
  const said = error.retryAfterMs;
  if (said === undefined) return LIMITED_MS;
  return Math.min(LIMITED_MOST_MS, Math.max(LIMITED_LEAST_MS, said));
}

type Gate = {
  until: number;
  fiber: Fiber.Fiber<unknown, unknown> | null;
  /// What waits for the gate, by its scheduler key: asked again once each as it opens.
  readonly waiting: Map<string, () => void>;
};

export class AccountLimits {
  readonly #runner: Runner;
  readonly #now: () => number;
  readonly #gates = new Map<string, Gate>();

  constructor(runner: Runner, now: () => number) {
    this.#runner = runner;
    this.#now = now;
  }

  /// Whether the account's background reads wait now.
  closed(sub: string): boolean {
    const gate = this.#gates.get(sub);
    return gate !== undefined && gate.until > this.#now();
  }

  /// Until when (ms) the account's gate stays closed, for tests: none once it opened or the account went.
  until(sub: string): number | undefined {
    return this.#gates.get(sub)?.until;
  }

  /// The cloud turned one of the account's asks away (429): its gate closed for as long as it said, or longer where it
  /// already was.
  limited(sub: string, error: CoreError): void {
    this.closeFor(sub, limitedFor(error));
  }

  /// The account's gate closed for `ms`, or longer where it already was.
  closeFor(sub: string, ms: number): void {
    const until = this.#now() + ms;
    let gate = this.#gates.get(sub);
    if (gate === undefined) {
      gate = { until, fiber: null, waiting: new Map() };
      this.#gates.set(sub, gate);
    } else if (until > gate.until) {
      gate.until = until;
    }
    if (gate.fiber === null) {
      const fiber = this.#runner.fork(this.#wait(sub, gate)) as Fiber.Fiber<unknown, unknown>;
      // (a gate that opened at once, its fiber ended before it was kept)
      if (this.#gates.get(sub) === gate) gate.fiber = fiber;
    }
  }

  /// A background read of the account's that waits for its gate: `again` asks it once more as the gate opens (one a
  /// key, the latest kept). Where the gate is open already, nothing waits.
  later(sub: string, key: string, again: () => void): void {
    const gate = this.#gates.get(sub);
    if (gate === undefined) return;
    gate.waiting.delete(key);
    gate.waiting.set(key, again);
  }

  /// What waited for the gate was read meanwhile (asked by a person, or told it needs no read): not asked again.
  done(sub: string, key: string): void {
    this.#gates.get(sub)?.waiting.delete(key);
  }

  /// Whether `key` waits for the account's gate.
  waits(sub: string, key: string): boolean {
    return this.#gates.get(sub)?.waiting.has(key) === true;
  }

  /// The account went (signed out, its session replaced): its gate, what waits for it and its timer go with it.
  forget(sub: string): void {
    const gate = this.#gates.get(sub);
    if (gate === undefined) return;
    this.#gates.delete(sub);
    gate.waiting.clear();
    const fiber = gate.fiber;
    gate.fiber = null;
    if (fiber !== null) this.#runner.interrupt(fiber);
  }

  /// The gate's one timer: it sleeps until the gate opens (again, where a later refusal kept it closed longer), then
  /// asks again what waited.
  #wait(sub: string, gate: Gate): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#gates.get(sub) !== gate) return Effect.void;
      const left = gate.until - this.#now();
      if (left > 0) return Effect.andThen(Effect.sleep(left), this.#wait(sub, gate)); // timer: a retry after a failure (429), as long as the cloud said
      this.#gates.delete(sub);
      gate.fiber = null;
      const waiting = [...gate.waiting.values()];
      gate.waiting.clear();
      return Effect.sync(() => {
        for (const again of waiting) again();
      });
    });
  }
}
