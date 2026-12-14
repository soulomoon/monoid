// A new device that typed the code a device on its person's own lock showed, that device signing it on long after the
// try ended (2026-12-08: the approver's system prompt answered 216 s after the code checked, the new device gone at
// 100 s and `outside` for good): the root that device said on the proved connection is kept (src/personal-lock.ts
// `noteJoinRoot`), and the lock is taken as it is told, from the cloud or the stations, across a restart, by the same
// rule `recoverJoined` takes it within the try. Nothing else a chain says (its size, who brought it, a device id on it)
// ever pins one.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError, HostError } from "../src/error.ts";
import { type Entry, entryHash, signedBytes } from "../src/lock.ts";
import { PersonalLock } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import { PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest } from "../../../shared/lock.ts";
import { t } from "../src/i18n.ts";
import { tofuLockCodeDigest, verifyTofuGenesisBaseSig } from "../src/tofu.ts";
import { dialer, personalBegin, personalProve } from "../src/views/pair.ts";
import { pakeKeys, pakeStart, pairSession } from "../src/pair.ts";
import { ME, pipe, rig } from "./lock-rig.ts";
import { stationReplies } from "./station-fixture.ts";
import { ed25519 } from "@noble/curves/ed25519.js";

const SUB = "s1";
const KEPT = `personal-join-roots-${hex(utf8(SUB))}`;
const body = { station: "ws/st", request: "p1", session: "sess", chat: "chat", scope: "hour" as const, exp: 2_000_000_000 };

/// A cloud that keeps one chain, as cloud/src/personal-lock.ts does.
function cloud() {
  const kept = { entries: [] as Entry[], archive: [] as Entry[], serves: [] as string[] };
  return {
    kept,
    head: () => {
      const e = kept.entries;
      return { seq: e.length - 1, hash: entryHash(e[e.length - 1]!), genesis: entryHash(e[0]!) };
    },
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.sync(() => {
        if (method === "GET") return { serves: kept.serves, entries: JSON.parse(JSON.stringify(_path.includes("?root=") && kept.archive.length > 0 ? kept.archive : kept.entries)) as Entry[] };
        const adding = (body as { entries: Entry[] }).entries;
        kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries.slice(0, adding[0]!.seq), ...adding];
        return { entries: kept.entries };
      }) as Effect.Effect<unknown, CoreError>,
  };
}

/// The person's stations: one, keeping what `kept` says, answering every read.
function stations() {
  const kept: Entry[][] = [];
  let said = new Map<string, Entry[][]>();
  return {
    kept,
    env: {
      read: (_sub: string) =>
        Effect.sync(() => {
          const now = kept.map((c) => JSON.parse(JSON.stringify(c)) as Entry[]);
          said = new Map([["st1", now]]);
          return now;
        }),
      answered: () => true,
      words: () => ({ required: ["st1"], said: said as ReadonlyMap<string, readonly Entry[][]>, listed: ["st1"] }),
      bring: (_sub: string, _chain: Entry[]) => Effect.succeed(1),
    },
  };
}

/// A device: what it keeps is its host's (`host`, given again for a restart), its cloud `c`, its stations `at`.
function device(name: string, opts: { host?: FakeHost; c?: ReturnType<typeof cloud>; vouchers?: Set<string>; baseSeed?: Uint8Array; lookup?: (id: string) => Effect.Effect<string>; at?: ReturnType<typeof stations> } = {}) {
  const base = opts.baseSeed;
  const id = base ? hex(ed25519.getPublicKey(base)) : name.charCodeAt(0).toString(16).repeat(32);
  const fresh = opts.host === undefined;
  const host = opts.host ?? new FakeHost();
  if (fresh) {
    host.appKeys = true;
    host.randomBytes = (b: Uint8Array) => void b.fill(name.charCodeAt(0));
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
  }
  const runner = new Runner(host.time.clock);
  const c = opts.c ?? cloud();
  const lock = new PersonalLock({
    host, runner, cloud: c.call, device: () => opts.lookup?.(id) ?? Effect.succeed(id), label: () => name, changed: () => {},
    ...(opts.vouchers ? { vouchers: () => opts.vouchers! } : {}),
    ...(opts.at ? { stations: opts.at.env } : {}),
    ...(base ? {
      signKey: () => `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(94)))}`,
      signBase: (bytes: Uint8Array) => Effect.succeed(hex(ed25519.sign(bytes, base))),
    } : {}),
  });
  return { host, runner, lock, id, cloud: c };
}

