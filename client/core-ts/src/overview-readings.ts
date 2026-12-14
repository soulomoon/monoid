// A station's readings of its machine (`machine`, `disk`, `processes`, `copies`), told raw with every `overview-patch`
// (`station/src/api/events.ts` `OVERVIEW_REFRESH_KEYS`), some every ten seconds: held in memory over the overview kept,
// never written (`data.ts` `patchOverview`, `#readings`; 1:1 with `pion/client-core/packages/sync/src/
// overview_readings.pion`). A patch that moves nothing but them writes nothing, makes nothing of the overview again and
// reads no row: the overview kept keeps the readings of its last write, which every other change writes over with the
// latest. What is made of the overview kept (`station_part`'s `row` and `chat` of `disk`, `formerly` of
// `copies.formerly`) moves as the station's own telling does: a disk's free space across its step (`diskTierSame`,
// the station's `normalizeDiskComparable`), or the stations a copy took the place of, is a change of the overview,
// written whole.

import { equal, isObject } from "./util.ts";

/// The keys a station tells raw with every patch (`OVERVIEW_REFRESH_KEYS`).
export const READING_KEYS: readonly string[] = ["machine", "disk", "processes", "copies"];

const LOW_DISK_BYTES = 10 * 1024 * 1024 * 1024;
const LOW_DISK_STEP = 512 * 1024 * 1024;
const PCT_DISK_MIN_STEP = 2 * 1024 * 1024 * 1024;
const PCT_DISK_MAX_STEP = 4 * 1024 * 1024 * 1024;
const DISK_HYSTERESIS_DIVISOR = 4;

type Step = { regime: "ok" | "low" | "pct"; index: number; total: number };

const pctDiskStep = (total: number): number => Math.min(PCT_DISK_MAX_STEP, Math.max(PCT_DISK_MIN_STEP, Math.floor(total / 100)));

/// A disk's free space as the station tells it apart (`events.ts` `normalizeDiskComparable`'s `freeBytes`): `ok`, or
/// `low:<n>` / `pct:<n>`, its step held while within a quarter step of `prev` (`diskStepBucket`).
function diskStep(disk: Record<string, unknown>, prev: Step | null): Step | null {
  const free = disk.freeBytes;
  if (typeof free !== "number") return null;
  const total = typeof disk.totalBytes === "number" ? disk.totalBytes : 0;
  let regime: "low" | "pct";
  let step: number;
  if (free <= LOW_DISK_BYTES) {
    regime = "low";
    step = LOW_DISK_STEP;
  } else if (total > 0 && free * 10 <= total) {
    regime = "pct";
    step = pctDiskStep(total);
  } else return { regime: "ok", index: 0, total };
  if (prev !== null && prev.regime === regime) {
    const prevStep = regime === "low" ? LOW_DISK_STEP : prev.total > 0 ? pctDiskStep(prev.total) : 0;
    if (prevStep === step) {
      const margin = Math.floor(step / DISK_HYSTERESIS_DIVISOR);
      if (free > prev.index * step - margin && free < (prev.index + 1) * step + margin) return { regime, index: prev.index, total };
    }
  }
  return { regime, index: Math.floor(free / step), total };
}

/// Whether `next` says of a disk what `kept` says, as the station tells them apart: its free space in the same step
/// (held by the step `kept` is in), all else the same.
function diskTierSame(kept: unknown, next: unknown): boolean {
  if (!isObject(kept) || !isObject(next)) return false;
  const keptKeys = Object.keys(kept);
  const nextKeys = Object.keys(next);
  if (keptKeys.length !== nextKeys.length) return false;
  for (const k of nextKeys) {
    if (k === "freeBytes") continue;
    if (!Object.prototype.hasOwnProperty.call(kept, k) || !equal(kept[k], next[k])) return false;
  }
  const keptStep = diskStep(kept, null);
  const nextStep = diskStep(next, keptStep);
  if (keptStep === null || nextStep === null) return keptStep === null && nextStep === null && equal(kept.freeBytes ?? null, next.freeBytes ?? null);
  return keptStep.regime === nextStep.regime && (keptStep.regime === "ok" || keptStep.index === nextStep.index);
}

const kindOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

const formerlyOf = (copies: unknown): unknown => (isObject(copies) ? (copies.formerly ?? null) : null);

/// The readings `set` and `del` leave over `kept` (the overview kept), where they move nothing else: what each reading
/// key says unlike `kept`. Null where they move anything more (another key, a key taken off, a disk across its step,
/// the stations a copy took the place of): the overview is then written whole.
export function readingsOf(kept: Record<string, unknown>, set: Record<string, unknown> | null, del: readonly string[] | null): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  // (a key taken off: the overview is written whole, unless it holds none)
  if (del !== null) for (const k of del) if (Object.prototype.hasOwnProperty.call(kept, k)) return null;
  if (set !== null) {
    for (const [k, v] of Object.entries(set)) {
      const had = Object.prototype.hasOwnProperty.call(kept, k);
      if (had && equal(kept[k], v)) continue;
      if (!READING_KEYS.includes(k)) return null;
      // (a value of another kind than the one kept, a newer station's shape: written whole, its fit read again)
      if (had && kindOf(kept[k]) !== kindOf(v)) return null;
      if (k === "disk" && !diskTierSame(had ? kept[k] : undefined, v)) return null;
      if (k === "copies" && !equal(formerlyOf(had ? kept[k] : undefined), formerlyOf(v))) return null;
      out[k] = v;
    }
  }
  return out;
}
