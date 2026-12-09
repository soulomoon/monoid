import { emptyDim, emptyMetrics, mergeDim, mergeMetrics, type ClientMetricsDelta, type DimMetrics, type Dimension, type Metrics } from "./client-metrics";
import { CLIENT_KEEP, CLIENT_SLOT, DIM_SLOT, clientMetricsView, dimsStart, slotOf, windowOf, type ClientMetricsView } from "./client-metrics-view";

type SlotRow = { slot: number; data: string };
type DimRow = { bucket: number; kind: Dimension; dim: string; data: string };
const DIM_CAP = 128;

export function initClientMetrics(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS client_metrics_slots (slot INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS client_metrics_dims (
      bucket INTEGER NOT NULL, kind TEXT NOT NULL, dim TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (bucket, kind, dim)
    );
  `);
}

export function pruneClientMetrics(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM client_metrics_slots WHERE slot <= ?", now - CLIENT_KEEP);
  sql.exec("DELETE FROM client_metrics_dims WHERE bucket <= ?", now - CLIENT_KEEP);
}

/** Normalize unlisted custom relay hostnames to "custom" before persisting dimensions. */
function sanitizeVia(dim: string, officialRelays?: ReadonlySet<string>): string {
  if (!officialRelays || officialRelays.size === 0) return dim;
  if (dim === "direct" || dim === "hub" || dim === "unknown" || dim === "custom" || dim === "other") return dim;
  return officialRelays.has(dim) ? dim : "custom";
}

/** All the counters and dimensions of a batch advance in one transaction. */
export function putClientMetrics(sql: SqlStorage, delta: ClientMetricsDelta, now: number, officialRelays?: ReadonlySet<string>): void {
  const slot = slotOf(now, CLIENT_SLOT), bucket = slotOf(now, DIM_SLOT);
  const previous = sql.exec<SlotRow>("SELECT data FROM client_metrics_slots WHERE slot = ?", slot).toArray()[0];
  const metrics = previous ? JSON.parse(previous.data) as Metrics : emptyMetrics();
  mergeMetrics(metrics, delta.metrics);
  sql.exec("INSERT OR REPLACE INTO client_metrics_slots (slot, data) VALUES (?, ?)", slot, JSON.stringify(metrics));

  const sizes = new Map<Dimension, number>();
  for (const { kind, dim, ...added } of delta.dims) {
    let name = kind === "via" ? sanitizeVia(dim, officialRelays) : dim;
    const read = (key: string) => sql.exec<Pick<DimRow, "data">>(
      "SELECT data FROM client_metrics_dims WHERE bucket = ? AND kind = ? AND dim = ?", bucket, kind, key,
    ).toArray()[0];
    let row = read(name);
    if (!row && name !== "other") {
      const size = sizes.get(kind) ?? sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM client_metrics_dims WHERE bucket = ? AND kind = ? AND dim <> 'other'", bucket, kind,
      ).one().n;
      if (size >= DIM_CAP) {
        name = "other";
        row = read(name);
      } else {
        sizes.set(kind, size + 1);
      }
    }
    const totals = row ? JSON.parse(row.data) as DimMetrics : emptyDim();
    mergeDim(totals, added);
    sql.exec("INSERT OR REPLACE INTO client_metrics_dims (bucket, kind, dim, data) VALUES (?, ?, ?, ?)", bucket, kind, name, JSON.stringify(totals));
  }
}

export function readClientMetrics(sql: SqlStorage, now: number, officialRelays?: ReadonlySet<string>): ClientMetricsView {
  const slots = sql.exec<SlotRow>("SELECT slot, data FROM client_metrics_slots WHERE slot >= ?", windowOf(now, "week").start).toArray();
  const dims = sql.exec<DimRow>("SELECT bucket, kind, dim, data FROM client_metrics_dims WHERE bucket >= ?", dimsStart(now, "week")).toArray();
  return clientMetricsView(now,
    slots.map(({ slot, data }) => ({ slot, metrics: JSON.parse(data) as Metrics })),
    dims.map(({ bucket, kind, dim, data }) => ({
      bucket, kind, dim: kind === "via" ? sanitizeVia(dim, officialRelays) : dim, metrics: JSON.parse(data) as DimMetrics,
    })),
  );
}

/** Once reports stop, wake when a displayed bucket ages out or stored data reaches its retention limit. */
export function nextClientMetricsRefresh(sql: SqlStorage, now: number): number {
  let next = Infinity;
  for (const range of ["day", "week"] as const) {
    const { start, step, size } = windowOf(now, range);
    const slot = sql.exec<Pick<SlotRow, "slot">>(
      "SELECT slot FROM client_metrics_slots WHERE slot >= ? ORDER BY slot LIMIT 1", start,
    ).toArray()[0]?.slot;
    if (slot !== undefined) next = Math.min(next, slotOf(slot, step) + step * size);
    const first = dimsStart(now, range);
    const bucket = sql.exec<Pick<DimRow, "bucket">>(
      "SELECT bucket FROM client_metrics_dims WHERE bucket >= ? ORDER BY bucket LIMIT 1", first,
    ).toArray()[0]?.bucket;
    if (bucket !== undefined) next = Math.min(next, bucket + slotOf(now, DIM_SLOT) - first + DIM_SLOT);
  }
  const oldest = sql.exec<Pick<SlotRow, "slot">>("SELECT slot FROM client_metrics_slots ORDER BY slot LIMIT 1").toArray()[0]?.slot;
  const oldestDim = sql.exec<Pick<DimRow, "bucket">>("SELECT bucket FROM client_metrics_dims ORDER BY bucket LIMIT 1").toArray()[0]?.bucket;
  return Math.min(next, (oldest ?? Infinity) + CLIENT_KEEP, (oldestDim ?? Infinity) + CLIENT_KEEP);
}
