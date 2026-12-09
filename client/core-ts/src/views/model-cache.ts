// The Profile overview's 模型缓存 (the `profilesOverview` view's `cache`): how well each model's main calls read their
// prompts from the cache on each runtime they ran on, over the last 6 hours, 24 hours and week, of the stations the
// workspace's accounts are on (each said its own: GET /profiles/pace's cacheQuarters and cacheHours, station
// store/usage-cache.ts). A model is put together however its stations spelled it (`model-key.ts` `key`), never across
// runtimes: the same model read by Claude Code and through Antigravity caches nothing alike.
import * as format from "../format.ts";
import { key as modelKey } from "../shapes/model-key.ts";
import * as model from "../shapes/model.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const QUARTER_MS = 900_000;
const HOUR_MS = 3_600_000;
/// The models shown (those that took in most over the week first), and of them those with their trend.
export const CACHE_ROWS_MOST = 12;
export const CACHE_TRENDS_MOST = 8;

/// One span's numbers, a list to keep what a change sends small (topic-bytes.test.ts), in `CACHE_SPAN`'s order: `hit` and
/// `drop` in tenths of a percent (`drop` -1: no continuation to lose), `totalIn` and `lostTok` in thousands of tokens,
/// `penaltyUsd` -1 where a model had no price. `trend`: two characters a slot (`TREND_LEVELS`, base-64 high/low of
/// tenths of a percent 0..1000, `..` where nothing was taken in), each of its own non-overlapping slot. `drops`:
/// `;`-separated per-slot `hot,ttl,switch` counts in base-36 (empty between `;` when all zero; `""` when no slot had
/// any drop).
export type CacheSpan = { n: number[]; trend: string; drops: string };
export const CACHE_SPAN = ["hit", "drop", "totalIn", "lostTok", "cont", "dropHot", "dropTtl", "dropSwitch", "penaltyUsd"] as const;
/// A trend slot's base-64 alphabet (two chars per slot encode 0..1000 tenths of a percent).
export const TREND_LEVELS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
/// A model's caching on one runtime over the span asked.
export type ModelCache = { key: string; model: string; runtime: string; runtimeText: string } & CacheSpan;
/// The spans a page asks (`modelCache`'s `span`): the last 6 hours by quarter hour, 24 hours and the week by hour.
export const CACHE_SPANS = ["h6", "h24", "d7"] as const;
export type CacheSpanName = (typeof CACHE_SPANS)[number];

/// What a bucket adds up: totalIn, cacheRead, cont, drop, dropHot, dropTtl, dropSwitch, expTok, lostTok, penalty, and
/// whether every bucket of it had a price.
type Sum = [number, number, number, number, number, number, number, number, number, number, boolean];
const FIELDS = ["totalIn", "cacheRead", "cont", "drop", "dropHot", "dropTtl", "dropSwitch", "expTok", "lostTok"] as const;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const zero = (): Sum => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, true];

/// A station's list by (model's key, runtime) and `at`.
type Buckets = Map<string, Map<number, Sum>>;
const listRead = new WeakMap<object, Buckets>();
function bucketsOf(list: unknown): Buckets | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const kept = listRead.get(list);
  if (kept !== undefined) return kept;
  const out: Buckets = new Map();
  for (const r of list as J[]) {
    const m = str(r?.model);
    const runtime = str(r?.runtime);
    const at = r?.at;
    if (m === "" || runtime === "" || typeof at !== "number") continue;
    const k = `${runtime}/${modelKey(m)}`;
    let byAt = out.get(k);
    if (byAt === undefined) out.set(k, byAt = new Map());
    let s = byAt.get(at);
    if (s === undefined) byAt.set(at, s = zero());
    for (let i = 0; i < FIELDS.length; i++) s[i] = (s[i] as number) + num(r[FIELDS[i]!]);
    if (typeof r.penaltyUsd === "number" && Number.isFinite(r.penaltyUsd)) s[9] += r.penaltyUsd;
    else s[10] = false;
  }
  listRead.set(list, out);
  return out;
}

function add(dst: Sum, src: Sum): void {
  for (let i = 0; i < 10; i++) dst[i] = (dst[i] as number) + (src[i] as number);
  if (!src[10]) dst[10] = false;
}

/// The sum of `byAt` from `from` to `to`, both in.
function within(byAt: Map<number, Sum> | undefined, from: number, to: number): Sum {
  const s = zero();
  if (byAt === undefined) return s;
  for (let at = from; at <= to; at++) {
    const b = byAt.get(at);
    if (b !== undefined) add(s, b);
  }
  return s;
}

