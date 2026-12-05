import { HUB_COUNTERS, type HubLoad } from "./hub-load";
import { GAP } from "./relay-load-view";

export const HUB_FRESH = 300;
export const HUB_DAY = 86_400;
export const HUB_SLOT = 60;
export const hubMidnight = (at: number) => Math.floor(at / HUB_DAY) * HUB_DAY;
export const hubSlot = (at: number) => Math.floor(at / HUB_SLOT) * HUB_SLOT;

const GAUGES = ["active_stations", "active_clients", "active_streams"] as const;
export const HUB_TOTALS = ["bytes_in", "bytes_out", "messages_routed", "streams_opened", "streams_rst", "outbox_overflows"] as const;
const RATES = ["bytes_in", "bytes_out", "streams_opened", "streams_mdata_fanned", "streams_rst", "outbox_overflows"] as const;
const CHART = ["bytes_out", "bytes_in", "active_stations", "active_clients", "active_streams", "streams_opened", "errors"] as const;

type HubMetric = (typeof CHART)[number];
type HubSeries = { start: number; step: number } & Record<HubMetric, (number | null)[]>;
type Rates = Record<(typeof RATES)[number], number>;
type PodRates = Omit<Rates, "streams_mdata_fanned">;
type Pod = Pick<HubLoad, (typeof GAUGES)[number] | "nats_connected" | "active_workspaces"> & {
  id: string;
  at: number;
  online: boolean;
  now: PodRates | null;
};
export type HubTotals = Record<(typeof HUB_TOTALS)[number], number>;
export type HubMinute = { slot: number; dt: number } & Record<(typeof GAUGES)[number], number | null> &
  Pick<HubTotals, "bytes_in" | "bytes_out" | "streams_opened" | "streams_rst" | "outbox_overflows">;

export type HubLoadView = {
  at: number | null;
  pods: Pod[];
  now: Rates & Pick<HubLoad, (typeof GAUGES)[number] | "active_workspaces" | "active_wakers"> & { pods_online: number; pods_total: number };
  today: HubTotals;
  day: HubSeries;
  week: HubSeries;
};

export type HubSample = { at: number; load: HubLoad };
export type HubPodSample = HubSample & { before?: HubSample };

function zeroes<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

export function hubInterval(before: HubSample | undefined, sample: HubSample) {
  if (before === undefined) return null;
  const dt = sample.at - before.at;
  if (dt <= 0) return null;
  const restarted = HUB_COUNTERS.some((key) => sample.load[key] < before.load[key]);
  const delta = zeroes(HUB_COUNTERS);
  for (const key of HUB_COUNTERS) delta[key] = sample.load[key] - (restarted ? 0 : before.load[key]);
  return { dt, delta };
}

// Each chart averages the cluster's observed minutes. Bytes are per second. Events are per minute.
function series(now: number, step: number, count: number) {
  const start = (Math.floor(now / step) - count + 1) * step;
  const sums = Array.from({ length: count }, () => zeroes(CHART));
  const samples = Array.from({ length: count }, () => zeroes(CHART));
  return {
    add(at: number, metrics: Record<HubMetric, number | null>) {
      const index = Math.floor((at - start) / step);
      if (index < 0 || index >= count) return;
      for (const key of CHART) {
        const value = metrics[key];
        if (value === null) continue;
        sums[index]![key] += value;
        samples[index]![key]++;
      }
    },
    finish(): HubSeries {
      const values = (key: HubMetric) => sums.map((sum, i) => samples[i]![key] > 0 ? Math.round(sum[key] / samples[i]![key]) : null);
      return {
        start, step, bytes_out: values("bytes_out"), bytes_in: values("bytes_in"),
        active_stations: values("active_stations"), active_clients: values("active_clients"), active_streams: values("active_streams"),
        streams_opened: values("streams_opened"), errors: values("errors"),
      };
    },
  };
}

export function hubLoadView(latest: Iterable<HubPodSample>, minutes: Iterable<HubMinute>, today: HubTotals, now: number): HubLoadView {
  const current = { ...zeroes(RATES), ...zeroes(GAUGES), active_workspaces: 0, active_wakers: 0, pods_online: 0, pods_total: 0 };
  const pods: Pod[] = [];
  let at: number | null = null;
  for (const sample of latest) {
    at = at === null ? sample.at : Math.max(at, sample.at);
    if (sample.at < now - HUB_DAY) continue;
    const fresh = sample.at >= now - HUB_FRESH;
    const { hub_id, nats_connected, active_stations, active_clients, active_streams, active_workspaces, active_wakers } = sample.load;
    const online = fresh && nats_connected;
    current.pods_total++;
    if (online) current.pods_online++;
    let rates: PodRates | null = null;
    if (fresh) {
      for (const key of GAUGES) current[key] += sample.load[key];
      current.active_workspaces += active_workspaces;
      current.active_wakers += active_wakers;
      const interval = hubInterval(sample.before, sample);
      if (interval && interval.dt <= GAP) {
        const by = zeroes(RATES);
        for (const key of RATES) {
          by[key] = interval.delta[key] / interval.dt * (key === "bytes_in" || key === "bytes_out" ? 1 : 60);
          current[key] += by[key];
        }
        const { bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows } = by;
        rates = { bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows };
      }
    }
    pods.push({ id: hub_id, at: sample.at, online, nats_connected, active_stations, active_clients, active_streams, active_workspaces, now: rates });
  }
  pods.sort((a, b) => Number(b.online) - Number(a.online) || (a.id < b.id ? -1 : Number(a.id > b.id)));

  const day = series(now, 600, 144);
  const week = series(now, 3600, 168);
  for (const m of minutes) {
    const metrics = {
      bytes_out: m.dt > 0 ? m.bytes_out / m.dt : null,
      bytes_in: m.dt > 0 ? m.bytes_in / m.dt : null,
      active_stations: m.active_stations,
      active_clients: m.active_clients,
      active_streams: m.active_streams,
      streams_opened: m.dt > 0 ? m.streams_opened * 60 / m.dt : null,
      errors: m.dt > 0 ? (m.streams_rst + m.outbox_overflows) * 60 / m.dt : null,
    };
    day.add(m.slot, metrics);
    week.add(m.slot, metrics);
  }
  return { at, pods, now: current, today, day: day.finish(), week: week.finish() };
}
