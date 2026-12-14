import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Announcements, announcementOf } from "../src/mesh/announcements.ts";
import type { MeshDescriptor } from "../src/mesh/endpoint.ts";
const scope = "ab".repeat(32);
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 70)]), format: "der", type: "pkcs8" });
const node = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const signer = { id: node, sign: (text: string) => sign(null, Buffer.from(text), privateKey).toString("hex") };
const allowed = new Set([node]);
function descriptor(port = 1234, identity = { node, privateKey }, scopeValue = scope, generationValue = 1): MeshDescriptor {
  const { node: identityNode, privateKey: identityKey } = identity;
  const generation = Buffer.alloc(8); generation.writeBigUInt64BE(BigInt(generationValue));
  const binding = { policy: [...Buffer.alloc(32)], scope: [...Buffer.from(scopeValue, "hex")], endpoint: [...Buffer.from(identityNode, "hex")], neighbor: [...Buffer.alloc(32, 71)], generation: generationValue, transit: true, signature: [] as number[] };
  binding.signature = [...sign(null, Buffer.concat([Buffer.from("mesh-neighbor-binding/v2\0"), Buffer.from(binding.scope), Buffer.from(binding.policy), Buffer.from(binding.endpoint), Buffer.from(binding.neighbor), generation, Buffer.from([1])]), identityKey)];
  return { binding, address: { id: Buffer.from(binding.neighbor).toString("hex"), addrs: [{ Ip: `127.0.0.1:${port}` }] } };
}
test("signed directory rejects tampering, foreign scopes, and removed identities", () => {
  const db = new DatabaseSync(":memory:");
  try {
    assert.throws(() => new Announcements(db).publish(scope, descriptor(1234, { node, privateKey }, scope, 0), signer), /invalid scoped mesh binding/);
    const signed = new Announcements(db).publish(scope, descriptor(), signer);
    assert.equal(announcementOf(signed, scope, allowed).node, node);
    assert.throws(() => announcementOf(signed, "cd".repeat(32), allowed), /outside/);
    assert.throws(() => announcementOf(signed, scope, new Set()), /outside/);
    assert.throws(() => announcementOf({ ...signed, body: signed.body.replace("1234", "1235") }, scope, allowed), /signature/);
    const recursive = descriptor();
    recursive.address = { id: "47".repeat(32), addrs: [{ Custom: { id: 1 } }] };
    assert.throws(() => new Announcements(db).publish(scope, recursive, signer), /underlay/);
    const changed = descriptor(); changed.binding.transit = false;
    assert.throws(() => new Announcements(db).publish(scope, changed, signer), /binding signature/);
  } finally { db.close(); }
});
test("address revisions survive recreation and delayed announcements cannot roll them back", () => {
  const source = new DatabaseSync(":memory:"), target = new DatabaseSync(":memory:");
  try {
    const registry = new Announcements(source), recipient = new Announcements(target);
    const first = registry.publish(scope, descriptor(), signer);
    assert.deepEqual(new Announcements(source).publish(scope, descriptor(), signer), first);
    const next = new Announcements(source).publish(scope, descriptor(1235), signer);
    assert.equal(announcementOf(next, scope, allowed).revision, 2);
    assert.equal(recipient.take(next, scope, allowed), true);
    assert.equal(recipient.take(first, scope, allowed), false);
    assert.equal(recipient.take(next, scope, allowed), false);
    assert.deepEqual(recipient.list(scope, allowed), [next]);
    assert.deepEqual(recipient.list(scope, new Set()), []);
    assert.throws(() => recipient.take(first, scope, new Set(Array.from({ length: 257 }, (_, i) => String(i)))), /too many/);
  } finally { source.close(); target.close(); }
});

test("global bootstrap records configure native scopes without entering workspace announcements", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const { globalRelaysOf } = await import("../src/mesh/global-relays.ts");
  const db = new DatabaseSync(":memory:");
  const configs: any[] = [];
  const global = { node: "cd".repeat(32), name: "global", generation: 2, revision: 3,
    address: { id: "cd".repeat(32), addrs: [{ Ip: "127.0.0.1:4567" }] } };
  const endpoint = { meshConfigure: async (value: unknown) => { configs.push(value); return descriptor(); }, meshRemove: async () => {} } as any;
  const directory = new ScopeDirectory(endpoint, new Announcements(db), signer, () => {}, e => { throw e; });
  try {
    const roster = { scope, nodes: allowed, relayUrls: [], transit: true };
    await directory.set([{ ...roster, globalRelays: [global] }]);
    assert.deepEqual(configs.at(-1).globalRelays, [global]);
    assert.deepEqual(directory.policy(scope).nodes, [node]);
    assert.deepEqual(directory.policy(scope).globalRelays, [global]);
    const copied = directory.policy(scope); copied.globalRelays[0]!.generation = 99;
    assert.equal(directory.policy(scope).globalRelays[0]!.generation, 2, "relay policy cannot mutate the live roster");
    assert.ok(directory.records(scope).every(a => JSON.parse(a.body).node === node));
    await directory.set([roster]);
    assert.deepEqual(configs.at(-1).globalRelays, []);
    assert.deepEqual(directory.policy(scope).globalRelays, []);
    assert.throws(() => globalRelaysOf([global, global]), /invalid/);
    assert.throws(() => globalRelaysOf([{ ...global, address: { ...global.address, addrs: [{ Custom: {} }] } }]), /recursive/);
    assert.throws(() => directory.set([{ ...roster, globalRelays: [{ ...global, node, address: { ...global.address, id: node } }] }]), /conflicting/);
    assert.deepEqual(globalRelaysOf(undefined), []);
  } finally { directory.close(); db.close(); }
});

test("scope removal wins over an in-flight native configure", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const db = new DatabaseSync(":memory:");
  let finish!: (value: MeshDescriptor) => void;
  let started!: () => void;
  const configuring = new Promise<void>((resolve) => { started = resolve; });
  const removed: string[] = [], announced: string[] = [];
  const endpoint = {
    meshConfigure: () => { started(); return new Promise<MeshDescriptor>((resolve) => { finish = resolve; }); },
    meshRemove: async (s: string) => { removed.push(s); },
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const directory = new ScopeDirectory(endpoint, new Announcements(db), signer, (s) => announced.push(s), (error) => { throw error; });
  try {
    const adding = directory.set([{ scope, nodes: allowed, transit: true, relayUrls: [] }]);
    await configuring;
    const removing = directory.set([]);
    finish(descriptor());
    await Promise.all([adding, removing]);
    assert.deepEqual(removed, [scope]);
    assert.deepEqual(announced, [], "late completion must not publish a removed scope");
    assert.deepEqual(directory.records(scope), []);
  } finally { directory.close(); db.close(); }
});

test("unacknowledged scope creation is removed and inherited stale scopes are reconciled", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const db = new DatabaseSync(":memory:");
  const removed: string[] = [];
  let unsubscribed = false;
  const inherited = "cd".repeat(32);
  const endpoint = {
    meshListen: (f: (s: { scope: string; descriptor: MeshDescriptor }[]) => void) => {
      f([{ scope: inherited, descriptor: descriptor() }]);
      return () => { unsubscribed = true; };
    },
    meshConfigure: async () => { throw new Error("ack lost"); },
    meshRemove: async (s: string) => { removed.push(s); },
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const directory = new ScopeDirectory(endpoint, new Announcements(db), signer, () => {}, (error) => { throw error; });
  try {
    await assert.rejects(directory.set([{ scope, nodes: allowed, transit: true, relayUrls: [] }]), /ack lost/);
    await directory.set([]);
    assert.deepEqual(removed, [inherited, scope]);
  } finally { directory.close(); db.close(); }
  assert.equal(unsubscribed, true);
});

