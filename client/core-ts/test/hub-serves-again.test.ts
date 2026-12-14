// A station's `/events` stream waiting to be tried again tries at once as the Hub serves the station again
// (`hub-wire.ts` `syncOnDemand`'s `added`, `onServesAgain`, to `link.ts` `cameOnline` through `sync.ts`), read through
// the real `link.ts` loop: a station updating or cut off for a moment is back on the Hub about a second after its stream
// ended with `station_offline`, while the stream waited out its backoff. 1:1 with
// `pion/client-core/packages/sync/src/hub_serves_again_test.pion`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue, type Scope } from "effect";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, HUB_RESET, type HubStreamFrame } from "../../../shared/hub-stream-frame.ts";
import { CoreError } from "../src/error.ts";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { flush } from "../src/testing.ts";
import { base, started } from "./station-fixture.ts";

const URL = "ws://127.0.0.1/v1/hub/ws";
const ST = "ws/st";
const MADE = new TextEncoder().encode(`event: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`);

/// The Hub as `link.ts` meets it: it answers its handshake, the roster (`ws/st` online) and every probe; every stream
/// but `/events` it resets as unsupported, so the core's reads go on P2P at once (the station's table, `base()`);
/// `/events` it notes (`events`) for the test to answer. The P2P link never reaches the station's `/events` (the station
/// restarting is reached only through the Hub). `hub: false`: the workspace has no Hub (P2P alone).
function wires(host: FakeHost, opts: { hub?: boolean } = {}) {
  const state = { events: [] as number[], p2pEvents: 0, inbox: null as Queue.Queue<WsFrame | null> | null };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<WsFrame | null>();
    state.inbox = inbox;
    Queue.offerUnsafe(inbox, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(inbox),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame !== "string") {
          const req = decodeHubStream(frame);
          if (req?.kind !== "OPEN") return;
          if (req.meta.path.split("?", 1)[0]!.endsWith("/events")) state.events.push(req.id);
          else Queue.offerUnsafe(inbox, encodeHubStream({ kind: "RST", id: req.id, flags: req.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
          return;
        }
        const msg = JSON.parse(frame) as Record<string, unknown>;
        if (msg.type === "hello") Queue.offerUnsafe(inbox, JSON.stringify({ type: "welcome", caps: ["streams-v1"] }));
        if (msg.type === "client.stations") Queue.offerUnsafe(inbox, JSON.stringify({ type: "client.stations.ok", id: msg.id, workspace: msg.workspace, stations: [{ station: "st", status: "online" }] }));
        if (msg.type === "ping") Queue.offerUnsafe(inbox, JSON.stringify({ type: "pong", id: msg.id }));
      }),
    };
  });
  const other = new HostWire(host);
  const p2p: StationWire = {
    request(station: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (n: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope> {
      if (!head.path.startsWith("/admin/api/events")) return other.request(station, head, body, wrote, guard);
      state.p2pEvents++;
      return Effect.fail(new CoreError("unreached", "not reached"));
    },
  };
  const wire = new HubStationWire(p2p, {
    host, runner: new Runner(host.time.clock), hubFor: () => (opts.hub === false ? null : { url: URL, fallback: true }),
    pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => undefined,
  });
  const send = (frame: HubStreamFrame) => Queue.offerUnsafe(state.inbox!, encodeHubStream(frame));
  const last = () => state.events.at(-1)!;
  return {
    state, wire,
    /// The last `/events` stream on the Hub answered: its head and its first event.
    answer: () => send({ kind: "RES", id: last(), flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [["content-type", "text/event-stream"]] }, body: MADE }),
    /// The last `/events` stream on the Hub reset by it: the station offline.
    offline: () => send({ kind: "RST", id: last(), flags: FLAG_SSE_PRIO, code: HUB_RESET.STATION_OFFLINE, reason: "" }),
    /// The last `/events` stream on the Hub ended by the station (its FIN).
    end: () => send({ kind: "DATA", id: last(), flags: FLAG_SSE_PRIO | FLAG_FIN, body: new Uint8Array() }),
    life: (status: string, at: number) => Queue.offerUnsafe(state.inbox!, JSON.stringify({ type: "client.life", workspace: "ws", station: "st", status, at })),
  };
}

async function hubCore(opts: { hub?: boolean } = {}) {
  let w!: ReturnType<typeof wires>;
  const s = await started(base(), 0, (host) => {
    w = wires(host, opts);
    return w.wire;
  });
  const waiting = () => s.core.inner.stations.link(ST)?.diag?.retryAt != null;
  return { s, w, waiting };
}

/// The stream opened on the Hub and held a while, then the station gone from it: its life offline, the stream reset
/// `station_offline`, the stream let go of and waiting to be tried again.
async function offlineWaiting(h: Awaited<ReturnType<typeof hubCore>>): Promise<void> {
  const { s, w } = h;
  assert.ok(await s.host.time.passUntil(5_000, () => w.state.events.length === 1), "the stream opens on the Hub");
  w.answer();
  await s.host.time.pass(30_000);
  assert.equal(w.state.events.length, 1, "the stream held on the Hub");
  w.life("offline", 10);
  w.offline();
  assert.ok(await s.host.time.passUntil(5_000, h.waiting), "the stream ended station_offline waits to be tried again");
}

