// Who opened the console, noted by the API Worker's isolate at most every OPERATOR_NOTE_MS (api.ts adminApi, /v1/me):
// the Directory notes it at most hourly itself (directory/admin.ts noteOperator), so a call there asks it once. It
// imports nothing, its time given (the cloud's clock: auth.ts `clock`), so it is tested on its own.

/** An operator noted by this isolate is not noted again for this long (half the Directory's own hour). */
export const OPERATOR_NOTE_MS = 1_800_000;
/** The most operators held: the oldest go first past it. */
const OPERATORS_HELD = 256;

/** `${sub}\0${email}` → when it was noted (ms). */
const noted = new Map<string, number>();
/** Notes being made, by key. */
const noting = new Map<string, Promise<void>>();

/**
 * Notes `sub` (`email`) as an operator of the console through `note` (the Directory's noteOperator), unless this
 * isolate did within OPERATOR_NOTE_MS (`now`, ms): one Directory call fewer on every console call after the first.
 * Calls at once share one note; one that failed is kept by nobody, the next call noting again.
 */
export function noteOperatorOnce(sub: string, email: string, note: () => Promise<unknown>, now: () => number): Promise<void> {
  const key = `${sub}\u0000${email.toLowerCase()}`;
  const at = noted.get(key);
  const t = now();
  if (at !== undefined && t >= at && t - at < OPERATOR_NOTE_MS) return Promise.resolve();
  const under = noting.get(key);
  if (under) return under;
  const made = note().then(() => kept(key, now())).finally(() => noting.delete(key));
  noting.set(key, made);
  return made;
}

function kept(key: string, now: number): void {
  noted.delete(key);
  if (noted.size >= OPERATORS_HELD) {
    for (const [k, t] of noted) if (!(now >= t && now - t < OPERATOR_NOTE_MS)) noted.delete(k);
    while (noted.size >= OPERATORS_HELD) noted.delete(noted.keys().next().value!);
  }
  noted.set(key, now);
}

/** Tests: what this isolate holds forgotten. */
export function resetNotedForTests(): void {
  noted.clear();
  noting.clear();
}
