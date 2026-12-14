// What the console's 中继 page shows of a relay (relay-load-view.ts `relayLoadView`), kept as its samples come
// (relay-load.ts `record`) instead of worked out from a week of them at every read: each bucket of its day (300 s) and
// week (3600 s) ranges (`relay_buckets`), what it carried between two samples of the same UTC day (`relay_daily`), and
// where it stands (`relay_rollup_meta`: its newest sample, how many it has, and the last of them by read time). A read
// takes those, the few samples of its last minutes and the two around midnight, and parses no week of JSON.
//
// It is what relayLoadView makes of the same samples, exactly (test/relay-rollup.test.ts):
// - two samples are a pair where they are next to each other by read time (relay-load-view.ts `readAt`, ties by when
//   they came), and a pair goes to the bucket of its later one; which samples a read takes never parts a pair that
//   falls in the week, so the buckets are the samples' own;
// - a day's total is its pairs whose earlier sample is of that day too (`relay_daily`), and the pair that comes into it
//   (its first sample and the one before it among those a read takes: `crossing`), which does depend on the read;
// - a sample that comes in order (after the newest, read no earlier than the last by read time) is added as it comes;
//   any other (out of order, the same second again) has the relay's rollup made again from its samples; samples written
//   any other way (seedLoad's, by hand) mark their relay (triggers on `samples`), and a relay so marked, or one from
//   before this, is made again as it is next read.
import type { Load } from "./relay-metrics";
import { addPair, emptyBucket, GAP, grew, NOW, readAt, relayLoadView, seriesOf, type BucketSums, type RelayLoadView, type Sample } from "./relay-load-view";

/** The ranges kept: the day's buckets and the week's. */
const STEPS = [300, 3600] as const;
const DAY = 86_400;
/** A week, as the console's week range shows it (and what a view reads of the samples, GAP before it). */
const WEEK = 7 * DAY;

export const ROLLUP_TABLES = `
  CREATE TABLE IF NOT EXISTS relay_buckets (relay TEXT NOT NULL, step INTEGER NOT NULL, bucket INTEGER NOT NULL, secs INTEGER NOT NULL, sent REAL NOT NULL, recv REAL NOT NULL, packets REAL NOT NULL, dropped REAL NOT NULL, open INTEGER NOT NULL, PRIMARY KEY (relay, step, bucket));
  CREATE TABLE IF NOT EXISTS relay_daily (relay TEXT NOT NULL, day INTEGER NOT NULL, bytes REAL NOT NULL, frames REAL NOT NULL, PRIMARY KEY (relay, day));
  CREATE TABLE IF NOT EXISTS relay_rollup_meta (relay TEXT PRIMARY KEY, max_raw_at INTEGER NOT NULL, sample_count INTEGER NOT NULL, last_eff_at INTEGER NOT NULL, last_load TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS relay_rollup_dirty (relay TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS samples_rollup_insert AFTER INSERT ON samples BEGIN INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (new.relay); END;
  CREATE TRIGGER IF NOT EXISTS samples_rollup_update AFTER UPDATE ON samples BEGIN
    INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (old.relay); INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (new.relay); END;
  CREATE TRIGGER IF NOT EXISTS samples_rollup_delete AFTER DELETE ON samples BEGIN INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (old.relay); END;
`;

/** The reads a view makes (each by a primary key: test/relay-rollup.test.ts holds their plans). */
export const ROLLUP_SQL = {
  meta: "SELECT max_raw_at, sample_count, last_eff_at, last_load FROM relay_rollup_meta WHERE relay = ?",
  dirty: "SELECT 1 AS x FROM relay_rollup_dirty WHERE relay = ?",
  since: "SELECT at, load FROM samples WHERE relay = ? AND at >= ? ORDER BY at",
  after: "SELECT at, load FROM samples WHERE relay = ? AND at >= ? ORDER BY at LIMIT 64",
  before: "SELECT at, load FROM samples WHERE relay = ? AND at >= ? AND at < ? ORDER BY at DESC LIMIT 64",
  buckets: "SELECT bucket, secs, sent, recv, packets, dropped, open FROM relay_buckets WHERE relay = ? AND step = ? AND bucket >= ? AND bucket <= ?",
  daily: "SELECT bytes, frames FROM relay_daily WHERE relay = ? AND day = ?",
} as const;

