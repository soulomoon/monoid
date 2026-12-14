// A station's event stream let go of before it opened: its request's span still ends, said so. And each try of a link
// to open it (link.ts `#follow`) ends its root once, as it went: opened, failed, timed out, or given up for a successor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Fiber, Queue, type Scope } from "effect";
import type { Inner } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { FreshWatch } from "../src/station/fresh.ts";
import { STREAM_IDLE_MS } from "../src/station/link.ts";
import { Requests } from "../src/station/requests.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import { EXPORT_MS, Tracer } from "../src/trace.ts";
import { parseJson } from "../src/util.ts";
import { base, started } from "./station-fixture.ts";

test("an_event_stream_let_go_of_before_it_opened_ends_its_span_as_interrupted", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const tracer = new Tracer(host, runner, 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const asked: string[] = [];
  // A wire whose request is never answered (a link's `slow` wins its race: link.ts `#follow`).
  const wire = { request: (_station: StationAddr, head: { path: string }) => (asked.push(head.path), Effect.never) } as unknown as StationWire;
  const ended: number[] = [];
  const status = { begin: () => ({ end: () => void ended.push(1) }) };
  const core = { host, runner, tracer, workspaces: { ofStation: () => ({ status }) } } as unknown as Inner;
  const requests = new Requests(core, wire);
  const fiber = runner.fork(Effect.scoped(requests.stream(StationAddr.parse("ws/st"), "/events", null)));
  await host.time.pass(1_000, 10);
  assert.deepEqual(asked, ["/admin/api/events"]);
  await runner.run(Fiber.interrupt(fiber));
  assert.equal(ended.length, 1, "what it was waited on as ended");
  await host.time.pass(EXPORT_MS + 20, 100);
  const spans = bodies.flatMap((b) => (b as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  assert.equal(spans.length, 1, JSON.stringify(spans));
  const span = spans[0]! as { name: string; status: { code: number }; attributes: { key: string; value: Record<string, unknown> }[] };
  assert.equal(span.name, "GET /admin/api/events");
  assert.equal(span.status.code, 2, "failed");
  const at = Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
  assert.equal(at["stillfail.interrupted"], true);
  assert.equal(at["error.type"], "interrupted", "a fixed type, never taken for a timeout");
  assert.equal(at["stillfail.stream"], true);
});

const ST = "ws/st";
type Opening = { stream: Deferred.Deferred<"open" | CoreError>; closed: boolean; ping: () => void };

/// A wire whose event streams each open as the test says (opened, failed with a code, or never), counting resets of the
/// way, and say a keepalive as the test does; every other request is the station fixture's.
function heldOpens(host: FakeHost) {
  const other = new HostWire(host);
  const opens: Opening[] = [];
  let resets = 0;
  const wire: StationWire = {
    reset: () => void resets++,
    request(station: StationAddr, head: RequestHead, body: Uint8Array): Effect.Effect<WireReply, CoreError, Scope.Scope> {
      if (!head.path.startsWith("/admin/api/events")) return other.request(station, head, body);
      return Effect.gen(function* () {
        const opening: Opening = { stream: Deferred.makeUnsafe<"open" | CoreError>(), closed: false, ping: () => {} };
        opens.push(opening);
        const said = yield* Deferred.await(opening.stream);
        if (said instanceof CoreError) return yield* Effect.fail(said);
        const queue = yield* Queue.unbounded<Uint8Array | null>();
        yield* Effect.addFinalizer(() => Effect.sync(() => void (opening.closed = true)));
        Queue.offerUnsafe(queue, new TextEncoder().encode("retry: 3000\n\n"));
        opening.ping = () => void (opening.closed || Queue.offerUnsafe(queue, new TextEncoder().encode(": ping\n\n")));
        return { status: 200, headers: [["content-type", "text/event-stream"]], body: { take: Queue.take(queue) }, via: "direct" } as WireReply;
      });
    },
  };
  return {
    wire,
    opens,
    get resets() { return resets; },
    open: (n: number) => Deferred.doneUnsafe(opens[n]!.stream, Effect.succeed("open" as const)),
    fail: (n: number, error: CoreError) => Deferred.doneUnsafe(opens[n]!.stream, Effect.succeed(error)),
  };
}

type Exported = { name: string; spanId: string; parentSpanId?: string; status: { code: number }; at: Record<string, unknown> };

async function linked() {
  let w!: ReturnType<typeof heldOpens>;
  const s = await started(base(), 1, (host) => (w = heldOpens(host)).wire);
  const link = () => s.core.inner.stations!.link(ST)!;
  const spans = async (): Promise<Exported[]> => {
    await s.host.time.pass(EXPORT_MS + 100, 100);
    return s.host.requests
      .filter((r) => r.url.endsWith("/v1/telemetry/traces"))
      .flatMap((r) => JSON.parse(new TextDecoder().decode(r.body!)).resourceSpans[0].scopeSpans[0].spans as Exported[])
      .map((x) => ({ ...x, at: Object.fromEntries((x as unknown as { attributes: { key: string; value: Record<string, unknown> }[] }).attributes.map((a) => [a.key, Object.values(a.value)[0]])) }));
  };
  /// The first tries of the links' follows (a later try of the same follow is a `station.reconnect`, left out), as roots.
  const connects = (all: Exported[]) => all.filter((x) => x.name === "station.connect" && x.parentSpanId === undefined);
  const getsUnder = (all: Exported[], root: Exported) => all.filter((x) => x.name === "GET /admin/api/events" && x.parentSpanId === root.spanId);
  /// Two tries of one link, the one given up and the one that opened, told apart by what each says (never by order),
  /// each with its one request: the given-up one's let go of, the other's answered.
  const pair = (all: Exported[]) => {
    const roots = connects(all);
    assert.equal(roots.length, 2, JSON.stringify(roots));
    const old = roots.filter((r) => r.at["stillfail.cancelled"] === true);
    const now = roots.filter((r) => r.at["stillfail.cancelled"] === undefined);
    assert.equal(old.length, 1, JSON.stringify(roots));
    assert.equal(now.length, 1, JSON.stringify(roots));
    assert.deepEqual([old[0]!.status.code, old[0]!.at["error.type"]], [1, undefined], "given up: cancelled, no failure");
    assert.deepEqual([now[0]!.status.code, now[0]!.at["error.type"]], [1, undefined], "opened");
    const oldGets = getsUnder(all, old[0]!);
    const nowGets = getsUnder(all, now[0]!);
    assert.equal(oldGets.length, 1, JSON.stringify(oldGets));
    assert.equal(nowGets.length, 1, JSON.stringify(nowGets));
    assert.deepEqual([oldGets[0]!.status.code, oldGets[0]!.at["stillfail.interrupted"], oldGets[0]!.at["error.type"]], [2, true, "interrupted"]);
    assert.deepEqual([nowGets[0]!.status.code, nowGets[0]!.at["stillfail.interrupted"], nowGets[0]!.at["error.type"]], [1, undefined, undefined]);
  };
  return { s, w: () => w, link, spans, connects, getsUnder, pair };
}

test("a_link_whose_stream_opens_ends_its_root_well", async () => {
  const { s, w, link, spans, connects, getsUnder } = await linked();
  try {
    assert.equal(w().opens.length, 1);
    w().open(0);
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "online");
    const all = await spans();
    const roots = connects(all);
    assert.equal(roots.length, 1, JSON.stringify(roots));
    assert.deepEqual([roots[0]!.status.code, roots[0]!.at["error.type"], roots[0]!.at["stillfail.cancelled"]], [1, undefined, undefined]);
    const gets = getsUnder(all, roots[0]!);
    assert.equal(gets.length, 1);
    assert.deepEqual([gets[0]!.status.code, gets[0]!.at["error.type"]], [1, undefined]);
    assert.equal(w().resets, 0);
  } finally {
    s.core.close();
  }
});

test("a_link_whose_stream_fails_on_the_wire_keeps_the_wires_code", async () => {
  const { s, w, link, spans, connects, getsUnder } = await linked();
  try {
    w().fail(0, new CoreError("unreachable", "no way to the station"));
    await s.host.time.pass(100, 10);
    assert.notEqual(link().state.state, "online");
    assert.equal(link().diag?.lastErrorCode, "unreachable");
    const all = await spans();
    const roots = connects(all);
    assert.equal(roots.length, 1, JSON.stringify(roots));
    assert.deepEqual([roots[0]!.status.code, roots[0]!.at["error.type"], roots[0]!.at["stillfail.cancelled"]], [2, "unreachable", undefined]);
    const gets = getsUnder(all, roots[0]!);
    assert.equal(gets.length, 1);
    assert.deepEqual([gets[0]!.status.code, gets[0]!.at["error.type"]], [2, "unreachable"]);
    assert.equal(w().resets, 0);
  } finally {
    s.core.close();
  }
});

test("a_link_whose_stream_is_not_answered_in_time_says_timeout_and_its_request_interrupted", async () => {
  const { s, w, link, spans, connects, getsUnder } = await linked();
  try {
    await s.host.time.pass(STREAM_IDLE_MS + 100, 500);
    // As before: the way reset once, the link down for it.
    assert.equal(w().resets, 1);
    assert.equal(link().state.state, "offline");
    assert.equal(link().diag?.lastErrorCode, "timeout");
    const all = await spans();
    const roots = connects(all);
    assert.equal(roots.length, 1, JSON.stringify(roots));
    assert.deepEqual([roots[0]!.status.code, roots[0]!.at["error.type"], roots[0]!.at["stillfail.cancelled"]], [2, "timeout", undefined]);
    const gets = getsUnder(all, roots[0]!);
    assert.equal(gets.length, 1, JSON.stringify(gets));
    assert.deepEqual([gets[0]!.status.code, gets[0]!.at["stillfail.interrupted"], gets[0]!.at["error.type"]], [2, true, "interrupted"], "let go of, never a timeout");
  } finally {
    s.core.close();
  }
});

test("a_try_its_successor_took_over_from_touches_nothing_of_the_link_as_its_wait_runs_out", async () => {
  const { s, w, link, spans, pair } = await linked();
  try {
    // A workspace switched to asks its stream anew (sync.ts `refreshWorkspace`) while the first still opens.
    await s.host.time.pass(10_000, 500);
    s.core.inner.stations!.openEvents(ST, true, true);
    await s.host.time.pass(100, 10);
    assert.equal(w().opens.length, 2);
    // The first's wait runs out while the second still opens: no reset of the way the second waits on, no state.
    const before = { ...link().state };
    await s.host.time.pass(STREAM_IDLE_MS - 10_000 + 100, 500);
    assert.equal(w().resets, 0, "the successor's way is not reset");
    assert.deepEqual(link().state, before, "the link's state is the successor's");
    assert.notEqual(link().diag?.lastErrorCode, "timeout");
    assert.equal(w().opens.length, 2, "nothing more opened for it");
    w().open(1);
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "online");
    assert.equal(w().opens[1]!.closed, false);
    assert.equal(w().resets, 0);
    pair(await spans());
  } finally {
    s.core.close();
  }
});

