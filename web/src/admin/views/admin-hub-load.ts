import * as format from "../../../../client/format.ts";
import { t } from "../../../ui/src/words.ts";
import { arr, get } from "../../../../client/json.ts";
import { peak, rate, RANGES, ticks, values, type Range } from "./admin-relays.ts";

const word = (key: string) => t(`core-views.admin.hub.load.${key}`);
const num = (obj: unknown, key: string) => {
  const value = get(obj, key);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
};

export function hubLoad(value: unknown, range: unknown, now: number, offsetMin: number) {
  const shown: Range = range === "week" ? "week" : "day";
  const current = get(value, "now");
  const today = get(value, "today");
  const series = get(value, shown);
  const pods = arr(get(value, "pods")) ?? [];
  const hasRates = pods.some((pod) => get(pod, "now") != null);
  const rst = num(today, "streams_rst"), overflows = num(today, "outbox_overflows");

  const chart = (id: string, axes: readonly (readonly [string, string])[], show: (n: number) => string) => {
    const lines = axes.map(([key, label]) => ({ id: key, label: word(label), values: values(series, key) }));
    return {
      id, label: word(id),
      peak: lines.some((line) => line.values.some((n) => n !== null))
        ? t("core-views.admin.relay.peak", { value: show(peak(lines.map((line) => line.values))) })
        : "–",
      series: lines,
    };
  };
  const charts = [
    chart("throughput", [["bytes_out", "sent"], ["bytes_in", "received"]], rate),
    chart("connections", [["active_stations", "stations"], ["active_clients", "clients"]], String),
    chart("streamsAndErrors", [["streams_opened", "opened"], ["errors", "errors"]], (n) => t("core-views.admin.hub.load.perMinute", { n })),
  ];

  return {
    range: shown,
    ranges: RANGES.map((id) => ({ id, label: t(`core-views.admin.relay.range.${id}`) })),
    empty: get(value, "at") == null,
    numbers: [
      { label: word("podsOnline"), value: `${num(current, "pods_online")} / ${num(current, "pods_total")}` },
      { label: word("stations"), value: String(num(current, "active_stations")) },
      { label: word("clients"), value: String(num(current, "active_clients")) },
      { label: word("streams"), value: String(num(current, "active_streams")) },
      { label: word("todayTraffic"), value: format.bytes(num(today, "bytes_in") + num(today, "bytes_out")) },
      { label: word("throughputNow"), value: hasRates ? `${rate(Math.round(num(current, "bytes_in")))} / ${rate(Math.round(num(current, "bytes_out")))}` : "–" },
      { label: word("errorsToday"), value: `${rst} / ${overflows}`, ...(rst || overflows ? { tone: "amber" as const } : {}) },
    ],
    charts,
    ticks: ticks(num(series, "start"), num(series, "step"), charts[0]!.series[0]!.values.length, shown, offsetMin),
    pods: pods.map((pod) => {
      const online = get(pod, "online") === true;
      const connected = get(pod, "nats_connected") === true;
      return {
        id: String(get(pod, "id") ?? ""),
        state: online ? "online" as const : num(pod, "at") >= now - 300 ? "error" as const : "offline" as const,
        status: word(online ? "online" : num(pod, "at") >= now - 300 ? "unhealthy" : "offline"),
        nats: word(connected ? "natsConnected" : "natsDisconnected"),
        seen: t("core-views.admin.relay.seen", { when: format.relativeTimeIn(t, num(pod, "at") * 1000, now * 1000, offsetMin) }),
        numbers: [
          { label: word("stations"), value: num(pod, "active_stations") },
          { label: word("clients"), value: num(pod, "active_clients") },
          { label: word("streams"), value: num(pod, "active_streams") },
        ],
      };
    }),
  };
}
