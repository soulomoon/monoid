// A workspace of 100 stations kept level through one hub (src/mesh/hub-sync.ts) against the mock hub
// (test/mock-hub.ts): 100 connections rather than 100·99/2 = 4950, a change made on one station costs one write to the
// hub and 99 events out of it (O(N), not O(N²)), what each station runs to keep level (ways.ts `levelWays`,
// station-marks.ts `levelMarks`) is the same it runs with any peer and writes nothing back, and station_list reads
// every station's describe straight from the local live mirror (0 RPC).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { HubClient } from "../src/mesh/hub-client.ts";
import { HUB_PEER } from "../src/mesh/hub-protocol.ts";
import { HubSyncBridge } from "../src/mesh/hub-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { StationMarks } from "../src/mesh/station-marks.ts";
import { Ways, setRelays } from "../src/mesh/ways.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const N = 100;
const OURS = ["https://app.still.fail"];
const idOf = (i: number) => i.toString(16).padStart(64, "0");

function workspace(hub: MockHub) {
  const ids = Array.from({ length: N }, (_, i) => idOf(i + 1));
  const peers = ids.map((id, i) => ({ id, name: `s${i}` }));
  return ids.map((id, i) => {
    const data = mkdtempSync(join(tmpdir(), "hub-scale-"));
    writeState(data, { origin: OURS[0]!, station: id, workspace: WS, workspace_name: "Team", name: `s${i}`, relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
    const cloud = new Cloud(data, false);
    applyState(cloud, JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name: `s${i}`, origin: OURS[0], relay_url: OURS[0], relay_urls: OURS, peers, revocations: [] }));
    const ways = new Ways(cloud, join(data, "mesh", "ways.json"));
    const marks = new StationMarks(cloud, join(data, "mesh", "station-marks.json"));
    const timers = manualTimers();
    const client = new HubClient({ url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => [WS], cursorPath: null, dial: hub.dial, after: timers.after });
    const bridge = new HubSyncBridge(client, {
      cloud, chains: personChainsOf(cloud), ways, marks, after: timers.after,
      describe: async () => ({ version: "0.1.1", name: `s${i}`, load: { cpu: i } }),
    });
    return { id, cloud, ways, marks, client, bridge };
  });
}

test("100 stations through one hub: N connections, O(N) messages a change, local mirror read for station_list", async () => {
  const hub = new MockHub();
  const stations = workspace(hub);
  for (const s of stations) {
    s.bridge.start();
    s.client.start();
  }
  await settle(hub);

  // ① One connection a station: N, not N(N-1)/2.
  assert.equal(hub.counts.dials, N);
  assert.equal(hub.open(), N);
  assert.ok(stations.every((s) => s.client.connected()));
  assert.ok(stations.every((s) => s.bridge.idle()));

  // ② A change of the workspace's ways on one station: one write to the hub, N-1 events, each station level with it
  // by its own sync against the hub (nothing written back).
  hub.resetCounts();
  const record = setRelays(stations[0]!.ways, WS, ["https://relay.example.test"], "test");
  await settle(hub);
  assert.equal(hub.frames("in", "state.put"), 1);
  assert.equal(hub.frames("out", "state.event"), N - 1);
  for (const s of stations) assert.deepEqual(s.ways.record(WS), record, `station ${s.id.slice(-2)} took the ways`);
  const perChange = hub.frames("in") + hub.frames("out");
  assert.ok(perChange <= 2 * N + 2, `a change cost ${perChange} frames`);
  assert.ok(perChange < (N * (N - 1)) / 2 / 10);

  // A station's own mark: the same.
  hub.resetCounts();
  const mark = stations[41]!.marks.change({ name: "forty-two" }, { name: "s41", emoji: "", icon: "" });
  await settle(hub);
  assert.equal(hub.frames("in", "state.put"), 1);
  assert.equal(hub.frames("out", "state.event"), N - 1);
  for (const s of stations) assert.deepEqual(s.marks.record(stations[41]!.id), mark);

  // A file of the agents' memory and a lock entry written to the hub (what MemorySync and lock-sync.ts offer it):
  // one write, N-1 events, every station's mirror holding it.
  hub.resetCounts();
  const rec = { hash: "h1", at: 1, prev: null, station: stations[7]!.id };
  await stations[7]!.bridge.mirror.call(HUB_PEER, null, { method: "memory.put", files: { "MEMORY.md": rec }, blobs: { h1: Buffer.from("- a fact\n").toString("base64") } });
  await stations[8]!.bridge.mirror.put(WS, "lock", "e1", { seq: 0, prev: null });
  await settle(hub);
  assert.equal(hub.frames("in", "state.put"), 2);
  assert.equal(hub.frames("out", "state.event"), 2 * (N - 1));
  for (const s of stations) {
    assert.deepEqual((await s.bridge.mirror.call(HUB_PEER, null, { method: "memory.get" })).files, { "MEMORY.md": rec });
    assert.deepEqual(s.bridge.mirror.get(WS, "lock", "e1")?.value, { seq: 0, prev: null });
  }
  // A write over a version another station wrote meanwhile is refused (compare-and-set), the hub's value taken.
  const stale = stations[10]!.bridge.mirror.get(WS, "memory", "MEMORY.md")!.seq;
  await stations[9]!.bridge.mirror.put(WS, "memory", "MEMORY.md", { rec: { hash: "h2" } }, true);
  await settle(hub);
  await assert.rejects(stations[10]!.client.statePut(WS, "memory", "MEMORY.md", { rec: { hash: "h3" } }, { expectedSeq: stale }), (e: any) => e.code === "cas_mismatch" && e.detail.currentValue.rec.hash === "h2");
  await settle(hub);

  // Quiet once level: nothing more goes either way.
  await settle(hub);
  hub.resetCounts();
  await settle(hub);
  assert.equal(hub.frames("in") + hub.frames("out"), 0);

  // ③ station_list: every station's describe is already live in the local mirror (0 RPCs).
  hub.resetCounts();
  const described = stations[0]!.bridge.mirror.values(WS, "describe");
  assert.equal(described.size, N);
  assert.deepEqual(described.get(stations[63]!.id)?.value, { version: "0.1.1", name: "s63", load: { cpu: 63 } });
  assert.equal(hub.frames("in"), 0);
  assert.equal(hub.frames("out"), 0);

  for (const s of stations) {
    s.bridge.stop();
    s.client.stop();
    await s.ways.written();
    await s.marks.written();
  }
});