test("a_try_given_up_as_its_successor_opens_ends_its_root_cancelled_once", async () => {
  const { s, w, link, spans, pair } = await linked();
  try {
    s.core.inner.stations!.openEvents(ST, true, true);
    await s.host.time.pass(100, 10);
    assert.equal(w().opens.length, 2);
    // The second opens first: the first, still opening, is let go of (interrupted) as it takes over.
    w().open(1);
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "online");
    // Its wait would have run out by now: nothing of it is left to. (The one open hears its keepalives meanwhile, as a
    // station's stream does, so its own silence never ends it.)
    for (let waited = 0; waited <= STREAM_IDLE_MS; waited += 10_000) {
      w().opens[1]!.ping();
      await s.host.time.pass(10_000, 500);
    }
    assert.equal(w().resets, 0);
    assert.equal(link().state.state, "online");
    assert.equal(w().opens.length, 2);
    pair(await spans());
  } finally {
    s.core.close();
  }
});

test("a_stream_open_and_serving_stays_until_the_one_asked_anew_has_opened", async () => {
  const { s, w, link, spans, connects, getsUnder } = await linked();
  try {
    w().open(0);
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "online");
    s.core.inner.stations!.openEvents(ST, true, true);
    await s.host.time.pass(10_000, 500);
    assert.equal(w().opens[0]!.closed, false, "serving while the next opens");
    assert.equal(link().state.state, "online");
    w().open(1);
    await s.host.time.pass(100, 10);
    assert.equal(w().opens[0]!.closed, true, "handed over");
    assert.equal(w().opens[1]!.closed, false);
    assert.equal(w().resets, 0);
    const all = await spans();
    const roots = connects(all);
    assert.equal(roots.length, 2, JSON.stringify(roots));
    for (const r of roots) {
      assert.deepEqual([r.status.code, r.at["stillfail.cancelled"], r.at["error.type"]], [1, undefined, undefined]);
      assert.equal(getsUnder(all, r).length, 1);
    }
  } finally {
    s.core.close();
  }
});

