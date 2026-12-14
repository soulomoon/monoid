// Channels: what a station holds that is only ever added to, each a run of numbered items, held on the device in part
// (a thread's entries, a session's transcript: station/channel-kinds.ts). Where the device is in a channel is the
// numbers it holds of it, kept with them; nothing else says it. Three things happen to a channel:
//
// - it is told (the push: the station says items as they are added): they are put, and it goes that far;
// - something else says how far it goes (its station's summary of it, the answer to a read of it or to a message sent
//   into it): `goesTo`;
// - it is read (the pull), by number: what came after what is held, a hole in it, the page before it, its latest page.
//
// One rule joins them, whatever said so: a channel the device holds some of and is behind on (it goes further than what
// is held, or what is held has a hole) is read (`settle`). Nothing here keeps a channel current by trusting that a
// stream told all there was: a stream that opens again says nothing of what its channels missed, so those a UI shows
// are asked what came after what is held (`catchUp`), and the rest are behind once their station's summaries say so.
//
// A part of its own: it knows no station's API, database, stream, chat or window. Who uses it says what a channel is of
// (a `Kind`), where its items are held (`Held`), how its station is asked (`Reach`), and how urgent each asking is.
// Which read comes next is fill.ts, from the numbers held and how far the channel goes alone.
import { Deferred, Effect } from "effect";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Priority } from "../sync/scheduler.ts";
import type { SpanContext } from "../trace.ts";
import * as fill from "./fill.ts";
import { lowerBound } from "../ordered.ts";
import { timed } from "../spent.ts";

export type { Read } from "./fill.ts";

/// What a channel is of, and how its station is asked for it.
export type Kind = {
  /// Its name: with a station and an id, a channel (and where its items are held).
  readonly name: string;
  /// Its first item's number, and items a page.
  readonly first: number;
  readonly page: number;
  /// Whether all of it is brought onto the device and kept so (how far it goes is known, and it is read when behind);
  /// else its latest page is, and what is before as asked.
  readonly whole: boolean;
  /// The task that reads a channel, as its station's lane names it (what a UI makes urgent goes by this name).
  task(id: string): string;
  /// A read as the station takes it, and what its answer holds: the items by number, and how far the channel goes
  /// where it says.
  path(id: string, read: fill.Read): string;
  items(answer: unknown, read: fill.Read): [number, unknown][];
  last(answer: unknown): number | null;
};

export type Channel = { readonly kind: Kind; readonly station: string; readonly id: string };

/// A foreground caller can ask for a different page on the same request. An answer without that
/// page (undefined) still belongs to the original read, with its original bounds.
type PageRequest = {
  current(): boolean;
  suffix?: string;
  page?(answer: unknown): [number, unknown][] | undefined;
};

/// Where channels' items are held, and how far each is known to go.
export type Held = {
  /// The numbers held of a channel, in order; the lowest and highest of them and how many (null: none); how many of
  /// `from ..= to`.
  numbers(channel: Channel): readonly number[];
  kept?(channel: Channel): { min: number; max: number; count: number } | null | undefined;
  ends?(channel: Channel): { min: number; max: number } | null;
  numbersBetween?(channel: Channel, from: number, to: number, desc?: boolean): readonly number[];
  grown?(channel: Channel): number;
  unbrokenLowStep?(channel: Channel): { done: true; low: number } | { done: false };
  span(channel: Channel): { min: number; max: number; count: number } | null;
  count(channel: Channel, from: number, to: number): number;
  /// Whether the channel holds at least one item in `from ..= to`.
  present?(channel: Channel, from: number, to: number): boolean;
  /// Items into a channel, by number, in place of those held under the same numbers. `cutAfter`: nothing past it is
  /// kept. A push can ask which items actually changed an existing row.
  put(channel: Channel, items: [number, unknown][], cutAfter: number | null, replaced?: (n: number) => void): void;
  /// Whether a channel is left as it is: let go for room, and not shown since.
  letGo(channel: Channel): boolean;
  /// How far a channel goes as far as is known (0: nothing says), and that it goes at least to `n`.
  head(channel: Channel): number;
  raise(channel: Channel, n: number): void;
  /// A changed revision invalidates replies to reads issued before a skipped rewrite.
  revision?(channel: Channel): number;
  /// Of one not brought whole: whether what is before its latest page is gone back to now, a page each time it is
  /// brought (a chat shows what its agent said in Slack from it). None: only as asked.
  whole?(channel: Channel): boolean;
};

