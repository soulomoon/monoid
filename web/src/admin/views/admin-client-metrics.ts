import * as format from "../../../../client/format.ts";
import { t } from "../../../ui/src/words.ts";
import { arr, get } from "../../../../client/json.ts";
import { peak, rate, RANGES, ticks, values, type Range } from "./admin-relays.ts";

const word = (key: string) => t(`core-views.admin.metrics.${key}`);
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const count = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const millis = (n: number) => `${count(n)} ms`;
const missing = "–";
const bound = (n: number | null, max: number, show: (n: number) => string) =>
  n === null ? missing : n > max ? `> ${show(max)}` : show(n);
const latency = (n: number | null) => bound(n, 20_000, millis);
const syncLatency = (n: number | null) => bound(n, 120_000, millis);
const throughput = (n: number | null) => bound(n, 100_000_000, rate);
const percent = (num: number, den: number) => den > 0 ? `${format.fixed1(num * 100 / den)}%` : missing;

type Row = { label: string; cells: string[] };
type Table = { id: string; title: string; columns: string[]; rows: Row[] };

export function clientMetrics(value: unknown, range: unknown, offsetMin: number) {
  const shown: Range = range === "week" ? "week" : "day";
  const window = get(value, shown), series = get(window, "series"), counts = get(window, "counts");
  const histograms = get(window, "histograms"), dims = get(window, "dims");
  const total = (key: string) => number(get(counts, key)) ?? 0;
  const percentile = (key: string, p: "p50" | "p95" | "p99") => number(get(get(histograms, key), p));
  const backFinished = total("back_samples") - total("back_again");
  const wakeSuccess = percent(Math.max(0, backFinished - total("back_unreached_30s")), backFinished);
  const firstPageReadyP95 = percentile("first_page_ready", "p95");
  const firstPageUnready = Math.max(0, total("first_page_expired") - total("first_page_ready_late"));
  const selected = RANGES.map((id) => ({ id, label: t(`core-views.admin.relay.range.${id}`) }));
  const empty = get(window, "empty") !== false;

  const chart = (id: string, keys: string[], show: (n: number) => string) => {
    const lines = keys.map((key) => ({ id: key, label: word(key), values: values(series, key) }));
    return {
      id, label: word(id), series: lines,
      peak: lines.some((line) => line.values.some((n) => n !== null))
        ? t("core-views.admin.relay.peak", { value: show(peak(lines.map((line) => line.values))) })
        : missing,
    };
  };
  const stats = (id: string, fields: string[], extra: Record<string, number> = {}): Table => ({
    id, title: word(id), columns: [word("metric"), word("value")],
    rows: fields.map((key) => {
      const value = key in extra ? extra[key]! : total(key);
      return { label: word(key), cells: [key === "max_ms" || key === "gpu_max_ms" ? millis(value) : count(value)] };
    }),
  });
  const distribution = (id: string, keys: string[], show: (n: number | null) => string, withP99 = false): Table => ({
    id, title: word(id), columns: [word("metric"), word("samples"), "p50", "p95", ...(withP99 ? ["p99"] : [])],
    rows: keys.map((key) => {
      const h = get(histograms, key);
      return {
        label: word(key),
        cells: [
          count(number(get(h, "samples")) ?? 0),
          show(number(get(h, "p50"))),
          show(number(get(h, "p95"))),
          ...(withP99 ? [show(number(get(h, "p99")))] : []),
        ],
      };
    }),
  });
  // A station's first round of sync (cloud/src/client-metrics.ts `station.first_round`): the sums are of whole rounds,
  // a round cut short counted apart with its bytes in round_cut_bytes alone. Counts missing from older rows read as 0.
  const firstRound = (): Table => {
    const whole = Math.max(0, total("round_samples") - total("round_cut"));
    const average = (value: number, of: number, show: (n: number) => string) => of > 0 ? show(value / of) : missing;
    const size = (n: number) => format.bytes(Math.round(n));
    const row = (key: string, show: (n: number) => string, share: string) =>
      ({ label: word(key), cells: [show(total(key)), share] });
    return {
      id: "firstRound", title: word("firstRound"), columns: [word("metric"), word("value"), word("roundShare")],
      rows: [
        row("round_samples", count, missing),
        row("round_resumed", count, percent(total("round_resumed"), whole)),
        row("round_cut", count, percent(total("round_cut"), total("round_samples"))),
        row("round_bytes", format.bytes, average(total("round_bytes"), whole, size)),
        row("round_sent_bytes", format.bytes, average(total("round_sent_bytes"), whole, size)),
        row("round_resumed_bytes", format.bytes, average(total("round_resumed_bytes"), total("round_resumed"), size)),
        row("round_events_bytes", format.bytes, average(total("round_events_bytes"), whole, size)),
        row("round_cut_bytes", format.bytes, average(total("round_cut_bytes"), total("round_cut"), size)),
        row("round_requests", count, average(total("round_requests"), whole, format.fixed1)),
        row("round_unchanged", count, percent(total("round_unchanged"), total("round_requests"))),
      ],
    };
  };
  const breakdown = (kind: string): Table => {
    const speed = kind === "via" || kind === "network";
    const rows = arr(get(dims, kind)) ?? [];
    const hasSync = (kind === "platform" || kind === "version" || kind === "network")
      && rows.some((row) => (number(get(row, "sync_n")) ?? 0) > 0);
    return {
      id: kind, title: word(kind),
      columns: [
        word(kind), word("samples"),
        ...(speed ? ["p50"] : []),
        ...(hasSync ? [word("wakeContactP95"), word("wakeUnreachedRate")] : []),
      ],
      rows: rows.map((row) => {
        const key = String(get(row, "name") ?? "unknown");
        const label = kind === "platform" || kind === "error_source" || key === "other" || key === "unknown"
          || (kind === "via" && (key === "direct" || key === "custom"))
          ? word(key) : key;
        const syncN = number(get(row, "sync_n")) ?? 0;
        const syncFail = number(get(row, "sync_fail")) ?? 0;
        return {
          label,
          cells: [
            count(number(get(row, "samples")) ?? 0),
            ...(speed ? [throughput(number(get(row, "p50")))] : []),
            ...(hasSync ? [syncLatency(number(get(row, "sync_p95"))), percent(syncFail, syncN)] : []),
          ],
        };
      }),
    };
  };

  return {
    range: shown, ranges: selected, empty,
    numbers: [
      {
        label: word(firstPageReadyP95 !== null ? "firstPageReadyP95" : "firstPageP95"),
        value: firstPageReadyP95 !== null ? syncLatency(firstPageReadyP95) : latency(percentile("first_page", "p95")),
      },
      { label: word("wakeContactP95"), value: syncLatency(percentile("back_contact", "p95")) },
      { label: word("wakeSuccess"), value: wakeSuccess },
      { label: word("meshSpeedP50"), value: throughput(percentile("mesh_speed", "p50")) },
    ],
    ticks: ticks(number(get(window, "start")) ?? 0, number(get(window, "step")) ?? 0, values(series, "first_page").length, shown, offsetMin),
    sync: {
      charts: [
        chart("syncP95", ["first_page_ready", "back_contact"], syncLatency),
        chart("wakeUnreachedTrend", ["back_unreached_30s"], count),
      ],
      tables: [
        distribution("syncDistribution", ["first_page_ready", "back_contact", "station_open"], syncLatency, true),
        stats("wakeOutcomes", ["back_samples", "back_survived", "back_reopened_resumed", "back_reopened_afresh", "back_unreached_30s", "back_again", "first_page_expired", "first_page_unready", "chat_open_cancelled"], { first_page_unready: firstPageUnready }),
        stats("stationOpenOutcomes", ["station_open_ok", "station_open_failures", "station_resumed", "station_afresh", "race_old", "race_new", "race_neither", "race_main_timeout"]),
        firstRound(),
      ],
    },
    local: {
      charts: [
        chart("uiP95", ["first_page", "chat_open", "interaction"], latency),
        chart("sendP95", ["chat_send"], latency),
        chart("hangTrend", ["hang_windows"], count),
      ],
      tables: [
        distribution("uiDistribution", ["first_page", "chat_open", "chat_send", "interaction"], latency),
        stats("hangDetails", ["hang_windows", "stalls", "hangs", "moved_over_8", "gpu_dropped", "max_ms", "gpu_max_ms", "hang_clock_outliers"]),
        stats("barDetails", ["bar_slow", "bar_failed", "bar_cut"]),
        stats("interactionDetails", ["interaction_cut", "interaction_cancelled"]),
        stats("sendDetails", ["send_live", "send_failed", "send_timeout", "send_superseded"]),
        breakdown("platform"), breakdown("version"), breakdown("error_source"),
      ],
    },
    network: {
      charts: [
        chart("connectP95", ["mesh_connect"], latency),
        chart("meshSpeedP50", ["mesh_speed"], throughput),
      ],
      tables: [
        distribution("connectDistribution", ["mesh_connect"], latency),
        distribution("speedDistribution", ["mesh_speed"], throughput),
        stats("connectSamples", ["connect_attempts", "connect_failures", "hedged", "rebound", "route_samples", "station_samples", "station_reconnects"]),
        {
          id: "transport", title: word("transport"), columns: [word("transport"), word("samples"), word("bytes"), word("time")],
          rows: ["direct", "relay"].map((key) => ({
            label: word(key), cells: [count(total(`${key}_samples`)), format.bytes(total(`${key}_bytes`)), format.durationIn(t, total(`${key}_ms`))],
          })),
        },
        breakdown("via"), breakdown("network"),
      ],
    },
  };
}
