// A workspace's lock that did not move is the control plane's to keep level (Cloud `cloudLevel`): its stations ask each
// other nothing of the chain, of a person's log or of a body there (`followLock`, `followPersons`), and take nothing of
// them from one another (`answerLock`), so nothing reaches a station that the cloud's CAS did not order (a station put
// in past its plan's cap, a fork). What the plane brings instead: the chain on the presence socket (lock.test.ts,
// control-plane.test.ts), and each log the chain binds a member by, though this station keeps none of it yet
// (cloud/person-sync.ts `personLockAsksNeeded`). A chain that moved is kept level between its stations as before.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { type Entry, endpointBytes, entryHash } from "../../shared/lock.ts";
import { applyPersonLockFrame, personLockAsksAll, personLockAsksForSub } from "../src/cloud/person-sync.ts";
import { CLOUD_LEVEL, Cloud, lockPath, personChainsOf, writeState } from "../src/cloud/state.ts";
import { answerLock, followLock, syncWith } from "../src/mesh/lock-sync.ts";
import { answerPeerRequest } from "../src/mesh/peer.ts";
import { bodiesSyncWith, followPersons, personSyncWith } from "../src/mesh/person-sync.ts";
import { inLock, lockRoute } from "../src/mesh/serve.ts";
import { wall } from "../src/ops/fibers.ts";
import { bases, key, signers } from "./lock-chains.ts";
import { AT, SUB, WS, after, bobLog, bobPhone, evilLog, linearChain } from "./lock-linear.ts";
import * as moved from "./lock-moved-world.ts";

const NOW = AT + 3600;
mock.method(wall, "now", () => NOW * 1000);
const S0 = key(60), S1 = key(61), RIG = key(62), CAPPED = key(63);
/// The chain of lock-linear.ts with a second station on it (alice's).
const twoStations = (bound = true, extra: ((last: Entry) => Entry)[] = []) => linearChain(bound, [after("station", { key: S1.hex, name: "s1" }, signers[0]!), ...extra]);

function stationOf(me: { hex: string }, chain: Entry[] | null, logs: Entry[][] = [], more: Record<string, unknown> = {}): Cloud {
  const data = mkdtempSync(join(tmpdir(), "lock-cloud-level-"));
  writeState(data, {
    origin: "https://app.still.fail", station: me.hex, workspace: WS, workspace_name: "Team", name: "s", relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: [S0, S1].map((s) => ({ id: s.hex, name: "s" })), revocations: [], ...more,
  } as never);
  const c = new Cloud(data, false);
  if (chain !== null) c.takeLock(chain);
  for (const log of logs) personChainsOf(c).take(entryHash(log[0]!), SUB.bob, log, WS, true);
  return c;
}
const turns = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};
const noTimer = () => () => {};
const hashes = (es: readonly Entry[]) => es.map(entryHash);
const onDisk = (c: Cloud) => readFileSync(lockPath(c.data), "utf8");
/// Every request a station sends its peers, answered by `to` as a station answers one of its lock's.
const wire = (to: Cloud, from: { hex: string }) => {
  const asked: string[] = [];
  const call = async (_peer: string, ws: string | null, request: any) => {
    asked.push(request.method);
    return answerLock(to, request, ws, from.hex) as any;
  };
  return { asked, call };
};

test("a chain that did not move: its two stations ask each other no lock.*, lock.person.* or lock.bodies.*, whatever either keeps more of", async () => {
  const more = after("member", { sub: "dan", email: "dan@x", role: "member" }, signers[0]!);
  const a = stationOf(S0, twoStations(true, [more]), [bobLog(["phone"])], { rigs: [{ id: RIG.hex, name: "rig", owner: SUB.alice }] });
  const b = stationOf(S1, twoStations());
  assert.equal(a.cloudLevel(null), true);
  assert.equal(a.cloudLevel(null, false), true);
  assert.equal(b.cloudLevel(null), true);
  const ab = wire(b, S0), ba = wire(a, S1);
  const stops = [followLock(a, ab.call, noTimer), followPersons(a, personChainsOf(a), ab.call, noTimer), followLock(b, ba.call, noTimer), followPersons(b, personChainsOf(b), ba.call, noTimer)];
  await turns();
  // (what either keeps changes: still nothing asked)
  a.takeLock([after("member", { sub: "eve", email: "eve@x", role: "member" }, signers[0]!)(a.lockAfter(-1).at(-1)!)]);
  personChainsOf(a).take(entryHash(bobLog()[0]!), SUB.bob, bobLog(["phone", "web"]), WS, true);
  await turns();
  for (const stop of stops) stop();
  assert.deepEqual([...ab.asked, ...ba.asked], [], "not one request between them, nor to the rig");
  assert.equal(b.chain()?.state?.seq, twoStations().length - 1, "b as the control plane left it");
  assert.equal(personChainsOf(b).every().length, 0);
});

