import { DIM_LIMITS, HISTOGRAMS, emptyDim, emptyMetrics, mergeDim, mergeMetrics, type DimMetrics, type Dimension, type Histogram, type Metrics } from "./client-metrics";

export const CLIENT_SLOT = 600;
export const DIM_SLOT = 6 * 3600;
export const CLIENT_KEEP = 8 * 86_400;

export const slotOf = (at: number, step: number) => Math.floor(at / step) * step;
const RANGES = { day: { step: CLIENT_SLOT, size: 144 }, week: { step: 3600, size: 168 } };
type Range = keyof typeof RANGES;
type DimSample = { bucket: number; kind: Dimension; dim: string; metrics: DimMetrics };
type Sample = { slot: number; metrics: Metrics };

export function windowOf(now: number, range: Range) {
  const { step, size } = RANGES[range];
  const last = slotOf(now, step);
  return { step, size, start: last - step * (size - 1) };
}

export function dimsStart(now: number, range: Range) {
  return slotOf(now, DIM_SLOT) - DIM_SLOT * (range === "day" ? 3 : 27);
}

function percentile(kind: Histogram, bins: number[] | undefined, share: number): number | null {
  if (!bins) return null;
  const total = bins.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const target = total * share;
  let cumulative = 0;
  const bounds = HISTOGRAMS[kind];
  for (let i = 0; i < bins.length; i++) {
    const n = bins[i] ?? 0;
    const prev = cumulative;
    cumulative += n;
    if (cumulative >= target) {
      // The final bucket has no upper bound. The extra unit encodes an open-ended result for the view.
      if (bounds[i] === Infinity) return bounds[i - 1]! + 1;
      const upper = bounds[i];
      if (upper === undefined) return null;
      const lower = i === 0 ? 0 : bounds[i - 1]!;
      const fraction = n > 0 ? (target - prev) / n : 1;
      return Math.round(lower + (upper - lower) * fraction);
    }
  }
  return null;
}

function percentiles(kind: Histogram, bins: number[] | undefined) {
  return {
    samples: bins?.reduce((a, b) => a + b, 0) ?? 0,
    p50: percentile(kind, bins, 0.5),
    p95: percentile(kind, bins, 0.95),
    p99: percentile(kind, bins, 0.99),
  };
}

const HIST_KEYS = Object.keys(HISTOGRAMS) as Histogram[];
const DIM_KEYS = Object.keys(DIM_LIMITS) as Dimension[];

function aggregateDims(rows: DimSample[], start: number) {
  return Object.fromEntries(DIM_KEYS.map((kind) => {
    const byName = new Map<string, DimMetrics>();
    for (const row of rows) {
      if (row.bucket < start || row.kind !== kind) continue;
      const totals = byName.get(row.dim) ?? emptyDim();
      mergeDim(totals, row.metrics);
      byName.set(row.dim, totals);
    }
    const grouped = byName.get("other");
    byName.delete("other");
    const weight = (row: DimMetrics) => row.samples + (row.sync_n ?? 0);
    const ranked = [...byName].sort(([a, left], [b, right]) => weight(right) - weight(left) || (a < b ? -1 : 1));
    const shown = ranked.slice(0, DIM_LIMITS[kind]);
    const other = grouped ?? emptyDim();
    for (const [, row] of ranked.slice(DIM_LIMITS[kind])) mergeDim(other, row);
    if (weight(other) > 0) shown.push(["other", other]);
    return [kind, shown.map(([name, row]) => ({
      name, samples: row.samples,
      ...(kind === "via" || kind === "network" ? { bytes: row.bytes, ms: row.ms, p50: percentile("mesh_speed", row.speed, 0.5) } : {}),
      ...(row.sync_n ? { sync_n: row.sync_n, sync_fail: row.sync_fail ?? 0, sync_p95: percentile("back_contact", row.sync, 0.95) } : {}),
    }))];
  }));
}

/** Merge trailing buckets when per-slot sample density is too low for a stable percentile curve. */
function rollingHistogramSeries(kind: Histogram, buckets: (Metrics | null)[], range: Range): (number | null)[] {
  const share = kind === "mesh_speed" ? 0.5 : 0.95;
  const counts = buckets.map((m) => m?.histograms[kind]?.reduce((a, b) => a + b, 0) ?? 0);
  const active = counts.filter((n) => n > 0).sort((a, b) => a - b);
  if (active.length === 0) return buckets.map(() => null);
  const median = active[Math.floor(active.length / 2)]!;
  // Only smooth when there are enough active buckets to form a multi-point trend and per-slot density is sparse.
  const widths = range === "day" ? [1, 3, 6, 18] : [1, 3, 6];
  let width = 1;
  if (active.length >= 6 && median < 10) {
    for (const w of widths) {
      width = w;
      const rolled: number[] = [];
      for (let i = 0; i < counts.length; i++) {
        let sum = 0;
        for (let j = Math.max(0, i - w + 1); j <= i; j++) sum += counts[j]!;
        if (sum > 0) rolled.push(sum);
      }
      rolled.sort((a, b) => a - b);
      if ((rolled[Math.floor(rolled.length / 2)] ?? 0) >= 10) break;
    }
  }
  if (width === 1) return buckets.map((m) => percentile(kind, m?.histograms[kind], share));
  return buckets.map((_, i) => {
    let merged: number[] | undefined;
    for (let j = Math.max(0, i - width + 1); j <= i; j++) {
      const bins = buckets[j]?.histograms[kind];
      if (!bins) continue;
      merged ??= [];
      for (let k = 0; k < bins.length; k++) merged[k] = (merged[k] ?? 0) + (bins[k] ?? 0);
    }
    return percentile(kind, merged, share);
  });
}

const SERIES_HIST_KEYS: Histogram[] = [
  "first_page", "first_page_ready", "back_contact", "chat_open", "chat_send", "mesh_connect", "mesh_speed", "interaction",
];

function rangeView(now: number, range: Range, samples: Sample[], dims: DimSample[]) {
  const { step, size, start } = windowOf(now, range);
  const buckets: (Metrics | null)[] = Array.from({ length: size }, () => null);
  const total = emptyMetrics();
  for (const { slot, metrics } of samples) {
    const index = Math.floor((slot - start) / step);
    if (index < 0 || index >= size) continue;
    mergeMetrics(buckets[index] ??= emptyMetrics(), metrics);
    mergeMetrics(total, metrics);
  }
  return {
    start, step,
    empty: !buckets.some(Boolean),
    counts: total.counts,
    histograms: Object.fromEntries(HIST_KEYS.map((kind) => [kind, percentiles(kind, total.histograms[kind])])),
    series: {
      ...Object.fromEntries(SERIES_HIST_KEYS.map((kind) => [kind, rollingHistogramSeries(kind, buckets, range)])),
      ...Object.fromEntries((["hang_windows", "back_unreached_30s"] as const)
        .map((key) => [key, buckets.map((m) => m ? m.counts[key] ?? 0 : null)])),
    },
    dims: aggregateDims(dims, dimsStart(now, range)),
  };
}

export function clientMetricsView(now: number, samples: Sample[], dims: DimSample[]) {
  return { day: rangeView(now, "day", samples, dims), week: rangeView(now, "week", samples, dims) };
}

export type ClientMetricsView = ReturnType<typeof clientMetricsView>;
