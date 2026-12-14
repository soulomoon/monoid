// Station personal-lock sync over the control-plane presence socket (src/cloud/person-sync.ts & presence.ts):
// - stateless `{ type: "person_lock", sub }` wakeup -> `person_lock.get` (batched when >1 ask)
// - reconnect catch-up on `stillfail` presence open (none on `comma`) + first-import catch-up on an open socket
// - kept-roots-only admission boundary (never importing unseen geneses from untrusted cloud presence or workspace rosters)
// - no-vault/no-box fallback orders roots by (nonRemovalAt, genesisAt, genesis) descending so a late device.remove on a retired root cannot outrank a newer replacement root
// - single serialized commit queue (N+1 never overwrites N+2; unrelated-root contention drains without dropping; disk error triggers reconnect)
// - malicious cloud adversarial defenses (unpinned genesis refused, forged sig, rollback, a losing fork kept aside only, cross-person)
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Effect, Exit, Fiber, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { type Entry, bodyHash, entryHash, personChain, personFold, signedBytes, wsTag } from "../../shared/lock.ts";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import { PersonLockRetries, applyPersonLockFrame, applyPersonLockRetryFrame, personLockAsksAll } from "../src/cloud/person-sync.ts";
import { applyState, presence } from "../src/cloud/presence.ts";
import { Cloud, deviceKeysOf, personChainsOf, seenDevicesOf } from "../src/cloud/state.ts";
import { personalVaultLock } from "../src/cloud/vault-lock.ts";
import { tellLocks } from "../src/mesh/lock-events.ts";
import { writePrivateSoon } from "../src/ops/files.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type Key = ReturnType<typeof ed>;

const signed = (e: Omit<Entry, "sig">, key: Key): Entry =>
  ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

function personal(sub: string, at = 1700000000) {
  const first = { key: ed(), base: ed() };
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: Key, ts = at + chain.length * 10) => {
    const last = chain.at(-1);
    const entry = signed({ v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    chain.push(entry);
    return entry;
  };
  add("genesis", { sub, device: { key: first.key.id, id: first.base.hex, label: "first" } }, first.key, at);
  return { first, chain, genesis: entryHash(chain[0]!), add };
}

function flattenPersonGets(heard: any[]): { sub: string; root: string; genesis?: string; after: number }[] {
  const out: { sub: string; root: string; genesis?: string; after: number }[] = [];
  for (const f of heard) {
    if (f?.type !== "person_lock.get") continue;
    if (Array.isArray(f.asks)) {
      for (const a of f.asks) out.push({ sub: a.sub, root: a.root, ...(a.genesis !== undefined ? { genesis: a.genesis } : {}), after: a.after });
    } else {
      out.push({ sub: f.sub, root: f.root, ...(f.genesis !== undefined ? { genesis: f.genesis } : {}), after: f.after });
    }
  }
  return out;
}

function testClock() {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return { clock, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

async function makeStation(
  t: { after: (f: () => Promise<void>) => void },
  provider: "stillfail" | "comma" = "stillfail",
  after?: (ms: number, f: () => void) => () => void,
) {
  const fake = new FakeControlPlane({ provider });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "person-presence-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", provider);
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const every = (_ms: number, _f: () => void) => () => {};
  const time = testClock();
  let fiber: Fiber.Fiber<unknown, unknown> | null = null;
  const start = () => {
    fiber = Effect.runFork(presence({ cloud: { state, changes: Stream.never }, key, up, spec, every, ...(after ? { after } : {}) }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  };
  let asked = 0;
  const barrier = async (n = 1) => {
    await fake.when(() => fake.sockets.length >= n);
    const id = `barrier-${++asked}`;
    fake.sockets[n - 1]!.send(JSON.stringify({ type: "tool", id, request: {} }));
    await fake.when(() => fake.heard.some((f) => f?.type === "tool_result" && f.id === id));
  };
  t.after(async () => {
    if (fiber !== null) await Effect.runPromise(Fiber.interrupt(fiber));
    await personChainsOf(state).durableWritten();
    await personChainsOf(state).written();
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });
  const personGetFrames = () => fake.heard.filter((f) => f?.type === "person_lock.get");
  const personGets = () => flattenPersonGets(fake.heard);
  return { fake, state, data, start, barrier, personGets, personGetFrames };
}

test("presence open batches kept personal locks on stillfail; later-dated archived revocation removes old device without reselecting retired root", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const events: { event: string; data: any }[] = [];
  const stopTell = tellLocks(s.state, chains, (event, data) => events.push({ event, data }));
  t.after(async () => stopTell());

  // Alice has two kept roots: G0 (retired, genesis at=1700000000) and G1 (active replacement, genesis at=1700001000).
  const g0 = personal("alice", 1700000000);
  const dev0b = { key: ed(), base: ed() };
  g0.add("device", { key: dev0b.key.id, id: dev0b.base.hex, label: "old-laptop" }, g0.first.key, 1700000050);
  const g1 = personal("alice", 1700001000);
  const dev1b = { key: ed(), base: ed() };
  g1.add("device", { key: dev1b.key.id, id: dev1b.base.hex, label: "new-laptop" }, g1.first.key, 1700001050);

  chains.take(g0.genesis, "alice", g0.chain, ws);
  chains.take(g1.genesis, "alice", g1.chain, ws);
  await chains.written();
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g1.genesis, "G1 initially selected");

  // On open, station sends ONE batched person_lock.get frame covering both kept roots.
  s.start();
  await s.barrier(1);
  assert.equal(s.personGetFrames().length, 1, "multi-root reconnect catch-up batched into 1 frame");
  const openGets = s.personGets();
  assert.deepEqual(
    openGets.sort((a, b) => a.root.localeCompare(b.root)),
    [
      { sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 1 },
      { sub: "alice", root: g1.genesis, genesis: g1.genesis, after: 1 },
    ].sort((a, b) => a.root.localeCompare(b.root)),
  );

  // Alice revokes old-laptop on retired root G0 with a LATER timestamp (1700005000 > G1's 1700001050!).
  const rev0 = g0.add("device.remove", { key: dev0b.key.id }, g0.first.key, 1700005000);
  const rev1 = g1.add("device.remove", { key: dev1b.key.id }, g1.first.key, 1700002000);

  // Cloud sends a stateless wakeup `{ type: "person_lock", sub: "alice" }`.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.barrier(1);
  assert.equal(s.personGets().length, 4, "wakeup asks for both kept roots");

  // Cloud replies with delta `[rev0]` for G0 and full chain for G1.
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev0), genesis: g0.genesis },
    entries: [rev0],
  }));
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev1), genesis: g1.genesis },
    entries: g1.chain,
  }));
  await s.barrier(1);
  await chains.durableWritten();

  assert.equal(chains.kept(g0.genesis)?.length, 3, "retired root G0 advanced by later-dated revocation delta");
  assert.equal(chains.kept(g1.genesis)?.length, 3, "active root G1 advanced by full reply");
  assert.deepEqual(personFold(chains.kept(g0.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.deepEqual(personFold(chains.kept(g1.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g1.genesis, "later-dated archived revocation on G0 MUST NOT reselect G0 over G1");
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g0.genesis && e.data.length === 3 && e.data.head === entryHash(rev0)), "SSE person event emitted for G0, with its head");
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g1.genesis && e.data.length === 3 && e.data.head === entryHash(rev1)), "SSE person event emitted for G1, with its head");

  // Reload from disk verifies persistence AND preserved G1 selection after restart.
  const reloaded = new Cloud(s.data);
  try {
    seenDevicesOf(reloaded).remember(ws, "alice", "alice@example.test", "owner");
    assert.equal(personChainsOf(reloaded).kept(g0.genesis)?.length, 3);
    assert.equal(personChainsOf(reloaded).kept(g1.genesis)?.length, 3);
    assert.equal(reloaded.vaultLock(ws)?.persons.get("alice"), g1.genesis, "G1 stays selected after restart");
  } finally {
    reloaded.close();
  }
});