test("a chain turned off that did not move: its `disable` is not offered between stations either, nor its people's logs, which the control plane keeps level as in any workspace without safe mode", async () => {
  const chain = twoStations(false);
  const a = stationOf(S0, [...chain, after("disable", {}, signers[0]!)(chain.at(-1)!)]);
  const b = stationOf(S1, chain);
  assert.equal(a.chain(), null, "off at a");
  assert.notEqual(a.lockOff(), null);
  assert.equal(a.cloudLevel(null), true, "the chain: the control plane's");
  assert.equal(a.cloudLevel(null, false), false, "the bodies: the stations'");
  assert.equal(a.personCloudLevel(null), true, "the persons' logs: the control plane's");
  const ab = wire(b, S0);
  const stop = followLock(a, ab.call, noTimer);
  await turns();
  stop();
  assert.deepEqual(ab.asked, []);
  assert.equal(b.chain()?.state?.disabled, false, "b hears it of the control plane alone");
  const persons: string[] = [];
  const stopPersons = followPersons(a, personChainsOf(a), async (_p, _ws, request: any) => (persons.push(request.method), request.method === "lock.person.kept" ? { logs: {} } : { hashes: [] }), noTimer);
  await turns();
  stopPersons();
  assert.deepEqual(persons, [], "nothing asked of the persons' logs");
  // On another control plane the persons' logs are the stations' to keep level, as before.
  const c = stationOf(S0, [...chain, after("disable", {}, signers[0]!)(chain.at(-1)!)], [], { provider: "comma" });
  assert.equal(c.personCloudLevel(null), false);
  const commaAsked: string[] = [];
  const stopComma = followPersons(c, personChainsOf(c), async (_p, _ws, request: any) => (commaAsked.push(request.method), request.method === "lock.person.kept" ? { logs: {} } : { hashes: [] }), noTimer);
  await turns();
  stopComma();
  assert.ok(commaAsked.includes("lock.person.kept"), `asked of the persons' logs: ${commaAsked.join(",")}`);
});

test("a station of a chain that did not move takes nothing of it from another: lock.put and lock.offer refused (a station past the cloud's cap, a fork), its chain, aside and file as they were; asked, it says nothing", async () => {
  const chain = twoStations();
  const target = stationOf(S0, chain, [bobLog(["phone"])]);
  const before = { disk: onDisk(target), kept: hashes(target.lockKept()), word: target.forceWord(null) };
  let told = 0;
  const unlisten = target.listen(() => void told++);
  // (what another station would pass on: a station the cloud's `stationCap` never ordered, validly signed by the owner;
  // and a fork of the head, as a station from before kept forks)
  const capped = after("station", { key: CAPPED.hex, name: "past the cap" }, signers[0]!)(chain.at(-1)!);
  const fork = after("member", { sub: "mallory", email: "m@x", role: "admin" }, signers[0]!)(chain.at(-2)!);
  const remote: any = { handle: async () => assert.fail("a lock request is never handed on"), handleOutside: async () => assert.fail("not an outsider"), hearsOutside: () => false };
  const ask = (request: unknown) => answerPeerRequest(target, remote, undefined, S1.hex, WS, request);
  for (const request of [
    { method: "lock.put", entries: [capped] },
    { method: "lock.offer", entries: [capped] },
    { method: "lock.offer", entries: [fork] },
    { method: "lock.put", entries: [...chain, capped] },
    { method: "lock.offer", entries: "not entries" },
  ]) await assert.rejects(ask(request), (e: Error) => e.message === CLOUD_LEVEL, JSON.stringify(request).slice(0, 60));
  assert.deepEqual(await ask({ method: "lock.head" }), { seq: -1, hash: null });
  assert.deepEqual(await ask({ method: "lock.kept" }), { seq: -1, hash: null, genesis: null, hashes: [] });
  assert.deepEqual(await ask({ method: "lock.get", hashes: hashes(chain) }), { entries: [] });
  assert.deepEqual(await ask({ method: "lock.get", after: -1 }), { entries: [] });
  unlisten();
  assert.equal(told, 0, "nobody told of anything");
  assert.deepEqual({ disk: onDisk(target), kept: hashes(target.lockKept()), word: target.forceWord(null) }, before);
  assert.equal(target.chain()!.state!.stations.has(CAPPED.hex), false);
  assert.equal(target.lockKept().length, chain.length, "nothing set aside");
});

