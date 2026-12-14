// A person's log forked before the cloud's CAS, the cloud and this station on different branches of one genesis
// (src/cloud/person-sync.ts): what the cloud answers is taken as another keeper's (`fork = true`), the rules' fork
// choice among all that is kept deciding, and where the cloud's head is none of this station's entries after its
// answer (`entries: []`, a delta whose parents are not here) the whole chain is asked once (`after: -1`), never twice
// for one `(genesis, cloud head, local head)`, never for a genesis not kept, and never rolling back what is kept.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Entry, entryHash, personChain, signedBytes } from "../../shared/lock.ts";
import { PERSON_WHOLE_COOLDOWN_MS, PERSON_WHOLE_PER_ROOT_MAX, PersonLockRetries, applyPersonLockFrame, applyPersonLockRetryFrame } from "../src/cloud/person-sync.ts";
import { Cloud, personChainsOf, writeState } from "../src/cloud/state.ts";
import { lockPartRoute } from "../src/mesh/serve.ts";

const WS = "01HPERSONFORKPERSONFORKPER";
const SUB = "alice";

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type Key = ReturnType<typeof ed>;

const entry = (seq: number, prev: string | null, kind: string, body: unknown, by: Key): Entry => {
  const e = { v: 1 as const, ws: `person:${SUB}`, seq, prev, at: 1700000000 + seq, kind, body };
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(signedBytes(entryHash(e as Entry))) } } as Entry;
};
const h = (e: Entry) => entryHash(e);
const dev = (k: Key) => ({ key: k.id, id: ed().hex, label: "x" });

/// Devices `a` and `b` on alice's log; at seq 2 `a` takes `b` off (`win`, the branch the rules prefer) while `b` adds
/// `c` (`lose`); each goes on by one more of its own signer's.
function forked() {
  const a = ed(), b = ed(), c = ed(), d = ed(), e = ed();
  const g = entry(0, null, "genesis", { sub: SUB, device: dev(a) }, a);
  const addB = entry(1, h(g), "device", dev(b), a);
  const win2 = entry(2, h(addB), "device.remove", { key: b.id }, a);
  const win3 = entry(3, h(win2), "device", dev(d), a);
  const lose2 = entry(2, h(addB), "device", dev(c), b);
  const lose3 = entry(3, h(lose2), "device", dev(e), b);
  const genesis = h(g);
  assert.equal(personChain([g, addB, win2, lose2, lose3], genesis).hashes.at(-1), h(win2), "the removal wins at seq 2");
  return { g, addB, win2, win3, lose2, lose3, genesis };
}

function station(): Cloud {
  const data = mkdtempSync(join(tmpdir(), "person-presence-fork-"));
  writeState(data, {
    origin: "https://app.still.fail", station: ed().hex, workspace: WS, workspace_name: "Team", name: "s", relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: [], revocations: [],
  } as never);
  return new Cloud(data, false);
}

function wire(s: Cloud) {
  const sent: any[] = [];
  const retries = new PersonLockRetries(() => () => {});
  const send = (frame: unknown) => void sent.push(frame);
  const whole = () => sent.filter((f) => f.type === "person_lock.get" && f.after === -1);
  const reply = (head: Entry, chain: Entry[], genesis: string) =>
    applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: head.seq, hash: h(head), genesis }, entries: chain }, send, { retries });
  return { sent, send, retries, whole, reply };
}

const keptOf = (s: Cloud, genesis: string) => (personChainsOf(s).kept(genesis) as Entry[]).map(h);
const onDisk = (s: Cloud) => readFileSync(join(s.data!, "mesh", "person-chains.json"), "utf8");