test("Comma provider ignores open catch-up AND inbound person_lock wakeups and replies", async (t) => {
  const s = await makeStation(t, "comma");
  const ws = s.state.home()!;
  const g0 = personal("alice");
  const dev2 = { key: ed(), base: ed() };
  const chains = personChainsOf(s.state);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();
  const e1 = g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "should-ignore" }, g0.first.key);

  s.start();
  await s.barrier(1);
  // Send BOTH an inbound wakeup AND a valid delta reply over Comma socket.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis },
    entries: [e1],
  }));
  await s.barrier(1);
  await chains.durableWritten();

  assert.deepEqual(s.personGets(), [], "Comma sends zero person_lock.get asks on open or wakeup");
  assert.equal(chains.kept(g0.genesis)?.length, 1, "Comma applies zero inbound person_lock replies");
});

test("vault-lock root ranking: actively updated older root beats abandoned newer root; equal timestamps stay stable across archived removal and reload", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");
  const chains = personChainsOf(s.state);

  // 1. Pre-Wave-1 fork: older root G0 (at=100) actively adds a device at t=500; newer root G1 (at=200) is abandoned.
  const g0 = personal("alice", 1700000100);
  const g0d2 = { key: ed(), base: ed() };
  g0.add("device", { key: g0d2.key.id, id: g0d2.base.hex, label: "active-old" }, g0.first.key, 1700000500);
  const g1 = personal("alice", 1700000200);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  chains.take(g1.genesis, "alice", g1.chain, ws);
  await chains.written();
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g0.genesis, "actively updated older root wins by nonRemovalAt");

  // 2. Equal-timestamp roots: deterministic genesis tie-break survives archived removal + reinsertion + reload.
  const s2 = await makeStation(t, "stillfail");
  const ws2 = s2.state.home()!;
  seenDevicesOf(s2.state).remember(ws2, "bob", "bob@example.test", "owner");
  const chains2 = personChainsOf(s2.state);
  const rA = personal("bob", 1700001000);
  const rB = personal("bob", 1700001000);
  const rADev2 = { key: ed(), base: ed() };
  const rBDev2 = { key: ed(), base: ed() };
  rA.add("device", { key: rADev2.key.id, id: rADev2.base.hex, label: "a2" }, rA.first.key, 1700001000);
  rB.add("device", { key: rBDev2.key.id, id: rBDev2.base.hex, label: "b2" }, rB.first.key, 1700001000);
  chains2.take(rA.genesis, "bob", rA.chain, ws2);
  chains2.take(rB.genesis, "bob", rB.chain, ws2);
  await chains2.written();
  const winner = rA.genesis > rB.genesis ? rA : rB;
  const loser = rA.genesis > rB.genesis ? rB : rA;
  const loserDev2 = rA.genesis > rB.genesis ? rBDev2 : rADev2;
  assert.equal(s2.state.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "deterministic genesis tie-break picks higher hash");

  // Archived removal on the loser root reinserts it at the end of the map with a later timestamp — winner MUST NOT flip.
  const rev = loser.add("device.remove", { key: loserDev2.key.id }, loser.first.key, 1700009000);
  await applyPersonLockFrame(s2.state, {
    type: "person_lock", sub: "bob", head: { seq: 2, hash: entryHash(rev), genesis: loser.genesis }, entries: [rev],
  }, () => {});
  assert.equal(s2.state.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "winner survives archived removal reinsertion");
  const rel = new Cloud(s2.data);
  try {
    seenDevicesOf(rel).remember(ws2, "bob", "bob@example.test", "owner");
    assert.equal(rel.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "winner survives reload");
  } finally {
    rel.close();
  }
});

