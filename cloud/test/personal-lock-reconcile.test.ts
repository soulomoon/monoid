// A same-root fork of a person's own lock settled by the rules' fork choice (src/personal-lock.ts `reconcile`): the
// cloud gives up its branch only for one every keeper's `personChain` prefers, never for a lower branch, a device taken
// off coming back or another root, and a write without `reconcile` stays strictly linear.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, personChain, signedBytes, type Entry } from "../../shared/lock.ts";
import { preservesRevocations } from "../../shared/revocations.ts";
import { coordinatePersonal, PersonalLockRefused, type PersonalEntry } from "../src/personal-lock.ts";

const SUB = "alice";

function key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}
type Key = ReturnType<typeof key>;

function entry(by: Key, seq: number, prev: string | null, kind: string, body: unknown, sub = SUB): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(hash), by.privateKey).toString("hex") } };
}
const hashOf = (e: PersonalEntry) => entryHash(e as unknown as Entry);
const device = (k: Key, id: string) => ({ key: k.id, id, label: "x" });
const conflict = (code: string) => (err: unknown) => err instanceof PersonalLockRefused && err.code === code && err.conflict === true;

/// Devices `a` and `b` on the lock, then two branches at seq 2: `a` takes `b` off (`removal`), `b` adds `c` (`added`).
function forked() {
  const a = key(), b = key(), c = key(), d = key();
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  const removal = entry(a, 2, hashOf(addB), "device.remove", { key: b.id });
  const added = entry(b, 2, hashOf(addB), "device", device(c, "cc".repeat(32)));
  const winner = personChain([g, addB, removal, added], hashOf(g)).hashes.at(-1);
  return { a, b, c, d, g, addB, removal, added, winner };
}

test("a branch the rules prefer replaces the cloud's at the fork; the same entries again change nothing", () => {
  const f = forked();
  assert.equal(f.winner, hashOf(f.removal), "a removal beats an addition of equal weight at one parent");
  const lost = [f.g, f.addB, f.added];
  const state = { entries: lost };
  // Strict linear CAS alone keeps refusing it: the deadlock seen in the field.
  assert.throws(() => coordinatePersonal(SUB, state, [f.removal]), conflict("lock_conflict"));
  const r = coordinatePersonal(SUB, state, [f.removal], { reconcile: true });
  assert.equal(r.changed, true);
  assert.equal(r.replaced, false);
  assert.deepEqual(r.entries.map(hashOf), [f.g, f.addB, f.removal].map(hashOf));
  // Then a linear append on the winning branch goes through as any other.
  const next = entry(f.a, 3, hashOf(f.removal), "device", device(f.d, "dd".repeat(32)));
  const r2 = coordinatePersonal(SUB, { entries: r.entries }, [next]);
  assert.deepEqual(r2.entries.map(hashOf), [f.g, f.addB, f.removal, next].map(hashOf));
  // Reconciling what is kept already is a linear no-op.
  const again = coordinatePersonal(SUB, { entries: r.entries }, [f.removal], { reconcile: true });
  assert.equal(again.changed, false);
});

test("a whole chain from its genesis, longer behind the fork, reconciles too", () => {
  const f = forked();
  const next = entry(f.a, 3, hashOf(f.removal), "device", device(f.d, "dd".repeat(32)));
  const r = coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added] }, [f.g, f.addB, f.removal, next], { reconcile: true });
  assert.deepEqual(r.entries.map(hashOf), [f.g, f.addB, f.removal, next].map(hashOf));
});