export type Answered = { _tag: "Success"; success: unknown } | { _tag: "Failure"; failure: CoreError };

/// How channels reach their stations.
export type Reach = {
  /// A read of a station.
  read(station: string, path: string, options: { quiet: boolean; ctx?: SpanContext | null; wake?: boolean }): Effect.Effect<unknown, CoreError>;
  /// Whether a station is worth asking in the background: linked, and not found down.
  reached(station: string): boolean;
  /// A task of the station's lane: one a name, the one asked for again while it waits being the same task.
  enqueue(station: string, task: string, priority: number, work: Effect.Effect<void, CoreError>): Deferred.Deferred<void, CoreError>;
  /// Runs `work` once the burst of what the station is saying is over.
  later(station: string, work: Effect.Effect<void>): void;
  /// The clock and whether a newly opened view is waiting, for sharing the engine with it during a large burst, and
  /// the next slice's turn (the store's `turn`: after what pages wait for).
  now(): number;
  firstWaiting(): boolean;
  turn(): Effect.Effect<void>;
  /// A read made in the background answered, well (`error` null) or not; `nothing`: none of the channel is held;
  /// `answer`: what it answered, when it answered well.
  answered(channel: Channel, error: CoreError | null, nothing: boolean, answer?: unknown): void;
};

const keyOf = (c: Channel) => `${c.kind.name}\u0001${c.station}\u0001${c.id}`;
const SETTLE_SLICE_ITEMS = 32;
const SETTLE_SLICE_MS = 8;

export class Channels {
  readonly #held: Held;
  readonly #reach: Reach;
  /// Channels whose station's stream was away: how far they go is as old as what is held, so they are asked.
  readonly #unsure = new Set<string>();
  /// Channels said to go further by something other than their items, looked at once the burst is over.
  readonly #raised = new Map<string, Map<string, Channel>>();
  /// Invalidates a burst already being checked when its station is let go.
  readonly #epochs = new Map<string, object>();

  constructor(held: Held, reach: Reach) {
    this.#held = held;
    this.#reach = reach;
  }

  #put(c: Channel, items: [number, unknown][], cutAfter: number | null = null, replaced?: (n: number) => void): void {
    if (items.length > 0 || cutAfter !== null) timed(`put.${c.kind.name}`, () => this.#held.put(c, items, cutAfter, replaced));
  }

  // ── what says how far a channel goes ──

  /// Items told as they were added (the push): the channel goes that far, and they are put; a hole they leave in what
  /// is held is read at once. `cutAfter`: the channel was written anew up to there, and nothing past it is kept. One
  /// left as it is stays so.
  told(c: Channel, items: [number, unknown][], cutAfter: number | null = null, replaced?: (n: number) => void): void {
    const newest = Math.max(-1, ...items.map(([n]) => n));
    if (newest >= 0) this.#held.raise(c, newest);
    if (this.#held.letGo(c)) return;
    this.#put(c, items, cutAfter, replaced);
    this.settle(c);
  }

  /// Something else says the channel goes at least to `n` (its station's summary of it): looked at once the burst is
  /// over, as the items it speaks of are mostly on their way.
  goesTo(c: Channel, n: number): void {
    this.#held.raise(c, n);
    this.#settleLater(c);
  }

  #settleLater(c: Channel): void {
    const previous = this.#raised.get(c.station);
    if (previous) return void previous.set(keyOf(c), c);
    const waiting = new Map([[keyOf(c), c]]);
    this.#raised.set(c.station, waiting);
    const epoch = this.#epochs.get(c.station) ?? {};
    this.#epochs.set(c.station, epoch);
    this.#reach.later(c.station, Effect.gen({ self: this }, function* () {
      if (this.#raised.get(c.station) !== waiting || this.#epochs.get(c.station) !== epoch) return;
      // New summaries while this burst is checked make their own burst and wait for its items, too.
      this.#raised.delete(c.station);
      let at = this.#reach.now();
      let sliced = 0;
      let visited = 0;
      for (const channel of waiting.values()) {
        if (this.#epochs.get(c.station) !== epoch) return;
        this.settle(channel);
        sliced++;
        if (++visited < waiting.size && (visited === 1 || this.#reach.firstWaiting() || sliced >= SETTLE_SLICE_ITEMS || this.#reach.now() - at >= SETTLE_SLICE_MS)) {
          yield* this.#reach.turn();
          at = this.#reach.now();
          sliced = 0;
        }
      }
    }));
  }