test("leaving workspace A while staying in unlocked workspace B still refreshes alice's root on reconnect and delivers missed revocation", async (t) => {
  const s = await makeStation(t, "stillfail");
  const wsB = s.state.home()!;
  const wsA = "ws-departed-a";
  seenDevicesOf(s.state).remember(wsB, "alice", "alice@example.test", "owner");
  const chains = personChainsOf(s.state);
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "phone" }, g0.first.key);
  // Root was originally heard ONLY in wsA, which this station has now left (only wsB remains in memberships).
  chains.take(g0.genesis, "alice", g0.chain, wsA);
  await chains.written();
  assert.equal(s.state.vaultLock(wsB)?.persons.get("alice"), g0.genesis, "unscoped root is active for alice's vault in unlocked wsB");

  const rev = g0.add("device.remove", { key: dev2.key.id }, g0.first.key);
  s.start();
  await s.barrier(1);
  assert.deepEqual(
    s.personGets(),
    [{ sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 1 }],
    "reconnect MUST refresh alice's root even though it was heard only in departed wsA",
  );
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev), genesis: g0.genesis },
    entries: [rev],
  }));
  await s.barrier(1);
  await chains.durableWritten();
  assert.deepEqual(personFold(chains.kept(g0.genesis)!, "alice").devices.map((d) => d.label), ["first"], "missed revocation applied in wsB");
});

test("moved workspace roster naming another member's unseen root NEVER imports it via cloud presence (workspace B TOFU & vault stay intact across restart)", async (t) => {
  const s = await makeStation(t, "stillfail");
  const wsB = s.state.home()!; // Unlocked workspace B where bob holds TOFU preregistrations
  const wsA = "ws-moved-a";    // Joined moved workspace A where alice signs a member statement naming bob's root
  s.state.update((st) => {
    st.joined = [...(st.joined ?? []), {
      workspace: wsA, workspace_name: "WS-A", name: "st",
      peers: [], revocations: [], locked: true,
    }];
  });
  const alice = personal("alice", 1700000000);
  const bob = personal("bob", 1700000010);
  const owner = { key: ed(), base: ed() };
  const chains = personChainsOf(s.state);

  // Alice's moved workspace A names bob -> bob.genesis in a statement signed solely by alice.
  const ws0 = signed({
    v: 1, ws: wsA, seq: 0, prev: null, at: 1700000000, kind: "genesis",
    body: {
      owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "alice", email: "alice@example.test", role: "owner" }],
      devices: [{ id: owner.base.hex, sub: "alice", kind: "app", label: "owner", sign_key: owner.key.id }],
      passkeys: [],
      stations: [{ key: s.state.state!.station, name: "st" }],
      gateways: [],
    },
  }, owner.key);
  const ws1 = signed({
    v: 1, ws: wsA, seq: 1, prev: entryHash(ws0), at: 1700000005, kind: "moved",
    body: { root: alice.genesis },
  }, owner.key);
  const tag = wsTag(wsA, alice.genesis);
  const bindBody = { ws: wsA, kind: "member", sub: "bob", email: "bob@example.test", role: "member", lock: bob.genesis, prev: null, salt: "11".repeat(16) };
  alice.add("ws", { t: tag, h: bodyHash(bindBody) }, alice.first.key, 1700000020);
  chains.take(alice.genesis, "alice", alice.chain, wsA);
  await chains.written();
  s.state.takeLock([ws0, ws1], wsA);
  s.state.takeBodies(wsA, [bindBody]);
  assert.equal(s.state.locked(wsA)?.state?.persons.get("bob"), bob.genesis, "wsA effective roster names bob's root");

  // Workspace B is unlocked, knows bob, and holds bob's TOFU pre-registered device key.
  seenDevicesOf(s.state).remember(wsB, "bob", "bob@example.test", "member");
  const dk = deviceKeysOf(s.state);
  const tofuBase = ed();
  const tofuWork = ed();
  await dk.put({
    v: 1, ws: wsB, sub: "bob", base: tofuBase.hex, key: ed().id, sign_key: tofuWork.id, box: `x25519:${"22".repeat(32)}`, label: "Bob-B",
    at: 1700000050, key_sig: "00".repeat(64), sign_sig: "00".repeat(64), base_sig: "00".repeat(64),
    box_cert: { v: 1, ws: wsB, device: tofuBase.hex, box: `x25519:${"22".repeat(32)}`, at: 1700000050, sig: { key: tofuWork.id, alg: "Ed25519", sig: "00".repeat(64) } },
  }, 1700000050);
  await dk.written();

  // Reconnect asks ONLY for already-kept alice (never unseen bob), and an unsolicited presence reply for bob is REFUSED.
  assert.deepEqual(personLockAsksAll(s.state), [{ sub: "alice", root: alice.genesis, genesis: alice.genesis, after: 1 }]);
  const okBob = await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "bob", head: { seq: 0, hash: bob.genesis, genesis: bob.genesis }, entries: bob.chain,
  }, () => {});
  assert.equal(okBob, false, "unseen bob root from wsA roster MUST NOT be imported over presence");
  assert.equal(chains.kept(bob.genesis), null);
  assert.equal(s.state.vaultLock(wsB)?.persons.has("bob"), false, "wsB vaultLock untouched");
  assert.equal(dk.of(wsB, "bob", 1700000060).length, 1, "wsB TOFU preregistration intact");

  const reloaded = new Cloud(s.data);
  try {
    seenDevicesOf(reloaded).remember(wsB, "bob", "bob@example.test", "member");
    assert.equal(personChainsOf(reloaded).kept(bob.genesis), null);
    assert.equal(reloaded.vaultLock(wsB)?.persons.has("bob"), false);
    assert.equal(deviceKeysOf(reloaded).of(wsB, "bob", 1700000060).length, 1, "wsB TOFU preregistration survives restart");
  } finally {
    reloaded.close();
  }
});