const keptOf = async (d: ReturnType<typeof device>) => d.runner.run(Effect.orElseSucceed(d.host.storageGet(KEPT), () => null));

/// The case: x is on the person's lock A; n is new, its key made, nothing pinned. x's code typed on n, x said A's root on
/// the proved connection (n kept it), and n's try ended before x's person got through their prompt.
async function begun(opts: { at?: ReturnType<typeof stations> } = {}) {
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body, "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const n = device("n", opts);
  const nKey = await n.runner.run(n.lock.makeKey());
  await n.runner.run(n.lock.refresh(SUB));
  assert.equal(n.lock.root(SUB), null);
  await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(a[0]!), x.id));
  return { x, n, nKey, a, rootA: entryHash(a[0]!), done: () => [x, n].forEach((d) => d.runner.shutdown()) };
}

test("signed on 216 s after the code checked, the try long over: taken as the cloud tells it, the root kept let go", async () => {
  const w = await begun();
  try {
    assert.notEqual(await keptOf(w.n), null, "the root said is kept before the confirmation goes");
    await w.n.host.time.pass(216_500);
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = a2;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
    assert.equal(w.n.lock.pinnedOf(SUB).length, a2.length, "the chain the approver signed, one entry more, nothing else");
    assert.equal(await keptOf(w.n), null, "once pinned, the root said is let go");
  } finally {
    w.done();
  }
});

test("the app killed meanwhile: started again, the first read of the cloud takes the lock by the root kept", async () => {
  const w = await begun();
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = a2;
    w.n.runner.shutdown();
    const again = device("n", { host: w.n.host, c: w.n.cloud });
    try {
      await again.runner.run(again.lock.refresh(SUB));
      assert.equal(again.lock.root(SUB), w.rootA);
      assert.equal(again.lock.standing(SUB), "member");
    } finally {
      again.runner.shutdown();
    }
  } finally {
    w.done();
  }
});

test("told by the person's stations: the lock taken as they bring it, no workspace vouching for this device", async () => {
  const st = stations();
  const w = await begun({ at: st });
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    st.kept.push(a2);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
  } finally {
    w.done();
  }
});

test("a chain of another root naming this device, or of the root said without it, is never taken; the root said waits on", async () => {
  const w = await begun();
  try {
    // (anyone can sign a genesis and put a device's key on it: its key is no secret)
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body, "why"));
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = forged;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), null, "another root: not taken");
    // (the root said, this device's key on it under another device's id)
    const other = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: "ee".repeat(32), label: "e" }, "why"));
    w.n.cloud.kept.entries = other;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), null, "under another id: not taken");
    assert.notEqual(await keptOf(w.n), null, "still waited for");
    f.runner.shutdown();
  } finally {
    w.done();
  }
});

test("past JOIN_ROOT_SECS, or after the person let the lock go (forget), the chain that comes is not taken", async () => {
  for (const how of ["late", "forget"] as const) {
    const w = await begun();
    try {
      if (how === "late") await w.n.host.time.pass(7 * 86400_000 + 1000);
      else await w.n.runner.run(w.n.lock.forget(SUB, "why"));
      if (how === "forget") assert.equal(await keptOf(w.n), null, "forget lets the root said go");
      const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
      w.n.cloud.kept.entries = a2;
      w.n.lock.cloudNotified(SUB, w.n.cloud.head());
      await w.n.host.time.pass(200);
      assert.equal(w.n.lock.root(SUB), null, how);
      assert.notEqual(w.n.lock.standing(SUB), "member", how);
    } finally {
      w.done();
    }
  }
});

