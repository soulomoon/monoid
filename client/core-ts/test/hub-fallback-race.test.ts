// A read fallen back to P2P while the Hub is down and no P2P link to its station is up races its dial against the Hub
// coming back for the station (hub-wire.ts `#raceHub`): the Hub back first, the dial is let go of and the read asked of
// the Hub again, so a hung dial never holds it to its deadline. A write keeps its dial (one let go of mid-dial may have
// been sent), and a Hub going up and down asks the Hub again HUB_REGAIN_MOST times at most. 1:1 with
// hub_wire_fallback_test.pion's G1–G3.
import test from "node:test";
import assert from "node:assert/strict";
import { Effect, Fiber, Queue } from "effect";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO } from "../../../shared/hub-stream-frame.ts";
import { HostError } from "../src/error.ts";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HUB_REGAIN_MOST, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { READS } from "../src/station/requests.ts";
import type { RequestHead, StationWire, WireReply } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";

const WS = "workspace";
const ST = new StationAddr(WS, "station");
const KEY = makeClientHubPqKey(new Uint8Array(32));

/// A Hub that refuses its WebSocket while `up` is false; up, it answers the handshake, the roster (the station online)
/// and every OPEN (an `/events` stream its head and `made`, any other 200 at once), unless `dropOnOpen`, where an OPEN
/// closes the socket. The P2P link: no link up, and every dial hangs until let go of.
function rig(t: import("node:test").TestContext, opts: { dropOnOpen?: boolean } = {}) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  const state = { up: false, opens: [] as string[], dials: [] as { path: string; let: boolean }[] };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    if (!state.up) return yield* Effect.fail(new HostError("refused"));
    const inbox = yield* Queue.unbounded<WsFrame | null>();
    Queue.offerUnsafe(inbox, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(inbox),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame !== "string") {
          const req = decodeHubStream(frame);
          if (req?.kind !== "OPEN") return;
          state.opens.push(req.meta.path);
          if (opts.dropOnOpen) {
            Queue.offerUnsafe(inbox, null);
            return;
          }
          const events = req.meta.path.split("?", 1)[0]!.endsWith("/events");
          Queue.offerUnsafe(inbox, encodeHubStream(events
            ? { kind: "RES", id: req.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new TextEncoder().encode("event: made\ndata: {}\n\n") }
            : { kind: "RES", id: req.id, flags: FLAG_FIN, meta: { status: 200, headers: [] }, body: new TextEncoder().encode("from-hub") }));
          return;
        }
        const msg = JSON.parse(frame) as Record<string, unknown>;
        if (msg.type === "hello") Queue.offerUnsafe(inbox, JSON.stringify({ type: "welcome", caps: ["streams-v1"] }));
        if (msg.type === "client.stations") {
          Queue.offerUnsafe(inbox, JSON.stringify({ type: "client.stations.ok", id: msg.id, workspace: WS, stations: [{ station: ST.station, status: "online" }] }));
        }
        if (msg.type === "ping") Queue.offerUnsafe(inbox, JSON.stringify({ type: "pong", id: msg.id }));
      }),
    };
  });
  const inner: StationWire = {
    request: (_st, head) => Effect.suspend(() => {
      const dial = { path: head.path, let: false };
      state.dials.push(dial);
      return Effect.onInterrupt(Effect.never as Effect.Effect<WireReply>, () => Effect.sync(() => { dial.let = true; }));
    }),
    net: () => null,
  };
  const wire = new HubStationWire(inner, {
    host, runner, pqKey: KEY, credential: () => undefined,
    hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
  });
  t.after(() => wire.closeAll());
  // (what a request was answered: the way it came, or its failure's code; undefined while it waits)
  const ask = (head: RequestHead) => {
    const out = { answer: undefined as string | undefined };
    const fiber = runner.fork(Effect.scoped(Effect.match(wire.request(ST, head, new Uint8Array()), {
      onSuccess: (reply) => { out.answer = reply.via ?? "hub"; },
      onFailure: (error) => { out.answer = `failed: ${error.code}`; },
    })));
    return { fiber, out };
  };
  return { host, runner, wire, state, ask };
}

test("a read and an /events stream fallen back with the Hub down go on the Hub as it comes back, their dials let go of", async (t) => {
  for (const head of [
    { method: "GET", path: "/admin/api/overview", headers: [] },
    { method: "POST", path: "/admin/api/changed/shared", headers: [[READS, "1"]] },
    { method: "GET", path: "/admin/api/events", headers: [] },
  ] as RequestHead[]) {
    const r = rig(t);
    const { fiber, out } = r.ask(head);
    assert.ok(await r.host.time.passUntil(1_000, () => r.state.dials.length === 1), `${head.path}: fell back to P2P`);
    assert.equal(r.state.opens.length, 0);
    // The Hub back a second later: its link's own backoff brings it, and the read goes on it at once.
    await r.host.time.pass(500);
    r.state.up = true;
    const answered = head.path.endsWith("/events")
      ? () => r.state.opens.length === 1 && r.state.dials[0]!.let
      : () => out.answer !== undefined;
    assert.ok(await r.host.time.passUntil(3_000, answered), `${head.path}: asked of the Hub as it came back`);
    assert.equal(r.state.dials[0]!.let, true, `${head.path}: its hung dial let go of`);
    assert.equal(r.state.dials.length, 1, `${head.path}: dialed once`);
    if (!head.path.endsWith("/events")) {
      assert.equal(out.answer, "hub", `${head.path}: answered by the Hub`);
    }
    await r.runner.run(Fiber.interrupt(fiber));
  }
});

test("a write fallen back keeps its dial however soon the Hub comes back", async (t) => {
  const r = rig(t);
  const { fiber, out } = r.ask({ method: "POST", path: "/admin/api/threads/x/send", headers: [["idempotency-key", "k"]] });
  assert.ok(await r.host.time.passUntil(1_000, () => r.state.dials.length === 1));
  r.state.up = true;
  await r.host.time.pass(60_000);
  assert.equal(r.state.opens.length, 0, "never asked of the Hub again");
  assert.equal(r.state.dials[0]!.let, false, "its dial still waited on");
  assert.equal(out.answer, undefined);
  await r.runner.run(Fiber.interrupt(fiber));
});

test("a Hub that drops each read as it comes back is asked again HUB_REGAIN_MOST times, then the dial alone answers", async (t) => {
  const r = rig(t, { dropOnOpen: true });
  const { fiber, out } = r.ask({ method: "GET", path: "/admin/api/overview", headers: [] });
  assert.ok(await r.host.time.passUntil(1_000, () => r.state.dials.length === 1));
  r.state.up = true;
  await r.host.time.pass(120_000);
  assert.equal(r.state.opens.length, HUB_REGAIN_MOST, "asked of the Hub again at most HUB_REGAIN_MOST times");
  assert.equal(r.state.dials.length, HUB_REGAIN_MOST + 1);
  assert.ok(r.state.dials.slice(0, -1).every((dial) => dial.let), "each dial before let go of as the Hub came back");
  assert.equal(r.state.dials.at(-1)!.let, false, "the last dial waited on alone");
  assert.equal(out.answer, undefined);
  await r.runner.run(Fiber.interrupt(fiber));
});