test("presence device.remove on a retired root does not outrank a newer replacement root in vault-lock fallback", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");

  // Retired root G0 (created at 1700000100, devices added at 1700000110) and newer replacement root G1 (created at 1700000200).
  const g0 = personal("alice", 1700000100);
  const g0Dev2 = { key: ed(), base: ed() };
  const g0VaultSigner = { key: ed(), base: ed() };
  g0.add("device", { key: g0Dev2.key.id, id: g0Dev2.base.hex, label: "g0-dev2" }, g0.first.key);
  g0.add("device", { key: g0VaultSigner.key.id, id: g0VaultSigner.base.hex, label: "g0-signer", sign_key: g0VaultSigner.key.id }, g0.first.key);
  const g1 = personal("alice", 1700000200);

  chains.take(g0.genesis, "alice", g0.chain, ws);
  chains.take(g1.genesis, "alice", g1.chain, ws);
  await chains.written();

  const sources = { chains, members: seenDevicesOf(s.state) };
  assert.equal(personalVaultLock({}, ws, sources).persons.get("alice"), g1.genesis, "newer G1 selected before revocation");

  // A late `device.remove` pushed via presence onto retired G0 (at 1700001200 > G1's 1700000200) must NOT make G0 win fallback.
  const rev = g0.add("device.remove", { key: g0Dev2.key.id }, g0.first.key, 1700001200);
  assert.equal(await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "alice", head: { seq: 3, hash: entryHash(rev), genesis: g0.genesis }, entries: [rev],
  }, () => {}), true);

  const post = personalVaultLock({}, ws, sources);
  assert.equal(post.persons.get("alice"), g1.genesis, "late device.remove on retired G0 must not displace newer G1");
  assert.equal(post.devices.has(g1.first.base.hex), true);
  assert.equal(post.devices.has(g0.first.base.hex), false);

  // Active vault signed by G0's active device still selects G0 (Step 1 unchanged).
  const held = {
    version: () => 1,
    vaults: () => [{ v: 1 as const, ws, id: "v1", seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0, keys: [], at: 1700000120, sig: { key: g0VaultSigner.key.id, alg: "Ed25519" as const, sig: "00".repeat(64) } }],
    boxes: () => [],
    certOk: () => false,
  };
  assert.equal(personalVaultLock({}, ws, sources, held).persons.get("alice"), g0.genesis, "active vault signer still selects its root");
});

test("Node takeDurable never drops a presence revocation under >4 consecutive overlapping writes to unrelated roots", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "alice-dev2" }, alice.first.key);
  chains.take(alice.genesis, "alice", alice.chain, ws);
  await chains.written();

  const rev = alice.add("device.remove", { key: dev2.key.id }, alice.first.key);
  const unrelated = Array.from({ length: 6 }, (_, i) => personal(`other${i}`, 1700000100 + i));
  let writeCalls = 0;
  let persistErrors = 0;

  // Each of the first 6 candidate writes triggers a concurrent synchronous take() on a DIFFERENT root,
  // followed by quiescence with NO second wakeup. Alice's revocation MUST still commit durably.
  const ok = await applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 2, hash: entryHash(rev), genesis: alice.genesis }, entries: [rev] },
    () => {},
    {
      write: async (path, data) => {
        const idx = writeCalls++;
        if (idx < unrelated.length) {
          const u = unrelated[idx]!;
          chains.take(u.genesis, `other${idx}`, u.chain, ws);
        }
        await writePrivateSoon(path, data);
      },
      onPersistError: () => { persistErrors++; },
    },
  );
  assert.equal(ok, true, "revocation MUST commit once unrelated writes reach quiescence");
  assert.equal(persistErrors, 0, "contention MUST NOT trigger presence disconnect");
  assert.equal(chains.kept(alice.genesis)?.length, 3, "alice revocation committed in memory");
  await chains.written();

  const reloaded = new Cloud(s.data);
  try {
    const rc = personChainsOf(reloaded);
    assert.equal(rc.kept(alice.genesis)?.length, 3, "alice revocation durably persisted on disk");
    for (const u of unrelated) assert.equal(rc.kept(u.genesis)?.length, 1, "all concurrent unrelated roots also persisted");
  } finally {
    reloaded.close();
  }
});

