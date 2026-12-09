// Regression tests for safe-mode + multi-workspace home transitions and bounded 256-rig fan-out:
// 1. `Cloud.reload()` refreshes `this.lock` and clears `joinedLocks` / `planePeers` after home promotion so
//    `pendingAsks()` immediately requests the new home's lock instead of keeping the old home's lock in memory.
// 2. `applyState()` with `wrongHome` (a locked station refusing an unpinned foreign home workspace) preserves the
//    home workspace's metadata, peers, revocations, ways, rigs, lock sync, and does not trigger `rig_due`.
// 3. `followLock()` and `followPersons()` cap concurrent rig sync fan-out to `RIG_SYNC_CONCURRENCY` while keeping
//    full peer station syncs unthrottled and draining all rigs cleanly.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { entryHash } from "../../shared/lock.ts";
import { applyState, pendingAsks } from "../src/cloud/presence.ts";
import { Cloud, joinedLockPath, lockPath, pendingLockPath, writeState } from "../src/cloud/state.ts";
import { RIG_SYNC_CONCURRENCY as LOCK_RIG_CAP, followLock } from "../src/mesh/lock-sync.ts";
import { RIG_SYNC_CONCURRENCY as PERSON_RIG_CAP, followPersons } from "../src/mesh/person-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { wall } from "../src/ops/fibers.ts";
import { WS, bring, ed, handover, station, world } from "./lock-moved-world.ts";

const NOW = 2_000_000;
mock.method(wall, "now", () => NOW * 1000);

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("Cloud.reload() reloads lock.json and clears joinedLocks after home promotion so pendingAsks asks for the new home lock", () => {
  const w = world();
  const wsA = WS;
  const wsB = "ws_promoted_full";
  const data = mkdtempSync(join(tmpdir(), "cloud-reload-home-"));
  const rigId = ed().hex;
  writeState(data, {
    origin: "https://app.still.fail",
    station: rigId,
    workspace: wsA,
    workspace_name: "RigHome",
    name: "box",
    relay_url: "",
    relay_urls: [],
    grant_keys: { keys: [] },
    peers: [],
    revocations: [],
    rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
  });
  const cloud = new Cloud(data, false);
  // (the stations' own leveling of a chain, which only a chain that moved or another control plane's still has:
  // `Cloud.cloudLevel` said off, as there; what a chain that did not move does instead is lock-cloud-level.test.ts's)
  cloud.cloudLevel = () => false;
  cloud.takeLock([w.first], null);
  assert.equal(cloud.chain(null)?.state?.ws, wsA);
  // Premature state frame for wsB sets planeLockSeq >= 0 while wsA is still home.
  cloud.planeLockSeq = 0;

  // Simulate `joinWorkspace` promoting wsB to home and demoting wsA's lock to `locks/<wsA>.json`.
  mkdirSync(dirname(joinedLockPath(data, wsA)), { recursive: true });
  renameSync(lockPath(data), joinedLockPath(data, wsA));
  const pendingHash = "cd".repeat(32);
  writeFileSync(pendingLockPath(data), JSON.stringify({ hash: pendingHash }));
  writeState(data, {
    origin: "https://app.still.fail",
    station: rigId,
    workspace: wsB,
    workspace_name: "FullHome",
    name: "box-full",
    relay_url: "",
    relay_urls: [],
    grant_keys: { keys: [] },
    peers: [],
    revocations: [],
    joined: [{ workspace: wsA, workspace_name: "RigHome", name: "box", peers: [], revocations: [], rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis } }],
  });

  cloud.reload(true);
  assert.equal(cloud.home(), wsB);
  assert.equal(cloud.chain(null), null, "new home has no pinned lock yet");
  assert.equal(cloud.chain(wsA)?.state?.ws, wsA, "demoted old home lock is loaded from joinedLocks");
  assert.deepEqual(pendingAsks(cloud, new Set()), [null], "pendingAsks immediately asks for the new home lock");
});