test("directory exchange is paged below the peer message limit and rechecks membership", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const db = new DatabaseSync(":memory:");
  const endpoint = {
    meshConfigure: async () => descriptor(), meshRemove: async () => {},
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const directory = new ScopeDirectory(endpoint, new Announcements(db), signer, () => {}, (error) => { throw error; });
  try {
    await directory.set([{ scope, nodes: allowed, transit: true, relayUrls: [] }]);
    const summary = await directory.exchange(scope, {});
    assert.deepEqual(summary, { versions: { [node]: 1 }, records: [] });
    const page = await directory.exchange(scope, { want: [node] });
    assert.equal(page.records.length, 1);
    await assert.rejects(directory.exchange(scope, { want: Array(17).fill(node) }), /invalid/);
    await assert.rejects(directory.exchange(scope, { want: ["cd".repeat(32)] }), /invalid/);
    await directory.set([]);
    await assert.rejects(directory.exchange(scope, { want: [node] }), /invalid/);
  } finally { directory.close(); db.close(); }
});

test("signed announcements reach A through B without accepting another workspace", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const { exchangeScope } = await import("../src/mesh/scope-exchange.ts");
  const identities = [80, 81, 82].map((seed) => {
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]), format: "der", type: "pkcs8" });
    const node = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    return { node, privateKey };
  });
  const nodes = new Set(identities.map((i) => i.node));
  const dbs = identities.map(() => new DatabaseSync(":memory:"));
  const dirs = identities.map((identity, i) => new ScopeDirectory({
    meshConfigure: async () => descriptor(1234 + i, identity), meshRemove: async () => {},
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint, new Announcements(dbs[i]!), {
    id: identity.node, sign: (text) => sign(null, Buffer.from(text), identity.privateKey).toString("hex"),
  }, () => {}, (error) => { throw error; }));
  try {
    await Promise.all(dirs.map((d) => d.set([{ scope, nodes, transit: true, relayUrls: [] }])));
    await exchangeScope(dirs[1]!, scope, (request) => dirs[2]!.exchange(scope, request));
    await exchangeScope(dirs[0]!, scope, (request) => dirs[1]!.exchange(scope, request));
    assert.deepEqual(new Set(dirs[0]!.records(scope).map((r) => JSON.parse(r.body).node)), nodes);
    await assert.rejects(exchangeScope(dirs[0]!, scope, async () => ({ versions: { [node]: 1 }, records: [new Announcements(dbs[2]!).publish(scope, descriptor(), signer)] })), /unsolicited/);
    await assert.rejects(dirs[0]!.exchange("ef".repeat(32), {}), /invalid/);
  } finally { dirs.forEach((d) => d.close()); dbs.forEach((d) => d.close()); }
});

test("app.monoid.build and app.still.fail name one workspace's scope; another origin does not", async () => {
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const workspace = "01M3HNG540559HJG7H4RCWW0TE";
  const still = workspaceScope("https://app.still.fail", workspace);
  assert.equal(workspaceScope("https://app.monoid.build", workspace), still);
  assert.equal(workspaceScope("https://app.monoid.build/", workspace), still);
  assert.equal(workspaceScope("https://app.still.fail//", workspace), still);
  assert.notEqual(workspaceScope("https://example.test", workspace), still);
  assert.notEqual(workspaceScope("https://app.monoid.build", "other"), still);
});

test("a node on the peer's roster and not yet on this one's is not asked for, and the rest still comes level", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const { exchangeScope } = await import("../src/mesh/scope-exchange.ts");
  const identities = [90, 91, 92].map((seed) => {
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]), format: "der", type: "pkcs8" });
    const node = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    return { node, privateKey };
  });
  const dbs = identities.map(() => new DatabaseSync(":memory:"));
  const dirs = identities.map((identity, i) => new ScopeDirectory({
    meshConfigure: async () => descriptor(1300 + i, identity), meshRemove: async () => {},
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint, new Announcements(dbs[i]!), {
    id: identity.node, sign: (text) => sign(null, Buffer.from(text), identity.privateKey).toString("hex"),
  }, () => {}, (error) => { throw error; }));
  try {
    const every = new Set(identities.map((i) => i.node));
    // B has C on its roster already; A does not yet (their rosters briefly differ).
    await dirs[0]!.set([{ scope, nodes: new Set([identities[0]!.node, identities[1]!.node]), transit: true, relayUrls: [] }]);
    await dirs[1]!.set([{ scope, nodes: every, transit: true, relayUrls: [] }]);
    await dirs[2]!.set([{ scope, nodes: every, transit: true, relayUrls: [] }]);
    await exchangeScope(dirs[1]!, scope, (request) => dirs[2]!.exchange(scope, request));
    assert.ok(dirs[0]!.admits(scope, identities[1]!.node));
    assert.equal(dirs[0]!.admits(scope, identities[2]!.node), false);
    const wanted: string[][] = [];
    await exchangeScope(dirs[0]!, scope, (request) => {
      if (request.want) wanted.push(request.want);
      return dirs[1]!.exchange(scope, request);
    });
    assert.deepEqual(wanted, [[identities[1]!.node]]);
    assert.deepEqual(new Set(dirs[0]!.records(scope).map((r) => JSON.parse(r.body).node)), new Set([identities[0]!.node, identities[1]!.node]));
    assert.deepEqual(new Set(dirs[1]!.records(scope).map((r) => JSON.parse(r.body).node)), every);
  } finally { dirs.forEach((d) => d.close()); dbs.forEach((d) => d.close()); }
});

test("off-thread directory hydration cannot overwrite a newer live announcement", async () => {
  const source = new DatabaseSync(":memory:"), target = new DatabaseSync(":memory:");
  let finish!: (records: import("../src/mesh/announcements.ts").Announcement[]) => void;
  try {
    const origin = new Announcements(source);
    const old = origin.publish(scope, descriptor(), signer);
    const next = origin.publish(scope, descriptor(1235), signer);
    const recipient = new Announcements(target, async (_scope, nodes) => {
      assert.deepEqual(nodes, [node]);
      return new Promise((resolve) => { finish = resolve; });
    });
    const loading = recipient.load(scope, allowed);
    recipient.take(next, scope, allowed);
    finish([old]); await loading;
    assert.deepEqual(recipient.list(scope, allowed), [next]);
    recipient.retain(new Map());
    assert.deepEqual(recipient.list(scope, allowed), []);
  } finally { source.close(); target.close(); }
});

test("a late persisted read cannot repopulate a removed scope", async () => {
  const db = new DatabaseSync(":memory:");
  let finish!: (records: import("../src/mesh/announcements.ts").Announcement[]) => void;
  try {
    const record = new Announcements(db).publish(scope, descriptor(), signer);
    const cache = new Announcements(db, () => new Promise((resolve) => { finish = resolve; }));
    const loading = cache.load(scope, allowed);
    cache.retain(new Map());
    finish([record]); await loading;
    assert.deepEqual(cache.list(scope, allowed), []);
  } finally { db.close(); }
});

