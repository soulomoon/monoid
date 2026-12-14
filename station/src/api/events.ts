// GET /events: what changed, as it changes, pushed. Changes that come in a burst go out
// as one event per session, and one round of the shared chat list; a thread's entries go out as they are written; `host` adds
// host samples, `job` a job's output as it grows, `live` sessions as they run. Keepalives and host samples only while
// someone follows. The same event names and data as the Rust station's; what is told to everyone also carries an
// `id:`, its number in the log of it (event-log.ts: `<run>.<n>`), which clients from before ignore.
//
// The sessions at work are the station's to follow: a stream asked `running=1` is told what every one its viewer sees
// does as it does it (sessions/live.ts `running`), from where each stood as the stream opened, and a session starting
// asks nothing of any client (FOLLOWS). With `spare=1` and `open=<key>` (cellular networks), only those open sessions'
// live events are sent (SPARED). Nothing of before is told: a device reads what it lacks of a transcript as it
// reads anything it lacks, knowing from a session's summary how far its transcript goes (`transcriptLength`).
//
// A client's stream is replaced by another whenever what it follows changes (a client from before, naming the sessions
// it follows: one starts or stops running; any client: what a page shows of the host, a job's log, a login): what
// was told to everyone between the new one being asked for and its being here went only to the old one, and was lost
// where the client let go of the old one before it had read that. So what is told to everyone is kept a while, and a
// stream asked for `since` the last id its predecessor gave is first told again what came after it (the same ids), or
// `missed` when that is not kept any more (or was another run's): the client then reads the station again.
//
// The same goes for a stream that comes back after its link went down (on a weak link, every minute or so: the link
// moved to a better way, or lost its way): told what it missed, a client reads nothing again, where it used to read all
// the station holds (a slow link's minutes). So while a viewer may come back (KEPT_MS after the last stream went) what is
// told is still made and kept; a viewer's overview is told against what their streams were told last (one telling for
// all their streams, kept like the rest), and the one that comes back is told how it stands now. Each device makes its
// sidebar and a thread's summary itself from what it is told (client/core-ts/src/station/rows-after.ts,
// thread-after.ts): a station makes neither for a viewer (cores before api/oldest.ts OLDEST_CORE, which needed them,
// are refused). Its answer
// says it was (`stillfail-resumed: 1`). Past KEPT_MS with nobody, nothing more is made, and nothing before can be resumed.
//
// The same again when the station process is replaced (an update: on a station 32 a day, each with every device's streams
// cut): what is kept, and what each viewer's streams were told of their overview, go over to the next
// process (`handOver`, `takeUp`), which goes on with the same run and numbers, made and kept as while nobody follows,
// so a stream that comes back to it is resumed as the old one would have. What it is to tell before then waits, and is
// told after what it goes on from. Not resumed there, each device read all the station holds at once, while the new
// process was starting (it stopped answering up to 13 s). A crash hands nothing over: its streams are told they missed
// it; nor does one the next stopped waiting for (what it hands over late is older than what the next told since).
//
// Where the Rust re-read a job's log every second, a log is watched (fs.watch).
//
// What is said in a thread is told as the store wrote it: its entries come with the change, and are made into what the
// pages show here (`said`), with nothing read first. What else a change touches (the shared chat list, a session's
// summary, a job) is read by the station's own reader (`told`: read/pool.ts), which nothing a device asks
// takes: on a station (2026-11-02) both shared two readers, and a message just said was told 50 s late.
import { type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Viewer, managesStation, readOnly } from "../mesh/credential.ts";
import { type Lang, isLang } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import type { Readers } from "../read/pool.ts";
import { type EntryRow, type InWorkspace, type StoreChange, sees } from "../store/rows.ts";
import type { Answer } from "./request.ts";
import type { Clock } from "effect";
import { Fibers } from "../ops/fibers.ts";
import { EventLog, KEPT_MS, type Kept, type Logged } from "./event-log.ts";
import type { OverviewRound } from "./overview.ts";

const PING_MS = 25_000;
const HOST_MS = 10_000;
/// What the agents spent is told at most this often (the first change at once, the last at the end of the while): it
/// changes with every model call, some seconds apart while agents work, and each telling has a page showing usage read
/// again what changed (every client from before it, all of it: some 200 KB).
const USAGE_EVERY_MS = 60_000;
const WORKLOAD_EVERY_MS = 60_000;
/// Background overview changes (process state, profile checks, backup progress, decision checks) coalesce so bursts
/// emit one full overview at most this often; direct `overviewChanged()` calls remain immediate.
const OVERVIEW_SOON_MS = 10_000;
/// Legacy streams (without `overviewPatch=1`) receive full ~168 KB overviews; when only `counts` changes, coalesce
/// full pushes per device to at most once every 30s until clients upgrade to incremental patches.
export const OVERVIEW_COUNTS_ONLY_LEGACY_MS = 30_000;
/// Low-disk warning threshold matching client/core-ts/src/views/models.ts (`<= 10 GiB` or `<= 10%` of totalBytes).
const LOW_DISK_BYTES = 10 * 1024 * 1024 * 1024;
/// Bucket size for free-disk bytes when truly low (`<= 10 GiB`): matches whole-GB display without per-write churn.
const LOW_DISK_STEP = 512 * 1024 * 1024;
/// Bucket size for drives above 10 GiB free that are still `<= 10%` free (e.g. 94 GiB / 1858 GiB): 1% of the drive,
/// within 2 to 4 GiB, so the free space a warning says is never further off than that.
const PCT_DISK_MIN_STEP = 2 * 1024 * 1024 * 1024;
const PCT_DISK_MAX_STEP = 4 * 1024 * 1024 * 1024;
/// Fraction of a disk step freeBytes must move past a bucket boundary before changing buckets (hysteresis).
const DISK_HYSTERESIS_DIVISOR = 4;
/// Bucket size for when a healthy backup place was last brought level: the row says it as "N minutes ago"
/// (client/core-ts/src/copies.ts), so it is told again as it moves on, not at every pass.
const COPIES_AT_STEP_MS = 10 * 60_000;
/// Viewers whose overview one round makes together before letting the event loop go (`Events.flush`).
export const OVERVIEW_VIEWER_BATCH = 4;

function pctDiskStep(total: number): number {
  return Math.min(PCT_DISK_MAX_STEP, Math.max(PCT_DISK_MIN_STEP, Math.floor(total / 100)));
}

/// The free-disk bucket a comparable overview was told with (`low:<n>` / `pct:<n>`), kept for hysteresis.
export type DiskBucket = { regime: "low" | "pct"; index: number; total: number };
/// A comparable overview as told to a viewer: its text, its disk bucket, and where in the text each top-level key's
/// serialized value is (`[start, end)`), so the next telling needs no `JSON.parse` of the last one (`Events.flush`)
/// and no second copy of it. Null `keys`: not a plain object.
export type OverviewMemo = { text: string; disk: DiskBucket | null; keys: Map<string, [number, number]> | null };

/// The bucket a told disk's `freeBytes` and `totalBytes` say, as they read back from its JSON text.
function diskBucketOf(freeBytes: unknown, totalBytes: unknown): DiskBucket | null {
  if (typeof freeBytes !== "string") return null;
  const match = /^(low|pct):(-?\d+)$/.exec(freeBytes);
  if (match === null) return null;
  return {
    regime: match[1] as "low" | "pct",
    index: Number(match[2]),
    // JSON tells a number that is not finite as `null`.
    total: typeof totalBytes === "number" && Number.isFinite(totalBytes) ? totalBytes : 0,
  };
}

function previousDiskBucket(previous: string | undefined): DiskBucket | null {
  if (previous === undefined) return null;
  try {
    const parsed = JSON.parse(previous);
    const disk = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).disk : null;
    if (disk === null || typeof disk !== "object" || Array.isArray(disk)) return null;
    const d = disk as Record<string, unknown>;
    return diskBucketOf(d.freeBytes, d.totalBytes);
  } catch {
    return null;
  }
}

function diskStepBucket(regime: "low" | "pct", free: number, step: number, total: unknown, prev: DiskBucket | null): { label: string; bucket: DiskBucket | null } {
  const told = (index: number) => {
    const label = `${regime}:${index}`;
    return { label, bucket: diskBucketOf(label, total) };
  };
  if (prev !== null && prev.regime === regime) {
    const prevStep = regime === "low" ? LOW_DISK_STEP : (prev.total > 0 ? pctDiskStep(prev.total) : 0);
    if (prevStep === step) {
      const margin = Math.floor(step / DISK_HYSTERESIS_DIVISOR);
      if (free > prev.index * step - margin && free < (prev.index + 1) * step + margin) {
        return told(prev.index);
      }
    }
  }
  return told(Math.floor(free / step));
}

/// Comparable snapshot of an overview for `overviewTold` deduplication: omits volatile machine telemetry, process
/// RSS drift, and healthy backup progress ticks. Normalizes free-disk bytes into step buckets with hysteresis against
/// `previous` while preserving immediate warning-level transitions. The emitted event keeps the exact overview.
export function overviewComparable(value: unknown, previous?: string): string {
  return overviewComparableMemo(value, previousDiskBucket(previous)).text;
}

/// `overviewComparable` against an already parsed previous disk bucket, serialized once key by key: its text is byte
/// for byte `JSON.stringify` of the normalized overview (a plain object: keys whose value serializes to nothing are
/// left out), and the keys' serialized values compare the next telling without parsing this one.
export function overviewComparableMemo(value: unknown, prevDisk: DiskBucket | null): OverviewMemo {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { text: JSON.stringify(value), disk: null, keys: null };
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  delete out.machine;
  let told: DiskBucket | null = null;
  const disk = src.disk;
  if (disk !== null && typeof disk === "object" && !Array.isArray(disk)) {
    const d = disk as Record<string, unknown>;
    const free = d.freeBytes;
    if (typeof free === "number") {
      const total = typeof d.totalBytes === "number" ? d.totalBytes : 0;
      let bucket = "ok";
      const stepped = free <= LOW_DISK_BYTES ? diskStepBucket("low", free, LOW_DISK_STEP, d.totalBytes, prevDisk)
        : total > 0 && free * 10 <= total ? diskStepBucket("pct", free, pctDiskStep(total), d.totalBytes, prevDisk)
        : null;
      if (stepped !== null) {
        bucket = stepped.label;
        told = stepped.bucket;
      }
      out.disk = { ...d, freeBytes: bucket };
    } else told = diskBucketOf(free, d.totalBytes);
  }
  if (Array.isArray(src.processes)) {
    out.processes = src.processes.map((p) => {
      if (p === null || typeof p !== "object" || Array.isArray(p)) return p;
      const { rssMb: _, ...rest } = p as Record<string, unknown>;
      return rest;
    });
  }
  if (Array.isArray(src.profiles)) {
    out.profiles = src.profiles.map((item) => normalizeProfileComparable(item));
  }
  const copies = src.copies;
  if (copies !== null && typeof copies === "object" && !Array.isArray(copies)) {
    const c = copies as Record<string, unknown>;
    const headTo = typeof c.to === "number" ? c.to : 0;
    const normTarget = (item: unknown) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
      const t = item as Record<string, unknown>;
      const { to: tTo, at: tAt, ...rest } = t;
      const synced = typeof tTo === "number" && headTo > 0 ? tTo >= headTo : tTo === headTo;
      return { ...rest, synced, at: typeof tAt === "number" ? Math.floor(tAt / COPIES_AT_STEP_MS) : (tAt ?? null) };
    };
    // (whether it has chats at all decides what is offered on it: the count beyond that is progress)
    const { to: _to, chats, ...restCopies } = c;
    const normCopies: Record<string, unknown> = { ...restCopies, hasData: headTo > 0, hasChats: typeof chats === "number" ? chats > 0 : (chats ?? null) };
    if (Array.isArray(c.keepers)) normCopies.keepers = c.keepers.map(normTarget);
    if (c.backup !== null && typeof c.backup === "object" && !Array.isArray(c.backup)) {
      const b = c.backup as Record<string, unknown>;
      normCopies.backup = Array.isArray(b.s3) ? { ...b, s3: b.s3.map(normTarget) } : b;
    }
    out.copies = normCopies;
  }
  // (one telling itself what it is: serialized as a whole, as before)
  if (typeof out.toJSON === "function") return { text: JSON.stringify(out), disk: told, keys: null };
  const keys = new Map<string, [number, number]>();
  const parts: string[] = [];
  let offset = 1; // after `{`
  for (const key of Object.keys(out)) {
    const serialized = JSON.stringify(out[key]) as string | undefined;
    if (serialized === undefined) continue;
    const prefix = `${JSON.stringify(key)}:`;
    if (parts.length > 0) offset += 1; // `,`
    const start = offset + prefix.length;
    const end = start + serialized.length;
    keys.set(key, [start, end]);
    parts.push(prefix + serialized);
    offset = end;
  }
  return { text: `{${parts.join(",")}}`, disk: told, keys };
}

/// `overviewChangedKeys` of two memoed tellings, from where each key's value is in their texts, parsing neither.
export function changedKeysFromMemos(prev: OverviewMemo, next: OverviewMemo): string[] {
  const changed: string[] = [];
  const differs = (a: [number, number] | undefined, b: [number, number] | undefined) =>
    a === undefined || b === undefined || a[1] - a[0] !== b[1] - b[0] || prev.text.slice(a[0], a[1]) !== next.text.slice(b[0], b[1]);
  for (const [key, at] of prev.keys!) if (differs(at, next.keys!.get(key))) changed.push(key);
  for (const key of next.keys!.keys()) if (!prev.keys!.has(key)) changed.push(key);
  return changed.sort();
}

type NormalizedProfiles = {
  json: string | undefined;
  ids: string[] | null;
  norms: string[] | null;
  vis: string[] | null;
  stamps: (readonly number[] | null)[] | null;
};

function profileVisibilitySignature(p: unknown): string {
  if (p === null || typeof p !== "object" || Array.isArray(p)) return "";
  const rec = p as Record<string, unknown>;
  const acc = rec.access !== null && typeof rec.access === "object" && !Array.isArray(rec.access) ? (rec.access as Record<string, unknown>) : null;
  return JSON.stringify([
    rec.runtime ?? null,
    rec.runtimes ?? null,
    rec.service ?? null,
    acc?.kind ?? null,
    acc?.service ?? null,
    acc?.provider ?? null,
  ]);
}

const QUOTA_RESET_BUCKET_MS = 60_000;

function normalizeQuotaResetStamp(v: unknown, stampsOut?: number[]): unknown {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return v;
  stampsOut?.push(v);
  return `m:${Math.max(1, Math.round(v / QUOTA_RESET_BUCKET_MS))}`;
}

