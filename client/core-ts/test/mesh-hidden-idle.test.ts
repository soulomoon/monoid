// A station a hidden page still holds goes idle to the mesh (`mesh-wire.ts` `isStationIdle`, `Attend.shownNow`): every
// window hidden, not merely out of focus, and nothing on the wire. Run on the simulated network and its clock, through
// the core's own `meshEnv` and `MeshWire`, as the app's endpoint (it takes `PAIR_ALPN`, so its home relays stay).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Scope } from "effect";
import { Attend } from "../src/attend.ts";
import { parseAttend, type FocusCall } from "../src/attend-parse.ts";
import type { Inner } from "../src/core.ts";
import { holdLanguage } from "../src/i18n.ts";
import { HOT_RELAYS, HOT_SETTLE_MS, IDLE_HOT_RELAYS, IDLE_TICK_MS, Mesh, ON_DEMAND_IDLE_BG_MS, TICK_MS, type CredentialSource } from "../src/mesh.ts";
import { TRACES } from "../src/route.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { IDLE_GRACE_MS, isStationIdle, MeshWire, meshEnv, transfer } from "../src/station/mesh-wire.ts";
import { BULK, NO_HEDGE, READS } from "../src/station/requests.ts";
import { readAll } from "../src/station/wire.ts";
import { Status } from "../src/status.ts";
import { FakeHost } from "../src/testing.ts";
import { Tracer } from "../src/trace.ts";
import { Wakes } from "../src/wake.ts";
import { Station } from "./mesh-station.ts";
import { SimNet, SimTime } from "./sim-iroh.ts";
import { seeds } from "./sim-seeds.ts";
import { run } from "./run.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const focus = (v: J): FocusCall => (parseAttend("client.focus", v) as { focus: FocusCall }).focus;
const grants: CredentialSource = () => Effect.succeed({ credential: "ok", also: null });

/// One run: a device's core (its `Attend`, the topics its pages hold) and mesh, a station on four relays.
type World = {
  host: FakeHost;
  time: SimTime;
  runner: Runner;
  attend: Attend;
  topics: { topic: string; station: string }[];
  mesh: Mesh;
  wire: MeshWire;
  station: Station;
  addr: string;
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  /// What the core does as the UIs say where they are (`attention.ts` `inView`, then `sync.ts` `focusMoved`).
  told(): void;
};

async function world(seed: number): Promise<World> {
  const time = new SimTime();
  const net = new SimNet(time.clock, seed);
  const host = Object.assign(new FakeHost(time), { appKeys: true });
  const runner = new Runner(time.clock);
  const run = <A, E>(effect: Effect.Effect<A, E>) => time.settle(runner.run(effect));
  const relays = ["r0", "r1", "r2", "r3"].map((r, i) => net.relay(`https://${r}.relay.test/`, { device: { ms: 10 * (i + 1) }, station: { ms: 10 * (i + 1) } }));
  const station = await time.settle(Station.on(relays[0]!, relays.slice(1), net.world()));
  const addr = `w/${station.id()}`;
  const attend = await run(Attend.load(host));
  const topics: { topic: string; station: string }[] = [];
  let mesh: Mesh | null = null;
  let wire!: MeshWire;
  const inner = {
    meshNow: () => mesh,
    host,
    runner,
    tracer: new Tracer(host, runner, 1, TRACES),
    wakes: new Wakes(),
    data: { get: () => undefined },
    attention: { attend },
    store: { liveTopics: () => topics, inUse: () => true },
  } as unknown as Inner;
  const iroh = net.iroh({ relayControls: true });
  const e = meshEnv(inner, iroh, (a) => wire.isActive(a, host.nowMs()));
  mesh = await run(Mesh.make({ ...e, prepare: undefined, linked: undefined, lookup: false }, relays));
  const made = mesh;
  const status = new Status(host, runner);
  wire = new MeshWire({ mesh: () => Effect.succeed(made), meshNow: () => made, credentials: () => grants, relays: () => [], status: () => status });
  return {
    host, time, runner, attend, topics, mesh: made, wire, station, addr, run,
    told: () => {
      made.setBackground(!attend.shownNow());
      made.refreshIdle();
    },
  };
}

