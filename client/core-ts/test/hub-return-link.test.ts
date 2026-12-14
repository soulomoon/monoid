// A station's `/events` stream that fell back to P2P while the Hub kept serving it goes back to the Hub after
// HUB_RETURN_MS, read through the real `link.ts` loop: that loop races `preferred` against every read of the stream, so
// a stream that keeps talking (an event or a heartbeat every few seconds) must not start the backoff's wait again at
// each read (`hub-wire.ts` `#preferHub` watches it once, in the reply's scope). 1:1 with hub_wire_fallback_test.pion's
// R1, which the Pion core's own fiber holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue, type Scope } from "effect";
import { decodeHubStream, encodeHubStream, FLAG_SSE_PRIO, HUB_RESET } from "../../../shared/hub-stream-frame.ts";
import type { CoreError } from "../src/error.ts";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HUB_REQ_TIMEOUT_MS, HUB_RETURN_MS, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { base, started } from "./station-fixture.ts";

const URL = "ws://127.0.0.1/v1/hub/ws";

/// The Hub as `link.ts` meets it: it answers its handshake, the roster (`ws/st` online) and every probe; it never
/// answers an `/events` stream (each one's head runs out, so it falls back), and it resets every other stream as
/// unsupported, so the core's reads go on P2P at once. The P2P link: each `/events` stream a queue the test writes.
function wires(host: FakeHost) {
  const state = { eventsOpens: 0, p2p: [] as Queue.Queue<Uint8Array | null>[] };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<WsFrame | null>();
    Queue.offerUnsafe(inbox, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(inbox),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame !== "string") {
          const req = decodeHubStream(frame);
          if (req?.kind !== "OPEN") return;
          if (req.meta.path.split("?", 1)[0]!.endsWith("/events")) state.eventsOpens++;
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
      return Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Uint8Array | null>();
        state.p2p.push(queue);
        Queue.offerUnsafe(queue, new TextEncoder().encode(`event: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`));
        return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(queue) }, via: "direct" } as WireReply;
      });
    },
  };
  const wire = new HubStationWire(p2p, {
    host, runner: new Runner(host.time.clock), hubFor: () => ({ url: URL, fallback: true }),
    pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => undefined,
  });
  return { state, wire };
}

test("a fallen-back stream that keeps talking every 5 s is still handed back to the Hub HUB_RETURN_MS after it fell back", async () => {
  let w!: ReturnType<typeof wires>;
  const s = await started(base(), 0, (host) => {
    w = wires(host);
    return w.wire;
  });
  // Its first stream goes on the Hub, whose head never comes: on P2P once its deadline passes.
  assert.ok(await s.host.time.passUntil(HUB_REQ_TIMEOUT_MS + 2_000, () => w.state.p2p.length === 1), "fell back to P2P");
  const fell = s.host.nowMs();
  const opens = w.state.eventsOpens;
  // The P2P stream talks every 5 s (an event, then a heartbeat): each read wins `link.ts`'s race against `preferred`.
  let n = 7;
  const handedBack = () => w.state.eventsOpens > opens;
  while (!handedBack() && s.host.nowMs() - fell < 3 * HUB_RETURN_MS) {
    const chunk = n % 2 === 0 ? `id: ${n}\nevent: chat-shared\ndata: {}\n\n` : ": ping\n\n";
    Queue.offerUnsafe(w.state.p2p[0]!, new TextEncoder().encode(chunk));
    n++;
    await s.host.time.passUntil(5_000, handedBack, 100);
  }
  assert.ok(handedBack(), `never handed back to the Hub in ${s.host.nowMs() - fell} ms of a stream that kept talking`);
  const after = s.host.nowMs() - fell;
  assert.ok(after >= HUB_RETURN_MS && after <= HUB_RETURN_MS + 1_000, `handed back ${after} ms after it fell back, not ${HUB_RETURN_MS}`);
});