function normalizeQuotaWindows(v: unknown, stampsOut?: number[]): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((w) => {
    if (w === null || typeof w !== "object" || Array.isArray(w) || !Object.hasOwn(w, "resetsAt")) return w;
    const rec = w as Record<string, unknown>;
    const norm = normalizeQuotaResetStamp(rec.resetsAt, stampsOut);
    return norm === rec.resetsAt ? w : { ...rec, resetsAt: norm };
  });
}

function normalizeQuotaResets(v: unknown, stampsOut?: number[]): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((r) => {
    if (r === null || typeof r !== "object" || Array.isArray(r) || !Array.isArray((r as Record<string, unknown>).expiries)) return r;
    const rec = r as Record<string, unknown>;
    return { ...rec, expiries: (rec.expiries as unknown[]).map((e) => normalizeQuotaResetStamp(e, stampsOut)) };
  });
}

function normalizeQuotaComparableFields(quota: Record<string, unknown>, stampsOut?: number[]): Record<string, unknown> {
  let copy: Record<string, unknown> | null = null;
  if (Array.isArray(quota.windows)) {
    copy ??= { ...quota };
    copy.windows = normalizeQuotaWindows(quota.windows, stampsOut);
  }
  if (Array.isArray(quota.scoped)) {
    copy ??= { ...quota };
    copy.scoped = normalizeQuotaWindows(quota.scoped, stampsOut);
  }
  if (Array.isArray(quota.resetExpiries)) {
    copy ??= { ...quota };
    copy.resetExpiries = quota.resetExpiries.map((e) => normalizeQuotaResetStamp(e, stampsOut));
  }
  if (Array.isArray(quota.resets)) {
    copy ??= { ...quota };
    copy.resets = normalizeQuotaResets(quota.resets, stampsOut);
  }
  return copy ?? quota;
}

/// Whether two profiles' raw reset/expiry timestamps differ while at least one side sits within +/-60s of `now`
/// (preserving exact expiry-boundary transitions across `now` without causing unchanged timestamps to flip across the boundary).
function profileStampsDifferNearNow(a: readonly number[] | null | undefined, b: readonly number[] | null | undefined, now: number): boolean {
  if (a === b) return false;
  if (!a || !b || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x !== y && (Math.abs(x - now) <= QUOTA_RESET_BUCKET_MS || Math.abs(y - now) <= QUOTA_RESET_BUCKET_MS)) {
      return true;
    }
  }
  return false;
}

function profileStampsExactEqual(
  a: readonly (readonly number[] | null)[] | null,
  b: readonly (readonly number[] | null)[] | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (!x || !y || x.length !== y.length) return false;
    for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
  }
  return true;
}

function profilesStampsDifferNearNow(
  a: readonly (readonly number[] | null)[] | null,
  b: readonly (readonly number[] | null)[] | null,
  now: number,
): boolean {
  if (a === b) return false;
  if (a === null || b === null || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (profileStampsDifferNearNow(a[i], b[i], now)) return true;
  }
  return false;
}

function normalizeProfileComparable(p: unknown, stampsOut?: number[]): unknown {
  if (p === null || typeof p !== "object" || Array.isArray(p)) return p;
  const rec = p as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  const check = rec.check;
  let checkAt: number | undefined;
  if (check !== null && typeof check === "object" && !Array.isArray(check) && Object.hasOwn(check, "checkedAt")) {
    const { checkedAt, ...rest } = check as Record<string, unknown>;
    if (typeof checkedAt === "number") checkAt = checkedAt;
    copy ??= { ...rec };
    copy.check = rest;
  }
  const quota = rec.quota;
  let quotaAt: number | undefined;
  if (quota !== null && typeof quota === "object" && !Array.isArray(quota)) {
    const qRec = quota as Record<string, unknown>;
    const normalized = normalizeQuotaComparableFields(qRec, stampsOut);
    if (Object.hasOwn(qRec, "checkedAt")) {
      const { checkedAt, ...rest } = normalized;
      copy ??= { ...rec };
      if (typeof checkedAt === "number") {
        quotaAt = checkedAt;
        // Hour-bucket `quota.checkedAt` so same-hour polls stay silent while hour crossings emit once to refresh `profilePace`.
        copy.quota = { ...rest, checkedAt: Math.floor(checkedAt / 3_600_000) };
      } else {
        copy.quota = rest;
      }
    } else if (normalized !== qRec) {
      copy ??= { ...rec };
      copy.quota = normalized;
    }
  }
  if (checkAt !== undefined && quotaAt !== undefined) {
    copy ??= { ...rec };
    // Preserve `present.ts` plan precedence flip (`quota.checkedAt > check.checkedAt`) without churning on every tick.
    copy.__quotaNewer = quotaAt > checkAt;
  }
  return copy ?? p;
}

/// Per-flush shared serialization caches: objects shared across viewers in one `Events.flush()` round are serialized
/// once instead of once per viewer/device, and normalized views (`disk`, `processes`, `copies`, `profiles`) are reused as well.
type OverviewJsonCache = {
  raw: WeakMap<object, string>;
  normProcs: WeakMap<object, string>;
  normCopies: WeakMap<object, string>;
  normProfiles: WeakMap<object, NormalizedProfiles>;
  normDisk: WeakMap<object, Map<string, { disk: DiskBucket | null; json: string | undefined }>>;
};

function newOverviewJsonCache(): OverviewJsonCache {
  return { raw: new WeakMap(), normProcs: new WeakMap(), normCopies: new WeakMap(), normProfiles: new WeakMap(), normDisk: new WeakMap() };
}

function stringifyCached(val: unknown, cache?: WeakMap<object, string>): string | undefined {
  if (cache !== undefined && val !== null && typeof val === "object") {
    if (cache.has(val)) return cache.get(val);
    const s = JSON.stringify(val) as string | undefined;
    if (s !== undefined) cache.set(val, s);
    return s;
  }
  return JSON.stringify(val) as string | undefined;
}

function normalizeDiskComparable(disk: unknown, prevDisk: DiskBucket | null, cache?: OverviewJsonCache): { disk: DiskBucket | null; json: string | undefined } {
  if (disk === null || typeof disk !== "object" || Array.isArray(disk)) {
    return { disk: null, json: stringifyCached(disk, cache?.raw) };
  }
  const prevKey = prevDisk === null ? "" : `${prevDisk.regime}:${prevDisk.index}:${prevDisk.total}`;
  let byPrev = cache?.normDisk.get(disk);
  const hit = byPrev?.get(prevKey);
  if (hit !== undefined) return hit;
  const d = disk as Record<string, unknown>;
  const free = d.freeBytes;
  let told: DiskBucket | null = null;
  let norm: unknown = disk;
  if (typeof free === "number") {
    const total = typeof d.totalBytes === "number" ? d.totalBytes : 0;
    let bucket = "ok";
    const stepped = free <= LOW_DISK_BYTES ? diskStepBucket("low", free, LOW_DISK_STEP, d.totalBytes, prevDisk)
      : total > 0 && free * 10 <= total ? diskStepBucket("pct", free, pctDiskStep(total), d.totalBytes, prevDisk)
      : null;
    if (stepped !== null) {
      bucket = stepped.label;
      told = stepped.bucket;
    }
    norm = { ...d, freeBytes: bucket };
  } else told = diskBucketOf(free, d.totalBytes);
  const res = { disk: told, json: JSON.stringify(norm) as string | undefined };
  if (cache !== undefined) {
    if (byPrev === undefined) cache.normDisk.set(disk, (byPrev = new Map()));
    byPrev.set(prevKey, res);
  }
  return res;
}

function normalizeProcessesComparable(processes: unknown, cache?: OverviewJsonCache): string | undefined {
  if (!Array.isArray(processes)) return stringifyCached(processes, cache?.raw);
  if (cache?.normProcs.has(processes)) return cache.normProcs.get(processes);
  const norm = processes.map((p) => {
    if (p === null || typeof p !== "object" || Array.isArray(p)) return p;
    const { rssMb: _, ...rest } = p as Record<string, unknown>;
    return rest;
  });
  const json = JSON.stringify(norm) as string | undefined;
  if (cache !== undefined && json !== undefined) cache.normProcs.set(processes, json);
  return json;
}

function normalizeCopiesComparable(copies: unknown, cache?: OverviewJsonCache): string | undefined {
  if (copies === null || typeof copies !== "object" || Array.isArray(copies)) return stringifyCached(copies, cache?.raw);
  if (cache?.normCopies.has(copies)) return cache.normCopies.get(copies);
  const c = copies as Record<string, unknown>;
  const headTo = typeof c.to === "number" ? c.to : 0;
  const normTarget = (item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const t = item as Record<string, unknown>;
    const { to: tTo, at: tAt, ...rest } = t;
    const synced = typeof tTo === "number" && headTo > 0 ? tTo >= headTo : tTo === headTo;
    return { ...rest, synced, at: typeof tAt === "number" ? Math.floor(tAt / COPIES_AT_STEP_MS) : (tAt ?? null) };
  };
  // (whether it has chats at all decides what is offered on it: the count beyond that is progress)
  const { to: _to, chats, ...restCopies } = c;
  const normCopies: Record<string, unknown> = { ...restCopies, hasData: headTo > 0, hasChats: typeof chats === "number" ? chats > 0 : (chats ?? null) };
  if (Array.isArray(c.keepers)) normCopies.keepers = c.keepers.map(normTarget);
  if (c.backup !== null && typeof c.backup === "object" && !Array.isArray(c.backup)) {
    const b = c.backup as Record<string, unknown>;
    normCopies.backup = Array.isArray(b.s3) ? { ...b, s3: b.s3.map(normTarget) } : b;
  }
  const json = JSON.stringify(normCopies) as string | undefined;
  if (cache !== undefined && json !== undefined) cache.normCopies.set(copies, json);
  return json;
}

function normalizeProfilesComparable(profiles: unknown, cache?: OverviewJsonCache): NormalizedProfiles {
  if (!Array.isArray(profiles)) {
    return { json: stringifyCached(profiles, cache?.raw), ids: null, norms: null, vis: null, stamps: null };
  }
  if (cache?.normProfiles.has(profiles)) return cache.normProfiles.get(profiles)!;
  const ids: string[] = [];
  const seenIds = new Set<string>();
  const norms: string[] = [];
  const vis: string[] = [];
  const stamps: (readonly number[] | null)[] = [];
  let valid = profiles.length > 0;
  for (const item of profiles) {
    const itemStamps: number[] = [];
    const normJson = JSON.stringify(normalizeProfileComparable(item, itemStamps)) ?? "null";
    norms.push(normJson);
    stamps.push(itemStamps.length > 0 ? itemStamps : null);
    if (valid) {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const id = (item as Record<string, unknown>).id;
        if (typeof id === "string" && id !== "" && !seenIds.has(id)) {
          seenIds.add(id);
          ids.push(id);
          vis.push(profileVisibilitySignature(item));
          continue;
        }
      }
      valid = false;
    }
  }
  const json = `[${norms.join(",")}]`;
  const res: NormalizedProfiles = valid ? { json, ids, norms, vis, stamps } : { json, ids: null, norms: null, vis: null, stamps };
  if (cache !== undefined) cache.normProfiles.set(profiles, res);
  return res;
}

/// Lightweight comparable memo kept per device in memory: stores each top-level key's serialized value (shared by
/// reference across devices in a flush round) instead of pinning a flat ~160 KB string per device in V8 old space.
type OverviewKeyMemo = {
  keyValues: Map<string, string> | null;
  order: string[];
  whole: string | null;
  disk: DiskBucket | null;
  hasMachine: boolean;
  profileIds: string[] | null;
  profileNorms: string[] | null;
  profileVis: string[] | null;
  profileStamps: (readonly number[] | null)[] | null;
  at: number;
};

/// Top-level overview keys stripped or normalized during change detection: always refreshed with their raw values in
/// `overview-patch` so clients keep seeing fresh host/disk/process memory/copy progress on every push.
const OVERVIEW_REFRESH_KEYS = ["machine", "disk", "processes", "copies"] as const;

function buildOverviewKeyMemo(value: unknown, prevDisk: DiskBucket | null, cache: OverviewJsonCache, at: number): OverviewKeyMemo {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { keyValues: null, order: [], whole: JSON.stringify(value), disk: null, hasMachine: false, profileIds: null, profileNorms: null, profileVis: null, profileStamps: null, at };
  }
  const src = value as Record<string, unknown>;
  if (typeof src.toJSON === "function") {
    const memo = overviewComparableMemo(value, prevDisk);
    return { keyValues: null, order: [], whole: memo.text, disk: memo.disk, hasMachine: false, profileIds: null, profileNorms: null, profileVis: null, profileStamps: null, at };
  }
  const keyValues = new Map<string, string>();
  const order: string[] = [];
  let told: DiskBucket | null = null;
  let hasMachine = false;
  let profileIds: string[] | null = null;
  let profileNorms: string[] | null = null;
  let profileVis: string[] | null = null;
  let profileStamps: (readonly number[] | null)[] | null = null;
  for (const key of Object.keys(src)) {
    if (key === "machine") {
      if (src.machine !== undefined && stringifyCached(src.machine, cache.raw) !== undefined) hasMachine = true;
      continue;
    }
    let serialized: string | undefined;
    if (key === "disk") {
      const d = normalizeDiskComparable(src.disk, prevDisk, cache);
      told = d.disk;
      serialized = d.json;
    } else if (key === "processes") {
      serialized = normalizeProcessesComparable(src.processes, cache);
    } else if (key === "copies") {
      serialized = normalizeCopiesComparable(src.copies, cache);
    } else if (key === "profiles") {
      const p = normalizeProfilesComparable(src.profiles, cache);
      serialized = p.json;
      profileIds = p.ids;
      profileNorms = p.norms;
      profileVis = p.vis;
      profileStamps = p.stamps;
    } else {
      serialized = stringifyCached(src[key], cache.raw);
    }
    if (serialized === undefined) continue;
    keyValues.set(key, serialized);
    order.push(key);
  }
  return { keyValues, order, whole: null, disk: told, hasMachine, profileIds, profileNorms, profileVis, profileStamps, at };
}

function memoToText(memo: OverviewKeyMemo): string {
  if (memo.keyValues === null) return memo.whole!;
  const parts: string[] = [];
  for (const key of memo.order) parts.push(`${JSON.stringify(key)}:${memo.keyValues.get(key)!}`);
  return `{${parts.join(",")}}`;
}

function memosEqual(a: OverviewKeyMemo, b: OverviewKeyMemo, now: number): boolean {
  if (a.keyValues === null || b.keyValues === null) return memoToText(a) === memoToText(b);
  if (a.order.length !== b.order.length) return false;
  for (let i = 0; i < a.order.length; i++) {
    const key = a.order[i]!;
    if (key !== b.order[i] || a.keyValues.get(key) !== b.keyValues.get(key)) return false;
  }
  if (a.keyValues.has("profiles") && profilesStampsDifferNearNow(a.profileStamps, b.profileStamps, now)) return false;
  return true;
}

