// A rig on the station transport (rig/module.ts, mesh/peer.ts; a station that only runs tasks), its endpoints connected in memory
// (memory-mesh.ts): a station asks it as it asks another station, and what starts or writes something there needs the
// chat's grant; the rig asks nothing of a station, and only tells of itself; in security mode a rig the control plane
// names is asked nothing but what its person signed for it, until that holds.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type GrantBody, latest, signedBytes } from "../../shared/rig-form.ts";
import { type Entry, entryHash, signedBytes as entryBytes } from "../../shared/lock.ts";
import { Cloud } from "../src/cloud/state.ts";
import { PeerBus, Refused } from "../src/mesh/bus.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall, servePeer } from "../src/mesh/peer.ts";
import { Rig } from "../src/rig/module.ts";
import { memoryMesh } from "./memory-mesh.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex") };
}

/// A person's own lock of one device, and what that device signs.
function person(sub: string) {
  const key = ed();
  const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: key.id, id: ed().hex, label: "first" } } } as Omit<Entry, "sig">;
  const chain = [{ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(entryBytes(entryHash(e as Entry))) } } as Entry];
  return { chain, genesis: entryHash(chain[0]!), says: <B>(kind: "grant" | "revoke" | "settings" | "add", body: B) => ({ body, sig: { key: key.id, sig: key.sign(signedBytes(kind, body, sha256)) } }) };
}