/// Each seed's run, closed after.
function sim(name: string, body: (w: World) => Promise<void>) {
  test(name, async () => {
    for (const seed of seeds()) {
      const w = await world(seed);
      try {
        await body(w);
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        error.message = `${name} on seed ${seed}:\n${error.message}`;
        throw error;
      } finally {
        await w.run(w.mesh.close());
        await w.station.close();
        w.runner.shutdown();
      }
    }
  });
}

test("what keeps a station active until its reply is read: a request that keeps it active but an event stream (station_activity.pion request_is_transfer)", () => {
  const h = (method: string, headers: [string, string][] = []) => ({ method, path: "/x", headers });
  assert.equal(transfer(h("GET", [[BULK, "1"]])), true, "a download asked in the foreground");
  assert.equal(transfer(h("GET")), true, "a preview's stream, a plain GET asked in the foreground");
  assert.equal(transfer(h("GET", [[BULK, "1"], [NO_HEDGE, "1"]])), false, "a bulk read kept up in the background");
  assert.equal(transfer(h("POST")), true, "an upload's part, a write");
  assert.equal(transfer(h("PUT", [[NO_HEDGE, "1"]])), true, "a write all the same");
  assert.equal(transfer(h("POST", [[NO_HEDGE, "1"], [READS, "1"]])), false, "a POST that only reads, kept up");
  assert.equal(transfer(h("GET", [["Accept", "text/event-stream"]])), false, "an event stream: only its opening counts");
});

/// A core with one held chat topic of `addr` and only its Attend: whether the mesh takes the station as idle.
async function idleOf(addr: string) {
  const host = new FakeHost();
  const attend = await run(Attend.load(host));
  const inner = { attention: { attend }, store: { liveTopics: () => [{ topic: "chat", station: addr }], inUse: () => true } } as unknown as Inner;
  return { attend, idle: () => isStationIdle(inner, addr) };
}

test("a window that never said whether it is in view counts as looking; only every window said hidden lets the held topics go", async () => {
  const addr = "w/st";
  // 1. First report with no `visible` at all: unknown, looking.
  const a = await idleOf(addr);
  a.attend.focus(1, focus({ focused: false, workspace: "w" }));
  assert.equal(a.attend.shownNow(), true);
  assert.equal(a.idle(), false, "first report without visible: the held chat keeps it active");
  // 2. Then said hidden outright: idle.
  a.attend.focus(1, focus({ visible: false }));
  assert.equal(a.attend.shownNow(), false);
  assert.equal(a.idle(), true, "said hidden: what it holds keeps nothing active");
  // 3. Another window that never said: looking again.
  a.attend.focus(1, focus({ window: 1, workspace: "w" }));
  assert.equal(a.attend.shownNow(), true);
  assert.equal(a.idle(), false, "another window still unknown keeps it active");
  a.attend.focus(1, focus({ window: 1, visible: false }));
  assert.equal(a.idle(), true, "both said hidden");
  a.attend.focus(1, focus({ window: 1, visible: true, focused: false }));
  assert.equal(a.idle(), false, "in view, out of focus: active");
});

const chatOf = (w: World) => ({ station: w.addr, thread: 7, end: true });
/// The station's main link's open relay paths (the peer's hot paths), apart from the endpoint's home relays.
const hotPaths = (w: World) => w.mesh.current(w.addr)!.conn.paths().length;
const homeRelays = (w: World) => w.mesh.endpoint().relayStatus().length;