function changedKeysFromKeyMemos(prev: OverviewKeyMemo, next: OverviewKeyMemo, now: number): string[] {
  if (prev.keyValues === null || next.keyValues === null) return overviewChangedKeys(memoToText(prev), memoToText(next));
  const changed: string[] = [];
  for (const [key, val] of prev.keyValues) {
    if (next.keyValues.get(key) !== val || (key === "profiles" && profilesStampsDifferNearNow(prev.profileStamps, next.profileStamps, now))) {
      changed.push(key);
    }
  }
  for (const key of next.keyValues.keys()) if (!prev.keyValues.has(key)) changed.push(key);
  return changed.sort();
}

/// Serializes the exact raw `overview` payload reusing key JSON strings already produced for `memo` and `cache`.
/// Byte-for-byte identical to `JSON.stringify(value)` while skipping re-serialization of unchanged shared keys.
export function serializeRawOverview(value: unknown, memo?: OverviewKeyMemo, cache?: OverviewJsonCache): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  const src = value as Record<string, unknown>;
  if (typeof src.toJSON === "function") return JSON.stringify(src);
  const parts: string[] = [];
  const kv = memo?.keyValues ?? null;
  for (const key of Object.keys(src)) {
    let serialized: string | undefined;
    if (kv !== null && key !== "machine" && key !== "disk" && key !== "processes" && key !== "copies" && key !== "profiles") {
      serialized = kv.get(key);
    } else {
      serialized = stringifyCached(src[key], cache?.raw);
    }
    if (serialized === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return `{${parts.join(",")}}`;
}

/// Serializes a top-level `overview-patch` (`{"set":{...},"del":[...]}`) between `prevMemo` and `nextMemo`.
/// Reuses serialized key values already produced for `nextMemo` and `cache`, and always refreshes the raw values of
/// normalized/stripped keys (`machine`, `disk`, `processes`, `copies`) so clients never drift on sub-bucket telemetry.
/// Returns null when a top-level patch cannot represent the value (caller falls back to full `overview`).
export function serializeOverviewPatch(
  value: unknown,
  prevMemo: OverviewKeyMemo,
  nextMemo: OverviewKeyMemo,
  changedKeys: readonly string[],
  cache?: OverviewJsonCache,
  profilePatch = false,
  now = nextMemo.at,
): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const src = value as Record<string, unknown>;
  if (typeof src.toJSON === "function" || prevMemo.keyValues === null || nextMemo.keyValues === null) return null;
  const delKeys: string[] = [];
  for (const key of prevMemo.keyValues.keys()) if (!nextMemo.keyValues.has(key)) delKeys.push(key);
  if (prevMemo.hasMachine && !nextMemo.hasMachine) delKeys.push("machine");
  delKeys.sort();

  const setKeySet = new Set<string>();
  for (const key of changedKeys) if (nextMemo.keyValues.has(key)) setKeySet.add(key);
  for (const key of OVERVIEW_REFRESH_KEYS) {
    if (Object.hasOwn(src, key) && src[key] !== undefined) setKeySet.add(key);
  }
  let profilesPatchJson: string | null = null;
  if (
    profilePatch &&
    setKeySet.has("profiles") &&
    Array.isArray(src.profiles) &&
    prevMemo.profileIds !== null &&
    nextMemo.profileIds !== null &&
    prevMemo.profileNorms !== null &&
    nextMemo.profileNorms !== null &&
    prevMemo.profileVis !== null &&
    nextMemo.profileVis !== null &&
    prevMemo.profileIds.length === nextMemo.profileIds.length &&
    src.profiles.length === nextMemo.profileIds.length
  ) {
    let idsMatch = true;
    for (let i = 0; i < prevMemo.profileIds.length; i++) {
      if (prevMemo.profileIds[i] !== nextMemo.profileIds[i]) {
        idsMatch = false;
        break;
      }
    }
    if (idsMatch) {
      const changedProfiles: string[] = [];
      let visibilityStable = true;
      for (let i = 0; i < nextMemo.profileIds.length; i++) {
        if (
          prevMemo.profileNorms[i] !== nextMemo.profileNorms[i] ||
          profileStampsDifferNearNow(prevMemo.profileStamps?.[i], nextMemo.profileStamps?.[i], now)
        ) {
          // If a profile's runtime/service/access visibility signature changed, fall back to full `set.profiles` so
          // runtime-compat projection can cleanly remove profiles that became unsupported for older clients.
          if (prevMemo.profileVis[i] !== nextMemo.profileVis[i]) {
            visibilityStable = false;
            break;
          }
          changedProfiles.push(stringifyCached(src.profiles[i], cache?.raw) ?? "null");
        }
      }
      if (visibilityStable && changedProfiles.length > 0 && changedProfiles.length < nextMemo.profileIds.length) {
        setKeySet.delete("profiles");
        profilesPatchJson = `{"set":[${changedProfiles.join(",")}]}`;
      }
    }
  }
  const setParts: string[] = [];
  for (const key of [...setKeySet].sort()) {
    let serialized: string | undefined;
    if (key === "machine" || key === "disk" || key === "processes" || key === "copies" || key === "profiles") {
      serialized = stringifyCached(src[key], cache?.raw);
    } else {
      serialized = nextMemo.keyValues.get(key);
    }
    if (serialized === undefined) continue;
    setParts.push(`${JSON.stringify(key)}:${serialized}`);
  }
  if (setParts.length === 0 && delKeys.length === 0 && profilesPatchJson === null) return null;
  const parts: string[] = [];
  if (setParts.length > 0) parts.push(`"set":{${setParts.join(",")}}`);
  if (delKeys.length > 0) parts.push(`"del":${JSON.stringify(delKeys)}`);
  if (profilesPatchJson !== null) parts.push(`"profilesPatch":${profilesPatchJson}`);
  return `{${parts.join(",")}}`;
}

function readProfilesPatchSet(raw: unknown): [string, unknown][] | null {
  if (raw === undefined) return [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const set = (raw as { set?: unknown }).set;
  if (!Array.isArray(set)) return null;
  const out: [string, unknown][] = [];
  for (const item of set) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const id = (item as Record<string, unknown>).id;
    if (typeof id !== "string" || id === "") return null;
    out.push([id, item]);
  }
  return out;
}

/// Owned by one queued patch. A failed merge discards the entire state, including any
/// earlier edits in that frame. Only arrays parsed here are ever changed in place.
class OverviewPatch {
  private readonly set = new Map<string, unknown>();
  private readonly del = new Set<string>();
  private readonly edits = new Map<string, unknown>();
  private positions?: { first: Map<string, number>; scanned: number };

  static merge(previous: string | OverviewPatch, next: string): OverviewPatch | null {
    const patch = typeof previous === "string" ? new OverviewPatch() : previous;
    if (typeof previous === "string" && !patch.apply(previous, true)) return null;
    if (!patch.apply(next, false)) return null;
    return patch.set.size || patch.del.size || patch.edits.size ? patch : null;
  }

  private resetProfiles() {
    this.edits.clear();
    this.positions = undefined;
  }

