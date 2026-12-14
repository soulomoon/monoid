// A station asks nothing of the stations of a workspace it is a rig of (rig/AGENTS.md): they bring it the ways, the
// lock and the persons' logs, and each refuses what it asks (`a rig asks nothing of a station`, mesh/peer.ts). A rig
// that asked anyway was refused and tried again for ever, every station of every rig workspace a few times an hour.
// So `followWays`, `followPersons` and `followLock` pass over such a workspace, by workspace: a station whole in one
// workspace and a rig in another keeps the whole one level as before.
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Cloud } from "../src/cloud/state.ts";
import { followLock } from "../src/mesh/lock-sync.ts";
import { followPersons } from "../src/mesh/person-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { Ways, followWays, tellWays } from "../src/mesh/ways.ts";
import { wall } from "../src/ops/fibers.ts";
import { WS, WS2, type World, bring, ed, handover, station, world } from "./lock-moved-world.ts";

const NOW = 2_000_000;
mock.method(wall, "now", () => NOW * 1000);

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const rigSelf = (w: World) => ({ owner: "alice", owner_email: "alice@x", owner_name: "alice", person: w.alice.genesis });
const rigOf = (id: string) => ({ id, name: "build-box", owner: "alice", owner_email: "alice@x", owner_name: "alice" });

/// Station s0 of a moved workspace `WS` it is in the state of (so it keeps the lock and logs level there), its rig
/// `rig` signed for.
function whole(): { w: World; c: Cloud; rig: string } {
  const w = world();
  handover(w);
  const c = station(w, 0);
  for (const l of [w.alice, w.bob, w.carol]) bring(c, l);
  const rig = ed().hex;
  c.rigVouched = () => true;
  c.update((st) => void (st.rigs = [rigOf(rig)]));
  c.peersCurrent = true;
  return { w, c, rig };
}

/// The same station a rig in a second moved workspace `WS2`, whose state names it too; that workspace's own rig named.
function mixed(): { w: World; w2: World; c: Cloud; rig: string; rig2: string } {
  const { w, c, rig } = whole();
  const w2 = world(WS2);
  w2.stations[0] = w.stations[0]!;
  handover(w2);
  const rig2 = ed().hex;
  c.update((st) => void (st.joined = [{ workspace: WS2, workspace_name: "Other", name: "s0", peers: w2.stations.map((s) => ({ id: s.hex })), revocations: [], locked: true, rigs: [rigOf(rig2)], rig: rigSelf(w2) }]));
  c.takeLock([w2.first], WS2);
  c.takeLock([w2.first, w2.moved], WS2, true);
  for (const l of [w2.alice, w2.bob, w2.carol]) bring(c, l, true, WS2);
  return { w, w2, c, rig, rig2 };
}

/// Every station asked, as a station that refuses a rig answers: refused.
function asking() {
  const asked: string[] = [];
  const call = async (peer: string, _ws: string | null, request: any) => {
    asked.push(`${peer}:${request?.method}`);
    throw new Error("a rig asks nothing of a station");
  };
  // (the retries a refusal arms, fired by the test alone)
  const due: (() => void)[] = [];
  const after = (_ms: number, f: () => void) => {
    due.push(f);
    return () => {};
  };
  return { asked, call, due, after };
}

/// The three followers of `c`, stopped by the function they return.
function follow(c: Cloud, call: (peer: string, ws: string | null, request: any) => Promise<any>, after: (ms: number, f: () => void) => () => void): () => void {
  const ways = new Ways(c, join(c.data, "mesh", "ways.json"));
  const stops = [followWays(ways, call, after), followPersons(c, personChainsOf(c), call, after), followLock(c, call, after)];
  return () => {
    for (const s of stops) s();
  };
}

const methods = (asked: string[], peers: Set<string>) => [...new Set(asked.filter((a) => peers.has(a.split(":")[0]!)).map((a) => a.split(":")[1]!))].sort();

test("a station that is a rig of its one workspace asks none of its stations or rigs the ways, the lock or a person's log", async () => {
  const { w, c, rig } = whole();
  c.update((st) => void (st.rig = rigSelf(w)));
  assert.equal(c.isRigOnly(), true);
  const { asked, call, after } = asking();
  const stop = follow(c, call, after);
  try {
    await flush();
    await flush();
    console.log(`asked: ${JSON.stringify(asked)}`);
    assert.ok(!asked.some((a) => a.startsWith(`${rig}:`)), "nor its rig");
    assert.deepEqual(asked, [], "nothing asked of the workspace's stations or rigs");
  } finally {
    stop();
  }
});

