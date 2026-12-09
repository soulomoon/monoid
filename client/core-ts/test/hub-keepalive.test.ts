// The Hub WebSocket's keepalive on a TestClock (hub-wire.ts `#keepalive`, 1:1 with hub_wire.pion `heartbeat_k`): a
// wake that comes late (a tab in the background, the machine asleep) never closes a healthy socket on its silence
// alone; it sends a probe, and only two wakes in a row with nothing heard (the second HUB_PROBE_GRACE_MS after the
// first) give it up. No wake judges anything before the Hub's welcome; HUB_HANDSHAKE_MS bounds the handshake alone.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO } from "../../../shared/hub-stream-frame.ts";
import { Effect, Queue } from "effect";
import { Bridge, BridgeHost, type Native } from "../src/hosts/bridge.ts";
import { HostError } from "../src/error.ts";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HUB_HANDSHAKE_MS, HUB_PING_MS, HUB_PROBE_GRACE_MS, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { StationsSync } from "../src/station/sync.ts";
import type { StationWire } from "../src/station/wire.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { Wake } from "../src/wake.ts";

const WS = "workspace";
const URL = "ws://127.0.0.1/v1/hub/ws";
const ST = new StationAddr(WS, "station");
const KEY = makeClientHubPqKey(new Uint8Array(32));

/// A Hub that answers the handshake (unless `welcome` is false) and, while `pongs`, every ping; what the client sent.
function hub(t: import("node:test").TestContext, opts: { overviewOpenAckMs?: number; firstOpenStalls?: boolean; resetMs?: number; welcome?: boolean; holdPingWrite?: boolean; failPing?: boolean; openMs?: number; credentialMs?: number; refreshMs?: number; holdMade?: boolean; fallback?: boolean } = {}) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  const state = { pongs: true, welcome: opts.welcome !== false, dials: 0, released: 0, fallbacks: 0, opens: 0, sent: [] as Record<string, unknown>[], inbox: null as Queue.Queue<WsFrame | null> | null };
  const tell = (frame: object) => { if (state.inbox !== null) Queue.offerUnsafe(state.inbox, JSON.stringify(frame)); };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    state.dials++;
    if (opts.firstOpenStalls && state.dials === 1) yield* Effect.never;
    if (opts.openMs) yield* Effect.sleep(opts.openMs);
    yield* Effect.addFinalizer(() => Effect.sync(() => { state.released++; }));
    const inbox = yield* Queue.unbounded<WsFrame | null>();
    state.inbox = inbox;
    Queue.offerUnsafe(inbox, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(inbox),
      send: (frame: WsFrame) => opts.overviewOpenAckMs !== undefined && typeof frame !== "string" && decodeHubStream(frame)?.kind === "OPEN"
        ? Effect.gen(function* () {
          const req = decodeHubStream(frame);
          if (req?.kind !== "OPEN") return;
          state.opens++;
          Queue.offerUnsafe(inbox, encodeHubStream({ kind: "RES", id: req.id, flags: FLAG_FIN,
            meta: { status: 200, headers: [] }, body: new TextEncoder().encode("from-station") }));
          yield* Effect.sleep(opts.overviewOpenAckMs!);
        })
        : opts.resetMs && typeof frame !== "string" && decodeHubStream(frame)?.kind === "RST"
        ? Effect.sleep(opts.resetMs)
        : opts.failPing && typeof frame === "string" && JSON.parse(frame).type === "ping"
        ? Effect.fail(new HostError("websocket outgoing queue full"))
        : opts.holdPingWrite && typeof frame === "string" && JSON.parse(frame).type === "ping" ? Effect.never : Effect.sync(() => {
        if (typeof frame !== "string") {
          const req = decodeHubStream(frame);
          if (req?.kind === "OPEN") {
            state.opens++;
            if (opts.holdMade || (opts.refreshMs && state.opens === 1)) {
              Queue.offerUnsafe(inbox, encodeHubStream({ kind: "RES", id: req.id,
                flags: opts.holdMade ? FLAG_SSE_PRIO : FLAG_FIN,
                meta: { status: opts.holdMade ? 200 : 401, headers: [] }, body: new Uint8Array() }));
            }
          }
          return;
        }
        const msg = JSON.parse(frame) as Record<string, unknown>;
        state.sent.push(msg);
        if (msg.type === "hello" && state.welcome) Queue.offerUnsafe(inbox, JSON.stringify({ type: "welcome", caps: ["streams-v1"] }));
        if (msg.type === "client.stations") {
          Queue.offerUnsafe(inbox, JSON.stringify({ type: "client.stations.ok", id: msg.id, workspace: WS, stations: opts.holdMade ? Array.from({ length: 9 }, (_, i) => ({ station: "station" + i, status: "online" })) : [{ station: "station", status: "online" }] }));
        }
        if (msg.type === "ping" && state.pongs) Queue.offerUnsafe(inbox, JSON.stringify({ type: "pong", id: msg.id }));
      }),
    };
  });
  const viaIroh: StationWire = { request: (_st, req) => opts.fallback ? Effect.sync(() => {
    state.fallbacks++;
    return { status: 200, headers: [] as [string, string][], via: req.path === "/events" ? "iroh" : null, body: { take: req.path === "/events" ? Effect.never : Effect.succeed(null) } };
  }) : Effect.die("no iroh in this test") };
  const wire = new HubStationWire(viaIroh, {
    host, runner,
    hubFor: () => ({ url: URL, fallback: opts.fallback ?? false }),
    ...(opts.credentialMs ? { fetchCredential: (_ws: string, _device: string, fresh: boolean) => Effect.as(Effect.sleep(fresh ? opts.refreshMs ?? 0 : opts.credentialMs!), fresh ? "renewed" : "credential") } : {}),
    pqKey: KEY, credential: () => undefined,
  });
  t.after(() => wire.closeAll());
  const pings = () => state.sent.filter((m) => m.type === "ping").length;
  const online = () => wire.hubStatus(WS)?.online === true;
  return { host, runner, wire, state, tell, pings, online };
}

