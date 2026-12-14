// Approving a new device face to face (src/pair.ts, src/views/pair.ts): the exchange on its own, then a trusted device's
// core met by a new device over a stream of its own: the code it shows, typed right, signs the new device in; typed
// wrong, it says how many tries are left, and after PAIR_TRIES it signs nothing; turned away, nothing; its prompt
// closed, the code still signs it in; ended there, the new device is told why (not that it typed wrong); a credential
// for another device, nothing; a new device that dialled someone else (its idea of the other end not the trusted one's)
// cannot prove even the right code. The code is good for PAIR_WAIT_MS from when it is shown, wrong ones not putting it
// off; the new device hears its trusted devices end it while nothing is typed (turned away, too old, gone, silent past
// its time) and says why at once. Someone made a member since the lock was turned on is shown a code by an owner's
// device, and made a member as the code signs their device in. On the test clock, the trusted core's lock at a cloud
// that keeps chains.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { CoreError, HostError } from "../src/error.ts";
import { hooks } from "../src/core/execute.ts";
import { PAIR_TRIES, joinCanon, joinFieldsOf, macNewV2, macTrustedV2, pairCode, pairNonce, pairSession, pakeKeyV2, pakeKeys, pakeStart, rootsCanon, sameMac, typedCode } from "../src/pair.ts";
import { PAIR_PENDING_TABLE } from "../src/data.ts";
import { hex, utf8 } from "../src/util.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { Bridge, BridgeHost } from "../src/hosts/bridge.ts";
import { t } from "../src/i18n.ts";
import { type Entry, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { PersonalLock, checkChain } from "../src/personal-lock.ts";
import { Lock, TAKEN_MS, bindPerson, fold, held, inForceOf, keepToPerson, lockSeen, onBoundPerson, pairs, pendingHeld, putOnBound, read, signerOf } from "../src/views/lock.ts";
import { checkLock } from "../src/vault/lock-check.ts";
import { keep, PAIR_GRACE_MS, PAIR_WAIT_MS, PENDING_MS, type Duplex, personalBegin, served, serveTrusted, trying, tryOne } from "../src/views/pair.ts";
import { ME, PHONE, elsewhere, genesis, grant, pipe, rig, withoutMesh } from "./lock-rig.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { SqlError } from "../src/host-of.ts";
import type { FakeHost } from "../src/testing.ts";
import { Status, started, stationReplies } from "./station-fixture.ts";

const random = (b: Uint8Array) => {
  for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
};

test("the exchange: the same code and the same two ends make the same key; another code, or another end, does not", () => {
  const code = pairCode(random);
  assert.match(code, /^[0-9]{6}$/);
  assert.equal(typedCode(`${code.slice(0, 3)} ${code.slice(3)}`), code);
  assert.equal(typedCode("12345"), null);
  assert.equal(typedCode("12a456"), null);
  const session = pairSession("aa", "bb", ["ws"]);
  const n = pakeStart(code, session, random), tr = pakeStart(code, session, random);
  const kn = pakeKeys(n, tr.share, "new")!, kt = pakeKeys(tr, n.share, "trusted")!;
  assert.ok(sameMac(kn.mine, kt.theirs) && sameMac(kt.mine, kn.theirs), "the right code");
  const other = pakeStart(pairCode(random), session, random);
  assert.ok(!sameMac(pakeKeys(other, tr.share, "new")!.mine, pakeKeys(tr, other.share, "trusted")!.theirs), "another code");
  const elsewhere = pakeStart(code, pairSession("aa", "cc", ["ws"]), random);
  assert.ok(!sameMac(pakeKeys(elsewhere, tr.share, "new")!.mine, pakeKeys(tr, elsewhere.share, "trusted")!.theirs), "another end");
  assert.equal(pakeKeys(n, new Uint8Array(32), "new"), null, "the identity is no share");
});

/// `inLock`: the phone in the lock already (an app of s2's, as the genesis put it: its sign key, if any); `others`:
/// more devices the genesis puts in.
async function met(inLock?: { sign_key?: string }, others: Record<string, unknown>[] = [], before?: (host: FakeHost) => void) {
  const g = grant();
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME, [...(inLock ? [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8", ...inLock }] : []), ...others]) }), before);
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  /// An effect run on the core's clock, waited for.
  const run = async <A>(e: Effect.Effect<A, any>): Promise<{ ok: A } | { err: any }> => {
    const out: ({ ok: A } | { err: any })[] = [];
    r.core.inner.runner.fork(Effect.map(Effect.result(e), (x) => out.push(x._tag === "Success" ? { ok: x.success } : { err: x.failure })));
    await r.host.time.passUntil(5000, () => out.length !== 0);
    return out[0] ?? { err: "no answer" };
  };
  const hello = (credential = g.credential("ws", PHONE, "s2")) =>
    run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }), phone.next()));
  const prove = (code: string, trustedId = ME) => run(tryOne(r.core.inner, { id: trustedId, d: phone, workspaces: ["ws"] }, PHONE, code));
  return { ...r, g, prompts, phone, run, hello, prove };
}

test("a checked first admission accepts only its requested workspace and that workspace's vaults", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const next = m.phone.next.bind(m.phone);
  const scopedVault = { ws: "ws" };
  const device = {
    ...m.phone,
    next: () => Effect.map(next(), (message) => message?.t === "approved"
      ? { ...message, workspaces: ["ws", "other", "person:s2"], vaults: [scopedVault, { ws: "other" }], chains: { s2: [] }, pending: 1 }
      : message),
  };
  const result = await m.run(tryOne(m.core.inner, { id: ME, d: device, workspaces: ["ws"], first: "ws" }, PHONE, code));
  assert.deepEqual(result, { ok: { approved: { t: "approved", workspaces: ["ws"], vaults: [scopedVault] } } });
});

test("a checked first admission keeps the station wait notice for its workspace", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const pending = { id: "entry", state: "waiting", text: "Waiting for the station", stations: ["Station"] };
  const next = m.phone.next.bind(m.phone);
  const device = { ...m.phone, next: () => Effect.map(next(), (message) => message?.t === "approved" ? { ...message, pending } : message) };
  const result = await m.run(tryOne(m.core.inner, { id: ME, d: device, workspaces: ["ws"], first: "ws" }, PHONE, code));
  assert.deepEqual(result, { ok: { approved: { t: "approved", workspaces: ["ws"], vaults: [], pending } } });
});

test("a new device met face to face: the code the trusted device shows, typed right, signs it in", async () => {
  const m = await met();
  assert.deepEqual(await m.hello(), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const shown = (await m.prompts()).pairing;
  assert.equal(shown.length, 1);
  assert.equal(shown[0].device, PHONE);
  assert.equal(shown[0].name, "李二");
  assert.equal(shown[0].deviceText, "Pixel 8");
  assert.deepEqual(shown[0].workspaces.map((w: { id: string; name: string }) => [w.id, w.name]), [["ws", "W"]]);
  const done = await m.prove(shown[0].code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
  const entry = m.cloud.chains.get("ws")!.at(-1)!;
  assert.deepEqual(entry.body, { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) });
  assert.deepEqual((await m.prompts()).pairing, [], "no longer shown");
});

test("a trusted app still loading its signing key waits before answering a new device", async () => {
  const g = grant();
  const ready = Deferred.makeUnsafe<void>();
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME) }), (host) => {
    const read = host.secureGet!;
    host.secureGet = (key, opts) => key === Signer.KEY && !opts.user
      ? Effect.andThen(Deferred.await(ready), read.call(host, key, opts))
      : read.call(host, key, opts);
  });
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.ignore(Effect.andThen(
    phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", PHONE, "s2") }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }),
    Effect.map(phone.next(), (answer) => { answers.push(answer); }),
  )));
  await r.host.time.pass(500);
  assert.deepEqual(answers, [], "the device has not refused while its own key is still loading");
  Deferred.doneUnsafe(ready, Effect.void);
  await r.host.time.pass(1_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["ws"], v: 2 }]);
  assert.equal((await prompts()).pairing.length, 1);
});

test("a trusted app finishes pairing after its signing key loads, even when a stream read cannot be cancelled", async () => {
  const g = grant();
  const ready = Deferred.makeUnsafe<void>();
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME) }), (host) => {
    const read = host.secureGet!;
    host.secureGet = (key, opts) => key === Signer.KEY && !opts.user
      ? Effect.andThen(Deferred.await(ready), read.call(host, key, opts))
      : read.call(host, key, opts);
  });
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const [trusted, phone] = await pipe();
  // Native and binding reads continue in the host even if the effect waiting on them is interrupted.
  const uncancellable = { ...trusted, next: () => Effect.promise(() => Effect.runPromise(trusted.next())) };
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, uncancellable));
  await Effect.runPromise(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", PHONE, "s2") }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }));
  await r.host.time.pass(500);
  Deferred.doneUnsafe(ready, Effect.void);
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.map(phone.next(), (answer) => { answers.push(answer); }));
  await r.host.time.pass(1_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["ws"], v: 2 }]);
  const code = (await prompts()).pairing[0].code;
  const results: unknown[] = [];
  r.core.inner.runner.fork(Effect.map(Effect.result(tryOne(r.core.inner, { id: ME, d: phone, workspaces: ["ws"] }, PHONE, code)), (result) => { results.push(result); }));
  await r.host.time.pass(5_000);
  assert.equal(results.length, 1, "the verification exchange is not lost to a second in-flight read");
  assert.equal((results[0] as { _tag: string })._tag, "Success");
  assert.deepEqual(r.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
});

test("a new device goes away while the trusted app loads its key: no prompt remains", async () => {
  const g = grant();
  const ready = Deferred.makeUnsafe<void>();
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME) }), (host) => {
    const read = host.secureGet!;
    host.secureGet = (key, opts) => key === Signer.KEY && !opts.user
      ? Effect.andThen(Deferred.await(ready), read.call(host, key, opts))
      : read.call(host, key, opts);
  });
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const [trusted, phone] = await pipe();
  const finished: boolean[] = [];
  r.core.inner.runner.fork(Effect.map(serveTrusted(r.core.inner, PHONE, ME, trusted), () => { finished.push(true); }));
  await Effect.runPromise(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", PHONE, "s2") }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }));
  await r.host.time.pass(500);
  phone.close();
  await r.host.time.pass(500);
  assert.deepEqual(finished, [true], "the request stops when the connection closes");
  Deferred.doneUnsafe(ready, Effect.void);
  await r.host.time.pass(500);
  assert.deepEqual((await prompts()).pairing, []);
});

test("a trusted device whose newer lock is still being read waits before answering", async () => {
  const g = grant();
  const owner = elsewhere();
  let ownKey = "";
  const r = await rig((me) => {
    ownKey = me.id;
    return { ws: genesis("ws", owner, false, [], g.keys, ME, [{ id: "aa".repeat(32), sub: "s1", kind: "app", label: "owner", sign_key: owner.id }]) };
  });
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const added = next("ws", r.cloud.head("ws"), r.host.nowMs() / 1000, "device", { id: ME, sub: "s1", kind: "app", label: "this", sign_key: ownKey });
  const signed: Entry = { ...added, sig: { key: owner.id, alg: "Ed25519", sig: owner.signBytes(signedBytes(entryHash(added))) } };
  r.cloud.chains.set("ws", [...r.cloud.chains.get("ws")!, signed]);
  const release = r.host.hold("/v1/workspaces/ws/lock?after=0");
  const topic = { topic: "workspace", workspace: "ws" };
  r.core.inner.data.set(topic, { ...(r.core.inner.data.shared(topic) as object), lock: r.cloud.head("ws") });
  await r.host.time.pass(500);
  assert.ok(r.core.inner.scheduler.pending().some((s) => s.includes("lock/ws")), "the newer lock is being read");
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.ignore(Effect.andThen(
    phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", PHONE, "s1") }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }),
    Effect.map(phone.next(), (answer) => { answers.push(answer); }),
  )));
  await r.host.time.pass(500);
  assert.deepEqual(answers, [], "the old lock must not make the trusted device refuse prematurely");
  release();
  await r.host.time.pass(2_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["ws"], v: 2 }]);
  assert.equal((await prompts()).pairing.length, 1);
});

test("a newer lock changes who may approve: the old permission does not show a code", async () => {
  const m = await met();
  const signer = Effect.runSync(Signer.make(m.host));
  const added = signer.sign(next("ws", m.cloud.head("ws"), m.host.nowMs() / 1000, "device", {
    id: "ee".repeat(32), sub: "s2", kind: "app", label: "their first", sign_key: "ed25519:" + "22".repeat(32),
  }));
  m.cloud.chains.set("ws", [...m.cloud.chains.get("ws")!, added]);
  const release = m.host.hold("/v1/workspaces/ws/lock?after=0");
  const topic = { topic: "workspace", workspace: "ws" };
  m.core.inner.data.set(topic, { ...(m.core.inner.data.shared(topic) as object), lock: m.cloud.head("ws") });
  await m.host.time.pass(500);
  await Effect.runPromise(m.phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: m.g.credential("ws", PHONE, "s2") }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }));
  const answers: unknown[] = [];
  m.core.inner.runner.fork(Effect.map(m.phone.next(), (answer) => { answers.push(answer); }));
  await m.host.time.pass(500);
  assert.deepEqual(answers, [], "the old permission is not used while the newer lock is loading");
  release();
  await m.host.time.pass(2_000);
  assert.deepEqual(answers, [{ t: "no", error: "not_here" }]);
  assert.deepEqual((await m.prompts()).pairing, []);
});

