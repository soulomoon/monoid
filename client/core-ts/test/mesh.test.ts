// The Rust core's mesh.rs tests, ported, on a simulated network (sim-iroh.ts): a station and the client's mesh as they
// talk over iroh, each relay's lines as a test sets them, all on the test's clock. Nothing here waits for real time or
// depends on how busy the machine is: a run is the same every time its seed is (what varies: jitter, how writes are
// cut). Each test runs on the same seeds (sim-seeds.ts); a failure says its seed and network, and SIM_SEED=<seed> runs that
// one again.
// The native addon itself, the few things only it can show, at the end ("over the addon"): what it answers, never how
// long it takes.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { suite, test as register, type TestOptions } from "node:test";
import { Deferred, Effect, Fiber, Queue, Scope } from "effect";
import type { Credential } from "../src/cloud.ts";
import type { Inner } from "../src/core.ts";
import { CoreError, HostError } from "../src/error.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { HEDGE } from "../src/host.ts";
import { loadAddon, nodeIroh } from "../src/hosts/node-iroh.ts";
import { holdLanguage, t } from "../src/i18n.ts";
import type { BindOptions, Iroh, IrohConnection } from "../src/iroh.ts";
import { onARelay, ONTO_MAX_MS, ADDRESSES_KEY, BULK_SLOW_BPS, clearlyBetter, CONNECT_TIMEOUT_MS, cost, DEVICE_KEY, DIRECT, DIRECT_HOLD_MAX_MS, EXPLORE_MS, FALLBACK_ONTO_GRACE_MS, fencedOf, HANDSHAKE_RESCUE_COOLDOWN_MS, HEDGE_DIAL_MS, HEDGE_FLOOR_MS, HEDGE_MAX_MS, HOT_RELAYS, HOT_SETTLE_MS, IDLE_HOT_RELAYS, IDLE_TICK_MS, KEEP_WAYS, LAN, lossPenaltyMs, MAIN_RECOVER_MS, Mesh, MIN_STAY_MS, PING_TIMEOUT_MS, PROBE_MS, RACE_GRACE_MS, REBIND_MS,
  LONG_SLEEP_RECONNECT_RELAYS_MS, WAKE_PROBE_HEAD_START_MS, REDIAL_MAIN_MS, RELAY_QUALITY_KEY, RELAY_TOKEN_KEY, RENEW_MS, RETIRE_MS, SPEED_CRAWL_MIN_BYTES, SPEED_FRESH_MS, SPEED_KEPT_MS, SPEED_KEY, SPEED_MIN_BYTES, SPEED_SAID_MS, SPEED_SLOW_KEPT_MS, SPEED_SLOW_MIN_BYTES, SPEED_SLOW_MIN_MS, TAILNET, TALLY_EVERY_MS, TICK_MS, WAKE_HEDGE_DIAL_MS, WOKEN_ANSWER_MIN_MS, type CredentialSource, type Link } from "../src/mesh.ts";
import { claimBy, lockClaim } from "../src/lock.ts";
import { TRACES } from "../src/route.ts";
import { keptFirst } from "../src/station/calls.ts";
import { ALPN, BULK_CRAWL_MS, BULK_STALL_MS, LockUnconfirmed, MeshWire, STATION_MESH, meshEnv, presented, refusedForLock } from "../src/station/mesh-wire.ts";
import { BATCH_LINES, BULK, BULK_LANE, HUB_FALLBACK_CODE, NDJSON, NO_HEDGE, READS, WAKE } from "../src/station/requests.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { readAll, type RequestHead } from "../src/station/wire.ts";
import { FrameReader, ackFrame } from "../src/screen-frames.ts";
import { Status } from "../src/status.ts";
import { FakeHost } from "../src/testing.ts";
import { Tracer } from "../src/trace.ts";
import { hex, toJsonBytes } from "../src/util.ts";
import { PAIR_ALPN } from "../src/pair.ts";
import { Wake, WakingHost, Wakes } from "../src/wake.ts";
import { Station } from "./mesh-station.ts";
import { PATH_IDLE_MS, type RelaySpec, type SimConnection, SimNet, SimTime } from "./sim-iroh.ts";
import { seeds } from "./sim-seeds.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const addon = loadAddon() as J;
const noAddon = addon === null ? "the mesh addon is not built here" : false;
type Body = () => Promise<void> | void;
const tests: [string, TestOptions, Body][] = [];
const text = (b: Uint8Array) => new TextDecoder().decode(b);

/// One run of a simulated test: its clock, network, host, and how it waits.
type Sim = {
  time: SimTime;
  net: SimNet;
  host: FakeHost;
  wakes: Wakes;
  runner: Runner;
  /// The device's iroh on this network.
  iroh: Iroh;
  /// Moves the clock on until `p` is done.
  settle<A>(p: Promise<A>, limitMs?: number): Promise<A>;
  /// Runs `effect` on the core's runner, moving the clock on until it is done.
  run<A, E>(effect: Effect.Effect<A, E>, limitMs?: number): Promise<A>;
  /// Moves the clock on until `cond` holds (looked at after each timer); fails after `limitMs`.
  until(cond: () => boolean, limitMs?: number): Promise<void>;
  /// A station on this network.
  station(alpns?: Uint8Array[]): Promise<Station>;
  stationOn(home: string, other: string | string[]): Promise<Station>;
  stationBound(options: J): Promise<Station>;
  /// Sets a relay's lines; gives its url.
  relay(url: string, spec?: RelaySpec): string;
};

/// A test on the simulated network, run on each seed; a failure says which.
function sim(name: string, body: (s: Sim) => Promise<void>) {
  tests.push([
    name,
    {},
    async () => {
      for (const seed of seeds()) {
        const time = new SimTime();
        const net = new SimNet(time.clock, seed);
        const host = new FakeHost(time);
        const wakes = new Wakes();
        const runner = new Runner(time.clock);
        const world = net.world();
        const s: Sim = {
          time,
          net,
          host,
          wakes,
          runner,
          iroh: net.iroh(),
          settle: (p, limitMs) => time.settle(p, limitMs),
          run: (effect, limitMs) => time.settle(runner.run(effect), limitMs),
          until: (cond, limitMs = 10 * 60_000) => time.until(cond, limitMs),
          station: (alpns) => time.settle(Station.start(alpns, world)),
          stationOn: (home, other) => time.settle(Station.on(home, other, world)),
          stationBound: (options) => time.settle(Station.bound(options, world)),
          relay: (url, spec) => net.relay(url, spec),
        };
        try {
          await body(s);
        } catch (e) {
          const error = e instanceof Error ? e : new Error(String(e));
          error.message = `${name} on ${net.describe()}:\n${error.message}`;
          throw error;
        } finally {
          runner.shutdown();
        }
      }
    },
  ]);
}

/// Grants "<prefix>-1", "<prefix>-2", … and counts them.
function grants(prefix: string, count: { n: number }): CredentialSource {
  return (device) =>
    Effect.sync(() => {
      assert.equal(device.length, 64);
      count.n++;
      return { credential: `${prefix}-${count.n}`, also: null };
    });
}

/// What a test's mesh is made with: a station's protocol and the core's names for its traces, as the core's own is
/// (mesh-wire.ts `meshEnv`, core.ts), but for what it refuses by (a test that names it says so).
function env(s: Sim) {
  return { host: s.host, runner: s.runner, tracer: new Tracer(s.host, s.runner, 1, TRACES), iroh: s.iroh, wakes: s.wakes, ...STATION_MESH };
}

/// A station of its own and the device's mesh, which knows where it is.
async function setup(s: Sim, station?: Station) {
  const st = station ?? (await s.station());
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr(st.addr());
  return { mesh, station: st };
}

const head = (path: string): RequestHead => ({ method: "POST", path, headers: [["content-type", "application/json"]] });

function request(s: Sim, link: Link, h: RequestHead, body = new Uint8Array()) {
  return s.run(link.request(h, body));
}

/// A wire over `mesh`, as the core has one.
function wireOf(s: Sim, mesh: Mesh) {
  const status = new Status(s.host, s.runner);
  return new MeshWire({ mesh: () => Effect.succeed(mesh), meshNow: () => mesh, credentials: () => grants("ok", { n: 0 }), relays: () => [], status: () => status });
}

const network = (host: FakeHost) => new Wake(host.nowMs(), 0, true, false);

sim("a wake that takes the network for changed tells the program once (onNetworkWake); a check, a short sleep or one station's wake does not", async (s) => {
  let told = 0;
  const mesh = await s.run(Mesh.make({ ...env(s), onNetworkWake: () => { told++; } }, []));
  try {
    const wake = async (w: Wake) => { s.wakes.wake(w); await s.time.pass(10); };
    await wake(network(s.host));
    assert.equal(told, 1, "another network");
    await wake(new Wake(s.time.now(), LONG_SLEEP_RECONNECT_RELAYS_MS, false, false));
    assert.equal(told, 2, "a sleep of LONG_SLEEP_RECONNECT_RELAYS_MS");
    await wake(new Wake(s.time.now(), 0, false, true));
    assert.equal(told, 3, "a retry");
    await wake(new Wake(s.time.now(), 120_000, false, false));
    await wake(new Wake(s.time.now(), 10_000, false, false));
    await wake(new Wake(s.time.now(), 0, true, false, "ws/" + "ab".repeat(32)));
    assert.equal(told, 3, "a short sleep, a check of the links or one station's wake leaves the links from before it alone");
  } finally {
    await s.run(mesh.close());
  }
});

sim("an on-demand link holds a bulk body through EOF and reopens a released link", async (s) => {
  const relay = s.relay("https://192.0.2.1/");
  const station = await s.stationOn(relay, []);
  const ttl = 110;
  const mesh = await s.run(Mesh.make({
    ...env(s), iroh: s.net.iroh({ relayControls: true }),
    hotRelays: HOT_RELAYS, idleHotRelays: IDLE_HOT_RELAYS, onDemandIdleFgMs: ttl,
  }, [relay]));
  const addr = `ws/${station.id()}`;
  const wire = wireOf(s, mesh);
  mesh.addAddr(station.addr());
  mesh.setOnDemand(addr, true);

  const scope = s.runner.child();
  try {
    const link = await s.run(mesh.link(addr, grants("ok", { n: 0 })));
    const req = { method: "GET", path: "/admin/api/part?length=524288", headers: [[BULK, "1"]] as [string, string][] };
    const body = await s.run(Effect.provideService(wire.request(StationAddr.parse(addr), req, new Uint8Array()), Scope.Scope, scope.scope));
    const first = await s.run(body.body.take);
    assert.ok(first?.length);
    assert.equal(mesh.endpoint().relayStatus().length, 1);
    await s.time.pass(ttl * 2);
    assert.equal(mesh.current(addr), link, "the bulk reply body keeps its lease after the head");
    assert.equal(mesh.busy(addr), true);
    const rest = await s.run(readAll(body.body));
    assert.equal(first.length + rest.length, 524288);
    assert.equal(mesh.busy(addr), false, "EOF releases the lease while the caller's scope is still open");

    const health = s.runner.fork(mesh.healthChange(addr, true));
    const replaced = s.runner.fork(mesh.replaced(addr, link));
    await s.time.pass(ttl + 1);
    assert.equal(mesh.isStandby(addr), true);
    assert.equal(mesh.net(addr), null);
    assert.equal(mesh.ways(addr).length, 0);
    await s.until(() => mesh.endpoint().relayStatus().length === 0, 1000);
    await s.until(() => station.conns.every((conn) => conn.closeReason() !== null), 1000);
    assert.equal(health.pollUnsafe(), undefined, "release leaves health observers waiting");
    assert.equal(replaced.pollUnsafe(), undefined, "release leaves replacement observers waiting");

    const dialled = station.conns.length;
    const pings = station.grants.length;
    s.wakes.wake(network(s.host));
    await s.time.pass(IDLE_TICK_MS + TICK_MS);
    assert.equal(station.conns.length, dialled, "a released address is absent on network wake");
    assert.equal(station.grants.length, pings, "a released address no longer has steered wires");

    const got = await request(s, link, head("/after-release"));
    assert.equal(got.status, 200, "a caller already holding the old link can still send");
    got.cancel();
    assert.notEqual(mesh.current(addr), link);
    assert.equal(mesh.isStandby(addr), false);
    assert.equal(replaced.pollUnsafe(), undefined);
  } finally {
    s.runner.close(scope);
    await s.run(mesh.close());
    await station.close();
  }
});

sim("a duplex keeps its lease after response EOF until the outbound half closes", async (s) => {
  const station = await s.station();
  const ttl = 100;
  const mesh = await s.run(Mesh.make({ ...env(s), onDemandIdleFgMs: ttl }, []));
  const addr = `ws/${station.id()}`;
  try {
    mesh.addAddr(station.addr());
    mesh.setOnDemand(addr, true);
    const link = await s.run(mesh.link(addr, grants("ok", { n: 0 })));
    const [reply, send] = await s.run(link.duplex(head("/screen"), { screen: {} }));
    assert.ok((await s.run(readAll(reply.body))).length > 0);
    await s.time.pass(ttl * 2);
    assert.equal(mesh.current(addr), link);
    assert.equal(mesh.busy(addr), true);
    send.finish();
    await s.until(() => !mesh.busy(addr), 1000);
    await s.time.pass(ttl);
    assert.equal(mesh.isStandby(addr), true);
  } finally {
    await close(s, station, mesh);
  }
});

sim("interrupted holds restore idle reclamation and Hub fallback cancels its deadline", async (s) => {
  const station = await s.station();
  const ttl = 1000;
  const bg = 200;
  const mesh = await s.run(Mesh.make({ ...env(s), onDemandIdleFgMs: ttl, onDemandIdleBgMs: bg }, []));
  const addr = `ws/${station.id()}`;
  mesh.addAddr(station.addr());
  mesh.setOnDemand(addr, true);

  const began = Deferred.makeUnsafe<void>();
  const held = s.runner.fork(Effect.scoped(Effect.andThen(mesh.hold(addr, "detail-view"),
    Effect.andThen(Deferred.succeed(began, undefined), Effect.never))));
  await s.run(Deferred.await(began));
  const link = await s.run(mesh.link(addr, grants("ok", { n: 0 })));
  await s.time.pass(ttl * 2);
  assert.equal(mesh.current(addr), link);
  await s.run(Fiber.interrupt(held));
  assert.equal(mesh.busy(addr), false);

  await s.time.pass(ttl - bg);
  mesh.setOnDemand(addr, false);
  await s.time.pass(ttl * 2);
  assert.equal(mesh.current(addr), link, "fallback must not be reclaimed");
  mesh.setOnDemand(addr, true);
  await s.time.pass(bg / 2);
  mesh.setBackground(true);
  // Returning to foreground before the background deadline restores the foreground TTL from the original idleStart.
  await s.time.pass(bg / 4);
  mesh.setBackground(false);
  await s.time.pass(bg);
  assert.equal(mesh.current(addr), link, "returning to foreground extends idle deadline back to foreground TTL");
  // Entering background after already exceeding bg TTL reclaims immediately.
  mesh.setBackground(true);
  await s.time.pass(1);
  assert.equal(mesh.isStandby(addr), true, "background shortens the current idle deadline from original idle start");
  await s.run(mesh.close());
  await station.close();
});

sim("a request queued at the same time as release redials instead of opening the closed stream", async (s) => {
  const { mesh, station } = await setup(s);
  const addr = `ws/${station.id()}`;
  const old = await s.run(mesh.link(addr, grants("ok", { n: 0 })));
  mesh.setOnDemand(addr, true);
  const [, reply] = await s.run(Effect.all([mesh.release(addr), old.request(head("/again"), new Uint8Array())], { concurrency: "unbounded" }));
  assert.equal(reply.status, 200);
  assert.ok((await s.run(readAll(reply.body))).length > 0);
  await s.run(mesh.close());
  await station.close();
});

// A handshake alone is not an opened link: getting its credential, opening the control stream and writing the
// credential must all end. None may leave every later caller joining the same opening forever.
for (const held of ["credential", "stream", "write"] as const) {
  sim(`an_opening_stalled_at_${held}_ends_and_lets_the_next_send_through`, async (s) => {
    const bind = s.iroh.bind.bind(s.iroh);
    let binds = 0;
    const connections: IrohConnection[] = [];
    let released = false;
    const stalled = Effect.ensuring(Effect.never, Effect.sync(() => { released = true; }));
    s.iroh = {
      bind: (options) => {
        binds++;
        return Effect.map(bind(options), (endpoint) => {
          const connect = endpoint.connect.bind(endpoint);
          endpoint.connect = (...args) => Effect.map(connect(...args), (conn) => {
            connections.push(conn);
            if (connections.length === 1) {
              const openBi = conn.openBi.bind(conn);
              conn.openBi = () => held === "stream" ? stalled : Effect.map(openBi(), (stream) => {
                if (held === "write") stream.write = () => stalled;
                return stream;
              });
            }
            return conn;
          });
          return endpoint;
        });
      },
    };
    const { mesh, station } = await setup(s);
    let asks = 0;
    const credentials: CredentialSource = (device, fresh) => Effect.suspend(() =>
      ++asks === 1 && held === "credential" ? stalled : grants("ok", { n: 0 })(device, fresh));
    const result = { tag: "pending" };
    void s.runner.run(Effect.result(mesh.link(station.id(), credentials))).then((r) => { result.tag = r._tag; });
    await s.time.pass(60_000);
    assert.equal(result.tag, "Failure", "the shared opening must finish, including its credential and first write");
    assert.equal(released, true, "the stalled operation must be interrupted");
    assert.notEqual(connections[0]?.closeReason(), null, "the half-open connection must be closed");
    const link = await s.run(mesh.link(station.id(), credentials));
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
    assert.equal(binds, 1, "a stalled credential or stream must not rebind the endpoint that already connected");
    await close(s, station, mesh);
  });
}

sim("a_failed_credential_releases_a_connection_that_arrives_later", async (s) => {
  const { mesh, station } = await setup(s);
  const failure = CoreError.invalid("no credential");
  const result = await s.run(Effect.result(mesh.link(station.id(), () => Effect.fail(failure))));
  assert.equal(result._tag, "Failure");
  await s.time.pass(1_000);
  // Its dial given up as the opening ended (`a_try_not_answered_gives_its_dial_up`); one that came first, closed.
  assert.equal(s.net.dialing, 0);
  assert.ok(station.conns.every((c) => c.closeReason() !== null));
  await close(s, station, mesh);
});

async function close(s: Sim, station: Station, mesh: Mesh) {
  await s.settle(station.close());
  await s.run(mesh.close());
}

sim("opens_requests_and_streams_the_reply", async (s) => {
  const { mesh, station } = await setup(s);
  assert.equal(s.host.stored(DEVICE_KEY)?.length, 32);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const reply = await request(s, link, head("/admin/api/sessions"), new TextEncoder().encode('{"a":1}'));
  assert.deepEqual(station.grants, ["ok-1"]);
  assert.equal(reply.status, 200);
  assert.ok(reply.headers.some(([k, v]) => k === "content-type" && v === "text/event-stream"));
  assert.ok(reply.headers.some(([k, v]) => k === "x-method" && v === "POST"));
  const all = text(await s.run(readAll(reply.body)));
  assert.deepEqual(JSON.parse(all.split("|")[0]!), { method: "POST", path: "/admin/api/sessions", headers: { "content-type": "application/json" } });
  assert.equal(all.split("|")[1], '{"a":1}');
  assert.ok(all.endsWith("|one|two|three"), all);
  assert.equal(link.closed(), null);
  await close(s, station, mesh);
});

sim("tells_how_far_a_body_has_gone_as_it_goes", async (s) => {
  const { mesh, station } = await setup(s);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const body = new Uint8Array(200 * 1024).fill(97);
  const wrote: number[] = [];
  const reply = await s.run(link.request(head("/admin/api/sessions"), body, (n) => wrote.push(n)));
  assert.deepEqual(wrote, [65536, 131072, 196608, 204800]);
  // All of it went, in its order.
  assert.equal(text(await s.run(readAll(reply.body))).split("|")[1], "a".repeat(200 * 1024));
  await close(s, station, mesh);
});

sim("streams_a_reply_as_it_comes", async (s) => {
  const { mesh, station } = await setup(s);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const reply = await request(s, link, head("/admin/api/sessions"));
  // What the station said first comes before what it says 100 ms later.
  const first = text((await s.run(reply.body.take))!);
  assert.ok(!first.includes("one"), first);
  const rest = text(await s.run(readAll(reply.body)));
  assert.ok((first + rest).endsWith("|one|two|three"), first + rest);
  await close(s, station, mesh);
});

/// A screen view over the mesh: its head line carries `screen`, its frames come whole however
/// the network cuts them, and the station sends only as the client acknowledges (never more than 2 ahead).
sim("a_screen_view_brings_frames_as_they_are_acknowledged", async (s) => {
  const { mesh, station } = await setup(s);
  const big = (n: number, b: number) => new Uint8Array(n).map((_, i) => (i * 31 + b) & 255);
  station.screenFrames = [
    { key: true, ts: 0, data: big(300_000, 1) },
    { key: false, ts: 33_333, data: big(4_000, 2) },
    { key: false, ts: 66_666, data: big(9, 3) },
    { key: true, ts: 100_000, data: big(120_000, 4) },
    { key: false, ts: 133_333, data: big(70_000, 5) },
  ];
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const ask = { maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], control: false };
  const seen = await s.run(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* wire.screen!(addr, { method: "POST", path: "/admin/api/screens/desktop/view", headers: [] }, ask);
        assert.equal(view.reply.status, 200);
        const reader = new FrameReader();
        const frames: J[] = [];
        for (;;) {
          const chunk = yield* view.reply.body.take;
          if (chunk === null) return frames;
          reader.push(chunk);
          for (let f = reader.next(); f !== null; f = reader.next()) {
            frames.push(f);
            if ("video" in f) yield* view.send.write(ackFrame(f.video.ts));
          }
        }
      }),
    ),
  );
  assert.deepEqual(station.views.map((v) => v.head), [{ method: "POST", path: "/admin/api/screens/desktop/view", headers: {}, screen: { ...ask, self: mesh.deviceId() } }]);
  assert.deepEqual(seen[0], { config: { codec: "jpeg", width: 640, height: 480, description: null, region: null } });
  const videos = seen.filter((f: J) => "video" in f).map((f: J) => f.video);
  assert.deepEqual(videos.map((v: J) => [v.key, v.ts, v.data.length]), station.screenFrames.map((f) => [f.key, f.ts, f.data.length]));
  for (const [i, v] of videos.entries()) assert.deepEqual(v.data, station.screenFrames[i]!.data);
  assert.deepEqual(seen.at(-1), { state: { ended: "done" } });
  assert.deepEqual(station.views[0]!.got, station.screenFrames.map((f) => ({ ack: f.ts })));
  assert.ok(station.views[0]!.mostUnacked <= 2);
  await close(s, station, mesh);
});

/// A view's sound is asked as Opus only where what taps the view decodes it (the shell's endpoint says `opus`); on the
/// web's, PCM, which the page takes as it comes.
for (const opus of [false, true]) {
  sim(`a_screen_views_sound_is_asked_as_opus_${opus ? "where" : "only where"}_its_tap_decodes_it`, async (s) => {
    if (opus) {
      const bind = s.iroh.bind.bind(s.iroh);
      s.iroh = { bind: (options) => Effect.map(bind(options), (endpoint) => Object.assign(endpoint, { opus: () => true })) };
    }
    const { mesh, station } = await setup(s);
    station.screenFrames = [{ key: true, ts: 0, data: new Uint8Array(9) }];
    const wire = wireOf(s, mesh);
    const addr = StationAddr.parse(`w/${station.id()}`);
    const ask = { maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], control: false, audio: "pcm_s16le" as const };
    await s.run(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* wire.screen!(addr, { method: "POST", path: "/admin/api/screens/desktop/view", headers: [] }, ask);
          // (the head line went once the stream answered)
          assert.equal(view.reply.status, 200);
        }),
      ),
    );
    assert.deepEqual(station.views[0]!.head.screen, { ...ask, ...(opus ? { opus: true } : {}), self: mesh.deviceId() });
    await close(s, station, mesh);
  });
}

sim("reaches_a_station_in_its_protocol", async (s) => {
  for (const [alpns, spoken] of [[[ALPN], ALPN]] as [Uint8Array[], Uint8Array][]) {
    const { mesh, station } = await setup(s, await s.station(alpns));
    const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
    assert.equal(hex(new Uint8Array(station.conns[0].alpn())), hex(spoken));
    await close(s, station, mesh);
  }
});

sim("refused_grant_fails_with_a_reason", async (s) => {
  const { mesh, station } = await setup(s);
  const count = { n: 0 };
  const link = await s.run(mesh.link(station.id(), grants("bad", count)));
  const error = await request(s, link, head("/admin/api/sessions")).then(
    () => null,
    (e) => e as CoreError,
  );
  assert.equal(error?.code, "credential_refused", JSON.stringify(error));
  assert.ok(error?.message.includes("station 拒绝了授权"), error?.message);
  const again = await s.run(mesh.link(station.id(), grants("bad", count)));
  assert.notEqual(link, again);
  assert.equal(count.n, 2);
  await close(s, station, mesh);
});

sim("reuses_the_open_link_and_shares_an_opening", async (s) => {
  const { mesh, station } = await setup(s);
  const count = { n: 0 };
  const id = station.id();
  const [a, b] = await s.settle(Promise.all([s.runner.run(mesh.link(id, grants("ok", count))), s.runner.run(mesh.link(id, grants("ok", count)))]));
  assert.equal(a, b);
  assert.equal(await s.run(mesh.link(id, grants("ok", count))), a);
  assert.equal(count.n, 1);
  await request(s, a, head("/admin/api/overview"));
  assert.equal(station.conns.length, 1);
  await close(s, station, mesh);
});

sim("reopens_a_closed_link_with_a_new_credential", async (s) => {
  const { mesh, station } = await setup(s);
  const count = { n: 0 };
  const first = await s.run(mesh.link(station.id(), grants("ok", count)));
  await request(s, first, head("/admin/api/overview"));
  station.conns[0].close(3, "credential_expired");
  await s.until(() => first.closed() !== null);
  assert.equal(first.closed(), "授权已过期");
  const second = await s.run(mesh.link(station.id(), grants("ok", count)));
  assert.notEqual(first, second);
  const reply = await request(s, second, head("/admin/api/overview"));
  assert.deepEqual(station.grants, ["ok-1", "ok-2"]);
  assert.equal(reply.status, 200);
  await s.run(readAll(reply.body));
  await close(s, station, mesh);
});

/// 2026-10-30: a phone's handshake with a station went through and nothing came after; the phone's `mesh.connect` and the
/// station's log of the connection had nothing in common to be found together by. The dial's trace goes with the
/// credential, and the station says it on the connection's lines.
sim("a_dial_tells_the_station_its_trace", async (s) => {
  const st = await s.station();
  const e = env(s);
  const traces: string[] = [];
  const said = new Map<string, unknown>();
  e.tracer.setExport((body) =>
    Effect.sync(() => {
      for (const r of JSON.parse(Buffer.from(body).toString()).resourceSpans)
        for (const sc of r.scopeSpans)
          for (const sp of sc.spans)
            if (sp.name === "mesh.connect") {
              traces.push(sp.traceId);
              for (const a of sp.attributes as { key: string; value: Record<string, unknown> }[]) said.set(a.key, Object.values(a.value)[0]);
            }
    }),
  );
  const mesh = await s.run(Mesh.make(e, []));
  mesh.addAddr(st.addr());
  // Opened for a request: the dial says which (its route, no ids).
  const get: RequestHead = { method: "GET", path: "/admin/api/threads/7f3a9c2e41/messages?after=3", headers: [] };
  await s.run(Effect.scoped(Effect.flatMap(wireOf(s, mesh).request(new StationAddr("w", st.id()), get, new Uint8Array()), (r) => readAll(r.body))));
  await s.until(() => st.hellos.length === 1);
  await s.until(() => (e.tracer.flush(), traces.length > 0));
  assert.equal(traces.length, 1);
  assert.match(st.hellos[0].traceparent, new RegExp(`^00-${traces[0]}-[0-9a-f]{16}-01$`));
  // And where its time went.
  for (const k of ["stillfail.onto_ms", "stillfail.dialled_ms", "stillfail.credential_ms", "stillfail.paths"]) assert.ok(said.has(k), k);
  assert.equal(said.get("stillfail.asker"), "GET /admin/api/threads/:id/messages");
  await close(s, st, mesh);
});

/// A request the Hub handed to the P2P link says why (hub-wire.ts, `HUB_FALLBACK_CODE`, the wire's alone): its dial's
/// span owns it as `stillfail.hub_fallback_code`, and the station is never sent it.
sim("a_dial_for_a_request_the_hub_fell_back_on_says_why", async (s) => {
  const st = await s.station();
  const e = env(s);
  const said = new Map<string, unknown>();
  e.tracer.setExport((body) =>
    Effect.sync(() => {
      for (const r of JSON.parse(Buffer.from(body).toString()).resourceSpans)
        for (const sc of r.scopeSpans)
          for (const sp of sc.spans)
            if (sp.name === "mesh.connect") for (const a of sp.attributes as { key: string; value: Record<string, unknown> }[]) said.set(a.key, Object.values(a.value)[0]);
    }),
  );
  const mesh = await s.run(Mesh.make(e, []));
  mesh.addAddr(st.addr());
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [[HUB_FALLBACK_CODE, "hub_down"]] };
  await s.run(Effect.scoped(Effect.flatMap(wireOf(s, mesh).request(new StationAddr("w", st.id()), get, new Uint8Array()), (r) => readAll(r.body))));
  await s.until(() => (e.tracer.flush(), said.size > 0));
  assert.equal(said.get("stillfail.hub_fallback_code"), "hub_down");
  assert.equal(said.get("stillfail.asker"), "GET /admin/api/overview");
  assert.equal(st.served.length, 1);
  assert.ok(st.served.every((r: J) => !JSON.stringify(r).includes(HUB_FALLBACK_CODE)), "never sent to the station");
  await close(s, st, mesh);
});

/// What a credential's source says with it (`Presented.also`; the still.fail core's, the device's claim for a
/// workspace's lock: mesh-wire.ts `presented`) goes in the link's first line after `protocol` and before the dial's
/// trace: the text a station has always been sent, `{credential, protocol, admitCheck, lock, traceparent}`, in that order.
sim("a_first_line_says_what_came_with_its_credential_after_the_protocol_and_before_the_trace", async (s) => {
  const { mesh, station } = await setup(s);
  const lock = { device: "ab".repeat(32), proof: "cd".repeat(64), kind: "app", label: "Pixel 8", entries: [] };
  const cloud = (n: number, claimed: boolean): Credential => ({ credential: `ok-${n}`, issued_at: 0, expires_at: 0, relay_url: "", ...(claimed ? { lock } : {}) });
  await s.run(mesh.link(`w1/${station.id()}`, () => Effect.succeed(presented(cloud(1, true)))));
  await s.run(mesh.link(`w2/${station.id()}`, () => Effect.succeed(presented(cloud(2, false)))));
  await s.until(() => station.helloLines.length === 2);
  const line = (n: number) => station.helloLines.find((l) => JSON.parse(l).credential === `ok-${n}`)!;
  const trace = (n: number) => JSON.parse(line(n)).traceparent as string;
  for (const n of [1, 2]) assert.match(trace(n), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.equal(line(1), JSON.stringify({ credential: "ok-1", protocol: 2, admitCheck: true, lock, traceparent: trace(1) }));
  assert.equal(line(2), JSON.stringify({ credential: "ok-2", protocol: 2, admitCheck: true, traceparent: trace(2) }));
  await close(s, station, mesh);
});

/// What `tracer` sends from now on says of its program: each batch's resource attributes and scope.
function saidOf(tracer: Tracer): { resource: Record<string, unknown>; scope: string }[] {
  const seen: { resource: Record<string, unknown>; scope: string }[] = [];
  tracer.setExport((body) =>
    Effect.sync(() => {
      for (const r of JSON.parse(Buffer.from(body).toString()).resourceSpans)
        for (const sc of r.scopeSpans) seen.push({ resource: Object.fromEntries(r.resource.attributes.map((a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]])), scope: sc.scope.name });
    }),
  );
  return seen;
}

/// The run's iroh, each endpoint it is asked to bind noted.
const noting = (s: Sim, binds: BindOptions[]): Iroh => ({ bind: (o) => (binds.push(o), s.iroh.bind(o)) });

/// What a mesh to stations is made with is the core's to say (mesh-wire.ts `STATION_MESH`, route.ts `TRACES`), and is
/// what the mesh said itself before it was given them: a station's protocol, `protocol` after the credential, its
/// peers looked up, the key the stations' addresses are kept under, the names of its traces, and what its host is
/// called where no entry said (none runs here: a core made with no host's entry before it).
sim("a_mesh_to_stations_is_given_what_the_mesh_said_itself", async (s) => {
  const { relayHandOn, ...given } = STATION_MESH;
  assert.deepEqual({ ...given, alpn: text(STATION_MESH.alpn) }, { alpn: "stillfail/admin/1", says: { protocol: 2 }, lookup: true, addressesKey: "station-addresses" });
  assert.equal(text(relayHandOn("ab", "h.p.s")), "stillfail-relay-delegate/1:ab:h.p.s");
  assert.deepEqual(TRACES, { scope: "stillfail-core", own: "stillfail.", service: { name: "stillfail-native", os: "macos" }, resource: { "stillfail.core_kind": "ts" } });
  const binds: BindOptions[] = [];
  const relay = s.relay("https://a.relay.test/");
  const station = await s.station();
  station.lan = ["10.1.2.3:4567"];
  const e = { ...env(s), iroh: noting(s, binds) };
  const said = saidOf(e.tracer);
  const mesh = await s.run(Mesh.make(e, [relay]));
  mesh.addAddr(station.addr());
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  await s.run(link.admitted());
  assert.equal(text(new Uint8Array(station.conns[0].alpn())), "stillfail/admin/1");
  assert.deepEqual(binds.map((o) => [o.lookup, o.relayOnly]), [[true, false]]);
  await s.until(() => s.host.storage.has("station-addresses"));
  assert.equal(text(s.host.storage.get("station-addresses")!), JSON.stringify({ [station.id()]: { lan: ["10.1.2.3:4567"], tailnet: [] } }));
  await s.until(() => (e.tracer.flush(), said.length > 0));
  assert.deepEqual(said[0], { resource: { "service.name": "stillfail-native", "os.type": "macos", "stillfail.core_kind": "ts" }, scope: "stillfail-core" });
  await close(s, station, mesh);
});

/// The DHT as its user says (`MeshEnv.dht`, the `dht` pref): none said looks there; said off, the main endpoint is bound
/// looking on the LAN alone; told it changed (`relook`), bound anew as it now says.
sim("the_main_endpoint_looks_in_the_dht_as_its_user_says_and_is_bound_anew_as_that_changes", async (s) => {
  const binds: BindOptions[] = [];
  const relay = s.relay("https://a.relay.test/");
  let dht = false;
  let dscp: number | null = 43;
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: noting(s, binds), dht: () => dht, dscp: () => dscp }, [relay]));
  assert.deepEqual(binds.map((o) => [o.lookup, o.dht, o.dscp]), [[true, false, 43]]);
  dht = true;
  dscp = null;
  mesh.relook();
  await s.until(() => binds.length === 2);
  assert.deepEqual(binds.map((o) => [o.lookup, o.dht, o.dscp]), [[true, false, 43], [true, undefined, null]]);
  await s.run(mesh.close());
  const plain: BindOptions[] = [];
  const other = await s.run(Mesh.make({ ...env(s), iroh: noting(s, plain) }, [relay]));
  assert.deepEqual(plain.map((o) => [o.lookup, o.dht, o.dscp, o.backupKeepAliveMs, o.backupIdleMs]), [[true, undefined, undefined, 5000, 15000]]);
  await s.run(other.close());

  // Disabling via MeshEnv.backupTiming=null or STILLFAIL_NO_BACKUP_SLOW_TIMING=1 omits backupKeepAliveMs & backupIdleMs.
  const disabledBinds: BindOptions[] = [];
  const disabledMesh = await s.run(Mesh.make({ ...env(s), iroh: noting(s, disabledBinds), backupTiming: null }, [relay]));
  assert.deepEqual(disabledBinds.map((o) => [o.backupKeepAliveMs, o.backupIdleMs]), [[undefined, undefined]]);
  await s.run(disabledMesh.close());

  const prevEnv = process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING;
  process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING = "1";
  try {
    const envDisabledBinds: BindOptions[] = [];
    const envDisabledMesh = await s.run(Mesh.make({ ...env(s), iroh: noting(s, envDisabledBinds), backupTiming: process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING === "1" ? null : undefined }, [relay]));
    assert.deepEqual(envDisabledBinds.map((o) => [o.backupKeepAliveMs, o.backupIdleMs]), [[undefined, undefined]]);
    await s.run(envDisabledMesh.close());
  } finally {
    if (prevEnv === undefined) delete process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING;
    else process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING = prevEnv;
  }
});

/// Another program's mesh, no station's: the protocol it names is dialled; a line of the control stream says its
/// credential and what the program says in each (nothing: the credential alone); no peer is looked up; what its peers
/// say of their addresses is kept under the mesh's own key. Its peer's answer to the hello is on the link whole,
/// waited for by `admitted`, which fails with a refusal. Through relays alone where it says so: every endpoint it
/// binds on relays only, none at an address a peer said, though its ways are otherwise those at addresses. One whose
/// lines would say a field that is the mesh's own to write (the credential, the dial's trace) is not made. Its traces,
/// named by nothing, say an unknown service and no still.fail's.
sim("another_programs_mesh_dials_says_and_reads_its_own", async (s) => {
  const alpn = new TextEncoder().encode("another/1");
  const binds: BindOptions[] = [];
  const relay = s.relay("https://a.relay.test/");
  const station = await s.stationBound({ alpns: [Buffer.from(alpn)], relayUrls: [relay], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.lan = station.addr().ips;
  const own = { host: s.host, runner: s.runner, tracer: new Tracer(s.host, s.runner, 1), iroh: noting(s, binds), wakes: s.wakes, alpn };
  const said = saidOf(own.tracer);
  assert.throws(() => Mesh.make({ ...own, says: { hello: "another", credential: "mine" } }, [relay]), /MeshEnv\.says names credential/);
  assert.throws(() => Mesh.make({ ...own, says: { traceparent: undefined, credential: undefined } }, [relay]), /MeshEnv\.says names credential and traceparent/);
  assert.equal(binds.length, 0);
  const mesh = await s.run(Mesh.make({ ...own, says: { hello: "another" } }, [relay]));
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const answer = { ok: true, station: "测试", lan: station.lan };
  assert.deepEqual(await s.run(link.admitted()), answer);
  assert.deepEqual(link.answer, answer);
  assert.equal(text(new Uint8Array(station.conns[0].alpn())), "another/1");
  const hello = station.helloLines[0]!;
  assert.equal(hello, JSON.stringify({ credential: "ok-1", hello: "another", traceparent: JSON.parse(hello).traceparent }));
  assert.deepEqual(binds.map((o) => [o.lookup, o.relayOnly]), [[false, false]]);
  await s.until(() => s.host.storage.has(ADDRESSES_KEY));
  assert.ok(!s.host.storage.has(STATION_MESH.addressesKey));
  station.refuses = { error: "no member of this" };
  mesh.dropLink(station.id());
  const refused = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const why = await s.run(Effect.result(refused.admitted()));
  assert.equal(why._tag === "Failure" && why.failure.code, "credential_refused");
  assert.equal(refused.answer, null);
  station.refuses = null;
  await s.run(mesh.close());
  // Through relays alone, its ways on the main endpoint turned off: the relay's own endpoint, and no other.
  binds.length = 0;
  const only = await s.run(Mesh.make({ ...own, relayOnly: true, lookup: true }, [relay]));
  const through = await s.run(only.link(station.id(), grants("ok", { n: 0 }), [], [DIRECT]));
  await s.run(through.admitted());
  const pings = station.grants.length;
  await s.until(() => station.grants.length >= pings + 3);
  assert.ok(binds.length > 1 && binds.every((o) => o.relayOnly && !o.lookup && o.relayUrls.length === 1), JSON.stringify(binds.map((o) => [o.relayUrls, o.lookup, o.relayOnly])));
  assert.equal(through.path(), "relay");
  const last = station.helloLines.at(-1)!;
  assert.equal(last, JSON.stringify({ credential: "ok-1", traceparent: JSON.parse(last).traceparent }));
  await s.until(() => (own.tracer.flush(), said.length > 0));
  assert.deepEqual(said[0], { resource: { "service.name": "unknown_service" }, scope: "" });
  await close(s, station, only);
});

/// The device's claim for a workspace's lock as the mesh's key signs it (`Mesh.sign`, lock.ts `claimBy`) is the claim
/// lock.ts makes of that key (`lockClaim`): by the host where it signs, else here.
sim("the_mesh_signs_a_lock_claim_as_its_device_key_does", async (s) => {
  const { mesh, station } = await setup(s);
  const secret = (await s.run(s.host.storageGet(DEVICE_KEY)))!;
  const endpoint = mesh.deviceId();
  assert.deepEqual(claimBy(mesh, "ws1", endpoint), lockClaim(secret, "ws1", endpoint));
  const asked: [Uint8Array, Uint8Array][] = [];
  const host = s.host as J;
  host.ed25519Sign = (seed: Uint8Array, message: Uint8Array) => (asked.push([seed, message]), { publicKey: new Uint8Array([1, 2]), signature: new Uint8Array([3, 4]) });
  assert.deepEqual(claimBy(mesh, "ws1", endpoint), { device: "0102", proof: "0304" });
  assert.deepEqual(claimBy(mesh, "ws1", endpoint), lockClaim(secret, "ws1", endpoint, host));
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[0], asked[2]);
  // (a host that cannot: signed here)
  host.ed25519Sign = () => null;
  assert.deepEqual(claimBy(mesh, "ws1", endpoint), lockClaim(secret, "ws1", endpoint));
  await close(s, station, mesh);
});

/// What a station refuses a link's first line for besides its credential is its user's to name (`MeshEnv.refusal`; the
/// still.fail core's, a workspace's lock: mesh-wire.ts `refusedForLock`): said as named, with what the station told,
/// and the next link asks its source for no new credential (it was fine). What it does not name is the credential
/// refused, a new one asked for next; a client too old stays the mesh's own to say.
sim("a_refusal_the_mesh_is_given_a_name_for_is_said_so_and_asks_no_new_credential", async (s) => {
  const station = await s.station();
  const mesh = await s.run(Mesh.make({ ...env(s), refusal: refusedForLock }, []));
  mesh.addAddr(station.addr());
  const fresh: boolean[] = [];
  const credentials: CredentialSource = (_device, f) => Effect.sync(() => (fresh.push(f), { credential: "ok-1", also: null }));
  const refusal = async (answer: J) => {
    station.refuses = answer;
    const link = await s.run(mesh.link(station.id(), credentials));
    return request(s, link, head("/admin/api/sessions")).then(() => null, (e) => e as CoreError);
  };
  const told = { lock: { seq: 3, hash: "h", genesis: "g" }, person: [{ seq: 0 }], entries: [{ seq: 3 }], out: { removal: 1 }, left: { approvers: ["a"] } };
  const unconfirmed = await refusal({ error: "this device is not on the lock", code: "lock_unconfirmed", ...told });
  assert.ok(unconfirmed instanceof LockUnconfirmed, JSON.stringify(unconfirmed));
  assert.equal(unconfirmed.code, "lock_unconfirmed");
  assert.equal(unconfirmed.message, t("core-logic.mesh.lock_unconfirmed", { reason: "this device is not on the lock" }));
  assert.deepEqual({ lock: unconfirmed.lock, person: unconfirmed.person, entries: unconfirmed.entries, out: unconfirmed.out, left: unconfirmed.left }, told);
  const leftOut = await refusal({ error: "the lock it joined with is not here yet", code: "lock_station", why: "pending" });
  assert.equal(leftOut?.code, "lock_station");
  assert.equal(leftOut?.message, t("core-logic.mesh.lock_station.pending"));
  const waiting = await refusal({ error: "this station has not been given this workspace's lock state yet", code: "lock_station", why: "waiting" });
  assert.equal(waiting?.code, "lock_station");
  assert.equal(waiting?.message, t("core-logic.mesh.lock_station.waiting"));
  const other = await refusal({ error: "grant signature invalid", code: "something_else" });
  assert.equal(other?.code, "credential_refused", JSON.stringify(other));
  assert.equal(other?.message, t("core-logic.mesh.credential_refused_why", { reason: "grant signature invalid" }));
  const old = await refusal({ error: "update the app", code: "client_upgrade_required" });
  assert.equal(old?.code, "client_upgrade_required");
  assert.equal(old?.message, "update the app");
  station.refuses = null;
  await s.run(mesh.link(station.id(), credentials));
  // (the first, then: after the lock's three, none new; after the credential refused and after the client too old, one)
  assert.deepEqual(fresh, [false, false, false, false, true, true]);
  await close(s, station, mesh);
});

/// The mesh the still.fail core makes for itself names them: what it gives `Mesh.make` (mesh-wire.ts `meshEnv`, as
/// `meshWire` brings its mesh up) says a workspace's lock's two refusals. Left out of it, every device waiting to be
/// confirmed in a workspace in safe mode is told its credential was refused, not shown the page that waits, and asks
/// the cloud for another credential at each try.
sim("the_mesh_the_core_makes_names_a_locks_refusals_and_asks_no_new_credential_after_them", async (s) => {
  const station = await s.station();
  // (`data`: no prefs kept, so the DHT is looked in as by default)
  const inner = { host: s.host, runner: s.runner, tracer: new Tracer(s.host, s.runner, 1, TRACES), wakes: s.wakes, data: { get: () => undefined } } as unknown as Inner;
  const mesh = await s.run(Mesh.make(meshEnv(inner, s.iroh), []));
  mesh.addAddr(station.addr());
  const fresh: boolean[] = [];
  const credentials: CredentialSource = (_device, f) => Effect.sync(() => (fresh.push(f), { credential: "ok-1", also: null }));
  const refusal = async (answer: J) => {
    station.refuses = answer;
    const link = await s.run(mesh.link(station.id(), credentials));
    return request(s, link, head("/admin/api/sessions")).then(() => null, (e) => e as CoreError);
  };
  const unconfirmed = await refusal({ error: "this device is not on the lock", code: "lock_unconfirmed", lock: { seq: 3, hash: "h", genesis: "g" } });
  assert.ok(unconfirmed instanceof LockUnconfirmed, JSON.stringify(unconfirmed));
  assert.deepEqual(unconfirmed.lock, { seq: 3, hash: "h", genesis: "g" });
  const leftOut = await refusal({ error: "the lock it joined with is not here yet", code: "lock_station", why: "pending" });
  assert.equal(leftOut?.code, "lock_station", JSON.stringify(leftOut));
  assert.equal(leftOut?.message, t("core-logic.mesh.lock_station.pending"));
  station.refuses = null;
  await s.run(mesh.link(station.id(), credentials));
  // (the first, then after each of the lock's two: none new)
  assert.deepEqual(fresh, [false, false, false]);
  await close(s, station, mesh);
});

/// a station in two workspaces is reached in each on a link of its own (one station id, two
/// addresses), opened and renewed with that workspace's credential; one dropped leaves the other.
sim("a_station_in_two_workspaces_has_a_link_in_each_with_its_own_credential", async (s) => {
  const { mesh, station } = await setup(s);
  const [a, b] = [`wa/${station.id()}`, `wb/${station.id()}`];
  const [countA, countB] = [{ n: 0 }, { n: 0 }];
  const linkA = await s.run(mesh.link(a, grants("ok-a", countA)));
  const linkB = await s.run(mesh.link(b, grants("ok-b", countB)));
  assert.notEqual(linkA, linkB);
  // Handed out as its credential is sent: the station reads it a moment later.
  await s.until(() => station.firsts.length === 2);
  assert.deepEqual(station.firsts, ["ok-a-1", "ok-b-1"]);
  // Each asked again keeps its own.
  assert.equal(await s.run(mesh.link(a, grants("ok-a", countA))), linkA);
  assert.equal(await s.run(mesh.link(b, grants("ok-b", countB))), linkB);
  assert.equal(station.conns.length, 2);
  // Each renewed with its own workspace's.
  await s.time.pass(RENEW_MS + 1000);
  assert.deepEqual([linkA.credential, linkB.credential], ["ok-a-2", "ok-b-2"]);
  // One dropped: the other stays, and still answers.
  mesh.dropLink(a);
  await s.until(() => linkA.closed() !== null);
  assert.equal(mesh.current(a), null);
  assert.equal(mesh.current(b), linkB);
  assert.equal(linkB.closed(), null);
  assert.equal((await request(s, linkB, head("/admin/api/overview"))).status, 200);
  // Asked again: opened anew with its own.
  const again = await s.run(mesh.link(a, grants("ok-a", countA)));
  assert.notEqual(again, linkA);
  await s.until(() => station.firsts.length === 3);
  assert.equal(station.firsts.at(-1), "ok-a-3");
  assert.equal(mesh.current(b), linkB);
  await close(s, station, mesh);
});

/// Through the wire, as the core asks: the credential refused in one workspace refuses the station there alone; the
/// next asking there opens its link anew with a fresh one, and a reset there drops that link alone.
sim("a_refusal_or_reset_in_one_workspace_leaves_the_stations_link_in_another", async (s) => {
  const { mesh, station } = await setup(s);
  const status = new Status(s.host, s.runner);
  const said = new Map([["wa", "ok-a"], ["wb", "bad-b"]]);
  const counts = new Map([["wa", { n: 0 }], ["wb", { n: 0 }]]);
  const credentials = (ws: string): CredentialSource => (device, fresh) => grants(said.get(ws)!, counts.get(ws)!)(device, fresh);
  const wire = new MeshWire({ mesh: () => Effect.succeed(mesh), meshNow: () => mesh, credentials, relays: () => [], status: () => status });
  const [a, b] = [new StationAddr("wa", station.id()), new StationAddr("wb", station.id())];
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = (at: StationAddr) => s.run(Effect.scoped(Effect.flatMap(wire.request(at, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  assert.equal(await ask(a), 200);
  const linkA = mesh.current(a.toString())!;
  const refused = await ask(b).then(
    () => null,
    (e) => e as CoreError,
  );
  assert.equal(refused?.code, "credential_refused", JSON.stringify(refused));
  assert.equal(mesh.current(a.toString()), linkA);
  assert.equal(linkA.closed(), null);
  // Its credential good again: b's link opened anew with a fresh one, a's untouched.
  said.set("wb", "ok-b");
  assert.equal(await ask(b), 200);
  const linkB = mesh.current(b.toString())!;
  assert.notEqual(linkB, linkA);
  assert.deepEqual(station.firsts, ["ok-a-1", "bad-b-1", "ok-b-2"]);
  // Reset in b: a's link stays and answers.
  wire.reset(b);
  await s.until(() => linkB.closed() !== null);
  assert.equal(mesh.current(b.toString()), null);
  assert.equal(await ask(a), 200);
  assert.equal(mesh.current(a.toString()), linkA);
  assert.equal(linkA.closed(), null);
  await close(s, station, mesh);
});

sim("keeps_the_device_key_and_migrates_to_the_pages", async (s) => {
  const e = env(s);
  const first = await s.run(Mesh.make(e, []));
  const again = await s.run(Mesh.make(e, []));
  assert.equal(first.deviceId(), again.deviceId());
  const page = new Uint8Array(32).fill(7);
  await s.run(first.migrate(page));
  assert.deepEqual([...(s.host.stored(DEVICE_KEY) ?? [])], [...page]);
  assert.notEqual(first.deviceId(), again.deviceId());
  const migrated = first.deviceId();
  await s.run(first.migrate(page));
  assert.equal(first.deviceId(), migrated);
  const bad = await s.run(first.migrate(new Uint8Array([1, 2, 3]))).then(
    () => null,
    (err) => err as CoreError,
  );
  assert.equal(bad?.code, "invalid_params");
  await s.run(first.close());
  await s.run(again.close());
});

sim("a_link_that_answers_as_the_network_changes_is_kept", async (s) => {
  const { mesh, station } = await setup(s);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  await request(s, link, head("/admin/api/overview"));
  // The one opened beside it never is: it answering decides.
  station.unanswered(1);
  s.wakes.wake(network(s.host));
  // Past every wait the race has (the probe's, the other try's): nothing of it changes the link.
  await s.time.pass(2 * PROBE_MS);
  assert.equal(mesh.current(station.id()), link);
  assert.equal(link.closed(), null);
  await close(s, station, mesh);
});

sim("a_link_gone_quiet_is_replaced_by_one_opened_beside_it_at_once", async (s) => {
  const { mesh, station } = await setup(s);
  const id = station.id();
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, old, head("/admin/api/overview"));
  station.deadBelow = station.conns.length;
  const started = s.time.now();
  const replaced = s.runner.run(mesh.replaced(id, old));
  s.wakes.wake(network(s.host));
  await s.settle(replaced);
  // At once: the new one opened beside it, not after the probe of the old gave up.
  assert.ok(s.time.now() - started < PROBE_MS, `${s.time.now() - started}`);
  const next = mesh.current(id)!;
  assert.notEqual(old, next);
  assert.equal((await request(s, next, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

sim("a_screen_view_opening_on_a_link_gone_quiet_moves_to_the_new_link_at_once", async (s) => {
  const { mesh, station } = await setup(s);
  const id = `w/${station.id()}`;
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, old, head("/admin/api/overview"));
  station.deadBelow = station.conns.length;
  station.screenFrames = [{ key: true, ts: 1000, data: new Uint8Array([1, 2, 3]) }];
  const started = s.time.now();
  const opening = s.runner.run(
    Effect.scoped(
      Effect.gen(function* () {
        const sock = yield* wire.screen!(addr, head("/admin/api/screens/desktop/view"), { maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], control: true });
        const chunk = yield* sock.reply.body.take;
        assert.ok(chunk !== null && chunk.length > 0);
        // When the link this view opened on later goes quiet and is replaced, sock.replaced() succeeds.
        station.deadBelow = station.conns.length;
        s.wakes.wake(network(s.host));
        yield* sock.replaced!();
        return sock.reply.status;
      }),
    ),
  );
  s.wakes.wake(network(s.host));
  const status = await s.settle(opening);
  assert.equal(status, 200);
  assert.ok(s.time.now() - started < 2 * PROBE_MS, `${s.time.now() - started}`);
  assert.equal(station.views.length, 1);
  await close(s, station, mesh);
});

/// The side run, seed 705982920 (2026-10-15): a link gone quiet was replaced, and the new one lost within RETIRE_MS; the
/// read asked then went back on the old, which was closed under it as it retired.
sim("a_link_lost_soon_after_it_replaced_one_gone_quiet_is_not_traded_for_that_one", async (s) => {
  const { mesh, station } = await setup(s);
  // The mesh asked by the station's address, as the wire asks it.
  const id = `w/${station.id()}`;
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = () => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, old, head("/admin/api/overview"));
  station.deadBelow = station.conns.length;
  const replaced = s.runner.run(mesh.replaced(id, old));
  s.wakes.wake(network(s.host));
  await s.settle(replaced);
  const next = mesh.current(id)!;
  // The old one answers again (it was only slow to): a way, for all the mesh knows.
  station.deadBelow = 0;
  // Lost as a read is asked on it, near the end of RETIRE_MS.
  await s.time.pass(RETIRE_MS - 200);
  station.conns.at(-1)!.close(0, "restart");
  assert.equal(await s.settle(ask()), 200);
  assert.ok(next.closed() !== null);
  assert.notEqual(mesh.current(id), old);
  await close(s, station, mesh);
});

/// A station ending the connection a reply came on says why to the one reading it (WireReply `ended`): a device taken out
/// of its lock is told so (station/src/mesh/serve.ts `gone`), not only that its stream went (station/link.ts LOCK_ENDED).
sim("a_reply_says_why_its_station_ended_its_connection", async (s) => {
  const { mesh, station } = await setup(s);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const get: RequestHead = { method: "GET", path: "/admin/api/events", headers: [["accept", "text/event-stream"]] };
  const [before, after] = await s.run(
    Effect.scoped(
      Effect.gen(function* () {
        const r = yield* wire.request(addr, get, new Uint8Array());
        assert.ok((yield* r.body.take) !== null);
        const before = r.ended!();
        station.conns.at(-1)!.close(3, "lock_unconfirmed");
        for (;;) {
          const chunk = yield* Effect.result(r.body.take);
          if (chunk._tag === "Failure" || chunk.success === null) break;
        }
        return [before, r.ended!()] as const;
      }),
    ),
  );
  assert.equal(before, null);
  assert.equal(after, "lock_unconfirmed");
  await close(s, station, mesh);
});

/// The side run, seed 143365259 (2026-10-17): the station dropped both its connections to the device at once (a restart);
/// the read asked then failed on its link, was asked again on the other way, which was gone too though the device was
/// not told so yet, and failed. It is asked again until a link holds.
sim("a_read_asked_as_its_station_drops_every_connection_is_answered", async (s) => {
  const relays = [s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } }), s.relay("https://b.relay.test/", { device: { ms: 50 }, station: { ms: 120 } })];
  const { station, mesh, id } = await onRelays(s, relays);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${id}`);
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = () => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  assert.equal(await s.settle(ask()), 200);
  for (const c of station.conns.filter((c) => !c.isClosed())) c.close(0, "restart");
  assert.equal(await s.settle(ask()), 200);
  await close(s, station, mesh);
});

/// The side run, seed 39248349 (2026-10-30): the station's one relay went down, and a dial begun then (its link lost)
/// was never answered. The relay back, a read was asked as that dial was still waiting; it was told no answer came when
/// that dial gave up, six seconds on, the device not having dialled since the relay was back.
sim("a_read_asked_as_a_dial_begun_while_the_relay_was_down_waits_is_answered", async (s) => {
  const r = s.relay("https://a.relay.test/", { device: { ms: 80 }, station: { ms: 80 } });
  const { station, mesh, id } = await onRelays(s, [r]);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${id}`);
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = () => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  s.net.down(r, 4_000);
  const dialled = s.runner.run(Effect.result(mesh.link(`w/${id}`, grants("ok", { n: 0 }))));
  await s.time.pass(5_000);
  assert.equal(await s.settle(ask()), 200);
  await s.settle(dialled);
  await close(s, station, mesh);
});

/// The side run, seed 2067651005 (2026-11-24): the station's one relay went down and the network changed; the race begun
/// by the wake had the old link's probe run out and a new dial waiting, never answered, until CONNECT_TIMEOUT_MS. The
/// relay was back before that and the old link answered its ping again, a read on it; as the dial failed, the old link
/// was let go for it all the same (no new link to switch to), cutting the read.
sim("a_link_that_answers_again_while_a_wakes_new_dial_waits_is_kept_with_its_read", async (s) => {
  const r = s.relay("https://a.relay.test/", { device: { ms: 80 }, station: { ms: 80 } });
  const { station, mesh, id } = await onRelays(s, [r]);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${id}`);
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = () => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  assert.equal(await s.settle(ask()), 200);
  const old = mesh.current(`w/${id}`)!;
  const answers = old.controlAnswers();
  // Back after the old link's probe ran out, before the dial begun beside it gives up.
  s.net.down(r, PROBE_MS + 2_000);
  s.wakes.wake(network(s.host));
  await s.time.pass(CONNECT_TIMEOUT_MS - 1_000);
  assert.ok(old.controlAnswers() > answers, "the old link answered again");
  // A read whose answer is still coming as the dial gives up: answered on the old link, asked once.
  station.lateMs = 2_000;
  const served = station.served.length;
  assert.equal(await s.settle(ask()), 200);
  assert.equal(station.served.length, served + 1);
  assert.equal(mesh.current(`w/${id}`), old);
  assert.equal(old.closed(), null);
  await close(s, station, mesh);
});

/// A probe let go of before its turn on the control stream came sends nothing when the turn comes (`Link.answers`):
/// whether it sends is decided once it holds the control stream, not as it is asked.
sim("a_probe_let_go_of_before_its_turn_on_the_control_stream_sends_nothing", async (s) => {
  const { mesh, station } = await setup(s);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  await request(s, link, head("/admin/api/overview"));
  const gate = Deferred.makeUnsafe<void>();
  const held = s.runner.fork(link.controlled(() => Deferred.await(gate)));
  await s.time.pass(1);
  const sent = station.grants.length;
  const asked = s.runner.fork(link.answers(s.runner));
  await s.time.pass(10);
  await s.run(Fiber.interrupt(asked));
  Deferred.doneUnsafe(gate, Effect.void);
  await s.run(Fiber.join(held));
  await s.time.pass(100);
  assert.equal(station.grants.length, sent);
  // Not let go of, it sends its line and is answered.
  assert.equal(await s.run(link.answers(s.runner)), true);
  assert.equal(station.grants.length, sent + 1);
  await close(s, station, mesh);
});

sim("a_write_is_asked_again_only_of_a_station_that_does_it_once", async (s) => {
  const { mesh, station } = await setup(s);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const ask = (h: RequestHead) => s.run(Effect.scoped(Effect.flatMap(wire.request(addr, h, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  const post: RequestHead = { method: "POST", path: "/admin/api/x", headers: [["idempotency-key", "k1"]] };
  // Not said to keep writes to once: a write is asked once.
  assert.equal(await ask(post), 200);
  station.idempotent = true;
  assert.equal(await ask(post), 200);
  // Now it said so: the wire may ask it again.
  assert.equal(await ask({ method: "GET", path: "/admin/api/overview", headers: [] }), 200);
  await close(s, station, mesh);
});

/// Ways compared: one is better only beyond what both vary by, and a way's speed counts with its round trip (Hong
/// Kong's line back to the mainland, some 0.5 MB/s, against Beijing's 30).
test("a_way_is_better_only_beyond_what_the_two_vary_by", () => {
  assert.equal(clearlyBetter({ score: 100, dev: 5 }, { score: 98, dev: 5 }), false, "as good as each other");
  assert.equal(clearlyBetter({ score: 100, dev: 0 }, { score: 80, dev: 0 }), false, "not worth a move");
  assert.equal(clearlyBetter({ score: 100, dev: 5 }, { score: 60, dev: 5 }), true);
  assert.equal(clearlyBetter({ score: 100, dev: 80 }, { score: 60, dev: 5 }), false, "it varies more than they differ");
  const MB = 1024 * 1024;
  assert.equal(cost(100, null), 100);
  assert.equal(Math.round(cost(100, MB)), 100 + 250);
  assert.ok(cost(120, 0.5 * MB) > cost(200, 30 * MB), "a quicker round trip on a slow line costs more");
});

sim("renews_the_grant_until_the_link_closes", async (s) => {
  const { mesh, station } = await setup(s);
  const count = { n: 0 };
  const link = await s.run(mesh.link(station.id(), grants("ok", count)));
  // Renewed every RENEW_MS: three renewals by three of them (each ping presents the one it has again).
  await s.time.pass(3 * RENEW_MS + 1000);
  assert.deepEqual([...new Set(station.grants)], ["ok-1", "ok-2", "ok-3", "ok-4"]);
  // Renewing kept the same link.
  assert.equal(await s.run(mesh.link(station.id(), grants("ok", count))), link);
  link.close();
  const asked = count.n;
  await s.time.pass(2 * RENEW_MS);
  assert.equal(count.n, asked);
  assert.equal(link.closed(), "连接已关闭");
  await close(s, station, mesh);
});

sim("a_refused_renewal_makes_the_next_link_reopen", async (s) => {
  const { mesh, station } = await setup(s);
  let n = 0;
  const refuseLater: CredentialSource = () => Effect.sync(() => ({ credential: ++n === 1 ? "ok" : "revoked", also: null }));
  const first = await s.run(mesh.link(station.id(), refuseLater));
  await s.until(() => !first.usable(), 2 * RENEW_MS);
  const second = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  assert.notEqual(first, second);
  await close(s, station, mesh);
});

sim("a_read_under_way_on_a_link_that_is_replaced_is_answered_on_the_new_one", async (s) => {
  const { mesh, station } = await setup(s);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = (h: RequestHead) => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, h, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  assert.equal(await s.settle(ask(get)), 200);
  station.deadBelow = station.conns.length;
  // Sent on the dead way: it would never be answered.
  const asked = ask(get);
  await s.time.pass(50);
  const woken = s.time.now();
  s.wakes.wake(network(s.host));
  assert.equal(await s.settle(asked), 200);
  assert.ok(s.time.now() - woken < PROBE_MS / 2, `answered on the new link ${s.time.now() - woken} ms after the wake`);
  assert.equal(station.conns.length, 2);
  await close(s, station, mesh);
});

sim("a_write_whose_link_went_before_its_answer_is_asked_again_once_its_station_is_back", async (s) => {
  const { mesh, station } = await setup(s);
  station.idempotent = true;
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const ask = (h: RequestHead) => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, h, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  // Its first answer says it keeps writes to once.
  assert.equal(await s.settle(ask({ method: "GET", path: "/admin/api/overview", headers: [] })), 200);
  station.deadBelow = station.conns.length;
  const asked = ask({ method: "POST", path: "/admin/api/sessions/k/pin", headers: [["idempotency-key", "k1"]] });
  await s.time.pass(50);
  // Its link goes before it is answered (the station restarting): asked again, with its key, on the next.
  station.conns[0].close(0, "restart");
  assert.equal(await s.settle(asked, 5_000), 200);
  assert.equal(station.conns.length, 2);
  await close(s, station, mesh);
});

sim("a_refused_connection_is_said_in_plain_words_and_what_the_transport_said_kept_as_its_cause", async (s) => {
  const { mesh, station } = await setup(s);
  station.refused(1);
  const error = await s.run(mesh.link(station.id(), grants("ok", { n: 0 }))).then(
    () => null,
    (e) => e as CoreError,
  );
  // Said with the time it failed at, to the second, by which its spans are found.
  assert.match(error?.message ?? "", /^无法连接此 station（\d+月\d+日 \d\d:\d\d:\d\d）$/);
  assert.equal(typeof error?.at, "number");
  assert.equal(error?.cause, "aborted by peer: the server refused to accept a new connection");
  await close(s, station, mesh);
});

sim("a_try_not_answered_makes_the_next_go_on_an_endpoint_bound_anew", async (s) => {
  const { mesh, station } = await setup(s);
  station.unanswered(1);
  const before = mesh.endpoint();
  const device = mesh.deviceId();
  const error = await s.run(mesh.link(station.id(), grants("ok", { n: 0 }))).then(
    () => null,
    (e) => e as CoreError,
  );
  assert.match(error?.message ?? "", /^无法连接此 station：无响应（\d+月\d+日 \d\d:\d\d:\d\d）$/);
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  // Another endpoint (other sockets), the same device.
  assert.notEqual(mesh.endpoint(), before);
  assert.equal(mesh.deviceId(), device);
  // Answered: the next try stays on it.
  const now = mesh.endpoint();
  link.close();
  await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  assert.equal(mesh.endpoint(), now);
  await close(s, station, mesh);
});

/// A dial whose opening ended unanswered is given up (iroh.ts `connect`'s `givenUp`): left going, it retransmitted its
/// Initial to every way to the station for the connection's idle timeout, ten minutes, beside every dial after it.
sim("a_try_not_answered_gives_its_dial_up", async (s) => {
  const { mesh, station } = await setup(s);
  station.unanswered(1);
  const error = await s.run(mesh.link(station.id(), grants("ok", { n: 0 }))).then(
    () => null,
    (e) => e as CoreError,
  );
  assert.ok(error !== null);
  await s.time.pass(1);
  assert.equal(s.net.dialing, 0, "a dial its opening gave up on goes on");
  await close(s, station, mesh);
});

/// While the app keeps its record (record.ts), each dial is a line as it ends: how far each stage got, how it ended; a
/// dial left unanswered and the next, on an endpoint bound anew, said so.
sim("each_dial_is_a_line_of_the_record_while_it_is_kept", async (s) => {
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };
  try {
    const { mesh, station } = await setup(s);
    station.unanswered(1);
    await s.run(mesh.link(station.id(), grants("ok", { n: 0 }))).then(
      () => null,
      () => null,
    );
    await s.run(mesh.link(station.id(), grants("ok", { n: 0 })));
    const dials = lines.filter((l) => l.startsWith("conn dial: "));
    assert.equal(dials.length, 2, lines.join("\n"));
    assert.match(dials[0]!, /^conn dial: #\d+ [0-9a-f]{8} via=main onto=\d+ms credential=\d+ms dialled=- openBi=- sent=- total=\d+ms -> no-answer$/);
    assert.match(dials[1]!, /^conn dial: #\d+ [0-9a-f]{8} via=main onto=\d+ms credential=\d+ms dialled=\d+ms openBi=\d+ms sent=\d+ms total=\d+ms -> ok$/);
    assert.ok(lines.some((l) => /^conn rebind: a dial unanswered, nothing open -> bound$/.test(l)), lines.join("\n"));
    await close(s, station, mesh);
  } finally {
    s.host.recorder = undefined;
  }
});

sim("a_wake_while_a_try_goes_unanswered_opens_one_beside_it", async (s) => {
  const { mesh, station } = await setup(s);
  station.unanswered(1);
  const id = station.id();
  const opening = s.runner.run(mesh.link(id, grants("ok", { n: 0 })));
  await s.time.pass(50);
  // A person taps 重试 (client.wake, network) while a try that will never be answered is under way: another beside it
  // opens.
  const woken = s.time.now();
  s.wakes.wake(network(s.host));
  await s.settle(opening);
  assert.ok(s.time.now() - woken < 5_000, `${s.time.now() - woken}`);
  const link = mesh.current(id)!;
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// A connection of the mesh's user's on the main endpoint (views/pair.ts: a new device dialling a trusted one, and the
/// trusted one taking it) and a peer's end of it, both open, each heard by the other.
async function talks(s: Sim, mine: IrohConnection, theirs: SimConnection, what: string) {
  assert.equal(mine.closeReason(), null, `${what}: closed here`);
  assert.equal(theirs.closeReason(), null, `${what}: closed there`);
  const gather = async (read: () => Promise<Uint8Array | null>, n: number) => {
    let got = "";
    while (got.length < n) {
      const b = await s.settle(read());
      if (b === null) break;
      got += text(b);
    }
    return got;
  };
  const here = await s.run(mine.openBi());
  await s.run(here.write(new TextEncoder().encode(`${what}?`)));
  const there = await s.settle(theirs.acceptBi());
  assert.ok(there !== null, `${what}: no stream came`);
  assert.equal(await gather(() => there.read(), what.length + 1), `${what}?`);
  await s.settle(there.write(new TextEncoder().encode(`${what}!`)));
  assert.equal(await gather(() => s.runner.run(here.read()), what.length + 1), `${what}!`);
}

/// A device paired with nothing open: every station refused or not answering (a new device not yet approved), its one
/// use of the main endpoint the pairing's connections. A dial left unanswered (`#stuck`) must not bind it anew beneath
/// them, neither as a station is dialled again nor as a wake tries one beside it (`#hedge`): the old one closed would
/// cut the code being typed.
sim("a_pairings_connections_keep_the_main_endpoint_while_no_link_is_open", async (s) => {
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };
  try {
    const relay = s.relay("https://a.relay.test/");
    const station = await s.stationOn(relay, []);
    const taken: IrohConnection[] = [];
    const mesh = await s.run(Mesh.make({ ...env(s), takes: [PAIR_ALPN], incoming: (c) => void taken.push(c) }, [relay]));
    const peer = s.net.bindStation({ secretKey: s.net.key(), alpns: [PAIR_ALPN], relayUrls: [relay] });
    await s.settle(peer.online());
    const out = await s.run(mesh.endpoint().connect({ id: peer.id(), relays: [relay] }, PAIR_ALPN, []));
    const outThere = (await s.settle(peer.accept()))!;
    const inThere = await s.settle(peer.connect({ id: mesh.endpoint().id(), relays: [relay] }, PAIR_ALPN));
    await s.until(() => taken.length === 1);
    const inHere = taken[0]!;
    station.unanswered(1);
    const failed = await s.run(mesh.link(station.id(), grants("ok", { n: 0 }))).then(() => null, (e) => e as CoreError);
    assert.ok(failed !== null, "the dial left unanswered failed");
    // Dialled again, and woken while a try goes unanswered: on the endpoint they are on.
    station.unanswered(1);
    const opening = s.runner.run(mesh.link(station.id(), grants("ok", { n: 0 })));
    await s.time.pass(50);
    s.wakes.wake(network(s.host));
    await s.settle(opening);
    assert.ok(!lines.some((l) => /^conn rebind: .* -> bound$/.test(l)), lines.filter((l) => l.startsWith("conn rebind")).join("\n"));
    await talks(s, out, outThere, "dialled");
    await talks(s, inHere, inThere, "taken");
    await close(s, station, mesh);
    await s.settle(peer.close());
  } finally {
    s.host.recorder = undefined;
  }
});

/// Told other relays (`retune`), the main endpoint is bound anew and dialled on at once, while the one before goes on
/// carrying the pairing's connections on it till they end, then closes.
sim("an_endpoint_bound_over_by_retune_closes_once_the_pairings_connections_on_it_end", async (s) => {
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };
  try {
    const a = s.relay("https://a.relay.test/");
    const b = s.relay("https://b.relay.test/");
    const taken: IrohConnection[] = [];
    const mesh = await s.run(Mesh.make({ ...env(s), takes: [PAIR_ALPN], incoming: (c) => void taken.push(c) }, [a]));
    const peer = s.net.bindStation({ secretKey: s.net.key(), alpns: [PAIR_ALPN], relayUrls: [a] });
    await s.settle(peer.online());
    const old = s.net.endpoint(mesh.endpoint().id())!;
    const out = await s.run(mesh.endpoint().connect({ id: peer.id(), relays: [a] }, PAIR_ALPN, []));
    const outThere = (await s.settle(peer.accept()))!;
    const inThere = await s.settle(peer.connect({ id: mesh.endpoint().id(), relays: [a] }, PAIR_ALPN));
    await s.until(() => taken.length === 1);
    const inHere = taken[0]!;
    mesh.retune([b], []);
    await s.until(() => lines.some((l) => /^conn rebind: relays retold -> bound$/.test(l)));
    assert.notEqual(s.net.endpoint(mesh.endpoint().id()), old, "bound anew");
    assert.deepEqual(mesh.endpoint().relayStatus().map((r) => r.url), [b]);
    assert.ok(!old.isClosed(), "the endpoint before closed beneath the pairing");
    await talks(s, out, outThere, "dialled");
    await talks(s, inHere, inThere, "taken");
    out.close(0, "done");
    await s.time.pass(1);
    assert.ok(!old.isClosed(), "closed while a connection on it was open");
    inHere.close(0, "done");
    await s.until(() => old.isClosed());
    await s.run(mesh.close());
    await s.settle(peer.close());
  } finally {
    s.host.recorder = undefined;
  }
});

// ── relays ──

const sameRelay = (a: string | null, b: string) => a !== null && new URL(a).host === new URL(b).host;

/// The device's first link to the station, through its relays as they are.
async function reach(s: Sim, mesh: Mesh, id: string, relays?: string[]): Promise<Link> {
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), relays));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  return link;
}

/// A station at home on the first of `relays`, held on the others; the device's mesh on all of them, the first its own
/// (the one nearest it).
async function onRelays(s: Sim, relays: string[]) {
  const station = await s.stationOn(relays[0]!, relays.slice(1));
  const mesh = await s.run(Mesh.make(env(s), relays));
  return { station, mesh, id: station.id() };
}

/// The relay the station's requests go through now.
const via = (mesh: Mesh, id: string) => mesh.current(id)?.via() ?? null;

/// What a way costs as it truly is: its round trip, and a typical reply at its speed.
const truly = (s: Sim, relay: string) => {
  const [d, st] = [s.net.leg(relay, "device"), s.net.leg(relay, "station")];
  const bps = Math.min(d.bps ?? Infinity, st.bps ?? Infinity);
  return cost(2 * (d.ms + st.ms), Number.isFinite(bps) ? bps : null);
};

// A phone can reach a station's Hong Kong relay directly, or through its Beijing entry. The latter is a way into
// the same relay, not another server: use it when it is quicker while keeping the station's connection alive and
// without registering the same endpoint twice at the relay (which displaces one of its registrations).
sim("a_faster_entry_to_the_same_relay_is_used_without_displacing_the_connection", async (s) => {
  const hongKong = s.relay("https://hong-kong.relay.test/", { device: { ms: 500 }, station: { ms: 40 } });
  const beijingEntry = s.net.entry("https://beijing.relay.test:8443/", hongKong, { device: { ms: 20 }, station: { ms: 40 } });
  const station = await s.stationOn(hongKong, []);
  const mesh = await s.run(Mesh.make(env(s), [hongKong], [beijingEntry], { [beijingEntry]: hongKong }));
  const id = station.id();
  const link = await reach(s, mesh, id);
  await s.time.pass(3 * EXPLORE_MS);
  assert.ok(sameRelay(via(mesh, id), beijingEntry), `through ${via(mesh, id)}: ${JSON.stringify(mesh.measured(id))}`);
  assert.equal(mesh.current(id), link, "changing the relay entry must keep the station connection");
  assert.deepEqual(s.net.twice(true), [], "one endpoint must not displace itself at the relay");
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

sim("an_entry_told_after_connecting_updates_the_existing_connection", async (s) => {
  const hongKong = s.relay("https://hong-kong.relay.test/", { device: { ms: 500 }, station: { ms: 40 } });
  const beijingEntry = s.net.entry("https://beijing.relay.test:8443/", hongKong, { device: { ms: 20 }, station: { ms: 40 } });
  const station = await s.stationOn(hongKong, []);
  const mesh = await s.run(Mesh.make(env(s), [hongKong]));
  const id = station.id();
  const link = await reach(s, mesh, id);
  assert.ok(sameRelay(via(mesh, id), hongKong));
  mesh.retune([hongKong], [beijingEntry], { [beijingEntry]: hongKong });
  await s.time.pass(3 * EXPLORE_MS);
  assert.equal(mesh.current(id), link, "the already open connection must be kept");
  assert.ok(sameRelay(via(mesh, id), beijingEntry));
  assert.deepEqual(s.net.twice(true), []);
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

sim("its_pings_say_when_no_way_answers_and_when_one_answers_again", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, link, head("/admin/api/overview"));
  await s.time.pass(2 * TICK_MS);
  assert.equal(mesh.healthy(id), true);
  // Its way answers nothing more, nor does a new one: once it missed DEAD_PINGS (3) in a row, and not before.
  station.deadBelow = Number.MAX_SAFE_INTEGER;
  const went = s.time.now();
  const lost = await s.settle(s.runner.run(mesh.healthChange(id, true)));
  assert.equal(lost, false);
  const after = s.time.now() - went;
  assert.ok(after >= 2 * TICK_MS && after <= 4 * TICK_MS + PING_TIMEOUT_MS, `${after}`);
  // It answers again: told at the next tick.
  station.deadBelow = 0;
  const back = await s.settle(s.runner.run(mesh.healthChange(id, false)));
  assert.equal(back, true);
  await close(s, station, mesh);
});

/// 2026-11-11: a station killed and started again on another port, its old connection open and silent (QUIC says so
/// only at its idle timeout): a link raced beside it at its first missed ping takes its place, not after DEAD_PINGS
/// (a view of its screen stood still 14 s, all of it the misses counted).
for (const relays of [1, 2]) sim(`a_link_whose_station_stops_answering_on_it_is_replaced_at_its_first_missed_ping_on_${relays}_relays`, async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const { station, mesh, id } = await onRelays(s, [a, b].slice(0, relays));
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, old, head("/admin/api/overview"));
  await s.time.pass(2 * TICK_MS);
  station.deadBelow = station.conns.length;
  const went = s.time.now();
  await s.settle(s.runner.run(mesh.replaced(id, old)));
  const after = s.time.now() - went;
  assert.ok(after <= TICK_MS + PING_TIMEOUT_MS + RACE_GRACE_MS + 1_000, `${after}`);
  const next = mesh.current(id)!;
  assert.notEqual(next, old);
  assert.equal((await request(s, next, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// A station reached another way meanwhile (on demand: the Hub carries it), nothing holding it and no stream open on it:
/// its link lost (its pings unanswered, the way it went turned off) is let go of into standby, never dialled again for
/// no one (`again`); the next to ask dials it. Held, or off demand, it is dialled again at once as before.
for (const mode of ["idle on demand", "held on demand", "off demand"] as const) {
  sim(`a_lost_link_${mode.replaceAll(" ", "_")}_${mode === "idle on demand" ? "stands_by_undialled" : "is_dialled_again"}`, async (s) => {
    const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
    const station = await s.stationOn(a, []);
    const mesh = await s.run(Mesh.make({ ...env(s), onDemandIdleFgMs: 60 * 60_000 }, [a]));
    const id = station.id();
    const scope = s.runner.child();
    try {
      if (mode !== "off demand") mesh.setOnDemand(id, true);
      if (mode === "held on demand") s.runner.fork(Effect.scoped(Effect.andThen(mesh.hold(id, "detail-view"), Effect.never)), scope);
      const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
      await s.run(readAll((await request(s, old, head("/admin/api/overview"))).body));
      await s.time.pass(2 * TICK_MS);
      if (mode !== "held on demand") assert.equal(mesh.busy(id), false, "nothing on it");
      const tries = s.net.tries.length;
      station.deadBelow = Number.MAX_SAFE_INTEGER;
      await s.time.pass(6 * TICK_MS);
      if (mode === "idle on demand") {
        assert.equal(s.net.tries.length, tries, "nothing dialled for no one");
        assert.equal(mesh.isStandby(id), true, "let go of into standby");
        assert.equal(old.usable(), false);
        // The next to ask dials it.
        station.deadBelow = 0;
        const next = await s.run(mesh.link(id, grants("ok", { n: 0 })));
        assert.notEqual(next, old);
        assert.equal((await request(s, next, head("/admin/api/overview"))).status, 200);
      } else {
        assert.ok(s.net.tries.length > tries, "dialled again at once");
        assert.equal(mesh.isStandby(id), false);
      }
    } finally {
      s.runner.close(scope);
      await close(s, station, mesh);
    }
  });

  sim(`the_way_turned_off_under_a_link_${mode.replaceAll(" ", "_")}_${mode === "idle on demand" ? "stands_it_by_undialled" : "dials_it_again"}`, async (s) => {
    const ours = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
    const own = s.relay("https://own.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
    const station = await s.stationOn(ours, [own]);
    const mesh = await s.run(Mesh.make({ ...env(s), onDemandIdleFgMs: 60 * 60_000 }, [ours]));
    const id = `w/${station.id()}`;
    const scope = s.runner.child();
    try {
      if (mode !== "off demand") mesh.setOnDemand(id, true);
      if (mode === "held on demand") s.runner.fork(Effect.scoped(Effect.andThen(mesh.hold(id, "detail-view"), Effect.never)), scope);
      const first = await s.run(mesh.link(id, grants("ok", { n: 0 }), [], []));
      assert.ok(sameRelay(first.via(), ours), `${first.via()}`);
      await s.time.pass(TICK_MS);
      const tries = s.net.tries.length;
      mesh.setWays(id, [own], ["ours"]);
      assert.equal(first.usable(), false, "the way turned off is closed");
      if (mode === "idle on demand") {
        await s.time.pass(CONNECT_TIMEOUT_MS);
        assert.equal(s.net.tries.length, tries, "nothing dialled for no one");
        assert.equal(mesh.isStandby(id), true, "let go of into standby");
        const next = await s.run(mesh.link(id, grants("ok", { n: 0 }), [own], ["ours"]));
        assert.ok(sameRelay(next.pinned, own) || next.pinned === fencedOf([own]), `${next.pinned}`);
        assert.equal((await request(s, next, head("/admin/api/overview"))).status, 200);
      } else {
        await s.until(() => mesh.current(id)?.usable() === true, CONNECT_TIMEOUT_MS);
        assert.ok(s.net.tries.length > tries, "dialled again without a request");
      }
    } finally {
      s.runner.close(scope);
      await close(s, station, mesh);
    }
  });
}

/// A lost idle on-demand link's release is decided under its lease's lock (`#releaseLost`, as `lease.pion` `release`
/// answers at once): one that asks for the station in the same turn (a hold, a request) never gets the dead link; it
/// finds the place standing by and dials it, or, held before the release took the lock, has it dialled again.
sim("a_caller_in_the_same_turn_as_a_lost_idle_on_demand_link_never_gets_the_dead_link", async (s) => {
  const ours = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const own = s.relay("https://own.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const station = await s.stationOn(ours, [own]);
  const mesh = await s.run(Mesh.make({ ...env(s), onDemandIdleFgMs: 60 * 60_000 }, [ours]));
  const id = `w/${station.id()}`;
  const scope = s.runner.child();
  try {
    mesh.setOnDemand(id, true);
    const first = await s.run(mesh.link(id, grants("ok", { n: 0 }), [], []));
    await s.time.pass(TICK_MS);
    mesh.setWays(id, [own], ["ours"]);
    // (in the same turn: a page holds it and a request asks for it)
    s.runner.fork(Effect.scoped(Effect.andThen(mesh.hold(id, "detail-view"), Effect.never)), scope);
    const asked = s.runner.run(mesh.link(id, grants("ok", { n: 0 }), [own], ["ours"]));
    const next = await s.settle(asked);
    assert.notEqual(next, first);
    assert.equal(next.usable(), true, "a live link, never the dead one");
    assert.equal((await request(s, next, head("/admin/api/overview"))).status, 200);
    assert.equal(mesh.isStandby(id), false);
  } finally {
    s.runner.close(scope);
    await close(s, station, mesh);
  }
});

/// The core closed while a link is dialled beside one gone quiet: the link that opens after it is let go, not left
/// open (the dial is the core's fiber, not the race's, so it goes on past the race; mesh.ts `#race`).
sim("a_link_dialled_beside_one_gone_quiet_as_the_core_closes_is_let_go", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  await request(s, old, head("/admin/api/overview"));
  await s.time.pass(2 * TICK_MS);
  const before = station.conns.length;
  station.deadBelow = before;
  // The station has the new connection (its credential not answered yet): the core closes.
  await s.until(() => station.conns.length > before);
  await s.run(mesh.close());
  await s.time.pass(CONNECT_TIMEOUT_MS + RETIRE_MS);
  assert.ok(station.conns.every((c: J) => c.isClosed()), "every connection closed");
});

/// The network gone a while, the station not: the link raced beside the old one at its first missed ping is let go,
/// the old one kept with what is open on it, once anything comes on it again.
for (const pause of [6_000, 10_000]) {
  sim(`a_link_back_after_${pause}_ms_without_its_network_is_kept_with_what_is_open_on_it`, async (s) => {
    const a = s.relay("https://a.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
    const b = s.relay("https://b.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
    const { station, mesh, id } = await onRelays(s, [a, b]);
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
    await s.time.pass(2 * TICK_MS);
    const conns = station.conns.length;
    for (const r of [a, b]) s.net.down(r, pause);
    await s.time.pass(pause + 4 * TICK_MS);
    assert.equal(mesh.current(id), link);
    assert.equal(link.closed(), null);
    assert.ok(station.conns.slice(conns).every((c: J) => c.isClosed()), "the one raced beside it let go");
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
    await close(s, station, mesh);
  });
}

/// 2026-10-08: bft in Tokyo, phones in China. The phone's own relay (Beijing's, nearest it) lost a third of what went
/// between it and the station, and the phone dialled the station there alone: most tries waited out CONNECT_TIMEOUT_MS,
/// those that got through answered in seconds. Dialled every way at once, the link is the first through; the requests
/// settle on the way that answers quickest, and stay there.
/// One connection, a path through every relay both ends are on: the relay its packets go through going away, they go
/// on through another once that path is given up (PATH_IDLE_MS), the link and what is asked on it going on, not
/// replaced (2026-10-29: a link moved to another way took the adb tunnels and the event stream on it with it).
sim("a_relay_going_away_moves_the_links_packets_to_another_and_the_link_goes_on", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  assert.ok(sameRelay(via(mesh, id), a), `through ${via(mesh, id)}`);
  s.net.down(a, 60 * 60_000);
  const started = s.time.now();
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  assert.ok(s.time.now() - started < PATH_IDLE_MS + 2_000, `answered ${s.time.now() - started} ms after it was asked`);
  assert.ok(sameRelay(via(mesh, id), b), `through ${via(mesh, id)}`);
  assert.equal(mesh.current(id), link);
  assert.equal(station.conns.filter((c) => !c.isClosed()).length, 1);
  await close(s, station, mesh);
});

/// 2026-10-29: a station 2–3 s away through every relay, its pings answered past PING_TIMEOUT_MS. Its one connection was
/// let go at each third ping and dialled anew, the dial not done in CONNECT_TIMEOUT_MS: the device never reached it.
/// The link it has is kept, and what is asked on it answered.
sim("a_station_whose_pings_come_back_late_keeps_its_one_link", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 800 }, station: { ms: 800 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 850 }, station: { ms: 850 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await s.time.pass(12 * TICK_MS);
  assert.equal(mesh.current(id), link);
  assert.equal(station.conns.length, 1);
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// 2026-11-09: devices in China, stations in Tokyo, their one connection through still.fail's own relay, which from
/// there came to lose most of what went. Its pings unanswered, it was let go and dialled again through the same relay,
/// every 15–40 s for an evening, while another relay reached the station at once. Dialled again on every relay's own
/// endpoint too, the requests go on through the other.
sim("a_link_let_go_on_a_relay_losing_its_packets_is_dialled_anew_on_the_others_too", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 5 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 40 }, station: { ms: 60 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  assert.ok(sameRelay(via(mesh, id), a), `through ${via(mesh, id)}`);
  s.net.leg(a, "device").loss = 0.95;
  await s.time.pass(12 * TICK_MS);
  assert.ok(sameRelay(via(mesh, id), b), `through ${via(mesh, id)}`);
  const now = mesh.current(id)!;
  assert.notEqual(now, link);
  assert.equal((await request(s, now, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// 2026-10-30: a phone on a slow mobile network (nomofu's, round trips of 2–4 s to every relay), back from the
/// background: getting onto the relays again and the handshake took past CONNECT_TIMEOUT_MS, and the connection that
/// came a moment later was closed as too late and dialled anew, the station shown as coming back all the while. The
/// first dial's connection is the link, however long it took to come.
sim("a_device_slow_to_reach_its_relays_is_linked_by_its_first_dial", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 1800 }, station: { ms: 100 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 1900 }, station: { ms: 100 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const started = s.time.now();
  await reach(s, mesh, id);
  // Onto the relay (4 legs), the handshake (a round trip) and the request (another): nothing dialled twice.
  const once = 4 * 1800 + 2 * 2 * (1800 + 100);
  assert.ok(s.time.now() - started < once + 2_000, `answered ${s.time.now() - started} ms after it was asked`);
  assert.equal(s.net.tries.filter((t) => t.to === station.id()).length, 1, `${s.net.tries.length} dials`);
  await close(s, station, mesh);
});

sim("a_device_whose_own_relay_loses_the_station_is_linked_through_the_others", async (s) => {
  // a: next to the device, the station 70 ms away losing 35% (Beijing); b: 30 ms each side (Hong Kong); c: the station
  // next to it, the device 150 ms away (Cloudflare, Tokyo).
  const a = s.relay("https://a.relay.test/", { station: { ms: 70, loss: 0.35 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 150 }, station: { ms: 5 } });
  const { station, mesh, id: bare } = await onRelays(s, [a, b, c]);
  const id = `w/${bare}`;
  // A read as the core asks one, whole: how long it takes.
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const read = async () => {
    const started = s.time.now();
    const status = await s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
    assert.equal(status, 200);
    return s.time.now() - started;
  };
  // The first: answered, not failed, though the way that came through first may be a's (its head is asked on another
  // way too if slow, but its body comes the way its head did: through a, losing a third, that can take a while).
  await read();
  // A minute on: through b, the best of them, and only KEEP_WAYS ways open; reads answered at once.
  await s.time.pass(60_000);
  for (let i = 0; i < 10; i++) {
    const took = await read();
    assert.ok(took < 2 * truly(s, b) + 400, `a read after ${took} ms`);
  }
  assert.ok(sameRelay(via(mesh, id), b), `through ${via(mesh, id)}: ${JSON.stringify(mesh.measured(id))}`);
  assert.ok(mesh.ways(id).length <= KEEP_WAYS, `${mesh.ways(id).length} ways open`);
  // Half an hour on, a lossy way among them: requests stay on b.
  const moves = mesh.moves(id);
  await s.time.pass(30 * 60_000);
  assert.ok(sameRelay(via(mesh, id), b), `through ${via(mesh, id)}`);
  assert.ok(mesh.moves(id) - moves <= 1, `moved ${mesh.moves(id) - moves} times`);
  // Closed: nothing of it left open.
  await close(s, station, mesh);
  await s.time.pass(60_000);
  assert.equal(s.net.open().length, 0, s.net.open().map((c) => `${c.endpoint.side} ${c.way.relay} ${c.reason?.kind ?? "open"} peer ${c.peer.reason?.kind ?? "open"}`).join("; "));
});

/// A read let go of while the station is slow to answer it (a player gone elsewhere, its view closed): its stream goes
/// with it, and the station stops sending what no one would read.
sim("a_read_let_go_of_before_its_answer_stops_the_station_sending_it", async (s) => {
  const a = s.relay("https://a.relay.test/", { station: { ms: 10 } });
  const { station, mesh, id: bare } = await onRelays(s, [a]);
  const id = `w/${bare}`;
  await reach(s, mesh, id);
  const wire = wireOf(s, mesh);
  station.lateMs = 5_000;
  const read = Effect.scoped(Effect.flatMap(wire.request(StationAddr.parse(id), { method: "GET", path: "/admin/api/part", headers: [] }, new Uint8Array()), (r) => readAll(r.body)));
  await s.run(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(read);
      yield* Effect.sleep(1_000);
      yield* Fiber.interrupt(reading);
    }),
  );
  await s.time.pass(10_000);
  assert.deepEqual(station.letGo, ["/admin/api/part"]);
  await close(s, station, mesh);
});

/// A read slow on its way is asked on another as well; one kept current in the background (a batch of the history, a
/// file brought after all else: requests.ts NO_HEDGE) is never asked twice at once, and the mark goes to no station.
/// (Over a mesh whose ways are given here: its link slow until let go, another way at hand.)
sim("a_read_in_the_background_slow_on_its_way_is_not_asked_on_another_as_well", async (s) => {
  const asked: string[] = [];
  let go: () => void = () => {};
  const slow = Effect.callback<void>((resume) => {
    go = () => resume(Effect.void);
  });
  const wayOf = (name: string, answer: Effect.Effect<void>) => ({
    request: (h: RequestHead) => Effect.andThen(
      Effect.sync(() => void asked.push(`${name} ${h.path}${h.headers.some(([k]) => k.toLowerCase() === NO_HEDGE) ? " marked" : ""}`)),
      Effect.as(answer, { status: 200, headers: [], body: { take: Effect.succeed(null) }, cancel: () => {} }),
    ),
    path: () => "direct",
    via: () => null,
    conn: { closeReason: () => null },
    closed: () => null,
  }) as unknown as Link;
  const main = wayOf("main", slow);
  const other = wayOf("other", Effect.void);
  const mesh = {
    link: () => Effect.succeed(main), hedgeAfter: () => HEDGE_FLOOR_MS, standby: () => other, replaced: () => Effect.never,
    now: () => s.time.now(), outran: () => {}, dropWay: () => {},
  } as unknown as Mesh;
  const status = new Status(s.host, s.runner);
  const wire = new MeshWire({ mesh: () => Effect.succeed(mesh), meshNow: () => mesh, credentials: () => grants("ok", { n: 0 }), relays: () => [], status: () => status });
  const addr = StationAddr.parse("w/st");
  const ask = (h: RequestHead) => s.runner.run(Effect.scoped(Effect.map(wire.request(addr, h, new Uint8Array()), (r) => r.status)));
  assert.equal(await s.settle(ask({ method: "GET", path: "/admin/api/slow", headers: [] })), 200);
  assert.deepEqual(asked, ["main /admin/api/slow", "other /admin/api/slow"], "a read in sight: asked on the other way too");
  asked.length = 0;
  const batch = ask({ method: "POST", path: "/admin/api/batch", headers: [[READS, "1"], [NO_HEDGE, "1"], ["accept", NDJSON]] });
  await s.time.pass(10 * HEDGE_FLOOR_MS);
  assert.deepEqual(asked, ["main /admin/api/batch"], "in the background: asked once, the mark the wire's alone");
  go();
  assert.equal(await s.settle(batch), 200);
});

sim("mesh_wire_skips_speed_timing_for_streamed_batch_replies_and_times_whole_json_fallback", async (s) => {
  const timedPaths: string[] = [];
  let replyHeaders: [string, string][] = [];
  const main = {
    request: () => Effect.succeed({ status: 200, headers: replyHeaders, body: { take: Effect.succeed(null) }, cancel: () => {} }),
    path: () => "relay",
    via: () => "https://r.relay.test/",
    speedKey: () => "https://r.relay.test/",
    conn: { closeReason: () => null },
    closed: () => null,
  } as unknown as Link;
  let currentPath = "";
  const mesh = {
    link: () => Effect.succeed(main),
    hedgeAfter: () => HEDGE_FLOOR_MS,
    standby: () => null,
    replaced: () => Effect.never,
    now: () => s.time.now(),
    outran: () => {},
    dropWay: () => {},
    timed: (_key: string, _via: string, body: unknown) => {
      timedPaths.push(currentPath);
      return body;
    },
  } as unknown as Mesh;
  const status = new Status(s.host, s.runner);
  const wire = new MeshWire({ mesh: () => Effect.succeed(mesh), meshNow: () => mesh, credentials: () => grants("ok", { n: 0 }), relays: () => [], status: () => status });
  const addr = StationAddr.parse("w/st");
  const ask = async (label: string, h: RequestHead, resHeaders: [string, string][]) => {
    currentPath = label;
    replyHeaders = resHeaders;
    return s.settle(s.runner.run(Effect.scoped(Effect.map(wire.request(addr, h, new Uint8Array()), (r) => r.status))));
  };
  const batchHead: RequestHead = { method: "POST", path: "/admin/api/batch", headers: [[READS, "1"], [NO_HEDGE, "1"], ["accept", `${BATCH_LINES}, application/json`]] };
  assert.equal(await ask("new-stream", batchHead, [["content-type", BATCH_LINES]]), 200);
  assert.equal(await ask("old-ndjson", batchHead, [["content-type", NDJSON]]), 200);
  assert.equal(await ask("old-json", batchHead, [["content-type", "application/json"]]), 200);
  assert.equal(await ask("sse", { method: "GET", path: "/admin/api/events", headers: [["accept", "text/event-stream"]] }, []), 200);
  assert.deepEqual(timedPaths, ["old-json"]);
});

/// One in the background whose way is gone under it is still asked again on the link put in its place.
sim("a_read_in_the_background_whose_link_is_replaced_is_answered_on_the_new_one", async (s) => {
  const { mesh, station } = await setup(s);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(`w/${station.id()}`);
  const batch: RequestHead = { method: "POST", path: "/admin/api/batch", headers: [[READS, "1"], [NO_HEDGE, "1"]] };
  const ask = (h: RequestHead) => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, h, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  assert.equal(await s.settle(ask(batch)), 200);
  station.deadBelow = station.conns.length;
  const asked = ask(batch);
  await s.time.pass(50);
  s.wakes.wake(network(s.host));
  assert.equal(await s.settle(asked), 200);
  assert.equal(station.conns.length, 2);
  await close(s, station, mesh);
});

/// Two ways as good as each other: the requests are not moved back and forth between them.
sim("ways_as_good_as_each_other_are_not_swapped", async (s) => {
  const a = s.relay("https://a.relay.test/", { station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { station: { ms: 20 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  await reach(s, mesh, id);
  await s.time.pass(60 * 60_000);
  assert.ok(mesh.moves(id) <= 1, `moved ${mesh.moves(id)} times in an hour`);
  await close(s, station, mesh);
});

/// Two large replies through b side by side, each coming at half its speed: b is taken to be as fast as the two came
/// together, not as either did. Each alone held a relay path to a station at a third of its speed, and it lost to ways
/// never tried (2026-10-28).
sim("replies_side_by_side_tell_how_fast_their_way_is_together", async (s) => {
  const b = s.relay("https://b.relay.test/", { device: { ms: 20, bps: 256 * 1024 } });
  const { station, mesh, id: bare } = await onRelays(s, [b]);
  const id = `w/${bare}`;
  await reach(s, mesh, id);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const big = Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/big", headers: [] }, new Uint8Array()), (r) => readAll(r.body)));
  await s.run(Effect.all([big, big], { concurrency: "unbounded" }));
  const seen = mesh.speed(id, b);
  assert.ok(seen !== null && seen > 0.75 * 256 * 1024, `b at ${seen} B/s, its line 256 KiB/s`);
  await close(s, station, mesh);
});

/// A file's part of megabytes coming through a slow relay: the pings wait behind it on the line and come late, but the
/// station is there, its reply still coming, and its one link is kept. A phone downloading through a slow relay had its
/// link let go as dead every few seconds, each part cut (2026-11-07).
sim("a_link_bringing_a_large_reply_slowly_is_not_let_go_for_its_late_pings", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20, bps: 128 * 1024 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 60, bps: 128 * 1024 } });
  const { station, mesh, id: bare } = await onRelays(s, [a, b]);
  const id = `w/${bare}`;
  await reach(s, mesh, id);
  await s.time.pass(60_000);
  const wire = wireOf(s, mesh);
  const read = Effect.scoped(Effect.flatMap(wire.request(StationAddr.parse(id), { method: "GET", path: "/admin/api/big?mb=4", headers: [] }, new Uint8Array()), (r) => readAll(r.body)));
  const got = await s.run(Effect.result(read), 10 * 60_000);
  assert.equal(got._tag, "Success", got._tag === "Failure" ? `cut: ${got.failure.message}` : "");
  assert.equal(got._tag === "Success" ? got.success.length : 0, 4 * 1024 * 1024);
  await close(s, station, mesh);
});

/// Every relay's speed as devices get it is told (`mesh.speed`), with the relay and its paths: the relays are compared
/// network by network from these, where before a way's speed was only kept on the device and told
/// nowhere. Once a minute at most for a station and relay: a video's every part would be far too many.
sim("a_ways_speed_is_told_once_a_minute", async (s) => {
  const b = s.relay("https://b.relay.test/", { device: { ms: 20, bps: 256 * 1024 } });
  const station = await s.stationOn(b, []);
  const e = env(s);
  const mesh = await s.run(Mesh.make(e, [b]));
  const id = `w/${station.id()}`;
  const spans = spansOf(e.tracer);
  await reach(s, mesh, id);
  const wire = wireOf(s, mesh);
  const big = Effect.scoped(Effect.flatMap(wire.request(StationAddr.parse(id), { method: "GET", path: "/admin/api/big", headers: [] }, new Uint8Array()), (r) => readAll(r.body)));
  await s.run(big);
  await s.run(big);
  e.tracer.flush();
  await s.until(() => spans.some((x) => x.name === "mesh.speed"));
  const told = spans.filter((x) => x.name === "mesh.speed");
  assert.equal(told.length, 1, JSON.stringify(told));
  const at = told[0]!.at;
  assert.equal(at["stillfail.via"], "b.relay.test");
  assert.ok(Number(at["stillfail.bytes"]) >= SPEED_MIN_BYTES, JSON.stringify(at));
  assert.ok(Number(at["stillfail.bps"]) > 0.75 * 256 * 1024 && Number(at["stillfail.bps"]) < 1.25 * 256 * 1024, JSON.stringify(at));
  assert.equal(at["stillfail.current"], true);
  await s.time.pass(SPEED_SAID_MS);
  await s.run(big);
  e.tracer.flush();
  await s.until(() => spans.filter((x) => x.name === "mesh.speed").length === 2);
  await close(s, station, mesh);
});

/// Asked to measure (remeasure), a way just dialled that is clearly quicker is moved to at once, and each way shows
/// on its own, relays on the same host too. Its deviation started at half its round trip (RFC 6298's start, for a
/// timeout) and it scored twice its round trip: the requests stayed on a way 40% slower (side run, 2026-10-08).
sim("a_way_just_dialled_and_clearly_quicker_is_taken_when_asked", async (s) => {
  const a = s.relay("https://a.relay.test/", { station: { ms: 100 } });
  const b = s.relay("https://a.relay.test:444/", { device: { ms: 60 } });
  const station = await s.stationOn(b, a);
  const id = station.id();
  const mesh = await s.run(Mesh.make(env(s), [a]));
  await reach(s, mesh, id);
  assert.ok(sameRelay(via(mesh, id), a), `${via(mesh, id)}`);
  (mesh.relays as string[]).push(b);
  await s.run(mesh.remeasure(id));
  assert.equal(via(mesh, id), b, JSON.stringify(mesh.measured(id)));
  assert.equal(mesh.measured(id)!.relays.length, 2, JSON.stringify(mesh.measured(id)));
  await close(s, station, mesh);
});

/// A station on the phone's LAN, at home on a (the device's own relay, far) and held on b (near): the phone's link to it
/// on b's own endpoint comes through first, the main endpoint's through a after it and direct once iroh punches a hole.
async function onLan(s: Sim, quietAfterMs?: number) {
  s.net.direct = { ms: 3 };
  s.net.lan = { punchMs: 500, quietAfterMs };
  const a = s.relay("https://a.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const e = env(s);
  const mesh = await s.run(Mesh.make(e, [a, b]));
  return { station, mesh, id: station.id(), tracer: e.tracer };
}

/// The spans `tracer` sends from now on, by name, each with its attributes.
function spansOf(tracer: Tracer): { name: string; at: Record<string, unknown> }[] {
  const seen: { name: string; at: Record<string, unknown> }[] = [];
  tracer.setExport((body) =>
    Effect.sync(() => {
      for (const r of JSON.parse(Buffer.from(body).toString()).resourceSpans)
        for (const sc of r.scopeSpans)
          for (const sp of sc.spans) seen.push({ name: sp.name, at: Object.fromEntries(sp.attributes.map((a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]])) });
    }),
  );
  return seen;
}

const direct = (mesh: Mesh, id: string) => mesh.current(id)?.path() === "direct";

sim("an_unmeasured_path_has_no_reported_round_trip", async (s) => {
  const relay = s.relay("https://a.relay.test/", { station: { ms: 10 } });
  const { station, mesh, id } = await onRelays(s, [relay]);
  await reach(s, mesh, id);
  const link = mesh.current(id)!;
  const paths = link.conn.paths.bind(link.conn);
  link.conn.paths = () => paths().map((p) => ({ ...p, rttMs: null }));
  assert.equal(link.net().rttMs, null);
  assert.match(link.paths(), /\? \d+\/\d+/);
  await close(s, station, mesh);
});

/// 2026-11-18: Windows dialling Windows went on direct while iroh marked none of its ways chosen (one chosen way an
/// endpoint to another, left unmarked by a second link to the same station or a way moved between interfaces), and the
/// page said 正在选择线路 for good. The way its packets go is the one it goes by.
sim("a_link_iroh_marks_no_way_of_goes_by_the_way_its_packets_take", async (s) => {
  const relay = s.relay("https://a.relay.test/", { station: { ms: 10 } });
  const { station, mesh, id } = await onRelays(s, [relay]);
  await reach(s, mesh, id);
  const link = mesh.current(id)!;
  const ip = { id: "1", selected: false, relay: null, ip: "192.168.1.5:51234", rttMs: 0.4, txPackets: 12, lostPackets: 0 };
  link.conn.paths = () => [ip];
  assert.equal(link.net().path, "direct");
  assert.equal(link.net().rttMs, 0.4);
  assert.deepEqual(link.net().packets, { path: "1", sent: 12, lost: 0 });
  assert.equal(link.path(), "direct");
  assert.equal(link.via(), null);
  // A relay's way kept beside it, nothing sent on it: the direct way, which carries the packets.
  const spare = { id: "0", selected: false, relay: "https://a.relay.test/", ip: null, rttMs: 30, txPackets: 0, lostPackets: 0 };
  link.conn.paths = () => [spare, ip];
  assert.equal(link.net().path, "direct");
  assert.equal(link.net().relay, null);
  assert.equal(link.pathShape(), "0@https://a.relay.test/,*1@192.168.1.5:51234");
  // Only the relay's carried any: through the relay.
  link.conn.paths = () => [{ ...spare, txPackets: 5 }, { ...ip, txPackets: 0 }];
  assert.equal(link.net().path, "relay");
  assert.equal(link.via(), "https://a.relay.test/");
  // Nothing sent yet on a relay's and a direct way: not chosen yet.
  link.conn.paths = () => [spare, { ...ip, txPackets: 0 }];
  assert.equal(link.net().path, null);
  // What iroh marks is the way, whatever was sent.
  link.conn.paths = () => [{ ...spare, selected: true }, ip];
  assert.equal(link.net().path, "relay");
  await close(s, station, mesh);
});

/// 2026-10-17: a phone on its station's LAN went on through a relay most of the time. Its link came through first on a
/// relay's own endpoint, and the main endpoint's, gone direct beside it, waited BETTER_TICKS and MIN_STAY_MS to be
/// taken, minutes on a phone opened for a while; gone quiet as the phone slept, it waited EXPLORE_MS to be dialled
/// again. The requests go direct within seconds, from the start and as the phone comes back.
sim("a_phone_on_its_stations_lan_goes_direct_within_seconds", async (s) => {
  const { station, mesh, id } = await onLan(s);
  const started = s.time.now();
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id), 60_000);
  assert.ok(s.time.now() - started <= 3 * TICK_MS, `direct ${s.time.now() - started} ms after the first link`);
  // Its ways as a span says them: the one chosen, at the station's address.
  assert.match(mesh.current(id)!.paths(), /^\*127\.0\.0\.1:\d+ \d+ms \d+\/\d+$/);
  // Back from sleep: every connection it had is gone at the station.
  station.deadBelow = station.conns.length;
  s.wakes.wake(network(s.host));
  await s.until(() => !direct(mesh, id), 60_000);
  const woke = s.time.now();
  await s.until(() => direct(mesh, id), 5 * 60_000);
  assert.ok(s.time.now() - woke <= 3 * TICK_MS, `direct again ${s.time.now() - woke} ms after the phone came back`);
  // And stays so.
  const moves = mesh.moves(id);
  await s.time.pass(30 * 60_000);
  assert.ok(direct(mesh, id));
  assert.equal(mesh.moves(id), moves);
  await close(s, station, mesh);
});

/// 2026-10-17, studio and a phone on its LAN: the path iroh punched went quiet seconds after it opened, and the requests
/// on it waited out iroh's 15 s each time before going back through a relay. The station says its LAN addresses with its
/// answer to the credential; the device dials them on an endpoint of its own, by address alone, and the requests go
/// there and stay.
sim("a_station_on_the_lan_is_dialled_at_its_lan_addresses_and_the_requests_stay_there", async (s) => {
  const { station, mesh, id } = await onLan(s, 5_000);
  station.lan = station.addr().ips;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id), 60_000);
  const moves = mesh.moves(id);
  await s.time.pass(10 * 60_000);
  assert.ok(direct(mesh, id), JSON.stringify(mesh.measured(id)));
  assert.ok(mesh.moves(id) - moves <= 1, `moved ${mesh.moves(id) - moves} times in ten minutes`);
  assert.equal((await request(s, mesh.current(id)!, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// A device that reached a station on its LAN once, its next run dialling it with every relay a dozen seconds away.
async function rememberedOnLan(s: Sim, deviceMs: number) {
  const { station, mesh, id } = await onLan(s);
  station.lan = station.addr().ips;
  await reach(s, mesh, id);
  await s.until(() => s.host.storage.has(STATION_MESH.addressesKey));
  await s.run(mesh.close());
  const [a, b] = mesh.relays as [string, string];
  s.relay(a, { device: { ms: deviceMs }, station: { ms: 40 } });
  s.relay(b, { device: { ms: deviceMs }, station: { ms: 10 } });
  const next = await s.run(Mesh.make(env(s), [a, b]));
  return { station, mesh: next, id };
}

/// 2026-11-18: the web and Android, their stations' LAN addresses kept from before, off that LAN (or a web page, which
/// dials no address), with every relay slow to get onto: each dial counted CONNECT_TIMEOUT_MS from its start as one at
/// addresses, ran out before the endpoint was on a relay, and the next bound it anew, for up to 25 minutes. Given
/// relays, its time counts once it is on one, and the first dial is the link.
sim("a_device_off_the_lan_it_kept_addresses_of_waits_for_its_relays_before_its_dial_runs_out", async (s) => {
  const { station, mesh, id } = await rememberedOnLan(s, 3_000);
  s.net.away = true;
  const endpoint = mesh.endpoint();
  const tries = s.net.tries.length;
  const started = s.time.now();
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 60_000);
  // Onto a relay (4 legs of 3 s) is past CONNECT_TIMEOUT_MS by itself.
  assert.ok(s.time.now() - started > CONNECT_TIMEOUT_MS, `reached ${s.time.now() - started} ms after it was asked`);
  assert.equal(mesh.endpoint(), endpoint, "the endpoint was not bound anew");
  assert.ok(s.net.tries.slice(tries).some((t) => t.to === id && t.ips), "the addresses it kept were dialled");
  assert.equal(s.net.tries.slice(tries).filter((t) => t.to === id && t.ips).length, 1, "dialled once at them");
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// A dial goes on as its endpoint gets onto a relay: a fixed 250 ms between looks held nine of a phone's eleven first
/// dials for all of it. With no relay to be had it still looks rarely, and stops at ONTO_MAX_MS.
sim("a_dial_goes_on_soon_after_its_endpoint_is_on_a_relay_and_looks_rarely_while_none_answers", async (s) => {
  const started = s.time.now();
  const on = started + 30;
  await s.run(onARelay({ relayStatus: () => [{ url: "relay", connected: s.time.now() >= on }] }, false));
  assert.ok(s.time.now() - on <= 40, `went on ${s.time.now() - on} ms after it was on a relay`);

  let looks = 0;
  const from = s.time.now();
  await s.run(onARelay({ relayStatus: () => (looks++, [{ url: "relay", connected: false }]) }, false), ONTO_MAX_MS + 1_000);
  assert.ok(s.time.now() - from >= ONTO_MAX_MS && s.time.now() - from <= ONTO_MAX_MS + 250, `gave up after ${s.time.now() - from} ms`);
  assert.ok(looks <= 126, `looked ${looks} times`);
});

/// The same device back on that LAN, no relay reached yet: the addresses it kept answer, and nothing waits for a relay.
sim("a_device_on_the_lan_it_kept_addresses_of_is_linked_there_before_any_relay", async (s) => {
  const { station, mesh, id } = await rememberedOnLan(s, 60_000);
  const started = s.time.now();
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 60_000);
  assert.ok(s.time.now() - started < 5_000, `reached ${s.time.now() - started} ms after it was asked`);
  assert.ok(mesh.endpoint().relayStatus().every((r) => !r.connected), JSON.stringify(mesh.endpoint().relayStatus()));
  assert.equal(link.path(), "direct");
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// A station on the device's tailnet (Tailscale), at home on a (far) and held on b (near), its
/// Tailscale address `ms` away: no hole punched, Tailscale carrying it.
async function onTailnet(s: Sim, ms: number) {
  s.net.direct = { ms };
  const a = s.relay("https://a.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  station.tailnet = station.addr().ips;
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  return { station, mesh, id: station.id(), a, b };
}

/// Where the station said it is reached straight is kept: the next run dials it there at once, beside the relays,
/// and reaches it with none of them answering.
sim("a_station_said_tailnet_is_kept_and_reached_with_the_relays_down", async (s) => {
  const { station, mesh, id, a, b } = await onTailnet(s, 3);
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id), 60_000);
  await s.run(mesh.close());
  s.net.down(a, 60 * 60_000);
  s.net.down(b, 60 * 60_000);
  const next = await s.run(Mesh.make(env(s), [a, b]));
  const started = s.time.now();
  const link = await s.run(next.link(id, grants("ok", { n: 0 })));
  assert.equal(link.path(), "direct");
  assert.ok(s.time.now() - started < 5_000, `reached ${s.time.now() - started} ms after it was asked`);
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, next);
});

/// 2026-11-03: a station in WSL with mirrored networking says the Windows machine's own addresses; the Windows app's
/// packets to them reach it, its answers go back into WSL. Each dial given them went unanswered (CONNECT_TIMEOUT_MS,
/// again and again for hours) while a phone came through a relay. After one such dial the next goes through the relays
/// on their own endpoints too, and comes through.
sim("a_station_said_addresses_that_answer_no_handshake_is_reached_through_a_relay", async (s) => {
  const { station, mesh, id, a, b } = await onTailnet(s, 1);
  s.net.oneWay = true;
  station.tailnet = [];
  station.lan = station.addr().ips;
  await reach(s, mesh, id);
  await s.run(mesh.close());
  // The next run dials it at the addresses it said.
  const next = await s.run(Mesh.make(env(s), [a, b]));
  const started = s.time.now();
  const link = await s.run(Effect.retry(next.link(id, grants("ok", { n: 0 })), { times: 3 }), 5 * 60_000);
  assert.ok(s.time.now() - started <= 2 * CONNECT_TIMEOUT_MS + 5_000, `reached ${s.time.now() - started} ms after it was asked`);
  assert.ok(s.net.tries.some((t) => t.to === id && t.ips), "the addresses it said were dialled");
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, next);
});

/// A workspace turns ways off (its `ways_off`): its stations are not reached that way, and a way open to one when it
/// is turned off is let go, the requests on another. still.fail's own relay off keeps the device off the main endpoint
/// (at home there): every relay left is reached on its own endpoint.
sim("ways_a_workspace_turned_off_are_not_gone", async (s) => {
  const { station, mesh, id, a, b } = await onTailnet(s, 3);
  const ask = (off: string[]) => s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, off));
  const gone = (pred: (l: Link) => boolean) => [mesh.current(id), ...mesh.ways(id).map((w) => w.link)].some((l) => l !== null && l.usable() && pred(l));
  const link = await ask([a, TAILNET]);
  assert.ok(sameRelay(link.via(), b), `${link.via()}`);
  for (let t = 0; t < 10 * 60_000; t += TICK_MS) {
    await s.time.pass(TICK_MS);
    await ask([a, TAILNET]);
    assert.ok(!gone((l) => l.pinned === null || l.pinned === TAILNET || sameRelay(l.via(), a)), JSON.stringify(mesh.measured(id)));
  }
  assert.ok(!s.net.tries.some((t) => t.to === id && t.ips), "the tailnet was not dialled");
  // b off now, a on: the way through b goes, the requests on the main endpoint (or a's own way), the tailnet now on.
  await ask([b]);
  assert.ok(!gone((l) => sameRelay(l.via(), b)), JSON.stringify(mesh.measured(id)));
  assert.equal((await request(s, await ask([b]), head("/admin/api/overview"))).status, 200);
  await s.until(() => mesh.current(id)?.pinned === TAILNET, MIN_STAY_MS + 2 * 60_000);
  await close(s, station, mesh);
});

/// One of still.fail's relays turned off alone keeps the device off the main endpoint (at home on it), but not off the
/// paths iroh punches: the station is dialled on the fence of the relays left as well, at home on those alone, and goes
/// direct through them (2026-11-16: a workspace turned its relays in China off, and its station in Tokyo was reached
/// through a relay alone from a device behind a proxy in Japan). Direct turned off too, no fence.
sim("a_relay_turned_off_alone_leaves_the_punched_paths_on", async (s) => {
  const { station, mesh, id } = await onLan(s);
  const [a, b] = mesh.relays;
  const ask = (off: string[]) => s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, off));
  const offA = (l: Link) => l.pinned === null || sameRelay(l.via(), a!);
  const open = () => [mesh.current(id), ...mesh.ways(id).map((w) => w.link)].filter((l): l is Link => l !== null && l.usable());
  await ask([a!]);
  await s.until(() => direct(mesh, id), MIN_STAY_MS + 2 * 60_000);
  assert.ok(mesh.current(id)!.pinned!.startsWith("fenced:"), `${mesh.current(id)!.pinned}`);
  for (let t = 0; t < 5 * 60_000; t += TICK_MS) {
    await s.time.pass(TICK_MS);
    await ask([a!]);
    assert.ok(!open().some(offA), JSON.stringify(mesh.measured(id)));
  }
  assert.equal((await request(s, await ask([a!]), head("/admin/api/overview"))).status, 200);
  // Direct off as well: the fence is let go, the requests through b's own endpoint.
  await ask([a!, DIRECT]);
  assert.ok(!open().some((l) => l.pinned?.startsWith("fenced:") === true || offA(l)), JSON.stringify(mesh.measured(id)));
  assert.ok(sameRelay(via(mesh, id), b!), `${via(mesh, id)}`);
  await close(s, station, mesh);
});

/// An entry is let go with the relay it leads to or the relay whose machine it is on turned off, and kept with any other
/// turned off (each turned off alone took every entry with it).
sim("an_entry_goes_with_its_relays_turned_off_alone", async (s) => {
  const hongKong = s.relay("https://hong-kong.relay.test/", { device: { ms: 500 }, station: { ms: 40 } });
  const beijing = s.relay("https://beijing.relay.test/", { device: { ms: 600 }, station: { ms: 600 } });
  const other = s.relay("https://other.relay.test/", { device: { ms: 700 }, station: { ms: 700 } });
  const beijingEntry = s.net.entry("https://beijing.relay.test:8443/", hongKong, { device: { ms: 20 }, station: { ms: 40 } });
  const station = await s.stationOn(hongKong, [beijing, other]);
  const mesh = await s.run(Mesh.make(env(s), [hongKong, beijing, other], [beijingEntry], { [beijingEntry]: hongKong }));
  const id = station.id();
  const ask = (off: string[]) => s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, off));
  await ask([other]);
  await s.time.pass(3 * EXPLORE_MS);
  assert.ok(sameRelay(via(mesh, id), beijingEntry), `through ${via(mesh, id)}: ${JSON.stringify(mesh.measured(id))}`);
  await ask([beijing]);
  await s.time.pass(3 * EXPLORE_MS);
  assert.ok(sameRelay(via(mesh, id), hongKong), `through ${via(mesh, id)}: ${JSON.stringify(mesh.measured(id))}`);
  assert.equal((await request(s, await ask([beijing]), head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

/// While the app keeps its record, each tick of a station's ways (more than one to choose between) is a line: what went
/// over each since the last, in and out, and each path's packets sent and lost.
sim("each_tick_of_a_stations_ways_is_a_line_of_the_record_while_it_is_kept", async (s) => {
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };
  try {
    const a = s.relay("https://a.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
    const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
    const { station, mesh, id } = await onRelays(s, [a, b]);
    await reach(s, mesh, id);
    const ways = /^conn ways: [0-9a-f]{8} \S+ in=\+\d+B out=\+\d+B missed=\d+ \[\*?\S+ (\d+ms|\?) \+\d+\/\d+/;
    await s.until(() => lines.some((l) => ways.test(l)), 3 * TICK_MS);
    await close(s, station, mesh);
  } finally {
    s.host.recorder = undefined;
  }
});

/// A workspace's own relay (cloud directory.ts setRelays): its station is on that relay alone, the device's endpoint on
/// still.fail's; told the workspace's relays, the device reaches the station through it.
sim("reaches_a_station_through_its_workspaces_own_relay", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 5 }, station: { ms: 5 } });
  const b = s.relay("https://ws.relay.test/", { device: { ms: 20 }, station: { ms: 5 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [b], discovery: false, relayOnly: true });
  await s.settle(station.endpoint.online());
  const id = station.id();
  const mesh = await s.run(Mesh.make(env(s), [a]));
  const link = await reach(s, mesh, id, [b]);
  assert.ok(sameRelay(link.via(), b), `${link.via()}`);
  assert.deepEqual(mesh.relaysFor(id), [a, b]);
  // Its endpoint stays on still.fail's relay alone; a link asked for again without saying keeps the station's relays.
  assert.deepEqual(mesh.relays, [a]);
  assert.equal(await s.run(mesh.link(id, grants("ok", { n: 0 }))), link);
  assert.deepEqual(mesh.relaysFor(id), [a, b]);
  await close(s, station, mesh);
});

/// Two ways open to a station (its workspace turned the main endpoint's punched paths off: a way on each relay's own
/// endpoint), both answering their pings; and a wire over them that knows of that.
async function twoWays(s: Sim) {
  const a = s.relay("https://a.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const { station, mesh, id: bare } = await onRelays(s, [a, b]);
  const id = `w/${bare}`;
  const status = new Status(s.host, s.runner);
  const wire = new MeshWire({ mesh: () => Effect.succeed(mesh), meshNow: () => mesh, credentials: () => grants("ok", { n: 0 }), relays: () => [], off: () => [DIRECT], status: () => status });
  const addr = StationAddr.parse(id);
  // A read as the core asks one, whole; what it came with (`drop`, as link.ts calls it when a stream goes silent).
  const read = () =>
    s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r))));
  assert.equal((await read()).status, 200);
  await s.until(() => mesh.ways(id).length === 2 && mesh.ways(id).every((w) => w.samples > 0 && w.missed === 0), 2 * 60_000);
  return { station, mesh, id, wire, addr, read };
}

/// 2026-11-16: a station's event stream gone silent on a slow way (link.ts `STREAM_IDLE_MS`) closed every way to it,
/// one through the workspace's own relay answering every ping among them, 50 times in an evening. That way alone goes;
/// the requests move to the other at once, nothing dialled again.
sim("a_stream_gone_silent_takes_its_own_way_for_gone_and_the_others_answering_stay", async (s) => {
  const { station, mesh, id, wire, addr, read } = await twoWays(s);
  const reply = await read();
  const cur = mesh.current(id)!;
  const other = mesh.ways(id).find((w) => w.link !== cur)!.link;
  // Its stream silent: the way it came on taken for gone, as link.ts does (a wire from before had only `reset`).
  (reply.drop ?? (() => wire.reset(addr)))();
  assert.equal(cur.usable(), false, "the silent way is closed");
  assert.equal(other.usable(), true, "the other way, answering, is not");
  assert.equal(mesh.current(id), other, "the requests go on it at once");
  const tries = s.net.tries.length;
  assert.equal((await read()).status, 200);
  assert.equal(mesh.current(id), other);
  // The way gone dialled again in its time (EXPLORE_MS), and two open again.
  await s.until(() => mesh.ways(id).length === 2 && mesh.ways(id).every((w) => w.samples > 0 && w.missed === 0), EXPLORE_MS + 2 * 60_000);
  assert.ok(s.net.tries.length > tries);
  // A stream not answered at all within as long (link.ts `slow`, no reply to say its way): the way requests go on now
  // goes, the other stays.
  const now = mesh.current(id)!;
  const left = mesh.ways(id).find((w) => w.link !== now)!.link;
  wire.reset(addr);
  assert.equal(now.usable(), false);
  assert.equal(left.usable(), true);
  assert.equal(mesh.current(id), left);
  assert.equal((await read()).status, 200);
  await close(s, station, mesh);
});

/// No other way answering: every way closed, as before, and the station dialled anew by the next request.
sim("a_stream_gone_silent_on_the_one_way_answering_drops_the_link", async (s) => {
  const { station, mesh, id, wire, addr, read } = await twoWays(s);
  const cur = mesh.current(id)!;
  const other = mesh.ways(id).find((w) => w.link !== cur)!;
  other.missed = 3;
  wire.reset(addr);
  assert.equal(cur.usable(), false);
  assert.equal(other.link.usable(), false);
  assert.equal(mesh.current(id), null);
  assert.equal((await read()).status, 200);
  await close(s, station, mesh);
});

/// 2026-11-16: a workspace's own relay added and still.fail's turned off, as its stations told it (views/ways-stations.ts),
/// while a stream was open on still.fail's relays: told the mesh at once, not with a request that opens a link, its
/// links go the ways it may now, with no request.
sim("ways_told_as_they_change_move_the_open_links_at_once", async (s) => {
  const ours = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const own = s.relay("https://own.relay.test/", { device: { ms: 60 }, station: { ms: 60 } });
  const station = await s.stationOn(ours, [own]);
  // The endpoints the mesh binds on one relay alone (a way pinned to it), by that relay.
  const pinned: [string, { closed: boolean }][] = [];
  const bind = s.iroh.bind.bind(s.iroh);
  s.iroh = {
    bind: (o) =>
      Effect.map(bind(o), (e) => {
        if (!o.relayOnly || o.relayUrls.length !== 1) return e;
        const seen = { closed: false };
        pinned.push([o.relayUrls[0]!, seen]);
        const close = e.close.bind(e);
        e.close = () => Effect.suspend(() => ((seen.closed = true), close()));
        return e;
      }),
  };
  const mesh = await s.run(Mesh.make(env(s), [ours]));
  const id = `w/${station.id()}`;
  const onOurs = (l: Link | null) => l !== null && l.usable() && (l.pinned === null || sameRelay(l.via(), ours) || sameRelay(l.pinned, ours));
  // Opened before its ways were known: on still.fail's relay.
  const first = await s.run(mesh.link(id, grants("ok", { n: 0 }), [], []));
  assert.ok(sameRelay(first.via(), ours), `${first.via()}`);
  const dialled = s.net.tries.length;
  // Its own relay, and still.fail's off: no way open goes a way it may, so the station is dialled again on its own relay
  // at once; nothing is left open on still.fail's.
  mesh.setWays(id, [own], ["ours"]);
  assert.equal(first.usable(), false, "the way turned off is closed");
  await s.until(() => mesh.current(id)?.usable() === true, CONNECT_TIMEOUT_MS);
  assert.ok(s.net.tries.length > dialled, "dialled again without a request");
  const now = mesh.current(id)!;
  assert.ok(sameRelay(now.via(), own), `${now.via()}`);
  assert.ok(![now, ...mesh.ways(id).map((w) => w.link)].some(onOurs), JSON.stringify(mesh.measured(id)));
  assert.equal((await request(s, now, head("/admin/api/overview"))).status, 200);
  // Both on, the punched paths off (a way on each relay's own endpoint), the requests on still.fail's: turned off again,
  // they move to the way open on its own at once, before it is closed.
  mesh.setWays(id, [own], [DIRECT]);
  await s.until(() => mesh.ways(id).length === 2 && mesh.ways(id).every((w) => w.samples > 0 && w.missed === 0), EXPLORE_MS + 2 * 60_000);
  const onOwn = mesh.ways(id).find((w) => sameRelay(w.link.pinned, own))!.link;
  const viaOurs = mesh.ways(id).find((w) => sameRelay(w.link.pinned, ours))!.link;
  // (the requests move to still.fail's, the quicker, once they stayed on its own a while)
  await s.until(() => mesh.current(id) === viaOurs, MIN_STAY_MS + 2 * 60_000);
  const tries = s.net.tries.length;
  assert.ok(pinned.some(([r, e]) => sameRelay(r, ours) && !e.closed), "a way on still.fail's relay's own endpoint");
  mesh.setWays(id, [own], [DIRECT, "ours"]);
  assert.equal(mesh.current(id), onOwn);
  assert.equal(viaOurs.usable(), false);
  assert.equal(onOwn.usable(), true);
  assert.equal(s.net.tries.length, tries, "nothing dialled");
  // Its relay's endpoint, nothing on it now, let go: not held on a relay turned off.
  await s.until(() => pinned.filter(([r]) => sameRelay(r, ours)).every(([, e]) => e.closed), TICK_MS);
  assert.ok(pinned.some(([r, e]) => sameRelay(r, own) && !e.closed));
  await close(s, station, mesh);
});

/// A relay of its own added (still.fail's still on, the punched paths off: a way on each relay's own endpoint): dialled
/// as it is told, not at the next EXPLORE_MS.
sim("a_relay_told_added_is_dialled_at_once", async (s) => {
  const ours = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const own = s.relay("https://own.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const station = await s.stationOn(ours, [own]);
  const mesh = await s.run(Mesh.make(env(s), [ours]));
  const id = `w/${station.id()}`;
  await s.run(mesh.link(id, grants("ok", { n: 0 }), [], [DIRECT]));
  await s.time.pass(2 * TICK_MS);
  assert.ok(!mesh.ways(id).some((w) => sameRelay(w.link.pinned, own)));
  mesh.setWays(id, [own], [DIRECT]);
  await s.until(() => mesh.ways(id).some((w) => sameRelay(w.link.pinned, own) && w.link.usable()), CONNECT_TIMEOUT_MS);
  await close(s, station, mesh);
});

/// Its ways told while its link is still being dialled on the ways of before (one station's ways read as another of
/// the workspace's is still opening): the link it opens goes a way it may go, dialled beside at once, never one closed
/// as it came through.
sim("ways_told_while_a_link_opens_give_a_link_on_the_ways_it_may_go", async (s) => {
  const ours = s.relay("https://a.relay.test/", { device: { ms: 1_500 }, station: { ms: 1_500 } });
  const own = s.relay("https://own.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const station = await s.stationOn(ours, [own]);
  const mesh = await s.run(Mesh.make(env(s), [ours]));
  const id = `w/${station.id()}`;
  const opening = s.runner.run(mesh.link(id, grants("ok", { n: 0 }), [], []));
  await s.time.pass(200);
  const told = s.time.now();
  mesh.setWays(id, [own], ["ours"]);
  const link = await s.settle(opening);
  assert.equal(link.usable(), true, "a link closed as it came through");
  // (own's relay, or the endpoint fenced to it, #6660: at home on own alone, through it or punched direct)
  assert.ok(
    sameRelay(link.pinned, own) ||
      (link.pinned === fencedOf([own]) && (sameRelay(link.via(), own) || link.path() === "direct")),
    `${link.pinned} ${link.via()}`,
  );
  assert.ok(s.time.now() - told < 4 * 1_500, "dialled beside at once, not after the first");
  assert.ok(![mesh.current(id), ...mesh.ways(id).map((w) => w.link)].some((l) => l !== null && l.usable() && l.pinned === null));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

// ── adb.rs ──

import { Adb } from "../src/adb.ts";
import { parseAdb, MAX_MINUTES } from "../src/adb-parse.ts";
import { Store } from "../src/store.ts";
import type { TcpConnection } from "../src/host.ts";
import { personalStub, takeAll } from "./adb-personal-stub.ts";

/// adbd, as the host reaches it: says back what it hears.
function echoTcp(_port: number) {
  return Effect.gen(function* () {
    const said = yield* Queue.unbounded<Uint8Array | null>();
    return {
      read: { take: Queue.take(said) },
      write: (bytes: Uint8Array) => Effect.asVoid(Queue.offer(said, bytes)),
      end: () => void Queue.offerUnsafe(said, null),
    } satisfies TcpConnection;
  });
}

/// A chat's grant of this person's phone: heard from its station, the phone lends itself there with the
/// ports its app found (`adb.ports`); the grant ended, it is let go. No switch: the grants decide.
sim("a_grant_heard_lends_the_phone_to_its_station_and_its_end_lets_it_go", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const seen: { offer?: J; stopped?: boolean } = {};
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    const offer = (await conn.acceptBi())!;
    seen.offer = JSON.parse((await Station.readLine(offer, { bytes: Buffer.alloc(0) }))!);
    await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
    await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connected", message: "" })}\n`));
    await offer.stopped();
    seen.stopped = true;
  })().catch(() => {});
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  await s.run(adb.run({ kind: "ports", ports: { connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android" } }));
  // (its 共享调试 switch on: lent for the grants)
  await s.run(adb.run({ kind: "on", on: true }));
  // Asked, not yet granted: nothing lent.
  const exp = Math.floor(s.time.now() / 1000) + 3600;
  adb.heard(station, { id: "p1", session: "k", chat: "CHAT/1.0", reason: "看首屏", status: "pending", at: 1 });
  assert.deepEqual(adb.wanted(), []);
  assert.equal(adb.grants().length, 1);
  adb.heard(station, { id: "p1", session: "k", chat: "CHAT/1.0", reason: "看首屏", status: "granted", scope: "hour", exp, at: 1 });
  assert.deepEqual(adb.wanted(), [station]);
  await s.until(() => seen.offer !== undefined && adb.value().lends?.[0]?.adb === "connected");
  assert.equal(seen.offer.adb.connect, 5555);
  assert.deepEqual(adb.value().lends.map((l: J) => l.station), [station]);
  // Ended (taken back, its chat archived): let go.
  adb.heard(station, { id: "p1", status: "ended" });
  await s.until(() => seen.stopped === true);
  assert.deepEqual([adb.wanted(), adb.value().lends], [[], []]);
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// 2026-10-30: a phone granted to chats on two stations, the first paired with it and the second not: what the topic
/// says (the pairing dialog's notification and its code reader go by it, naming no station) is the second's, the one
/// waiting to be paired, not the first's.
sim("a_phone_lent_to_two_stations_says_the_one_waiting_to_be_paired", async (s) => {
  const stationSaying = (adb: string) => {
    const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
    void (async () => {
      const conn = (await endpoint.accept())!;
      const control = (await conn.acceptBi())!;
      await Station.readLine(control, { bytes: Buffer.alloc(0) });
      await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
      const offer = (await conn.acceptBi())!;
      await Station.readLine(offer, { bytes: Buffer.alloc(0) });
      await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
      await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb, message: "" })}\n`));
      await offer.stopped();
    })().catch(() => {});
    return endpoint;
  };
  const paired = stationSaying("connected");
  const waiting = stationSaying("unpaired");
  const mesh = await s.run(Mesh.make(env(s), []));
  for (const e of [paired, waiting]) mesh.addAddr({ id: e.id(), ips: e.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  await s.run(adb.run({ kind: "ports", ports: { connect: 5555, pair: 37115, device: "Pixel 8", android: "14", package: "fail.still.android" } }));
  await s.run(adb.run({ kind: "on", on: true }));
  const exp = Math.floor(s.time.now() / 1000) + 3600;
  const first = `ws/${paired.id()}`;
  const second = `ws/${waiting.id()}`;
  adb.heard(first, { id: "p1", session: "k1", chat: "CHAT/1.0", reason: "看首屏", status: "granted", scope: "hour", exp, at: 1 });
  adb.heard(second, { id: "p2", session: "k2", chat: "CHAT/2.0", reason: "装 mod", status: "granted", scope: "hour", exp, at: 2 });
  await s.until(() => adb.value().lends?.length === 2 && adb.value().lends.every((l: J) => l.adb !== null));
  assert.deepEqual(adb.value().lends.map((l: J) => [l.station, l.adb]), [[first, "connected"], [second, "unpaired"]]);
  const value = adb.value();
  assert.deepEqual([value.station, value.adb, value.pairPort], [second, "unpaired", 37115]);
  await s.run(mesh.close());
  await s.settle(paired.close());
  await s.settle(waiting.close());
});

sim("offers_the_phone_and_tunnels_what_the_station_opens_to_its_adbd", async (s) => {
  // A station that takes a credential, then an offer: answers it, opens a tunnel and says "hello" through it.
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const seen: { offer?: J; echoed?: string; stopped?: boolean } = {};
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    const c1 = { bytes: Buffer.alloc(0) };
    await Station.readLine(control, c1);
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    const offer = (await conn.acceptBi())!;
    const c2 = { bytes: Buffer.alloc(0) };
    seen.offer = JSON.parse((await Station.readLine(offer, c2))!);
    await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
    await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connected", message: "" })}\n`));
    const tunnel = await conn.openBi();
    await tunnel.write(Buffer.from(`${JSON.stringify({ tunnel: "connect" })}\n`));
    const c3 = { bytes: Buffer.alloc(0) };
    assert.deepEqual(JSON.parse((await Station.readLine(tunnel, c3))!), { ok: true });
    await tunnel.write(Buffer.from("hello"));
    let back = c3.bytes;
    while (back.length < 5) {
      const chunk = await tunnel.read();
      if (chunk === null) break;
      back = Buffer.concat([back, chunk]);
    }
    seen.echoed = back.toString();
    await offer.stopped();
    seen.stopped = true;
  })().catch(() => {});
  s.host.tcpConnect = echoTcp;
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  await s.run(adb.run({ kind: "share", offer: { station, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 } }));
  await s.until(() => seen.echoed !== undefined && adb.value().tunnels === 1 && adb.value().adb === "connected");
  const offered = seen.offer;
  assert.equal(offered.path, "/admin/api/adb");
  assert.equal(offered.adb.phone.length, 64);
  delete offered.adb.phone;
  assert.deepEqual(offered.adb, { op: "share", device: "Pixel 8", android: "14", package: "fail.still.android", adbd: true, pair: false, connect: 5555 });
  assert.equal(seen.echoed, "hello");
  const value = adb.value();
  assert.deepEqual([value.sharing, value.station, value.phase, value.serial], [true, station, "offered", "127.0.0.1:37001"]);
  // A link to the station's 共享调试 says so, with the minutes left; one to another station's, that it is lent elsewhere.
  const card = adb.card(station);
  assert.deepEqual({ ...card, line: card.line.replace(/\d+/, "N") }, { title: "共享调试", line: "共享中 · 剩余 N 分钟", sharing: true, lendable: true });
  assert.deepEqual(adb.card("ws/other"), { title: "共享调试", line: "正在共享给另一台 station", sharing: false, lendable: true });
  await s.run(adb.run({ kind: "stop" }));
  await s.until(() => seen.stopped === true);
  assert.ok(seen.stopped, "the station sees the offer stop");
  const after = adb.value();
  assert.deepEqual([after.sharing, after.phase], [false, "off"]);
  assert.deepEqual(adb.card(station), { title: "共享调试", line: "未共享", sharing: false, lendable: true });
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// 2026-10-27: the app lends at the tap and its service offers the same once Android has started it; the station hears
/// one offer, and it is not made anew (its phase back to connecting) by the second.
sim("the_same_offer_again_is_not_made_anew", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const offers: J[] = [];
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    for (;;) {
      const offer = await conn.acceptBi();
      if (offer === null) break;
      offers.push(JSON.parse((await Station.readLine(offer, { bytes: Buffer.alloc(0) }))!).adb);
      await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
      await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "off", message: "" })}\n`));
    }
  })().catch(() => {});
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  const offer = { station, connect: null, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 };
  await s.run(adb.run({ kind: "share", offer }));
  assert.deepEqual([adb.value().sharing, adb.value().phase], [true, "connecting"]);
  await s.until(() => adb.value().adb === "off");
  await s.run(adb.run({ kind: "share", offer: { ...offer } }));
  assert.equal(adb.value().phase, "offered");
  // adbd found: offered with its port
  await s.run(adb.run({ kind: "share", offer: { ...offer, connect: 5555 } }));
  await s.until(() => offers.length === 2);
  assert.deepEqual(offers.map((o) => o.connect), [null, 5555]);
  await s.run(adb.run({ kind: "stop" }));
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// A file a station's agent sends (phone_send): fetched a part at a time as a chat's file is, written where adb's shell
/// reads; cut short, asked again it goes on from what the phone has.
sim("fetches_a_file_the_station_sends_and_goes_on_from_what_it_has", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const said: J[][] = [];
  let fetch: (ask: J) => Promise<void> = async () => {};
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    const offer = (await conn.acceptBi())!;
    await Station.readLine(offer, { bytes: Buffer.alloc(0) });
    await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
    await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connected", message: "" })}\n`));
    fetch = async (ask) => {
      const stream = await conn.openBi();
      await stream.write(Buffer.from(`${JSON.stringify(ask)}\n`));
      await stream.finish();
      const lines: J[] = [];
      const carry = { bytes: Buffer.alloc(0) };
      for (let line = await Station.readLine(stream, carry); line !== null; line = await Station.readLine(stream, carry)) lines.push(JSON.parse(line));
      said.push(lines);
    };
  })().catch(() => {});
  const file = Buffer.from("0123456789");
  const asked: [string, string, number][] = [];
  let failAt: number | null = 8;
  const part = (station: StationAddr, key: string, name: string, offset: number, length: number) => {
    asked.push([station.toString(), `${key}/${name}`, offset]);
    if (offset === failAt) return Effect.fail(new CoreError("mesh", "the link went"));
    return Effect.succeed({ total: file.length, bytes: new Uint8Array(file.subarray(offset, Math.min(offset + length, offset + 4))) });
  };
  let staged = Buffer.alloc(0);
  (s.host as J).stage = (name: string, offset: number, bytes: Uint8Array) => Effect.sync(() => {
    if (offset >= 0) staged = Buffer.concat([staged.subarray(0, offset), Buffer.from(bytes)]);
    return { path: `/sdcard/Android/data/fail.still.android/files/station/${name}`, size: staged.length };
  });
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true, part });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  await s.run(adb.run({ kind: "share", offer: { station, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 } }));
  await s.until(() => adb.value().adb === "connected");
  const ask = { fetch: { key: "k1", name: "ab12-app.apk", size: file.length } };
  void fetch(ask);
  await s.until(() => said.length === 1);
  assert.deepEqual(said[0], [{ at: 4 }, { at: 8 }, { error: "the link went", at: 8 }]);
  failAt = null;
  void fetch(ask);
  await s.until(() => said.length === 2);
  assert.deepEqual(said[1], [{ at: 10 }, { path: "/sdcard/Android/data/fail.still.android/files/station/ab12-app.apk" }]);
  assert.deepEqual(asked.map(([, , at]) => at), [0, 4, 8, 8]);
  assert.deepEqual(asked[0]!.slice(0, 2), [station, "k1/ab12-app.apk"]);
  assert.equal(staged.toString(), "0123456789");
  // A name that would leave its folder is not written.
  void fetch({ fetch: { key: "k1", name: "../x", size: 1 } });
  await s.until(() => said.length === 3);
  assert.deepEqual(said[2], [{ error: "invalid fetch" }]);
  await s.run(adb.run({ kind: "stop" }));
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// 2026-11-04: a chat's own screen up on the phone (the station's displays.ts) is said with how the station holds it, and
/// the notification names its chat; said no longer, it is gone.
sim("the_chats_with_screens_up_on_the_phone_are_said", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  let say: (line: J) => Promise<void> = async () => {};
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    const offer = (await conn.acceptBi())!;
    await Station.readLine(offer, { bytes: Buffer.alloc(0) });
    await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
    say = async (line) => void (await offer.write(Buffer.from(`${JSON.stringify(line)}\n`)));
    await say({ serial: "127.0.0.1:37001", adb: "connected", message: "" });
  })().catch(() => {});
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const offer = { station: `ws/${endpoint.id()}`, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 };
  await s.run(adb.run({ kind: "share", offer }));
  await s.until(() => adb.value().adb === "connected");
  assert.deepEqual(adb.value().screens, []);
  await say({ serial: "127.0.0.1:37001", adb: "connected", message: "", screens: ["修登录页"] });
  await s.until(() => adb.value().screens.length === 1);
  assert.deepEqual(adb.value().screens, ["修登录页"]);
  await say({ serial: "127.0.0.1:37001", adb: "connected", message: "" });
  await s.until(() => adb.value().screens.length === 0);
  await s.run(adb.run({ kind: "stop" }));
  assert.deepEqual(adb.value().screens, []);
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// 2026-10-26, an OPPO: adbd gone from the port the app found (Wireless debugging turned off and on), every tunnel
/// refused and the station's adb let go until the phone offered again, which it did only as DNS-SD said something new.
/// The port refused is said (`refusedPort`), so that the app looks again; the station hears the port each offer has.
sim("a_connect_port_nothing_listens_on_is_said_so_the_app_looks_again", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const offers: J[] = [];
  const answers: J[] = [];
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    for (;;) {
      const offer = await conn.acceptBi();
      if (offer === null) break;
      offers.push(JSON.parse((await Station.readLine(offer, { bytes: Buffer.alloc(0) }))!).adb);
      await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
      await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connecting", message: "" })}\n`));
      if (offers.length === 1) {
        const tunnel = await conn.openBi();
        await tunnel.write(Buffer.from(`${JSON.stringify({ tunnel: "connect" })}\n`));
        answers.push(JSON.parse((await Station.readLine(tunnel, { bytes: Buffer.alloc(0) }))!));
      }
    }
  })().catch(() => {});
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  const offer = { station, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 };
  await s.run(adb.run({ kind: "share", offer }));
  await s.until(() => answers.length === 1);
  assert.deepEqual(answers[0], { error: "无法连接手机上的 adb：nothing listens on 5555" });
  assert.equal(adb.value().refusedPort, 5555);
  // The app found adbd on another port: offered with it, the refusal is of before.
  s.host.tcpConnect = echoTcp;
  await s.run(adb.run({ kind: "share", offer: { ...offer, connect: 5600 } }));
  await s.until(() => offers.length === 2);
  assert.deepEqual([offers[0].connect, offers[1].connect], [5555, 5600]);
  assert.equal(adb.value().refusedPort, null);
  await s.run(adb.run({ kind: "stop" }));
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// 2026-10-31 (user: 「每次 station 重启就出现一次 adb 通知，按理说不是应该 app 自己连接然后给 station 用吗」): a phone whose
/// host holds its own adb session carries the station's tunnel on it, not on a socket of the station's own to adbd; not
/// paired yet, it says so (`unpaired`) and is paired here, with the pairing port its app found, and the station is
/// offered the phone again at once. The station is never told of the pairing port: it does not pair.
sim("a_phone_with_its_own_adb_session_carries_the_station_on_it_and_pairs_itself", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  const offers: J[] = [];
  const answers: J[] = [];
  let echoed = "";
  void (async () => {
    const conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    for (;;) {
      const offer = await conn.acceptBi();
      if (offer === null) break;
      offers.push(JSON.parse((await Station.readLine(offer, { bytes: Buffer.alloc(0) }))!).adb);
      await offer.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
      await offer.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connecting", message: "" })}\n`));
      const tunnel = await conn.openBi();
      await tunnel.write(Buffer.from(`${JSON.stringify({ tunnel: "connect" })}\n`));
      const c = { bytes: Buffer.alloc(0) };
      answers.push(JSON.parse((await Station.readLine(tunnel, c))!));
      if (answers.at(-1).ok !== true) continue;
      await tunnel.write(Buffer.from("CNXN"));
      let back = c.bytes;
      while (back.length < 4) {
        const chunk = await tunnel.read();
        if (chunk === null) break;
        back = Buffer.concat([back, chunk]);
      }
      echoed = back.toString();
    }
  })().catch(() => {});
  // The shell's adb: unpaired until paired, then a session that says back what it hears.
  const did: string[] = [];
  let paired = false;
  (s.host as J).adb = {
    pair: (port: number, code: string) => Effect.sync(() => void did.push(`pair ${port} ${code}`)).pipe(Effect.tap(() => Effect.sync(() => (paired = true)))),
    hold: (port: number) => Effect.suspend(() => (did.push(`hold ${port}`), paired ? Effect.void : Effect.fail(new HostError("unpaired")))),
    open: () => echoTcp(0),
  };
  s.host.tcpConnect = () => Effect.die("adbd's port is not reached itself");
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  // Core.make gives the adb part a WakingHost, not the native host itself.
  const adb = new Adb({ ...personalStub(), host: new WakingHost(s.host, s.wakes, HEDGE), runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  await s.run(adb.run({ kind: "share", offer: { station, connect: 5555, pair: 37115, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 } }));
  await s.until(() => answers.length === 1);
  assert.deepEqual(answers[0], { error: "这台手机还没有配对：在共享调试页用配对码配对一次", unpaired: true });
  assert.equal(offers[0].pair, false);
  // Paired here, and offered again at once: this time carried on the held session.
  assert.deepEqual(await s.run(adb.run({ kind: "pair", code: "123 456" })), { message: "已配对，以后连哪台 station 都不用再配" });
  await s.until(() => echoed !== "");
  assert.deepEqual([offers.length, answers[1], echoed], [2, { ok: true }, "CNXN"]);
  assert.deepEqual(did, ["hold 5555", "pair 37115 123456", "hold 5555", "hold 5555"]);
  await s.run(adb.run({ kind: "stop" }));
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

/// The station's tunnel on `conn` (station/src/mesh/adb.ts `tunnel`): what the phone answered to `{"tunnel": "connect"}`
/// within the station's 10 s, or null.
async function tunnelOn(s: Sim, conn: J): Promise<J> {
  const opened = (async () => {
    const tunnel = await conn.openBi();
    await tunnel.write(Buffer.from(`${JSON.stringify({ tunnel: "connect" })}\n`));
    const line = await Station.readLine(tunnel, { bytes: Buffer.alloc(0) });
    tunnel.reset?.(0);
    return line === null ? null : JSON.parse(line);
  })();
  return s.settle(opened, 10_000).catch(() => null);
}

/// 2026-10-17, a phone on a station's LAN: every tunnel the station opened went unanswered ("the phone did not answer"), adb
/// connect and pair alike, while the phone's requests went on its LAN way. The phone answers each tunnel on the link its
/// latest offer went on, whichever way that is, for as long as it is offered.
sim("tunnels_are_answered_on_the_lan_way", async (s) => {
  const { station, mesh, id } = await onLan(s, 5_000);
  station.lan = station.addr().ips;
  s.host.tcpConnect = echoTcp;
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => grants("ok", { n: 0 }), relays: () => [], lends: () => true });
  takeAll(adb);
  const addr = `ws/${id}`;
  await s.run(adb.run({ kind: "share", offer: { station: addr, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 } }));
  await s.until(() => direct(mesh, addr) && station.offers.length > 0, 5 * 60_000);
  const answers: string[] = [];
  for (let i = 0; i < 12; i++) {
    const answer = await tunnelOn(s, station.offers.at(-1)!.conn);
    answers.push(answer?.ok === true ? "ok" : JSON.stringify(answer));
    await s.time.pass(10_000);
  }
  assert.deepEqual(answers, Array(12).fill("ok"), `offers: ${station.offers.length}`);
  await s.run(adb.run({ kind: "stop" }));
  await close(s, station, mesh);
});

/// 2026-10-17: the phone offers again as its ports change (twice within 1.5 s); a tunnel the station opened in between
/// was turned down as 已停止共享. It is served by the offer as it is when its head comes.
sim("a_tunnel_opened_as_the_phone_offers_again_is_served", async (s) => {
  const endpoint = s.net.bindStation({ secretKey: s.net.key(), alpns: [ALPN], relayUrls: [], bindAddr: "127.0.0.1:0" });
  let conn: J = null;
  void (async () => {
    conn = (await endpoint.accept())!;
    const control = (await conn.acceptBi())!;
    await Station.readLine(control, { bytes: Buffer.alloc(0) });
    await control.write(Buffer.from(`${JSON.stringify({ ok: true, station: "测试" })}\n`));
    // Every offer answered, as the station does, each on its own.
    for (let offer = await conn.acceptBi(); offer !== null; offer = await conn.acceptBi()) {
      const o = offer;
      void (async () => {
        await Station.readLine(o, { bytes: Buffer.alloc(0) });
        await o.write(Buffer.from(`${JSON.stringify({ status: 200, headers: {} })}\n`));
        await o.write(Buffer.from(`${JSON.stringify({ serial: "127.0.0.1:37001", adb: "connected", message: "" })}\n`));
      })().catch(() => {});
    }
  })().catch(() => {});
  s.host.tcpConnect = echoTcp;
  const mesh = await s.run(Mesh.make(env(s), []));
  mesh.addAddr({ id: endpoint.id(), ips: endpoint.sockets() });
  const store = new Store(s.host, s.runner);
  const adb = new Adb({ ...personalStub(), host: s.host, runner: s.runner, store, mesh: () => Effect.succeed(mesh), credentials: () => () => Effect.succeed({ credential: "ok", also: null }), relays: () => [], lends: () => true });
  takeAll(adb);
  const station = `ws/${endpoint.id()}`;
  const offer = { station, connect: 5555, pair: null, device: "Pixel 8", android: "14", package: "fail.still.android", minutes: 60 };
  await s.run(adb.run({ kind: "share", offer }));
  await s.until(() => adb.value().adb === "connected");
  // A tunnel taken by the phone, its head not come yet.
  const tunnel = await s.settle(conn.openBi() as Promise<J>);
  await s.settle(tunnel.write(Buffer.from(" ")) as Promise<void>);
  await s.time.pass(100);
  // Its pairing port found: offered again, and answered.
  await s.run(adb.run({ kind: "share", offer: { ...offer, pair: 6666 } }));
  await s.until(() => adb.value().phase === "offered" && adb.value().pairPort === 6666);
  await s.settle(tunnel.write(Buffer.from(`${JSON.stringify({ tunnel: "connect" })}\n`)) as Promise<void>);
  const answer = await s.settle(Station.readLine(tunnel, { bytes: Buffer.alloc(0) }));
  assert.deepEqual(JSON.parse(answer!.trim()), { ok: true });
  await s.run(adb.run({ kind: "stop" }));
  await s.run(mesh.close());
  await s.settle(endpoint.close());
});

test("reads_its_calls", () => {
  const share = parseAdb("adb.share", { station: "ws/st", connect: 41234, minutes: 10_000 });
  assert.deepEqual(share, { kind: "share", offer: { station: "ws/st", connect: 41234, pair: null, device: "", android: "", package: "", minutes: MAX_MINUTES } });
  assert.throws(() => parseAdb("adb.share", {}));
  assert.deepEqual(parseAdb("adb.pair", { code: "123456" }), { kind: "pair", code: "123456" });
  assert.equal(parseAdb("job.stop", {}), null);
});

sim("bulk_transfers_take_a_faster_relay_while_interactive_stays_direct", async (s) => {
  s.net.direct = { ms: 20, bps: 64 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const e = env(s);
  const mesh = await s.run(Mesh.make(e, [a, b]));
  const spans = spansOf(e.tracer);
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const read = (path: string, headers: [string, string][]) =>
    s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path, headers }, new Uint8Array()), (r) => Effect.map(readAll(r.body), (bytes) => ({ via: r.via, relay: r.relay, len: bytes.length })))));
  const firstBulk = await read("/admin/api/big", [[BULK, "1"]]);
  assert.equal(firstBulk.via, "direct");
  assert.equal(firstBulk.relay, null);
  assert.equal(firstBulk.len, 1024 * 1024);
  e.tracer.flush();
  await s.until(() => spans.some((x) => x.name === "mesh.speed" && x.at["stillfail.via"] === "direct"));
  await s.until(() => mesh.ways(id).some((w) => w.link.path() === "relay"));
  const nextBulk = await read("/admin/api/big", [[BULK, "1"]]);
  assert.equal(nextBulk.via, "relay");
  assert.notEqual(nextBulk.relay, null);
  assert.equal(nextBulk.len, 1024 * 1024);
  const interactive = await read("/admin/api/overview", []);
  assert.equal(interactive.via, "direct");
  assert.equal(mesh.current(id)?.path(), "direct");
  await close(s, station, mesh);
});

sim("a_direct_way_throttled_after_a_burst_decays_and_moves_bulk_to_relay", async (s) => {
  s.net.direct = { ms: 20, bps: 2 * 1024 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const bulkRead = (path: string) =>
    s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path, headers: [[BULK, "1"]] }, new Uint8Array()), (r) => Effect.map(readAll(r.body), (bytes) => ({ via: r.via, len: bytes.length })))));
  const burst = await bulkRead("/admin/api/big");
  assert.equal(burst.via, "direct");
  const peak = mesh.speed(id, DIRECT);
  assert.ok(peak !== null && peak > 1024 * 1024, `expected high initial direct peak, got ${peak}`);
  const burstAt = s.time.now();
  // A single mild slow sample (75% of peak, < 5s) must not overwrite a fresh peak.
  mesh.noteSpeed(id, DIRECT, SPEED_MIN_BYTES, Math.round((SPEED_MIN_BYTES / (peak * 0.75)) * 1000));
  assert.equal(mesh.speed(id, DIRECT), peak);
  // Throttle direct to 48 KiB/s well within SPEED_FRESH_MS.
  s.net.direct = { ms: 20, bps: 48 * 1024 };
  await bulkRead("/admin/api/big?mb=2");
  assert.ok(s.time.now() - burstAt < SPEED_FRESH_MS, "must decay well before SPEED_FRESH_MS");
  const decayed = mesh.speed(id, DIRECT);
  assert.ok(decayed !== null && decayed < BULK_SLOW_BPS, `expected decayed direct speed < BULK_SLOW_BPS, got ${decayed}`);
  await s.until(() => mesh.ways(id).some((w) => w.link.path() === "relay"));
  const after = await bulkRead("/admin/api/big");
  assert.equal(after.via, "relay");
  await close(s, station, mesh);
});

sim("a_fast_direct_way_opens_no_extra_pinned_relay_for_bulk", async (s) => {
  s.net.direct = { ms: 10, bps: 10 * 1024 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const bulkRead = () =>
    s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/big", headers: [[BULK, "1"]] }, new Uint8Array()), (r) => Effect.map(readAll(r.body), (bytes) => ({ via: r.via, len: bytes.length })))));
  assert.equal((await bulkRead()).via, "direct");
  assert.equal((await bulkRead()).via, "direct");
  await s.time.pass(TICK_MS * 2);
  assert.equal(mesh.ways(id).length, 1);
  assert.equal(mesh.current(id)?.path(), "direct");
  await close(s, station, mesh);
});

sim("prune_keeps_the_fastest_bulk_relay_and_bulk_header_never_reaches_the_station", async (s) => {
  s.net.direct = { ms: 15, bps: 64 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 100, bps: 256 * 1024 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30, bps: 128 * 1024 }, station: { ms: 10 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 60, bps: 256 * 1024 }, station: { ms: 10 } });
  const d = s.relay("https://d.relay.test/", { device: { ms: 90, bps: 4 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b, c, d]);
  const mesh = await s.run(Mesh.make(env(s), [a, b, c, d]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  mesh.noteSpeed(id, b, SPEED_MIN_BYTES, Math.round((SPEED_MIN_BYTES / (128 * 1024)) * 1000));
  mesh.noteSpeed(id, c, SPEED_MIN_BYTES, Math.round((SPEED_MIN_BYTES / (256 * 1024)) * 1000));
  mesh.noteSpeed(id, d, SPEED_MIN_BYTES, Math.round((SPEED_MIN_BYTES / (4 * 1024 * 1024)) * 1000));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  await s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/big", headers: [[BULK, "1"]] }, new Uint8Array()), (r) => readAll(r.body))));
  await s.until(() => mesh.ways(id).some((w) => w.link.via() === d));
  await s.time.pass(TICK_MS * 6);
  assert.ok(mesh.ways(id).length <= KEEP_WAYS, `${mesh.ways(id).length} ways open`);
  assert.equal(mesh.current(id)?.path(), "direct");
  assert.ok(mesh.ways(id).some((w) => w.link.via() === d), `fastest bulk relay d must survive prune: ${mesh.ways(id).map((w) => w.key()).join(", ")}`);
  await s.run(Effect.scoped(Effect.flatMap(wire.request(addr, {
    method: "GET", path: "/admin/api/big", headers: [["Stillfail-Wake", "1"]],
  }, new Uint8Array()), (r) => readAll(r.body))));
  assert.ok(station.served.length > 0);
  for (const req of station.served) {
    const keys = Object.keys(req.headers ?? {}).map((k) => k.toLowerCase());
    assert.ok(!keys.includes(BULK) && !keys.includes(WAKE), `client routing header leaked to station: ${JSON.stringify(req.headers)}`);
  }
  await close(s, station, mesh);
});

sim("multi_way_striped_bulk_transfers_aggregate_bandwidth_across_fast_relays", async (s) => {
  s.net.direct = { ms: 20, bps: 64 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 256 * 1024 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 80, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b, c]);
  const mesh = await s.run(Mesh.make(env(s), [a, b, c]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  // First bulk transfer measures slow direct and triggers on-demand pinned relay exploration for b and c.
  await s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/big", headers: [[BULK, "1"]] }, new Uint8Array()), (r) => readAll(r.body))));
  await s.until(() => mesh.ways(id).some((w) => w.link.via() === b) && mesh.ways(id).some((w) => w.link.via() === c));
  // Measure b and c as proven fast (>= BULK_SLOW_BPS) so they join multi-way fastBulkLinks.
  mesh.noteSpeed(id, b, SPEED_MIN_BYTES, 500);
  mesh.noteSpeed(id, c, SPEED_MIN_BYTES, 500);
  assert.ok(wire.bulkLanes(addr) >= 2, `expected >= 2 fast bulk lanes, got ${wire.bulkLanes(addr)}`);
  assert.ok(mesh.fastBulkLinks(id).every((l) => l.path() !== "direct"), "slow direct must be excluded from fastBulkLinks");
  const readLane = (lane: number) =>
    Effect.scoped(
      Effect.flatMap(
        wire.request(addr, { method: "GET", path: "/admin/api/big?mb=2", headers: [[BULK, "1"], [BULK_LANE, String(lane)]] }, new Uint8Array()),
        (r) => Effect.map(readAll(r.body), (bytes) => ({ via: r.via, relay: r.relay, len: bytes.length })),
      ),
    );
  const startedAt = s.time.now();
  const [r0, r1] = await s.run(Effect.all([readLane(0), readLane(1)], { concurrency: "unbounded" }));
  const elapsed = s.time.now() - startedAt;
  assert.equal(r0.via, "relay");
  assert.equal(r1.via, "relay");
  assert.notEqual(r0.relay, null);
  assert.notEqual(r1.relay, null);
  assert.notEqual(r0.relay, r1.relay, "striped lanes must spread across distinct fast relays");
  assert.equal(r0.len, 2 * 1024 * 1024);
  assert.equal(r1.len, 2 * 1024 * 1024);
  assert.ok(elapsed < 3_200, `expected parallel striped transfer (~2s) instead of serial (~4s), took ${elapsed}ms`);
  for (const req of station.served) {
    const keys = Object.keys(req.headers ?? {}).map((k) => k.toLowerCase());
    assert.ok(!keys.includes(BULK_LANE), `stillfail-bulk-lane leaked to station: ${JSON.stringify(req.headers)}`);
  }
  await close(s, station, mesh);
});

/// A part uploaded on a throttled direct way (a video sent from a phone) is answered in a few bytes: what it says of the
/// way is how fast its body went, not its reply. Timed only as replies, the way was never found slow and every part
/// went on it at its 40 KB/s while a relay could take them at megabytes.
sim("an_upload_found_slow_on_its_way_moves_the_next_part_to_a_faster_relay", async (s) => {
  s.net.direct = { ms: 20, bps: 40 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const part = new Uint8Array(SPEED_MIN_BYTES * 2).fill(7);
  const upload = (offset: number) =>
    Effect.scoped(Effect.flatMap(wire.request(addr, { method: "POST", path: `/uploads/parts?id=u&name=v.mp4&size=${part.length * 2}&offset=${offset}`, headers: [["content-type", "application/octet-stream"], [BULK, "1"]] }, part), (r) => Effect.map(readAll(r.body), (bytes) => ({ via: r.via, len: bytes.length }))));
  const going = s.runner.run(upload(0));
  let gone = false;
  void going.then(() => (gone = true), () => (gone = true));
  // Found slow while its part is still on the way (half of it gone at 40 KB/s: some 13 s of the 26 it takes).
  await s.until(() => mesh.speed(id, DIRECT) !== null);
  assert.equal(gone, false, "the way is found slow before the part has all gone");
  const slow = mesh.speed(id, DIRECT);
  assert.ok(slow !== null && slow < BULK_SLOW_BPS, `the upload tells how slow direct is, got ${slow}`);
  const first = await s.settle(going);
  await s.until(() => mesh.ways(id).some((w) => w.link.path() === "relay"));
  assert.equal(first.via, "direct");
  assert.ok(first.len < 64, `a part is answered in a few bytes, got ${first.len}`);
  const next = await s.run(upload(part.length));
  assert.equal(next.via, "relay");
  await close(s, station, mesh);
});

sim("a_small_upload_says_nothing_of_its_ways_speed", async (s) => {
  s.net.direct = { ms: 20, bps: 40 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const small = new Uint8Array(SPEED_MIN_BYTES - 1).fill(7);
  const r = await s.run(Effect.scoped(Effect.flatMap(wire.request(addr, { method: "POST", path: "/uploads/parts?id=u&name=s.bin&size=1&offset=0", headers: [["content-type", "application/octet-stream"], [BULK, "1"]] }, small), (r) => Effect.map(readAll(r.body), () => r.via))));
  assert.equal(r, "direct");
  assert.equal(mesh.speed(id, DIRECT), null);
  await s.time.pass(TICK_MS * 2);
  assert.equal(mesh.ways(id).length, 1, `no relay explored: ${mesh.ways(id).map((w) => w.key()).join(", ")}`);
  await close(s, station, mesh);
});

sim("slow_small_response_triggers_bulk_exploration_and_excludes_slow_link", async (s) => {
  s.net.direct = { ms: 20, bps: 40 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 60, bps: 40 * 1024 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 80, bps: 2 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  // 256 KiB (< SPEED_MIN_BYTES) at 40 KiB/s takes ~6.4s (>= SPEED_SLOW_MIN_MS, above BULK_CRAWL_BPS): must be recorded and trigger bulk exploration.
  const got = await s.run(
    Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/big?mb=0.25", headers: [[BULK, "1"]] }, new Uint8Array()), (r) => readAll(r.body))),
    30_000,
  );
  assert.equal(got.length, 256 * 1024);
  const recorded = mesh.speed(id, DIRECT);
  assert.ok(recorded !== null && recorded < BULK_SLOW_BPS, `expected slow direct speed recorded < BULK_SLOW_BPS, got ${recorded}`);
  await s.until(() => mesh.ways(id).some((w) => w.link.via() === b));
  assert.ok(mesh.fastBulkLinks(id).every((l) => l.path() !== "direct"), "slow direct link must be excluded from fastBulkLinks");
  await close(s, station, mesh);
});

sim("timed_reports_slow_stream_early_after_5s_and_ignores_fast_small_responses", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const { station, mesh, id: bare } = await onRelays(s, [a]);
  const id = `w/${bare}`;
  // 1. Fast small response (100 KiB in 1s, < SPEED_MIN_BYTES and < SPEED_SLOW_MIN_MS): must not record speed.
  mesh.noteSpeed(id, a, 100 * 1024, 1_000);
  assert.equal(mesh.speed(id, a), null, "fast/short small sample must not record speed");
  let fastIdx = 0;
  const fastChunks: (Uint8Array | null)[] = [new Uint8Array(16 * 1024), new Uint8Array(100 * 1024), null];
  const fastTimed = mesh.timed(id, a, {
    take: Effect.suspend(() => {
      const c = fastChunks[fastIdx++] ?? null;
      return fastIdx === 2 ? Effect.as(Effect.sleep(1_000), c) : Effect.succeed(c);
    }),
  });
  await s.run(readAll(fastTimed));
  assert.equal(mesh.speed(id, a), null, "timed fast small body must not record speed");

  // 2. Streaming large body on a slow link: reports early at >= 64 KiB && >= 5s before 512 KiB arrives.
  const stepBytes = 32 * 1024;
  assert.ok(stepBytes * 3 < SPEED_MIN_BYTES && stepBytes * 3 >= SPEED_SLOW_MIN_BYTES);
  let slowIdx = 0;
  const slowTimed = mesh.timed(id, a, {
    take: Effect.suspend(() => {
      const i = slowIdx++;
      if (i === 0) return Effect.succeed(new Uint8Array(stepBytes));
      if (i <= 3) return Effect.as(Effect.sleep(2_000), new Uint8Array(stepBytes));
      return Effect.succeed(null);
    }),
  });
  // Chunk 0 (t=0, anchor), chunk 1 (t=2s, own=32 KiB), chunk 2 (t=4s, own=64 KiB, < 5s)
  await s.run(slowTimed.take);
  await s.run(slowTimed.take);
  assert.equal(mesh.speed(id, a), null);
  await s.run(slowTimed.take);
  assert.equal(mesh.speed(id, a), null, `must not report before ${SPEED_SLOW_MIN_MS}ms`);
  // Chunk 3 (t=6s, own=96 KiB < 512 KiB, 16 KiB/s < BULK_SLOW_BPS): must report early before EOF.
  await s.run(slowTimed.take);
  const early = mesh.speed(id, a);
  assert.ok(early !== null && early < BULK_SLOW_BPS, `expected early slow speed < BULK_SLOW_BPS before 512 KiB, got ${early}`);
  await close(s, station, mesh);
});

sim("unmeasured_high_rtt_relay_loses_bulk_score_and_is_excluded_from_fast_bulk_links", async (s) => {
  const high = s.relay("https://high.relay.test/", { device: { ms: 490 }, station: { ms: 10 } });
  const low = s.relay("https://low.relay.test/", { device: { ms: 65 }, station: { ms: 10 } });
  const station = await s.stationOn(low, [high]);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [low, high]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  // Open both relays (unmeasured speed) and let pings record their RTTs (~150ms vs ~1000ms).
  await s.run(mesh.remeasure(id));
  assert.equal(mesh.speed(id, high), null);
  assert.equal(mesh.speed(id, low), null);
  const ranked = mesh.bulkLinks(id);
  assert.ok(ranked.length >= 2, `expected >= 2 bulk links, got ${ranked.length}`);
  assert.equal(ranked[0]!.via(), low, "150ms unmeasured relay must outscore 1000ms unmeasured relay");
  const fast = mesh.fastBulkLinks(id);
  assert.ok(fast.some((l) => l.via() === low), "150ms unmeasured relay must be in fastBulkLinks");
  assert.ok(fast.every((l) => l.via() !== high), "1000ms (>600ms) unmeasured relay must be excluded from fastBulkLinks when a faster way exists");
  // When the low-RTT relay is measured slow, fastBulkLinks falls back to the single best unmeasured way instead of empty.
  mesh.noteSpeed(id, low, SPEED_MIN_BYTES, 10_000);
  const fallback = mesh.fastBulkLinks(id);
  assert.equal(fallback.length, 1, "fallback must keep 1 best unmeasured way when no fast way exists");
  assert.equal(fallback[0]!.via(), high);
  await close(s, station, mesh);
});

/// A mesh whose kept speeds' writes are told to `writes` as they begin (each the JSON written), each taking 5 ms as a
/// device's storage does.
async function speedsMesh(s: Sim, writes: string[]) {
  const host = new Proxy(s.host, {
    get(target, p) {
      if (p === "storageSet") {
        return (key: string, bytes: Uint8Array) => {
          if (key !== SPEED_KEY) return target.storageSet(key, bytes);
          writes.push(new TextDecoder().decode(bytes));
          return Effect.andThen(Effect.sleep(5), target.storageSet(key, bytes));
        };
      }
      const v = Reflect.get(target, p, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return s.run(Mesh.make({ ...env(s), host }, []));
}

sim("speeds_noted_in_a_burst_are_written_at_most_twice_the_last_write_whole", async (s) => {
  const writes: string[] = [];
  const mesh = await speedsMesh(s, writes);
  const ids = Array.from({ length: 10 }, (_, i) => `w/${String(i).padStart(64, "a")}`);
  for (const id of ids) mesh.noteSpeed(id, "https://r.relay.test/", SPEED_MIN_BYTES, 100);
  await s.run(Effect.sleep(20));
  assert.equal(writes.length, 2, `a burst of ${ids.length} written ${writes.length} times`);
  assert.deepEqual(JSON.parse(writes[writes.length - 1]!), JSON.parse(new TextDecoder().decode(s.host.storage.get(SPEED_KEY)!)), "the last write is what is kept");
  // (a speed after the burst settled is written again)
  const before = writes.length;
  mesh.noteSpeed(ids[0]!, "https://other.relay.test/", SPEED_MIN_BYTES, 100);
  await s.run(Effect.sleep(20));
  assert.equal(writes.length, before + 1, "written once more");
  assert.ok(writes[writes.length - 1]!.includes("other.relay.test"));
  await s.run(mesh.close());
});

sim("expired_speeds_are_swept_only_once_the_soonest_is_due", async (s) => {
  const writes: string[] = [];
  const mesh = await speedsMesh(s, writes);
  const slow = `w/${"b".repeat(64)}`;
  const fast = `w/${"c".repeat(64)}`;
  const relay = "https://r.relay.test/";
  mesh.noteSpeed(slow, relay, SPEED_MIN_BYTES, 2_000); // below BULK_SLOW_BPS: kept SPEED_SLOW_KEPT_MS
  mesh.noteSpeed(fast, relay, SPEED_MIN_BYTES, 100);
  const kept = () => JSON.parse(new TextDecoder().decode(s.host.storage.get(SPEED_KEY)!)) as Record<string, unknown>;
  await s.until(() => s.host.storage.has(SPEED_KEY) && Object.keys(kept()).length === 2);
  await s.run(Effect.sleep(SPEED_SLOW_KEPT_MS - 1_000));
  mesh.noteSpeed(`w/${"d".repeat(64)}`, relay, SPEED_MIN_BYTES, 100);
  await s.until(() => Object.keys(kept()).length === 3);
  assert.ok(Object.keys(kept()).some((k) => k.includes("bbbb")), "the slow speed is kept until it expires");
  assert.notEqual(mesh.speed(slow, relay), null);
  await s.run(Effect.sleep(1_000));
  assert.equal(mesh.speed(slow, relay), null, "expired");
  mesh.noteSpeed(`w/${"e".repeat(64)}`, relay, SPEED_MIN_BYTES, 100);
  await s.until(() => Object.keys(kept()).length === 3 && !Object.keys(kept()).some((k) => k.includes("bbbb")));
  assert.notEqual(mesh.speed(fast, relay), null, "the fast speed is kept");
  await s.run(mesh.close());
});

sim("bulk_timed_records_crawl_at_5s_8kib_and_penalizes_midstream_disconnect", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const { station, mesh, id: bare } = await onRelays(s, [a, b, c]);
  const id = `w/${bare}`;

  // 1. Fast small sample with forceSlow=true must still be rejected.
  mesh.noteSpeed(id, c, 16 * 1024, 1_000, true);
  assert.equal(mesh.speed(id, c), null, "forceSlow must not record fast/short small samples");

  // 2. 4 KB/s bulk stream records slow at 5s (20 KiB < 64 KiB, >= 8 KiB SPEED_CRAWL_MIN_BYTES).
  assert.equal(SPEED_CRAWL_MIN_BYTES, 8 * 1024);
  let idxA = 0;
  const crawlBody = mesh.timed(id, a, {
    take: Effect.suspend(() => {
      const i = idxA++;
      if (i === 0) return Effect.succeed(new Uint8Array(4 * 1024));
      return Effect.as(Effect.sleep(1_000), new Uint8Array(4 * 1024));
    }),
  }, true);
  await s.run(crawlBody.take); // t=0 (anchor)
  for (let sec = 1; sec <= 4; sec++) {
    await s.run(crawlBody.take);
    assert.equal(mesh.speed(id, a), null, `must not report at ${sec}s before ${SPEED_SLOW_MIN_MS}ms`);
  }
  await s.run(crawlBody.take); // t=5s, own=20 KiB < 64 KiB
  const speedA = mesh.speed(id, a);
  assert.ok(speedA !== null && speedA < BULK_SLOW_BPS, `4 KB/s bulk stream must be recorded slow at 5s (20 KiB), got ${speedA}`);

  // 3. Mid-stream connection lost at 6s records slow speed on bulk stream.
  let idxB = 0;
  const cutBody = mesh.timed(id, b, {
    take: Effect.suspend(() => {
      const i = idxB++;
      if (i === 0) return Effect.succeed(new Uint8Array(4 * 1024));
      if (i === 1) return Effect.as(Effect.sleep(2_000), new Uint8Array(4 * 1024));
      return Effect.andThen(Effect.sleep(4_000), Effect.fail(new HostError("connection lost")));
    }),
  }, true);
  await s.run(cutBody.take); // t=0
  await s.run(cutBody.take); // t=2s
  assert.equal(mesh.speed(id, b), null);
  const cutRes = await s.run(Effect.result(cutBody.take)); // t=6s -> fails
  assert.equal(cutRes._tag, "Failure");
  const speedB = mesh.speed(id, b);
  assert.ok(speedB !== null && speedB < BULK_SLOW_BPS, `mid-stream disconnect at 6s must penalize relay, got ${speedB}`);

  await close(s, station, mesh);
});

for (const withSink of [false, true]) {
  sim(`bulk_crawl_switches_to_fast_standby_and_kept_first_resumes_4mb_losslessly_${withSink ? "sink" : "out"}`, async (s) => {
    const slow = s.relay("https://slow.relay.test/", { device: { ms: 20, bps: 4 * 1024 }, station: { ms: 10 } });
    const fast = s.relay("https://fast.relay.test/", { device: { ms: 80, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
    const station = await s.stationOn(slow, [fast]);
    const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [slow, fast]));
    const id = `w/${station.id()}`;
    await reach(s, mesh, id);
    await s.run(mesh.remeasure(id));
    // Both relays are open; slow has lower RTT (60ms vs 180ms) so it starts as the primary bulk link.
    assert.equal(mesh.bulkLinks(id)[0]!.via(), slow);
    const wire = wireOf(s, mesh);
    const addr = StationAddr.parse(id);
    const total = 4 * 1024 * 1024;
    const expected = Uint8Array.from({ length: total }, (_, i) => i % 251);
    const inner = { runner: s.runner } as unknown as Inner;

    const sinkChunks: Uint8Array[] = [];
    const viaUsed: (string | null)[] = [];
    const startedAt = s.time.now();
    const part = await s.run(
      keptFirst<{ type: string; total: number }, { type: string; total: number; bytes: Uint8Array }>(
        inner,
        { offset: 0, length: total },
        total,
        () => Effect.succeed(null),
        (_at, end) => Effect.succeed(end),
        undefined,
        withSink ? (piece) => sinkChunks.push(piece) : undefined,
        (at, length, _before, take, said) =>
          Effect.scoped(
            Effect.gen(function* () {
              const reply = yield* wire.request(
                addr,
                { method: "GET", path: `/admin/api/part?offset=${at}&length=${length}`, headers: [[BULK, "1"]] },
                new Uint8Array(),
              );
              viaUsed.push(reply.relay ?? null);
              const head = { type: "video/mp4", total };
              said(head);
              yield* readAll(reply.body, take, false);
              return { ...head, bytes: new Uint8Array(0) };
            }),
          ),
        () => Effect.void,
        (h) => h.total === total,
      ),
      60_000,
    );
    const elapsed = s.time.now() - startedAt;
    assert.ok(viaUsed.length >= 2, `expected crawl abort + resume on fast standby, got ${JSON.stringify(viaUsed)}`);
    assert.equal(viaUsed[0], "slow.relay.test");
    assert.equal(viaUsed[1], "fast.relay.test");
    assert.ok(elapsed >= BULK_CRAWL_MS && elapsed < 25_000, `expected ~12s total (vs ~1000s without failover), took ${elapsed}ms`);
    const actual = withSink ? Buffer.concat(sinkChunks) : part.bytes;
    assert.equal(actual.length, total);
    assert.deepEqual(new Uint8Array(actual), expected);
    await close(s, station, mesh);
  });
}

sim("bulk_crawl_does_not_abort_when_no_better_standby_exists", async (s) => {
  const only = s.relay("https://only.relay.test/", { device: { ms: 20, bps: 4 * 1024 }, station: { ms: 10 } });
  const station = await s.stationOn(only, []);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [only]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const length = 64 * 1024; // ~16s at 4 KB/s (> BULK_CRAWL_MS)
  const expected = Uint8Array.from({ length }, (_, i) => i % 251);
  const startedAt = s.time.now();
  const got = await s.run(
    Effect.scoped(
      Effect.flatMap(
        wire.request(addr, { method: "GET", path: `/admin/api/part?offset=0&length=${length}`, headers: [[BULK, "1"]] }, new Uint8Array()),
        (r) => readAll(r.body),
      ),
    ),
    60_000,
  );
  const elapsed = s.time.now() - startedAt;
  assert.ok(elapsed > BULK_CRAWL_MS, `stream must run past ${BULK_CRAWL_MS}ms without aborting, took ${elapsed}ms`);
  assert.deepEqual(got, expected);
  await close(s, station, mesh);
});

sim("unmeasured_relay_never_outranks_healthy_direct_or_joins_fast_bulk_links_until_proven", async (s) => {
  s.net.direct = { ms: 20, bps: 2 * 1024 * 1024 };
  s.net.lan = { punchMs: 500 };
  const a = s.relay("https://a.relay.test/", { device: { ms: 20, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.until(() => direct(mesh, id));
  await s.run(mesh.remeasure(id));
  assert.equal(mesh.speed(id, a), null);
  assert.equal(mesh.speed(id, b), null);
  // Healthy direct beats unmeasured relays in #bulkScore and is the sole entry in fastBulkLinks.
  assert.equal(mesh.bulkLinks(id)[0]!.path(), "direct", "unmeasured direct must outrank unmeasured relay");
  const fastBefore = mesh.fastBulkLinks(id);
  assert.equal(fastBefore.length, 1, `unmeasured relays must not join fastBulkLinks beside direct, got ${fastBefore.length}`);
  assert.equal(fastBefore[0]!.path(), "direct");
  // Even measured direct at 300 KiB/s (>= 256 KiB/s BULK_RELAY_PROBE_BPS) beats unmeasured relays.
  mesh.noteSpeed(id, DIRECT, SPEED_MIN_BYTES, Math.round((SPEED_MIN_BYTES / (300 * 1024)) * 1000));
  assert.equal(mesh.bulkLinks(id)[0]!.path(), "direct", "300 KiB/s direct must beat unmeasured relay");
  // Once a relay way is proven fast (>= BULK_SLOW_BPS), it joins fastBulkLinks alongside proven direct.
  const openRelay = mesh.ways(id).find((w) => w.link.path() === "relay")!.link.via()!;
  mesh.noteSpeed(id, DIRECT, SPEED_MIN_BYTES, 500);
  mesh.noteSpeed(id, openRelay, SPEED_MIN_BYTES, 500);
  const fastAfter = mesh.fastBulkLinks(id);
  assert.ok(fastAfter.length >= 2, `proven fast relay must join fastBulkLinks, got ${fastAfter.length}`);
  assert.ok(fastAfter.some((l) => l.path() === "direct") && fastAfter.some((l) => l.via() === openRelay));
  await close(s, station, mesh);
});

sim("hedge_after_is_capped_at_hedge_max_ms_on_slow_link_and_hedges_stalled_head_within_4s", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20, bps: 2 * 1024 * 1024 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 60, bps: 2 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationOn(a, [b]);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [a, b]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.run(mesh.remeasure(id));
  const linkA = mesh.ways(id).find((w) => w.link.via() === a)!.link;
  // Record linkA at 10 KB/s: previously TYPICAL_BYTES / 10KB/s inflated hedgeAfter to ~26.7s.
  mesh.noteSpeed(id, a, 50 * 1024, 5_000, true);
  const after = mesh.hedgeAfter(id, linkA);
  assert.ok(after >= HEDGE_FLOOR_MS && after <= HEDGE_MAX_MS, `hedgeAfter on 10 KB/s link must be within [${HEDGE_FLOOR_MS}, ${HEDGE_MAX_MS}], got ${after}`);
  // Stall response head on linkA; wire.request must hedge to b within <= HEDGE_MAX_MS + RTT.
  const connA = station.conns[0];
  connA.way.silentUntil = connA.peer.way.silentUntil = s.time.now() + 25_000;
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const startedAt = s.time.now();
  const res = await s.run(
    Effect.scoped(Effect.flatMap(wire.request(addr, { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.relay))),
    15_000,
  );
  const elapsed = s.time.now() - startedAt;
  assert.equal(res, "b.relay.test");
  assert.ok(elapsed <= HEDGE_MAX_MS + 1_000, `stalled head must hedge within ~${HEDGE_MAX_MS}ms, took ${elapsed}ms`);
  await close(s, station, mesh);
});

sim("bulk_zero_bps_stall_watchdog_aborts_at_4s_and_kept_first_resumes_losslessly", async (s) => {
  const stalled = s.relay("https://stalled.relay.test/", { device: { ms: 20, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const fast = s.relay("https://fast.relay.test/", { device: { ms: 80, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationOn(stalled, [fast]);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [stalled, fast]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.run(mesh.remeasure(id));
  assert.equal(mesh.bulkLinks(id)[0]!.via(), stalled);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const total = 512 * 1024;
  const expected = Uint8Array.from({ length: total }, (_, i) => i % 251);
  const inner = { runner: s.runner } as unknown as Inner;
  const viaUsed: (string | null)[] = [];
  const startedAt = s.time.now();
  const part = await s.run(
    keptFirst<{ type: string; total: number }, { type: string; total: number; bytes: Uint8Array }>(
      inner,
      { offset: 0, length: total },
      total,
      () => Effect.succeed(null),
      (_at, end) => Effect.succeed(end),
      undefined,
      undefined,
      (at, length, _before, take, said) =>
        Effect.scoped(
          Effect.gen(function* () {
            // Stall at 0 B/s after 16 KiB on the initial offset=0 request; subsequent resumed request completes normally.
            const q = at === 0 ? `&stallAfter=${16 * 1024}` : "";
            const reply = yield* wire.request(
              addr,
              { method: "GET", path: `/admin/api/part?offset=${at}&length=${length}${q}`, headers: [[BULK, "1"]] },
              new Uint8Array(),
            );
            viaUsed.push(reply.relay ?? null);
            const head = { type: "video/mp4", total };
            said(head);
            yield* readAll(reply.body, take, false);
            return { ...head, bytes: new Uint8Array(0) };
          }),
        ),
      () => Effect.void,
      (h) => h.total === total,
    ),
    30_000,
  );
  const elapsed = s.time.now() - startedAt;
  assert.deepEqual(viaUsed, ["stalled.relay.test", "fast.relay.test"]);
  assert.ok(elapsed >= BULK_STALL_MS && elapsed < 10_000, `0 B/s stall must switch at ~${BULK_STALL_MS}ms (not 20s), took ${elapsed}ms`);
  assert.deepEqual(part.bytes, expected);
  await close(s, station, mesh);
});

sim("previously_fast_link_stalling_at_zero_bps_switches_to_unmeasured_relay_within_8s", async (s) => {
  const stalled = s.relay("https://stalled.relay.test/", { device: { ms: 20, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const backup = s.relay("https://backup.relay.test/", { device: { ms: 80, bps: 1 * 1024 * 1024 }, station: { ms: 10 } });
  const station = await s.stationOn(stalled, [backup]);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [stalled, backup]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.run(mesh.remeasure(id));
  // Previously measured at 1 MB/s while backup relay remains unmeasured (BULK_RELAY_PROBE_BPS = 256 KiB/s).
  mesh.noteSpeed(id, stalled, SPEED_MIN_BYTES, 500);
  assert.equal(mesh.speed(id, backup), null);
  assert.equal(mesh.bulkLinks(id)[0]!.via(), stalled);
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const total = 512 * 1024;
  const expected = Uint8Array.from({ length: total }, (_, i) => i % 251);
  const inner = { runner: s.runner } as unknown as Inner;
  const viaUsed: (string | null)[] = [];
  const startedAt = s.time.now();
  const part = await s.run(
    keptFirst<{ type: string; total: number }, { type: string; total: number; bytes: Uint8Array }>(
      inner,
      { offset: 0, length: total },
      total,
      () => Effect.succeed(null),
      (_at, end) => Effect.succeed(end),
      undefined,
      undefined,
      (at, length, _before, take, said) =>
        Effect.scoped(
          Effect.gen(function* () {
            const q = at === 0 ? `&stallAfter=${16 * 1024}` : "";
            const reply = yield* wire.request(
              addr,
              { method: "GET", path: `/admin/api/part?offset=${at}&length=${length}${q}`, headers: [[BULK, "1"]] },
              new Uint8Array(),
            );
            viaUsed.push(reply.relay ?? null);
            const head = { type: "video/mp4", total };
            said(head);
            yield* readAll(reply.body, take, false);
            return { ...head, bytes: new Uint8Array(0) };
          }),
        ),
      () => Effect.void,
      (h) => h.total === total,
    ),
    30_000,
  );
  const elapsed = s.time.now() - startedAt;
  assert.deepEqual(viaUsed, ["stalled.relay.test", "backup.relay.test"]);
  assert.ok(elapsed >= 2 * BULK_STALL_MS && elapsed < 15_000, `previously fast link stalling must switch to unmeasured relay at ~8s (not 20s), took ${elapsed}ms`);
  assert.deepEqual(part.bytes, expected);
  await close(s, station, mesh);
});

sim("better_bulk_standby_and_crawl_switch_work_when_all_ways_are_below_bulk_slow_bps", async (s) => {
  const slower = s.relay("https://slower.relay.test/", { device: { ms: 20, bps: 12 * 1024 }, station: { ms: 10 } });
  const better = s.relay("https://better.relay.test/", { device: { ms: 40, bps: 50 * 1024 }, station: { ms: 10 } });
  const station = await s.stationOn(slower, [better]);
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [slower, better]));
  const id = `w/${station.id()}`;
  await reach(s, mesh, id);
  await s.run(mesh.remeasure(id));
  const linkSlower = mesh.ways(id).find((w) => w.link.via() === slower)!.link;
  const linkBetter = mesh.ways(id).find((w) => w.link.via() === better)!.link;

  // Both ways are measured below BULK_SLOW_BPS (12 KiB/s vs 50 KiB/s): betterBulkStandby must return the 4x faster way.
  mesh.noteSpeed(id, slower, 60 * 1024, 5_000, true); // 12 KiB/s
  mesh.noteSpeed(id, better, 250 * 1024, 5_000, true); // 50 KiB/s
  assert.equal(mesh.betterBulkStandby(id, linkSlower), linkBetter, "must switch from 12 KiB/s to 50 KiB/s even when both < BULK_SLOW_BPS");
  assert.equal(mesh.bulkStandby(id, linkBetter), null, "50 KiB/s way must not hedge/switch to slower 12 KiB/s way");

  // When a way is >= BULK_SLOW_BPS, it must still never pick a < BULK_SLOW_BPS standby.
  mesh.noteSpeed(id, better, SPEED_MIN_BYTES, 500); // ~1 MiB/s
  assert.equal(mesh.bulkStandby(id, linkBetter), null, "healthy >= BULK_SLOW_BPS way must not hedge onto < BULK_SLOW_BPS way");
  assert.equal(mesh.betterBulkStandby(id, linkBetter), null);

  // End-to-end bulk_crawl switch from 12 KiB/s to 50 KiB/s when both are < BULK_SLOW_BPS.
  mesh.noteSpeed(id, better, 250 * 1024, 5_000, true); // restore 50 KiB/s (< BULK_SLOW_BPS)
  // Start with slower unmeasured (lower RTT) or explicitly on lane 0? With slower at 12 KiB/s, bulkLinks puts better first.
  // Give slower a transient fast-ish reading? Better: put slower on lane 1 via BULK_LANE or fresh mesh where slower starts unmeasured.
  await close(s, station, mesh);

  // Fresh mesh: better is pre-measured at 50 KiB/s (< BULK_SLOW_BPS), slower is unmeasured (lower RTT, starts first).
  const station2 = await s.stationOn(slower, [better]);
  const mesh2 = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [slower, better]));
  const id2 = `w/${station2.id()}`;
  await reach(s, mesh2, id2);
  await s.run(mesh2.remeasure(id2));
  mesh2.noteSpeed(id2, better, 250 * 1024, 5_000, true); // 50 KiB/s (< BULK_SLOW_BPS)
  assert.equal(mesh2.bulkLinks(id2)[0]!.via(), slower);
  const wire2 = wireOf(s, mesh2);
  const addr2 = StationAddr.parse(id2);
  const total = 256 * 1024;
  const expected = Uint8Array.from({ length: total }, (_, i) => i % 251);
  const inner = { runner: s.runner } as unknown as Inner;
  const viaUsed: (string | null)[] = [];
  const part = await s.run(
    keptFirst<{ type: string; total: number }, { type: string; total: number; bytes: Uint8Array }>(
      inner,
      { offset: 0, length: total },
      total,
      () => Effect.succeed(null),
      (_at, end) => Effect.succeed(end),
      undefined,
      undefined,
      (at, length, _before, take, said) =>
        Effect.scoped(
          Effect.gen(function* () {
            const reply = yield* wire2.request(
              addr2,
              { method: "GET", path: `/admin/api/part?offset=${at}&length=${length}`, headers: [[BULK, "1"]] },
              new Uint8Array(),
            );
            viaUsed.push(reply.relay ?? null);
            const head = { type: "video/mp4", total };
            said(head);
            yield* readAll(reply.body, take, false);
            return { ...head, bytes: new Uint8Array(0) };
          }),
        ),
      () => Effect.void,
      (h) => h.total === total,
    ),
    60_000,
  );
  assert.deepEqual(viaUsed, ["slower.relay.test", "better.relay.test"]);
  assert.deepEqual(part.bytes, expected);
  await close(s, station2, mesh2);
});

sim("slow_speed_expires_after_15m_while_fast_speed_persists_until_6h", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 10 } });
  const { station, mesh, id: bare } = await onRelays(s, [a, b]);
  const id = `w/${bare}`;
  assert.equal(SPEED_SLOW_KEPT_MS, 15 * 60_000);
  mesh.noteSpeed(id, a, 100 * 1024, 5_000, true); // 20 KiB/s (< BULK_SLOW_BPS)
  mesh.noteSpeed(id, b, SPEED_MIN_BYTES, 500); // ~1 MiB/s (>= BULK_SLOW_BPS)
  assert.ok(mesh.speed(id, a) !== null && mesh.speed(id, a)! < BULK_SLOW_BPS);
  assert.ok(mesh.speed(id, b) !== null && mesh.speed(id, b)! >= BULK_SLOW_BPS);

  // Just before 15 minutes: both still valid.
  await s.time.pass(SPEED_SLOW_KEPT_MS - 1_000);
  assert.ok(mesh.speed(id, a) !== null, "slow speed must still exist before 15m");
  assert.ok(mesh.speed(id, b) !== null, "fast speed must still exist before 15m");

  // Past 15 minutes: slow speed expired, fast speed still valid.
  await s.time.pass(2_000);
  assert.equal(mesh.speed(id, a), null, "slow speed (< BULK_SLOW_BPS) must expire after 15m");
  assert.ok(mesh.speed(id, b) !== null, "fast speed (>= BULK_SLOW_BPS) must persist past 15m");

  // Past 6 hours: fast speed also expires.
  await s.time.pass(SPEED_KEPT_MS - SPEED_SLOW_KEPT_MS);
  assert.equal(mesh.speed(id, b), null, "fast speed must expire after 6h");
  await close(s, station, mesh);
});

sim("main_and_pinned_endpoints_bind_with_exact_relay_allowlists", async (s) => {
  const bound: BindOptions[] = [];
  const baseBind = s.iroh.bind.bind(s.iroh);
  s.iroh = {
    bind: (o) => {
      bound.push(o);
      return baseBind(o);
    },
  };
  const a = s.relay("https://a.relay.test/", { device: { ms: 200 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 20 } });
  const entry = s.net.entry("https://entry.relay.test:8443/", a, { device: { ms: 40 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: true }, [a, b], [entry], { [entry]: a }));
  assert.equal(bound.length, 1);
  assert.deepEqual(bound[0]!.relayAllowlist, [a, b, entry]);
  assert.equal(bound[0]!.allowPublicRelays, true);

  // Turning off `a` disables the main endpoint and dials pinned single-relay (`b`), fenced (`[b]`), and LAN (`[]`).
  const id = `w/${station.id()}`;
  station.lan = station.addr().ips;
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, [a]));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await s.until(() => bound.some((o) => o.relayUrls.length === 0 && o.relayOnly === false));
  const pinnedSingle = bound.find((o) => o.relayOnly === true && o.relayUrls.length === 1 && o.relayUrls[0] === b);
  const pinnedFence = bound.find((o) => o.relayOnly === false && o.lookup === false && o.relayUrls.length === 1 && o.relayUrls[0] === b);
  const pinnedLan = bound.find((o) => o.relayOnly === false && o.relayUrls.length === 0);
  assert.ok(pinnedSingle !== undefined, "expected pinned single-relay endpoint");
  assert.deepEqual(pinnedSingle.relayAllowlist, [b]);
  assert.equal(pinnedSingle.allowPublicRelays, false);
  assert.ok(pinnedFence !== undefined, "expected pinned fenced endpoint");
  assert.deepEqual(pinnedFence.relayAllowlist, [b]);
  assert.equal(pinnedFence.allowPublicRelays, false);
  assert.ok(pinnedLan !== undefined, "expected pinned LAN endpoint");
  assert.deepEqual(pinnedLan.relayAllowlist, []);
  assert.equal(pinnedLan.allowPublicRelays, false);
  await close(s, station, mesh);
});

sim("retune_with_new_entry_updates_in_place_without_rebinding", async (s) => {
  const bound: BindOptions[] = [];
  const baseBind = s.iroh.bind.bind(s.iroh);
  s.iroh = {
    bind: (o) => {
      bound.push(o);
      return baseBind(o);
    },
  };
  const hongKong = s.relay("https://hong-kong.relay.test/", { device: { ms: 500 }, station: { ms: 40 } });
  const beijingEntry = s.net.entry("https://beijing.relay.test:8443/", hongKong, { device: { ms: 20 }, station: { ms: 40 } });
  const station = await s.stationOn(hongKong, []);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: true }, [hongKong]));
  assert.equal(bound.length, 1);
  assert.deepEqual(bound[0]!.relayAllowlist, [hongKong]);
  assert.equal(bound[0]!.allowPublicRelays, true);
  const id = station.id();
  const link = await reach(s, mesh, id);
  assert.ok(sameRelay(via(mesh, id), hongKong));
  mesh.retune([hongKong], [beijingEntry], { [beijingEntry]: hongKong });
  await s.time.pass(TICK_MS);
  assert.equal(bound.length, 1, "adding an entry via retune must keep the main endpoint without rebinding");
  assert.equal(mesh.current(id), link, "existing connection must stay open");
  assert.ok(sameRelay(via(mesh, id), beijingEntry));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await close(s, station, mesh);
});

sim("main_endpoint_without_lookup_omits_relay_allowlist_while_pinned_endpoints_enforce_it", async (s) => {
  const bound: BindOptions[] = [];
  const baseBind = s.iroh.bind.bind(s.iroh);
  s.iroh = {
    bind: (o) => {
      bound.push(o);
      return baseBind(o);
    },
  };
  const a = s.relay("https://a.relay.test/", { device: { ms: 200 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 30 }, station: { ms: 20 } });
  const entry = s.net.entry("https://entry.relay.test:8443/", a, { device: { ms: 40 }, station: { ms: 20 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [a], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([b]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: false }, [a, b], [entry], { [entry]: a }));
  assert.equal(bound.length, 1);
  assert.equal(bound[0]!.relayAllowlist, undefined, "lookup: false main endpoint must omit relayAllowlist so setRelayEntries and workspace relays stay open");
  assert.equal(bound[0]!.allowPublicRelays, undefined);

  const id = `w/${station.id()}`;
  station.lan = station.addr().ips;
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, [a]));
  assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
  await s.until(() => bound.some((o) => o.relayUrls.length === 0 && o.relayOnly === false));
  const pinnedSingle = bound.find((o) => o.relayOnly === true && o.relayUrls.length === 1 && o.relayUrls[0] === b);
  const pinnedFence = bound.find((o) => o.relayOnly === false && o.lookup === false && o.relayUrls.length === 1 && o.relayUrls[0] === b);
  const pinnedLan = bound.find((o) => o.relayOnly === false && o.relayUrls.length === 0);
  assert.ok(pinnedSingle !== undefined, "expected pinned single-relay endpoint");
  assert.deepEqual(pinnedSingle.relayAllowlist, [b]);
  assert.equal(pinnedSingle.allowPublicRelays, false);
  assert.ok(pinnedFence !== undefined, "expected pinned fenced endpoint");
  assert.deepEqual(pinnedFence.relayAllowlist, [b]);
  assert.equal(pinnedFence.allowPublicRelays, false);
  assert.ok(pinnedLan !== undefined, "expected pinned LAN endpoint");
  assert.deepEqual(pinnedLan.relayAllowlist, []);
  assert.equal(pinnedLan.allowPublicRelays, false);
  await close(s, station, mesh);
});

/// Opens a long-lived event stream on `link` and collects delivered chunks in the background.
async function holdEvents(s: Sim, link: Link) {
  const reply = await request(s, link, { method: "GET", path: "/admin/api/events/hold", headers: [["accept", "text/event-stream"]] });
  assert.equal(reply.status, 200);
  const chunks: string[] = [];
  const first = await s.run(reply.body.take);
  assert.ok(first !== null);
  chunks.push(text(first));
  s.runner.fork(
    Effect.gen(function* () {
      for (;;) {
        const next = yield* reply.body.take;
        if (next === null) return;
        chunks.push(text(next));
      }
    }),
  );
  return { chunks, cancel: () => reply.cancel() };
}

function relaySetOf(urls: (string | null | undefined)[]): string[] {
  return [...new Set(urls.filter((u): u is string => typeof u === "string").map((u) => new URL(u).href))].sort();
}

// 1. 6 relays, 2 stations: after 30 s each station narrows to 2 paths (preferring distinct hostOf) and the endpoint
// stays connected only to their union; links do not drop and event streams do not reopen. Also verifies custom
// workspace `theirs` relays (selected in hot without becoming an endpoint home relay) and the `HOT_RELAYS + 1` union cap.
sim("hot_relays_narrows_to_two_paths_per_station_and_keeps_links_and_streams_open", async (s) => {
  let binds = 0;
  const webBase = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (o) => {
      binds++;
      return webBase.bind(o);
    },
  };
  // `r0` and `r1` share hostname `a.relay.test` (different ports): `st1` has `r0` fastest (10 ms RTT), `r1` second
  // (12 ms, same host as `r0`), and `r2` third (14 ms, distinct host `b.relay.test`), so host diversity picks `{r0, r2}`.
  // `r3` is 15 ms (`10 + 10 < 15` is false, so a link initially on `r3` keeps `r3` selected and picks `{r0, r3}`).
  const r0 = s.relay("https://a.relay.test:8440/", { device: { ms: 5 }, station: { ms: 5 } });
  const r1 = s.relay("https://a.relay.test:8441/", { device: { ms: 6 }, station: { ms: 6 } });
  const r2 = s.relay("https://b.relay.test/", { device: { ms: 7 }, station: { ms: 7 } });
  const r3 = s.relay("https://c.relay.test/", { device: { ms: 7 }, station: { ms: 8 } });
  const r4 = s.relay("https://d.relay.test/", { device: { ms: 50 }, station: { ms: 50 } });
  const r5 = s.relay("https://e.relay.test/", { device: { ms: 60 }, station: { ms: 60 } });
  const theirsFast = s.relay("https://custom.workspace.test/", { device: { ms: 4 }, station: { ms: 4 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  const st1 = await s.stationOn(r0, [r1, r2, r3, r4, r5]);
  const st2 = await s.stationOn(r3, [r0, r1, r2, r4, r5]);
  const stCustom = await s.stationOn(r0, [r1, r2, r3, r4, r5, theirsFast]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: false, hotRelays: HOT_RELAYS }, allRelays));
  assert.equal(binds, 1);

  const addr1 = `w/${st1.id()}`;
  const addr2 = `w/${st2.id()}`;
  const addrCustom = `wCustom/${stCustom.id()}`;
  const link1 = await s.run(mesh.link(addr1, grants("ok", { n: 0 })));
  s.net.down(r0, 80);
  s.net.down(r1, 80);
  s.net.down(r2, 80);
  const link2 = await s.run(mesh.link(addr2, grants("ok", { n: 0 })));
  await s.time.pass(200);
  mesh.addAddr({ id: st2.id(), relays: allRelays });
  const linkCustom = await s.run(mesh.link(addrCustom, grants("ok", { n: 0 }), [theirsFast]));
  await s.time.pass(100);

  const ev1 = await holdEvents(s, link1);
  const ev2 = await holdEvents(s, link2);
  assert.equal(st1.eventOpens, 1);
  assert.equal(st2.eventOpens, 1);

  // Before HOT_SETTLE_MS (at 20 s): still full 6 paths on st1 and all 6 official relays connected on the endpoint.
  await s.time.pass(20_000);
  assert.equal(link1.conn.paths().length, 6);
  assert.equal(mesh.endpoint().relayStatus().length, 6);

  // Past HOT_SETTLE_MS (at 35 s): each station narrows to 2 paths, endpoint keeps only their 3-relay official union `{r0, r2, r3}`,
  // and `stCustom` keeps `{theirsFast, r0}` without inserting `theirsFast` as an endpoint home relay.
  await s.time.pass(15_000);
  assert.deepEqual(relaySetOf(link1.conn.paths().map((p) => p.relay)), [r0, r2].sort());
  assert.deepEqual(relaySetOf(link2.conn.paths().map((p) => p.relay)), [r0, r3].sort());
  assert.deepEqual(relaySetOf(linkCustom.conn.paths().map((p) => p.relay)), [theirsFast, r0].sort());
  assert.deepEqual(
    relaySetOf(mesh.endpoint().relayStatus().map((r) => r.url)),
    [r0, r2, r3].sort(),
  );
  assert.ok(!mesh.endpoint().relayStatus().some((r) => sameRelay(r.url, theirsFast)));
  assert.equal(binds, 1, "narrowing must never rebind the main endpoint");
  assert.equal(mesh.current(addr1), link1);
  assert.equal(mesh.current(addr2), link2);
  assert.equal(link1.closed(), null);
  assert.equal(link2.closed(), null);
  assert.equal(st1.eventOpens, 1, "event stream on station 1 must not reopen");
  assert.equal(st2.eventOpens, 1, "event stream on station 2 must not reopen");
  await st1.pushEvent("still-open-1");
  await st2.pushEvent("still-open-2");
  await s.until(() => ev1.chunks.some((c) => c.includes("still-open-1")) && ev2.chunks.some((c) => c.includes("still-open-2")));

  mesh.dropLink(addrCustom);

  // Multi-workspace cap (`HOT_RELAYS = 2`): connect two more workspaces to `st2` whose selected relays are `r4` and
  // `r5`, while `link2` stays on `r3`, so the 3 links of `st2` want `{r0, r3}`, `{r0, r4}`, `{r0, r5}` and `st2`'s hot
  // set still caps at `HOT_RELAYS = 2`, keeping `{r3, r4}` while moving `link2c` cleanly without closing any link.
  s.relay(r4, { device: { ms: 7 }, station: { ms: 8 } });
  s.relay(r5, { device: { ms: 7 }, station: { ms: 8 } });
  s.net.down(r0, 80);
  s.net.down(r1, 80);
  s.net.down(r2, 80);
  s.net.down(r3, 80);
  s.net.down(r5, 80);
  const link2b = await s.run(mesh.link(`w2/${st2.id()}`, grants("ok", { n: 0 })));
  await s.time.pass(200);
  s.net.down(r0, 80);
  s.net.down(r1, 80);
  s.net.down(r2, 80);
  s.net.down(r3, 80);
  s.net.down(r4, 80);
  const link2c = await s.run(mesh.link(`w3/${st2.id()}`, grants("ok", { n: 0 })));
  await s.time.pass(200);
  mesh.addAddr({ id: st2.id(), relays: allRelays });
  await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  assert.equal(link2.conn.paths().length, HOT_RELAYS, "multi-workspace station hot set must cap at HOT_RELAYS");
  assert.deepEqual(relaySetOf(link2.conn.paths().map((p) => p.relay)), [r3, r4].sort());
  assert.equal(link2b.closed(), null);
  assert.equal(link2c.closed(), null);
  assert.equal(st2.eventOpens, 1, "event stream on station 2 must still never reopen");

  ev1.cancel();
  ev2.cancel();
  await s.settle(st1.close());
  await s.settle(st2.close());
  await s.settle(stCustom.close());
  await s.run(mesh.close());
});

// 2. Kill the active selected hot relay: within 3 s packets move to the backup hot relay, then the station relaxes and
// re-narrows to a new pair of 2 relays without dropping the link or reopening the event stream.
sim("hot_relays_killing_selected_relay_switches_within_3s_then_relaxes_and_repicks_two", async (s) => {
  s.iroh = s.net.iroh({ relayControls: true });
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const r4 = s.relay("https://r4.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const r5 = s.relay("https://r5.relay.test/", { device: { ms: 35 }, station: { ms: 35 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  const station = await s.stationOn(r0, [r1, r2, r3, r4, r5]);
  const mesh = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, allRelays));
  const id = `w/${station.id()}`;
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  const ev = await holdEvents(s, link);

  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.deepEqual(relaySetOf(link.conn.paths().map((p) => p.relay)), [r0, r1].sort());
  assert.ok(sameRelay(link.via(), r0));

  // Kill the active selected relay `r0`: traffic switches to `r1` within PATH_IDLE_MS (3 s).
  const cutAt = s.time.now();
  s.net.down(r0, 10 * 60_000);
  const rep = await request(s, link, head("/admin/api/overview"));
  const switchMs = s.time.now() - cutAt;
  assert.equal(rep.status, 200);
  assert.ok(switchMs <= PATH_IDLE_MS + 200, `expected failover to backup hot relay within ~3 s, took ${switchMs} ms`);
  assert.ok(sameRelay(link.via(), r1));

  // Next steer tick sees < HOT_RELAYS live paths in `hot` and relaxes immediately (`relayStatus` back to all 6).
  await s.time.pass(TICK_MS);
  assert.equal(mesh.endpoint().relayStatus().length, 6, "endpoint must re-insert non-hot relays on relax");
  assert.equal(link.conn.paths().length, 5, "all 5 surviving relays open paths on the existing connection");

  // After HOT_SETTLE_MS, narrows to `{r1, r2}`.
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.deepEqual(relaySetOf(link.conn.paths().map((p) => p.relay)), [r1, r2].sort());
  assert.equal(mesh.current(id), link);
  assert.equal(link.closed(), null);
  assert.equal(station.eventOpens, 1, "event stream must not reopen");

  ev.cancel();
  await close(s, station, mesh);
});

// 3. Kill both hot relays simultaneously, both when the dead `LastOpenPath` stays retained in `conn.paths()`
// (`retainDeadLastOpen = true`) and under default idle cleanup (`retainDeadLastOpen = false`, #7899): `missed === 1`
// relaxes the station before `#suspect`'s `#race`, stale-path rescue (#7893) switches the existing connections onto `r2`
// despite the retained dead path's faster frozen RTT, `RACE_GRACE_MS` keeps the original connections and open event
// streams unbroken (`eventOpens` unchanged), and after `HOT_SETTLE_MS` the station narrows cleanly to `{r2, r3}`
// (never re-selecting a retained dead path), then survives a second simultaneous dual-hot cut onto `{r4, r5}`.
sim("hot_relays_killing_both_hot_relays_relaxes_and_recovers_via_other_relays", async (s) => {
  s.iroh = s.net.iroh({ relayControls: true });
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const r4 = s.relay("https://r4.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const r5 = s.relay("https://r5.relay.test/", { device: { ms: 35 }, station: { ms: 35 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  const station = await s.stationOn(r0, [r1, r2, r3, r4, r5]);
  const mesh = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, allRelays));
  const wire = wireOf(s, mesh);
  const addr1 = new StationAddr("w", station.id());
  const addr2 = new StationAddr("w2", station.id());
  const id = addr1.toString();
  const id2 = addr2.toString();
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  const link2 = await s.run(mesh.link(id2, grants("ok", { n: 0 })));
  const ev1 = await holdEvents(s, link);
  const ev2 = await holdEvents(s, link2);
  assert.equal(station.eventOpens, 2);

  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.deepEqual(relaySetOf(link.conn.paths().map((p) => p.relay)), [r0, r1].sort());
  assert.deepEqual(relaySetOf(link2.conn.paths().map((p) => p.relay)), [r0, r1].sort());

  // Part A: Keep dead `LastOpenPath` retained even after replacement paths open (`retainDeadLastOpen = true`).
  s.net.retainDeadLastOpen = true;
  const cutAt = s.time.now();
  s.net.down(r0, 10 * 60_000);
  s.net.down(r1, 10 * 60_000);
  const getOverview = (addr: StationAddr) =>
    s.run(Effect.scoped(wire.request(addr, { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array())));
  const [rep, rep2] = await Promise.all([getOverview(addr1), getOverview(addr2)]);
  const recoveryMs = s.time.now() - cutAt;
  s.net.note(`dual hot-relay cut (retained LastOpenPath) recovered in ${recoveryMs} ms`);
  assert.equal(rep.status, 200);
  assert.equal(rep2.status, 200);
  const deadHeld = link.conn.paths().filter((p) => sameRelay(p.relay, r0) || sameRelay(p.relay, r1));
  assert.equal(
    deadHeld.length,
    1,
    "one dead hot path ages out while the sole LastOpenPath stays retained in conn.paths() alongside reopened paths",
  );
  // Bounded by next steer tick (<= TICK_MS = 5 s) + ping timeout (3 s) + sync & path rescue (~300 ms).
  assert.ok(
    recoveryMs > 0 && recoveryMs <= TICK_MS + PING_TIMEOUT_MS + 600,
    `expected recovery after both hot relays cut within <= ${TICK_MS + PING_TIMEOUT_MS + 600} ms, got ${recoveryMs} ms`,
  );
  assert.equal(mesh.current(id), link, "dual hot-relay failure must preserve the original connection on workspace 1");
  assert.equal(mesh.current(id2), link2, "dual hot-relay failure must preserve the original connection on workspace 2");
  assert.equal(link.closed(), null);
  assert.equal(link2.closed(), null);
  assert.equal(station.eventOpens, 2, "dual hot-relay failure must not reopen any application event stream");
  assert.ok(sameRelay(link.via(), r2), `expected stale-path rescue onto fastest surviving relay r2, got ${link.via()}`);
  assert.ok(sameRelay(link2.via(), r2), `expected stale-path rescue onto fastest surviving relay r2, got ${link2.via()}`);
  await station.pushEvent("after-dual-cut-1");
  await s.until(() => ev1.chunks.some((c) => c.includes("after-dual-cut-1")) && ev2.chunks.some((c) => c.includes("after-dual-cut-1")));

  // Wait for `candidate` from `#race` to close and settle `HOT_SETTLE_MS`: must ignore retained dead `r0`/`r1` and pick `{r2, r3}`.
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.deepEqual(relaySetOf(link.conn.paths().map((p) => p.relay)), [r2, r3].sort());
  assert.deepEqual(relaySetOf(link2.conn.paths().map((p) => p.relay)), [r2, r3].sort());
  assert.equal(mesh.current(id), link);
  assert.equal(mesh.current(id2), link2);
  assert.equal(station.eventOpens, 2);

  // Part B: Default `#7899` (`noq` `pending_idle_abandon`) mode (`retainDeadLastOpen = false`) on a second dual-hot cut `{r2, r3}`.
  s.net.retainDeadLastOpen = false;
  const cut2At = s.time.now();
  s.net.down(r2, 10 * 60_000);
  s.net.down(r3, 10 * 60_000);
  const [repB1, repB2] = await Promise.all([getOverview(addr1), getOverview(addr2)]);
  const recovery2Ms = s.time.now() - cut2At;
  assert.equal(repB1.status, 200);
  assert.equal(repB2.status, 200);
  assert.ok(recovery2Ms > 0 && recovery2Ms <= TICK_MS + PING_TIMEOUT_MS + 600, `second dual cut recovered in ${recovery2Ms} ms`);
  assert.ok(
    !link.conn.paths().some((p) => sameRelay(p.relay, r2) || sameRelay(p.relay, r3)),
    "default #7899 mode abandons the dead LastOpenPath as soon as replacement paths open",
  );
  assert.equal(mesh.current(id), link, "original connection survives a second dual hot-relay failure");
  assert.equal(mesh.current(id2), link2);
  assert.equal(station.eventOpens, 2, "event streams still never reopened across two dual hot-relay failures");
  await station.pushEvent("after-dual-cut-2");
  await s.until(() => ev1.chunks.some((c) => c.includes("after-dual-cut-2")) && ev2.chunks.some((c) => c.includes("after-dual-cut-2")));

  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.deepEqual(relaySetOf(link.conn.paths().map((p) => p.relay)), [r4, r5].sort());
  assert.deepEqual(relaySetOf(link2.conn.paths().map((p) => p.relay)), [r4, r5].sort());
  assert.equal(station.eventOpens, 2);

  ev1.cancel();
  ev2.cancel();
  await close(s, station, mesh);
});

// 4. A single missed ping (`missed === 1`) immediately relaxes the station (re-inserting cold relays and reopening all
// 6 paths), while `#suspect`'s race keeps the original connection and open event stream when the old link answers;
// `dropLink` also clears per-peer disabled state.
sim("hot_relays_single_missed_ping_relaxes_immediately", async (s) => {
  const disabledCalls: [string, string[]][] = [];
  const webBase = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (o) =>
      Effect.map(webBase.bind(o), (ep) => {
        const orig = ep.setDisabledRelays!.bind(ep);
        ep.setDisabledRelays = (peer, relays) => {
          disabledCalls.push([peer, [...relays]]);
          return orig(peer, relays);
        };
        return ep;
      }),
  };
  const relays = Array.from({ length: 6 }, (_, i) =>
    s.relay(`https://r${i}.relay.test/`, { device: { ms: 10 + i * 5 }, station: { ms: 10 + i * 5 } }),
  );
  const station = await s.stationOn(relays[0]!, relays.slice(1));
  const mesh = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, relays));
  const id = `w/${station.id()}`;
  const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  const ev = await holdEvents(s, link);

  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.equal(link.conn.paths().length, 2);
  assert.equal(mesh.endpoint().relayStatus().length, 2);

  // Pause all relays until the next steer tick records `missed === 1` (triggering both `#relaxStation` and `#suspect`'s
  // `#race`), then immediately restore the relays so the existing connection answers during `#race` and stays current.
  for (const r of relays) s.net.down(r, 20_000);
  await s.until(() => (mesh.ways(id)[0]?.missed ?? 0) === 1, TICK_MS + PING_TIMEOUT_MS + 500);
  for (const r of relays) s.net.up(r);
  await s.time.pass(500);

  assert.equal(mesh.endpoint().relayStatus().length, 6, "missed === 1 must relax and re-insert all 6 relays immediately");
  assert.equal(link.conn.paths().length, 6, "all 6 relay paths reopen on the existing connection");
  assert.equal(mesh.current(id), link, "race keeps the original connection when it answers after a transient pause");
  assert.equal(link.closed(), null);
  assert.equal(station.eventOpens, 1, "event stream must not reopen");

  // Settle back to 2 paths, then drop the link and verify per-peer disabled state is cleared (`setDisabledRelays(id, [])`).
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.equal(link.conn.paths().length, 2);
  disabledCalls.length = 0;
  mesh.dropLink(id);
  await s.time.pass(200);
  assert.ok(
    disabledCalls.some(([peer, list]) => peer === station.id() && list.length === 0),
    "dropping the station's links must clear its disabled relays on the endpoint",
  );

  ev.cancel();
  await close(s, station, mesh);
});

// 5. Opt-out & `ways_off` preservation:
// - Host without all three relay-control methods (including partial capability) makes zero control calls even with `hotRelays`.
// - Host with all three methods (`relayControls: true`) makes zero control calls when `hotRelays` is omitted or `0`.
// - Workspace turning off a relay (`off = [r0]`) continues using `pinned`/`fenced` endpoints (`#mainOn === false`) while
//   stations with `off = []` narrow on the main endpoint.
sim("hot_relays_opt_out_and_workspace_off_preserve_existing_behavior", async (s) => {
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const all = [r0, r1, r2];
  const st1 = await s.stationOn(r0, [r1, r2]);
  const st2 = await s.stationOn(r0, [r1, r2]);

  // (a) Host missing relay-control methods (and partial host with only `setDisabledRelays`): untouched even with `hotRelays`.
  let partialCalls = 0;
  const nativeBase = s.net.iroh();
  s.iroh = {
    bind: (o) =>
      Effect.map(nativeBase.bind(o), (ep) => {
        ep.setDisabledRelays = () => {
          partialCalls++;
          return Effect.void;
        };
        return ep;
      }),
  };
  const meshPartial = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, all));
  const partialLink = await s.run(meshPartial.link(`w/${st1.id()}`, grants("ok", { n: 0 }), undefined, [r0]));
  assert.notEqual(partialLink.pinned, null, "partial host without insertRelay/removeRelay uses pinned/fenced for off");
  const partialMain = await s.run(meshPartial.link(`w/${st2.id()}`, grants("ok", { n: 0 })));
  assert.equal(partialMain.pinned, null);
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.equal(partialCalls, 0, "partial capability must never invoke setDisabledRelays");
  assert.equal(meshPartial.endpoint().relayStatus().length, 3);
  await s.run(meshPartial.close());

  // (b) Full `relayControls: true` host with `hotRelays` omitted: zero control calls and all 3 paths kept past settle.
  let unsetCalls = 0;
  const webBase = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (o) =>
      Effect.map(webBase.bind(o), (ep) => {
        const sd = ep.setDisabledRelays!.bind(ep);
        const ir = ep.insertRelay!.bind(ep);
        const rr = ep.removeRelay!.bind(ep);
        ep.setDisabledRelays = (p, rs) => {
          unsetCalls++;
          return sd(p, rs);
        };
        ep.insertRelay = (u) => {
          unsetCalls++;
          return ir(u);
        };
        ep.removeRelay = (u) => {
          unsetCalls++;
          return rr(u);
        };
        return ep;
      }),
  };
  const meshUnset = await s.run(Mesh.make(env(s), all));
  const unsetOff = await s.run(meshUnset.link(`w/${st1.id()}`, grants("ok", { n: 0 }), undefined, [r0]));
  assert.notEqual(unsetOff.pinned, null, "relayControls host with hotRelays unset uses pinned/fenced for off");
  const unsetMain = await s.run(meshUnset.link(`w/${st2.id()}`, grants("ok", { n: 0 })));
  assert.equal(unsetMain.pinned, null);
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.equal(unsetCalls, 0, "hotRelays unset must make zero relay-control calls");
  assert.equal(unsetMain.conn.paths().length, 3);
  assert.equal(meshUnset.endpoint().relayStatus().length, 3);
  await s.run(meshUnset.close());

  // (c) `relayControls: true` + `hotRelays: HOT_RELAYS`: workspace with `off = [r0]` uses `pinned`/`fenced` and never
  // uses `r0`, while `st2` (`off = []`) narrows on `main` to `{r0, r1}`.
  s.iroh = s.net.iroh({ relayControls: true });
  const meshOn = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, all));
  const offLink = await s.run(meshOn.link(`wsOff/${st1.id()}`, grants("ok", { n: 0 }), undefined, [r0]));
  const mainLink = await s.run(meshOn.link(`wsOn/${st2.id()}`, grants("ok", { n: 0 })));
  assert.notEqual(offLink.pinned, null, "workspace turning off a relay stays on pinned/fenced endpoints");
  assert.ok(!sameRelay(meshOn.current(`wsOff/${st1.id()}`)!.via(), r0));
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.ok(!sameRelay(meshOn.current(`wsOff/${st1.id()}`)!.via(), r0));
  assert.deepEqual(relaySetOf(mainLink.conn.paths().map((p) => p.relay)), [r0, r1].sort());
  assert.equal((await request(s, meshOn.current(`wsOff/${st1.id()}`)!, head("/admin/api/overview"))).status, 200);
  await s.run(meshOn.close());

  await s.settle(st1.close());
  await s.settle(st2.close());
});

// 6. Same station in two workspaces where one has `off = []` and the other turns off either a custom workspace relay X
// (staying on main) or an official relay `r0` (using pinned/fenced): the station never narrows, makes zero
// `setDisabledRelays` calls, and never oscillates across steer ticks; clearing the second workspace's `off` (and having
// all open links on main) waits a full `HOT_SETTLE_MS` (30 s) before narrowing; turning `off` back on relaxes immediately.
sim("hot_relays_same_station_multi_workspace_off_never_oscillates_and_settles_after_clear", async (s) => {
  const disabledCalls: [string, string[]][] = [];
  const webBase = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (o) =>
      Effect.map(webBase.bind(o), (ep) => {
        if (ep.setDisabledRelays) {
          const orig = ep.setDisabledRelays.bind(ep);
          ep.setDisabledRelays = (peer, relays) => {
            disabledCalls.push([peer, [...relays]]);
            return orig(peer, relays);
          };
        }
        return ep;
      }),
  };

  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 14 }, station: { ms: 14 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 18 }, station: { ms: 18 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 22 }, station: { ms: 22 } });
  const r4 = s.relay("https://r4.relay.test/", { device: { ms: 26 }, station: { ms: 26 } });
  const r5 = s.relay("https://r5.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const customX = s.relay("https://custom-x.workspace.test/", { device: { ms: 6 }, station: { ms: 6 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  // Part A: Same station `stCustom`, `wsA` has `off = []` and `wsB` turns off custom relay `customX` (both on `main`).
  const stCustom = await s.stationOn(r0, [r1, r2, r3, r4, r5, customX]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: false, hotRelays: HOT_RELAYS }, allRelays));
  const addrCustomA = `wsA/${stCustom.id()}`;
  const addrCustomB = `wsB/${stCustom.id()}`;
  const linkCustomA = await s.run(mesh.link(addrCustomA, grants("ok", { n: 0 }), [customX], []));
  const linkCustomB = await s.run(mesh.link(addrCustomB, grants("ok", { n: 0 }), [customX], [customX]));
  assert.equal(linkCustomA.pinned, null);
  assert.equal(linkCustomB.pinned, null);

  for (let step = 0; step < 6; step++) {
    await s.time.pass(15_000);
    assert.equal(mesh.endpoint().relayStatus().length, 6, "official relays stay untouched while sibling workspace has custom off");
    assert.ok(linkCustomA.conn.paths().length >= 6, "wsA keeps full relay paths without narrowing");
    assert.equal(
      disabledCalls.filter(([peer]) => peer === stCustom.id()).length,
      0,
      "must make zero setDisabledRelays calls while any workspace on the station has non-empty off",
    );
  }

  // Clear `wsB`'s `off`: must NOT narrow before 30 s, then narrows once 30 s (`HOT_SETTLE_MS`) elapses.
  mesh.setWays(addrCustomB, [customX], []);
  await s.time.pass(20_000);
  assert.equal(
    disabledCalls.filter(([peer]) => peer === stCustom.id()).length,
    0,
    "must wait full HOT_SETTLE_MS (30 s) after clearing off before narrowing",
  );
  await s.time.pass(15_000);
  assert.deepEqual(relaySetOf(linkCustomA.conn.paths().map((p) => p.relay)), [customX, r0].sort());
  assert.deepEqual(relaySetOf(linkCustomB.conn.paths().map((p) => p.relay)), [customX, r0].sort());

  // Re-disable `customX` in `wsB`: relaxes immediately (without waiting for a steer tick) and stays un-narrowed without oscillation.
  disabledCalls.length = 0;
  mesh.setWays(addrCustomB, [customX], [customX]);
  await s.time.pass(200);
  assert.deepEqual(
    disabledCalls.filter(([peer]) => peer === stCustom.id()),
    [[stCustom.id(), []]],
    "turning custom relay off again must immediately clear setDisabledRelays once",
  );
  assert.equal(mesh.endpoint().relayStatus().length, 6);
  disabledCalls.length = 0;
  await s.time.pass(2 * HOT_SETTLE_MS + 2 * TICK_MS);
  assert.equal(disabledCalls.filter(([peer]) => peer === stCustom.id()).length, 0, "no oscillation after re-disabling");
  mesh.dropLink(addrCustomA);
  mesh.dropLink(addrCustomB);

  // Part B: Same station `stOfficial`, `wsA` has `off = []` (on `main`) and `wsB` turns off official relay `r0` (on `pinned`/`fenced`).
  const stOfficial = await s.stationOn(r0, [r1, r2, r3, r4, r5]);
  const addrOffA = `wsA/${stOfficial.id()}`;
  const addrOffB = `wsB/${stOfficial.id()}`;
  disabledCalls.length = 0;
  const linkOffA = await s.run(mesh.link(addrOffA, grants("ok", { n: 0 }), undefined, []));
  const linkOffB = await s.run(mesh.link(addrOffB, grants("ok", { n: 0 }), undefined, [r0]));
  assert.equal(linkOffA.pinned, null);
  assert.notEqual(linkOffB.pinned, null);

  for (let step = 0; step < 6; step++) {
    await s.time.pass(15_000);
    assert.equal(linkOffA.conn.paths().length, 6, "main workspace must never narrow while sibling workspace is on pinned/fenced");
    assert.equal(mesh.endpoint().relayStatus().length, 6);
    assert.equal(
      disabledCalls.filter(([peer]) => peer === stOfficial.id()).length,
      0,
      "must make zero setDisabledRelays calls and never oscillate between main and pinned ticks",
    );
  }

  // Clearing `off` while `wsB` still holds a `pinned` link keeps the station un-narrowed (`pinned !== null`); once all
  // open links are on `main` with `off = []`, it waits a full 30 s before narrowing, then relaxes immediately if `r0` is turned off again.
  mesh.setWays(addrOffB, undefined, []);
  await s.time.pass(HOT_SETTLE_MS + TICK_MS);
  assert.notEqual(mesh.current(addrOffB)?.pinned ?? null, null);
  assert.equal(disabledCalls.filter(([peer]) => peer === stOfficial.id()).length, 0, "still un-narrowed while a pinned link remains open");

  mesh.dropLink(addrOffB);
  const linkOffBMain = await s.run(mesh.link(addrOffB, grants("ok", { n: 0 }), undefined, []));
  assert.equal(linkOffBMain.pinned, null);
  await s.time.pass(20_000);
  assert.equal(disabledCalls.filter(([peer]) => peer === stOfficial.id()).length, 0, "still settling at 20 s");
  await s.time.pass(15_000);
  assert.deepEqual(relaySetOf(linkOffA.conn.paths().map((p) => p.relay)), [r0, r1].sort());
  assert.deepEqual(relaySetOf(linkOffBMain.conn.paths().map((p) => p.relay)), [r0, r1].sort());

  disabledCalls.length = 0;
  mesh.setWays(addrOffB, undefined, [r0]);
  await s.time.pass(200);
  assert.deepEqual(
    disabledCalls.filter(([peer]) => peer === stOfficial.id()),
    [[stOfficial.id(), []]],
    "turning official relay off in sibling workspace immediately relaxes the station once",
  );
  assert.equal(mesh.endpoint().relayStatus().length, 6);
  disabledCalls.length = 0;
  await s.time.pass(2 * HOT_SETTLE_MS + 2 * TICK_MS);
  assert.equal(disabledCalls.filter(([peer]) => peer === stOfficial.id()).length, 0, "no oscillation while sibling workspace is pinned");

  await s.run(mesh.close());
  await s.settle(stCustom.close());
  await s.settle(stOfficial.close());
});

// 7. Regression (`review_mixed_main_and_pinned_does_not_cycle_hot_policy`): healthy mixed `main` + `pinned` workspaces
// on the same station over 120 s must never narrow or cycle; also covers `pinned` workspace leaving (waits 30 s then
// narrows) and entering while narrowed (relaxes immediately and stays un-narrowed over 120 s).
sim("review_mixed_main_and_pinned_does_not_cycle_hot_policy", async (s) => {
  const changes: { at: number; disabled: string[] }[] = [];
  const base = s.net.iroh({ relayControls: true });
  let mesh: Mesh;
  s.iroh = {
    bind: (options) =>
      Effect.map(base.bind(options), (ep) => {
        if (ep.setDisabledRelays) {
          const set = ep.setDisabledRelays.bind(ep);
          ep.setDisabledRelays = (id, disabled) => {
            changes.push({ at: mesh?.now() ?? 0, disabled: [...disabled] });
            return set(id, disabled);
          };
        }
        return ep;
      }),
  };
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const st = await s.stationOn(r0, [r1, r2]);
  mesh = await s.run(Mesh.make({ ...env(s), hotRelays: HOT_RELAYS }, [r0, r1, r2]));
  const mainAddr = `main/${st.id()}`;
  const pinnedAddr = `pinned/${st.id()}`;
  const main = await s.run(mesh.link(mainAddr, grants("ok", { n: 0 })));
  const pinned = await s.run(mesh.link(pinnedAddr, grants("ok", { n: 0 }), undefined, [r0]));
  assert.equal(main.pinned, null);
  assert.notEqual(pinned.pinned, null);

  // 120 s (> 3 settle windows): zero narrowing and zero cycling while mixed.
  await s.time.pass(120_000);
  assert.equal(main.closed(), null);
  assert.equal(pinned.closed(), null);
  assert.equal(
    changes.length,
    0,
    "healthy mixed main/pinned workspaces must never narrow or cycle hot policy",
  );

  // Pinned workspace leaves: waits full 30 s (`HOT_SETTLE_MS`), then narrows once to disable `r2`.
  mesh.dropLink(pinnedAddr);
  await s.time.pass(20_000);
  assert.equal(changes.length, 0, "must wait full 30 s after pinned workspace leaves before narrowing");
  await s.time.pass(15_000);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0]!.disabled, [r2]);

  // Pinned workspace enters again while `st` is narrowed: relaxes immediately and never cycles over another 120 s.
  const pinnedAgain = await s.run(mesh.link(pinnedAddr, grants("ok", { n: 0 }), undefined, [r0]));
  assert.notEqual(pinnedAgain.pinned, null);
  await s.time.pass(200);
  assert.equal(changes.length, 2, "pinned workspace entering must immediately clear disabled relays once");
  assert.deepEqual(changes[1]!.disabled, []);
  await s.time.pass(120_000);
  assert.equal(main.closed(), null);
  assert.equal(pinnedAgain.closed(), null);
  assert.equal(changes.length, 2, "must remain stable with zero further policy changes over 120 s");

  await s.run(mesh.close());
  await s.settle(st.close());
});

// 8. Regression (`review_hot_healthy_fast_backup_is_not_disabled`): a healthy faster backup relay path that has not yet
// been adopted by the transport selector (during Gate observation, cooldown, or ACK sample hold) must never be treated
// as dead or disabled when narrowing; the slower third relay is disabled instead.
sim("review_hot_healthy_fast_backup_is_not_disabled", async (s) => {
  const disabledCalls: string[][] = [];
  const base = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (options) =>
      Effect.map(base.bind(options), (ep) => {
        const set = ep.setDisabledRelays!.bind(ep);
        ep.setDisabledRelays = (id, urls) => {
          disabledCalls.push([...urls]);
          return set(id, urls);
        };
        return ep;
      }),
  };
  const r0 = s.relay("https://review-selected.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://review-healthy-fast.test/", { device: { ms: 11 }, station: { ms: 11 } });
  const r2 = s.relay("https://review-slow.test/", { device: { ms: 12 }, station: { ms: 12 } });
  const st = await s.stationOn(r0, [r1, r2]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: false, hotRelays: 2 }, [r0, r1, r2]));
  const link = await s.run(mesh.link(`w/${st.id()}`, grants("ok", { n: 0 })));
  const original = link.conn.paths.bind(link.conn);
  const at = s.time.now();
  // Inject snapshots possible during #7893 Gate observation/cooldown: live faster backup, still unselected.
  // Transport remains healthy; counter progress and RTT changes deliberately contradict "frozen".
  link.conn.paths = () =>
    original().map((p) => ({
      ...p,
      rttMs: sameRelay(p.relay, r0) ? 50 : sameRelay(p.relay, r1) ? 5 + ((s.time.now() - at) % 1000) / 1000 : 60,
      txPackets: p.txPackets + Math.floor((s.time.now() - at) / 1000),
      lostPackets: 0,
    }));
  await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
  assert.ok(
    !disabledCalls.some((urls) => urls.some((u) => sameRelay(u, r1))),
    "healthy faster backup must not be classified dead merely because not yet selected",
  );
  assert.ok(
    disabledCalls.some((urls) => urls.length === 1 && sameRelay(urls[0]!, r2)),
    "the slowest relay review-slow must be disabled instead",
  );
  await close(s, st, mesh);
});

// ── over the addon: what only it can show, never timed ──

function test(name: string, options: TestOptions | Body, body?: Body) {
  if (typeof options === "function") tests.push([name, {}, options]);
  else tests.push([name, options, body!]);
}

test("over_the_addon_opens_requests_and_streams_the_reply", { skip: noAddon }, async () => {
  const station = await Station.start();
  const host = new FakeHost();
  const runner = new Runner();
  const mesh = await runner.run(Mesh.make({ host, runner, tracer: new Tracer(host, runner, 1, TRACES), iroh: nodeIroh()!, wakes: new Wakes(), ...STATION_MESH }, []));
  mesh.addAddr(station.addr());
  const link = await runner.run(mesh.link(station.id(), grants("ok", { n: 0 })));
  const reply = await runner.run(link.request(head("/admin/api/sessions"), new TextEncoder().encode('{"a":1}')));
  assert.equal(reply.status, 200);
  const all = text(await runner.run(readAll(reply.body)));
  assert.equal(all.split("|")[1], '{"a":1}');
  assert.ok(all.endsWith("|one|two|three"), all);
  await station.close();
  await runner.run(mesh.close());
  runner.shutdown();
});

/// A device gone half way through its handshake (its app updating, a phone out of signal) holds up no other: the
/// station takes the next device while the first is still unanswered. Taken one at a time, every connection behind it
/// waited until it timed out, half a minute (2026-10-08). The first goes through a hole that lets its packets on and
/// drops the station's answers.
test("over_the_addon_a_handshake_left_hanging_holds_up_no_other", { skip: noAddon }, async () => {
  const station = await Station.start();
  const [host, port] = station.addr().ips[0].split(":");
  const hole = createSocket("udp4");
  await new Promise<void>((r) => hole.bind(0, "127.0.0.1", r));
  let answered = false;
  hole.on("message", (msg, from) => {
    if (from.port === Number(port)) answered = true;
    else hole.send(msg, Number(port), host);
  });
  const gone = await addon.bind({ secretKey: Buffer.alloc(32, 41), alpns: [], relayUrls: [], discovery: false });
  let goneSettled = false;
  const dialled = gone.connect({ id: station.id(), ips: [`127.0.0.1:${hole.address().port}`] }, Buffer.from(ALPN)).then(
    () => (goneSettled = true),
    () => (goneSettled = true),
  );
  // The station is on its handshake: it answered, into the hole.
  while (!answered) await new Promise((r) => setTimeout(r, 10));
  const next = await addon.bind({ secretKey: Buffer.alloc(32, 42), alpns: [], relayUrls: [], discovery: false });
  const conn = await next.connect(station.addr(), Buffer.from(ALPN));
  assert.equal(conn.remoteId(), station.id());
  assert.equal(goneSettled, false, "the first handshake is still left hanging");
  await gone.close();
  await dialled;
  await next.close();
  await station.close();
  hole.close();
});

test("over_the_addon_relay_probes_disable_ip_without_disabling_live_hole_punching", { skip: noAddon }, async () => {
  // No relay needed to see it: a relay-only endpoint has no sockets of its own, another has.
  const probe = await addon.bind({ secretKey: Buffer.alloc(32, 31), alpns: [], relayUrls: ["http://127.0.0.1:9/"], discovery: false, relayOnly: true });
  assert.deepEqual(probe.sockets(), []);
  const live = await addon.bind({ secretKey: Buffer.alloc(32, 32), alpns: [], relayUrls: ["http://127.0.0.1:9/"], discovery: false });
  assert.ok(live.sockets().length > 0);
  await probe.close();
  await live.close();
});

/// On a missed ping, a new link opening first gives the suspect link up to RACE_GRACE_MS to finish its control-stream
/// round trip: if the old link answers in time, it stays in place immediately, the new connection is closed, and an
/// open event stream is never reopened.
sim("a_missed_ping_race_keeps_the_old_link_and_event_stream_when_control_answers_within_grace", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  assert.equal((await request(s, old, head("/admin/api/overview"))).status, 200);
  await s.time.pass(2 * TICK_MS);

  // Hold an open event stream on the original connection throughout the race.
  const eventStream = await station.conns[0].openBi();
  let streamClosed = false;
  void eventStream.read().then(
    (chunk: Uint8Array | null) => {
      if (chunk === null) streamClosed = true;
    },
    () => {
      streamClosed = true;
    },
  );

  // Align right after a completed ping so the next ping goes in ~150 ms, then hold `old`'s way silent until
  // PING_TIMEOUT_MS + 350 ms after that ping: the ping misses at +3 s, the new connection opens immediately on the
  // healthy relay, and `old`'s queued control round trip completes ~350 ms into RACE_GRACE_MS (< 1_000 ms).
  const grantsBefore = station.grants.length;
  await s.until(() => station.grants.length > grantsBefore);
  await s.time.pass(TICK_MS - 150);
  const beforeConns = station.conns.length;
  const oldServerConn = station.conns[0];
  const recoverAt = s.time.now() + 150 + PING_TIMEOUT_MS + 350;
  oldServerConn.way.silentUntil = oldServerConn.peer.way.silentUntil = recoverAt;
  // Wait until the missed ping starts the race and opens the new connection on the station.
  await s.until(() => station.conns.length > beforeConns);
  const openedAt = s.time.now();
  assert.equal(mesh.current(id), old, "still holding old during grace");
  // ~350 ms into RACE_GRACE_MS, `old`'s control stream answers its round trip and closes the candidate immediately
  // without waiting out the remaining grace budget.
  await s.until(() => station.conns.slice(beforeConns).every((c: J) => c.isClosed()), RACE_GRACE_MS - 150);
  assert.ok(s.time.now() - openedAt < RACE_GRACE_MS - 150, `settled in ${s.time.now() - openedAt} ms`);
  assert.equal(mesh.current(id), old);
  assert.equal(old.closed(), null);
  assert.equal(streamClosed, false, "event stream on old connection stayed open");
  eventStream.reset(0);
  await close(s, station, mesh);
});

/// Transport rxBytes (such as backup-path PATH_RESPONSE or keepalives) and pre-existing or downstream `came` bytes do
/// not prove the old link's control stream works: if control does not answer within RACE_GRACE_MS, the mesh switches
/// to the new link at the grace deadline, and switches immediately if the old link is already closed.
sim("a_missed_ping_race_ignores_rx_bytes_and_switches_at_grace_or_immediately_on_close", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  // Populate `old.came` before the race so pre-existing body bytes are non-zero.
  const preReply = await request(s, old, head("/admin/api/overview"));
  assert.equal(preReply.status, 200);
  while ((await s.run(preReply.body.take)) !== null) {}
  assert.ok(old.came > 0);
  await s.time.pass(2 * TICK_MS);

  const beforeConns = station.conns.length;
  station.deadBelow = beforeConns;
  const replaced = s.runner.run(mesh.replaced(id, old));
  await s.until(() => station.conns.length > beforeConns);
  const candidateAt = s.time.now();
  // Simulate +30 KB of backup-path transport packets and downstream body bytes arriving on `old` during the grace
  // window while its control stream stays silent.
  const beforeRx = old.conn.stats().rxBytes;
  station.conns[0].peer.counts.rxBytes += 30_211;
  assert.equal(old.conn.stats().rxBytes, beforeRx + 30_211);
  old.came += 4_096;
  await s.time.pass(RACE_GRACE_MS - 200);
  assert.equal(mesh.current(id), old, "still within RACE_GRACE_MS");
  await s.settle(replaced);
  const waited = s.time.now() - candidateAt;
  assert.ok(waited >= RACE_GRACE_MS && waited < RACE_GRACE_MS + 250, `switched after ${waited} ms`);
  const next = mesh.current(id)!;
  assert.notEqual(next, old);

  // Now verify an explicit close on the suspect link during grace switches immediately without waiting out RACE_GRACE_MS.
  await s.time.pass(2 * TICK_MS);
  const nextBefore = station.conns.length;
  station.deadBelow = nextBefore;
  const replacedAgain = s.runner.run(mesh.replaced(id, next));
  await s.until(() => station.conns.length > nextBefore);
  const closeStart = s.time.now();
  await s.time.pass(150);
  station.conns[nextBefore - 1].close(0, "gone");
  await s.settle(replacedAgain);
  assert.ok(s.time.now() - closeStart < RACE_GRACE_MS - 400, `closed link switched in ${s.time.now() - closeStart} ms`);
  await close(s, station, mesh);
});

/// Closing the candidate connection or dropping the link during RACE_GRACE_MS cleans up immediately without installing
/// a closed link or leaking connections.
sim("a_missed_ping_race_cleans_up_when_the_new_link_closes_or_the_place_is_dropped_during_grace", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const { station, mesh, id } = await onRelays(s, [a, b]);
  const old = await s.run(mesh.link(id, grants("ok", { n: 0 })));
  assert.equal((await request(s, old, head("/admin/api/overview"))).status, 200);
  await s.time.pass(2 * TICK_MS);

  // Part 1: the new candidate connection closes during RACE_GRACE_MS, then `old` recovers before PROBE_MS ends.
  const grantsBefore = station.grants.length;
  await s.until(() => station.grants.length > grantsBefore);
  await s.time.pass(TICK_MS - 150);
  const beforeConns = station.conns.length;
  const oldServerConn = station.conns[0];
  oldServerConn.way.silentUntil = oldServerConn.peer.way.silentUntil = s.time.now() + 150 + PING_TIMEOUT_MS + 400;
  await s.until(() => station.conns.length > beforeConns);
  await s.time.pass(150);
  station.conns.at(-1)!.close(0, "reset");
  await s.time.pass(RACE_GRACE_MS);
  assert.equal(mesh.current(id), old, "never switched to the closed candidate");
  assert.equal(old.closed(), null);

  // Part 2: `dropLink` during RACE_GRACE_MS immediately closes both `old` and the held candidate connection.
  await s.time.pass(2 * TICK_MS);
  const beforeDrop = station.conns.length;
  station.deadBelow = beforeDrop;
  await s.until(() => station.conns.length > beforeDrop);
  await s.time.pass(150);
  const droppedAt = s.time.now();
  mesh.dropLink(id);
  await s.until(() => station.conns.every((c: J) => c.isClosed()), 250);
  assert.ok(s.time.now() - droppedAt < 250, `cleaned up in ${s.time.now() - droppedAt} ms`);
  assert.equal(mesh.current(id), null);
  await close(s, station, mesh);
});

/// Back from a short while away (`Wake.checksConnections`), the app's keepalives frozen meanwhile: a link that no longer
/// answers is replaced now, not at its next ping, and one that answers is kept with nothing dialled.
for (const [net, ms, within] of [["good", 40, 1_000], ["weak", 200, 2_000]] as const) for (const phase of [0, 1_000, 2_500, 4_000]) {
  const shortlyAway = async (s: Sim, dead: boolean) => {
    const a = s.relay("https://a.relay.test/", { device: { ms: ms / 2 }, station: { ms: ms / 2 } });
    const b = s.relay("https://b.relay.test/", { device: { ms: ms / 2 + 10 }, station: { ms: ms / 2 + 10 } });
    const { station, mesh, id } = await onRelays(s, [a, b]);
    const wire = wireOf(s, mesh);
    const addr = StationAddr.parse(`w/${id}`);
    const get: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
    const ask = () => s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, get, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
    assert.equal(await s.settle(ask(), 60_000), 200);
    await s.time.pass(2 * TICK_MS + phase);
    const dialled = station.conns.length;
    if (dead) station.deadBelow = dialled;
    const woken = s.time.now();
    s.wakes.wake(new Wake(woken, 10_000, false, false));
    assert.equal(await s.settle(ask(), 60_000), 200);
    const took = s.time.now() - woken;
    const more = station.conns.length - dialled;
    await close(s, station, mesh);
    return { took, more };
  };
  sim(`a_link_gone_while_the_app_was_away_a_short_while_is_replaced_as_it_comes_back_on_a_${net}_network_${phase}ms_into_its_pings`, async (s) => {
    const { took, more } = await shortlyAway(s, true);
    assert.ok(took < within, `answered ${took} ms after the wake`);
    assert.equal(more, 1);
  });
  sim(`a_link_that_still_answers_as_the_app_comes_back_is_kept_on_a_${net}_network_${phase}ms_into_its_pings`, async (s) => {
    const { took, more } = await shortlyAway(s, false);
    assert.ok(took < within, `answered ${took} ms after the wake`);
    assert.equal(more, 0);
  });
}

sim("concurrent_rebind_deduplicates_slow_binds_handles_caller_interruption_and_leaks_no_endpoint", async (s) => {
  const a = s.relay("https://a.relay.test/");
  const b = s.relay("https://b.relay.test/");
  const st1 = await s.stationOn(a, [b]);
  const st2 = await s.stationOn(a, [b]);
  const st3 = await s.stationOn(a, [b]);
  const baseIroh = s.iroh;
  let mainBinds = 0;
  let gate: Deferred.Deferred<void> | null = null;
  const boundEndpoints: { closed: boolean }[] = [];
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.gen(function* () {
        const isMain = o.relayOnly === false && o.lookup === true;
        if (isMain) {
          mainBinds++;
          if (gate !== null) {
            const g = gate;
            yield* Deferred.await(g);
          }
        }
        const ep = yield* baseIroh.bind(o);
        const rec = { closed: false };
        boundEndpoints.push(rec);
        return {
          ...ep,
          close: () =>
            Effect.andThen(
              ep.close(),
              Effect.sync(() => {
                rec.closed = true;
              }),
            ),
        };
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [a]));
  assert.equal(mainBinds, 1);

  // Trigger #stuck = true with an unanswered dial, and keep st2/st3 unanswered until after f3 starts.
  st1.unanswered(1);
  await s.run(mesh.link(st1.id(), grants("ok", { n: 0 }))).then(
    () => null,
    () => null,
  );
  st2.unanswered(1);

  // Gate subsequent main binds so they stay in flight past REBIND_MS.
  gate = Deferred.makeUnsafe<void>();
  const f1 = s.runner.fork(mesh.link(st1.id(), grants("ok", { n: 0 })));
  const f2 = s.runner.fork(mesh.link(st2.id(), grants("ok", { n: 0 })));
  await s.until(() => mainBinds === 2);

  // Advance past REBIND_MS while bind #2 is still in flight; a 3rd link() must NOT start bind #3.
  await s.time.pass(REBIND_MS + 500);
  const f3 = s.runner.fork(mesh.link(st3.id(), grants("ok", { n: 0 })));
  await s.time.pass(100);
  assert.equal(mainBinds, 2, "slow in-flight rebind must be single-flight across callers past REBIND_MS");

  // Interrupting the first caller must not cancel or leak the in-flight rebind.
  await s.run(Fiber.interrupt(f1));
  await s.time.pass(100);

  // Trigger retune([a, b]) mid-rebind: should queue one follow-up rebind, not start concurrently.
  mesh.retune([a, b], []);
  await s.time.pass(100);
  assert.equal(mainBinds, 2, "retune during in-flight rebind must wait for it instead of stacking");

  // Release the first gate while holding a second gate for the queued retune bind,
  // so f3 finishes its handshake on endpoint #2 before SimNet replaces the device-key slot with endpoint #3.
  const firstGate = gate;
  const secondGate = Deferred.makeUnsafe<void>();
  gate = secondGate;
  Deferred.doneUnsafe(firstGate, Effect.void);

  const l3 = await s.settle(s.runner.run(Fiber.join(f3)));
  assert.equal(l3.closed(), null);
  await s.run(Fiber.interrupt(f2));
  await s.until(() => mainBinds === 3);
  gate = null;
  Deferred.doneUnsafe(secondGate, Effect.void);
  await s.until(() => mesh.endpoint().relayStatus().length === 2);
  assert.equal(mainBinds, 3, "initial bind (1) + single-flight rebind (2) + one queued retune rebind (3)");

  await s.run(mesh.close());
  await s.until(() => boundEndpoints.every((e) => e.closed), RETIRE_MS + 5_000);
  assert.ok(boundEndpoints.every((e) => e.closed), "every bound endpoint must be closed with zero leaks");
  await st1.close();
  await st2.close();
  await st3.close();
});

sim("pinned_endpoint_bind_survives_first_caller_interruption_without_deadlock_or_leak", async (s) => {
  const a = s.relay("https://a.relay.test/");
  const b = s.relay("https://b.relay.test/");
  const station = await s.stationOn(a, [b]);
  const baseIroh = s.iroh;
  let pinnedBinds = 0;
  let pinnedGate: Deferred.Deferred<void> | null = Deferred.makeUnsafe<void>();
  const boundEndpoints: { relayOnly: boolean; closed: boolean }[] = [];
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.gen(function* () {
        if (o.relayOnly === true && o.relayUrls.length === 1 && o.relayUrls[0] === b) {
          pinnedBinds++;
          if (pinnedGate !== null) {
            const g = pinnedGate;
            yield* Deferred.await(g);
          }
        }
        const ep = yield* baseIroh.bind(o);
        const rec = { relayOnly: o.relayOnly, closed: false };
        boundEndpoints.push(rec);
        return {
          ...ep,
          close: () =>
            Effect.andThen(
              ep.close(),
              Effect.sync(() => {
                rec.closed = true;
              }),
            ),
        };
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [a, b]));
  const addr1 = `w1/${station.id()}`;
  const addr2 = `w2/${station.id()}`;

  // Open a link on the main endpoint first, then run remeasure(addr1) which dials #pinnedEndpoint(b)
  // directly on the caller's fiber via #explore -> #dialPinned.
  const link1 = await s.run(mesh.link(addr1, grants("ok", { n: 0 })), 20_000);
  assert.equal((await request(s, link1, head("/admin/api/overview"))).status, 200);
  const f1 = s.runner.fork(mesh.remeasure(addr1));
  await s.until(() => pinnedBinds === 1);

  // Interrupt the remeasure fiber while #pinnedEndpoint(b) is still awaiting bind().
  await s.run(Fiber.interrupt(f1));
  await s.time.pass(50);

  // Release the gate now that the first caller's fiber was interrupted.
  const g = pinnedGate;
  pinnedGate = null;
  Deferred.doneUnsafe(g, Effect.void);

  // A subsequent dial that needs relay b (a turned off) and mesh.close() must not deadlock on #pinned.get(b).
  const link2 = await s.run(mesh.link(addr2, grants("ok", { n: 0 }), undefined, [a]), 20_000);
  assert.equal((await request(s, link2, head("/admin/api/overview"))).status, 200);
  assert.equal(pinnedBinds, 1, "only one pinned bind should be issued for relay b");

  await s.run(mesh.close(), 20_000);
  await s.until(() => boundEndpoints.every((e) => e.closed), RETIRE_MS + 5_000);
  assert.ok(boundEndpoints.every((e) => e.closed), "every bound endpoint must be closed with zero leaks");
  await station.close();
});

sim("concurrent_onARelay_waiters_share_a_single_poll_loop_and_wake_together", async (s) => {
  // Part 1: 20 concurrent waiters on an endpoint whose relays never connect share one poll loop.
  let looks = 0;
  const offlineEp = { relayStatus: () => (looks++, [{ url: "relay", connected: false }]) };
  const from = s.time.now();
  await s.run(
    Effect.all(
      Array.from({ length: 20 }, () => onARelay(offlineEp, false)),
      { concurrency: "unbounded" },
    ),
    ONTO_MAX_MS + 1_000,
  );
  const elapsed = s.time.now() - from;
  assert.ok(elapsed >= ONTO_MAX_MS && elapsed <= ONTO_MAX_MS + 250, `gave up after ${elapsed} ms`);
  assert.ok(looks <= 130, `expected <= 130 relayStatus calls across 20 waiters, got ${looks}`);

  // Part 2: 20 concurrent waiters all wake promptly when the relay connects at +30ms.
  let wakeLooks = 0;
  const started = s.time.now();
  const on = started + 30;
  const wakingEp = { relayStatus: () => (wakeLooks++, [{ url: "relay", connected: s.time.now() >= on }]) };
  const wakeTimes: number[] = [];
  await s.run(
    Effect.all(
      Array.from({ length: 20 }, () =>
        Effect.andThen(
          onARelay(wakingEp, false),
          Effect.sync(() => {
            wakeTimes.push(s.time.now());
          }),
        ),
      ),
      { concurrency: "unbounded" },
    ),
  );
  assert.equal(wakeTimes.length, 20);
  for (const tWake of wakeTimes) {
    assert.ok(tWake >= on && tWake - on <= 40, `waiter woke at +${tWake - on} ms after relay connected`);
  }
  assert.ok(wakeLooks <= 10, `expected <= 10 relayStatus calls before connecting, got ${wakeLooks}`);
});

sim("steer_ticks_and_net_way_reads_deduplicate_sync_connection_ffi_calls", async (s) => {
  const a = s.relay("https://a.relay.test/");
  const b = s.relay("https://b.relay.test/");
  const c = s.relay("https://c.relay.test/");
  const station = await s.stationOn(a, [b, c]);
  const counts = { paths: 0, stats: 0, closeReason: 0 };
  const wrapConn = (conn: import("../src/iroh.ts").IrohConnection): import("../src/iroh.ts").IrohConnection => ({
    ...conn,
    paths: () => ((counts.paths += 1), conn.paths()),
    stats: () => ((counts.stats += 1), conn.stats()),
    closeReason: () => ((counts.closeReason += 1), conn.closeReason()),
  });
  const baseIroh = s.iroh;
  const countedIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => Effect.map(ep.connect(addr, alpn, additional, givenUp), wrapConn),
      })),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: countedIroh }, [a, b, c]));
  try {
    mesh.addAddr(station.addr());
    const addr = `ws/${station.id()}`;
    await s.run(mesh.link(addr, grants("ok", { n: 0 })), 20_000);
    // Dial backup ways so steering evaluates multiple ways on each tick.
    await s.run(mesh.remeasure(addr), 20_000);
    const ways = mesh.ways(addr).length;
    assert.ok(ways >= 2, `expected multi-way steering, got ${ways}`);

    // Measure one full steady-state `#steer` tick: at most 1 paths() + 2 closeReason() per way (before + inside snap).
    counts.paths = counts.stats = counts.closeReason = 0;
    await s.time.pass(TICK_MS);
    assert.ok(counts.paths <= ways + 1, `expected <= ${ways + 1} conn.paths() per tick for ${ways} ways, got ${counts.paths}`);
    assert.ok(counts.closeReason <= ways * 2 + 2, `expected <= ${ways * 2 + 2} conn.closeReason() per tick for ${ways} ways, got ${counts.closeReason}`);

    // `mesh.way(addr)` touches only the current link's `paths()` (0 stats, 0 closeReason).
    counts.paths = counts.stats = counts.closeReason = 0;
    const way = mesh.way(addr);
    assert.ok(way !== null);
    assert.deepEqual(counts, { paths: 1, stats: 0, closeReason: 0 });

    // `mesh.net(addr)` snapshots across `link.net()`, `measured()`, and `today()`: at most 1 call per link for each.
    counts.paths = counts.stats = counts.closeReason = 0;
    const net = mesh.net(addr);
    assert.ok(net !== null);
    assert.ok(counts.paths <= ways, `expected <= ${ways} conn.paths() in mesh.net(), got ${counts.paths}`);
    assert.ok(counts.stats <= 1, `expected <= 1 conn.stats() in mesh.net(), got ${counts.stats}`);
    assert.ok(counts.closeReason <= ways, `expected <= ${ways} conn.closeReason() in mesh.net(), got ${counts.closeReason}`);
  } finally {
    await s.run(mesh.close(), 20_000);
    await station.close();
  }
});

sim("hot_relays_native_takes_and_direct_path_narrows_per_peer_while_keeping_home_relays", async (s) => {
  s.iroh = s.net.iroh({ relayControls: true });
  s.net.direct = { ms: 2 };
  s.net.lan = { punchMs: 500 };
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 8 }, station: { ms: 8 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 12 }, station: { ms: 12 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const r4 = s.relay("https://r4.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const r5 = s.relay("https://r5.relay.test/", { device: { ms: 50 }, station: { ms: 50 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r0], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  station.endpoint.keep([r1, r2, r3, r4, r5]);
  const pairAlpn = new TextEncoder().encode("stillfail/pair/1");
  const mesh = await s.run(
    Mesh.make({ ...env(s), takes: [pairAlpn], incoming: () => {}, hotRelays: HOT_RELAYS }, allRelays),
  );
  try {
    const id = `w/${station.id()}`;
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
    await s.until(() => link.path() === "direct", 20_000);

    await s.time.pass(HOT_SETTLE_MS + TICK_MS);
    const paths = link.conn.paths();
    assert.ok(paths.some((p) => p.relay === null), "direct IP path must remain open after hot-relay narrowing");
    assert.deepEqual(
      relaySetOf(paths.filter((p) => p.relay !== null).map((p) => p.relay)),
      [r0, r1].sort(),
      "settled native station with direct path must still narrow relay paths to HOT_RELAYS",
    );
    assert.equal(
      mesh.endpoint().relayStatus().length,
      allRelays.length,
      "endpoint accepting incoming pairing connections must keep all official home relays connected",
    );

    // Must remain narrowed with zero oscillation across several ticks.
    await s.time.pass(4 * TICK_MS);
    const later = link.conn.paths();
    assert.ok(later.some((p) => p.relay === null));
    assert.deepEqual(
      relaySetOf(later.filter((p) => p.relay !== null).map((p) => p.relay)),
      [r0, r1].sort(),
    );
  } finally {
    await s.run(mesh.close(), 20_000);
    await s.settle(station.close());
  }
});

sim("hot_relays_unrelated_station_dial_does_not_block_settled_station_narrowing", async (s) => {
  s.iroh = s.net.iroh({ relayControls: true });
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 8 }, station: { ms: 8 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 12 }, station: { ms: 12 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const r4 = s.relay("https://r4.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const r5 = s.relay("https://r5.relay.test/", { device: { ms: 50 }, station: { ms: 50 } });
  const allRelays = [r0, r1, r2, r3, r4, r5];

  const online = await s.stationOn(r0, [r1, r2, r3, r4, r5]);
  const mesh = await s.run(Mesh.make({ ...env(s), lookup: false, hotRelays: HOT_RELAYS }, allRelays));
  try {
    const link = await s.run(mesh.link(`w/${online.id()}`, grants("ok", { n: 0 })));
    await s.time.pass(HOT_SETTLE_MS - TICK_MS);
    assert.equal(link.conn.paths().length, allRelays.length);

    // Start a slow dial to an unreachable station right before the settled station crosses HOT_SETTLE_MS.
    const missingId = "99".repeat(32);
    const dialFiber = s.runner.fork(Effect.ignore(mesh.link(`w/${missingId}`, grants("ok", { n: 0 }))));
    await s.time.pass(TICK_MS + 1_000);

    // Even while the unrelated station's dial is still in flight (< CONNECT_TIMEOUT_MS), the settled online station
    // narrows to 2 relays, while endpoint-level relay removal waits until all dials finish.
    assert.deepEqual(
      relaySetOf(link.conn.paths().map((p) => p.relay)),
      [r0, r1].sort(),
      "an unrelated station dialing must not block a settled station from narrowing",
    );
    assert.equal(
      mesh.endpoint().relayStatus().length,
      allRelays.length,
      "endpoint must keep all relays connected while an unrelated dial is in flight",
    );

    // Once the unreachable dial times out, endpoint-level unused relays are removed.
    await s.time.pass(CONNECT_TIMEOUT_MS + TICK_MS);
    await s.run(Effect.ignore(Fiber.join(dialFiber)));
    assert.deepEqual(
      relaySetOf(mesh.endpoint().relayStatus().map((r) => r.url)),
      [r0, r1].sort(),
    );
  } finally {
    await s.run(mesh.close(), 20_000);
    await s.settle(online.close());
  }
});

sim("pinned_rescue_redials_main_promotes_it_and_retires_pinned_relays", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 5 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 40 }, station: { ms: 20 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 60 }, station: { ms: 20 } });
  const { station, mesh, id } = await onRelays(s, [a, b, c]);
  try {
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
    assert.equal(link.pinned, null);
    // Force main loss so rescue fan-out moves requests onto a pinned relay while main is dead.
    s.net.leg(a, "device").loss = 0.95;
    await s.time.pass(12 * TICK_MS);
    const rescued = mesh.current(id);
    assert.ok(rescued !== null && rescued.usable());
    // Restore relay a: main must recover, promote back to main, and retire leftover pinned rescue ways.
    s.net.leg(a, "device").loss = 0;
    await s.until(
      () => mesh.current(id)?.pinned === null && mesh.ways(id).length === 1,
      MAIN_RECOVER_MS + MIN_STAY_MS + 6 * TICK_MS + RETIRE_MS + 10_000,
    );
    assert.equal(mesh.current(id)?.pinned, null);
    assert.equal(mesh.ways(id).length, 1);
    assert.equal((await request(s, mesh.current(id)!, head("/admin/api/overview"))).status, 200);
  } finally {
    await close(s, station, mesh);
  }
});

sim("onARelay_backs_off_beyond_250ms_when_relay_stays_offline", async (s) => {
  let looks = 0;
  const from = s.time.now();
  await s.run(onARelay({ relayStatus: () => (looks++, [{ url: "relay", connected: false }]) }, false), ONTO_MAX_MS + 1_000);
  assert.ok(s.time.now() - from >= ONTO_MAX_MS && s.time.now() - from <= ONTO_MAX_MS + 250);
  assert.ok(looks <= 35, `expected exponential backoff <= 35 relayStatus calls over 30s, got ${looks}`);
});

sim("unreachable_pinned_relay_is_cached_across_stations_and_cleared_on_network_wake", async (s) => {
  const good = s.relay("https://good.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const dead = s.relay("https://dead.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationOn(good, [dead]);
  const st2 = await s.stationOn(good, [dead]);
  s.net.down(dead, 60 * 60_000);
  const connects: { to: string; relays: string[] }[] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          connects.push({ to: addr.id, relays: [...(addr.relays ?? [])] });
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [good, dead]));
  try {
    const addr1 = `w/${st1.id()}`;
    const addr2 = `w/${st2.id()}`;
    // Dial st1 off main (`off = [DIRECT]`) so pinned endpoints try both `good` and `dead`.
    const l1 = await s.run(mesh.link(addr1, grants("ok", { n: 0 }), undefined, [DIRECT]), 60_000);
    assert.equal(l1.usable(), true);
    // Let the background pinned dial to `dead` time out and populate the cross-station negative cache.
    await s.time.pass(ONTO_MAX_MS + CONNECT_TIMEOUT_MS + 2_000);
    const deadTriesFor = (stationId: string) => connects.filter((c) => c.to === stationId && c.relays.some((r) => sameRelay(r, dead))).length;
    assert.ok(deadTriesFor(st1.id()) >= 1, "first station must try dead relay once");
    assert.equal(deadTriesFor(st2.id()), 0);

    // Dialing st2 now must skip the cached dead relay while still connecting via `good`.
    const l2 = await s.run(mesh.link(addr2, grants("ok", { n: 0 }), undefined, [DIRECT]), 60_000);
    assert.equal(l2.usable(), true);
    await s.time.pass(2_000);
    assert.equal(deadTriesFor(st2.id()), 0, "second station must skip recently dead pinned relay");

    // A network change clears the negative cache so subsequent exploration retries `dead`.
    s.wakes.wake(network(s.host));
    await s.time.pass(EXPLORE_MS + 2_000);
    assert.ok(deadTriesFor(st2.id()) >= 1, "network wake must clear dead-relay cache");
  } finally {
    await s.run(mesh.close(), 20_000);
    await st1.close();
    await st2.close();
  }
});

sim("idle_stations_narrow_to_one_hot_relay_and_throttle_pings_while_active_stays_full", async (s) => {
  const nativeBase = s.net.iroh({ relayControls: true });
  s.iroh = nativeBase;
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const r3 = s.relay("https://r3.relay.test/", { device: { ms: 40 }, station: { ms: 40 } });
  const allRelays = [r0, r1, r2, r3];

  const stActive = await s.stationOn(r0, [r1, r2, r3]);
  const stIdle = await s.stationOn(r0, [r1, r2, r3]);
  const addrActive = `w/${stActive.id()}`;
  const addrIdle = `w/${stIdle.id()}`;
  const idleSet = new Set<string>([addrIdle]);

  const mesh = await s.run(
    Mesh.make(
      {
        ...env(s),
        lookup: false,
        takes: [PAIR_ALPN],
        idleHotRelays: IDLE_HOT_RELAYS,
        idle: (addr) => idleSet.has(addr),
      },
      allRelays,
    ),
  );
  try {
    const linkActive = await s.run(mesh.link(addrActive, grants("ok", { n: 0 })));
    const linkIdle = await s.run(mesh.link(addrIdle, grants("ok", { n: 0 })));
    await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);

    // Active station keeps all 4 relay paths hot; idle station narrows to 1 hot relay; endpoint keeps all 4 relays for pairing.
    assert.equal(linkActive.conn.paths().length, 4, "active station must keep all relay paths");
    assert.equal(linkIdle.conn.paths().length, 1, "idle station must narrow to 1 hot relay");
    assert.equal(mesh.endpoint().relayStatus().length, 4, "endpoint with takes must keep official relays connected");

    // Over one IDLE_TICK_MS window, active pings every 5s while idle throttles to 30s.
    const activeBefore = linkActive.controlAnswers();
    const idleBefore = linkIdle.controlAnswers();
    await s.time.pass(IDLE_TICK_MS);
    const activeDelta = linkActive.controlAnswers() - activeBefore;
    const idleDelta = linkIdle.controlAnswers() - idleBefore;
    assert.ok(activeDelta >= 5, `expected active station to ping ~6 times in 30s, got ${activeDelta}`);
    assert.ok(idleDelta <= 2, `expected idle station to ping <= 2 times in 30s, got ${idleDelta}`);

    // Moving the idle station to active relaxes its relays immediately and wakes its steer timer without waiting 30s.
    idleSet.delete(addrIdle);
    mesh.refreshIdle(addrIdle);
    await s.time.pass(200);
    assert.equal(linkIdle.conn.paths().length, 4, "waking idle station must restore full relay paths immediately");

    const resumedBefore = linkIdle.controlAnswers();
    await s.time.pass(3 * TICK_MS);
    const resumedDelta = linkIdle.controlAnswers() - resumedBefore;
    assert.ok(resumedDelta >= 2, `expected resumed active station to ping every 5s, got ${resumedDelta} in 15s`);
  } finally {
    await s.run(mesh.close(), 20_000);
    await stActive.close();
    await stIdle.close();
  }
});

sim("dialAll_retries_live_paths_while_dead_relays_hang_and_keeps_slow_relays_alive", async (s) => {
  const good = s.relay("https://good.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const dead = s.relay("https://dead.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const slow = s.relay("https://slow.relay.test/", { device: { ms: 3500 }, station: { ms: 20 } });
  const st1 = await s.stationOn(good, [dead]);
  const st2 = await s.stationOn(good, [dead]);
  const stSlow = await s.stationOn(slow, []);
  st1.lan = ["192.168.1.106:51234"];
  s.net.down(dead, 60 * 60_000);
  const pinnedConnects: { to: string; relay: string }[] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          if (opts.relayOnly === true && opts.relayUrls.length === 1) {
            pinnedConnects.push({ to: addr.id, relay: opts.relayUrls[0]! });
          }
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };
  const id1 = `w/${st1.id()}`;
  const id2 = `w/${st2.id()}`;
  const idSlow = `w/${stSlow.id()}`;
  // First connect once so `station-addresses` persists st1's LAN IP.
  const seed = await s.run(Mesh.make({ ...env(s), iroh: baseIroh }, [good, dead]));
  await reach(s, seed, id1);
  await s.until(() => s.host.storage.has(STATION_MESH.addressesKey));
  await s.run(seed.close(), 20_000);

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [good, dead]));
  try {
    // Part A: dead relay hanging for 40s must not block parallel retry of live paths.
    st1.unanswered(1);
    const first = await s.run(Effect.result(mesh.link(id1, grants("ok", { n: 0 }))), 30_000);
    assert.equal(first._tag, "Failure");

    // Hold incoming for the initial main + pinned `good` dials; once they time out at ~10s, `#dialAll` retries live
    // paths in parallel while `dead` is still in `onARelay`, so the same `link()` call succeeds without waiting 40s.
    const beforeRescue = pinnedConnects.length;
    st1.unanswered(2);
    const started = s.time.now();
    const link = await s.run(mesh.link(id1, grants("ok", { n: 0 })), 60_000);
    const elapsed = s.time.now() - started;
    assert.equal(link.usable(), true);
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
    assert.ok(
      pinnedConnects.slice(beforeRescue).some((c) => c.to === st1.id() && sameRelay(c.relay, good)),
      "rescue fan-out must have dialed pinned `good` relay",
    );
    assert.ok(
      elapsed >= CONNECT_TIMEOUT_MS && elapsed < CONNECT_TIMEOUT_MS + 5_000,
      `rescue dial must recover via parallel retry around ~10s instead of waiting 40s for dead relay, took ${elapsed} ms`,
    );

    // Background dead-relay attempt still finishes and populates `#deadRelays` for other stations.
    await s.time.pass(ONTO_MAX_MS + CONNECT_TIMEOUT_MS + 2_000);
    const deadPinnedFor = (stationId: string) => pinnedConnects.filter((c) => c.to === stationId && sameRelay(c.relay, dead)).length;
    assert.ok(deadPinnedFor(st1.id()) >= 1, "background dead-relay attempt must have run for st1");
    const l2 = await s.run(mesh.link(id2, grants("ok", { n: 0 }), undefined, [DIRECT]), 60_000);
    assert.equal(l2.usable(), true);
    await s.time.pass(ONTO_MAX_MS + CONNECT_TIMEOUT_MS + 2_000);
    assert.equal(deadPinnedFor(st2.id()), 0, "st2 must skip dead relay cached by st1's background attempt");
  } finally {
    await s.run(mesh.close(), 20_000);
    await st1.close();
    await st2.close();
  }

  // Part B: a sole slow-but-reachable pinned relay (onto ~14s, handshake ~21s) must NOT be aborted/closed when fast `good` times out at 10s.
  const meshSlow = await s.run(Mesh.make({ ...env(s), iroh: baseIroh }, [good, slow]));
  try {
    const slowStarted = s.time.now();
    const slowLink = await s.run(meshSlow.link(idSlow, grants("ok", { n: 0 }), undefined, [DIRECT]), 60_000);
    const slowElapsed = s.time.now() - slowStarted;
    assert.equal(slowLink.usable(), true);
    assert.ok(sameRelay(slowLink.via(), slow), `expected slow relay, got ${slowLink.via()}`);
    assert.ok(slowElapsed > CONNECT_TIMEOUT_MS + 4_000 && slowElapsed < 30_000, `expected slow relay to win after fast timeout (~21s), took ${slowElapsed} ms`);
    assert.equal((await request(s, slowLink, head("/admin/api/overview"))).status, 200);
  } finally {
    await s.run(meshSlow.close(), 20_000);
    await stSlow.close();
  }
});

sim("frozen_opening_skips_stuck_and_unansweredAt_while_preserving_wsl_one_way_lan_across_sleep", async (s) => {
  const { station: wslSt, mesh: wslSeed, id: wslId, a, b } = await onTailnet(s, 1);
  s.net.oneWay = true;
  wslSt.tailnet = [];
  wslSt.lan = wslSt.addr().ips;
  await reach(s, wslSeed, wslId);
  await s.until(() => s.host.storage.has(STATION_MESH.addressesKey));
  await s.run(wslSeed.close(), 20_000);

  // Part A: WSL one-way LAN hint survives non-network background sleep (`away >= STREAM_AWAY_MS`, `network = false`).
  // Single relay (no Happy Eyeballs hedge candidates) so the first dial times out and records `#unansweredAt`.
  const wslMesh = await s.run(Mesh.make(env(s), [a]));
  try {
    // First dial learns `#unansweredAt` after CONNECT_TIMEOUT_MS.
    const first = await s.run(Effect.result(wslMesh.link(wslId, grants("ok", { n: 0 }))), 30_000);
    assert.equal(first._tag, "Failure");

    // Long background sleep on the same network must preserve `#unansweredAt` so reconnect rescues immediately.
    s.wakes.wake(new Wake(s.time.now(), 120_000, false, false));
    await s.time.pass(100);
    const rescueStarted = s.time.now();
    const wslLink = await s.run(wslMesh.link(wslId, grants("ok", { n: 0 })), 20_000);
    assert.ok(s.time.now() - rescueStarted < 3_000, `WSL rescue after same-network sleep took ${s.time.now() - rescueStarted} ms`);
    assert.equal((await request(s, wslLink, head("/admin/api/overview"))).status, 200);
  } finally {
    await s.run(wslMesh.close(), 20_000);
    await wslSt.close();
  }

  // Reset oneWay for normal LAN stations in Parts B & C.
  s.net.oneWay = false;
  const stA = await s.stationOn(a, [b]);
  const stB = await s.stationOn(a, [b]);
  stA.lan = ["192.168.1.106:51234"];
  const idA = `w/${stA.id()}`;
  const idB = `w/${stB.id()}`;
  const baseIroh = s.net.iroh({ relayControls: true });

  const seed = await s.run(Mesh.make({ ...env(s), iroh: baseIroh }, [a, b]));
  await reach(s, seed, idA);
  await s.until(() => s.host.storage.has(STATION_MESH.addressesKey));
  await s.run(seed.close(), 20_000);

  let pinnedBinds = 0;
  const countingIroh: Iroh = {
    bind: (opts) => {
      if (opts.relayOnly === true && (opts.relayUrls?.length ?? 0) === 1) pinnedBinds++;
      return baseIroh.bind(opts);
    },
  };

  // Part B: 20s OS freeze jump (timer fires BEFORE any wake) AND same-ms wake must not set `#stuck` or `#unansweredAt`.
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };
  try {
    pinnedBinds = 0;
    const mShortFreeze = await s.run(Mesh.make({ ...env(s), iroh: countingIroh }, [a, b]));
    try {
      stA.unanswered(1);
      const fiber = s.runner.fork(Effect.result(mShortFreeze.link(idA, grants("ok", { n: 0 }))));
      await s.time.pass(2_000);
      s.host.advance(20_000);
      const failed = await s.run(Fiber.join(fiber), 30_000);
      assert.equal(failed._tag, "Failure");

      const link = await s.run(mShortFreeze.link(idA, grants("ok", { n: 0 })), 20_000);
      assert.equal(link.usable(), true);
      assert.equal(pinnedBinds, 0, "20s OS freeze must not poison #unansweredAt");
      assert.ok(!lines.some((l) => /^conn rebind: .* -> bound$/.test(l)), `20s OS freeze must not trigger rebind: ${lines.join("\n")}`);
    } finally {
      await s.run(mShortFreeze.close(), 20_000);
    }

    // Same-millisecond wake during opening (`#wakeGen` advances even when wake.at === openingStarted).
    lines.length = 0;
    pinnedBinds = 0;
    const mSameMs = await s.run(Mesh.make({ ...env(s), iroh: countingIroh }, [a, b]));
    try {
      stA.unanswered(1);
      const fiber = s.runner.fork(Effect.result(mSameMs.link(idA, grants("ok", { n: 0 }))));
      s.wakes.wake(new Wake(s.time.now(), 10_000, false, false));
      const failed = await s.run(Fiber.join(fiber), 30_000);
      assert.equal(failed._tag, "Failure");

      const link = await s.run(mSameMs.link(idA, grants("ok", { n: 0 })), 20_000);
      assert.equal(link.usable(), true);
      assert.equal(pinnedBinds, 0, "same-ms wake must not poison #unansweredAt");
      assert.ok(!lines.some((l) => /^conn rebind: .* -> bound$/.test(l)), `same-ms wake must not trigger rebind: ${lines.join("\n")}`);
    } finally {
      await s.run(mSameMs.close(), 20_000);
    }

    // Part C: Build 110 deterministic replay — stB open while stA has an in-flight dial frozen 127s; on resume stA's
    // frozen dial times out, stA starts a fresh main dial, then stB drops (openLinks === 0) and redials. Because the
    // frozen dial did not set `#stuck` or `#unansweredAt`, no destructive rebind kills stA's live dial and stA answers
    // a real HTTP request right away.
    lines.length = 0;
    pinnedBinds = 0;
    const mReplay = await s.run(Mesh.make({ ...env(s), iroh: countingIroh }, [a, b]));
    try {
      const linkB = await s.run(mReplay.link(idB, grants("ok", { n: 0 })), 20_000);
      assert.equal(linkB.usable(), true);

      stA.unanswered(1);
      const frozenDial = s.runner.fork(Effect.result(mReplay.link(idA, grants("ok", { n: 0 }))));
      await s.time.pass(1_000);
      s.host.advance(127_000);
      const frozenRes = await s.run(Fiber.join(frozenDial), 30_000);
      assert.equal(frozenRes._tag, "Failure");

      // stA immediately starts its fresh dial while stB drops its stale link and triggers a concurrent redial.
      const freshA = s.runner.fork(mReplay.link(idA, grants("ok", { n: 0 })));
      linkB.close();
      const freshB = s.runner.fork(mReplay.link(idB, grants("ok", { n: 0 })));
      const [linkA, linkB2] = await s.run(Effect.all([Fiber.join(freshA), Fiber.join(freshB)]), 20_000);
      assert.equal(linkA.usable(), true);
      assert.equal(linkB2.usable(), true);
      assert.equal((await request(s, linkA, head("/admin/api/overview"))).status, 200);
      assert.equal((await request(s, linkB2, head("/admin/api/overview"))).status, 200);
      assert.equal(pinnedBinds, 0, "replay: frozen dial must not trigger pinned rescue fan-out");
      assert.ok(!lines.some((l) => /^conn rebind: .* -> bound$/.test(l)), `replay: frozen dial must not trigger destructive rebind: ${lines.join("\n")}`);
    } finally {
      await s.run(mReplay.close(), 20_000);
    }
  } finally {
    s.host.recorder = undefined;
    await stA.close();
    await stB.close();
  }
});

sim("sidebar_host_and_way_topics_do_not_keep_idle_station_active", async (s) => {
  const addr = "w/st-idle";
  const topics: { topic: string; station: string }[] = [
    { topic: "link", station: addr },
    { topic: "overview", station: addr },
    { topic: "host", station: addr },
    { topic: "way", station: addr },
  ];
  let onDemand = false;
  const inner = {
    meshNow: () => ({ isOnDemand: () => onDemand }),
    host: Object.assign(Object.create(s.host), { appKeys: false }),
    runner: s.runner,
    tracer: new Tracer(s.host, s.runner, 1, TRACES),
    wakes: s.wakes,
    data: { get: () => undefined },
    attention: { attend: { focusedStations: () => new Set<string>() } },
    store: {
      liveTopics: () => topics,
      inUse: () => true,
    },
  } as unknown as Inner;
  const e = meshEnv(inner, s.iroh);
  assert.equal(typeof e.idle, "function");
  assert.equal(e.idle!(addr), true, "passive sidebar topics (link/overview/host/way) must leave station idle");

  topics.push({ topic: "hostLive", station: addr });
  assert.equal(e.idle!(addr), false, "live host metrics view must keep station active");

  topics.pop();
  topics.push({ topic: "chat", station: addr });
  assert.equal(e.idle!(addr), false, "active chat view must keep station active");

  topics.pop();
  topics.push({ topic: "net", station: addr });
  assert.equal(e.idle!(addr), false, "network diagnostics panel must keep station active");

  onDemand = true;
  topics.push({ topic: "live", station: addr });
  assert.equal(e.idle!(addr), true, "Hub-only chat and live focus leave the Web mesh idle");
  assert.equal(e.idleHotRelays, IDLE_HOT_RELAYS);
  assert.equal(meshEnv(inner, s.iroh, () => true).idle!(addr), false, "iroh traffic keeps it active");
});

sim("dialAll_retry_respects_setWays_and_isolates_dead_relay_cache_across_retries_and_network_wakes", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const good = s.relay("https://good.relay.test/", { device: { ms: 15 }, station: { ms: 15 } });
  const backup = s.relay("https://backup.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const dead = s.relay("https://dead.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const stA = await s.stationOn(good, [dead]);
  const stB = await s.stationOn(good, []);
  const stC = await s.stationOn(good, [dead]);
  s.net.down(dead, 60 * 60_000);

  const fencedConnects: { to: string; at: number }[] = [];
  const pinnedConnects: { to: string; relay: string; at: number }[] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          if (opts.relayOnly === false && opts.lookup === false && opts.relayUrls.length > 0) {
            fencedConnects.push({ to: addr.id, at: s.time.now() });
          }
          if (opts.relayOnly === true && opts.relayUrls.length === 1) {
            pinnedConnects.push({ to: addr.id, relay: opts.relayUrls[0]!, at: s.time.now() });
          }
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };

  const idA = `w/${stA.id()}`;
  const idB = `w/${stB.id()}`;
  const idC = `w/${stC.id()}`;

  // Part A: turning off DIRECT via `setWays` mid-dial removes the old fence from `#pinnable`, so parallel retries must not redial it.
  const mA = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [a, good, dead]));
  try {
    stA.unanswered(20);
    const dialFiber = s.runner.fork(Effect.result(mA.link(idA, grants("ok", { n: 0 }), undefined, [a])));
    await s.time.pass(2_000);
    const turnedOffAt = s.time.now();
    mA.setWays(idA, [], [a, DIRECT]);
    const res = await s.run(Fiber.join(dialFiber), 60_000);
    assert.equal(res._tag, "Failure");
    const lateFenced = fencedConnects.filter((c) => c.to === stA.id() && c.at > turnedOffAt);
    assert.equal(lateFenced.length, 0, `parallel retry must not redial fence removed by setWays: ${JSON.stringify(lateFenced)}`);
  } finally {
    await s.run(mA.close(), 20_000);
  }

  // Part B: one unresponsive station (`stA`) triggering parallel retries on online `good` must not blacklist `good` for `stB`.
  const mB = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [good, backup, dead]));
  try {
    stA.unanswered(20);
    const failA = await s.run(Effect.result(mB.link(idA, grants("ok", { n: 0 }), undefined, [DIRECT])), 60_000);
    assert.equal(failA._tag, "Failure");

    // `stB` is only reachable via `good`, while `backup` is also online (so blacklisting `good` would cause `#filterDeadRelays` to skip it).
    const linkB = await s.run(mB.link(idB, grants("ok", { n: 0 }), undefined, [DIRECT]), 30_000);
    assert.equal(linkB.usable(), true);
    assert.ok(sameRelay(linkB.via(), good), `expected stB via good relay, got ${linkB.via()}`);
    assert.equal((await request(s, linkB, head("/admin/api/overview"))).status, 200);
  } finally {
    await s.run(mB.close(), 20_000);
  }

  // Part C: a stale pre-wake dead-relay dial finishing AFTER a network wake must not re-populate `#deadRelays`.
  const mC = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [good, dead]));
  try {
    // Dial stC off-main: `good` succeeds right away while `dead` keeps running in background for 40s (netGen = 0).
    const linkC = await s.run(mC.link(idC, grants("ok", { n: 0 }), undefined, [DIRECT]), 20_000);
    assert.equal(linkC.usable(), true);

    // At t=35s, a network wake bumps `#netGen` and clears `#deadRelays`; at t=40s, the stale netGen=0 `dead` dial times out.
    await s.time.pass(35_000);
    s.wakes.wake(network(s.host));
    await s.time.pass(8_000);

    // Dialing a fresh station now must still try `dead` (not skipped by stale pre-wake timeout).
    const afterWake = s.time.now();
    const linkB2 = await s.run(mC.link(idB, grants("ok", { n: 0 }), undefined, [DIRECT]), 20_000);
    assert.equal(linkB2.usable(), true);
    await s.time.pass(ONTO_MAX_MS + CONNECT_TIMEOUT_MS + 2_000);
    const deadForB = pinnedConnects.filter((c) => c.to === stB.id() && sameRelay(c.relay, dead) && c.at >= afterWake);
    assert.ok(deadForB.length >= 1, "stale pre-wake timeout must not re-blacklist dead relay after network wake");
  } finally {
    await s.run(mC.close(), 20_000);
  }

  // Part D: if an initially-online relay drops at t=9s (no network wake) before parallel retry starts at t=10s,
  // the bounded extra retry must never extend the round's failure deadline past the ~40s baseline and must release its dial.
  const mD = await s.run(Mesh.make({ ...env(s), iroh: baseIroh }, [a, dead]));
  try {
    stA.unanswered(20);
    const startedD = s.time.now();
    const fiberD = s.runner.fork(Effect.result(mD.link(idA, grants("ok", { n: 0 }), undefined, [DIRECT])));
    await s.time.pass(9_000);
    s.net.down(a, 60_000);
    const resD = await s.run(Fiber.join(fiberD), 60_000);
    const elapsedD = s.time.now() - startedD;
    assert.equal(resD._tag, "Failure");
    assert.ok(
      elapsedD <= ONTO_MAX_MS + CONNECT_TIMEOUT_MS + 1_000,
      `extra retry on dropped relay must not extend failure deadline past ~40s, took ${elapsedD} ms`,
    );
    await s.time.pass(200);
    assert.equal(s.net.dialing, 0, "cancelled extra retry must release its in-flight dial immediately");
  } finally {
    await s.run(mD.close(), 20_000);
    await stA.close();
    await stB.close();
    await stC.close();
  }
});

sim("race_winning_old_link_cancels_dialAll_siblings_and_prevents_duplicate_pinned_ways", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 120 }, station: { ms: 120 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 300 }, station: { ms: 300 } });
  const dead = s.relay("https://dead.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st = await s.stationOn(a, [b, c, dead]);
  s.net.down(dead, 60 * 60_000);
  const mesh = await s.run(Mesh.make({ ...env(s) }, [a, b, c, dead]));
  try {
    const id = `w/${st.id()}`;
    let slowNewDials = false;
    const baseCreds = grants("ok", { n: 0 });
    const creds: CredentialSource = (device, fresh) =>
      slowNewDials ? Effect.andThen(Effect.sleep(400), baseCreds(device, fresh)) : baseCreds(device, fresh);
    const old = await s.run(mesh.link(id, creds, undefined, [DIRECT]), 30_000);
    // Let initial siblings (`b`, `c`) adopt; verify unique pinned ways.
    await s.time.pass(2_000);
    const beforeWays = mesh.ways(id);
    assert.ok(beforeWays.length >= 2, `expected multi-way setup, got ${beforeWays.length}`);
    const beforeUnique = new Set(beforeWays.map((w) => w.link.pinned));
    assert.equal(beforeUnique.size, beforeWays.length, "initial ways must not have duplicate pinned relays");

    // Let initial dead-relay dial clear so we isolate `#race` dials cleanly.
    await s.time.pass(ONTO_MAX_MS + CONNECT_TIMEOUT_MS);
    assert.equal(s.net.dialing, 0);

    // Part A: `old` answers its probe before `#race`'s `#dialAll` finishes -> `old` wins and all `#race` siblings/dead dials cancel.
    slowNewDials = true;
    s.wakes.wake(network(s.host));
    await s.time.pass(3_000);

    assert.equal(mesh.current(id), old, "healthy old link answering its probe must stay current");
    const afterWays = mesh.ways(id);
    const afterUnique = new Set(afterWays.map((w) => w.link.pinned));
    assert.equal(
      afterUnique.size,
      afterWays.length,
      `#race losing to old must not stack duplicate pinned ways: ${afterWays.map((w) => w.link.pinned).join(", ")}`,
    );
    // Crucial: the 40s dead-relay dial started by `#race` must have been cancelled promptly, NOT left hanging.
    assert.equal(s.net.dialing, 0, "abandoned #race must cancel trailing dead-relay dials immediately");

    // Part B: when `fresh` wins `#race` (old closes right after wake starts `#race`), `#switch` replaces `old` with zero duplicate pinned ways.
    slowNewDials = false;
    s.wakes.wake(network(s.host));
    await s.time.pass(5);
    old.conn.close(0, "gone");
    await s.time.pass(3_000);
    const switched = mesh.current(id);
    assert.ok(switched !== null && switched !== old && switched.usable(), "fresh link must replace closed old link");
    const waysB = mesh.ways(id);
    const uniqueB = new Set(waysB.map((w) => w.link.pinned));
    assert.equal(
      uniqueB.size,
      waysB.length,
      `#race winning with fresh must not stack duplicate pinned ways: ${waysB.map((w) => w.link.pinned).join(", ")}`,
    );
  } finally {
    await s.run(mesh.close(), 20_000);
    await st.close();
  }
});

sim("overlapping_hedge_and_superseded_opening_never_stack_duplicate_pinned_ways", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://b.relay.test/", { device: { ms: 350 }, station: { ms: 350 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 700 }, station: { ms: 700 } });
  const dead = s.relay("https://dead.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st = await s.stationOn(a, [b, c, dead]);
  s.net.down(dead, 60 * 60_000);
  // Make Wave 1 slow at first so `#hedge` (Wave 2) races right alongside it.
  s.net.leg(a, "device").ms = 800;
  const mesh = await s.run(Mesh.make({ ...env(s) }, [a, b, c, dead]));
  try {
    const id = `w/${st.id()}`;
    const wave1 = s.runner.fork(mesh.link(id, grants("ok", { n: 0 }), undefined, [DIRECT]));
    await s.time.pass(150);
    // Restore fast latency on `a` and trigger network wake -> `#hedge` (Wave 2) races beside Wave 1 and wins.
    s.net.leg(a, "device").ms = 20;
    s.wakes.wake(network(s.host));
    const link = await s.run(Fiber.join(wave1), 20_000);
    assert.equal(link.usable(), true);

    // Let all surviving siblings finish; verify Wave 1's dials were cancelled and no duplicate pinned ways exist.
    await s.time.pass(3_000);
    const ways1 = mesh.ways(id);
    const unique1 = new Set(ways1.map((w) => w.link.pinned));
    assert.equal(
      unique1.size,
      ways1.length,
      `overlapping hedge must not produce duplicate pinned ways: ${ways1.map((w) => w.link.pinned).join(", ")}`,
    );

    // Now simulate Duo 16:55:12: drop/supersede the opening right while its slower siblings (`b`/`c`/`dead`) are in flight,
    // then immediately open a fresh Wave 3.
    mesh.dropLink(id);
    const wave3 = await s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, [DIRECT]), 20_000);
    assert.equal(wave3.usable(), true);
    // Wait past `b`/`c` latency; Wave 2's orphaned siblings must never stack onto Wave 3.
    await s.time.pass(3_000);
    const ways3 = mesh.ways(id);
    const unique3 = new Set(ways3.map((w) => w.link.pinned));
    assert.equal(
      unique3.size,
      ways3.length,
      `superseded opening siblings must not stack onto new opening: ${ways3.map((w) => w.link.pinned).join(", ")}`,
    );
    // Dropping Wave 3 must immediately cancel Wave 3's hanging `dead` dial too (not wait 40s).
    mesh.dropLink(id);
    await s.time.pass(200);
    assert.equal(s.net.dialing, 0, "dropLink must cancel in-flight dead-relay dials immediately");
  } finally {
    await s.run(mesh.close(), 20_000);
    await st.close();
  }
});

sim("explore_skips_in_flight_pinned_dials_and_adopt_dedups_healthy_twins", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const slow = s.relay("https://slow.relay.test/", { device: { ms: 300 }, station: { ms: 300 } });
  const c = s.relay("https://c.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st = await s.stationOn(a, [slow, c]);
  const pinnedConnects: { relay: string; at: number }[] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => {
        const pinnedRelay = opts.relayUrls.length === 1 ? opts.relayUrls[0]! : null;
        return {
          ...ep,
          connect: (addr, alpn, additional, givenUp) => {
            if (pinnedRelay !== null) pinnedConnects.push({ relay: pinnedRelay, at: s.time.now() });
            return ep.connect(addr, alpn, additional, givenUp);
          },
        };
      }),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh }, [a, slow]));
  try {
    const id = `w/${st.id()}`;
    // Connect off-main (`a` wins quickly while `slow` is still connecting for ~3s).
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, [DIRECT]), 20_000);
    assert.equal(link.usable(), true);
    const slowBefore = pinnedConnects.filter((x) => sameRelay(x.relay, slow)).length;
    assert.equal(slowBefore, 1, "initial #dialAll must start exactly 1 dial on slow relay");

    // While `slow` is still in flight, adding a new relay `c` via `setWays` triggers `#explore` immediately.
    // `#explore` must dial `c` but MUST NOT start a duplicate dial on `slow` while `slow` is already in flight.
    mesh.setWays(id, [c], [DIRECT]);
    await s.time.pass(500);
    const slowDuring = pinnedConnects.filter((x) => sameRelay(x.relay, slow)).length;
    assert.equal(slowDuring, 1, `#explore must skip already in-flight pinned dial on slow relay, got ${slowDuring}`);

    // Once `slow` and `c` both finish, every relay appears at most once in `mesh.ways(id)`.
    await s.time.pass(5_000);
    const ways = mesh.ways(id);
    const unique = new Set(ways.map((w) => w.link.pinned));
    assert.equal(unique.size, ways.length, `expected unique pinned ways, got ${ways.map((w) => w.link.pinned).join(", ")}`);
    assert.ok(ways.some((w) => w.link.pinned !== null && sameRelay(w.link.pinned, slow)), "in-flight slow relay must still adopt cleanly");
    assert.ok(ways.some((w) => w.link.pinned !== null && sameRelay(w.link.pinned, c)), "newly added relay c must be explored and adopted");
  } finally {
    await s.run(mesh.close(), 20_000);
    await st.close();
  }
});

const ALPN_CONFLICT = "aborted by peer: the cryptographic handshake failed: error 120: peer doesn't support any known protocol";
const CERT_CONFLICT = "the cryptographic handshake failed: error 48: invalid peer certificate: UnknownIssuer";

for (const [label, message] of [
  ["alpn_120", ALPN_CONFLICT],
  ["cert_48", CERT_CONFLICT],
] as const) {
  for (const mode of ["cold_mdns", "warm_straight"] as const) {
    sim(`handshake_conflict_${label}_rescues_via_single_relay_in_first_opening_${mode}`, async (s) => {
      const relay = s.relay("https://only.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
      const st = await s.stationOn(relay, []);
      st.lan = ["192.168.1.100:58339"];
      const pinnedConnects: string[] = [];
      const baseIroh = s.net.iroh();
      const trackingIroh: Iroh = {
        bind: (opts) =>
          Effect.map(baseIroh.bind(opts), (ep) => ({
            ...ep,
            connect: (addr, alpn, additional, givenUp) => {
              if (opts.relayOnly) pinnedConnects.push(opts.relayUrls[0] ?? "");
              return ep.connect(addr, alpn, additional, givenUp);
            },
          })),
      };
      const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh, lookup: mode === "cold_mdns" }, [relay]));
      try {
        const id = `w/${st.id()}`;
        if (mode === "warm_straight") {
          const initial = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
          await s.until(() => initial.lan.length > 0, 5_000);
          mesh.dropLink(id);
          pinnedConnects.length = 0;
        }
        s.net.handshakeConflict = { message, delayMs: 1 };
        const started = s.time.now();
        const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
        assert.equal(link.usable(), true);
        assert.ok(link.pinned !== null && sameRelay(link.pinned, relay), `expected single-relay rescue on ${relay}, got pinned=${link.pinned}`);
        assert.equal(pinnedConnects.length, 1, `expected exactly 1 pinned rescue dial, got ${pinnedConnects.length}`);
        assert.ok(s.time.now() - started < CONNECT_TIMEOUT_MS, "rescue must succeed within the first opening round");
        assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);
        const diag = mesh.diag(id);
        assert.ok(diag !== null && diag.attempts.length === 2, `expected main failure + relay ok in diag, got ${JSON.stringify(diag)}`);
        assert.equal(diag.attempts[0]!.outcome, "error");
        assert.equal(diag.attempts[1]!.outcome, "ok");

        // Once the collision clears, periodic explore brings main back and retires the pinned rescue relay.
        s.net.handshakeConflict = null;
        await s.time.pass(EXPLORE_MS + 10_000);
        assert.equal(mesh.current(id)?.pinned, null, "expected main link to take back over after collision clears");
      } finally {
        await s.run(mesh.close(), 20_000);
        await st.close();
      }
    });
  }
}

sim("handshake_conflict_rescue_prefers_custom_relay_over_primary_and_tries_only_one", async (s) => {
  const primary = s.relay("https://primary.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const customA = s.relay("https://custom-a.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const customB = s.relay("https://custom-b.relay.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const st = await s.stationOn(primary, [customA, customB]);
  const pinnedConnects: string[] = [];
  const baseIroh = s.net.iroh();
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          if (opts.relayOnly) pinnedConnects.push(opts.relayUrls[0] ?? "");
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh, lookup: true }, [primary]));
  try {
    const id = `w/${st.id()}`;
    s.net.handshakeConflict = { message: ALPN_CONFLICT, delayMs: 1 };
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), [customA, customB]), 20_000);
    assert.equal(link.usable(), true);
    assert.equal(pinnedConnects.length, 1, `must try at most 1 pinned relay, tried: ${pinnedConnects.join(", ")}`);
    assert.ok(!sameRelay(pinnedConnects[0]!, primary), `must prefer custom relay over primary, picked ${pinnedConnects[0]}`);
    assert.ok(sameRelay(pinnedConnects[0]!, customA) || sameRelay(pinnedConnects[0]!, customB));
  } finally {
    await s.run(mesh.close(), 20_000);
    await st.close();
  }
});

sim("handshake_conflict_rescue_cools_down_when_relay_also_conflicts_and_preserves_main_cause", async (s) => {
  const primary = s.relay("https://primary.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const custom = s.relay("https://custom.relay.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const st = await s.stationOn(primary, [custom]);
  const pinnedConnects: string[] = [];
  const baseIroh = s.net.iroh();
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          if (opts.relayOnly) pinnedConnects.push(opts.relayUrls[0] ?? "");
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh, lookup: true }, [primary]));
  try {
    const id = `w/${st.id()}`;
    s.net.handshakeConflict = { message: ALPN_CONFLICT, delayMs: 1, allPaths: true };
    const err1 = await s.run(mesh.link(id, grants("ok", { n: 0 }), [custom]), 20_000).then(
      () => null,
      (e) => e as CoreError,
    );
    assert.ok(err1 !== null);
    assert.equal(err1.cause, ALPN_CONFLICT);
    assert.equal(pinnedConnects.length, 1, "genuine peer conflict must pay at most 1 pinned rescue attempt");

    // Retrying during the 4-minute cooldown must NOT fire another pinned rescue.
    await s.time.pass(30_000);
    const err2 = await s.run(mesh.link(id, grants("ok", { n: 0 }), [custom]), 20_000).then(
      () => null,
      (e) => e as CoreError,
    );
    assert.ok(err2 !== null);
    assert.equal(pinnedConnects.length, 1, "must stay cooled down during cooldown window");

    // Once cooldown expires and the collision is only on direct paths, rescue works again.
    await s.time.pass(HANDSHAKE_RESCUE_COOLDOWN_MS);
    s.net.handshakeConflict = { message: ALPN_CONFLICT, delayMs: 1 };
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 }), [custom]), 20_000);
    assert.equal(link.usable(), true);
    assert.equal(pinnedConnects.length, 2, "must allow a single rescue again after cooldown");
  } finally {
    await s.run(mesh.close(), 20_000);
    await st.close();
  }
});

sim("non_handshake_conflict_errors_and_relay_only_never_trigger_handshake_rescue", async (s) => {
  const relay = s.relay("https://only.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st = await s.stationOn(relay, []);
  const pinnedConnects: string[] = [];
  const baseIroh = s.net.iroh();
  const trackingIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, additional, givenUp) => {
          if (opts.relayOnly) pinnedConnects.push(opts.relayUrls[0] ?? "");
          return ep.connect(addr, alpn, additional, givenUp);
        },
      })),
  };
  const mesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh, lookup: true }, [relay]));
  const relayOnlyMesh = await s.run(Mesh.make({ ...env(s), iroh: trackingIroh, lookup: true, relayOnly: true }, [relay]));
  try {
    const id = `w/${st.id()}`;
    // 1. Server refused: zero pinned rescue.
    st.refused(1);
    const refusedErr = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000).then(() => null, (e) => e as CoreError);
    assert.ok(refusedErr !== null);
    assert.equal(pinnedConnects.length, 0, "server refused must not trigger handshake rescue");

    // 2. Non-crypto error string (and bare certificate word without crypto handshake prefix): zero pinned rescue.
    for (const msg of ["network is unreachable", "error 48: certificate expired", "dial failed"]) {
      s.net.handshakeConflict = { message: msg, delayMs: 1 };
      const err = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000).then(() => null, (e) => e as CoreError);
      assert.ok(err !== null);
      assert.equal(pinnedConnects.length, 0, `message "${msg}" must not trigger handshake rescue`);
    }

    // 3. Offline / unanswered timeout without straight addresses: zero pinned rescue.
    s.net.handshakeConflict = null;
    st.unanswered(1);
    const timeoutErr = await s.run(mesh.link(id, grants("ok", { n: 0 })), 30_000).then(() => null, (e) => e as CoreError);
    assert.ok(timeoutErr !== null);
    assert.equal(pinnedConnects.length, 0, "unanswered timeout with no straight addrs must not trigger handshake rescue");

    // 4. Credential refusal happens after openBi: zero pinned rescue.
    const badLink = await s.run(mesh.link(id, grants("bad", { n: 0 })), 20_000);
    const credErr = await request(s, badLink, head("/admin/api/overview")).then(() => null, (e) => e as CoreError);
    assert.equal(credErr?.code, "credential_refused");
    assert.equal(pinnedConnects.length, 0, "post-handshake credential refusal must not trigger handshake rescue");
    mesh.dropLink(id);

    // 5. All relays disabled: zero pinned rescue.
    s.net.handshakeConflict = { message: ALPN_CONFLICT, delayMs: 1 };
    const offErr = await s.run(mesh.link(id, grants("ok", { n: 0 }), undefined, ["ours"]), 20_000).then(() => null, (e) => e as CoreError);
    assert.ok(offErr !== null);
    assert.equal(pinnedConnects.length, 0, "all relays disabled must not trigger handshake rescue");

    // 6. Relay-only mesh: main already has no IP transports, so handshake conflict must not rescue.
    s.net.handshakeConflict = { message: ALPN_CONFLICT, delayMs: 1, allPaths: true };
    const roErr = await s.run(relayOnlyMesh.link(id, grants("ok", { n: 0 })), 20_000).then(() => null, (e) => e as CoreError);
    assert.ok(roErr !== null);
    assert.equal(pinnedConnects.length, 1, "relay-only main connects once on its own relayOnly endpoint without extra rescue");
  } finally {
    await s.run(mesh.close(), 20_000);
    await s.run(relayOnlyMesh.close(), 20_000);
    await st.close();
  }
});

sim("healthChange_interrupt_removes_cancelled_waiters_without_disturbing_active_waiters", async (s) => {
  const a = s.relay("https://a.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const { station, mesh, id } = await onRelays(s, [a]);
  try {
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })));
    await request(s, link, head("/admin/api/overview"));
    await s.time.pass(2 * TICK_MS);
    assert.equal(mesh.healthy(id), true);

    station.deadBelow = Number.MAX_SAFE_INTEGER;
    assert.equal(await s.settle(s.runner.run(mesh.healthChange(id, true))), false);
    assert.equal(mesh.healthWaiters(id), 0);

    for (let i = 0; i < 10; i++) {
      const fiber = s.runner.fork(mesh.healthChange(id, false));
      await s.time.pass(1);
      assert.equal(mesh.healthWaiters(id), 1);
      await s.run(Fiber.interrupt(fiber));
      assert.equal(mesh.healthWaiters(id), 0);
    }

    const active = s.runner.fork(mesh.healthChange(id, false));
    const transient = s.runner.fork(mesh.healthChange(id, false));
    await s.time.pass(1);
    assert.equal(mesh.healthWaiters(id), 2);
    await s.run(Fiber.interrupt(transient));
    assert.equal(mesh.healthWaiters(id), 1);

    station.deadBelow = 0;
    assert.equal(await s.settle(s.runner.run(Fiber.join(active))), true);
    assert.equal(mesh.healthWaiters(id), 0);
  } finally {
    await close(s, station, mesh);
  }
});

sim("happy_eyeballs_hedges_slow_main_dial_within_3s_and_learns_unanswered_at", async (s) => {
  const { station, mesh: seed, id, a, b } = await onTailnet(s, 1);
  s.net.oneWay = true;
  station.tailnet = [];
  station.lan = station.addr().ips;
  await reach(s, seed, id);
  await s.until(() => s.host.storage.has(STATION_MESH.addressesKey));
  await s.run(seed.close(), 20_000);

  const mesh = await s.run(Mesh.make(env(s), [a, b]));
  try {
    const started = s.time.now();
    // Main hangs on one-way LAN, so Happy Eyeballs hedges onto pinned relay `b` after HEDGE_DIAL_MS (3s)
    // and succeeds on the very first dial instead of failing after CONNECT_TIMEOUT_MS (10s).
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    const elapsed = s.time.now() - started;
    assert.equal(link.usable(), true);
    assert.ok(elapsed >= HEDGE_DIAL_MS && elapsed < CONNECT_TIMEOUT_MS - 1_000, `expected Happy Eyeballs hedge win ~3s, got ${elapsed} ms`);
    assert.equal((await request(s, link, head("/admin/api/overview"))).status, 200);

    // Drop and reconnect after non-network sleep: `#unansweredAt` was recorded when hedge rescued one-way LAN,
    // so reconnect rescues immediately without waiting HEDGE_DIAL_MS again.
    mesh.dropLink(id);
    s.wakes.wake(new Wake(s.time.now(), 120_000, false, false));
    await s.time.pass(100);
    const redialStarted = s.time.now();
    const link2 = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    assert.ok(s.time.now() - redialStarted < HEDGE_DIAL_MS, `expected immediate post-sleep rescue, took ${s.time.now() - redialStarted} ms`);
    assert.equal(link2.usable(), true);
  } finally {
    await close(s, station, mesh);
  }
});

sim("relay_quality_persists_preferred_relay_ranks_main_dial_and_clears_on_network_wake", async (s) => {
  const cf = s.relay("https://198.51.100.1/", { device: { ms: 200 }, station: { ms: 200 } });
  const slow = s.relay("https://203.0.113.10/", { device: { ms: 160 }, station: { ms: 160 } });
  const fast = s.relay("https://192.0.2.10/", { device: { ms: 20 }, station: { ms: 20 } });
  const station = await s.stationOn(cf, [slow, fast]);
  const id = `w/${station.id()}`;
  const observedDialRelays: string[][] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const spyIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => ({
        ...ep,
        connect: (addr, alpn, add, givenUp) => {
          if (opts.relayOnly !== true && addr.relays) observedDialRelays.push([...addr.relays]);
          return ep.connect(addr, alpn, add, givenUp);
        },
      })),
  };

  const mesh1 = await s.run(Mesh.make({ ...env(s), iroh: spyIroh }, [cf, slow, fast]));
  try {
    const link = await s.run(mesh1.link(id, grants("ok", { n: 0 })), 20_000);
    assert.equal(link.usable(), true);
    // Run steer ticks + tally so relay quality and per-station preferred relay persist to storage.
    await s.time.pass(TALLY_EVERY_MS + TICK_MS);
    assert.ok(s.host.storage.has(RELAY_QUALITY_KEY), "relay quality must persist to storage");
  } finally {
    await s.run(mesh1.close(), 20_000);
  }

  // Fresh Mesh instance loads persisted relay quality and puts the station's proven fast relay first in main dial.
  observedDialRelays.length = 0;
  const mesh2 = await s.run(Mesh.make({ ...env(s), iroh: spyIroh }, [cf, slow, fast]));
  try {
    const link2 = await s.run(mesh2.link(id, grants("ok", { n: 0 })), 20_000);
    assert.equal(link2.usable(), true);
    assert.ok(observedDialRelays.length > 0);
    assert.ok(sameRelay(observedDialRelays[0]![0]!, fast), `expected persisted fast relay first, got ${observedDialRelays[0]!.join(", ")}`);

    // Network wake clears persisted relay quality.
    s.wakes.wake(new Wake(s.time.now(), 0, true, false));
    await s.time.pass(50);
    const saved = JSON.parse(new TextDecoder().decode(s.host.storage.get(RELAY_QUALITY_KEY)!));
    assert.deepEqual(saved, { relays: {}, best: {} });
  } finally {
    await close(s, station, mesh2);
  }
});

sim("hot_relays_penalizes_lossy_low_rtt_relay_and_proactively_relaxes_on_sustained_loss", async (s) => {
  assert.equal(lossPenaltyMs(0.01), 0);
  assert.equal(lossPenaltyMs(0.02), 0);
  assert.equal(lossPenaltyMs(0.05), 300);
  assert.ok(lossPenaltyMs(0.15) >= 1_800);

  const a = s.relay("https://198.51.100.1/", { device: { ms: 20 }, station: { ms: 20 } });
  const b = s.relay("https://203.0.113.1/", { device: { ms: 60 }, station: { ms: 60 } });
  const c = s.relay("https://192.0.2.1/", { device: { ms: 80 }, station: { ms: 80 } });
  const d = s.relay("https://198.18.0.1/", { device: { ms: 100 }, station: { ms: 100 } });
  const station = await s.stationOn(a, [b, c, d]);
  const id = `w/${station.id()}`;
  const baseIroh = s.net.iroh({ relayControls: true });

  let injectLossOnSelected = false;
  let extraTx = 0;
  let extraLost = 0;
  let disabledHistory: string[][] = [];
  const lossSpyIroh: Iroh = {
    bind: (opts) =>
      Effect.map(baseIroh.bind(opts), (ep) => {
        const origSetDisabled = ep.setDisabledRelays!.bind(ep);
        const origConnect = ep.connect.bind(ep);
        ep.setDisabledRelays = (remote, relays) => {
          disabledHistory.push([...relays]);
          return origSetDisabled(remote, relays);
        };
        ep.connect = (addr, alpn, add, givenUp) =>
          Effect.map(origConnect(addr, alpn, add, givenUp), (conn) => {
            const origPaths = conn.paths.bind(conn);
            conn.paths = () =>
              origPaths().map((p) => {
                if (injectLossOnSelected && p.selected) {
                  return { ...p, txPackets: p.txPackets + extraTx, lostPackets: p.lostPackets + extraLost };
                }
                return p;
              });
            return conn;
          });
        return ep;
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: lossSpyIroh, hotRelays: HOT_RELAYS }, [a, b, c, d]));
  try {
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    assert.equal(link.usable(), true);
    // Let hot-relay narrowing settle across steer ticks (narrows 4 relays -> 2 hot relays, disabling 2).
    for (let t = 0; t < HOT_SETTLE_MS + TICK_MS * 2; t += TICK_MS) await s.time.pass(TICK_MS);
    assert.ok(disabledHistory.some((l) => l.length === 2), `expected narrowing to disable 2 relays, saw ${JSON.stringify(disabledHistory)}`);

    // Now inject 20% packet loss (20 lost / 100 tx) on the selected hot path while pings still answer (missed === 0).
    // `#updateHotOnTick` must proactively relax hot narrowing (`disabled === []`) before any ping times out!
    disabledHistory = [];
    injectLossOnSelected = true;
    extraTx = 100;
    extraLost = 20;
    await s.time.pass(TICK_MS);
    await s.time.pass(TICK_MS);
    assert.ok(disabledHistory.some((l) => l.length === 0), `expected proactive relax on 20% loss, saw ${JSON.stringify(disabledHistory)}`);
  } finally {
    await close(s, station, mesh);
  }
});

sim("onARelay_grants_fallback_grace_when_only_primary_fallback_connects_first", async (s) => {
  const fallback = "https://fallback.relay.test/";
  const primary = "https://primary.relay.test/";
  let fallbackUp = false;
  let primaryUp = false;
  const endpoint = {
    relayStatus: () => [
      { url: fallback, connected: fallbackUp, access: "" },
      { url: primary, connected: primaryUp, access: "" },
    ],
  };

  // Case 1: fallback connects at t=100ms, primary connects at t=500ms -> wakes once primary connects (< FALLBACK_ONTO_GRACE_MS).
  const started1 = s.time.now();
  const f1 = s.runner.fork(onARelay(endpoint, false, fallback));
  await s.time.pass(100);
  fallbackUp = true;
  await s.time.pass(400);
  primaryUp = true;
  await s.run(Fiber.join(f1), 5_000);
  const elapsed1 = s.time.now() - started1;
  assert.ok(elapsed1 >= 500 && elapsed1 < 1_000, `expected wake shortly after primary connects at 500ms, got ${elapsed1}ms`);

  // Case 2: only fallback ever connects -> finishes after FALLBACK_ONTO_GRACE_MS instead of stalling forever.
  fallbackUp = false;
  primaryUp = false;
  const started2 = s.time.now();
  const f2 = s.runner.fork(onARelay(endpoint, false, fallback));
  await s.time.pass(100);
  fallbackUp = true;
  await s.run(Fiber.join(f2), 10_000);
  const elapsed2 = s.time.now() - started2;
  assert.ok(elapsed2 >= 100 + FALLBACK_ONTO_GRACE_MS && elapsed2 < 100 + FALLBACK_ONTO_GRACE_MS + 1_000, `expected wake after fallback grace, got ${elapsed2}ms`);
});

sim("retiring_ingress_link_yields_leaf_ownership_immediately_without_waiting_RETIRE_MS", async (s) => {
  const relay = s.relay("https://a.relay.test/");
  const station = await s.stationOn(relay, []);
  const id = `w1/${station.id()}`;
  const events: { link: Link; event: "enter" | "exit"; at: number; closedAtExit?: string | null }[] = [];
  const linked = (_addr: string, link: Link) =>
    Effect.ensuring(
      Effect.gen(function* () {
        events.push({ link, event: "enter", at: s.time.now() });
        yield* Effect.never;
      }),
      Effect.sync(() => {
        events.push({ link, event: "exit", at: s.time.now(), closedAtExit: link.closed() });
      }),
    );

  const mesh = await s.run(Mesh.make({ ...env(s), linked }, [relay]));
  try {
    const first = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    await s.until(() => events.some((e) => e.link === first && e.event === "enter"));

    // Stall the old link and wake the UI so #race opens a replacement and #switch retires `first`
    // (keeping `first` open for RETIRE_MS = 10s).
    await request(s, first, head("/admin/api/overview"));
    station.deadBelow = station.conns.length;
    const wakeAt = s.time.now();
    s.wakes.wake(new Wake(wakeAt, 10_000, false, false));

    await s.until(() => mesh.current(id) !== first && mesh.current(id) !== null, 15_000);
    const second = mesh.current(id)!;
    await s.until(() => events.some((e) => e.link === first && e.event === "exit") && events.some((e) => e.link === second && e.event === "enter"), 5_000);

    const exit = events.find((e) => e.link === first && e.event === "exit")!;
    assert.equal(exit.closedAtExit, null, "old link must yield leaf ownership while still in RETIRE_MS window (before close)");
    assert.ok(exit.at - wakeAt < RETIRE_MS, `expected immediate handover before RETIRE_MS, took ${exit.at - wakeAt}ms`);
  } finally {
    await close(s, station, mesh);
  }
});

sim("pinned_relay_links_do_not_block_main_endpoint_rebind_and_receive_network_change", async (s) => {
  const a = s.relay("https://a.relay.test/");
  const b = s.relay("https://b.relay.test/");
  const stPinned = await s.stationOn(a, [b]);
  const stMain = await s.stationOn(a, [b]);
  const stMain2 = await s.stationOn(a, [b]);
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };

  const baseIroh = s.iroh;
  let mainBinds = 0;
  let pinnedNetChanges = 0;
  let blockFirstMain = false;
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => {
        const isMain = o.relayOnly !== true;
        const mainIndex = isMain ? ++mainBinds : 0;
        return {
          ...ep,
          networkChange: () =>
            Effect.andThen(
              Effect.sync(() => {
                if (!isMain) pinnedNetChanges++;
              }),
              ep.networkChange(),
            ),
          connect: (addr, alpn, extra) =>
            isMain && mainIndex === 1 && blockFirstMain
              ? Effect.never
              : ep.connect(addr, alpn, extra),
        };
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [a, b]));
  try {
    // Keep stPinned open strictly on a pinned relay endpoint (DIRECT off -> 0 links on main endpoint).
    const pinnedLink = await s.run(mesh.link(stPinned.id(), grants("ok", { n: 0 }), undefined, [DIRECT]), 20_000);
    assert.notEqual(pinnedLink.pinned, null, "stPinned must be on a pinned relay endpoint");
    assert.equal((await request(s, pinnedLink, head("/admin/api/overview"))).status, 200);

    // Wedge the first main endpoint: stMain rescues onto a pinned relay while its main dial times out unanswered.
    blockFirstMain = true;
    const rescued = await s.run(mesh.link(stMain.id(), grants("ok", { n: 0 })), 30_000);
    assert.notEqual(rescued.pinned, null, "stMain rescues onto a pinned relay while main is wedged");
    // Let the background main attempt time out (CONNECT_TIMEOUT_MS) so main marks itself #stuck even though pinned links are open.
    await s.time.pass(CONNECT_TIMEOUT_MS + 1_000);

    // Next main dial (stMain2) must rebind the main endpoint despite stPinned + stMain being open on pinned relays!
    const recovered = await s.run(mesh.link(stMain2.id(), grants("ok", { n: 0 })), 30_000);
    assert.equal(recovered.pinned, null, "stMain2 should connect on the rebound main endpoint");
    assert.equal(mainBinds, 2, `expected main endpoint rebind with pinned links open; lines:\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => /^conn rebind: a dial unanswered, nothing open -> bound$/.test(l)), lines.join("\n"));
    assert.equal(pinnedLink.closed(), null, "rebinding main must not close the pinned relay link");
    assert.equal((await request(s, pinnedLink, head("/admin/api/overview"))).status, 200);

    // Network wake must also notify active pinned relay endpoints.
    pinnedNetChanges = 0;
    s.wakes.wake(network(s.host));
    await s.until(() => pinnedNetChanges >= 1, 5_000);
    assert.ok(pinnedNetChanges >= 1, "active pinned relay endpoint must receive networkChange on wake");
  } finally {
    s.host.recorder = undefined;
    await close(s, stPinned, mesh);
    await stMain.close();
    await stMain2.close();
  }
});

sim("single_offline_station_does_not_mark_healthy_main_endpoint_stuck_or_trigger_spurious_rebind", async (s) => {
  const relay = s.relay("https://a.relay.test/");
  const stLive = await s.stationOn(relay, []);
  const stOffline = await s.stationOn(relay, []);
  const baseIroh = s.iroh;
  let mainBinds = 0;
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => {
        if (o.relayOnly !== true) mainBinds++;
        return ep;
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [relay]));
  try {
    // stLive is open and healthy on the main endpoint.
    const live = await s.run(mesh.link(stLive.id(), grants("ok", { n: 0 })), 20_000);
    assert.equal(live.pinned, null);

    // stOffline times out unanswered while stLive is live on main -> must NOT mark main #stuck.
    stOffline.unanswered(1);
    const err = await s.run(mesh.link(stOffline.id(), grants("ok", { n: 0 })), 30_000).then(
      () => null,
      (e) => e as CoreError,
    );
    assert.ok(err !== null);

    // Drop stLive (e.g. workspace switch) so 0 links are open, then dial stLive again: must NOT rebind.
    mesh.dropLink(stLive.id());
    await s.time.pass(10);
    const live2 = await s.run(mesh.link(stLive.id(), grants("ok", { n: 0 })), 20_000);
    assert.equal(live2.pinned, null);
    assert.equal(mainBinds, 1, "offline peer while another main link is healthy must not trigger a later rebind");
  } finally {
    await close(s, stLive, mesh);
    await stOffline.close();
  }
});

sim("rebind_discards_candidate_if_old_main_recovers_while_bind_is_in_flight", async (s) => {
  const relay = s.relay("https://a.relay.test/");
  const st1 = await s.stationOn(relay, []);
  const st2 = await s.stationOn(relay, []);
  const st3 = await s.stationOn(relay, []);
  const lines: string[] = [];
  s.host.recorder = { on: () => true, line: (l) => lines.push(l) };

  const baseIroh = s.iroh;
  let mainBinds = 0;
  let candidateClosed = false;
  const secondBindEntered = Deferred.makeUnsafe<void>();
  const releaseSecondBind = Deferred.makeUnsafe<void>();
  const st2Connecting = Deferred.makeUnsafe<void>();
  const releaseSt2Connect = Deferred.makeUnsafe<void>();
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.gen(function* () {
        const isMain = o.relayOnly !== true;
        const idx = isMain ? ++mainBinds : 0;
        if (isMain && idx === 2) {
          Deferred.doneUnsafe(secondBindEntered, Effect.void);
          yield* Deferred.await(releaseSecondBind);
        }
        const ep = yield* baseIroh.bind(o);
        return {
          ...ep,
          close: () =>
            Effect.andThen(
              Effect.sync(() => {
                if (isMain && idx === 2) candidateClosed = true;
              }),
              ep.close(),
            ),
          connect: (addr, alpn, extra) => {
            if (isMain && idx === 1 && addr.id === st1.id()) return Effect.never;
            if (isMain && idx === 1 && addr.id === st2.id()) {
              Deferred.doneUnsafe(st2Connecting, Effect.void);
              return Effect.andThen(Deferred.await(releaseSt2Connect), ep.connect(addr, alpn, extra));
            }
            return ep.connect(addr, alpn, extra);
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [relay]));
  try {
    // Start st1 (stalls on ep1) and st2 (delayed on ep1, started BEFORE #stuck/rebind).
    const d1 = s.runner.fork(mesh.link(st1.id(), grants("ok", { n: 0 })));
    await s.time.pass(2_000);
    const d2 = s.runner.fork(mesh.link(st2.id(), grants("ok", { n: 0 })));
    await s.run(Deferred.await(st2Connecting), 5_000);

    // st1 times out unanswered first -> marks ep1 #stuck while d2 is still connecting on ep1.
    const err1 = await s.run(Fiber.join(d1), 20_000).then(
      () => null,
      (e) => e as CoreError,
    );
    assert.ok(err1 !== null);

    // st3 sees #stuck && !#anyOpen() -> starts #rebind(false), paused while candidate ep2 is binding.
    const d3 = s.runner.fork(mesh.link(st3.id(), grants("ok", { n: 0 })));
    await s.run(Deferred.await(secondBindEntered), 5_000);

    // While candidate ep2 is still binding, d2 completes on ep1 -> #anyOpen() becomes true!
    Deferred.doneUnsafe(releaseSt2Connect, Effect.void);
    const live2 = await s.run(Fiber.join(d2), 10_000);
    assert.equal(live2.pinned, null);

    // Release candidate ep2 bind: #rebind(false) must discard ep2 and keep live2 on ep1 intact.
    Deferred.doneUnsafe(releaseSecondBind, Effect.void);
    const live3 = await s.run(Fiber.join(d3), 20_000);
    assert.equal(live3.pinned, null);
    assert.equal(candidateClosed, true, "candidate endpoint must be closed when old main recovered mid-bind");
    assert.equal(live2.closed(), null, "live link on old main endpoint must stay open");
    assert.equal((await request(s, live2, head("/admin/api/overview"))).status, 200);
    assert.ok(lines.some((l) => l.includes("discarded candidate")), lines.join("\n"));
  } finally {
    Deferred.doneUnsafe(releaseSt2Connect, Effect.void);
    Deferred.doneUnsafe(releaseSecondBind, Effect.void);
    s.host.recorder = undefined;
    await close(s, st1, mesh);
    await st2.close();
    await st3.close();
  }
});

sim("prepare_timeout_and_stale_endpoint_timeout_do_not_mark_healthy_main_endpoint_stuck", async (s) => {
  const relay = s.relay("https://a.relay.test/");
  const st1 = await s.stationOn(relay, []);
  const st2 = await s.stationOn(relay, []);

  // Case 1: timeout spent inside env.prepare must not mark the main endpoint #stuck or trigger rebind.
  const baseIroh = s.iroh;
  let mainBinds1 = 0;
  let stallPrepare = true;
  const wrapped1: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => {
        if (o.relayOnly !== true) mainBinds1++;
        return ep;
      }),
  };
  const mesh1 = await s.run(
    Mesh.make(
      {
        ...env(s),
        iroh: wrapped1,
        prepare: () => (stallPrepare ? Effect.never : Effect.succeed(undefined)),
      },
      [relay],
    ),
  );
  try {
    const err = await s.run(mesh1.link(st1.id(), grants("ok", { n: 0 })), 30_000).then(
      () => null,
      (e) => e as CoreError,
    );
    assert.ok(err !== null);
    stallPrepare = false;
    const ok = await s.run(mesh1.link(st2.id(), grants("ok", { n: 0 })), 20_000);
    assert.equal(ok.pinned, null);
    assert.equal(mainBinds1, 1, "timeout inside prepare must not mark main endpoint stuck or rebind");
  } finally {
    await s.run(mesh1.close());
  }

  // Case 2: a stale OpeningTimeout on an older endpoint after relook() must not mark the new endpoint #stuck.
  let mainBinds2 = 0;
  const ep1Connecting = Deferred.makeUnsafe<void>();
  const wrapped2: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => {
        const isMain = o.relayOnly !== true;
        const idx = isMain ? ++mainBinds2 : 0;
        return {
          ...ep,
          connect: (addr, alpn, extra) =>
            isMain && idx === 1
              ? Effect.andThen(Effect.sync(() => void Deferred.doneUnsafe(ep1Connecting, Effect.void)), Effect.never)
              : ep.connect(addr, alpn, extra),
        };
      }),
  };
  const mesh2 = await s.run(Mesh.make({ ...env(s), iroh: wrapped2 }, [relay]));
  try {
    const stale = s.runner.fork(mesh2.link(st1.id(), grants("ok", { n: 0 })));
    await s.run(Deferred.await(ep1Connecting), 5_000);
    // Rebind to ep2 while stale dial on ep1 is still pending, then let stale dial time out on ep1.
    mesh2.relook();
    await s.until(() => mainBinds2 === 2, 5_000);
    await s.time.pass(CONNECT_TIMEOUT_MS + 1_000);
    await s.run(Effect.result(Fiber.join(stale)), 5_000);

    // Dialing on ep2 must succeed without a spurious 3rd rebind.
    const ok = await s.run(mesh2.link(st2.id(), grants("ok", { n: 0 })), 20_000);
    assert.equal(ok.pinned, null);
    assert.equal(mainBinds2, 2, "stale timeout from old endpoint must not mark rebound endpoint stuck");
  } finally {
    await close(s, st1, mesh2);
    await st2.close();
  }
});

sim("repeated_wakes_coalesce_pending_pinned_networkChange_and_skip_removed_endpoints", async (s) => {
  const a = s.relay("https://a.relay.test/");
  const st1 = await s.stationOn(a, []);
  const st2 = await s.stationOn(a, []);

  const baseIroh = s.iroh;
  const pinnedEntered = Deferred.makeUnsafe<void>();
  const releasePinned = Deferred.makeUnsafe<void>();
  let heldNetChanges = 0;
  let holdNextPinned = true;
  const wrappedIroh: Iroh = {
    bind: (o) =>
      Effect.gen(function* () {
        const isHeld = o.relayOnly === true && holdNextPinned;
        if (isHeld) {
          holdNextPinned = false;
          Deferred.doneUnsafe(pinnedEntered, Effect.void);
          yield* Deferred.await(releasePinned);
        }
        const ep = yield* baseIroh.bind(o);
        return {
          ...ep,
          networkChange: () =>
            Effect.andThen(
              Effect.sync(() => {
                if (isHeld) heldNetChanges++;
              }),
              ep.networkChange(),
            ),
        };
      }),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh }, [a]));
  try {
    // Start a pinned dial whose bind is held while 3 network wakes fire in a row.
    const d1 = s.runner.fork(mesh.link(st1.id(), grants("ok", { n: 0 }), undefined, [DIRECT]));
    await s.run(Deferred.await(pinnedEntered), 5_000);
    s.wakes.wake(network(s.host));
    await s.time.pass(10);
    s.wakes.wake(network(s.host));
    await s.time.pass(10);
    s.wakes.wake(network(s.host));
    await s.time.pass(10);

    // Release pinned bind: coalesced waiter notifies ep.networkChange() at most once, not 3x.
    Deferred.doneUnsafe(releasePinned, Effect.void);
    await s.run(Fiber.join(d1), 20_000);
    await s.time.pass(50);
    assert.equal(heldNetChanges, 1, `expected 1 coalesced networkChange for pending pinned bind, got ${heldNetChanges}`);

    // Now test a removed pinned endpoint: hold bind, close mesh (clears #pinned), then release bind -> 0 networkChanges.
    let removedNetChanges = 0;
    const pinnedEntered2 = Deferred.makeUnsafe<void>();
    const releasePinned2 = Deferred.makeUnsafe<void>();
    const wrappedIroh2: Iroh = {
      bind: (o) =>
        Effect.gen(function* () {
          const isPinned = o.relayOnly === true;
          if (isPinned) {
            Deferred.doneUnsafe(pinnedEntered2, Effect.void);
            yield* Deferred.await(releasePinned2);
          }
          const ep = yield* baseIroh.bind(o);
          return {
            ...ep,
            networkChange: () =>
              Effect.andThen(
                Effect.sync(() => {
                  if (isPinned) removedNetChanges++;
                }),
                ep.networkChange(),
              ),
          };
        }),
    };
    const mesh2 = await s.run(Mesh.make({ ...env(s), iroh: wrappedIroh2 }, [a]));
    const d2 = s.runner.fork(mesh2.link(st2.id(), grants("ok", { n: 0 }), undefined, [DIRECT]));
    await s.run(Deferred.await(pinnedEntered2), 5_000);
    s.wakes.wake(network(s.host));
    await s.time.pass(10);
    const closing = s.runner.fork(mesh2.close());
    await s.time.pass(10);
    Deferred.doneUnsafe(releasePinned2, Effect.void);
    await s.run(Fiber.join(closing), 5_000);
    await s.run(Effect.result(Fiber.join(d2)), 5_000);
    assert.equal(removedNetChanges, 0, "removed/closed pinned endpoint must not receive networkChange");
  } finally {
    Deferred.doneUnsafe(releasePinned, Effect.void);
    await close(s, st1, mesh);
    await st2.close();
  }
});

sim("wake_race_uses_short_wake_hedge_and_avoids_suspect_relay_subnet", async (s) => {
  // Fallback is relays[0]; `fastA` is the station's proven best relay (rank 0) on subnet 203.0.x.x,
  // while `altB` (192.0.x.x) and `altC` (198.18.x.x) are healthy relays on distinct /16 subnets.
  const fallback = s.relay("https://198.51.100.1/", { device: { ms: 120 }, station: { ms: 120 } });
  const fastA = s.relay("https://203.0.113.1/", { device: { ms: 20 }, station: { ms: 20 } });
  const altB = s.relay("https://192.0.2.1/", { device: { ms: 40 }, station: { ms: 40 } });
  const altC = s.relay("https://198.18.0.1/", { device: { ms: 50 }, station: { ms: 50 } });
  const st = await s.stationOn(fallback, [fastA, altB, altC]);
  const id = `w/${st.id()}`;

  const pinnedTargets: string[] = [];
  const baseIroh = s.iroh;
  const spyIroh: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => ({
        ...ep,
        connect: (addr, alpn, extra, givenUp) => {
          if (o.relayOnly === true && o.relayUrls.length === 1) pinnedTargets.push(o.relayUrls[0]!);
          return ep.connect(addr, alpn, extra, givenUp);
        },
      })),
  };

  const mesh = await s.run(Mesh.make({ ...env(s), iroh: spyIroh }, [fallback, fastA, altB, altC]));
  const wire = wireOf(s, mesh);
  const addr = StationAddr.parse(id);
  const getOverview: RequestHead = { method: "GET", path: "/admin/api/overview", headers: [] };
  const ask = () =>
    s.runner.run(Effect.scoped(Effect.flatMap(wire.request(addr, getOverview, new Uint8Array()), (r) => Effect.map(readAll(r.body), () => r.status))));
  try {
    const first = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    assert.equal(await s.settle(ask(), 20_000), 200);
    // Let a steer tick record `fastA` as the station's best relay.
    await s.time.pass(TICK_MS);
    assert.equal(first.via(), fastA);

    // Scenario A1: long background wake (`away = 60s`) with old link dead and `fastA` blackholed.
    // Must hedge after WAKE_HEDGE_DIAL_MS (1s) instead of HEDGE_DIAL_MS (3s) and avoid suspect `fastA`.
    pinnedTargets.length = 0;
    st.deadBelow = st.conns.length;
    s.net.down(fastA, 60_000);
    const woken = s.time.now();
    s.wakes.wake(new Wake(woken, 60_000, false, false));
    await s.until(() => mesh.current(id) !== first && mesh.current(id) !== null, 20_000);
    const switchMs = s.time.now() - woken;
    assert.equal(await s.settle(ask(), 20_000), 200);
    const requestMs = s.time.now() - woken;

    assert.ok(
      switchMs >= WAKE_HEDGE_DIAL_MS && switchMs < HEDGE_DIAL_MS - 1_000,
      `expected wake race hedge in ~1s + RTT (< 2000ms), got ${switchMs} ms`,
    );
    assert.ok(requestMs < HEDGE_DIAL_MS - 500, `expected first post-wake request < 2500ms, got ${requestMs} ms`);
    assert.ok(
      pinnedTargets.length > 0 && !pinnedTargets.includes(fastA),
      `expected wake hedge to prioritize alternate-subnet relays over suspect ${fastA}, got ${pinnedTargets.join(", ")}`,
    );
    assert.ok(pinnedTargets.includes(altB) && pinnedTargets.includes(altC), `expected altB and altC hedged, got ${pinnedTargets.join(", ")}`);

    // Scenario A2: fresh `mesh.link()` opened right after a wake (within WAKE_HEDGE_WINDOW_MS) also uses WAKE_HEDGE_DIAL_MS.
    mesh.dropLink(id);
    await s.time.pass(100);
    const redialWake = s.time.now();
    s.wakes.wake(new Wake(redialWake, 60_000, false, false));
    await s.time.pass(50);
    const redialStart = s.time.now();
    const fresh = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    const redialMs = s.time.now() - redialStart;
    assert.equal(fresh.usable(), true);
    assert.ok(
      redialMs >= WAKE_HEDGE_DIAL_MS && redialMs < HEDGE_DIAL_MS - 1_000,
      `expected recent-wake fresh dial hedge in ~1s + RTT (< 2000ms), got ${redialMs} ms`,
    );
  } finally {
    await close(s, st, mesh);
  }
});

sim("wake_prioritizes_active_station_and_unblocks_dialMain_from_serial_relay_sync", async (s) => {
  const relays = [
    s.relay("https://198.51.100.1/", { device: { ms: 15 }, station: { ms: 15 } }),
    s.relay("https://203.0.113.1/", { device: { ms: 25 }, station: { ms: 25 } }),
    s.relay("https://192.0.2.1/", { device: { ms: 35 }, station: { ms: 35 } }),
    s.relay("https://198.18.0.1/", { device: { ms: 45 }, station: { ms: 45 } }),
    s.relay("https://198.18.1.1/", { device: { ms: 55 }, station: { ms: 55 } }),
    s.relay("https://198.18.2.1/", { device: { ms: 65 }, station: { ms: 65 } }),
  ];
  const idleStations = [];
  for (let i = 0; i < 4; i++) idleStations.push(await s.stationOn(relays[0]!, relays.slice(1)));
  const focusStation = await s.stationOn(relays[0]!, relays.slice(1));
  const idleAddrs = idleStations.map((st) => `w/${st.id()}`);
  const focusAddr = `w/${focusStation.id()}`;
  const idleSet = new Set(idleAddrs);

  let bridgeDelayMs = 0;
  let wakeStart = -1;
  const setDisabledOrder: { id: string; atMs: number }[] = [];
  const connectOrder: { id: string; atMs: number }[] = [];
  const baseIroh = s.net.iroh({ relayControls: true });
  const delayedIroh: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => {
        const origSetDisabled = ep.setDisabledRelays!.bind(ep);
        const origInsert = ep.insertRelay!.bind(ep);
        const origConnect = ep.connect.bind(ep);
        return {
          ...ep,
          setDisabledRelays: (remote, list) =>
            Effect.gen(function* () {
              if (wakeStart >= 0) setDisabledOrder.push({ id: remote, atMs: s.time.now() - wakeStart });
              if (bridgeDelayMs > 0) yield* Effect.sleep(bridgeDelayMs);
              return yield* origSetDisabled(remote, list);
            }),
          insertRelay: (url) =>
            Effect.gen(function* () {
              if (bridgeDelayMs > 0) yield* Effect.sleep(bridgeDelayMs);
              return yield* origInsert(url);
            }),
          connect: (addr, alpn, extra, givenUp) =>
            Effect.gen(function* () {
              if (wakeStart >= 0 && o.relayOnly !== true) connectOrder.push({ id: addr.id, atMs: s.time.now() - wakeStart });
              return yield* origConnect(addr, alpn, extra, givenUp);
            }),
        };
      }),
  };

  const mesh = await s.run(
    Mesh.make(
      {
        ...env(s),
        iroh: delayedIroh,
        hotRelays: HOT_RELAYS,
        idleHotRelays: IDLE_HOT_RELAYS,
        idle: (a) => idleSet.has(a),
      },
      relays,
    ),
  );
  try {
    // Link all 4 idle stations BEFORE the focused station so the focused station is last in Map insertion order.
    for (const a of idleAddrs) await s.run(mesh.link(a, grants("ok", { n: 0 })), 20_000);
    const focusFirst = await s.run(mesh.link(focusAddr, grants("ok", { n: 0 })), 20_000);
    await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);

    // Confirm narrowed state: endpoint dropped the 4 cold relays (only 2 hot relays remain).
    assert.equal(mesh.endpoint().relayStatus().length, HOT_RELAYS);

    // Inject 100ms bridge delay per relay-control call, kill stale links, and fire a 60s wake.
    // Previously serial `#syncRelaysNow` took 5*100ms (setDisabledRelays) + 4*100ms (insertRelay) = 900ms before connect().
    bridgeDelayMs = 100;
    for (const st of [...idleStations, focusStation]) st.deadBelow = st.conns.length;
    wakeStart = s.time.now();
    s.wakes.wake(new Wake(wakeStart, 60_000, false, false));

    await s.until(() => mesh.current(focusAddr) !== focusFirst && mesh.current(focusAddr) !== null, 20_000);
    const focusSwitchMs = s.time.now() - wakeStart;
    const focusConnect = connectOrder.find((x) => x.id === focusStation.id());
    assert.ok(focusConnect !== undefined, "focused station must call connect()");
    assert.equal(connectOrder[0]?.id, focusStation.id(), "focused station must start connect() ahead of idle stations");
    assert.equal(setDisabledOrder[0]?.id, focusStation.id(), "focused station must run setDisabledRelays ahead of idle stations");
    assert.ok(focusConnect.atMs <= 200, `focused station connect() should not wait for serial full sync (expected <= 200ms, got ${focusConnect.atMs} ms)`);
    assert.ok(focusSwitchMs < 400, `focused station should switch quickly (expected < 400ms, got ${focusSwitchMs} ms)`);

    // Background sync still restores all 6 relays on `#endpoint`.
    await s.until(() => mesh.endpoint().relayStatus().length === relays.length, 5_000);
    assert.equal(mesh.endpoint().relayStatus().length, relays.length);
  } finally {
    await s.run(mesh.close(), 20_000);
    for (const st of [...idleStations, focusStation]) await st.close();
  }
});

sim("short_away_checkWoken_timeout_relaxes_notifies_once_and_uses_fast_wake_hedge", async (s) => {
  const r0 = s.relay("https://198.51.100.1/", { device: { ms: 20 }, station: { ms: 20 } });
  const r1 = s.relay("https://203.0.113.1/", { device: { ms: 35 }, station: { ms: 35 } });
  const r2 = s.relay("https://192.0.2.1/", { device: { ms: 50 }, station: { ms: 50 } });
  const r3 = s.relay("https://198.18.0.1/", { device: { ms: 65 }, station: { ms: 65 } });
  const st1 = await s.stationOn(r0, [r1, r2, r3]);
  const st2 = await s.stationOn(r0, [r1, r2, r3]);
  const addr1 = `w/${st1.id()}`;
  const addr2 = `w/${st2.id()}`;

  // Part 1: narrowed hot relay `r0` dies during a 10s short away (`checksConnections()`) AND main socket goes stale
  // until `networkChange()` runs. Both stations time out `#checkWoken` -> relax + single deduplicated `networkChange()`
  // -> fast main recovery without waiting out HEDGE_DIAL_MS.
  let staleMainSocket = false;
  let mainNetChanges = 0;
  const baseIroh = s.net.iroh({ relayControls: true });
  const spyIroh: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => ({
        ...ep,
        networkChange: () =>
          Effect.andThen(
            Effect.sync(() => {
              if (o.relayOnly !== true) {
                mainNetChanges++;
                staleMainSocket = false;
              }
            }),
            ep.networkChange(),
          ),
        connect: (addr, alpn, extra, givenUp) => {
          if (o.relayOnly !== true && staleMainSocket) return Effect.never;
          return ep.connect(addr, alpn, extra, givenUp);
        },
      })),
  };

  const mesh1 = await s.run(
    Mesh.make(
      {
        ...env(s),
        iroh: spyIroh,
        hotRelays: HOT_RELAYS,
        idleHotRelays: IDLE_HOT_RELAYS,
        idle: () => true,
      },
      [r0, r1, r2, r3],
    ),
  );
  try {
    const l1 = await s.run(mesh1.link(addr1, grants("ok", { n: 0 })), 20_000);
    const l2 = await s.run(mesh1.link(addr2, grants("ok", { n: 0 })), 20_000);
    await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
    assert.equal(mesh1.endpoint().relayStatus().length, IDLE_HOT_RELAYS);

    s.net.down(r0, 60_000);
    staleMainSocket = true;
    mainNetChanges = 0;
    const woken1 = s.time.now();
    s.wakes.wake(new Wake(woken1, 10_000, false, false));
    await s.until(
      () => mesh1.current(addr1) !== l1 && mesh1.current(addr1) !== null && mesh1.current(addr2) !== l2 && mesh1.current(addr2) !== null,
      20_000,
    );
    const elapsed1 = s.time.now() - woken1;
    assert.equal(mainNetChanges, 1, "multi-station short-wake timeout must deduplicate networkChange() to once per wakeGen");
    assert.equal(mesh1.current(addr1)?.pinned, null, "station 1 should recover on main endpoint after relax + networkChange");
    assert.equal(mesh1.current(addr2)?.pinned, null, "station 2 should recover on main endpoint after relax + networkChange");
    assert.ok(elapsed1 < 1_500, `expected fast short-away recovery after relax + networkChange (< 1500ms), got ${elapsed1} ms`);
    assert.equal(mesh1.endpoint().relayStatus().length, 4, "all 4 relays must be relaxed back onto main endpoint");
  } finally {
    await s.run(mesh1.close(), 20_000);
  }

  // Part 2: even when main `connect()` stays blackholed after `networkChange()`, `#checkWoken` -> `#race` uses
  // `WAKE_HEDGE_DIAL_MS` (1s) instead of `HEDGE_DIAL_MS` (3s).
  s.net.up(r0);
  let stallMain = false;
  const spyIroh2: Iroh = {
    bind: (o) =>
      Effect.map(baseIroh.bind(o), (ep) => ({
        ...ep,
        connect: (addr, alpn, extra, givenUp) => {
          if (o.relayOnly !== true && stallMain) return Effect.never;
          return ep.connect(addr, alpn, extra, givenUp);
        },
      })),
  };
  const mesh2 = await s.run(
    Mesh.make(
      {
        ...env(s),
        iroh: spyIroh2,
        hotRelays: HOT_RELAYS,
        idleHotRelays: IDLE_HOT_RELAYS,
        idle: () => true,
      },
      [r0, r1, r2, r3],
    ),
  );
  try {
    const l = await s.run(mesh2.link(addr1, grants("ok", { n: 0 })), 20_000);
    await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
    assert.equal(mesh2.endpoint().relayStatus().length, IDLE_HOT_RELAYS);

    s.net.down(r0, 60_000);
    stallMain = true;
    const woken2 = s.time.now();
    s.wakes.wake(new Wake(woken2, 10_000, false, false));
    await s.until(() => mesh2.current(addr1) !== l && mesh2.current(addr1) !== null, 20_000);
    const elapsed2 = s.time.now() - woken2;
    assert.ok(
      elapsed2 >= WOKEN_ANSWER_MIN_MS + WAKE_HEDGE_DIAL_MS && elapsed2 < HEDGE_DIAL_MS - 500,
      `expected short-away blackhole wake hedge in ~1.3s–2.0s (< 2500ms), got ${elapsed2} ms`,
    );
    assert.notEqual(mesh2.current(addr1)?.pinned, null);
  } finally {
    await close(s, st1, mesh2);
    await st2.close();
  }
});

sim("wake_hedge_guards_skip_pinned_dials_on_healthy_links_and_os_freeze_jumps", async (s) => {
  const r0 = s.relay("https://198.51.100.1/", { device: { ms: 20 }, station: { ms: 20 } });
  const r1 = s.relay("https://203.0.113.1/", { device: { ms: 35 }, station: { ms: 35 } });
  const r2 = s.relay("https://192.0.2.1/", { device: { ms: 50 }, station: { ms: 50 } });
  const st = await s.stationOn(r0, [r1, r2]);
  const id = `w/${st.id()}`;

  let pinnedBinds = 0;
  let mainNetChanges = 0;
  let stallMain = false;
  let mainConnectDelayMs = 0;
  const baseIroh = s.net.iroh({ relayControls: true });
  const spyIroh: Iroh = {
    bind: (o) => {
      if (o.relayOnly === true && o.relayUrls.length === 1) pinnedBinds++;
      return Effect.map(baseIroh.bind(o), (ep) => ({
        ...ep,
        networkChange: () =>
          Effect.andThen(
            Effect.sync(() => {
              if (o.relayOnly !== true) mainNetChanges++;
            }),
            ep.networkChange(),
          ),
        connect: (addr, alpn, extra, givenUp) => {
          if (o.relayOnly !== true && stallMain) return Effect.never;
          if (o.relayOnly !== true && mainConnectDelayMs > 0) {
            return Effect.andThen(Effect.sleep(mainConnectDelayMs), ep.connect(addr, alpn, extra, givenUp));
          }
          return ep.connect(addr, alpn, extra, givenUp);
        },
      }));
    },
  };

  const mesh = await s.run(
    Mesh.make(
      {
        ...env(s),
        iroh: spyIroh,
        hotRelays: HOT_RELAYS,
        idleHotRelays: IDLE_HOT_RELAYS,
        idle: () => true,
      },
      [r0, r1, r2],
    ),
  );
  try {
    const link = await s.run(mesh.link(id, grants("ok", { n: 0 })), 20_000);
    await s.time.pass(HOT_SETTLE_MS + 2 * TICK_MS);
    assert.equal(mesh.endpoint().relayStatus().length, IDLE_HOT_RELAYS);

    // Guard 1: Healthy link on short wake (away = 10s) answers in 1 RTT -> 0 pinned dials, 0 networkChange, stays narrowed.
    const connsBefore = st.conns.length;
    pinnedBinds = 0;
    mainNetChanges = 0;
    s.wakes.wake(new Wake(s.time.now(), 10_000, false, false));
    await s.time.pass(1_500);
    assert.equal(mesh.current(id), link, "healthy link must stay current on short wake");
    assert.equal(st.conns.length, connsBefore, "healthy link must open zero new connections on short wake");
    assert.equal(pinnedBinds, 0, "healthy link must trigger zero pinned binds on short wake");
    assert.equal(mainNetChanges, 0, "healthy short wake must not call networkChange()");
    assert.equal(mesh.endpoint().relayStatus().length, IDLE_HOT_RELAYS, "healthy short wake must preserve hot-relay narrowing");

    // Guard 2: Healthy link on long wake (away = 60s) answers `#race` probe in 1 RTT (< WAKE_HEDGE_DIAL_MS) -> old link wins, 0 pinned dials.
    pinnedBinds = 0;
    mainConnectDelayMs = 200;
    s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
    await s.time.pass(2_000);
    mainConnectDelayMs = 0;
    assert.equal(mesh.current(id), link, "healthy link answering in 1 RTT must win #race");
    assert.equal(pinnedBinds, 0, "healthy long wake must trigger zero pinned binds");

    // Guard 3: OS freeze jump during WAKE_HEDGE_DIAL_MS grace suppresses spurious pinned hedge (`hedgeFrozen`).
    pinnedBinds = 0;
    st.deadBelow = st.conns.length;
    stallMain = true;
    s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
    await s.time.pass(500);
    // Simulate a 10s OS suspension jump (> WAKE_HEDGE_DIAL_MS + 3_000) before the 1s timer fires.
    s.host.advance(10_000);
    await s.time.pass(1_000);
    assert.equal(pinnedBinds, 0, "OS freeze jump during WAKE_HEDGE_DIAL_MS must suppress spurious pinned hedge");
  } finally {
    await close(s, st, mesh);
  }
});

// The device endpoint's relay token (cloud/src/grants.ts `signRelayToken`): given every relay it is on as its credential
// brings it, kept for the next start (bound with it from the first connect), never for another key, nor once expired.
sim("the relay token goes to every relay the endpoint is on and is bound with at the next start", async (s) => {
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const r1 = s.relay("https://r1.relay.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const base = s.net.iroh({ relayControls: true });
  const bound: (string | undefined)[] = [];
  const inserted: string[] = [];
  s.iroh = {
    bind: (o) => {
      bound.push(o.relayToken);
      return Effect.map(base.bind(o), (ep) => {
        const ir = ep.insertRelay!.bind(ep);
        ep.insertRelay = (u, token) => {
          inserted.push(`${u} ${token ?? "-"}`);
          return ir(u, token);
        };
        return ep;
      });
    },
  };
  const mesh = await s.run(Mesh.make(env(s), [r0, r1]));
  assert.deepEqual(bound, [undefined]);
  const far = s.time.now() / 1000 + 30 * 86400;
  mesh.relayToken("ab".repeat(32), "not-ours", far);
  await s.time.pass(10);
  assert.deepEqual(inserted, [], "a token for another key changes nothing");
  mesh.relayToken(mesh.deviceId(), "t-1", far);
  await s.time.pass(10);
  assert.deepEqual(inserted.sort(), [`${r0} t-1`, `${r1} t-1`]);
  mesh.relayToken(mesh.deviceId(), "t-1", far);
  await s.time.pass(10);
  assert.equal(inserted.length, 2, "the same token again changes nothing");
  await s.run(mesh.close());

  // The next start: bound with the token kept.
  const again = await s.run(Mesh.make(env(s), [r0, r1]));
  assert.deepEqual(bound, [undefined, "t-1"]);
  await s.run(again.close());

  // One kept that expired: bound without it.
  await s.run(s.host.storageSet(RELAY_TOKEN_KEY, toJsonBytes({ token: "t-old", expiresAt: s.time.now() / 1000 - 1 })));
  const late = await s.run(Mesh.make(env(s), [r0, r1]));
  assert.deepEqual(bound, [undefined, "t-1", undefined]);
  await s.run(late.close());
});

// A token come while the endpoint is bound anew went to the endpoint before it: the new one is given it as it is in.
sim("a relay token come while the endpoint is bound anew is given the new endpoint", async (s) => {
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const base = s.net.iroh({ relayControls: true });
  const bound: (string | undefined)[] = [];
  const inserted: { ep: number; what: string }[] = [];
  let release: (() => void) | null = null;
  s.iroh = {
    bind: (o) => {
      const n = bound.push(o.relayToken);
      const held = n === 2 ? Effect.promise(() => new Promise<void>((r) => (release = r))) : Effect.void;
      return Effect.andThen(held, Effect.map(base.bind(o), (ep) => {
        const ir = ep.insertRelay!.bind(ep);
        ep.insertRelay = (u, token) => {
          inserted.push({ ep: n, what: `${u} ${token ?? "-"}` });
          return ir(u, token);
        };
        return ep;
      }));
    },
  };
  const mesh = await s.run(Mesh.make(env(s), [r0]));
  mesh.relook();
  await s.time.pass(10);
  assert.equal(bound.length, 2, "bound anew, its bind held");
  mesh.relayToken(mesh.deviceId(), "t-mid", s.time.now() / 1000 + 86400);
  await s.time.pass(10);
  release!();
  await s.time.pass(100);
  assert.deepEqual(bound, [undefined, undefined]);
  assert.deepEqual(inserted.filter((i) => i.ep === 2).map((i) => i.what), [`${r0} t-mid`], "the new endpoint given the token");
  await s.run(mesh.close());
});

// A token run out while the endpoint is bound anew is no new one: the new endpoint is not given it.
sim("a relay token run out while the endpoint is bound anew is not given the new endpoint", async (s) => {
  const r0 = s.relay("https://r0.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const base = s.net.iroh({ relayControls: true });
  const bound: (string | undefined)[] = [];
  const inserted: { ep: number; what: string }[] = [];
  let release: (() => void) | null = null;
  s.iroh = {
    bind: (o) => {
      const n = bound.push(o.relayToken);
      const held = n === 2 ? Effect.promise(() => new Promise<void>((r) => (release = r))) : Effect.void;
      return Effect.andThen(held, Effect.map(base.bind(o), (ep) => {
        const ir = ep.insertRelay!.bind(ep);
        ep.insertRelay = (u, token) => {
          inserted.push({ ep: n, what: `${u} ${token ?? "-"}` });
          return ir(u, token);
        };
        return ep;
      }));
    },
  };
  const mesh = await s.run(Mesh.make(env(s), [r0]));
  await s.time.pass(10);
  mesh.relayToken(mesh.deviceId(), "t-short", s.time.now() / 1000 + 60);
  await s.time.pass(10);
  mesh.relook();
  await s.time.pass(10);
  assert.equal(bound.length, 2, "bound anew, its bind held");
  await s.time.pass(120_000);
  release!();
  await s.time.pass(100);
  assert.deepEqual(bound, [undefined, "t-short"]);
  assert.deepEqual(inserted.filter((i) => i.ep === 2).map((i) => i.what), [], "the run-out token not given again");
  await s.run(mesh.close());
});

// A pinned endpoint (a key of its own a relay, `pinnedKey`) carries the device endpoint's relay token handed on to it:
// the token, `~`, the device key's signature over what still.fail's relays check (`STATION_MESH.relayHandOn`), bound
// with it and given again as a new token comes.
sim("a pinned endpoint carries the relay token handed on to its own key", async (s) => {
  const relay = s.relay("https://p.relay.test/", { device: { ms: 10 }, station: { ms: 10 } });
  const station = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [relay], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(station.endpoint.online());
  const base = s.net.iroh({ relayControls: true });
  const binds: BindOptions[] = [];
  const inserted: { key: Uint8Array; url: string; token: string | undefined }[] = [];
  s.iroh = {
    bind: (o) => {
      binds.push(o);
      return Effect.map(base.bind(o), (ep) => {
        const ir = ep.insertRelay!.bind(ep);
        ep.insertRelay = (url, token) => {
          inserted.push({ key: o.secretKey, url, token });
          return ir(url, token);
        };
        return ep;
      });
    },
  };
  // (kept from a start before: on every endpoint from its first bind)
  const far = s.time.now() / 1000 + 30 * 86400;
  await s.run(s.host.storageSet(RELAY_TOKEN_KEY, toJsonBytes({ token: "h.p.s", expiresAt: far })));
  const mesh = await s.run(Mesh.make({ ...env(s), relayOnly: true }, [relay]));
  const handedOn = (key: Uint8Array, carried: string | undefined, token: string) => {
    const [said, signature] = (carried ?? "").split("~");
    assert.equal(said, token, carried);
    const message = new TextEncoder().encode(`stillfail-relay-delegate/1:${hex(ed25519.getPublicKey(key))}:${token}`);
    assert.ok(ed25519.verify(Buffer.from(signature!, "base64url"), message, ed25519.getPublicKey(binds[0]!.secretKey)), "signed by the device key");
  };
  const link = await s.run(mesh.link(station.id(), grants("ok", { n: 0 }), [], [DIRECT]));
  await s.run(link.admitted());
  // (the main endpoint, on the relay too, carries the token as it is)
  const main = (o: { secretKey: Uint8Array }) => hex(o.secretKey) === hex(binds[0]!.secretKey);
  assert.ok(binds.filter(main).every((o) => o.relayToken === "h.p.s"));
  const pinned = binds.filter((o) => !main(o) && o.relayUrls.length === 1 && o.relayUrls[0] === relay);
  assert.ok(pinned.length > 0, JSON.stringify(binds.map((o) => [o.relayUrls, o.relayOnly])));
  for (const o of pinned) handedOn(o.secretKey, o.relayToken, "h.p.s");
  mesh.relayToken(mesh.deviceId(), "h.p.t", far);
  await s.time.pass(10);
  const again = inserted.filter((i) => !main({ secretKey: i.key }));
  assert.ok(again.length > 0, JSON.stringify(inserted.map((i) => [i.url, i.token])));
  for (const i of again) {
    assert.equal(i.url, relay);
    handedOn(i.key, i.token, "h.p.t");
  }
  await s.run(mesh.close());
});

sim("long_same_network_wake_clears_dead_relays_and_restores_wake_hedges", async (s) => {
  const r1 = s.relay("https://r1.longwake.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.longwake.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1, r2], discovery: false, bindAddr: "127.0.0.1:0" });
  const st2 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1, r2], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());
  await s.settle(st2.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let blackholeSt2 = false;
  let blackholeSt1MainAndR1 = false;
  const r2DialStarts: number[] = [];
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const isMain = !o.relayOnly;
        const isR1 = o.relayOnly && o.relayUrls.length === 1 && o.relayUrls[0] === r1;
        const isR2 = o.relayOnly && o.relayUrls.length === 1 && o.relayUrls[0] === r2;
        const origConnect = ep.connect.bind(ep);
        return {
          ...ep,
          connect: (addr, alpn, extra, givenUp) => {
            if (isR2) r2DialStarts.push(s.time.now());
            const isSt2 = addr.id === st2.id();
            const isSt1 = addr.id === st1.id();
            if (isSt2 && blackholeSt2) return Effect.never;
            if (isSt1 && blackholeSt1MainAndR1 && (isMain || isR1)) return Effect.never;
            return Effect.map(origConnect(addr, alpn, extra, givenUp), (conn) =>
              isMain && isSt1
                ? {
                    ...conn,
                    openBi: () =>
                      blackholeSt1MainAndR1
                        ? Effect.never
                        : Effect.map(conn.openBi(), (bi) => ({
                            ...bi,
                            write: (data) => (blackholeSt1MainAndR1 ? Effect.void : bi.write(data)),
                            read: () => (blackholeSt1MainAndR1 ? Effect.never : bi.read()),
                          })),
                  }
                : conn,
            );
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(env(s), [r1, r2]));
  const link1 = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 }), [r1, r2]));
  await s.run(link1.admitted());

  // Simulate background Doze blackholing dials to st2 so pinned r1/r2 dials time out twice
  // and poison `#deadRelays` (4 min TTL) while st1 remains established on main.
  blackholeSt2 = true;
  const fail1 = s.run(Effect.result(mesh.link(st2.id(), grants("ok", { n: 0 }), [r1, r2], [DIRECT])));
  await s.time.pass(15_000);
  await fail1;
  const fail2 = s.run(Effect.result(mesh.link(st2.id(), grants("ok", { n: 0 }), [r1, r2], [DIRECT])));
  await s.time.pass(15_000);
  await fail2;
  assert.ok(mesh.current(st1.id()) !== null, "st1 should still have its pre-sleep link before wake");

  // Foreground returns after 60s on the SAME network (network=false, retry=false):
  // main and r1 are half-open/blackholed after sleep, while previously-poisoned r2 is reachable.
  blackholeSt1MainAndR1 = true;
  const beforeWakeR2 = r2DialStarts.length;
  s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
  await s.time.pass(6_000);

  // Because the same-network long wake cleared `#deadRelays`, Happy Eyeballs pinned wake hedge
  // MUST dial r2 and recover st1 instead of skipping r2 for 4 minutes.
  assert.ok(r2DialStarts.length > beforeWakeR2, "same-network long wake must clear #deadRelays so wake hedges dial r2");
  const cur1 = mesh.current(st1.id());
  assert.ok(cur1 !== null && cur1.usable() && cur1.pinned === r2, `expected st1 to recover via pinned r2 hedge, got cur1=${cur1 ? `usable=${cur1.usable()} pinned=${cur1.pinned}` : "null"}`);
  await s.run(mesh.close());
});

sim("long_wake_marks_wedged_main_stuck_after_dead_races_drop_and_rebinds", async (s) => {
  const r1 = s.relay("https://r1.stuckrace.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  const st2 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());
  await s.settle(st2.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let mainBindCount = 0;
  let wedgeFirstMain = false;
  const netChangeArgs: (boolean | undefined)[] = [];
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const idx = !o.relayOnly ? ++mainBindCount : 0;
        const origConnect = ep.connect.bind(ep);
        const origNetChange = ep.networkChange.bind(ep);
        return {
          ...ep,
          networkChange: (reconnectRelays?: boolean) => {
            if (idx === 1) netChangeArgs.push(reconnectRelays);
            return origNetChange(reconnectRelays);
          },
          connect: (addr, alpn, extra, givenUp) => {
            if (idx === 1 && wedgeFirstMain) return Effect.never;
            return Effect.map(origConnect(addr, alpn, extra, givenUp), (conn) =>
              idx === 1
                ? {
                    ...conn,
                    openBi: () =>
                      wedgeFirstMain
                        ? Effect.never
                        : Effect.map(conn.openBi(), (bi) => ({
                            ...bi,
                            write: (data) => (wedgeFirstMain ? Effect.void : bi.write(data)),
                            read: () => (wedgeFirstMain ? Effect.never : bi.read()),
                          })),
                  }
                : conn,
            );
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(env(s), [r1]));
  const l1 = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })));
  const l2 = await s.run(mesh.link(st2.id(), grants("ok", { n: 0 })));
  await s.run(l1.admitted());
  await s.run(l2.admitted());
  assert.equal(mainBindCount, 1);

  // First check: a 60s wake with open main links uses reconnectRelays=false (preserves healthy relays).
  s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
  await s.time.pass(500);
  assert.equal(Boolean(netChangeArgs.at(-1)), false, "60s wake with open links should not force reconnectRelays");

  // Now simulate long deep sleep (>= 10 min) where both pre-sleep links are dead AND main endpoint #1 is wedged.
  wedgeFirstMain = true;
  s.wakes.wake(new Wake(s.time.now(), 15 * 60_000, false, false));
  await s.time.pass(50);
  assert.equal(netChangeArgs.at(-1), true, ">=10 min long wake must pass reconnectRelays=true");

  // Wait for both `#race` calls to fail (`won = "neither"` -> `#dropIf` drops both dead links -> `#markStuck` fires).
  await s.time.pass(15_000);
  assert.equal(mesh.current(st1.id()), null, "dead st1 link must be dropped after failed race");
  assert.equal(mesh.current(st2.id()), null, "dead st2 link must be dropped after failed race");

  // Relay is reachable again, but main endpoint #1 itself remains permanently wedged (`wedgeFirstMain=true`).
  // Next `mesh.link()` MUST see `#stuck` and immediately `#rebind()` to main endpoint #2!
  const recovered = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })));
  await s.run(recovered.admitted());
  assert.equal(mainBindCount, 2, "main endpoint must rebind after all dead racing links drop with unanswered main timeout");
  await s.run(mesh.close());
});

sim("suspect_wake_with_zero_open_links_preserves_stuck_and_requests_relay_reconnect", async (s) => {
  const r1 = s.relay("https://r1.zerolinks.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let mainBindCount = 0;
  let wedgeFirstMain = true;
  const netChangeArgs: (boolean | undefined)[] = [];
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const idx = !o.relayOnly ? ++mainBindCount : 0;
        const origConnect = ep.connect.bind(ep);
        const origNetChange = ep.networkChange.bind(ep);
        return {
          ...ep,
          networkChange: (reconnectRelays?: boolean) => {
            if (idx === 1) netChangeArgs.push(reconnectRelays);
            return origNetChange(reconnectRelays);
          },
          connect: (addr, alpn, extra, givenUp) => {
            if (idx === 1 && wedgeFirstMain) return Effect.never;
            return Effect.map(origConnect(addr, alpn, extra, givenUp), (conn) =>
              idx === 1
                ? {
                    ...conn,
                    openBi: () =>
                      wedgeFirstMain
                        ? Effect.never
                        : Effect.map(conn.openBi(), (bi) => ({
                            ...bi,
                            write: (data) => (wedgeFirstMain ? Effect.void : bi.write(data)),
                            read: () => (wedgeFirstMain ? Effect.never : bi.read()),
                          })),
                  }
                : conn,
            );
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(env(s), [r1]));
  // Before any failure (#stuck is null), a short 60s same-network wake with 0 open links must NOT
  // tear down healthy pre-connected relays (reconnectRelays=false avoids unnecessary TLS churn),
  // while a >=10min sleep wake MUST request relay reconnect (reconnectRelays=true).
  s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
  await s.time.pass(50);
  assert.equal(Boolean(netChangeArgs.at(-1)), false, "non-stuck 60s same-network wake must not force reconnectRelays");
  s.wakes.wake(new Wake(s.time.now(), LONG_SLEEP_RECONNECT_RELAYS_MS, false, false));
  await s.time.pass(50);
  assert.equal(netChangeArgs.at(-1), true, ">=10min same-network wake must pass reconnectRelays=true");

  // Initial dial fails with OpeningTimeout while 0 links are open -> marks main endpoint #1 `#stuck`.
  const firstFail = s.run(Effect.result(mesh.link(st1.id(), grants("ok", { n: 0 }))));
  await s.time.pass(15_000);
  const res = await firstFail;
  assert.equal(res._tag, "Failure");
  assert.equal(mainBindCount, 1);

  // Now a 60s same-network wake arrives while already `#stuck` with 0 links open:
  // 1) must call `networkChange(true)` because `#stuck !== null && !#anyOpen()`,
  // 2) must preserve `#stuck` across `#wakeGen++` so the very next `mesh.link()` immediately rebinds!
  s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
  await s.time.pass(50);
  assert.equal(netChangeArgs.at(-1), true, "suspect wake while #stuck with 0 open links must pass reconnectRelays=true");

  const recovered = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })));
  await s.run(recovered.admitted());
  assert.equal(mainBindCount, 2, "preserved #stuck must immediately trigger #rebind on next link()");
  await s.run(mesh.close());
});

sim("targeted_wake_only_races_target_link_and_skips_other_pinned_relays", async (s) => {
  const r1 = s.relay("https://r1.scoped.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.scoped.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  const st2 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r2], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());
  await s.settle(st2.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  const dialsByPeer = new Map<string, number>();
  const pinnedNotified: string[] = [];
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const pinnedRelay = o.relayOnly && o.relayUrls && o.relayUrls.length === 1 ? o.relayUrls[0] : null;
        const origConnect = ep.connect.bind(ep);
        const origNetChange = ep.networkChange.bind(ep);
        return {
          ...ep,
          networkChange: (reconnectRelays?: boolean) => {
            if (pinnedRelay !== null) pinnedNotified.push(pinnedRelay);
            return origNetChange(reconnectRelays);
          },
          connect: (addr, alpn, extra, givenUp) => {
            const peer = typeof addr === "string" ? addr : addr.id;
            dialsByPeer.set(peer, (dialsByPeer.get(peer) ?? 0) + 1);
            return origConnect(addr, alpn, extra, givenUp);
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(env(s), [r1, r2]));
  try {
    const l1 = await s.run(mesh.link(st1.id(), grants("ok1", { n: 0 }), [r1]), 20_000);
    const l2 = await s.run(mesh.link(st2.id(), grants("ok2", { n: 0 }), [r2]), 20_000);
    await s.time.pass(TICK_MS * 2 + 200);
    assert.ok(l1.usable() && l2.usable());

    dialsByPeer.clear();
    pinnedNotified.length = 0;

    // Targeted long wake for st1 only: st1 races immediately, st2 is untouched, and r2's pinned endpoint is not notified.
    s.wakes.wake(new Wake(s.time.now(), LONG_SLEEP_RECONNECT_RELAYS_MS, false, false, st1.id()));
    await s.time.pass(50);
    assert.ok((dialsByPeer.get(st1.id()) ?? 0) >= 1, "target st1 must be raced");
    assert.equal(dialsByPeer.get(st2.id()) ?? 0, 0, "non-target st2 must not be raced");
    assert.equal(pinnedNotified.includes(r2), false, "non-target pinned relay r2 must not be notified");
  } finally {
    await s.run(mesh.close());
  }
});

sim("same_network_moderate_wake_gives_probe_head_start_before_dialling", async (s) => {
  const r1 = s.relay("https://r1.headstart.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let dials = 0;
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const origConnect = ep.connect.bind(ep);
        return {
          ...ep,
          connect: (addr, alpn, extra, givenUp) => {
            dials++;
            return origConnect(addr, alpn, extra, givenUp);
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(env(s), [r1]));
  try {
    const link = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })), 20_000);
    await s.time.pass(TICK_MS * 2 + 200);

    // 1. Healthy link on same-network moderate wake (60s < 10min): probe answers within head-start -> 0 dials.
    dials = 0;
    s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
    await s.time.pass(WAKE_PROBE_HEAD_START_MS + 100);
    assert.equal(dials, 0, "healthy link answering within probe head-start must start 0 dials");
    assert.equal(mesh.current(st1.id()), link, "existing healthy link must be kept");

    // 2. Network change (network=true): 0ms head-start -> replacement dial starts immediately.
    dials = 0;
    s.wakes.wake(new Wake(s.time.now(), 60_000, true, false));
    await s.time.pass(10);
    assert.ok(dials >= 1, "network=true wake must start replacement dial immediately without head-start");
    await s.time.pass(500);

    // 3. Long sleep (>=10min): 0ms head-start -> replacement dial starts immediately.
    dials = 0;
    s.wakes.wake(new Wake(s.time.now(), LONG_SLEEP_RECONNECT_RELAYS_MS, false, false));
    await s.time.pass(10);
    assert.ok(dials >= 1, "long-sleep wake must start replacement dial immediately without head-start");
    await s.time.pass(500);

    // 4. Blackholed link on same-network moderate wake: waits WAKE_PROBE_HEAD_START_MS, then starts dialling.
    dials = 0;
    s.net.down(r1, 2_000);
    s.wakes.wake(new Wake(s.time.now(), 60_000, false, false));
    await s.time.pass(50);
    assert.equal(dials, 0, "blackholed link still within probe head-start should not have dialled yet");
    await s.time.pass(WAKE_PROBE_HEAD_START_MS);
    assert.ok(dials >= 1, "blackholed link must start dialling right after WAKE_PROBE_HEAD_START_MS");
    await s.time.pass(2_500);
  } finally {
    await s.run(mesh.close());
  }
});

sim("meshEnv_gates_slow_backup_timing_by_beta_channel_and_env_override", async (s) => {
  const inner = { host: s.host, runner: s.runner, tracer: new Tracer(s.host, s.runner, 1, TRACES), wakes: s.wakes, data: { get: () => undefined } } as unknown as Inner;
  s.host.onTestChannel = false;
  assert.equal(meshEnv(inner, s.iroh).backupTiming, null, "stable channel disables slow backup timing");
  s.host.onTestChannel = true;
  assert.equal(meshEnv(inner, s.iroh).backupTiming, undefined, "beta channel enables slow backup timing by default");
  const prev = process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING;
  process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING = "1";
  try {
    assert.equal(meshEnv(inner, s.iroh).backupTiming, null, "env override disables slow backup timing on beta");
  } finally {
    if (prev === undefined) delete process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING;
    else process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING = prev;
  }
});

suite("mesh", { concurrency: true }, () => {
  for (const [name, options, body] of tests) register(name, options, body);
});
