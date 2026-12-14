// The Hub WebSocket's keepalive on a TestClock (hub-wire.ts `#keepalive`, 1:1 with hub_wire.pion `heartbeat_k`): a
// wake that comes late (a tab in the background, the machine asleep) never closes a healthy socket on its silence
// alone; it sends a probe, and only two wakes in a row with nothing heard (the second HUB_PROBE_GRACE_MS after the
// first) give it up. No wake judges anything before the Hub's welcome; HUB_HANDSHAKE_MS bounds the handshake alone.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, HUB_RESET, type HubStreamFrame } from "../../../shared/hub-stream-frame.ts";
import { Deferred, Effect, Queue } from "effect";
import { Bridge, BridgeHost, type Native } from "../src/hosts/bridge.ts";
import { HostError } from "../src/error.ts";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import {
  HUB_HANDSHAKE_MS, HUB_PING_MS, HUB_PROBE_GRACE_MS, HUB_REQ_TIMEOUT_MS, HUB_RETURN_MOST_MS, HUB_RETURN_MS, HubStationWire,
  hubReturnDelayMs, makeClientHubPqKey,
} from "../src/station/hub-wire.ts";
import { HUB_BYPASS, HUB_FALLBACK_CODE } from "../src/station/requests.ts";
import { StationsSync } from "../src/station/sync.ts";
import type { StationWire, WireReply } from "../src/station/wire.ts";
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
  const state = {
    // `down`: every dial is refused at once, as a Hub out of reach is
    pongs: true, welcome: opts.welcome !== false, down: false, dials: 0, released: 0, fallbacks: 0, opens: 0, sent: [] as Record<string, unknown>[],
    inbox: null as Queue.Queue<WsFrame | null> | null,
    // each OPEN the Hub was sent, and each `/events` stream on the P2P link: why the Hub handed it there, its end to give
    openFrames: [] as Extract<HubStreamFrame, { kind: "OPEN" }>[],
    p2p: [] as { code: string | undefined; end: Deferred.Deferred<null> }[],
  };
  const tell = (frame: object) => { if (state.inbox !== null) Queue.offerUnsafe(state.inbox, JSON.stringify(frame)); };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    state.dials++;
    if (state.down) return yield* Effect.fail(new HostError("connection refused"));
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
            state.openFrames.push(req);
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
    const events = req.path.split("?", 1)[0] === "/events";
    const end = Deferred.makeUnsafe<null>();
    if (events) state.p2p.push({ code: req.headers.find(([key]) => key === HUB_FALLBACK_CODE)?.[1], end });
    return { status: 200, headers: [] as [string, string][], via: events ? "iroh" : null, body: { take: events ? Deferred.await(end) : Effect.succeed(null) } };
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

test("noteWake(checks) with the Hub down dials at once instead of waiting out a backoff grown while away, the backoff begun anew", async (t) => {
  const h = hub(t, { fallback: true });
  h.state.down = true;
  const stream = h.runner.fork(Effect.scoped(Effect.andThen(h.wire.request(ST, { method: "GET", path: "/events", headers: [] }, new Uint8Array(0)), Effect.never)));
  t.after(() => h.runner.interrupt(stream));
  // Away: the retry's backoff grows to HUB_REQ_TIMEOUT_MS (dials at 1, 3, 7, 15, 31, 61 s; the next at 91 s).
  await h.host.time.pass(76_000);
  const away = h.state.dials;
  assert.ok(away >= 6, `the retry dialled ${away} times while away`);
  // Back in front, the Hub still down: one dial at once, the next 1 s after, not 15 s.
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.state.dials, away + 1, "the wake dials at once");
  await h.host.time.pass(999);
  assert.equal(h.state.dials, away + 1);
  await h.host.time.pass(1);
  assert.equal(h.state.dials, away + 2, "the backoff begins anew at 1 s");
  // The Hub back: a wake reaches it within one round trip.
  h.state.down = false;
  h.wire.noteWake(false, true);
  assert.ok(await h.host.time.passUntil(100, h.online), "online without waiting the backoff");
});