/// A machine's cloud.json in memory, read as the station reads it: in workspace "ws" with `peers`; a station names the
/// workspace's `rigs`, a rig says whose it is (`rig`).
const cloudOf = (station: string, peers: string[], more: Record<string, unknown> = {}): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws", workspace_name: "ws", name: "", station, peers: peers.map((id) => ({ id })), revocations: [], ...more },
    lock: null,
    peersCurrent: true,
    listeners: new Set(),
    relays: () => [],
  });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), "rig-transport-"));
  const mesh = memoryMesh();
  const rigKey = randomBytes(32);
  const bind = (secretKey = randomBytes(32)) => mesh.bind({ secretKey, alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [station, rig] = await Promise.all([bind(), bind(rigKey)]);
  const owner = person("pat");
  const rigCloud = cloudOf(rig.id(), [station.id()], { rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis } });
  const stationCloud = cloudOf(station.id(), [], { rigs: [{ id: rig.id(), name: "build-box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }] });
  const sleep = () => new Promise<void>(() => {});
  const rigBus = new PeerBus({ sleep });
  const stationBus = new PeerBus({ sleep });
  // The rig's tasks (jobs/remote.ts there): whatever passes its grants.
  const ran: string[] = [];
  rigBus.on("describe", async () => ({ protocol: 1, tasks: true, ...made.described() }));
  rigBus.otherwise(async (_peer, request) => {
    ran.push(`${request.method} ${request.session ?? ""}`);
    return { ok: request.method };
  });
  // What the rig tells the station.
  const told: any[] = [];
  let hello!: () => void;
  const greeted = new Promise<void>((resolve) => (hello = resolve));
  stationBus.on(["rig.hello", "rig.changed"], async (peer, request) => {
    told.push({ peer, method: request.method, open: request.rig?.open, grants: request.rig?.grants.map((g: any) => g.request), ended: request.ended ?? null });
    hello();
    return { ok: true };
  });
  stationBus.otherwise(async (_peer, request) => ({ answered: request.method }));
  const made = new Rig({ data: dir, cloud: rigCloud, bus: rigBus, busy: () => false, stop: () => {}, running: () => [] });
  const serve = (endpoint: typeof station, cloud: any, bus: PeerBus) =>
    void (async () => {
      for (;;) {
        const conn = await endpoint.accept();
        if (!conn) return;
        void servePeer(conn, cloud, bus).catch(() => conn.close(0, "refused"));
      }
    })();
  serve(rig, rigCloud, rigBus);
  serve(station, stationCloud, stationBus);
  const at = (endpoint: typeof station) => (id: string) => ({ id, ips: [`127.0.0.1:${endpoint.sockets()[0]!.split(":").at(-1)}`] });
  const toRig = peerCall(station, stationCloud, at(rig));
  const toStation = peerCall(rig, rigCloud, at(station));
  stationBus.attach(toRig);
  return {
    station, rig, owner, stationCloud, rigCloud, stationBus, made, ran, told, greeted, toRig, toStation,
    attachRig: () => rigBus.attach(toStation),
    grant: (request: string, session: string) => {
      const now = Math.floor(Date.now() / 1000);
      const timeout = { kind: "fixed" as const, seconds: 3600 };
      return owner.says("grant", { v: 1, sub: "pat", ws: "ws", rig: rig.id(), station: station.id(), session, chat: `CHAT/${session}`, request, title: "a chat", by: "lee@example.com", timeout, at: now, exp: latest(now, timeout) } as GrantBody);
    },
    close: async () => {
      await made.close();
      await Promise.all([station.close(), rig.close()]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a station asks a rig as a station; what starts or writes something there needs the chat's grant", async () => {
  const w = await world();
  try {
    // How it is, and who may use it: asked with no grant.
    const described = await w.toRig(w.rig.id(), "ws", { method: "describe" });
    assert.deepEqual([described.tasks, described.sessions, described.chats, described.rig.owner, described.rig.open, described.rig.grants], [true, false, false, "pat", false, []]);
    // The transport's roster names the rigs beside the stations.
    assert.deepEqual((await w.toRig("", "ws", { method: "peers" })).rigs.map((r: any) => [r.id, r.name, r.owner]), [[w.rig.id(), "build-box", "pat"]]);

    const prepare = { method: "task.prepare", session: "s1", key: "k", spec: { name: "build", command: "make -j8" } };
    await assert.rejects(w.toRig(w.rig.id(), "ws", prepare), (e) => e instanceof Refused && /no grant of this station, which only runs tasks: ask for one with station_use/.test(e.message));
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "file.put", session: "s1", key: "k" }), Refused);
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "vault.run", session: "s1", id: "x", command: "deploy" }), Refused);
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "session.create" }), (e) => e instanceof Refused && /a rig does not answer session\.create/.test(e.message));
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "task.prepare" }), (e) => e instanceof Refused && /no session named/.test(e.message));
    assert.deepEqual(w.ran, [], "nothing reached its tasks");

    // The grant its person signed, brought by the chat's station with that person's lock.
    // (signed once: a grant's times are the clock's as it is signed, and a second one signed for the comparison was a
    // second later whenever the two straddled a second's edge)
    const granted = w.grant("r1", "s1");
    const grantReply = await w.toRig(w.rig.id(), "ws", { method: "rig.grant", signed: granted, chain: w.owner.chain });
    assert.equal(grantReply.until, granted.body.exp);
    assert.equal(typeof grantReply.boot, "string");
    assert.equal(typeof grantReply.rev, "number");
    assert.deepEqual(await w.toRig(w.rig.id(), "ws", prepare), { ok: "task.prepare" });
    await assert.rejects(w.toRig(w.rig.id(), "ws", { ...prepare, session: "s2" }), Refused, "the chat it names, and no other");
    // What it was told to run is kept on the rig, read back through a station.
    const log = await w.toRig(w.rig.id(), "ws", { method: "rig.log", limit: 10 });
    assert.deepEqual(log.commands.map((c: any) => [c.station, c.session, c.key, c.name, c.command, c.kind]), [[w.station.id(), "s1", "k", "build", "make -j8", "task"]]);

    // Given back: the chat starts nothing more, and still reads what it ran and stops it.
    assert.deepEqual(await w.toRig(w.rig.id(), "ws", { method: "rig.release", request: "r1" }), { released: true });
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "task.start", session: "s1", key: "k" }), Refused);
    for (const method of ["task.get", "task.log", "task.stop", "task.files", "file.get", "sync.changes", "session.close"]) {
      assert.deepEqual(await w.toRig(w.rig.id(), "ws", { method, session: "s1", key: "k" }), { ok: method });
    }
  } finally {
    await w.close();
  }
});