test("failed native scope application retries once and a healthy scope does not poll", async () => {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-scope-sync-"));
  const db = new DatabaseSync(":memory:");
  const workspace = "ws", origin = "https://example.test";
  const scopes = workspaceScope(origin, workspace);
  const listeners = new Set<() => void>();
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [{ workspace, peers: [] }], fullMemberships: () => [{ workspace, peers: [] }], membership: (ws: string) => ws === workspace ? { workspace, peers: [] } : null, listen: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; },
  } as unknown as import("../src/cloud/state.ts").Cloud;
  let retry!: () => void;
  let tellRetry!: () => void;
  const scheduled = new Promise<void>((resolve) => { tellRetry = resolve; });
  const waits: number[] = [];
  let attempts = 0;
  const endpoint = { meshConfigure: async () => {
    if (++attempts === 1) throw new Error("front disconnected");
    return descriptor(1234, { node, privateKey }, scopes);
  }, meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const sync = new ScopeSync(endpoint, db, cloud, signer, async () => { throw new Error("no peers"); }, async (args: any) => JSON.stringify(args.kind === "relayRecords" ? db.prepare("SELECT body,signature FROM mesh_relay_records WHERE scope=?").all(args.scope) : []), {
    after: (ms, f) => { waits.push(ms); retry = () => { f(); }; tellRetry(); return () => {}; }, close: async () => {},
  });
  try {
    await scheduled;
    assert.deepEqual(waits, [1000]);
    retry();
    await sync.directory.reconcile();
    assert.equal(attempts, 2);
    assert.equal(sync.directory.ready(scopes, node), true);
    await sync.directory.reconcile();
    assert.deepEqual(waits, [1000], "no healthy polling timer");
    assert.equal(attempts, 2);
    const { signRelayRecord } = await import("../src/mesh/relay-records.ts");
    const relay = "03".repeat(32);
    const { RelayEnrollment } = await import("../src/mesh/enrollment.ts");
    const registry = new RelayEnrollment(db, node, () => 1000);
    const token = registry.issue(scopes, "relay", "member");
    const registration = registry.redeem(scopes, token.token, relay);
    await sync.registration(signRelayRecord(registration, signer.sign));
    assert.equal(sync.directory.ready(scopes, relay), true);
    assert.equal((sync.relays(workspace)[0] as any).revoked, 0);
    const revoked = await sync.revoke(workspace, relay);
    assert.equal(JSON.parse(revoked.body).generation, 2);
    assert.equal((sync.relays(workspace)[0] as any).revoked, 1);
    assert.deepEqual(await sync.revoke(workspace, relay), revoked, "repeat revoke is idempotent");
    await assert.rejects(sync.answer("ff".repeat(32), workspace, { method: "meshRelays.revoke", node: relay }), /membership/);
    assert.equal(sync.directory.ready(scopes, relay), false);
    await sync.registration(signRelayRecord(registration, signer.sign));
    assert.equal(sync.directory.ready(scopes, relay), false, "old grant cannot restore a revoked route target");
  } finally { await sync.close(); db.close(); rmSync(data, { recursive: true, force: true }); }
  assert.equal(listeners.size, 0);
});

// A front from before the mesh operations (launcher STREAMS 4) answers every meshConfigure so: no retry makes it take
// one. The launcher is asked once to start the release's front, and no retry timer is set, with a launcher or without.
for (const launcher of [true, false]) test(`a front from before meshConfigure ${launcher ? "is restarted once" : "is said once"} and never retried on a timer`, async () => {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { RelayEnrollment } = await import("../src/mesh/enrollment.ts");
  const { signRelayRecord } = await import("../src/mesh/relay-records.ts");
  const { hearLines } = await import("../src/ops/log.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-old-front-"));
  const db = new DatabaseSync(":memory:");
  const workspace = "ws", origin = "https://example.test";
  const scopes = workspaceScope(origin, workspace);
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [{ workspace, peers: [] }], fullMemberships: () => [{ workspace, peers: [] }], membership: (ws: string) => ws === workspace ? { workspace, peers: [] } : null, listen: () => () => {},
  } as unknown as import("../src/cloud/state.ts").Cloud;
  const said: string[] = [];
  let tellSaid!: () => void;
  const toldOld = new Promise<void>((resolve) => { tellSaid = resolve; });
  hearLines((l) => { if (l.at !== "mesh") return; said.push(l.message); if (/before meshConfigure/.test(l.message)) tellSaid(); });
  let attempts = 0, restarts = 0;
  const waits: number[] = [];
  const endpoint = { meshConfigure: async () => { attempts++; throw new Error("no operation meshConfigure"); }, meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const sync = new ScopeSync(endpoint, db, cloud, signer, async () => { throw new Error("no peers"); },
    async (args: any) => JSON.stringify(args.kind === "relayRecords" ? db.prepare("SELECT body,signature FROM mesh_relay_records WHERE scope=?").all(args.scope) : []),
    { after: (ms) => { waits.push(ms); return () => {}; }, close: async () => {} }, launcher ? () => { restarts++; } : undefined);
  try {
    await toldOld;
    // the roster changed again (a relay registered): tried once more, still refused, nothing more said or asked
    const registry = new RelayEnrollment(db, node, () => 1000);
    const token = registry.issue(scopes, "relay", "member");
    await sync.registration(signRelayRecord(registry.redeem(scopes, token.token, "03".repeat(32)), signer.sign));
    assert.equal(attempts, 2);
    assert.equal(restarts, launcher ? 1 : 0);
    assert.deepEqual(waits, [], "no retry timer");
    assert.deepEqual(said.filter((m) => /before meshConfigure|mesh directory update failed/.test(m)).length, 1, JSON.stringify(said));
  } finally { hearLines(null); await sync.close(); db.close(); rmSync(data, { recursive: true, force: true }); }
});

// A peer's exchange takes its records to the front too: refused so, it is not tried again on a timer either.
test("a front from before meshConfigure is not retried by a peer's directory exchange", async () => {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { hearLines } = await import("../src/ops/log.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-old-front-peer-"));
  const db = new DatabaseSync(":memory:"), theirs = new DatabaseSync(":memory:");
  const peerKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 76)]), format: "der", type: "pkcs8" });
  const peer = createPublicKey(peerKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const peerSigner = { id: peer, sign: (text: string) => sign(null, Buffer.from(text), peerKey).toString("hex") };
  const workspace = "ws", origin = "https://example.test";
  const scopes = workspaceScope(origin, workspace);
  const membership = { workspace, peers: [{ id: peer }] };
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [membership], fullMemberships: () => [membership], membership: (ws: string) => ws === workspace ? membership : null, listen: () => () => {},
  } as unknown as import("../src/cloud/state.ts").Cloud;
  // the peer's announcement, then a newer one it tells of when this station's exchange asks
  const kept = new Announcements(theirs);
  const first = kept.publish(scopes, descriptor(2001, { node: peer, privateKey: peerKey }, scopes), peerSigner);
  const newer = kept.publish(scopes, descriptor(2002, { node: peer, privateKey: peerKey }, scopes), peerSigner);
  let tellOld!: () => void;
  const toldOld = new Promise<void>((resolve) => { tellOld = resolve; });
  const said: string[] = [];
  hearLines((l) => { if (l.at !== "mesh") return; said.push(l.message); if (/before meshConfigure/.test(l.message)) tellOld(); });
  let attempts = 0, restarts = 0, tellThird!: () => void;
  const third = new Promise<void>((resolve) => { tellThird = resolve; });
  const waits: number[] = [];
  const endpoint = { meshConfigure: async () => { if (++attempts === 3) tellThird(); throw new Error("no operation meshConfigure"); }, meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const sync = new ScopeSync(endpoint, db, cloud, signer, async (_target, _ws, request: any) => {
    if (request.method === "meshRelays.exchange") return { versions: {}, records: [] };
    return { versions: { [peer]: 2 }, records: request.want ? [newer] : [] };
  }, async (args: any) => JSON.stringify(args.kind === "relayRecords" ? db.prepare("SELECT body,signature FROM mesh_relay_records WHERE scope=?").all(args.scope) : []),
  { after: (ms) => { waits.push(ms); return () => {}; }, close: async () => {} }, () => { restarts++; });
  try {
    await toldOld;
    // the peer gives its first announcement: kept (the exchange with it starts), then refused by the front
    await assert.rejects(sync.answer(peer, workspace, { method: "meshScopes.exchange", give: [first] }), /no operation meshConfigure/);
    // the exchange takes the newer one to the front: refused there as well
    await third;
    // what follows the third refusal is the promises it rejects, settled before the next turn of the loop
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(attempts, 3);
    assert.equal(restarts, 1);
    assert.deepEqual(waits, [], "no retry timer, of the roster or of the exchange");
    assert.equal(said.filter((m) => /before meshConfigure|mesh directory update failed/.test(m)).length, 1, JSON.stringify(said));
  } finally { hearLines(null); await sync.close(); db.close(); theirs.close(); rmSync(data, { recursive: true, force: true }); }
});