test("noteWake(checks) gives up a handshake begun before the device went away and dials again at once", async (t) => {
  const h = hub(t, { welcome: false });
  h.runner.fork(Effect.ignore(h.wire.hubOnline(ST)));
  await h.host.time.pass(3_000);
  assert.equal(h.state.dials, 1, "a dial, its welcome not come");
  h.state.welcome = true;
  // Away 5 s: the dial began 3 s ago, after the device went away, and is left to its own deadline.
  h.wire.noteWake(false, true, 5_000);
  await flush();
  assert.equal(h.state.dials, 1, "a handshake begun since is kept");
  // Away 1 s: the dial began before, so it is given up and dialled again at once.
  h.wire.noteWake(false, true, 1_000);
  assert.ok(await h.host.time.passUntil(100, h.online), "online without waiting HUB_HANDSHAKE_MS");
  assert.equal(h.state.dials, 2);
});

test("a socket a wake's probe finds dead is dialled again at once, not after a backoff", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  openEvents(h, "/events?since=5");
  await flush();
  h.state.pongs = false;
  h.wire.noteWake(false, true);
  await flush();
  await h.host.time.pass(HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.state.dials, 1, "kept inside the probe's grace");
  // The unanswered probe lets the socket go at the grace's end, and the same instant dials again (not 1 s on).
  await h.host.time.pass(1);
  assert.equal(h.state.dials, 2, "dialled again at once");
  assert.ok(await h.host.time.passUntil(100, h.online));
});

// ── A probe's grace while a burst comes down (`#keepalive` `HUB_PROBE_BUSY_BYTES`, hub_keepalive_test.pion) ──
//
// A socket busy carrying a burst can hold its `pong` behind it. While each HUB_PROBE_GRACE_MS brings
// HUB_PROBE_BUSY_BYTES, a probe under suspicion waits one grace more, never past HUB_PING_MS from it; drips alone and
// a burst that stopped give the socket up as before.

/// A second at a time for `ms`: `bytes` come down (a frame no one reads), the probe's `pong` at `pong.after`; when the
/// socket closed (ms from the start), or -1.
async function busy(h: ReturnType<typeof hub>, ms: number, bytes: number, pong?: { after: number; id: unknown }): Promise<number> {
  const from = h.host.monotonicMs();
  for (let at = 0; at < ms; at += 1_000) {
    if (pong !== undefined && at === pong.after) h.tell({ type: "pong", id: pong.id });
    if (bytes > 0) h.tell({ type: "replayed", pad: "x".repeat(bytes) });
    await h.host.time.pass(1_000, 250);
    if (!h.online()) return h.host.monotonicMs() - from;
  }
  return -1;
}

const BURST = 100_000; // a second's worth of a burst: 500 KB a grace, as sockets given up 2026-12-10 carried
const DRIP = 214; // a `client.life` a second

function lastPingId(h: ReturnType<typeof hub>): unknown {
  return h.state.sent.filter((m) => m.type === "ping").at(-1)?.id;
}

/// Connected, its first probe unanswered a whole wake: under suspicion, the second probe just sent.
async function suspected(h: ReturnType<typeof hub>, bytes: number): Promise<void> {
  h.state.pongs = false;
  await connected(h);
  assert.equal(await busy(h, 2 * HUB_PING_MS, bytes), -1);
  assert.equal(h.pings(), 2);
  assert.equal(h.wire.hubAlive(ST), false, "under suspicion");
}