for (const [name, mine, cloud] of [
  ["as long as the cloud's", (f: ReturnType<typeof forked>) => [f.g, f.addB, f.lose2], (f: ReturnType<typeof forked>) => [f.g, f.addB, f.win2]],
  ["longer than the cloud's", (f: ReturnType<typeof forked>) => [f.g, f.addB, f.lose2, f.lose3], (f: ReturnType<typeof forked>) => [f.g, f.addB, f.win2]],
] as const) {
  test(`a station on the losing branch, ${name}, told nothing after its head: asks the whole once and goes over to the winning branch on disk`, async () => {
    const f = forked();
    const s = station();
    const chains = personChainsOf(s);
    chains.take(f.genesis, SUB, mine(f), WS, true);
    await chains.written();
    const w = wire(s);
    const theirs = cloud(f);
    // The cloud's answer to `after: <my head>`: nothing after it, its head another entry.
    assert.equal(await w.reply(theirs.at(-1)!, [], f.genesis), false);
    assert.deepEqual(w.whole(), [{ type: "person_lock.get", sub: SUB, root: f.genesis, genesis: f.genesis, after: -1 }], "asked whole once");
    // The same answer again (a wakeup, a retry) asks nothing more.
    await w.reply(theirs.at(-1)!, [], f.genesis);
    assert.equal(w.whole().length, 1, "never twice for the same heads");
    // The whole chain: taken, the winning branch chosen, on disk before it counts.
    assert.equal(await w.reply(theirs.at(-1)!, theirs, f.genesis), true);
    await chains.durableWritten();
    assert.deepEqual(keptOf(s, f.genesis), theirs.map(h));
    const file = JSON.parse(onDisk(s)) as { chains: Record<string, Entry[]> };
    assert.deepEqual(file.chains[f.genesis]!.map(h), theirs.map(h), "the winning branch on disk");
    assert.ok(chains.all(f.genesis).some((e) => h(e) === h(f.lose2)), "the losing branch kept aside, nothing lost");
    assert.equal(w.whole().length, 1);
  });
}

test("a station on the losing branch, shorter than the cloud's, given a delta it cannot join: asks the whole once and goes over", async () => {
  const f = forked();
  const s = station();
  const chains = personChainsOf(s);
  chains.take(f.genesis, SUB, [f.g, f.addB, f.lose2], WS, true);
  await chains.written();
  const w = wire(s);
  // Asked `after: 2`, the cloud gives its seq 3, whose parent (its seq 2) this station does not keep.
  assert.equal(await w.reply(f.win3, [f.win3], f.genesis), false);
  assert.deepEqual(keptOf(s, f.genesis), [f.g, f.addB, f.lose2].map(h), "nothing taken of a delta with no parent here");
  assert.equal(w.whole().length, 1, "asked whole");
  await w.reply(f.win3, [f.win3], f.genesis);
  assert.equal(w.whole().length, 1, "once");
  assert.equal(await w.reply(f.win3, [f.g, f.addB, f.win2, f.win3], f.genesis), true);
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, f.genesis), [f.g, f.addB, f.win2, f.win3].map(h));
});

test("a station on the winning branch keeps it: the cloud's losing branch, whole or by its head, moves nothing back", async () => {
  const f = forked();
  const s = station();
  const chains = personChainsOf(s);
  chains.take(f.genesis, SUB, [f.g, f.addB, f.win2], WS, true);
  await chains.written();
  const before = onDisk(s);
  const w = wire(s);
  await w.reply(f.lose3, [], f.genesis);
  assert.equal(w.whole().length, 1, "its head unknown here: asked whole once");
  assert.equal(await w.reply(f.lose3, [f.g, f.addB, f.lose2, f.lose3], f.genesis), true, "the losing branch kept aside");
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, f.genesis), [f.g, f.addB, f.win2].map(h), "still on the winning branch");
  // Its head now kept (aside): nothing more asked, and a shorter chain rolls nothing back.
  await w.reply(f.lose3, [], f.genesis);
  await w.reply(f.g, [f.g], f.genesis);
  await chains.durableWritten();
  assert.equal(w.whole().length, 1);
  assert.deepEqual(keptOf(s, f.genesis), [f.g, f.addB, f.win2].map(h));
  assert.notEqual(onDisk(s), before, "the aside written");
});