async function connected(h: ReturnType<typeof hub>): Promise<void> {
  h.runner.fork(Effect.ignore(h.wire.hubOnline(ST)));
  assert.ok(await h.host.time.passUntil(1_000, h.online), "the Hub handshake completes");
}

/// A wake that comes `late` ms after it was due: the machine's clock (`monotonicMs`) runs on by that much first.
async function lateWake(h: ReturnType<typeof hub>, ms: number, late: number): Promise<void> {
  h.host.advance(late);
  await h.host.time.pass(ms);
}

for (const late of [35_000, 65_000]) {
  test(`a keepalive wake ${(HUB_PING_MS + late) / 1000}s after the last frame sends a probe and keeps the socket`, async (t) => {
    const h = hub(t);
    h.state.pongs = false;
    await connected(h);
    const before = h.pings();
    await lateWake(h, HUB_PING_MS, late);
    assert.equal(h.online(), true, "a late wake alone never closes a healthy socket");
    assert.equal(h.state.dials, 1);
    assert.equal(h.pings(), before + 1, "it sends a probe ping instead");
  });
}

test("a pong to the probe keeps the socket for good", async (t) => {
  const h = hub(t);
  await connected(h);
  for (let i = 0; i < 6; i++) await lateWake(h, HUB_PING_MS, 65_000);
  assert.equal(h.online(), true);
  assert.equal(h.state.dials, 1);
  assert.equal(h.pings(), 6, "one probe a wake, each answered");
});

