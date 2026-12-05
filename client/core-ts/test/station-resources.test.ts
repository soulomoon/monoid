// What still.fail uses of a station's machine (the `stationResources` topic, station/sync.ts `resourcesWatch`): told by
// the station as it looks, on a stream of its own, while shown and a page of the app is in view; asked once of a
// station from before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { RESOURCES_EVERY_MS } from "../src/station/sync.ts";
import { HostWire, type StationWire } from "../src/station/wire.ts";
import { apply, call, subscribe } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

const S = "ws/st";
const asks = (s: Awaited<ReturnType<typeof started>>) => s.host.requests.filter((r) => r.url.endsWith("/admin/api/resources")).length;

test("resources_are_told_on_one_stream_while_shown_and_none_is_held_while_no_page_is_in_view", async () => {
  const s = await started(base(), 0, undefined, (s) => s.told.set("/resources", { queues: new Set(), asked: 0 }));
  const feed = s.told.get("/resources")!;
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "stationResources", station: S });
  await s.host.time.pass(100, 10);
  assert.equal(feed.asked, 1);
  s.tell("/resources", "resources", { at: 1, groups: [] });
  await s.host.time.pass(100, 10);
  apply(s.host, values);
  assert.deepEqual(values.get(1), { at: 1, groups: [] });
  // (a station telling tells each look, every few seconds: quiet for longer, it is taken for gone)
  s.tell("/resources", "resources", { at: 2, groups: [] });
  await s.host.time.pass(3 * RESOURCES_EVERY_MS, 100);
  apply(s.host, values);
  assert.deepEqual(values.get(1), { at: 2, groups: [] });
  assert.equal(feed.asked, 1, "one stream, not asked again");
  // no page in view: the stream let go, nothing asked meanwhile; in view again, followed again
  call(s.core, ui, 2, "client.focus", { visible: false });
  await s.host.time.pass(100, 10);
  assert.equal(feed.queues.size, 0);
  await s.host.time.pass(10 * RESOURCES_EVERY_MS, 100);
  assert.equal(feed.asked, 1);
  call(s.core, ui, 3, "client.focus", { visible: true });
  await s.host.time.pass(RESOURCES_EVERY_MS + 100, 100);
  assert.equal(feed.asked, 2);
  assert.equal(feed.queues.size, 1);
  await s.core.close();
});

test("a_station_from_before_answers_resources_whole_once_and_is_not_asked_again_on_a_timer", async () => {
  const s = await started({ ...base(), "GET /resources": { at: 1, groups: [] } });
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "stationResources", station: S });
  await s.host.time.pass(100, 10);
  apply(s.host, values);
  assert.deepEqual(values.get(1), { at: 1, groups: [] });
  const first = asks(s);
  await s.host.time.pass(3 * RESOURCES_EVERY_MS, 100);
  assert.equal(asks(s) - first, 0);
  await s.core.close();
});

test("hub_station_p2p_warmup_covers_both_arrival_orders_and_ignores_workspace_resources", async () => {
  let hubOnline = false;
  let warmCalls = 0;
  const s = await started(base(), 0, (host): StationWire => {
    const inner = new HostWire(host);
    return {
      request: (st, head, body) => inner.request(st, head, body),
      way: () => (hubOnline ? { path: "hub", relay: "hub.monoid.build" } : null),
      net: () => (hubOnline ? { path: "hub", relay: "hub.monoid.build", rttMs: 800, rxBytes: 0, txBytes: 0, packets: null, measured: null, today: null } : null),
      warmP2p: () => Effect.sync(() => { warmCalls++; }),
    };
  });
  const ui = s.core.connect();

  // Workspace-wide `resources` (without `station`) and `stations` list never trigger P2P warm-up even when Hub is online.
  hubOnline = true;
  subscribe(s.core, ui, 1, { topic: "resources", scope: "ws" });
  subscribe(s.core, ui, 2, { topic: "stations", scope: "ws" });
  await s.host.time.pass(4500, 100);
  assert.equal(warmCalls, 0, "workspace resources and stations list must not warm P2P");
  s.core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  s.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });

  // Order B: single-station detail opens BEFORE Hub confirms the station online, then Hub comes online.
  hubOnline = false;
  subscribe(s.core, ui, 3, { topic: "station", scope: "ws", station: S });
  await s.host.time.pass(2500, 100);
  assert.equal(warmCalls, 0, "no warm-up while Hub is not online");
  hubOnline = true;
  await s.host.time.pass(2500, 100);
  assert.equal(warmCalls, 1, "warms once Hub confirms the station online while detail is open");
  await s.host.time.pass(4500, 100);
  assert.equal(warmCalls, 1, "does not re-warm on subsequent sample ticks while detail stays open");

  // Leaving and reopening detail while Hub is already online (Order A) re-arms and warms immediately.
  s.core.receive(ui, { kind: "unsubscribe", id: 3, unsubscribe: true });
  await s.host.time.pass(100, 10);
  subscribe(s.core, ui, 4, { topic: "station", scope: "ws", station: S });
  await s.host.time.pass(100, 10);
  assert.equal(warmCalls, 2, "reopening detail while Hub is online warms immediately");
  s.core.receive(ui, { kind: "unsubscribe", id: 4, unsubscribe: true });
  await s.host.time.pass(100, 10);

  // Single-station `stationDiag` also warms P2P once Hub comes online.
  hubOnline = false;
  subscribe(s.core, ui, 5, { topic: "stationDiag", station: S });
  await s.host.time.pass(2500, 100);
  assert.equal(warmCalls, 2, "stationDiag waits until Hub is online");
  hubOnline = true;
  await s.host.time.pass(2500, 100);
  assert.equal(warmCalls, 3, "stationDiag warms once Hub confirms the station online");
  await s.core.close();
});
