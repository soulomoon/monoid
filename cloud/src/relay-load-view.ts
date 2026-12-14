// What the console shows of a relay's load (relay-load.ts), worked out from its counters when asked: rates from what
// they grew by. Kept apart from the Durable Object so tests can run it.
import { SEND_EVENTS, type ClosedCounts, type DropCounts, type Load, type SizeCounts } from "./relay-metrics";

/** Two samples further apart than this are a gap: no rate is made of them. */
export const GAP = 600;
/** What the console's "now" is made of: the samples of the last few minutes. */
export const NOW = 300;

export type Sample = { at: number; load: Load };

/** One range of a relay's chart: buckets of `step` seconds from `start`, null where nothing was sampled. */
export type Series = {
  start: number;
  step: number;
  /** The most bytes a second it sent and received between two samples (about a minute): an average over the whole
   * bucket would hide every burst, and its peak would depend on the range shown. */
  sent: (number | null)[];
  recv: (number | null)[];
  /** The most connections it held. */
  open: (number | null)[];
  /** The share of packets it dropped (0–1). */
  dropped: (number | null)[];
};

export type RelayLoadView = {
  url: string;
  /** When it was last sampled (seconds); null: never. */
  at: number | null;
  /** Over the last few minutes; null when not sampled in them. */
  now: { sent: number; recv: number; dropped: number | null; rx: number | null; tx: number | null } | null;
  open: number | null;
  load1: number | null;
  /** Since midnight UTC, as the budget counts (relay.ts). */
  today: { bytes: number; frames: number };
  day: Series;
  week: Series;
};

/** What a counter grew by from a to b: all of b when it went down (the relay restarted and counts from zero). */
export const grew = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? 0 : b >= a ? b - a : b);
export const openOf = (load: Load) => Math.max(0, load.accepts - load.disconnects);

/** What a bucket of a range holds of the pairs of samples ending in it (relay-load-rollup.ts keeps these as they come). */
export type BucketSums = { secs: number; sent: number | null; recv: number | null; packets: number; dropped: number; open: number | null };

export const emptyBucket = (): BucketSums => ({ secs: 0, sent: null, recv: null, packets: 0, dropped: 0, open: null });

/** Two samples (`a` before `b`, at their read times) put into their bucket's sums; false where they are a gap apart. */
export function addPair(s: BucketSums, a: Sample, b: Sample): boolean {
  const secs = b.at - a.at;
  if (secs <= 0 || secs > GAP) return false;
  s.secs += secs;
  s.sent = Math.max(s.sent ?? 0, grew(a.load.sent, b.load.sent) / secs);
  s.recv = Math.max(s.recv ?? 0, grew(a.load.recv, b.load.recv) / secs);
  s.packets += grew(a.load.packets, b.load.packets);
  s.dropped += grew(a.load.dropped, b.load.dropped);
  s.open = Math.max(s.open ?? 0, openOf(b.load));
  return true;
}

/** A range of `count` buckets of `step` seconds ending with `now`'s, from what each holds (`sums[k]`, k from its start). */
export function seriesOf(now: number, step: number, count: number, sums: (k: number) => BucketSums | undefined): Series {
  const start = (Math.floor(now / step) - count + 1) * step;
  const all = Array.from({ length: count }, (_, k) => sums(k));
  const of = (f: (s: BucketSums) => number | null) => all.map((s) => (s !== undefined && s.secs > 0 ? f(s) : null));
  return {
    start,
    step,
    sent: of((s) => Math.round(s.sent!)),
    recv: of((s) => Math.round(s.recv!)),
    open: of((s) => s.open),
    dropped: of((s) => (s.packets + s.dropped > 0 ? s.dropped / (s.packets + s.dropped) : null)),
  };
}

function series(samples: Sample[], now: number, step: number, count: number): Series {
  const start = (Math.floor(now / step) - count + 1) * step;
  const sums = Array.from({ length: count }, emptyBucket);
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1]!, samples[i]!];
    const k = Math.floor((b.at - start) / step);
    if (k < 0 || k >= count) continue;
    addPair(sums[k]!, a, b);
  }
  return seriesOf(now, step, count, (k) => sums[k]);
}

/** When a sample was read: the relay's own time when it says it (relay-load.sh: its post can take many seconds to get
 * here, and timed by its arrival a minute's growth would be divided by however much less time it seemed to take). */
export const readAt = (s: Sample): Sample => {
  const time = s.load.time;
  return time !== undefined && time <= s.at && time > s.at - GAP ? { at: time, load: s.load } : s;
};

/** What a relay did between two of its samples (about a minute), for Cloud Logging (relay-load.ts): what each counter grew by,
 * the connections it held at the end, its machine's load. None when they are a gap apart or there was none before. */
export type RelayMinute = {
  secs: number;
  open: number;
  accepts: number;
  disconnects: number;
  sent: number;
  recv: number;
  packets: number;
  /** The relay samples this total separately from the counts by reason. */
  dropped: number;
  send_queue_closed?: number;
  send_flush_failed?: number;
  load1?: number;
  /** Its relay token checks this minute (Load `tokens`), where both samples say them: how many connections came with a
   * valid token, with none, with a bad one, and were refused for it. */
  token_valid?: number;
  token_missing?: number;
  token_invalid?: number;
  token_denied?: number;
} & RelayMinuteBuckets;

