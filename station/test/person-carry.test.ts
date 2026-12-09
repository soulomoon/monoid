// The station as where devices find their locks, not the cloud (the root AGENTS.md, The cloud is the
// account system): a person's own lock brought, read and kept level between stations; the locks' changes told on the
// event stream; the devices that came listed for a lock's owner.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { type Entry, LockRefusal, entryHash, signedBytes } from "../../shared/lock.ts";
import type { Cloud } from "../src/cloud/state.ts";
import { CHAINS_A_PERSON, PersonChains, PersonFull } from "../src/mesh/person-chains.ts";
import { answerPerson, followPersons, personSyncWith } from "../src/mesh/person-sync.ts";
import { tellLocks } from "../src/mesh/lock-events.ts";
import { SEEN_SECS, SeenDevices } from "../src/mesh/seen-devices.ts";
import { type Members, lockPartRoute, personChainsOf, refusalOf, seenDevicesOf, sentOf } from "../src/mesh/serve.ts";
import { lockCommand } from "../src/cli.ts";
import type { Viewer } from "../src/mesh/credential.ts";

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const signed = (e: Omit<Entry, "sig">, key: Key): Entry => ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } } as Entry);

/// A person's lock: `chain`, entries of it as made so far; `added()` puts another device on it.
function personal(sub: string) {
  const first = { key: ed(), base: ed() };
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: Key) => {
    const last = chain[chain.length - 1];
    chain.push(signed({ v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: 1000, kind, body }, by));
  };
  add("genesis", { sub, device: { key: first.key.id, id: first.base.hex, label: "first" } }, first.key);
  const added = () => add("device", { key: ed().id, id: ed().hex, label: `d${chain.length}` }, first.key);
  return { first, chain, add, added, genesis: entryHash(chain[0]!) };
}

const viewer = (sub: string, role = "member", workspace = "w1"): Viewer => ({ sub, email: `${sub}@x`, name: sub, role, workspace, device: "ee".repeat(32) });
const body = (v: unknown) => Buffer.from(JSON.stringify(v));
const fakeCloud = (data: string, extra: Partial<Record<string, unknown>> = {}) => ({ data, ...extra }) as unknown as Cloud;

test("a person's devices bring their lock to the station and read it there, bound or not", () => {
  const cloud = fakeCloud(mkdtempSync(join(tmpdir(), "person-carry-")));
  const carol = personal("carol");
  // Brought, though no workspace lock binds carol here.
  const [status, said] = lockPartRoute(cloud, "person", "POST", body({ chain: carol.chain }), viewer("carol"));
  assert.equal(status, 200);
  assert.deepEqual(said, { genesis: carol.genesis, length: 1 });
  // A device added on it, brought by another of hers.
  carol.added();
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: carol.chain }), viewer("carol"))[0], 200);
  // An older chain brought again is judged as the longer one kept: what is read is the longer.
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: carol.chain.slice(0, 1) }), viewer("carol"))[0], 200);
  const [, read] = lockPartRoute(cloud, "person", "GET", Buffer.alloc(0), viewer("carol")) as [number, any];
  assert.deepEqual(read.chains.map((c: any) => [c.genesis, c.entries.length]), [[carol.genesis, 2]]);
  // Someone else's lock, brought by carol: refused; and bob reads none of carol's.
  const bob = personal("bob");
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: bob.chain }), viewer("carol"))[0], 409);
  assert.deepEqual((lockPartRoute(cloud, "person", "GET", Buffer.alloc(0), viewer("bob"))[1] as any).chains, []);
  // A chain at odds with the one kept (a fork from its first entry): refused, the kept one stays.
  const fork = [carol.chain[0]!, signed({ v: 1, ws: "person:carol", seq: 1, prev: carol.genesis, at: 1000, kind: "device", body: { key: ed().id, id: ed().hex, label: "x" } }, carol.first.key)];
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: fork }), viewer("carol"))[0], 409);
  // One not signed by a device on it: refused.
  const forged = [...carol.chain, signed({ v: 1, ws: "person:carol", seq: 2, prev: entryHash(carol.chain[1]!), at: 1000, kind: "device", body: { key: ed().id, id: ed().hex, label: "y" } }, ed())];
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: forged }), viewer("carol"))[0], 409);
  assert.equal((lockPartRoute(cloud, "person", "GET", Buffer.alloc(0), viewer("carol"))[1] as any).chains[0].entries.length, 2);
});

