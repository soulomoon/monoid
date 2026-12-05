// Regressions for station/link.ts across OS process freezes and post-wake races on racing (mesh) wires:
// 1. An OS freeze longer than STREAM_IDLE_MS (40 s) must not mis-kill a still-alive QUIC connection on wake.
// 2. A dead connection after a freeze must still recover within a bounded grace window even without client.wake.
// 3. A pre-wake stream (or in-flight open) that breaks right after client.wake must reopen at once (0 ms) instead of
//    sleeping RECONNECT_MS (2 s), once per wake so a genuinely broken link still backs off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Queue, type Scope } from "effect";
import { CoreError, HostError } from "../src/error.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { POST_FREEZE_IDLE_MS, POST_WAKE_HURRY_MS, RECONNECT_MS, STREAM_IDLE_MS } from "../src/station/link.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { Wake } from "../src/wake.ts";
import { base, started } from "./station-fixture.ts";

const ST = "ws/st";
const POST_FREEZE_GRACE_MS = POST_FREEZE_IDLE_MS;

type EventStream = {
  openedAt: number;
  closed: boolean;
  send: (raw: string) => void;
  fail: (message: string) => void;
  end: () => void;
};

/// A racing StationWire (like MeshWire) whose /events streams, link drops, resets, and replacements are controlled by
/// the test on TestClock. Non-stream requests delegate to HostWire on the raw FakeHost (no WakingHost wrapping).
function makeRacingWire(host: FakeHost) {
  const other = new HostWire(host);
  const streams: EventStream[] = [];
  const openTimes: number[] = [];
  let drops = 0;
  let resets = 0;
  let isStanding = false;
  let nextOpenGate: "open" | { fail: string } | { hold: Deferred.Deferred<"open" | { fail: string }> } = "open";
  let replacedWaiters: Deferred.Deferred<void>[] = [];

  const wire: StationWire = {
    races: () => true,
    standing: () => isStanding,
    reset: () => {
      resets++;
    },
    replaced: () =>
      Effect.suspend(() => {
        const d = Deferred.makeUnsafe<void>();
        replacedWaiters.push(d);
        return Deferred.await(d).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              replacedWaiters = replacedWaiters.filter((x) => x !== d);
            }),
          ),
        );
      }),
    request(station: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (n: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope> {
      const isEvents = head.headers.some(([k, v]) => k.toLowerCase() === "accept" && v.includes("text/event-stream")) && head.path.startsWith("/admin/api/events");
      if (!isEvents) return other.request(station, head, body, wrote, guard);
      return Effect.gen(function* () {
        openTimes.push(host.nowMs());
        const gate = nextOpenGate;
        nextOpenGate = "open";
        const resolved = typeof gate === "string" ? gate : "hold" in gate ? yield* Deferred.await(gate.hold) : gate;
        if (typeof resolved !== "string") return yield* Effect.fail(new CoreError("mesh", resolved.fail));
        const queue = yield* Queue.unbounded<Uint8Array | null | HostError>();
        const enc = new TextEncoder();
        const stream: EventStream = {
          openedAt: host.nowMs(),
          closed: false,
          send: (raw) => {
            if (!stream.closed) Queue.offerUnsafe(queue, enc.encode(raw));
          },
          fail: (msg) => {
            if (!stream.closed) Queue.offerUnsafe(queue, new HostError(msg));
          },
          end: () => {
            if (!stream.closed) Queue.offerUnsafe(queue, null);
          },
        };
        yield* Effect.addFinalizer(() => Effect.sync(() => { stream.closed = true; }));
        streams.push(stream);
        Queue.offerUnsafe(queue, enc.encode("retry: 3000\n\n"));
        Queue.offerUnsafe(queue, enc.encode(`event: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`));
        const take = Effect.flatMap(Queue.take(queue), (item) => (item instanceof HostError ? Effect.fail(item) : Effect.succeed(item)));
        return {
          status: 200,
          headers: [["content-type", "text/event-stream"], ["stillfail-follows", "running"]] as [string, string][],
          body: { take },
          via: "direct",
          drop: () => {
            drops++;
          },
        } as WireReply;
      });
    },
  };

  const replace = () => {
    const waiting = replacedWaiters;
    replacedWaiters = [];
    for (const d of waiting) Deferred.doneUnsafe(d, Effect.void);
  };

  return {
    wire,
    streams,
    openTimes,
    get drops() { return drops; },
    get resets() { return resets; },
    setStanding(v: boolean) { isStanding = v; },
    holdNextOpen() {
      const hold = Deferred.makeUnsafe<"open" | { fail: string }>();
      nextOpenGate = { hold };
      return {
        succeed: () => Deferred.doneUnsafe(hold, Effect.succeed("open")),
        fail: (msg: string) => Deferred.doneUnsafe(hold, Effect.succeed({ fail: msg })),
      };
    },
    failNextOpen(msg: string) {
      nextOpenGate = { fail: msg };
    },
    replace,
  };
}

