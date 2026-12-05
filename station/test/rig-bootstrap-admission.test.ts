// A rig (mixed-mode or pure) or station joining a locked workspace whose chain moved, or a joined rig awaiting its
// workspace lock (`unpinned`/`pending`), must accept bootstrap messages from control-plane-listed workspace peers so
// post-move stations can deliver `lock.person.*`/`lock.bodies.*` and owner-signed `rig.added`/`rig.proof` without
// deadlocking on `a rig does not serve outside workspaces` or dropping the connection before the first stream.
// Meanwhile outsiders, unlocked-under-locked-home workspaces (`home`), broken locks, and post-bootstrap unprotected or
// removed stations remain fail-closed.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { type AddBody, type Kind, type SettingsBody, signedBytes } from "../../client/core-ts/src/rig-form.ts";
import { entryHash, personFold } from "../../shared/lock.ts";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, NOT_GIVEN, pendingLockPath, writeState } from "../src/cloud/state.ts";
import { PeerBus, Refused } from "../src/mesh/bus.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall, servePeer } from "../src/mesh/peer.ts";
import { bodiesSyncWith, personSyncWith } from "../src/mesh/person-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { wall } from "../src/ops/fibers.ts";
import { Rig } from "../src/rig/module.ts";
import { RIG_ADD_NEEDS_PIN } from "../src/rig/grants.ts";
import { RigAdds } from "../src/rigs/adds.ts";
import { RigOutbox, isTransientRigRefusal } from "../src/rigs/carry.ts";
import { RigMeetLoop, chainForRigAdd, enqueueRigAddRecovery } from "../src/rigs/module.ts";
import { Log, WS, WS2, type Key, bring, ed, handover, signed as signEntry, station, world } from "./lock-moved-world.ts";
import { memoryMesh } from "./memory-mesh.ts";

const NOW = 2_000_000;
mock.method(wall, "now", () => NOW * 1000);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
const says = <B>(kind: Kind, body: B, by: Key) => ({ body, sig: { key: by.id, sig: by.sign(Buffer.from(signedBytes(kind, body, sha256))) } });

async function serveOn(endpoint: Awaited<ReturnType<ReturnType<typeof memoryMesh>["bind"]>>, cloud: Cloud, bus: PeerBus) {
  void (async () => {
    for (;;) {
      const conn = await endpoint.accept();
      if (!conn) break;
      void servePeer(conn, cloud, bus).catch(() => {}).finally(() => conn.close(0, ""));
    }
  })();
}