/**
 * What else a relay from after them says each minute, flat as Cloud Logging's attributes are, where both samples say
 * them: its connections closed by how long each lived and whether it relayed (Load `closed`: `closed_lt1s_idle` the
 * probes and handshakes that went nowhere), and the datagram frames it received and their bytes by datagram size
 * (Load `sizes`: `recv_frames_le128`, `recv_bytes_gt1200`), and its drops by reason (Load `drops`).
 */
export type RelayMinuteBuckets = Partial<Record<`closed_${keyof ClosedCounts}` | `recv_${keyof SizeCounts}` | `drop_${keyof DropCounts}`, number>>;

/**
 * What each of two samples' counters of a kind grew by, named `<prefix><counter>`; none unless both have them. The kind's
 * counters start over together: where the relay started again between them (`restarted`, or any of them fell), each is
 * what it says now, never what it grew by on its own (a sparse one that rose past its old count anyway would count short).
 */
function grewAll(prefix: string, a: Record<string, number> | undefined, b: Record<string, number> | undefined, restarted: boolean): Record<string, number> {
  if (!a || !b) return {};
  const over = restarted || Object.keys(b).some((k) => a[k] !== undefined && b[k]! < a[k]!);
  return Object.fromEntries(Object.keys(b).map((k) => [`${prefix}${k}`, over ? b[k]! : grew(a[k], b[k])]));
}

export function relayMinute(before: Sample | null, after: Sample): RelayMinute | null {
  if (before === null) return null;
  const [a, b] = [readAt(before), readAt(after)];
  const secs = b.at - a.at;
  if (secs <= 0 || secs > GAP) return null;
  const by = (key: "accepts" | "disconnects" | "sent" | "recv" | "packets" | "dropped") => grew(a.load[key], b.load[key]);
  const restarted = b.load.disconnects < a.load.disconnects || b.load.dropped < a.load.dropped;
  const events: Pick<RelayMinute, (typeof SEND_EVENTS)[number]> = {};
  for (const key of SEND_EVENTS) {
    const first = a.load[key], last = b.load[key];
    if (first !== undefined && last !== undefined) events[key] = restarted ? last : grew(first, last);
  }
  return {
    secs,
    open: openOf(b.load),
    accepts: by("accepts"),
    disconnects: by("disconnects"),
    sent: by("sent"),
    recv: by("recv"),
    packets: by("packets"),
    dropped: by("dropped"),
    ...grewAll("drop_", a.load.drops, b.load.drops, restarted),
    ...events,
    ...(b.load.load1 !== undefined ? { load1: b.load.load1 } : {}),
    ...(a.load.tokens && b.load.tokens
      ? {
          token_valid: grew(a.load.tokens.valid, b.load.tokens.valid),
          token_missing: grew(a.load.tokens.missing, b.load.tokens.missing),
          token_invalid: grew(a.load.tokens.invalid, b.load.tokens.invalid),
          token_denied: grew(a.load.tokens.denied, b.load.tokens.denied),
        }
      : {}),
    // (a relay started again: its connections closed fell, whatever its buckets say)
    ...grewAll("closed_", a.load.closed, b.load.closed, b.load.disconnects < a.load.disconnects),
    ...grewAll("recv_", a.load.sizes, b.load.sizes, b.load.disconnects < a.load.disconnects),
  };
}

/** A relay's view from its samples (oldest first) at `now` (seconds). */
export function relayLoadView(url: string, received: Sample[], now: number): RelayLoadView {
  const samples = received.map(readAt).sort((a, b) => a.at - b.at);
  const last = samples.at(-1);
  const recent = samples.filter((s) => s.at >= now - NOW);
  let current: RelayLoadView["now"] = null;
  if (recent.length >= 2 && recent.at(-1)!.at > recent[0]!.at) {
    const secs = recent.at(-1)!.at - recent[0]!.at;
    // Step by step: a restart between two of them counts from zero there.
    const sum = (key: "rx" | "tx" | "packets" | "dropped" | "sent" | "recv") => recent.slice(1).reduce((n, b, i) => n + grew(recent[i]!.load[key], b.load[key]), 0);
    const machine = (key: "rx" | "tx") => (recent.every((s) => s.load[key] !== undefined) ? Math.round(sum(key) / secs) : null);
    const packets = sum("packets"), dropped = sum("dropped");
    current = {
      sent: Math.round(sum("sent") / secs),
      recv: Math.round(sum("recv") / secs),
      dropped: packets + dropped > 0 ? dropped / (packets + dropped) : null,
      rx: machine("rx"),
      tx: machine("tx"),
    };
  }
  const midnight = Math.floor(now / 86_400) * 86_400;
  const today = { bytes: 0, frames: 0 };
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1]!, samples[i]!];
    if (b.at < midnight) continue;
    // The first sample of the day counts from the last one before it.
    // Bytes sent alone, as the budget counts them (relayCounters).
    today.bytes += grew(a.load.sent, b.load.sent);
    today.frames += grew(a.load.frames, b.load.frames);
  }
  const fresh = last !== undefined && last.at >= now - NOW;
  return {
    url,
    at: last?.at ?? null,
    now: current,
    open: fresh ? openOf(last.load) : null,
    load1: fresh ? (last.load.load1 ?? null) : null,
    today,
    day: series(samples, now, 300, 288),
    week: series(samples, now, 3600, 168),
  };
}