test("the root said retired by its recovery key: neither the retired chain, a copy from before it, nor its successor is taken", async () => {
  const mkEd = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const h = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return {
      hex: h,
      key: `ed25519:${h}`,
      sign: (e: Omit<Entry, "sig">): Entry => ({ ...e, sig: { key: `ed25519:${h}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } }) as Entry,
      signTagged: (tag: string, digest: string) => nodeSign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
    };
  };
  const d1 = mkEd();
  const rec = mkEd();
  const n = device("n");
  try {
    const nKey = await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const g = d1.sign({
      v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: 3000, kind: "genesis",
      body: { sub: SUB, device: { key: d1.key, id: d1.hex, label: "d1", sign_key: d1.key }, recovery_pub: { pub: rec.key, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(SUB, d1.key, rec.key)) } },
    });
    const add = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 1, prev: entryHash(g), at: 3001, kind: "device", body: { key: nKey, id: n.id, label: "n", sign_key: nKey } });
    const ret = rec.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add), at: 3002, kind: "chain.retire", body: { by: "recovery", successor: "ab".repeat(32) } });
    await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(g), d1.hex));
    n.cloud.kept.entries = [g, add, ret];
    n.lock.cloudNotified(SUB, n.cloud.head());
    await n.host.time.pass(200);
    assert.equal(n.lock.root(SUB), null, "a retired root is never joined");
    assert.equal(await keptOf(n), null, "the root said is let go once seen retired");
    // (a copy from before its retirement, served after: never taken)
    n.cloud.kept.entries = [g, add];
    n.lock.cloudNotified(SUB, n.cloud.head());
    await n.host.time.pass(200);
    assert.equal(n.lock.root(SUB), null, "no rollback past a retirement seen");
  } finally {
    n.runner.shutdown();
  }
});

test("the root said not kept (the disk refusing it): the note fails, so the confirmation is never sent on it", async () => {
  const n = device("n");
  try {
    await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const set = n.host.storageSet.bind(n.host);
    n.host.storageSet = (k: string, v: Uint8Array) => (k === KEPT ? Effect.fail(new HostError("EIO: full")) : set(k, v));
    const r = await n.runner.run(Effect.result(n.lock.noteJoinRoot(SUB, "cd".repeat(32), "x".repeat(64))));
    assert.equal(r._tag, "Failure");
  } finally {
    n.runner.shutdown();
  }
});

test("the stations serving the root said beside another root read after it: the one said is taken, not the one read order picks", async () => {
  const st = stations();
  const w = await begun({ at: st });
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body, "why"));
    st.kept.push(a2, y.lock.pinnedOf(SUB) as Entry[]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
    y.runner.shutdown();
  } finally {
    w.done();
  }
});

test("a station telling the root said retired, another serving it from before: neither taken, the root said let go", async () => {
  const mkEd = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const h = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return {
      hex: h,
      key: `ed25519:${h}`,
      sign: (e: Omit<Entry, "sig">): Entry => ({ ...e, sig: { key: `ed25519:${h}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } }) as Entry,
      signTagged: (tag: string, digest: string) => nodeSign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
    };
  };
  const d1 = mkEd();
  const rec = mkEd();
  const st = stations();
  const n = device("n", { at: st });
  try {
    const nKey = await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const g = d1.sign({
      v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: 3000, kind: "genesis",
      body: { sub: SUB, device: { key: d1.key, id: d1.hex, label: "d1", sign_key: d1.key }, recovery_pub: { pub: rec.key, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(SUB, d1.key, rec.key)) } },
    });
    const add = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 1, prev: entryHash(g), at: 3001, kind: "device", body: { key: nKey, id: n.id, label: "n", sign_key: nKey } });
    const ret = rec.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add), at: 3002, kind: "chain.retire", body: { by: "recovery" } });
    await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(g), d1.hex));
    st.kept.push([g, add, ret], [g, add]);
    await n.runner.run(n.lock.refresh(SUB));
    assert.equal(n.lock.root(SUB), null, "retired by one station: the copy from before another serves is not taken");
    assert.equal(await keptOf(n), null, "the root said let go");
  } finally {
    n.runner.shutdown();
  }
});

const suffix = hex(utf8(SUB));
const LEFT = `personal-lock-left-${suffix}`;
const NON_CAS = `personal-lock-non-cas-head-${suffix}`;
const saved = async (host: FakeHost, key: string) => {
  const bytes = await Effect.runPromise(host.storageGet(key));
  return bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
};