test("a rig asks nothing of a station: it tells of itself, and of the tasks it was sent", async () => {
  const w = await world();
  try {
    // On the mesh: every station of the workspace told it is here, with how it is.
    w.attachRig();
    await w.greeted;
    assert.deepEqual(w.told, [{ peer: w.rig.id(), method: "rig.hello", open: false, grants: [], ended: null }]);
    // What became of a task a station sent it, and of a command run with a secret.
    for (const method of ["task.changed", "vault.used", "vault.done"]) assert.deepEqual(await w.toStation(w.station.id(), "ws", { method }), { answered: method });
    // Nothing else: not how the station is, its chats, its files, its tasks.
    for (const method of ["describe", "session.read", "session.create", "task.prepare", "drive.list", "share.list", "search", "lock.person.get"]) {
      await assert.rejects(w.toStation(w.station.id(), "ws", { method, session: "s" }), (e) => e instanceof Refused && /a rig asks nothing of a station/.test(e.message), method);
    }
    // Another rig is no station to it: asked nothing, told nothing.
    await assert.rejects(w.toStation("ab".repeat(32), "ws", { method: "rig.hello" }), /not another station/);
  } finally {
    await w.close();
  }
});

test("a rig that is a whole station of another workspace is heard as that workspace's station for the chats shared with it", async () => {
  const w = await world();
  try {
    // A station that hears no other workspace refuses it as before.
    await assert.rejects(w.toStation(w.station.id(), "ws", { method: "xshare.list", as: "w2" }), (e) => e instanceof Refused && /a rig asks nothing of a station/.test(e.message));
    const outside: any[] = [];
    w.stationBus.outside(async (peer, request, workspace) => (outside.push([peer, request.method, request.as, workspace]), { outside: request.method }));
    // Naming the workspace of its own it asks for (`as`), the rig is heard as a station of that one: xshare's to answer.
    for (const method of ["xshare.list", "xshare.roster", "session.read"]) {
      assert.deepEqual(await w.toStation(w.station.id(), "ws", { method, session: "s", as: "w2" }), { outside: method });
    }
    assert.deepEqual(outside.map((o) => o.slice(1)), [["xshare.list", "w2", "ws"], ["xshare.roster", "w2", "ws"], ["session.read", "w2", "ws"]]);
    assert.ok(outside.every((o) => o[0] === w.rig.id()));
    // Never as the workspace it is a rig of, and never with no word of which it asks as: still nothing of a station.
    for (const request of [{ method: "session.read", session: "s" }, { method: "session.read", session: "s", as: "" }, { method: "session.read", session: "s", as: "ws" }, { method: "session.read", session: "s", as: 7 }]) {
      await assert.rejects(w.toStation(w.station.id(), "ws", request), (e) => e instanceof Refused && /a rig asks nothing of a station/.test(e.message), JSON.stringify(request));
    }
    assert.equal(outside.length, 3);
    // What it tells of itself goes on as before, whether it names a workspace or not.
    assert.deepEqual(await w.toStation(w.station.id(), "ws", { method: "task.changed", as: "w2" }), { answered: "task.changed" });
    assert.equal(outside.length, 3);
  } finally {
    await w.close();
  }
});

test("in security mode a rig the control plane names is asked only what its person signed for it, until a station takes it", async () => {
  const w = await world();
  try {
    // The workspace locked on the station: the rig counts once `rigVouched` says its person signed for it.
    w.stationCloud.lock = { entries: [], state: { disabled: false, stations: new Map([[w.station.id(), {}]]) } };
    w.stationCloud.rigVouched = () => false;
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "describe" }), /not another station/);
    await assert.rejects(w.toRig(w.rig.id(), "ws", { method: "task.prepare", session: "s1", key: "k", spec: { command: "x" } }), /not another station/);
    assert.equal((await w.toRig("", "ws", { method: "peers" })).rigs, undefined, "and is none of the workspace's to its agents");
    assert.deepEqual(await w.toRig(w.rig.id(), "ws", { method: "rig.proof" }), { add: null });
    // One the plane does not name is asked nothing at all.
    await assert.rejects(w.toRig("ab".repeat(32), "ws", { method: "rig.proof" }), /not another station/);
    // What it tells is not heard either, until it is taken: a stranger's connection, ended as it comes.
    await assert.rejects(w.toStation(w.station.id(), "ws", { method: "rig.hello" }));
    w.stationCloud.rigVouched = () => true;
    assert.equal((await w.toRig(w.rig.id(), "ws", { method: "describe" })).rig.owner, "pat");
    assert.deepEqual(await w.toStation(w.station.id(), "ws", { method: "rig.hello" }), { ok: true });
  } finally {
    await w.close();
  }
});

