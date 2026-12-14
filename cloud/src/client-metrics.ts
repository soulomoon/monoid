// Aggregate an authenticated OTLP batch at ingress. Only these fixed metrics and dimensions cross into RelayLoad.
const LATENCY = [16, 33, 50, 100, 150, 250, 400, 600, 1000, 1500, 2500, 4000, 6000, 10000, 20000, Infinity];
const SYNC_LATENCY = [25, 50, 100, 200, 350, 500, 750, 1000, 1500, 2500, 4000, 6000, 10000, 15000, 20000, 30000, 45000, 60000, 120000, Infinity];
const SPEED = [50e3, 100e3, 250e3, 500e3, 1e6, 2e6, 5e6, 10e6, 25e6, 50e6, 100e6, Infinity];
export const MAX_VALID_FRAME_MS = 60_000;
const MAX_CLOCK_JUMP_MS = 3_600_000;
const MAX_BACK_MS = 30_500;
export const HISTOGRAMS = {
  first_page: LATENCY, chat_open: LATENCY, chat_send: LATENCY, interaction: LATENCY, mesh_connect: LATENCY, mesh_speed: SPEED,
  first_page_ready: SYNC_LATENCY, back_contact: SYNC_LATENCY, station_open: SYNC_LATENCY,
  look_warm: SYNC_LATENCY, look_cold: SYNC_LATENCY, link_connect: SYNC_LATENCY, link_catch: SYNC_LATENCY,
};
export type Histogram = keyof typeof HISTOGRAMS;

export const MAXIMA = ["max_ms", "gpu_max_ms"] as const;
export const COUNTS = [
  "hang_windows", "stalls", "hangs", "moved_over_8", "gpu_dropped", "hang_clock_outliers",
  "chat_open_cancelled", "chat_open_fresh", "chat_open_stale",
  "first_page_expired", "first_page_ready_count", "first_page_ready_late",
  "looks", "looks_held", "looks_fresh", "looks_left", "looks_brief", "looks_timeout", "looks_frozen",
  "looks_over_3s", "looks_over_10s", "looks_over_30s",
  "link_seldom", "link_presumed_off_recovered", "link_tries", "link_backoff_ms",
  "bar_slow", "bar_failed", "bar_cut", "client_errors", "interaction_cut", "interaction_cancelled",
  "send_live", "send_failed", "send_timeout", "send_superseded",
  "connect_attempts", "connect_failures", "hedged", "rebound", "route_samples", "station_samples", "station_reconnects",
  "station_open_ok", "station_open_failures", "station_resumed", "station_afresh",
  "back_samples", "back_survived", "back_reopened_resumed", "back_reopened_afresh", "back_unreached_30s", "back_again",
  "race_old", "race_new", "race_neither", "race_main_timeout",
  "direct_samples", "direct_bytes", "direct_ms", "relay_samples", "relay_bytes", "relay_ms",
  "round_samples", "round_resumed", "round_cut", "round_cut_bytes", "round_requests", "round_unchanged", "round_bytes",
  "round_sent_bytes", "round_resumed_bytes", "round_events_bytes",
] as const;
type Counter = (typeof COUNTS)[number];
type Maximum = (typeof MAXIMA)[number];

export type Metrics = {
  counts: Partial<Record<Counter | Maximum, number>>;
  histograms: Partial<Record<Histogram, number[]>>;
};

export const DIM_LIMITS = { platform: 7, version: 10, via: 12, network: 12, error_source: 8 };
export type Dimension = keyof typeof DIM_LIMITS;
export type DimMetrics = {
  samples: number; bytes: number; ms: number; speed?: number[];
  sync_n?: number; sync_fail?: number; sync?: number[];
};
export type DimRow = DimMetrics & { kind: Dimension; dim: string };
export type ClientMetricsDelta = { metrics: Metrics; dims: DimRow[] };

export const emptyMetrics = (): Metrics => ({ counts: {}, histograms: {} });
export const emptyDim = (): DimMetrics => ({ samples: 0, bytes: 0, ms: 0 });

const sum = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

function mergeBuckets(into: number[], added: number[]): void {
  added.forEach((n, i) => { into[i] = sum(into[i] ?? 0, n); });
}