async function setup() {
  let rw!: ReturnType<typeof makeRacingWire>;
  const s = await started(base(), 0, (host) => {
    rw = makeRacingWire(host);
    return rw.wire;
  });
  const link = () => s.core.inner.stations.link(ST)!;
  assert.equal((link().state as { state: string }).state, "online");
  assert.equal(rw.streams.length, 1);
  // Reset the idle timer cleanly at a known timestamp before each scenario.
  rw.streams[0]!.send(": ping\n\n");
  await s.host.time.pass(20, 10);
  assert.equal(rw.drops, 0);
  return { s, rw, link };
}

/// Simulates an OS process freeze of `freezeMs` (> STREAM_IDLE_MS) where the idle sleep wakes at `sleepStarted + freezeMs`.
/// When `earlyWake` is true, `client.wake` arrives just before the expired idle timer runs.
async function simulateFreeze(
  s: Awaited<ReturnType<typeof setup>>["s"],
  rw: Awaited<ReturnType<typeof setup>>["rw"],
  freezeMs: number,
  earlyWake = false,
) {
  await s.host.time.pass(STREAM_IDLE_MS - 100, 500);
  assert.equal(rw.drops, 0, "idle timer must not have fired before the freeze jump");
  s.host.advance(freezeMs - STREAM_IDLE_MS);
  if (earlyWake) {
    s.core.inner.wakes.wake(new Wake(s.host.nowMs(), freezeMs, false, false));
  }
  await s.host.time.pass(100, 100);
}

test("case 1: freeze 45s-120s with live QUIC and late client.wake preserves connection with 0 drops", async () => {
  for (const freezeMs of [45_000, 90_000, 120_000]) {
    const { s, rw, link } = await setup();
    try {
      const beforeOpens = rw.openTimes.length;
      const stream0 = rw.streams[0]!;
      // OS freeze across STREAM_IDLE_MS (40s); idle timer fires BEFORE client.wake.
      await simulateFreeze(s, rw, freezeMs, false);
      assert.equal(rw.drops, 0, `freeze ${freezeMs}ms: must not drop link immediately on unfreeze`);
      assert.equal(rw.resets, 0, `freeze ${freezeMs}ms: must not reset link immediately on unfreeze`);
      assert.equal((link().state as { state: string }).state, "online", `freeze ${freezeMs}ms: link must stay online`);
      assert.equal(stream0.closed, false, `freeze ${freezeMs}ms: existing SSE stream must stay open`);

      // client.wake arrives 20ms later, then station keepalive arrives over the surviving QUIC connection.
      await s.host.time.pass(20, 10);
      s.core.inner.wakes.wake(new Wake(s.host.nowMs(), freezeMs, false, false));
      await s.host.time.pass(50, 10);
      stream0.send(": ping\n\n");
      await s.host.time.pass(POST_FREEZE_GRACE_MS + 2_000, 500);

      assert.equal(rw.drops, 0, `freeze ${freezeMs}ms: 0 drops after keepalive`);
      assert.equal(rw.openTimes.length, beforeOpens, `freeze ${freezeMs}ms: 0 unnecessary SSE reopens`);
      assert.equal((link().state as { state: string }).state, "online");
      assert.equal(stream0.closed, false);
    } finally {
      s.core.close();
    }
  }
});

test("case 2a: freeze 90s with live QUIC and early client.wake preserves connection with 0 drops", async () => {
  const { s, rw, link } = await setup();
  try {
    const beforeOpens = rw.openTimes.length;
    const stream0 = rw.streams[0]!;
    // client.wake arrives BEFORE the expired idle timer fires after a 90s freeze.
    await simulateFreeze(s, rw, 90_000, true);
    assert.equal(rw.drops, 0, "must not drop link when idle fires after early wake");
    assert.equal((link().state as { state: string }).state, "online");
    assert.equal(stream0.closed, false);

    // Keepalive arrives 80ms after wake.
    await s.host.time.pass(80, 20);
    stream0.send(": ping\n\n");
    await s.host.time.pass(POST_FREEZE_GRACE_MS + 2_000, 500);
    assert.equal(rw.drops, 0);
    assert.equal(rw.openTimes.length, beforeOpens);
    assert.equal((link().state as { state: string }).state, "online");
  } finally {
    s.core.close();
  }
});