// A peer that does not answer the exchange is the workspace's ordinary state (a station that is off, one from before
// it), not this station's failure: said at INFO and tried again as ways.ts tries a peer, or not at all for one from
// before. This station's own directory failing is still a WARN, tried again within a minute.
async function peerExchange(answer: (request: any) => Promise<unknown>, meshConfigure?: () => Promise<MeshDescriptor>, given: { db?: DatabaseSync; peer?: string } = {}) {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { hearLines } = await import("../src/ops/log.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-peer-exchange-"));
  const db = given.db ?? new DatabaseSync(":memory:");
  const peer = given.peer ?? "05".repeat(32);
  const workspace = "ws", origin = "https://example.test";
  const scopes = workspaceScope(origin, workspace);
  const membership = { workspace, peers: [{ id: peer }] };
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [membership], fullMemberships: () => [membership], membership: (ws: string) => ws === workspace ? membership : null, listen: () => () => {},
  } as unknown as import("../src/cloud/state.ts").Cloud;
  const said: { level: string; message: string; error?: unknown }[] = [];
  hearLines((l) => { if (l.at === "mesh") said.push({ level: l.level, message: l.message, error: l.fields.error }); });
  const waits: number[] = [];
  const due: (() => void)[] = [];
  let calls = 0, tell = () => {};
  const endpoint = { meshConfigure: meshConfigure ?? (async () => descriptor(1234, { node, privateKey }, scopes)), meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const sync = new ScopeSync(endpoint, db, cloud, signer, async (_target, _ws, request: any) => { calls++; return answer(request); },
    async (args: any) => JSON.stringify(args.kind === "relayRecords" ? db.prepare("SELECT body,signature FROM mesh_relay_records WHERE scope=?").all(args.scope) : []),
    { after: (ms, f) => { waits.push(ms); due.push(f); tell(); return () => {}; }, close: async () => {} });
  // until `n` timers are set (the loop's turns its promises settle in, not time)
  const timers = async (n: number) => {
    for (let turns = 0; waits.length < n; turns++) {
      if (turns > 200) throw new Error(`waited for timer ${n}, set: ${JSON.stringify(waits)}`);
      await new Promise<void>((resolve) => { tell = resolve; setImmediate(resolve); });
    }
  };
  const settled = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const close = async () => { hearLines(null); await sync.close(); db.close(); rmSync(data, { recursive: true, force: true }); };
  return { sync, scope: scopes, said, waits, due, calls: () => calls, timers, settled, close };
}
const updateFailed = <T extends { level: string; message: string }>(said: T[]) => said.filter((l) => l.level === "WARN" && /mesh directory update failed/.test(l.message));

test("a peer from before the directory exchange is not tried again on a timer, and is no warning", async () => {
  for (const refusal of ["session and task key are required (at most 256 / 128 bytes)", "unsupported peer method meshRelays.exchange"]) {
    const t = await peerExchange(async () => { throw new Error(refusal); });
    try {
      await t.settled();
      assert.equal(t.calls(), 1, refusal);
      assert.deepEqual(t.waits, [], `no retry timer: ${refusal}`);
      assert.deepEqual(updateFailed(t.said), [], JSON.stringify(t.said));
    } finally { await t.close(); }
  }
});

test("a peer that does not answer is said at INFO and tried again from 5 s, doubling to 10 min", async () => {
  const t = await peerExchange(async () => { throw new Error("peer request timed out; execution may have happened — query the same task key"); });
  try {
    const expected = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000];
    for (let i = 0; i < expected.length; i++) {
      await t.timers(i + 1);
      if (i + 1 < expected.length) t.due[i]!();
    }
    assert.deepEqual(t.waits, expected);
    assert.equal(t.calls(), expected.length);
    assert.deepEqual(updateFailed(t.said), [], JSON.stringify(t.said));
    assert.equal(t.said.filter((l) => l.level === "INFO" && l.message === "a station's mesh directory was not brought level").length, expected.length);
  } finally { await t.close(); }
});

test("this station's own directory failing is still a warning, tried again from 1 s up to a minute", async () => {
  const t = await peerExchange(async () => ({ versions: {}, records: [] }), async () => { throw new Error("ack lost"); });
  try {
    const expected = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (let i = 0; i < expected.length; i++) {
      await t.timers(i + 1);
      if (i + 1 < expected.length) t.due[i]!();
    }
    assert.deepEqual(t.waits, expected);
    assert.equal(updateFailed(t.said).length, expected.length, JSON.stringify(t.said));
  } finally { await t.close(); }
});