test("inbound-only frames do not mask an outbound-dead socket, while a matching pong clears suspicion", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  await h.host.time.pass(HUB_PING_MS); // probe 1, unanswered
  await h.host.time.pass(HUB_PING_MS); // probe 2: suspect, the grace window
  assert.equal(h.pings(), 2);
  assert.equal(h.online(), true);
  // Inbound-only server push does not prove outbound works; matching pong does.
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await flush();
  assert.equal(h.wire.hubAlive(ST), false, "inbound-only frame must not clear suspicion");
  const lastPing = h.state.sent.filter((m) => m.type === "ping").at(-1);
  h.tell({ type: "pong", id: lastPing?.id });
  await h.host.time.pass(HUB_PROBE_GRACE_MS);
  assert.equal(h.online(), true, "matching pong within grace keeps socket alive");
  assert.equal(h.pings(), 3, "a fresh probe, at the normal interval after it");
  await h.host.time.pass(HUB_PING_MS - HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.pings(), 3);
});

test("asymmetric half-dead socket: continuous inbound frames without pong still closes after grace", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  await h.host.time.pass(HUB_PING_MS); // probe 1, unanswered
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await h.host.time.pass(HUB_PING_MS); // probe 2: suspect despite inbound traffic
  assert.equal(h.online(), true);
  assert.equal(h.wire.hubAlive(ST), false);
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 2 });
  await h.host.time.pass(HUB_PROBE_GRACE_MS);
  assert.equal(h.online(), false, "half-dead outbound socket must close after grace despite inbound frames");
});

test("two wakes in a row with nothing heard give the socket up, the second HUB_PROBE_GRACE_MS after the first", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  await h.host.time.pass(HUB_PING_MS); // probe sent
  assert.equal(h.pings(), 1);
  await h.host.time.pass(HUB_PING_MS); // unanswered for a whole wake: suspect, probe again
  assert.equal(h.online(), true, "one unanswered wake is only a suspicion");
  assert.equal(h.pings(), 2);
  await h.host.time.pass(HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.online(), true);
  await h.host.time.pass(1);
  assert.equal(h.online(), false, "still nothing heard after the grace: hub_down");
  assert.equal(h.pings(), 2, "no third probe");
});

test("no probe and no judgement before the welcome; the handshake alone is bounded by HUB_HANDSHAKE_MS", async (t) => {
  const h = hub(t, { welcome: false });
  h.runner.fork(Effect.ignore(h.wire.hubOnline(ST)));
  await flush();
  assert.equal(h.state.dials, 1);
  assert.ok(h.state.sent.some((m) => m.type === "hello"));
  await h.host.time.pass(HUB_HANDSHAKE_MS - 10);
  assert.equal(h.pings(), 0, "no probe while the handshake goes on");
  assert.equal(h.wire.hubStatus(WS)?.reconnecting, true, "the handshake is still under way");
  await h.host.time.pass(20);
  assert.equal(h.pings(), 0);
  assert.equal(h.wire.hubStatus(WS)?.reconnecting, false, "the handshake given up at its deadline");
});

test("the Hub is alive for a stream it carries (`hubAlive`) while healthy or a probe is out, not once suspect; matching pong brings it back", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  assert.equal(h.wire.hubAlive(ST), false, "no socket yet");
  await connected(h);
  assert.equal(h.wire.hubAlive(ST), true, "welcomed, the station on its roster");
  assert.equal(h.wire.hubAlive(new StationAddr(WS, "other")), false, "a station not on its roster");
  await h.host.time.pass(HUB_PING_MS); // probe 1 out
  assert.equal(h.wire.hubAlive(ST), true, "a probe out is no suspicion yet");
  await h.host.time.pass(HUB_PING_MS); // probe 1 unanswered a whole wake: suspect
  assert.equal(h.online(), true);
  assert.equal(h.wire.hubAlive(ST), false, "under suspicion: what a stream it carries may have missed is read");
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await flush();
  assert.equal(h.wire.hubAlive(ST), false, "inbound-only frame leaves socket under suspicion");
  const lastPing = h.state.sent.filter((m) => m.type === "ping").at(-1);
  h.tell({ type: "pong", id: lastPing?.id });
  await flush();
  assert.equal(h.wire.hubAlive(ST), true, "matching pong proves round-trip and clears suspicion");
});

