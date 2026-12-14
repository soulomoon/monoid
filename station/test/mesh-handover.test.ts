import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Clock, Effect, Fiber, Layer, Stream, SubscriptionRef } from "effect";
import { MeshLive } from "../src/mesh/mesh.ts";
import { PeerBus } from "../src/mesh/bus.ts";
import { StationKey } from "../src/cloud/key.ts";
import { Net } from "../src/jobs/load.ts";
import { AdminApi, ControlPlane, Events, Key, MeshNative, MeshSide, Own, Parts, Paths, Peers, Previous, RigSide, ScreenRegistry, StationConfig, Store, Up } from "../src/services.ts";
import type { Endpoint, Mesh } from "../src/mesh/native.ts";
import { ALPN } from "../src/mesh/serve.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { memoryMesh } from "./memory-mesh.ts";
import { StationParts } from "../src/parts.ts";
import { Store as DbStore } from "../src/store/store.ts";
import { given, settle, testClock } from "./hub-fakes.ts";

function startup(t: TestContext, bindAddr: string | undefined, congestion?: "cubic" | "bbr", scenario: { front?: boolean; failures?: number; ended?: number; store?: DbStore; clock?: Clock.Clock; peers?: PeerBus; beforePeersClose?: () => Promise<void> } = {}) {
  const original = process.env.STILLFAIL_MESH_BIND_ADDR;
  const originalFront = process.env.STILLFAIL_MESH_FRONT;
  if (bindAddr === undefined) delete process.env.STILLFAIL_MESH_BIND_ADDR;
  else process.env.STILLFAIL_MESH_BIND_ADDR = bindAddr;
  if (scenario.front) process.env.STILLFAIL_MESH_FRONT = "/front.sock";
  else delete process.env.STILLFAIL_MESH_FRONT;
  t.after(() => {
    if (original === undefined) delete process.env.STILLFAIL_MESH_BIND_ADDR;
    else process.env.STILLFAIL_MESH_BIND_ADDR = original;
    if (originalFront === undefined) delete process.env.STILLFAIL_MESH_FRONT;
    else process.env.STILLFAIL_MESH_FRONT = originalFront;
  });
  const previous = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const built = Promise.withResolvers<void>();
  const binding = Promise.withResolvers<void>();
  const accepting = Promise.withResolvers<void>();
  let calls = 0;
  let bound = 0;
  let taking = false;
  let presence = false;
  let boundCongestion: string | undefined;
  // The cloud's state as the mesh reads it once bound: a workspace, no relays, no other stations.
  // (`data`: where it keeps what the mesh keeps of the locks, mesh/person-chains.ts)
  const cloud = { state: { workspace_name: "ws" }, data: mkdtempSync(join(tmpdir(), "mesh-handover-")), relays: () => [], memberships: () => [], fullMemberships: () => [], rigIn: () => null, peersCurrent: false, listen: () => () => {}, toolCalls: null, removed: () => false };
  // The mesh it is bound on: what a test binds there too reaches it.
  const mesh = memoryMesh();
  const store = scenario.store ?? DbStore.open(":memory:");
  if (!scenario.store) t.after(() => store.close());
  let station: Endpoint | null = null;
  const inputs = Layer.mergeAll(
    Layer.succeed(MeshSide)({ beforePeersClose: scenario.beforePeersClose, net: new Net(), peers: { route: null }, outside: null, forwarded: () => false, runtimes: () => [], device: null }),
    Layer.succeed(Previous)({ pid: scenario.front ? 123 : null, gone: previous.promise, exited: exited.promise, mark: `{"pid":${process.pid}}\n` }),
    Layer.succeed(Own)({ paths: () => [] } as never),
    Layer.succeed(Peers)(scenario.peers ?? ({ attach: () => {}, detach: () => {}, close: () => {} } as never)),
    Layer.succeed(Parts)(new StationParts()),
    Layer.succeed(Paths)({ data: "", app: "" }),
    Layer.succeed(StationConfig)({ raw: () => ({ network: { congestion } }), listen: () => () => {} } as never),
    Layer.succeed(ControlPlane)({
      state: cloud,
      changes: Stream.never,
      presence: Effect.sync(() => (presence = true)).pipe(Effect.andThen(Effect.never)),
      spec: () => ({ name: "still.fail cloud", tools: false }),
      credential: () => undefined,
    } as never),
    Layer.succeed(Key)(new StationKey(Buffer.alloc(32))),
    Layer.succeed(MeshNative)({ bind: async (options: Parameters<Mesh["bind"]>[0]) => {
      calls++;
      boundCongestion = options.congestion;
      binding.resolve();
      if (calls <= (scenario.failures ?? 0)) throw new Error("port is held by the previous station");
      const endpoint = await mesh.bind(options);
      station = endpoint;
      // Its relay link never up: no real sockets or timers in this scheduling regression.
      endpoint.online = () => new Promise<void>(() => {});
      const accept = endpoint.accept.bind(endpoint);
      const ends = ++bound <= (scenario.ended ?? 0);
      endpoint.accept = () => {
        taking = true;
        accepting.resolve();
        return ends ? Promise.resolve(null) : accept();
      };
      return endpoint;
    } } as unknown as Mesh),
    Layer.succeed(Store)(store), Layer.succeed(AdminApi)(null!), Layer.succeed(Events)({ tell: () => {} } as never),
    Layer.succeed(Up)(Effect.runSync(SubscriptionRef.make(true))), Layer.succeed(ScreenRegistry)(null!),
    RigSide.layer,
  );
  const run = Effect.scoped(Effect.gen(function* () {
    yield* Layer.build(MeshLive.pipe(Layer.provide(inputs)));
    built.resolve();
    yield* Effect.never;
  }));
  const running = Effect.runFork(scenario.clock ? run.pipe(Effect.provideService(Clock.Clock, scenario.clock)) : run);
  return { previous, exited, built, binding, accepting, running, mesh, station: () => station!, calls: () => calls, taking: () => taking, presence: () => presence, congestion: () => boundCongestion };
}