test("a newer announcement pulled while another writer holds the store is not taken as done, and is kept once the lock is gone", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "mesh-announcements-pulled-busy-"));
  const dbPath = join(dir, "mesh.db");
  const db = new DatabaseSync(dbPath), blocker = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 4321;");
  blocker.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
  // The store's busy_timeout as a write failed to begin: observed, never timed.
  const failedAt: number[] = [];
  const exec = db.exec.bind(db);
  (db as unknown as { exec: (sql: string) => void }).exec = (sql: string) => {
    const timeout = Number(db.prepare("PRAGMA busy_timeout").get()!.timeout);
    try { exec(sql); } catch (error) { if (sql === "BEGIN IMMEDIATE") failedAt.push(timeout); throw error; }
  };
  const peerKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 81)]), format: "der", type: "pkcs8" });
  const peer = createPublicKey(peerKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const peerSigner = { id: peer, sign: (text: string) => sign(null, Buffer.from(text), peerKey).toString("hex") };
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const scopes = workspaceScope("https://example.test", "ws");
  const theirs = new Announcements(new DatabaseSync(":memory:")).publish(scopes, descriptor(2234, { node: peer, privateKey: peerKey }, scopes), peerSigner);
  // The peer keeps revision 1 of itself; while `lock` is set, another writer takes the store's write lock as the
  // record is handed over, before this station keeps it.
  let lock = true, locked = 0;
  const t = await peerExchange(async (request) => {
    if (request.method !== "meshScopes.exchange") return { versions: {}, records: [] };
    if (!request.want) return { versions: { [peer]: 1 }, records: [] };
    if (lock) { blocker.exec("BEGIN IMMEDIATE"); locked++; lock = false; }
    return { versions: { [peer]: 1 }, records: [theirs] };
  }, undefined, { db, peer });
  const stored = () => (blocker.prepare("SELECT revision FROM mesh_announcements WHERE scope = ? AND node = ?").get(scopes, peer) as { revision: number } | undefined)?.revision;
  const kept = () => t.sync.directory.records(scopes).filter((r) => JSON.parse(r.body).node === peer).length;
  try {
    // The first pull fails on the lock: tried again after this station's own 1 s, said as its own failure, and
    // nothing of it kept as if taken.
    await t.timers(1);
    assert.equal(locked, 1);
    assert.deepEqual(failedAt, [0], "the write failed at once, not after the store's busy_timeout");
    assert.deepEqual(t.waits, [1_000]);
    assert.equal(updateFailed(t.said).length, 1, JSON.stringify(t.said));
    assert.match(String(updateFailed(t.said)[0]!.error), /database is locked/);
    assert.equal(stored(), undefined);
    assert.equal(kept(), 0);
    assert.equal(Number(db.prepare("PRAGMA busy_timeout").get()!.timeout), 4321);
    // The lock gone, the retry keeps it, and nothing is tried again after.
    blocker.exec("ROLLBACK");
    const asked = t.calls();
    t.due[0]!();
    await t.settled();
    assert.ok(t.calls() > asked, "the exchange was asked again");
    assert.equal(stored(), 1);
    assert.equal(kept(), 1);
    assert.deepEqual(t.waits, [1_000], "no retry after it was kept");
    assert.equal(updateFailed(t.said).length, 1);
  } finally {
    if (blocker.isTransaction) blocker.exec("ROLLBACK");
    await t.close();
    blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Node and Rust verify the same signed address fixture", async () => {
  const { readFile } = await import("node:fs/promises");
  const record = JSON.parse(await readFile(new URL("../../libs/mesh-transport/tests/fixtures/announcement.json", import.meta.url), "utf8"));
  const value = JSON.parse(record.body);
  assert.equal(announcementOf(record, value.scope, new Set([value.node]), 3).revision, 7);
  assert.throws(() => announcementOf(record, value.scope, new Set([value.node]), 4), /binding/);
});

test("re-enrollment cannot reuse an address binding from the revoked generation", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const db = new DatabaseSync(":memory:");
  const records = new Announcements(db);
  const old = records.publish(scope, descriptor(), signer);
  const directory = new ScopeDirectory({} as import("../src/mesh/endpoint.ts").Endpoint, records, signer, () => {}, (error) => { throw error; });
  try {
    await directory.set([{ scope, nodes: allowed, generations: new Map([[node, 2]]), transit: false, relayUrls: [] }]);
    assert.deepEqual(directory.records(scope), []);
    assert.throws(() => directory.take(scope, [old]), /binding/);
  } finally { directory.close(); db.close(); }
});

test("remote relay revocation verifies the issuing station and exact target before applying", async () => {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { signRelayRecord } = await import("../src/mesh/relay-records.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-revoke-"));
  const db = new DatabaseSync(":memory:");
  const remoteKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 75)]), format: "der", type: "pkcs8" });
  const remote = createPublicKey(remoteKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const remoteSign = (text: string) => sign(null, Buffer.from(text), remoteKey).toString("hex");
  const workspace = "ws", origin = "https://example.test", relay = "03".repeat(32);
  const scoped = workspaceScope(origin, workspace);
  const membership = { workspace, peers: [{ id: remote }] };
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [membership], fullMemberships: () => [membership], membership: (ws: string) => ws === workspace ? membership : null, listen: () => () => {},
  } as unknown as import("../src/cloud/state.ts").Cloud;
  const endpoint = { meshConfigure: async () => descriptor(1234, { node, privateKey }, scoped), meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const record = { scope: scoped, node: relay, issuer: remote, generation: 1, name: "edge", made_by: "test", revoked: 0 };
  let response = signRelayRecord({ ...record, node: "04".repeat(32), generation: 2, revoked: 1 }, remoteSign);
  const requests: unknown[] = [];
  const sync = new ScopeSync(endpoint, db, cloud, signer, async (target, ws, request: any) => {
    if (request.method !== "meshRelays.revoke") throw new Error("unknown method");
    requests.push([target, ws, request]);
    return response;
  }, async (args: any) => JSON.stringify(args.kind === "relayRecords" ? db.prepare("SELECT body,signature FROM mesh_relay_records WHERE scope=?").all(args.scope) : []), { after: () => () => {}, close: async () => {} });
  try {
    await sync.registration(signRelayRecord(record, remoteSign));
    assert.equal(sync.directory.ready(scoped, relay), true);
    await assert.rejects(sync.revoke(workspace, relay), /invalid relay revocation reply/);
    assert.equal(sync.directory.ready(scoped, relay), true);
    response = signRelayRecord({ ...record, generation: 2, revoked: 1 }, signer.sign);
    await assert.rejects(sync.revoke(workspace, relay), /signature/);
    assert.equal(sync.directory.ready(scoped, relay), true);
    response = signRelayRecord({ ...record, generation: 2, revoked: 1 }, remoteSign);
    await sync.revoke(workspace, relay);
    assert.equal(sync.directory.ready(scoped, relay), false);
    assert.deepEqual(requests, Array.from({ length: 3 }, () => [remote, workspace, { method: "meshRelays.revoke", node: relay }]));
    await assert.rejects(sync.answer(remote, workspace, { method: "meshRelays.revoke", node: relay }), /issuing station/);
  } finally { await sync.close(); db.close(); rmSync(data, { recursive: true, force: true }); }
});

