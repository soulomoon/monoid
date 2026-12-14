// What a station said that its pages show beyond the database's tables (a link's `memory`): its host's figures and its
// connection's, its screens, its logins, a job's log, what still.fail uses of its machine, the transfers into its
// drive. Kept in its account's database too, as the station's documents (`memory\n<key>`), and read back from there
// when a link asks for what this run has not heard: a page shows what was last said from the moment the app opens
// again, then what the station says now (2026-10-26: what a page showed once shows again after a restart or an update;
// only a new install waits). Before, all of it was in memory alone, and each page waited for its station again after
// every start.
//
// What is live only while it is watched (a login's terminal, what a search found) is `hold`: in memory alone. A key
// is written as it changes, at most once every KEEP_MS, its latest value once that wait is over (a host's figures, a
// running job's log as it grows, come every few seconds). `fresh`: what the station said since this core started, as
// against what was kept before it (a job's log is read once a run, whatever is kept of it).

/// How long a key waits after it was last written before it is written again.
export const KEEP_MS = 60_000;

/// Where a station's memory is kept: its account's database (data.ts `stationMemory`).
export interface Keeper {
  read(key: string): unknown;
  /// `undefined`: none any more.
  write(key: string, value: unknown, soon?: boolean): void;
  /// At most `most` of the keys that start with `prefix`, the latest written: the others go.
  bound(prefix: string, most: number): void;
  now(): number;
  /// Runs `run` in `ms`, unless the link is let go first.
  later(ms: number, run: () => void): void;
  /// Whether a page shows `key` now: never let go of from memory for room.
  shown?(key: string): boolean;
}

export class Memory {
  readonly #keeper: Keeper | null;
  /// Kinds of keys that grow without end (a log a job), each kept to its most: `[prefix, most]`, or `[prefix, most,
  /// held]` to hold `held` in memory (and every key shown) while `most` are kept.
  readonly #bounded: readonly (readonly [string, number] | readonly [string, number, number])[];
  /// Prefixes written as they change, with no wait: what a page shows from where it was kept after a restart.
  readonly #immediate: readonly string[];
  /// Prefixes held in memory alone: never read from or written to `#keeper` (so pre-boundary persisted rows can never resurrect).
  readonly #ephemeral: readonly string[];
  /// Keys whose periodic writes wait longer than `KEEP_MS` and use delayed commits (`soon`): `[key, ms]`.
  readonly #cadence: readonly [string, number][];
  readonly #values = new Map<string, unknown>();
  /// Keys read from the keeper this run (found or not).
  readonly #looked = new Set<string>();
  readonly #fresh = new Set<string>();
  readonly #held = new Set<string>();
  /// Pure-memory per-key auth generation at which the station itself confirmed the value (never persisted).
  readonly #confirmedGen = new Map<string, number>();
  /// When each key was last written; those to be written once their wait is over.
  readonly #written = new Map<string, number>();
  readonly #due = new Set<string>();
  readonly #soon = new Set<string>();

  constructor(
    keeper: Keeper | null = null,
    bounded: readonly (readonly [string, number] | readonly [string, number, number])[] = [],
    ephemeral: readonly string[] = [],
    cadence: readonly [string, number][] = [],
    immediate: readonly string[] = [],
  ) {
    this.#keeper = keeper;
    this.#bounded = bounded;
    this.#ephemeral = ephemeral;
    this.#cadence = cadence;
    this.#immediate = immediate;
  }

  #isEphemeral(key: string): boolean {
    for (const prefix of this.#ephemeral) if (key.startsWith(prefix)) return true;
    return false;
  }