export function mergeMetrics(into: Metrics, added: Metrics): void {
  for (const key of COUNTS) {
    const n = added.counts[key];
    if (n !== undefined) into.counts[key] = sum(into.counts[key] ?? 0, n);
  }
  for (const key of MAXIMA) {
    const n = added.counts[key];
    // Filter sleep/clock-jump outliers on read as well so historical poisoned slots cannot dominate 7d maxima.
    if (n !== undefined && n <= MAX_VALID_FRAME_MS) into.counts[key] = Math.max(into.counts[key] ?? 0, n);
  }
  for (const key of Object.keys(HISTOGRAMS) as Histogram[]) {
    const bins = added.histograms[key];
    if (bins) mergeBuckets(into.histograms[key] ??= [], bins);
  }
}

export function mergeDim(into: DimMetrics, added: DimMetrics): void {
  into.samples = sum(into.samples, added.samples);
  into.bytes = sum(into.bytes, added.bytes);
  into.ms = sum(into.ms, added.ms);
  if (added.speed) mergeBuckets(into.speed ??= [], added.speed);
  if (added.sync_n !== undefined) into.sync_n = sum(into.sync_n ?? 0, added.sync_n);
  if (added.sync_fail !== undefined) into.sync_fail = sum(into.sync_fail ?? 0, added.sync_fail);
  if (added.sync) mergeBuckets(into.sync ??= [], added.sync);
}

function observe(bins: number[], bounds: number[], value: number): void {
  const at = bounds.findIndex((bound) => value <= bound);
  while (bins.length <= at) bins.push(0);
  bins[at]!++;
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown) => typeof value === "string" ? value : "";
const numeric = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,20}$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined;
};

type Attr = string | number | boolean | undefined;
function attrs(input: unknown): Map<string, Attr> {
  const result = new Map<string, Attr>();
  for (const item of array(input)) {
    const attr = object(item), value = object(attr?.value);
    if (!value || typeof attr?.key !== "string") continue;
    result.set(attr.key, typeof value.stringValue === "string" ? value.stringValue
      : typeof value.boolValue === "boolean" ? value.boolValue : numeric(value.intValue ?? value.doubleValue));
  }
  return result;
}

function duration(span: RecordValue): number | undefined {
  const ns = (value: unknown) => /^\d{1,20}$/.test(text(value)) ? BigInt(text(value))
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  const start = ns(span.startTimeUnixNano), end = ns(span.endTimeUnixNano);
  return start !== null && end !== null && start <= end ? Number(end - start) / 1e6 : undefined;
}

const PLATFORMS = new Map([
  ["browser", "web"], ["win32", "windows"], ["windows", "windows"], ["darwin", "macos"], ["macos", "macos"],
  ["ios", "ios"], ["android", "android"], ["linux", "linux"],
]);
const ERRORS = new Set(["native_crash", "watchdog_hang", "memory_runaway", "metric_hang", "ui_hang", "ui_fault", "core_failed", "core_pion_fallback"]);
const KINDS = new Set([
  "app.first_page", "app.first_page_ready", "app.fresh", "ui.chat_open", "ui.interaction", "ui.hang_summary", "bar.switch", "chat.send.e2e",
  "client.error", "mesh.connect", "mesh.route", "mesh.race", "mesh.speed",
  "station.connect", "station.reconnect", "station.back", "station.fresh", "station.first_round",
]);

/** The network label comes from the Worker's metadata. The sender's OTLP resource is untrusted. */
function networkOf(cf: unknown): string {
  const country = text(object(cf)?.country), org = text(object(cf)?.asOrganization).trim();
  return /^[A-Z]{2}$/.test(country) && org ? Array.from(`${country} · ${org}`).slice(0, 64).join("") : "unknown";
}

export function isErrorStatus(span: RecordValue): boolean {
  const code = object(span.status)?.code;
  return code === 2 || code === "2" || code === "STATUS_CODE_ERROR";
}

