import assert from "node:assert/strict";
import test from "node:test";
import { extractClientMetrics, mergeMetrics, emptyMetrics, type ClientMetricsDelta } from "../src/client-metrics.ts";
import { CLIENT_KEEP, CLIENT_SLOT, clientMetricsView, slotOf, type ClientMetricsView } from "../src/client-metrics-view.ts";
import { HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { hubSlot } from "../src/hub-load-view.ts";
import { harness } from "./harness.ts";

const attrs = (values: Record<string, string | number | boolean>) => Object.entries(values).map(([key, v]) => ({
  key, value: typeof v === "boolean" ? { boolValue: v } : typeof v === "number" ? { intValue: String(v) } : { stringValue: v },
}));
const span = (name: string, fields: Record<string, string | number | boolean> = {}, code?: number, ms = 80) => ({
  name, traceId: "example-trace", spanId: "example-span",
  startTimeUnixNano: "1796000000000000001", endTimeUnixNano: String(1796000000000000001n + BigInt(ms) * 1_000_000n),
  attributes: attrs(Object.fromEntries(Object.entries(fields).map(([k, v]) => [`stillfail.${k}`, v]))),
  status: { code },
});
const resources = (spans: ReturnType<typeof span>[], fields: Record<string, string> = {}) => [{
  resource: { attributes: attrs({ "service.name": "stillfail-web", "service.version": "1.2.3", ...fields }) },
  scopeSpans: [{ spans }],
}];

test("extraction counts reported events and takes latency only from successful samples", () => {
  const delta = extractClientMetrics(resources([
    span("app.first_page", { duration_ms: 55 }),
    span("app.first_page", { duration_ms: 1000, expired: true }),
    span("app.first_page_ready", { duration_ms: 800 }),
    span("app.first_page_ready", { duration_ms: 150_000 }),
    span("app.first_page_ready", { duration_ms: 4_000_000 }),
    span("ui.chat_open", {}, 1, 140),
    span("ui.chat_open", { cancelled: true }, 1, 20),
    span("ui.hang_summary", { stalls: 2, hangs: 7, moved_over_8: 4, gpu_dropped: 3, max_ms: 58, gpu_max_ms: 90, frames: 200 }),
    span("ui.hang_summary", { stalls: 1, hangs: 4, max_ms: 127_946_610, gpu_max_ms: 541_485_289 }),
    span("bar.switch", { duration_ms: 249 }),
    span("bar.switch", { duration_ms: 250 }),
    span("bar.switch", { duration_ms: 4, failed: true }),
    span("bar.switch", { duration_ms: 4, cut: true }),
    span("chat.send.e2e", { outcome: "live", first_live_ms: 370 }),
    span("chat.send.e2e", { outcome: "failed", first_live_ms: 2000 }),
    span("chat.send.e2e", { outcome: "timeout", first_live_ms: 4000 }),
    span("chat.send.e2e", { outcome: "superseded" }),
    span("mesh.connect", { hedged: true }, 1, 90),
    span("mesh.connect", { rebound: true }, 2, 800),
    span("mesh.route"),
    span("mesh.race", { race: "old" }),
    span("mesh.race", { race: "neither", main_timed_out: true }),
    span("station.connect", { resumed: false }, 1, 180),
    span("station.reconnect", { resumed: true }, 1, 90),
    span("station.reconnect", {}, 2, 500),
    span("station.reconnect", { cancelled: true }, 2, 120),
    span("station.back", { "back.heard_ms": 18_000, "back.end": "quiet", station: "example-station" }, 1, 0),
    span("station.back", { "back.opened_ms": 420, "back.resumed": true, "back.end": "event" }, 1, 0),
    span("station.back", { "back.end": "quiet" }, 1, 0),
    span("station.back", { "back.end": "again" }, 1, 0),
  ]), { country: "CN", asOrganization: "Example Mobile" })!;
  assert.deepEqual(delta.metrics.counts, {
    hang_windows: 2, stalls: 3, hangs: 11, moved_over_8: 4, gpu_dropped: 3, max_ms: 58, gpu_max_ms: 90, hang_clock_outliers: 2,
    chat_open_cancelled: 1, first_page_expired: 1, first_page_ready_count: 3, first_page_ready_late: 2,
    bar_slow: 1, bar_failed: 1, bar_cut: 1, send_live: 1, send_failed: 1, send_timeout: 1, send_superseded: 1,
    connect_attempts: 2, connect_failures: 1, hedged: 1, rebound: 1, route_samples: 1,
    race_old: 1, race_neither: 1, race_main_timeout: 1,
    station_samples: 1, station_reconnects: 3, station_open_ok: 2, station_open_failures: 1, station_resumed: 1, station_afresh: 1,
    back_samples: 4, back_survived: 1, back_reopened_resumed: 1, back_unreached_30s: 1, back_again: 1,
  });
  assert.deepEqual(delta.metrics.histograms, {
    first_page: [0, 0, 0, 1, 0, 0, 0, 0, 1],
    first_page_ready: [0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    chat_open: [0, 0, 0, 0, 1],
    chat_send: [0, 0, 0, 0, 0, 0, 1],
    mesh_connect: [0, 0, 0, 1],
    station_open: [0, 0, 1, 1],
    back_contact: [0, 0, 0, 0, 0, 1],
  });
  assert.equal(JSON.stringify(delta).includes("example-station"), false);
  const netRow = delta.dims.find((d) => d.kind === "network" && d.dim === "CN · Example Mobile");
  assert.equal(netRow?.sync_n, 4);
  assert.equal(netRow?.sync_fail, 1);
  assert.equal(extractClientMetrics(resources([span("bar.switch", { duration_ms: 40 })]), null), null);
});

test("a sampled hang window a finger moved in is counted only where it crossed a threshold", () => {
  const quiet = { sampled: true, moved_frames: 120, moved_over_8: 1, hangs: 2, max_ms: 12, gpu_max_ms: 9 };
  assert.equal(extractClientMetrics(resources([span("ui.hang_summary", quiet)]), null), null, "a quiet sampled window counts nothing");
  const delta = extractClientMetrics(resources([
    span("ui.hang_summary", quiet),
    span("ui.hang_summary", { sampled: true, moved_frames: 120, moved_over_8: 3, moved_laid_over_8: 2, max_ms: 40 }),
    span("ui.hang_summary", { sampled: true, stalls: 1, hangs: 1, moved_frames: 60, max_ms: 30 }),
    span("ui.hang_summary", { hangs: 3, max_ms: 20 }),
  ]), null)!;
  assert.deepEqual(delta.metrics.counts, { hang_windows: 3, stalls: 1, hangs: 4, moved_over_8: 3, gpu_dropped: 0, max_ms: 40 });
});

test("cancelled station opens count only as attempts, regardless of status", () => {
  const delta = extractClientMetrics(resources([
    span("station.connect", { cancelled: true }, 1),
    span("station.reconnect", { cancelled: true, resumed: true }),
    span("station.reconnect", { cancelled: true, resumed: false }, 2),
    span("station.connect", { resumed: false }, 1, 180),
    span("station.reconnect", { resumed: true }, 1, 90),
    span("station.reconnect", {}, 1, 90),
    span("station.reconnect", { cancelled: false }, 2),
  ]), null)!;
  assert.deepEqual(delta.metrics.counts, {
    station_samples: 2, station_reconnects: 5, station_open_ok: 3, station_open_failures: 1,
    station_resumed: 1, station_afresh: 1,
  });
  assert.deepEqual(delta.metrics.histograms, { station_open: [0, 0, 2, 1] });
});

test("an interaction that waited is timed whole, one cut by its most counted as such, one given up counted alone", () => {
  const delta = extractClientMetrics(resources([
    span("ui.interaction", { duration_ms: 90, page: "Setting Usage", via: "stack" }),
    span("ui.interaction", { duration_ms: 1000, page: "Place stations", via: "press+stack", cut: true, untold: "usage" }),
    span("ui.interaction", { duration_ms: 300, cancelled: true }),
    span("ui.interaction", { duration_ms: 4_000_000 }),
  ]), null)!;
  assert.deepEqual(delta.metrics.counts, { interaction_cut: 1, interaction_cancelled: 1 });
  assert.deepEqual(delta.metrics.histograms, { interaction: [0, 0, 0, 1, 0, 0, 0, 0, 1] });
});

test("a station's first round is summed: whole rounds, those resumed, their answers, unchanged ones and bytes both ways; cut ones apart", () => {
  const delta = extractClientMetrics(resources([
    span("station.first_round", { resumed: false, "round.requests": 9, "round.bytes": 48_000, "round.sent_bytes": 400, "round.unchanged": 0, "round.events_bytes": 1200, "round.overview.bytes": 900 }),
    span("station.first_round", { resumed: true, "round.requests": 4, "round.bytes": 300, "round.sent_bytes": 2048, "round.unchanged": 3, "round.events_bytes": 5000 }),
    // Cut short: counted apart, none of it in the whole rounds' sums.
    span("station.first_round", { resumed: true, cut: true, "round.requests": 1, "round.bytes": 700, "round.sent_bytes": 90, "round.unchanged": 1, "round.events_bytes": 30 }),
    // Not a round's: no bytes said.
    span("station.first_round", { resumed: true }),
  ]), null)!;
  assert.deepEqual(delta.metrics.counts, {
    round_samples: 3, round_cut: 1, round_cut_bytes: 700, round_resumed: 1, round_requests: 13, round_unchanged: 3,
    round_bytes: 48_300, round_sent_bytes: 2448, round_resumed_bytes: 300, round_events_bytes: 6200,
  });
});

test("the console view sums first-round counts across slots and leaves them out where only older rows are", () => {
  const now = 1_796_000_000;
  const slot = slotOf(now, CLIENT_SLOT);
  const round = (bytes: number, resumed: boolean) => extractClientMetrics(resources([
    span("station.first_round", { resumed, "round.requests": 4, "round.bytes": bytes, "round.sent_bytes": 100, "round.unchanged": 1, "round.events_bytes": 50 }),
  ]), null)!.metrics;
  // A row written before first rounds were counted carries none of their keys.
  const older = { counts: { hangs: 2 }, histograms: {} };
  const view = clientMetricsView(now, [
    { slot: slot - CLIENT_SLOT, metrics: older },
    { slot: slot - CLIENT_SLOT, metrics: round(40_000, false) },
    { slot, metrics: round(2_000, true) },
  ], []);
  const { round_samples, round_resumed, round_bytes, round_resumed_bytes, round_sent_bytes, round_requests, round_unchanged, round_events_bytes } = view.week.counts;
  assert.deepEqual(
    { round_samples, round_resumed, round_bytes, round_resumed_bytes, round_sent_bytes, round_requests, round_unchanged, round_events_bytes },
    { round_samples: 2, round_resumed: 1, round_bytes: 42_000, round_resumed_bytes: 2_000, round_sent_bytes: 200, round_requests: 8, round_unchanged: 2, round_events_bytes: 100 },
  );
  assert.equal(view.week.counts.hangs, 2);
  const old = clientMetricsView(now, [{ slot, metrics: older }], []);
  assert.equal(Object.keys(old.week.counts).some((key) => key.startsWith("round_")), false);
});

test("extraction allowlists dimensions, takes only the Worker's carrier, and drops identifiers and text", () => {
  const fields = { "os.type": "win32", "service.version": "lin@example.com", "stillfail.net.country": "ZZ", "stillfail.net.org": "Fake ISP" };
  const data = resources([
    span("mesh.speed", { via: "direct", bytes: 300_000, ms: 100, account: "example-account", session: "example-session" }),
    span("mesh.speed", { via: "relay-a.example.com", bytes: 10_000, ms: 25, bps: 400_000, station: "example-station" }),
    span("mesh.speed", { via: "lin@example.com", bps: 70_000 }),
    span("client.error", { source: "native_crash", message: "example-message" }),
    span("client.error", { source: "core_pion_fallback", message: "{\"reason\":\"crash\",\"build\":\"0.1.14400\"}" }),
    span("client.error", { source: "example-secret" }),
  ], fields);
  const delta = extractClientMetrics(data, { country: "CN", asOrganization: "Example Mobile", city: "Example City", region: "Example Region" })!;
  assert.equal(delta.metrics.counts.direct_samples, 1);
  assert.equal(delta.metrics.counts.direct_bytes, 300_000);
  assert.equal(delta.metrics.counts.relay_samples, 1);
  assert.equal(delta.metrics.counts.relay_ms, 25);
  const rows = Object.fromEntries(delta.dims.map(({ kind, dim, samples }) => [`${kind}:${dim}`, samples]));
  assert.deepEqual(rows, {
    "via:direct": 1, "via:relay-a.example.com": 1, "via:unknown": 1,
    "network:CN · Example Mobile": 3, "platform:windows": 6, "version:unknown": 6,
    "error_source:native_crash": 1, "error_source:core_pion_fallback": 1, "error_source:other": 1,
  });
  assert.match(JSON.stringify(extractClientMetrics(data, undefined)), /"dim":"unknown"/);
  assert.deepEqual(extractClientMetrics(data, undefined)!.dims.filter((row) => row.kind === "network").map((row) => row.dim), ["unknown"]);
  for (const text of ["lin@example.com", "example-account", "example-session", "example-station", "example-trace", "example-span",
    "example-message", "example-secret", "Fake ISP", "Example City", "Example Region"]) {
    assert.equal(JSON.stringify(delta).includes(text), false, text);
  }
});

test("client.error ignores phantom non-error spans without stillfail.source while keeping real errors", () => {
  const phantomOnly = extractClientMetrics(resources([
    span("client.error", {}, 1, 250),
    span("client.error", {}, 0, 160),
    span("client.error", {}, undefined, 120),
    span("client.error", { cancelled: true }, 1, 200),
  ]), null);
  assert.equal(phantomOnly, null, "phantom slow-RPC client.error spans must not count as errors or bump platform/version");

  const mixed = extractClientMetrics(resources([
    span("client.error", {}, 1, 250),
    span("client.error", { cancelled: true }, 1, 200),
    span("client.error", { source: "ui_hang", message: "page=Chat stall_ms=2400" }, 2, 1),
    span("client.error", { source: "custom_src" }, 1, 1),
    span("client.error", {}, 2, 1),
  ]), null)!;
  assert.equal(mixed.metrics.counts.client_errors, 3);
  const rows = Object.fromEntries(mixed.dims.map(({ kind, dim, samples }) => [`${kind}:${dim}`, samples]));
  assert.deepEqual(rows, {
    "error_source:ui_hang": 1,
    "error_source:other": 2,
    "platform:web": 3,
    "version:1.2.3": 3,
  });
});

type Harness = Awaited<ReturnType<typeof harness>>;
type LoadObject = {
  recordClientMetrics(delta: ClientMetricsDelta): Promise<void>;
  clientMetricsView(): Promise<ClientMetricsView>;
  clientMetricsRows(): Promise<{ slots: unknown[]; dims: unknown[] }>;
  relayLoadDue(): Promise<{ kind: string; due: number }[]>;
  recordHubLoad(load: HubLoad): Promise<void>;
  hubAlarmAt(): Promise<number | null>;
  runHubAlarm(): Promise<void>;
};
const object = async (h: Harness): Promise<LoadObject> => h.object("RELAY_LOAD", "primary");
async function later(h: Harness, seconds: number): Promise<number> {
  const response = await h.fetch("/__test/later", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { now: number }).now;
}

test("SQLite merges histograms, caps dimensions on read, and prunes idle data after eight days", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const now = h.now();
  const first = extractClientMetrics(resources([
    ...Array.from({ length: 15 }, (_, i) => span("mesh.speed", { via: `relay-${i}.example.com`, bps: 250_000 })),
    ...Array.from({ length: 19 }, () => span("app.first_page", { duration_ms: 32 })),
    span("ui.hang_summary", { max_ms: 420, hangs: 8 }),
  ]), null)!;
  await db.recordClientMetrics(first);
  assert.equal((await db.clientMetricsRows()).slots.length, 1);
  assert.equal((await db.clientMetricsView()).day.dims.via?.length, 13);
  const second = extractClientMetrics(resources([
    ...Array.from({ length: 6 }, () => span("mesh.speed", { via: "relay-14.example.com", bps: 5_000_000 })),
    span("app.first_page", { duration_ms: 22_000 }),
    span("ui.hang_summary", { max_ms: 120, hangs: 4 }),
  ]), null)!;
  const next = await later(h, CLIENT_SLOT);
  await db.recordClientMetrics(second);
  const view = await db.clientMetricsView();
  assert.equal(view.day.step, 600);
  assert.equal(view.week.step, 3600);
  assert.equal(view.day.series.first_page?.length, 144);
  assert.equal(view.week.series.first_page?.length, 168);
  assert.deepEqual(view.week.histograms.first_page, { samples: 20, p50: 25, p95: 33, p99: 20_001 });
  assert.equal(view.week.counts.max_ms, 420);
  assert.equal(view.week.counts.hangs, 12);
  assert.equal(view.day.series.first_page?.at(-1), 20_001);
  assert.deepEqual(view.week.histograms.mesh_speed, { samples: 21, p50: 205_000, p95: 4_475_000, p99: 4_895_000 });
  assert.equal(view.day.series.mesh_speed?.at(-1), 3_500_000);
  assert.equal(view.week.series.mesh_speed?.at(-1), 205_000);
  assert.deepEqual(view.week.dims.via?.[0], { name: "relay-14.example.com", samples: 7, bytes: 0, ms: 0, p50: 3_250_000 });
  assert.equal(view.week.dims.via?.at(-1)?.samples, 3);
  await later(h, now + CLIENT_KEEP + CLIENT_SLOT - next);
  await db.runHubAlarm();
  const pruned = await db.clientMetricsRows();
  assert.equal(pruned.slots.length, 0);
  assert.equal(pruned.dims.length, 0);
  assert.equal((await db.clientMetricsView()).week.empty, true);
});

test("the shared alarm sends client and Hub updates only at their own deadlines", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const login = await h.login("alice");
  const wsResponse = await h.fetchAdmin("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${login.access_token}` },
  });
  assert.equal(wsResponse.status, 101);
  const ws = wsResponse.webSocket!;
  ws.accept();
  const notifications: string[][] = [];
  ws.addEventListener("message", ({ data }) => {
    if (data === "pong") return;
    const event = JSON.parse(String(data));
    if (event.type === "admin") notifications.push(event.lists);
  });
  const db = await object(h);
  const start = await later(h, slotOf(h.now(), CLIENT_SLOT) + 601 - h.now());
  const hub = {
    ...Object.fromEntries(HUB_METRICS.map((key) => [key, 0])),
    hub_id: "hub-test", time: start, nats_connected: true,
  } as HubLoad;
  const delta = extractClientMetrics(resources([span("app.first_page")]), null)!;
  await db.recordHubLoad(hub);
  const hubDue = hubSlot(start) + 60;
  const written = await later(h, hubDue - start + 1);
  await db.recordClientMetrics(delta);
  await db.recordClientMetrics(delta);
  const clientDue = hubDue + 60;
  assert.deepEqual(await db.relayLoadDue(), [{ kind: "hub/load", due: hubDue }, { kind: "client-metrics", due: clientDue }]);
  assert.equal(await db.hubAlarmAt(), hubDue * 1000);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"]]);
  assert.equal(await db.hubAlarmAt(), clientDue * 1000);

  await later(h, clientDue - written);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"], ["client-metrics"]]);
  const stale = start + 301;
  assert.equal(await db.hubAlarmAt(), stale * 1000);

  await later(h, stale - clientDue);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"], ["client-metrics"], ["hub/load"]]);
});