test("a lying cloud: a head of no entry anywhere asks the whole once for each pair of heads, never for a genesis not kept, never in a loop", async () => {
  const f = forked();
  const s = station();
  const chains = personChainsOf(s);
  chains.take(f.genesis, SUB, [f.g, f.addB, f.win2], WS, true);
  await chains.written();
  const w = wire(s);
  const fake = (hash: string) => applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 9, hash, genesis: f.genesis }, entries: [] }, w.send, { retries: w.retries });
  for (let i = 0; i < 5; i++) await fake("ab".repeat(32));
  assert.equal(w.whole().length, 1, "the same made-up head: asked whole once");
  // Its whole answer is a delta again that joins nothing here (as a lying cloud would): nothing taken, nothing asked again.
  for (let i = 0; i < 5; i++) await applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 9, hash: "ab".repeat(32), genesis: f.genesis }, entries: [f.lose3] }, w.send, { retries: w.retries });
  assert.equal(w.whole().length, 1, "no loop");
  // A genesis not kept, another person's sub, a malformed head: nothing asked.
  const other = forked();
  await applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 2, hash: h(other.win2), genesis: other.genesis }, entries: [] }, w.send, { retries: w.retries });
  await applyPersonLockFrame(s, { type: "person_lock", sub: "mallory", head: { seq: 2, hash: "cd".repeat(32), genesis: f.genesis }, entries: [] }, w.send, { retries: w.retries });
  await applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 2, hash: "not a hash", genesis: f.genesis }, entries: [] }, w.send, { retries: w.retries });
  assert.equal(w.whole().length, 1);
  assert.equal(personChainsOf(s).kept(other.genesis), null, "an unseen genesis never imported");
  // The socket closing (`clear`) or this station's head moving lets the same cloud head be asked once more.
  w.retries.clear();
  await fake("ab".repeat(32));
  assert.equal(w.whole().length, 2);
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, f.genesis), [f.g, f.addB, f.win2].map(h), "what is kept as it was");
});

test("a cloud that brings a branch signed by a device taken off from before its removal changes nothing, though the fork choice would take it", async () => {
  const a = ed(), b = ed(), c = ed(), evil = ed();
  const g = entry(0, null, "genesis", { sub: SUB, device: dev(a) }, a);
  const addB = entry(1, h(g), "device", dev(b), a);
  const addC = entry(2, h(addB), "device", dev(c), a);
  const removeB = entry(3, h(addC), "device.remove", { key: b.id }, a);
  const kept = [g, addB, addC, removeB];
  const killA = entry(2, h(addB), "device.remove", { key: a.id }, b);
  const addEvil = entry(2, h(addB), "device", dev(evil), b);
  const selfOff = entry(3, h(addEvil), "device.remove", { key: b.id }, b);
  assert.equal(personChain([...kept, killA], h(g)).hashes.at(-1), h(killA), "the fork choice alone would take it");
  const s = station();
  const chains = personChainsOf(s);
  chains.take(h(g), SUB, kept, WS, true);
  await chains.written();
  const before = onDisk(s);
  const w = wire(s);
  // (the removal of a wins at its parent: refused whole, nothing taken, the file as it was)
  assert.equal(await w.reply(killA, [g, addB, killA], h(g)), false);
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, h(g)), kept.map(h), "still the chain that took b off");
  assert.equal(chains.asideOf(h(g)), 0, "nothing of it kept aside");
  assert.equal(onDisk(s), before, "the file as it was");
  // (a device of b's and b taking itself off: never the chain, whichever way the fork choice goes at their parent)
  await w.reply(selfOff, [g, addB, addEvil, selfOff], h(g));
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, h(g)), kept.map(h), "still the chain that took b off");
  assert.ok(!chains.kept(h(g))!.some((e) => h(e as Entry) === h(addEvil)), "b's device never on the chain");
});