test("a newer lock cannot be read: a permission from the old one does not show a code", async () => {
  const m = await met();
  const signer = Effect.runSync(Signer.make(m.host));
  const added = signer.sign(next("ws", m.cloud.head("ws"), m.host.nowMs() / 1000, "device", {
    id: "ee".repeat(32), sub: "s2", kind: "app", label: "their first", sign_key: "ed25519:" + "22".repeat(32),
  }));
  m.cloud.chains.set("ws", [...m.cloud.chains.get("ws")!, added]);
  stationReplies(m.host, (req) => (req.method === "GET" && req.url.includes("/v1/workspaces/ws/lock") ? new Status(503, { error: "unavailable" }) : m.cloud.reply(req)));
  const topic = { topic: "workspace", workspace: "ws" };
  m.core.inner.data.set(topic, { ...(m.core.inner.data.shared(topic) as object), lock: m.cloud.head("ws") });
  await m.host.time.pass(500);
  assert.deepEqual(await m.hello(), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual((await m.prompts()).pairing, []);
});

test("a read that succeeds but is still behind the known lock does not use old permission", async () => {
  const m = await met();
  const signer = Effect.runSync(Signer.make(m.host));
  const old = m.cloud.chains.get("ws")!;
  const added = signer.sign(next("ws", m.cloud.head("ws"), m.host.nowMs() / 1000, "device", {
    id: "ee".repeat(32), sub: "s2", kind: "app", label: "their first", sign_key: "ed25519:" + "22".repeat(32),
  }));
  m.cloud.chains.set("ws", [...old, added]);
  const newer = m.cloud.head("ws");
  m.cloud.chains.set("ws", old);
  const topic = { topic: "workspace", workspace: "ws" };
  m.core.inner.data.set(topic, { ...(m.core.inner.data.shared(topic) as object), lock: newer });
  await m.host.time.pass(500);
  assert.deepEqual(await m.hello(), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual((await m.prompts()).pairing, []);
});

// The real-station end-to-end's round 8 after round 7b's B lost its renewal (2026-11-12): the cloud, frozen while the
// stations forked, took B's entry as it came back (it appends at its head only) and refused the one B signed again
// after the head that won; the cloud's view went on naming B's entry, which B holds aside, and B never showed bob's
// first device a code.
test("the cloud's view names an entry this device holds aside (it lost the fork, the cloud appending at its head only): not a newer lock to wait for, the code shown", async () => {
  const old = elsewhere();
  const OLD = "dd".repeat(32);
  const m = await met(undefined, [{ id: OLD, sub: "s1", kind: "app", label: "old", sign_key: old.id }]);
  const signer = Effect.runSync(Signer.make(m.host));
  const g0 = m.cloud.chains.get("ws")![0]!;
  const after = { seq: 0, hash: entryHash(g0), genesis: entryHash(g0) };
  const at = m.host.nowMs() / 1000;
  // X: this device's entry, which lost; Y: the entry that won at its place (a removal of a device that signs).
  const X = signer.sign(next("ws", after, at, "device", { id: "ef".repeat(32), sub: "s1", kind: "web", label: "page" }));
  const Y = signer.sign(next("ws", after, at + 1, "device.remove", { id: OLD }));
  m.cloud.chains.set("ws", [g0, X]);
  m.core.inner.data.put("lock", "ws", { head: { seq: 1, hash: entryHash(Y), genesis: entryHash(g0) }, entries: [g0, Y], aside: [X] });
  const topic = { topic: "workspace", workspace: "ws" };
  m.core.inner.data.set(topic, { ...(m.core.inner.data.shared(topic) as object), lock: m.cloud.head("ws") });
  await m.host.time.pass(500);
  assert.deepEqual(held(m.core.inner, "ws")!.entries.map(entryHash), [g0, Y].map(entryHash), "Y held");
  assert.deepEqual(await m.hello(), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  assert.equal((await m.prompts()).pairing.length, 1);
});

test("one workspace's lock is updating: another ready workspace can show a code immediately", async () => {
  const g = grant();
  const r = await rig((me) => ({
    ws: genesis("ws", me, true, [], g.keys, ME),
    w2: genesis("w2", me, true, [], g.keys, ME),
  }));
  await r.watch({ topic: "lock", workspace: "ws" });
  await r.watch({ topic: "lock", workspace: "w2" });
  const signer = Effect.runSync(Signer.make(r.host));
  const added = signer.sign(next("w2", r.cloud.head("w2"), r.host.nowMs() / 1000, "member", { sub: "s3", email: "s3@x.com", role: "member" }));
  r.cloud.chains.set("w2", [...r.cloud.chains.get("w2")!, added]);
  const release = r.host.hold("/v1/workspaces/w2/lock?after=0");
  const topic = { topic: "workspace", workspace: "w2" };
  r.core.inner.data.set(topic, { ...(r.core.inner.data.shared(topic) as object), lock: r.cloud.head("w2") });
  await r.host.time.pass(500);
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.ignore(Effect.andThen(
    phone.send({ t: "hello", v: 1, workspaces: ["ws", "w2"].map((ws) => ({ ws, credential: g.credential(ws, PHONE, "s2") })), kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }),
    Effect.map(phone.next(), (answer) => { answers.push(answer); }),
  )));
  await r.host.time.pass(1_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["ws"], v: 2 }]);
  release();
});

test("two workspaces are updating: the first ready one can show a code without waiting for the other", async () => {
  const g = grant();
  const owner = elsewhere();
  let ownKey = "";
  const r = await rig((me) => {
    ownKey = me.id;
    return Object.fromEntries(["ws", "w2"].map((ws) => [
      ws, genesis(ws, owner, false, [], g.keys, ME, [{ id: "aa".repeat(32), sub: "s1", kind: "app", label: "owner", sign_key: owner.id }]),
    ]));
  });
  for (const ws of ["ws", "w2"]) await r.watch({ topic: "lock", workspace: ws });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const releases = ["ws", "w2"].map((ws) => {
    const added = next(ws, r.cloud.head(ws), r.host.nowMs() / 1000, "device", { id: ME, sub: "s1", kind: "app", label: "this", sign_key: ownKey });
    const signed: Entry = { ...added, sig: { key: owner.id, alg: "Ed25519", sig: owner.signBytes(signedBytes(entryHash(added))) } };
    r.cloud.chains.set(ws, [...r.cloud.chains.get(ws)!, signed]);
    const release = r.host.hold(`/v1/workspaces/${ws}/lock?after=0`);
    const topic = { topic: "workspace", workspace: ws };
    r.core.inner.data.set(topic, { ...(r.core.inner.data.shared(topic) as object), lock: r.cloud.head(ws) });
    return release;
  });
  await r.host.time.pass(500);
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.ignore(Effect.andThen(
    phone.send({ t: "hello", v: 1, workspaces: ["ws", "w2"].map((ws) => ({ ws, credential: g.credential(ws, PHONE, "s1") })), kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }),
    Effect.map(phone.next(), (answer) => { answers.push(answer); }),
  )));
  await r.host.time.pass(500);
  assert.deepEqual(answers, []);
  releases[0]!();
  await r.host.time.pass(2_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["ws"], v: 2 }]);
  const shown = (await prompts()).pairing;
  assert.equal(shown.length, 1);
  const results: unknown[] = [];
  r.core.inner.runner.fork(Effect.map(Effect.result(tryOne(r.core.inner, { id: ME, d: phone, workspaces: ["ws"] }, PHONE, shown[0].code)), (result) => { results.push(result); }));
  await r.host.time.pass(5_000);
  assert.equal((results[0] as { _tag: string })._tag, "Success");
  assert.deepEqual(r.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
  releases[1]!();
});

test("an updated lock without permission does not stop waiting for another workspace", async () => {
  const g = grant();
  const owner = elsewhere();
  let ownKey = "";
  const r = await rig((me) => {
    ownKey = me.id;
    return Object.fromEntries(["ws", "w2"].map((ws) => [
      ws, genesis(ws, owner, false, [], g.keys, ME, [{ id: "aa".repeat(32), sub: "s1", kind: "app", label: "owner", sign_key: owner.id }]),
    ]));
  });
  for (const ws of ["ws", "w2"]) await r.watch({ topic: "lock", workspace: ws });
  const releases = ["ws", "w2"].map((ws) => {
    const body = ws === "ws" ? { sub: "s3", email: "s3@x.com", role: "member" } : { id: ME, sub: "s1", kind: "app", label: "this", sign_key: ownKey };
    const added = next(ws, r.cloud.head(ws), r.host.nowMs() / 1000, ws === "ws" ? "member" : "device", body);
    const signed: Entry = { ...added, sig: { key: owner.id, alg: "Ed25519", sig: owner.signBytes(signedBytes(entryHash(added))) } };
    r.cloud.chains.set(ws, [...r.cloud.chains.get(ws)!, signed]);
    const release = r.host.hold(`/v1/workspaces/${ws}/lock?after=0`);
    const topic = { topic: "workspace", workspace: ws };
    r.core.inner.data.set(topic, { ...(r.core.inner.data.shared(topic) as object), lock: r.cloud.head(ws) });
    return release;
  });
  await r.host.time.pass(500);
  const [trusted, phone] = await pipe();
  r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
  const answers: unknown[] = [];
  r.core.inner.runner.fork(Effect.ignore(Effect.andThen(
    phone.send({ t: "hello", v: 1, workspaces: ["ws", "w2"].map((ws) => ({ ws, credential: g.credential(ws, PHONE, "s1") })), kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }),
    Effect.map(phone.next(), (answer) => { answers.push(answer); }),
  )));
  await r.host.time.pass(500);
  releases[0]!();
  await r.host.time.pass(2_000);
  assert.deepEqual(answers, []);
  releases[1]!();
  await r.host.time.pass(2_000);
  assert.deepEqual(answers, [{ t: "code", workspaces: ["w2"], v: 2 }]);
});

test("the owner approves a member's first device that signs, not a later one: that one the member approves from a device of their own", async () => {
  // One the owner (or an admin) puts in for a person who has one of their own already would be no one's, signing
  // nothing (lock-check.ts Device `own`): this device offers no code for it.
  const m = await met(undefined, [{ id: "ee".repeat(32), sub: "s2", kind: "app", label: "laptop", sign_key: "ed25519:" + "22".repeat(32) }]);
  assert.deepEqual(await m.hello(), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual((await m.prompts()).pairing, []);
  assert.deepEqual(m.cloud.posted, []);
  // Their web page only (it signs nothing): the first that signs is still the owner's to approve.
  const n = await met(undefined, [{ id: "ee".repeat(32), sub: "s2", kind: "web", label: "Chrome", exp: 1000 + 86400 }]);
  assert.deepEqual(await n.hello(), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
});

test("someone made a member after the lock was turned on: an owner's device shows a code, and the code typed makes them a member as it signs their device in", async () => {
  // In the workspace at the cloud, in no entry of the lock: their credential is all that says so.
  const m = await met();
  assert.deepEqual(await m.hello(m.g.credential("ws", PHONE, "s3")), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const shown = (await m.prompts()).pairing;
  assert.deepEqual(shown.map((p: { name: string; email: string; device: string }) => [p.name, p.email, p.device]), [["s3", "s3@x.com", PHONE]]);
  assert.equal(shown[0].deviceText, "Pixel 8（还没加入「W」的安全模式，批准后以成员身份加入）", "who gives the code is told it lets someone new in");
  assert.equal(m.cloud.posted.length, 0, "nothing signed before the code is typed");
  const done = await m.prove(shown[0].code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "member", undefined], ["ws", "device", PHONE]]);
  const chain = m.cloud.chains.get("ws")!;
  assert.deepEqual(chain.at(-2)!.body, { sub: "s3", email: "s3@x.com", role: "member" });
  assert.deepEqual(chain.at(-1)!.body, { id: PHONE, sub: "s3", kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) });
  // As the stations take it: theirs, and a device of their own that signs (the next they approve themselves).
  const lock = checkLock(chain, m.host.nowMs() / 1000);
  assert.equal(lock.members.get("s3"), "member");
  assert.equal(lock.devices.get(PHONE)?.own, true);
  assert.ok(lock.signed.has("s3"));
});

test("their code typed wrong, or turned away: not made a member either", async () => {
  const m = await met();
  await m.hello(m.g.credential("ws", PHONE, "s3"));
  const code = (await m.prompts()).pairing[0].code;
  assert.deepEqual(await m.prove(code === "222222" ? "333333" : "222222"), { ok: { left: PAIR_TRIES - 1 } });
  await m.ask("lockPrompt.deny", { device: PHONE });
  assert.deepEqual(await m.run(m.phone.next()), { ok: { t: "no", error: "denied" } });
  assert.deepEqual(m.cloud.posted, []);
});

test("made a member by a person approving them, the lock says member whatever the cloud calls them: it lowers roles and raises none", async () => {
  const m = await met();
  assert.deepEqual(await m.hello(m.g.credential("ws", PHONE, "s3", 4102444800, "admin")), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const done = await m.prove((await m.prompts()).pairing[0].code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.equal(checkLock(m.cloud.chains.get("ws")!, m.host.nowMs() / 1000).members.get("s3"), "member");
});

test("the lock has heard of them by the time the code is typed (another device got there first): only their device is signed", async () => {
  const m = await met();
  await m.hello(m.g.credential("ws", PHONE, "s3"));
  const code = (await m.prompts()).pairing[0].code;
  const chain = m.cloud.chains.get("ws")!;
  const signer = Effect.runSync(Signer.make(m.host));
  m.cloud.chains.set("ws", [...chain, signer.sign(next("ws", m.cloud.head("ws"), m.host.nowMs() / 1000, "member", { sub: "s3", email: "s3@x.com", role: "admin" }))]);
  const done = await m.prove(code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.kind, p.id]), [["device", PHONE]]);
  assert.equal(checkLock(m.cloud.chains.get("ws")!, m.host.nowMs() / 1000).members.get("s3"), "admin", "left as they are");
});

test("their being made a member refused: their device is not signed in, and the new device is told why", async () => {
  const m = await met();
  await m.hello(m.g.credential("ws", PHONE, "s3"));
  const code = (await m.prompts()).pairing[0].code;
  stationReplies(m.host, (req) => (req.method === "POST" && req.url.includes("/lock") ? new Status(409, { error: "lock_refused" }) : m.cloud.reply(req)));
  const done = await m.prove(code);
  assert.ok("err" in done && done.err.code === "pair_unsigned", JSON.stringify(done));
  assert.deepEqual(m.cloud.posted, []);
  assert.equal(m.cloud.chains.get("ws")!.length, 1);
});

