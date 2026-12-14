// Deterministic tests for D54 + D55 telemetry:
// - `client.error` new native/hang sources, 60s dedup, sanitization, and `client.reports` opt-out
// - `client.metric` strict allowlist, 20%/slow/cut/failed `bar.switch` sampling, `ui.hang_summary` thresholds,
//   `app.first_page` each told
// - `chat.send.e2e` root span: ack -> live, POST failure, superseded by next send, 30s timeout, reporting opt-out
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { TRACES } from "../src/route.ts";
import { SEND_TRACE_TIMEOUT_MS, SendTrace, type SendFailure } from "../src/station/send-trace.ts";
import { EXPORT_MS, Kind, QUIET_MS, Tracer } from "../src/trace.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { parseJson } from "../src/util.ts";
import { call } from "./helpers.ts";
import { base, started, stationLater, status, threadView, type Answers } from "./station-fixture.ts";

type Attr = { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } };
type Exported = { name: string; status: { code: number }; attributes: Attr[] };

function attrsOf(span: Exported): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const a of span.attributes) {
    if (a.value.stringValue !== undefined) out[a.key] = a.value.stringValue;
    else if (a.value.boolValue !== undefined) out[a.key] = a.value.boolValue;
    else if (a.value.intValue !== undefined) out[a.key] = Number(a.value.intValue);
    else if (a.value.doubleValue !== undefined) out[a.key] = a.value.doubleValue;
  }
  return out;
}

/// A send's span: failed once with `why` as its `error.type`; any other end says none.
function assertWhy(span: Exported, why: SendFailure | null): void {
  const said = JSON.stringify(span);
  const types = span.attributes.filter((a) => a.key === "error.type");
  if (why === null) {
    assert.equal(types.length, 0, said);
    assert.notEqual(span.status.code, 2, said);
    assert.notEqual(attrsOf(span)["stillfail.outcome"], "failed", said);
    return;
  }
  assert.equal(types.length, 1, said);
  assert.equal(types[0]!.value.stringValue, why, said);
  assert.equal(span.status.code, 2, said);
  assert.equal(attrsOf(span)["stillfail.outcome"], "failed", said);
}

function exportedSpans(bodies: unknown[]): Exported[] {
  return bodies.flatMap((b) =>
    (b as { resourceSpans: { scopeSpans: { spans: Exported[] }[] }[] }).resourceSpans.flatMap((r) =>
      r.scopeSpans.flatMap((x) => x.spans),
    ),
  );
}

test("client.error records new native/hang sources with 60s dedup, sanitization, and respects client.reports", async () => {
  const host = new FakeHost();
  const core = await Core.create(host, { clock: host.time.clock, sample: 1, reports: true });
  const bodies: unknown[] = [];
  core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = core.connect();
  try {
    core.receive(ui, { kind: "call", id: 1, call: "client.error", params: { source: "ui_hang", message: "page=Chat stall_ms=2400 passes=2 cause=frame\nsecret" } });
    core.receive(ui, { kind: "call", id: 2, call: "client.error", params: { source: "ui_hang", message: "page=Chat stall_ms=2400 passes=2 cause=frame\nsecret" } });
    core.receive(ui, { kind: "call", id: 3, call: "client.error", params: { source: "native_crash", message: "detected_on_launch" } });
    core.receive(ui, { kind: "call", id: 4, call: "client.error", params: { source: "watchdog_hang", message: "detected_on_launch" } });
    core.receive(ui, { kind: "call", id: 5, call: "client.error", params: { source: "memory_runaway", message: "detected_on_launch" } });
    core.receive(ui, { kind: "call", id: 6, call: "client.error", params: { source: "metric_hang", message: "detected_on_launch" } });
    await host.time.pass(EXPORT_MS + 50, 50);

    let errs = exportedSpans(bodies).filter((s) => s.name === "client.error");
    assert.equal(errs.length, 5, "duplicate ui_hang within 60s is deduplicated");
    assert.equal(attrsOf(errs[0]!)["stillfail.source"], "ui_hang");
    assert.equal(attrsOf(errs[0]!)["stillfail.message"], "page=Chat stall_ms=2400 passes=2 cause=frame secret");
    assert.deepEqual(
      errs.map((s) => attrsOf(s)["stillfail.source"]),
      ["ui_hang", "native_crash", "watchdog_hang", "memory_runaway", "metric_hang"],
    );

    // Turning reporting off suppresses further client.error spans.
    core.receive(ui, { kind: "call", id: 7, call: "client.reports", params: { on: false } });
    await host.time.pass(65_000, 1_000);
    core.receive(ui, { kind: "call", id: 8, call: "client.error", params: { source: "native_crash", message: "detected_on_launch" } });
    await host.time.pass(EXPORT_MS + 50, 50);
    errs = exportedSpans(bodies).filter((s) => s.name === "client.error");
    assert.equal(errs.length, 5, "no span emitted when reporting is off");
  } finally {
    await core.close();
  }
});