test("a handover reads the existing device-build epoch while another writer holds the database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-builds-handover-"));
  const old = DbStore.open(join(dir, "station.db"));
  const next = DbStore.open(join(dir, "station.db"));
  old.deviceBuildsSince(123);
  next.db.exec("PRAGMA busy_timeout = 0");
  old.db.exec("BEGIN IMMEDIATE");
  const s = startup(t, undefined, undefined, { store: next });
  try {
    await given(s.built.promise, "mesh layer built");
    await settle();
    assert.equal(s.taking(), true, "a kept epoch needs no database write to start accepting");
    assert.equal(next.deviceBuildsSince(456), 123);
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
    old.db.exec("ROLLBACK");
    old.close(); next.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("a mesh whose first device-build write is locked starts again after the lock is released", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-builds-retry-"));
  const old = DbStore.open(join(dir, "station.db"));
  const next = DbStore.open(join(dir, "station.db"));
  next.db.exec("PRAGMA busy_timeout = 5000");
  old.db.exec("BEGIN IMMEDIATE");
  const time = testClock();
  const s = startup(t, undefined, undefined, { store: next, clock: time.clock });
  let held = true;
  try {
    await given(s.built.promise, "mesh layer built");
    await settle();
    assert.equal(s.taking(), false, "the first write is held");
    assert.equal(s.calls(), 0, "busy device-build write fails before binding a socket");
    assert.equal(next.db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000, "the usual timeout is restored");
    await time.adjust(999);
    await settle();
    assert.equal(s.calls(), 0, "no retry before the backoff");
    await time.adjust(1);
    await settle();
    assert.equal(s.calls(), 0, "no socket while the lock is held");
    assert.equal(s.taking(), false);
    old.db.exec("COMMIT"); held = false;
    await time.adjust(2_000);
    await settle();
    assert.equal(s.calls(), 1, "the mesh binds once after the lock clears");
    assert.equal(s.taking(), true, "the new mesh accepts connections after the lock clears");
    assert.ok(next.db.prepare("SELECT at FROM device_builds_since WHERE one = 1").get());
    const device = await s.mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
    try {
      const conn = await device.connect({ id: s.station().id() }, ALPN);
      await (await conn.openBi()).finish();
      assert.equal(await conn.closed(), "station stopping", "a connection reaches the recovered mesh");
    } finally { await device.close(); }
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
    if (held) old.db.exec("ROLLBACK");
    old.close(); next.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("stopping the station during mesh backoff does not bind it again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-builds-stop-"));
  const old = DbStore.open(join(dir, "station.db"));
  const next = DbStore.open(join(dir, "station.db"));
  next.db.exec("PRAGMA busy_timeout = 0");
  old.db.exec("BEGIN IMMEDIATE");
  const time = testClock();
  const s = startup(t, undefined, undefined, { store: next, clock: time.clock });
  try {
    await given(s.built.promise, "mesh layer built");
    await settle();
    assert.equal(s.calls(), 0);
    await Effect.runPromise(Fiber.interrupt(s.running));
    old.db.exec("ROLLBACK");
    await time.adjust(30_000);
    await settle();
    assert.equal(s.calls(), 0, "the retry is cancelled with the station");
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
    if (old.db.isTransaction) old.db.exec("ROLLBACK");
    old.close(); next.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("the mesh starts with its saved controller, bbr when no choice was made", async (t) => {
  for (const choice of [undefined, "bbr", "cubic"] as const) {
    const s = startup(t, undefined, choice);
    try {
      await given(s.accepting.promise, "mesh accepts connections");
      assert.equal(s.congestion(), choice ?? "bbr");
    } finally { await Effect.runPromise(Fiber.interrupt(s.running)); }
  }
});

test("a connection is served as it comes beside the others, said as its serving fails, and closed as that ends or the station stops", async (t) => {
  const lines: Line[] = [];
  hearLines((l) => void (l.at === "mesh" && l.message === "connection ended" && lines.push(l)));
  t.after(() => hearLines(null));
  const s = startup(t, undefined);
  let stopped = false;
  const stop = () => (stopped ? Promise.resolve() : ((stopped = true), Effect.runPromise(Fiber.interrupt(s.running))));
  try {
    await given(s.accepting.promise, "mesh accepts connections");
    const device = await s.mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
    t.after(() => device.close());
    // Two at once: neither waits for the other's hello.
    const [quiet, wordless] = await Promise.all([device.connect({ id: s.station().id() }, ALPN), device.connect({ id: s.station().id() }, ALPN)]);
    await quiet.openBi();
    // One whose control stream ends with no hello: its serving fails, which is said, and it is closed.
    await (await wordless.openBi()).finish();
    assert.equal(await wordless.closed(), "station stopping");
    assert.deepEqual(lines.map((l) => [l.level, l.fields]), [["INFO", { error: "Error: no credential" }]]);
    assert.equal(quiet.isClosed(), false);
    // The station stops: the one still being served is closed by it, before its endpoint is.
    await stop();
    assert.equal(await quiet.closed(), "station stopping");
    assert.equal(lines.length, 1);
  } finally { await stop(); }
});

test("a station takes its members' connections before its relay link is up, and goes online at the cloud only after", { timeout: 10_000 }, async (t) => {
  const s = startup(t, "0.0.0.0:0");
  try {
    await given(s.built.promise, "mesh layer built");
    await given(s.accepting.promise, "mesh accepts connections");
    await settle();
    assert.equal(s.presence(), false);
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
    s.previous.resolve();
  }
});

test("startup can signal ready while the old station still owns its mesh port", async (t) => {
  const s = startup(t, "0.0.0.0:4770");
  try {
    await given(s.built.promise, "mesh layer built"); // main can now signal ready, letting the launcher stop the old process.
    await settle();
    assert.equal(s.calls(), 0);
    s.previous.resolve();
    await given(s.binding.promise, "mesh bind started");
    assert.equal(s.calls(), 1);
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
  }
});

test("a station stopped during handover does not bind after its predecessor exits", async (t) => {
  const s = startup(t, "0.0.0.0:4770");
  await given(s.built.promise, "mesh layer built");
  await Effect.runPromise(Fiber.interrupt(s.running));
  s.previous.resolve();
  await settle();
  assert.equal(s.calls(), 0);
});

test("the front binds again after its predecessor releases the fixed port", async (t) => {
  const s = startup(t, "0.0.0.0:4770", undefined, { front: true, failures: 1 });
  try {
    await given(s.built.promise, "mesh layer built");
    await given(s.binding.promise, "mesh bind started");
    await settle();
    assert.equal(s.calls(), 1);
    s.previous.resolve();
    await settle();
    assert.equal(s.calls(), 1); // A timed-out handover does not mean the old process has exited.
    s.exited.resolve();
    await settle();
    assert.equal(s.calls(), 2);
    await given(s.accepting.promise, "mesh accepts connections");
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
  }
});

test("the front takes over an existing endpoint before its predecessor exits", async (t) => {
  const s = startup(t, "0.0.0.0:4770", undefined, { front: true });
  try {
    await given(s.built.promise, "mesh layer built");
    await given(s.accepting.promise, "mesh accepts connections");
    assert.equal(s.calls(), 1);
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
    s.previous.resolve();
  }
});

test("a stopped station does not retry the front's failed bind", async (t) => {
  const s = startup(t, "0.0.0.0:4770", undefined, { front: true, failures: 1 });
  await given(s.built.promise, "mesh layer built");
  await given(s.binding.promise, "mesh bind started");
  await Effect.runPromise(Fiber.interrupt(s.running));
  s.previous.resolve();
  s.exited.resolve();
  await settle();
  assert.equal(s.calls(), 1);
});

for (const bindAddr of [undefined, "0.0.0.0:0", "[::]:0"]) {
  test(`random-port mesh starts before its predecessor exits (${bindAddr ?? "default"})`, async (t) => {
    const s = startup(t, bindAddr);
    try {
      await given(s.built.promise, "mesh layer built");
      await settle();
      assert.equal(s.calls(), 1);
    } finally {
      await Effect.runPromise(Fiber.interrupt(s.running));
      s.previous.resolve();
    }
  });
}

test("MeshLive waits for the final copy while PeerBus is attached", async (t) => {
  const peers = new PeerBus({ sleep: async () => {} });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: boolean[] = [];
  const s = startup(t, undefined, undefined, { peers, beforePeersClose: async () => {
    seen.push(peers.isAttached());
    entered.resolve();
    await release.promise;
    seen.push(peers.isAttached());
  } });
  await given(s.accepting.promise, "mesh accepts connections");
  const stopping = Effect.runPromise(Fiber.interrupt(s.running));
  try {
    await Promise.race([entered.promise, stopping]);
    assert.deepEqual(seen, [true]);
  } finally {
    release.resolve();
    await stopping;
  }
  assert.deepEqual(seen, [true, true]);
  assert.equal(peers.isAttached(), false);
});

test("MeshLive shutdown closes PeerBus so post-shutdown asks fail immediately instead of waiting waitMs", async (t) => {
  let sleeps = 0;
  const peers = new PeerBus({ waitMs: 5_000, sleep: () => { sleeps++; return new Promise<void>(() => {}); } });
  const s = startup(t, undefined, undefined, { peers });
  try {
    await given(s.accepting.promise, "mesh accepts connections");
    assert.equal(peers.isAttached(), true);
    await Effect.runPromise(Fiber.interrupt(s.running));
    assert.equal(peers.isAttached(), false);
    await assert.rejects(peers.ask("a".repeat(64), { method: "describe" }), /station stopping/);
    assert.equal(sleeps, 0, "post-shutdown ask rejected immediately without entering waitMs");
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
  }
});

test("transient mesh restart detaches PeerBus without closing it so asks wait for the next bind", async (t) => {
  const time = testClock();
  const peers = new PeerBus({ waitMs: 5_000, sleep: () => new Promise<void>(() => {}) });
  let stops = 0;
  const s = startup(t, undefined, undefined, { peers, clock: time.clock, ended: 1, beforePeersClose: async () => { stops++; } });
  try {
    await given(s.built.promise, "mesh layer built");
    await settle();
    assert.equal(s.calls(), 1);
    assert.equal(peers.isAttached(), false, "detached after transient endpoint end");

    // Advance backoff so keptRunning re-binds and re-attaches a fresh transport.
    await time.adjust(1_000);
    await settle();
    assert.equal(s.calls(), 2);
    assert.equal(peers.isAttached(), true, "re-attached after keptRunning retry");
    assert.equal(stops, 0);
  } finally {
    await Effect.runPromise(Fiber.interrupt(s.running));
  }
  assert.equal(stops, 1);
});