test("nor a person's log or a body: lock.person.put and lock.person.offer refused, the logs kept as they were, none said; a workspace with no lock still takes them", async () => {
  const target = stationOf(S0, twoStations(), [bobLog(["phone"])]);
  const chains = personChainsOf(target);
  const before = JSON.stringify(chains.every());
  const remote: any = { handle: async () => assert.fail("never handed on"), handleOutside: async () => assert.fail("not an outsider"), hearsOutside: () => false };
  const ask = (request: unknown) => answerPeerRequest(target, remote, undefined, S1.hex, WS, request);
  const longer = bobLog(["phone", "laptop.remove"]);
  const evil = evilLog();
  for (const request of [
    { method: "lock.person.put", chain: longer },
    { method: "lock.person.offer", genesis: entryHash(longer[0]!), entries: longer },
    { method: "lock.person.put", chain: evil },
    { method: "lock.person.offer", genesis: entryHash(evil[0]!), entries: evil },
    { method: "lock.bodies.offer", bodies: [{ ws: WS, kind: "open" }] },
  ]) await assert.rejects(ask(request), (e: Error) => e.message === CLOUD_LEVEL, request.method);
  assert.deepEqual(await ask({ method: "lock.person.kept" }), { logs: {} });
  assert.deepEqual(await ask({ method: "lock.person.heads" }), { heads: {} });
  assert.deepEqual(await ask({ method: "lock.person.get", genesis: entryHash(longer[0]!) }), { chain: null });
  assert.deepEqual(await ask({ method: "lock.person.get", genesis: entryHash(longer[0]!), hashes: hashes(longer) }), { entries: [] });
  assert.deepEqual(await ask({ method: "lock.bodies.kept" }), { hashes: [] });
  assert.deepEqual(await ask({ method: "lock.bodies.get", hashes: ["00".repeat(32)] }), { bodies: [] });
  assert.equal(JSON.stringify(chains.every()), before, "the logs kept as they were");
  // (bob's laptop, which the longer log takes off, is still let in: that log comes by the control plane or his device)
  const endpoint = key(901).hex;
  const laptop = { viewer: { sub: SUB.bob, email: "bob@x", name: "bob", role: "member", workspace: WS, device: endpoint, lockDevice: { base: bases[1]!.hex, proof: bases[1]!.sign(endpointBytes(WS, endpoint)) } }, exp: NOW + 86400, iat: NOW, sid: "s" };
  assert.doesNotThrow(() => inLock(target, laptop as never, "member", endpoint));
  // A workspace with no lock at all on still.fail's plane: the persons' logs are the control plane's too, refused unread.
  const open = stationOf(S0, null);
  assert.equal(open.cloudLevel(null), false);
  assert.equal(open.cloudLevel(null, false), false);
  assert.equal(open.personCloudLevel(null), true);
  assert.throws(() => answerLock(open, { method: "lock.person.offer", genesis: entryHash(longer[0]!), entries: longer }, WS, S1.hex), (e: Error) => e.message === CLOUD_LEVEL);
  assert.equal(personChainsOf(open).every().length, 0);
  // On another control plane, the stations' to keep level, as before.
  const comma = stationOf(S0, null, [], { provider: "comma" });
  assert.equal(comma.personCloudLevel(null), false);
  assert.equal((answerLock(comma, { method: "lock.person.offer", genesis: entryHash(longer[0]!), entries: longer }, WS, S1.hex) as { taken: number }).taken, longer.length);
});