for (const delay of [8_000, 20_000]) {
  test(`a probe under suspicion answered ${delay / 1000}s late behind a burst keeps the socket`, async (t) => {
    const h = hub(t);
    await suspected(h, BURST);
    const closed = await busy(h, delay + 2_000, BURST, { after: delay, id: lastPingId(h) });
    assert.equal(closed, -1, `let go of ${closed} ms after its probe, its pong on the way`);
    assert.equal(h.wire.hubAlive(ST), true, "the round trip clears the suspicion");
    assert.equal(h.state.dials, 1);
  });

  test(`a missed head's probe answered ${delay / 1000}s late behind a burst keeps the socket`, async (t) => {
    const h = hub(t);
    await connected(h);
    h.state.pongs = false;
    h.runner.fork(Effect.ignore(Effect.scoped(h.wire.request(ST, { method: "GET", path: "/overview", headers: [] }, new Uint8Array(0)))));
    assert.equal(await busy(h, HUB_REQ_TIMEOUT_MS, BURST), -1);
    assert.equal(h.wire.hubAlive(ST), false, "the missed head put the socket under suspicion");
    const closed = await busy(h, delay + 2_000, BURST, { after: delay - 1_000, id: lastPingId(h) });
    assert.equal(closed, -1, `let go of ${closed} ms after the head's deadline, its pong on the way`);
    assert.equal(h.wire.hubAlive(ST), true);
    assert.equal(h.state.dials, 1);
  });

  test(`a wake's probe answered ${delay / 1000}s late behind a burst keeps the socket`, async (t) => {
    const h = hub(t);
    h.state.pongs = false;
    await connected(h);
    h.wire.noteWake(false, true);
    await flush();
    const closed = await busy(h, delay + 2_000, BURST, { after: delay, id: lastPingId(h) });
    assert.equal(closed, -1, `let go of ${closed} ms after its probe, its pong on the way`);
    assert.equal(h.wire.hubAlive(ST), true);
  });
}

test("a probe under suspicion with only drips coming down gives the socket up after HUB_PROBE_GRACE_MS, as before", async (t) => {
  const h = hub(t);
  await suspected(h, DRIP);
  const closed = await busy(h, HUB_PING_MS, DRIP);
  assert.ok(closed > 0 && closed <= HUB_PROBE_GRACE_MS + 250, `let go of ${closed} ms after its probe`);
});

test("a burst that never brings the round trip holds a probe HUB_PING_MS at most", async (t) => {
  const h = hub(t);
  await suspected(h, BURST);
  const closed = await busy(h, 2 * HUB_PING_MS, BURST);
  assert.ok(closed > HUB_PING_MS - HUB_PROBE_GRACE_MS && closed <= HUB_PING_MS + 250, `let go of ${closed} ms after its probe`);
});

test("a socket a burst held its probe for, let go of at last, is dialled again at once, as one given up after its grace alone", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  openEvents(h, "/events?since=5");
  await flush();
  h.state.pongs = false;
  h.wire.noteWake(false, true);
  await flush();
  // (the redial comes in the same turn as the socket is let go of: what is seen is the second dial)
  const from = h.host.monotonicMs();
  for (let at = 0; at < 2 * HUB_PING_MS && h.state.dials === 1; at += 1_000) {
    h.tell({ type: "replayed", pad: "x".repeat(BURST) });
    await h.host.time.pass(1_000, 250);
  }
  const redialed = h.host.monotonicMs() - from;
  assert.equal(h.state.dials, 2, "dialled again");
  assert.ok(redialed > HUB_PING_MS - HUB_PROBE_GRACE_MS && redialed <= HUB_PING_MS + 1_000, `dialled again ${redialed} ms after its probe, at its bound`);
});

for (const stop of [10_000, 12_000]) test(`a burst that stops ${stop / 1000}s after the probe gives the socket up at the end of the grace it stopped in or the next`, async (t) => {
  const h = hub(t);
  await suspected(h, BURST);
  assert.equal(await busy(h, stop, BURST), -1, "held while the burst comes");
  const closed = await busy(h, HUB_PING_MS, 0);
  // (judged a grace at a time: a grace the burst still filled holds it one grace more)
  const most = stop % HUB_PROBE_GRACE_MS === 0 ? HUB_PROBE_GRACE_MS : 2 * HUB_PROBE_GRACE_MS - stop % HUB_PROBE_GRACE_MS;
  assert.ok(closed > 0 && closed <= most + 250 && stop + closed < HUB_PING_MS, `let go of ${closed} ms after the burst stopped`);
});

test("a half-dead socket whose downstream still bursts is let go of within its missed head's deadline and one keepalive", async (t) => {
  const h = hub(t);
  await connected(h);
  h.state.pongs = false;
  const asked = h.host.monotonicMs();
  h.runner.fork(Effect.ignore(Effect.scoped(h.wire.request(ST, { method: "GET", path: "/overview", headers: [] }, new Uint8Array(0)))));
  const closed = await busy(h, 2 * HUB_REQ_TIMEOUT_MS + HUB_PING_MS, BURST);
  assert.ok(closed > 0 && h.host.monotonicMs() - asked <= HUB_REQ_TIMEOUT_MS + HUB_PING_MS + 1_000, `let go of ${h.host.monotonicMs() - asked} ms after the read`);
});