test("a lower branch, or a device taken off trying to come back, never replaces the cloud's", () => {
  const f = forked();
  const won = [f.g, f.addB, f.removal];
  // `b` was taken off at the fork; its branch loses there whatever it carries on with.
  assert.throws(() => coordinatePersonal(SUB, { entries: won }, [f.added], { reconcile: true }), conflict("lock_conflict"));
  const more = entry(f.b, 3, hashOf(f.added), "device", device(f.d, "dd".repeat(32)));
  assert.throws(() => coordinatePersonal(SUB, { entries: won }, [f.added, more], { reconcile: true }), conflict("lock_conflict"));
  // A branch hung off no entry the cloud keeps.
  const loose = entry(f.a, 2, "00".repeat(32), "device", device(f.d, "dd".repeat(32)));
  assert.throws(() => coordinatePersonal(SUB, { entries: won }, [loose], { reconcile: true }), conflict("lock_conflict"));
  // Entries of another person's log.
  const other = entry(f.a, 2, hashOf(f.addB), "device.remove", { key: f.b.id }, "mallory");
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added] }, [other], { reconcile: true }), conflict("lock_conflict"));
});

test("an entry the rules refuse, signed by a device not on the lock, is no branch that wins", () => {
  const f = forked();
  const stranger = key();
  const forged = entry(stranger, 2, hashOf(f.addB), "device.remove", { key: f.b.id });
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added] }, [forged], { reconcile: true }), conflict("lock_conflict"));
});

test("reconcile never crosses roots: another genesis is still lock_exists", () => {
  const f = forked();
  const other = entry(f.a, 0, null, "genesis", { sub: SUB, device: device(f.a, "ee".repeat(32)) });
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added] }, [other], { reconcile: true }), conflict("lock_exists"));
  // Nor does it start a lock where none is kept by anything but its own genesis.
  const r = coordinatePersonal(SUB, { entries: [] }, [f.g], { reconcile: true });
  assert.deepEqual(r.entries.map(hashOf), [hashOf(f.g)]);
});

/// Devices `a`, `b` and `c` on the lock, then `a` takes `b` off: `[g, addB, addC, removeB]`.
function revoked() {
  const a = key(), b = key(), c = key(), evil = key();
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  const addC = entry(a, 2, hashOf(addB), "device", device(c, "cc".repeat(32)));
  const removeB = entry(a, 3, hashOf(addC), "device.remove", { key: b.id });
  return { a, b, c, evil, g, addB, addC, removeB, kept: [g, addB, addC, removeB] };
}

test("a device taken off never comes back by a branch it signs from before its removal, whatever the fork choice says of it", () => {
  const r = revoked();
  const state = { entries: r.kept };
  // 1. b, taken off, signs at seq 2 a removal of a (a removal beats an addition at their parent).
  const killA = entry(r.b, 2, hashOf(r.addB), "device.remove", { key: r.a.id });
  assert.equal(personChain([...r.kept, killA], hashOf(r.g)).hashes.at(-1), hashOf(killA), "the fork choice alone would take it");
  assert.throws(() => coordinatePersonal(SUB, state, [killA], { reconcile: true }), conflict("lock_conflict"));
  // 2. b signs at seq 2 a device of its own, then takes itself off (so it is no longer revived by name).
  const addEvil = entry(r.b, 2, hashOf(r.addB), "device", device(r.evil, "ee".repeat(32)));
  const selfOff = entry(r.b, 3, hashOf(addEvil), "device.remove", { key: r.b.id });
  assert.throws(() => coordinatePersonal(SUB, state, [addEvil, selfOff], { reconcile: true }), conflict("lock_conflict"));
  // 3. on `[g, addB, removeB]`, b signs a removal of a at the very seq of its own removal.
  const short = [r.g, r.addB, entry(r.a, 2, hashOf(r.addB), "device.remove", { key: r.b.id })];
  const clash = entry(r.b, 2, hashOf(r.addB), "device.remove", { key: r.a.id });
  assert.throws(() => coordinatePersonal(SUB, { entries: short }, [clash], { reconcile: true }), conflict("lock_conflict"));
  assert.deepEqual(state.entries.map(hashOf), r.kept.map(hashOf), "the kept chain as it was");
});

