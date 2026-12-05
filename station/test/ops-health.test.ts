import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import {
  LOOP_LAG_RESOLUTION_MS,
  computeMeshReachable,
  healthOf,
  loopLagFromHistogram,
  pickProbeTargets,
  workingOf,
  type Health,
  type ProbeCandidate,
} from "../src/ops/health.ts";

test("LOOP_LAG_RESOLUTION_MS stays at 50ms to preserve 20Hz wakeup budget and heldMaxMs comparability", () => {
  assert.equal(LOOP_LAG_RESOLUTION_MS, 50);
});

test("loopLagFromHistogram subtracts resolution baseline so idle p50Ms is 0 while sub-50ms excess lag stays observable", () => {
  const empty = loopLagFromHistogram({ count: 0, max: Number.MIN_SAFE_INTEGER, percentile: () => 0 }, 10_000);
  assert.deepEqual(empty, { p50Ms: 0, p99Ms: 0, maxMs: 0, samples: 0, windowMs: 10_000 });

  // Node monitorEventLoopDelay({ resolution: 50 }) reports ~50ms intervals when idle -> 0ms excess lag.
  const idle = loopLagFromHistogram(
    {
      count: 200,
      max: 50_400_000,
      percentile: (p) => (p === 50 ? 50_100_000 : p === 99 ? 50_300_000 : 0),
    },
    10_000,
  );
  assert.deepEqual(idle, { p50Ms: 0, p99Ms: 0, maxMs: 0, samples: 200, windowMs: 10_000 });

  // Sub-50ms excess lag (54ms p50, 68ms p99, 92.4ms max -> 4ms / 18ms / 42ms excess).
  const populated = loopLagFromHistogram(
    {
      count: 200,
      max: 92_400_000,
      percentile: (p) => (p === 50 ? 54_200_000 : p === 99 ? 68_200_000 : 0),
    },
    10_012,
  );
  assert.deepEqual(populated, { p50Ms: 4, p99Ms: 18, maxMs: 42, samples: 200, windowMs: 10_012 });

  // Sanity check against real Node monitorEventLoopDelay
  const real = monitorEventLoopDelay({ resolution: LOOP_LAG_RESOLUTION_MS });
  real.enable();
  const snap = loopLagFromHistogram(real, 100);
  real.disable();
  assert.ok(snap.p50Ms >= 0 && snap.p99Ms >= snap.p50Ms && snap.maxMs >= snap.p99Ms);
  assert.equal(snap.windowMs, 100);
});

test("computeMeshReachable distinguishes local front detachment and outbound describe probe results from presenceOnline", () => {
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: true, relayConflict: false, peerProbe: null }), true);
  assert.equal(computeMeshReachable({ front: "reconnecting", frontAttached: true, relayConflict: false, peerProbe: null }), false);
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: false, relayConflict: false, peerProbe: null }), false);
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: true, relayConflict: true, peerProbe: null }), false);
  // Outbound describe fails immediately on local front part(client_id) detachment; also reflects peer dial failure diagnostically.
  assert.equal(
    computeMeshReachable({
      front: "ok",
      frontAttached: true,
      relayConflict: false,
      peerProbe: { ok: false, checkedAt: 1000, peer: "peer-1", error: "peer describe timed out" },
    }),
    false,
  );
  assert.equal(
    computeMeshReachable({
      front: "ok",
      frontAttached: true,
      relayConflict: false,
      peerProbe: { ok: true, checkedAt: 1000, peer: "peer-1", rttMs: 14 },
    }),
    true,
  );
});