/** Reads of a relay's samples, each by their primary key for relay-load.ts (test/relay-rollup.test.ts holds their plans). */
export const LOAD_SQL = {
  /** A relay's newest sample (by the key's `at`, backwards: one row read). */
  latest: "SELECT at FROM samples WHERE relay = ? ORDER BY at DESC LIMIT 1",
  /** The relays with samples kept: those whose rollup is kept or marked to be made again (this file's, the triggers on `samples`). */
  known: "SELECT relay FROM relay_rollup_meta UNION SELECT relay FROM relay_rollup_dirty UNION SELECT relay FROM probes",
} as const;

type Meta = { max_raw_at: number; sample_count: number; last_eff_at: number; last_load: string };
/** A sample as it came (`raw`, its row's `at`) and as it is read (`at`). */
type Read = Sample & { raw: number };

const readOf = (raw: number, load: Load): Read => ({ ...readAt({ at: raw, load }), raw });
const rowRead = (r: { at: number; load: string }): Read => readOf(r.at, JSON.parse(r.load) as Load);

/** Writes the pair (`a`, `b`, by read time) into the relay's buckets and day. */
function putPair(sql: SqlStorage, relay: string, a: Sample, b: Sample): void {
  for (const step of STEPS) {
    const s = emptyBucket();
    if (!addPair(s, a, b)) break;
    sql.exec(`INSERT INTO relay_buckets (relay, step, bucket, secs, sent, recv, packets, dropped, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (relay, step, bucket) DO UPDATE SET secs = secs + excluded.secs, sent = MAX(sent, excluded.sent), recv = MAX(recv, excluded.recv),
      packets = packets + excluded.packets, dropped = dropped + excluded.dropped, open = MAX(open, excluded.open)`,
    relay, step, Math.floor(b.at / step), s.secs, s.sent!, s.recv!, s.packets, s.dropped, s.open!);
  }
  const day = Math.floor(b.at / DAY);
  if (Math.floor(a.at / DAY) !== day) return;
  sql.exec(`INSERT INTO relay_daily (relay, day, bytes, frames) VALUES (?, ?, ?, ?)
    ON CONFLICT (relay, day) DO UPDATE SET bytes = bytes + excluded.bytes, frames = frames + excluded.frames`,
  relay, day, grew(a.load.sent, b.load.sent), grew(a.load.frames, b.load.frames));
}

/** The relay's rollup made again from all its samples (none kept: all of it gone). */
export function rebuildRelayRollup(sql: SqlStorage, relay: string): void {
  sql.exec("DELETE FROM relay_rollup_dirty WHERE relay = ?", relay);
  sql.exec("DELETE FROM relay_buckets WHERE relay = ?", relay);
  sql.exec("DELETE FROM relay_daily WHERE relay = ?", relay);
  sql.exec("DELETE FROM relay_rollup_meta WHERE relay = ?", relay);
  const rows = sql.exec<{ at: number; load: string }>("SELECT at, load FROM samples WHERE relay = ? ORDER BY at", relay).toArray();
  if (rows.length === 0) return;
  // (by read time, those read at the same second in the order they came: relayLoadView's order)
  const samples = rows.map(rowRead).sort((a, b) => a.at - b.at);
  const buckets = new Map<string, BucketSums & { step: number; bucket: number }>();
  const days = new Map<number, { bytes: number; frames: number }>();
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1]!, samples[i]!];
    for (const step of STEPS) {
      const bucket = Math.floor(b.at / step);
      const key = `${step}:${bucket}`;
      const s = buckets.get(key) ?? { ...emptyBucket(), step, bucket };
      if (!addPair(s, a, b)) break;
      buckets.set(key, s);
    }
    const day = Math.floor(b.at / DAY);
    if (Math.floor(a.at / DAY) !== day) continue;
    const d = days.get(day) ?? { bytes: 0, frames: 0 };
    d.bytes += grew(a.load.sent, b.load.sent);
    d.frames += grew(a.load.frames, b.load.frames);
    days.set(day, d);
  }
  for (const s of buckets.values()) {
    sql.exec("INSERT INTO relay_buckets (relay, step, bucket, secs, sent, recv, packets, dropped, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", relay, s.step, s.bucket, s.secs, s.sent!, s.recv!, s.packets, s.dropped, s.open!);
  }
  for (const [day, d] of days) sql.exec("INSERT INTO relay_daily (relay, day, bytes, frames) VALUES (?, ?, ?, ?)", relay, day, d.bytes, d.frames);
  const last = samples.at(-1)!;
  sql.exec("INSERT INTO relay_rollup_meta (relay, max_raw_at, sample_count, last_eff_at, last_load) VALUES (?, ?, ?, ?, ?)",
    relay, rows.at(-1)!.at, rows.length, last.at, JSON.stringify(last.load));
}