// ── The first head a socket misses (hub_wire.pion `suspect_on_timeout`, timeout_budget_chain_test.pion) ──

test("the first head a half-dead socket misses puts it under suspicion at once and lets it go within that head's deadline and one probe's grace", async (t) => {
  const h = hub(t);
  await connected(h);
  // Upstream dead (probes unanswered), downstream still dripping a station's life every second.
  h.state.pongs = false;
  let failed: string | null = null;
  const asked = h.host.monotonicMs();
  h.runner.fork(Effect.scoped(h.wire.request(ST, { method: "GET", path: "/overview", headers: [] }, new Uint8Array(0))).pipe(
    Effect.catch((error) => Effect.sync(() => { failed = error.code; })),
  ));
  let closedAt = -1;
  let suspectAt = -1;
  for (let at = 0; at < 120_000 && closedAt < 0; at += 250) {
    h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
    await h.host.time.pass(250);
    if (failed !== null && suspectAt < 0 && !h.wire.hubAlive(ST)) suspectAt = h.host.monotonicMs();
    if (!h.online()) closedAt = h.host.monotonicMs();
  }
  assert.equal(failed, "hub_timeout", "the read gives up its head at the deadline");
  assert.ok(suspectAt >= 0 && suspectAt - asked <= HUB_REQ_TIMEOUT_MS + 250, `taken as heard until ${suspectAt - asked} ms`);
  assert.ok(closedAt >= 0 && closedAt - asked <= HUB_REQ_TIMEOUT_MS + HUB_PROBE_GRACE_MS + 250,
    `let go of ${closedAt - asked} ms after the read, past its deadline and one grace`);
});

test("a healthy socket that answers one stream slowly is probed at once by its missed head, cleared by the pong, never let go of", async (t) => {
  const h = hub(t);
  await connected(h);
  await h.host.time.pass(HUB_PING_MS / 2);
  let failed: string | null = null;
  h.runner.fork(Effect.scoped(h.wire.request(ST, { method: "GET", path: "/overview", headers: [] }, new Uint8Array(0))).pipe(
    Effect.catch((error) => Effect.sync(() => { failed = error.code; })),
  ));
  await h.host.time.passUntil(HUB_REQ_TIMEOUT_MS - 20, () => false);
  const before = h.pings();
  assert.ok(await h.host.time.passUntil(1_000, () => failed !== null));
  assert.equal(failed, "hub_timeout");
  assert.equal(h.pings(), before + 1, "the missed head sends its probe at once");
  assert.equal(h.wire.hubAlive(ST), true, "the probe answered: heard again");
  await h.host.time.pass(4 * HUB_PING_MS);
  assert.equal(h.online(), true, "the healthy socket is kept");
  assert.equal(h.state.dials, 1);
});

// ── A stream fallen back to P2P while the Hub still serves its station (`HubStationWire` `#hubReturn`) ──
//
// R1–R9 of the Hub's way back, as hub_wire_fallback_test.pion holds them for the Pion core.

type Opened = { reply: WireReply | null; failed: string | null; fellAt: number; ended: "preferred" | "ended" | null; at: number; letGo: boolean };

/// An `/events` stream read as `link.ts` reads one: on the Hub kept open; on P2P until it ends or `preferred` says the
/// Hub takes it again (the other let go of).
function openEvents(h: ReturnType<typeof hub>, path: string) {
  const o: Opened = { reply: null, failed: null, fellAt: -1, ended: null, at: -1, letGo: false };
  const fiber = h.runner.fork(Effect.scoped(Effect.gen(function* () {
    const reply = yield* h.wire.request(ST, { method: "GET", path, headers: [] }, new Uint8Array(0));
    o.reply = reply;
    if (reply.via !== "iroh") return yield* Effect.never;
    o.fellAt = h.host.monotonicMs();
    const preferred = (reply.preferred ?? Effect.never).pipe(Effect.onInterrupt(() => Effect.sync(() => { o.letGo = true; })));
    o.ended = yield* Effect.raceFirst(Effect.as(preferred, "preferred" as const), Effect.as(reply.body.take, "ended" as const));
    o.at = h.host.monotonicMs();
  })).pipe(Effect.catch((error) => Effect.sync(() => { o.failed = "code" in error ? error.code : error.message; }))));
  return { o, fiber };
}