test("a workspace that never turned safe mode on, on still.fail's plane: its stations pass each other no lock.person.* at all, and a fork offered by one is refused unread, the logs and their file as they were", async () => {
  // Two stations without any workspace lock, each keeping bob's log, one of them a fork the other does not keep.
  const mine = bobLog(["phone"]);
  const fork = bobLog(["phone", "laptop.remove"]);
  const a = stationOf(S0, null, [fork]);
  const b = stationOf(S1, null, [mine]);
  for (const c of [a, b]) {
    assert.equal(c.chain(), null);
    assert.equal(c.cloudLevel(null), false);
    assert.equal(c.personCloudLevel(null), true);
  }
  const ab = wire(b, S0), ba = wire(a, S1);
  const stops = [followPersons(a, personChainsOf(a), ab.call, noTimer), followPersons(b, personChainsOf(b), ba.call, noTimer)];
  await turns();
  personChainsOf(a).take(entryHash(fork[0]!), SUB.bob, bobLog(["phone", "laptop.remove", "web"]), WS, true);
  await turns();
  for (const stop of stops) stop();
  assert.deepEqual([...ab.asked, ...ba.asked], [], "not one lock.person.* between them");
  const chains = personChainsOf(b);
  await chains.written();
  const file = join(b.data, "mesh", "person-chains.json");
  const before = { kept: JSON.stringify(chains.every()), disk: readFileSync(file, "utf8") };
  const remote: any = { handle: async () => assert.fail("never handed on"), handleOutside: async () => assert.fail("not an outsider"), hearsOutside: () => false };
  const ask = (request: unknown) => answerPeerRequest(b, remote, undefined, S0.hex, WS, request);
  for (const request of [
    { method: "lock.person.put", chain: fork },
    { method: "lock.person.offer", genesis: entryHash(fork[0]!), entries: fork },
  ]) await assert.rejects(ask(request), (e: Error) => e.message === CLOUD_LEVEL, request.method);
  assert.deepEqual(await ask({ method: "lock.person.kept" }), { logs: {} }, "and says none of its own");
  await chains.written();
  assert.deepEqual({ kept: JSON.stringify(chains.every()), disk: readFileSync(file, "utf8") }, before, "kept and on disk as they were");
});

test("a chain that moved is kept level between its stations as before: the chain's entries, its people's logs and its bodies both ways", async () => {
  const w = moved.world();
  const said = moved.handover(w);
  const a = moved.station(w, 0), b = moved.station(w, 1, false);
  assert.equal(a.cloudLevel(null), false, "moved: the stations'");
  assert.equal(a.cloudLevel(null, false), false);
  assert.equal(b.cloudLevel(null), true, "b has yet to hear the `moved`: the control plane brings it");
  moved.bring(a, w.alice);
  moved.bring(a, w.bob);
  void said;
  // (b before it took the `moved` asks nothing; the control plane brings it, and then they level each other)
  const early = wire(a, w.stations[1]!);
  const stopEarly = followLock(b, early.call, noTimer);
  await turns();
  stopEarly();
  assert.deepEqual(early.asked, []);
  b.takeLock([w.moved]);
  assert.equal(b.cloudLevel(null), false);
  const ba = wire(a, w.stations[1]!);
  await syncWith(b, ba.call, w.stations[0]!.hex, null);
  await personSyncWith(personChainsOf(b), ba.call, w.stations[0]!.hex, w.ws);
  await bodiesSyncWith(b, ba.call, w.stations[0]!.hex, w.ws);
  assert.ok(ba.asked.includes("lock.kept") && ba.asked.includes("lock.person.kept") && ba.asked.includes("lock.person.get") && ba.asked.includes("lock.bodies.kept"), ba.asked.join(","));
  assert.deepEqual(personChainsOf(b).every().map(([g]) => g).sort(), [w.alice.genesis, w.bob.genesis].sort(), "the logs came from its peer");
  assert.equal(b.locked()?.waiting, undefined, "its state in force made of them");
  assert.equal(b.locked()?.state?.members.get("bob")?.role, "admin");
  // (and a's answers to a station of the moved chain are whole)
  const kept = answerLock(a, { method: "lock.kept" }, w.ws, w.stations[1]!.hex) as { seq: number; hashes: string[] };
  assert.equal(kept.seq, 1);
  assert.deepEqual(kept.hashes, hashes([w.first, w.moved]));
});