test("the chains kept are read back after a restart, the workspaces they were heard in with them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "person-chains-"));
  const path = join(dir, "person-chains.json");
  const carol = personal("carol");
  const kept = new PersonChains(path);
  kept.keep(carol.genesis, carol.chain, "w1");
  kept.keep(carol.genesis, carol.chain, "w2");
  await kept.written();
  const again = new PersonChains(path);
  assert.deepEqual(again.heardIn("w2").map(([g]) => g), [carol.genesis]);
  assert.deepEqual(again.of("carol").map(([g, c]) => [g, c.length]), [[carol.genesis, 1]]);
  // A file from before the workspaces were kept: the chains alone.
  writeFileSync(path, JSON.stringify({ [carol.genesis]: carol.chain }));
  const before = new PersonChains(path);
  assert.equal(before.kept(carol.genesis)?.length, 1);
  assert.deepEqual(before.heardIn("w1"), []);
  // A person's chains begun anew past the few kept: the new one is not kept, none kept let go for it.
  const many = new PersonChains(null);
  const locks = Array.from({ length: CHAINS_A_PERSON + 1 }, () => personal("dan"));
  for (const l of locks) many.keep(l.genesis, l.chain, "w1");
  assert.deepEqual(many.of("dan").map(([g]) => g), locks.slice(0, CHAINS_A_PERSON).map((l) => l.genesis));
  assert.ok(JSON.parse(readFileSync(path, "utf8")));
});

// Anyone with a member credential can sign a genesis of a person's lock, of any length (a device entry signed by its
// own key after it), and bring as many: none of a chain's length, age or workspaces tells theirs from the person's. So a
// station never lets a chain it keeps go for a new one: past CHAINS_A_PERSON the new one is refused, `person_full`, the
// device told the step (`stillfail lock reset --person`), which grants the person room for one more at the machine.
test("planted locks of a person never push the one kept out: past the cap a new one is refused, `person_full`, even a longer one; `lock reset --person` grants room for one more, nothing let go", async () => {
  const data = mkdtempSync(join(tmpdir(), "person-cap-"));
  const cloud = fakeCloud(data);
  const held = personal("carol");
  held.added();
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: held.chain }), viewer("carol"))[0], 200);
  // Planted: geneses with a second entry each, every one signed by its own key, up to the cap.
  for (let i = 1; i < CHAINS_A_PERSON; i++) {
    const planted = personal("carol");
    planted.added();
    assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: planted.chain }), viewer("carol"))[0], 200);
  }
  const past = personal("carol");
  past.added();
  past.added();
  const [status, said] = lockPartRoute(cloud, "person", "POST", body({ chain: past.chain }), viewer("carol")) as [number, any];
  assert.equal(status, 409);
  assert.equal(said.code, "person_full");
  assert.deepEqual(Object.keys(said).slice(0, 3), ["error", "errorCode", "code"]);
  assert.deepEqual(said.errorCode, { key: "station.refused.lock.personFull" });
  const kept = (lockPartRoute(cloud, "person", "GET", Buffer.alloc(0), viewer("carol"))[1] as any).chains.map((c: any) => c.genesis);
  assert.ok(kept.includes(held.genesis), "the lock kept stays");
  assert.ok(!kept.includes(past.genesis));
  assert.equal(kept.length, CHAINS_A_PERSON);
  // Another's lock is no part of it.
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: personal("bob").chain }), viewer("bob"))[0], 200);
  // The step the refusal names: at the machine, room for one more of carol's, granted by the station's own process (as
  // its watch of the mesh directory tells it was asked); nothing let go.
  const chains = personChainsOf(cloud);
  await chains.written();
  assert.match(lockCommand(data, "reset", undefined, "carol"), /carol/);
  const request = readFileSync(join(data, "mesh", "person-reset.json"), "utf8");
  assert.equal(await chains.applyResets(), 1);
  assert.equal(chains.roomOf("carol"), 1);
  // The same request again (a run cut short after the room was written, left taking): never granted twice.
  writeFileSync(join(data, "mesh", "person-reset.json.taking"), request);
  writeFileSync(join(data, "mesh", "person-reset.json"), request);
  assert.equal(await chains.applyResets(), 0);
  assert.equal(chains.roomOf("carol"), 1);
  assert.ok(!readdirSync(join(data, "mesh")).some((f) => f.startsWith("person-reset.json")), "the request let go of once granted");
  assert.equal(chains.of("carol").length, CHAINS_A_PERSON, "nothing let go");
  // Then a lock of carol's is taken, using the room; the next one past it refused again.
  assert.equal(lockPartRoute(cloud, "person", "POST", body({ chain: past.chain }), viewer("carol"))[0], 200);
  assert.equal(chains.roomOf("carol"), 0);
  assert.ok(chains.kept(held.genesis) !== null, "the lock kept stays");
  assert.equal((lockPartRoute(cloud, "person", "POST", body({ chain: personal("carol").chain }), viewer("carol")) as [number, any])[1].code, "person_full");
  // The room is kept with the chains: read back as the station starts again.
  assert.match(lockCommand(data, "reset", undefined, "carol"), /carol/);
  await chains.applyResets();
  await chains.written();
  assert.equal(new PersonChains(join(data, "mesh", "person-chains.json")).roomOf("carol"), 1);
  // None of a person's kept: said so, nothing asked.
  assert.match(lockCommand(data, "reset", undefined, "dave"), /dave/);
  assert.ok(!readdirSync(join(data, "mesh")).includes("person-reset.json"));
  // Asked while the station was not running: granted as it next starts (the station's, never a command's).
  const offline = mkdtempSync(join(tmpdir(), "person-cap-off-"));
  const before = new PersonChains(join(offline, "mesh", "person-chains.json"));
  before.keep(held.genesis, held.chain, "w1");
  await before.written();
  assert.match(lockCommand(offline, "reset", undefined, "carol"), /carol/);
  const read = new PersonChains(join(offline, "mesh", "person-chains.json"));
  assert.equal(read.roomOf("carol"), 0, "a command's PersonChains grants nothing");
  assert.equal(await read.applyResets(), 1);
  assert.equal(read.roomOf("carol"), 1);
});