test("hub serves again 1: the stream waiting after station_offline opens on the Hub as the station's life comes back online, at that instant and once", async () => {
  const h = await hubCore();
  const { s, w } = h;
  await offlineWaiting(h);
  const hub = w.state.events.length;
  const p2p = w.state.p2pEvents;
  const at = s.host.nowMs();
  w.life("online", 11);
  await flush();
  assert.equal(s.host.nowMs(), at, "no time passed");
  assert.equal(w.state.events.length, hub + 1, "opened on the Hub at once");
  assert.equal(w.state.p2pEvents, p2p, "not on the P2P link");
  w.answer();
  await s.host.time.pass(60_000);
  assert.equal(w.state.events.length, hub + 1, "opened once");
});

test("hub serves again 2: a life told while the Hub serves the station all along opens nothing", async () => {
  const h = await hubCore();
  const { s, w } = h;
  assert.ok(await s.host.time.passUntil(5_000, () => w.state.events.length === 1));
  w.answer();
  await s.host.time.pass(500);
  // (the station ends its stream at once: brief, it waits before the next)
  w.end();
  assert.ok(await s.host.time.passUntil(1_000, h.waiting), "the brief stream waits to be tried again");
  const hub = w.state.events.length;
  w.life("online", 10);
  w.life("online", 11);
  await flush();
  assert.equal(w.state.events.length, hub, "no edge: nothing opened");
  assert.ok(h.waiting(), "still waiting");
  const at = s.host.nowMs();
  assert.ok(await s.host.time.passUntil(10_000, () => w.state.events.length > hub), "opened by its time");
  assert.ok(s.host.nowMs() - at >= 1_500, `opened by its time, not the life told: ${s.host.nowMs() - at} ms`);
  await s.host.time.pass(100);
  assert.equal(w.state.events.length, hub + 1, "opened once");
});

test("hub serves again 3: a stream whose opens each read the station whole and do not hold (costly > 1) is not woken by the edge", async () => {
  const h = await hubCore();
  const { s, w } = h;
  // (three opened afresh, each ended at once with nothing heard to go on from)
  for (let i = 1; i <= 3; i++) {
    assert.ok(await s.host.time.passUntil(30_000, () => w.state.events.length === i), `open ${i} on the Hub`);
    w.answer();
    await s.host.time.pass(200);
    w.end();
    await flush();
  }
  assert.ok(await s.host.time.passUntil(1_000, h.waiting), "waiting to be tried again");
  const hub = w.state.events.length;
  w.life("offline", 10);
  w.life("online", 11);
  await flush();
  assert.equal(w.state.events.length, hub, "not woken by the edge");
  assert.ok(h.waiting(), "still waiting");
});

test("hub serves again 4: a stream open and well is left as it is by the edge", async () => {
  const h = await hubCore();
  const { s, w } = h;
  assert.ok(await s.host.time.passUntil(5_000, () => w.state.events.length === 1));
  w.answer();
  await s.host.time.pass(30_000);
  // (the Hub's word of the station moves while its stream goes on: off its roster a moment and back)
  w.life("offline", 10);
  w.life("online", 11);
  await s.host.time.pass(60_000);
  assert.equal(w.state.events.length, 1, "nothing opened again");
  assert.equal(w.state.p2pEvents, 0, "nothing on the P2P link");
});

test("hub serves again 5: a station the Hub does not carry (P2P alone) is tried again by its backoff alone", async () => {
  const h = await hubCore({ hub: false });
  const { s, w } = h;
  assert.ok(await s.host.time.passUntil(5_000, () => w.state.p2pEvents >= 1), "its stream goes on the P2P link");
  const at: number[] = [s.host.nowMs()];
  let seen = w.state.p2pEvents;
  while (s.host.nowMs() - at[0]! < 60_000) {
    await s.host.time.pass(50);
    if (w.state.p2pEvents > seen) {
      seen = w.state.p2pEvents;
      at.push(s.host.nowMs());
    }
  }
  assert.equal(w.state.events.length, 0, "nothing on a Hub");
  assert.equal(w.state.inbox, null, "no Hub socket at all");
  // (the first wait is seen from wherever the test began to watch it; each after it whole)
  const gaps = at.slice(2).map((t, i) => t - at[i + 1]!);
  assert.ok(gaps.length >= 3, `tried again by its backoff: ${gaps.join(", ")}`);
  for (let i = 1; i < gaps.length; i++) {
    assert.ok(gaps[i]! >= 2 * gaps[i - 1]! - 100, `each wait its backoff, none cut short: ${gaps.join(", ")} ms`);
  }
});