test("someone the lock has not heard of: a member's device shows no code, nor does a credential for no one", async () => {
  // A device of an ordinary member's, that signs: it approves only its own person's.
  const g = grant();
  const owner = elsewhere();
  const r = await rig((me) => ({ ws: genesis("ws", owner, false, [], g.keys, ME, [{ id: "aa".repeat(32), sub: "s1", kind: "app", label: "theirs", sign_key: owner.id }, { id: ME, sub: "s2", kind: "app", label: "this", sign_key: me.id }]) }));
  await r.watch({ topic: "lock", workspace: "ws" });
  const prompts = await r.watch({ topic: "lockPrompts" });
  const asks = async (credential: string) => {
    const [trusted, phone] = await pipe();
    r.core.inner.runner.fork(serveTrusted(r.core.inner, PHONE, ME, trusted));
    await Effect.runPromise(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }));
    const out: unknown[] = [];
    r.core.inner.runner.fork(Effect.map(phone.next(), (x) => out.push(x)));
    await r.host.time.passUntil(5000, () => out.length !== 0);
    return out[0];
  };
  assert.deepEqual(await asks(g.credential("ws", PHONE, "s3")), { t: "no", error: "not_here" });
  assert.deepEqual((await prompts()).pairing, []);

  const m = await met();
  assert.deepEqual(await m.hello(m.g.credential("ws", PHONE, "")), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual(m.cloud.posted, []);
});

test("typed wrong: tries left said, the right one still signs it in; PAIR_TRIES wrong ones, nothing", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const wrong = code === "222222" ? "333333" : "222222";
  assert.deepEqual(await m.prove(wrong), { ok: { left: PAIR_TRIES - 1 } });
  const done = await m.prove(code);
  assert.ok("ok" in done && "approved" in done.ok);

  const n = await met();
  await n.hello();
  const theirs = (await n.prompts()).pairing[0].code;
  const bad = theirs === "222222" ? "333333" : "222222";
  for (let i = 1; i < PAIR_TRIES; i++) assert.deepEqual(await n.prove(bad), { ok: { left: PAIR_TRIES - i } });
  assert.ok("err" in (await n.prove(bad)), "out of tries");
  assert.deepEqual(n.cloud.posted, []);
  assert.deepEqual((await n.prompts()).pairing, []);
});

test("turned away on the trusted device, or a credential for another device: nothing signed", async () => {
  const m = await met();
  await m.hello();
  await m.ask("lockPrompt.deny", { device: PHONE });
  assert.deepEqual(await m.run(m.phone.next()), { ok: { t: "no", error: "denied" } });
  assert.deepEqual(m.cloud.posted, []);

  const n = await met();
  assert.deepEqual(await n.hello(n.g.credential("ws", "ef".repeat(32), "s2")), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual((await n.prompts()).pairing, []);
});

test("its prompt closed on the trusted device (the code read): no longer shown there, and the code typed still signs it in", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  await m.ask("lockPrompt.hide", { device: PHONE });
  assert.deepEqual((await m.prompts()).pairing, [], "no longer shown");
  const done = await m.prove(code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
});

test("ended on the trusted device, the new device is told why: turned away there, out of tries, the code too old", async () => {
  const why = (r: { ok: unknown } | { err: any }) => ("err" in r ? r.err.code : JSON.stringify(r.ok));
  const denied = await met();
  await denied.hello();
  const code = (await denied.prompts()).pairing[0].code;
  await denied.ask("lockPrompt.deny", { device: PHONE });
  assert.equal(why(await denied.prove(code)), "pair_denied", "turned away, the right code is no use");

  const tried = await met();
  await tried.hello();
  const theirs = (await tried.prompts()).pairing[0].code;
  const bad = theirs === "222222" ? "333333" : "222222";
  for (let i = 1; i < PAIR_TRIES; i++) await tried.prove(bad);
  assert.equal(why(await tried.prove(bad)), "pair_tries");

  const late = await met();
  await late.hello();
  const old = (await late.prompts()).pairing[0].code;
  await late.host.time.pass(PAIR_WAIT_MS + 1_000);
  assert.deepEqual((await late.prompts()).pairing, [], "no longer shown");
  assert.equal(why(await late.prove(old)), "pair_late");
  assert.deepEqual([denied.cloud.posted, tried.cloud.posted, late.cloud.posted], [[], [], []]);
});

test("the code is good until a set time, said where it is shown; wrong codes typed do not put it off", async () => {
  const m = await met();
  const start = m.host.nowMs();
  await m.hello();
  const shown = (await m.prompts()).pairing[0];
  assert.ok(shown.until >= start + PAIR_WAIT_MS && shown.until <= start + PAIR_WAIT_MS + 1_000, String(shown.until - start));
  assert.match(shown.untilText, /\d\d:\d\d/);
  const bad = shown.code === "222222" ? "333333" : "222222";
  await m.host.time.pass(PAIR_WAIT_MS - 60_000);
  assert.deepEqual(await m.prove(bad), { ok: { left: PAIR_TRIES - 1 } });
  await m.host.time.pass(61_000);
  assert.deepEqual((await m.prompts()).pairing, [], "too old, a wrong code typed a minute before or not");
  assert.equal("err" in (await m.prove(shown.code)) ? "ended" : "approved", "ended");
  assert.deepEqual(m.cloud.posted, []);
});

/// Feed the app bridge a native wall clock with sub-millisecond precision.
function useFractionalAppClock(host: { nowMs(): number }) {
  const now = host.nowMs.bind(host);
  const bridge = new BridgeHost(new Bridge({ now: () => now() + 0.439 } as never), "", false);
  host.nowMs = () => bridge.nowMs();
}

test("a trusted device can show a pairing code when its clock has fractional milliseconds", async () => {
  const m = await met();
  useFractionalAppClock(m.host);
  await m.hello();
  const shown = (await m.prompts()).pairing[0];
  assert.match(shown.code, /^[0-9]{6}$/);
  assert.ok(Number.isInteger(shown.until), "the prompt's expiry can be read by the app");
});

test("a new device can show the pairing prompt when its clock has fractional milliseconds", async () => {
  const r = await rig(() => ({ ws: genesis("ws", elsewhere(), true, [], grant().keys, "ef".repeat(32)) }));
  const lock = await r.watch({ topic: "lock", workspace: "ws" });
  useFractionalAppClock(r.host);
  const [, phone] = await pipe();
  keep(r.core.inner, trying(r.core.inner, ["ws"]), PHONE, phone, ["ws"]);
  const shown = await lock();
  assert.equal(shown.me.waiting, true);
  assert.equal(shown.me.pair.state, "code");
  assert.ok(Number.isInteger(shown.me.pair.until), "the waiting page's expiry can be read by the app");
});

test("the new device hears its trusted device end it while nothing is typed, and says why at once", async () => {
  const mine = (m: { core: { inner: any } }) => pairs.mine(m.core.inner, "ws");
  // turned away there
  const denied = await met();
  await denied.hello();
  const y = trying(denied.core.inner, ["ws"]);
  keep(denied.core.inner, y, ME, denied.phone, ["ws"]);
  assert.equal(mine(denied).state, "code");
  assert.match(mine(denied).untilText, /\d\d:\d\d/);
  await denied.ask("lockPrompt.deny", { device: PHONE });
  await denied.host.time.pass(10);
  assert.deepEqual([mine(denied).state, mine(denied).error], ["failed", t("core-misc.lock.pairDenied")]);

  // its code too old
  const late = await met();
  await late.hello();
  keep(late.core.inner, trying(late.core.inner, ["ws"]), ME, late.phone, ["ws"]);
  await late.host.time.pass(PAIR_WAIT_MS + 1_000);
  assert.deepEqual([mine(late).state, mine(late).error], ["failed", t("core-misc.lock.pairLate")]);

  // gone without a word; silent past its time (the connection lost, the app put away)
  const r = await met();
  const [gone, goneHere] = await pipe();
  const [, silentHere] = await pipe();
  const two = trying(r.core.inner, ["ws"]);
  keep(r.core.inner, two, "aa".repeat(32), goneHere, ["ws"]);
  keep(r.core.inner, two, "bb".repeat(32), silentHere, ["ws"]);
  gone.close();
  await r.host.time.pass(10);
  assert.deepEqual([mine(r).state, mine(r).devices], ["code", 1], "one still shows a code");
  await r.host.time.pass(PAIR_WAIT_MS + PAIR_GRACE_MS);
  assert.deepEqual([mine(r).state, mine(r).error], ["failed", t("core-misc.lock.pairLate")]);
  assert.equal(mine(r).untilText, undefined);
});

test("a trusted device kept by the new device: the code typed through it still signs it in, a wrong one says what is left", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const kept = keep(m.core.inner, trying(m.core.inner, ["ws"]), ME, m.phone, ["ws"]);
  const bad = code === "222222" ? "333333" : "222222";
  assert.deepEqual(await m.run(tryOne(m.core.inner, kept, PHONE, bad)), { ok: { left: PAIR_TRIES - 1 } });
  const done = await m.run(tryOne(m.core.inner, kept, PHONE, code));
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
});

test("approved but signed in nowhere (the trusted device's key not read back): no approval, and the new device is told why", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  m.host.secureGet = () => Effect.fail(new HostError("the keystore said no"));
  const done = await m.prove(code);
  assert.ok("err" in done && done.err.code === "pair_unsigned", JSON.stringify(done));
  // What the keystore said is its own: what kind of failure it was is told.
  assert.match(done.err.message, /此设备上的操作失败/);
  assert.deepEqual(m.cloud.posted, []);
});

test("an app in the lock that does not sign (let in before it kept a key) is made one that signs, as a new one is approved", async () => {
  const m = await met({});
  assert.deepEqual(await m.hello(), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const done = await m.prove((await m.prompts()).pairing[0].code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
  assert.deepEqual(m.cloud.chains.get("ws")!.at(-1)!.body, { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) });
  // One that signs with the key it brings: nothing to approve. Its credential another person's: not here either.
  const same = await met({ sign_key: "ed25519:" + "11".repeat(32) });
  assert.deepEqual(await same.hello(), { ok: { t: "no", error: "not_here" } });
  const theirs = await met({});
  assert.deepEqual(await theirs.hello(theirs.g.credential("ws", PHONE, "s1")), { ok: { t: "no", error: "not_here" } });
  assert.deepEqual([same.cloud.posted, theirs.cloud.posted], [[], []]);
});

test("a web page whose approval ran out is approved again face to face, as a new one is", async () => {
  const m = await met({ kind: "web", exp: 2000 } as never);
  assert.deepEqual(await m.hello(m.g.credential("ws", PHONE, "s2")), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const done = await m.prove((await m.prompts()).pairing[0].code);
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
});

test("a new device that dialled someone else cannot prove even the right code to the trusted one", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  // Its idea of the other end is not the trusted device's (a relay between them, a false lock).
  assert.deepEqual(await m.prove(code, "ef".repeat(32)), { ok: { left: PAIR_TRIES - 1 } });
  assert.deepEqual(m.cloud.posted, []);
});

/// A trusted device's core serving a new device's connection (`served`) whose credential is for another device (told
/// it is not here, and the exchange ends), over a stream that says what is done to it: the acknowledgement of what it
/// sent held until `ack` is told; `finishFails`, the stream fails to finish.
async function servedAlone(finishFails: boolean) {
  const g = grant();
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME) }));
  await r.watch({ topic: "lock", workspace: "ws" });
  r.core.inner.meshNow = () => ({ deviceId: () => ME }) as never;
  const said: string[] = [];
  const acked = Deferred.makeUnsafe<number | null>();
  const hello = utf8(`${JSON.stringify({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", "someone-else", "s2") }], kind: "web", label: "Chrome", sign_key: null })}\n`);
  let heard = false;
  const stream = {
    read: () => (heard ? Effect.never : Effect.sync(() => ((heard = true), hello))),
    write: (b: Uint8Array) => Effect.sync(() => void said.push(`write ${new TextDecoder().decode(b).trim()}`)),
    finish: () => (finishFails ? Effect.andThen(Effect.sync(() => void said.push("finish failed")), Effect.fail(new HostError("gone"))) : Effect.sync(() => void said.push("finish"))),
    stopped: () => Effect.andThen(Effect.sync(() => void said.push("waits")), Effect.tap(Deferred.await(acked), () => Effect.sync(() => void said.push("acknowledged")))),
    reset: (code: number) => void said.push(`reset ${code}`),
  };
  const connection = { remoteId: () => PHONE, acceptBi: () => Effect.succeed(stream), close: (code: number, why: string) => void said.push(`close ${code} ${why}`) };
  served(r.core.inner, connection as never);
  const until = async (f: () => boolean) => {
    await r.host.time.passUntil(500, () => f());
    await r.host.time.pass(10);
  };
  return { said, until, ack: () => Deferred.doneUnsafe(acked, Effect.succeed(null)) };
}

test("the trusted device's last word to a new device is taken before its connection ends: closed only once what it sent is acknowledged; its stream failing to finish, closed at once", async () => {
  const no = `write ${JSON.stringify({ t: "no", error: "not_here" })}`;
  const s = await servedAlone(false);
  await s.until(() => s.said.includes("waits"));
  // (its last word sent, not yet acknowledged: the connection still up)
  assert.deepEqual(s.said, [no, "finish", "waits"]);
  s.ack();
  await s.until(() => s.said.some((x) => x.startsWith("close")));
  assert.deepEqual(s.said, [no, "finish", "waits", "acknowledged", "close 0 done"]);
  const f = await servedAlone(true);
  await f.until(() => f.said.some((x) => x.startsWith("close")));
  assert.deepEqual(f.said, [no, "finish failed", "close 0 done"]);
});