test("a_follow_waiting_to_try_again_as_its_successor_waits_in_turn_leaves_the_successors_wait_alone", async () => {
  const { s, w, link } = await linked();
  // What each follow's wait is told as it ends (sync.ts `freshBackoff`), as the station's freshness counts it; put back
  // however the test ends.
  const told: { station: string; waitMs: number }[] = [];
  const onBackoff = FreshWatch.prototype.onBackoff;
  try {
    FreshWatch.prototype.onBackoff = function (this: FreshWatch, station: string, waitMs: number, seldom: boolean): void {
      told.push({ station, waitMs });
      return onBackoff.call(this, station, waitMs, seldom);
    };
    // Answered but busy, try after try (still there: `error`, never `offline`, so a stream is still asked of it), until it
    // waits longer than a try may take to open (RECONNECT_MAX_MS, or OFFLINE_RETRY_MS as the cloud says it is not online).
    for (let n = 0; ; n++) {
      w().fail(n, new CoreError("station", "the station is busy; try again shortly", 503));
      await s.host.time.pass(100, 10);
      assert.equal(w().opens.length, n + 1);
      const waitMs = link().diag!.retryWaitMs!;
      if (waitMs > STREAM_IDLE_MS + 5_000) break;
      assert.ok(n < 8, `waits ${waitMs} ms after ${n + 1} tries`);
      await s.host.time.pass(waitMs + 100, 100);
    }
    assert.equal(link().state.state, "error");
    const first = w().opens.length;
    const firstAt = link().diag!.retryAt!;
    // Asked anew as it waits (sync.ts `refreshWorkspace`: the stream of a workspace switched to, its handover kept), its
    // successor's try timing out a second before the first's wait ends.
    await s.host.time.pass(firstAt - STREAM_IDLE_MS - 1_000 - s.host.nowMs(), 500);
    told.length = 0;
    s.core.inner.stations!.openEvents(ST, true, true);
    await s.host.time.pass(100, 10);
    assert.equal(w().opens.length, first + 1, "the successor tries");
    await s.host.time.pass(firstAt - 500 - s.host.nowMs(), 100);
    assert.equal(w().resets, 1, "the successor's own try timed out");
    assert.equal(link().diag?.lastErrorCode, "timeout");
    const waiting = { ...link().diag! };
    const state = { ...link().state };
    assert.ok(waiting.retryAt !== null && waiting.retryAt > firstAt + 100, JSON.stringify(waiting));
    assert.deepEqual(told, []);
    // The first's wait ends inside the successor's: nothing of it shows, and nothing of it is counted.
    await s.host.time.pass(firstAt + 100 - s.host.nowMs(), 100);
    assert.deepEqual([link().diag?.retryAt, link().diag?.retryWaitMs], [waiting.retryAt, waiting.retryWaitMs], "the successor's wait still shown");
    assert.deepEqual(told, [], "no wait of the first counted");
    assert.deepEqual(link().state, state);
    assert.equal(w().opens.length, first + 1, "the first tries no more");
    assert.equal(w().resets, 1);
    // The successor tries again when its own wait ends, and its wait is the one counted.
    await s.host.time.pass(waiting.retryAt! - 200 - s.host.nowMs(), 100);
    assert.equal(w().opens.length, first + 1);
    await s.host.time.pass(300, 10);
    assert.equal(w().opens.length, first + 2, "the successor tries again on time");
    // Read through its declared type: the deepEqual(told, []) assertions above narrowed `told` to never[].
    const counted: { station: string; waitMs: number }[] = told;
    assert.equal(counted.length, 1, JSON.stringify(counted));
    assert.equal(counted[0]!.station, ST);
    assert.ok(counted[0]!.waitMs >= waiting.retryWaitMs! && counted[0]!.waitMs <= waiting.retryWaitMs! + 300, JSON.stringify(counted));
  } finally {
    FreshWatch.prototype.onBackoff = onBackoff;
    s.core.close();
  }
});