test("ScopeDirectory bounds excessive local underlay addresses while keeping small sets unchanged and rejecting Custom", async () => {
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const { descriptorOf } = await import("../src/mesh/announcements.ts");
  const db = new DatabaseSync(":memory:");
  let push!: (scopes: { scope: string; descriptor: MeshDescriptor }[]) => void;
  const smallAddrs = [
    { Ip: "127.0.0.1:4000" },
    { Ip: "192.168.1.10:4000" },
    { Relay: "https://relay-z.example" },
  ];
  const smallDesc = descriptor();
  smallDesc.address = { ...(smallDesc.address as Record<string, unknown>), addrs: smallAddrs };
  const manyAddrs = [
    { Ip: "[::1]:4000" },
    { Ip: "127.0.0.1:4000" },
    { Ip: "[fe80::1]:4000" },
    { Ip: "169.254.1.1:4000" },
    { Ip: "[fd00::1]:4000" },
    { Ip: "192.168.1.10:4000" },
    { Ip: "172.17.0.1:4000" },
    { Ip: "100.64.0.1:4000" },
    { Ip: "[2606:4700:4700::1111]:4000" },
    { Ip: "[2001:4860:4860::8888]:4000" },
    { Ip: "8.8.8.8:4000" },
    { Ip: "1.2.3.4:4000" },
    { Relay: "https://relay-b.example" },
    { Relay: "https://relay-a.example" },
  ];
  const manyDesc = descriptor();
  manyDesc.address = { ...(manyDesc.address as Record<string, unknown>), addrs: manyAddrs };
  const errors: unknown[] = [];
  const endpoint = {
    meshConfigure: async () => smallDesc,
    meshRemove: async () => {},
    meshListen: (f: (scopes: { scope: string; descriptor: MeshDescriptor }[]) => void) => { push = f; return () => {}; },
  } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const directory = new ScopeDirectory(endpoint, new Announcements(db), signer, () => {}, (e) => { errors.push(e); });
  try {
    await directory.set([{ scope, nodes: allowed, transit: true, relayUrls: [] }]);
    const first = announcementOf(directory.records(scope)[0]!, scope, allowed);
    assert.deepEqual((first.descriptor.address as { addrs: unknown[] }).addrs, smallAddrs, "<= 8 addrs must stay untouched and un-reordered");
    push([{ scope, descriptor: manyDesc }]);
    assert.deepEqual(errors, []);
    const bounded = announcementOf(directory.records(scope)[0]!, scope, allowed);
    assert.deepEqual((bounded.descriptor.address as { addrs: unknown[] }).addrs, [
      { Relay: "https://relay-a.example" },
      { Relay: "https://relay-b.example" },
      { Ip: "1.2.3.4:4000" },
      { Ip: "8.8.8.8:4000" },
      { Ip: "[2001:4860:4860::8888]:4000" },
      { Ip: "[2606:4700:4700::1111]:4000" },
      { Ip: "100.64.0.1:4000" },
      { Ip: "172.17.0.1:4000" },
    ]);
    const withCustom = descriptor();
    withCustom.address = {
      ...(withCustom.address as Record<string, unknown>),
      addrs: [...Array.from({ length: 9 }, (_, i) => ({ Ip: `192.168.1.${i + 1}:4000` })), { Custom: { id: 1 } }],
    };
    push([{ scope, descriptor: withCustom }]);
    assert.equal(errors.length, 1);
    assert.throws(() => descriptorOf(withCustom, scope, node), /invalid mesh neighbor address/);
  } finally { directory.close(); db.close(); }
});