test("stations bring each other level in the person locks heard in their workspace", async () => {
  const a = new PersonChains(null), b = new PersonChains(null);
  const carol = personal("carol"), dan = personal("dan"), erin = personal("erin");
  a.keep(carol.genesis, [...carol.chain], "w1");
  dan.added();
  b.keep(dan.genesis, dan.chain.slice(0, 1), "w1");
  a.keep(dan.genesis, [...dan.chain], "w1");
  // Heard in another workspace only: not b's to have.
  a.keep(erin.genesis, erin.chain, "w2");
  const calls: string[] = [];
  const toB = async (_peer: string, ws: string | null, request: any) => {
    calls.push(request.method);
    return answerPerson(b, request, ws!) as any;
  };
  await personSyncWith(a, toB, "b", "w1");
  assert.equal(b.kept(carol.genesis)?.length, 1);
  assert.equal(b.kept(dan.genesis)?.length, 2);
  assert.equal(b.kept(erin.genesis), null);
  // b has more now (another device on carol's): a takes it from b.
  carol.added();
  b.keep(carol.genesis, [...carol.chain], "w1");
  await personSyncWith(a, toB, "b", "w1");
  assert.equal(a.kept(carol.genesis)?.length, 2);
  assert.ok(calls.includes("lock.person.get"));
  // What b says that does not hold is not taken.
  const lying = async () => ({ heads: { [carol.genesis]: 9 }, chain: [...carol.chain, { forged: true }] }) as any;
  await assert.rejects(personSyncWith(a, lying, "b", "w1"));
  assert.equal(a.kept(carol.genesis)?.length, 2);
});

test("a chain kept grows: the other stations are brought level, one that could not be tried again", async () => {
  const listeners = new Set<() => void>();
  const cloud = {
    state: { station: "a" },
    peersCurrent: true,
    memberships: () => [{ workspace: "w1", home: true, peers: [{ id: "a" }, { id: "b" }] }],
    fullMemberships: () => [{ workspace: "w1", home: true, peers: [{ id: "a" }, { id: "b" }] }],
    listen: (f: () => void) => (listeners.add(f), () => listeners.delete(f)),
    home: () => "w1", chain: () => null,
  } as unknown as Cloud;
  const a = new PersonChains(null), b = new PersonChains(null);
  let down = true;
  const call = async (_peer: string, ws: string | null, request: any) => {
    if (down) throw new Error("the line is down");
    return answerPerson(b, request, ws!) as any;
  };
  const timers: (() => void)[] = [];
  const stop = followPersons(cloud, a, call, (_ms, f) => (timers.push(f), () => {}));
  const carol = personal("carol");
  a.keep(carol.genesis, carol.chain, "w1");
  await new Promise((r) => setImmediate(r));
  assert.equal(b.kept(carol.genesis), null);
  assert.equal(timers.length > 0, true);
  down = false;
  timers.shift()!();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(b.kept(carol.genesis)?.length, 1);
  stop();
});