test("case 2b: freeze ending inside 40s-43s slack window with early client.wake preserves live connection", async () => {
  const { s, rw, link } = await setup();
  try {
    const beforeOpens = rw.openTimes.length;
    const stream0 = rw.streams[0]!;
    // Quiet for 39.8s, then client.wake arrives (away 20s), then the 40s idle timer fires 200ms later (within 3s slack).
    await s.host.time.pass(STREAM_IDLE_MS - 200, 500);
    s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 20_000, false, false));
    await s.host.time.pass(250, 50);
    assert.equal(rw.drops, 0, "recent wake must grant post-wake grace even when elapsed <= 43s");
    assert.equal((link().state as { state: string }).state, "online");
    assert.equal(stream0.closed, false);

    stream0.send(": ping\n\n");
    await s.host.time.pass(POST_FREEZE_GRACE_MS + 2_000, 500);
    assert.equal(rw.drops, 0);
    assert.equal(rw.openTimes.length, beforeOpens);
  } finally {
    s.core.close();
  }
});

test("case 3: freeze 90s with dead QUIC and client.wake (early or late) recovers immediately on replace or error", async () => {
  // 3a: Mesh replaces the dead link during post-freeze grace -> 0ms reopen, 0 redundant drops.
  {
    const { s, rw } = await setup();
    try {
      await simulateFreeze(s, rw, 90_000, false);
      await s.host.time.pass(20, 10);
      s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 90_000, false, false));
      await s.host.time.pass(150, 50);
      const replacedAt = s.host.nowMs();
      rw.replace();
      assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 2, 10), "must reopen immediately on wire.replaced");
      assert.equal(rw.drops, 0, "replaced link must not be dropped via lost()");
      assert.ok(rw.openTimes[1]! - replacedAt <= 20, `reopened in ${rw.openTimes[1]! - replacedAt}ms`);
    } finally {
      s.core.close();
    }
  }

  // 3b: Old QUIC fails with error during post-freeze grace after early client.wake -> 0ms reopen (no 2s sleep).
  {
    const { s, rw } = await setup();
    try {
      await simulateFreeze(s, rw, 90_000, true);
      const failedAt = s.host.nowMs();
      rw.streams[0]!.fail("connection lost");
      assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 2, 10), "must reopen immediately, not wait RECONNECT_MS");
      assert.equal(rw.drops, 0, "error during grace must not call lost()");
      assert.ok(rw.openTimes[1]! - failedAt < 100, `expected 0ms reopen, waited ${rw.openTimes[1]! - failedAt}ms`);
    } finally {
      s.core.close();
    }
  }

  // 3c: Old QUIC silently hangs after freeze + client.wake (neither replaced nor failed) -> drops at POST_FREEZE_IDLE_MS and reopens in 0ms.
  {
    const { s, rw } = await setup();
    try {
      await simulateFreeze(s, rw, 90_000, false);
      const unfrozeAt = s.host.nowMs();
      await s.host.time.pass(20, 10);
      s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 90_000, false, false));
      assert.ok(await s.host.time.passUntil(POST_FREEZE_GRACE_MS + 500, () => rw.openTimes.length === 2, 50), "silent dead stream must recover at end of grace");
      const recoveredIn = rw.openTimes[1]! - unfrozeAt;
      assert.equal(rw.drops, 1);
      assert.ok(recoveredIn >= POST_FREEZE_GRACE_MS - 100 && recoveredIn <= POST_FREEZE_GRACE_MS + 200, `recovered in ${recoveredIn}ms (expected ~${POST_FREEZE_GRACE_MS}ms)`);
    } finally {
      s.core.close();
    }
  }
});

test("case 4: freeze 90s with dead QUIC and no client.wake recovers within bounded grace (not 40s)", async () => {
  const { s, rw } = await setup();
  try {
    await simulateFreeze(s, rw, 90_000, false);
    const unfrozeAt = s.host.nowMs();
    assert.equal(rw.drops, 0, "must wait grace window first");
    assert.equal(rw.openTimes.length, 1);

    // Nothing arrives and no client.wake comes (e.g. desktop sleep without shown).
    // Must drop and reopen within POST_FREEZE_GRACE_MS (8s), far sooner than another STREAM_IDLE_MS (40s).
    await s.host.time.pass(POST_FREEZE_GRACE_MS - 200, 200);
    assert.equal(rw.drops, 0, "still inside post-freeze grace");
    assert.ok(await s.host.time.passUntil(1_000, () => rw.openTimes.length === 2, 50), "must reopen at end of post-freeze grace");
    const recoveredIn = rw.openTimes[1]! - unfrozeAt;
    assert.equal(rw.drops, 1, "drops dead way once grace expires");
    assert.ok(recoveredIn >= POST_FREEZE_GRACE_MS - 100 && recoveredIn <= POST_FREEZE_GRACE_MS + 200, `recovered in ${recoveredIn}ms (expected ~${POST_FREEZE_GRACE_MS}ms, far below ${STREAM_IDLE_MS}ms)`);
  } finally {
    s.core.close();
  }
});

