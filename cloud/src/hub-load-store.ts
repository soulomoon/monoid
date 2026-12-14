import type { HubLoad } from "./hub-load";
import { HUB_DAY, HUB_FRESH, HUB_SLOT, HUB_TOTALS, hubInterval, hubLoadView, hubMidnight, hubSlot, type HubMinute, type HubPodSample, type HubTotals } from "./hub-load-view";
import { GAP } from "./relay-load-view";

/** The week the console shows and a day more. */
const KEEP = 8 * HUB_DAY;

type PodRow = { at: number; load: string; prev_at: number | null; prev_load: string | null };

export function initHubLoad(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_pods (
      pod TEXT PRIMARY KEY, at INTEGER NOT NULL, load TEXT NOT NULL, prev_at INTEGER, prev_load TEXT
    );
    CREATE INDEX IF NOT EXISTS hub_pods_at ON hub_pods (at);
    CREATE TABLE IF NOT EXISTS hub_slots (
      slot INTEGER NOT NULL, pod TEXT NOT NULL,
      dt INTEGER NOT NULL DEFAULT 0, covered_from INTEGER, covered_until INTEGER,
      bytes_in REAL NOT NULL DEFAULT 0, bytes_out REAL NOT NULL DEFAULT 0,
      streams_opened REAL NOT NULL DEFAULT 0, streams_rst REAL NOT NULL DEFAULT 0, outbox_overflows REAL NOT NULL DEFAULT 0,
      active_stations INTEGER, active_clients INTEGER, active_streams INTEGER,
      PRIMARY KEY (slot, pod)
    );
    CREATE TABLE IF NOT EXISTS hub_daily (
      day INTEGER PRIMARY KEY,
      bytes_in REAL NOT NULL DEFAULT 0, bytes_out REAL NOT NULL DEFAULT 0, messages_routed REAL NOT NULL DEFAULT 0,
      streams_opened REAL NOT NULL DEFAULT 0, streams_rst REAL NOT NULL DEFAULT 0, outbox_overflows REAL NOT NULL DEFAULT 0
    );
  `);
}

export function pruneHubLoad(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM hub_pods WHERE at < ?", now - KEEP);
  sql.exec("DELETE FROM hub_slots WHERE slot <= ?", now - KEEP - HUB_SLOT);
  sql.exec("DELETE FROM hub_daily WHERE day < ?", hubMidnight(now - KEEP));
}

function putHubDaily(sql: SqlStorage, from: number, at: number, delta: HubTotals): void {
  for (let day = hubMidnight(from); day < at; day += HUB_DAY) {
    const share = (Math.min(at, day + HUB_DAY) - Math.max(from, day)) / (at - from);
    sql.exec(`
      INSERT INTO hub_daily (day, bytes_in, bytes_out, messages_routed, streams_opened, streams_rst, outbox_overflows)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (day) DO UPDATE SET
        bytes_in = bytes_in + excluded.bytes_in, bytes_out = bytes_out + excluded.bytes_out,
        messages_routed = messages_routed + excluded.messages_routed, streams_opened = streams_opened + excluded.streams_opened,
        streams_rst = streams_rst + excluded.streams_rst, outbox_overflows = outbox_overflows + excluded.outbox_overflows
    `, day, ...HUB_TOTALS.map((key) => delta[key] * share));
  }
}

/** A report's own minute: its gauges replace what was there. */
const OWN_GAUGES = "active_stations = excluded.active_stations, active_clients = excluded.active_clients, active_streams = excluded.active_streams";
/** A minute between two reports: the gauge carried forward fills only what no report said. */
const CARRIED_GAUGES = `active_stations = COALESCE(active_stations, excluded.active_stations),
          active_clients = COALESCE(active_clients, excluded.active_clients),
          active_streams = COALESCE(active_streams, excluded.active_streams)`;

/** Called in a transaction so the accumulated intervals and the latest sample advance together. */
export function putHubLoad(sql: SqlStorage, load: HubLoad, now: number): boolean {
  const at = Math.min(load.time, now);
  if (at < now - KEEP) return false;
  // (one older than KEEP is as if pruned: pruneHubLoad runs at most hourly on reports, recordHubLoad)
  const previous = sql.exec<Pick<PodRow, "at" | "load">>("SELECT at, load FROM hub_pods WHERE pod = ? AND at >= ?", load.hub_id, now - KEEP).toArray()[0];
  if (previous && at <= previous.at) return false;
  const before = previous && { at: previous.at, load: JSON.parse(previous.load) as HubLoad };
  const interval = hubInterval(before, { at, load });
  const lastSlot = hubSlot(at);
  // This report's own minute takes its gauges: written with its share of the interval where the loop reaches it, alone where not.
  let gaugeWritten = false;
  if (before && interval && interval.dt <= GAP) {
    const firstSlot = hubSlot(before.at);
    for (let slot = firstSlot; slot < at; slot += HUB_SLOT) {
      const from = Math.max(before.at, slot), until = Math.min(at, slot + HUB_SLOT);
      const dt = until - from;
      const share = dt / interval.dt;
      // Carry forward the gauge only between observations. A pod that stops has no following interval.
      const own = slot === lastSlot;
      const gauge = own ? load : slot > firstSlot && slot < lastSlot ? before.load : null;
      const delta = interval.delta;
      gaugeWritten ||= own;
      sql.exec(`
        INSERT INTO hub_slots (slot, pod, dt, covered_from, covered_until,
          bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows, active_stations, active_clients, active_streams)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (slot, pod) DO UPDATE SET
          dt = dt + excluded.dt,
          covered_from = MIN(COALESCE(covered_from, excluded.covered_from), excluded.covered_from),
          covered_until = MAX(COALESCE(covered_until, excluded.covered_until), excluded.covered_until),
          bytes_in = bytes_in + excluded.bytes_in, bytes_out = bytes_out + excluded.bytes_out,
          streams_opened = streams_opened + excluded.streams_opened, streams_rst = streams_rst + excluded.streams_rst,
          outbox_overflows = outbox_overflows + excluded.outbox_overflows,
          ${own ? OWN_GAUGES : CARRIED_GAUGES}
      `, slot, load.hub_id, dt, from, until,
        delta.bytes_in * share, delta.bytes_out * share, delta.streams_opened * share, delta.streams_rst * share, delta.outbox_overflows * share,
        gauge?.active_stations ?? null, gauge?.active_clients ?? null, gauge?.active_streams ?? null);
    }
  }
  // A long gap gives no rate. Its total belongs to a day only if both observations are on that day.
  if (before && interval && (interval.dt <= GAP || hubMidnight(before.at) === hubMidnight(at))) {
    putHubDaily(sql, before.at, at, interval.delta);
  }
  if (!gaugeWritten) {
    sql.exec(`
      INSERT INTO hub_slots (slot, pod, active_stations, active_clients, active_streams)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (slot, pod) DO UPDATE SET ${OWN_GAUGES}
    `, lastSlot, load.hub_id, load.active_stations, load.active_clients, load.active_streams);
  }
  sql.exec(`
    INSERT INTO hub_pods (pod, at, load, prev_at, prev_load) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (pod) DO UPDATE SET at = excluded.at, load = excluded.load,
      prev_at = excluded.prev_at, prev_load = excluded.prev_load
  `, load.hub_id, at, JSON.stringify(load), previous?.at ?? null, previous?.load ?? null);
  return true;
}

export function readHubLoad(sql: SqlStorage, now: number) {
  const today = sql.exec<HubTotals>(`
    SELECT COALESCE(ROUND(SUM(bytes_in)), 0) AS bytes_in, COALESCE(ROUND(SUM(bytes_out)), 0) AS bytes_out,
      COALESCE(ROUND(SUM(messages_routed)), 0) AS messages_routed, COALESCE(ROUND(SUM(streams_opened)), 0) AS streams_opened,
      COALESCE(ROUND(SUM(streams_rst)), 0) AS streams_rst, COALESCE(ROUND(SUM(outbox_overflows)), 0) AS outbox_overflows
    FROM hub_daily WHERE day = ?
  `, hubMidnight(now)).one();
  // Valid intervals for one pod fill one continuous segment per minute. A gap longer than GAP spans more than one minute.
  // Sum only the seconds each segment adds to the union so overlapping pods use the same elapsed time.
  const minutes = sql.exec<HubMinute>(`
    WITH segments AS (
      SELECT slot, dt, covered_from, covered_until,
        MAX(covered_until) OVER (
          PARTITION BY slot ORDER BY covered_from, pod ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS prior_until,
        bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows, active_stations, active_clients, active_streams
      FROM hub_slots WHERE slot >= ?
    )
    SELECT slot, SUM(CASE WHEN dt > 0 THEN MAX(0, covered_until - MAX(covered_from, COALESCE(prior_until, covered_from))) ELSE 0 END) AS dt,
      SUM(bytes_in) AS bytes_in, SUM(bytes_out) AS bytes_out, SUM(streams_opened) AS streams_opened,
      SUM(streams_rst) AS streams_rst, SUM(outbox_overflows) AS outbox_overflows,
      SUM(active_stations) AS active_stations, SUM(active_clients) AS active_clients, SUM(active_streams) AS active_streams
    FROM segments GROUP BY slot ORDER BY slot
  `, now - 7 * HUB_DAY);
  return hubLoadView(hubPods(sql, now), minutes, today, now);
}

function* hubPods(sql: SqlStorage, now: number): Generator<HubPodSample> {
  const rows = sql.exec<PodRow>("SELECT at, load, prev_at, prev_load FROM hub_pods WHERE at >= ?", now - KEEP);
  for (const row of rows) {
    yield {
      at: row.at,
      load: JSON.parse(row.load) as HubLoad,
      ...(row.prev_at !== null && row.prev_load !== null ? { before: { at: row.prev_at, load: JSON.parse(row.prev_load) as HubLoad } } : {}),
    };
  }
}

export function nextHubRefresh(sql: SqlStorage, now: number): number {
  let next = Infinity;
  for (const age of [HUB_FRESH, HUB_DAY]) {
    const first = sql.exec<{ at: number }>("SELECT at FROM hub_pods WHERE at >= ? ORDER BY at LIMIT 1", now - age).toArray()[0];
    if (first) next = Math.min(next, first.at + age + 1);
  }
  const oldest = sql.exec<{ slot: number }>("SELECT slot FROM hub_slots ORDER BY slot LIMIT 1").toArray()[0];
  if (oldest) next = Math.min(next, (Math.floor((oldest.slot + HUB_SLOT + KEEP) / 3600) + 1) * 3600);
  const day = hubMidnight(now);
  const { has_data } = sql.exec<{ has_data: number }>(`
    SELECT EXISTS(SELECT 1 FROM hub_daily WHERE day = ?) OR EXISTS(SELECT 1 FROM hub_slots WHERE slot >= ?) AS has_data
  `, day, day).one();
  if (has_data) {
    next = Math.min(next, day + HUB_DAY);
  }
  return next;
}