sim("every window hidden: a station a hidden chat page holds narrows to one hot path and a 30s tick, and wakes as shown", async (w) => {
  w.attend.focus(1, focus({ visible: true, focused: true, chat: chatOf(w), workspace: "w" }));
  w.topics.push({ topic: "chat", station: w.addr }, { topic: "live", station: w.addr });
  w.told();
  await w.run(w.mesh.link(w.addr, grants));
  // (its event stream, open all along (`requests.ts` `stream`): it keeps it active only for the grace after it opened)
  const events = w.runner.child();
  await w.run(Effect.provideService(w.wire.request(StationAddr.parse(w.addr), { method: "GET", path: "/admin/api/events/hold", headers: [["accept", "text/event-stream"]] }, new Uint8Array()), Scope.Scope, events.scope));
  await w.time.pass(Math.max(HOT_SETTLE_MS, IDLE_GRACE_MS) + 2 * TICK_MS);
  assert.equal(hotPaths(w), HOT_RELAYS, "shown, it keeps the active budget");

  // Out of focus but still in view: active as before.
  w.attend.focus(1, focus({ focused: false }));
  w.told();
  await w.time.pass(IDLE_TICK_MS);
  assert.equal(hotPaths(w), HOT_RELAYS, "a window out of focus but in view keeps it active");

  w.attend.focus(1, focus({ visible: false }));
  w.told();
  assert.equal(w.attend.shownNow(), false);
  await w.time.pass(IDLE_TICK_MS);
  assert.equal(hotPaths(w), IDLE_HOT_RELAYS, "hidden 30s: one hot relay path to the peer");
  assert.equal(homeRelays(w), 4, "the endpoint keeps every home relay (it takes PAIR_ALPN)");
  const link = w.mesh.current(w.addr)!;
  const before = link.controlAnswers();
  await w.time.pass(IDLE_TICK_MS);
  assert.ok(link.controlAnswers() - before <= 2, `pinged at the 30s tick, got ${link.controlAnswers() - before} in 30s`);
  assert.equal(w.mesh.current(w.addr), link, "never let go of: only narrowed");

  w.attend.focus(1, focus({ visible: true }));
  w.told();
  await w.time.pass(200);
  assert.ok(hotPaths(w) > IDLE_HOT_RELAYS, `shown again: relaxed at once, never at the next tick (${hotPaths(w)} paths)`);
  w.runner.close(events);
});

sim("hidden with a download and an upload in flight past the grace: kept active, nothing reclaimed, the transfer whole", async (w) => {
  w.attend.focus(1, focus({ visible: true, chat: chatOf(w), workspace: "w" }));
  w.topics.push({ topic: "drive", station: w.addr });
  w.told();
  const link = await w.run(w.mesh.link(w.addr, grants));
  await w.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  const down = w.runner.child();
  const up = w.runner.child();
  const at = StationAddr.parse(w.addr);
  const length = 524288;
  const reply = await w.run(Effect.provideService(w.wire.request(at, { method: "GET", path: `/admin/api/part?length=${length}&type=application/octet-stream`, headers: [[BULK, "1"]] }, new Uint8Array()), Scope.Scope, down.scope));
  const first = await w.run(reply.body.take);
  await w.run(Effect.provideService(w.wire.request(at, { method: "POST", path: "/uploads/parts?id=u&name=f&size=3&offset=0&type=application/json", headers: [] }, new Uint8Array([1, 2, 3])), Scope.Scope, up.scope));

  w.attend.focus(1, focus({ visible: false }));
  w.told();
  await w.time.pass(IDLE_GRACE_MS + 2 * IDLE_TICK_MS);
  assert.equal(w.wire.isActive(w.addr, w.time.now()), true, "a transfer in flight keeps it active past the grace");
  assert.equal(hotPaths(w), HOT_RELAYS, "not narrowed under a transfer");
  assert.equal(w.mesh.current(w.addr), link, "not reclaimed");
  const rest = await w.run(readAll(reply.body));
  assert.equal((first?.length ?? 0) + rest.length, length, "the download whole");
  w.runner.close(down);
  assert.equal(w.wire.isActive(w.addr, w.time.now()), true, "the upload's reply not yet let go of");
  w.runner.close(up);
  assert.equal(w.wire.isActive(w.addr, w.time.now()), false);
  await w.time.pass(HOT_SETTLE_MS + IDLE_TICK_MS + TICK_MS);
  assert.equal(hotPaths(w), IDLE_HOT_RELAYS, "both done: idle once settled");
});