test("slow client.* calls never emit RPC root spans colliding with telemetry spans", async () => {
  const host = new FakeHost();
  const core = await Core.create(host, { clock: host.time.clock, sample: 1, reports: true });
  const bodies: unknown[] = [];
  core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = core.connect();
  try {
    // Simulate a stalled event loop where every monotonicMs() read advances past QUIET_MS.
    let monoDrift = 0;
    const baseMono = host.monotonicMs.bind(host);
    host.monotonicMs = () => {
      monoDrift += QUIET_MS + 50;
      return baseMono() + monoDrift;
    };

    // Real client.* telemetry & lifecycle calls (including a deduped client.error and a below-threshold metric).
    core.receive(ui, { kind: "call", id: 1, call: "client.error", params: { source: "ui_hang", message: "page=Chat stall_ms=2500" } });
    core.receive(ui, { kind: "call", id: 2, call: "client.error", params: { source: "ui_hang", message: "page=Chat stall_ms=2500" } });
    core.receive(ui, { kind: "call", id: 3, call: "client.wake", params: { away: 12_000 } });
    core.receive(ui, { kind: "call", id: 4, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 10_000, attrs: { shown_s: 10, hangs: 1, stalls: 0, max_ms: 30 } } });
    core.receive(ui, { kind: "call", id: 5, call: "client.focus", params: { visible: true, focused: true } });
    assert.throws(() => parseCall("client.shown", {}));
    core.receive(ui, { kind: "call", id: 6, call: "client.shown", params: { page: "chats" } });
    core.receive(ui, { kind: "call", id: 7, call: "client.network", params: { cellular: false } });
    core.receive(ui, { kind: "call", id: 8, call: "client.device", params: { app: "desktop", build: "0.1.13845" } });
    core.receive(ui, { kind: "call", id: 9, call: "client.reports", params: { on: true } });
    // Control: a non-client.* slow call still emits its RPC root span (proving the stall exceeds QUIET_MS).
    core.receive(ui, { kind: "call", id: 10, call: "changelog.seen", params: {} });

    await host.time.pass(EXPORT_MS + 50, 50);

    const replies = host.takeEmitted();
    for (let id = 1; id <= 10; id++) {
      const reply = replies.find(([, m]) => (m as { id?: number }).id === id)?.[1];
      assert.ok(reply && "ok" in reply, `call id=${id} must succeed (got ${JSON.stringify(reply)})`);
      if (id === 6) assert.deepEqual(reply.ok, {});
    }

    const all = exportedSpans(bodies);
    assert.equal(all.filter((s) => s.name === "changelog.seen").length, 1, "control slow non-client.* call still emits its RPC root span");

    const errs = all.filter((s) => s.name === "client.error");
    assert.equal(errs.length, 1, "only the single real telemetry client.error span is emitted (no slow-RPC phantom spans)");
    assert.equal(errs[0]!.status.code, 2);
    assert.equal(attrsOf(errs[0]!)["stillfail.source"], "ui_hang");

    const wakes = all.filter((s) => s.name === "client.wake");
    assert.equal(wakes.length, 1, "only the real telemetry client.wake span is emitted (no slow-RPC phantom span)");
    assert.equal(attrsOf(wakes[0]!)["stillfail.away_ms"], 12_000);

    for (const forbidden of ["client.metric", "client.focus", "client.shown", "client.network", "client.device", "client.reports"]) {
      assert.equal(all.filter((s) => s.name === forbidden).length, 0, `${forbidden} must never emit an RPC root span`);
    }

    // Turning reporting off while stalled also emits zero spans.
    core.receive(ui, { kind: "call", id: 11, call: "client.reports", params: { on: false } });
    core.receive(ui, { kind: "call", id: 12, call: "client.error", params: { source: "native_crash", message: "after_opt_out" } });
    await host.time.pass(EXPORT_MS + 50, 50);
    const optOutReplies = host.takeEmitted();
    for (const id of [11, 12]) {
      const reply = optOutReplies.find(([, m]) => (m as { id?: number }).id === id)?.[1];
      assert.ok(reply && "ok" in reply, `call id=${id} must succeed (got ${JSON.stringify(reply)})`);
    }
    assert.equal(exportedSpans(bodies).filter((s) => s.name === "client.error").length, 1);
  } finally {
    await core.close();
  }
});

test("ui.hang_summary: the screen's present jank, true GPU, late vsyncs and moved frames each send at their thresholds alone, their fields allowed", async () => {
  const host = new FakeHost();
  const core = await Core.create(host, { clock: host.time.clock, sample: 1, reports: true });
  const bodies: unknown[] = [];
  core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = core.connect();
  const present = {
    present_frames: 240,
    present_missed_beats: 4,
    active_frames: 180,
    active_jank: 2,
    active_low_hz: 12,
    true_gpu_frames: 240,
    true_gpu_over_16: 1,
    true_gpu_max_ms: 12.35,
    present_miss_max_ms: 25.01,
    top_hz: 120,
    moved_frames: 300,
    moved_laid_frames: 120,
    late_vsync_max_ms: 41.26,
    panel: "/secret",
  };
  const send = (id: number, attrs: Record<string, number>) =>
    core.receive(ui, { kind: "call", id, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 60000, attrs: { ...attrs, ...present } } });
  try {
    // each below its threshold: none sent
    send(1, { present_jank: 2, true_gpu_over_8: 4, late_vsync: 2, moved_over_8: 2, moved_laid_over_8: 2 });
    send(2, { present_jank: 3 });
    send(3, { true_gpu_over_8: 5 });
    send(4, { late_vsync: 3 });
    send(5, { moved_over_8: 3, moved_laid_over_8: 2 });
    await host.time.pass(EXPORT_MS + 50, 50);
    const hangs = exportedSpans(bodies)
      .filter((s) => s.name === "ui.hang_summary")
      .map(attrsOf);
    assert.equal(hangs.length, 4, "present_jank>=3, true_gpu_over_8>=5, late_vsync>=3, moved_over_8+moved_laid_over_8>=5 each sent; all below none");
    assert.deepEqual(
      hangs.map((h) => [h["stillfail.present_jank"], h["stillfail.true_gpu_over_8"], h["stillfail.late_vsync"], h["stillfail.moved_over_8"], h["stillfail.moved_laid_over_8"]]),
      [
        [3, undefined, undefined, undefined, undefined],
        [undefined, 5, undefined, undefined, undefined],
        [undefined, undefined, 3, undefined, undefined],
        [undefined, undefined, undefined, 3, 2],
      ],
    );
    const h = hangs[0]!;
    for (const [k, v] of Object.entries(present)) {
      if (k === "panel") continue;
      assert.equal(h[`stillfail.${k}`], v, k);
    }
    assert.equal(h["stillfail.panel"], undefined, "an unknown attr stripped");
  } finally {
    await core.close();
  }
});

test("ui.hang_summary: a sampled window a finger moved in is sent whatever it holds; sampled with no frame moved, or not a flag, is not", async () => {
  const host = new FakeHost();
  const core = await Core.create(host, { clock: host.time.clock, sample: 1, reports: true });
  const bodies: unknown[] = [];
  core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = core.connect();
  const quiet = { shown_s: 2, hangs: 0, stalls: 0, moved_over_8: 0, moved_laid_over_8: 0, panel: "/secret" };
  const send = (id: number, attrs: Record<string, number | boolean | string>) =>
    core.receive(ui, { kind: "call", id, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 2000, attrs: { ...quiet, ...attrs } } });
  try {
    send(1, { moved_frames: 120, moved_laid_frames: 0 }); // a quiet drag not sampled
    send(2, { moved_frames: 0, moved_laid_frames: 0, sampled: true }); // sampled, no frame moved
    send(3, { moved_frames: 120, sampled: false });
    send(4, { moved_frames: 120, sampled: "true" }); // not a flag
    send(5, { moved_frames: 120, moved_laid_frames: 0, sampled: true }); // a quiet sampled drag
    send(6, { moved_frames: 0, moved_laid_frames: 30, sampled: true }); // laid frames alone moved
    send(7, { stalls: 1, moved_frames: 120, moved_over_8: 3, moved_laid_over_8: 2, sampled: true }); // a bad sampled drag
    await host.time.pass(EXPORT_MS + 50, 50);
    const hangs = exportedSpans(bodies)
      .filter((s) => s.name === "ui.hang_summary")
      .map(attrsOf);
    assert.deepEqual(
      hangs.map((h) => [h["stillfail.sampled"], h["stillfail.moved_frames"], h["stillfail.moved_laid_frames"]]),
      [
        [true, 120, 0],
        [true, 0, 30],
        [true, 120, undefined],
      ],
      "only the sampled windows a finger moved in are sent",
    );
    assert.equal(hangs[0]!["stillfail.moved_over_8"], 0);
    assert.equal(hangs[2]!["stillfail.stalls"], 1, "a bad sampled drag says what it held");
    assert.equal(hangs[0]!["stillfail.panel"], undefined, "an unknown attr stripped");
  } finally {
    await core.close();
  }
});