test("elsewhere PAKE loses its line after confirm, reports pairSignLater and switches on a cloud event 216 s later", async () => {
  const a = device("a");
  const b = device("b");
  const w = await rig(() => ({}));
  const inner = w.core.inner;
  const open = dialer.open;
  const lock = inner.adb.personal();
  try {
    const key = await Effect.runPromise(lock.makeKey());
    await a.runner.run(a.lock.signGrant(SUB, body, "why"));
    await b.runner.run(b.lock.signGrant(SUB, body, "why"));
    const old = await a.runner.run(a.lock.addDevice(SUB, { id: ME, key, label: "phone" }, "why"));
    const from = entryHash(old[0]!);
    const root = b.lock.root(SUB)!;
    const notify = () => lock.cloudNotified(SUB, b.cloud.head());
    stationReplies(w.host, (req) => req.url.includes("/v1/me/personal-lock")
      ? { entries: req.url.includes("?root=") ? old : b.cloud.kept.entries }
      : w.cloud.reply(req));
    await Effect.runPromise(lock.refresh(SUB));
    await Effect.runPromise(lock.joined(SUB, old));
    notify();
    await w.host.time.pass(500);
    assert.equal(lock.nonCasHead(SUB)?.cloudRoot, root);
    const code = "135791";
    const [here, there] = await pipe();
    dialer.open = () => Effect.succeed(here);
    inner.runner.fork(Effect.gen(function* () {
      yield* there.next();
      const workspaces = [`person:${SUB}`];
      yield* there.send({ t: "code", workspaces });
      const request = (yield* there.next()) as { y: string };
      const pk = pakeStart(code, pairSession(ME, b.id, workspaces), (bytes) => bytes.fill(5));
      const keys = pakeKeys(pk, Uint8Array.from(Buffer.from(request.y, "hex")), "trusted")!;
      yield* there.send({ t: "pake", y: hex(pk.share), mac: hex(keys.mine), roots: { [SUB]: root } });
      yield* there.next();
      there.close();
    }));
    await Effect.runPromise(personalBegin(inner, [SUB], lock.nonCasHeadApprovers(SUB)));
    await w.host.time.pass(500);
    let ended: CoreError | undefined;
    inner.runner.fork(Effect.catch(personalProve(inner, code), (e) => Effect.sync(() => void (ended = e))));
    await w.host.time.passUntil(120_000, () => ended !== undefined);
    assert.equal(ended?.message, t("core-misc.lock.pairSignLater"));
    assert.equal(lock.root(SUB), from);
    assert.deepEqual((await saved(w.host, KEPT)).roots.map(({ at, ...r }: { at: number }) => r), [{ root, from, by: b.id }]);
    await w.host.time.pass(216_000);
    await b.runner.run(b.lock.addDevice(SUB, { id: ME, key, label: "phone" }, "why"));
    notify();
    await w.host.time.pass(500);
    assert.equal(lock.root(SUB), root);
    assert.equal(lock.nonCasHead(SUB), null);
    assert.equal(lock.standing(SUB), "member");
    assert.equal(await saved(w.host, KEPT), null);
    assert.equal(await saved(w.host, NON_CAS), null);
    assert.deepEqual(await saved(w.host, LEFT), [from]);
  } finally {
    dialer.open = open;
    inner.runner.shutdown();
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

async function recoverable(d: ReturnType<typeof device>) {
  d.cloud.kept.serves.push("person-retire");
  const seed = new Uint8Array(32).fill(93);
  const pub = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  await d.runner.run(d.lock.open(SUB, "why", (key) => {
    const digest = personRecoveryGenesisDigest(SUB, key, pub);
    const msg = Buffer.concat([Buffer.from(`${PERSON_RECOVERY_GENESIS_TAG}\0`), Buffer.from(digest, "hex")]);
    return { pub, sig: hex(ed25519.sign(msg, seed)) };
  }));
  return (chain: Entry[], successor: string): Entry => {
    const e = { v: 1 as const, ws: `person:${SUB}`, seq: chain.length, prev: entryHash(chain.at(-1)!), at: chain.at(-1)!.at + 1, kind: "chain.retire", body: { by: "recovery", successor } };
    return { ...e, sig: { key: pub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(e)), seed)) } };
  };
}