test("Announcements.take and publish skip SQLite writes when cached state is already current", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "mesh-announcements-lock-"));
  const dbPath = join(dir, "mesh.db");
  const source = new DatabaseSync(":memory:");
  const target = new DatabaseSync(dbPath);
  const blocker = new DatabaseSync(dbPath);
  try {
    target.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
    blocker.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
    const origin = new Announcements(source);
    const rev1 = origin.publish(scope, descriptor(1234), signer);
    const rev2 = origin.publish(scope, descriptor(1235), signer);
    const rev3 = origin.publish(scope, descriptor(1236), signer);

    const kept = new Announcements(target);
    assert.equal(kept.take(rev2, scope, allowed), true);
    const published = kept.publish(scope, descriptor(1235), signer);
    assert.equal(JSON.parse(published.body).revision, 2);

    // Hold the SQLite write lock from a second connection: no-op take (equal/older rev) and
    // no-op publish (unchanged descriptor) must return from cache without blocking on SQLite.
    blocker.exec("BEGIN IMMEDIATE");
    try {
      assert.equal(kept.take(rev2, scope, allowed), false);
      assert.equal(kept.take(rev1, scope, allowed), false);
      assert.deepEqual(kept.publish(scope, descriptor(1235), signer), published);
      // Validation still runs before the cache short-circuit.
      assert.throws(() => kept.take({ body: rev2.body, signature: "00".repeat(64) }, scope, allowed), /signature/);
    } finally {
      blocker.exec("ROLLBACK");
    }

    // Once unlocked, a strictly newer revision and a changed descriptor persist normally.
    assert.equal(kept.take(rev3, scope, allowed), true);
    assert.equal(JSON.parse(kept.list(scope, allowed)[0]!.body).revision, 3);
    const bumped = kept.publish(scope, descriptor(1237), signer);
    assert.equal(JSON.parse(bumped.body).revision, 4);

    // If another process/instance advances the DB revision during a handover (e.g. rev 4 -> rev 5
    // with a different descriptor), republishing the cached descriptor must notice the newer DB
    // revision and advance to rev 6 rather than returning stale rev 4.
    const handoverPeer = new Announcements(blocker);
    const peerRev = handoverPeer.publish(scope, descriptor(1238), signer);
    assert.equal(JSON.parse(peerRev.body).revision, 5);
    const restored = kept.publish(scope, descriptor(1237), signer);
    assert.equal(JSON.parse(restored.body).revision, 6);
    assert.deepEqual(JSON.parse(restored.body).descriptor, descriptor(1237));
  } finally {
    blocker.close();
    target.close();
    source.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D158: cold-cache Announcements.take avoids write locks when DB is current, warms cache, and ScopeDirectory.take batches writes into one transaction", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ScopeDirectory } = await import("../src/mesh/scope-directory.ts");
  const dir = mkdtempSync(join(tmpdir(), "mesh-announcements-d158-"));
  const dbPath = join(dir, "mesh.db");
  const source = new DatabaseSync(":memory:");
  const target = new DatabaseSync(dbPath);
  const blocker = new DatabaseSync(dbPath);
  try {
    target.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
    blocker.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
    const origin = new Announcements(source);
    const rev1 = origin.publish(scope, descriptor(1234), signer);
    const rev2 = origin.publish(scope, descriptor(1235), signer);

    // 1) Pre-seed rev2 in DB via blocker, then open a cold Announcements(target) whose #cache is empty.
    const seeder = new Announcements(blocker);
    assert.equal(seeder.take(rev2, scope, allowed), true);
    const cold = new Announcements(target);
    assert.equal(cold.list(scope, allowed).length, 0);

    // Hold SQLite write lock from blocker: cold-cache take(rev2) and take(rev1) must short-circuit via
    // read-only WAL SELECT without acquiring a write lock, and warm #cache with DB's rev2!
    blocker.exec("BEGIN IMMEDIATE");
    try {
      assert.equal(cold.take(rev2, scope, allowed), false, "cold-cache take(rev2) must not block on write lock");
      assert.equal(cold.take(rev1, scope, allowed), false, "cold-cache take(rev1) must hit warmed cache");
      assert.equal(cold.list(scope, allowed).length, 1, "cold-cache read-only hit must warm #cache with DB row");
      assert.equal(JSON.parse(cold.list(scope, allowed)[0]!.body).revision, 2);
    } finally {
      blocker.exec("ROLLBACK");
    }

    // 2) Batching in ScopeDirectory.take: 4 distinct new peer announcements must commit in 1 single write transaction,
    //    reject atomically on bad signature, and subsequent no-op exchange must do 0 SQLite writes and 0 extra load() calls.
    const peers = [81, 82, 83, 84].map((fill) => {
      const pk = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, fill)]), format: "der", type: "pkcs8" });
      const id = createPublicKey(pk).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
      const s = { id, sign: (text: string) => sign(null, Buffer.from(text), pk).toString("hex") };
      const peerDb = new DatabaseSync(":memory:");
      const src = new Announcements(peerDb);
      const rec = src.publish(scope, descriptor(2000 + fill, { node: id, privateKey: pk }), s);
      return { id, pk, s, peerDb, src, rec };
    });
    const batchDb = new DatabaseSync(":memory:");
    let beginCount = 0;
    let insertRuns = 0;
    const trackedDb = new Proxy(batchDb, {
      get(obj, prop, receiver) {
        if (prop === "exec") {
          return (sql: string) => {
            if (/^\s*BEGIN\s+IMMEDIATE\b/i.test(sql)) beginCount++;
            return obj.exec(sql);
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = obj.prepare(sql);
            if (/INSERT\s+INTO\s+mesh_announcements\b/i.test(sql)) {
              return new Proxy(stmt, {
                get(sObj, sProp, sRecv) {
                  if (sProp === "run") {
                    return (...args: unknown[]) => {
                      insertRuns++;
                      return (sObj.run as (...a: unknown[]) => unknown)(...args);
                    };
                  }
                  const v = Reflect.get(sObj, sProp, sObj);
                  return typeof v === "function" ? v.bind(sObj) : v;
                },
              });
            }
            return stmt;
          };
        }
        const v = Reflect.get(obj, prop, obj);
        return typeof v === "function" ? v.bind(obj) : v;
      },
    });
    let loadCalls = 0;
    const keptBatch = new Announcements(trackedDb, async () => { loadCalls++; return []; });
    const endpoint = { meshConfigure: async () => descriptor(), meshRemove: async () => {} } as any;
    const directory = new ScopeDirectory(endpoint, keptBatch, signer, () => {}, (e) => { throw e; });
    try {
      const allNodes = new Set([node, ...peers.map((p) => p.id)]);
      await directory.set([{ scope, nodes: allNodes, generations: new Map(), transit: true, relayUrls: [] }]);
      beginCount = 0;
      insertRuns = 0;
      await directory.take(scope, peers.map((p) => p.rec));
      assert.equal(beginCount, 1, `expected 1 batched BEGIN IMMEDIATE for 4 new peers, got ${beginCount}`);
      assert.equal(insertRuns, 4, `expected 4 INSERT executions inside 1 tx, got ${insertRuns}`);

      // Atomic rejection: bad signature on 2nd record writes nothing for 1st genuinely newer (rev 2) record either.
      const p0Next = peers[0]!.src.publish(scope, descriptor(3002, { node: peers[0]!.id, privateKey: peers[0]!.pk }), peers[0]!.s);
      assert.equal(JSON.parse(p0Next.body).revision, 2);
      const bad = { body: peers[1]!.rec.body, signature: "00".repeat(64) };
      beginCount = 0;
      insertRuns = 0;
      assert.throws(() => directory.take(scope, [p0Next, bad]), /signature/);
      assert.equal(beginCount, 0);
      assert.equal(insertRuns, 0);
      assert.equal(JSON.parse(keptBatch.list(scope, new Set([peers[0]!.id]))[0]!.body).revision, 1);

      // No-op exchange on already-applied scope must do 0 SQLite writes and 0 redundant load() calls.
      const loadsBefore = loadCalls;
      beginCount = 0;
      insertRuns = 0;
      const reply = await directory.exchange(scope, { give: [peers[0]!.rec, peers[1]!.rec], want: [peers[0]!.id] });
      assert.equal(reply.records.length, 1);
      assert.equal(beginCount, 0, "no-op exchange must not open BEGIN IMMEDIATE");
      assert.equal(insertRuns, 0, "no-op exchange must not run INSERT");
      assert.equal(loadCalls, loadsBefore, "no-op exchange on applied scope must not re-run reconcile/load");

      // Active outer transaction must be rejected before touching DB or cache so rollback cannot poison #cache.
      const txDb = new DatabaseSync(":memory:");
      try {
        const txKept = new Announcements(txDb);
        txDb.exec("BEGIN IMMEDIATE");
        try {
          assert.throws(() => txKept.takeMany([peers[0]!.rec], scope, allNodes), /active transaction/);
        } finally {
          txDb.exec("ROLLBACK");
        }
        assert.equal(txKept.list(scope, allNodes).length, 0, "rejected active-tx call must not populate cache");
        assert.equal(txKept.take(peers[0]!.rec, scope, allNodes), true, "subsequent call outside tx persists cleanly");
      } finally {
        txDb.close();
      }

      // Retry after failed meshConfigure: once an announcement is persisted & cached, a transient meshConfigure
      // failure must leave reconcile pending so retrying exchange with the same announcement re-applies the peer.
      const retryDb = new DatabaseSync(":memory:");
      let configures = 0;
      let appliedPeers: unknown[] = [];
      const retryEndpoint = {
        meshConfigure: async (cfg: { peers: unknown[] }) => {
          configures++;
          if (configures === 2) throw new Error("transient native configure failure");
          appliedPeers = cfg.peers;
          return descriptor();
        },
        meshRemove: async () => {},
      } as any;
      const retryDir = new ScopeDirectory(retryEndpoint, new Announcements(retryDb), signer, () => {}, () => {});
      try {
        await retryDir.set([{ scope, nodes: new Set([node, peers[0]!.id]), generations: new Map(), transit: true, relayUrls: [] }]);
        assert.equal(configures, 1);
        assert.equal(appliedPeers.length, 0);
        await assert.rejects(() => retryDir.exchange(scope, { give: [peers[0]!.rec], want: [] }), /transient native configure failure/);
        assert.equal(configures, 2);
        assert.equal(appliedPeers.length, 0);
        // Same announcement resent: already persisted & cached, but must retry reconcile and apply peer.
        await retryDir.exchange(scope, { give: [peers[0]!.rec], want: [] });
        assert.equal(configures, 3, "retry after failed meshConfigure must re-run reconcile");
        assert.equal(appliedPeers.length, 1, "retried reconcile must apply the persisted peer");
      } finally {
        retryDir.close();
        retryDb.close();
      }
    } finally {
      directory.close();
      batchDb.close();
      for (const p of peers) p.peerDb.close();
    }
  } finally {
    blocker.close();
    target.close();
    source.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A newer batch taken while another writer holds the write lock fails at once
// with SQLite's own error instead of waiting out busy_timeout on the main thread, keeps nothing, restores the
// connection's timeout, and is kept whole when the exchange tries it again.
test("a newer mesh announcement batch under another connection's write lock fails at once and is kept on retry", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "mesh-announcements-busy-"));
  const dbPath = join(dir, "mesh.db");
  const source = new DatabaseSync(":memory:"), source2 = new DatabaseSync(":memory:");
  const target = new DatabaseSync(dbPath);
  const blocker = new DatabaseSync(dbPath);
  const busyOf = (db: DatabaseSync) => Number((db.prepare("PRAGMA busy_timeout").get() as { timeout: unknown }).timeout);
  // What the connection ran, and its busy_timeout as it began each write: observed, never timed.
  const execs: string[] = [], atBegin: number[] = [];
  const exec = target.exec.bind(target);
  (target as unknown as { exec: (sql: string) => void }).exec = (sql: string) => {
    execs.push(sql);
    if (sql === "BEGIN IMMEDIATE") atBegin.push(busyOf(target));
    exec(sql);
  };
  try {
    target.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 4321;");
    blocker.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1;");
    const otherKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 80)]), format: "der", type: "pkcs8" });
    const other = createPublicKey(otherKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    const otherSigner = { id: other, sign: (text: string) => sign(null, Buffer.from(text), otherKey).toString("hex") };
    const both = new Set([node, other]);
    const origin = new Announcements(source), origin2 = new Announcements(source2);
    const rev = [origin.publish(scope, descriptor(1234), signer), origin.publish(scope, descriptor(1235), signer),
      origin.publish(scope, descriptor(1236), signer), origin.publish(scope, descriptor(1237), signer)];
    const theirs = [origin2.publish(scope, descriptor(2234, { node: other, privateKey: otherKey }), otherSigner),
      origin2.publish(scope, descriptor(2235, { node: other, privateKey: otherKey }), otherSigner)];
    const revOf = (records: { body: string }[], who: string) => records.map((r) => JSON.parse(r.body)).find((v) => v.node === who)?.revision;
    const stored = (who: string) => (blocker.prepare("SELECT revision FROM mesh_announcements WHERE scope = ? AND node = ?").get(scope, who) as { revision: number } | undefined)?.revision;

    assert.equal(new Announcements(blocker).take(rev[1]!, scope, allowed), true);
    const kept = new Announcements(target);
    execs.length = 0;

    blocker.exec("BEGIN IMMEDIATE");
    try {
      // 1) What the store already has, cold then warm, takes no write lock and leaves the timeout alone.
      assert.deepEqual(kept.takeManyDetailed([rev[1]!], scope, allowed), { changed: false, cacheUpdated: true });
      assert.deepEqual(kept.takeManyDetailed([rev[0]!, rev[1]!], scope, allowed), { changed: false, cacheUpdated: false });
      assert.deepEqual(execs, [], "a batch the store already has runs no write and touches no pragma");

      // 2) A newer batch fails at once with SQLite's busy error, keeping nothing and polluting no cache.
      let busy: unknown;
      assert.throws(() => kept.takeManyDetailed([rev[2]!, theirs[0]!], scope, both), (error) => { busy = error; return true; });
      assert.equal(((busy as { errcode?: number }).errcode ?? 0) & 255, 5, String(busy));
      assert.match(String(busy), /database is locked/);
      assert.deepEqual(atBegin, [0], "the write began with busy_timeout 0");
      assert.deepEqual(execs, ["PRAGMA busy_timeout=0", "BEGIN IMMEDIATE", "PRAGMA busy_timeout=4321"], "a BEGIN that failed rolls nothing back");
      assert.equal(busyOf(target), 4321, "the connection's own timeout restored");
      assert.equal(target.isTransaction, false);
      assert.equal(revOf(kept.list(scope, both), node), 2);
      assert.equal(revOf(kept.list(scope, both), other), undefined);
      assert.equal(stored(node), 2);
      assert.equal(stored(other), undefined);
    } finally {
      blocker.exec("ROLLBACK");
    }

    // 3) The same batch again once the lock is gone is kept whole, cache and store at its high-water mark.
    execs.length = 0; atBegin.length = 0;
    assert.deepEqual(kept.takeManyDetailed([rev[2]!, theirs[0]!], scope, both), { changed: true, cacheUpdated: true });
    assert.deepEqual(atBegin, [0]);
    assert.equal(busyOf(target), 4321);
    assert.equal(revOf(kept.list(scope, both), node), 3);
    assert.equal(revOf(kept.list(scope, both), other), 1);
    assert.equal(stored(node), 3);
    assert.equal(stored(other), 1);

    // 4) A write failing after BEGIN rolls the whole batch back, keeps the first error and the timeout, and the
    //    same batch is kept once nothing refuses it.
    exec(`CREATE TEMP TRIGGER refuse_other BEFORE INSERT ON main.mesh_announcements WHEN NEW.node = '${other}' BEGIN SELECT RAISE(ABORT, 'second write refused'); END`);
    execs.length = 0; atBegin.length = 0;
    assert.throws(() => kept.takeManyDetailed([rev[3]!, theirs[1]!], scope, both), /second write refused/);
    assert.deepEqual(atBegin, [0]);
    assert.deepEqual(execs, ["PRAGMA busy_timeout=0", "BEGIN IMMEDIATE", "ROLLBACK", "PRAGMA busy_timeout=4321"]);
    assert.equal(busyOf(target), 4321);
    assert.equal(target.isTransaction, false);
    assert.equal(stored(node), 3, "the first write of the batch was rolled back");
    assert.equal(stored(other), 1);
    assert.equal(revOf(kept.list(scope, both), node), 3);
    assert.equal(revOf(kept.list(scope, both), other), 1);
    exec("DROP TRIGGER temp.refuse_other");
    assert.deepEqual(kept.takeManyDetailed([rev[3]!, theirs[1]!], scope, both), { changed: true, cacheUpdated: true });
    assert.equal(stored(node), 4);
    assert.equal(stored(other), 2);
    assert.equal(revOf(kept.list(scope, both), node), 4);
    assert.equal(revOf(kept.list(scope, both), other), 2);
    assert.equal(busyOf(target), 4321);

    // 5) Inside a transaction of the caller's own nothing is begun or rolled back: the caller's stays open.
    exec("BEGIN");
    try {
      execs.length = 0;
      assert.throws(() => kept.takeManyDetailed([rev[3]!], scope, both), /active transaction/);
      assert.deepEqual(execs, []);
      assert.equal(target.isTransaction, true);
      assert.equal(busyOf(target), 4321);
    } finally { exec("ROLLBACK"); }
  } finally {
    blocker.close();
    target.close();
    source.close();
    source2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Through a hub (mesh/hub-sync.ts): the directory is exchanged with the hub as one peer (HUB_PEER), never with each
// station of the workspace, and again as the hub tells of another station's change.
test("through a hub the mesh directory is exchanged with the hub alone, none with each station", async () => {
  const { ScopeSync } = await import("../src/mesh/scope-sync.ts");
  const { workspaceScope } = await import("../src/mesh/enrollment-door.ts");
  const { HUB_PEER } = await import("../src/mesh/hub-protocol.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const data = mkdtempSync(join(tmpdir(), "mesh-scope-hub-"));
  const db = new DatabaseSync(":memory:");
  const workspace = "ws", origin = "https://example.test";
  const scopes = workspaceScope(origin, workspace);
  const membership = { workspace, peers: ["05", "06", "07"].map((b) => ({ id: b.repeat(32) })) };
  const cloud = { data, peersCurrent: true, state: { origin, station: node }, relays: () => [], waysSaid: () => null,
    memberships: () => [membership], fullMemberships: () => [membership], membership: (ws: string) => ws === workspace ? membership : null, listen: () => () => {},
  } as unknown as import("../src/cloud/state.ts").Cloud;
  const asked: string[] = [];
  let heard: (() => void) | null = null;
  const endpoint = { meshConfigure: async () => descriptor(1234, { node, privateKey }, scopes), meshRemove: async () => {} } as unknown as import("../src/mesh/endpoint.ts").Endpoint;
  const sync = new ScopeSync(endpoint, db, cloud, signer, async (target, _ws, request: any) => {
    asked.push(`${target}:${request.method}`);
    heard?.();
    return { versions: {}, records: [] };
  }, async () => "[]", { after: () => () => {}, close: async () => {} }, undefined, true);
  const exchanges = async (n: number) => {
    while (asked.filter((a) => a.endsWith("meshScopes.exchange")).length < n) await new Promise<void>((r) => (heard = r));
    heard = null;
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  try {
    await exchanges(1);
    assert.ok(asked.length > 0);
    assert.deepEqual([...new Set(asked.map((a) => a.split(":")[0]))], [HUB_PEER], `asked: ${asked.join(", ")}`);
    const before = asked.length;
    sync.hubChanged(workspace);
    await exchanges(2);
    assert.ok(asked.length > before, "the hub's change brings it level again");
    assert.deepEqual([...new Set(asked.map((a) => a.split(":")[0]))], [HUB_PEER]);
  } finally { await sync.close(); db.close(); rmSync(data, { recursive: true, force: true }); }
});