test("private custom relays collapse to custom, wall-clock back jumps are dropped, and poisoned historical maxima are masked on read", () => {
  const official = new Set(["relay-official.still.fail"]);
  const delta = extractClientMetrics(resources([
    span("mesh.speed", { via: "relay-official.still.fail", bps: 1_000_000 }),
    span("mesh.speed", { via: "private.internal.corp", bps: 1_000_000 }),
    span("mesh.speed", { via: "direct", bps: 2_000_000 }),
    span("station.back", { "back.opened_ms": 99_999, "back.end": "event" }, 1, 0),
  ]), null, official)!;
  assert.equal(JSON.stringify(delta).includes("private.internal.corp"), false);
  const viaDims = Object.fromEntries(delta.dims.filter((d) => d.kind === "via").map((d) => [d.dim, d.samples]));
  assert.deepEqual(viaDims, { "relay-official.still.fail": 1, custom: 1, direct: 1 });
  assert.equal(delta.metrics.histograms.back_contact, undefined);

  const merged = emptyMetrics();
  mergeMetrics(merged, { counts: { max_ms: 127_946_610, gpu_max_ms: 541_485_289 }, histograms: {} });
  mergeMetrics(merged, { counts: { max_ms: 240, gpu_max_ms: 42 }, histograms: {} });
  assert.equal(merged.counts.max_ms, 240);
  assert.equal(merged.counts.gpu_max_ms, 42);

  // Sparse rolling smoothing widens when >= 6 active slots each have < 10 samples.
  const now = 1_796_000_000;
  const base = slotOf(now, CLIENT_SLOT);
  const sparse = Array.from({ length: 8 }, (_, i) => ({
    slot: base - (7 - i) * CLIENT_SLOT,
    metrics: { counts: {}, histograms: { back_contact: i === 7 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] : [0, 0, 1] } },
  }));
  const smoothed = clientMetricsView(now, sparse, []);
  // Without smoothing, the last slot alone would report 29,500 ms; with trailing rolling window (width=18, 8 samples),
  // the single outlier is smoothed with the 7 fast slots to 26,000 ms.
  assert.equal(smoothed.day.series.back_contact?.at(-1), 26_000);
});