sim("hidden with a preview's stream in flight (a plain GET, no bulk mark): kept at the active budget throughout, idle once read", async (w) => {
  w.attend.focus(1, focus({ visible: true, chat: chatOf(w), workspace: "w" }));
  w.topics.push({ topic: "chat", station: w.addr });
  w.told();
  const link = await w.run(w.mesh.link(w.addr, grants));
  await w.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  assert.equal(hotPaths(w), HOT_RELAYS);
  const preview = w.runner.child();
  const length = 524288;
  // (as `requests.ts` `previewStream` asks it: the method and headers the page gave, no wire marks)
  const reply = await w.run(Effect.provideService(w.wire.request(StationAddr.parse(w.addr), { method: "GET", path: `/admin/api/part?length=${length}&type=application/octet-stream`, headers: [["accept", "*/*"]] }, new Uint8Array()), Scope.Scope, preview.scope));
  const first = await w.run(reply.body.take);
  w.attend.focus(1, focus({ visible: false }));
  w.told();
  for (let at = 0; at < IDLE_GRACE_MS + 2 * IDLE_TICK_MS; at += TICK_MS) {
    await w.time.pass(TICK_MS);
    assert.equal(hotPaths(w), HOT_RELAYS, `the preview's stream still read at +${at + TICK_MS}ms: never narrowed`);
  }
  assert.equal(w.mesh.current(w.addr), link);
  const rest = await w.run(readAll(reply.body));
  assert.equal((first?.length ?? 0) + rest.length, length, "the stream whole");
  w.runner.close(preview);
  assert.equal(w.wire.isActive(w.addr, w.time.now()), false, "read to its end: let go of");
  await w.time.pass(HOT_SETTLE_MS + IDLE_TICK_MS + TICK_MS);
  assert.equal(hotPaths(w), IDLE_HOT_RELAYS, "idle once settled");
});

sim("hidden with a preview answered as an event stream to accept */*: held no longer than its opening", async (w) => {
  w.attend.focus(1, focus({ visible: true, chat: chatOf(w), workspace: "w" }));
  w.topics.push({ topic: "chat", station: w.addr });
  w.told();
  await w.run(w.mesh.link(w.addr, grants));
  await w.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  const preview = w.runner.child();
  // (a preview page's own server-sent events: asked with `accept: */*`, answered `content-type: text/event-stream`)
  const reply = await w.run(Effect.provideService(w.wire.request(StationAddr.parse(w.addr), { method: "GET", path: "/admin/api/events/hold", headers: [["accept", "*/*"]] }, new Uint8Array()), Scope.Scope, preview.scope));
  assert.equal(reply.headers.find(([k]) => k === "content-type")?.[1], "text/event-stream");
  w.attend.focus(1, focus({ visible: false }));
  w.told();
  await w.time.pass(IDLE_GRACE_MS + TICK_MS);
  assert.equal(w.wire.isActive(w.addr, w.time.now()), false, "open still, but an event stream: let go of as its head came");
  await w.time.pass(HOT_SETTLE_MS + IDLE_TICK_MS + TICK_MS);
  assert.equal(hotPaths(w), IDLE_HOT_RELAYS, "the stream still open, idle all the same");
  w.runner.close(preview);
});

sim("two windows: one hidden, the other in view, keeps the station active", async (w) => {
  w.attend.focus(1, focus({ window: 0, visible: true, chat: chatOf(w), workspace: "w" }));
  w.attend.focus(1, focus({ window: 1, visible: true, workspace: "w" }));
  w.topics.push({ topic: "chat", station: w.addr });
  w.told();
  await w.run(w.mesh.link(w.addr, grants));
  await w.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  w.attend.focus(1, focus({ window: 0, visible: false }));
  w.told();
  assert.equal(w.attend.shownNow(), true);
  await w.time.pass(2 * IDLE_TICK_MS);
  assert.equal(hotPaths(w), HOT_RELAYS, "another window in view: what the hidden one holds still counts");
  w.attend.focus(1, focus({ window: 1, closed: true }));
  w.told();
  await w.time.pass(IDLE_TICK_MS);
  assert.equal(hotPaths(w), IDLE_HOT_RELAYS, "the last in view closed: idle");
});