test("a lock's change is told on the event stream: the workspace's to its members, a person's to their devices", () => {
  const listeners = new Set<() => void>();
  let head = { seq: 3, head: "h3", genesis: "g" };
  const cloud = {
    memberships: () => [{ workspace: "w1", home: true, peers: [] }],
    fullMemberships: () => [{ workspace: "w1", home: true, peers: [] }],
    locked: () => ({ state: head }),
    chain: () => ({ state: head }),
    forceWord: () => "",
    listen: (f: () => void) => (listeners.add(f), () => listeners.delete(f)),
  } as unknown as Cloud;
  const chains = new PersonChains(null);
  const told: [string, unknown, string, unknown][] = [];
  const stop = tellLocks(cloud, chains, (event, data, of, to) => told.push([event, data, of, to]));
  // Nothing changed yet.
  for (const f of listeners) f();
  assert.deepEqual(told, []);
  head = { seq: 4, head: "h4", genesis: "g" };
  for (const f of listeners) f();
  assert.deepEqual(told, [["lock", { workspace: "w1", head: { seq: 4, hash: "h4", genesis: "g" } }, "lock\0w1", { workspace: "w1" }]]);
  const carol = personal("carol");
  chains.keep(carol.genesis, carol.chain, "w1");
  assert.deepEqual(told[1], ["person", { genesis: carol.genesis, length: 1, head: entryHash(carol.chain.at(-1)!) }, `person\0${carol.genesis}`, { subs: ["carol"] }]);
  stop();
});

test("the devices that came are listed for the workspace's owners and admins, a member's own for them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seen-devices-"));
  const seen = new SeenDevices(join(dir, "seen.json"));
  seen.saw(1000, { workspace: "w1", sub: "carol", email: "c@x" }, "d1", "b1", { kind: "app", label: "Carol's Mac" });
  seen.saw(1100, { workspace: "w1", sub: "bob", email: "b@x" }, "d2", null, null);
  seen.saw(1200, { workspace: "w2", sub: "carol", email: "c@x" }, "d3", "b3", { kind: "web" });
  // Seen again: its last use moves on, what it said before stays.
  seen.saw(1000 + 7200, { workspace: "w1", sub: "carol", email: "c@x" }, "d1", null, null);
  const all = seen.of("w1", 9000, "alice", true);
  assert.deepEqual(all.map((r) => [r.sub, r.device, r.base, r.kind, r.label, r.first_seen, r.last_seen]), [
    ["bob", "d2", null, null, null, 1100, 1100],
    ["carol", "d1", "b1", "app", "Carol's Mac", 1000, 8200],
  ]);
  assert.deepEqual(seen.of("w1", 9000, "carol", false).map((r) => r.device), ["d1"]);
  // Kept across a restart; past SEEN_SECS, no more.
  await seen.written();
  const again = new SeenDevices(join(dir, "seen.json"));
  assert.equal(again.of("w2", 9000, "carol", false).length, 1);
  assert.equal(again.of("w1", 1100 + SEEN_SECS + 1, "alice", true).map((r) => r.device).join(), "d1");
  // The route: an owner or admin sees everyone's, a member their own.
  const cloud = fakeCloud(mkdtempSync(join(tmpdir(), "seen-route-")));
  assert.equal(lockPartRoute(cloud, "devices", "GET", Buffer.alloc(0), viewer("carol"))[0], 200);
});

test("a device refused for the lock is told its person's own lock, for a new one to find who may let it in with no cloud", () => {
  const kept = [{ v: 1, ws: "w1", seq: 0, kind: "genesis" }, { v: 1, ws: "w1", seq: 1, kind: "device.remove" }];
  const cloud = fakeCloud(mkdtempSync(join(tmpdir(), "refusal-person-")), { locked: () => null, chain: () => null, home: () => null, lockAfter: () => [...kept] });
  const carol = personal("carol");
  lockPartRoute(cloud, "person", "POST", body({ chain: carol.chain }), viewer("carol"));
  const said = refusalOf(cloud, {}, "ee".repeat(32), new LockRefusal("this device is not on the lock its person bound in this workspace"), undefined, "carol");
  assert.deepEqual((said.person as any[]).map((c) => [c.genesis, c.entries.length]), [[carol.genesis, 1]]);
  // And the workspace lock's last entries, for one taken out of it to hear so.
  assert.deepEqual((said.entries as any[]).map((e) => e.seq), [0, 1]);
  // Whose credential did not check out, or another's: nothing of it.
  assert.equal(refusalOf(cloud, {}, "ee".repeat(32), new LockRefusal("x"), undefined, null).person, undefined);
  assert.equal(refusalOf(cloud, {}, "ee".repeat(32), new LockRefusal("x"), undefined, null).entries, undefined);
  assert.equal(refusalOf(cloud, {}, "ee".repeat(32), new LockRefusal("x"), undefined, "bob").person, undefined);
});