test("presence catches up when a wakeup precedes first local import on the same open socket (no second wakeup or reconnect)", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);

  // Alice has seq 0 (genesis), seq 1 (dev2), seq 2 (remove dev2) on Cloud; station does NOT know Alice's root yet.
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "alice-dev2" }, alice.first.key);
  const olderPrefix = [...alice.chain]; // seq 0..1 (still authorizes dev2)
  const rev = alice.add("device.remove", { key: dev2.key.id }, alice.first.key); // seq 2

  s.start();
  await s.barrier(1);

  // 1. Last wakeup arrives BEFORE the station has Alice's root -> ignored by kept-roots-only gate.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.barrier(1);
  assert.equal(chains.kept(alice.genesis), null, "unseen root not imported from wakeup");
  assert.equal(s.personGets().length, 0, "no ask sent before root is kept");

  // 2. Authorized local path imports the older prefix [seq 0, seq 1] on the SAME open socket (NO second wakeup, NO reconnect).
  chains.take(alice.genesis, "alice", olderPrefix, ws);
  await s.fake.when(() => s.personGets().length === 1);
  assert.equal(s.fake.sockets.length, 1, "still on the exact same open socket");
  assert.deepEqual(s.personGets(), [{ sub: "alice", root: alice.genesis, genesis: alice.genesis, after: 1 }]);

  // Cloud replies to the catch-up ask -> station applies seq 2 revocation without any second wakeup.
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock", sub: "alice",
    head: { seq: rev.seq, hash: entryHash(rev), genesis: alice.genesis },
    entries: [rev],
  }));
  await s.barrier(1);
  await chains.durableWritten();
  assert.equal(chains.kept(alice.genesis)?.length, 3, "revocation applied from first-import catch-up");
  assert.equal(s.personGets().length, 1, "no redundant follow-up ask emitted for the same root");

  // 3. Transient local write failure on root A followed by a successful write on root B (no second A event):
  //    reconcile MUST ask for BOTH A and B once the whole-store save succeeds on the same open socket.
  const rootA = personal("carol", 1700000100);
  const rootB = personal("dan", 1700000200);
  const chainsPath = join(s.data, "mesh", "person-chains.json");
  rmSync(chainsPath, { recursive: true, force: true });
  mkdirSync(chainsPath, { recursive: true });
  writeFileSync(join(chainsPath, "blocker"), "x");
  chains.take(rootA.genesis, "carol", rootA.chain, ws);
  await chains.written().then(() => assert.fail("expected rootA write to fail while blocker dir exists"), () => {});
  assert.equal(s.personGets().length, 1, "failed write for rootA does not emit ask yet");

  // Clear the transient blocker and import unrelated rootB (no second event for rootA).
  rmSync(chainsPath, { recursive: true, force: true });
  chains.take(rootB.genesis, "dan", rootB.chain, ws);
  await s.fake.when(() => {
    const roots = new Set(s.personGets().map((q) => q.root));
    return roots.has(rootA.genesis) && roots.has(rootB.genesis);
  });
  assert.equal(s.fake.sockets.length, 1, "reconciled both rootA and rootB on the same open socket");
});

test("Node presence sync shares single commit queue (N+1 never overwrites newer acknowledged take N+2) and triggers reconnect recovery on disk failure", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  const dev3 = { key: ed(), base: ed() };
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();

  const events: { event: string; data: any }[] = [];
  const stopTell = tellLocks(s.state, chains, (event, data) => events.push({ event, data }));
  t.after(async () => stopTell());

  const e1 = g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "dev-2" }, g0.first.key);
  let persistErrors = 0;

  // 1. Disk write fails (ENOSPC): must NOT mutate memory, emit SSE, or advance reconnect cursor; triggers onPersistError (reconnect).
  const okFail = await applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis }, entries: [e1] },
    () => {},
    {
      write: async () => { throw new Error("ENOSPC: no space left on device"); },
      onPersistError: () => { persistErrors++; },
    },
  );
  assert.equal(okFail, false, "failed disk write returns false");
  assert.equal(chains.kept(g0.genesis)?.length, 1, "in-memory head stayed at durable seq 0");
  assert.equal(events.length, 0, "zero SSE emitted before durability");
  assert.equal(persistErrors, 1, "persistence error signals presence socket close/reconnect");
  assert.deepEqual(personLockAsksAll(s.state), [{ sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 0 }], "reconnect asks from durable cursor");

  // 2. Concurrent write race: presence starts writing N+1 (e1), while ordinary HTTP/mesh take() writes N+2 (e1, e2) and awaits written().
  // Disk MUST end up with N+2 (3 entries), NEVER overwritten by stale N+1 (2 entries)!
  const e2 = g0.add("device", { key: dev3.key.id, id: dev3.base.hex, label: "dev-3" }, g0.first.key);
  let releaseN1!: () => void;
  const n1Gate = new Promise<void>((r) => { releaseN1 = r; });
  let n1Entered!: () => void;
  const n1Started = new Promise<void>((r) => { n1Entered = r; });
  const slowN1 = applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis }, entries: [e1] },
    () => {},
    {
      write: async (path, data) => {
        n1Entered();
        await n1Gate;
        await writePrivateSoon(path, data);
      },
    },
  );
  await n1Started;
  // While presence is still mid-write on N+1, ordinary take() advances to N+2 and awaits written().
  chains.take(g0.genesis, "alice", [e1, e2], ws);
  const ackN2 = chains.written();
  releaseN1();
  await Promise.all([slowN1, ackN2]);

  assert.equal(chains.kept(g0.genesis)?.length, 3, "in-memory head is N+2");
  const reloaded = new Cloud(s.data);
  try {
    assert.equal(personChainsOf(reloaded).kept(g0.genesis)?.length, 3, "disk MUST preserve acknowledged N+2, never overwritten by stale N+1");
  } finally {
    reloaded.close();
  }
});