test("what the control plane brings instead: the log a pinned chain binds a member by, asked whole though none of it is kept, and no other log", async () => {
  const b = stationOf(S1, twoStations());
  const bobs = bobLog(["phone"]);
  const genesis = entryHash(bobs[0]!);
  assert.deepEqual([...b.needs(null)], [genesis]);
  assert.deepEqual(b.boundNeeded(), [{ sub: SUB.bob, genesis, workspace: WS }]);
  assert.equal(b.locked()!.state!.devices.has(bobPhone.hex), false, "bob let in by none of his until his log comes");
  // Asked as the presence socket opens and as the plane says bob's lock changed; never of someone the chain binds to none.
  const ask = { sub: SUB.bob, root: genesis, genesis, after: -1 };
  assert.deepEqual(personLockAsksAll(b), [ask]);
  assert.deepEqual(personLockAsksForSub(b, SUB.bob), [ask]);
  assert.deepEqual(personLockAsksForSub(b, SUB.carol), []);
  const sent: unknown[] = [];
  const send = (frame: unknown) => sent.push(frame);
  const written: string[] = [];
  const opts = { write: async (path: string, data: string) => void written.push(`${path}:${data.length}`) };
  // (a log of bob's name the chain does not bind him by, another person's under his genesis, a delta with no genesis: none taken)
  const evil = evilLog();
  assert.equal(await applyPersonLockFrame(b, { type: "person_lock", sub: SUB.bob, head: { genesis: entryHash(evil[0]!), seq: evil.length - 1 }, entries: evil }, send, opts), false);
  assert.equal(await applyPersonLockFrame(b, { type: "person_lock", sub: SUB.carol, head: { genesis, seq: bobs.length - 1 }, entries: bobs }, send, opts), false);
  assert.equal(await applyPersonLockFrame(b, { type: "person_lock", sub: SUB.bob, head: { genesis, seq: bobs.length - 1 }, entries: bobs.slice(1) }, send, opts), false);
  assert.equal(personChainsOf(b).every().length, 0);
  assert.deepEqual(written, []);
  // The plane's answer, whole: kept durably, heard in the workspace, and bob's devices are his log's at once.
  const word = b.forceWord(null);
  assert.equal(await applyPersonLockFrame(b, { type: "person_lock", sub: SUB.bob, head: { genesis, seq: bobs.length - 1 }, entries: bobs }, send, opts), true);
  assert.equal(written.length, 1, "on disk before it counts");
  assert.deepEqual(personChainsOf(b).kept(genesis), bobs);
  assert.deepEqual(personChainsOf(b).heardIn(WS).map(([g]) => g), [genesis]);
  assert.deepEqual(personChainsOf(b).heardIn("01HOTHEROTHEROTHEROTHEROTH"), [], "heard in the workspace whose chain binds it, and in no other");
  assert.notEqual(b.forceWord(null), word);
  assert.equal(b.locked()!.state!.devices.has(bobPhone.hex), true, "his phone, on his log alone");
  assert.deepEqual(b.boundNeeded().map((n) => n.genesis), [genesis]);
  // Kept now: asked on from its head as any kept log, and what the plane brings after extends it.
  assert.deepEqual(personLockAsksAll(b), [{ sub: SUB.bob, root: genesis, genesis, after: bobs.length - 1 }]);
  const longer = bobLog(["phone", "laptop.remove"]);
  assert.equal(await applyPersonLockFrame(b, { type: "person_lock", sub: SUB.bob, head: { genesis, seq: longer.length - 1 }, entries: longer.slice(bobs.length) }, send, opts), true);
  assert.equal(b.locked()!.state!.devices.has(bases[1]!.hex), false, "the laptop he took off is out, no station having told this one");
  // A chain that moved, or none: nothing is asked of the plane that is not kept.
  const w = moved.world();
  assert.deepEqual(moved.station(w, 0).boundNeeded(), []);
  assert.deepEqual(stationOf(S0, null).boundNeeded(), []);
});