async function replacing(lookup?: (id: string) => Effect.Effect<string>) {
  const st = stations();
  const a = device("a");
  const b = device("b");
  const n = device("n", { at: st, lookup });
  await n.runner.run(n.lock.refresh(SUB));
  const key = await n.runner.run(n.lock.makeKey());
  await a.runner.run(a.lock.signGrant(SUB, body, "why"));
  const retire = await recoverable(b);
  const old = await a.runner.run(a.lock.addDevice(SUB, { key, id: n.id, label: "phone" }, "why"));
  await n.runner.run(n.lock.joined(SUB, old));
  const from = entryHash(old[0]!);
  const root = b.lock.root(SUB)!;
  st.kept.push(old, b.lock.pinnedOf(SUB) as Entry[]);
  await n.runner.run(n.lock.refresh(SUB));
  assert.equal(await n.runner.run(n.lock.noteJoinRoot(SUB, root, b.id)), false);
  assert.equal(await n.runner.run(n.lock.noteJoinRoot(SUB, from, b.id, true)), false);
  assert.equal(await keptOf(n), null);
  assert.equal(await n.runner.run(n.lock.noteJoinRoot(SUB, root, b.id, true)), true);
  const joined = await b.runner.run(b.lock.addDevice(SUB, { key, id: n.id, label: "phone" }, "why"));
  return { n, a, b, st, old, joined, from, root, retire, done: () => [n, a, b].forEach((d) => d.runner.shutdown()) };
}

for (const how of ["stations", "restart app", "different pin", "reject", "retired"] as const) {
  test(`a pending replacement bound to the old genesis: ${how}`, async () => {
    const w = await replacing();
    const { n, a, b, st, old, joined, from, root } = w;
    let d = n;
    try {
      const grown = await a.runner.run(a.lock.addDevice(SUB, { key: await b.runner.run(b.lock.makeKey()), id: b.id, label: "another" }, "why"));
      st.kept[0] = grown;
      await n.runner.run(n.lock.refresh(SUB));
      assert.equal(n.lock.pinnedOf(SUB).length, old.length + 1);
      assert.equal((await saved(n.host, KEPT)).roots[0].from, from);
      if (how === "restart app") {
        n.runner.shutdown();
        d = device("n", { host: n.host, at: st });
      } else if (how === "different pin") {
        await n.runner.run(n.lock.restart(SUB, "why"));
        assert.notEqual(n.lock.root(SUB), from);
      } else if (how === "reject") {
        const remove = n.host.storageDelete.bind(n.host);
        n.host.storageDelete = (k) => k === KEPT ? Effect.fail(new HostError("disk full")) : remove(k);
        const failed = await n.runner.run(Effect.result(n.lock.rejectElsewhere(SUB, [root])));
        assert.equal(failed._tag === "Failure" && failed.failure.code, "storage");
        assert.equal((await saved(n.host, KEPT)).roots[0].from, from);
        n.host.storageDelete = remove;
        await n.runner.run(n.lock.rejectElsewhere(SUB, [root]));
      } else if (how === "retired") {
        // Same approver and phone on a new genesis. Only the retired genesis was authenticated.
        const other = device("b");
        let successor: Entry[];
        try {
          await other.runner.run(other.lock.signGrant(SUB, body, "why"));
          successor = await other.runner.run(other.lock.addDevice(SUB, { key: await n.runner.run(n.lock.makeKey()), id: n.id, label: "phone" }, "why"));
        } finally {
          other.runner.shutdown();
        }
        const nextRoot = entryHash(successor[0]!);
        assert.notEqual(nextRoot, root);
        const retired = w.retire(joined, nextRoot);
        st.kept.splice(1, 1, joined, [...joined, retired]);
        await n.runner.run(n.lock.refresh(SUB));
        assert.equal(n.lock.root(SUB), from);
        assert.equal(await keptOf(n), null);
        st.kept.splice(1, 2, successor);
        await n.runner.run(n.lock.refresh(SUB));
        assert.equal(n.lock.root(SUB), from);
      }
      const previous = n.lock.root(SUB);
      const cancelled = how !== "stations" && how !== "restart app";
      if (cancelled) assert.equal(await keptOf(n), null);
      st.kept.splice(1, st.kept.length - 1, joined);
      await d.runner.run(d.lock.refresh(SUB));
      assert.equal(d.lock.root(SUB), cancelled ? previous : root);
      assert.equal(await keptOf(d), null);
      if (!cancelled) {
        assert.deepEqual(await saved(d.host, LEFT), [from]);
        assert.equal(d.lock.standing(SUB), "member");
      }
    } finally {
      if (d !== n) d.runner.shutdown();
      w.done();
    }
  });
}