  private apply(json: string, initial: boolean): boolean {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      return false;
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
    const { set, del, profilesPatch } = raw as { set?: unknown; del?: unknown; profilesPatch?: unknown };
    const items = readProfilesPatchSet(profilesPatch);
    if (items === null) return false;
    // The first frame seeds all three sections independently, even if they overlap.
    if (set !== null && typeof set === "object" && !Array.isArray(set)) {
      for (const [key, value] of Object.entries(set)) {
        this.set.set(key, value);
        this.del.delete(key);
        if (key === "profiles") this.resetProfiles();
      }
    }
    if (Array.isArray(del)) {
      for (const key of del) {
        if (typeof key !== "string") continue;
        if (!initial) this.set.delete(key);
        this.del.add(key);
        if (key === "profiles") this.resetProfiles();
      }
    }
    if (!items.length) return true;
    if (!initial && this.del.has("profiles")) return false;
    if (initial || !this.set.has("profiles")) {
      for (const [id, item] of items) this.edits.set(id, item);
      return true;
    }
    const base = this.set.get("profiles");
    if (!Array.isArray(base)) return false;
    // Extend the index only as far as an edit needs. Replacements preserve the id,
    // so each row is visited at most once until the next whole array or deletion.
    const positions = this.positions ??= { first: new Map<string, number>(), scanned: 0 };
    for (const [id, item] of items) {
      let at = positions.first.get(id);
      while (at === undefined && positions.scanned < base.length) {
        const i = positions.scanned++;
        const row = base[i];
        if (row === null || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string") continue;
        if (!positions.first.has(row.id)) positions.first.set(row.id, i);
        if (row.id === id) at = i;
      }
      if (at === undefined) return false;
      base[at] = item;
    }
    this.edits.clear();
    return true;
  }

  json(): string {
    const setKeys = [...this.set.keys()].sort();
    const delKeys = [...this.del].sort();
    const parts: string[] = [];
    if (setKeys.length > 0) parts.push(`"set":{${setKeys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(this.set.get(k))}`).join(",")}}`);
    if (delKeys.length > 0) parts.push(`"del":${JSON.stringify(delKeys)}`);
    if (this.edits.size > 0) parts.push(`"profilesPatch":{"set":${JSON.stringify([...this.edits.values()])}}`);
    return `{${parts.join(",")}}`;
  }
}

export function mergeOverviewPatchJson(prevJson: string, nextJson: string): string | null {
  return OverviewPatch.merge(prevJson, nextJson)?.json() ?? null;
}

/// Top-level keys whose serialized value differs between two comparable overview snapshots (names only, never values).
export function overviewChangedKeys(previous: string, next: string): string[] {
  try {
    const a = JSON.parse(previous);
    const b = JSON.parse(next);
    if (a === null || typeof a !== "object" || Array.isArray(a) || b === null || typeof b !== "object" || Array.isArray(b)) return ["$"];
    const aRec = a as Record<string, unknown>;
    const bRec = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(aRec), ...Object.keys(bRec)]);
    const changed: string[] = [];
    for (const key of keys) {
      if (JSON.stringify(aRec[key]) !== JSON.stringify(bRec[key])) changed.push(key);
    }
    return changed.sort();
  } catch {
    return ["?"];
  }
}
/// What the streams tell is read by the station's own reader (read/pool.ts), never behind what a device asked.
const TOLD = { told: true };
/// A stream's answer when it was told first what came after `since` (the client then reads nothing again).
export const RESUMED = "stillfail-resumed";
/// With RESUMED: where the log was as the stream joined (`<run>.<n>`). What it tells up to it is told again, what came
/// while the client was not here; after it, as it happens (the client's app moves only what happens as it is watched).
export const HEAD = "stillfail-head";
/// With RESUMED: the stream emits a zero-cursor `event: replay-end` once synchronous replay finishes.
export const REPLAY_END = "stillfail-replay-end";
/// A stream's answer when it was asked `running=1` and is told what every session at work its viewer sees does, as it
/// does it, without asking for any (`live` events, from where each stood as it was opened; nothing of before): the
/// client then follows no session by name, and reads what it lacks of a transcript as it reads anything it lacks.
export const FOLLOWS = "stillfail-follows";
/// A running-session snapshot includes each current output rate, and a quiet rate is cleared.
export const LIVE_RATES = "stillfail-live-rates";
export const USAGE_DAYS = "stillfail-usage-days";
/// A stream's answer when it was asked `running=1&spare=1` and is told `live` events only for the open sessions it named.
export const SPARED = "stillfail-spared";

/// Where what is told goes over to the next process at a handover (`handOver`), in the data directory: beside the hub's
/// sessions (sessions/hub.ts `handoverFile`).
export const eventsHandoverFile = (dataDir: string) => join(dataDir, "run", "events.json");

/// What the events need of the rest of the station.
export type EventsDeps = {
  readers: Readers;
  /// What was just said in a thread (its entries, or its letters, as the store wrote them), as the pages show it (read/
  /// views.ts `entryViews`: with its authors' names), in `lang`: made on this thread, nothing waited on.
  said(thread: number, entries: EntryRow[], lang: Lang): unknown[];
  /// Its time (a TestClock in tests).
  clock?: Clock.Clock;
  subscribe(listener: (change: StoreChange) => void): () => void;
  /// A host sample (GET /host's answer).
  host(): Promise<unknown>;
  /// A job's log path (watched for changes), and its last `lines` as GET /jobs/:id/log answers them, read by the
  /// readers (null: the job is not there).
  jobLog(id: string): string | null;
  logNow(id: string, lines: number): Promise<{ text: string; outputAt: number | null } | null>;
  /// A session's live steps, from `from`, to `send`, until the returned function is called; its transcript
  /// entries in brief (`brief`, read/transcript.ts) for a client that asks so.
  live?(key: string, from: number, last: number | null, send: (message: unknown) => void, brief: boolean): () => void;
  /// The sessions at work the station follows itself (sessions/live.ts `running`), and each as it is now (where its
  /// transcript ends, the steps in flight): what a stream that follows them is told as it opens.
  held?(): string[];
  heldNow?(keys: string[]): Promise<Record<string, unknown[]>>;
  /// Whether a session is still there (a summary is told only of one that is).
  sessionExists(key: string): boolean;
  /// Whether a live result still belongs to a session visible to this viewer, in one lookup when available.
  liveSeen?(viewer: Viewer, key: string): boolean;
  /// The overview as `viewer` sees it, in `lang` (GET /overview); none until the agents' side is up.
  overview?(viewer: Viewer, lang: Lang, round?: OverviewRound): Promise<unknown>;
  /// A session's process state (the overview counts running and warm ones).
  processState?(key: string): string;
  /// Someone follows again, after nobody did (allowances are read again then).
  followed?(): void;
  /// Whether `viewer` sees a session, a thread or a job: those of their workspace's chats.
  /// None: every one.
  seen?(viewer: Viewer, of: { session: string } | { thread: number } | { job: string }): boolean;
  /// `seen` of every viewer, what it names looked up once (seen.ts `seerOf`): asked once for what is told to every stream.
  seer?(of: { session: string } | { thread: number } | { job: string }): (viewer: Viewer) => boolean;
  /// A login's terminal: `send` given its screen now and as it changes, until the returned
  /// function is called.
  loginScreen?(id: string, send: (screen: { rows: string[]; cursor: { x: number; y: number }; echo: boolean; live: boolean }) => void, viewer: Viewer): () => void;
  /// Whether `viewer` is a member of that vault of their workspace now (vault/secrets.ts `inVault`): whom its requests
  /// are told to. None: of none.
  inVault?(viewer: Viewer, vault: string): boolean;
  /// Where what is told goes over to the next process (`eventsHandoverFile`), and the process before this one
  /// (ops/previous.ts: its pid, none when none held the station, and its end): what that one handed over is taken up
  /// once it is gone, and only what it did. None: nothing goes over.
  handover?: { file: string; previous: { pid: number | null; gone: Promise<void> } };
  /// Every workspace this station belongs to (home and joined), so workspace-scoped broadcasts (screens) emit into the
  /// resume log for all workspaces even when some have no currently connected client.
  workspaces?: () => { workspace: string; home: boolean }[];
  /// Called during handover takeUp when legacy unscoped `screens` entries were discarded, to re-emit scoped snapshots.
  refreshScreens?: (langs: Lang[]) => void;
};

/// A viewer's streams in one language: what their sidebar and overview are told by. A person in two of the station's
/// workspaces is two viewers.
const viewerKey = (viewer: Viewer, lang: Lang) => `${viewer.email}\0${viewer.workspace}\0${lang}`;
/// A device's overview identity: per-device fields (`device`, `lockDevice`, `lockId`) belong to each device alone,
/// so tracking overviews per device avoids false pushes when another device reconnects and delivers lock changes to
/// the affected device alone.
const overviewKey = (viewer: Viewer, lang: Lang) => `${viewer.email}\0${viewer.workspace}\0${lang}\0${viewer.device}`;

/// Whom an event is for, as data (what is kept goes over to the next process with it): the streams all it says holds
/// of; nothing said, every one.
export type To = {
  /// Asked in that language.
  lang?: Lang;
  /// That viewer's in that language (`viewerKey`): their sidebar, their overview, a thread as they have it.
  viewer?: string;
  /// That device alone (within `viewer`): per-device overviews carrying that device's own `viewer` state.
  device?: string;
  /// Whose viewer has that email (in any case), is in that workspace, is one of those people (`sub`), may only read or
  /// not (`readOnly`), or manages the station (`managers`: workspace owner or admin).
  email?: string;
  workspace?: string;
  subs?: string[];
  readOnly?: boolean;
  managers?: boolean;
  /// Whose viewer is a member of that vault of their workspace (`inVault`) as it is told: one who left it is not told
  /// of it again.
  vault?: string;
  /// Whose viewer sees that session, thread or job (`seen`), or the chats of that workspace (store/rows.ts `sees`; null:
  /// the home one).
  sees?: { session: string } | { thread: number } | { job: string } | { ws: string | null };
};

/// Whether `to` is for a stream of `viewer`'s in `lang`. `whose`: whether its viewer sees a session, a thread or a job
/// (none: every one), and is a member of a vault (none: of none).
export const isFor = (to: To, { viewer, lang }: { viewer: Viewer; lang: Lang }, whose: Pick<EventsDeps, "seen" | "inVault"> = {}): boolean =>
  (to.lang === undefined || to.lang === lang) &&
  (to.viewer === undefined || to.viewer === viewerKey(viewer, lang)) &&
  (to.device === undefined || to.device === viewer.device) &&
  (to.email === undefined || to.email.toLowerCase() === viewer.email.toLowerCase()) &&
  (to.workspace === undefined || to.workspace === viewer.workspace) &&
  (to.subs === undefined || to.subs.includes(viewer.sub)) &&
  (to.readOnly === undefined || to.readOnly === readOnly(viewer)) &&
  (to.managers === undefined || to.managers === managesStation(viewer)) &&
  (to.vault === undefined || whose.inVault?.(viewer, to.vault) === true) &&
  (to.sees === undefined || ("ws" in to.sees ? sees(viewer, to.sees.ws) : (whose.seen?.(viewer, to.sees) ?? true)));

// Keep this in sync with member_events_shared.pion. Bump it when a new reader changes existing rows.
const SHARED_ROW_VERSION = 2;

/// What goes over to the next process (`eventsHandoverFile`), by whom (`pid`) and when it was written: what the log
/// keeps, what each device's streams were told last of their overview, by `overviewKey`, who followed last, and the shared
/// chat list as it was told last.
type Handed = {
  pid: number; at: number; log: Kept<To>; overviews: [string, string][]; last: { viewer: Viewer; lang: Lang } | null;
  overviewSeqs?: [string, number][];
  shared?: { rows: [string, string][]; until: number; rowVersion?: number };
  names?: [string, string][];
  langs?: Lang[];
};

/// Removes what was handed over (taken up, or not to be): never a throw, as a stream waits on the taking up.
async function removeHanded(file: string): Promise<void> {
  try {
    await rm(file, { force: true });
  } catch (error) {
    log.warn("events", "what was handed over is not removed", { error: (error as Error).message });
  }
}

export type HubEventStream = {
  id: number;
  send(ids: number[], text: string): void;
};

type EventOptions = { noping?: boolean; signal?: AbortSignal; hub?: HubEventStream; profilePatch?: boolean };

type OverviewFrame = [text: string, full: true] | [text: string, full: false, patchJson: string, id: string];

type StreamLinks = { prev?: StreamPiece; next?: StreamPiece };
type PendingPatch = StreamLinks & ({ text: string; patchJson: string } | { merged: OverviewPatch; id: string });
type StreamPiece = (StreamLinks & { text: string }) | PendingPatch;

/// Ordinary frames stay in FIFO order. A replacement belongs at the tail with its newer id.
/// Only the two pending overview frames can be removed from the middle.
class StreamQueue {
  private first?: StreamPiece;
  private last?: StreamPiece;
  private full?: StreamPiece;
  private patch?: PendingPatch;

  get empty() { return this.first === undefined; }
  get hasFull() { return this.full !== undefined; }

  private append(piece: StreamPiece) {
    piece.prev = this.last;
    if (this.last) this.last.next = piece;
    else this.first = piece;
    this.last = piece;
  }

  private unlink(piece: StreamPiece) {
    if (piece.prev) piece.prev.next = piece.next;
    else this.first = piece.next;
    if (piece.next) piece.next.prev = piece.prev;
    else this.last = piece.prev;
    if (piece === this.full) this.full = undefined;
    if (piece === this.patch) this.patch = undefined;
  }

  push(text: string) {
    this.append({ text });
  }

  overview([text, full, patchJson, id]: OverviewFrame) {
    if (full) {
      if (this.full) this.unlink(this.full);
      if (this.patch) this.unlink(this.patch);
      this.full = { text };
      this.append(this.full);
    } else {
      const previous = this.patch;
      if (previous) this.unlink(previous);
      // Keep an isolated frame verbatim. Only a second frame pays for parsing.
      const merged = previous && OverviewPatch.merge("merged" in previous ? previous.merged : previous.patchJson, patchJson);
      this.patch = merged ? { merged, id } : { text, patchJson };
      this.append(this.patch);
    }
  }

  shift(): string | undefined {
    const piece = this.first;
    if (!piece) return;
    this.unlink(piece);
    if ("merged" in piece) return `id: ${piece.id}\nevent: overview-patch\ndata: ${piece.merged.json()}\n\n`;
    return piece.text;
  }
}

type Client = {
  id: number;
  viewer: Viewer;
  lang: Lang;
  host: boolean;
  noping: boolean;
  hub?: HubEventStream;
  /// Told what every session at work its viewer sees does (`running=1`, FOLLOWS).
  running: boolean;
  /// When non-null (`spare=1`), only these open session keys receive `live` events.
  spare: Set<string> | null;
  /// Opted into top-level `overview-patch` deltas after a baseline (`overviewPatch=1`).
  overviewPatch: boolean;
  /// Opted into per-profile `profilesPatch.set` deltas inside `overview-patch` (`profilePatch=1`).
  profilePatch: boolean;
  /// What is told of those it is told as they are now meanwhile, until it is (`heldNow`): then, after it.
  heldWaits?: Map<string, unknown[]>;
  send(event: string, data: unknown): void;
  raw(text: string): void;
  /// Enqueues an overview (`full=true`) or `overview-patch` (`full=false`). A full overview supersedes any
  /// unconsumed overview / overview-patch still queued; an incoming `overview-patch` merges with any unconsumed
  /// queued `overview-patch` at the tail using the newer `id` so bursts never amplify healthy streams to full.
  rawOverview(...frame: OverviewFrame): void;
  /// True when this stream still has an unconsumed *full* overview waiting in its queue.
  hasPendingFullOverview(): boolean;
  /// What it follows besides (live sessions, job logs): ended with it.
  stops: (() => void)[];
  /// Ends its stream from this side: its client opens another.
  end(): void;
};

export class Events {
  private readonly clients = new Set<Client>();
  // Each device's streams in join order. The last one out releases its pending counts update.
  private readonly overviewClients = new Map<string, Set<Client>>();
  private readonly pingClients = new Set<Client>();
  private readonly hostClients = new Set<Client>();
  private readonly runningClients = new Set<Client>();
  private readonly sparedClients = new Map<string, Set<Client>>();
  private next = 1;
  private stopPing: (() => void) | null = null;
  /// What is told to everyone, kept for a stream that takes over from another or comes back (event-log.ts), or the
  /// process before this one's, gone on with (`takeUp`).
  private log = new EventLog<To>();
  /// With nobody following, the end of the while one may come back (KEPT_MS): what is told is still made until then.
  private lingering: (() => void) | null = null;
  /// Who followed last: whose names a thread's entries are read with while nobody does.
  private last: { viewer: Viewer; lang: Lang } | null = null;
  /// Languages seen by active or lingering streams, so screen updates while lingering reach returning streams.
  private langs = new Set<Lang>();
  /// What each viewer's streams were last told of their overview (JSON), by viewer and language (`viewerKey`): what
  /// changes is told against it.
  /// The chat list as it was told last to every stream (row id → JSON). Kept while a stream may return, and handed over
  /// with the event log so changes during a handover are told too.
  private sharedTold: Map<string, string> | null = null;
  private sharedReading: Promise<void> | null = null;
  private openingShared = 0;
  /// Handed-over comparable overview texts from the previous process, promoted into `overviewMemo` on first compare.
  private overviewTold = new Map<string, string>();
  /// Timestamp (`handed.at`) of entries taken up into `overviewTold`, so untouched entries expire after `KEPT_MS`.
  private overviewToldTakenAt = -Infinity;
  /// Lightweight per-device comparable memos sharing serialized key strings across devices in a flush round.
  private overviewMemo = new Map<string, OverviewKeyMemo>();
  /// Latest `EventLog` sequence number sent as an `overview` per `overviewKey`, so resuming streams catch missed
  /// overviews without pinning ~160 KB snapshots per device inside `EventLog.#kept`.
  private overviewToldSeq = new Map<string, number>();
  /// Last timestamp a full `overview` was actually emitted per `overviewKey` (never updated on suppressed compares).
  private overviewFullSentAt = new Map<string, number>();
  /// Earliest due timestamp per deferred legacy `counts`-only `overviewKey`, driven by one shared trailing timer so
  /// co-scheduled devices flush together in a single `OverviewRound`.
  private overviewCountsDue = new Map<string, number>();
  private overviewCountsTimer: { at: number; stop: () => void } | null = null;
  private deps: EventsDeps;
  /// What changed since the last round: sessions (their events), the overview, and the sessions and threads whose rows
  /// of the shared chat list to read again (`items`), or all of it (`whole`).
  private dirty = Events.clean();
  private static clean() {
    return {
      sessions: new Set<string>(),
      overview: false,
      overviewReasons: new Set<string>(),
      overviewOf: new Set<string>(),
      overviewMissed: new Map<string, Client[]>(),
      whole: false,
      items: { sessions: new Set<string>(), threads: new Set<number>() },
    };
  }
  /// The process state last told per session.
  private states = new Map<string, string>();
  /// How many times each session's taking of its messages was told (`session-pending`): a summary read across one is
  /// older than it.
  private taken = new Map<string, number>();
  private flushing: Promise<void> | null = null;
  private time: Fibers;
  private timers: (() => void)[] = [];
  private lastHost = "";
  /// When usage was last told, the telling waiting for the end of the while (USAGE_EVERY_MS), and when the earliest of
  /// the calls recorded since it was told was made (null: one was recorded without saying when).
  private usageTold = -Infinity;
  private usageLater: (() => void) | null = null;
  private usageFrom: number | null | undefined = undefined;
  private workloadTold = -Infinity;
  private workloadLater: (() => void) | null = null;
  /// When a broadcast overview was last flushed and any pending coalesced flush for background changes.
  private overviewToldAt = -Infinity;
  private overviewLater: (() => void) | null = null;
  private overviewSoonReasons = new Set<string>();
  /// What is read to be told once read (a thread's entries, a job): waited for before what is told goes over.
  private reading = new Set<Promise<void>>();
  /// Until what the process before this one handed over is taken up (`takeUp`): no stream is answered before, and what
  /// is to be told waits (`early`, in order), to be told after what it goes on from.
  private taking: Promise<void> | null = null;
  /// The taking up itself, once the process before is gone (a read of a file): a handover meanwhile waits for it, so
  /// that what is there is either taken up or left for the next, never removed under it.
  private takingUp: Promise<void> | null = null;
  /// What the handovers wrote, numbered: a second write of this process's never shares the first's file beside.
  private handings = 0;
  private early: (() => void)[] = [];
  /// Handed over to the next process: nothing more is told.
  private handed = false;

  constructor(deps: EventsDeps) {
    this.deps = deps;
    this.time = new Fibers("events", deps.clock);
    deps.subscribe((change) => this.storeChanged(change));
    const handover = deps.handover;
    if (handover) {
      const take = () => (this.takingUp = this.takeUp(handover.file, handover.previous.pid));
      // Never fails: every stream waits on it, and a failure nobody waits on would end the process.
      this.taking = handover.previous.gone.then(take, take).catch((error) => log.warn("events", "what the process before told is not taken up", { error: (error as Error).message }));
    }
  }