test("the whole asked again once the cloud could read the root again (`person_lock_retry`), and at most PERSON_WHOLE_PER_ROOT_MAX times a root until its head here moves", async () => {
  const f = forked();
  const s = station();
  const chains = personChainsOf(s);
  chains.take(f.genesis, SUB, [f.g, f.addB, f.win2], WS, true);
  await chains.written();
  const w = wire(s);
  const apart = (hash: string) => applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 9, hash, genesis: f.genesis }, entries: [] }, w.send, { retries: w.retries });
  await apart("ab".repeat(32));
  assert.equal(w.whole().length, 1);
  // the cloud failed to read it meanwhile: the same head asks again once it can
  assert.equal(applyPersonLockRetryFrame(s, { type: "person_lock_retry", sub: SUB, root: f.genesis }, w.send, w.retries), true);
  await apart("ab".repeat(32));
  assert.equal(w.whole().length, 2, "asked again after the retry");
  await apart("ab".repeat(32));
  assert.equal(w.whole().length, 2, "and once only");
  // made-up heads, one after another: asked up to the root's budget, then never again on this socket
  for (const hash of ["c1", "c2", "c1", "c2", "c3", "c4", "c5"]) await apart(hash.repeat(32));
  assert.equal(w.whole().length, PERSON_WHOLE_PER_ROOT_MAX);
  // this station's head moving gives it its budget again
  chains.take(f.genesis, SUB, [f.g, f.addB, f.win2, f.win3], WS, true);
  await chains.written();
  await apart("c6".repeat(32));
  assert.equal(w.whole().length, PERSON_WHOLE_PER_ROOT_MAX + 1);
});

test("one branch reviving a device taken off (by the sign_key it said first), refused alike by every way into a station: the cloud's answer and a device's `POST /lock/person` with `keep`", async () => {
  const a = ed(), b = ed(), x = ed();
  const s1 = ed().id, s2 = ed().id;
  const g = entry(0, null, "genesis", { sub: SUB, device: dev(a) }, a);
  const addB = entry(1, h(g), "device", { ...dev(b), id: "bb".repeat(32), sign_key: s1 }, a);
  const again = entry(2, h(addB), "device", { ...dev(b), id: "bb".repeat(32), sign_key: s2 }, a);
  const removeB = entry(3, h(again), "device.remove", { key: b.id }, a);
  const kept = [g, addB, again, removeB];
  const killA = entry(2, h(addB), "device.remove", { key: a.id }, b);
  const reuse = entry(2, h(addB), "device", { ...dev(x), sign_key: s1 }, a);
  for (const branch of [[g, addB, killA], [g, addB, reuse]]) {
    const s = station();
    const chains = personChainsOf(s);
    chains.take(h(g), SUB, kept, WS, true);
    await chains.written();
    const before = onDisk(s);
    // the cloud's answer
    await wire(s).reply(branch.at(-1)!, branch, h(g));
    await chains.durableWritten();
    assert.deepEqual(keptOf(s, h(g)), kept.map(h), "presence: still the chain that took b off");
    // a device's, said taken by another keeper
    const viewer = { sub: SUB, email: "alice@example.com", name: SUB, role: "member", workspace: WS, device: "ee".repeat(32) } as never;
    const [status] = lockPartRoute(s, "person", "POST", Buffer.from(JSON.stringify({ chain: branch, keep: true })), viewer);
    assert.equal(status, 409, "POST /lock/person with keep: refused at odds");
    await chains.written();
    assert.deepEqual(keptOf(s, h(g)), kept.map(h), "keep: still the chain that took b off");
    assert.equal(JSON.parse(onDisk(s)).chains[h(g)].length, JSON.parse(before).chains[h(g)].length, "the file's chain as it was");
  }
});