test("a_follow_waiting_briefly_as_its_successor_is_asked_shows_and_counts_none_of_its_wait", async () => {
  const { s, w, link } = await linked();
  // What each follow's wait is told as it ends (sync.ts `freshBackoff`); put back however the test ends.
  const told: { station: string; waitMs: number }[] = [];
  const onBackoff = FreshWatch.prototype.onBackoff;
  try {
    FreshWatch.prototype.onBackoff = function (this: FreshWatch, station: string, waitMs: number, seldom: boolean): void {
      told.push({ station, waitMs });
      return onBackoff.call(this, station, waitMs, seldom);
    };
    // Answered but busy once: still there (`error`), waiting a short while to try again.
    w().fail(0, new CoreError("station", "the station is busy; try again shortly", 503));
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "error");
    const firstAt = link().diag!.retryAt!;
    assert.ok(firstAt !== null && link().diag!.retryWaitMs! < STREAM_IDLE_MS, JSON.stringify(link().diag));
    const misses = link().diag!.misses;
    // Asked anew half a second into that wait (sync.ts `refreshWorkspace`), its successor's request not answered yet.
    await s.host.time.pass(400, 10);
    told.length = 0;
    s.core.inner.stations!.openEvents(ST, true, true);
    await s.host.time.pass(100, 10);
    assert.equal(w().opens.length, 2, "the successor asks");
    assert.deepEqual([link().diag?.retryAt, link().diag?.retryWaitMs], [null, null], "the first's wait shows no more as its successor takes over");
    assert.deepEqual([link().diag?.misses, link().diag?.lastErrorCode, link().state.state], [misses, "station", "error"], "what it said of the link stays");
    // Past when the first would have tried again: it tries no more, shows and counts nothing.
    await s.host.time.pass(firstAt + 1_000 - s.host.nowMs(), 100);
    assert.equal(w().opens.length, 2, "the first tries no more");
    assert.deepEqual([link().diag?.retryAt, link().diag?.retryWaitMs], [null, null], "no wait of the first shown after its time");
    assert.deepEqual(told, [], "no wait of the first counted");
    assert.equal(w().resets, 0);
    // The successor still opens as ever.
    w().open(1);
    await s.host.time.pass(100, 10);
    assert.equal(link().state.state, "online");
    assert.deepEqual([link().diag?.retryAt, link().diag?.retryWaitMs, link().diag?.misses], [null, null, 0]);
    assert.equal(w().opens[1]!.closed, false);
    assert.equal(w().opens.length, 2);
    assert.deepEqual(told, []);
  } finally {
    FreshWatch.prototype.onBackoff = onBackoff;
    s.core.close();
  }
});