test("a device joins its person's own lock face to face: the code shown on a device on it lets it in, nothing else does", async () => {
  const m = await met();
  const inner = m.core.inner;
  // A lock this device is on, at a cloud of the test's; the new device's key comes in its hello.
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      const adding = (body as { entries: Entry[] }).entries;
      kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries, ...adding];
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  await m.run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  assert.equal(personal.standing("s1"), "member");

  // A second connection (the rig's first is taken by a workspace's hello elsewhere): asked into the lock.
  const [trusted, phone] = await pipe();
  inner.runner.fork(serveTrusted(inner, PHONE, ME, trusted));
  const KEY = `ed25519:${"11".repeat(32)}`;
  // (an account this device is not on the lock of asked too: only those it can let in to are said)
  let asked = 0;
  const reading = m.host.secureGet!;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => {
    if (o.user) asked++;
    return reading.call(m.host, k, o);
  };
  const said = await m.run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [], kind: "app", label: "Pixel 8", sign_key: null, personal: { subs: ["s1", "someone-else"], key: KEY } }), phone.next()));
  assert.deepEqual(said, { ok: { t: "code", workspaces: ["person:s1"], v: 2 } });
  assert.equal(asked, 0, "nobody asked as the code is shown");
  const shown = (await m.prompts()).pairing.find((p: { device: string }) => p.device === PHONE);
  assert.match(shown.code, /^[0-9]{6}$/);
  const met2 = { id: ME, d: phone, workspaces: ["person:s1"] };
  const wrong = shown.code === "000000" ? "000001" : "000000";
  assert.deepEqual(await m.run(tryOne(inner, met2, PHONE, wrong)), { ok: { left: PAIR_TRIES - 1 } });
  assert.equal(personal.chain("s1")!.devices.has(KEY), false, "a wrong code lets nobody in");
  assert.equal(asked, 0, "nor as a code is typed wrong");
  const right = await m.run(tryOne(inner, met2, PHONE, shown.code)) as { ok: { approved: { chains: Record<string, Entry[]> } } };
  assert.equal(personal.chain("s1")!.devices.has(KEY), true);
  assert.equal(asked, 1, "asked once, as the code typed right lets it in");
  assert.equal(checkChain(right.ok.approved.chains.s1!, "s1")!.devices.has(KEY), true, "it brings the whole lock to pin");
});

/// A device on its person's own lock (`s1`, as test above), serving a new device asking into it over a connection of its
/// own: what reads the key there is the test's (`unseal`), and the new device's end of it.
/// `inWs`: the new device asks into workspace `ws` too, as s1's (its chain lets it in by its own entry).
async function ownLockServed(unseal: (read: () => Effect.Effect<Uint8Array | null, HostError>) => Effect.Effect<Uint8Array | null, HostError>, inWs = false, before?: (host: FakeHost) => void) {
  const m = await met(undefined, [], before);
  const inner = m.core.inner;
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      const adding = (body as { entries: Entry[] }).entries;
      kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries, ...adding];
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  let begun = false;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => {
    if (!o.user) return lockedGet!.call(m.host, k, o);
    const read = () => Effect.succeed(sealed.get(k) ?? null);
    return begun ? unseal(read) : read();
  };
  inner.adb.personal = () => personal;
  await m.run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  begun = true;
  const [trusted, phone] = await pipe();
  inner.runner.fork(serveTrusted(inner, PHONE, ME, trusted));
  const KEY = `ed25519:${"11".repeat(32)}`;
  const workspaces = inWs ? [{ ws: "ws", credential: m.g.credential("ws", PHONE, "s1") }] : [];
  const SIGN = "ed25519:" + "22".repeat(32);
  const code = await m.run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces, kind: "app", label: "Pixel 8", sign_key: inWs ? SIGN : null, personal: { subs: ["s1"], key: KEY } }), phone.next()));
  const shown = (await m.prompts()).pairing.find((p: { device: string }) => p.device === PHONE);
  const where = "ok" in code ? (code.ok as { workspaces: string[] }).workspaces : [];
  return { m, inner, personal, phone, trusted, KEY, SIGN, shown, where, code: shown.code as string, met: { id: ME, d: phone, workspaces: where } };
}

test("the person turns their prompt down, or the app is not in front as it comes up, on the device showing the code: the code still good, that try not counted, the same code typed again lets it in", async () => {
  const said: string[] = ["user_cancelled", "not_in_front"];
  const o = await ownLockServed((read) => {
    const no = said.shift();
    return no === undefined ? read() : Effect.fail(new HostError(no));
  });
  let asking = 0;
  const onAsking = () => void asking++;
  assert.deepEqual(await o.m.run(tryOne(o.inner, o.met, PHONE, o.code, Infinity, onAsking)), { ok: { left: PAIR_TRIES, retryError: t("core-misc.lock.pairRetryCancelledKept") } });
  assert.equal(asking, 1, "the new device told its person is asked there");
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), false);
  assert.equal((await o.m.prompts()).pairing.filter((p: { device: string }) => p.device === PHONE).length, 1, "the code still shown");
  assert.deepEqual(await o.m.run(tryOne(o.inner, o.met, PHONE, o.code, Infinity, onAsking)), { ok: { left: PAIR_TRIES, retryError: t("core-misc.lock.pairRetryAwayKept") } });
  const right = await o.m.run(tryOne(o.inner, o.met, PHONE, o.code, Infinity, onAsking));
  assert.ok("ok" in right && "approved" in right.ok, JSON.stringify(right));
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
  assert.equal(asking, 3);
});

test("the person takes 40 s to get through the prompt on the device showing the code: the new device, told it asks them, waits for it and is let in", async () => {
  const o = await ownLockServed((read) => Effect.andThen(Effect.sleep(40_000), read()));
  let asking = 0;
  const out: unknown[] = [];
  o.inner.runner.fork(Effect.map(Effect.result(tryOne(o.inner, o.met, PHONE, o.code, Infinity, () => void asking++)), (r) => out.push(r)));
  await o.m.host.time.passUntil(30_000, () => false);
  assert.ok(asking >= 1, "asking said as the code is proved, and again while it asks");
  assert.deepEqual(out, [], "still waited for past PAIR_PROVE_MS");
  await o.m.host.time.passUntil(60_000, () => out.length !== 0);
  assert.equal((out[0] as { _tag: string })?._tag, "Success", JSON.stringify(out));
  assert.ok("approved" in (out[0] as { success: object }).success);
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
});

test("while the device showing the code asks its person, the new device's page says where to look; once it is through, it is let in", async () => {
  const o = await ownLockServed((read) => Effect.andThen(Effect.sleep(40_000), read()));
  // (this core as the new device too: its try met the trusted device on that connection, its own id the new one's)
  const y = trying(o.inner, ["person:s1"]);
  keep(o.inner, y, ME, o.phone, ["person:s1"]);
  o.inner.mesh = () => withoutMesh(PHONE);
  const out: unknown[] = [];
  o.inner.runner.fork(Effect.map(Effect.result(pairs.run(o.inner, "pairCode", "ws", { code: o.code })), (r) => out.push(r)));
  await o.m.host.time.passUntil(30_000, () => false);
  assert.equal(pairs.mine(o.inner, "person:s1")?.state, "checking");
  assert.equal(pairs.mine(o.inner, "person:s1")?.checkingText, t("core-misc.lock.pairConfirming"));
  await o.m.host.time.passUntil(60_000, () => out.length !== 0);
  assert.equal(pairs.mine(o.inner, "person:s1")?.checkingText, undefined);
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
});

test("one code for all of it: a new device of the person's asking into their own lock and into a workspace whose chain lets it in by its own entry is let into both, the person asked once", async () => {
  let asked = 0;
  const o = await ownLockServed((read) => Effect.andThen(Effect.sync(() => void asked++), read()), true);
  assert.deepEqual(o.where, ["ws", "person:s1"], "the code shown for both");
  assert.deepEqual(o.shown.workspaces.map((w: { id: string }) => w.id), ["ws"], "the prompt names the workspace once");
  const done = await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.deepEqual([...(done.ok as { approved: { workspaces: string[] } }).approved.workspaces].sort(), ["person:s1", "ws"]);
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true, "on their own lock");
  const entry = o.m.cloud.chains.get("ws")!.find((e) => e.kind === "device" && (e.body as { id?: string }).id === PHONE);
  assert.deepEqual(entry?.body, { id: PHONE, sub: "s1", kind: "app", label: "Pixel 8", sign_key: o.SIGN }, `and in the workspace's chain: ${JSON.stringify(o.m.cloud.chains.get("ws")!.map((e) => e.kind))}`);
  assert.equal(asked, 1, "the person asked once for both");
});

test("full-width digits typed or pasted as a Chinese input method gives them are the code's digits", () => {
  assert.equal(typedCode("１２３ ４５６"), "123456");
  assert.equal(typedCode("12３4５6"), "123456");
});

test("a new device asking into its person's own lock makes the key it signs the workspaces' locks with: without one, the device that approves it puts it in none", async () => {
  const s = await started(undefined, 0, undefined, (x) => void (x.host.appKeys = true));
  const inner = s.core.inner;
  inner.mesh = () => withoutMesh(PHONE);
  inner.adb.personal = () => new PersonalLock({ host: s.host, runner: inner.runner, device: () => Effect.succeed(PHONE), label: () => "new", changed: () => {}, cloud: () => Effect.succeed({ entries: [] }) });
  assert.equal(Effect.runSync(Signer.load(s.host)), null, "a device new to every lock keeps no such key");
  const out: unknown[] = [];
  inner.runner.fork(Effect.map(Effect.result(personalBegin(inner, ["s1"])), (r) => out.push(r)));
  await s.host.time.passUntil(1000, () => out.length !== 0);
  assert.equal((out[0] as { _tag: string })?._tag, "Success", JSON.stringify(out));
  const made = Effect.runSync(Signer.load(s.host));
  assert.ok(made, "made as it asks");
  assert.equal(signerOf(inner), made.id, "and what its hello says (sign_key)");
});

test("a device not on the lock shows no code for it, and someone else's lock is not asked here", async () => {
  const m = await met();
  const inner = m.core.inner;
  const none = new PersonalLock({ host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {}, cloud: () => Effect.succeed({ entries: [] }) });
  inner.adb.personal = () => none;
  const [trusted, phone] = await pipe();
  inner.runner.fork(serveTrusted(inner, PHONE, ME, trusted));
  const said = await m.run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [], kind: "app", label: "x", sign_key: null, personal: { subs: ["s1"], key: `ed25519:${"11".repeat(32)}` } }), phone.next()));
  assert.deepEqual(said, { ok: { t: "no", error: "not_here" } });
});

test("a device on its person's own lock binds it in the workspace's once every station there knows such an entry", async () => {
  const m = await met();
  const inner = m.core.inner;
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  await m.run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  const root = personal.root("s1")!;
  const persons = () => fold(held(inner, "ws")!.entries).persons.get("s1");
  // No stations in this lock answer otherwise than the rig does: written, as nothing refuses it.
  await m.run(read(inner, "ws"));
  await m.run(bindPerson(inner, "ws"));
  await m.run(read(inner, "ws"));
  assert.equal(persons(), root);
  assert.equal(onBoundPerson(inner, "ws"), true);
  // Its hello brings the person's own lock, though it is in the workspace's lock too.
  assert.deepEqual(inner.cloudSync.carryPerson?.("ws"), personal.entries("s1"));
  // Bound: not written again.
  const length = held(inner, "ws")!.entries.length;
  await m.run(bindPerson(inner, "ws"));
  await m.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")!.entries.length, length);
});

test("an app device of theirs off the person's own lock keeps it from being bound; bound, their app devices in the workspace's lock are kept to those on it, and one taken off it is told to join it", async () => {
  const OLD = "77".repeat(32), NEW = "88".repeat(32), WEB = "99".repeat(32);
  const OLD_KEY = "ed25519:" + "55".repeat(32), NEW_KEY = "ed25519:" + "44".repeat(32);
  const m = await met(undefined, [
    { id: OLD, sub: "s1", kind: "app", label: "old", sign_key: "ed25519:" + "22".repeat(32) },
    { id: WEB, sub: "s1", kind: "web", label: "web", exp: 2_000_000_000 },
  ]);
  const inner = m.core.inner;
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  await m.run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  const devices = () => [...fold(held(inner, "ws")!.entries).devices.keys()].sort();
  const bound = () => fold(held(inner, "ws")!.entries).persons.has("s1");
  await m.run(read(inner, "ws"));
  // The old one, an app device of theirs here, is off their own lock: not bound (the stations would shut it out), and
  // nothing taken out.
  await m.run(bindPerson(inner, "ws"));
  await m.run(read(inner, "ws"));
  assert.equal(bound(), false);
  await m.run(keepToPerson(inner, "ws"));
  assert.deepEqual(devices(), [ME, OLD, WEB].sort());
  // Put on it face to face as well (a web page holds no key of it): bound, and none taken out.
  await m.run(personal.addDevice("s1", { key: OLD_KEY, id: OLD, label: "old" }, "why"));
  await m.run(bindPerson(inner, "ws"));
  await m.run(read(inner, "ws"));
  assert.equal(bound(), true);
  await m.run(keepToPerson(inner, "ws"));
  assert.deepEqual(devices(), [ME, OLD, WEB].sort());
  // One put on the person's lock face to face is put in, with the key it signs with, and kept.
  const newKey = "ed25519:" + "33".repeat(32);
  await m.run(personal.addDevice("s1", { key: NEW_KEY, id: NEW, label: "new" }, "why"));
  await m.run(putOnBound(inner, "s1", { id: NEW, label: "new", signKey: newKey }));
  assert.equal(fold(held(inner, "ws")!.entries).devices.get(NEW)?.sign_key, newKey);
  await m.run(keepToPerson(inner, "ws"));
  assert.deepEqual(devices(), [ME, NEW, OLD, WEB].sort());
  // Taken off the person's lock: out of the workspace's.
  await m.run(personal.removeDevice("s1", NEW_KEY, "why"));
  await m.run(personal.removeDevice("s1", OLD_KEY, "why"));
  await m.run(keepToPerson(inner, "ws"));
  assert.deepEqual(devices(), [ME, WEB].sort());
  // This device taken off it: a station's refusal says to join their own lock, not to be approved in the workspace's,
  // which lets it in no more.
  const mine = [...personal.chain("s1")!.devices.values()].find((d) => d.id === ME)!;
  await m.run(personal.addDevice("s1", { key: "ed25519:" + "66".repeat(32), id: OLD, label: "old" }, "why"));
  await m.run(personal.removeDevice("s1", mine.key, "why"));
  assert.equal(personal.standing("s1"), "outside");
  const said = hooks.lockRefused!(inner, "ws", "st", null);
  assert.equal(said?.code, "lock_unconfirmed");
  assert.equal(said!.message, t("core-misc.lock.offOwnLock", { name: "W" }));
});