test("a fork that brings back nobody taken off still settles: two additions, or the same removal on both branches", () => {
  const r = revoked();
  const d = key();
  // [g, addB, addC] kept; the other branch puts d on instead of c and takes b off: b is off on both.
  const kept = [r.g, r.addB, r.addC];
  const removeB = entry(r.a, 2, hashOf(r.addB), "device.remove", { key: r.b.id });
  const addD = entry(r.a, 3, hashOf(removeB), "device", device(d, "dd".repeat(32)));
  const win = personChain([...kept, removeB, addD], hashOf(r.g)).hashes;
  assert.equal(win.at(-1), hashOf(addD));
  const out = coordinatePersonal(SUB, { entries: kept }, [removeB, addD], { reconcile: true });
  assert.deepEqual(out.entries.map(hashOf), [r.g, r.addB, removeB, addD].map(hashOf));
  assert.deepEqual(coordinatePersonal(SUB, { entries: [] }, [r.g], { reconcile: true }).entries, [r.g]);
});

test("every sign_key a device said counts as taken off with it: a branch putting on a device with the one it said first comes back by none", () => {
  const a = key(), b = key(), x = key();
  const s1 = "ed25519:" + "51".repeat(32), s2 = "ed25519:" + "52".repeat(32);
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", { ...device(b, "bb".repeat(32)), sign_key: s1 });
  const again = entry(a, 2, hashOf(addB), "device", { ...device(b, "bb".repeat(32)), sign_key: s2 });
  const removeB = entry(a, 3, hashOf(again), "device.remove", { key: b.id });
  const kept = [g, addB, again, removeB];
  // a device of another key put on with b's first signer, from before b said its second
  const reuse = entry(a, 2, hashOf(addB), "device", { ...device(x, "cc".repeat(32)), sign_key: s1 });
  assert.equal(preservesRevocations(kept, [g, addB, reuse], hashOf), false, "its first sign_key is taken off too");
  assert.equal(preservesRevocations(kept, [g, addB, again, removeB, entry(a, 4, hashOf(removeB), "device", device(x, "cc".repeat(32)))], hashOf), true, "going on from it is no revival");
  // b itself said again with its first signer: refused by its key
  const back = entry(a, 2, hashOf(addB), "device", { ...device(b, "bb".repeat(32)), sign_key: s1 });
  assert.equal(preservesRevocations(kept, [g, addB, back], hashOf), false);
});

test("a person's lock of more than 256 KiB is one write: reconciled whole within the personal lock's own body limit", () => {
  const a = key(), b = key(), c = key();
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  const lose = entry(b, 2, hashOf(addB), "device", device(c, "cc".repeat(32)));
  const branch: PersonalEntry[] = [entry(a, 2, hashOf(addB), "device.remove", { key: b.id })];
  while (JSON.stringify(branch).length < 300 * 1024) {
    const last = branch.at(-1)!;
    branch.push(entry(a, last.seq + 1, hashOf(last), "web", { id: (branch.length.toString(16).padStart(4, "0")).repeat(16), label: "w".repeat(100), exp: 1000 + last.seq + 1 }));
  }
  assert.ok(branch.length < 1024 && JSON.stringify({ entries: branch, cas: true, reconcile: true }).length > 256 * 1024);
  const out = coordinatePersonal(SUB, { entries: [g, addB, lose] }, branch, { reconcile: true });
  assert.equal(out.entries.length, 2 + branch.length);
});