test("a station whole in one workspace and a rig in another keeps the whole one level and asks nothing in the other", async () => {
  const { w, w2, c, rig, rig2 } = mixed();
  const memberships = c.memberships().map((m) => `${m.workspace === WS ? "WS" : "WS2"}:${m.rig === undefined ? "whole" : "rig"}`);
  assert.deepEqual(memberships, ["WS:whole", "WS2:rig"]);
  const { asked, call, after } = asking();
  const stop = follow(c, call, after);
  try {
    await flush();
    await flush();
    const me = w.stations[0]!.hex;
    const wholePeers = new Set([...w.stations.map((s) => s.hex), rig].filter((id) => id !== me));
    const rigPeers = new Set([...w2.stations.map((s) => s.hex), rig2].filter((id) => id !== me));
    console.log(`whole workspace asked: ${methods(asked, wholePeers).join(" ")}; rig workspace asked: ${methods(asked, rigPeers).join(" ") || "none"}`);
    assert.deepEqual(methods(asked, wholePeers), ["lock.kept", "lock.person.kept", "ways.get"], "the whole workspace's stations kept level as before");
    assert.ok(asked.some((a) => a.startsWith(`${rig}:`)), "and its rig");
    assert.deepEqual(asked.filter((a) => rigPeers.has(a.split(":")[0]!)), [], "nothing asked in the workspace it is a rig of");
  } finally {
    stop();
  }
});

test("a whole station turned a rig asks its workspace's stations nothing more, its retries come due too", async () => {
  const { w, c } = whole();
  const { asked, call, due, after } = asking();
  const stop = follow(c, call, after);
  try {
    await flush();
    await flush();
    assert.ok(asked.length > 0, "whole: its stations asked");
    asked.length = 0;
    c.update((st) => void (st.rig = rigSelf(w)));
    await flush();
    for (const f of due.splice(0)) f();
    await flush();
    await flush();
    console.log(`asked after turning a rig: ${JSON.stringify(asked)}`);
    assert.deepEqual(asked, [], "a rig now: nothing asked, a retry come due neither");
  } finally {
    stop();
  }
});

test("a station that is a rig of its workspace tells no member's device of the ways the plane says there", () => {
  for (const rig of [false, true]) {
    const { w, c } = whole();
    if (rig) c.update((st) => void (st.rig = rigSelf(w)));
    const told: string[] = [];
    const stop = tellWays(new Ways(c, join(c.data, "mesh", "ways.json")), (event, data: any) => told.push(`${event}:${data.workspace}`));
    try {
      c.update((st) => void (st.ways = { relays: ["https://relay.example"], off: [] }));
      console.log(`${rig ? "rig" : "whole"}: told ${JSON.stringify(told)}`);
      assert.deepEqual(told, rig ? [] : [`ways:${WS}`], rig ? "a rig there: no device of it to tell" : "whole: its devices told");
    } finally {
      stop();
    }
  }
});

test("a joined workspace whose moved chain the plane offered: a whole station asks its stations for what pins it, a rig of it none", async () => {
  for (const rig of [false, true]) {
    const { w, c } = whole();
    const w2 = world(WS2);
    w2.stations[0] = w.stations[0]!;
    handover(w2);
    c.update((st) => void (st.joined = [{ workspace: WS2, workspace_name: "Other", name: "s0", peers: w2.stations.map((s) => ({ id: s.hex })), revocations: [], locked: true, ...(rig ? { rig: rigSelf(w2) } : {}) }]));
    assert.equal(c.leftOut(WS2), "unpinned");
    const { asked, call, after } = asking();
    const stop = followLock(c, call, after);
    try {
      c.offerMoved(WS2, [w2.first, w2.moved]);
      await flush();
      await flush();
      const others = new Set(w2.stations.slice(1).map((s) => s.hex));
      const got = asked.filter((a) => others.has(a.split(":")[0]!));
      console.log(`${rig ? "rig" : "whole"}: asked ${methods(got, others).join(" ") || "none"}`);
      if (rig) assert.deepEqual(got, [], "a rig there is given what pins it: it asks none");
      else assert.ok(got.length > 0, "a whole station asks a station of it");
    } finally {
      stop();
    }
  }
});