test("invalid from fields never become unpinned approvals", async () => {
  const w = await begun();
  try {
    const { n, x, nKey } = w;
    const record = await saved(n.host, KEPT);
    const item = record.roots[0];
    record.roots = ["not-hex", item.root, null, 1].map((from) => ({ ...item, from }));
    await n.runner.run(n.host.storageSet(KEPT, utf8(JSON.stringify(record))));
    n.runner.shutdown();
    n.cloud.kept.entries = await x.runner.run(x.lock.addDevice(SUB, { key: nKey, id: n.id, label: "n" }, "why"));
    const again = device("n", { host: n.host, c: n.cloud });
    try {
      await again.runner.run(again.lock.refresh(SUB));
      assert.equal(again.lock.root(SUB), null);
      assert.equal(await keptOf(again), null);
    } finally {
      again.runner.shutdown();
    }
  } finally {
    w.done();
  }
});

test("verified recovery retains only the approval for its successor while the new signature is pending", async () => {
  const a = device("a");
  const b = device("b");
  try {
    const retire = await recoverable(a);
    await b.runner.run(b.lock.signGrant(SUB, body, "why"));
    const root = b.lock.root(SUB)!;
    const key = await a.runner.run(a.lock.makeKey());
    const old = a.lock.pinnedOf(SUB) as Entry[];
    await a.runner.run(a.lock.noteJoinRoot(SUB, "cd".repeat(32), b.id, true));
    await a.runner.run(a.lock.noteJoinRoot(SUB, root, b.id, true));
    a.cloud.kept.archive = [...old, retire(old, root)];
    a.cloud.kept.entries = b.lock.pinnedOf(SUB) as Entry[];
    a.lock.cloudNotified(SUB, a.cloud.head());
    await a.host.time.pass(500);
    assert.equal(a.lock.root(SUB), null);
    assert.equal(a.lock.standing(SUB), "outside");
    const roots = (await saved(a.host, KEPT)).roots;
    assert.equal(roots.length, 1);
    assert.equal(roots[0].root, root);
    assert.equal("from" in roots[0], false);
    a.cloud.kept.entries = await b.runner.run(b.lock.addDevice(SUB, { key, id: a.id, label: "a" }, "why"));
    a.lock.cloudNotified(SUB, a.cloud.head());
    await a.host.time.pass(500);
    assert.equal(a.lock.root(SUB), root);
    assert.equal(a.lock.standing(SUB), "member");
    assert.equal(await keptOf(a), null);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a mismatched claimed digest blocks a workspace voucher but still permits explicit PAKE", async () => {
  const st = stations();
  const b = device("b", { baseSeed: new Uint8Array(32).fill(95) });
  const vouchers = new Set<string>();
  const n = device("n", { at: st, vouchers });
  try {
    const key = await n.runner.run(n.lock.makeKey());
    await b.runner.run(b.lock.signGrant(SUB, body, "why"));
    const chain = await b.runner.run(b.lock.addDevice(SUB, { key, id: n.id, label: "n" }, "why"));
    const root = entryHash(chain[0]!);
    const { device: dev } = chain[0]!.body as { device: { key: string; sign_key: string; base_sig: string } };
    const fields = { sub: SUB, base: b.id, key: dev.key, sign_key: dev.sign_key };
    assert.ok(verifyTofuGenesisBaseSig({ ...fields, base_sig: dev.base_sig }));
    assert.notEqual(tofuLockCodeDigest({ ...fields, root }), "ab".repeat(32));
    vouchers.add(chain[0]!.sig.key);
    st.kept.push(chain);
    const claim = { v: 1, sub: SUB, key, base: n.id, key_sig: "aa".repeat(64), claimed: true, claimedRoot: root, claimedCodeDigest: "ab".repeat(32) };
    await n.runner.run(n.host.storageSet(`personal-prereg-meta-${suffix}`, utf8(JSON.stringify(claim))));
    await n.runner.run(n.lock.refresh(SUB));
    assert.equal(n.lock.root(SUB), null);
    await n.runner.run(n.lock.noteJoinRoot(SUB, root, b.id));
    await n.runner.run(n.lock.refresh(SUB));
    assert.equal(n.lock.root(SUB), root);
    assert.equal(n.lock.standing(SUB), "member");
  } finally {
    b.runner.shutdown();
    n.runner.shutdown();
  }
});

test("a failed unpin cannot promote a pending approval for a recovery successor", async () => {
  const a = device("a");
  const b = device("b");
  try {
    const retire = await recoverable(a);
    await b.runner.run(b.lock.signGrant(SUB, body, "why"));
    const root = b.lock.root(SUB)!;
    const old = a.lock.pinnedOf(SUB) as Entry[];
    const from = entryHash(old[0]!);
    const key = await a.runner.run(a.lock.makeKey());
    assert.equal(await a.runner.run(a.lock.noteJoinRoot(SUB, root, b.id, true)), true);
    const remove = a.host.storageDelete.bind(a.host);
    let refused = false;
    a.host.storageDelete = (k) => {
      if (k !== `personal-lock-${suffix}`) return remove(k);
      refused = true;
      return Effect.fail(new HostError("disk full"));
    };
    a.cloud.kept.archive = [...old, retire(old, root)];
    a.cloud.kept.entries = b.lock.pinnedOf(SUB) as Entry[];
    a.lock.cloudNotified(SUB, a.cloud.head());
    await a.host.time.pass(500);
    assert.ok(refused);
    assert.equal((await saved(a.host, KEPT)).roots[0].from, from);
    a.cloud.kept.entries = await b.runner.run(b.lock.addDevice(SUB, { key, id: a.id, label: "phone" }, "why"));
    a.lock.cloudNotified(SUB, a.cloud.head());
    await a.host.time.pass(500);
    assert.notEqual(a.lock.root(SUB), root);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a different PAKE pin clears a stale claim only when its key is absent", async () => {
  for (const present of [false, true]) {
    const st = stations();
    const n = device("n", { at: st });
    const b = device("b");
    try {
      const key = await n.runner.run(n.lock.makeKey());
      const claimedKey = present ? key : `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(77)))}`;
      const meta = `personal-prereg-meta-${suffix}`;
      const claim = { v: 1, sub: SUB, key: claimedKey, base: n.id, key_sig: "aa".repeat(64),
        claimed: true, claimedRoot: "ac".repeat(32), claimedCodeDigest: "ab".repeat(32) };
      await n.runner.run(n.host.storageSet(meta, utf8(JSON.stringify(claim))));
      await n.runner.run(n.lock.refresh(SUB));
      assert.equal(n.lock.preRegMeta(SUB)?.key, claimedKey);
      await b.runner.run(b.lock.signGrant(SUB, body, "why"));
      const root = b.lock.root(SUB)!;
      assert.equal(await n.runner.run(n.lock.noteJoinRoot(SUB, root, b.id)), true);
      st.kept.push(await b.runner.run(b.lock.addDevice(SUB, { key, id: n.id, label: "phone" }, "why")));
      await n.runner.run(n.lock.refresh(SUB));
      assert.equal(n.lock.root(SUB), root);
      assert.equal(n.lock.preRegMeta(SUB) !== null, present);
      assert.equal((await saved(n.host, meta)) !== null, present);
    } finally {
      n.runner.shutdown();
      b.runner.shutdown();
    }
  }
});

test("a missed replacement still applies a station removal after the old pin advanced during verification", async () => {
  const checking = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let hold = false;
  const w = await replacing((id) => {
    if (!hold) return Effect.succeed(id);
    checking.resolve();
    return Effect.promise(async () => { await resume.promise; return id; });
  });
  const { a, b, n, st } = w;
  try {
    const grown = await a.runner.run(a.lock.addDevice(SUB, { key: await b.runner.run(b.lock.makeKey()), id: b.id, label: "another" }, "why"));
    const phone = await n.runner.run(n.lock.makeKey());
    await a.runner.run(a.lock.removeDevice(SUB, phone, "why"));
    const revoked = a.lock.pinnedOf(SUB) as Entry[];
    assert.equal(revoked.at(-1)!.kind, "device.remove");
    st.kept[0] = revoked;
    hold = true;
    const read = n.runner.run(n.lock.refresh(SUB));
    await checking.promise;
    await n.runner.run(n.lock.joined(SUB, grown));
    resume.resolve();
    await read;
    assert.equal(entryHash(n.lock.pinnedOf(SUB).at(-1)!), entryHash(revoked.at(-1)!));
    assert.equal(n.lock.chain(SUB)?.devices.has(phone), false);
  } finally {
    resume.resolve();
    w.done();
  }
});