test("where they bound a lock of their own, people are shown one thing: a new device's prompt names the workspaces it is let in to, and 移除 on the workspace's page takes a device of theirs off that lock", async () => {
  // (the user, 2026-11-10: nobody is to tell the person's own lock from the workspace's. The prompt said only 它要加入
  // 你的个人锁; a device taken out of the workspace's lock alone was let in still, on their own, and put back)
  const NEW = "88".repeat(32), NEW_KEY = "ed25519:" + "44".repeat(32);
  const m = await met();
  const inner = m.core.inner;
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  await m.run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  await m.run(read(inner, "ws"));
  await m.run(bindPerson(inner, "ws"));
  await m.run(read(inner, "ws"));
  assert.ok(fold(held(inner, "ws")!.entries).persons.has("s1"), "bound");

  // A new device of theirs asks (into their own lock, as the page that waits has it ask): the prompt on this one names
  // the workspace, as for one approved into the workspace's lock.
  const asked = await m.run(Effect.andThen(m.phone.send({ t: "hello", v: 1, workspaces: [], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "33".repeat(32), personal: { subs: ["s1"], key: NEW_KEY } }), m.phone.next()));
  assert.deepEqual(asked, { ok: { t: "code", workspaces: ["person:s1"], v: 2 } });
  assert.deepEqual((await m.prompts()).pairing.map((p: { workspaces: { id: string; name: string }[] }) => p.workspaces.map((w) => [w.id, w.name])), [[["ws", "W"]]]);

  // One of theirs on that lock and in the workspace's: 移除 there (lock.removeDevice) takes it off their own lock, and
  // out of the workspace's with it.
  await m.run(personal.addDevice("s1", { key: NEW_KEY, id: NEW, label: "new" }, "why"));
  await m.run(putOnBound(inner, "s1", { id: NEW, label: "new", signKey: "ed25519:" + "33".repeat(32) }));
  assert.ok(fold(held(inner, "ws")!.entries).devices.has(NEW));
  await m.ask("lock.removeDevice", { workspace: "ws", device: NEW });
  assert.equal([...personal.chain("s1")!.devices.values()].some((d) => d.id === NEW), false, "off their own lock");
  assert.equal(fold(held(inner, "ws")!.entries).devices.has(NEW), false, "and out of the workspace's");
});

test("a device on the person's own lock that a second workspace bound to it holds as not signing is put in there with the key it signs with in the first", async () => {
  // Safe mode turned on in a second workspace: the person's other devices went into its lock as the draft had them,
  // signing nothing there (no vault, no entries signed), and one they approved since was put in none where they did
  // not sign (the locks' end to end, round 9, 2026-11-10).
  const LAPTOP = "77".repeat(32), LAPTOP_SIGNS = "ed25519:" + "22".repeat(32), LAPTOP_KEY = "ed25519:" + "55".repeat(32);
  const g = grant();
  const m = await rig((me) => ({
    ws: genesis("ws", me, true, [], g.keys, ME, [{ id: LAPTOP, sub: "s1", kind: "app", label: "laptop", sign_key: LAPTOP_SIGNS }]),
    w2: genesis("w2", me, true, [], g.keys, ME, [{ id: LAPTOP, sub: "s1", kind: "app", label: "laptop" }]),
  }));
  await m.watch({ topic: "lock", workspace: "ws" });
  await m.watch({ topic: "lock", workspace: "w2" });
  const inner = m.core.inner;
  const run = async <A>(e: Effect.Effect<A, any>) => {
    const out: unknown[] = [];
    inner.runner.fork(Effect.map(Effect.result(e), (x) => out.push(x)));
    await m.host.time.passUntil(5000, () => out.length !== 0);
  };
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  const laptopIn = (ws: string) => fold(held(inner, ws)!.entries).devices.get(LAPTOP);
  await run(read(inner, "w2"));
  assert.equal(laptopIn("w2")?.sign_key, undefined, "not signing in the second as it was turned on");
  await run(personal.signGrant("s1", { station: "w2/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  await run(personal.addDevice("s1", { key: LAPTOP_KEY, id: LAPTOP, label: "laptop" }, "why"));
  for (const ws of ["ws", "w2"]) {
    await run(read(inner, ws));
    await run(bindPerson(inner, ws));
    await run(read(inner, ws));
    assert.ok(fold(held(inner, ws)!.entries).persons.has("s1"), `bound in ${ws}`);
  }
  await run(keepToPerson(inner, "w2"));
  assert.equal(laptopIn("w2")?.sign_key, LAPTOP_SIGNS, "put in again with the key it signs with in the first");
  assert.equal(checkLock(held(inner, "w2")!.entries, 2_000).devices.get(LAPTOP)?.sign_key, LAPTOP_SIGNS, "as the lock's rules take it");
  // Its own key in the first stays the only one: nothing written there.
  const length = held(inner, "ws")!.entries.length;
  await run(keepToPerson(inner, "ws"));
  assert.equal(held(inner, "ws")!.entries.length, length);
});

// A workspace of theirs whose chain moved says no key of its own: its chain is as it was at the move, and a device's
// signer said again on its person's log since is the one its state names (views/lock.ts `signKeysElsewhere`).
test("a device whose signer its person's log said again since a workspace of theirs moved is put in a second workspace with the signer the log says now, never the moved chain's", async () => {
  const LAPTOP = "77".repeat(32), OLD = "ed25519:" + "22".repeat(32), NOW = "ed25519:" + "24".repeat(32), LAPTOP_KEY = "ed25519:" + "55".repeat(32);
  const g = grant();
  let me: Signer | null = null;
  const m = await rig((s) => {
    me = s;
    return {
      ws: genesis("ws", s, true, [], g.keys, ME, [{ id: LAPTOP, sub: "s1", kind: "app", label: "laptop", sign_key: OLD }]),
      w2: genesis("w2", s, true, [], g.keys, ME, [{ id: LAPTOP, sub: "s1", kind: "app", label: "laptop" }]),
    };
  });
  await m.watch({ topic: "lock", workspace: "ws" });
  await m.watch({ topic: "lock", workspace: "w2" });
  const inner = m.core.inner;
  const run = async <A>(e: Effect.Effect<A, any>) => {
    const out: unknown[] = [];
    inner.runner.fork(Effect.map(Effect.result(e), (x) => out.push(x)));
    await m.host.time.passUntil(5000, () => out.length !== 0);
  };
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  const laptopIn = (ws: string) => fold(held(inner, ws)!.entries).devices.get(LAPTOP);
  await run(read(inner, "ws"));
  await run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  // (the laptop's signer said again on their log: the chain of `ws` names the one before)
  await run(personal.addDevice("s1", { key: LAPTOP_KEY, id: LAPTOP, label: "laptop", sign_key: NOW }, "why"));
  await run(read(inner, "ws"));
  await run(bindPerson(inner, "ws"));
  await run(read(inner, "ws"));
  assert.equal(laptopIn("ws")?.sign_key, OLD, "the first workspace's chain names the signer before");
  // `ws` moves to their log, its settings said there (their `open`), the laptop's signer there the one said now.
  const pinned = personal.pinnedOf("s1");
  const root = entryHash(pinned[0]!);
  const open = { ws: "ws", kind: "open", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys, email: "a@x.com", prev: null, salt: "61".repeat(16) };
  const seed = sealed.get("personal-signer")!;
  const last = pinned.at(-1)!;
  const e = { v: 1 as const, ws: "person:s1", seq: pinned.length, prev: entryHash(last), at: last.at + 1, kind: "ws", body: { t: wsTag("ws", root), h: bodyHash(open)! } };
  kept.entries = [...pinned, { ...e, sig: { key: personal.keyId()!, alg: "Ed25519" as const, sig: hex(ed25519.sign(signedBytes(entryHash(e)), seed)) } }];
  await run(personal.refresh("s1"));
  const chain = m.cloud.chains.get("ws")!;
  const tail = chain.at(-1)!;
  m.cloud.chains.set("ws", [...chain, me!.sign(next("ws", { seq: tail.seq, hash: entryHash(tail), genesis: entryHash(chain[0]!) }, tail.at + 1, "moved", { root }))]);
  // (the workspace's station `st` keeps the chain moved and the `open`'s body, which its entry on s1's log commits to,
  // and gives them to this device as a station does; the device takes them by its read)
  stationReplies(m.host, (req) => {
    const path = new URL(req.url).pathname.replace("/admin/api", "");
    if (req.url.includes("/v1/")) return m.cloud.reply(req);
    if (path === "/lock" && req.method === "GET") return { head: m.cloud.head("ws"), entries: m.cloud.chains.get("ws"), takes: ["person"], serves: ["person", "devices", "told", "forks", "bodies", "logs"] };
    if (path === "/lock/bodies" && req.method === "GET") return { bodies: [open], lacking: [] };
    if (path === "/lock/logs" && req.method === "GET") return { chains: [] };
    if (path === "/lock/devices" && req.method === "GET") return { devices: [] };
    if (path === "/lock/person" && req.method === "GET") return { chains: [] };
    return m.cloud.reply(req);
  });
  await run(read(inner, "ws"));
  const force = inForceOf(inner, "ws");
  assert.deepEqual([force.said, force.f.persons.has("s1"), force.f.devices.get(LAPTOP)?.sign_key, laptopIn("ws")?.sign_key], ["on", true, NOW, OLD], "moved: the state names the signer now, the chain the one before");
  // (w2's station, reached at the same address here, keeps no lock of ws)
  stationReplies(m.host, m.cloud.reply);
  await run(read(inner, "w2"));
  await run(personal.signGrant("s1", { station: "w2/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  await run(read(inner, "w2"));
  await run(bindPerson(inner, "w2"));
  await run(read(inner, "w2"));
  assert.ok(fold(held(inner, "w2")!.entries).persons.has("s1"), "bound in w2");
  await run(keepToPerson(inner, "w2"));
  assert.equal(laptopIn("w2")?.sign_key, NOW, "put in with the signer the log says now");
});

test("a device on the person's own lock that no workspace's lock holds with its key is put in with the one their lock records for it", async () => {
  // A member taken out and added again: the device the owner approved bound their lock, and their second device, on it,
  // was let in by the stations but signed nothing: no workspace's lock held its key (the locks' end to end, round 12,
  // 2026-11-10).
  const LAPTOP = "77".repeat(32), LAPTOP_SIGNS = "ed25519:" + "22".repeat(32), LAPTOP_KEY = "ed25519:" + "55".repeat(32);
  const g = grant();
  const m = await rig((me) => ({ ws: genesis("ws", me, true, [], g.keys, ME, []) }));
  await m.watch({ topic: "lock", workspace: "ws" });
  const inner = m.core.inner;
  const run = async <A>(e: Effect.Effect<A, any>) => {
    const out: unknown[] = [];
    inner.runner.fork(Effect.map(Effect.result(e), (x) => out.push(x)));
    await m.host.time.passUntil(5000, () => out.length !== 0);
  };
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: m.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {}, signKey: () => signerOf(inner),
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "GET") return { entries: kept.entries };
      kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  const sealed = new Map<string, Uint8Array>();
  m.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = m.host.secureGet;
  m.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(m.host, k, o));
  inner.adb.personal = () => personal;
  await run(read(inner, "ws"));
  await run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  // Put on their lock where no workspace bound it: in no workspace's lock.
  await run(personal.addDevice("s1", { key: LAPTOP_KEY, id: LAPTOP, label: "laptop", sign_key: LAPTOP_SIGNS }, "why"));
  await run(read(inner, "ws"));
  await run(bindPerson(inner, "ws"));
  await run(read(inner, "ws"));
  assert.ok(fold(held(inner, "ws")!.entries).persons.has("s1"), "bound");
  // (the lock read, keepToPerson runs by itself as well: run here to have it done)
  await run(keepToPerson(inner, "ws"));
  assert.equal(fold(held(inner, "ws")!.entries).devices.get(LAPTOP)?.sign_key, LAPTOP_SIGNS, "put in with the key their lock records");
  assert.equal(checkLock(held(inner, "ws")!.entries, 2_000).devices.get(LAPTOP)?.sign_key, LAPTOP_SIGNS, "as the lock's rules take it");
  // Kept: nothing written again.
  const length = held(inner, "ws")!.entries.length;
  await run(keepToPerson(inner, "ws"));
  assert.equal(held(inner, "ws")!.entries.length, length);
  // The laptop signs with another key since, said in this lock (approved here again) and not yet on their chain: the
  // key this lock holds is not written over with the chain's older one.
  const NEWER = "ed25519:" + "23".repeat(32);
  await run(new Lock(inner, "ws", "s1", null).append("device", { id: LAPTOP, sub: "s1", kind: "app", label: "laptop", sign_key: NEWER }));
  await run(read(inner, "ws"));
  const after = held(inner, "ws")!.entries.length;
  await run(keepToPerson(inner, "ws"));
  assert.equal(fold(held(inner, "ws")!.entries).devices.get(LAPTOP)?.sign_key, NEWER, "the newer key kept");
  assert.equal(held(inner, "ws")!.entries.length, after, "nothing written over it");
});

test("a station of the lock that does not say it knows the entry, or does not answer, keeps the person's lock from being bound", async () => {
  const g = grant();
  const A = "aa".repeat(32), B = "bb".repeat(32);
  const r = await rig((me) => ({ ws: genesis("ws", me, true, [{ key: A, name: "a" }, { key: B, name: "b" }], g.keys, ME, []) }));
  const inner = r.core.inner;
  await r.watch({ topic: "lock", workspace: "ws" });
  const run = async <X>(e: Effect.Effect<X, any>) => {
    let done = false;
    let out: X | undefined;
    inner.runner.fork(Effect.map(e, (x) => { out = x; done = true; }));
    await r.host.time.passUntil(5000, () => done);
    assert.ok(done, "no answer");
    return out as X;
  };
  const sealed = new Map<string, Uint8Array>();
  r.host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v));
  const lockedGet = r.host.secureGet;
  r.host.secureGet = (k: string, o: { user: boolean; reason?: string }) => (o.user ? Effect.succeed(sealed.get(k) ?? null) : lockedGet!.call(r.host, k, o));
  const kept: { entries: Entry[] } = { entries: [] };
  const personal = new PersonalLock({
    host: r.host, runner: inner.runner, device: () => Effect.succeed(ME), label: () => "this", changed: () => {},
    cloud: (_s, method, _p, body) => Effect.sync(() => {
      if (method === "POST") kept.entries = (body as { entries: Entry[] }).entries;
      return { entries: kept.entries };
    }),
  });
  inner.adb.personal = () => personal;
  await run(personal.signGrant("s1", { station: "ws/st", request: "p", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  const said = new Map<string, Effect.Effect<unknown, any>>();
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { station?: string; toString(): string }, method: string, path: string, ...rest: unknown[]) => {
    const id = addr.toString().split("/")[1]!;
    if (path.startsWith("/lock?after") && said.has(id)) return said.get(id);
    return (original as (...a: unknown[]) => unknown)(addr, method, path, ...rest);
  }) as typeof inner.stations.requests.call;
  const persons = () => fold(held(inner, "ws")!.entries).persons.get("s1");
  await run(read(inner, "ws"));
  const knows = Effect.succeed({ head: null, takes: ["person"] });
  // An older station: it would refuse the entry, and every one after it.
  said.set(A, knows);
  said.set(B, Effect.succeed({ head: null }));
  await run(bindPerson(inner, "ws"));
  await run(read(inner, "ws"));
  assert.equal(persons(), undefined);
  assert.equal(pendingHeld(inner, "ws").length, 0);
  // One that does not answer.
  said.set(B, Effect.fail(new CoreError("offline", "offline")));
  await run(bindPerson(inner, "ws"));
  await run(read(inner, "ws"));
  assert.equal(persons(), undefined);
  // All of them know it: committed via Cloud CAS immediately (zero pending).
  said.set(B, knows);
  inner.runner.fork(bindPerson(inner, "ws"));
  await r.host.time.pass(TAKEN_MS + 500);
  assert.equal(persons(), personal.root("s1"), "person bound via Cloud CAS immediately");
  assert.equal(pendingHeld(inner, "ws").length, 0, "no offline pending");
});

test("serveTrusted answers {t: 'no', error: 'off'} for a verified member when safe mode is disabled, and 'not_here' for wrong key, wrong device, or wrong workspace credentials", async () => {
  const m = await met();
  const signer = Effect.runSync(Signer.make(m.host));
  const disabled = signer.sign(next("ws", m.cloud.head("ws"), m.host.nowMs() / 1000, "disable", {}));
  m.cloud.chains.set("ws", [...m.cloud.chains.get("ws")!, disabled]);
  const topic = { topic: "workspace", workspace: "ws" };
  m.core.inner.data.set(topic, { ...(m.core.inner.data.shared(topic) as object), lock: m.cloud.head("ws") });
  await m.host.time.pass(2_000);
  // Verified workspace member receives explicit `off`.
  assert.deepEqual(await m.hello(), { ok: { t: "no", error: "off" } });
  // Unverified callers (invalid signature, wrong device replay, wrong workspace) all receive `not_here`.
  const validCred = m.g.credential("ws", PHONE, "s1");
  const [jwtH, jwtB, jwtS] = validCred.split(".");
  const wrongSig = `${jwtH}.${jwtB}.${jwtS![0] === "A" ? "B" : "A"}${jwtS!.slice(1)}`;
  const cases = [
    ["wrong signing key / bad signature", wrongSig],
    ["wrong device endpoint (replay)", m.g.credential("ws", "ff".repeat(32), "s1")],
    ["wrong workspace", m.g.credential("other-ws", PHONE, "s1")],
  ] as const;
  for (const [label, cred] of cases) {
    const [trusted2, phone2] = await pipe();
    m.core.inner.runner.fork(serveTrusted(m.core.inner, PHONE, ME, trusted2));
    await Effect.runPromise(phone2.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: cred }], kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) }));
    assert.deepEqual(await Effect.runPromise(phone2.next()), { t: "no", error: "not_here" }, label);
  }
  assert.deepEqual((await m.prompts()).pairing, []);
});