test("mixed-mode station: full in ws-full and rig in ws-rig enforces per-ws allowlist, grants, and peer classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rig-mixed-"));
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [peer, mixed] = await Promise.all([bind(), bind()]);
  const owner = person("pat");
  const mixedCloud = cloudOf(mixed.id(), [peer.id()], {
    workspace: "ws-full",
    workspace_name: "Full",
    joined: [{
      workspace: "ws-rig",
      workspace_name: "Rig",
      name: "box",
      peers: [{ id: peer.id() }],
      revocations: [],
      rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis },
    }],
  });
  const peerCloud = cloudOf(peer.id(), [mixed.id()], {
    workspace: "ws-full",
    workspace_name: "Full",
    joined: [{
      workspace: "ws-rig",
      workspace_name: "Rig",
      name: "host",
      peers: [],
      revocations: [],
      rigs: [{ id: mixed.id(), name: "box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }],
    }],
  });
  const sleep = () => new Promise<void>(() => {});
  const mixedBus = new PeerBus({ sleep });
  const peerBus = new PeerBus({ sleep });
  let joinCalled: { token: string; person: string; lock?: string; expectedWorkspace?: string } | null = null;
  const made = new Rig({
    data: dir,
    cloud: mixedCloud,
    bus: mixedBus,
    busy: () => false,
    stop: () => {},
    running: () => [],
    join: async (token, personHash, lock, expectedWorkspace) => {
      joinCalled = { token, person: personHash, lock, expectedWorkspace };
      return { workspace: "ws-new", workspace_name: "New", name: "box" };
    },
  });
  mixedBus.on("describe", async (_p, _req, ws) => ({ protocol: 1, tasks: true, sessions: true, ...made.described(ws) }));
  mixedBus.otherwise(async (_p, req) => ({ ok: req.method }));
  peerBus.otherwise(async (_p, req) => ({ answered: req.method }));

  const serve = (endpoint: typeof peer, cloud: any, bus: PeerBus) =>
    void (async () => {
      for (;;) {
        const conn = await endpoint.accept();
        if (!conn) return;
        void servePeer(conn, cloud, bus).catch(() => conn.close(0, "refused"));
      }
    })();
  serve(mixed, mixedCloud, mixedBus);
  serve(peer, peerCloud, peerBus);
  const at = (endpoint: typeof peer) => (id: string) => ({ id, ips: [`127.0.0.1:${endpoint.sockets()[0]!.split(":").at(-1)}`] });
  const toMixed = peerCall(peer, peerCloud, at(mixed));
  const toPeer = peerCall(mixed, mixedCloud, at(peer));
  try {
    // In ws-full, mixed behaves as a full station (no rig field, sessions: true, session.create allowed without grant).
    const fullDesc = await toMixed(mixed.id(), "ws-full", { method: "describe" });
    assert.equal(fullDesc.sessions, true);
    assert.equal(fullDesc.rig, undefined);
    assert.deepEqual(await toMixed(mixed.id(), "ws-full", { method: "session.create" }), { ok: "session.create" });

    // In ws-rig, mixed enforces rig allowlist and grants.
    const rigDesc = await toMixed(mixed.id(), "ws-rig", { method: "describe" });
    assert.equal(rigDesc.sessions, false);
    assert.equal(rigDesc.rig.owner, "pat");
    await assert.rejects(toMixed(mixed.id(), "ws-rig", { method: "session.create", session: "s1" }), (e) => e instanceof Refused && /a rig does not answer session\.create/.test(e.message));
    await assert.rejects(toMixed(mixed.id(), "ws-rig", { method: "task.prepare", session: "s1", key: "k", spec: { command: "echo hi" } }), (e) => e instanceof Refused && /no grant/.test(e.message));

    // Mixed station calling peer in ws-full is NOT misclassified as a rig!
    assert.deepEqual(await toPeer(peer.id(), "ws-full", { method: "session.read", session: "s1" }), { answered: "session.read" });
    // Mixed station calling peer in ws-rig IS treated as a rig (cannot call session.read).
    await assert.rejects(toPeer(peer.id(), "ws-rig", { method: "session.read", session: "s1" }), (e) => e instanceof Refused && /a rig asks nothing of a station/.test(e.message));

    // rig.join works over peer transport with signed body targeting ws-new (not ws-rig) and no person field.
    const now = Math.floor(Date.now() / 1000);
    const key = ed();
    const e0 = { v: 1, ws: "person:pat", seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub: "pat", device: { key: key.id, id: ed().hex, label: "k" } } } as Omit<Entry, "sig">;
    const chain2 = [{ ...e0, sig: { key: key.id, alg: "Ed25519", sig: key.sign(entryBytes(entryHash(e0 as Entry))) } } as Entry];
    mixedCloud.state.joined[0].rig.person = entryHash(chain2[0]!);
    const sameWsJoin = {
      body: { v: 1 as const, sub: "pat", ws: "ws-rig", rig: mixed.id(), token: "join-tok-same", at: now },
      sig: { key: key.id, sig: key.sign(signedBytes("join", { v: 1, sub: "pat", ws: "ws-rig", rig: mixed.id(), token: "join-tok-same", at: now }, sha256)) },
    };
    await assert.rejects(toMixed(mixed.id(), "ws-rig", { method: "rig.join", signed: sameWsJoin, chain: chain2 }), (e) => e instanceof Refused && /already a rig in that workspace/.test(e.message));
    const signedJoin = {
      body: { v: 1 as const, sub: "pat", ws: "ws-new", rig: mixed.id(), token: "join-tok-1", at: now },
      sig: { key: key.id, sig: key.sign(signedBytes("join", { v: 1, sub: "pat", ws: "ws-new", rig: mixed.id(), token: "join-tok-1", at: now }, sha256)) },
    };
    const joinedRes = await toMixed(mixed.id(), "ws-rig", { method: "rig.join", signed: signedJoin, chain: chain2 });
    assert.equal(joinedRes.workspace, "ws-new");
    assert.deepEqual(joinCalled, { token: "join-tok-1", person: entryHash(chain2[0]!), lock: undefined, expectedWorkspace: "ws-new" });
  } finally {
    await made.close();
    await Promise.all([peer.close(), mixed.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chain.retire Phase 1 (Astra R6 P1-1): mesh lock.person.offer tombstone revokes existing rig grants, open settings, running tasks, and aligns on cold restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rig-mesh-retire-"));
  const restartDir = mkdtempSync(join(tmpdir(), "rig-mesh-retire-restart-"));
  const mesh = memoryMesh();
  const rigKey = randomBytes(32);
  const bind = (secretKey = randomBytes(32)) => mesh.bind({ secretKey, alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [station, rig] = await Promise.all([bind(), bind(rigKey)]);
  const key = ed();
  const g0u = { v: 1, ws: "person:pat", seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub: "pat", device: { key: key.id, id: ed().hex, label: "first" } } } as Omit<Entry, "sig">;
  const g0 = { ...g0u, sig: { key: key.id, alg: "Ed25519" as const, sig: key.sign(entryBytes(entryHash(g0u as Entry))) } } as Entry;
  const genesis = entryHash(g0);
  const retU = { v: 1, ws: "person:pat", seq: 1, prev: genesis, at: 1010, kind: "chain.retire", body: { by: "device" } } as Omit<Entry, "sig">;
  const ret = { ...retU, sig: { key: key.id, alg: "Ed25519" as const, sig: key.sign(entryBytes(entryHash(retU as Entry))) } } as Entry;
  const says = <B>(kind: "grant" | "settings", body: B) => ({ body, sig: { key: key.id, sig: key.sign(signedBytes(kind, body, sha256)) } });

  const rigCloud = Object.assign(cloudOf(rig.id(), [station.id()], { provider: "comma", rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: genesis } }), { data: dir });
  const stationCloud = cloudOf(station.id(), [rig.id()], { provider: "comma", rigs: [{ id: rig.id(), name: "build-box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }] });
  const sleep = () => new Promise<void>(() => {});
  const rigBus = new PeerBus({ sleep });
  const stopped: string[] = [];
  rigBus.otherwise(async (_peer, request) => ({ ok: request.method, session: request.session }));
  const made = new Rig({
    data: dir,
    cloud: rigCloud,
    bus: rigBus,
    busy: (_w, _st, s) => s === "s1",
    stop: (w, st, s) => void stopped.push(`${w}/${st}/${s}`),
    running: () => [{ workspace: "ws", station: station.id(), session: "s1" }],
  });
  void (async () => {
    for (;;) {
      const conn = await rig.accept();
      if (!conn) return;
      void servePeer(conn, rigCloud, rigBus).catch(() => conn.close(0, "refused"));
    }
  })();
  const toRig = peerCall(station, stationCloud, () => ({ id: rig.id(), ips: [`127.0.0.1:${rig.sockets()[0]!.split(":").at(-1)}`] }));
  let restarted: Rig | null = null;
  try {
    // Install live grant + open setting via normal peer RPC (without pre-seeding PersonChains!)
    const now = Math.floor(Date.now() / 1000);
    const timeout = { kind: "fixed" as const, seconds: 600 };
    const grant = says("grant", { v: 1, sub: "pat", ws: "ws", rig: rig.id(), station: station.id(), session: "s1", chat: "CHAT/s1", request: "rq-mesh-1", title: "chat s1", by: "lee@example.com", timeout, at: now, exp: latest(now, timeout) } as GrantBody);
    await toRig(rig.id(), "ws", { method: "rig.grant", signed: grant, chain: [g0] });
    await toRig(rig.id(), "ws", { method: "rig.settings", signed: says("settings", { v: 1, sub: "pat", ws: "ws", rig: rig.id(), seq: 1, open: true, at: now }) });
    await made.grants.written();
    assert.equal(made.grants.open("ws"), true);
    assert.deepEqual(await toRig(rig.id(), "ws", { method: "task.prepare", session: "s1", key: "k1", spec: { command: "echo hi" } }), { ok: "task.prepare", session: "s1" });

    // Snapshot pre-retirement grants.json to test cold-restart alignment below
    cpSync(dir, restartDir, { recursive: true });

    // Deliver retirement tombstone ONLY via normal mesh `lock.person.offer` (never calling grants.takeChain directly!)
    await toRig(rig.id(), "ws", { method: "lock.person.offer", genesis, entries: [g0, ret] });
    assert.equal(made.grants.open("ws"), false, "mesh tombstone closes open mode immediately");
    assert.ok(stopped.includes(`ws/${station.id()}/s1`), "mesh tombstone stops running s1 task immediately");
    await assert.rejects(
      toRig(rig.id(), "ws", { method: "task.prepare", session: "s1", key: "k2", spec: { command: "echo blocked" } }),
      (e) => e instanceof Refused && /no grant/.test(e.message),
      "existing session s1 denied after mesh tombstone",
    );

    // Cold restart with fresh process objects: pre-retirement grants.json + post-retirement mesh/person-chains.json on disk,
    // brand-new Cloud / PersonChains / Rig bound to the same rig identity (zero in-memory state reused!).
    await rig.close();
    cpSync(join(dir, "mesh", "person-chains.json"), join(restartDir, "mesh", "person-chains.json"));
    const restartCloud = Object.assign(
      cloudOf(rig.id(), [station.id()], { provider: "comma", rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: genesis } }),
      { data: restartDir },
    );
    const restartBus = new PeerBus({ sleep });
    restartBus.otherwise(async (_peer, request) => ({ ok: request.method, session: request.session }));
    restarted = new Rig({
      data: restartDir,
      cloud: restartCloud,
      bus: restartBus,
      busy: () => false,
      stop: () => {},
      running: () => [],
    });
    assert.equal(restarted.grants.open("ws"), false, "cold restart from disk aligns with PersonChains and closes stale open mode");
    assert.notEqual(restarted.grants.refusal("ws", station.id(), "s1"), null, "cold restart from disk purges stale persisted grant");
    const rig2 = await bind(rigKey);
    const stopRig2 = (async () => {
      for (;;) {
        const conn = await rig2.accept();
        if (!conn) return;
        void servePeer(conn, restartCloud, restartBus).catch(() => conn.close(0, "refused"));
      }
    })();
    try {
      const stationCloud2 = cloudOf(station.id(), [rig2.id()], { provider: "comma", rigs: [{ id: rig2.id(), name: "build-box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }] });
      const toRig2 = peerCall(station, stationCloud2, () => ({ id: rig2.id(), ips: [`127.0.0.1:${rig2.sockets()[0]!.split(":").at(-1)}`] }));
      await assert.rejects(
        toRig2(rig2.id(), "ws", { method: "task.prepare", session: "s1", key: "k3", spec: { command: "echo cold-blocked" } }),
        (e) => e instanceof Refused && /no grant/.test(e.message),
        "first request after cold restart from disk is denied immediately",
      );
    } finally {
      await rig2.close();
      await stopRig2;
    }
  } finally {
    await restarted?.close();
    await made.close();
    await Promise.all([station.close(), rig.close()]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(restartDir, { recursive: true, force: true });
  }
});