/**
 * A sample just put (`raw`, `load`), the relay's newest before it having come at `before` (null: none), and how many
 * of its samples went with it as too old (`gone`): added to its rollup where it came in order, else that made again.
 */
export function rollUp(sql: SqlStorage, relay: string, raw: number, load: Load, before: number | null, gone: number, dirty: boolean): void {
  const meta = sql.exec<Meta>(ROLLUP_SQL.meta, relay).toArray()[0];
  const b = readOf(raw, load);
  if (!dirty && meta && before !== null && meta.max_raw_at === before && raw > before && b.at >= meta.last_eff_at) {
    putPair(sql, relay, { at: meta.last_eff_at, load: JSON.parse(meta.last_load) as Load }, b);
    sql.exec("UPDATE relay_rollup_meta SET max_raw_at = ?, sample_count = sample_count + 1 - ?, last_eff_at = ?, last_load = ? WHERE relay = ?", raw, gone, b.at, JSON.stringify(load), relay);
  } else if (!meta && before === null) {
    sql.exec("INSERT INTO relay_rollup_meta (relay, max_raw_at, sample_count, last_eff_at, last_load) VALUES (?, ?, ?, ?, ?)", relay, raw, 1, b.at, JSON.stringify(load));
  } else {
    rebuildRelayRollup(sql, relay);
  }
}

/** The relays whose samples were written without their rollup (the triggers on `samples` say so): made again as read. */
export function dirtyRelays(sql: SqlStorage): Set<string> {
  return new Set(sql.exec<{ relay: string }>("SELECT relay FROM relay_rollup_dirty").toArray().map((r) => r.relay));
}

/**
 * What record wrote, its rollup's own: the samples of other relays than `relay` that went as too old (`gone`, by
 * relay; none of what they show) taken off what their rollups count, and none of them, nor `relay`, marked written
 * without it, but those that were before (`dirty`).
 */
export function samplesGone(sql: SqlStorage, gone: Map<string, number>, relay: string, dirty: Set<string>): void {
  for (const [r, n] of gone) if (r !== relay) sql.exec("UPDATE relay_rollup_meta SET sample_count = sample_count - ? WHERE relay = ?", n, r);
  for (const r of new Set([relay, ...gone.keys()])) if (!dirty.has(r)) sql.exec("DELETE FROM relay_rollup_dirty WHERE relay = ?", r);
}

/**
 * What pruneRollup deletes, each relay's along its primary key: a bucket or day ends no later than `oldest` where its
 * index is at most floor(oldest / its length) - 1 (`(bucket + 1) * step <= oldest`, kept bare so the key bounds it).
 */
export const PRUNE_SQL = {
  buckets: "DELETE FROM relay_buckets WHERE relay = ? AND step = ? AND bucket <= ?",
  daily: "DELETE FROM relay_daily WHERE relay = ? AND day <= ?",
} as const;

/**
 * What is kept of buckets and days older than every sample kept (`oldest`), and of relays with none left, gone. A
 * relay has buckets or days only with its `relay_rollup_meta` row (both written and taken out together: putPair,
 * rebuildRelayRollup), so those rows name every relay to prune.
 */
export function pruneRollup(sql: SqlStorage, oldest: number): void {
  const relays = sql.exec<{ relay: string; sample_count: number }>("SELECT relay, sample_count FROM relay_rollup_meta").toArray();
  for (const { relay } of relays) {
    for (const step of STEPS) sql.exec(PRUNE_SQL.buckets, relay, step, Math.floor(oldest / step) - 1);
    sql.exec(PRUNE_SQL.daily, relay, Math.floor(oldest / DAY) - 1);
  }
  for (const { relay, sample_count } of relays) if (sample_count <= 0) rebuildRelayRollup(sql, relay);
}

/**
 * The relay's rollup as its samples are now: made again where they are not what it last saw (written without it,
 * or from before it). Its newest sample's time, null with none.
 */
function current(sql: SqlStorage, relay: string): number | null {
  let meta = sql.exec<Meta>(ROLLUP_SQL.meta, relay).toArray()[0];
  if (!meta || sql.exec(ROLLUP_SQL.dirty, relay).toArray().length > 0) {
    rebuildRelayRollup(sql, relay);
    meta = sql.exec<Meta>(ROLLUP_SQL.meta, relay).toArray()[0];
  }
  return meta?.max_raw_at ?? null;
}