// ── wire v2 (src/pair.ts): the MACs bound to the transcript, either end of before still understood ──

const unhexT = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
/// A duplex whose messages each way go through `out` (what this end sends) and `inn` (what it reads): someone between.
const between = (d: Duplex, out: (m: any) => any, inn: (m: any) => any = (m) => m): Duplex => ({
  send: (m) => d.send(out(m)),
  next: () => Effect.map(d.next(), inn),
  close: () => d.close(),
});
const V2_CERTS = "ae24de847dcd3152df89f8a96c6a8c3e7baa0c5c6d3d9bb1c3cd0c1a66854adc";
const V2_MAC_TRUSTED = "2d50ffd96e670a8fb49f68425c3ffc32110effaa6e336bf1f23a5c3bea4930b0f10fd9439c3774cd6ed2ae87e28d1ae99be02f3a371ccf0311ecb3362edd12fe";
const V2_MAC_NEW = "a4031d3f580ec7ed3356a259ee53b84f030002ab3b4d386b64d5c5f109b30769a2cd86a3609b5cb163a3885abd0cab88b18c9a6c183463039f2d767d8b3b275c";
const HELLO = { kind: "app", label: "Pixel 8", sign_key: "ed25519:" + "11".repeat(32) };

test("v2 vectors: the canonical forms and both MACs are fixed for fixed inputs (the Pion port checks the same bytes)", () => {
  const roots = { s2: "bb".repeat(32), s1: "aa".repeat(32) };
  assert.equal(rootsCanon(roots), `s1=${"aa".repeat(32)}\ns2=${"bb".repeat(32)}`);
  assert.equal(rootsCanon(null), "");
  const certs = { w2: { v: 1, ws: "w2", device: "dd", box: "x", at: 7, sig: { key: "k", alg: "Ed25519", sig: "s" } }, ws: { v: 1, ws: "ws", device: "dd", box: "y", at: 9, sig: { key: "k", alg: "Ed25519", sig: "t" } } };
  const join = joinCanon(joinFieldsOf("dd", { kind: "app", label: "Hello \"Pixel\" 8 ✓", sign_key: "ed25519:" + "22".repeat(32), personal: { subs: ["s1"], key: "ed25519:" + "33".repeat(32) }, boxCerts: certs }, undefined));
  assert.equal(join, `{"boxCerts":"${V2_CERTS}","device":"dd","kind":"app","label":"Hello \\"Pixel\\" 8 ✓","personalKey":"ed25519:${"33".repeat(32)}","signKey":"ed25519:${"22".repeat(32)}"}`);
  // (`later`'s word over the hello's; a web page's signer and certificates none)
  assert.equal(joinCanon(joinFieldsOf("dd", { kind: "web", label: "a", sign_key: "x", boxCerts: certs }, { label: "b" })), `{"boxCerts":"","device":"dd","kind":"web","label":"b","personalKey":"","signKey":""}`);
  const key = Uint8Array.from({ length: 64 }, (_, i) => i);
  const rc = rootsCanon(roots);
  assert.equal(hex(macTrustedV2(key, "0".repeat(32), "f".repeat(32), 1700000000123, rc)), V2_MAC_TRUSTED);
  assert.equal(hex(macNewV2(key, "0".repeat(32), "f".repeat(32), 1700000000123, rc, join)), V2_MAC_NEW);
});

test("v2 on both ends: the code typed right signs the new device in, each MAC bound to the transcript", async () => {
  const m = await met();
  assert.deepEqual(await m.hello(), { ok: { t: "code", workspaces: ["ws"], v: 2 } });
  const code = (await m.prompts()).pairing[0].code;
  const said: any[] = [];
  const heard: any[] = [];
  const d = between(m.phone, (x) => (said.push(x), x), (x) => (heard.push(x), x));
  const done = await m.run(tryOne(m.core.inner, { id: ME, d, workspaces: ["ws"], v2: true, hello: HELLO }, PHONE, code));
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.equal(said[0].v, 2);
  assert.match(said[0].nonce, /^[0-9a-f]{32}$/);
  assert.equal(heard[0].v, 2);
  assert.match(heard[0].tNonce, /^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(heard[0].expiresAt));
  assert.equal(said[1].t, "confirm");
  assert.equal(said[1].v, 2);
  assert.deepEqual(m.cloud.posted.map((p) => [p.ws, p.kind, p.id]), [["ws", "device", PHONE]]);
});

test("a v2 trusted device and a new device of before: answered as v1, the code still signs it in", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const heard: any[] = [];
  const d = between(m.phone, (x) => x, (x) => (heard.push(x), x));
  const done = await m.run(tryOne(m.core.inner, { id: ME, d, workspaces: ["ws"] }, PHONE, code));
  assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
  assert.equal(heard[0].t, "pake");
  assert.equal(heard[0].v, undefined, "a v1 pake answered as v1");
  assert.equal(heard[0].tNonce, undefined);
});

/// A trusted device of before (v1 alone, no `v` on its code): shows `code`, checks the v1 MACs, approves.
function v1Trusted(d: Duplex, code: string, workspaces: string[]): Effect.Effect<string> {
  return Effect.gen(function* () {
    const p = pakeStart(code, pairSession(PHONE, ME, workspaces), random);
    const m = yield* d.next();
    if (m?.t !== "pake") return "no pake";
    const keys = pakeKeys(p, unhexT(m.y), "trusted")!;
    yield* d.send({ t: "pake", y: hex(p.share), mac: hex(keys.mine) });
    const c = yield* d.next();
    if (c?.t !== "confirm" || !sameMac(keys.theirs, unhexT(c.mac))) {
      yield* d.send({ t: "wrong", left: 2 });
      return "wrong";
    }
    yield* d.send({ t: "approved", workspaces, failed: [] });
    return "approved";
  }) as Effect.Effect<string>;
}

test("a new device that takes v2 and a trusted device of before (its code says no `v`): v1 on both, approved; v1 on both ends alike", async () => {
  for (const hello of [HELLO, undefined]) {
    const m = await met();
    const [t, n] = await pipe();
    const out: string[] = [];
    m.core.inner.runner.fork(Effect.map(v1Trusted(t, "123456", ["ws"]), (x) => void out.push(x)));
    // (what `dial` keeps of a code with no `v`: no `v2`)
    const done = await m.run(tryOne(m.core.inner, { id: ME, d: n, workspaces: ["ws"], ...(hello ? { hello } : {}) }, PHONE, "123456"));
    assert.ok("ok" in done && "approved" in done.ok, JSON.stringify(done));
    assert.deepEqual(out, ["approved"]);
  }
});

test("v2: what is said in the clear changed on the way (roots, when the code is too old) is no proof: the new device sends no confirmation", async () => {
  for (const edit of [(x: any) => ({ ...x, roots: { s1: "cc".repeat(32) } }), (x: any) => ({ ...x, expiresAt: x.expiresAt + 60_000 }), (x: any) => { const { v: _v, tNonce: _t, expiresAt: _e, ...rest } = x; return rest; }]) {
    const o = await ownLockServed((read) => read());
    const said: any[] = [];
    const d = between(o.phone, (x) => (said.push(x), x), (x) => (x?.t === "pake" ? edit(x) : x));
    const r = await o.m.run(tryOne(o.inner, { ...o.met, d, v2: true, hello: { kind: "app", label: "Pixel 8", sign_key: null, personal: { subs: ["s1"], key: o.KEY } } }, PHONE, o.code));
    assert.deepEqual(r, { ok: { left: PAIR_TRIES - 1 } });
    assert.ok(!said.some((x) => x.t === "confirm"), "no confirmation sent");
    assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), false);
  }
});

test("v2: what the new device says of itself with its confirmation changed on the way (its personal key, its signer) is a wrong code there, nobody let in", async () => {
  for (const edit of [(l: any) => ({ ...l, personal: { ...l.personal, key: "ed25519:" + "44".repeat(32) } }), (l: any) => ({ ...l, sign_key: "ed25519:" + "55".repeat(32) })]) {
    const o = await ownLockServed((read) => read());
    // (a second connection asking with its personal part to come with the confirmation, `laterHello`)
    const [trusted, phone] = await pipe();
    o.inner.runner.fork(serveTrusted(o.inner, PHONE, ME, trusted));
    const hello = { t: "hello", v: 1, workspaces: [], kind: "app", build: "0.1.0", label: "", sign_key: null, personal: { subs: ["s1"], later: true } };
    const first = await o.m.run(Effect.andThen(phone.send(hello), phone.next())) as { ok: { workspaces: string[] } };
    const code = (await o.m.prompts()).pairing.find((p: { device: string }) => p.device === PHONE).code;
    const later = { label: "Pixel 8", sign_key: "ed25519:" + "22".repeat(32), personal: { subs: ["s1"], key: o.KEY } };
    const d = between(phone, (x) => (x?.t === "confirm" ? { ...x, later: edit(x.later) } : x));
    const r = await o.m.run(tryOne(o.inner, { id: ME, d, workspaces: first.ok.workspaces, v2: true, hello }, PHONE, code, Infinity, undefined, later));
    assert.ok("err" in r, JSON.stringify(r));
    assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), false);
    assert.equal(o.personal.chain("s1")!.devices.has("ed25519:" + "44".repeat(32)), false);
    assert.equal(o.m.core.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined, "nothing kept of it");
  }
});