test("client.metric enforces strict allowlist, 20%/slow/cut/failed sampling for bar.switch, and thresholds for ui.hang_summary", async () => {
  // Reject unknown metric kind.
  assert.throws(() => parseCall("client.metric", { kind: "unknown", duration_ms: 10 }));

  const host = new FakeHost();
  const core = await Core.create(host, { clock: host.time.clock, sample: 1, reports: true });
  const bodies: unknown[] = [];
  core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = core.connect();
  try {
    // 5 fast normal switches: only #0 (n=0, 0%5===0) is sampled (20%).
    for (let i = 0; i < 5; i++) {
      core.receive(ui, {
        kind: "call",
        id: 10 + i,
        call: "client.metric",
        params: {
          kind: "bar_switch",
          duration_ms: 42,
          attrs: {
            from: "chats",
            to: "a".repeat(80), // truncated to 64
            first: true,
            composed_ms: 12,
            core_kind: "ts",
            core_decode_ms: 1.25,
            secret_text: "must-be-dropped",
            nested: { bad: true },
          },
        },
      });
    }
    // Slow (>=250ms), cut, and failed switches always emit regardless of counter.
    core.receive(ui, { kind: "call", id: 20, call: "client.metric", params: { kind: "bar_switch", duration_ms: 250, attrs: { to: "files" } } });
    core.receive(ui, { kind: "call", id: 21, call: "client.metric", params: { kind: "bar_switch", duration_ms: 20, attrs: { to: "usage", cut: true } } });
    core.receive(ui, { kind: "call", id: 22, call: "client.metric", params: { kind: "bar_switch", duration_ms: 20, attrs: { to: "stations", failed: true } } });

    // ui_hang_summary: below threshold (stalls=0, hangs=2) dropped; stalls>0 or hangs>=3 emitted.
    core.receive(ui, { kind: "call", id: 30, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 10000, attrs: { shown_s: 10, hangs: 2, stalls: 0, max_ms: 40 } } });
    core.receive(ui, {
      kind: "call",
      id: 31,
      call: "client.metric",
      params: {
        kind: "ui_hang_summary",
        duration_ms: 20000,
        attrs: {
          shown_s: 20,
          hangs: 1,
          stalls: 1,
          max_ms: 120,
          frames: 1200,
          late: 0,
          blocking: 0,
          moved_over_8: 15,
          moved_laid_over_8: 4,
          gpu_frames: 1200,
          gpu_over_8: 25,
          gpu_over_16: 6,
          gpu_over_24: 2,
          gpu_dropped: 9,
          gpu_max_ms: 28,
          layout: "medium",
          win_w: 720,
          win_h: 840,
          display_hz: 120,
          worst_page: "Home",
          core_kind: "ts",
          core_decode_ms: 3.45,
          worst_frame_ms: 25.92,
          worst_tree_ms: 23.05,
          worst_msgs_ms: 1.82,
          moved_frames: 1180,
          core_msgs: 37,
          core_bytes: 41250,
          moved_core_msgs: 12,
          moved_core_bytes: 9004,
          moved_core_top: "chat:3/586k,chats:70/39k",
          moved_core_max_bytes: 600000,
          stations_bucket: "16+",
          chats_bucket: "101-500",
          worst_paint_ms: 1.05,
          stage_frames: 1180,
          queue_over: 1,
          queue_max_ms: 9.5,
          ring_over: 0,
          ring_max_ms: 0.4,
          drawable_over: 31,
          drawable_max_ms: 15.25,
          encode_over: 0,
          encode_max_ms: 2.1,
          job_over: 33,
          job_max_ms: 17.8,
          link_ms_min: 8.33,
          link_ms_max: 16.67,
          fallback_link: 0,
          windows: 1,
          screens: 2,
          os_major: 15,
          low_power: false,
          thermal_status: 2,
          gpu_stage_frames: 12,
          gpu_stage_every: 16,
          gpu_main_ms: 60.5,
          gpu_main_max_ms: 7.25,
          gpu_capture_ms: 3.5,
          gpu_capture_max_ms: 0.5,
          gpu_blur_ms: 9.75,
          gpu_blur_max_ms: 1.25,
          gpu_adaptive_ms: 1.5,
          gpu_adaptive_max_ms: 0.25,
          gpu_layer_ms: 0,
          gpu_layer_max_ms: 0,
          gpu_other_ms: 0.75,
          gpu_other_max_ms: 0.125,
          gpu_swap_ms: 12.5,
          gpu_swap_max_ms: 2.5,
          gpu_stage_total_ms: 88.5,
          gpu_stage_total_max_ms: 10.5,
          gpu_passes: 96,
          gpu_passes_max: 9,
          gpu_glass_mpx: 14.2,
          gpu_other_mpx: 31.6,
          worst_cpu_ms: 11.5,
          worst_note: "paint glyphs",
          worst_note_ms: 6.25,
          worst_glyph_ms: 6.25,
          true_gpu_ms: 2881.01,
          timed_true_gpu_ms: 192.5,
          timed_true_gpu_frames: 30,
          worst_vol_switches: 3,
          worst_invol_switches: 12,
          worst_major_faults: 0,
          chat_title: "must-be-dropped",
        },
      },
    });
    core.receive(ui, { kind: "call", id: 32, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 30000, attrs: { shown_s: 30, hangs: 3, stalls: 0, max_ms: 80 } } });
    // GPU-only frame drops (stalls=0, hangs=0, gpu_dropped>=3) also emit.
    core.receive(ui, { kind: "call", id: 36, call: "client.metric", params: { kind: "ui_hang_summary", duration_ms: 15000, attrs: { shown_s: 15, hangs: 0, stalls: 0, gpu_dropped: 4, layout: "medium" } } });

    // first_page: each one told, with how long from the splash and its allowed attributes alone.
    const sinceCore = Math.round(host.monotonicMs() - core.inner.startedAt);
    core.receive(ui, { kind: "call", id: 33, call: "client.metric", params: { kind: "first_page", duration_ms: 1480.4, attrs: { in_view_ms: 1210, waited: true, core_kind: "ts", chat: "secret" } } });

    // first_page_ready: a first page let in before what it shows was there, then shown whole; chat_open: a chat opened
    // till its words show, its parts timed apart, each told.
    core.receive(ui, { kind: "call", id: 34, call: "client.metric", params: { kind: "first_page_ready", duration_ms: 2310.6, attrs: { in_view_ms: 2040, core_kind: "ts" } } });
    core.receive(ui, { kind: "call", id: 35, call: "client.metric", params: { kind: "chat_open", duration_ms: 812.2, attrs: { cold_start: true, wait_core_ms: 640, wait_ws_ms: 790, waiting_seen: true, cancelled: false, core_kind: "ts", title: "secret" } } });
    // interaction: one that waited for the core till every wait it began was over, each told, its page by kind alone.
    core.receive(ui, { kind: "call", id: 36, call: "client.metric", params: { kind: "interaction", duration_ms: 1000.4, attrs: { page: "Place stations", via: "press+stack", cut: true, cancelled: false, untold: "usage", core_kind: "ts", title: "secret" } } });
    core.receive(ui, { kind: "call", id: 37, call: "client.metric", params: { kind: "interaction", duration_ms: 42, attrs: { page: "Setting Usage", via: "stack", cut: false, cancelled: false } } });

    await host.time.pass(EXPORT_MS + 50, 50);

    const all = exportedSpans(bodies);
    const ready = all.filter((s) => s.name === "app.first_page_ready");
    assert.equal(ready.length, 1);
    assert.deepEqual([attrsOf(ready[0]!)["stillfail.duration_ms"], attrsOf(ready[0]!)["stillfail.in_view_ms"], attrsOf(ready[0]!)["stillfail.core_kind"], Number(attrsOf(ready[0]!)["stillfail.since_core_ms"])], [2311, 2040, "ts", sinceCore]);
    const opened = all.filter((s) => s.name === "ui.chat_open");
    assert.equal(opened.length, 1);
    const o = attrsOf(opened[0]!);
    assert.deepEqual(
      [o["stillfail.duration_ms"], o["stillfail.cold_start"], o["stillfail.wait_core_ms"], o["stillfail.wait_ws_ms"], o["stillfail.waiting_seen"], o["stillfail.cancelled"], o["stillfail.core_kind"], o["stillfail.title"], Number(o["stillfail.since_core_ms"])],
      [812, true, 640, 790, true, false, "ts", undefined, sinceCore],
    );
    const interactions = all.filter((s) => s.name === "ui.interaction").map(attrsOf);
    assert.deepEqual(
      interactions.map((i) => [i["stillfail.duration_ms"], i["stillfail.page"], i["stillfail.via"], i["stillfail.cut"], i["stillfail.untold"], i["stillfail.title"]]),
      [[1000, "Place stations", "press+stack", true, "usage", undefined], [42, "Setting Usage", "stack", false, undefined, undefined]],
      "each interaction told, fast ones too, nothing past the allowed attributes",
    );
    const firstPage = all.filter((s) => s.name === "app.first_page");
    assert.equal(firstPage.length, 1);
    assert.deepEqual(
      [attrsOf(firstPage[0]!)["stillfail.duration_ms"], attrsOf(firstPage[0]!)["stillfail.in_view_ms"], attrsOf(firstPage[0]!)["stillfail.waited"], attrsOf(firstPage[0]!)["stillfail.core_kind"], attrsOf(firstPage[0]!)["stillfail.chat"]],
      [1480, 1210, true, "ts", undefined],
    );
    assert.equal(Number(attrsOf(firstPage[0]!)["stillfail.since_core_ms"]), sinceCore, "timed from the core's own first step too");
    const barSpans = all.filter((s) => s.name === "bar.switch");
    assert.equal(barSpans.length, 4, "1 sampled + slow + cut + failed");
    const firstAttrs = attrsOf(barSpans[0]!);
    assert.equal(firstAttrs["stillfail.from"], "chats");
    assert.equal((firstAttrs["stillfail.to"] as string).length, 64, "string attrs capped at 64 chars");
    assert.equal(firstAttrs["stillfail.core_kind"], "ts");
    assert.equal(firstAttrs["stillfail.core_decode_ms"], 1.25);
    assert.equal(firstAttrs["stillfail.secret_text"], undefined, "disallowed attr stripped");
    assert.equal(firstAttrs["stillfail.nested"], undefined, "non-primitive attr stripped");

    const hangSpans = all.filter((s) => s.name === "ui.hang_summary");
    assert.equal(hangSpans.length, 3, "stalls>0, hangs>=3, or gpu_dropped>=3 emitted");
    const hang0 = attrsOf(hangSpans[0]!);
    assert.equal(hang0["stillfail.stalls"], 1);
    assert.equal(hang0["stillfail.frames"], 1200);
    assert.equal(hang0["stillfail.late"], 0);
    assert.equal(hang0["stillfail.blocking"], 0);
    assert.equal(hang0["stillfail.moved_over_8"], 15);
    assert.equal(hang0["stillfail.moved_laid_over_8"], 4);
    assert.equal(hang0["stillfail.gpu_frames"], 1200);
    assert.equal(hang0["stillfail.gpu_over_8"], 25);
    assert.equal(hang0["stillfail.gpu_over_16"], 6);
    assert.equal(hang0["stillfail.gpu_over_24"], 2);
    assert.equal(hang0["stillfail.gpu_dropped"], 9);
    assert.equal(hang0["stillfail.layout"], "medium");
    assert.equal(hang0["stillfail.win_w"], 720);
    assert.equal(hang0["stillfail.win_h"], 840);
    assert.equal(hang0["stillfail.display_hz"], 120);
    assert.equal(hang0["stillfail.gpu_max_ms"], 28);
    assert.equal(hang0["stillfail.worst_page"], "Home");
    assert.equal(hang0["stillfail.core_kind"], "ts");
    assert.equal(hang0["stillfail.core_decode_ms"], 3.45);
    assert.equal(hang0["stillfail.worst_frame_ms"], 25.92);
    assert.equal(hang0["stillfail.worst_tree_ms"], 23.05);
    assert.equal(hang0["stillfail.worst_msgs_ms"], 1.82);
    assert.deepEqual(
      [hang0["stillfail.moved_frames"], hang0["stillfail.core_msgs"], hang0["stillfail.core_bytes"], hang0["stillfail.moved_core_msgs"], hang0["stillfail.moved_core_bytes"], hang0["stillfail.stations_bucket"], hang0["stillfail.chats_bucket"]],
      [1180, 37, 41250, 12, 9004, "16+", "101-500"],
    );
    assert.deepEqual([hang0["stillfail.moved_core_top"], hang0["stillfail.moved_core_max_bytes"]], ["chat:3/586k,chats:70/39k", 600000]);
    assert.equal(hang0["stillfail.worst_paint_ms"], 1.05);
    // where the presenting queue's time went (Apple's stages) and what the host says of the system, allowed
    assert.deepEqual(
      ["stage_frames", "queue_over", "queue_max_ms", "ring_over", "ring_max_ms", "drawable_over", "drawable_max_ms", "encode_over", "encode_max_ms", "job_over", "job_max_ms", "link_ms_min", "link_ms_max", "fallback_link", "windows", "screens", "os_major", "low_power", "thermal_status"].map((k) => hang0[`stillfail.${k}`]),
      [1180, 1, 9.5, 0, 0.4, 31, 15.25, 0, 2.1, 33, 17.8, 8.33, 16.67, 0, 1, 2, 15, false, 2],
    );
    // where Android's GPU time went by render pass (sums over the frames timed) and what its worst frame went on, allowed
    assert.deepEqual(
      ["gpu_stage_frames", "gpu_stage_every", "gpu_main_ms", "gpu_main_max_ms", "gpu_capture_ms", "gpu_capture_max_ms", "gpu_blur_ms", "gpu_blur_max_ms", "gpu_adaptive_ms", "gpu_adaptive_max_ms", "gpu_layer_ms", "gpu_layer_max_ms", "gpu_other_ms", "gpu_other_max_ms", "gpu_swap_ms", "gpu_swap_max_ms", "gpu_stage_total_ms", "gpu_stage_total_max_ms", "gpu_passes", "gpu_passes_max", "gpu_glass_mpx", "gpu_other_mpx", "worst_cpu_ms", "worst_note", "worst_note_ms", "worst_glyph_ms"].map((k) => hang0[`stillfail.${k}`]),
      [12, 16, 60.5, 7.25, 3.5, 0.5, 9.75, 1.25, 1.5, 0.25, 0, 0, 0.75, 0.125, 12.5, 2.5, 88.5, 10.5, 96, 9, 14.2, 31.6, 11.5, "paint glyphs", 6.25, 6.25],
    );
    // the true GPU time summed (and of the frames timed by stage apart) and the worst frame's thread's switches and faults, allowed
    assert.deepEqual(
      ["true_gpu_ms", "timed_true_gpu_ms", "timed_true_gpu_frames", "worst_vol_switches", "worst_invol_switches", "worst_major_faults"].map((k) => hang0[`stillfail.${k}`]),
      [2881.01, 192.5, 30, 3, 12, 0],
    );
    assert.equal(hang0["stillfail.chat_title"], undefined, "disallowed hang attr stripped");
    assert.equal(attrsOf(hangSpans[1]!)["stillfail.hangs"], 3);

    // Reporting off drops all metrics.
    core.receive(ui, { kind: "call", id: 40, call: "client.reports", params: { on: false } });
    core.receive(ui, { kind: "call", id: 41, call: "client.metric", params: { kind: "bar_switch", duration_ms: 999, attrs: { to: "chats", cut: true } } });
    await host.time.pass(EXPORT_MS + 50, 50);
    assert.equal(exportedSpans(bodies).filter((s) => s.name === "bar.switch").length, 4);
  } finally {
    await core.close();
  }
});