test("a pending ping write cannot suspend the Hub watchdog", async (t) => {
  const h = hub(t, { holdPingWrite: true });
  await connected(h);
  await h.host.time.pass(HUB_PING_MS);
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await h.host.time.pass(420_000, 5_000);
  assert.equal(h.online(), false);
});

test("a pong without the outstanding probe ID leaves the link suspect", async (t) => {
  const h = hub(t);
  await connected(h);
  h.state.pongs = false;
  await h.host.time.pass(HUB_PING_MS);
  await h.host.time.pass(HUB_PING_MS);
  assert.equal(h.wire.hubAlive(ST), false);
  h.tell({ type: "pong", id: "" });
  await flush();
  assert.equal(h.wire.hubAlive(ST), false);
});

test("ping send failure releases the acquired WebSocket", async (t) => {
  const h = hub(t, { failPing: true });
  await connected(h);
  await h.host.time.pass(HUB_PING_MS);
  await flush();
  assert.equal(h.online(), false);
  assert.equal(h.state.released, 1, "offline transport must release its acquired socket");
});

test("cold thumbnail opens P2P inside the file head budget", async (t) => {
  const h = hub(t, { openMs: 17_000, credentialMs: 17_000, fallback: true });
  const head = { method: "GET", path: "/admin/api/sessions/k/files?name=thumb&thumb=1", headers: [] };
  const read = h.runner.run(Effect.scoped(h.wire.request(ST, head, new Uint8Array())).pipe(Effect.timeoutOption(60_000)));
  await h.host.time.pass(61_000, 1000);
  const reply = await read;
  assert.equal(h.state.fallbacks, 1, "instant P2P fallback reached before public file head deadline");
  assert.equal(reply._tag, "Some");
});

test("credential renewal shares the thumbnail's first Hub deadline", async (t) => {
  const h = hub(t, { openMs: 17_000, credentialMs: 10_000, refreshMs: 13_000, fallback: true });
  const req = { method: "GET", path: "/admin/api/sessions/k/files?name=thumb&thumb=1", headers: [] };
  const read = h.runner.run(Effect.scoped(h.wire.request(ST, req, new Uint8Array())).pipe(Effect.timeoutOption(60_000)));
  await h.host.time.pass(61_000, 1000);
  const reply = await read;
  assert.equal(h.state.fallbacks, 1, "a 401 and refresh must not consume the P2P fallback window");
  assert.equal(reply._tag, "Some");
});

test("a ninth cold stream falls back to P2P when eight snapshots are stalled", async (t) => {
  const h = hub(t, { holdMade: true, fallback: true });
  await connected(h);
  const req = { method: "GET", path: "/admin/api/events", headers: [] };
  for (let i = 0; i < 8; i++) {
    h.runner.fork(Effect.scoped(h.wire.request(new StationAddr(WS, "station" + i), req, new Uint8Array()).pipe(Effect.andThen(Effect.never))));
  }
  await flush();
  assert.equal(h.state.opens, 8);
  const ninth = h.runner.run(Effect.scoped(h.wire.request(new StationAddr(WS, "station8"), req, new Uint8Array())).pipe(Effect.timeoutOption(60_000)));
  await h.host.time.pass(61_000, 1000);
  const reply = await ninth;
  assert.equal(h.state.fallbacks, 1, "ninth request must fall back inside head budget when cold gate is full");
  assert.equal(reply._tag, "Some");
});

test("r5 P1-2: pending reset write leaves the thumbnail its P2P fallback time", async (t) => {
  const h = hub(t, { resetMs: 45_000, fallback: true });
  await connected(h);
  const req = { method: "GET", path: "/admin/api/sessions/k/files?name=thumb&thumb=1", headers: [] };
  const read = h.runner.run(Effect.scoped(h.wire.request(ST, req, new Uint8Array())).pipe(Effect.timeoutOption(60_000)));
  await h.host.time.pass(61_000, 1000);
  const atDeadline = h.state.fallbacks;
  await h.host.time.pass(30_000, 1000);
  const result = await read;
  assert.ok(result._tag === "Some" && atDeadline === 1, JSON.stringify({ atDeadline, result: result._tag }));
});