test("past its budget a root is asked whole again only after PERSON_WHOLE_COOLDOWN_MS, then with a budget anew", async () => {
  const f = forked();
  const s = station();
  const chains = personChainsOf(s);
  chains.take(f.genesis, SUB, [f.g, f.addB, f.win2], WS, true);
  await chains.written();
  let now = 1_000_000;
  const retries = new PersonLockRetries(() => () => {}, () => now);
  const sent: any[] = [];
  const apart = (hash: string) => applyPersonLockFrame(s, { type: "person_lock", sub: SUB, head: { seq: 9, hash, genesis: f.genesis }, entries: [] }, (fr) => void sent.push(fr), { retries });
  for (let i = 0; i < 8; i++) await apart(`d${i}`.repeat(32));
  assert.equal(sent.length, PERSON_WHOLE_PER_ROOT_MAX, "the budget");
  now += PERSON_WHOLE_COOLDOWN_MS - 1;
  await apart("e0".repeat(32));
  assert.equal(sent.length, PERSON_WHOLE_PER_ROOT_MAX, "still cooling");
  now += 1;
  await apart("e1".repeat(32));
  assert.equal(sent.length, PERSON_WHOLE_PER_ROOT_MAX + 1, "a new head taken after the cooldown");
});

test("a cloud branch dropping a web page's `web.remove` (the workspace's projection would let it in again) changes nothing, though the fork choice takes it", async () => {
  const a = ed(), b = ed();
  const w1 = "77".repeat(32);
  const g = entry(0, null, "genesis", { sub: SUB, device: dev(a) }, a);
  const addB = entry(1, h(g), "device", dev(b), a);
  const web = entry(2, h(addB), "web", { id: w1, label: "w", exp: 1700000002 + 86400 }, a);
  const off = entry(3, h(web), "web.remove", { id: w1 }, a);
  const kept = [g, addB, web, off];
  const removeB = entry(2, h(addB), "device.remove", { key: b.id }, a);
  assert.equal(personChain([...kept, removeB], h(g)).hashes.at(-1), h(removeB), "the fork choice alone would take it");
  const s = station();
  const chains = personChainsOf(s);
  chains.take(h(g), SUB, kept, WS, true);
  await chains.written();
  await wire(s).reply(removeB, [g, addB, removeB], h(g));
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, h(g)), kept.map(h), "still the chain saying the page taken off");
});

test("nothing taken off comes back by two changes of branch: a branch that also removes b is taken, and after a restart the next one, signed by b, is refused", async () => {
  const a = ed(), b = ed(), d = ed();
  const g = entry(0, null, "genesis", { sub: SUB, device: dev(a) }, a);
  const addB = entry(1, h(g), "device", dev(b), a);
  const addD = entry(2, h(addB), "device", dev(d), a);
  const removeB = entry(3, h(addD), "device.remove", { key: b.id }, a);
  const c0 = [g, addB, addD, removeB];
  const removeB1 = entry(2, h(addB), "device.remove", { key: b.id }, a);
  const c1 = [g, addB, removeB1];
  const s = station();
  const chains = personChainsOf(s);
  chains.take(h(g), SUB, c0, WS, true);
  await chains.written();
  await wire(s).reply(removeB1, c1, h(g));
  await chains.durableWritten();
  assert.deepEqual(keptOf(s, h(g)), c1.map(h), "the first step: a branch removing b too, taken");
  const again = new Cloud(s.data!, false);
  assert.deepEqual(keptOf(again, h(g)), c1.map(h), "read back after a restart");
  const evil = entry(2, h(addB), "device.remove", { key: a.id }, b);
  await wire(again).reply(evil, [g, addB, evil], h(g));
  await personChainsOf(again).durableWritten();
  assert.deepEqual(keptOf(again, h(g)), c1.map(h), "the second, signed by b, refused");
  again.close();
});