function hubSends(h: ReturnType<typeof hub>, frame: HubStreamFrame): void {
  Queue.offerUnsafe(h.state.inbox!, encodeHubStream(frame));
}

/// The last OPEN the Hub was sent: its stream id and path.
function lastOpen(h: ReturnType<typeof hub>): { id: number; path: string } {
  const open = h.state.openFrames.at(-1)!;
  return { id: open.id, path: open.meta.path };
}

/// A stream opened on the Hub whose head never comes falls back as its deadline passes.
async function stallOnHub(h: ReturnType<typeof hub>, path: string) {
  const opens = h.state.openFrames.length;
  const fallbacks = h.state.p2p.length;
  const opened = openEvents(h, path);
  await flush();
  assert.equal(h.state.openFrames.length, opens + 1, `the stream at ${path} goes on the Hub`);
  assert.ok(await h.host.time.passUntil(HUB_REQ_TIMEOUT_MS + 1_000, () => opened.o.fellAt >= 0), "its head late, it goes on P2P");
  assert.equal(h.state.p2p.length, fallbacks + 1);
  assert.equal(h.state.p2p.at(-1)!.code, "hub_timeout");
  return opened.o;
}

function near(got: number, want: number, what: string): void {
  assert.ok(got >= want && got <= want + 250, `${what}: ${got} ms, not ${want}`);
}

async function backOnHub(h: ReturnType<typeof hub>, o: Opened, most = HUB_RETURN_MOST_MS + 1_000): Promise<void> {
  assert.ok(await h.host.time.passUntil(most, () => o.ended !== null), "never handed back to the Hub");
  assert.equal(o.ended, "preferred", "handed back to the Hub, to be opened again from its cursor");
}

function life(h: ReturnType<typeof hub>, status: string, at: number): void {
  h.tell({ type: "client.life", workspace: WS, station: "station", status, at });
}

test("hub return R1: a stream fallen back for its late head while the Hub stays healthy goes back to the Hub after HUB_RETURN_MS, from its cursor", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const o = await stallOnHub(h, "/events?since=5");
  assert.equal(h.online(), true);
  assert.equal(h.wire.hubAlive(ST), true, "the socket answered its probe: healthy, the station on its roster");
  await backOnHub(h, o);
  near(o.at - o.fellAt, HUB_RETURN_MS, "handed back to the Hub");
  openEvents(h, "/events?since=9");
  await flush();
  assert.equal(h.state.openFrames.length, 2, "opened again over the Hub");
  assert.ok(lastOpen(h).path.includes("since=9"), "from its cursor");
  assert.equal(h.state.p2p.length, 1, "not on P2P");
});

test("hub return R2: a stream fallen back for its stalled first event goes back to the Hub after HUB_RETURN_MS", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const first = openEvents(h, "/events?since=5");
  await flush();
  hubSends(h, { kind: "RES", id: lastOpen(h).id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new Uint8Array() });
  assert.ok(await h.host.time.passUntil(100, () => first.o.reply !== null));
  // (its head came, its first event never: `link.ts` lets it go and opens the next one)
  first.o.reply!.drop?.("first_event_timeout");
  h.runner.interrupt(first.fiber);
  const o = openEvents(h, "/events?since=5").o;
  assert.ok(await h.host.time.passUntil(100, () => o.fellAt >= 0));
  assert.equal(h.state.p2p[0]!.code, "hub_timeout", "the stalled stream goes on P2P at once");
  assert.equal(h.wire.hubAlive(ST), true);
  await backOnHub(h, o);
  near(o.at - o.fellAt, HUB_RETURN_MS, "handed back to the Hub");
  openEvents(h, "/events?since=7");
  await flush();
  assert.equal(h.state.openFrames.length, 2, "opened again over the Hub");
});