test("SendTrace covers ack->live, failed POST, superseded, 30s timeout, and reporting opt-out", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const tracer = new Tracer(host, runner, 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  let reporting = true;
  const st = new SendTrace(tracer, runner, () => host.monotonicMs(), () => reporting);

  try {
    // 1. Normal ack -> live
    const h1 = st.start("ws/st-1", { session: "sess-1", thread: 1 });
    assert.ok(h1);
    await host.time.pass(120, 20);
    h1.acked();
    await host.time.pass(380, 20);
    st.onLive("ws/st-1", "sess-1");

    // 2. POST failure -> error span with outcome=failed
    const h2 = st.start("ws/st-1", { session: "sess-2", thread: 2 });
    assert.ok(h2);
    await host.time.pass(50, 10);
    h2.failed("post_refused");

    // 3. Superseded by a new send on same session (not marked error)
    const h3 = st.start("ws/st-1", { session: "sess-3", thread: 3 });
    assert.ok(h3);
    await host.time.pass(40, 10);
    h3.acked();
    const h3b = st.start("ws/st-1", { session: "sess-3", thread: 3 });
    assert.ok(h3b);
    await host.time.pass(60, 10);
    h3b.acked();
    await host.time.pass(100, 10);
    st.onLive("ws/st-1", "sess-3");

    // 4. Timeout after 30s -> outcome=timeout
    const h4 = st.start("ws/st-1", { session: "sess-4", thread: 4 });
    assert.ok(h4);
    await host.time.pass(30, 10);
    h4.acked();
    await host.time.pass(SEND_TRACE_TIMEOUT_MS + 100, 500);

    // 5. Reporting off -> returns null, no span
    reporting = false;
    assert.equal(st.start("ws/st-1", { session: "sess-5", thread: 5 }), null);

    await host.time.pass(EXPORT_MS + 100, 100);
    const spans = exportedSpans(bodies).filter((s) => s.name === "chat.send.e2e");
    assert.equal(spans.length, 5);

    const byOutcome = spans.map((s) => ({ status: s.status.code, a: attrsOf(s) }));
    // h1: live
    assert.equal(byOutcome[0]!.status, 1);
    assert.equal(byOutcome[0]!.a["stillfail.station"], "st-1");
    assert.equal(byOutcome[0]!.a["stillfail.outcome"], "live");
    assert.equal(byOutcome[0]!.a["stillfail.ack_ms"], 120);
    assert.equal(byOutcome[0]!.a["stillfail.first_live_ms"], 500);

    // h2: failed, saying where alone
    assert.equal(byOutcome[1]!.status, 2);
    assert.equal(byOutcome[1]!.a["stillfail.outcome"], "failed");
    assertWhy(spans[1]!, "post_refused");
    for (const i of [0, 2, 3, 4]) assertWhy(spans[i]!, null);

    // h3: superseded (non-error)
    assert.equal(byOutcome[2]!.status, 1);
    assert.equal(byOutcome[2]!.a["stillfail.outcome"], "superseded");

    // h3b: live
    assert.equal(byOutcome[3]!.status, 1);
    assert.equal(byOutcome[3]!.a["stillfail.outcome"], "live");
    assert.equal(byOutcome[3]!.a["stillfail.ack_ms"], 60);
    assert.equal(byOutcome[3]!.a["stillfail.first_live_ms"], 160);

    // h4: timeout
    assert.equal(byOutcome[4]!.status, 1);
    assert.equal(byOutcome[4]!.a["stillfail.outcome"], "timeout");
    assert.equal(byOutcome[4]!.a["stillfail.ack_ms"], 30);
  } finally {
    st.close();
    runner.shutdown();
  }
});