/** The first sample of the day from `midnight` by read time, and the one before it among those that came from `from`. */
function crossing(sql: SqlStorage, relay: string, midnight: number, from: number): { a: Read; b: Read } | null {
  let b: Read | null = null;
  // (read no later than it came, and less than GAP earlier: one that came GAP after the best is read after it)
  for (let at = midnight; ; ) {
    const rows = sql.exec<{ at: number; load: string }>(ROLLUP_SQL.after, relay, at).toArray();
    let done = rows.length < 64;
    for (const r of rows) {
      if (b !== null && r.at - GAP >= b.at) { done = true; break; }
      const s = rowRead(r);
      if (s.at >= midnight && (b === null || s.at < b.at)) b = s;
    }
    if (done || rows.length === 0) break;
    at = rows.at(-1)!.at + 1;
  }
  if (b === null) return null;
  let a: Read | null = null;
  for (let below = midnight + GAP; ; ) {
    const rows = sql.exec<{ at: number; load: string }>(ROLLUP_SQL.before, relay, from, below).toArray();
    let done = rows.length < 64;
    for (const r of rows) {
      if (a !== null && r.at < a.at) { done = true; break; }
      const s = rowRead(r);
      if (s.at < midnight && (a === null || s.at > a.at)) a = s;
    }
    if (done || rows.length === 0) break;
    below = rows.at(-1)!.at;
  }
  return a === null ? null : { a, b };
}

/** What the relay carried since midnight UTC (of `now`), as relayLoadView counts it of its samples that came from `from`. */
function todayOf(sql: SqlStorage, relay: string, now: number, from: number): { bytes: number; frames: number } {
  const midnight = Math.floor(now / DAY) * DAY;
  const today = { bytes: 0, frames: 0 };
  const edge = crossing(sql, relay, midnight, from);
  if (edge) {
    today.bytes += grew(edge.a.load.sent, edge.b.load.sent);
    today.frames += grew(edge.a.load.frames, edge.b.load.frames);
  }
  const day = sql.exec<{ bytes: number; frames: number }>(ROLLUP_SQL.daily, relay, midnight / DAY).toArray()[0];
  if (day) {
    today.bytes += day.bytes;
    today.frames += day.frames;
  }
  return today;
}

/** A range of the relay's buckets as relayLoadView makes it. */
function seriesFrom(sql: SqlStorage, relay: string, now: number, step: number, count: number) {
  const first = Math.floor(now / step) - count + 1;
  const sums = new Map<number, BucketSums>();
  for (const r of sql.exec<{ bucket: number } & BucketSums>(ROLLUP_SQL.buckets, relay, step, first, first + count - 1)) {
    sums.set(r.bucket - first, { secs: r.secs, sent: r.sent, recv: r.recv, packets: r.packets, dropped: r.dropped, open: r.open });
  }
  return seriesOf(now, step, count, (k) => sums.get(k));
}

/** The relay's view at `now`: relayLoadView of its week of samples, from its rollup. */
export function rolledView(sql: SqlStorage, relay: string, now: number): RelayLoadView {
  const newest = current(sql, relay);
  const from = now - WEEK - GAP;
  if (newest === null || newest < from) return relayLoadView(relay, [], now);
  // Its last minutes, and the last it sent (read at most GAP before the newest came).
  const recent = sql.exec<{ at: number; load: string }>(ROLLUP_SQL.since, relay, Math.max(from, Math.min(now - NOW, newest - GAP))).toArray();
  const head = relayLoadView(relay, recent.map((r) => ({ at: r.at, load: JSON.parse(r.load) as Load })), now);
  return { ...head, today: todayOf(sql, relay, now, from), day: seriesFrom(sql, relay, now, 300, 288), week: seriesFrom(sql, relay, now, 3600, 168) };
}

/** What the relay carried since midnight UTC, as relay-load.ts `today` counted it of its samples since GAP before it. */
export function rolledToday(sql: SqlStorage, relay: string, now: number): { bytes: number; frames: number } {
  if (current(sql, relay) === null) return { bytes: 0, frames: 0 };
  const midnight = Math.floor(now / DAY) * DAY;
  return todayOf(sql, relay, now, midnight - GAP);
}