sim("Hub carries it, no lease: hidden 30s leaves no P2P link, and the next to ask dials again", async (w) => {
  w.attend.focus(1, focus({ visible: true, chat: chatOf(w), workspace: "w" }));
  w.topics.push({ topic: "chat", station: w.addr });
  w.told();
  await w.run(w.mesh.link(w.addr, grants));
  w.mesh.setOnDemand(w.addr, true);
  w.attend.focus(1, focus({ visible: false }));
  w.told();
  await w.time.pass(ON_DEMAND_IDLE_BG_MS + 1);
  assert.equal(w.mesh.isStandby(w.addr), true, "let go of into standby");
  assert.equal(w.mesh.ways(w.addr).length, 0, "no P2P link left");
  assert.equal(w.mesh.current(w.addr), null);

  w.attend.focus(1, focus({ visible: true }));
  w.told();
  const again = await w.run(w.mesh.link(w.addr, grants));
  assert.equal(w.mesh.current(w.addr), again, "shown and asked: dialled at once");
});

sim("daily traffic follows live scope order through a drop during counting, redial and release", async ({ mesh, addr, station, host, run }) => {
  const peer = station.id();
  const other = `nested/scope/${peer}`;
  const first = await run(mesh.link(addr, grants));
  const second = await run(mesh.link(other, grants));
  const bare = await run(mesh.link(peer, grants));
  mesh.today(addr);
  host.advance(86_400_000);
  const order: string[] = [];
  let drop = true;
  first.uncounted = () => {
    order.push("first");
    if (drop) {
      drop = false;
      mesh.dropLink(other);
    }
    return [1, 2];
  };
  second.uncounted = () => { order.push("dropped"); return [10, 20]; };
  bare.uncounted = () => { order.push("bare"); return [100, 200]; };
  assert.deepEqual(mesh.today("missing"), [0, 0]);
  assert.equal(order.length, 0);
  assert.deepEqual(mesh.today(peer), [111, 222]);
  assert.deepEqual(order, ["first", "dropped", "bare"], "counted once as it dropped, then skipped");

  const again = await run(mesh.link(other, grants));
  assert.notEqual(again, second);
  again.uncounted = () => { order.push("again"); return [10, 20]; };
  order.length = 0;
  const before = mesh.today(other);
  assert.deepEqual(order, ["first", "bare", "again"], "reinserted at the end");
  host.advance(86_400_000);
  assert.deepEqual(mesh.net(addr)?.today, [111, 222]);
  assert.ok(before[0] >= 222 && before[1] >= 444);
  mesh.setOnDemand(other, true);
  await run(mesh.release(other));
  assert.equal(mesh.current(other), null);
  assert.equal(mesh.isOnDemand(other), true);
  order.length = 0;
  mesh.today(other);
  assert.deepEqual(order, ["first", "bare"]);
});

sim("a count reads the station's links as they stood: one dropped, redialled or added by a callback waits for the next", async ({ mesh, addr, station, host, run, runner }) => {
  const peer = station.id();
  const other = `nested/scope/${peer}`;
  const added = `added/${peer}`;
  const first = await run(mesh.link(addr, grants));
  const second = await run(mesh.link(other, grants));
  const bare = await run(mesh.link(peer, grants));
  mesh.today(addr);
  host.advance(86_400_000);
  const order: string[] = [];
  let once = true;
  first.uncounted = () => {
    order.push("first");
    if (once) {
      once = false;
      // Empty the rest of the station and fill it again, the dials begun but not ended.
      mesh.dropLink(other);
      mesh.dropLink(peer);
      runner.fork(mesh.link(added, grants));
      runner.fork(mesh.link(peer, grants));
    }
    return [1, 2];
  };
  second.uncounted = () => { order.push("dropped"); return [10, 20]; };
  bare.uncounted = () => { order.push("bare"); return [100, 200]; };
  assert.deepEqual(mesh.today(peer), [111, 222]);
  assert.deepEqual(order, ["first", "dropped", "bare"], "each gone link counted once as it went, none read after");
  const fresh = await run(mesh.link(added, grants));
  const again = await run(mesh.link(peer, grants));
  assert.notEqual(again, bare);
  fresh.uncounted = () => { order.push("added"); return [0, 0]; };
  again.uncounted = () => { order.push("again"); return [0, 0]; };
  order.length = 0;
  mesh.today(peer);
  assert.deepEqual(order, ["first", "added", "again"], "the next count reads them in their new order");
});