test("malicious cloud cannot inject unpinned genesis, exhaust CHAINS_A_PERSON, forge sigs, rollback, fork/aside, or hijack vault/TOFU", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);

  // 1. Before any personal lock is kept, malicious cloud pushes a valid self-signed genesis for alice -> REFUSED.
  const dk = deviceKeysOf(s.state);
  let clearCalls = 0;
  const origClear = dk.clearSub.bind(dk);
  dk.clearSub = (sub: string) => {
    clearCalls++;
    return origClear(sub);
  };
  const fakeGen = personal("alice", 1700009999);
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 0, hash: fakeGen.genesis, genesis: fakeGen.genesis },
    entries: fakeGen.chain,
  }));
  await chains.durableWritten();
  assert.equal(chains.of("alice").length, 0, "unpinned cloud genesis refused");
  assert.equal(clearCalls, 0, "TOFU deviceKeysOf untouched when unpinned cloud genesis is refused");

  // 2. Alice legitimately pins G0 via her device.
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "second" }, g0.first.key);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");

  // 2a. Malicious cloud floods 10 brand-new valid self-signed geneses -> ALL refused.
  for (let i = 0; i < 10; i++) {
    const evil = personal("alice", 1700010000 + i * 100);
    applyState(s.state, JSON.stringify({
      type: "person_lock",
      sub: "alice",
      head: { seq: 0, hash: evil.genesis, genesis: evil.genesis },
      entries: evil.chain,
    }));
  }
  await chains.durableWritten();
  assert.equal(chains.of("alice").length, 1, "malicious cloud cannot add unpinned geneses or exhaust CHAINS_A_PERSON");
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g0.genesis, "vaultLock stays pinned to legitimate G0");

  // 2b. Forged signature extending G0.
  const attacker = ed();
  const forged = signed({
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(g0.chain[1]!), at: 1700000050, kind: "device",
    body: { key: attacker.id, id: ed().hex, label: "evil" },
  }, attacker);
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 2, hash: entryHash(forged), genesis: g0.genesis }, entries: [forged],
  }));

  // 2c. Rollback / truncation to `[e0]`.
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: g0.genesis, genesis: g0.genesis }, entries: [g0.chain[0]!],
  }));

  // 2d. A fork at seq=1 the rules' fork choice puts below the kept entry (one device's two children of one parent
  // settle by their hashes): taken as another keeper's, kept aside, the chain as it was.
  let forkEntry: Entry;
  for (let at = 1700000099; ; at++) {
    forkEntry = signed({
      v: 1, ws: "person:alice", seq: 1, prev: g0.genesis, at, kind: "device",
      body: { key: ed().id, id: ed().hex, label: "forked-dev" },
    }, g0.first.key);
    if (personChain([g0.chain[0]!, g0.chain[1]!, forkEntry], g0.genesis).hashes.at(-1) === entryHash(g0.chain[1]!)) break;
  }
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(forkEntry), genesis: g0.genesis }, entries: [g0.chain[0]!, forkEntry],
  }));

  // 2e. Mismatched head.genesis vs entries[0] hash & cross-person entry refused.
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: "aa".repeat(32), genesis: "aa".repeat(32) }, entries: [g0.chain[0]!],
  }));
  const otherSub = personal("charlie");
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: otherSub.genesis, genesis: otherSub.genesis }, entries: otherSub.chain,
  }));
  await chains.durableWritten();

  assert.equal(chains.kept(g0.genesis)?.length, 2, "forged/rollback/fork/mismatch all rejected");
  assert.equal(chains.asideOf(g0.genesis), 1, "the losing fork alone kept aside, by the rules' fork choice");
  assert.equal(entryHash(chains.all(g0.genesis).at(-1)!), entryHash(forkEntry), "the losing fork is what is aside");
  assert.equal(entryHash(chains.kept(g0.genesis)![1] as Entry), entryHash(g0.chain[1]!), "head unchanged");
  assert.equal(chains.of("charlie").length, 0, "cross-person frame refused");
});

test("regaining shared workspace on the same open presence socket catches up a previously unanswered kept root and revokes old device", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const alice = personal("alice", 1700000000);
  const oldDev = { key: ed(), base: ed() };
  alice.add("device", { key: oldDev.key.id, id: oldDev.base.hex, label: "old-phone" }, alice.first.key, 1700000010);
  chains.take(alice.genesis, "alice", alice.chain, ws);
  await chains.written();
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "member");

  s.start();
  await s.barrier(1);
  // Initial reconnect ask was sent while station did not share a workspace with alice -> Directory ignored it (no reply).
  assert.equal(s.personGets().filter((a) => a.sub === "alice" && a.root === alice.genesis).length, 1);
  assert.equal(s.state.vaultLock(ws)?.devices.has(oldDev.base.hex), true, "old device still present before visibility regain");

  // On the SAME open socket (no reconnect!), alice regains membership -> Cloud pushes stateless `{ type: "person_lock", sub: "alice" }`.
  const rev = alice.add("device.remove", { key: oldDev.key.id }, alice.first.key, 1700000020);
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.fake.when(() => s.personGets().filter((a) => a.sub === "alice" && a.root === alice.genesis).length >= 2);
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev), genesis: alice.genesis },
    entries: [rev],
  }));
  await s.barrier(1);
  await chains.durableWritten();

  assert.equal(chains.kept(alice.genesis)?.length, 3, "revocation persisted durably on same open socket");
  assert.equal(s.state.vaultLock(ws)?.devices.has(oldDev.base.hex), false, "revoked device immediately refused");
  assert.equal(s.fake.sockets.length, 1, "completed without reconnecting");
});