test("hub return R3: a Hub that stalls every stream handed back is retried at 30/60/120/240/480/600/600 s, at most eight times an hour", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const start = h.host.monotonicMs();
  const gaps: number[] = [];
  let inHour = 0;
  for (let since = 5; gaps.length < 8; since++) {
    const o = await stallOnHub(h, `/events?since=${since}`);
    await backOnHub(h, o);
    gaps.push(o.at - o.fellAt);
    if (o.at - start < 3_600_000) inHour++;
  }
  [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000].forEach((want, i) => near(gaps[i]!, want, `handover ${i + 1}`));
  // (each after its 30 s head: 60, 150, 300, 570, 1080, 1710, 2340, 2970 s, the next at 3600 s)
  assert.ok(inHour <= 8, `handed back ${inHour} times in the first hour`);
  assert.equal(h.state.dials, 1, "the healthy socket was never let go of");
});

test("hub return R4: a backoff run out while the Hub is under suspicion hands nothing back and waits as long again, the attempt unchanged", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const o = await stallOnHub(h, "/events?since=5");
  await h.host.time.pass(HUB_RETURN_MS - 1_000);
  // (a probe out, unanswered: the socket under suspicion as the backoff runs out)
  h.state.pongs = false;
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.wire.hubAlive(ST), false, "under suspicion");
  await h.host.time.pass(1_500);
  const due = o.fellAt + HUB_RETURN_MS;
  assert.equal(o.ended, null, "nothing handed to a socket under suspicion");
  h.state.pongs = true;
  h.tell({ type: "pong", id: h.state.sent.filter((m) => m.type === "ping").at(-1)?.id });
  await flush();
  assert.equal(h.wire.hubAlive(ST), true, "the probe answered: heard again");
  await backOnHub(h, o);
  near(o.at - due, HUB_RETURN_MS, "the same wait again, the attempt unchanged");
  const next = await stallOnHub(h, "/events?since=6");
  await backOnHub(h, next);
  near(next.at - next.fellAt, 2 * HUB_RETURN_MS, "one handover counted");
});

test("hub return R5: a stream the Hub said it cannot carry (RST 6) is never handed back by the backoff, only by an edge", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const { o } = openEvents(h, "/events?since=5");
  await flush();
  hubSends(h, { kind: "RST", id: lastOpen(h).id, flags: FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" });
  assert.ok(await h.host.time.passUntil(100, () => o.fellAt >= 0));
  assert.equal(h.state.p2p[0]!.code, "unsupported");
  assert.equal(h.wire.hubAlive(ST), true);
  await h.host.time.pass(2 * HUB_RETURN_MOST_MS);
  assert.equal(o.ended, null, "never handed back by a backoff");
  life(h, "offline", 10);
  life(h, "online", 11);
  await flush();
  assert.equal(o.ended, "preferred", "the edge hands it back");
});

test("hub return R6: a stream established on the Hub begins the backoff anew", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  await backOnHub(h, await stallOnHub(h, "/events?since=5"));
  const again = openEvents(h, "/events?since=6");
  await flush();
  hubSends(h, { kind: "RES", id: lastOpen(h).id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new TextEncoder().encode("id: 7\nevent: chat\ndata: {}\n\n") });
  assert.ok(await h.host.time.passUntil(100, () => again.o.reply !== null));
  // (its first event read: `link.ts` tells the wire, `established`)
  again.o.reply!.established?.();
  again.o.reply!.drop?.("first_event_timeout");
  h.runner.interrupt(again.fiber);
  const o = openEvents(h, "/events?since=7").o;
  assert.ok(await h.host.time.passUntil(100, () => o.fellAt >= 0));
  await backOnHub(h, o);
  near(o.at - o.fellAt, HUB_RETURN_MS, "the next fallback waits HUB_RETURN_MS again");
});