test("applyState with wrongHome preserves home workspace fields, skips foreign lock sync, and does not trigger rig_due", () => {
  const w = world();
  const wsA = WS;
  const wsB = "ws_unlocked_other";
  const me = w.stations[0]!;
  const peerA = w.stations[1]!;
  const data = mkdtempSync(join(tmpdir(), "presence-wrong-home-"));
  const homeRig = { id: ed().hex, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" };
  writeState(data, {
    origin: "https://app.still.fail",
    station: me.hex,
    workspace: wsA,
    workspace_name: "LockedA",
    name: "host-a",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: { keys: [] },
    peers: [{ id: peerA.hex, name: "peer-a" }],
    revocations: [{ kind: "sub", id: "old-rev", at: NOW - 10 }],
    ways: { relays: ["https://own.example"], off: [] },
    rigs: [homeRig],
    rig_pending: {
      [wsA]: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis, at: NOW },
    },
  });
  const cloud = new Cloud(data, false);
  // (the stations' own leveling of a chain, which only a chain that moved or another control plane's still has:
  // `Cloud.cloudLevel` said off, as there; what a chain that did not move does instead is lock-cloud-level.test.ts's)
  cloud.cloudLevel = () => false;
  cloud.takeLock([w.first], null);

  const sent: unknown[] = [];
  // Control plane sends a frame trying to promote unlocked wsB to home and demote locked wsA to a rig in `workspaces`.
  applyState(cloud, JSON.stringify({
    type: "state",
    workspace: wsB,
    workspace_name: "UnlockedB",
    name: "host-b",
    origin: "https://evil.example",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    peers: [{ id: ed().hex, name: "foreign-peer" }],
    revocations: [{ kind: "sub", id: "foreign-rev", at: NOW }],
    ways: { relays: ["https://foreign.example"], off: [] },
    rigs: [{ id: ed().hex, name: "foreign-rig", owner: "bob", owner_email: "bob@example.com", owner_name: "Bob" }],
    lock: { seq: 5, hash: "ef".repeat(32), genesis: "11".repeat(32) },
    workspaces: [
      {
        workspace: wsA,
        workspace_name: "LockedA",
        name: "host-a",
        peers: [{ id: peerA.hex, name: "peer-a" }],
        revocations: [],
        rig: { owner: "alice" },
        lock: { seq: 0, hash: entryHash(w.first), genesis: entryHash(w.first) },
      },
    ],
  }), (f) => sent.push(f));

  assert.equal(cloud.state?.workspace, wsA);
  assert.equal(cloud.state?.workspace_name, "LockedA", "home workspace_name must not be overwritten by foreign frame");
  assert.equal(cloud.state?.name, "host-a", "home station name must not be overwritten by foreign frame");
  assert.deepEqual(cloud.state?.ways, { relays: ["https://own.example"], off: [] }, "home ways preserved");
  assert.deepEqual(cloud.state?.revocations, [{ kind: "sub", id: "old-rev", at: NOW - 10 }], "home revocations preserved");
  assert.deepEqual(cloud.state?.peers.map((p: any) => p.id), [peerA.hex], "home peers preserved");
  assert.deepEqual(cloud.state?.rigs?.map((r) => r.id), [homeRig.id], "home rigs preserved");
  assert.equal(cloud.state?.rig_due, undefined, "refused home move must not schedule rig_due for home workspace");
  assert.deepEqual(sent, [], "must not send lock.get against foreign workspace's lock head");
});