test("person_lock_retry: bounded exponential backoff (1s..60s, max 8), dedupe, fresh cursor, cancel on reply/wakeup/close, kept-roots-only & Comma ignore", async (t) => {
  type Scheduled = { ms: number; fn: () => void; cancelled: boolean };
  const scheduled: Scheduled[] = [];
  const fakeAfter = (ms: number, fn: () => void) => {
    const item: Scheduled = { ms, fn, cancelled: false };
    scheduled.push(item);
    return () => {
      item.cancelled = true;
    };
  };
  const liveTimers = () => scheduled.filter((x) => !x.cancelled);

  const s = await makeStation(t, "stillfail", fakeAfter);
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  chains.take(alice.genesis, "alice", alice.chain, ws);
  await chains.written();

  s.start();
  await s.barrier(1);
  assert.equal(s.personGets().length, 1, "initial open ask sent");

  // 1. Unknown/unkept genesis & mismatched sub allocate ZERO timers.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: "ab".repeat(32) }));
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "mallory", root: alice.genesis }));
  await s.barrier(1);
  assert.equal(scheduled.length, 0, "unkept root and wrong sub ignored");

  // 2. First retry schedules 1000ms; duplicate retry while armed is ignored (does not reset or stack).
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await s.barrier(1);
  assert.deepEqual(scheduled.map((x) => x.ms), [1000], "duplicate retry while armed deduplicated");

  // 3. Advance local chain before timer fires -> fired ask uses the latest durable cursor (after=1, not stale 0).
  const e1 = alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "second" }, alice.first.key, 1700000010);
  chains.take(alice.genesis, "alice", [e1], ws);
  await chains.written();
  const firstTimer = scheduled.shift()!;
  firstTimer.fn();
  await s.fake.when(() => s.personGets().length >= 2);
  assert.equal(s.personGets().at(-1)?.after, 1, "retry re-reads latest durable cursor at fire time");

  // 4. Subsequent failures advance exponential backoff through attempt 8 (2s, 4s, 8s, 16s, 32s, 60s, 60s), then cap!
  const expectedDelays = [2000, 4000, 8000, 16000, 32000, 60000, 60000];
  for (let i = 0; i < expectedDelays.length; i++) {
    s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
    await s.barrier(1);
    assert.equal(scheduled.length, 1, `attempt ${i + 2} armed`);
    assert.equal(scheduled[0]!.ms, expectedDelays[i], `attempt ${i + 2} delay matches ${expectedDelays[i]}ms`);
    const item = scheduled.shift()!;
    item.fn();
    await s.fake.when(() => s.personGets().length >= 3 + i);
  }
  // 9th retry hint is capped (exhausted) — no 9th timer armed even under flood!
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await s.barrier(1);
  assert.equal(scheduled.length, 0, "retries stop after 8 attempts until fresh wakeup or reconnect");

  // 5. Fresh stateless wakeup resets exhausted state and immediately re-asks.
  const getsBeforeWakeup = s.personGets().length;
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.fake.when(() => s.personGets().length >= getsBeforeWakeup + 1);
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await s.barrier(1);
  assert.deepEqual(scheduled.map((x) => x.ms), [1000], "wakeup resets backoff back to 1000ms");

  // 6. Valid reply cancels armed retry timer and resets backoff.
  const e2 = alice.add("device.remove", { key: dev2.key.id }, alice.first.key, 1700000020);
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(e2), genesis: alice.genesis },
    entries: [e2],
  }));
  await s.barrier(1);
  await chains.durableWritten();
  assert.equal(liveTimers().length, 0, "valid reply cancels pending retry timer");
  assert.equal(chains.kept(alice.genesis)?.length, 3, "delta applied durably");

  // 7. Empty up-to-date reply (`entries: []`) also cancels armed retry timer; socket close cancels any remaining timer.
  scheduled.length = 0;
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await s.barrier(1);
  assert.equal(liveTimers().length, 1);
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: null,
    root: alice.genesis,
    entries: [],
  }));
  await s.barrier(1);
  assert.equal(liveTimers().length, 0, "empty reply with root cancels pending retry timer");

  scheduled.length = 0;
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await s.barrier(1);
  assert.equal(liveTimers().length, 1);
  s.fake.sockets[0]!.close(1001, "bye");
  await s.fake.when(() => liveTimers().length === 0);
  assert.equal(liveTimers().length, 0, "socket close cancels armed retry timers");

  // 8. Comma provider ignores person_lock_retry completely.
  const commaScheduled: Scheduled[] = [];
  const sc = await makeStation(t, "comma", (ms, fn) => {
    const item: Scheduled = { ms, fn, cancelled: false };
    commaScheduled.push(item);
    return () => { item.cancelled = true; };
  });
  personChainsOf(sc.state).take(alice.genesis, "alice", alice.chain, sc.state.home()!);
  await personChainsOf(sc.state).written();
  sc.start();
  await sc.barrier(1);
  sc.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock_retry", sub: "alice", root: alice.genesis }));
  await sc.barrier(1);
  assert.equal(commaScheduled.length, 0, "Comma ignores person_lock_retry");
});