test("pickProbeTargets accepts real cloud peer shape without online field, prioritizes live peers, and filters guest/offline/self/cameHere", () => {
  // Real cloud membership peers (`cloud/src/directory/sockets.ts`) only carry `{ id, name, version }` (no `online` field).
  const cloudPeers = [
    { id: "self-id", name: "self", version: "0.1.12184" },
    { id: "peer-cold", name: "cold", version: "0.1.12184" },
    { id: "peer-live", name: "live", version: "0.1.12184" },
  ];
  const fromRealCloud: ProbeCandidate[] = cloudPeers.map((p) => ({
    id: p.id,
    workspace: "ws-home",
    home: true,
    live: p.id === "peer-live",
  }));
  const realRes = pickProbeTargets(fromRealCloud, "self-id", 0, 2);
  assert.equal(realRes.total, 2);
  assert.deepEqual(realRes.targets, [
    { id: "peer-live", workspace: "ws-home" },
    { id: "peer-cold", workspace: "ws-home" },
  ]);

  const candidates: ProbeCandidate[] = [
    { id: "self-id", workspace: "ws-home", home: true },
    { id: "alias-self", workspace: "ws-home", home: true },
    { id: "guest-peer", workspace: "ws-customer", home: false },
    { id: "offline-peer", workspace: "ws-home", home: true, online: false },
    { id: "peer-a", workspace: "ws-home", home: true },
    { id: "peer-a", workspace: "ws-home", home: true },
    { id: "peer-b", workspace: "ws-home", home: true },
    { id: "peer-c", workspace: "ws-home", home: true, live: true },
  ];
  const cameHere = (id: string) => id === "alias-self";
  const r0 = pickProbeTargets(candidates, "self-id", 0, 2, cameHere);
  assert.equal(r0.total, 3);
  // Live peer `peer-c` is ordered first, followed by cold peers `peer-a`, `peer-b`.
  assert.deepEqual(r0.targets, [
    { id: "peer-c", workspace: "ws-home" },
    { id: "peer-a", workspace: "ws-home" },
  ]);
  const r2 = pickProbeTargets(candidates, "self-id", 2, 2, cameHere);
  assert.equal(r2.total, 3);
  assert.deepEqual(r2.targets, [
    { id: "peer-b", workspace: "ws-home" },
    { id: "peer-c", workspace: "ws-home" },
  ]);
  assert.deepEqual(
    pickProbeTargets(
      [
        { id: "self-id", workspace: "ws-home", home: true },
        { id: "guest-peer", workspace: "ws-customer", home: false },
        { id: "offline-peer", workspace: "ws-home", home: true, online: false },
      ],
      "self-id",
      0,
      2,
    ),
    { targets: [], total: 0 },
  );
});

test("healthOf round-trips loopLag and peerProbe while staying backward-compatible", () => {
  const full: Health = {
    pid: 1234,
    updatedAt: 50_000,
    heldMaxMs: 19,
    front: "ok",
    presenceOnline: true,
    frontAttached: true,
    meshReachable: true,
    loopLag: { p50Ms: 2, p99Ms: 14, maxMs: 19, samples: 100, windowMs: 10_000 },
    peerProbe: { ok: true, checkedAt: 49_500, peer: "station-b", rttMs: 23 },
    openFds: 80,
    rssBytes: 64 * 1024 * 1024,
  };
  assert.deepEqual(healthOf(JSON.parse(JSON.stringify(full))), full);

  const legacy = {
    pid: 1234,
    updatedAt: 50_000,
    heldMaxMs: 5,
    front: "direct",
    presenceOnline: true,
  };
  assert.deepEqual(healthOf(legacy), legacy);
});

test("workingOf marks local front detachment as front despite presenceOnline, without false-red on remote peer failure", () => {
  const base: Health = {
    pid: 10,
    updatedAt: 10_000,
    heldMaxMs: 3,
    front: "ok",
    presenceOnline: true,
    frontAttached: true,
    meshReachable: true,
  };
  assert.deepEqual(workingOf({ running: true, health: base, healthAlive: true, online: true, now: 15_000 }), { is: "normal" });
  // Local front detached/reconnecting breaks presenceOnline false-green.
  assert.deepEqual(
    workingOf({ running: true, health: { ...base, frontAttached: false, meshReachable: false }, healthAlive: true, online: true, now: 15_000 }),
    { is: "front" },
  );
  assert.deepEqual(
    workingOf({ running: true, health: { ...base, front: "reconnecting", frontAttached: false, meshReachable: false }, healthAlive: true, online: true, now: 15_000 }),
    { is: "front" },
  );
  // Remote peer offline/describe failure is recorded in peerProbe/meshReachable for diagnostics without false-red frontDown.
  assert.deepEqual(
    workingOf({
      running: true,
      health: {
        ...base,
        meshReachable: false,
        peerProbe: { ok: false, checkedAt: 12_000, peer: "peer-a", error: "dial failed" },
      },
      healthAlive: true,
      online: true,
      now: 15_000,
    }),
    { is: "normal" },
  );
  assert.deepEqual(
    workingOf({
      running: true,
      health: { ...base, relayConflict: true, meshReachable: false },
      healthAlive: true,
      online: true,
      now: 15_000,
    }),
    { is: "conflict" },
  );
});