test("v2: a nonce said again on one connection ends it; an earlier try's confirmation does not check on a later try", async () => {
  const m = await met();
  await m.hello();
  const code = (await m.prompts()).pairing[0].code;
  const session = pairSession(PHONE, ME, ["ws"]);
  const nonce = pairNonce(random);
  const p1 = pakeStart(code, session, random);
  const r1 = await m.run(Effect.andThen(m.phone.send({ t: "pake", y: hex(p1.share), nonce, v: 2 }), m.phone.next())) as { ok: any };
  const k1 = pakeKeyV2(p1, unhexT(r1.ok.y), "new")!;
  const rc = rootsCanon(r1.ok.roots);
  assert.ok(sameMac(macTrustedV2(k1, nonce, r1.ok.tNonce, r1.ok.expiresAt, rc), unhexT(r1.ok.mac)));
  const c1 = { t: "confirm", v: 2, waitAsk: true, mac: hex(macNewV2(k1, nonce, r1.ok.tNonce, r1.ok.expiresAt, rc, joinCanon(joinFieldsOf(PHONE, HELLO, undefined)))) };
  // (the try given up: a wrong word instead)
  assert.deepEqual((await m.run(Effect.andThen(m.phone.send({ t: "wrong" }), m.phone.next()))), { ok: { t: "wrong", left: PAIR_TRIES - 1 } });
  const p2 = pakeStart(code, session, random);
  const r2 = await m.run(Effect.andThen(m.phone.send({ t: "pake", y: hex(p2.share), nonce: pairNonce(random), v: 2 }), m.phone.next())) as { ok: any };
  assert.equal(r2.ok.t, "pake");
  assert.deepEqual(await m.run(Effect.andThen(m.phone.send(c1), m.phone.next())), { ok: { t: "wrong", left: PAIR_TRIES - 2 } }, "the earlier confirmation is a wrong code");
  assert.deepEqual(m.cloud.posted, []);
  const p3 = pakeStart(code, session, random);
  assert.deepEqual(await m.run(Effect.andThen(m.phone.send({ t: "pake", y: hex(p3.share), nonce, v: 2 }), m.phone.next())), { ok: { t: "no", error: "bad_share" } }, "the first nonce again");
});

// ── approvals that did not finish (`pendingApprovals`) ──

test("wire v2: fixed cross-core deterministic vectors match pion/rules/packages/pair byte for byte", () => {
  const jc = joinCanon({ device: "dev-1", kind: "app", personalKey: "pk-1", signKey: "sk-1", label: "Pixel 9", boxCerts: { ws2: "c2", ws1: "c1" } });
  assert.equal(jc, "{\"boxCerts\":\"f1f5d769184143a8945211e0c1c06d5606083be3d8ed69d73dfb583c2d2e472e\",\"device\":\"dev-1\",\"kind\":\"app\",\"label\":\"Pixel 9\",\"personalKey\":\"pk-1\",\"signKey\":\"sk-1\"}");
  const rc = rootsCanon({ u2: "r2", u1: "r1" });
  assert.equal(rc, "u1=r1\nu2=r2");
  const key = new Uint8Array(64).fill(0x42);
  const n1 = "0123456789abcdef0123456789abcdef";
  const n2 = "fedcba9876543210fedcba9876543210";
  assert.equal(hex(macTrustedV2(key, n1, n2, 1797000000000, rc)), "7b1f8b2e4052524e83394d512569871283024ad03c34d22606572d745da791374d2688de5fb8fc6f8da3f51390f4f8d9fb5ddad19a57b4435f308b50e9003380");
  assert.equal(hex(macNewV2(key, n1, n2, 1797000000000, rc, jc)), "efe23b12de7f505e4348a246d0198b4be44bc01fbaec32f96641b5b5d849e3f66b4113337befb65aa77d2e48ea2049db8b6bce323251b2ab53081d76c3282924");
});

test("an approval the person's prompt cut off is kept and offered immediately while still connected; approved on press with no code typed, it goes", async () => {
  let refuse = true;
  const o = await ownLockServed((read) => (refuse ? Effect.fail(new HostError("user_cancelled")) : read()));
  const r = await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  assert.ok("ok" in r && "retryError" in (r.ok as object), JSON.stringify(r));
  // Proved and persisted: immediately surfaced in pendingApprovals without requiring deny or disconnect.
  const kept = o.inner.data.record(PAIR_PENDING_TABLE, "s1") as { items: any[] };
  assert.equal(kept.items.length, 1);
  assert.ok(!JSON.stringify(kept).includes(o.code), "the code is never kept");
  const prompts = await o.m.prompts();
  assert.equal(prompts.pendingApprovals.length, 1);
  const p = prompts.pendingApprovals[0];
  assert.equal(p.device, PHONE);
  assert.equal(p.deviceText, "Pixel 8");
  assert.match(p.deviceCode, /^[0-9A-Z]{3}-[0-9A-Z]{3}$/);
  assert.equal(p.ownRequest, true);
  assert.ok(p.expiresAt > o.m.host.nowMs() + PENDING_MS - 60_000);
  assert.ok(typeof p.untilText === "string" && p.untilText !== "");
  // (turned down again: still offered)
  const again = await o.m.run(pairs.approvePending(o.inner, p.id));
  assert.ok("err" in again && (again.err as CoreError).code === "user_cancelled", JSON.stringify(again));
  assert.equal((await o.m.prompts()).pendingApprovals.length, 1);
  refuse = false;
  const ok = await o.m.run(pairs.approvePending(o.inner, p.id));
  assert.ok("ok" in ok, JSON.stringify(ok));
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
  assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined);
});

test("approved whole as its code is typed: nothing kept, nothing offered", async () => {
  const o = await ownLockServed((read) => read());
  const r = await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  assert.ok("ok" in r && "approved" in r.ok, JSON.stringify(r));
  assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined);
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
  // (one kept for a device on the person's own lock by now, as one approved on another device: not offered)
  o.inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [{ id: "x1", account: "s1", device: PHONE, name: "", email: "", kind: "app", label: "Pixel 8", build: "", signKey: null, personal: { subs: ["s1"], key: o.KEY }, places: [], created_at: 1, expiresAt: o.m.host.nowMs() + 60_000 }] });
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
});

test("an approval kept is no longer offered once dismissed, or a day after it was kept; corrupt doc refuses dismissPending with storage", async () => {
  for (const how of ["dismiss", "late"]) {
    const o = await ownLockServed(() => Effect.fail(new HostError("not_in_front")));
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const p = (await o.m.prompts()).pendingApprovals[0];
    assert.ok(p !== undefined, how);
    if (how === "dismiss") {
      const dr = await o.m.run(pairs.dismissPending(o.inner, p.id));
      assert.ok("ok" in dr, JSON.stringify(dr));
      assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined);
      assert.deepEqual((await o.m.prompts()).pendingApprovals, [], how);
    } else {
      assert.ok(p.expiresAt >= o.m.host.nowMs() + PENDING_MS - 60_000, "24h TTL");
      const doc = o.inner.data.record(PAIR_PENDING_TABLE, "s1") as { v: number; items: Array<Record<string, unknown>> };
      o.inner.data.put(PAIR_PENDING_TABLE, "s1", { ...doc, items: doc.items.map((x) => ({ ...x, expiresAt: o.m.host.nowMs() - 1 })) });
      assert.deepEqual(pairs.pending(o.inner), [], how);
      // (gone from the database too, as the prompts were read: a turn after, not while the view was made)
      await o.m.host.time.pass(10);
      assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined, "an expired approval is deleted, not only hidden");
    }
    const gone = await o.m.run(pairs.approvePending(o.inner, p.id));
    assert.ok("err" in gone && (gone.err as CoreError).code === "not_found");
  }
  // Corrupt pair-pending-joins document must never be silently overwritten; dismissPending fails with storage.
  const o = await ownLockServed(() => Effect.fail(new HostError("not_in_front")));
  o.inner.data.put(PAIR_PENDING_TABLE, "s1", { broken: true });
  const bad = await o.m.run(pairs.dismissPending(o.inner, "any"));
  assert.ok("err" in bad && (bad.err as CoreError).code === "storage", JSON.stringify(bad));
});

// ── an approval kept, said on its live line, asked twice, written down or not ──

test("a kept approval approved from the trusted device while the new one still waits on its line: the new device is told approved there, never no/denied, never failed, and is let in", async () => {
  let refuse = true;
  const o = await ownLockServed((read) => (refuse ? Effect.fail(new HostError("user_cancelled")) : read()));
  // (this core as the new device too: its try met the trusted device on that connection, its own id the new one's)
  const heard: unknown[] = [];
  const raw: Duplex = { send: o.phone.send, next: () => Effect.map(o.phone.next(), (m) => (heard.push(m), m)), close: o.phone.close };
  const y = trying(o.inner, ["person:s1"]);
  keep(o.inner, y, ME, raw, ["person:s1"]);
  o.inner.mesh = () => withoutMesh(PHONE);
  const states: string[] = [];
  const watch = () => states.push(String(pairs.mine(o.inner, "person:s1")?.state ?? "-"));
  const first = await o.m.run(pairs.run(o.inner, "pairCode", "ws", { code: o.code }));
  watch();
  assert.ok("err" in first && (first.err as CoreError).code === "pair_wrong", JSON.stringify(first));
  assert.equal(pairs.mine(o.inner, "person:s1")?.state, "wrong", "the person told to approve there or type the code again");
  const p = (await o.m.prompts()).pendingApprovals[0];
  assert.ok(p !== undefined, "kept and offered at once");
  for (const workspaces of [["ws-elsewhere"], []]) {
    const before = heard.length;
    await o.m.run(o.trusted.send({ t: "approved", workspaces, failed: [] }));
    await o.m.host.time.passUntil(1_000, () => heard.length > before);
    assert.equal(heard.length, before + 1);
    assert.equal(pairs.mine(o.inner, "person:s1")?.state, "wrong");
    assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), false);
  }
  heard.length = 0;
  refuse = false;
  const ok = await o.m.run(pairs.approvePending(o.inner, p.id));
  assert.ok("ok" in ok, JSON.stringify(ok));
  await o.m.host.time.passUntil(10_000, () => (watch(), pairs.mine(o.inner, "person:s1")?.state === "done"));
  watch();
  assert.equal(pairs.mine(o.inner, "person:s1")?.state, "done", states.join(" "));
  assert.ok(!states.includes("failed"), `never failed: ${states.join(" ")}`);
  assert.ok(!heard.some((m) => (m as { t?: string } | null)?.t === "no"), `never told no: ${JSON.stringify(heard)}`);
  assert.ok(heard.some((m) => (m as { t?: string } | null)?.t === "approved"), "told approved on its line");
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
});

test("approvePending asked twice at once (the sheet and 设置 › 安全): the person asked once, signed once, both answered alike", async () => {
  let asked = 0;
  let refuse = true;
  const o = await ownLockServed((read) => {
    if (refuse) return Effect.fail(new HostError("user_cancelled"));
    asked++;
    return Effect.andThen(Effect.sleep(1_000), read());
  });
  await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  const p = (await o.m.prompts()).pendingApprovals[0];
  refuse = false;
  const both = await o.m.run(Effect.all([pairs.approvePending(o.inner, p.id), pairs.approvePending(o.inner, p.id)], { concurrency: "unbounded" }));
  assert.ok("ok" in both, JSON.stringify(both));
  const [a, b] = both.ok as [unknown, unknown];
  assert.deepEqual(a, b, "both answered with the one approval");
  assert.equal(asked, 1, "the person asked once");
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), true);
  // (over: one asked after is answered as gone, not run again)
  const after = await o.m.run(pairs.approvePending(o.inner, p.id));
  assert.ok("err" in after && (after.err as CoreError).code === "not_found");
  assert.equal(asked, 1);
});

test("what is kept is never taken as written where it is not: a database in memory alone refuses keeping (nothing kept, nothing signed), a failed commit fails dismissPending and is said beside an approval made", async () => {
  // (in memory alone: nothing kept, the new device told why, nothing signed for it)
  {
    const o = await ownLockServed((read) => read());
    o.inner.data.isPersistentDb = ((_db: unknown) => false) as unknown as typeof o.inner.data.isPersistentDb;
    const r = await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    assert.ok("err" in r, JSON.stringify(r));
    assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined, "nothing written");
    assert.equal(o.personal.chain("s1")?.devices.has(o.KEY) ?? false, false, "nothing signed");
  }
  // (kept, then its commit failing: dismissPending fails storage, never answered as done)
  {
    const o = await ownLockServed(() => Effect.fail(new HostError("user_cancelled")));
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const p = (await o.m.prompts()).pendingApprovals[0];
    o.inner.data.writtenDurableForAccount = () => Effect.fail(new SqlError("database or disk is full", "full"));
    const dr = await o.m.run(pairs.dismissPending(o.inner, p.id));
    assert.ok("err" in dr && (dr.err as CoreError).code === "storage", JSON.stringify(dr));
  }
  // (approved, what is kept of it not written: let in all the same, said beside it, never swallowed)
  {
    let refuse = true;
    const o = await ownLockServed((read) => (refuse ? Effect.fail(new HostError("user_cancelled")) : read()));
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const p = (await o.m.prompts()).pendingApprovals[0];
    const written = o.inner.data.writtenDurableForAccount.bind(o.inner.data);
    o.inner.data.writtenDurableForAccount = () => Effect.fail(new SqlError("database or disk is full", "full"));
    refuse = false;
    const ok = await o.m.run(pairs.approvePending(o.inner, p.id));
    assert.ok("ok" in ok, JSON.stringify(ok));
    assert.ok(typeof (ok.ok as { notKept?: string }).notKept === "string", JSON.stringify(ok));
    assert.deepEqual((ok.ok as { workspaces: string[] }).workspaces, ["person:s1"]);
    o.inner.data.writtenDurableForAccount = written;
    // (what it still names is dropped once read: the lock names the device now)
    assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
  }
});