test("mixed-mode rig joining a moved workspace accepts rig.proof, rig.added, and lock sync from post-move stations, then unlocks normal RPCs", async () => {
  const w = world();
  handover(w);
  // Add a new station `g1` AFTER the workspace chain moved (by admin `bob`, not present in pre-move chain `w.first`/`w.moved`).
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp, outsiderEp, removedEp] = await Promise.all([bind(), bind(), bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();
  const outsiderKey = outsiderEp.id();
  const removedKey = removedEp.id();
  w.bob.say("station", { key: g1Key });

  // Full station g1 holds the full moved state and vouches for `rigKey`.
  const g1Dir = mkdtempSync(join(tmpdir(), "rig-boot-g1-"));
  const rigDir = mkdtempSync(join(tmpdir(), "rig-boot-rig-"));
  try {
    writeState(g1Dir, {
      origin: "https://app.still.fail",
      station: g1Key,
      workspace: WS,
      workspace_name: "Team",
      name: "peer-a",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [{ id: g1Key, name: "peer-a" }],
      revocations: [],
      rigs: [{ id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }],
    });
    const g1Cloud = new Cloud(g1Dir, false);
    g1Cloud.takeLock([w.first]);
    g1Cloud.takeLock([w.first, w.moved], null, true);
    for (const l of [w.alice, w.bob, w.carol]) bring(g1Cloud, l);
    g1Cloud.peersCurrent = true;
    g1Cloud.rigVouched = (_ws, r) => r.id === rigKey;
    assert.equal(g1Cloud.waiting(null), false);
    assert.ok(g1Cloud.locked()?.state?.stations.has(g1Key), "g1 is in post-move state");
    assert.equal(g1Cloud.chain(null)?.state?.stations.has(g1Key), false, "g1 is NOT in pre-move chain");

    // Mixed-mode station: full in home workspace `WS2`, tasks-only rig in joined workspace `WS`.
    // Control plane lists `peer-a` and `removedKey` as peers of `WS`, and the rig has pinned `WS`'s moved chain.
    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS2,
      workspace_name: "Personal",
      name: "box-home",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: WS,
          workspace_name: "Team",
          name: "rig-a",
          peers: [{ id: g1Key, name: "peer-a" }, { id: removedKey, name: "old" }],
          revocations: [],
          locked: true,
          rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
        },
      ],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([w.first, w.moved], WS);
    rigCloud.peersCurrent = true;
    assert.equal(rigCloud.waiting(WS), true, "rig waits for moved workspace logs/bodies");
    assert.deepEqual(rigCloud.membership(WS)?.peers, [], "post-move peers are absent from pre-move chain");

    const sleep = () => new Promise<void>(() => {});
    const rigBus = new PeerBus({ sleep });
    // Mixed-mode `StationLive` registers an outside handler (`hearsOutside() === true`).
    rigBus.outside(async () => ({ outside: true }));
    rigBus.on("describe", async (_peer, _req, ws) => ({ protocol: 1, tasks: true, ...made.described(ws) }));
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);

    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));
    // Outsider station not listed in `WS` at all.
    const outsiderCloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "x", station: outsiderKey, peers: [{ id: rigKey }], revocations: [] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const outsiderCall = peerCall(outsiderEp, outsiderCloud, (id) => ({ id, relays: [], addrs: [] }));
    const removedCloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "old", station: removedKey, peers: [{ id: rigKey }], revocations: [] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const removedCall = peerCall(removedEp, removedCloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      // 1. While waiting: g1 gets rig.proof and delivers owner-signed rig.added (no "outside workspaces" error!).
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null });
      const addBody: AddBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW, lock: entryHash(w.first) };
      const signedAdd = says("add", addBody, w.alice.app.key);
      // Adversarial: a forged self-signed rig.added from an unverified bootstrap peer MUST be refused before saving!
      const forgedAdd = says("add", addBody, ed());
      await assert.rejects(
        g1Call(rigKey, WS, { method: "rig.added", signed: forgedAdd, chain: w.alice.entries }),
        (e: unknown) => e instanceof Refused && e.message === RIG_ADD_NEEDS_PIN,
      );
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null }, "forged add never persisted");
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.added", signed: signedAdd, chain: w.alice.entries }), { ok: true });
      assert.deepEqual((await g1Call(rigKey, WS, { method: "rig.proof" })).add?.body.rig, rigKey);
      // Adversarial: a subsequent forged rig.added or bad pin MUST NOT overwrite the valid persisted proof!
      await assert.rejects(
        g1Call(rigKey, WS, { method: "rig.added", signed: forgedAdd }),
        (e: unknown) => e instanceof Refused,
      );
      assert.equal((await g1Call(rigKey, WS, { method: "rig.proof" })).add?.sig.key, w.alice.app.key.id, "valid proof preserved");

      // 2. While waiting: non-bootstrap RPCs AND workspace-chain/read lock.* methods get NOT_GIVEN;
      //    lock.person.kept and lock.bodies.kept reveal nothing (empty maps/lists).
      assert.deepEqual(await g1Call(rigKey, WS, { method: "lock.person.kept" }), { logs: {} });
      assert.deepEqual(await g1Call(rigKey, WS, { method: "lock.person.heads" }), { heads: {} });
      assert.deepEqual(await g1Call(rigKey, WS, { method: "lock.bodies.kept" }), { hashes: [] });
      const settingsBody: SettingsBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, seq: 1, open: true, at: NOW };
      for (const req of [
        { method: "lock.head" },
        { method: "lock.kept" },
        { method: "lock.get", after: -1 },
        { method: "lock.put", entries: [w.first] },
        { method: "lock.offer", entries: [w.first] },
        { method: "lock.person.get", genesis: w.alice.genesis },
        { method: "lock.bodies.get", hashes: [] },
        { method: "rig.describe" },
        { method: "describe" },
        { method: "ways.get" },
        { method: "rig.settings", signed: says("settings", settingsBody, w.alice.app.key), chain: w.alice.entries },
      ]) {
        await assert.rejects(g1Call(rigKey, WS, req), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN, `waiting refuses ${req.method} with NOT_GIVEN`);
      }

      // 3. While waiting: outsider (not in control plane's WS peers) is ALWAYS refused as outside workspace.
      for (const req of [{ method: "rig.proof" }, { method: "lock.person.kept" }, { method: "rig.added", signed: signedAdd, chain: w.alice.entries }]) {
        await assert.rejects(outsiderCall(rigKey, WS, req), (e: unknown) => e instanceof Refused && /a rig does not serve outside workspaces/.test(e.message), `outsider refused for ${req.method}`);
      }

      // 4. g1 brings personal logs and statement bodies -> rig exits `waiting` and recognizes g1!
      await personSyncWith(personChainsOf(g1Cloud), g1Call, rigKey, WS);
      await bodiesSyncWith(g1Cloud, g1Call, rigKey, WS);
      assert.equal(rigCloud.waiting(WS), false, "rig exited waiting after receiving logs and bodies");
      assert.ok(rigCloud.membership(WS)?.peers.some((p) => p?.id === g1Key), "g1 is now in rig's admitted peers");
      assert.equal(rigCloud.membership(WS)?.peers.some((p) => p?.id === removedKey), false, "removedKey is NOT in state4Moved");

      // 5. Normal RPCs from g1 now succeed.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.settings", signed: says("settings", settingsBody, w.alice.app.key), chain: w.alice.entries }), { ok: true });
      const desc = await g1Call(rigKey, WS, { method: "rig.describe" });
      assert.equal(desc.rig?.open, true);

      // 6. Once waiting is over, an unprotected/removed station listed by cloud is strictly refused (no bootstrap bypass!).
      for (const req of [{ method: "lock.person.kept" }, { method: "rig.proof" }, { method: "rig.added", signed: signedAdd, chain: w.alice.entries }]) {
        await assert.rejects(removedCall(rigKey, WS, req), (e: unknown) => e instanceof Refused && /a rig does not serve outside workspaces/.test(e.message), `post-waiting removed peer refused for ${req.method}`);
      }
    } finally {
      g1Call.close?.();
      outsiderCall.close?.();
      removedCall.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close(), outsiderEp.close(), removedEp.close()]);
    }
  } finally {
    rmSync(g1Dir, { recursive: true, force: true });
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("pure rig (hearsOutside=false) in a moved home workspace does not drop post-move station connection before lock sync", async () => {
  const w = world();
  handover(w);
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp, strangerEp] = await Promise.all([bind(), bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();
  w.alice.say("station", { key: g1Key });

  const g1Dir = mkdtempSync(join(tmpdir(), "rig-pure-g1-"));
  const rigDir = mkdtempSync(join(tmpdir(), "rig-pure-rig-"));
  try {
    writeState(g1Dir, {
      origin: "https://app.still.fail",
      station: g1Key,
      workspace: WS,
      workspace_name: "Team",
      name: "peer-a",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [{ id: g1Key, name: "peer-a" }],
      revocations: [],
      rigs: [{ id: rigKey, name: "pure-rig", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }],
    });
    const g1Cloud = new Cloud(g1Dir, false);
    g1Cloud.takeLock([w.first]);
    g1Cloud.takeLock([w.first, w.moved], null, true);
    for (const l of [w.alice, w.bob, w.carol]) bring(g1Cloud, l);
    g1Cloud.peersCurrent = true;
    g1Cloud.rigVouched = (_ws, r) => r.id === rigKey;

    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS,
      workspace_name: "Team",
      name: "pure-rig",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
    });
    writeFileSync(pendingLockPath(rigDir), JSON.stringify({ hash: entryHash(w.first) }));
    const rigCloud = new Cloud(rigDir, false);
    // Plane state frame lists post-move `g1`, then brings the moved chain -> `planePeers` has `g1`, filtered `st.peers` is `[]`.
    applyState(rigCloud, JSON.stringify({
      type: "state",
      workspace: WS,
      workspace_name: "Team",
      name: "pure-rig",
      peers: [{ id: g1Key, name: "peer-a" }],
      grant_keys: { keys: [] },
      revocations: [],
      rig: { owner: "alice" },
    }));
    applyState(rigCloud, JSON.stringify({ type: "lock", entries: [w.first, w.moved] }));
    assert.equal(rigCloud.waiting(null), true);
    assert.deepEqual(rigCloud.membership(WS)?.peers, []);

    const sleep = () => new Promise<void>(() => {});
    const rigBus = new PeerBus({ sleep }); // Pure rig: NO `.outside()` registered -> hearsOutside() === false!
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);

    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));
    const strangerCloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "stranger", station: strangerEp.id(), peers: [{ id: rigKey }], revocations: [] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const strangerCall = peerCall(strangerEp, strangerCloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      // Stranger not in control plane roster is rejected immediately.
      await assert.rejects(strangerCall(rigKey, WS, { method: "lock.person.kept" }));
      // Post-move g1 connects, syncs logs/bodies, and breaks the deadlock.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null });
      await personSyncWith(personChainsOf(g1Cloud), g1Call, rigKey, WS);
      await bodiesSyncWith(g1Cloud, g1Call, rigKey, WS);
      assert.equal(rigCloud.waiting(null), false);
      assert.ok(rigCloud.membership(WS)?.peers.some((p) => p?.id === g1Key));
      assert.equal((await g1Call(rigKey, WS, { method: "rig.describe" })).rig?.owner, "alice");
    } finally {
      g1Call.close?.();
      strangerCall.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close(), strangerEp.close()]);
    }
  } finally {
    rmSync(g1Dir, { recursive: true, force: true });
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("joined rig in unpinned/pending state accepts only rig.added and rig.proof from workspace peers, never lock.* or unlocked-under-locked-home", async () => {
  const w = world();
  const h = world(WS2);
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp, unlockedEp] = await Promise.all([bind(), bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();
  const unlockedKey = unlockedEp.id();
  const WS_UNLOCKED = "ws-unlocked-3";

  const rigDir = mkdtempSync(join(tmpdir(), "rig-unpinned-"));
  try {
    // Mixed-mode station: locked home WS2, joined rig in locked WS (unpinned!), and joined rig in unlocked WS_UNLOCKED (`leftOut === "home"`).
    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS2,
      workspace_name: "Home",
      name: "box",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: WS,
          workspace_name: "Team",
          name: "rig-a",
          peers: [{ id: g1Key, name: "peer-a" }],
          revocations: [],
          locked: true,
          rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
        },
        {
          workspace: WS_UNLOCKED,
          workspace_name: "Unlocked",
          name: "us-u",
          peers: [{ id: unlockedKey, name: "u1" }],
          revocations: [],
          rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
        },
      ],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([h.first]);
    rigCloud.peersCurrent = true;
    assert.equal(rigCloud.leftOut(WS), "unpinned");
    assert.equal(rigCloud.leftOut(WS_UNLOCKED), "home");
    assert.equal(rigCloud.membership(WS), null);
    assert.equal(rigCloud.membership(WS_UNLOCKED), null);

    const sleep = () => new Promise<void>(() => {});
    const rigBus = new PeerBus({ sleep });
    rigBus.outside(async () => ({ outside: true }));
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);

    const g1Cloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "peer-a", station: g1Key, peers: [], revocations: [], rigs: [{ id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));
    const uCloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS_UNLOCKED, workspace_name: "Unlocked", name: "u1", station: unlockedKey, peers: [], revocations: [], rigs: [{ id: rigKey, name: "us-u", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const uCall = peerCall(unlockedEp, uCloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      // Unpinned joined rig: rig.proof works, lock.* and rig.settings return NOT_GIVEN.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null });
      for (const req of [{ method: "lock.person.kept" }, { method: "rig.describe" }, { method: "ways.get" }]) {
        await assert.rejects(g1Call(rigKey, WS, req), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN, `unpinned refuses ${req.method} with NOT_GIVEN`);
      }

      // Owner-signed rig.added writes joinedPendingPath -> transitions leftOut from "unpinned" to "pending".
      const addBody: AddBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW, lock: entryHash(w.first) };
      const signedAdd = says("add", addBody, w.alice.app.key);
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.added", signed: signedAdd, chain: w.alice.entries }), { ok: true });
      assert.equal(rigCloud.leftOut(WS), "pending");
      assert.equal(rigCloud.pendingLock(WS), entryHash(w.first));

      // Pending joined rig: rig.proof returns the saved proof, non-bootstrap methods still return NOT_GIVEN.
      assert.equal((await g1Call(rigKey, WS, { method: "rig.proof" })).add?.body.lock, entryHash(w.first));
      await assert.rejects(g1Call(rigKey, WS, { method: "rig.describe" }), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN);

      // Unlocked joined workspace under a locked home (`leftOut === "home"`): NEVER bootstrapped!
      for (const req of [{ method: "rig.proof" }, { method: "rig.added", signed: signedAdd, chain: w.alice.entries }]) {
        await assert.rejects(uCall(rigKey, WS_UNLOCKED, req), (e: unknown) => e instanceof Refused && /a rig does not serve outside workspaces/.test(e.message), `leftOut=home refuses ${req.method}`);
      }
    } finally {
      g1Call.close?.();
      uCall.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close(), unlockedEp.close()]);
    }
  } finally {
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("bootstrap waiting peer cannot fork-switch personal logs (fork=false) and removed stations stay excluded even when a body is lacking", async () => {
  const w = world();
  handover(w);
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [bootEp, rigEp] = await Promise.all([bind(), bind()]);
  const bootKey = bootEp.id();
  const rigKey = rigEp.id();
  const removedKey = ed().hex;

  // Add then explicitly remove `removedKey` in alice's log, and add one extra statement for `bootKey` whose body we
  // intentionally withhold so `syncingMoved` stays true while `outOf` already knows `removedKey` was removed.
  const remAdded = w.alice.say("station", { key: removedKey });
  w.alice.say("station.remove", { key: removedKey, cancels: [remAdded.h] });
  w.alice.say("station", { key: bootKey });

  // Build a REAL cryptographically valid, longer competing fork off alice's genesis (validated by `personFold`!).
  const forkEntries: any[] = [w.alice.entries[0]!];
  let prevHash = w.alice.genesis;
  for (let seq = 1; seq <= w.alice.entries.length + 3; seq++) {
    const devKey = ed();
    const e = signEntry(
      { v: 1, ws: "person:alice", seq, prev: prevHash, at: NOW + seq, kind: "device", body: { key: devKey.id, id: devKey.hex, label: `fork-${seq}`, sign_key: devKey.id } },
      w.alice.app.key,
    );
    forkEntries.push(e);
    prevHash = entryHash(e);
  }
  // Prove the competing fork is genuinely valid on its own (would win fork choice under fork=true!).
  assert.equal(personFold(forkEntries, "alice").genesis, w.alice.genesis);

  const rigDir = mkdtempSync(join(tmpdir(), "rig-fork-clean-"));
  try {
    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS,
      workspace_name: "Team",
      name: "rig-fork",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [{ id: bootKey, name: "boot" }, { id: removedKey, name: "removed" }],
      revocations: [],
      rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
    });
    const cloud2 = new Cloud(rigDir, false);
    cloud2.takeLock([w.first, w.moved] as never);
    applyState(cloud2, JSON.stringify({ type: "state", peers: [{ id: bootKey, name: "boot" }, { id: removedKey, name: "removed" }] }));
    cloud2.peersCurrent = true;
    personChainsOf(cloud2).take(w.alice.genesis, "alice", w.alice.entries, WS, true);
    const keptBodiesWithoutBoot = [...w.alice.bodies.values(), ...w.bob.bodies.values()].filter((b: any) => !(b?.kind === "station" && b?.key === bootKey));
    cloud2.takeBodies(null, keptBodiesWithoutBoot);
    assert.equal(cloud2.waiting(null), false, "root log present -> waiting is false");
    assert.equal(cloud2.bootstrapPeer(bootKey, WS), "waiting", "bootKey admitted while its body is missing");
    assert.equal(cloud2.bootstrapPeer(removedKey, WS), null, "explicitly removed station is NEVER admitted by bootstrapPeer");

    const headBefore = entryHash(personChainsOf(cloud2).kept(w.alice.genesis)!.at(-1) as any);
    const bus2 = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
    const made2 = new Rig({ data: rigDir, cloud: cloud2, bus: bus2, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, cloud2, bus2);
    const bootCloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "boot", station: bootKey, peers: [{ id: rigKey }], revocations: [] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const bootCall = peerCall(bootEp, bootCloud, (id) => ({ id, relays: [], addrs: [] }));
    try {
      // Competing longer valid fork offered by unverified bootstrap peer MUST NOT switch active head (fork=false)!
      const offerRes = await bootCall(rigKey, WS, { method: "lock.person.offer", genesis: w.alice.genesis, entries: forkEntries });
      assert.equal(offerRes.taken, 0, "longer competing fork is ignored under fork=false");
      assert.equal(entryHash(personChainsOf(cloud2).kept(w.alice.genesis)!.at(-1) as any), headBefore, "active head unchanged after lock.person.offer");
      await assert.rejects(bootCall(rigKey, WS, { method: "lock.person.put", chain: forkEntries }), (e: unknown) => e instanceof Refused);
      assert.equal(entryHash(personChainsOf(cloud2).kept(w.alice.genesis)!.at(-1) as any), headBefore, "active head unchanged after lock.person.put");
      // Bootstrap peer cannot read local logs or bodies even when cloud2 holds them.
      assert.deepEqual(await bootCall(rigKey, WS, { method: "lock.person.kept" }), { logs: {} });
      assert.deepEqual(await bootCall(rigKey, WS, { method: "lock.bodies.kept" }), { hashes: [] });
      await assert.rejects(bootCall(rigKey, WS, { method: "lock.person.get", genesis: w.alice.genesis }), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN);

      // Unrelated stranger genesis AND cross-workspace WS2 genesis MUST NOT mutate PersonChains or heardIn(WS)!
      const stranger = new Log("stranger");
      const otherWsLog = new Log("dan");
      personChainsOf(cloud2).take(otherWsLog.genesis, "dan", otherWsLog.entries, WS2, true);
      assert.equal(personChainsOf(cloud2).heardIn(WS).some(([g]) => g === otherWsLog.genesis), false);
      assert.deepEqual(
        await bootCall(rigKey, WS, { method: "lock.person.offer", genesis: stranger.genesis, entries: stranger.entries }),
        { taken: 0, head: { seq: -1, hash: null } },
      );
      assert.equal(personChainsOf(cloud2).kept(stranger.genesis), null, "stranger genesis never stored");
      assert.deepEqual(
        await bootCall(rigKey, WS, { method: "lock.person.offer", genesis: otherWsLog.genesis, entries: otherWsLog.entries }),
        { taken: 0, head: { seq: -1, hash: null } },
      );
      assert.equal(personChainsOf(cloud2).heardIn(WS).some(([g]) => g === otherWsLog.genesis), false, "WS2 log never leaked into WS heardIn");
      await assert.rejects(bootCall(rigKey, WS, { method: "lock.person.put", chain: stranger.entries }), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN);
      await assert.rejects(bootCall(rigKey, WS, { method: "lock.person.put", chain: otherWsLog.entries }), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN);
      assert.equal(personChainsOf(cloud2).heardIn(WS).some(([g]) => g === otherWsLog.genesis), false, "WS2 log still not in WS heardIn after put");
    } finally {
      bootCall.close?.();
      await made2.close();
    }
  } finally {
    await Promise.all([bootEp.close(), rigEp.close()]);
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("dual-sig rig.added on bootstrap (valid pin + forged outer signed) pins lock without saving or overwriting proof", async () => {
  const w = world();
  const h = world(WS2);
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp] = await Promise.all([bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();
  const rigDir = mkdtempSync(join(tmpdir(), "rig-dualsig-"));
  try {
    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS2,
      workspace_name: "Home",
      name: "box",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      joined: [{
        workspace: WS,
        workspace_name: "Team",
        name: "rig-a",
        peers: [{ id: g1Key, name: "peer-a" }],
        revocations: [],
        locked: true,
        rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
      }],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([h.first]);
    rigCloud.peersCurrent = true;
    const rigBus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
    rigBus.outside(async () => ({ outside: true }));
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);
    const g1Cloud = Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: WS, workspace_name: "Team", name: "peer-a", station: g1Key, peers: [], revocations: [], rigs: [{ id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }] },
      lock: null,
      peersCurrent: true,
      listeners: new Set(),
      relays: () => [],
    });
    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));
    try {
      const addBody: AddBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW, lock: entryHash(w.first) };
      const validPin = says("add", addBody, w.alice.app.key);
      const forgedOuter = says("add", addBody, ed());

      // Dual-sig on bootstrap with forged outer `signed` + valid `pin`: names pending lock, does NOT save forged outer proof.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.added", signed: forgedOuter, pin: validPin, chain: w.alice.entries }), { ok: true });
      assert.equal(rigCloud.pendingLock(WS), entryHash(w.first), "valid pin named pending lock");
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null }, "forged outer signed NOT persisted as proof");

      // Owner-signed `rig.added` stores valid proof, and a subsequent dual-sig replay with forged outer MUST NOT overwrite it.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.added", signed: validPin, chain: w.alice.entries }), { ok: true });
      assert.equal((await g1Call(rigKey, WS, { method: "rig.proof" })).add?.sig.key, w.alice.app.key.id);
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.added", signed: forgedOuter, pin: validPin, chain: w.alice.entries }), { ok: true });
      assert.equal((await g1Call(rigKey, WS, { method: "rig.proof" })).add?.sig.key, w.alice.app.key.id, "valid proof preserved");
    } finally {
      g1Call.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close()]);
    }
  } finally {
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("bodiesSyncWith chunks 4097 full-sized member bodies within the 1 MiB mesh wire envelope cap", async () => {
  const total = 4097;
  const MAX_WIRE = 1024 * 1024;
  const bodiesMap = new Map<string, unknown>();
  for (let i = 0; i < total; i++) {
    bodiesMap.set(`h${i}`, {
      ws: WS,
      kind: "member",
      sub: `user-${String(i).padStart(5, "0")}-long-member-identifier`,
      email: `user-${String(i).padStart(5, "0")}.member@example.invalid`,
      role: "member",
      lock: `${String(i).padStart(64, "a")}`,
      prev: `${String(i).padStart(64, "b")}`,
      salt: `${String(i).padStart(32, "0")}`,
    });
  }
  const peerKey = ed().hex;
  const fakeCloud = {
    home: () => WS,
    chain: () => ({ state: { head: "h" } }),
    bodies: () => ({ all: () => bodiesMap, has: () => true }),
    givenTo: () => "all" as const,
    takeBodies: () => ({ taken: 0 }),
  } as unknown as Cloud;
  const received: unknown[] = [];
  let batches = 0;
  let maxEnvelopeBytes = 0;
  await bodiesSyncWith(
    fakeCloud,
    async (_peer, ws, req) => {
      const wireBytes = Buffer.byteLength(JSON.stringify({ workspace: ws, request: req }) + "\n", "utf8");
      if (wireBytes > MAX_WIRE) throw new Error("peer request too large");
      if (req.method === "lock.bodies.kept") return { hashes: [] };
      if (req.method === "lock.bodies.offer") {
        batches++;
        if (wireBytes > maxEnvelopeBytes) maxEnvelopeBytes = wireBytes;
        received.push(...(req.bodies as unknown[]));
        return { taken: (req.bodies as unknown[]).length };
      }
      throw new Error(`unexpected ${req.method}`);
    },
    peerKey,
    WS,
  );
  assert.ok(batches >= 3, `expected >=3 byte-bounded batches for ~1.2 MB of member bodies, got ${batches}`);
  assert.ok(maxEnvelopeBytes < MAX_WIRE, `every offer envelope must stay under 1 MiB (got ${maxEnvelopeBytes})`);
  assert.equal(received.length, total, "all 4097 full-sized member bodies delivered");
});

test("enqueueRigAddRecovery selects matching owner personal lock across multiple logs and recovers unpinned rig via RigOutbox", async () => {
  const w = world();
  const h = world(WS2);
  // Owner alice has a SECOND personal log (`aliceRigLog`) that is the one pinned on the rig, different from `w.alice`!
  const aliceRigLog = new Log("alice");
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp] = await Promise.all([bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();

  const g1Dir = mkdtempSync(join(tmpdir(), "rig-rec-g1-"));
  const rigDir = mkdtempSync(join(tmpdir(), "rig-rec-rig-"));
  try {
    writeState(g1Dir, {
      origin: "https://app.still.fail",
      station: g1Key,
      workspace: WS,
      workspace_name: "Team",
      name: "peer-a",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [{ id: g1Key, name: "peer-a" }],
      revocations: [],
      rigs: [{ id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }],
    });
    const g1Cloud = new Cloud(g1Dir, false);
    g1Cloud.takeLock([w.first]);
    g1Cloud.peersCurrent = true;
    // g1 holds BOTH alice's workspace-bound log (`w.alice`) AND alice's rig log (`aliceRigLog`).
    personChainsOf(g1Cloud).take(w.alice.genesis, "alice", w.alice.entries, WS, true);
    personChainsOf(g1Cloud).take(aliceRigLog.genesis, "alice", aliceRigLog.entries, WS, true);
    const db = new DatabaseSync(":memory:");
    const rigMeta = { id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" };
    const adds = new RigAdds({ db, cloud: g1Cloud, chain: (g) => personChainsOf(g1Cloud).kept(g), now: () => NOW });
    g1Cloud.rigVouched = (ws, r) => adds.holds(ws, r);
    // Workspace-lock-signed add + personal-lock pin signed by `aliceRigLog` (NOT `w.alice`!).
    const addBody: AddBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW, lock: entryHash(w.first) };
    const wsSigned = says("add", addBody, w.alice.app.signer);
    const pinSigned = says("add", addBody, aliceRigLog.app.key);
    assert.equal(adds.take(WS, rigMeta, wsSigned, pinSigned), null);

    writeState(rigDir, {
      origin: "https://app.still.fail",
      station: rigKey,
      workspace: WS2,
      workspace_name: "Home",
      name: "box",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      joined: [{
        workspace: WS,
        workspace_name: "Team",
        name: "rig-a",
        peers: [{ id: g1Key, name: "peer-a" }],
        revocations: [],
        locked: true,
        rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: aliceRigLog.genesis },
      }],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([h.first]);
    rigCloud.peersCurrent = true;
    assert.equal(rigCloud.leftOut(WS), "unpinned");

    const rigBus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
    rigBus.outside(async () => ({ outside: true }));
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);
    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      const outbox = new RigOutbox(db, (r, req) => g1Call(r, WS, req), () => {});
      // Simulate empty outbox (initial row dropped by pre-fix station): rig.describe returns NOT_GIVEN.
      await assert.rejects(g1Call(rigKey, WS, { method: "rig.describe" }), (e: unknown) => e instanceof Refused && e.message === NOT_GIVEN);
      assert.equal(chainForRigAdd(personChainsOf(g1Cloud), "alice", pinSigned.sig.key, w.alice.genesis)?.[0] && entryHash(chainForRigAdd(personChainsOf(g1Cloud), "alice", pinSigned.sig.key, w.alice.genesis)![0] as any), aliceRigLog.genesis);
      assert.equal(enqueueRigAddRecovery(WS, rigMeta, adds, outbox, g1Cloud), true);
      assert.equal(enqueueRigAddRecovery(WS, rigMeta, adds, outbox, g1Cloud), false, "idempotent enqueue");
      assert.equal(await outbox.flush(WS, rigKey), true, "outbox delivers recovered rig.added with pin and matching aliceRigLog chain");
      assert.equal(rigCloud.pendingLock(WS), entryHash(w.first), "unpinned rig wrote pending lock hash");
      assert.equal(rigCloud.leftOut(WS), "pending", "rig transitioned from unpinned to pending");
      // Before workspace lock is pinned, outer workspace-key `wsSigned` is NOT exposed as proof yet.
      assert.deepEqual(await g1Call(rigKey, WS, { method: "rig.proof" }), { add: null }, "unverified outer add stays held until workspace lock is pinned");

      // Now test the FULL production third-station recovery sequence (Astra #3):
      // 1. Third station `s3` comes online BEFORE the rig pins its workspace lock & promotes its proof.
      // 2. `s3`'s production `RigMeetLoop` runs `look()`, calls `rig.proof` over real memory mesh, gets `{ add: null }`,
      //    and schedules a retry (WITHOUT leaving `s3` stuck in `asked`).
      // 3. The rig then pins `[w.first, s3Entry]`, promoting `wsSigned` via `addRefusal`.
      // 4. When the scheduled retry fires (zero restart!), `s3`'s `RigMeetLoop` automatically re-dials `rig.proof`,
      //    vouches the rig, and completes `rig.describe`.
      // 5. Meanwhile, a normal post-pin workspace peer attempting to overwrite proof with an unauthorized key is REFUSED!
      const s3Ep = await bind();
      const s3Key = s3Ep.id();
      const s3Entry = signEntry(
        { v: 1, ws: WS, seq: 1, prev: entryHash(w.first), at: NOW, kind: "station", body: { key: s3Key, name: "peer-s3" } },
        w.alice.app.signer,
      );
      rigCloud.state!.joined![0]!.peers.push({ id: s3Key, name: "peer-s3" });
      const s3Dir = mkdtempSync(join(tmpdir(), "rig-rec-s3-"));
      try {
        writeState(s3Dir, {
          origin: "https://app.still.fail",
          station: s3Key,
          workspace: WS,
          workspace_name: "Team",
          name: "peer-s3",
          relay_url: "",
          relay_urls: [],
          grant_keys: { keys: [] },
          peers: [{ id: g1Key, name: "peer-a" }, { id: s3Key, name: "peer-s3" }],
          revocations: [],
          rigs: [rigMeta],
        });
        const s3Cloud = new Cloud(s3Dir, false);
        s3Cloud.takeLock([w.first, s3Entry]);
        s3Cloud.peersCurrent = true;
        const s3Db = new DatabaseSync(":memory:");
        const s3Adds = new RigAdds({ db: s3Db, cloud: s3Cloud, chain: (g) => personChainsOf(s3Cloud).kept(g), now: () => NOW });
        s3Cloud.rigVouched = (ws, r) => s3Adds.holds(ws, r);
        const s3Call = peerCall(s3Ep, s3Cloud, (id) => ({ id, relays: [], addrs: [] }));
        const s3Bus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
        // Register the production outside handler (matching `sessions/agents.ts:645`, so `hearsOutside() === true`
        // and unvouched rig `rig.hello` reaches the `outside` branch rather than throwing in `inside()`!).
        s3Bus.outside(async (_peer, req) => {
          throw new Error(`${String((req as any)?.method ?? "request")} is not open to other workspaces`);
        });
        await serveOn(s3Ep, s3Cloud, s3Bus);
        let s3Described = false;
        let s3NoProofCount = 0;
        const s3Meet = new RigMeetLoop({
          cloud: s3Cloud,
          adds: s3Adds,
          ask: (r, req) => s3Call(r, WS, req),
          onDescribed: () => { s3Described = true; },
          onDescribeRefused: () => {},
          onUnreached: () => {},
          onNoProof: () => { s3NoProofCount++; },
          onForget: () => {},
        });
        s3Cloud.onUnvouchedRig = (ws, peer) => s3Meet.kickUnvouched(ws, peer);
        const rigCall = peerCall(rigEp, rigCloud, (id) => ({ id, relays: [], addrs: [] }));
        try {
          // Step 1: s3 comes online BEFORE rig pins lock -> gets `{ add: null }` (zero polling timers!).
          s3Meet.look();
          for (let i = 0; i < 40 && s3NoProofCount === 0; i++) await new Promise((r) => setTimeout(r, 10));
          assert.equal(s3NoProofCount, 1, "s3 initially saw empty proof while rig was still unpinned");
          assert.equal(s3Adds.holds(WS, rigMeta), false);

          // Step 2: Rig pins workspace lock -> pending `wsSigned` promotes automatically!
          rigCloud.takeLock([w.first, s3Entry], WS);

          // Step 3: Rig sends `rig.hello` to s3 over real memory mesh -> s3's `servePeer` refuses the unvouched
          // inbound connection fail-closed AND triggers `onUnvouchedRig` -> `kickUnvouched` re-dials `rig.proof`,
          // vouches the rig, and completes `rig.describe` with ZERO timers and ZERO restart!
          await assert.rejects(rigCall(s3Key, WS, { method: "rig.hello", ...made.described(WS) }));
          for (let i = 0; i < 40 && !s3Described; i++) await new Promise((r) => setTimeout(r, 10));
          assert.equal(s3Adds.holds(WS, rigMeta), true, "third station automatically vouched rig on unvouched rig.hello without restart or polling");
          assert.equal(s3Described, true, "third station completed rig.describe after vouching");

          // Step 4 (Astra #2): Post-pin normal workspace peer sending unauthorized `rig.added` MUST be refused and
          // MUST NOT overwrite the valid proof!
          const forgedPostPin = says("add", addBody, ed());
          await assert.rejects(
            s3Call(rigKey, WS, { method: "rig.added", signed: forgedPostPin }),
            /does not know as that member's own/,
            "normal post-pin peer cannot overwrite proof with unauthorized signer",
          );
          assert.equal((await s3Call(rigKey, WS, { method: "rig.proof" })).add?.sig.key, wsSigned.sig.key, "valid proof intact after unauthorized post-pin rig.added");
        } finally {
          rigCall.close?.();
          s3Call.close?.();
        }
      } finally {
        await s3Ep.close();
        rmSync(s3Dir, { recursive: true, force: true });
      }
    } finally {
      g1Call.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close()]);
    }
  } finally {
    rmSync(g1Dir, { recursive: true, force: true });
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("legacy pin-less rig_adds permanently refused by unpinned rig clears via dropIfMatches so owner re-vouch UI appears", async () => {
  const w = world();
  const h = world(WS2);
  const aliceRigLog = new Log("alice");
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp] = await Promise.all([bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();

  const g1Dir = mkdtempSync(join(tmpdir(), "rig-leg-g1-"));
  const rigDir = mkdtempSync(join(tmpdir(), "rig-leg-rig-"));
  try {
    const rigMeta = { id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" };
    writeState(g1Dir, {
      origin: "https://app.still.fail", station: g1Key, workspace: WS, workspace_name: "Team", name: "peer-a",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [{ id: g1Key, name: "peer-a" }], revocations: [], rigs: [rigMeta],
    });
    const g1Cloud = new Cloud(g1Dir, false);
    g1Cloud.takeLock([w.first]);
    g1Cloud.peersCurrent = true;
    const db = new DatabaseSync(":memory:");
    const adds = new RigAdds({ db, cloud: g1Cloud, chain: (g) => personChainsOf(g1Cloud).kept(g), now: () => NOW });
    g1Cloud.rigVouched = (ws, r) => adds.holds(ws, r);
    // Legacy pre-fix DB state: valid workspace-key `add` with `pin = NULL`, outbox empty!
    const addBody: AddBody = { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW, lock: entryHash(w.first) };
    const wsSigned = says("add", addBody, w.alice.app.signer);
    assert.equal(adds.take(WS, rigMeta, wsSigned, null), null);
    assert.equal(adds.holds(WS, rigMeta), true, "pre-fix station initially considers rig vouched");

    writeState(rigDir, {
      origin: "https://app.still.fail", station: rigKey, workspace: WS2, workspace_name: "Home", name: "box",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
      joined: [{
        workspace: WS, workspace_name: "Team", name: "rig-a", peers: [{ id: g1Key, name: "peer-a" }],
        revocations: [], locked: true, rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: aliceRigLog.genesis },
      }],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([h.first]);
    rigCloud.peersCurrent = true;
    const rigBus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);
    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      let dropped = false;
      const outbox = new RigOutbox(
        db,
        (r, req) => g1Call(r, WS, req),
        () => {},
        (ws, rig, kind, body, errMsg) => {
          if (
            kind === "added"
            && errMsg === RIG_ADD_NEEDS_PIN
            && (body?.pin === undefined || body?.pin === null)
            && adds.dropIfMatches(ws, rig, body?.signed, true)
          ) {
            dropped = true;
          }
        },
      );
      assert.equal(enqueueRigAddRecovery(WS, rigMeta, adds, outbox, g1Cloud), true);
      assert.equal(await outbox.flush(WS, rigKey), true, "RIG_ADD_NEEDS_PIN drains outbox row");
      assert.equal(dropped, true, "onRefused dropped undeliverable legacy pin-less rig_adds row on RIG_ADD_NEEDS_PIN");
      assert.equal(adds.holds(WS, rigMeta), false, "vouched flips to false so owner sees re-vouch UI");

      // Guard 1 (Astra #4): if the SAME `signed` already had a `pin` added, `dropIfMatches(..., true)` MUST NOT drop it!
      const freshPin = says("add", addBody, aliceRigLog.app.key);
      assert.equal(adds.take(WS, rigMeta, wsSigned, freshPin), null);
      assert.equal(adds.dropIfMatches(WS, rigKey, wsSigned, true), false, "stale refusal must NEVER drop same signed once pin is present");
      assert.equal(adds.holds(WS, rigMeta), true);
      assert.ok(adds.getPin(WS, rigKey) !== null, "pin preserved");

      // Guard 2 (Opus P1): rolling-upgrade refusal (`a rig does not serve outside workspaces`) and launcher handover
      // refusal (`this rig is stopping: ask again once it is back`) MUST NEVER delete owner-signed `rig_adds`!
      assert.equal(isTransientRigRefusal("this rig is stopping: ask again once it is back"), true, "handover refusal is transient");
      assert.equal(isTransientRigRefusal("the rig is starting"), true, "rig starting refusal is transient");
      assert.equal(adds.take(WS, rigMeta, wsSigned, null), null);
      let droppedOnOldRig = false;
      const oldRigOutbox = new RigOutbox(
        db,
        async () => { throw new Refused("a rig does not serve outside workspaces"); },
        () => {},
        (ws, rig, kind, body, errMsg) => {
          if (kind === "added" && errMsg === RIG_ADD_NEEDS_PIN && (body?.pin == null) && adds.dropIfMatches(ws, rig, body?.signed, true)) {
            droppedOnOldRig = true;
          }
        },
      );
      oldRigOutbox.queue(WS, rigKey, "added", { signed: wsSigned });
      assert.equal(await oldRigOutbox.flush(WS, rigKey), true);
      assert.equal(droppedOnOldRig, false, "old pre-fix rig refusal during rolling upgrade MUST NOT delete rig_adds");
      assert.equal(adds.holds(WS, rigMeta), true);
      // Guard 3 (Opus P2): a wrong `chain` brought on bootstrap (`takeChain` mismatch) MUST throw the chain mismatch
      // error, NOT `RIG_ADD_NEEDS_PIN` (so a chain-selection mistake never deletes a valid personal-key `rig_adds` row)!
      await assert.rejects(
        g1Call(rigKey, WS, { method: "rig.added", signed: wsSigned, chain: w.bob.entries }),
        (e: unknown) => e instanceof Refused && e.message !== RIG_ADD_NEEDS_PIN && /not the one this rig's person pinned/.test(e.message),
      );
    } finally {
      g1Call.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close()]);
    }
  } finally {
    rmSync(g1Dir, { recursive: true, force: true });
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("6-hop transitive admin delegation chain converges in a single personSyncWith + bodiesSyncWith pass during bootstrap", async () => {
  const w = world();
  handover(w);
  const h = world(WS2);
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [g1Ep, rigEp] = await Promise.all([bind(), bind()]);
  const g1Key = g1Ep.id();
  const rigKey = rigEp.id();

  // Build 6 transitive admins: root (alice) -> admin1 -> admin2 -> admin3 -> admin4 -> admin5 -> admin6 -> g1Key.
  const admins: Log[] = [];
  let prevAuthor = w.alice;
  for (let i = 1; i <= 6; i++) {
    const sub = `adm-${i}`;
    const adm = new Log(sub);
    admins.push(adm);
    prevAuthor.say("member", { sub, email: `${sub}@example.com`, role: "admin", lock: adm.genesis });
    prevAuthor = adm;
  }
  prevAuthor.say("station", { key: g1Key });
  const bodies: unknown[] = [...w.alice.bodies.values(), ...w.bob.bodies.values(), ...w.carol.bodies.values(), ...admins.flatMap((a) => [...a.bodies.values()])];

  const g1Dir = mkdtempSync(join(tmpdir(), "rig-6hop-g1-"));
  const rigDir = mkdtempSync(join(tmpdir(), "rig-6hop-rig-"));
  try {
    writeState(g1Dir, {
      origin: "https://app.still.fail", station: g1Key, workspace: WS, workspace_name: "Team", name: "peer-6hop",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [{ id: g1Key, name: "peer-6hop" }], revocations: [],
      rigs: [{ id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" }],
    });
    const g1Cloud = new Cloud(g1Dir, false);
    g1Cloud.takeLock([w.first, w.moved]);
    const g1Chains = personChainsOf(g1Cloud);
    g1Chains.take(w.alice.genesis, "alice", w.alice.entries, WS, true);
    for (let i = 0; i < admins.length; i++) {
      g1Chains.take(admins[i]!.genesis, `adm-${i + 1}`, admins[i]!.entries, WS, true);
    }
    g1Cloud.takeBodies(null, bodies);
    g1Cloud.peersCurrent = true;
    const g1Rig = { id: rigKey, name: "rig-a", owner: "alice", owner_email: "alice@example.com", owner_name: "Alice" };
    const g1Db = new DatabaseSync(":memory:");
    const g1Adds = new RigAdds({ db: g1Db, cloud: g1Cloud, chain: (g) => g1Chains.kept(g), now: () => NOW });
    assert.equal(g1Adds.take(WS, g1Rig, says("add", { v: 1, sub: "alice", ws: WS, rig: rigKey, at: NOW }, w.alice.app.key)), null);
    g1Cloud.rigVouched = (ws, r) => g1Adds.holds(ws, r);
    assert.ok(g1Cloud.locked(null)?.state?.stations.has(g1Key), "sender's effective lock includes 6-hop station g1");

    writeState(rigDir, {
      origin: "https://app.still.fail", station: rigKey, workspace: WS2, workspace_name: "Home", name: "box",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
      joined: [{
        workspace: WS, workspace_name: "Team", name: "rig-a", peers: [{ id: g1Key, name: "peer-6hop" }],
        revocations: [], locked: true, rig: { owner: "alice", owner_email: "alice@example.com", owner_name: "Alice", person: w.alice.genesis },
      }],
    });
    const rigCloud = new Cloud(rigDir, false);
    rigCloud.takeLock([h.first]);
    rigCloud.takeLock([w.first, w.moved], WS);
    rigCloud.peersCurrent = true;
    assert.equal(rigCloud.waiting(WS), true);

    const rigBus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
    const made = new Rig({ data: rigDir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
    await serveOn(rigEp, rigCloud, rigBus);
    const g1Call = peerCall(g1Ep, g1Cloud, (id) => ({ id, relays: [], addrs: [] }));

    try {
      // Single pass of production personSyncWith + bodiesSyncWith MUST converge all 6 admin hops!
      await personSyncWith(g1Chains, g1Call, rigKey, WS);
      await bodiesSyncWith(g1Cloud, g1Call, rigKey, WS);
      assert.equal(rigCloud.waiting(WS), false, "rig exited waiting after single 6-hop sync pass");
      assert.ok(rigCloud.locked(WS)?.state?.stations.has(g1Key), "6-hop station g1 admitted into rig's effective lock in one pass");
      assert.equal(rigCloud.bootstrapStaged.has(WS), false, "ephemeral staging cleared once sync completed");
      assert.ok((await g1Call(rigKey, WS, { method: "rig.describe" }))?.rig !== null, "g1 can now call rig.describe normally");
    } finally {
      g1Call.close?.();
      await made.close();
      await Promise.all([g1Ep.close(), rigEp.close()]);
    }
  } finally {
    rmSync(g1Dir, { recursive: true, force: true });
    rmSync(rigDir, { recursive: true, force: true });
  }
});

test("bodiesSyncWith re-offers incomplete earlier chunk when a second chunk binds its author (2-chunk out-of-order sync)", async () => {
  const peerKey = ed().hex;
  // Construct 2 chunks (using >512 KiB total so chunkBodiesForOffer produces 2 batches):
  // chunk 0 has a body whose author is only bound when chunk 1 arrives!
  const bodiesMap = new Map<string, unknown>();
  const pad = "x".repeat(12_000);
  bodiesMap.set("admin-station", { kind: "station", key: peerKey, pad, needsAdmin: true });
  for (let i = 0; i < 45; i++) bodiesMap.set(`filler-${i}`, { kind: "filler", i, pad });
  bodiesMap.set("bind-admin", { kind: "member", role: "admin", pad, bindsAdmin: true });
  const fakeCloud = {
    home: () => WS,
    chain: () => ({ state: { head: "h" } }),
    bodies: () => ({ all: () => bodiesMap, has: () => true }),
    givenTo: () => "all" as const,
    takeBodies: () => ({ taken: 0 }),
  } as unknown as Cloud;

  let adminBound = false;
  const accepted = new Set<string>();
  let offerCalls = 0;
  await bodiesSyncWith(
    fakeCloud,
    async (_peer, _ws, req) => {
      if (req.method === "lock.bodies.kept") return { hashes: [] };
      if (req.method === "lock.bodies.offer") {
        offerCalls++;
        let taken = 0;
        for (const b of req.bodies as any[]) {
          if (b.bindsAdmin) {
            adminBound = true;
            if (!accepted.has("bind-admin")) { accepted.add("bind-admin"); taken++; }
          } else if (b.needsAdmin) {
            if (adminBound && !accepted.has("admin-station")) { accepted.add("admin-station"); taken++; }
          } else {
            const k = `filler-${b.i}`;
            if (!accepted.has(k)) { accepted.add(k); taken++; }
          }
        }
        return { taken };
      }
      throw new Error(`unexpected ${req.method}`);
    },
    peerKey,
    WS,
  );
  assert.equal(adminBound, true);
  assert.equal(accepted.has("admin-station"), true, "earlier incomplete chunk MUST be re-offered after chunk 2 binds its admin");
  assert.equal(accepted.size, bodiesMap.size, "all bodies across both chunks converged in a single bodiesSyncWith call");
  assert.equal(offerCalls, 3, "pass 0 sends chunk 0 + chunk 1; pass 1 re-offers incomplete chunk 0");
});