test("r5 P1-3: a stalled first websocket upgrade allows the next generation to dial", async (t) => {
  const h = hub(t, { firstOpenStalls: true, fallback: true });
  const req = { method: "GET", path: "/admin/api/events", headers: [] };
  h.runner.fork(Effect.scoped(h.wire.request(ST, req, new Uint8Array()).pipe(Effect.andThen(Effect.never))));
  await h.host.time.pass(120_000, 1000);
  assert.ok(h.state.fallbacks > 0, "the P2P fallback stream is installed");
  assert.ok(h.state.dials >= 2 && h.online(), JSON.stringify({ dials: h.state.dials, online: h.online() }));
});

test("r5 P2-8: a probe sent just before the normal wake gets time for its pong", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  await h.host.time.pass(19_800, 100);
  const req = { method: "GET", path: "/admin/api/sessions/k/files?name=thumb&thumb=1", headers: [] };
  h.runner.fork(Effect.scoped(h.wire.request(ST, req, new Uint8Array())));
  await h.host.time.pass(10_000, 100);
  h.state.pongs = false;
  await h.host.time.pass(20_100, 100);
  const early = h.state.sent.filter((m) => m.type === "ping").at(-1);
  assert.equal(h.state.fallbacks, 1);
  assert.equal(h.pings(), 2, "regular 25s ping and the early probe");
  await h.host.time.pass(1_000, 100);
  h.tell({ type: "pong", id: early?.id });
  await flush();
  assert.equal(h.wire.hubAlive(ST), true, "matching pong one second after early probe");
});

test("r6 P2-6: native BridgeHost releases generation at upgrade deadline and closes late orphaned handle", async (t) => {
  const h = hub(t, { fallback: true });
  const opens: number[] = [];
  const closedHandles: number[] = [];
  const native = {
    call(id: number, op: string, json?: string) {
      if (op === "ws.open") opens.push(id);
      if (op === "ws.close" && json) closedHandles.push(JSON.parse(json).id);
    },
    callSync() { return "{}"; },
  } as unknown as Native;
  const bridge = new Bridge(native);
  const host = new BridgeHost(bridge, "", false);
  Object.assign(h.host, { websocketDuplex: host.websocketDuplex.bind(host) });
  h.runner.fork(h.wire.hubOnline(ST));
  await h.host.time.pass(HUB_HANDSHAKE_MS + 1_000, 500);
  h.runner.fork(h.wire.hubOnline(ST));
  await h.host.time.pass(1_000, 500);
  const beforeShellTimeout = opens.length;
  bridge.complete(opens[0]!, JSON.stringify({ id: 99 }), null, null);
  for (const id of opens.slice(1)) bridge.complete(id, null, "test socket open ended", null);
  await h.host.time.pass(200);
  assert.ok(beforeShellTimeout >= 2, JSON.stringify({ opensAt12Seconds: beforeShellTimeout }));
  assert.deepEqual(closedHandles, [99], "late orphaned ws.open handle must be closed immediately");
});

for (const delay of [0, 45_000]) test(`review R19 an overview already returned by the station is delivered with OPEN acknowledged at ${delay}ms`, async (t) => {
  const h = hub(t, { overviewOpenAckMs: delay, fallback: true });
  await connected(h);
  const req = { method: "GET", path: "/admin/api/overview", headers: [] };
  const result = h.runner.run(Effect.scoped(Effect.gen(function* () {
    const response = yield* h.wire.request(ST, req, new Uint8Array());
    const bytes = yield* response.body.take;
    return { via: response.via, text: bytes ? new TextDecoder().decode(bytes) : "" };
  })));
  await h.host.time.pass(50_000, 500);
  const actual = await result;
  assert.deepEqual({ ...actual, fallbacks: h.state.fallbacks }, { via: "hub", text: "from-station", fallbacks: 0 });
});