test("dismissPending reads each account apart: another's unreadable record neither hides this one nor fails its dismissal, either way round", async () => {
  for (const order of [["bad", "s1"], ["s1", "bad"]]) {
    const o = await ownLockServed(() => Effect.fail(new HostError("not_in_front")));
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const p = (await o.m.prompts()).pendingApprovals[0];
    // (another account's record that cannot be read as written, and nothing ever written over it)
    const record = o.inner.data.record.bind(o.inner.data);
    const put = o.inner.data.put.bind(o.inner.data);
    const putsOfBad: unknown[] = [];
    o.inner.data.record = ((table: string, key: string) => (table === PAIR_PENDING_TABLE && key === "bad" ? { broken: true } : record(table as never, key))) as typeof o.inner.data.record;
    o.inner.data.put = ((table: string, key: string, value: unknown) => (table === PAIR_PENDING_TABLE && key === "bad" ? void putsOfBad.push(value) : put(table as never, key, value as never))) as typeof o.inner.data.put;
    const list = o.inner.accounts.list.bind(o.inner.accounts);
    const s1 = list().find((a) => a.sub === "s1")!;
    o.inner.accounts.list = () => order.map((sub) => (sub === "s1" ? s1 : { ...s1, sub }));
    const dr = await o.m.run(pairs.dismissPending(o.inner, p.id));
    assert.ok("ok" in dr, `${order}: ${JSON.stringify(dr)}`);
    assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined, String(order));
    assert.deepEqual(putsOfBad, [], "the unreadable one left as it is");
    o.inner.accounts.list = list;
  }
});

/// Databases kept in files of `dir`, opened as the core opens them, closed for good by `close`.
function onDisk(dir: string) {
  const open: NodeSql[] = [];
  return {
    hook: (host: FakeHost) => {
      host.openDbHook = (name) => {
        const sql = NodeSql.file(join(dir, `${name.replace(/[^A-Za-z0-9._-]/g, "_")}.db`));
        open.push(sql);
        return sql;
      };
    },
    close: () => {
      for (const sql of open.splice(0)) {
        try {
          sql.db.close();
        } catch {
          // closed by the core already
        }
      }
    },
  };
}

test("kept on disk: an approval cut off, kept through closing the database and opening a new core on its file; one dismissed stays gone; a record the Pion core wrote reads the same", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-pending-"));
  try {
    // (1) cut off as the person was asked: kept, written down
    let disk = onDisk(dir);
    const o = await ownLockServed(() => Effect.fail(new HostError("user_cancelled")), false, disk.hook);
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const kept = (await o.m.prompts()).pendingApprovals;
    assert.equal(kept.length, 1);
    await o.m.core.close().catch(() => {});
    disk.close();
    // (2) a new core on the same files: offered again, its code never kept; dismissed there
    disk = onDisk(dir);
    const again = await met(undefined, [], disk.hook);
    const offered = (await again.prompts()).pendingApprovals;
    assert.deepEqual(offered.map((x: { id: string; device: string }) => [x.id, x.device]), [[kept[0].id, PHONE]], "kept through the restart");
    const dr = await again.run(pairs.dismissPending(again.core.inner, kept[0].id));
    assert.ok("ok" in dr, JSON.stringify(dr));
    await again.core.close().catch(() => {});
    disk.close();
    // (3) and again: the one dismissed never comes back; a record the Pion core wrote (`pair_pending_record`, the same
    // document in the same table) is read as this core writes them
    const pion = readFileSync(new URL("../../../pion/client-core/test/fixtures/pair-pending-joins.json", import.meta.url), "utf8");
    disk = onDisk(dir);
    const third = await met(undefined, [], disk.hook);
    assert.deepEqual((await third.prompts()).pendingApprovals, [], "the one dismissed stays gone");
    const doc = JSON.parse(pion) as { v: number; items: Array<Record<string, unknown>> };
    third.core.inner.data.put(PAIR_PENDING_TABLE, "s1", { ...doc, items: doc.items.map((x) => ({ ...x, expiresAt: third.host.nowMs() + 60_000 })) });
    const read = (await third.prompts()).pendingApprovals;
    assert.deepEqual(read.map((x: { id: string; deviceText: string }) => [x.id, x.deviceText]), [["pion-pend-1", "Pixel 9"]], JSON.stringify(read));
    await third.core.close().catch(() => {});
    disk.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cancelled approval denied on the live prompt stays gone on disk, while hiding it leaves it resumable", async () => {
  for (const action of ["deny", "hide"]) {
    const dir = mkdtempSync(join(tmpdir(), "pair-live-"));
    const disk = onDisk(dir);
    try {
      let refuse = true;
      const o = await ownLockServed((read) => refuse ? Effect.fail(new HostError("user_cancelled")) : read(), false, disk.hook);
      await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
      const p = (await o.m.prompts()).pendingApprovals[0];
      assert.ok(p);
      await o.m.ask(`lockPrompt.${action}`, { device: PHONE });
      assert.deepEqual((await o.m.prompts()).pairing, []);
      if (action === "hide") {
        assert.equal((await o.m.prompts()).pendingApprovals[0].id, p.id);
        refuse = false;
        await o.m.ask("lockPrompt.approvePending", { id: p.id });
        assert.ok(o.personal.chain("s1")!.devices.has(o.KEY));
      }
      assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
      assert.equal(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined);
      await o.m.core.close();
      disk.close();
      const again = await met(undefined, [], disk.hook);
      assert.deepEqual((await again.prompts()).pendingApprovals, [], action);
      await again.core.close();
    } finally {
      disk.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a stored approval waits for the first prompt and direct calls share its answer", async () => {
  const release = Deferred.makeUnsafe<void>();
  let asked = 0;
  const o = await ownLockServed((read) => {
    asked++;
    return Effect.andThen(Deferred.await(release), read());
  });
  const online: unknown[] = [];
  o.inner.runner.fork(Effect.map(tryOne(o.inner, o.met, PHONE, o.code), (r) => online.push(r)));
  await o.m.host.time.passUntil(5_000, () => asked > 0);
  assert.equal(asked, 1);
  const doc = o.inner.data.record(PAIR_PENDING_TABLE, "s1") as { items: { id: string }[] };
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
  const joined: unknown[] = [];
  o.inner.runner.fork(Effect.map(Effect.result(pairs.approvePending(o.inner, doc.items[0]!.id)), (r) => joined.push(r)));
  await o.m.host.time.pass(100);
  assert.deepEqual(joined, []);
  assert.equal(asked, 1);
  Deferred.doneUnsafe(release, Effect.void);
  await o.m.host.time.passUntil(5_000, () => joined.length === 1 && online.length === 1);
  assert.ok((online[0] as { approved: unknown })?.approved);
  assert.deepEqual((joined[0] as { success: unknown })?.success, { workspaces: ["person:s1"], failed: [] });
  assert.equal(asked, 1);
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
});

test("a partial approval survives a real SQLite rollback of settlement with only the failed workspace offered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-rollback-"));
  const disk = onDisk(dir);
  try {
    const m = await met(undefined, [], disk.hook);
    const inner = m.core.inner;
    const places = ["ws", "w2"].map((ws) => ({ ws, sub: "s2", account: "s1" }));
    const item = { id: "partial", account: "s1", device: PHONE, name: "", email: "b@x.com", kind: "app", label: "Pixel 8", build: "", signKey: HELLO.sign_key, places, created_at: 1, expiresAt: m.host.nowMs() + PENDING_MS };
    inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [item] });
    await m.run(inner.data.writtenDurableForAccount("s1"));
    const sql = inner.data.db("s1")!.sql;
    sql.exec("CREATE TEMP TRIGGER fail_settle BEFORE INSERT ON account_doc WHEN NEW.name = 'pair-pending-joins' BEGIN SELECT RAISE(ABORT, 'settle failed'); END");
    const result = await m.ask("lockPrompt.approvePending", { id: item.id });
    assert.deepEqual(result.workspaces, ["ws"]);
    assert.deepEqual(result.failed.map((x: { ws: string }) => x.ws), ["w2"]);
    assert.match(result.notKept, /settle failed/);
    assert.deepEqual(m.cloud.posted.map((x) => x.ws), ["ws"]);
    const stored = sql.all("SELECT json FROM account_doc WHERE name = 'pair-pending-joins'")[0]![0];
    assert.deepEqual(JSON.parse(String(stored)).items[0].places, places, "the write rolled back");
    const offered = (rows: { workspaces: { id: string }[] }[]) => rows.map((p) => p.workspaces.map((w) => w.id));
    assert.deepEqual(offered((await m.prompts()).pendingApprovals), [["w2"]]);
    await m.core.close();
    disk.close();
    const again = await met(undefined, [], disk.hook);
    assert.deepEqual(offered((await again.prompts()).pendingApprovals), [["w2"]]);
    await again.core.close();
  } finally {
    disk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wire v2: a declared v2 try needs a nonce even with a valid share; malformed later certificates never replace the hello's", async () => {
  const certs = { ws: { v: 1 } };
  for (const value of [null, [], 7, "x"]) assert.equal(joinFieldsOf(PHONE, { boxCerts: certs }, { boxCerts: value }).boxCerts, certs);
  for (const fields of [{}, { nonce: "invalid" }]) {
    const m = await met();
    await m.hello();
    const p = pakeStart((await m.prompts()).pairing[0].code, pairSession(PHONE, ME, ["ws"]), random);
    const msg = { t: "pake", v: 2, y: hex(p.share), ...fields };
    assert.deepEqual(await m.run(Effect.andThen(m.phone.send(msg), m.phone.next())), { ok: { t: "no", error: "bad_share" } });
    assert.deepEqual((await m.prompts()).pairing, []);
    assert.deepEqual(m.cloud.posted, []);
  }
});

test("an interrupted signing upgrade can resume and a different member's identical device does not settle it", async () => {
  const m = await met({});
  await m.hello();
  const get = m.host.secureGet;
  m.host.secureGet = () => Effect.fail(new HostError("user_cancelled"));
  await m.prove((await m.prompts()).pairing[0].code);
  const [row] = (await m.prompts()).pendingApprovals;
  assert.equal(row.device, PHONE);
  m.host.secureGet = get;
  const inner = m.core.inner;
  const doc = inner.data.record(PAIR_PENDING_TABLE, "s1") as { items: Record<string, unknown>[] };
  const answer = await m.run(pairs.approvePending(inner, row.id));
  assert.ok("ok" in answer, JSON.stringify(answer));
  assert.equal((m.cloud.chains.get("ws")!.at(-1)!.body as { sign_key: string }).sign_key, HELLO.sign_key);
  const other = { ...doc.items[0], id: "other", places: [{ ws: "ws", account: "s1", sub: "s1" }] };
  const old = { ...doc.items[0], id: "old", signKey: "ed25519:" + "22".repeat(32) };
  inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [...doc.items, other, old] });
  assert.deepEqual(pairs.pending(inner).map((x) => x.id), ["other", "old"]);
});

test("a malformed sibling invalidates the entire pending document, including on dismissal and a newly proved request", async () => {
  const o = await ownLockServed((read) => read());
  const good = { id: "keep", account: "s1", device: ME, name: "", email: "", kind: "app", label: "", build: "", signKey: null, places: [{ ws: "ws", sub: "s2", account: "s1" }], created_at: 1, expiresAt: o.m.host.nowMs() + PENDING_MS };
  for (const broken of [{ device: 7 }, { signKey: false }, { account: "s2" }, { boxCerts: [] }, { places: [null] }, { personal: { key: "", subs: [null] } }, { places: [{ ...good.places[0], moved: true, admit: {} }] }]) {
    const doc = { v: 1, items: [good, { ...good, id: "bad", ...broken }] };
    o.inner.data.put(PAIR_PENDING_TABLE, "s1", doc);
    assert.deepEqual(pairs.pending(o.inner), []);
    const r = await o.m.run(pairs.dismissPending(o.inner, "keep"));
    assert.ok("err" in r && r.err.code === "storage", JSON.stringify(r));
    assert.deepEqual(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), doc);
  }
  const before = o.inner.data.record(PAIR_PENDING_TABLE, "s1");
  await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  assert.deepEqual(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), before);
  assert.equal(o.personal.chain("s1")!.devices.has(o.KEY), false);
  assert.deepEqual((await o.m.prompts()).pendingApprovals, []);
});

test("a rolled-back dismissal only notifies prompts with the restored record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-dismiss-"));
  const disk = onDisk(dir);
  try {
    const o = await ownLockServed(() => Effect.fail(new HostError("user_cancelled")), false, disk.hook);
    await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
    const [row] = (await o.m.prompts()).pendingApprovals;
    const sql = o.inner.data.db("s1")!.sql;
    sql.exec("CREATE TEMP TRIGGER fail_dismiss BEFORE DELETE ON account_doc WHEN OLD.name = 'pair-pending-joins' BEGIN SELECT RAISE(ABORT, 'dismiss failed'); END");
    const seen = lockSeen(o.inner);
    const touch = seen.touch.bind(seen);
    const snapshots: unknown[] = [];
    seen.touch = (...keys) => {
      if (keys.includes("prompts")) snapshots.push(pairs.pending(o.inner).map((p) => p.id));
      touch(...keys);
    };
    const r = await o.m.run(pairs.dismissPending(o.inner, row.id));
    assert.ok("err" in r && r.err.code === "storage", JSON.stringify(r));
    assert.deepEqual(snapshots, [[row.id]]);
    assert.equal((await o.m.prompts()).pendingApprovals[0].id, row.id);
    const raw = sql.all("SELECT json FROM account_doc WHERE name = 'pair-pending-joins'")[0]![0];
    assert.equal(JSON.parse(String(raw)).items[0].id, row.id);
    await o.m.core.close();
  } finally {
    disk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signing out during a resumed approval returns signed_out and sends no approval on the old line", async () => {
  let resume = false;
  let leave = () => {};
  const o = await ownLockServed((read) => {
    if (!resume) return Effect.fail(new HostError("user_cancelled"));
    leave();
    return read();
  });
  await o.m.run(tryOne(o.inner, o.met, PHONE, o.code));
  const [row] = (await o.m.prompts()).pendingApprovals;
  const sent: unknown[] = [];
  const send = o.trusted.send.bind(o.trusted);
  o.trusted.send = (m) => { sent.push(m); return send(m); };
  leave = () => { o.inner.accounts.list = () => []; };
  resume = true;
  const r = await o.m.run(pairs.approvePending(o.inner, row.id));
  assert.ok("err" in r && r.err.code === "signed_out", JSON.stringify(r));
  assert.deepEqual(sent, []);
  assert.ok(o.inner.data.record(PAIR_PENDING_TABLE, "s1"), "no settlement under a signed-out account");
});