test("an owner's device brings a station of a pinned chain that did not move a new `moved` directly: refused 403 handover_disabled, its chain, aside, file and cloudLevel as they were; a chain that moved takes its own `moved` again", () => {
  const chain = twoStations();
  const target = stationOf(S0, chain, [bobLog(["phone"])]);
  const endpoint = key(902).hex;
  const owner = { sub: SUB.alice, email: "alice@x", name: "alice", role: "owner", workspace: WS, device: endpoint, lockDevice: { base: bases[0]!.hex, proof: bases[0]!.sign(endpointBytes(WS, endpoint)) } };
  const post = (c: Cloud, entries: Entry[], v: unknown = owner, more: Record<string, unknown> = {}) => lockRoute(c, "POST", [], Buffer.from(JSON.stringify({ entries, ...more })), v as never);
  const before = { disk: onDisk(target), kept: hashes(target.lockKept()), word: target.forceWord(null) };
  let told = 0;
  const unlisten = target.listen(() => void told++);
  // (validly signed by the owner's own device: a modified app, or one of a release from before, going round the cloud)
  const movedNow = after("moved", { root: entryHash(bobLog()[0]!) }, signers[0]!)(chain.at(-1)!);
  for (const said of [[movedNow], [...chain, movedNow]]) {
    for (const more of [{}, { keep: true }]) {
      const out = post(target, said, owner, more);
      assert.equal(out[0], 403, JSON.stringify(out[1]));
      assert.equal((out[1] as { error: string; code: string }).code, "handover_disabled");
      assert.equal((out[1] as { error: string }).error, "handover_disabled");
    }
  }
  unlisten();
  assert.equal(told, 0, "nobody told");
  assert.deepEqual({ disk: onDisk(target), kept: hashes(target.lockKept()), word: target.forceWord(null) }, before);
  assert.equal(target.chain()!.state!.moved, undefined);
  assert.equal(target.cloudLevel(null), true, "still the control plane's to keep level");
  assert.equal(target.cloudLevel(null, false), true);
  // (an entry that is no `moved` is taken as before)
  const dan = after("member", { sub: "dan", email: "dan@x", role: "member" }, signers[0]!)(chain.at(-1)!);
  assert.equal(post(target, [dan])[0], 200);
  // A chain that moved before: its own `moved` given again is taken as kept.
  const w = moved.world();
  const was = moved.station(w, 0);
  const v = moved.viewerOf("alice", w.alice.app, "owner", w.ws);
  const again = post(was, [w.first, w.moved], v);
  assert.equal(again[0], 200, JSON.stringify(again[1]));
  assert.equal(was.chain()!.state!.moved, w.alice.genesis);
  // The tests' stations alone take one (scripts/e2e-local.sh's moved rounds).
  process.env.STILLFAIL_ALLOW_MOVED_FOR_TESTS = "1";
  try {
    const open = stationOf(S0, chain);
    assert.notEqual(post(open, [movedNow])[0], 403);
  } finally {
    delete process.env.STILLFAIL_ALLOW_MOVED_FOR_TESTS;
  }
});

test("a station with no chain pinned, or its lock turned off, is brought a genesis and its `moved` the control plane never said: refused 403 handover_disabled, nothing pinned or written; the `moved` the plane's state frame says is its head is pinned as before", () => {
  const w = moved.world();
  moved.handover(w);
  const fresh = () => {
    const data = mkdtempSync(join(tmpdir(), "lock-cloud-level-pin-"));
    writeState(data, {
      origin: "https://app.still.fail", station: w.stations[0]!.hex, workspace: w.ws, workspace_name: "Team", name: "s0", relay_url: "", relay_urls: [],
      grant_keys: { keys: [] }, peers: w.stations.map((s) => ({ id: s.hex })), revocations: [],
    });
    return new Cloud(data, false);
  };
  const logs = [w.alice, w.bob, w.carol].map((l) => l.entries);
  const bodies = [w.alice, w.bob, w.carol].flatMap((l) => [...l.bodies.values()]);
  const said = { entries: [w.first, w.moved], logs, bodies };
  const owner = moved.viewerOf("alice", w.alice.app, "owner", w.ws);
  const post = (c: Cloud) => lockRoute(c, "POST", [], Buffer.from(JSON.stringify(said)), owner as never);
  const refused = (c: Cloud, why: string) => {
    const out = post(c);
    assert.equal(out[0], 403, `${why}: ${JSON.stringify(out[1])}`);
    assert.equal((out[1] as { code: string }).code, "handover_disabled", why);
    assert.equal(c.chain(), null, `${why}: nothing pinned`);
    assert.equal(personChainsOf(c).every().length, 0, `${why}: no log kept`);
  };
  // The plane said nothing of a lock there, said no lock, or said another chain's head.
  const none = fresh();
  refused(none, "nothing said");
  assert.throws(() => onDisk(none), /ENOENT/, "no lock.json written");
  const other = fresh();
  other.planeLockHashes.set("", entryHash(w.first));
  refused(other, "another head said");
  // Its lock turned off (a chain that did not move): the same.
  const off = fresh();
  off.takeLock([w.first]);
  off.takeLock([moved.signed({ v: 1, ws: w.ws, seq: 1, prev: entryHash(w.first), at: 1001, kind: "disable", body: {} }, w.alice.app.signer)]);
  assert.equal(off.chain(), null, "off");
  refused(off, "turned off");
  // The plane's head is that very `moved` (a workspace that moved before): pinned as before.
  const known = fresh();
  known.planeLockHashes.set("", entryHash(w.moved));
  const out = post(known);
  assert.equal(out[0], 200, JSON.stringify(out[1]));
  assert.equal(known.chain()?.state?.moved, w.alice.genesis);
  // Another control plane's station is not held to it.
  const comma = fresh();
  comma.update((st) => void ((st as { provider?: string }).provider = "comma"));
  assert.equal(post(comma)[0], 200);
});