test("app.fresh, station.fresh, and chat_open fresh_at_open aggregate without leaking station IDs", () => {
  const delta = extractClientMetrics(resources([
    span("ui.chat_open", { duration_ms: 20, fresh_at_open: true }),
    span("ui.chat_open", { duration_ms: 25, fresh_at_open: false }),
    span("app.fresh", { "fresh.trigger": "cold", "fresh.outcome": "fresh", "fresh.online_ms": 2600, "fresh.fresh_ms": 3800, "fresh.stale_ms": 3800 }, 1, 0),
    span("app.fresh", { "fresh.trigger": "foreground", "fresh.outcome": "held", "fresh.verified_ms": 180, "fresh.stale_ms": 180 }, 1, 0),
    span("app.fresh", { "fresh.trigger": "foreground", "fresh.outcome": "left", "fresh.stage": "catch", "fresh.stale_ms": 12_000 }, 1, 0),
    span("app.fresh", { "fresh.trigger": "foreground", "fresh.outcome": "left", "fresh.stage": "connect", "fresh.stale_ms": 1_500 }, 1, 0),
    span("app.fresh", { "fresh.trigger": "foreground", "fresh.outcome": "timeout", "fresh.stage": "connect", "fresh.stale_ms": 120_000 }, 1, 0),
    span("app.fresh", { "fresh.trigger": "cold", "fresh.outcome": "fresh", "fresh.fresh_ms": 2000, "fresh.stale_ms": 2000, "fresh.frozen": true }, 1, 0),
    span("station.fresh", {
      station: "secret-station-id", "fresh.trigger": "cold", "fresh.end": "fresh",
      "fresh.online_ms": 2600, "fresh.fresh_ms": 3800, "fresh.stale_ms": 3800,
      "fresh.tries": 3, "fresh.backoff_ms": 6000, "fresh.seldom": true, "fresh.presumed_off": true,
    }, 1, 0),
  ]), null)!;
  assert.equal(JSON.stringify(delta).includes("secret-station-id"), false);
  assert.equal(delta.metrics.counts.chat_open_fresh, 1);
  assert.equal(delta.metrics.counts.chat_open_stale, 1);
  assert.equal(delta.metrics.counts.looks, 6);
  assert.equal(delta.metrics.counts.looks_fresh, 1);
  assert.equal(delta.metrics.counts.looks_held, 1);
  assert.equal(delta.metrics.counts.looks_left, 1);
  assert.equal(delta.metrics.counts.looks_brief, 1);
  assert.equal(delta.metrics.counts.looks_timeout, 1);
  assert.equal(delta.metrics.counts.looks_frozen, 1);
  assert.equal(delta.metrics.counts.looks_over_3s, 3);
  assert.equal(delta.metrics.counts.looks_over_10s, 2);
  assert.equal(delta.metrics.counts.looks_over_30s, 1);
  assert.equal(delta.metrics.counts.link_tries, 3);
  assert.equal(delta.metrics.counts.link_backoff_ms, 6000);
  assert.equal(delta.metrics.counts.link_seldom, 1);
  assert.equal(delta.metrics.counts.link_presumed_off_recovered, 1);
  assert.equal(delta.metrics.histograms.look_warm?.at(-1), 1);
  assert.ok((delta.metrics.histograms.look_cold?.reduce((a, b) => a + b, 0) ?? 0) === 1);
  assert.ok((delta.metrics.histograms.link_connect?.reduce((a, b) => a + b, 0) ?? 0) === 1);
  assert.ok((delta.metrics.histograms.link_catch?.reduce((a, b) => a + b, 0) ?? 0) === 1);
});