test("hub return R7: the socket lost and back hands the stream back once, its backoff begun anew", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  await backOnHub(h, await stallOnHub(h, "/events?since=5"));
  const o = await stallOnHub(h, "/events?since=6");
  // The Hub ends the socket, then takes the client again (`#startRetry`).
  Queue.offerUnsafe(h.state.inbox!, null);
  await h.host.time.pass(20);
  assert.equal(h.wire.hubAlive(ST), false);
  assert.equal(o.ended, null, "the stream stays on P2P meanwhile");
  await backOnHub(h, o, 10_000);
  assert.ok(o.at - o.fellAt < 2 * HUB_RETURN_MS, "handed back by the socket's return, not the backoff");
  assert.equal(h.state.dials, 2);
  await h.host.time.pass(2 * HUB_RETURN_MOST_MS);
  assert.equal(h.state.p2p.length, 2, "handed back exactly once, nothing opened on P2P again");
  const next = await stallOnHub(h, "/events?since=7");
  await backOnHub(h, next);
  near(next.at - next.fellAt, HUB_RETURN_MS, "the backoff begun anew");
});

test("hub return R8: the station off the Hub's roster while fallen back is handed back by its coming online, not the backoff", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const o = await stallOnHub(h, "/events?since=5");
  life(h, "offline", 10);
  await h.host.time.pass(2 * HUB_RETURN_MOST_MS);
  assert.equal(o.ended, null, "nothing handed to a Hub that does not serve it");
  life(h, "online", 11);
  await flush();
  assert.equal(o.ended, "preferred", "its coming online hands it back");
  const next = await stallOnHub(h, "/events?since=6");
  await backOnHub(h, next);
  near(next.at - next.fellAt, HUB_RETURN_MS, "nothing counted");
});

test("hub return R9: the P2P stream ending by itself lets its backoff go", async (t) => {
  const h = hub(t, { fallback: true });
  await connected(h);
  const o = await stallOnHub(h, "/events?since=5");
  Deferred.doneUnsafe(h.state.p2p[0]!.end, Effect.succeed(null));
  await flush();
  assert.equal(o.ended, "ended");
  assert.equal(o.letGo, true, "what it raced let go of with it");
  const opens = h.state.openFrames.length;
  await h.host.time.pass(2 * HUB_RETURN_MOST_MS);
  assert.equal(h.state.openFrames.length, opens, "nothing more");
  // (its backoff let go of with its scope: one left running would have counted a handover, the next wait 60 s)
  const next = await stallOnHub(h, "/events?since=6");
  await backOnHub(h, next);
  near(next.at - next.fellAt, HUB_RETURN_MS, "nothing counted after the stream ended");
});

test("hub return: the backoff's waits", () => {
  [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000].forEach((want, i) => assert.equal(hubReturnDelayMs(i), want));
  assert.equal(hubReturnDelayMs(1000), HUB_RETURN_MOST_MS);
});

/// Under suspicion, `bytes` each second and a wake (`noteWake(false, true)`) every `gap` ms of the probe's grace and
/// after; when the socket closed (ms from the start), or -1.
async function busyWoken(h: ReturnType<typeof hub>, ms: number, bytes: number, gap: number): Promise<number> {
  const from = h.host.monotonicMs();
  for (let at = 0; at < ms; at += 1_000) {
    if (at > 0 && at % gap === 0) h.wire.noteWake(false, true);
    h.tell({ type: "replayed", pad: "x".repeat(bytes) });
    await h.host.time.pass(1_000, 250);
    if (!h.online()) return h.host.monotonicMs() - from;
  }
  return -1;
}

for (const gap of [4_000, 2_000, 1_000]) test(`a wake every ${gap / 1000}s while a probe under suspicion waits never lengthens its grace`, async (t) => {
  // (only a new probe begins a window: `hub_wire.pion` `start_probe`)
  const h = hub(t);
  await suspected(h, DRIP);
  const closed = await busyWoken(h, HUB_PING_MS, DRIP, gap);
  assert.ok(closed > 0 && closed <= HUB_PROBE_GRACE_MS + 250, `let go of ${closed} ms after its probe`);
});

for (const gap of [4_000, 1_000]) test(`a wake every ${gap / 1000}s while a burst holds a probe under suspicion holds it as before, HUB_PING_MS at most`, async (t) => {
  const h = hub(t);
  await suspected(h, BURST);
  const closed = await busyWoken(h, 2 * HUB_PING_MS, BURST, gap);
  assert.ok(closed > HUB_PING_MS - HUB_PROBE_GRACE_MS && closed <= HUB_PING_MS + 250, `let go of ${closed} ms after its probe`);
});