// A peer refusing one log as it keeps as many of that person's as it keeps refuses that log alone: the others after it,
// and what follows them, are still brought level.
test("a peer keeping as many of a person's locks as it keeps: that log alone not brought, the others still are", async () => {
  const a = new PersonChains(null), b = new PersonChains(null);
  for (let i = 0; i < CHAINS_A_PERSON; i++) {
    const l = personal("carol");
    b.keep(l.genesis, l.chain, "w1");
  }
  assert.equal(b.of("carol").length, CHAINS_A_PERSON);
  const carol = personal("carol"), dan = personal("dan");
  a.keep(carol.genesis, carol.chain, "w1");
  a.keep(dan.genesis, dan.chain, "w1");
  const toB = async (_peer: string, ws: string | null, request: any) => answerPerson(b, request, ws!) as any;
  await personSyncWith(a, toB, "b", "w1");
  assert.equal(b.kept(carol.genesis), null, "carol's past the cap not taken");
  // The log a workspace's lock binds its person by, moved or not: taken past the cap all the same.
  b.boundIn = (ws, genesis, sub) => ws === "w1" && sub === "carol" && genesis === carol.genesis;
  b.keep(carol.genesis, carol.chain, "w1");
  assert.equal(b.kept(carol.genesis)?.length, 1, "the bound log taken");
  b.boundIn = () => false;
  assert.equal(b.kept(dan.genesis)?.length, 1, "dan's brought all the same");
  // Room granted on b: the next sync takes it, using the room as a device's would; none left, a third is refused again.
  const dir = mkdtempSync(join(tmpdir(), "person-room-"));
  const c = new PersonChains(join(dir, "mesh", "person-chains.json"));
  for (let i = 0; i < CHAINS_A_PERSON; i++) {
    const l = personal("carol");
    c.keep(l.genesis, l.chain, "w1");
  }
  await c.written();
  assert.match(lockCommand(dir, "reset", undefined, "carol"), /carol/);
  await c.applyResets();
  const toC = async (_peer: string, ws: string | null, request: any) => answerPerson(c, request, ws!) as any;
  await personSyncWith(a, toC, "c", "w1");
  assert.equal(c.kept(carol.genesis)?.length, 1, "taken with the room");
  assert.equal(c.roomOf("carol"), 0, "the room used by the peer's");
  const another = personal("carol");
  a.keep(another.genesis, another.chain, "w1");
  await personSyncWith(a, toC, "c", "w1");
  assert.equal(c.kept(another.genesis), null, "no room left: refused, quietly");
});

// What a device reads of the locks as it connects goes compressed to a client that asks so (mesh/serve.ts `sentOf`):
// GET /lock/devices of a team's station was a fifth of all a desktop app read, sent as it was. A client from before,
// asking nothing, is answered as before.
test("the locks' answers go compressed to a client that asks so, as they were to one that does not", async () => {
  const cloud = fakeCloud(mkdtempSync(join(tmpdir(), "lock-sent-")));
  for (let i = 0; i < 300; i++) seenDevicesOf(cloud).saw(Math.floor(Date.now() / 1000), { workspace: "w1", sub: `s${i % 30}`, email: `${i % 30}@x`, role: "member" }, `e${i}`, `b${i}`, { kind: "app", label: `Mac ${i}` });
  const members = { cloud, up: () => true } as unknown as Members;
  const head = (headers: Record<string, string>) => ({ method: "GET", path: "/admin/api/lock/devices", headers });
  const zstd = await sentOf(members, "GET", "/admin/api/lock/devices", head({ "accept-encoding": "zstd" }), Buffer.alloc(0), viewer("alice", "owner"));
  assert.equal(zstd.plain, undefined);
  assert.equal(zstd.sent.headers["content-encoding"], "zstd");
  const whole = zstdDecompressSync(zstd.sent.body as Buffer);
  assert.ok((zstd.sent.body as Buffer).length * 4 < whole.length, `compressed: ${(zstd.sent.body as Buffer).length} of ${whole.length} bytes`);
  assert.equal(JSON.parse(whole.toString()).devices.length, 300);
  const before = await sentOf(members, "GET", "/admin/api/lock/devices", head({}), Buffer.alloc(0), viewer("alice", "owner"));
  assert.equal(before.sent.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse((before.sent.body as Buffer).toString()), JSON.parse(whole.toString()));
});