test("noteWake(checks) interrupts the idle keepalive sleep to probe at once and closes after HUB_PROBE_GRACE_MS if silent", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  assert.equal(h.pings(), 0);
  // Foreground/wake check while socket is silent: probes immediately instead of waiting HUB_PING_MS.
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.pings(), 1, "checks wake sends a probe ping immediately");
  assert.equal(h.online(), true);
  await h.host.time.pass(HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.online(), true, "stays online until HUB_PROBE_GRACE_MS elapses");
  await h.host.time.pass(1);
  assert.equal(h.online(), false, "silent socket closes after HUB_PROBE_GRACE_MS instead of 55s");
});

test("noteWake(checks) keeps the socket when a pong arrives within HUB_PROBE_GRACE_MS (while inbound-only life does not)", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.pings(), 1);
  const pingId = [...h.state.sent].reverse().find((m) => m.type === "ping")?.id;
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 2 });
  h.tell({ type: "pong", id: pingId });
  await h.host.time.pass(HUB_PROBE_GRACE_MS);
  assert.equal(h.online(), true, "pong heard inside grace clears wake probe suspicion");
});

test("noteWake(suspect) tears down a half-open Hub socket immediately on network change and redials", async (t) => {
  const h = hub(t);
  await connected(h);
  assert.equal(h.online(), true);
  assert.equal(h.state.dials, 1);
  // Hold the redial's welcome so we observe the immediate teardown + fresh dial cleanly.
  h.state.welcome = false;
  h.wire.noteWake(true, false);
  assert.equal(h.online(), false, "suspect wake closes stale Hub socket synchronously");
  assert.ok(await h.host.time.passUntil(1_000, () => h.state.dials === 2), "suspect wake immediately redials a fresh Hub socket");
});

test("Sync.onWake after >=30s away probes the Hub WebSocket without closing a healthy socket; network switch resets immediately", async (t) => {
  const h = hub(t);
  await connected(h);
  assert.equal(h.state.dials, 1);
  assert.equal(h.pings(), 0);
  const sync = new StationsSync(
    {
      host: h.host,
      runner: h.runner,
      tracer: { always: () => ({ set: () => {}, end: () => {} }) },
      data: { onLogChange: () => {} },
      store: { authGen: { onBoundary: () => {}, onWorkspaceDigestSeeded: () => {} } },
      scheduler: {},
    } as never,
    h.wire,
  );
  // 1) Long background away (31s > STREAM_AWAY_MS) without network change: probe immediately, keep healthy socket open.
  sync.onWake(new Wake(h.host.monotonicMs(), 31_000, false, false));
  await flush();
  assert.equal(h.pings(), 1, "away >= 30s wake sends a liveness probe");
  assert.equal(h.state.dials, 1, "healthy Hub socket is not torn down on away silence alone");
  assert.equal(h.online(), true);
  // 2) Explicit network change resets synchronously and redials immediately.
  h.state.welcome = false;
  sync.onWake(new Wake(h.host.monotonicMs(), 0, true, false));
  assert.equal(h.online(), false, "network switch closes stale Hub socket synchronously");
  assert.ok(await h.host.time.passUntil(1_000, () => h.state.dials === 2), "network switch redials immediately");
});

test("noteWake(suspect) with an active fallback stream stops retry after close so it does not overlap direct redial", async (t) => {
  const h = hub(t, { welcome: false, fallback: true });
  const stream = h.runner.fork(Effect.scoped(Effect.andThen(h.wire.request(ST, { method: "GET", path: "/events", headers: [] }, new Uint8Array(0)), Effect.never)));
  t.after(() => h.runner.interrupt(stream));
  // Initial handshake times out -> falls back to viaIroh stream with active reconnect() scope (#fallbacks > 0).
  await h.host.time.pass(HUB_HANDSHAKE_MS + 100);
  const dialsBefore = h.state.dials;
  // Network switch while fallback retry is armed: closes & stops retry, then forks one direct redial.
  h.wire.noteWake(true, false);
  await h.host.time.pass(1_500);
  assert.equal(h.state.dials, dialsBefore + 1, "only one direct redial ran while handshake was in flight");
});
