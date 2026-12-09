// A request the Hub could not carry (hub-wire.ts `HUB_FALLBACK`) goes on the P2P link saying why: the wire-only
// `HUB_FALLBACK_CODE` with the Hub's failure code, which mesh-wire.ts owns on the dial's span
// (`stillfail.hub_fallback_code`, mesh.test.ts) and never sends. One that never asked the Hub says nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { HostError } from "../src/error.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { HUB_FALLBACK_CODE, wireHeaders } from "../src/station/requests.ts";
import type { RequestHead, StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";

const ST = new StationAddr("workspace", "station");
const KEY = makeClientHubPqKey(new Uint8Array(32));

function wire(t: import("node:test").TestContext, opts: { hub: boolean; locked?: boolean }) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  // (the Hub cannot be reached: its WebSocket refused)
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.fail(new HostError("refused"));
  const heads: RequestHead[] = [];
  const inner: StationWire = {
    request: (_station, head) => Effect.sync(() => {
      heads.push(head);
      return { status: 200, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" };
    }),
  };
  const w = new HubStationWire(inner, {
    host, runner, pqKey: KEY, credential: () => undefined,
    hubFor: () => opts.hub ? { url: "ws://127.0.0.1/v1/hub/ws", fallback: true } : null,
    lockActive: () => opts.locked === true,
  });
  t.after(() => w.closeAll());
  const ask = () => runner.run(Effect.scoped(w.request(ST, { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array())));
  return { heads, ask };
}

const code = (head: RequestHead) => head.headers.find(([k]) => k === HUB_FALLBACK_CODE)?.[1];

test("a request the Hub could not carry goes on the P2P link saying why", async (t) => {
  const w = wire(t, { hub: true });
  await w.ask();
  assert.equal(w.heads.length, 1);
  assert.equal(code(w.heads[0]!), "hub_down");
  assert.deepEqual(wireHeaders(w.heads[0]!.headers), [], "the wire's alone: never sent to the station");
});

test("one that never asked the Hub (none configured, or safe mode) says nothing of a fallback", async (t) => {
  for (const opts of [{ hub: false }, { hub: true, locked: true }]) {
    const w = wire(t, opts);
    await w.ask();
    assert.equal(w.heads.length, 1);
    assert.equal(code(w.heads[0]!), undefined, JSON.stringify(opts));
  }
});