  get(key: string): unknown {
    if (!this.#values.has(key) && this.#keeper !== null && !this.#looked.has(key)) {
      this.#looked.add(key);
      if (this.#isEphemeral(key)) return undefined;
      const kept = this.#keeper.read(key);
      if (kept !== undefined) {
        this.#values.set(key, kept);
        this.#boundMemory(key);
      }
      return kept;
    }
    const v = this.#values.get(key);
    if (v !== undefined && this.#boundedRule(key) !== undefined) {
      this.#values.delete(key);
      this.#values.set(key, v);
    }
    return v;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /// Pure in-memory presence check without reading `#keeper` or growing `#looked`.
  hasLoaded(key: string): boolean {
    return this.#values.has(key);
  }

  /// Held this run, or already read from `#keeper` (found or not): asking for it again reads nothing.
  looked(key: string): boolean {
    return this.#values.has(key) || this.#looked.has(key);
  }

  /// Said by the station since this core started.
  fresh(key: string): boolean {
    return this.#fresh.has(key);
  }

  /// Whether `key` was confirmed by the station in auth generation `gen` during this run.
  confirmedIn(key: string, gen: number): boolean {
    return this.#confirmedGen.get(key) === gen;
  }

  /// Marks `key` as confirmed by the station in auth generation `gen`.
  markConfirmed(key: string, gen: number): void {
    this.#confirmedGen.set(key, gen);
  }

  /// What the station says now, confirmed in auth generation `gen`.
  setConfirmed(key: string, value: unknown, gen: number): void {
    this.set(key, value);
    this.#confirmedGen.set(key, gen);
  }

  /// What this run holds (what is only kept is not among them until it is asked for).
  keys(): IterableIterator<string> {
    return this.#values.keys();
  }

  /// What the station says now: held, and kept (unless `ephemeral`).
  set(key: string, value: unknown): void {
    this.#values.delete(key);
    this.#values.set(key, value);
    this.#looked.add(key);
    this.#fresh.add(key);
    if (this.#isEphemeral(key)) {
      this.#held.add(key);
    } else {
      this.#held.delete(key);
      this.#keep(key);
    }
    this.#boundMemory(key);
  }

  /// What the station says now, live only while it is watched: held in memory alone.
  hold(key: string, value: unknown): void {
    this.#values.delete(key);
    this.#values.set(key, value);
    this.#looked.add(key);
    this.#fresh.add(key);
    this.#held.add(key);
    this.#boundMemory(key);
  }

  delete(key: string): void {
    const kept = !this.#held.has(key) && !this.#isEphemeral(key);
    this.#values.delete(key);
    this.#looked.add(key);
    this.#fresh.delete(key);
    this.#held.delete(key);
    this.#confirmedGen.delete(key);
    this.#due.delete(key);
    this.#soon.delete(key);
    this.#written.delete(key);
    if (kept) this.#keeper?.write(key, undefined);
  }

  /// Clears a single key from memory and confirmation state while keeping it in `#looked` so a read-only
  /// or lazily-opened keeper can never resurrect pre-boundary / pre-403 rows on a subsequent `get(key)`.
  clearKey(key: string): void {
    this.#values.delete(key);
    this.#looked.add(key);
    this.#fresh.delete(key);
    this.#held.delete(key);
    this.#confirmedGen.delete(key);
    this.#due.delete(key);
    this.#soon.delete(key);
    this.#written.delete(key);
    if (!this.#isEphemeral(key)) this.#keeper?.write(key, undefined);
  }

  /// Deletes all in-memory and keeper-persisted keys starting with `prefix` (including entries not yet loaded into memory).
  deletePrefix(prefix: string): void {
    for (const k of [...this.#values.keys()]) {
      if (k.startsWith(prefix)) this.#values.delete(k);
    }
    for (const k of [...this.#looked]) {
      if (k.startsWith(prefix)) this.#looked.delete(k);
    }
    for (const k of [...this.#fresh]) {
      if (k.startsWith(prefix)) this.#fresh.delete(k);
    }
    for (const k of [...this.#held]) {
      if (k.startsWith(prefix)) this.#held.delete(k);
    }
    for (const k of [...this.#confirmedGen.keys()]) {
      if (k.startsWith(prefix)) this.#confirmedGen.delete(k);
    }
    for (const k of [...this.#due]) {
      if (k.startsWith(prefix)) this.#due.delete(k);
    }
    for (const k of [...this.#soon]) {
      if (k.startsWith(prefix)) this.#soon.delete(k);
    }
    for (const k of [...this.#written.keys()]) {
      if (k.startsWith(prefix)) this.#written.delete(k);
    }
    this.#keeper?.bound(prefix, 0);
  }

  #boundedRule(key: string): readonly [string, number] | readonly [string, number, number] | undefined {
    for (const rule of this.#bounded) if (key.startsWith(rule[0])) return rule;
    return undefined;
  }

  /// Evicts the oldest in-memory entries of `key`'s bounded prefix past its limit (those with a write pending last).
  #boundMemory(key: string): void {
    const rule = this.#boundedRule(key);
    if (rule === undefined) return;
    const prefix = rule[0];
    const most = rule[2] ?? rule[1];
    const shown = (k: string) => this.#keeper?.shown?.(k) === true;
    let count = 0;
    for (const k of this.#values.keys()) if (k.startsWith(prefix)) count++;
    if (count <= most) return;
    // The oldest go, those still waiting to be written last (so a newer value's write is not lost for an older key's
    // room); one that must go anyway has its pending write cancelled with it, so a write once its wait is over never
    // brings back a row the keeper's bound took away.
    for (const spareDue of [true, false]) {
      for (const k of [...this.#values.keys()]) {
        if (count <= most) return;
        if (k === key || !k.startsWith(prefix) || (spareDue && this.#due.has(k)) || shown(k)) continue;
        this.#values.delete(k);
        this.#looked.delete(k);
        this.#fresh.delete(k);
        this.#held.delete(k);
        this.#confirmedGen.delete(k);
        this.#due.delete(k);
        this.#soon.delete(k);
        this.#written.delete(k);
        count--;
      }
    }
  }

  #cadenceRule(key: string): number | undefined {
    for (const rule of this.#cadence) if (rule[0] === key) return rule[1];
    return undefined;
  }

  #keepMs(key: string): number {
    for (const prefix of this.#immediate) if (key.startsWith(prefix)) return 0;
    return this.#cadenceRule(key) ?? KEEP_MS;
  }

  /// Writes a pending observation before its link goes away and hurries any queued `soon` commit.
  flush(key: string): void {
    if (this.#due.delete(key) || this.#soon.delete(key)) this.#write(key, false);
  }

  #keep(key: string): void {
    const keeper = this.#keeper;
    if (keeper === null) return;
    const last = this.#written.get(key);
    const now = keeper.now();
    // Flush immediately if the clock stepped backward below the last recorded write so stale future values do not linger.
    if (last !== undefined && now < last) {
      this.#due.delete(key);
      return this.#write(key, true);
    }
    if (this.#due.has(key)) return;
    const wait = last === undefined ? 0 : last + this.#keepMs(key) - now;
    if (wait <= 0) return this.#write(key, true);
    this.#due.add(key);
    keeper.later(wait, () => {
      if (this.#written.get(key) !== last || !this.#due.delete(key)) return;
      this.#write(key, true);
    });
  }

  #write(key: string, deferred = false): void {
    const keeper = this.#keeper!;
    if (!this.#values.has(key) || this.#held.has(key)) return;
    this.#written.set(key, keeper.now());
    if (deferred && this.#cadenceRule(key) !== undefined) {
      this.#soon.add(key);
      keeper.write(key, this.#values.get(key), true);
    } else {
      this.#soon.delete(key);
      keeper.write(key, this.#values.get(key));
    }
    // Every write, not only a key's first: a later write of an older key makes it the latest again, and the bound then
    // takes the oldest of the others, so the keeper never holds more than `most`.
    for (const rule of this.#bounded) if (key.startsWith(rule[0])) keeper.bound(rule[0], rule[1]);
    this.#boundMemory(key);
  }
}