test("every web page the kept chain says taken off stays said so: a branch that drops a `web.remove` is refused, one keeping it before the fork settles", () => {
  const a = key(), b = key();
  const w1 = "77".repeat(32);
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  const web = entry(a, 2, hashOf(addB), "web", { id: w1, label: "w", exp: 1000 });
  const off = entry(a, 3, hashOf(web), "web.remove", { id: w1 });
  const kept = [g, addB, web, off];
  // a branch from before the page came, which wins at its parent (a removal), never says it taken off
  const removeB = entry(a, 2, hashOf(addB), "device.remove", { key: b.id });
  assert.equal(personChain([...kept, removeB], hashOf(g)).hashes.at(-1), hashOf(removeB), "the fork choice alone would take it");
  assert.equal(preservesRevocations(kept, [g, addB, removeB], hashOf), false);
  assert.throws(() => coordinatePersonal(SUB, { entries: kept }, [removeB], { reconcile: true }), conflict("lock_conflict"));
  // the page taken off before the fork: kept said so on both branches, the fork settles
  const web2 = entry(a, 1, hashOf(g), "web", { id: w1, label: "w", exp: 1000 });
  const off2 = entry(a, 2, hashOf(web2), "web.remove", { id: w1 });
  const addB2 = entry(a, 3, hashOf(off2), "device", device(b, "bb".repeat(32)));
  const removeB2 = entry(a, 3, hashOf(off2), "device.remove", { key: a.id });
  assert.equal(preservesRevocations([g, web2, off2, addB2], [g, web2, off2, removeB2], hashOf), true);
  // put on again after it was taken off: no longer said so (as the rules keep `removed_webs`)
  const again = entry(a, 4, hashOf(off), "web", { id: w1, label: "w", exp: 1000 });
  assert.equal(preservesRevocations([...kept, again], [g, addB, removeB], hashOf), true);
});

test("nothing taken off comes back by two changes of branch: a device on before the fork stays off as each branch must remove it, one put on after the fork never wins there again; the person putting it on again goes on", () => {
  const a = key(), b = key(), d = key(), e = key();
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  // b on before the fork: [g, addB, addD, removeB]
  const addD = entry(a, 2, hashOf(addB), "device", device(d, "dd".repeat(32)));
  const removeB = entry(a, 3, hashOf(addD), "device.remove", { key: b.id });
  const c0 = [g, addB, addD, removeB];
  const dropped = [g, addB, addD, entry(a, 3, hashOf(addD), "device", device(e, "ee".repeat(32)))];
  assert.equal(preservesRevocations(c0, dropped, hashOf), false, "a branch keeping b on is refused at the first step");
  const removeB1 = entry(a, 2, hashOf(addB), "device.remove", { key: b.id });
  const c1 = [g, addB, removeB1, entry(a, 3, hashOf(removeB1), "device", device(d, "dd".repeat(32)))];
  assert.equal(preservesRevocations(c0, c1, hashOf), true, "a branch removing b too may be taken");
  const evil = entry(b, 2, hashOf(addB), "device", device(e, "ee".repeat(32)));
  assert.equal(preservesRevocations(c1, [g, addB, evil], hashOf), false, "the second step, from the chain taken, still holds b off");
  assert.throws(() => coordinatePersonal(SUB, { entries: c1 }, [evil], { reconcile: true }), (x: unknown) => x instanceof PersonalLockRefused && x.status === 409);
  // b put on and taken off after the fork: the branch that beat it at g keeps beating it, whatever b signs after
  let tries = 0;
  for (;;) {
    const c = key(), bb = key();
    const addB2 = entry(a, 1, hashOf(g), "device", device(bb, "bb".repeat(32)));
    const removeB2 = entry(a, 2, hashOf(addB2), "device.remove", { key: bb.id });
    const addC = entry(a, 1, hashOf(g), "device", device(c, "cc".repeat(32)));
    tries++;
    if (personChain([g, addB2, removeB2, addC], hashOf(g)).hashes.at(-1) !== hashOf(addC)) continue;
    assert.equal(preservesRevocations([g, addB2, removeB2], [g, addC], hashOf), true, "the first step: b is on neither");
    const evil2 = entry(bb, 2, hashOf(addB2), "device", device(e, "ee".repeat(32)));
    const more = entry(bb, 3, hashOf(evil2), "device", device(key(), "ff".repeat(32)));
    assert.equal(personChain([g, addC, addB2, evil2, more], hashOf(g)).hashes.at(-1), hashOf(addC), "the second step loses at g");
    break;
  }
  assert.ok(tries < 100);
  // the person puts b on again on the chain itself: linear, as ever
  const back = entry(a, 4, hashOf(removeB), "device", device(b, "bb".repeat(32)));
  assert.equal(preservesRevocations(c0, [...c0, back], hashOf), true);
  assert.equal(coordinatePersonal(SUB, { entries: c0 }, [back]).entries.length, 5);
});