test("SendTrace bindStation re-indexes after MOVED and onEnd fires once on every termination", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const tracer = new Tracer(host, runner, 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const st = new SendTrace(tracer, runner, () => host.monotonicMs(), () => true);

  try {
    let endedMoved = 0;
    const hMoved = st.start("ws/st-1", { session: "sess-m", thread: 10, onEnd: () => { endedMoved++; } });
    assert.ok(hMoved);
    await host.time.pass(40, 10);
    hMoved.bindStation("ws/st-2");
    hMoved.bindThread(20);
    hMoved.acked();
    // Old station live event must not resolve the moved trace.
    st.onLive("ws/st-1", "sess-m");
    assert.equal(endedMoved, 0);
    await host.time.pass(110, 10);
    // New station live event resolves it cleanly.
    st.onLive("ws/st-2", "sess-m");
    assert.equal(endedMoved, 1);

    // onEnd fires on failed, superseded, timeout, and close.
    let endedFailed = 0;
    let endedSuperseded = 0;
    let endedTimeout = 0;
    let endedClosed = 0;

    const hf = st.start("ws/st-1", { session: "sess-f", onEnd: () => { endedFailed++; } });
    hf!.failed("discarded");
    hf!.failed("post_failed");
    assert.equal(endedFailed, 1);

    st.start("ws/st-1", { session: "sess-s", onEnd: () => { endedSuperseded++; } });
    const hs2 = st.start("ws/st-1", { session: "sess-s", onEnd: () => { endedTimeout++; } });
    assert.ok(hs2);
    assert.equal(endedSuperseded, 1);
    await host.time.pass(SEND_TRACE_TIMEOUT_MS + 100, 500);
    assert.equal(endedTimeout, 1);

    st.start("ws/st-1", { session: "sess-c", onEnd: () => { endedClosed++; } });
    st.close();
    assert.equal(endedClosed, 1);

    await host.time.pass(EXPORT_MS + 100, 100);
    const spans = exportedSpans(bodies).filter((s) => s.name === "chat.send.e2e");
    // (failed once, where it first failed; the others say no error.type)
    const failed = spans.filter((x) => attrsOf(x)["stillfail.outcome"] === "failed");
    assert.equal(failed.length, 1);
    assertWhy(failed[0]!, "discarded");
    for (const x of spans) if (x !== failed[0]) assertWhy(x, null);
    const movedAttrs = attrsOf(spans[0]!);
    assert.equal(movedAttrs["stillfail.station"], "st-2");
    assert.equal(movedAttrs["stillfail.outcome"], "live");
    assert.equal(movedAttrs["stillfail.ack_ms"], 40);
    assert.equal(movedAttrs["stillfail.first_live_ms"], 150);
  } finally {
    st.close();
    runner.shutdown();
  }
});

