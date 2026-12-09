// Behind a Hub, a read that goes on P2P alone (hub-wire.ts `isClientHubIrohOnly`) dials a P2P link to its station only
// when a person or a decision waits on it (requests.ts `P2P_DIAL`, or `WAKE`), a write or a bulk transfer; any other goes on a link
// already up, else fails `p2p_not_dialed` with nothing dialed. A workspace with no Hub, or in safe mode, dials as ever.
import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { HostError } from "../src/error.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, makeClientHubPqKey, mayDialP2p } from "../src/station/hub-wire.ts";
import { BULK, P2P_DIAL, WAKE, wireHeaders, wireOnly } from "../src/station/requests.ts";
import type { LinkNet, RequestHead, StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";

const ST = new StationAddr("workspace", "station");
const KEY = makeClientHubPqKey(new Uint8Array(32));
const UP: LinkNet = { path: "direct", relay: null, rttMs: 20, measured: null, today: null, rxBytes: 0, txBytes: 0, packets: null };

function wire(t: import("node:test").TestContext, opts: { hub?: boolean; locked?: boolean; up?: boolean } = {}) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  let hubDials = 0;
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.suspend(() => {
    hubDials++;
    return Effect.fail(new HostError("refused"));
  });
  // (each request the P2P link is handed: one up carries it, none up dials one)
  const heads: RequestHead[] = [];
  const state = { up: opts.up === true, dials: 0 };
  const inner: StationWire = {
    request: (_station, head) => Effect.sync(() => {
      if (!state.up) {
        state.dials++;
        state.up = true;
      }
      heads.push(head);
      return { status: 200, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" };
    }),
    net: () => state.up ? UP : null,
  };
  const w = new HubStationWire(inner, {
    host, runner, pqKey: KEY, credential: () => undefined,
    hubFor: () => opts.hub === false ? null : { url: "ws://127.0.0.1/v1/hub/ws", fallback: true },
    lockActive: () => opts.locked === true,
  });
  t.after(() => w.closeAll());
  const ask = (method: string, path: string, headers: [string, string][] = []) =>
    runner.run(Effect.result(Effect.scoped(w.request(ST, { method, path: `/admin/api${path}`, headers }, new Uint8Array()))));
  return { heads, state, ask, hubDials: () => hubDials };
}

const codeOf = (r: { _tag: string; failure?: { code: string } }) => r._tag === "Failure" ? r.failure!.code : null;

test("an unmarked read on P2P alone of a station the Hub carries, no link up: p2p_not_dialed, nothing dialed", async (t) => {
  for (const path of ["/lock", "/lock?after=3", "/lock/person", "/lock/heads", "/lock/devices", "/lock/device-keys", "/mesh/leaf/x", "/preview/3000/"]) {
    for (const method of ["GET", "HEAD"]) {
      const w = wire(t);
      const exit = await w.ask(method, path);
      assert.equal(codeOf(exit), "p2p_not_dialed", `${method} ${path}`);
      assert.equal(w.state.dials, 0, `${method} ${path}`);
      assert.equal(w.heads.length, 0);
      assert.equal(w.hubDials(), 0, "nor the Hub asked to wake it");
    }
  }
});

test("an unmarked read goes on a P2P link already up, dialing none", async (t) => {
  const w = wire(t, { up: true });
  const exit = await w.ask("GET", "/lock");
  assert.equal(codeOf(exit), null);
  assert.equal(w.state.dials, 0);
  assert.equal(w.heads.length, 1);
});

test("a read marked P2P_DIAL dials, and the mark is the wire's alone", async (t) => {
  const w = wire(t);
  const exit = await w.ask("GET", "/lock/person", [[P2P_DIAL, "1"], ["accept", "application/json"]]);
  assert.equal(codeOf(exit), null);
  assert.equal(w.state.dials, 1);
  assert.ok(wireOnly(w.heads[0]!.headers));
  assert.deepEqual(wireHeaders(w.heads[0]!.headers), [["accept", "application/json"]], "never sent to the station or the Hub");
});

test("writes, bulk transfers and reads asked to wake the station dial as ever", async (t) => {
  for (const [method, path, headers] of [["POST", "/lock", []], ["PUT", "/lock/device-keys", []], ["DELETE", "/lock/device-keys", []], ["GET", "/drive/read?root=a&path=b", [[BULK, "1"]]], ["GET", "/preview/3000/", [[WAKE, "1"]]]] as [string, string, [string, string][]][]) {
    const w = wire(t);
    const exit = await w.ask(method, path, headers);
    assert.equal(codeOf(exit), null, `${method} ${path}`);
    assert.equal(w.state.dials, 1, `${method} ${path}`);
  }
  assert.equal(mayDialP2p({ method: "get", path: "/admin/api/lock", headers: [] }), false);
  assert.equal(mayDialP2p({ method: "post", path: "/admin/api/lock", headers: [] }), true);
});

test("a workspace with no Hub, or in safe mode, dials an unmarked read as ever", async (t) => {
  for (const opts of [{ hub: false }, { locked: true }]) {
    const w = wire(t, opts);
    const exit = await w.ask("GET", "/lock");
    assert.equal(codeOf(exit), null, JSON.stringify(opts));
    assert.equal(w.state.dials, 1, JSON.stringify(opts));
  }
});