const pm = (part: number, whole: number) => Math.round((part / whole) * 1000);
const hitOf = (s: Sum) => (s[0] > 0 ? pm(s[1], s[0]) : -1);
const b36 = (v: number) => (v > 0 ? Math.trunc(v).toString(36) : "0");

function spanOf(byAt: Map<number, Sum> | undefined, last: number, width: number, trend: { ends: number; step: number; width: number } | null): CacheSpan | undefined {
  const s = within(byAt, last - width + 1, last);
  if (s[0] <= 0 && s[2] <= 0) return undefined;
  let points = "";
  let drops = "";
  if (trend !== null) {
    const dropParts: string[] = [];
    let anyDrop = false;
    for (let i = trend.ends - 1; i >= 0; i--) {
      const end = last - i * trend.step;
      const slot = within(byAt, end - trend.width + 1, end);
      const hit = hitOf(slot);
      if (hit < 0) points += "..";
      else {
        const clamped = Math.max(0, Math.min(1000, hit));
        points += TREND_LEVELS[clamped >> 6]! + TREND_LEVELS[clamped & 63]!;
      }
      const hot = slot[4], ttl = slot[5], sw = slot[6];
      if (hot > 0 || ttl > 0 || sw > 0) {
        anyDrop = true;
        dropParts.push(`${b36(hot)},${b36(ttl)},${b36(sw)}`);
      } else dropParts.push("");
    }
    if (anyDrop) drops = dropParts.join(";");
  }
  const k = (tok: number) => Math.round(tok / 1000);
  return {
    n: [Math.max(0, hitOf(s)), s[7] > 0 ? pm(s[8], s[7]) : -1, k(s[0]), k(s[8]), s[2], s[4], s[5], s[6], s[10] ? Math.round(s[9] * 100) / 100 : -1],
    trend: points,
    drops,
  };
}

/// The models' caching of the stations `stations` names (`pace`: what each said of GET /profiles/pace) over `span`, at
/// `now`: those that took in most over the span first (then over the week, then by key), at most CACHE_ROWS_MOST, those
/// with nothing in the span left out; `hidden`: how many more had something in it.
export function modelCaches(stations: readonly string[], pace: (station: string) => J, now: number, span: CacheSpanName): { rows: ModelCache[]; hidden: number } {
  const hours: Buckets = new Map();
  const quarters: Buckets = new Map();
  const merge = (into: Buckets, from: Buckets | null) => {
    if (from === null) return;
    for (const [k, byAt] of from) {
      let mine = into.get(k);
      if (mine === undefined) into.set(k, mine = new Map());
      for (const [at, s] of byAt) {
        const was = mine.get(at);
        if (was === undefined) mine.set(at, [...s] as Sum);
        else add(was, s);
      }
    }
  };
  for (const station of stations) {
    const said = pace(station);
    merge(hours, bucketsOf(said?.cacheHours));
    if (span === "h6") merge(quarters, bucketsOf(said?.cacheQuarters));
  }
  const q = Math.floor(now / QUARTER_MS);
  const h = Math.floor(now / HOUR_MS);
  const ranked: { k: string; span: number; week: number }[] = [];
  for (const [k, byAt] of hours) {
    const inSpan = span === "h6" ? within(quarters.get(k), q - 23, q) : within(byAt, span === "h24" ? h - 23 : h - 167, h);
    if (inSpan[0] <= 0 && inSpan[2] <= 0) continue;
    ranked.push({ k, span: inSpan[0], week: within(byAt, h - 167, h)[0] });
  }
  ranked.sort((a, b) => b.span - a.span || b.week - a.week || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const out: ModelCache[] = [];
  for (const r of ranked) {
    if (out.length >= CACHE_ROWS_MOST) break;
    const trend = out.length < CACHE_TRENDS_MOST;
    const made = span === "h6" ? spanOf(quarters.get(r.k), q, 24, trend ? { ends: 24, step: 1, width: 1 } : null)
      : span === "h24" ? spanOf(hours.get(r.k), h, 24, trend ? { ends: 24, step: 1, width: 1 } : null)
      : spanOf(hours.get(r.k), h, 168, trend ? { ends: 28, step: 6, width: 6 } : null);
    if (made === undefined) continue;
    const slash = r.k.indexOf("/");
    const runtime = r.k.slice(0, slash);
    out.push({ key: r.k, model: model.name(r.k.slice(slash + 1)), runtime, runtimeText: format.runtimeLabel(runtime), ...made });
  }
  return { rows: out, hidden: ranked.length - out.length };
}
