// How much of one kind of read is out at once across every station (`/usage`, `/usage/workload`, `/profiles/pace`, a
// reconnect's background reads, archived-chat pages): a device opening the usage page of a workspace of a dozen stations
// asked each at once, 12 reads of up to 200 KB each racing on one link and its Hub, the last answered after 43 s. What is
// held back is bytes, not requests: a read weighs what its key's last answer brought over the link (`heard`, at least
// `MIN_WEIGHT`: a 304 is a few hundred bytes), one never answered `budget / 3` (so a first, cold round goes 3 at a
// time; a kind whose answers are all small says less, `cold`), and reads go while what is out weighs no more than
// `budget`, at most `most` of them, with none out any one goes (fail-open: one larger than the budget is never
// starved). Holding back a 304 or a 1 KB page only costs round trips. The rest wait their turn in the order they asked,
// one place a key (a station, a window). A place is taken
// only by the read about to go, and given back however it ends; a key whose turn came is only woken (`turns`): its
// place (and weight) is kept for it until its task runs (it takes it then) or ends without running (dropped with its
// lane: `settle` gives it on), so nothing that never runs ever holds one. Nothing waits in a lane meanwhile: a read that
// finds no place is only noted, and its task ends.
//
// A read in front of the person (`take`'s `front`: a station whose chat a window shows) takes no place and goes at once;
// while one is out (till it is given back however it ends, or forgotten) its kind lets only one other read out, and only
// where none is: on a slow link the person's read shares it with as little as can be (60 KB/s: a 1 KB page takes as long
// as a round trip). A front read never given back by a bug slows its kind to one read at a time, never stops it.
// 1:1 with `pion/client-core/packages/sync/src/read_slots.pion`.

/// At most this many reads of one kind out at once however little they weigh (as a browser's six connections a host),
/// where the kind says no other `most`.
export const MAX_INFLIGHT = 6;
/// The least a read weighs (a 304, an empty page): what its round trip is worth against the budget.
export const MIN_WEIGHT = 1024;
/// How many keys' last weights are kept (the oldest let go of first): a key not kept weighs as one never answered.
export const WEIGHTS_KEPT = 512;

/// At most this many reads of a kind never answered (`budget / 3` each) out at once: `/usage`, `/usage/workload`,
/// `/profiles/pace`, stations' background reconnect reads, archived-chat pages.
export const MAX_CONCURRENT_USAGE = 3;
export const MAX_CONCURRENT_WORKLOAD = 3;
export const MAX_CONCURRENT_PACE = 3;
export const MAX_CONCURRENT_RECONNECT_BG = 3;
export const MAX_CONCURRENT_ARCHIVE = 3;

/// The bytes of `/usage` answers out at once: three of the largest (200 KB).
export const USAGE_BUDGET = 600 * 1024;
/// The bytes of `/usage/workload` answers out at once.
export const WORKLOAD_BUDGET = 600 * 1024;
/// The bytes of `/profiles/pace` answers out at once: three of a fleet's (~25-32 KB each), six 304s.
export const PACE_BUDGET = 96 * 1024;
/// The bytes of stations' background reconnect reads out at once (each station's batch weighed whole).
export const RECONNECT_BG_BUDGET = 96 * 1024;
/// At most this many stations' background reconnect reads out at once (a workspace's dozen 304 batches in one round).
export const RECONNECT_BG_MOST = 12;
/// The bytes of archived-chat pages out at once across stations.
export const ARCHIVE_BUDGET = 48 * 1024;
/// At most this many archived-chat pages out at once (a workspace's dozen stations' in one round).
export const ARCHIVE_MOST = 12;
/// What an archived-chat page never answered weighs: a page is ~1 KB of zstd (50 rows), a few at most.
export const ARCHIVE_COLD = 4 * 1024;

export class ReadSlots {
  readonly budget: number;
  /// At most this many out at once.
  readonly most: number;
  /// What a key never answered weighs.
  readonly cold: number;
  /// Each key out and what it was let go weighing.
  readonly #out = new Map<string, number>();
  /// Keys whose turn came, their tasks not run yet: each counts as out (its weight too) till it takes it or settles.
  readonly #waking = new Map<string, number>();
  readonly #waiting: string[] = [];
  /// Each key's last answer's bytes (at least MIN_WEIGHT), the oldest first.
  readonly #weights = new Map<string, number>();
  /// What came for each key while it is out, its weight from when it is given back.
  readonly #heard = new Map<string, number>();
  /// The keys with a read in front of the person out (one a key: a key's next such read before its last was given back
  /// counts once, so whichever is given back last, or first, lets the kind go on).
  readonly #front = new Set<string>();
  #bytes = 0;
  /// The most ever out at once (tests and benchmarks).
  peak = 0;
  /// The most bytes ever out at once (tests and benchmarks).
  peakBytes = 0;

  constructor(budget: number, most = MAX_INFLIGHT, cold = Math.floor(budget / 3)) {
    this.budget = budget;
    this.most = most;
    this.cold = cold;
  }

  /// What a read of `key` weighs now: its last answer's bytes, or `cold` where none is kept.
  weight(key: string): number {
    return this.#weights.get(key) ?? this.cold;
  }

  #fits(weight: number): boolean {
    const n = this.#out.size + this.#waking.size;
    if (n === 0) return true;
    if (this.#front.size > 0) return false;
    return n < this.most && this.#bytes + weight <= this.budget;
  }