  /// Takes up what the process before this one handed over (`handOver`), once it is gone: the log goes on from it, the
  /// same run and numbers, each viewer's sidebar and overview told against what it told them, and what is told is made
  /// and kept from now as while nobody follows; so a stream that comes back here is resumed as it would have been there.
  /// None (a crash), another's than the process before (`from`), older than KEPT_MS, or not read: a run of its own, as
  /// before. What was to be told meanwhile is told then, after it.
  private async takeUp(file: string, from: number | null): Promise<void> {
    // Stopped before it was its turn: what is there is the next one's, and nothing more is told.
    if (this.handed) return void this.tookUp();
    let text: string | null = null;
    let unread: Error | null = null;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread = error as Error;
    }
    if (text !== null || unread !== null) await removeHanded(file);
    // (Only taken up here: a handover waits for this before it looks whether it was its turn.)
    if (this.handed) return void this.tookUp();
    const early = this.tookUp();
    if (text !== null || unread !== null) {
      try {
        if (unread !== null) throw unread;
        const handed: Handed = JSON.parse(text!);
        const now = this.time.now();
        // From the one that held the station before, or, none holding it, the one that let go of it last as it stopped.
        // Another's was written by one waited for in vain, after a process since went on with a run of its own: what
        // that run told is not in it.
        if (from !== null && handed.pid !== from) log.info("events", "what another process than the one before told is not gone on from", { pid: handed.pid, before: from });
        else if (!(now - handed.at <= KEPT_MS)) log.info("events", "what the process before told is too old to go on from", { at: handed.at });
        else {
          const droppedScreenLangs = new Set<Lang>();
          const rawEvents = Array.isArray(handed.log?.events) ? handed.log.events : [];
          const filteredEvents = rawEvents.filter((e: Logged<To>) => {
            const legacyKey = typeof e?.of === "string" && /^screens\0[^\0]+$/.test(e.of);
            const legacyUnscoped = typeof e?.text === "string" && e.text.includes("\nevent: screens\n") && e.to?.workspace === undefined && e.to?.sees === undefined;
            if (!legacyKey && !legacyUnscoped) return true;
            const lang = e.to?.lang ?? (typeof e.of === "string" ? (e.of.slice("screens\0".length) as Lang) : undefined);
            if (isLang(lang)) droppedScreenLangs.add(lang);
            return false;
          });
          const taken = EventLog.from({ ...handed.log, events: filteredEvents }, now);
          const overviews = new Map<string, string>(handed.overviews);
          this.log = taken;
          this.overviewTold = overviews;
          this.overviewToldTakenAt = handed.at;
          this.overviewMemo.clear();
          this.overviewToldSeq = new Map<string, number>(Array.isArray(handed.overviewSeqs) ? handed.overviewSeqs : []);
          this.overviewFullSentAt.clear();
          this.clearOverviewCountsLater();
          this.last = handed.last;
          if (handed.last?.lang) this.langs.add(handed.last.lang);
          if (Array.isArray(handed.langs)) for (const l of handed.langs) if (isLang(l)) this.langs.add(l);
          for (const lang of droppedScreenLangs) this.langs.add(lang);
          if (handed.shared && (handed.shared.until === undefined || handed.shared.until === null || now <= handed.shared.until)) {
            this.sharedTold = new Map(handed.shared.rows);
          }
          if (Array.isArray(handed.names) && this.deps.readers?.names) {
            for (const pair of handed.names) {
              if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" && !this.deps.readers.names.has(pair[0])) {
                this.deps.readers.names.set(pair[0], pair[1]);
              }
            }
          }
          this.linger();
          // Compare against the old rows so a resumed stream gets only the rows the new reader changed.
          if (this.sharedTold !== null && handed.shared?.rowVersion !== SHARED_ROW_VERSION) this.rowsChanged(null, true);
          if (droppedScreenLangs.size > 0) this.deps.refreshScreens?.([...droppedScreenLangs]);
          log.info("events", "what the process before told goes on here", { ...this.log.state(), viewers: overviews.size });
        }
      } catch (error) {
        log.warn("events", "what the process before told does not read; its streams are not resumed", { error: (error as Error).message });
      }
    }
    // What was to be told meanwhile, as it came: numbered on from what is gone on from (no stream heard any of it).
    for (const tell of early) tell();
  }

  /// The taking up is over: streams are answered from now, and what was to be told meanwhile is given back (in order).
  private tookUp(): (() => void)[] {
    this.taking = null;
    const early = this.early;
    this.early = [];
    return early;
  }

  /// Hands what is told over to the next process, as this one stops (after its sessions are handed over): all being
  /// told is told first (a round, what is read to be told, usage waiting for the end of its while), then nothing more
  /// is; what the log keeps, and what each viewer's streams were told of their overview, are written whole
  /// for the next to go on from (`takeUp`). Nothing while nobody follows or may come back, and what is there is removed
  /// (the one before this one, waited for in vain, wrote it after this one went on without it). Stopped before what the
  /// one before handed over was taken up, it is left for the next.
  async handOver(): Promise<void> {
    const file = this.deps.handover?.file;
    if (file === undefined || this.handed) return;
    if (this.usageLater !== null) {
      this.usageLater();
      this.usageLater = null;
      this.tellUsage();
    }
    if (this.workloadLater !== null) {
      this.workloadLater();
      this.workloadLater = null;
      this.tellWorkload();
    }
    if (this.overviewLater !== null) {
      this.overviewLater();
      this.overviewLater = null;
      this.overviewChanged("handover");
    }
    this.clearOverviewCountsLater();
    for (;;) {
      // Taking up a file can schedule a shared read, even while this process is about to hand over again.
      if (this.takingUp !== null) await this.takingUp;
      const telling = [...this.reading, ...(this.flushing ? [this.flushing] : [])];
      if (telling.length === 0) break;
      await Promise.allSettled(telling);
    }
    const listening = this.listening();
    const turn = this.taking === null;
    const at = this.time.now();
    this.handed = true;
    this.stopTimers();
    await this.time.close();
    if (!turn) return;
    if (!listening) return await removeHanded(file);
    // Who followed last, to read a thread's entries with: not their device's lock proof.
    const last = this.last && { viewer: { ...this.last.viewer, lockDevice: undefined }, lang: this.last.lang };
    const shared = this.sharedTold !== null ? { rowVersion: SHARED_ROW_VERSION, rows: [...this.sharedTold] as [string, string][], until: at + KEPT_MS } : undefined;
    const names = this.deps.readers?.names ? [...this.deps.readers.names] as [string, string][] : [];
    const langs = [...this.langs];
    const active = this.overviewClients;
    const overviews: [string, string][] = [];
    const keptKeys = new Set<string>();
    for (const [k, memo] of this.overviewMemo) {
      if (!active.has(k) && at - memo.at > KEPT_MS) continue;
      overviews.push([k, memoToText(memo)]);
      keptKeys.add(k);
    }
    for (const [k, text] of this.overviewTold) {
      if (this.overviewMemo.has(k)) continue;
      // Drop legacy device-less `viewerKey` entries (only 2 `\0` separators) and expired untouched entries.
      if (k.split("\0").length < 4) continue;
      if (!active.has(k) && at - this.overviewToldTakenAt > KEPT_MS) continue;
      overviews.push([k, text]);
      keptKeys.add(k);
    }
    const overviewSeqs: [string, number][] = [];
    for (const [k, seq] of this.overviewToldSeq) if (keptKeys.has(k)) overviewSeqs.push([k, seq]);
    const handed: Handed = {
      pid: process.pid,
      at,
      log: this.log.kept(),
      overviews,
      ...(overviewSeqs.length > 0 ? { overviewSeqs } : {}),
      last,
      shared,
      ...(names.length > 0 ? { names } : {}),
      ...(langs.length > 0 ? { langs } : {}),
    };
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}.${++this.handings}`;
      await writeFile(tmp, JSON.stringify(handed), { mode: 0o600 });
      await rename(tmp, file);
      log.info("events", "what was told is handed over", { ...this.log.state(), viewers: overviews.length });
    } catch (error) {
      log.warn("events", "what was told is not handed over; its streams are not resumed", { error: (error as Error).message });
    }
  }

  /// Where `live` sessions are followed from, the overview and process states (the agents' side, once it is made), and
  /// a vault's members (the vault's part).
  follow(more: Partial<Pick<EventsDeps, "live" | "held" | "heldNow" | "overview" | "processState" | "followed" | "loginScreen" | "inVault">>) {
    Object.assign(this.deps, more);
  }

  /// The station's screens changed: `screens` as GET /screens answers it, computed once per language and projected
  /// per workspace (all workspaces the station belongs to plus any active clients), the latest per (lang, workspace)
  /// kept for one coming back.
  screens(listed: (lang: Lang) => ((viewer: InWorkspace) => unknown) | unknown, langs?: Iterable<Lang>) {
    if (!this.listening() && this.taking === null) return;
    const activeLangs = new Set<Lang>(langs ?? this.langs);
    const scopes = new Map<string, { workspace: string; home: boolean }>();
    const addScope = (workspace: string, home: boolean) => {
      const key = home ? "home" : workspace;
      const existing = scopes.get(key);
      if (!existing || (existing.workspace === "" && workspace !== "")) scopes.set(key, { workspace, home });
    };
    for (const w of this.deps.workspaces?.() ?? []) addScope(w.workspace, w.home);
    // (the streams' languages and workspaces in one walk of them)
    for (const c of this.clients) {
      if (!langs) activeLangs.add(c.lang);
      addScope(c.viewer.workspace, c.viewer.home !== false);
    }
    if (activeLangs.size === 0 && this.last) activeLangs.add(this.last.lang);
    if (activeLangs.size === 0) return;
    if (this.last) addScope(this.last.viewer.workspace, this.last.viewer.home !== false);
    if (scopes.size === 0) return;
    for (const lang of activeLangs) {
      const perLang = listed(lang);
      for (const [wsKey, scope] of scopes) {
        const data = typeof perLang === "function" ? (perLang as (viewer: InWorkspace) => unknown)(scope) : perLang;
        this.emit("screens", data, { lang, sees: { ws: scope.home ? null : scope.workspace } }, `screens\0${lang}\0${wsKey}`);
      }
    }
  }

  /// A record changed that only some viewers see (a vault's, routes/vault.ts): `data` told to the streams `to` says, the
  /// latest under `of` kept for one coming back.
  tell(event: string, data: unknown, of: string, to: To) {
    this.emit(event, data, to, of);
  }

  /// Sends an ephemeral event to currently connected matching streams without appending to the resume log.
  sendLive(event: string, data: unknown, to: To = {}) {
    if (this.handed) return;
    const whose = this.whose();
    for (const c of [...this.clients]) if (isFor(to, c, whose)) c.send(event, data);
  }

  /// A login changed: told to everyone as `machine-logins`, a read-only member given `limited`
  /// (how it stands only).
  machineLogins(data: { login: unknown }, limited: { login: unknown }, of: string, workspace: string | null = null) {
    this.emit("machine-logins", data, { readOnly: false, sees: { ws: workspace } }, `machine-logins\0${of}`);
    this.emit("machine-logins", limited, { readOnly: true, sees: { ws: workspace } }, `machine-logins-limited\0${of}`);
  }

  /// The presets, or the folders offered for one, changed (routes/presets.ts): told to everyone as `presets`, each
  /// device reading its own workspace's again.
  presetsChanged() {
    this.emit("presets", {}, {}, "presets");
  }

  /// Shared workspace project metadata (`PROJECTS.jsonl`) changed locally or via peer sync.
  projectsChanged(workspace: string | null) {
    if (workspace !== null && workspace !== "") {
      this.emit("projects", { workspace }, { workspace }, `projects\0${workspace}`);
    } else {
      this.emit("projects", {}, {}, "projects");
    }
  }

  /// Something the overview shows changed (config, accounts, connects, cloud, updates).
  overviewChanged(reason = "direct") {
    this.dirty.overview = true;
    this.dirty.overviewReasons.add(reason);
    for (const pending of this.overviewSoonReasons) this.dirty.overviewReasons.add(pending);
    this.overviewSoonReasons.clear();
    this.wake();
  }

  /// Background overview change (process state, profile checks, backup progress, decision checks): emits at once when
  /// quiet, or coalesces a burst into one trailing overview after OVERVIEW_SOON_MS.
  overviewSoon(reason = "soon") {
    this.overviewSoonReasons.add(reason);
    if (this.overviewLater !== null) return;
    const wait = this.overviewToldAt + OVERVIEW_SOON_MS - this.time.now();
    if (wait <= 0) {
      this.overviewChanged(reason);
      return;
    }
    this.overviewLater = this.time.after(wait, () => { // timer: burst debounce for background overview changes
      this.overviewLater = null;
      this.dirty.overview = true;
      for (const pending of this.overviewSoonReasons) this.dirty.overviewReasons.add(pending);
      this.overviewSoonReasons.clear();
      this.wake();
    });
  }

  inUse(): boolean {
    return this.clients.size > 0;
  }

  private subscribe(client: Client, ok: string) {
    // A synchronous follow hook can open another stream before this one joins.
    client.id = this.next++;
    this.clients.add(client);
    let streams = this.overviewClients.get(ok);
    if (!streams) {
      streams = new Set();
      this.overviewClients.set(ok, streams);
    }
    streams.add(client);
    if (!client.noping) this.pingClients.add(client);
    if (client.host) this.hostClients.add(client);
    // Named live subscriptions have their own listener. Only running streams hear heldTold.
    if (!client.running) return;
    if (client.spare === null) this.runningClients.add(client);
    else for (const key of client.spare) {
      let group = this.sparedClients.get(key);
      if (!group) {
        group = new Set();
        this.sparedClients.set(key, group);
      }
      group.add(client);
    }
  }

  private unsubscribe(client: Client, ok: string) {
    this.clients.delete(client);
    const streams = this.overviewClients.get(ok)!;
    streams.delete(client);
    if (streams.size === 0) this.overviewClients.delete(ok);
    if (!client.noping) this.pingClients.delete(client);
    if (client.host) this.hostClients.delete(client);
    if (!client.running) return;
    if (client.spare === null) this.runningClients.delete(client);
    else for (const key of client.spare) {
      const group = this.sparedClients.get(key)!;
      group.delete(client);
      if (group.size === 0) this.sparedClients.delete(key);
    }
  }

  // Snapshot before calling seen or sending: either can close a stream. Both disjoint sets are
  // in join order, so merge by stream id to keep the order of clients, including hub batches.
  private followers(key: string): Client[] {
    const spared = this.sparedClients.get(key);
    if (!spared) return [...this.runningClients];
    const all = this.runningClients.values();
    const clients: Client[] = [];
    let next = all.next();
    for (const c of spared) {
      while (!next.done && next.value.id < c.id) {
        clients.push(next.value);
        next = all.next();
      }
      clients.push(c);
    }
    while (!next.done) {
      clients.push(next.value);
      next = all.next();
    }
    return clients;
  }

  /// What a session at work did (sessions/live.ts `heldTold`, its entries in brief): told to every stream that follows the
  /// sessions at work and whose viewer sees it. Not of the log: one that comes back is told each as it is now, and reads
  /// what it lacks.
  heldTold(key: string, message: unknown) {
    const whose = this.whose();
    // Made once for every stream it is told to (each stream's `send` made it again).
    const recipients: Client[] = [];
    for (const c of this.followers(key)) {
      if (!(whose.seen?.(c.viewer, { session: key }) ?? true)) continue;
      const waits = c.heldWaits?.get(key);
      if (waits !== undefined) waits.push(message);
      else recipients.push(c);
    }
    if (recipients.length > 0) this.deliver(recipients, `event: live\ndata: ${JSON.stringify({ ...(message as object), key })}\n\n`);
  }

  /// Whether what is told is made and kept: someone follows, or may come back to what they missed.
  private listening(): boolean {
    return !this.handed && (this.clients.size > 0 || this.lingering !== null || this.openingShared > 0);
  }

  /// Read the baseline before the first stream joins. Changes arriving during the read wait for it in
  /// `tellShared`, so the first change after that stream joins is compared against a current baseline too.
  private prepareShared(): Promise<void> {
    if (this.sharedTold !== null) return Promise.resolve();
    if (this.sharedReading !== null) return this.sharedReading;
    const reading = this.deps.readers.read("sharedOf", { sessions: null, threads: null }, "zh", TOLD).then((text) => {
      const read = JSON.parse(text) as { rows: any[] };
      this.sharedTold = new Map(read.rows.map((r) => [String(r.id ?? ""), JSON.stringify(r)]));
    }).finally(() => { this.sharedReading = null; });
    this.sharedReading = reading;
    this.whenRead(reading);
    return reading;
  }

  /// Nobody follows: what is told is still made a while, for one coming back; past it, nothing before can be.
  private linger() {
    this.lingering = this.time.after(KEPT_MS, () => {
      // A stream is already opening and its baseline read has not finished. Keep the log until it joins or fails.
      if (this.openingShared > 0) return this.linger();
      this.lingering = null;
      this.log.clear();
      this.sharedTold = null;
      this.overviewTold.clear();
      this.overviewMemo.clear();
      this.overviewToldSeq.clear();
      this.overviewFullSentAt.clear();
      this.clearOverviewCountsLater();
      this.langs.clear();
    });
  }

  /// What may change which chats there are and what they say, and only the station can say (a chat's sessions, a
  /// viewer's Slack identities): told so (`chat-changed`), a device reads its marks again; `made`: what it is told puts
  /// it in place itself (`pin`, `dismiss`, `kept`, `thread-removed`). With no viewer, the shared chat list is read whole.
  rowsChanged(viewer: string | null, made = false) {
    if (!made) this.emit("chat-changed", {}, viewer === null ? {} : { email: viewer });
    if (viewer !== null) return;
    this.dirty.whole = true;
    this.wake();
  }

  /// The rows of the shared chat list a change of these sessions and threads can touch (read/views.ts `scopeOf`): only
  /// those are read again.
  private itemsChanged(of: { sessions?: string[]; threads?: number[] }) {
    for (const key of of.sessions ?? []) this.dirty.items.sessions.add(key);
    for (const id of of.threads ?? []) this.dirty.items.threads.add(id);
    this.wake();
  }

  /// Opens a stream for `viewer`: their sidebar's changes are told against what their streams were told of it last.
  /// `since`: the last id the client heard (`<run>.<n>`), from the stream it takes over from or the one it lost; what was
  /// told after it is told first, and their sidebar and overview as they are now (RESUMED says so), or `missed`.
  /// `brief`: the sessions followed have their transcript entries in brief (read/transcript.ts `brief`).
  /// `logins`: those logins' terminals, each a `login-screen` event (all its rows first, then the rows that changed).
  async open(viewer: Viewer, lang: Lang, host: boolean, live: [string, number, number | null][], logs: [string, number][], since: string | null = null, brief = false, logins: string[] = [], running = false, spare: string[] | null = null, overviewPatch = false, options: EventOptions = {}): Promise<Answer> {
    // Following the sessions at work itself, it follows none by name: a client that asks both is one that does not know
    // yet whether this station does (an older one follows those it names).
    const follows = running && this.deps.held !== undefined;
    const spared = follows && spare !== null ? new Set(spare) : null;
    if (follows) live = [];
    // What the process before this one told goes on here, ids and all: not before it is taken up.
    if (this.taking !== null) await this.taking;
    // An older process did not hand over the shared baseline. Its log cannot promise all shared changes: require a
    // fresh read instead of resuming it. Opening streams share the one initial read.
    const sharedHistory = this.sharedTold !== null;
    this.openingShared++;
    try { while (this.sharedTold === null) await this.prepareShared(); }
    catch (error) { this.openingShared--; throw error; }
    let queue = new StreamQueue();
    let wakeReader: (() => void) | null = null;
    let closed = false;
    // Given what carries it (`relay`): each piece handed it at once, no queue between.
    let carried: { send: (text: string) => void; ended: () => void } | null = null;
    const push = (text: string) => {
      if (closed) return;
      if (carried !== null) return carried.send(text);
      queue.push(text);
      wakeReader?.();
    };
    const pushOverview = (...frame: OverviewFrame) => {
      if (closed) return;
      if (carried !== null) return carried.send(frame[0]);
      queue.overview(frame);
      wakeReader?.();
    };
    const client: Client = {
      id: 0, // Assigned at registration, in clients insertion order.
      viewer,
      lang,
      host,
      noping: options.noping === true,
      running: follows,
      spare: spared,
      overviewPatch,
      profilePatch: overviewPatch && options.profilePatch === true,
      // Its own (a session's steps, a log, a host sample, `missed`): not of the log, and without an id (event-log.ts).
      send: (event, data) => push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      raw: push,
      rawOverview: pushOverview,
      hasPendingFullOverview: () => queue.hasFull,
      stops: [],
      end: () => remove(),
    };
    push("retry: 3000\n\n");
    // Said first: it makes its rows from here on, and reads from this station what only the station can say of them.
    client.send("made", { rows: true, marks: true, shared: true });
    // Coming back where all that was told since is kept.
    const ok = overviewKey(viewer, lang);
    const sinceN = since !== null && sharedHistory ? this.log.seqOf(since) : null;
    const resumes = sinceN !== null;
    if (since !== null && !resumes) {
      // Why, for the log: a station whose streams are never resumed has every client read it again each time.
      log.info("events", "a stream is not resumed", { since, ...this.log.state() });
      client.send("missed", {});
    }
    // Afresh: their overview is told as it next is.
    if (!resumes) {
      this.overviewTold.delete(ok);
      this.overviewMemo.delete(ok);
      this.overviewToldSeq.delete(ok);
      this.overviewFullSentAt.delete(ok);
      this.clearOverviewCountsLater(ok);
    }
    // The sessions at work its viewer sees, as each is now: from here on what each does comes as it does it (heldTold).
    if (follows && this.deps.heldNow !== undefined) {
      const keys = this.deps.held!().filter((key) => this.sees(client, { session: key }) && (spared === null || spared.has(key)));
      if (keys.length > 0) {
        const waits = new Map(keys.map((key) => [key, [] as unknown[]]));
        client.heldWaits = waits;
        void this.deps.heldNow(keys).catch(() => ({}) as Record<string, unknown[]>).then((now) => {
          if (client.heldWaits !== waits) return;
          client.heldWaits = undefined;
          for (const key of keys) for (const message of [...(now[key] ?? []), ...waits.get(key)!]) client.send("live", { ...(message as object), key });
        });
      }
    }
    // Those sessions as they run, on this same stream: each message a `live` event with its key.
    for (const [key, from, last] of live) {
      const stop = this.deps.live?.(key, from, last, (message) => {
        if (this.deps.liveSeen?.(viewer, key) ?? (this.deps.sessionExists(key) && this.sees(client, { session: key }))) {
          client.send("live", { ...(message as object), key });
        }
      }, brief);
      if (stop) client.stops.push(stop);
    }
    // Those jobs' last lines: a `job-log` event now, and again each time the log changes, until the stream goes.
    for (const [id, lines] of logs) client.stops.push(this.followLog(client, id, lines));
    // Those logins' terminals: never of the log (a stream that takes over asks again, and is told all of it).
    for (const id of logins) {
      let told: string[] | null = null;
      const stop = this.deps.loginScreen?.(id, (screen) => {
        const rows: Record<string, string> = {};
        screen.rows.forEach((row, i) => {
          if (told === null || told[i] !== row) rows[i] = row;
        });
        client.send("login-screen", { id, rows, cursor: screen.cursor, echo: screen.echo, live: screen.live, ...(told === null ? { full: true } : {}) });
        told = screen.rows;
      }, viewer);
      if (stop) client.stops.push(stop);
    }
    if (host) void this.deps.host().then((info) => client.send("host", info), () => {});
    // Read afresh: where the log is as it joins, an id alone (no event), so the next stream goes on from here even when
    // nothing is told meanwhile. On a quiet station a stream without it had no id to go on from, and each that a weak
    // link cut read the whole station again (a dozen reads). Clients from before skip a block without data.
    if (!resumes) client.raw(`id: ${this.log.at()}\n\n`);
    this.subscribe(client, ok);
    this.syncPing();
    this.langs.add(lang);
    this.openingShared--;
    this.last = { viewer, lang };
    this.lingering?.();
    this.lingering = null;
    // In the same turn as it joins: what was told since is told again, and what is told from now comes as to the rest.
    if (resumes) {
      for (const told of this.log.after(since!)) if (this.reaches(client, told.to)) client.raw(told.text);
      client.send("replay-end", {});
    }
    const head = resumes ? this.log.at() : null;
    // Coming back: their overview as it is now, against what their device's streams were told of it last. Theirs alone:
    // every device's made again at each device that came back held the main thread for seconds on a station of many devices.
    if (resumes) {
      this.dirty.overviewOf.add(ok);
      const toldSeq = this.overviewToldSeq.get(ok);
      if (toldSeq !== undefined && toldSeq > sinceN) {
        const missed = this.dirty.overviewMissed.get(ok);
        if (missed !== undefined) missed.push(client);
        else this.dirty.overviewMissed.set(ok, [client]);
      }
      this.wake();
    }
    if (this.clients.size === 1) {
      this.startTimers();
      this.deps.followed?.();
    }
    const remove = () => {
      if (closed) return;
      closed = true;
      wakeReader?.();
      carried?.ended();
      client.hub = undefined;
      options.signal?.removeEventListener("abort", remove);
      this.unsubscribe(client, ok);
      this.syncPing();
      client.stops.forEach((stop) => stop());
      // A stop callback may already have opened a replacement for the same device.
      if (!this.overviewClients.has(ok)) this.clearOverviewCountsLater(ok);
      if (this.clients.size > 0) return;
      this.stopTimers();
      this.linger();
    };
    if (options.signal?.aborted) remove();
    else options.signal?.addEventListener("abort", remove, { once: true });
    // The stream lasts as long as its reader: when it goes (the mesh stream closed), the client does, at once (an
    // async generator would end only once its pending wait woke up).
    const body: AsyncIterableIterator<Buffer> = {
      [Symbol.asyncIterator]: () => body,
      next: async () => {
        while (!closed && queue.empty) await new Promise<void>((resolve) => (wakeReader = resolve));
        wakeReader = null;
        const text = queue.shift();
        if (text === undefined) return { done: true, value: undefined };
        return { done: false, value: Buffer.from(text) };
      },
      return: async () => {
        remove();
        return { done: true, value: undefined };
      },
    };
    // What carries the stream elsewhere (mesh/served.ts: the reader writes it) takes each piece as it is told,
    // what is waiting first; told when it ends from this side. The same text told several streams at once is one
    // string, which it gives the program once.
    (body as AsyncIterableIterator<Buffer> & { relay?: unknown }).relay = (send: (text: string) => void, ended: () => void) => {
      // Detach before calling send: a synchronous callback can enqueue or close the stream.
      const waiting = queue;
      queue = new StreamQueue();
      while (!waiting.empty) send(waiting.shift()!);
      carried = { send, ended };
      if (closed) ended();
      else client.hub = options.hub;
    };
    return {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no", [USAGE_DAYS]: "1", ...(head !== null ? { [RESUMED]: "1", [HEAD]: head, [REPLAY_END]: "1" } : {}), ...(follows ? { [FOLLOWS]: "running", ...(this.deps.heldNow !== undefined ? { [LIVE_RATES]: "1" } : {}), ...(spared !== null ? { [SPARED]: "1" } : {}) } : {}) },
      body,
    };
  }

  /// A job's last `lines` of output (`job-log`: id, lines, text, outputAt): at once, then whenever its log changes.
  private followLog(client: Client, id: string, lines: number): () => void {
    const path = this.deps.jobLog(id);
    if (path === null) return () => {};
    let seen = "";
    let stopped = false;
    // One read at a time (off the station's thread: the readers'); asked meanwhile, read again after it.
    let reading = false;
    let again = false;
    const tell = () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      void (async () => {
        do {
          again = false;
          const got = await this.deps.logNow(id, lines).catch(() => null);
          if (stopped) return;
          const now = got === null ? "none" : JSON.stringify(got);
          if (now === seen) continue;
          seen = now;
          client.send("job-log", { id, lines, text: got?.text ?? "", outputAt: got?.outputAt ?? null });
        } while (again);
      })().finally(() => (reading = false));
    };
    tell();
    let watcher: FSWatcher | null = null;
    let pending: (() => void) | null = null;
    const soon = () => {
      // A burst of writes is one event.
      if (pending) return;
      pending = this.time.after(200, () => {
        pending = null;
        tell();
      });
    };
    const follow = () => {
      if (watcher) return;
      try {
        watcher = watch(path, { persistent: false }, soon);
        watcher.on("error", () => {
          watcher?.close();
          watcher = null;
        });
      } catch {
        // No log yet: the check below finds it once the job writes one.
      }
    };
    follow();
    // A log that was not there yet, or was written anew (its watch then ends), is found again here.
    const check = this.time.every(5_000, () => {
      follow();
      tell();
    });
    return () => {
      stopped = true;
      watcher?.close();
      check();
      pending?.();
    };
  }

  private syncPing() {
    if (this.pingClients.size === 0) {
      this.stopPing?.();
      this.stopPing = null;
    } else if (this.stopPing === null) {
      this.stopPing = this.time.every(PING_MS, () => { // timer: SSE heartbeat for direct connections
        for (const c of [...this.pingClients]) c.raw(": ping\n\n");
      });
    }
  }

  private startTimers() {
    this.timers.push(
      this.time.every(HOST_MS, () => {
        if (this.hostClients.size === 0) return;
        void this.deps.host().then((info: any) => {
          const { checkedAt: _a, uptimeSec: _b, ...shown } = info ?? {};
          const key = JSON.stringify(shown);
          if (key === this.lastHost) return;
          this.lastHost = key;
          this.deliver([...this.hostClients], `event: host\ndata: ${JSON.stringify(info)}\n\n`);
        }, () => {});
      }),
    );
  }

  private stopTimers() {
    this.stopPing?.();
    this.stopPing = null;
    for (const stop of this.timers) stop();
    this.timers = [];
    this.lastHost = "";
    this.clearOverviewCountsLater();
  }

  private clearOverviewCountsLater(ok?: string) {
    if (ok !== undefined) {
      // Keep an already armed earlier wake. It can find the next deadline once instead of
      // rescanning every device as individual streams leave or a whole batch is delivered.
      if (!this.overviewCountsDue.delete(ok) || this.overviewCountsDue.size > 0) return;
    } else this.overviewCountsDue.clear();
    if (this.overviewCountsTimer !== null) {
      this.overviewCountsTimer.stop();
      this.overviewCountsTimer = null;
    }
  }

  private deferLegacyCounts(ok: string, dueAt: number) {
    const existing = this.overviewCountsDue.get(ok);
    if (existing !== undefined && existing <= dueAt) return;
    this.overviewCountsDue.set(ok, dueAt);
    this.scheduleOverviewCountsTimer(dueAt);
  }

  private scheduleOverviewCountsTimer(earliest: number) {
    if (this.overviewCountsTimer !== null) {
      if (this.overviewCountsTimer.at <= earliest) return;
      this.overviewCountsTimer.stop();
      this.overviewCountsTimer = null;
    }
    const wait = Math.max(0, earliest - this.time.now());
    const stop = this.time.after(wait, () => { // timer: burst debouncing for legacy full-overview counts-only updates
      this.overviewCountsTimer = null;
      if (!this.listening()) {
        this.overviewCountsDue.clear();
        return;
      }
      const now = this.time.now();
      let woke = false;
      let next = Infinity;
      for (const [k, at] of this.overviewCountsDue) {
        if (at <= now) {
          this.overviewCountsDue.delete(k);
          this.dirty.overviewOf.add(k);
          woke = true;
        } else if (at < next) next = at;
      }
      if (Number.isFinite(next)) this.scheduleOverviewCountsTimer(next);
      if (woke) {
        this.dirty.overviewReasons.add("countsLegacy");
        this.wake();
      }
    });
    this.overviewCountsTimer = { at: earliest, stop };
  }

  /// Tells everyone `to` says: one id for all of them, kept for a stream that takes over from one of them or comes
  /// back. Nothing while nobody follows or may come back; before what the process before told is taken up, once it is.
  private emit(event: string, data: unknown, to: To = {}, of?: string) {
    if (this.taking !== null) return void this.early.push(() => this.emit(event, data, to, of));
    if (!this.listening()) return;
    const { text } = this.log.append(event, data, to, this.time.now(), of);
    const whose = this.whose();
    this.deliver([...this.clients].filter((c) => isFor(to, c, whose)), text);
  }

  private deliver(clients: Client[], text: string) {
    let groups: Map<HubEventStream["send"], number[]> | undefined;
    for (const c of clients) {
      if (c.hub === undefined) {
        c.raw(text);
        continue;
      }
      groups ??= new Map();
      const ids = groups.get(c.hub.send);
      if (ids === undefined) groups.set(c.hub.send, [c.hub.id]);
      else ids.push(c.hub.id);
    }
    if (groups !== undefined) for (const [send, ids] of groups) send(ids, text);
  }

  /// Emits prepared overview updates for one round synchronously (no `await`s, so no other event can interleave
  /// between seq allocation and delivery). Devices in the same round whose serialized `overview-patch` (or full
  /// `overview`) payload is byte-identical share one monotonic `EventLog` seq and are delivered consecutively in the
  /// same microtask so `served.ts` `#piece` coalesces them into a single `{ pieces, to }` stdin write; devices with
  /// distinct payloads each allocate their own `nextSeq()`.
  private emitOverviewBatch(
    items: readonly {
      value: unknown;
      prevMemo: OverviewKeyMemo | undefined;
      nextMemo: OverviewKeyMemo;
      changedKeys: readonly string[] | null;
      ok: string;
      vk: string;
      device: string;
      missed?: readonly Client[];
    }[],
    cache: OverviewJsonCache,
    roundNow: number,
  ): { pushed: number; patched: number; bytes: number } {
    if (!this.listening() || items.length === 0) return { pushed: 0, patched: 0, bytes: 0 };
    type Delivery = { ok: string; clients: Client[] };
    const patchGroups = new Map<string, Delivery[]>();
    const fullGroups = new Map<string, Delivery[]>();
    const emptyDevices: string[] = [];
    let pushed = 0;
    let patched = 0;
    let bytes = 0;
    for (const item of items) {
      // Guard against an afresh (`!resumes`) stream opening during an async batch yield and clearing `overviewMemo`.
      const memoUnchanged = this.overviewMemo.get(item.ok) === item.prevMemo;
      const to: To = { viewer: item.vk, device: item.device };
      const missedSet = item.missed !== undefined && item.missed.length > 0 ? new Set(item.missed) : null;
      const canPatch = memoUnchanged && item.prevMemo !== undefined && item.changedKeys !== null;
      const profilePatchClients: Client[] = [];
      const plainPatchClients: Client[] = [];
      const fullClients: Client[] = [];
      for (const c of this.overviewClients.get(item.ok) ?? []) {
        if (!isFor(to, c, this.deps)) continue;
        // Only streams with an unconsumed *full* overview queued stay on full overview (replacing it); streams with a
        // queued `overview-patch` merge consecutive patches instead of amplifying healthy bursts to full snapshots.
        if (canPatch && c.overviewPatch && !(missedSet?.has(c)) && !c.hasPendingFullOverview()) {
          if (c.profilePatch) profilePatchClients.push(c);
          else plainPatchClients.push(c);
        } else {
          fullClients.push(c);
        }
      }
      // When a device has both full-overview and overview-patch streams and raw profile reset stamps drifted on an
      // otherwise non-profiles update, include `profiles` in the patch too so every stream on this device stays on one
      // identical baseline without breaking opted-in streams' `overview-patch` delivery.
      const patchChangedKeys =
        fullClients.length > 0 &&
        canPatch &&
        item.prevMemo !== undefined &&
        !item.changedKeys!.includes("profiles") &&
        !profileStampsExactEqual(item.prevMemo.profileStamps, item.nextMemo.profileStamps)
          ? [...item.changedKeys!, "profiles"]
          : item.changedKeys;
      pushed++;
      let devicePatched = false;
      let sentPartialProfiles = false;
      let sentFullProfiles = false;
      const emittedPatchJsons = new Set<string>();
      const queuePatch = (clients: Client[], allowProfilePatch: boolean) => {
        if (clients.length === 0) return;
        const patchJson = serializeOverviewPatch(item.value, item.prevMemo!, item.nextMemo, patchChangedKeys!, cache, allowProfilePatch, roundNow);
        if (patchJson !== null) {
          if (allowProfilePatch && patchJson.includes('"profilesPatch":')) sentPartialProfiles = true;
          else if (patchChangedKeys!.includes("profiles")) sentFullProfiles = true;
          let group = patchGroups.get(patchJson);
          if (group === undefined) patchGroups.set(patchJson, (group = []));
          group.push({ ok: item.ok, clients });
          if (!emittedPatchJsons.has(patchJson)) {
            emittedPatchJsons.add(patchJson);
            bytes += Buffer.byteLength(patchJson);
          }
          devicePatched = true;
        } else {
          for (const c of clients) fullClients.push(c);
        }
      };
      // Keep one consistent per-device profile baseline: only use partial `profilesPatch` when every stream on this
      // device receives it (mixed `profilePatch=1` + `profilePatch=0`/full streams on one device share full `set.profiles`).
      const allowDeviceProfilePatch = plainPatchClients.length === 0 && fullClients.length === 0;
      queuePatch(profilePatchClients, allowDeviceProfilePatch);
      queuePatch(plainPatchClients, false);
      if (devicePatched) patched++;
      if (fullClients.length > 0) {
        sentFullProfiles = true;
        const rawJson = serializeRawOverview(item.value, item.nextMemo, cache);
        let group = fullGroups.get(rawJson);
        if (group === undefined) fullGroups.set(rawJson, (group = []));
        group.push({ ok: item.ok, clients: fullClients });
        bytes += Buffer.byteLength(rawJson);
      }
      // Update memo profileStamps according to what was actually sent: partial `profilesPatch` keeps old stamps for
      // untouched profiles; non-profiles patches keep old stamps; full `set.profiles` / full `overview` advances all.
      let storedMemo = item.nextMemo;
      if (canPatch && item.prevMemo !== undefined) {
        if (
          sentPartialProfiles &&
          item.prevMemo.profileIds !== null &&
          item.nextMemo.profileIds !== null &&
          item.prevMemo.profileNorms !== null &&
          item.nextMemo.profileNorms !== null &&
          item.prevMemo.profileStamps !== null &&
          item.nextMemo.profileStamps !== null &&
          item.prevMemo.profileIds.length === item.nextMemo.profileIds.length &&
          item.prevMemo.profileIds.every((id, idx) => id === item.nextMemo.profileIds![idx])
        ) {
          const mergedStamps = item.nextMemo.profileStamps.map((st, idx) =>
            item.prevMemo!.profileNorms![idx] !== item.nextMemo.profileNorms![idx] ||
            profileStampsDifferNearNow(item.prevMemo!.profileStamps![idx], st, roundNow)
              ? st
              : item.prevMemo!.profileStamps![idx]!,
          );
          storedMemo = { ...item.nextMemo, profileStamps: mergedStamps };
        } else if (!sentPartialProfiles && !sentFullProfiles) {
          storedMemo = { ...item.nextMemo, profileStamps: item.prevMemo.profileStamps };
        }
      }
      this.overviewMemo.set(item.ok, storedMemo);
      this.overviewTold.delete(item.ok);
      if (!devicePatched && fullClients.length === 0) emptyDevices.push(item.ok);
    }
    for (const [patchJson, group] of patchGroups) {
      const n = this.log.nextSeq();
      const id = `${this.log.run}.${n}`;
      const patchSse = `id: ${id}\nevent: overview-patch\ndata: ${patchJson}\n\n`;
      for (const d of group) {
        this.overviewToldSeq.set(d.ok, n);
        this.clearOverviewCountsLater(d.ok);
        for (const c of d.clients) c.rawOverview(patchSse, false, patchJson, id);
      }
    }
    for (const [rawJson, group] of fullGroups) {
      const n = this.log.nextSeq();
      const fullSse = `id: ${this.log.run}.${n}\nevent: overview\ndata: ${rawJson}\n\n`;
      for (const d of group) {
        this.overviewToldSeq.set(d.ok, n);
        this.overviewFullSentAt.set(d.ok, roundNow);
        this.clearOverviewCountsLater(d.ok);
        for (const c of d.clients) c.rawOverview(fullSse, true);
      }
    }
    for (const ok of emptyDevices) {
      this.overviewToldSeq.set(ok, this.log.nextSeq());
    }
    return { pushed, patched, bytes };
  }

  /// `seen` and `inVault` for one event told to every stream: the session, thread or job it names looked up once
  /// (`seer`), when a stream first asks, not once a stream.
  private whose(): Pick<EventsDeps, "seen" | "inVault"> {
    const seer = this.deps.seer;
    if (seer === undefined) return this.deps;
    let seen: ((viewer: Viewer) => boolean) | undefined;
    return { inVault: this.deps.inVault, seen: (viewer, of) => (seen ??= seer(of))(viewer) };
  }

  /// Whether a stream is one `to` says (`isFor`).
  private reaches(c: Client, to: To): boolean {
    return isFor(to, c, this.deps);
  }

  /// Whether a stream's viewer sees that session, thread or job (`seen`).
  private sees(c: Client, of: { session: string } | { thread: number } | { job: string }): boolean {
    return this.deps.seen?.(c.viewer, of) ?? true;
  }

  /// `told`, a read and the telling of what it reads: among what is being told until it is done.
  private whenRead(told: Promise<void>) {
    this.reading.add(told);
    const done = () => void this.reading.delete(told);
    told.then(done, done);
  }

  private storeChanged(change: StoreChange) {
    // Before what the process before told is taken up, as if it came then: what it tells numbered on from that, a
    // thread's entries read as the one who followed last there has them.
    if (this.taking !== null) return void this.early.push(() => this.storeChanged(change));
    switch (change.type) {
      case "session":
        // Its messages taken: how many it has yet to take, told now (its summary, read after, says it too): read
        // behind the station's other tells can leave a person's message showing that it waits for its agent.
        if (change.pending !== undefined) {
          this.taken.set(change.key, (this.taken.get(change.key) ?? 0) + 1);
          this.emit("session-pending", { key: change.key, pending: change.pending }, { sees: { session: change.key } });
        }
        this.dirty.sessions.add(change.key);
        // Its summary is told (`session`): a device puts it in its rows.
        this.itemsChanged({ sessions: [change.key] });
        break;
      case "sessionRemoved":
        this.dirty.sessions.delete(change.key);
        this.states.delete(change.key);
        this.taken.delete(change.key);
        this.overviewSoon("sessionRemoved");
        this.emit("session-removed", { key: change.key }, { sees: { ws: change.ws ?? null } }, `session\0${change.key}`);
        this.itemsChanged({ sessions: [change.key] });
        break;
      case "thread": {
        // Told as one who follows (or did last) would have it.
        const who = this.clients.values().next().value ?? this.last;
        if (this.listening() && who) {
          if (change.entries.length > 0) {
            // What was said, as GET /threads/:id/entries has it, at once.
            this.tellSaid("thread", change.id, change.entries, who.lang);
          } else if (change.proposalResolved !== undefined) {
            this.tellSaid("thread", change.id, [change.proposalResolved], who.lang);
          }
        }
        // What was said is told (`thread`): a device puts it in its rows. Its sessions changing is not (nor what else
        // changes which rows there are and what they say): told so (`chat-changed`), it reads its rows.
        if (change.entries.length === 0) this.emit("chat-changed", { thread: change.id }, { sees: { thread: change.id } });
        this.itemsChanged({ threads: [change.id] });
        break;
      }
      case "letters": {
        // A chat's letters kept in their own log (store/schema.ts LETTERS): as GET /threads/:id/letters has them, and
        // the thread as each viewer has it (how many letters, how far their log goes).
        const who = this.clients.values().next().value ?? this.last;
        if (this.listening() && who && change.letters.length > 0) {
          this.tellSaid("letters", change.id, change.letters, who.lang);
        }
        break;
      }
      case "moved":
        // A chat handed to another station (replica/handover.ts), or back here (`station` null): a device drops its row
        // here and follows it there (`chat-moved`), its link going to that station.
        this.emit("chat-moved", { session: change.key, station: change.station, thread: change.thread, there: change.there }, { sees: { ws: change.ws } });
        this.rowsChanged(null, true);
        break;
      case "threadRemoved":
        this.emit("thread-removed", { id: change.id }, { sees: { ws: change.ws ?? null } });
        // Told so: a device that makes its rows takes its own out.
        this.rowsChanged(null, true);
        break;
      case "read":
        this.emit("read", { viewer: change.viewer, thread: change.thread, n: change.n }, { email: change.viewer, sees: { thread: change.thread } });
        break;
      case "hidden":
        this.emit("hidden", { thread: change.thread, hidden: change.hidden }, { email: change.viewer, sees: { thread: change.thread } });
        break;
      case "muted":
        this.emit("muted", { thread: change.thread, muted: change.muted }, { email: change.viewer, sees: { thread: change.thread } });
        break;
      case "identities":
        // Who the viewer is on Slack: their overview says it, and their rows count it.
        this.overviewChanged("identities");
        this.rowsChanged(change.viewer);
        break;
      case "pins":
      case "dismissed":
        // What the viewer wrote, as written, to their own streams: a device puts it in place in its rows (`pin`,
        // `dismiss`, `kept`).
        if (change.type === "pins" && change.session !== undefined) this.emit("pin", { session: change.session, at: change.at ?? null }, { email: change.viewer });
        if (change.type === "dismissed" && change.card !== undefined) this.emit("dismiss", change.card, { email: change.viewer, sees: { thread: change.card.thread } });
        if (change.type === "dismissed" && change.kept !== undefined) this.emit("kept", change.kept, { email: change.viewer, sees: { thread: change.kept.thread } });
        this.rowsChanged(change.viewer, (change.type === "pins" && change.session !== undefined) || (change.type === "dismissed" && (change.card !== undefined || change.kept !== undefined)));
        break;
      case "job":
        // A job as GET /jobs/:id answers it, so a client holding it puts it in place without reading anything again.
        this.whenRead(this.deps.readers.read("job", { id: change.id }, "zh", TOLD).then((text) => this.emit("job", JSON.parse(text), { sees: { job: change.id } }, `job\0${change.id}`), () => {}));
        break;
      case "jobRemoved":
        this.emit("job-removed", { id: change.id, session: change.session }, { sees: { session: change.session } }, `job\0${change.id}`);
        break;
      case "usage":
        // Model calls were recorded: a page showing usage reads again what they changed, from the day of the earliest
        // (it is too big to send to everyone).
        this.usageFrom = this.usageFrom === null || change.from === undefined ? null : Math.min(this.usageFrom ?? Infinity, change.from);
        this.usageChanged();
        break;
      case "workload":
        this.workloadChanged();
        break;
      case "chatMark": {
        // As written, to those who see the chat (`chat-mark`): a device that makes its sidebar itself puts it in place.
        const { type: _, ...mark } = change;
        this.emit("chat-mark", mark, { sees: change.thread !== null ? { thread: change.thread } : { session: change.session } });
        break;
      }
      case "processes":
      case "decisionChecks":
        this.overviewSoon(change.type);
        break;
    }
  }

  /// What was said in a thread (`entries` of `thread`, or its letters), told to every stream whose viewer sees it as the
  /// pages show it (`said`): made from what the store wrote, never waiting on a read.
  private tellSaid(event: "thread" | "letters", id: number, entries: EntryRow[], lang: Lang) {
    let views: unknown[];
    try {
      views = this.deps.said(id, entries, lang);
    } catch (error) {
      return log.warn("events", `${event} event not sent`, { error: (error as Error).message });
    }
    this.emit(event, event === "thread" ? { id, entries: views } : { id, letters: views }, { sees: { thread: id } });
  }

  /// Usage told, at most once a USAGE_EVERY_MS.
  private usageChanged() {
    if (this.usageLater !== null) return;
    const tell = () => {
      this.usageLater = null;
      this.tellUsage();
    };
    const wait = this.usageTold + USAGE_EVERY_MS - this.time.now();
    if (wait <= 0) tell();
    else this.usageLater = this.time.after(wait, tell);
  }

  /// That usage changed, with when the earliest of the calls recorded since it was told last was made (`from`: what a
  /// page holding it reads again, from that day on; none: all of it). Each telling is kept on its own, not as the
  /// latest of them alone: one who comes back is told each it missed, and reads again from the earliest.
  private tellUsage() {
    const from = this.usageFrom;
    this.usageFrom = undefined;
    this.usageTold = this.time.now();
    this.emit("usage", typeof from === "number" ? { from } : {});
  }

  /// Coalesced low-frequency notification that concurrency or `host_15m` aggregates changed (at most once per minute;
  /// never triggered by token streaming).
  workloadChanged() {
    if (this.workloadLater !== null) return;
    const tell = () => {
      this.workloadLater = null;
      this.tellWorkload();
    };
    const wait = this.workloadTold + WORKLOAD_EVERY_MS - this.time.now();
    if (wait <= 0) tell();
    else this.workloadLater = this.time.after(wait, tell); // timer: coalesce workload SSE invalidations to at most once a minute
  }

  private tellWorkload() {
    this.workloadTold = this.time.now();
    this.emit("workload", {}, {}, "workload");
  }

  /// Changes gathered into one round: after what happens now, once.
  private wake() {
    if (this.flushing) return;
    this.flushing = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.flush()).finally(() => {
      this.flushing = null;
      const d = this.dirty;
      if (d.sessions.size > 0 || d.whole || d.overview || d.overviewOf.size > 0 || d.items.sessions.size > 0 || d.items.threads.size > 0) this.wake();
    });
  }

  /// Snapshot the first live stream per device before any reads. Resumes and deadlines can
  /// arrive in any order, but the batches and event ids must follow stream registration order.
  private overviewTargets(all: boolean, dirty: ReadonlySet<string>): Client[] {
    if (!all && dirty.size === 0) return [];
    const n = dirty.size;
    if (!all && n * (1 + Math.ceil(Math.log2(n))) < this.clients.size) {
      const targets: Client[] = [];
      for (const key of dirty) {
        const first = this.overviewClients.get(key)?.values().next().value;
        if (first) targets.push(first);
      }
      return targets.sort((a, b) => a.id - b.id);
    }

    // For a broadcast or a dense change, scan once instead of sorting the whole round.
    const seen = new Set<string>();
    return [...this.clients].filter((c) => {
      const key = overviewKey(c.viewer, c.lang);
      return (all || dirty.has(key)) && !seen.has(key) && seen.add(key);
    });
  }

  /// One round: an event per changed session, the overview to each viewer, and the rows of the shared chat list that
  /// changed.
  private async flush() {
    const dirty = this.dirty;
    this.dirty = Events.clean();
    let overview = dirty.overview;
    for (const key of dirty.sessions) {
      if (!this.deps.sessionExists(key)) continue;
      // The overview counts running and warm sessions.
      const state = this.deps.processState?.(key);
      if (state !== undefined && this.states.get(key) !== state) {
        this.states.set(key, state);
        if (this.overviewToldAt + OVERVIEW_SOON_MS <= this.time.now()) {
          overview = true;
          dirty.overviewReasons.add("sessionState");
        } else this.overviewSoon("sessionState");
      }
    }
    if (!this.listening()) return;
    for (const key of dirty.sessions) {
      if (!this.deps.sessionExists(key)) continue;
      try {
        const taken = this.taken.get(key);
        const summary = await this.deps.readers.read("summary", { key }, "zh", TOLD);
        // Its messages taken while it was read: it has them waiting and the turn before, told after they were taken; the
        // change that told it reads it again in the next round.
        if (this.taken.get(key) !== taken) continue;
        this.emit("session", JSON.parse(summary), { sees: { session: key } }, `session\0${key}`);
      } catch (error) {
        log.warn("events", "session event not sent", { session: key, error: (error as Error).message });
      }
    }
    // The overview to each viewer, in each language their streams were asked in (only to those that came back, where
    // nothing else changed it).
    if ((overview || dirty.overviewOf.size > 0) && this.deps.overview) {
      if (overview) {
        this.overviewToldAt = this.time.now();
        if (this.overviewLater !== null) {
          this.overviewLater();
          this.overviewLater = null;
          for (const pending of this.overviewSoonReasons) dirty.overviewReasons.add(pending);
          this.overviewSoonReasons.clear();
        }
      }
      const targets = this.overviewTargets(overview, dirty.overviewOf);
      const round: OverviewRound = new Map();
      const jsonCache = newOverviewJsonCache();
      const now = this.time.now();
      const changedKeys = new Set<string>();
      const prepared: {
        value: unknown;
        prevMemo: OverviewKeyMemo | undefined;
        nextMemo: OverviewKeyMemo;
        changedKeys: readonly string[] | null;
        ok: string;
        vk: string;
        device: string;
        missed?: readonly Client[];
      }[] = [];
      let suppressed = 0;
      let initial = 0;
      // A few devices at a time, the event loop let go between them: station-wide and workspace-scoped parts are shared
      // in `round` and serialized once via `jsonCache`, while each device keeps its own `viewer` state and comparison.
      for (let i = 0; i < targets.length; i += OVERVIEW_VIEWER_BATCH) {
        if (!this.listening()) break;
        const chunk = targets.slice(i, i + OVERVIEW_VIEWER_BATCH);
        await Promise.all(
          chunk.map(async ({ viewer, lang }) => {
            try {
              const value = await this.deps.overview!(viewer, lang, round);
              if (!this.listening()) return;
              // Told only as it changed for this device: a stream that comes back has its device's overview checked.
              const vk = viewerKey(viewer, lang);
              const ok = overviewKey(viewer, lang);
              const prevMemo = this.overviewMemo.get(ok);
              // Legacy handover fallback: older processes keyed `overviewTold` by `viewerKey` without `device`.
              const prevText = prevMemo !== undefined ? undefined : (this.overviewTold.get(ok) ?? this.overviewTold.get(vk));
              // What was told is parsed only when this process did not make it (taken up from the one before).
              const prevDisk = prevMemo !== undefined ? prevMemo.disk : prevText !== undefined ? previousDiskBucket(prevText) : null;
              const next = buildOverviewKeyMemo(value, prevDisk, jsonCache, now);
              let unchanged = false;
              let nextText: string | undefined;
              if (prevMemo !== undefined) {
                unchanged = memosEqual(prevMemo, next, now);
              } else if (prevText !== undefined) {
                nextText = memoToText(next);
                unchanged = prevText === nextText;
              }
              if (unchanged) {
                this.overviewMemo.set(ok, prevMemo !== undefined ? { ...next, profileStamps: prevMemo.profileStamps } : next);
                this.overviewTold.delete(ok);
                this.clearOverviewCountsLater(ok);
                suppressed++;
                const missed = dirty.overviewMissed.get(ok);
                const toldSeq = this.overviewToldSeq.get(ok);
                if (missed !== undefined && missed.length > 0 && toldSeq !== undefined) {
                  const active = missed.filter((c) => this.clients.has(c));
                  if (active.length > 0) {
                    // Allocate a fresh monotonic id (above any `log.after(since)` events already sent to `active`) so
                    // clients' `Last-Event-ID` cursor never rewinds back to `toldSeq`.
                    const n = this.log.nextSeq();
                    const rawJson = serializeRawOverview(value, next, jsonCache);
                    const sse = `id: ${this.log.run}.${n}\nevent: overview\ndata: ${rawJson}\n\n`;
                    for (const c of active) c.rawOverview(sse, true);
                    this.overviewFullSentAt.set(ok, now);
                  }
                }
                return;
              }
              const missed = dirty.overviewMissed.get(ok);
              let deviceChangedKeys: string[] | null = null;
              if (prevMemo === undefined && prevText === undefined) initial++;
              else {
                deviceChangedKeys = prevMemo !== undefined ? changedKeysFromKeyMemos(prevMemo, next, now) : overviewChangedKeys(prevText!, nextText ?? memoToText(next));
              }
              if (
                deviceChangedKeys !== null &&
                deviceChangedKeys.length === 1 &&
                deviceChangedKeys[0] === "counts" &&
                (missed === undefined || missed.length === 0)
              ) {
                const to: To = { viewer: vk, device: viewer.device };
                const matching = [...(this.overviewClients.get(ok) ?? [])].filter((c) => isFor(to, c, this.deps));
                const hasPatch = matching.some((c) => c.overviewPatch);
                const lastFull = this.overviewFullSentAt.get(ok);
                if (matching.length > 0 && !hasPatch && lastFull !== undefined) {
                  const dueAt = lastFull + OVERVIEW_COUNTS_ONLY_LEGACY_MS;
                  if (dueAt > this.time.now()) {
                    this.deferLegacyCounts(ok, dueAt);
                    suppressed++;
                    return;
                  }
                }
              }
              if (deviceChangedKeys !== null) for (const key of deviceChangedKeys) changedKeys.add(key);
              prepared.push({ value, prevMemo, nextMemo: next, changedKeys: deviceChangedKeys, ok, vk, device: viewer.device, missed });
            } catch (error) {
              log.warn("events", "overview not told", { error: (error as Error).message });
            }
          }),
        );
        if (i + OVERVIEW_VIEWER_BATCH < targets.length) await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const { pushed, patched, bytes: totalBytes } = this.emitOverviewBatch(prepared, jsonCache, now);
      if (pushed > 0) {
        const triggers = [...dirty.overviewReasons].sort();
        log.info("events", "overview pushed", {
          mode: overview ? "broadcast" : "viewer",
          triggers: triggers.length > 0 ? triggers : [overview ? "direct" : "resume"],
          viewers: pushed,
          ...(patched > 0 ? { patched } : {}),
          suppressed,
          initial,
          changedKeys: [...changedKeys].sort(),
          bytes: totalBytes,
        });
      }
    }
    await this.tellShared(dirty);
  }

  /// The chat list's rows a round's changes touch, made once for everyone (read/views.ts `sharedChats`), each told to
  /// the streams that see it as it changed (`chat-shared`; gone: `chat-shared-removed`), also while one may come back.
  private async tellShared(dirty: ReturnType<typeof Events.clean>) {
    const sessions = [...dirty.items.sessions];
    const threads = [...dirty.items.threads];
    const whole = dirty.whole;
    if (!whole && sessions.length === 0 && threads.length === 0) return;
    if (this.sharedReading !== null) {
      try { await this.sharedReading; } catch { return; }
    }
    if (this.sharedTold === null || !this.listening()) return;
    let read: { rows: any[]; scope: string[] | null };
    try {
      read = JSON.parse(await this.deps.readers.read("sharedOf", whole ? { sessions: null, threads: null } : { sessions, threads }, "zh", TOLD));
    } catch (error) {
      log.warn("events", "the chat list not read; its streams will read again", { error: (error as Error).message });
      this.sharedTold = null;
      this.log.clear();
      for (const c of [...this.clients]) c.end();
      return;
    }
    const told = this.sharedTold;
    const now = new Map(read.rows.map((r) => [String(r.id ?? ""), JSON.stringify(r)]));
    if (told === null) return;
    // A row can move between workspaces. A returning stream must hear the last change for each place it may see,
    // including removal from the old place, even when another place received a newer version of the same row.
    const place = (text: string) => (JSON.parse(text) as { ws?: string | null }).ws ?? null;
    const key = (id: string, ws: string | null) => `chat-shared\0${id}\0${JSON.stringify(ws)}`;
    for (const row of read.rows) {
      const id = String(row.id ?? "");
      if (told.get(id) === now.get(id)) continue;
      const before = told.get(id);
      const ws = row.ws ?? null;
      if (before !== undefined && place(before) !== ws) {
        const old = place(before);
        this.emit("chat-shared-removed", { id }, { sees: { ws: old } }, key(id, old));
      }
      told.set(id, now.get(id)!);
      this.emit("chat-shared", row, { sees: { ws } }, key(id, ws));
    }
    const gone = read.scope === null ? [...told.keys()].filter((id) => !now.has(id)) : read.scope.filter((id) => !now.has(id) && told.has(id));
    for (const id of gone) {
      const ws = place(told.get(id)!);
      told.delete(id);
      this.emit("chat-shared-removed", { id }, { sees: { ws } }, key(id, ws));
    }
  }
}