  /// A station is let go of: what waited on its burst to be over waits no more.
  forget(station: string): void {
    this.#raised.delete(station);
    this.#epochs.delete(station);
  }

  // ── the rule ──

  #ends(c: Channel) {
    return this.#held.ends ? this.#held.ends(c) : this.#held.span(c);
  }

  /// Whether the device is behind on a channel it holds some of: it goes further than what is held, or what is held has
  /// a hole. What is before all that is held is not that (brought in the background, or as asked), nor is a channel
  /// none of which is held (brought when a UI shows it, or in the background).
  behind(c: Channel): boolean {
    if (this.#held.letGo(c)) return false;
    // (fill.behind of what is held, from its span alone: it goes further than the highest held, or fewer are held than
    // the lowest to the highest, a hole. Every number held is not read: a burst of letters for chats held whole was
    // their every number read again, `event.letters` 2.7 s of a phone's chat.open, 2026-12-04)
    if (c.kind.whole) {
      const kept = this.#held.kept?.(c);
      if (kept === undefined && this.#held.unbrokenLowStep) {
        const ends = this.#ends(c);
        if (!ends || this.#held.head(c) > ends.max) return ends !== null;
        const step = this.#held.unbrokenLowStep(c);
        return !step.done || step.low > Math.max(ends.min, c.kind.first);
      }
      const span = kept === undefined ? this.#held.span(c) : kept;
      return span !== null && (this.#held.head(c) > span.max || span.count < span.max - span.min + 1);
    }
    // Not brought whole (a transcript): its latest page alone, a hole in it (a stream that came back past an item) and
    // what came after it, never what is before it (`#window`). Whatever reads it, what is before its latest page is
    // gone back to a page at a time (`next`): a hole there (a chat opened again after its agent went on for days) read
    // whole in one go asked its station for thousands of pages.
    const latest = this.#latestWindow(c);
    if (latest === null) return false;
    return latest.window.length === 0 || fill.behind(latest.window, latest.head);
  }

  /// Bounded latest-page window for a non-whole channel (`TRANSCRIPT`): uses O(log N) `ends` + bounded
  /// `numbersBetween` when available (never O(N) `numbers`), falling back to `numbers` for minimal test `Held` mocks.
  #latestWindow(c: Channel): { window: readonly number[]; head: number } | null {
    if (this.#held.ends && this.#held.numbersBetween) {
      const ends = this.#held.ends(c);
      if (ends === null) return null;
      const head = Math.max(this.#held.head(c), ends.max);
      const from = Math.max(c.kind.first, head - c.kind.page + 1);
      const nums = this.#held.numbersBetween(c, from, Math.max(head, ends.max), false);
      const window = ends.min < from && nums.length > 0 && nums[0] !== from ? [from - 1, ...nums] : nums;
      return { window, head };
    }
    const held = this.#held.numbers(c);
    if (held.length === 0) return null;
    const head = Math.max(this.#held.head(c), held[held.length - 1]!);
    return { window: this.#window(c, held, head), head };
  }

  /// What is held of a channel not kept whole from what is held, in its latest page (from `head` back a page), as
  /// `fill` reads it: where something before the page is held too, the item just before the page stands in for it, so
  /// what is missing from the page's start counts as a hole, and nothing before it does. None of the page held: empty
  /// (its latest page is read whole).
  #window(c: Channel, held: readonly number[], head: number): readonly number[] {
    const from = Math.max(c.kind.first, head - c.kind.page + 1);
    const at = lowerBound(held, from);
    const window = held.slice(at);
    return at > 0 && window.length > 0 && window[0] !== from ? [from - 1, ...window] : window;
  }

  /// A channel the device is behind on is read until it is not: the one rule, for whatever said how far it goes.
  settle(c: Channel): void {
    // A thread's behind what is shown; another's in the background (what a UI shows of it is made urgent by its task).
    if (this.behind(c)) this.bring(c, c.kind.whole ? Priority.shown : Priority.background, "latest");
  }

  /// Whether a channel's latest items are not on the device: none held, or it goes further.
  latestMissing(c: Channel): boolean {
    return fill.latestMissing(this.#ends(c)?.max ?? null, this.#held.head(c));
  }

  // ── reading ──

  /// The read that brings a channel's next items onto the device; null when it has all it is to have, or is left as it
  /// is. One brought whole: what came after what is held, then the highest hole, down to its first item. Else its
  /// latest page, while none is held.
  next(c: Channel, headHint?: number): fill.Read | null {
    if (this.#held.letGo(c)) return null;
    if (c.kind.whole) return this.#fillNext(c, headHint);
    // Not brought whole: its latest page, then a hole in it; what is before that, while something reads it whole
    // (`Held.whole`), the page before the stretch held unbroken down from its latest page, one a bring.
    const latest = this.#latestWindow(c);
    if (latest === null) return { latest: true };
    if (latest.window.length === 0) return { latest: true };
    if (fill.behind(latest.window, latest.head)) return fill.next(latest.window, latest.head, c.kind.page);
    if (this.#held.whole?.(c) !== true) return null;
    if (this.#held.unbrokenLowStep) {
      let step = this.#held.unbrokenLowStep(c);
      while (!step.done) step = this.#held.unbrokenLowStep(c);
      return step.low > c.kind.first ? { before: step.low } : null;
    }
    const held = this.#held.numbers(c);
    if (held.length === 0) return { latest: true };
    let low = held.length - 1;
    while (low > 0 && held[low - 1] === held[low]! - 1) low--;
    return held[low]! > c.kind.first ? { before: held[low]! } : null;
  }

  /// fill.next of what is held of a channel, from its span where what is held has no hole (what it mostly is): its every
  /// number read only where it has one. A station's history swept in the background read every number of every chat's
  /// entries to say what to read of each next (`batched`).
  #fillNext(c: Channel, headHint?: number): fill.Read | null {
    const span = this.#held.span(c);
    const head = headHint !== undefined ? headHint : this.#held.head(c);
    if (span === null) return { latest: true };
    if (head > span.max) return { after: span.max };
    if (span.count !== span.max - span.min + 1) return fill.next(this.#held.numbers(c), head, c.kind.page);
    // (unbroken: the hole is the one below its lowest, as fill.missing says, and nothing held below it)
    const hole = span.min - 1;
    return hole >= 1 ? { from: Math.max(1, hole - c.kind.page + 1), to: hole } : null;
  }

  /// Brings a channel onto the device, a read a run (the task asks itself again while there is more and the last read
  /// brought some, so what is more urgent goes between). `whole`: all of it, down to its first item. `latest`: no more
  /// than the device is behind on (what came after what is held, and the holes in it), or the latest page of one none
  /// of which is held; what is before that is left to be brought whole, or asked for.
  bring(c: Channel, priority: number, how: "whole" | "latest" = "whole"): Deferred.Deferred<void, CoreError> | null {
    if (this.#held.letGo(c)) return null;
    return this.#reach.enqueue(c.station, c.kind.task(c.id), priority, this.#page(c, priority, how));
  }

  /// A channel's station's stream was away, so nothing says whether it goes further than what is held: asked what came
  /// after that, whatever its summary says (it is as old). One none of which is held asks for its latest page: its
  /// first read may have failed while the stream was away.
  catchUp(c: Channel, priority: number): void {
    if (!c.kind.whole || this.#held.letGo(c)) return;
    this.#unsure.add(keyOf(c));
    this.#reach.enqueue(c.station, c.kind.task(c.id), priority, this.#page(c, priority, "latest"));
  }

  /// A caller asking for an exact count already paid for the span. Its
  /// unique keys prove continuity even if the station also sent key zero.
  coverage(c: Channel): { count: number; max: number; whole: boolean } {
    const span = this.#held.span(c);
    const whole = span !== null && span.min <= c.kind.first && span.count === span.max - span.min + 1
      && !this.#held.letGo(c) && span.max >= this.#held.head(c);
    return { count: span?.count ?? 0, max: span?.max ?? 0, whole };
  }

  #present(c: Channel, from: number, to: number): boolean {
    return this.#held.present?.(c, from, to) ?? (this.#held.count(c, from, to) > 0);
  }

  /// Only for a read chosen by next (or a probe after the held maximum). Its
  /// requested keys were absent then. A concurrent fill counts, a rewrite or
  /// an insertion elsewhere does not. Use the indexed maximum for After.
  #progressed(c: Channel, read: fill.Read): boolean {
    if ("from" in read) return this.#present(c, read.from, read.to);
    const span = this.#ends(c);
    return span !== null && ("latest" in read || ("after" in read && span.max > read.after));
  }

  /// One window per turn, whether a person or the background asked.
  /// A push during a yield can change both the highest hole and the head.
  #wholeRead(c: Channel, how: "whole" | "latest", current?: () => boolean): Effect.Effect<fill.Read | null> {
    return Effect.gen({ self: this }, function* () {
      const held = this.#held;
      while ((!current || current()) && this.#reach.reached(c.station) && !held.letGo(c)) {
        if (!held.unbrokenLowStep || !held.numbersBetween) return this.next(c);
        const kept = held.kept?.(c);
        const ends = kept === undefined ? this.#ends(c) : kept;
        if (!ends) return { latest: true } as const;
        if (held.head(c) > ends.max) return { after: ends.max };
        const step = kept && kept.count === kept.max - kept.min + 1
          ? { done: true, low: kept.min } as const
          : held.unbrokenLowStep(c);
        if (!step.done) {
          yield* this.#reach.turn();
          continue;
        }
        const to = step.low - 1;
        if (to < c.kind.first || (how === "latest" && to < ends.min)) return null;
        const min = Math.max(c.kind.first, to - c.kind.page + 1);
        const below = to < ends.min ? undefined : held.numbersBetween(c, min, to, true)[0];
        return { from: below === undefined ? min : below + 1, to };
      }
      return null;
    });
  }

  /// One foreground page and whether to keep going. Manual reads still report
  /// how many items they took, including rewrites.
  readNext(c: Channel, request?: PageRequest): Effect.Effect<boolean, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const read = c.kind.whole ? yield* this.#wholeRead(c, "whole", request?.current) : this.next(c);
      if (read === null || (request && !request.current())) return false;
      const count = yield* this.read(c, read, { quiet: true }, request);
      if (request && !request.current()) return false;
      return c.kind.whole ? this.#progressed(c, read) : count > 0;
    });
  }

  #page(c: Channel, priority: number, how: "whole" | "latest"): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#reach.reached(c.station)) return;
      const top = this.#unsure.delete(keyOf(c)) && !this.#held.letGo(c) ? (this.#ends(c)?.max ?? null) : null;
      let read: fill.Read | null;
      if (top !== null) {
        read = { after: top };
      } else if (c.kind.whole) {
        read = yield* this.#wholeRead(c, how);
      } else if (this.#held.unbrokenLowStep) {
        if (this.#held.letGo(c)) return;
        const latest = this.#latestWindow(c);
        if (latest === null || latest.window.length === 0) {
          read = { latest: true };
        } else if (fill.behind(latest.window, latest.head)) {
          read = fill.next(latest.window, latest.head, c.kind.page);
        } else if (this.#held.whole?.(c) !== true) {
          read = null;
        } else {
          // Bounded 512-row descending probe: at most 1 window per turn, yielding via `this.#reach.turn()` between windows.
          let step = this.#held.unbrokenLowStep(c);
          while (!step.done) {
            yield* this.#reach.turn();
            if (!this.#reach.reached(c.station) || this.#held.letGo(c) || this.#held.whole?.(c) !== true) return;
            step = this.#held.unbrokenLowStep(c);
          }
          read = step.low > c.kind.first ? { before: step.low } : null;
        }
      } else {
        read = this.next(c);
      }
      if (read === null) return;
      const useGrown = this.#held.grown !== undefined;
      const before = c.kind.whole || top !== null ? 0 : useGrown ? this.#held.grown!(c) : (this.#held.span(c)?.count ?? 0);
      const revision = this.#held.revision?.(c);
      const outcome = this.#tookResult(c, read, yield* Effect.result(this.#reach.read(c.station, c.kind.path(c.id, read), { quiet: true })), revision);
      if (outcome.stale || !outcome.ok) return;
      // A successful probe with no new tail can still leave an internal
      // hole. Only turn to a range, never ask the same After again.
      const brought = c.kind.whole
        ? outcome.progressed || (top !== null && this.#held.head(c) <= top && this.#ends(c)?.max === top)
        : top !== null || (useGrown ? this.#held.grown!(c) : (this.#held.span(c)?.count ?? 0)) > before;
      // Leave a whole-channel probe to the next turn. A latest-only read stops at a contiguous
      // suffix, even if there are earlier pages the background sweep has yet to bring.
      if (brought && (how === "whole" ? this.#held.unbrokenLowStep || this.next(c) !== null : this.behind(c))) this.bring(c, priority, how);
    });
  }

  /// A read made in the background, as the station answered it: its items put, and the channel going as far as it
  /// says. How many items came, whether it succeeded, and whether the channel revision changed while reading.
  #tookResult(c: Channel, read: fill.Read, answer: Answered, revision: number | undefined): { count: number; ok: boolean; stale: boolean; progressed: boolean } {
    if (revision !== this.#held.revision?.(c)) {
      this.bring(c, Priority.background, "latest");
      return { count: 0, ok: false, progressed: false, stale: true };
    }
    const nothing = this.#ends(c) === null;
    if (answer._tag === "Failure") {
      this.#reach.answered(c, answer.failure, nothing);
      return { count: 0, ok: false, progressed: false, stale: false };
    }
    this.#reach.answered(c, null, nothing, answer.success);
    const items = c.kind.items(answer.success, read);
    this.#put(c, items);
    const progressed = c.kind.whole ? this.#progressed(c, read) : items.length > 0;
    const last = c.kind.last(answer.success);
    if (last !== null && last > this.#held.head(c)) {
      // Keep the new head. An unfilled request must not schedule itself
      // again through the end-of-burst check.
      if (c.kind.whole && !progressed) this.#held.raise(c, last);
      else this.goesTo(c, last);
    }
    return { count: items.length, ok: true, stale: false, progressed };
  }

  /// A channel's next read as one of a batch of reads (a station's history swept in the background): its path, and what
  /// its answer does (how many items came). Null when there is nothing to read of it.
  batched(c: Channel, headHint?: number): { path: string; took(answer: Answered): number; readonly progressed: boolean } | null {
    const read = this.next(c, headHint);
    if (read === null) return null;
    return this.batchedAs(c, read);
  }

  /// `read` of a channel (one the history worked out itself: a long thread's hole, `sync.ts` `#longRead`) asked in a batch.
  batchedAs(c: Channel, read: fill.Read): { path: string; took(answer: Answered): number; readonly progressed: boolean } {
    const revision = this.#held.revision?.(c);
    let progressed = false;
    return {
      path: c.kind.path(c.id, read),
      took: (answer) => {
        const result = this.#tookResult(c, read, answer, revision);
        progressed = result.progressed;
        return result.count;
      },
      get progressed() { return progressed; },
    };
  }

  /// A push says the channel goes to `n` (its station's notice, through still.fail cloud, while the station's stream may
  /// be away): unless `n` is held, what came after what is held is read now, and waited on. With no `n` (an older
  /// station's notice), what came after what is held is asked, as after a stream that was away.
  pushed(c: Channel, n: number | null, priority: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (n !== null) {
        this.#held.raise(c, n);
        if (this.#present(c, n, n)) return Effect.void;
        const span = this.#ends(c);
        if (span !== null && n > span.max + c.kind.page) {
          if (!this.#reach.reached(c.station)) return Effect.void;
          const from = Math.max(c.kind.first, n - c.kind.page + 1);
          return Effect.ignore(this.range(c, from, n, { quiet: true }));
        }
      } else if (c.kind.whole && this.#ends(c) !== null) this.#unsure.add(keyOf(c));
      const asked = this.bring(c, priority, "latest");
      return asked === null ? Effect.void : Effect.ignore(Deferred.await(asked));
    });
  }

  /// One read of a channel, now, for someone who waits on it (it fails as the read does): what came of it that the
  /// read asked for is put, in place of what is held of it. How many items.
  read(c: Channel, read: fill.Read, options: { quiet: boolean; ctx?: SpanContext | null; wake?: boolean }, request?: PageRequest): Effect.Effect<number, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const revision = this.#held.revision?.(c);
      const path = c.kind.path(c.id, read) + (request?.suffix ?? "");
      const answer = yield* this.#reach.read(c.station, path, options);
      if (request && !request.current()) return 0;
      if (revision !== this.#held.revision?.(c)) {
        if (request || this.#held.letGo(c)) return 0;
        return yield* this.read(c, read, options);
      }
      const items = request?.page?.(answer) ?? c.kind.items(answer, read).filter(([n]) => {
        if ("from" in read) return n >= read.from && n <= read.to;
        if ("before" in read) return n < read.before;
        return !request || !("after" in read) || n > read.after;
      });
      this.#put(c, items);
      return items.length;
    });
  }

  /// The page before item `before` onto the device (someone went back to it): read now, unless it is all held.
  older(c: Channel, before: number, options: { quiet: boolean; ctx?: SpanContext | null }): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      const from = Math.max(c.kind.first, before - c.kind.page);
      if (before <= c.kind.first || this.#held.count(c, from, before - 1) === before - from) return Effect.void;
      return Effect.flatMap(this.read(c, { before }, options), () =>
        this.#held.count(c, before - 1, before - 1) === 1 ? Effect.void : this.#incomplete());
    });
  }

  #incomplete(): Effect.Effect<never, CoreError> {
    return Effect.fail(new CoreError("bad_response", t("station.core.incompleteReply")));
  }

  /// Items `from ..= to` onto the device (a window moved there): read now, unless they are all held. `allowPartial`:
  /// what a valid answer did not have is not a failure (`around` finds what it has of it), a read that failed still is.
  range(c: Channel, from: number, to: number, options: { quiet: boolean; ctx?: SpanContext | null; allowPartial?: boolean }, current?: () => boolean): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (to < from || this.#held.count(c, from, to) === to - from + 1) return;
      const partial = options.allowPartial === true;
      const request = current && { current };
      // A chat opens around an unread or saved position with a page on either side. Keep that bounded opening in one
      // answer, so its first half cannot open the window before the position itself has arrived.
      if (to - from + 1 <= c.kind.page * 2) {
        yield* this.read(c, { from, to }, options, request);
        if (!partial && this.#held.count(c, from, to) !== to - from + 1) return yield* this.#incomplete();
        return;
      }
      for (let first = from; first <= to;) {
        const last = Math.min(to, first + c.kind.page - 1);
        if (this.#held.count(c, first, last) !== last - first + 1) {
          if (current && !current()) return;
          yield* this.read(c, { from: first, to: last }, options, request);
          if (!partial && this.#held.count(c, first, last) !== last - first + 1) return yield* this.#incomplete();
        }
        if (last === to) break;
        const next = last + 1;
        if (!(next > first)) return yield* this.#incomplete();
        first = next;
      }
      if (!partial && this.#held.count(c, from, to) !== to - from + 1) return yield* this.#incomplete();
    });
  }
}