test("chat.send integration emits chat.send.e2e when live event arrives on station stream", async () => {
  const s = await started({ ...base(), "POST /threads/7/messages": { n: 4 } }, 1, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const bodies: unknown[] = [];
  s.core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = s.core.connect();
  try {
    await s.host.time.pass(1_000, 50);
    s.core.receive(ui, {
      kind: "call",
      id: 1,
      call: "chat.send",
      params: { station: "ws/st", thread: 7, text: "hello private message" },
    });
    await s.host.time.pass(200, 20);
    s.push("live", { key: "k1", type: "step", event: { kind: "phase", phase: "thinking" } }, "abcdef.99");
    await s.host.time.pass(EXPORT_MS + 100, 100);

    const e2e = exportedSpans(bodies).filter((x) => x.name === "chat.send.e2e");
    assert.equal(e2e.length, 1);
    const a = attrsOf(e2e[0]!);
    assert.equal(a["stillfail.station"], "st");
    assert.equal(a["stillfail.outcome"], "live");
    assert.equal(typeof a["stillfail.ack_ms"], "number");
    assert.equal(typeof a["stillfail.first_live_ms"], "number");
    // Ensure message content is never leaked into span attributes.
    assert.equal(JSON.stringify(e2e[0]).includes("hello private message"), false);
  } finally {
    await s.core.close();
  }
});

test("Tracer.flush emits resource attributes from TraceNames (TRACES tags stillfail.core_kind=ts, non-client omits it)", async () => {
  const flushWith = async (names: ConstructorParameters<typeof Tracer>[3]) => {
    const host = new FakeHost();
    const runner = new Runner(host.time.clock);
    const tracer = new Tracer(host, runner, 1, names);
    const bodies: unknown[] = [];
    tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
    try {
      const span = tracer.root("client.wake", Kind.Internal);
      span.end();
      await host.time.pass(EXPORT_MS + 50, 50);
      assert.equal(bodies.length, 1);
      const resAttrs = (bodies[0] as { resourceSpans: { resource: { attributes: Attr[] } }[] }).resourceSpans[0]!.resource.attributes;
      return Object.fromEntries(resAttrs.map((a) => [a.key, a.value.stringValue]));
    } finally {
      runner.shutdown();
    }
  };

  assert.equal((await flushWith(TRACES))["stillfail.core_kind"], "ts");
  assert.equal((await flushWith({ ...TRACES, service: { name: "stillfail-web", os: "browser" } }))["stillfail.core_kind"], "ts");
  assert.equal((await flushWith({ scope: "station", own: "", service: { name: "stillfail-station", os: "linux" } }))["stillfail.core_kind"], undefined);
  assert.equal((await flushWith(undefined))["stillfail.core_kind"], undefined);
});

test("SendTrace: a failure with no word of its own is failed all the same with no error.type; one ends where it first failed; one in flight as reporting goes off says nothing, though it is on again", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const tracer = new Tracer(host, runner, 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  let reporting = true;
  const st = new SendTrace(tracer, runner, () => host.monotonicMs(), () => reporting);
  // (reporting turned off or on as `client.reports` turns it: core/execute.ts `clientReports`)
  const turn = (on: boolean) => {
    reporting = on;
    tracer.setOn(on);
  };
  try {
    // (a cast's word at run time, an empty one, none: failed all the same, no error.type, left to the cloud's `_OTHER`)
    st.start("ws/st-1", { session: "sess-1", thread: 1 })!.failed("https://x.test/secret?k=1" as SendFailure);
    st.start("ws/st-1", { session: "sess-e", thread: 6 })!.failed("" as SendFailure);
    st.start("ws/st-1", { session: "sess-u", thread: 7 })!.failed(undefined as unknown as SendFailure);
    // (failed twice: where it first failed)
    const twice = st.start("ws/st-1", { session: "sess-2", thread: 2 })!;
    twice.failed("post_failed");
    twice.failed("discarded");
    await host.time.pass(EXPORT_MS + 100, 100);
    const spans = exportedSpans(bodies).filter((s) => s.name === "chat.send.e2e");
    assert.equal(spans.length, 4);
    for (const x of spans.slice(0, 3)) {
      assert.equal(x.status.code, 2, JSON.stringify(x));
      assert.equal(attrsOf(x)["stillfail.outcome"], "failed", JSON.stringify(x));
      assert.equal(x.attributes.some((a) => a.key === "error.type"), false, JSON.stringify(x));
      assert.equal(JSON.stringify(x).includes("secret"), false);
    }
    assertWhy(spans[3]!, "post_failed");

    // in flight as reporting goes off: its failure after, a late one, reporting on again: nothing of it is sent
    bodies.length = 0;
    const inFlight = st.start("ws/st-1", { session: "sess-3", thread: 3 })!;
    turn(false);
    assert.equal(st.start("ws/st-1", { session: "sess-4", thread: 4 }), null);
    inFlight.failed("post_failed");
    inFlight.failed("discarded");
    turn(true);
    await host.time.pass(EXPORT_MS + 100, 100);
    assert.equal(exportedSpans(bodies).filter((s) => s.name === "chat.send.e2e").length, 0, JSON.stringify(bodies));
  } finally {
    st.close();
    runner.shutdown();
  }
});

/// A core whose station answers `answers`, its spans sent to `bodies`; `take` the send spans said since.
async function failing(answers: Answers) {
  const s = await started({ ...base(), ...answers }, 1, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const bodies: unknown[] = [];
  s.core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const ui = s.core.connect();
  await s.host.time.pass(1_000, 50);
  const take = async () => {
    await s.host.time.pass(EXPORT_MS + 100, 100);
    const out = exportedSpans(bodies).filter((x) => x.name === "chat.send.e2e");
    bodies.length = 0;
    return out;
  };
  const ok = async (id: number, name: string, params: unknown): Promise<Record<string, unknown>> => {
    call(s.core, ui, id, name, params);
    await s.host.settle();
    for (const [, m] of s.host.takeEmitted()) {
      const x = m as Record<string, unknown>;
      if (x.id === id && "ok" in x) return x.ok as Record<string, unknown>;
    }
    throw new Error(`${name} not answered`);
  };
  return { ...s, ui, take, ok };
}

/// The one send span said, failed for `why`, saying none of `secrets`.
function failedOne(spans: Exported[], why: SendFailure, secrets: string[] = []): void {
  assert.equal(spans.length, 1, JSON.stringify(spans));
  assertWhy(spans[0]!, why);
  const said = JSON.stringify(spans[0]);
  for (const secret of ["hello private message", "/threads", ...secrets]) assert.equal(said.includes(secret), false, `${secret}: ${said}`);
}

test("chat.send.e2e says where a real send failed: refused, unanswered, ended once, nothing when off", async () => {
  // refused by the station: its status, code and words stay out; a live event after it says nothing more
  const r = await failing({ "POST /threads/7/messages": status(503, { error: "secret words", code: "secret_code" }) });
  try {
    call(r.core, r.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await r.host.time.pass(200, 20);
    failedOne(await r.take(), "post_refused", ["secret"]);
    r.push("live", { key: "k1", type: "step", event: { kind: "phase", phase: "thinking" } }, "abcdef.99");
    await r.host.time.pass(SEND_TRACE_TIMEOUT_MS, 1_000);
    assert.equal((await r.take()).length, 0, "ended once");
  } finally {
    await r.core.close();
  }
  // no answer: the transport failed
  const n = await failing({});
  try {
    stationLater(n.host, (req) => req.method === "POST" && req.url.endsWith("/threads/7/messages") ? Promise.reject(new Error("secret transport words")) : undefined);
    call(n.core, n.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await n.host.time.pass(200, 20);
    failedOne(await n.take(), "post_failed", ["secret"]);
  } finally {
    await n.core.close();
  }
  // acknowledged and live: no error.type; reporting off: a refusal says nothing
  const o = await failing({ "POST /threads/7/messages": { n: 4 } });
  try {
    call(o.core, o.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await o.host.time.pass(200, 20);
    o.push("live", { key: "k1", type: "step", event: { kind: "phase", phase: "thinking" } }, "abcdef.99");
    const live = await o.take();
    assert.equal(live.length, 1);
    assertWhy(live[0]!, null);
    call(o.core, o.ui, 2, "client.reports", { on: false });
    await o.host.settle();
    stationLater(o.host, (req) => req.method === "POST" && req.url.endsWith("/threads/7/messages") ? Promise.reject(new Error("down")) : undefined);
    call(o.core, o.ui, 3, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await o.host.time.pass(SEND_TRACE_TIMEOUT_MS, 1_000);
    assert.equal((await o.take()).length, 0, "nothing while off");
  } finally {
    await o.core.close();
  }
});

test("chat.send.e2e says where a message to a chat not made yet failed: the chat refused, or the message dropped", async () => {
  // the chat refused as the message is sent with it; dropped after, it stays where it first failed
  const p = await failing({ "POST /sessions": status(403, { error: "secret refusal" }) });
  try {
    const key = String((await p.ok(1, "chat.create", { station: "ws/st", runtime: "claude", model: "opus" })).key);
    await p.host.time.pass(100, 10);
    const sent = await p.ok(2, "chat.send", { station: "ws/st", session: key, text: "hello private message" });
    await p.host.time.pass(100, 10);
    failedOne(await p.take(), "pending_failed", ["secret", key]);
    await p.ok(3, "chat.discard", { station: "ws/st", session: key, id: String(sent.id) });
    await p.host.time.pass(SEND_TRACE_TIMEOUT_MS, 1_000);
    assert.equal((await p.take()).length, 0, "ended where it first failed");
  } finally {
    await p.core.close();
  }
  // the chat still being made: the message dropped by the person
  const d = await failing({});
  try {
    d.host.hold("/admin/api/sessions");
    const key = String((await d.ok(1, "chat.create", { station: "ws/st", runtime: "claude", model: "opus" })).key);
    const sent = await d.ok(2, "chat.send", { station: "ws/st", session: key, text: "hello private message" });
    assert.equal((await d.take()).length, 0, "waiting for its chat");
    await d.ok(3, "chat.discard", { station: "ws/st", session: key, id: String(sent.id) });
    failedOne(await d.take(), "discarded", [key]);
  } finally {
    await d.core.close();
  }
});

test("client.reports off with a send out: its late failure, its deadline and its old handle say nothing after reporting is on again, and the next send to the chat is its own", async () => {
  // (the first POST held until the test answers it, refused then; every later one answered as the table says)
  const held: { count: number; release: ((r: ReturnType<typeof jsonResponse>) => void) | null } = { count: 0, release: null };
  const s = await failing({ "POST /threads/7/messages": { n: 4 } });
  try {
    stationLater(s.host, (req) => {
      if (req.method !== "POST" || !req.url.endsWith("/threads/7/messages") || held.count > 0) return undefined;
      held.count += 1;
      return new Promise((resolve) => void (held.release = resolve));
    });
    call(s.core, s.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await s.host.time.pass(100, 10);
    assert.equal(held.count, 1, "the first POST is out, held");
    // off, then on again, with it out: its deadline passes, then its station refuses it
    call(s.core, s.ui, 2, "client.reports", { on: false });
    await s.host.settle();
    call(s.core, s.ui, 3, "client.reports", { on: true });
    await s.host.settle();
    await s.host.time.pass(SEND_TRACE_TIMEOUT_MS + 100, 1_000);
    assert.deepEqual(await s.take(), [], "its deadline says nothing");
    // the next send to the same chat, then the first's refusal, late: its old handle ends nothing of the new one
    call(s.core, s.ui, 4, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await s.host.time.pass(100, 10);
    const release = held.release;
    assert.ok(release !== null, "held");
    release(jsonResponse(503, { error: "secret words", code: "secret_code" }));
    await s.host.time.pass(200, 20);
    // (the new one, traced as its own: acknowledged and live, no error.type; nothing of the first)
    s.push("live", { key: "k1", type: "step", event: { kind: "phase", phase: "thinking" } }, "abcdef.99");
    const next = await s.take();
    assert.equal(next.length, 1, JSON.stringify(next));
    assert.equal(attrsOf(next[0]!)["stillfail.outcome"], "live");
    assert.equal(typeof attrsOf(next[0]!)["stillfail.ack_ms"], "number");
    assertWhy(next[0]!, null);
    await s.host.time.pass(SEND_TRACE_TIMEOUT_MS, 1_000);
    assert.deepEqual(await s.take(), [], "each said once");
  } finally {
    await s.core.close();
  }
});

test("client.reports off then on with a send out: its refusal within the deadline reaches the message, and says nothing of the old send; the next send to the chat is its own", async () => {
  // (the first POST held until the test answers it; every later one answered as the table says)
  const held: { count: number; release: ((r: ReturnType<typeof jsonResponse>) => void) | null } = { count: 0, release: null };
  const s = await failing({ "POST /threads/7/messages": { n: 4 } });
  try {
    stationLater(s.host, (req) => {
      if (req.method !== "POST" || !req.url.endsWith("/threads/7/messages") || held.count > 0) return undefined;
      held.count += 1;
      return new Promise((resolve) => void (held.release = resolve));
    });
    call(s.core, s.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await s.host.time.pass(100, 10);
    assert.equal(held.count, 1, "the first POST is out, held");
    // off, then on again, each answered, with it out
    assert.deepEqual(await s.ok(2, "client.reports", { on: false }), {});
    assert.deepEqual(await s.ok(3, "client.reports", { on: true }), {});
    // its station refuses it within the deadline, before anything else is sent: the message is told it failed
    const release = held.release;
    assert.ok(release !== null, "held");
    release(jsonResponse(503, { error: "secret words", code: "secret_code" }));
    await s.host.time.pass(200, 20);
    const told = s.host.takeEmitted().map(([, m]) => m as Record<string, unknown>).find((m) => m.id === 1 && ("ok" in m || "error" in m));
    assert.ok(told !== undefined && "error" in told, `the send is answered failed: ${JSON.stringify(told)}`);
    assert.deepEqual(await s.take(), [], "nothing of the send out as reporting went off");
    // the next send to the same chat: its own, acknowledged and live, no error.type
    call(s.core, s.ui, 4, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await s.host.time.pass(200, 20);
    s.push("live", { key: "k1", type: "step", event: { kind: "phase", phase: "thinking" } }, "abcdef.99");
    const next = await s.take();
    assert.equal(next.length, 1, JSON.stringify(next));
    assert.equal(attrsOf(next[0]!)["stillfail.outcome"], "live");
    assert.equal(typeof attrsOf(next[0]!)["stillfail.ack_ms"], "number");
    assertWhy(next[0]!, null);
  } finally {
    await s.core.close();
  }
});

test("chat.send.e2e says a message whose archived chat its station refused to bring back as it moves failed to restore, never its POST", async () => {
  // (the chat archived; its station refuses to bring it back as the chat is being moved: 409 with the move's key)
  const thread = { ...threadView(7, 0), hiddenAt: 42 };
  const key = "station.refused.chat.moving";
  const s = await failing({
    "GET /threads": [thread],
    "GET /threads/7/entries?limit=50": { first: 1, last: 0, entries: [], thread },
    "DELETE /threads/7/archive": status(409, { error: "secret moving words", errorCode: { key } }),
  });
  try {
    call(s.core, s.ui, 1, "chat.send", { station: "ws/st", thread: 7, text: "hello private message" });
    await s.host.time.pass(200, 20);
    const asked = (method: string, path: string) => s.host.requests.filter((r) => r.method === method && r.url.endsWith(path)).length;
    assert.equal(asked("DELETE", "/threads/7/archive"), 1, "brought back once, asked");
    assert.equal(asked("POST", "/threads/7/messages"), 0, "its POST never goes");
    failedOne(await s.take(), "restore_failed", ["secret", key]);
  } finally {
    await s.core.close();
  }
});