test("case 5: normal online stream silent for 40s (no freeze) drops immediately at 40s and waits RECONNECT_MS", async () => {
  const { s, rw } = await setup();
  try {
    const quietSince = s.host.nowMs();
    // Normal foreground time passing in small steps (no freeze).
    await s.host.time.pass(STREAM_IDLE_MS - 200, 500);
    assert.equal(rw.drops, 0, "must not drop before STREAM_IDLE_MS");
    await s.host.time.pass(300, 50);
    assert.equal(rw.drops, 1, "normal 40s silence must still drop at STREAM_IDLE_MS");
    const droppedAt = s.host.nowMs();
    assert.ok(droppedAt - quietSince <= STREAM_IDLE_MS + 200);

    // Must still wait RECONNECT_MS (2s) before reopening.
    await s.host.time.pass(RECONNECT_MS - 200, 100);
    assert.equal(rw.openTimes.length, 1, "must wait RECONNECT_MS after normal idle");
    assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 2, 50));
  } finally {
    s.core.close();
  }
});

test("post-wake 2s race: client.wake before old stream disconnects reopens in 0ms instead of sleeping RECONNECT_MS", async () => {
  for (const mode of ["failure", "eof"] as const) {
    const { s, rw } = await setup();
    try {
      await s.host.time.pass(5_000, 500);
      // client.wake fires at t=0, old stream breaks 10ms later (before Mesh replaced it).
      s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 35_000, false, false));
      await s.host.time.pass(10, 10);
      const brokeAt = s.host.nowMs();
      if (mode === "failure") rw.streams[0]!.fail("connection reset by peer");
      else rw.streams[0]!.end();

      const reopened = await s.host.time.passUntil(200, () => rw.openTimes.length === 2, 10);
      assert.equal(reopened, true, `${mode}: must reopen immediately in 0ms instead of sleeping ${RECONNECT_MS}ms`);
      const gap = rw.openTimes[1]! - brokeAt;
      assert.ok(gap < 50, `${mode}: expected ~0ms reopen after wake, got ${gap}ms`);

      // One-shot guard: if the reopened post-wake stream ALSO breaks immediately (genuinely bad connection),
      // it MUST back off by RECONNECT_MS (2s) and not tight-loop.
      const broke2At = s.host.nowMs();
      rw.streams[1]!.fail("still broken");
      await s.host.time.pass(RECONNECT_MS - 200, 100);
      assert.equal(rw.openTimes.length, 2, `${mode}: second failure without new wake must wait RECONNECT_MS`);
      assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 3, 50));
      assert.ok(rw.openTimes[2]! - broke2At >= RECONNECT_MS - 50, `${mode}: backoff gap ${rw.openTimes[2]! - broke2At}ms`);
    } finally {
      s.core.close();
    }
  }
});

test("post-wake 2s race: pre-wake in-flight stream open failing right after wake retries once in 0ms then backs off", async () => {
  const { s, rw } = await setup();
  try {
    // Drop the initial stream so a second open starts, and hold that second open in flight.
    const gate = rw.holdNextOpen();
    rw.streams[0]!.fail("drop before sleep");
    assert.ok(await s.host.time.passUntil(RECONNECT_MS + 500, () => rw.openTimes.length === 2, 50));

    // client.wake arrives while the pre-wake open is still in flight; 10ms later the pre-wake open fails.
    s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 35_000, false, false));
    await s.host.time.pass(10, 10);
    const failedAt = s.host.nowMs();
    rw.failNextOpen("post-wake still unreachable");
    gate.fail("pre-wake connection dead");

    assert.ok(await s.host.time.passUntil(200, () => rw.openTimes.length === 3, 10), "pre-wake open failure after wake must retry immediately");
    assert.ok(rw.openTimes[2]! - failedAt < 50, `expected 0ms retry, got ${rw.openTimes[2]! - failedAt}ms`);

    // The post-wake retry also failed -> must now back off by RECONNECT_MS (not loop).
    await s.host.time.pass(RECONNECT_MS - 200, 100);
    assert.equal(rw.openTimes.length, 3, "post-wake failure must back off normally");
    assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 4, 50));
  } finally {
    s.core.close();
  }
});

test("post-wake 2s race: stale wake older than POST_WAKE_HURRY_MS does not bypass RECONNECT_MS backoff", async () => {
  const { s, rw } = await setup();
  try {
    s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 35_000, false, false));
    // Stream stays alive past POST_WAKE_HURRY_MS, then breaks later.
    await s.host.time.pass(POST_WAKE_HURRY_MS + 1_000, 500);
    rw.streams[0]!.fail("later drop");
    await s.host.time.pass(RECONNECT_MS - 200, 100);
    assert.equal(rw.openTimes.length, 1, "stale wake must not skip RECONNECT_MS");
    assert.ok(await s.host.time.passUntil(500, () => rw.openTimes.length === 2, 50));
  } finally {
    s.core.close();
  }
});