export function extractClientMetrics(
  resources: unknown[],
  cf: unknown,
  officialRelays?: ReadonlySet<string>,
): ClientMetricsDelta | null {
  const metrics = emptyMetrics();
  const dims = new Map<string, DimRow>();
  const count = (key: Counter, n = 1) => { metrics.counts[key] = sum(metrics.counts[key] ?? 0, n); };
  const histogram = (key: Histogram, n: number | undefined) => {
    if (n !== undefined) observe(metrics.histograms[key] ??= [], HISTOGRAMS[key], n);
  };
  const dimension = (kind: Dimension, dim: string, bumpSamples = true): DimRow => {
    const key = `${kind}:${dim}`;
    let row = dims.get(key);
    if (!row) {
      row = { kind, dim, ...emptyDim() };
      dims.set(key, row);
    }
    if (bumpSamples) row.samples++;
    return row;
  };
  const network = networkOf(cf);

  for (const resource of resources) {
    const item = object(resource);
    const res = attrs(object(item?.resource)?.attributes);
    const platform = PLATFORMS.get(text(res.get("os.type")).toLowerCase())
      ?? (res.get("service.name") === "stillfail-web" ? "web" : "unknown");
    const rawVersion = text(res.get("service.version"));
    const version = /^[0-9A-Za-z._-]{1,32}$/.test(rawVersion) ? rawVersion : "unknown";
    for (const scope of array(item?.scopeSpans)) {
      for (const value of array(object(scope)?.spans)) {
        const span = object(value);
        if (!span || typeof span.name !== "string" || !KINDS.has(span.name)) continue;
        const a = attrs(span.attributes);
        const get = (key: string) => a.get(`stillfail.${key}`);
        const n = (key: string) => numeric(get(key));
        switch (span.name) {
          case "app.first_page": {
            const ms = n("duration_ms") ?? duration(span);
            if (ms === undefined) continue;
            histogram("first_page", ms);
            if (get("expired") === true) {
              count("first_page_expired");
            } else if (ms <= MAX_CLOCK_JUMP_MS) {
              // Fast starts (< first_page_ms) emit only app.first_page(expired!=true); merge them with
              // app.first_page_ready for an unbiased full distribution of first-page data readiness.
              count("first_page_ready_count");
              histogram("first_page_ready", ms);
            }
            break;
          }
          case "app.first_page_ready": {
            const ms = n("duration_ms") ?? duration(span);
            if (ms === undefined || ms > MAX_CLOCK_JUMP_MS) continue;
            count("first_page_ready_count");
            count("first_page_ready_late");
            histogram("first_page_ready", ms);
            break;
          }
          case "ui.chat_open": {
            if (get("cancelled") === true) {
              count("chat_open_cancelled");
              break;
            }
            const freshAtOpen = get("fresh_at_open");
            if (freshAtOpen === true) count("chat_open_fresh");
            else if (freshAtOpen === false) count("chat_open_stale");
            const ms = n("duration_ms") ?? duration(span);
            if (ms === undefined) continue;
            histogram("chat_open", ms);
            break;
          }
          case "ui.interaction": {
            // (an interaction that waited for the core, till every wait it began was over: each one, so its spread is
            // the whole of theirs; one given up is counted, not timed)
            if (get("cancelled") === true) {
              count("interaction_cancelled");
              break;
            }
            if (get("cut") === true) count("interaction_cut");
            const ms = n("duration_ms") ?? duration(span);
            if (ms === undefined || ms > MAX_CLOCK_JUMP_MS) continue;
            histogram("interaction", ms);
            break;
          }
          case "app.fresh": {
            const outcome = text(get("fresh.outcome"));
            if (outcome !== "held" && outcome !== "fresh" && outcome !== "left" && outcome !== "timeout") continue;
            count("looks");
            if (get("fresh.frozen") === true) {
              count("looks_frozen");
              break;
            }
            const trigger = text(get("fresh.trigger"));
            const stale = n("fresh.stale_ms");
            const histKey: Histogram = trigger === "cold" ? "look_cold" : "look_warm";
            if (stale !== undefined && stale <= MAX_CLOCK_JUMP_MS && outcome !== "held") {
              if (stale >= 3_000) count("looks_over_3s");
              if (stale >= 10_000) count("looks_over_10s");
              if (stale >= 30_000) count("looks_over_30s");
            }
            if (outcome === "held") {
              count("looks_held");
            } else if (outcome === "fresh") {
              count("looks_fresh");
              const freshMs = n("fresh.fresh_ms") ?? stale;
              if (freshMs !== undefined && freshMs <= MAX_CLOCK_JUMP_MS) histogram(histKey, freshMs);
            } else if (outcome === "left") {
              if (stale !== undefined && stale < 3_000) count("looks_brief");
              else count("looks_left");
            } else {
              count("looks_timeout");
              histogram(histKey, Infinity);
            }
            break;
          }
          case "station.fresh": {
            if (get("fresh.frozen") === true) break;
            const end = text(get("fresh.end"));
            if (end !== "fresh" && end !== "left" && end !== "timeout" && end !== "off" && end !== "gone") continue;
            const tries = Math.floor(n("fresh.tries") ?? 0);
            const backoff = Math.round(n("fresh.backoff_ms") ?? 0);
            if (tries > 0) count("link_tries", Math.min(tries, 1000));
            if (backoff > 0 && backoff <= MAX_CLOCK_JUMP_MS) count("link_backoff_ms", backoff);
            if (get("fresh.seldom") === true) count("link_seldom");
            if (end === "fresh" && get("fresh.presumed_off") === true) count("link_presumed_off_recovered");
            const onlineMs = n("fresh.online_ms");
            const freshMs = n("fresh.fresh_ms");
            if (onlineMs !== undefined && onlineMs <= MAX_CLOCK_JUMP_MS) histogram("link_connect", onlineMs);
            if (end === "fresh" && freshMs !== undefined && onlineMs !== undefined && freshMs >= onlineMs && freshMs - onlineMs <= MAX_CLOCK_JUMP_MS) {
              histogram("link_catch", freshMs - onlineMs);
            }
            break;
          }
          case "ui.hang_summary":
            // (a window a finger moved in that the app sends whatever it holds, an even fifth of them: counted here only
            // where it crossed a bad window's threshold, as the cores' gates would have sent it unsampled)
            if (get("sampled") === true) {
              const bad =
                (n("stalls") ?? 0) > 0 ||
                (n("hangs") ?? 0) >= 3 ||
                (n("gpu_dropped") ?? 0) >= 3 ||
                (n("gpu_over_8") ?? 0) >= 5 ||
                (n("present_jank") ?? 0) >= 3 ||
                (n("true_gpu_over_8") ?? 0) >= 5 ||
                (n("late_vsync") ?? 0) >= 3 ||
                (n("moved_over_8") ?? 0) + (n("moved_laid_over_8") ?? 0) >= 5;
              if (!bad) continue;
            }
            count("hang_windows");
            for (const key of ["stalls", "hangs", "moved_over_8", "gpu_dropped"] as const) count(key, Math.floor(n(key) ?? 0));
            for (const key of MAXIMA) {
              const raw = n(key);
              if (raw === undefined) continue;
              const v = Math.round(raw);
              if (v > MAX_VALID_FRAME_MS) count("hang_clock_outliers");
              else metrics.counts[key] = Math.max(metrics.counts[key] ?? 0, v);
            }
            break;
          case "bar.switch": {
            const slow = (n("duration_ms") ?? 0) >= 250, failed = get("failed") === true, cut = get("cut") === true;
            if (!slow && !failed && !cut) continue;
            if (slow) count("bar_slow");
            if (failed) count("bar_failed");
            if (cut) count("bar_cut");
            break;
          }
          case "client.error": {
            const source = text(get("source"));
            // Pre-fix core-ts builds could emit a slow (>QUIET_MS) non-error RPC root span named "client.error"
            // with no stillfail.source attribute whenever the call stalled; skip those phantoms.
            if (!source && !isErrorStatus(span)) continue;
            count("client_errors");
            dimension("error_source", ERRORS.has(source) ? source : "other");
            break;
          }
          case "chat.send.e2e": {
            const outcome = get("outcome");
            if (outcome !== "live" && outcome !== "failed" && outcome !== "timeout" && outcome !== "superseded") continue;
            count(`send_${outcome}`);
            if (outcome === "live") histogram("chat_send", n("first_live_ms"));
            break;
          }
          case "mesh.connect": {
            count("connect_attempts");
            if (isErrorStatus(span)) count("connect_failures");
            else histogram("mesh_connect", duration(span));
            if (get("hedged") === true) count("hedged");
            if (get("rebound") === true) count("rebound");
            break;
          }
          case "mesh.route":
            count("route_samples");
            break;
          case "mesh.race": {
            const race = text(get("race"));
            if (race === "old" || race === "new" || race === "neither") count(`race_${race}`);
            if (get("main_timed_out") === true) count("race_main_timeout");
            break;
          }
          case "station.connect":
          case "station.reconnect": {
            count(span.name === "station.connect" ? "station_samples" : "station_reconnects");
            if (get("cancelled") === true) break;
            if (isErrorStatus(span)) {
              count("station_open_failures");
            } else {
              count("station_open_ok");
              const ms = duration(span);
              if (ms !== undefined && ms <= MAX_CLOCK_JUMP_MS) histogram("station_open", ms);
              if (get("resumed") === true) count("station_resumed");
              else if (get("resumed") === false) count("station_afresh");
            }
            break;
          }
          case "station.first_round": {
            // What a station's first round of sync cost (client/core-ts/src/station/first-round.ts); by kind it stays in the trace.
            // A round cut short is counted apart, its bytes in round_cut_bytes alone: the sums are of whole rounds.
            const bytes = n("round.bytes");
            if (bytes === undefined) continue;
            count("round_samples");
            if (get("cut") === true) {
              count("round_cut");
              count("round_cut_bytes", bytes);
              break;
            }
            if (get("resumed") === true) {
              count("round_resumed");
              count("round_resumed_bytes", bytes);
            }
            count("round_bytes", bytes);
            count("round_sent_bytes", n("round.sent_bytes") ?? 0);
            count("round_requests", n("round.requests") ?? 0);
            count("round_unchanged", n("round.unchanged") ?? 0);
            count("round_events_bytes", n("round.events_bytes") ?? 0);
            break;
          }
          case "station.back": {
            count("back_samples");
            const opened = n("back.opened_ms");
            const heard = n("back.heard_ms");
            const end = text(get("back.end"));
            // Only reopened streams carry reconnect latency; survived streams' heard_ms reflects the 25s
            // keepalive phase rather than user wait, so survived streams count in back_survived alone.
            // Guard against wall-clock jumps in older TS clients (BACK_WATCH_MS is 30s).
            const validOpened = opened !== undefined && opened <= MAX_BACK_MS ? opened : undefined;
            if (validOpened !== undefined) histogram("back_contact", validOpened);
            const unreached = end === "quiet" && opened === undefined && heard === undefined;
            if (end === "again") count("back_again");
            else if (opened !== undefined) count(get("back.resumed") === true ? "back_reopened_resumed" : "back_reopened_afresh");
            else if (heard !== undefined) count("back_survived");
            else if (unreached) count("back_unreached_30s");
            for (const row of [dimension("network", network, false), dimension("platform", platform, false), dimension("version", version, false)]) {
              row.sync_n = sum(row.sync_n ?? 0, 1);
              if (unreached) row.sync_fail = sum(row.sync_fail ?? 0, 1);
              if (validOpened !== undefined) observe(row.sync ??= [], SYNC_LATENCY, validOpened);
            }
            break;
          }
          case "mesh.speed": {
            const bytes = n("bytes"), ms = n("ms");
            const bps = n("bps") ?? (bytes !== undefined && ms && ms > 0 ? bytes / ms * 1000 : undefined);
            if (bps === undefined || !Number.isFinite(bps)) continue;
            const via = text(get("via"));
            let way = /^[a-z0-9.-]{1,64}$/.test(via) ? via : "unknown";
            if (officialRelays && officialRelays.size > 0 && way !== "direct" && way !== "hub" && way !== "unknown" && !officialRelays.has(way)) {
              way = "custom";
            }
            histogram("mesh_speed", bps);
            if (way !== "unknown") {
              const route = way === "direct" ? "direct" : "relay";
              count(`${route}_samples`);
              count(`${route}_bytes`, Math.round(bytes ?? 0));
              count(`${route}_ms`, Math.round(ms ?? 0));
            }
            for (const row of [dimension("via", way), dimension("network", network)]) {
              observe(row.speed ??= [], SPEED, bps);
              row.bytes = sum(row.bytes, Math.round(bytes ?? 0));
              row.ms = sum(row.ms, Math.round(ms ?? 0));
            }
            break;
          }
        }
        dimension("platform", platform);
        dimension("version", version);
      }
    }
  }
  return dims.size > 0 ? { metrics, dims: [...dims.values()] } : null;
}