// A person's chains change seldom, and every device of theirs reads them at every reconnect: one that says what it
// holds (`if-none-match`) is told only that it is unchanged (mesh/serve.ts `tagged`).
test("GET /lock/person unchanged since the device last read it is said so, with no body; changed, read whole", async () => {
  const cloud = fakeCloud(mkdtempSync(join(tmpdir(), "lock-person-tag-")));
  const carol = personal("carol");
  const members = { cloud, up: () => true } as unknown as Members;
  const get = (headers: Record<string, string>) => sentOf(members, "GET", "/admin/api/lock/person", { method: "GET", path: "/admin/api/lock/person", headers }, Buffer.alloc(0), viewer("carol"));
  assert.equal((await sentOf(members, "POST", "/admin/api/lock/person", { method: "POST", path: "/admin/api/lock/person", headers: {} }, body({ chain: carol.chain }), viewer("carol"))).sent.status, 200);
  const first = await get({});
  assert.equal(first.sent.status, 200);
  const tag = first.sent.headers.etag!;
  assert.match(tag, /^"[0-9a-f]{32}"$/);
  const same = await get({ "if-none-match": tag });
  assert.equal(same.sent.status, 304);
  assert.equal((same.sent.body as Buffer).length, 0);
  assert.equal(same.sent.headers.etag, tag);
  // A device of before, saying nothing: answered whole, as before.
  assert.deepEqual(JSON.parse(((await get({})).sent.body as Buffer).toString()), JSON.parse((first.sent.body as Buffer).toString()));
  // Changed (a device added): answered whole, tagged anew.
  carol.added();
  assert.equal((await sentOf(members, "POST", "/admin/api/lock/person", { method: "POST", path: "/admin/api/lock/person", headers: {} }, body({ chain: carol.chain }), viewer("carol"))).sent.status, 200);
  const changed = await get({ "if-none-match": tag });
  assert.equal(changed.sent.status, 200);
  assert.notEqual(changed.sent.headers.etag, tag);
  assert.equal(JSON.parse((changed.sent.body as Buffer).toString()).chains[0].entries.length, 2);
});

test("PersonChains.take skips needs/boundIn below CHAINS_A_PERSON and still enforces cap + bound exemption at the cap", () => {
  const c = new PersonChains(null);
  let needsCalls = 0;
  let boundCalls = 0;
  let boundGenesis = "";
  c.needs = () => {
    needsCalls++;
    return new Set();
  };
  c.boundIn = (ws, genesis, sub) => {
    boundCalls++;
    return ws === "w1" && sub === "carol" && genesis === boundGenesis;
  };
  for (let i = 0; i < CHAINS_A_PERSON; i++) {
    const l = personal("carol");
    c.take(l.genesis, "carol", l.chain, "w1");
  }
  assert.equal(needsCalls, 0, "below CHAINS_A_PERSON: needs() never invoked");
  assert.equal(boundCalls, 0, "below CHAINS_A_PERSON: boundIn() never invoked");
  // At CHAINS_A_PERSON: an unbound chain is refused with PersonFull, after checking needs/boundIn (and counting kept chains).
  const unbound = personal("carol");
  assert.throws(() => c.take(unbound.genesis, "carol", unbound.chain, "w1"), PersonFull);
  assert.equal(needsCalls, 1 + CHAINS_A_PERSON, "at cap: needs() called once for candidate plus once per kept chain");
  assert.equal(boundCalls, 1 + 2 * CHAINS_A_PERSON, "at cap: boundIn() called once for candidate plus (null, w1) per kept chain");
  // A bound chain is still admitted past the cap, short-circuiting #countable after boundIn() matches.
  const bound = personal("carol");
  boundGenesis = bound.genesis;
  c.take(bound.genesis, "carol", bound.chain, "w1");
  assert.equal(needsCalls, 2 + CHAINS_A_PERSON, "bound chain checks needs() once before boundIn() short-circuits");
  assert.equal(boundCalls, 2 + 2 * CHAINS_A_PERSON, "bound chain checks boundIn() once and skips #countable");
  assert.equal(c.kept(bound.genesis)?.length, 1, "bound chain admitted past cap");
});