  /// How many keys have a read in front of the person out.
  get front(): number {
    return this.#front.size;
  }

  /// A place for `key`, by the read about to go: taken (true; already its own, true), else `key` waits its turn (once)
  /// and false; one woken takes the place kept for it. `front`: in front of the person, it goes at once taking no place
  /// (true).
  take(key: string, front = false): boolean {
    const woken = this.#waking.get(key);
    if (woken !== undefined) {
      this.#waking.delete(key);
      this.#bytes -= woken;
    }
    if (this.#out.has(key)) return true;
    if (front) {
      const i = this.#waiting.indexOf(key);
      if (i >= 0) this.#waiting.splice(i, 1);
      this.#front.add(key);
      return true;
    }
    const w = woken ?? this.weight(key);
    // (a key not woken goes only where none waits ahead of it, or none is out: a light read never passes a heavy one
    // waiting for good)
    const at = this.#waiting.indexOf(key);
    const first = at === 0 || this.#waiting.length === 0 || this.#out.size + this.#waking.size === 0;
    if (woken !== undefined || (first && this.#fits(w))) {
      if (at >= 0) this.#waiting.splice(at, 1);
      this.#out.set(key, w);
      this.#bytes += w;
      if (this.#out.size > this.peak) this.peak = this.#out.size;
      if (this.#bytes > this.peakBytes) this.peakBytes = this.#bytes;
      return true;
    }
    if (!this.#waiting.includes(key)) this.#waiting.push(key);
    return false;
  }

  /// What came over the link for `key` (an answer's body, as it came): while it is out, added to what it weighs from
  /// when it is given back (a batch of reads weighs them all); else what it weighs from now.
  heard(key: string, bytes: number): void {
    if (this.#out.has(key)) this.#heard.set(key, (this.#heard.get(key) ?? 0) + bytes);
    else this.#weigh(key, bytes);
  }

  #weigh(key: string, bytes: number): void {
    this.#weights.delete(key);
    this.#weights.set(key, Math.max(MIN_WEIGHT, bytes));
    if (this.#weights.size > WEIGHTS_KEPT) this.#weights.delete(this.#weights.keys().next().value!);
  }

  holds(key: string): boolean {
    return this.#out.has(key);
  }

  waits(key: string): boolean {
    return this.#waiting.includes(key) || this.#waking.has(key);
  }

  get out(): number {
    return this.#out.size;
  }

  /// The bytes out now (woken keys' included).
  get bytes(): number {
    return this.#bytes;
  }

  /// `key`'s place given back (none held: nothing; one of its reads in front of the person ended), what came for it
  /// while out what it weighs from now.
  release(key: string): void {
    const w = this.#out.get(key);
    if (w === undefined) {
      this.#front.delete(key);
      return;
    }
    this.#out.delete(key);
    this.#bytes -= w;
    const heard = this.#heard.get(key);
    if (heard !== undefined) {
      this.#heard.delete(key);
      this.#weigh(key, heard);
    }
  }

  /// A woken key's task ended (ran or was dropped): its place, if it did not take it, is free again.
  settle(key: string): void {
    const w = this.#waking.get(key);
    if (w === undefined) return;
    this.#waking.delete(key);
    this.#bytes -= w;
  }

  /// The keys whose turn came, in the order they asked, as many as fit: each woken (its place and weight kept for it
  /// till it takes it or settles), for its owner to ask again. The first that does not fit stops the round, so a heavy
  /// read is never passed over for good. `canRun`: whether a key's task would run at once; one that would not (its lane
  /// busy with what a person asked) keeps its place in the order and takes no free one.
  turns(canRun?: (key: string) => boolean): string[] {
    const turn: string[] = [];
    for (let i = 0; i < this.#waiting.length; ) {
      const k = this.#waiting[i]!;
      if (canRun !== undefined && !canRun(k)) {
        i++;
        continue;
      }
      const w = this.weight(k);
      if (!this.#fits(w)) break;
      this.#waiting.splice(i, 1);
      this.#waking.set(k, w);
      this.#bytes += w;
      turn.push(k);
    }
    return turn;
  }

  /// How many keys wait their turn (not woken).
  get waiting(): number {
    return this.#waiting.length;
  }

  /// `key` let go of (its station dropped, its page gone), out, woken, waiting or in front: its bytes out given back.
  /// What it last weighed is kept (a size alone, WEIGHTS_KEPT keys at most), so a sweep begun again starts from it.
  forget(key: string): void {
    this.#front.delete(key);
    const i = this.#waiting.indexOf(key);
    if (i >= 0) this.#waiting.splice(i, 1);
    this.settle(key);
    const w = this.#out.get(key);
    if (w !== undefined) {
      this.#out.delete(key);
      this.#bytes -= w;
    }
    this.#heard.delete(key);
  }

  /// Every key `match` says let go of (a workspace dropped).
  forgetWhere(match: (key: string) => boolean): void {
    const keys = new Set<string>();
    for (const k of this.#waiting) if (match(k)) keys.add(k);
    for (const k of this.#waking.keys()) if (match(k)) keys.add(k);
    for (const k of this.#out.keys()) if (match(k)) keys.add(k);
    for (const k of this.#front) if (match(k)) keys.add(k);
    for (const k of keys) this.forget(k);
  }
}