test("person_lock_retry race: delayed older takeDurable NEVER cancels a newer retry timer; mismatched sub & off-chain reply do not cancel", async (t) => {
  type Scheduled = { ms: number; fn: () => void; cancelled: boolean };
  const scheduled: Scheduled[] = [];
  const retries = new PersonLockRetries((ms, fn) => {
    const item: Scheduled = { ms, fn, cancelled: false };
    scheduled.push(item);
    return () => {
      item.cancelled = true;
    };
  });
  const liveTimers = () => scheduled.filter((x) => !x.cancelled);

  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  chains.take(alice.genesis, "alice", alice.chain, ws);
  await chains.written();
  const e1 = alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "second" }, alice.first.key, 1700000010);
  const sent: any[] = [];
  const send = (frame: unknown) => sent.push(frame);

  // Hold the disk write for older delta e1 in flight while a newer wakeup + person_lock_retry arrives.
  let releaseWrite!: () => void;
  let writeStarted!: () => void;
  const started = new Promise<void>((r) => { writeStarted = r; });
  const gate = new Promise<void>((r) => { releaseWrite = r; });
  const delayedWrite = async (path: string, data: string) => {
    writeStarted();
    await gate;
    await writePrivateSoon(path, data);
  };

  const inFlight = applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(e1), genesis: alice.genesis }, entries: [e1] },
    send,
    { retries, write: delayedWrite },
  );
  await started;

  // Newer wakeup + Account DO outage schedules a new retry timer while e1's write is still pending.
  await applyPersonLockFrame(s.state, { type: "person_lock", sub: "alice" }, send, { retries });
  assert.equal(applyPersonLockRetryFrame(s.state, { type: "person_lock_retry", sub: "alice", root: alice.genesis }, send, retries), true);
  assert.equal(liveTimers().length, 1, "newer retry timer armed");

  // Older e1 write finishes -> MUST NOT cancel the newer retry timer!
  releaseWrite();
  assert.equal(await inFlight, true);
  assert.equal(liveTimers().length, 1, "older delayed reply MUST NOT cancel newer retry timer");

  // Mismatched sub on empty reply MUST NOT cancel alice's retry timer.
  await applyPersonLockFrame(s.state, { type: "person_lock", sub: "mallory", head: null, root: alice.genesis, entries: [] }, send, { retries });
  assert.equal(liveTimers().length, 1, "mismatched sub empty reply does not cancel alice retry");

  // Off-chain reply (a fork the rules' fork choice puts below e1, so `on: false`) MUST NOT cancel alice's retry timer.
  const dev3 = { key: ed(), base: ed() };
  let forkEntry: Entry;
  for (let at = 1700000015; ; at++) {
    forkEntry = signed({ v: 1, ws: "person:alice", seq: 1, prev: alice.genesis, at, kind: "device", body: { key: dev3.key.id, id: dev3.base.hex, label: "fork" } }, alice.first.key);
    if (personChain([alice.chain[0]!, e1, forkEntry], alice.genesis).hashes.at(-1) === entryHash(e1)) break;
  }
  await applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(forkEntry), genesis: alice.genesis }, entries: [forkEntry] },
    send,
    { retries },
  );
  assert.equal(liveTimers().length, 1, "unaccepted fork reply (on: false) does not cancel retry");

  // Firing the preserved retry timer sends a fresh ask at after=1 (reflecting persisted e1).
  const before = sent.length;
  liveTimers()[0]!.fn();
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1)?.type, "person_lock.get");
  assert.equal(sent.at(-1)?.after, 1, "preserved retry uses updated durable cursor");
  retries.clear();
});

test("a pinned chain that did not move binds a member by a log not kept here: asked of the plane whole as the socket opens and as a binding comes, taken from its answer, no station having brought it", async (t) => {
  const s = await makeStation(t);
  const ws = s.state.state!.workspace;
  const alice = { signer: ed(), base: ed() }, bob = { signer: ed(), base: ed() }, carol = { signer: ed(), base: ed() };
  const logOf = (sub: string, d: { signer: Key; base: Key }) => {
    const key = ed();
    return [signed({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1700000000, kind: "genesis", body: { sub, device: { key: key.id, id: d.base.hex, label: sub, sign_key: d.signer.id } } }, key)];
  };
  const bobs = logOf("bob", bob), carols = logOf("carol", carol);
  const genesis = signed({ v: 1, ws, seq: 0, prev: null, at: 1700000000, kind: "genesis", body: {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@x", role: "owner" }, { sub: "bob", email: "bob@x", role: "member" }, { sub: "carol", email: "carol@x", role: "member" }],
    devices: [["alice", alice], ["bob", bob], ["carol", carol]].map(([sub, d]) => ({ id: (d as typeof alice).base.hex, sub, kind: "app", label: sub, sign_key: (d as typeof alice).signer.id })),
    passkeys: [], stations: [{ key: s.state.state!.station, name: "s" }], gateways: [],
  } }, alice.signer);
  const bind = (prev: Entry, sub: string, log: Entry[], by: Key) => signed({ v: 1, ws, seq: prev.seq + 1, prev: entryHash(prev), at: prev.at + 10, kind: "person", body: { sub, person: entryHash(log[0]!) } }, by);
  const bobBound = bind(genesis, "bob", bobs, bob.signer);
  s.state.takeLock([genesis, bobBound]);
  assert.equal(s.state.cloudLevel(null, false), true);
  s.start();
  await s.barrier();
  assert.deepEqual(s.personGets(), [{ sub: "bob", root: entryHash(bobs[0]!), genesis: entryHash(bobs[0]!), after: -1 }], "asked whole as the socket opens");
  // The plane's answer: kept, and bob's device is his log's.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "bob", head: { genesis: entryHash(bobs[0]!), seq: 0, hash: entryHash(bobs[0]!) }, entries: bobs }));
  await s.barrier();
  await personChainsOf(s.state).durableWritten();
  assert.deepEqual(personChainsOf(s.state).kept(entryHash(bobs[0]!)), bobs);
  // A binding the plane brings while the socket is open (carol's): her log asked at once, of the plane alone.
  s.state.takeLock([bind(bobBound, "carol", carols, carol.signer)]);
  await s.fake.when(() => s.personGets().some((g) => g.sub === "carol"));
  assert.deepEqual(s.personGets().filter((g) => g.sub === "carol"), [{ sub: "carol", root: entryHash(carols[0]!), genesis: entryHash(carols[0]!), after: -1 }]);
});