test("followLock bounds concurrent rig syncs to RIG_SYNC_CONCURRENCY while draining all rigs and keeping full peers unthrottled", async () => {
  const w = world();
  // (a chain that moved: the stations' own to keep level; one that did not asks no rig, lock-cloud-level.test.ts)
  const s0 = station(w, 0);
  const fullPeer = w.stations[1]!.hex;
  const rigIds = Array.from({ length: LOCK_RIG_CAP * 2 + 4 }, () => ed().hex);
  s0.rigVouched = () => true;
  s0.update((st) => {
    st.peers = [{ id: w.stations[0]!.hex }, { id: fullPeer }];
    st.rigs = rigIds.map((id, i) => ({ id, name: `rig-${i}`, owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }));
  });
  s0.peersCurrent = true;

  let activeRigs = 0;
  let maxActiveRigs = 0;
  const pending: { peer: string; resolve: () => void }[] = [];
  const completed = new Set<string>();
  const rigSet = new Set(rigIds);

  const stop = followLock(s0, async (peer) => {
    if (rigSet.has(peer)) {
      activeRigs++;
      if (activeRigs > maxActiveRigs) maxActiveRigs = activeRigs;
    }
    await new Promise<void>((resolve) => pending.push({ peer, resolve }));
    if (rigSet.has(peer)) activeRigs--;
    completed.add(peer);
    return { seq: 0, hashes: [entryHash(w.first)] };
  });

  try {
    await flushMicrotasks();
    assert.equal(maxActiveRigs, LOCK_RIG_CAP, "rig lock-sync concurrency is capped");
    assert.ok(pending.some((p) => p.peer === fullPeer), "full peer starts immediately without waiting for rig slots");

    while (pending.length > 0) {
      const batch = pending.splice(0);
      for (const item of batch) item.resolve();
      await flushMicrotasks();
      await flushMicrotasks();
    }

    assert.equal(maxActiveRigs, LOCK_RIG_CAP, "never exceeds rig concurrency cap across batches");
    assert.equal(completed.size, 1 + rigIds.length, "full peer and every rig eventually drained");
  } finally {
    stop();
  }
});

test("followPersons bounds concurrent rig syncs in moved workspaces while draining all vouched rigs", async () => {
  const w = world();
  handover(w);
  const s0 = station(w, 0);
  for (const l of [w.alice, w.bob, w.carol]) bring(s0, l);
  const fullPeer = w.stations[1]!.hex;
  const rigIds = Array.from({ length: PERSON_RIG_CAP * 2 + 3 }, () => ed().hex);
  s0.rigVouched = () => true;
  s0.update((st) => {
    st.peers = [{ id: w.stations[0]!.hex }, { id: fullPeer }];
    st.rigs = rigIds.map((id, i) => ({ id, name: `rig-${i}`, owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }));
  });
  s0.peersCurrent = true;

  let activeRigs = 0;
  let maxActiveRigs = 0;
  const pending: { peer: string; resolve: () => void }[] = [];
  const syncedPeers = new Set<string>();
  const rigSet = new Set(rigIds);
  const chains = personChainsOf(s0);
  const myPersonHashes: Record<string, string[]> = {};
  for (const [g, es] of chains.every()) myPersonHashes[g] = es.map((e) => entryHash(e));
  const myBodyHashes = [...s0.bodies(null).all().keys()];

  const stop = followPersons(s0, chains, async (peer, _ws, req) => {
    if (req?.method === "lock.person.kept") {
      if (rigSet.has(peer)) {
        activeRigs++;
        if (activeRigs > maxActiveRigs) maxActiveRigs = activeRigs;
      }
      await new Promise<void>((resolve) => pending.push({ peer, resolve }));
      if (rigSet.has(peer)) activeRigs--;
      syncedPeers.add(peer);
      return { kept: myPersonHashes };
    }
    if (req?.method === "lock.bodies.kept") return { hashes: myBodyHashes };
    return { ok: true };
  });

  try {
    await flushMicrotasks();
    assert.equal(maxActiveRigs, PERSON_RIG_CAP, "rig person-sync concurrency is capped");
    assert.ok(pending.some((p) => p.peer === fullPeer), "full peer starts immediately without waiting for rig slots");

    while (pending.length > 0) {
      const batch = pending.splice(0);
      for (const item of batch) item.resolve();
      await flushMicrotasks();
      await flushMicrotasks();
    }

    assert.equal(maxActiveRigs, PERSON_RIG_CAP, "never exceeds rig concurrency cap across batches");
    assert.equal(syncedPeers.size, 1 + rigIds.length, "full peer and every vouched rig eventually drained");
  } finally {
    stop();
  }
});
