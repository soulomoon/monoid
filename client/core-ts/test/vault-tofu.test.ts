// First-time personal vault setup TOFU (PR B):
// - Per-account isolated pre-reg slot (never touches `#myKey` / `mayBeginQuietly`)
// - `beginBatch` atomic genesis + TOFU devices with `base_sig` and crash-safe WAL
// - Pre-`#best` candidate collection, forged `base_sig` rejection, multi-candidate fail-closed
// - `acceptTofu` single-prompt unseal (`[prereg, BOX_KEY]`), chain-derived `#keyOf(sub)`, sign_key restate
// - `rejectTofu` preserves pre-reg slot (prevents malicious-station DoS)
// - Multi-key same-`id` hygiene in `addDevice` / `removeDevice`
// - Multi-account isolation & `clearUnclaimedPreReg` never wipes a claimed key
// - Full `Vaults` E2E: B pre-registers -> A `setupPreview` (merge/conflict/7d default) -> A `setup` (exactRecipients) -> B `acceptTofu` -> B opens secret
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Duration, Effect } from "effect";
import { Core } from "../src/core.ts";
import { CoreError, HostError } from "../src/error.ts";
import { t } from "../src/i18n.ts";
import { type Entry, Signer, entryHash, signedBytes } from "../src/lock.ts";
import { DEVICE_KEY } from "../src/mesh.ts";
import { PersonalLock, checkChain, grantHolds } from "../src/personal-lock.ts";
import { device as prefsDevice } from "../src/prefs.ts";
import type { HttpRequest } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { HostWire } from "../src/station/wire.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { answers, call, subscribe } from "./helpers.ts";
import { Status, base, started, stationHost, stationLater, stationReplies, status } from "./station-fixture.ts";
import {
  TAG_TOFU_BASE,
  TAG_TOFU_KEY,
  TAG_TOFU_SIGN,
  TOFU_DEFAULT_FRESH_SECS,
  signTofuKeyPop,
  tofuBaseBytes,
  tofuDeviceCode,
  tofuGenesisBaseBytes,
  tofuLockCode,
  tofuLockCodeDigest,
  tofuRecordDigest,
  tofuSignBytes,
  truncateUtf8,
  verifyPreRegClient,
} from "../src/tofu.ts";
import { hex } from "../src/util.ts";
import { TAG, type BoxCert, type Item, type Vault, boxPublic, fromWords, keyContext, openSeal, recoveryPair, sealWith, sign as signVaultRecord, signedOk, toWords } from "../src/vault/crypto.ts";
import { PREREG_RENEW_SECS, Vaults, clearAccountPreReg, currentPreRegs, lastBoxAtAs, readStation, spread as spreadVault, vaultsView } from "../src/views/vault.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const ALICE = "sub-alice";
const BOB = "sub-bob";

function makeMeshKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = hex(ed25519.getPublicKey(seed));
  return {
    id: pub,
    sign: (bytes: Uint8Array) => hex(ed25519.sign(bytes, seed)),
  };
}

function makeStationCluster() {
  const chains = new Map<string, Entry[]>();
  let refuse409 = false;
  let online = true;
  let allAnswered = true;
  return {
    chains,
    setRefuse409: (v: boolean) => { refuse409 = v; },
    setOnline: (v: boolean) => { online = v; },
    setAllAnswered: (v: boolean) => { allAnswered = v; },
    env: {
      read: (_sub: string) => Effect.sync(() => (online ? [...chains.values()] : null)),
      answered: () => allAnswered,
      freshAnswered: () => allAnswered,
      bring: (_sub: string, chain: Entry[]) =>
        Effect.suspend(() => {
          if (!online) return Effect.succeed(0);
          if (refuse409) return Effect.fail(new CoreError("lock_refused", "conflict", 409));
          const root = entryHash(chain[0]!);
          chains.set(root, [...chain]);
          return Effect.succeed(1);
        }),
      bringBatch: (_sub: string, chain: Entry[]): Effect.Effect<{ took: string[]; asked: number; refused: CoreError | null }, CoreError> =>
        Effect.suspend(() => {
          if (!online) return Effect.succeed<{ took: string[]; asked: number; refused: CoreError | null }>({ took: [], asked: 1, refused: null });
          if (refuse409) return Effect.succeed<{ took: string[]; asked: number; refused: CoreError | null }>({ took: [], asked: 1, refused: new CoreError("lock_refused", "conflict", 409) });
          const root = entryHash(chain[0]!);
          chains.set(root, [...chain]);
          return Effect.succeed<{ took: string[]; asked: number; refused: CoreError | null }>({ took: [`${WS}/st1`], asked: 1, refused: null });
        }),
    },
  };
}

function makeCloud() {
  let entries: Entry[] = [];
  let online = true;
  return {
    get entries() { return entries; },
    setOnline: (v: boolean) => { online = v; },
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.suspend(() => {
        if (!online) return Effect.fail(new CoreError("network_error", "cloud offline", 503));
        if (method === "GET") return Effect.succeed({ entries });
        const adding = (body as { entries: Entry[] }).entries;
        entries = adding[0]!.seq === 0 ? [...adding] : [...entries.slice(0, adding[0]!.seq), ...adding];
        return Effect.succeed({ entries });
      }) as Effect.Effect<unknown, CoreError>,
  };
}

function makeDevice(
  name: string,
  seedByte: number,
  cluster: ReturnType<typeof makeStationCluster>,
  cloud: ReturnType<typeof makeCloud>,
) {
  const host = new FakeHost();
  host.appKeys = true;
  let rng = seedByte;
  host.randomBytes = (b: Uint8Array) => {
    rng = (rng + 13) & 0xff;
    for (let i = 0; i < b.length; i++) b[i] = (rng + i * 7) & 0xff;
  };
  const sealed = new Map<string, Uint8Array>();
  const prompts: { keys: string[]; reason?: string }[] = [];
  host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, new Uint8Array(v)));
  host.secureDelete = (k: string) => Effect.sync(() => void sealed.delete(k));
  host.secureGet = (k: string, opts: { user: boolean; reason?: string }) =>
    Effect.sync(() => {
      if (opts.user) prompts.push({ keys: [k], reason: opts.reason });
      return sealed.get(k)?.slice() ?? null;
    });
  host.secureGetMany = (keys: readonly string[], opts: { user: boolean; reason?: string }) =>
    Effect.sync(() => {
      if (opts.user) prompts.push({ keys: [...keys], reason: opts.reason });
      return keys.map((k) => sealed.get(k)?.slice() ?? null);
    });
  host.secureAsk = (reason: string) => Effect.sync(() => void prompts.push({ keys: ["ask"], reason }));

  const runner = new Runner(host.time.clock);
  const mesh = makeMeshKey(seedByte);
  let signKey: string | null = null;
  const lock = new PersonalLock({
    host,
    runner,
    cloud: cloud.call,
    asked: () => ({
      first: <A>(work: Effect.Effect<A>) => Effect.map(work, (now) => ({ now })),
      wait: <A>(work: Effect.Effect<A>) => work,
      begin: () => Effect.void,
    }),
    device: () => Effect.succeed(mesh.id),
    signBase: (bytes) => Effect.succeed(mesh.sign(bytes)),
    label: () => name,
    changed: () => {},
    signKey: () => signKey,
    makeSignKey: () =>
      Effect.orElseSucceed(
        Effect.map(Signer.make(host), (s) => {
          signKey = s.id;
          return s.id;
        }),
        () => null,
      ),
    stations: cluster.env,
  });
  return {
    host,
    runner,
    mesh,
    lock,
    sealed,
    prompts,
    setSignKey: (k: string | null) => { signKey = k; },
    getSignKey: () => signKey,
  };
}

test("per-account pre-registration stays isolated from #myKey and preserves mayBeginQuietly", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const b = makeDevice("iPad", 21, cluster, cloud);
  try {
    await b.runner.run(b.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(BOB));
    assert.equal(b.lock.standing(ALICE), "none");
    assert.equal(b.lock.mayBeginQuietly(ALICE), true);

    // Pre-register ALICE and BOB silently — zero biometric prompts, #myKey untouched, mayBeginQuietly STILL true!
    const metaA = await b.runner.run(b.lock.ensurePreReg(ALICE));
    const metaB = await b.runner.run(b.lock.ensurePreReg(BOB));
    assert.ok(metaA && metaB);
    assert.notEqual(metaA.key, metaB.key, "distinct accounts must have distinct pre-reg keys");
    assert.equal(b.prompts.length, 0, "pre-registration must never prompt the user");
    assert.equal(b.lock.keyId(), null, "global #myKey must remain untouched");
    assert.equal(b.lock.keyId(ALICE), null, "unclaimed pre-reg key must not become active keyId");
    assert.equal(b.lock.mayBeginQuietly(ALICE), true, "mayBeginQuietly must stay true after pre-reg");

    // Idempotent second call returns identical key.
    const metaA2 = await b.runner.run(b.lock.ensurePreReg(ALICE));
    assert.deepEqual(metaA2, metaA);

    // Clearing unclaimed slot on sign-out removes only ALICE's slot.
    await b.runner.run(b.lock.clearUnclaimedPreReg(ALICE));
    assert.equal(b.lock.preRegMeta(ALICE), null);
    assert.ok(b.lock.preRegMeta(BOB) !== null);
  } finally {
    b.runner.shutdown();
  }
});

test("A beginBatch -> B detects valid TOFU candidate, adopts in 1 biometric prompt, signs grants via claimed key, and survives sign-out guard", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("MacBook A", 11, cluster, cloud);
  const b = makeDevice("iPad B", 22, cluster, cloud);
  try {
    // Seed B's box key in secure storage to verify single secureGetMany([prereg, BOX_KEY]) prompt.
    const boxPriv = new Uint8Array(32).fill(77);
    await b.runner.run(b.host.secureSet!("vault-box", boxPriv, { user: true }));
    const boxPub = boxPublic(boxPriv);

    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));

    // B pre-registers silently and builds a verified PreRegDeviceKey.
    const bSigner = await b.runner.run(Signer.make(b.host));
    b.setSignKey(bSigner.id);
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;
    const nowSecs = Math.floor(b.host.nowMs() / 1000);
    const bindFields = { ws: WS, sub: ALICE, base: b.mesh.id, key: bMeta.key, sign_key: bSigner.id, box: boxPub, label: "iPad B", at: nowSecs };
    const preRegRec = {
      v: 1 as const,
      ws: WS,
      sub: ALICE,
      base: b.mesh.id,
      key: bMeta.key,
      sign_key: bSigner.id,
      box: boxPub,
      label: "iPad B",
      at: nowSecs,
      key_sig: bMeta.key_sig,
      sign_sig: bSigner.signBytes(tofuSignBytes(bindFields)),
      base_sig: b.mesh.sign(tofuBaseBytes(bindFields)),
      box_cert: signVaultRecord({ v: 1 as const, ws: WS, device: b.mesh.id, box: boxPub, at: nowSecs }, TAG.box, bSigner),
    };
    assert.ok(verifyPreRegClient(preRegRec, { ws: WS, sub: ALICE, nowSecs }) !== null);
    assert.equal(tofuDeviceCode({ ws: WS, sub: ALICE, base: b.mesh.id, key: bMeta.key, sign_key: bSigner.id, box: boxPub }).length, 19);

    // A creates personal lock batch (seq 0 = A with base_sig, seq 1 = B) in 1 prompt.
    const batch = await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: { [b.mesh.id]: preRegRec.box_cert },
      reason: "turn on vault",
    }));
    assert.equal(batch.chain.length, 2);
    assert.equal(a.prompts.length, 1, "A asks once to create batch genesis + B");
    assert.equal(a.lock.standing(ALICE), "member");
    const aLockCode = a.lock.lockRootCode(ALICE);
    assert.ok(aLockCode && aLockCode.length === 19, "A computes 16-char lock code");

    // B comes online later: standing stays "outside" (fail-closed!) until explicit confirmation,
    // while tofuCandidate(ALICE) exposes A's lock code and label.
    await b.runner.run(b.lock.refresh(ALICE));
    assert.equal(b.lock.standing(ALICE), "outside", "standing must remain outside before confirmation");
    const cand = b.lock.tofuCandidate(ALICE);
    assert.ok(cand !== null);
    assert.equal(cand.genesis, batch.root);
    assert.equal(cand.initiatorLabel, "MacBook A");
    assert.equal(cand.lockCode, aLockCode, "B's lock verification code must match A's");
    assert.equal(cand.multipleCandidates, false);

    // B cannot sign grants before adopting (fail-closed).
    await assert.rejects(
      b.runner.run(b.lock.signGrant(ALICE, { station: `${WS}/st1`, request: "r1", session: "s1", chat: "c1", scope: "hour", exp: nowSecs + 3600 }, "grant")),
      (e: unknown) => e instanceof CoreError && e.code === "personal_outside",
    );

    // Simulate B rotating its workspace signer before adopting to verify automatic `#restate` using seed in hand.
    const rotatedSigner = new Uint8Array(32).fill(99);
    const rotatedId = `ed25519:${hex(ed25519.getPublicKey(rotatedSigner))}`;
    b.setSignKey(rotatedId);

    // B explicitly adopts in ONE biometric prompt (`[prereg, vault-box]`).
    b.prompts.length = 0;
    const adopted = await b.runner.run(b.lock.acceptTofu(ALICE, {
      genesis: cand.genesis,
      head: cand.head,
      lockCodeDigest: cand.lockCodeDigest,
      reason: "confirm personal lock",
      extraKeys: ["vault-box"],
    }));
    assert.equal(b.prompts.length, 1, "B unseals prereg key + box key in a single prompt");
    assert.deepEqual(b.prompts[0]!.keys.length, 2);
    assert.ok(adopted.extra[0] && hex(adopted.extra[0]) === hex(boxPriv));
    assert.equal(b.lock.standing(ALICE), "member");
    assert.equal(b.lock.keyId(ALICE), bMeta.key, "chain-derived keyId resolves to claimed pre-reg key");
    assert.equal(b.lock.tofuCandidate(ALICE), null);
    assert.equal(b.lock.signKeys(ALICE).get(b.mesh.id)?.sign_key, rotatedId, "rotated sign_key restated automatically");

    // B signs a phone grant using its claimed per-sub key — verifies against chain!
    const grant = await b.runner.run(b.lock.signGrant(ALICE, { station: `${WS}/st1`, request: "r2", session: "s1", chat: "c1", scope: "hour", exp: nowSecs + 3600 }, "grant"));
    assert.equal(grant.sig.key, bMeta.key);
    assert.equal(grantHolds({ id: "r2", session: "s1", chat: "c1", scope: "hour", exp: nowSecs + 3600, signed: grant }, `${WS}/st1`, ALICE, b.lock.chain(ALICE)!.devices, nowSecs), nowSecs + 3600);

    // clearUnclaimedPreReg must NEVER delete a claimed active slot!
    await b.runner.run(b.lock.clearUnclaimedPreReg(ALICE));
    assert.equal(b.lock.preRegMeta(ALICE)?.claimed, true);
    assert.equal(b.lock.standing(ALICE), "member");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("B rejects forged genesis without valid base_sig, fails closed on competing roots, and rejectTofu preserves pre-reg slot", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const b = makeDevice("iPad B", 33, cluster, cloud);
  try {
    await b.runner.run(b.lock.refresh(ALICE));
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;

    // Helper to build an arbitrary valid personal chain including B.
    const buildChain = (seedByte: number, withValidBaseSig: boolean): Entry[] => {
      const aKeySeed = new Uint8Array(32).fill(seedByte);
      const aKey = `ed25519:${hex(ed25519.getPublicKey(aKeySeed))}`;
      const aMesh = makeMeshKey(seedByte + 1);
      const aSignSeed = new Uint8Array(32).fill(seedByte + 2);
      const aSign = `ed25519:${hex(ed25519.getPublicKey(aSignSeed))}`;
      const base_sig = withValidBaseSig
        ? aMesh.sign(tofuGenesisBaseBytes({ sub: ALICE, base: aMesh.id, key: aKey, sign_key: aSign }))
        : "00".repeat(64);
      const g0 = {
        v: 1 as const,
        ws: `person:${ALICE}`,
        seq: 0,
        prev: null,
        at: 1_800_000_000 + seedByte,
        kind: "genesis",
        body: { sub: ALICE, device: { key: aKey, id: aMesh.id, label: `Dev-${seedByte}`, sign_key: aSign, base_sig } },
      };
      const e0: Entry = { ...g0, sig: { key: aKey, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(g0 as Entry)), aKeySeed)) } };
      const g1 = {
        v: 1 as const,
        ws: `person:${ALICE}`,
        seq: 1,
        prev: entryHash(e0),
        at: 1_800_000_001 + seedByte,
        kind: "device",
        body: { key: bMeta.key, id: b.mesh.id, label: "iPad B", sign_key: aSign },
      };
      const e1: Entry = { ...g1, sig: { key: aKey, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(g1 as Entry)), aKeySeed)) } };
      return [e0, e1];
    };

    // 1. Chain with forged/invalid `base_sig` MUST NOT produce a TOFU candidate.
    const forged = buildChain(40, false);
    cluster.chains.set(entryHash(forged[0]!), forged);
    await b.runner.run(b.lock.refresh(ALICE));
    assert.equal(b.lock.tofuCandidate(ALICE), null, "forged base_sig must be rejected");

    // 2. Two competing valid roots -> multipleCandidates = true, and acceptTofu MUST fail closed!
    cluster.chains.clear();
    const valid1 = buildChain(50, true);
    const valid2 = buildChain(60, true);
    cluster.chains.set(entryHash(valid1[0]!), valid1);
    cluster.chains.set(entryHash(valid2[0]!), valid2);
    await b.runner.run(b.lock.refresh(ALICE));
    const multi = b.lock.tofuCandidate(ALICE);
    assert.ok(multi !== null && multi.multipleCandidates === true);
    await assert.rejects(
      b.runner.run(b.lock.acceptTofu(ALICE, { genesis: multi.genesis, head: multi.head, lockCodeDigest: multi.lockCodeDigest, reason: "confirm" })),
      (e: unknown) => e instanceof CoreError && e.code === "tofu_multiple_candidates",
    );

    // 3. Rejecting the malicious competing root leaves the legitimate root unambiguous AND preserves B's pre-reg slot!
    const root2 = entryHash(valid2[0]!);
    await b.runner.run(b.lock.rejectTofu(ALICE, root2));
    assert.deepEqual(b.lock.preRegMeta(ALICE), bMeta, "rejectTofu must NOT destroy pre-reg slot");
    const single = b.lock.tofuCandidate(ALICE);
    assert.ok(single !== null && single.multipleCandidates === false && single.genesis === entryHash(valid1[0]!));
  } finally {
    b.runner.shutdown();
  }
});

test("multi-key same-id hygiene: face-to-face addDevice supersedes old TOFU key and removeDevice removes all sibling keys", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("Mac A", 71, cluster, cloud);
  const b = makeDevice("iPad B", 72, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;

    await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "turn on",
    }));
    assert.equal(a.lock.chain(ALICE)!.devices.has(bMeta.key), true);

    // Face-to-face addDevice (`supersedeSameId = true`) for B's new key (same base id) automatically removes old TOFU key in the same prompt.
    const bNewKey = `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(88)))}`;
    await a.runner.run(a.lock.addDevice(ALICE, { key: bNewKey, id: b.mesh.id, label: "iPad B", sign_key: bSigner.id }, "pair", null, true));
    const afterPair = a.lock.chain(ALICE)!.devices;
    assert.equal(afterPair.has(bNewKey), true);
    assert.equal(afterPair.has(bMeta.key), false, "old TOFU key for same device id must be removed");

    // removeDevice removes bNewKey cleanly.
    await a.runner.run(a.lock.removeDevice(ALICE, bNewKey, "remove"));
    assert.equal(a.lock.chain(ALICE)!.devices.has(bNewKey), false);
  } finally {
    a.runner.shutdown();
  }
});

test("beginBatch WAL crash recovery pins existing root on refresh and resumes cleanly on retry", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("Mac A", 81, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    // Simulate offline station during first beginBatch attempt -> WAL stays persisted at stage "publishing" (fails cleanly).
    cluster.setOnline(false);
    await assert.rejects(
      a.runner.run(a.lock.beginBatch(ALICE, {
        ws: WS,
        devices: [],
        certs: {},
        reason: "turn on",
      })),
    );
    const wal = a.lock.tofuWal(ALICE);
    assert.ok(wal !== null && wal.stage === "publishing");
    assert.equal(a.lock.mayBeginQuietly(ALICE), false, "active WAL blocks concurrent quiet genesis");

    // Station comes back online -> retry resumes exact same WAL root with zero extra biometric prompt!
    cluster.setOnline(true);
    const promptsBefore = a.prompts.length;
    const resumed = await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [],
      certs: {},
      reason: "turn on",
    }));
    assert.equal(resumed.root, wal.root);
    assert.equal(a.prompts.length, promptsBefore, "WAL retry reuses signed batch without re-prompting");
    assert.equal(a.lock.standing(ALICE), "member");
    await a.runner.run(a.lock.clearTofuWal(ALICE));
    assert.equal(a.lock.tofuWal(ALICE), null);
  } finally {
    a.runner.shutdown();
  }
});

test("strict RFC 8032 Ed25519 verification, UTF-8 CJK label bounds, and surrogate-safe truncateUtf8", () => {
  const nowSecs = 1_795_890_000;
  const baseSeed = new Uint8Array(32).fill(101);
  const keySeed = new Uint8Array(32).fill(102);
  const signSeed = new Uint8Array(32).fill(103);
  const boxPriv = new Uint8Array(32).fill(104);
  const baseHex = hex(ed25519.getPublicKey(baseSeed));
  const keyId = `ed25519:${hex(ed25519.getPublicKey(keySeed))}`;
  const signId = `ed25519:${hex(ed25519.getPublicKey(signSeed))}`;
  const boxPub = boxPublic(boxPriv);

  const mk = (label: string) => {
    const bind = { ws: WS, sub: ALICE, base: baseHex, key: keyId, sign_key: signId, box: boxPub, label, at: nowSecs };
    const certBody = { v: 1 as const, ws: WS, device: baseHex, box: boxPub, at: nowSecs };
    return {
      v: 1 as const,
      ws: WS,
      sub: ALICE,
      base: baseHex,
      key: keyId,
      sign_key: signId,
      box: boxPub,
      label,
      at: nowSecs,
      key_sig: signTofuKeyPop(keySeed, { sub: ALICE, base: baseHex, key: keyId }),
      sign_sig: hex(ed25519.sign(tofuSignBytes(bind), signSeed)),
      base_sig: hex(ed25519.sign(tofuBaseBytes(bind), baseSeed)),
      box_cert: {
        ...certBody,
        sig: { key: signId, alg: "Ed25519" as const, sig: hex(ed25519.sign(new Uint8Array([...new TextEncoder().encode(`${TAG.box}\0`), ...ed25519.utils.randomSecretKey().slice(0, 0)]), signSeed)) },
      },
    };
  };
  const validSigner = {
    id: signId,
    signBytes: (bytes: Uint8Array) => hex(ed25519.sign(bytes, signSeed)),
  };
  const mkValid = (label: string) => {
    const r = mk(label);
    return { ...r, box_cert: signVaultRecord({ v: 1 as const, ws: WS, device: baseHex, box: boxPub, at: nowSecs }, TAG.box, validSigner as never) };
  };

  // 40 CJK chars = 120 UTF-8 bytes -> valid; 41 CJK chars = 123 UTF-8 bytes -> rejected (matches Pion).
  assert.ok(verifyPreRegClient(mkValid("中".repeat(40)), { ws: WS, sub: ALICE, nowSecs }) !== null);
  assert.equal(verifyPreRegClient(mkValid("中".repeat(41)), { ws: WS, sub: ALICE, nowSecs }), null);

  // Small-order Ed25519 identity point (accepted by ZIP-215 with all-zero sig, MUST be rejected by strict RFC 8032).
  const smallOrderKey = `ed25519:01${"00".repeat(31)}`;
  const smallRec = {
    ...mkValid("Mac"),
    key: smallOrderKey,
    key_sig: `01${"00".repeat(31)}${"00".repeat(32)}`,
  };
  assert.equal(verifyPreRegClient(smallRec, { ws: WS, sub: ALICE, nowSecs }), null, "small-order Ed25519 key must be rejected");

  // Surrogate-safe UTF-8 truncation never leaves an unpaired UTF-16 surrogate.
  const emojis = "🔐".repeat(35); // 4 bytes each -> max 30 fit in 120 bytes
  const truncated = truncateUtf8(emojis, 120);
  assert.equal(truncated, "🔐".repeat(30));
  assert.equal(new TextEncoder().encode(truncated).length, 120);
  assert.equal(truncateUtf8("a🔐", 3), "a", "must not split 4-byte surrogate pair");
});

test("acceptTofu enforces exact head, closes TOCTOU against revocation/reject/auth-stale during prompt, and recovers claimed-before-pin crash", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("MacBook A", 111, cluster, cloud);
  const b = makeDevice("iPad B", 112, cluster, cloud);
  try {
    const boxPriv = new Uint8Array(32).fill(55);
    await b.runner.run(b.host.secureSet!("vault-box", boxPriv, { user: true }));
    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;

    const batch = await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "turn on",
    }));
    await b.runner.run(b.lock.refresh(ALICE));
    const cand = b.lock.tofuCandidate(ALICE)!;
    assert.ok(cand !== null);

    // 1. Passing an ancestor head (genesis hash instead of latest head) MUST fail with tofu_head_changed.
    await assert.rejects(
      b.runner.run(b.lock.acceptTofu(ALICE, { genesis: cand.genesis, head: cand.genesis, lockCodeDigest: cand.lockCodeDigest, reason: "confirm" })),
      (e: unknown) => e instanceof CoreError && e.code === "tofu_head_changed",
    );

    // 2. Concurrent auth invalidation (`validate` flips false during biometric prompt) fails closed and zeroes extra buffer.
    let validFlag = true;
    const origGetMany = b.host.secureGetMany!;
    b.host.secureGetMany = (keys, opts) =>
      Effect.andThen(origGetMany(keys, opts), (vals) =>
        Effect.sync(() => {
          validFlag = false;
          return vals;
        }),
      );
    await assert.rejects(
      b.runner.run(b.lock.acceptTofu(ALICE, {
        genesis: cand.genesis,
        head: cand.head,
        lockCodeDigest: cand.lockCodeDigest,
        reason: "confirm",
        extraKeys: ["vault-box"],
        validate: () => validFlag,
      })),
      (e: unknown) => e instanceof CoreError && e.code === "auth_stale",
    );
    assert.equal(b.lock.standing(ALICE), "outside");

    // 3. Concurrent revocation arriving during biometric prompt MUST fail closed!
    b.host.secureGetMany = (keys, opts) =>
      Effect.andThen(origGetMany(keys, opts), (vals) =>
        Effect.gen(function* () {
          // A revokes B and B hears the updated chain while the OS prompt is open.
          const revoked = yield* Effect.promise(() => a.runner.run(a.lock.removeDevice(ALICE, bMeta.key, "revoke B")));
          assert.equal(revoked, null);
          yield* b.lock.heardFrom(ALICE, [a.lock.entries(ALICE)]);
          return vals;
        }),
      );
    await assert.rejects(
      b.runner.run(b.lock.acceptTofu(ALICE, {
        genesis: cand.genesis,
        head: cand.head,
        lockCodeDigest: cand.lockCodeDigest,
        reason: "confirm",
        extraKeys: ["vault-box"],
      })),
      (e: unknown) => e instanceof CoreError && (e.code === "tofu_no_candidate" || e.code === "tofu_head_changed"),
    );
    assert.equal(b.lock.standing(ALICE), "outside", "concurrent revocation during prompt must block pin");

    // 4. Crash recovery between `claimed: true` (bound to confirmed genesis/digest) and `#pin`:
    // Set up a fresh device B2 with bound `claimedRoot` + `claimedCodeDigest` on disk and empty pinned chain, then refresh.
    const cluster2 = makeStationCluster();
    const cloud2 = makeCloud();
    const a2 = makeDevice("MacBook A2", 121, cluster2, cloud2);
    const b2 = makeDevice("iPad B2", 122, cluster2, cloud2);
    try {
      await a2.runner.run(a2.lock.refresh(ALICE));
      await b2.runner.run(b2.lock.refresh(ALICE));
      const b2Signer = await b2.runner.run(Signer.make(b2.host));
      const b2Meta = (await b2.runner.run(b2.lock.ensurePreReg(ALICE)))!;
      await a2.runner.run(a2.lock.beginBatch(ALICE, {
        ws: WS,
        devices: [{ id: b2.mesh.id, key: b2Meta.key, label: "iPad B2", sign_key: b2Signer.id }],
        certs: {},
        reason: "turn on",
      }));
      // Read the exact candidate digest B2 would have confirmed in acceptTofu.
      await b2.runner.run(b2.lock.refresh(ALICE));
      const cand2 = b2.lock.tofuCandidate(ALICE)!;
      assert.ok(cand2 !== null);
      // Simulate crash right after writing bound `claimed` meta and before `#pin` persisted `keptAs(ALICE)`.
      const metaKey = `personal-prereg-meta-${hex(new TextEncoder().encode(ALICE))}`;
      await b2.runner.run(b2.host.storageSet(metaKey, new TextEncoder().encode(JSON.stringify({
        ...b2Meta,
        claimed: true,
        claimedRoot: cand2.genesis,
        claimedHead: cand2.head,
        claimedCodeDigest: cand2.lockCodeDigest,
      }))));
      // Restart B2 with a brand-new PersonalLock over the SAME host storage (station read -> auto-recovers exact root).
      const b2Restarted = new PersonalLock({
        host: b2.host,
        runner: b2.runner,
        cloud: cloud2.call,
        device: () => Effect.succeed(b2.mesh.id),
        signBase: (bytes) => Effect.succeed(b2.mesh.sign(bytes)),
        label: () => "iPad B2",
        changed: () => {},
        stations: cluster2.env,
      });
      await b2.runner.run(b2Restarted.refresh(ALICE));
      assert.equal(b2Restarted.standing(ALICE), "member", "restarted device with bound claimedRoot must auto-pin from station and recover");
      assert.equal(b2Restarted.keyId(ALICE), b2Meta.key);
      assert.equal(entryHash(b2Restarted.pinnedOf(ALICE)[0]!), cand2.genesis);
    } finally {
      a2.runner.shutdown();
      b2.runner.shutdown();
    }
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("multi-key same-id offline revocation queues all sibling removals persistently and WAL blocks cross-workspace overwrite", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("Mac A", 131, cluster, cloud);
  const b = makeDevice("iPad B", 132, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    const k1 = `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(133)))}`;
    const k2 = `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(134)))}`;

    // Create personal lock with BOTH k1 and k2 active under the same base id (via non-superseding addDevice).
    await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: k1, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "turn on",
    }));
    await a.runner.run(a.lock.clearTofuWal(ALICE));
    await a.runner.run(a.lock.addDevice(ALICE, { key: k2, id: b.mesh.id, label: "iPad B", sign_key: bSigner.id }, "pair", null, false));
    assert.equal(a.lock.chain(ALICE)!.devices.has(k1), true);
    assert.equal(a.lock.chain(ALICE)!.devices.has(k2), true);

    // Stations offline while Cloud is online -> removeDevice(k1) commits BOTH device.remove(k1) and sibling device.remove(k2)
    // atomically via Cloud CAS (zero pending), and when stations return online they converge cleanly!
    cluster.setOnline(false);
    const res = await a.runner.run(a.lock.removeDevice(ALICE, k1, "remove B"));
    assert.equal(res?.pending, undefined, "cloud-coordinated removeDevice commits immediately without pending");
    assert.equal(a.lock.pending(ALICE).length, 0, "no offline pending queue created");
    assert.equal(a.lock.chain(ALICE)!.devices.has(k1), false, "k1 removed immediately upon cloud CAS commit");
    assert.equal(a.lock.chain(ALICE)!.devices.has(k2), false, "sibling k2 also removed immediately in the same batch");

    // Station returns online -> refresh carries the chain; BOTH k1 and k2 stay gone!
    cluster.setOnline(true);
    await a.runner.run(a.lock.refresh(ALICE));
    await a.host.time.pass(200);
    assert.equal(a.lock.chain(ALICE)!.devices.has(k1), false, "k1 remains removed after reconnect");
    assert.equal(a.lock.chain(ALICE)!.devices.has(k2), false, "sibling k2 remains removed after reconnect");

    // Cross-workspace WAL discipline:
    // 1) While ws-1's WAL is still unaccepted ("publishing"), ws-2 MUST refuse to broadcast it (`tofu_other_workspace`).
    // 2) Once ws-1 commits the root ("chain_taken"), ws-2 reuses the exact same root without forking a second personal lock.
    const cluster3 = makeStationCluster();
    const cloud3 = makeCloud();
    const a3 = makeDevice("Mac A3", 141, cluster3, cloud3);
    try {
      await a3.runner.run(a3.lock.refresh(ALICE));
      cluster3.setOnline(false);
      await assert.rejects(a3.runner.run(a3.lock.beginBatch(ALICE, { ws: "ws-1", devices: [], certs: {}, reason: "turn on" })));
      const wal1 = a3.lock.tofuWal(ALICE)!;
      assert.equal(wal1.ws, "ws-1");
      assert.equal(wal1.stage, "publishing");
      cluster3.setOnline(true);
      await assert.rejects(
        a3.runner.run(a3.lock.beginBatch(ALICE, { ws: "ws-2", devices: [], certs: {}, reason: "turn on" })),
        (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_other_workspace",
      );
      const committedWs1 = await a3.runner.run(a3.lock.beginBatch(ALICE, { ws: "ws-1", devices: [], certs: {}, reason: "turn on" }));
      assert.equal(committedWs1.root, wal1.root);
      const resumedWs2 = await a3.runner.run(a3.lock.beginBatch(ALICE, { ws: "ws-2", devices: [], certs: {}, reason: "turn on" }));
      assert.equal(resumedWs2.root, wal1.root, "resuming from ws-2 after ws-1 root commit must reuse exact root");
      assert.equal(resumedWs2.walWs, "ws-1");
      assert.equal(a3.lock.standing(ALICE), "member");
      await a3.runner.run(a3.lock.clearTofuWal(ALICE));
      assert.equal(a3.lock.tofuWal(ALICE), null);
    } finally {
      a3.runner.shutdown();
    }
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("Full Vaults E2E: B pre-registers -> A setupPreview -> A setup (exactRecipients) -> B vaultsView & acceptTofu (1 prompt) -> B opens secret", async () => {
  // Shared non-safe-mode station with real TOFU pre-reg verification, personal lock chains, and encrypted vault storage.
  let putAttempts = 0;
  let revokedOnce = false;
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const personChains = new Map<string, Entry[]>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  let delayNextPreRegPut: (() => void) | null = null;
  let preRegPutStarted: (() => void) | null = null;

  const makeMeshStub = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const meshA = makeMeshStub(201);
  const meshB = makeMeshStub(202);
  const meshC = makeMeshStub(203);

  const dynamicReply = (meshDev: ReturnType<typeof makeMeshStub>, hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test", "").split("?")[0]!;
    const api = path.replace("/admin/api", "");
    const key = `${req.method} ${api}`;
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["logs", "builds", "carried", "bind", "rootout", "device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const body = JSON.parse(new TextDecoder().decode(req.body!)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        if (chain.length === 0 || checkChain(chain, "s1") === null) return status(409, { error: "invalid person chain" });
        const g = entryHash(chain[0]!);
        personChains.set(g, chain);
        preReg.clear();
        return { genesis: g, length: chain.length };
      }
      case "GET /lock/device-keys":
        return personChains.size > 0 ? { devices: [] } : { devices: [...preReg.values()] };
      case "PUT /lock/device-keys": {
        putAttempts++;
        if (revokedOnce) {
          revokedOnce = false;
          return status(409, { error: "prereg_revoked", code: "prereg_revoked" });
        }
        if (personChains.size > 0) return status(409, { error: "personal lock already exists" });
        const raw = JSON.parse(new TextDecoder().decode(req.body!));
        const verified = verifyPreRegClient(raw, { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (verified === null || verified.base !== meshDev.deviceId()) return status(400, { error: "invalid pre-reg" });
        preReg.set(verified.base, verified);
        return { device: verified };
      }
      case "DELETE /lock/device-keys":
        preReg.delete(meshDev.deviceId());
        return { ok: true };
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const b = JSON.parse(new TextDecoder().decode(req.body!)) as BoxCert;
        if (!signedOk(b, TAG.box)) return status(400, { error: "bad box cert", code: "vault_invalid" });
        boxes.set(b.device, b);
        return { box: b };
      }
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()] };
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        const v = JSON.parse(new TextDecoder().decode(req.body!)) as Vault;
        if (!signedOk(v, TAG.vault)) return status(400, { error: "bad vault sig", code: "vault_invalid" });
        for (const k of v.keys) {
          if (!signedOk(k.cert, TAG.box)) return status(400, { error: "bad key cert", code: "vault_invalid" });
        }
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [...items.values()] };
      case "PUT /vault/items": {
        const it = JSON.parse(new TextDecoder().decode(req.body!)) as Item;
        if (!signedOk(it, TAG.item)) return status(400, { error: "bad item sig", code: "vault_invalid" });
        items.set(it.id, it);
        return { item: it };
      }
      case "GET /vault/asks":
        return { asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      case "POST /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      case "POST /v1/auth/logout":
        return { ok: true };
      default:
        return undefined;
    }
  };

  const makeCoreDevice = async (name: string, meshDev: ReturnType<typeof makeMeshStub>, subVaults = true) => {
    const prompts: string[][] = [];
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, dynamicReply(meshDev, () => Math.floor(x.host.nowMs() / 1000)));
      const origGet = x.host.secureGet!.bind(x.host);
      x.host.secureGet = (k: string, opts: { user: boolean; prompt?: string }) => {
        if (opts.user) prompts.push([k]);
        return origGet(k, opts);
      };
      x.host.secureGetMany = (keys: readonly string[], opts: { user: boolean; prompt?: string }) =>
        Effect.sync(() => {
          if (opts.user) prompts.push([...keys]);
          return keys.map((k: string) => x.host.secure.get(k)?.value.slice() ?? null);
        });
      stationLater(x.host, (req: HttpRequest) => {
        if (req.method === "PUT" && req.url.endsWith("/lock/device-keys") && delayNextPreRegPut !== null) {
          return (async () => {
            const notify = preRegPutStarted;
            preRegPutStarted = null;
            notify?.();
            await new Promise<void>((resolve) => {
              const prev = delayNextPreRegPut;
              delayNextPreRegPut = () => {
                prev?.();
                resolve();
              };
            });
            if (personChains.size > 0) return jsonResponse(409, { error: "personal lock already exists" });
            const raw = JSON.parse(new TextDecoder().decode(req.body!));
            const verified = verifyPreRegClient(raw, { ws: "ws", sub: "s1", nowSecs: Math.floor(x.host.nowMs() / 1000) });
            if (verified === null || verified.base !== meshDev.deviceId()) return jsonResponse(400, { error: "invalid pre-reg" });
            preReg.set(verified.base, verified);
            return jsonResponse(200, { device: verified });
          })();
        }
        return undefined;
      });
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: name });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    if (subVaults) {
      subscribe(s.core, 1, 1, { topic: "vaults", workspace: "ws" });
      await s.host.time.pass(300);
    }
    let reqId = 100;
    const ask = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, method, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        const ans = answers(s.host.takeEmitted(), id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${method}`);
    };
    return { ...s, prompts, ask };
  };

  const devA = await makeCoreDevice("MacBook A", meshA);
  const devB = await makeCoreDevice("iPad B", meshB);
  try {
    // 1. Device B reads station `/lock` (`serves: ["told", "forks", "device-keys"]`) and silently pre-registers (0 prompts).
    await devB.ask("vault.setupPreview", {});
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    assert.equal(devB.prompts.length, 0, "B pre-registration must not prompt");
    assert.equal(preReg.has(meshB.deviceId()), true, "station must hold B's verified pre-registration record");

    const sentKey = `vault-prereg-sent-${hex(new TextEncoder().encode("s1"))}`;
    const sent = () => JSON.parse(new TextDecoder().decode(devB.host.storage.get(sentKey))) as Record<string, { fp: string; at: number }>;
    const firstSent = sent()["ws/st"]!;
    assert.ok(firstSent.fp.includes(meshB.deviceId()));
    assert.equal((await devB.core.inner.runner.run(currentPreRegs(devB.core.inner, "s1")))?.has("ws/st"), true);
    const putBeforeRenewal = putAttempts;
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    assert.equal(putAttempts, putBeforeRenewal, "a new Vaults instance takes the persisted successful PUT");
    devB.host.store(sentKey, { "ws/st": { fp: firstSent.fp, at: firstSent.at - PREREG_RENEW_SECS } });
    assert.equal((await devB.core.inner.runner.run(currentPreRegs(devB.core.inner, "s1")))?.has("ws/st"), false);
    revokedOnce = true;
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    assert.equal(putAttempts, putBeforeRenewal + 1);
    assert.equal(devB.host.storage.has(sentKey), false, "prereg_revoked clears the persisted station entry");
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    assert.equal(putAttempts, putBeforeRenewal + 2, "invalidated registration is sent on the next opportunity");
    assert.ok(sent()["ws/st"]!.at > firstSent.at - PREREG_RENEW_SECS);

    const cold = stationHost(base());
    cold.host.appKeys = true;
    cold.host.advance(devB.host.nowMs() - cold.host.nowMs());
    for (const [key, bytes] of devB.host.storage) cold.host.store(key, bytes.slice());
    for (const [key, row] of devB.host.secure) cold.host.secure.set(key, { ...row, value: row.value.slice() });
    cold.host.store(DEVICE_KEY, new Uint8Array(32).fill(202));
    let personReads = 0;
    let workspaceLockReads = 0;
    stationReplies(cold.host, (req) => {
      if (req.method === "GET" && /\/lock\/person(?:\?|$)/.test(req.url)) personReads++;
      if (req.method === "GET" && /\/lock(?:\?|$)/.test(req.url)) workspaceLockReads++;
      return dynamicReply(meshB, () => Math.floor(cold.host.nowMs() / 1000))(req);
    });
    const coldCore = await Core.create(cold.host, {
      clock: cold.host.time.clock,
      wire: (inner) => {
        prefsDevice(inner.data, { app: "desktop", machine: "iPad B" });
        return Object.assign(new HostWire(cold.host), {
          hubConfigured: () => true,
          hubRouted: () => true,
          hubOnline: () => Effect.succeed(true),
        });
      },
    });
    try {
      await cold.host.time.pass(500);
      // Real Cloud workspace payload explicitly carries `lock: null`: unlocked Hub workspace must not dial GET /lock.
      coldCore.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({
        ...((w as Record<string, unknown> | null) ?? { id: "ws", name: "W", role: "owner", stations: [{ id: "st" }] }),
        lock: null,
      }));
      await cold.host.time.pass(200);
      assert.equal((await coldCore.inner.runner.run(currentPreRegs(coldCore.inner, "s1")))?.has("ws/st"), true);
      assert.equal(workspaceLockReads, 0, "unlocked Hub workspace with Cloud lock:null must trigger 0 GET /lock calls");
      assert.equal(personReads, 0, "initial account and Hub stream refreshes skip a station with a current registration");
      assert.equal(coldCore.inner.meshNow(), null, "cold refresh leaves the endpoint uninitialized");
      const personal = coldCore.inner.adb.personal();
      assert.equal(personal.heardNone("s1"), false);
      assert.equal(personal.heardNone("s1", true), false);
      assert.equal(personal.standing("s1"), "none");
      await coldCore.inner.runner.run(personal.refresh("s1"));
      assert.equal(personReads, 1, "an explicit refresh asks the station");
    } finally {
      coldCore.close();
    }

    // 2. Device A previews TOFU devices -> sees B ready & defaultChecked=true with 16-char code.
    const prev1 = (await devA.ask("vault.setupPreview", {})) as {
      snapshotId: string;
      owner: boolean;
      allStationsAnswered: boolean;
      devices: { base: string; label: string; status: string; defaultChecked: boolean; code: string; digest: string }[];
    };
    assert.equal(prev1.owner, true);
    assert.equal(prev1.allStationsAnswered, true);
    const rowB1 = prev1.devices.find((d) => d.base === meshB.deviceId());
    assert.ok(rowB1 && rowB1.status === "ready" && rowB1.defaultChecked === true && rowB1.code.length === 19);

    // 3. Negative pre-sign re-verification: if B withdraws (DELETE) before A submits setup, A aborts with tofu_snapshot_stale!
    const savedRecB = preReg.get(meshB.deviceId())!;
    preReg.delete(meshB.deviceId());
    await assert.rejects(
      devA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB1.base, digest: rowB1.digest }] }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
    );
    assert.equal(personChains.size, 0, "stale setup must not create personal lock");

    // 4. B's record is present again -> A previews again -> A runs vault.setup with exactRecipients [A, B]!
    preReg.set(meshB.deviceId(), savedRecB);
    const prev2 = (await devA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    assert.ok(rowB2 && rowB2.status === "ready");

    const setupRes = (await devA.ask("vault.setup", {
      snapshotId: prev2.snapshotId,
      trustDevices: [{ base: rowB2.base, digest: rowB2.digest }],
    })) as { words: string; made: string; lockCode: string };
    assert.equal(setupRes.words.split(" ").length, 24);
    assert.ok(setupRes.made && setupRes.made.startsWith("v_"));
    assert.equal(setupRes.lockCode.length, 19);
    assert.equal(preReg.size, 0, "station auto-pruned pre-reg records once personal chain landed");
    const createdVault = vaults.get(setupRes.made)!;
    assert.equal(createdVault.keys.length, 2, "vault sealed strictly to exactRecipients [A, B]");
    assert.ok(createdVault.keys.some((k) => k.cert.device === meshB.deviceId()), "B's pre-reg box key received sealed vault key");

    // 5. A puts a secret item into the personal vault.
    const putRes = (await devA.ask("vault.putItem", {
      vault: setupRes.made,
      plain: { kind: "token", name: "API_TOKEN", fields: { value: "super-secret-42" } },
      listing: { name: "API_TOKEN", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
    })) as { id: string };
    assert.ok(putRes.id.startsWith("i_"));

    // 6. Device B refreshes personal lock -> real `vaultsView` projects `tofuCandidate` using exact Core schema (`genesis`, `head`, `lockCodeDigest`).
    await devB.core.inner.runner.run(devB.core.inner.adb.personal().refresh("s1"));
    const viewB = vaultsView(devB.core.inner, "ws") as {
      tofuCandidate?: { genesis: string; head: string; lockCode: string; lockCodeDigest: string; multipleCandidates: boolean };
    };
    assert.ok(viewB.tofuCandidate, "B vaultsView must project tofuCandidate");
    assert.equal(viewB.tofuCandidate.lockCode, setupRes.lockCode, "B lockCode matches A's lockCode");
    assert.equal(viewB.tofuCandidate.multipleCandidates, false);

    // 7. Device B confirms via `vault.acceptTofu` -> SINGLE biometric prompt unseals BOTH prereg key AND vault key!
    devB.prompts.length = 0;
    const accRes = (await devB.ask("vault.acceptTofu", {
      genesis: viewB.tofuCandidate.genesis,
      head: viewB.tofuCandidate.head,
      lockCodeDigest: viewB.tofuCandidate.lockCodeDigest,
    })) as { adopted: boolean; unlocked: boolean; lockCode: string };
    assert.equal(accRes.adopted, true);
    assert.equal(accRes.unlocked, true, "B unsealed and cached personal vault key in the same single biometric prompt");
    assert.equal(accRes.lockCode, setupRes.lockCode);
    assert.equal(devB.prompts.length, 1, "acceptTofu must prompt biometrics exactly once");

    // 8. Device B opens A's secret with ZERO additional biometric prompts!
    const opened = (await devB.ask("vault.open", { item: putRes.id })) as { plain: { fields: { value: string } } };
    assert.equal(opened.plain.fields.value, "super-secret-42");
    assert.equal(devB.prompts.length, 1, "opening secret after acceptTofu must not prompt a second time");

    // 8b. Two-phase recovery words durability (Codex R4 P1 #1 + Opus R3 P1-2):
    // Vault is committed at `stage: "vault_committed"`, exposing `setupPending: "confirm_recovery"` WITHOUT auto-reading
    // the `{ user: true }` secret; explicit `vault.revealPendingRecovery` returns exact words behind `{ user: true }`,
    // and `vault.confirmRecovery` permanently destroys both WAL and sealed recovery entropy.
    const viewABeforeConfirm = vaultsView(devA.core.inner, "ws") as { setupPending?: string };
    assert.equal(viewABeforeConfirm.setupPending, "confirm_recovery", "committed setup must await explicit recovery confirmation");
    assert.equal(devA.core.inner.adb.personal().tofuWal("s1"), null, "committed setup must delete in-flight WAL");
    assert.equal(devA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed");
    const recStorageKey = `personal-tofu-rec-${hex(new TextEncoder().encode("s1"))}`;
    assert.equal(devA.host.secure.get(recStorageKey)?.user, true, "sealed recovery entropy must remain user:true until confirmed");
    const revealed = (await devA.ask("vault.revealPendingRecovery", {})) as { words: string };
    assert.equal(revealed.words, setupRes.words, "explicit revealPendingRecovery must deliver exact 24 words");
    await devA.ask("vault.confirmRecovery", {});
    const viewAAfterConfirm = vaultsView(devA.core.inner, "ws") as { setupPending?: string };
    assert.equal(viewAAfterConfirm.setupPending, undefined, "confirmRecovery must clear setupPending");
    assert.equal(devA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"), null, "confirmRecovery must clear recovery keep");
    assert.equal(devA.host.secure.has(recStorageKey), false, "confirmRecovery must permanently delete sealed recovery entropy");
    await assert.rejects(
      devA.ask("vault.revealPendingRecovery", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "vault_not_found" && e.message === t("core-misc.vault.recoveryChanged") && !e.message.includes("core-misc."),
    );

    // 9. Sign-out barrier: Device C races an in-flight PUT with clearAccountPreReg -> non-blocking & station ends clean.
    personChains.clear();
    const devC = await makeCoreDevice("Mac C", meshC, false);
    try {
      await devC.ask("vault.setupPreview", {});
      let releasePut!: () => void;
      delayNextPreRegPut = () => {};
      const putStartedP = new Promise<void>((r) => (preRegPutStarted = r));
      const putTask = devC.core.inner.runner.run(new Vaults(devC.core.inner, "ws", null).preRegSetUp());
      await putStartedP;
      // Real sign-out sequence (execute.ts): non-blocking pre-reg barrier + accounts.signOut completes without waiting on the blocked PUT.
      clearAccountPreReg(devC.core.inner, "s1");
      await devC.core.inner.runner.run(devC.core.inner.accounts.signOut("s1"));
      releasePut = delayNextPreRegPut!;
      delayNextPreRegPut = null;
      releasePut();
      await putTask;
      await devC.host.time.pass(200);
      assert.equal(devC.core.inner.adb.personal().preRegMeta("s1"), null, "local unclaimed pre-reg slot cleared");
      assert.equal(preReg.has(meshC.deviceId()), false, "background DELETE removed station record after in-flight PUT settled");
      assert.equal(devC.host.storage.has(sentKey), false, "late PUT cannot restore a registration after sign-out");
    } finally {
      devC.core.close();
    }
  } finally {
    devA.core.close();
    devB.core.close();
  }
});

test("R2 adversarial: claimed slot without matching confirmed root (bare or wrong root or cloud-only) NEVER auto-pins", async () => {
  // (a) Bare `claimed: true` without `claimedRoot` + Mallory root carrying B's slot key -> MUST stay `outside`, 0 prompts.
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const b = makeDevice("iPad B", 151, cluster, cloud);
  const mallory = makeDevice("Mallory", 152, cluster, cloud);
  const a = makeDevice("Mac A", 153, cluster, cloud);
  try {
    await b.runner.run(b.lock.refresh(ALICE));
    await mallory.runner.run(mallory.lock.refresh(ALICE));
    await a.runner.run(a.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;
    const metaKey = `personal-prereg-meta-${hex(new TextEncoder().encode(ALICE))}`;
    await b.runner.run(b.host.storageSet(metaKey, new TextEncoder().encode(JSON.stringify({ ...bMeta, claimed: true }))));
    await mallory.runner.run(mallory.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "x",
    }));
    const promptsBefore = b.prompts.length;
    const bRestarted = new PersonalLock({
      host: b.host,
      runner: b.runner,
      cloud: cloud.call,
      device: () => Effect.succeed(b.mesh.id),
      signBase: (bytes) => Effect.succeed(b.mesh.sign(bytes)),
      label: () => "iPad B",
      changed: () => {},
      stations: cluster.env,
    });
    await b.runner.run(bRestarted.refresh(ALICE));
    assert.equal(bRestarted.standing(ALICE), "outside", "bare claimed:true without claimedRoot must NOT auto-pin Mallory");
    assert.equal(bRestarted.pinnedOf(ALICE).length, 0);
    assert.equal(b.prompts.length, promptsBefore);

    // (b) Bound `claimedRoot` to A's root, but stations only return Mallory's root -> MUST stay `outside`, 0 prompts.
    // (A's root begun where the stations keep none: with Mallory's kept, A would be outside it and begin none,
    // personal-lock.ts `beginBatch` `heardNone`)
    cluster.chains.clear();
    const aChainRes = await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "a",
    }));
    const aRoot = aChainRes.root;
    const malloryChain = mallory.lock.pinnedOf(ALICE);
    cluster.chains.clear();
    cluster.chains.set(entryHash(malloryChain[0]!), [...malloryChain]);
    await b.runner.run(b.host.storageSet(metaKey, new TextEncoder().encode(JSON.stringify({
      ...bMeta,
      claimed: true,
      claimedRoot: aRoot,
      claimedHead: entryHash(aChainRes.chain[aChainRes.chain.length - 1]!),
      claimedCodeDigest: "0".repeat(64),
    }))));
    const bRestarted2 = new PersonalLock({
      host: b.host,
      runner: b.runner,
      cloud: cloud.call,
      device: () => Effect.succeed(b.mesh.id),
      signBase: (bytes) => Effect.succeed(b.mesh.sign(bytes)),
      label: () => "iPad B",
      changed: () => {},
      stations: cluster.env,
    });
    await b.runner.run(bRestarted2.refresh(ALICE));
    assert.equal(bRestarted2.standing(ALICE), "outside", "bound claimedRoot must reject a different root on restart");
    assert.equal(bRestarted2.pinnedOf(ALICE).length, 0);

    // (c) Cloud-only delivery (no stations configured) MUST NEVER auto-pin even with exact matching claimedRoot.
    const cloudOnly = makeCloud();
    cloudOnly.entries.push(...aChainRes.chain);
    const bNoStations = new PersonalLock({
      host: b.host,
      runner: b.runner,
      cloud: cloudOnly.call,
      device: () => Effect.succeed(b.mesh.id),
      signBase: (bytes) => Effect.succeed(b.mesh.sign(bytes)),
      label: () => "iPad B",
      changed: () => {},
    });
    await b.runner.run(bNoStations.refresh(ALICE));
    assert.equal(bNoStations.standing(ALICE), "outside", "cloud-only read must NEVER auto-pin claimedRoot");
    assert.equal(bNoStations.pinnedOf(ALICE).length, 0);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
    mallory.runner.shutdown();
  }
});

test("R2 adversarial: after acceptTofu + forget(), neither Mallory's root nor the forgotten root can re-pin silently", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("MacBook A", 161, cluster, cloud);
  const b = makeDevice("iPad B", 162, cluster, cloud);
  const mallory = makeDevice("Mallory", 163, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    b.setSignKey(bSigner.id);
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;
    await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "on",
    }));
    await b.runner.run(b.lock.refresh(ALICE));
    const cand = b.lock.tofuCandidate(ALICE)!;
    await b.runner.run(b.lock.acceptTofu(ALICE, {
      genesis: cand.genesis,
      head: cand.head,
      lockCodeDigest: cand.lockCodeDigest,
      reason: "r",
    }));
    assert.equal(b.lock.standing(ALICE), "member");
    await b.runner.run(b.lock.forget(ALICE, "forget"));
    assert.equal(b.lock.pinnedOf(ALICE).length, 0);
    assert.equal(b.lock.preRegMeta(ALICE), null, "forget() must clear claimed pre-reg binding");

    // Mallory posts a brand-new root carrying B's old public slot key.
    cluster.chains.clear();
    await mallory.runner.run(mallory.lock.refresh(ALICE));
    await mallory.runner.run(mallory.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id }],
      certs: {},
      reason: "x",
    }));
    const malloryRoot = entryHash(mallory.lock.pinnedOf(ALICE)[0]!);
    cluster.chains.clear();
    cluster.chains.set(malloryRoot, [...mallory.lock.pinnedOf(ALICE)]);
    const promptsBefore = b.prompts.length;
    await b.runner.run(b.lock.refresh(ALICE));
    assert.equal(b.lock.standing(ALICE), "outside", "Mallory root must NOT auto-pin after forget()");
    assert.equal(b.lock.pinnedOf(ALICE).length, 0);
    assert.equal(b.prompts.length, promptsBefore);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
    mallory.runner.shutdown();
  }
});

test("R2 regression: competing unpinned root aborts beginBatch & upfront pending capacity check prevents partial multi-key revocation", async () => {
  // 1. Competing valid unpinned root (`outside`) must abort `beginBatch` instead of forking a second genesis.
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("Mac A", 171, cluster, cloud);
  const other = makeDevice("Other Device", 172, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    await other.runner.run(other.lock.refresh(ALICE));
    await other.runner.run(other.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "other" }));
    await a.runner.run(a.lock.refresh(ALICE));
    assert.equal(a.lock.standing(ALICE), "outside");
    await assert.rejects(
      a.runner.run(a.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "a" })),
      (e: unknown) => e instanceof CoreError && e.code === "tofu_already_pinned",
    );
    assert.equal(a.lock.pinnedOf(ALICE).length, 0, "beginBatch must not fork a second genesis over an existing root");
  } finally {
    a.runner.shutdown();
    other.runner.shutdown();
  }

  // 2. Cloud offline: multi-key `removeDevice` fails closed atomically without removing either k1 or k2 or queueing pending.
  const cluster2 = makeStationCluster();
  const cloud2 = makeCloud();
  const a2 = makeDevice("Mac A2", 173, cluster2, cloud2);
  const b2 = makeDevice("iPad B2", 174, cluster2, cloud2);
  try {
    await a2.runner.run(a2.lock.refresh(ALICE));
    await b2.runner.run(b2.lock.refresh(ALICE));
    const b2Signer = await b2.runner.run(Signer.make(b2.host));
    const k1 = `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(175)))}`;
    const k2 = `ed25519:${hex(ed25519.getPublicKey(new Uint8Array(32).fill(176)))}`;
    await a2.runner.run(a2.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [{ id: b2.mesh.id, key: k1, label: "iPad B2", sign_key: b2Signer.id }],
      certs: {},
      reason: "on",
    }));
    await a2.runner.run(a2.lock.clearTofuWal(ALICE));
    await a2.runner.run(a2.lock.addDevice(ALICE, { key: k2, id: b2.mesh.id, label: "iPad B2", sign_key: b2Signer.id }, "pair", null, false));
    assert.equal(a2.lock.chain(ALICE)?.devices.size, 3, "A2 + both same-id keys k1 & k2 must be active on chain");
    cloud2.setOnline(false);
    await assert.rejects(
      a2.runner.run(a2.lock.removeDevice(ALICE, k1, "remove B2")),
      (e: unknown) => e instanceof CoreError,
    );
    assert.equal(a2.lock.pending(ALICE).length, 0, "cloud-offline removeDevice must fail closed with zero pending");
    assert.equal(a2.lock.chain(ALICE)?.devices.size, 3, "neither k1 nor k2 may be partially removed when cloud is offline");
  } finally {
    a2.runner.shutdown();
    b2.runner.shutdown();
  }
});

test("R2 regression: concurrent vault.setup serialization & cross-station revocation tombstone veto", async () => {
  // Two stations: s1 receives DELETE (and advertises `revoked`), s2 still serves the stale pre-reg record.
  const s1Devices = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const s1Revoked = new Map<string, number>();
  const s2Devices = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const personChains = new Map<string, Entry[]>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const meshA = makeMesh(211);
  const meshB = makeMesh(212);
  const meshC = makeMesh(213);

  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");
  const stationHandler = (stationId: "st1" | "st2", meshDev: ReturnType<typeof makeMesh>, hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test", "").split("?")[0]!;
    const api = path.replace("/admin/api", "");
    const key = `${req.method} ${api}`;
    const devMap = stationId === "st1" ? s1Devices : s2Devices;
    const revMap = stationId === "st1" ? s1Revoked : new Map<string, number>();
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["logs", "builds", "carried", "bind", "rootout", "device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        const genesis = entryHash(chain[0]!);
        personChains.set(genesis, chain);
        s1Devices.clear();
        s1Revoked.clear();
        s2Devices.clear();
        return { genesis, length: chain.length };
      }
      case "GET /lock/device-keys":
        if (personChains.size > 0) return { devices: [], revoked: [] };
        return {
          devices: [...devMap.values()],
          revoked: [...revMap.entries()].map(([base, at]) => ({ base, at })),
        };
      case "PUT /lock/device-keys": {
        if (personChains.size > 0) return status(409, { error: "personal lock already exists" });
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid pre-reg" });
        const revAt = revMap.get(rec.base);
        if (revAt !== undefined && rec.at <= revAt) return status(409, { error: "pre-registration was revoked" });
        devMap.set(rec.base, rec);
        return { device: rec };
      }
      case "DELETE /lock/device-keys": {
        const base = meshDev.deviceId();
        const had = devMap.get(base);
        devMap.delete(base);
        if (stationId === "st1") {
          s1Revoked.set(base, Math.max(hostNowSecs(), had?.at ?? 0));
        }
        return { ok: true };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const cert = JSON.parse(decodeBody(req.body)) as BoxCert;
        boxes.set(cert.device, cert);
        return { box: cert };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        const v = JSON.parse(decodeBody(req.body)) as Vault;
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [] };
      case "GET /vault/asks":
        return { asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/lock":
      case "POST /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      default:
        return undefined;
    }
  };

  const makeDeviceCore = async (label: string, meshDev: ReturnType<typeof makeMesh>) => {
    const s = await started(
      base(),
      0,
      (host) => {
        const innerWire = new HostWire(host);
        return {
          request: (st, head, body, wrote, guard) =>
            innerWire.request(st, { ...head, headers: [...head.headers, ["x-test-station", st.station]] }, body, wrote, guard),
        };
      },
      (x) => {
        x.cloud.role = "owner";
        x.cloud.also = {
          stations: [
            { id: "st1", name: "S1", online: true, last_seen: 1_700_000_000 },
            { id: "st2", name: "S2", online: true, last_seen: 1_700_000_000 },
          ],
        };
        x.host.appKeys = true;
        stationReplies(x.host, (req: HttpRequest) => {
          const sid: "st1" | "st2" = req.headers.find(([k]) => k === "x-test-station")?.[1] === "st2" ? "st2" : "st1";
          return stationHandler(sid, meshDev, () => Math.floor(x.host.nowMs() / 1000))(req);
        });
      },
    );
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    subscribe(s.core, 1, 1, { topic: "vaults", workspace: "ws" });
    await s.host.time.pass(300);
    let reqId = 100;
    const emittedAll: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emittedAll.push(...s.host.takeEmitted());
        const ans = answers(emittedAll, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { host: s.host, core: s.core, ask };
  };

  const devA = await makeDeviceCore("Mac A", meshA);
  const devB = await makeDeviceCore("iPad B", meshB);
  const devC = await makeDeviceCore("Phone C", meshC);
  try {
    // Wait for B and C to pre-register on BOTH st1 and st2.
    await devB.host.time.pass(300);
    await devC.host.time.pass(300);
    assert.equal(s1Devices.has(meshB.deviceId()), true);
    assert.equal(s2Devices.has(meshB.deviceId()), true);
    assert.equal(s1Devices.has(meshC.deviceId()), true);
    assert.equal(s2Devices.has(meshC.deviceId()), true);

    // Split-brain revocation: C signs out and DELETE reaches st1 ONLY (st2 still serves C's stale record!).
    const cStale = s1Devices.get(meshC.deviceId())!;
    s1Devices.delete(meshC.deviceId());
    s1Revoked.set(meshC.deviceId(), cStale.at);
    // Verify st1 rejects a late-arriving PUT of C's stale record with 409!
    const latePutResp = stationHandler("st1", meshC, () => cStale.at)({
      method: "PUT",
      url: "https://stillfail.test/admin/api/lock/device-keys",
      headers: [],
      body: new TextEncoder().encode(JSON.stringify(cStale)),
    });
    assert.equal(latePutResp instanceof Status ? latePutResp.code : null, 409);

    // A's setupPreview queries BOTH st1 & st2 -> st1's revocation tombstone MUST veto st2's stale record for C!
    const prev = (await devA.ask("vault.setupPreview", {})) as {
      snapshotId: string;
      devices: { base: string; digest: string; status: string }[];
    };
    const bases = prev.devices.filter((d) => d.status === "ready").map((d) => d.base);
    assert.deepEqual(bases, [meshB.deviceId()], "st1 revocation tombstone must veto st2 stale pre-reg record for C");

    // Two concurrent `vault.setup` calls with different snapshots/selections -> serialized by `setupTurn`:
    // first succeeds with exact recipients (A + B), second fails cleanly with `tofu_already_pinned`, only 1 vault created!
    const prev2 = (await devA.ask("vault.setupPreview", {})) as {
      snapshotId: string;
      devices: { base: string; digest: string; status: string }[];
    };
    const bRow = prev.devices.find((d) => d.base === meshB.deviceId())!;
    const bRow2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    const p1 = devA.ask("vault.setup", { snapshotId: prev.snapshotId, trustDevices: [{ base: bRow.base, digest: bRow.digest }] });
    const p2 = devA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: bRow2.base, digest: bRow2.digest }] });
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    const okCount = [r1, r2].filter((r) => r.status === "fulfilled").length;
    const errCount = [r1, r2].filter((r) => r.status === "rejected").length;
    assert.equal(okCount, 1, "exactly one concurrent setup call may succeed");
    assert.equal(errCount, 1, "the competing concurrent setup call must fail cleanly");
    const errRes = (r1.status === "rejected" ? r1 : r2) as PromiseRejectedResult;
    assert.equal((errRes.reason as { code?: string })?.code, "tofu_already_pinned");
    assert.equal(vaults.size, 1, "only one personal vault may be created under concurrent setup");
  } finally {
    devA.core.close();
    devB.core.close();
    devC.core.close();
  }
});

test("R4 regression: cancelled restart() after acceptTofu preserves member standing & claimedChain crash recovery never rolls back claimedHead", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("MacBook A", 221, cluster, cloud);
  const b = makeDevice("iPad B", 222, cluster, cloud);
  const c = makeDevice("Phone C", 223, cluster, cloud);
  try {
    await a.runner.run(a.lock.refresh(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    await c.runner.run(c.lock.refresh(ALICE));
    const bSigner = await b.runner.run(Signer.make(b.host));
    const cSigner = await c.runner.run(Signer.make(c.host));
    b.setSignKey(bSigner.id);
    const bMeta = (await b.runner.run(b.lock.ensurePreReg(ALICE)))!;
    const cMeta = (await c.runner.run(c.lock.ensurePreReg(ALICE)))!;
    await a.runner.run(a.lock.beginBatch(ALICE, {
      ws: WS,
      devices: [
        { id: b.mesh.id, key: bMeta.key, label: "iPad B", sign_key: bSigner.id },
        { id: c.mesh.id, key: cMeta.key, label: "Phone C", sign_key: cSigner.id },
      ],
      certs: {},
      reason: "on",
    }));
    await a.runner.run(a.lock.clearTofuWal(ALICE));
    await b.runner.run(b.lock.refresh(ALICE));
    const cand = b.lock.tofuCandidate(ALICE)!;
    await b.runner.run(b.lock.acceptTofu(ALICE, {
      genesis: cand.genesis,
      head: cand.head,
      lockCodeDigest: cand.lockCodeDigest,
      reason: "r",
    }));
    assert.equal(b.lock.standing(ALICE), "member");
    assert.equal(b.lock.keyId(ALICE), bMeta.key);

    // 1. Opus P1-1: cancelling restart() at the biometric prompt MUST preserve B's TOFU member standing & preregMeta.
    const origAsk = b.host.secureAsk;
    const origGet = b.host.secureGet!;
    b.host.secureAsk = () => Effect.fail(new HostError("user_cancelled"));
    b.host.secureGet = () => Effect.fail(new HostError("user_cancelled"));
    const restartRes = await b.runner.run(Effect.result(b.lock.restart(ALICE, "restart")));
    b.host.secureAsk = origAsk;
    b.host.secureGet = origGet;
    assert.equal(restartRes._tag, "Failure");
    assert.equal(b.lock.standing(ALICE), "member", "cancelled restart() must keep TOFU-joined device as member");
    assert.equal(b.lock.keyId(ALICE), bMeta.key, "cancelled restart() must preserve claimed TOFU keyId");
    assert.ok(b.lock.preRegMeta(ALICE)?.claimed === true, "cancelled restart() must preserve claimed PreRegMeta");

    // 2. Codex P1 #5: simulate crash between writing `claimed` PreRegMeta (with claimedChain len=3) and `#pin`:
    // (a) If a stale station serves an older prefix (len=2) of the same root, merging with `claimedChain` preserves len=3 (never rolls back!).
    const keptKey = `personal-lock-${hex(new TextEncoder().encode(ALICE))}`;
    await b.runner.run(b.host.storageDelete(keptKey));
    const fullChain = [...a.lock.pinnedOf(ALICE)];
    assert.equal(fullChain.length, 3);
    cluster.chains.set(cand.genesis, fullChain.slice(0, 2)); // stale prefix missing C
    const bRecovered = new PersonalLock({
      host: b.host,
      runner: b.runner,
      cloud: cloud.call,
      device: () => Effect.succeed(b.mesh.id),
      signBase: (bytes) => Effect.succeed(b.mesh.sign(bytes)),
      label: () => "iPad B",
      changed: () => {},
      stations: cluster.env,
    });
    await b.runner.run(bRecovered.refresh(ALICE));
    assert.equal(bRecovered.standing(ALICE), "member");
    assert.equal(bRecovered.pinnedOf(ALICE).length, 3, "crash recovery must merge claimedChain and never roll back claimedHead");

    // (b) If a station serves a newer revocation branch that removed B, merging via personRules refuses to pin B!
    await b.runner.run(b.host.storageDelete(keptKey));
    cluster.chains.set(cand.genesis, fullChain);
    await a.runner.run(a.lock.removeDevice(ALICE, bMeta.key, "revoke B"));
    const bRevoked = new PersonalLock({
      host: b.host,
      runner: b.runner,
      cloud: cloud.call,
      device: () => Effect.succeed(b.mesh.id),
      signBase: (bytes) => Effect.succeed(b.mesh.sign(bytes)),
      label: () => "iPad B",
      changed: () => {},
      stations: cluster.env,
    });
    await b.runner.run(bRevoked.refresh(ALICE));
    assert.equal(bRevoked.standing(ALICE), "outside", "crash recovery must refuse to pin when station has revoked B");
    assert.equal(bRevoked.pinnedOf(ALICE).length, 0);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
    c.runner.shutdown();
  }
});

test("R4 regression: post-biometric live revocation abort, idempotent plannedVault replay, user:true WAL recovery, and 409 prereg_revoked clock-lag recovery", async () => {
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const revoked = new Map<string, number>();
  const personChains = new Map<string, Entry[]>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const putVaultPayloads: Vault[] = [];
  let failNextPutVault = false;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const meshA = makeMesh(231);
  const meshB = makeMesh(232);
  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");

  const handler = (meshDev: ReturnType<typeof makeMesh>, hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test", "").split("?")[0]!;
    const api = path.replace("/admin/api", "");
    const key = `${req.method} ${api}`;
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return { chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["device-keys"], builds: {} };
      case "POST /lock/person": {
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        const genesis = entryHash(chain[0]!);
        personChains.set(genesis, chain);
        preReg.clear();
        revoked.clear();
        return { genesis, length: chain.length };
      }
      case "GET /lock/device-keys":
        if (personChains.size > 0) return { devices: [], revoked: [] };
        return { devices: [...preReg.values()], revoked: [...revoked.entries()].map(([base, at]) => ({ base, at })) };
      case "PUT /lock/device-keys": {
        if (personChains.size > 0) return status(409, { error: "personal lock already exists" });
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid pre-reg" });
        const revAt = revoked.get(rec.base);
        if (revAt !== undefined && rec.at <= revAt) {
          return status(409, { error: "pre-registration was revoked", code: "prereg_revoked", revokedAt: revAt });
        }
        revoked.delete(rec.base);
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "DELETE /lock/device-keys": {
        const base = meshDev.deviceId();
        const had = preReg.get(base);
        const parsed = req.body && req.body.length > 0 ? (JSON.parse(decodeBody(req.body)) as { at?: number }) : {};
        const minAt = typeof parsed.at === "number" ? parsed.at : 0;
        preReg.delete(base);
        revoked.set(base, Math.max(hostNowSecs(), had?.at ?? 0, minAt));
        return { ok: true };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const cert = JSON.parse(decodeBody(req.body)) as BoxCert;
        boxes.set(cert.device, cert);
        return { box: cert };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        const v = JSON.parse(decodeBody(req.body)) as Vault;
        putVaultPayloads.push(v);
        if (failNextPutVault) {
          failNextPutVault = false;
          return status(500, { error: "simulated station crash during PUT /vault/vaults" });
        }
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
      case "GET /vault/asks":
        return { items: [], asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/lock":
      case "POST /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      default:
        return undefined;
    }
  };

  let revokeDuringBiometric = false;
  const userPrompts: string[] = [];
  const makeDev = async (label: string, meshDev: ReturnType<typeof makeMesh>, hookBiometric = false, subVaults = true) => {
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(meshDev, () => Math.floor(x.host.nowMs() / 1000)));
      if (hookBiometric) {
        const dummySeed = new Uint8Array(32).fill(99);
        x.host.secure.set("personal-signer", { value: dummySeed, user: true });
        x.host.storage.set("personal-signer-id", new TextEncoder().encode(`ed25519:${hex(ed25519.getPublicKey(dummySeed))}`));
        const origGet = x.host.secureGet!.bind(x.host);
        x.host.secureGet = (k: string, opts: { user: boolean; reason?: string }) => {
          if (opts.user) userPrompts.push(k);
          if (revokeDuringBiometric && k === "personal-signer") {
            revokeDuringBiometric = false;
            const bRec = preReg.get(meshB.deviceId());
            preReg.delete(meshB.deviceId());
            revoked.set(meshB.deviceId(), Math.max(Math.floor(x.host.nowMs() / 1000), bRec?.at ?? 0));
          }
          return origGet(k, opts);
        };
      }
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    if (subVaults) {
      subscribe(s.core, 1, 1, { topic: "vaults", workspace: "ws" });
      await s.host.time.pass(300);
    }
    let reqId = 200;
    const emittedAll: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emittedAll.push(...s.host.takeEmitted());
        const ans = answers(emittedAll, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { ...s, ask };
  };

  const devA = await makeDev("MacBook A", meshA, true, true);
  const devB = await makeDev("iPad B", meshB, false, false);
  try {
    // 1. Opus P2 #3: B lags behind a station tombstone by 10s -> preRegSetUp hits 409 prereg_revoked, advances `at = revokedAt + 1`, and succeeds!
    const bNow = Math.floor(devB.host.nowMs() / 1000);
    revoked.set(meshB.deviceId(), bNow + 10);
    await devB.ask("vault.setupPreview", {});
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    const recB = preReg.get(meshB.deviceId());
    assert.ok(recB && recB.at >= bNow + 11, "clock-lag 409 prereg_revoked must advance at = revokedAt + 1 and succeed");

    // 2. Codex P1 #7: B signs out DURING A's biometric prompt -> beforeSign re-verifies live station state and aborts with 0 genesis!
    const prev1 = (await devA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string; status: string }[] };
    const rowB1 = prev1.devices.find((d) => d.base === meshB.deviceId())!;
    assert.ok(rowB1);
    revokeDuringBiometric = true;
    await assert.rejects(
      devA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB1.base, digest: rowB1.digest }] }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
    );
    assert.equal(personChains.size, 0, "post-biometric revocation must abort before signing genesis");

    // 3. Codex P1 #4 & Opus P1-2: PUT /vault/vaults fails after plannedVault is saved in WAL -> retry replays the EXACT
    // same signed Vault record (zero split-brain DEK), unseals WAL recovery under user:true, and deletes it on completion!
    revoked.delete(meshB.deviceId());
    preReg.set(meshB.deviceId(), recB);
    const prev2 = (await devA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    failNextPutVault = true;
    await assert.rejects(
      devA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: rowB2.base, digest: rowB2.digest }] }),
    );
    assert.equal(putVaultPayloads.length, 1, "first attempt sent plannedVault once");
    const walAfterFail = devA.core.inner.adb.personal().tofuWal("s1");
    assert.ok(walAfterFail?.plannedVault, "WAL must persist complete signed plannedVault before first PUT /vault/vaults");
    const recKey = `personal-tofu-rec-${hex(new TextEncoder().encode("s1"))}`;
    assert.equal(devA.host.secure.get(recKey)?.user, true, "WAL recovery entropy MUST be sealed under user:true");

    // Codex P1 #2: View projects `setupPending === "resume"` so UI calls `vault.setup` (not `vault.create`),
    // and Core `vault.create` rejects bypassing an unfinished TOFU WAL with a second random-ID vault.
    const viewDuringResume = vaultsView(devA.core.inner, "ws") as { setupPending?: string; hasRecovery?: boolean };
    assert.equal(viewDuringResume.setupPending, "resume", "failed PUT /vault/vaults must project setupPending='resume'");
    assert.equal(viewDuringResume.hasRecovery, undefined, "uncommitted localRecoveryPub must NOT be published on BoxCert before vault commit (prevents peer borrowing)");
    await assert.rejects(
      devA.ask("vault.create", { name: "Bypass Vault" }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_setup_pending",
      "vault.create must refuse to bypass an active unfinished TOFU WAL",
    );

    // Sign-out barrier on an unrelated device/account or A does NOT delete an active WAL recovery key (Codex P1 #2).
    clearAccountPreReg(devA.core.inner, "s1");
    await devA.host.time.pass(100);
    assert.equal(devA.host.secure.has(recKey), true, "clearAccountPreReg must NOT wipe active WAL recovery entropy");

    // Retry setup -> replays byte-identical plannedVault (exact same id, sig, wrapped keys!), prompts user:true for recovery,
    // transitions to `vault_committed` / `confirm_recovery`, and deletes both WAL & recovery on `vault.confirmRecovery`!
    userPrompts.length = 0;
    const retryRes = (await devA.ask("vault.setup", {})) as { words: string; made: string };
    assert.equal(putVaultPayloads.length, 2, "retry replayed PUT /vault/vaults");
    assert.equal(putVaultPayloads[1]!.id, putVaultPayloads[0]!.id, "replayed vault must keep identical id");
    assert.equal(putVaultPayloads[1]!.sig.sig, putVaultPayloads[0]!.sig.sig, "replayed vault must reuse exact signed plannedVault (no split-brain DEK)");
    assert.ok(userPrompts.includes(recKey), "resuming WAL recovery must unseal under user:true");
    assert.equal(retryRes.words.split(" ").length, 24);
    assert.equal(devA.core.inner.adb.personal().tofuWal("s1"), null, "in-flight WAL deleted once vault commits");
    assert.equal(devA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed", "recovery keep records committed until user confirms saving");
    assert.equal((vaultsView(devA.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery");
    // Simulate crash/restart BEFORE clicking "saved": revealPendingRecovery delivers exact words behind user:true, then confirmRecovery destroys both!
    userPrompts.length = 0;
    const revealedAfterRetry = (await devA.ask("vault.revealPendingRecovery", {})) as { words: string };
    assert.equal(revealedAfterRetry.words, retryRes.words);
    assert.ok(userPrompts.includes(recKey), "revealPendingRecovery must prompt user:true");
    await devA.ask("vault.confirmRecovery", {});
    assert.equal(devA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"), null, "recovery keep cleared on confirmRecovery");
    assert.equal(devA.host.secure.has(recKey), false, "WAL recovery entropy permanently deleted on confirmRecovery");
  } finally {
    devA.core.close();
    devB.core.close();
  }
});

test("R5 state-machine fault injection: WAL persist-before-publish, mid-beforeSign genesis race, cross-ws preview honesty, and offline durable batch remove", async () => {
  const personChains = new Map<string, Entry[]>();
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  let postPersonCount = 0;
  let getDeviceKeysCalls = 0;
  let injectCompetingRootOnSecondGet = false;
  let deliverCompetingRoot: (() => Promise<void>) | null = null;
  let stationsOffline = false;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const makeEd = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
    return { seed, id };
  };
  const signE = (k: { seed: Uint8Array; id: string }, raw: Omit<Entry, "sig">): Entry => ({
    ...raw,
    sig: { key: k.id, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(raw as Entry)), k.seed)) },
  });

  const meshA = makeMesh(241);
  const meshB = makeMesh(242);
  const meshOther = makeMesh(240);
  const otherKey = makeEd(243);
  const competingGenesis = signE(otherKey, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 1_795_890_000,
    kind: "genesis",
    body: { sub: "s1", device: { key: otherKey.id, id: meshOther.deviceId(), label: "Other Mac", sign_key: otherKey.id } },
  });
  const competingRoot = entryHash(competingGenesis);
  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");

  const handler = (hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    if (stationsOffline && key === "POST /lock/person") {
      return status(503, { error: "offline" });
    }
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        postPersonCount++;
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        if (chain.length > 0) personChains.set(entryHash(chain[0]!), chain);
        return { genesis: chain[0] ? entryHash(chain[0]) : "", length: chain.length };
      }
      case "GET /lock/device-keys":
        return { devices: [...preReg.values()], revoked: [] };
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [], memberChains: {}, memberRoles: { s1: "owner" } };
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [] };
      case "GET /vault/items":
      case "GET /vault/asks":
        return { items: [], asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/lock":
      case "POST /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      default:
        return undefined;
    }
  };

  let failWalWrites = false;
  let failPendingWrites = false;
  const walKey = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
  const pendingKey = `personal-lock-pending-${hex(new TextEncoder().encode("s1"))}`;

  const makeDev = async (label: string, meshDev: ReturnType<typeof makeMesh>, hookStorage = false) => {
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      if (hookStorage) {
        stationLater(x.host, (req: HttpRequest) => {
          const p = new URL(req.url).pathname;
          if (req.method === "GET" && p.endsWith("/lock/device-keys")) {
            getDeviceKeysCalls++;
            // Call 1 = setupPreview, Call 2 = pre-biometric verifySelectedLive, Call 3 = post-biometric beforeSign!
            if (injectCompetingRootOnSecondGet && getDeviceKeysCalls === 3 && deliverCompetingRoot !== null) {
              injectCompetingRootOnSecondGet = false;
              personChains.set(competingRoot, [competingGenesis]);
              return deliverCompetingRoot().then(() => jsonResponse(200, { devices: [...preReg.values()], revoked: [] }));
            }
          }
          return undefined;
        });
        const origSet = x.host.storageSet.bind(x.host);
        x.host.storageSet = (k: string, v: Uint8Array) => {
          if (failWalWrites && k === walKey) {
            return Effect.fail(new Error("simulated disk full on WAL"));
          }
          if (failPendingWrites && k === pendingKey) {
            return Effect.fail(new Error("simulated disk full on pending"));
          }
          return origSet(k, v);
        };
      }
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    let reqId = 300;
    const emitted: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emitted.push(...s.host.takeEmitted());
        const ans = answers(emitted, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { ...s, ask };
  };

  const sA = await makeDev("MacBook A", meshA, true);
  const sB = await makeDev("iPad B", meshB, false);

  try {
    await sB.ask("vault.setupPreview", {});
    await sB.core.inner.runner.run(new Vaults(sB.core.inner, "ws", null).preRegSetUp());
    assert.equal(preReg.size, 1);

    // 0. The station keeping only a chain that does not hold as s1's (another person's): no lock known is not no lock.
    // `vault.setup` begins no genesis (personal-lock.ts `beginBatch` `heardNone`), nothing sent, the person not asked.
    const s2Key = makeEd(244);
    const notS1 = signE(s2Key, {
      v: 1,
      ws: "person:s2",
      seq: 0,
      prev: null,
      at: 1_795_890_000,
      kind: "genesis",
      body: { sub: "s2", device: { key: s2Key.id, id: meshOther.deviceId(), label: "s2's Mac", sign_key: s2Key.id } },
    });
    personChains.set(entryHash(notS1), [notS1]);
    const prev0 = (await sA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const row0 = prev0.devices.find((d) => d.base === meshB.deviceId())!;
    const asked0 = sA.host.secureAsked.length;
    await assert.rejects(
      sA.ask("vault.setup", { snapshotId: prev0.snapshotId, trustDevices: [{ base: row0.base, digest: row0.digest }] }),
      (e: unknown) => (e as { code?: string }).code === "personal_unknown",
    );
    assert.equal(postPersonCount, 0, "no genesis sent");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "no WAL");
    assert.equal(sA.host.secureAsked.length, asked0, "the person not asked");
    personChains.delete(entryHash(notS1));

    // 1. Codex P1 #3 + UX ambiguity rule: same-name or unnamed device is marked ambiguous & unchecked by default;
    // fail local storage on WAL write -> first attempt AND in-process retry MUST send ZERO POST /lock/person!
    const prev1 = (await sA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string; ambiguous?: boolean; defaultChecked?: boolean }[] };
    const rowB = prev1.devices.find((d) => d.base === meshB.deviceId())!;
    assert.ok(rowB);
    assert.equal(rowB.ambiguous, undefined, "distinctly named device must not be flagged ambiguous");
    assert.equal(rowB.defaultChecked, true, "distinctly named fresh device must be defaultChecked");
    // Give A the exact same device name as B -> B becomes ambiguous and unchecked by default!
    prefsDevice(sA.core.inner.data, { app: "desktop", machine: "iPad B" });
    const prevAmb = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowBAmb = prevAmb.devices.find((d) => d.base === meshB.deviceId())!;
    assert.equal(rowBAmb.ambiguous, true, "duplicate-named device must be flagged ambiguous");
    assert.equal(rowBAmb.defaultChecked, false, "ambiguous device must NOT be defaultChecked");
    prefsDevice(sA.core.inner.data, { app: "desktop", machine: "MacBook A" });

    failWalWrites = true;
    await assert.rejects(
      sA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB.base, digest: rowB.digest }] }),
    );
    assert.equal(postPersonCount, 0, "failed WAL disk write must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "failed WAL disk write must NOT publish unpersisted WAL into memory");
    // Retry while storage STILL fails: MUST STILL send ZERO POST /lock/person!
    const prev1b = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB1b = prev1b.devices.find((d) => d.base === meshB.deviceId())!;
    await assert.rejects(
      sA.ask("vault.setup", { snapshotId: prev1b.snapshotId, trustDevices: [{ base: rowB1b.base, digest: rowB1b.digest }] }),
    );
    assert.equal(postPersonCount, 0, "retry after failed WAL write must STILL send ZERO POST /lock/person before WAL is on disk");
    failWalWrites = false;

    // 2. Codex P1 #4: Competing root delivered on `#heard` DURING post-biometric GET /lock/device-keys in `beforeSign`
    // MUST abort cleanly with `tofu_already_pinned` and send ZERO POST /lock/person!
    getDeviceKeysCalls = 0;
    injectCompetingRootOnSecondGet = true;
    deliverCompetingRoot = async () => {
      await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    };
    const prev2 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    await assert.rejects(
      sA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: rowB2.base, digest: rowB2.digest }] }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_already_pinned",
    );
    assert.equal(postPersonCount, 0, "competing root arriving during beforeSign must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "aborted competing-root setup must leave no WAL");

    // 3. Opus P2 #2: Cross-workspace unfinished WAL -> W2 setupPreview returns pendingReason='other_workspace' & empty devices.
    const dummyKey = makeEd(244);
    const dummyG = signE(dummyKey, {
      v: 1,
      ws: "person:s1",
      seq: 0,
      prev: null,
      at: 1_795_890_000,
      kind: "genesis",
      body: { sub: "s1", device: { key: dummyKey.id, id: meshA.deviceId(), label: "Mac", sign_key: dummyKey.id } },
    });
    const sW2 = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      x.host.storage.set(
        walKey,
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            sub: "s1",
            ws: "ws-other",
            root: entryHash(dummyG),
            chain: [dummyG],
            certs: {},
            chainStations: [],
            stage: "chain_taken",
          }),
        ),
      );
    });
    try {
      sW2.core.inner.mesh = () => Effect.succeed(meshA as never);
      sW2.core.inner.meshNow = () => meshA as never;
      await sW2.core.inner.runner.run(sW2.core.inner.adb.personal().refresh("s1"));
      const w2View = vaultsView(sW2.core.inner, "ws") as { setupPending?: string };
      assert.equal(w2View.setupPending, "other_workspace", "W2 vaultsView must project setupPending='other_workspace'");
      const emittedW2: ReturnType<typeof sW2.host.takeEmitted> = [];
      call(sW2.core, 1, 777, "vault.setupPreview", { workspace: "ws" });
      let w2Preview: { pendingReason?: string; devices: unknown[] } | null = null;
      for (let i = 0; i < 40; i++) {
        await sW2.host.time.pass(50);
        emittedW2.push(...sW2.host.takeEmitted());
        const ans = answers(emittedW2, 777);
        if (ans && "ok" in ans) {
          w2Preview = ans.ok as { pendingReason?: string; devices: unknown[] };
          break;
        }
      }
      assert.ok(w2Preview);
      assert.equal(w2Preview.pendingReason, "other_workspace", "W2 setupPreview must report pendingReason='other_workspace'");
      assert.deepEqual(w2Preview.devices, [], "W2 setupPreview must not offer checkboxes while W1 WAL is unfinished");
    } finally {
      sW2.core.close();
    }

    // 4. Multi-key sibling removal while stations are offline commits BOTH sibling removals atomically via Cloud CAS (zero pending).
    personChains.clear();
    const sOff = await makeDev("Mac Offline", meshA, true);
    try {
      const pOff = sOff.core.inner.adb.personal();
      await sOff.core.inner.runner.run(pOff.begin("s1", "init"));
      const k1 = makeEd(245);
      const k2 = makeEd(246);
      const multiBase = makeMesh(247).deviceId();
      await sOff.core.inner.runner.run(pOff.addDevice("s1", { key: k1.id, id: multiBase, label: "iPad", sign_key: k1.id }, "add1"));
      await sOff.core.inner.runner.run(pOff.addDevice("s1", { key: k2.id, id: multiBase, label: "iPad", sign_key: k2.id }, "add2"));
      assert.equal([...(pOff.chain("s1")?.devices.values() ?? [])].filter((d) => d.id === multiBase).length, 2);

      // Stations go offline while Cloud stays online -> removeDevice commits BOTH sibling removals atomically to Cloud CAS!
      stationsOffline = true;
      const res = await sOff.core.inner.runner.run(pOff.removeDevice("s1", k1.id, "rm-ok"));
      assert.equal(res?.pending, undefined, "cloud-coordinated batch remove commits immediately without pending");
      assert.equal(sOff.host.storage.has(pendingKey), false, "no pending file written");
      assert.equal(pOff.pending("s1").length, 0, "no pending rows");
      assert.equal([...(pOff.chain("s1")?.devices.values() ?? [])].filter((d) => d.id === multiBase).length, 0, "BOTH sibling keys atomically removed on chain");
    } finally {
      stationsOffline = false;
      failPendingWrites = false;
      sOff.core.close();
    }
  } finally {
    failWalWrites = false;
    failPendingWrites = false;
    stationsOffline = false;
    sA.core.close();
    sB.core.close();
  }
});


test("R6 state invariants: unconfirmed WAL resume reconciliation, signed label tamper rejection, exact vault/recovery identity, post-biometric reveal auth check, and durable cleanup_pending", async () => {
  const personChains = new Map<string, Entry[]>();
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const revoked = new Map<string, number>();
  const boxes: unknown[] = [];
  const vaults: unknown[] = [];
  let postPersonCount = 0;
  let stationsOffline = false;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const makeEd = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
    return { seed, id };
  };
  const signE = (k: { seed: Uint8Array; id: string }, raw: Omit<Entry, "sig">): Entry => ({
    ...raw,
    sig: { key: k.id, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(raw as Entry)), k.seed)) },
  });

  const meshA = makeMesh(251);
  const meshB = makeMesh(252);
  const meshOther = makeMesh(250);
  const otherKey = makeEd(253);
  const competingGenesis = signE(otherKey, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 1_795_890_000,
    kind: "genesis",
    body: { sub: "s1", device: { key: otherKey.id, id: meshOther.deviceId(), label: "Other Mac", sign_key: otherKey.id } },
  });
  const competingRoot = entryHash(competingGenesis);
  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");

  const handler = (hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    if (stationsOffline && key === "POST /lock/person") {
      return status(503, { error: "offline" });
    }
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        postPersonCount++;
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        if (chain.length > 0) personChains.set(entryHash(chain[0]!), chain);
        return { genesis: chain[0] ? entryHash(chain[0]) : "", length: chain.length };
      }
      case "GET /lock/device-keys":
        return {
          devices: [...preReg.values()],
          revoked: [...revoked.entries()].map(([base, at]) => ({ base, at })),
        };
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const c = JSON.parse(decodeBody(req.body)) as { device?: string };
        const idx = boxes.findIndex((b) => (b as { device?: string }).device === c.device);
        if (idx >= 0) boxes[idx] = { ...c, sub: "s1" };
        else boxes.push({ ...c, sub: "s1" });
        return { box: { ...c, sub: "s1" } };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults] };
      case "PUT /vault/vaults": {
        const v = JSON.parse(decodeBody(req.body)) as { id?: string };
        const idx = vaults.findIndex((x) => (x as { id?: string }).id === v.id);
        if (idx >= 0) vaults[idx] = v;
        else vaults.push(v);
        return { vault: v };
      }
      case "GET /vault/items":
      case "GET /vault/asks":
        return { items: [], asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/lock":
      case "POST /v1/me/lock":
        return { entries: [...personChains.values()][0] ?? [] };
      default:
        return undefined;
    }
  };

  const walKey = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
  const recKey = `personal-tofu-rec-${hex(new TextEncoder().encode("s1"))}`;
  let failSecureDelete = false;
  let onRevealPrompt: (() => void) | null = null;

  const makeDev = async (label: string, meshDev: ReturnType<typeof makeMesh>, hook = false) => {
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      if (hook) {
        const origDel = x.host.secureDelete!.bind(x.host);
        x.host.secureDelete = (k: string) => {
          if (failSecureDelete && k === recKey) return Effect.fail(new HostError("simulated keychain delete error"));
          return origDel(k);
        };
        const origGet = x.host.secureGet!.bind(x.host);
        x.host.secureGet = (k: string, opts: { user: boolean; reason?: string }) => {
          if (k === recKey && onRevealPrompt !== null) {
            const cb = onRevealPrompt;
            onRevealPrompt = null;
            cb();
          }
          return origGet(k, opts);
        };
      }
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    let reqId = 500;
    const emitted: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emitted.push(...s.host.takeEmitted());
        const ans = answers(emitted, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { ...s, ask };
  };

  const sA = await makeDev("MacBook A", meshA, true);
  const sB = await makeDev("iPad B", meshB, false);

  try {
    // 1. Codex P1 #2: Signed `label` tamper detection + digest binding.
    await sB.ask("vault.setupPreview", {});
    await sB.core.inner.runner.run(new Vaults(sB.core.inner, "ws", null).preRegSetUp());
    const recB = preReg.get(meshB.deviceId())!;
    assert.ok(recB);
    const tamperedLabel = { ...recB, label: "Spoofed Name" };
    assert.equal(verifyPreRegClient(tamperedLabel, { ws: "ws", sub: "s1", nowSecs: Math.floor(sA.host.nowMs() / 1000) }), null, "directory rewriting label must fail signature verification");
    const d1 = tofuRecordDigest({ ws: "ws", sub: "s1", base: recB.base, key: recB.key, sign_key: recB.sign_key, box: recB.box, label: recB.label, at: recB.at });
    const d2 = tofuRecordDigest({ ws: "ws", sub: "s1", base: recB.base, key: recB.key, sign_key: recB.sign_key, box: recB.box, label: "Other Name", at: recB.at });
    assert.notEqual(d1, d2, "snapshot digest must bind label");

    // 2. Codex P1 #1a: First broadcast fails offline (WAL persisted in stage "publishing"); before resume, a competing
    // valid root appears on station (in #seen, NOT pinned). Resuming MUST abort with tofu_already_pinned & send ZERO POSTs!
    const prev1 = (await sA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowB1 = prev1.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB1.base, digest: rowB1.digest }] }));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing");
    stationsOffline = false;
    postPersonCount = 0;
    personChains.set(competingRoot, [competingGenesis]);
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_already_pinned",
    );
    assert.equal(postPersonCount, 0, "resuming unconfirmed WAL when competing root exists on station must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "unaccepted WAL must be cleared on competing-root reconciliation");

    // 3. Codex P1 #1b: First broadcast fails offline (WAL in "publishing" with selected B); before resume, B is REVOKED!
    // Resuming MUST re-verify live revocations, reject with tofu_snapshot_stale, clear WAL, and send ZERO POSTs!
    personChains.clear();
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    const prev2 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: rowB2.base, digest: rowB2.digest }] }));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing");
    stationsOffline = false;
    postPersonCount = 0;
    preReg.delete(meshB.deviceId());
    revoked.set(meshB.deviceId(), recB.at + 5);
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
    );
    assert.equal(postPersonCount, 0, "resuming unconfirmed WAL after selected device revocation must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "stale unaccepted WAL must be discarded after live revocation check");

    // 4. Codex P1 #3: A completes TOFU setup -> B cannot steal A's WAL, and conversely if B independently creates V_B
    // with its own recoveryPub_B BEFORE A commits plannedVault, A MUST return words=null & NOT enter vault_committed!
    revoked.clear();
    preReg.set(recB.base, recB);
    const prev3 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB3 = prev3.devices.find((d) => d.base === meshB.deviceId())!;
    const okA = (await sA.ask("vault.setup", { snapshotId: prev3.snapshotId, trustDevices: [{ base: rowB3.base, digest: rowB3.digest }] })) as { words: string | null; made: string | null };
    assert.ok(typeof okA.words === "string" && okA.words.split(" ").length === 24, "normal TOFU setup must return 24 recovery words");
    assert.ok(typeof okA.made === "string");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null);
    assert.equal(sA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed");
    assert.equal((vaultsView(sA.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery");

    // 5. Codex P1 #4: `revealPendingRecovery` invalidating auth/capability during biometric prompt MUST refuse without words!
    onRevealPrompt = () => {
      sA.core.inner.store.authGen.bumpWorkspace("ws");
    };
    await assert.rejects(sA.ask("vault.revealPendingRecovery", {}));
    // With valid capability, `revealPendingRecovery` returns the exact 24 words!
    const revealed = (await sA.ask("vault.revealPendingRecovery", {})) as { words: string };
    assert.equal(revealed.words, okA.words);

    // 6. Codex P2 #1: `confirmRecovery` MUST persist `cleanup_pending` BEFORE deleting secure storage, MUST fail when
    // secureDelete fails, MUST hide the confirm_recovery card immediately, and MUST finish cleanly on retry!
    const keepKey = `personal-tofu-rec-keep-${hex(new TextEncoder().encode("s1"))}`;
    failSecureDelete = true;
    await assert.rejects(sA.ask("vault.confirmRecovery", {}));
    const rawKeepAfterFail = sA.host.storage.get(keepKey);
    assert.ok(rawKeepAfterFail, "recovery keep must stay persisted as cleanup_pending while secureDelete failed");
    assert.equal((JSON.parse(new TextDecoder().decode(rawKeepAfterFail)) as { status: string }[])[0]?.status, "cleanup_pending");
    assert.equal((vaultsView(sA.core.inner, "ws") as { setupPending?: string }).setupPending, undefined, "confirm_recovery card must never reappear once cleanup_pending is persisted");
    assert.ok(sA.host.secure.has(recKey), "failed secureDelete leaves entropy tracked by cleanup_pending");
    failSecureDelete = false;
    await sA.ask("vault.confirmRecovery", {});
    assert.equal(sA.host.secure.has(recKey), false, "retry confirmRecovery must delete sealed recovery entropy");
    assert.equal(sA.host.storage.has(keepKey), false, "retry confirmRecovery must delete recovery keep after secureDelete succeeds");

    // 7. Codex P1 #3b: B wins vault creation first with its own recoveryPub_B while A holds an unfinished cert_published WAL
    // with localRecoveryPub_A -> A resumes `vault.setup` -> MUST return words: null and NOT enter `vault_committed`!
    const sRace = await makeDev("Mac Race", meshA, true);
    try {
      const pRace = sRace.core.inner.adb.personal();
      await sRace.core.inner.runner.run(pRace.refresh("s1"));
      const curChain = [...personChains.values()][0]!;
      const localEnt = new Uint8Array(32).fill(77);
      await sRace.core.inner.runner.run(pRace.saveTofuWalRecovery("s1", localEnt));
      const localRecPub = recoveryPair(localEnt).pub;
      sRace.host.storage.set(
        walKey,
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            sub: "s1",
            ws: "ws",
            root: entryHash(curChain[0]!),
            chain: curChain,
            certs: {},
            chainStations: ["ws/st"],
            stage: "cert_published",
            localRecoveryPub: localRecPub,
            plannedVaultId: "v_uncreated_plan_a",
          }),
        ),
      );
      // Force reload WAL on fresh PersonalLock load path:
      const sRace2 = await started(base(), 0, undefined, (x) => {
        x.cloud.role = "owner";
        x.host.appKeys = true;
        stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
        for (const [k, v] of sA.host.storage.entries()) x.host.storage.set(k, v.slice());
        for (const [k, v] of sA.host.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
        x.host.storage.set(walKey, sRace.host.storage.get(walKey)!.slice());
        x.host.secure.set(recKey, { value: localEnt.slice(), user: true });
      });
      try {
        sRace2.core.inner.mesh = () => Effect.succeed(meshA as never);
        sRace2.core.inner.meshNow = () => meshA as never;
        await sRace2.core.inner.runner.run(sRace2.core.inner.adb.personal().refresh("s1"));
        const em: ReturnType<typeof sRace2.host.takeEmitted> = [];
        call(sRace2.core, 1, 901, "vault.setup", { workspace: "ws" });
        let ans: { words: string | null; made: string | null } | null = null;
        for (let i = 0; i < 40; i++) {
          await sRace2.host.time.pass(50);
          em.push(...sRace2.host.takeEmitted());
          const a = answers(em, 901);
          if (a && "ok" in a) {
            ans = a.ok as { words: string | null; made: string | null };
            break;
          }
        }
        assert.ok(ans, "resumed setup must answer cleanly when another device already created a personal vault");
        assert.equal(ans.words, null, "must NOT show local recovery words that cannot unseal the existing vault");
        assert.equal(sRace2.core.inner.adb.personal().tofuWal("s1"), null, "must NOT enter vault_committed for an unrelated vault");
        assert.equal(sRace2.host.secure.has(recKey), false, "must destroy unused local recovery entropy");
        assert.equal((vaultsView(sRace2.core.inner, "ws") as { setupPending?: string }).setupPending, undefined);
      } finally {
        sRace2.core.close();
      }
    } finally {
      sRace.core.close();
    }
  } finally {
    failSecureDelete = false;
    stationsOffline = false;
    sA.core.close();
    sB.core.close();
  }
});


test("R7 state invariants: station-only full-batch reconciliation, competing-root guard, legacy signed WAL fail-closed, peer BoxCert vs plannedVault recovery, and post-biometric vaultGen check", async () => {
  const personChains = new Map<string, Entry[]>();
  let cloudPersonEntries: Entry[] = [];
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const revoked = new Map<string, number>();
  const boxes: unknown[] = [];
  const vaults: unknown[] = [];
  let postPersonCount = 0;
  let stationsOffline = false;
  let stationPersonOffline = false;
  let failNextPutVault = false;
  let onLoadRecoveryPrompt: (() => void) | null = null;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const makeEd = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
    return { seed, id };
  };
  const signE = (k: { seed: Uint8Array; id: string }, raw: Omit<Entry, "sig">): Entry => ({
    ...raw,
    sig: { key: k.id, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(raw as Entry)), k.seed)) },
  });

  const meshA = makeMesh(201);
  const meshB = makeMesh(202);
  const meshOther = makeMesh(203);
  const otherKey = makeEd(204);
  const competingGenesis = signE(otherKey, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 1_795_890_000,
    kind: "genesis",
    body: { sub: "s1", device: { key: otherKey.id, id: meshOther.deviceId(), label: "Other Mac", sign_key: otherKey.id } },
  });
  const competingRoot = entryHash(competingGenesis);
  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");

  const handler = (hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    if (stationsOffline && key === "POST /lock/person") return status(503, { error: "offline" });
    if (stationPersonOffline && key === "GET /lock/person") return status(503, { error: "offline" });
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        postPersonCount++;
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        if (chain.length > 0) personChains.set(entryHash(chain[0]!), chain);
        return { genesis: chain[0] ? entryHash(chain[0]) : "", length: chain.length };
      }
      case "GET /lock/device-keys":
        return {
          devices: [...preReg.values()],
          revoked: [...revoked.entries()].map(([base, at]) => ({ base, at })),
        };
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const c = JSON.parse(decodeBody(req.body)) as { device?: string };
        const idx = boxes.findIndex((b) => (b as { device?: string }).device === c.device);
        if (idx >= 0) boxes[idx] = { ...c, sub: "s1" };
        else boxes.push({ ...c, sub: "s1" });
        return { box: { ...c, sub: "s1" } };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults] };
      case "PUT /vault/vaults": {
        if (failNextPutVault) {
          failNextPutVault = false;
          return status(503, { error: "put_vault_failed" });
        }
        const v = JSON.parse(decodeBody(req.body)) as { id?: string };
        const idx = vaults.findIndex((x) => (x as { id?: string }).id === v.id);
        if (idx >= 0) vaults[idx] = v;
        else vaults.push(v);
        return { vault: v };
      }
      case "GET /vault/items":
      case "GET /vault/asks":
        return { items: [], asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/personal-lock":
        return { entries: cloudPersonEntries };
      case "POST /v1/me/personal-lock":
        return { entries: cloudPersonEntries };
      default:
        return undefined;
    }
  };

  const walKey = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
  const recKey = `personal-tofu-rec-${hex(new TextEncoder().encode("s1"))}`;

  const makeDev = async (label: string, meshDev: ReturnType<typeof makeMesh>, hook = false) => {
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      if (hook) {
        const origGet = x.host.secureGet!.bind(x.host);
        x.host.secureGet = (k: string, opts: { user: boolean; reason?: string }) => {
          if (k === recKey && onLoadRecoveryPrompt !== null) {
            const cb = onLoadRecoveryPrompt;
            onLoadRecoveryPrompt = null;
            cb();
          }
          return origGet(k, opts);
        };
      }
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    let reqId = 700;
    const emitted: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emitted.push(...s.host.takeEmitted());
        const ans = answers(emitted, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { ...s, ask };
  };

  const sA = await makeDev("MacBook A", meshA, true);
  const sB = await makeDev("iPad B", meshB, false);

  try {
    await sB.ask("vault.setupPreview", {});
    await sB.core.inner.runner.run(new Vaults(sB.core.inner, "ws", null).preRegSetUp());
    const recB = preReg.get(meshB.deviceId())!;
    assert.ok(recB);

    // 1. Codex R6 P1 #1a: Station returns ONLY genesis prefix [g0] of a 2-entry [g0, devB] publishing WAL ->
    // MUST NOT promote to chain_taken; if B is revoked, resume rejects tofu_snapshot_stale with 0 POSTs!
    const prev1 = (await sA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowB1 = prev1.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB1.base, digest: rowB1.digest }] }));
    const wal1 = sA.core.inner.adb.personal().tofuWal("s1")!;
    assert.equal(wal1.stage, "publishing");
    assert.equal(wal1.chain.length, 2);
    stationsOffline = false;
    postPersonCount = 0;
    // Station holds ONLY genesis prefix [g0], and B has been revoked!
    personChains.set(wal1.root, [wal1.chain[0]!]);
    preReg.delete(recB.base);
    revoked.set(recB.base, recB.at + 5);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing", "genesis-only prefix must NOT promote multi-entry WAL to chain_taken");
    assert.equal(sA.core.inner.adb.personal().pinnedOf("s1").length, 0, "genesis-only prefix must NOT pin incomplete batch");
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
    );
    assert.equal(postPersonCount, 0, "revoked device under genesis-only prefix must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null);

    // 2. Codex R6 P1 #1b: Simultaneous competing root + own full batch (with own batch LAST so #best picks own root)
    // MUST NOT promote or clear competing candidate; resume rejects tofu_already_pinned with 0 POSTs!
    personChains.clear();
    revoked.clear();
    preReg.set(recB.base, recB);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    const prev2 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: rowB2.base, digest: rowB2.digest }] }));
    const wal2 = sA.core.inner.adb.personal().tofuWal("s1")!;
    assert.equal(wal2.stage, "publishing");
    stationsOffline = false;
    postPersonCount = 0;
    // Competing root first, wal2.chain LAST (so #best picks wal2.chain!)
    personChains.set(competingRoot, [competingGenesis]);
    personChains.set(wal2.root, wal2.chain);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing", "simultaneous competing root must block WAL promotion");
    assert.equal(sA.core.inner.adb.personal().pinnedOf("s1").length, 0);
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_already_pinned",
    );
    assert.equal(postPersonCount, 0, "competing root alongside own batch must send ZERO POST /lock/person");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null);

    // 3. Codex R6 P1 #1c: Cloud fallback returning wal.chain while stations are unreachable MUST NOT promote WAL!
    personChains.clear();
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    const prev3 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB3 = prev3.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev3.snapshotId, trustDevices: [{ base: rowB3.base, digest: rowB3.digest }] }));
    const wal3 = sA.core.inner.adb.personal().tofuWal("s1")!;
    assert.equal(wal3.stage, "publishing");
    stationPersonOffline = true;
    cloudPersonEntries = wal3.chain;
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing", "cloud fallback must NEVER promote WAL to chain_taken");
    assert.equal(sA.core.inner.adb.personal().pinnedOf("s1").length, 0);
    stationPersonOffline = false;
    stationsOffline = false;
    cloudPersonEntries = [];

    // 4. Codex R6 P1 #2: Legacy pre-R6 "signed" WAL with device add & NO `selected` fails closed with tofu_snapshot_stale & 0 POSTs!
    const legacyWal = {
      v: 1,
      sub: "s1",
      ws: "ws",
      root: wal3.root,
      chain: wal3.chain,
      certs: wal3.certs,
      chainStations: [],
      stage: "signed",
    };
    const sLegacy = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      for (const [k, v] of sA.host.storage.entries()) x.host.storage.set(k, v.slice());
      for (const [k, v] of sA.host.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
      x.host.storage.set(walKey, new TextEncoder().encode(JSON.stringify(legacyWal)));
    });
    try {
      sLegacy.core.inner.mesh = () => Effect.succeed(meshA as never);
      sLegacy.core.inner.meshNow = () => meshA as never;
      await sLegacy.core.inner.runner.run(sLegacy.core.inner.adb.personal().refresh("s1"));
      postPersonCount = 0;
      const emLeg: ReturnType<typeof sLegacy.host.takeEmitted> = [];
      call(sLegacy.core, 1, 910, "vault.setup", { workspace: "ws" });
      let legErr: { code?: string } | null = null;
      for (let i = 0; i < 40; i++) {
        await sLegacy.host.time.pass(50);
        emLeg.push(...sLegacy.host.takeEmitted());
        const a = answers(emLeg, 910);
        if (a && "error" in a) {
          legErr = a.error as { code?: string };
          break;
        }
      }
      assert.equal(legErr?.code, "tofu_snapshot_stale", "legacy signed WAL lacking selected targets must fail closed");
      assert.equal(postPersonCount, 0, "legacy signed WAL fail-closed must send ZERO POST /lock/person");
      assert.equal(sLegacy.core.inner.adb.personal().tofuWal("s1"), null);
    } finally {
      sLegacy.core.close();
    }

    // 5. Codex R6 P1 #3 & P1 #4:
    // First attempt saves `plannedVault` sealed to `localRecoveryPub_A`, then PUT /vault/vaults fails.
    // Before retry, peer B publishes a NEWER BoxCert with `recoveryPub_B` (no vault created by B).
    // (a) During first retry's biometric prompt (`loadTofuWalRecovery`), `vault.lock` (`bumpVault`) fires -> MUST fail without emitting words!
    // (b) On second retry (clean auth), A MUST keep `localRecoveryPub_A`, replay `plannedVault`, prove `openSeal`,
    //     return `words_A` (24 words), enter `vault_committed`, and NOT delete `tofuRecoveryAs(sub)`!
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().clearTofuWal("s1"));
    personChains.clear();
    boxes.length = 0;
    vaults.length = 0;
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    const prev5 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB5 = prev5.devices.find((d) => d.base === meshB.deviceId())!;
    failNextPutVault = true;
    await assert.rejects(
      sA.ask("vault.setup", { snapshotId: prev5.snapshotId, trustDevices: [{ base: rowB5.base, digest: rowB5.digest }] }),
    );
    const wal5 = sA.core.inner.adb.personal().tofuWal("s1")!;
    assert.ok(wal5.plannedVault, "plannedVault persisted before PUT failure");
    assert.ok(wal5.localRecoveryPub, "localRecoveryPub persisted");
    assert.ok(sA.host.secure.has(recKey), "local recovery entropy sealed in secure storage");

    // Peer B publishes a newer BoxCert with its own recoveryPub_B (no V_B created).
    await sB.core.inner.runner.run(sB.core.inner.adb.personal().refresh("s1"));
    const peerEnt = new Uint8Array(32).fill(99);
    const peerRecPub = recoveryPair(peerEnt).pub;
    const bSigner = await sB.core.inner.runner.run(Signer.make(sB.host));
    assert.equal(bSigner.id, recB.sign_key);
    const bValidCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: recB.base, box: recB.box, recovery: peerRecPub, at: Math.floor(sA.host.nowMs() / 1000) + 120 },
      TAG.box,
      bSigner,
    );
    boxes.push({ ...bValidCert, sub: "s1" });

    // (a) Codex P1 #4: vault.lock (`bumpAllVaults`) fires DURING `loadTofuWalRecovery` -> MUST reject without emitting words!
    onLoadRecoveryPrompt = () => {
      sA.core.inner.store.authGen.bumpAllVaults();
    };
    await assert.rejects(sA.ask("vault.setup", {}));
    assert.ok(sA.host.secure.has(recKey), "aborted post-biometric auth failure must keep recovery entropy intact");

    // (b) Codex P1 #3: Retry with valid auth -> MUST NOT delete localRecoveryPub_A because peer published newer BoxCert!
    const ok5 = (await sA.ask("vault.setup", {})) as { words: string | null; made: string | null };
    assert.ok(typeof ok5.words === "string" && ok5.words.split(" ").length === 24, "must return local recovery words that unseal replayed plannedVault even when peer published newer BoxCert");
    assert.equal(ok5.made, wal5.plannedVaultId);
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null);
    assert.equal(sA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed");
    assert.ok(sA.host.secure.has(recKey), "must retain recovery entropy until explicit vault.confirmRecovery");
    // Verify the returned words actually unseal the committed vault on station!
    const committedV = vaults.find((v) => (v as { id?: string }).id === ok5.made) as { id: string; epoch: number; recovery: string };
    assert.ok(committedV);
    const dekOpened = openSeal(recoveryPair(fromWords(ok5.words)).priv, committedV.recovery, keyContext("ws", committedV.id, committedV.epoch));
    assert.ok(dekOpened.length > 0, "returned words must cryptographically unseal committed plannedVault");

    // 6. Multi-station same-root revocation merge during WAL reconciliation:
    // Station 1 returns `[g0, devB, removeB]`, Station 2 returns stale `[g0, devB]` (last in list so `#best` picks it).
    // `#heard` MUST merge same-root candidates under `personRules` and pin `[g0, devB, removeB]` (never dropping `removeB`)!
    const kRev = makeEd(208);
    const kRemB = makeEd(209);
    const gRev = signE(kRev, {
      v: 1,
      ws: "person:s1",
      seq: 0,
      prev: null,
      at: 1_795_890_010,
      kind: "genesis",
      body: { sub: "s1", device: { key: kRev.id, id: meshA.deviceId(), label: "MacBook A", sign_key: kRev.id } },
    });
    const addBRev = signE(kRev, {
      v: 1,
      ws: "person:s1",
      seq: 1,
      prev: entryHash(gRev),
      at: 1_795_890_011,
      kind: "device",
      body: { key: kRemB.id, id: meshB.deviceId(), label: "iPad B", sign_key: kRemB.id },
    });
    const remBRev = signE(kRev, {
      v: 1,
      ws: "person:s1",
      seq: 2,
      prev: entryHash(addBRev),
      at: 1_795_890_012,
      kind: "device.remove",
      body: { key: kRemB.id },
    });
    const sMerge = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      x.host.storage.set(
        walKey,
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            sub: "s1",
            ws: "ws",
            root: entryHash(gRev),
            chain: [gRev, addBRev],
            certs: {},
            chainStations: [],
            stage: "publishing",
          }),
        ),
      );
    });
    try {
      sMerge.core.inner.mesh = () => Effect.succeed(meshA as never);
      sMerge.core.inner.meshNow = () => meshA as never;
      personChains.clear();
      await sMerge.core.inner.runner.run(sMerge.core.inner.adb.personal().refresh("s1"));
      await sMerge.core.inner.runner.run(
        sMerge.core.inner.adb.personal().heardFrom("s1", [
          [gRev, addBRev, remBRev],
          [gRev, addBRev],
        ]),
      );
      const mergedPinned = sMerge.core.inner.adb.personal().pinnedOf("s1");
      assert.equal(mergedPinned.length, 3, "WAL reconciliation must preserve post-revocation entry across stale + fresh stations");
      assert.equal(mergedPinned[2]!.kind, "device.remove");
      assert.equal(sMerge.core.inner.adb.personal().tofuWal("s1")?.stage, "chain_taken");
    } finally {
      sMerge.core.close();
    }
  } finally {
    stationsOffline = false;
    stationPersonOffline = false;
    failNextPutVault = false;
    onLoadRecoveryPrompt = null;
    sA.core.close();
    sB.core.close();
  }
});


test("R8 unified state-machine invariants: cloud-cached chain cannot supply station commit proof, committed WAL preserves replaced standing, post-commit peer revocation recovers without deadlock, and migrate auth expiry blocks words", async () => {
  const personChains = new Map<string, Entry[]>();
  let cloudPersonEntries: Entry[] = [];
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const revoked = new Map<string, number>();
  const boxes: unknown[] = [];
  const vaults: unknown[] = [];
  const plainItems: { id: string; name: string; kind: string; fields: Record<string, string>; station: string; deleted?: boolean }[] = [];
  let postPersonCount = 0;
  let putVaultCount = 0;
  let stationsOffline = false;
  let stationPersonOffline = false;
  let failNextPutVault = false;
  let onPlainOpen: (() => void) | null = null;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }),
      dropLink: () => {},
    };
  };
  const makeEd = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
    return { seed, id };
  };
  const signE = (k: { seed: Uint8Array; id: string }, raw: Omit<Entry, "sig">): Entry => ({
    ...raw,
    sig: { key: k.id, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(raw as Entry)), k.seed)) },
  });

  const meshA = makeMesh(211);
  const meshB = makeMesh(212);
  const meshOther = makeMesh(213);
  const otherKey = makeEd(214);
  const competingGenesis = signE(otherKey, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 1_795_890_100,
    kind: "genesis",
    body: { sub: "s1", device: { key: otherKey.id, id: meshOther.deviceId(), label: "Other Mac", sign_key: otherKey.id } },
  });
  const competingRoot = entryHash(competingGenesis);
  const decodeBody = (body?: Uint8Array | null) => (body ? new TextDecoder().decode(body) : "{}");

  const handler = (hostNowSecs: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    if (stationsOffline && key === "POST /lock/person") return status(503, { error: "offline" });
    if (stationPersonOffline && key === "GET /lock/person") return status(503, { error: "offline" });
    if (req.method === "GET" && api.startsWith("/vault/plain/")) {
      if (onPlainOpen !== null) {
        const cb = onPlainOpen;
        onPlainOpen = null;
        cb();
      }
      const id = api.slice("/vault/plain/".length);
      const found = plainItems.find((p) => p.id === id);
      if (!found) return status(404, { error: "not_found" });
      return { item: { kind: found.kind, name: found.name, fields: found.fields } };
    }
    switch (key) {
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        postPersonCount++;
        const body = JSON.parse(decodeBody(req.body)) as { chain?: Entry[] };
        const chain = body.chain ?? [];
        if (chain.length > 0) personChains.set(entryHash(chain[0]!), chain);
        return { genesis: chain[0] ? entryHash(chain[0]) : "", length: chain.length };
      }
      case "GET /lock/device-keys":
        return {
          devices: [...preReg.values()],
          revoked: [...revoked.entries()].map(([base, at]) => ({ base, at })),
        };
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(JSON.parse(decodeBody(req.body)), { ws: "ws", sub: "s1", nowSecs: hostNowSecs() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/plain":
        return {
          items: plainItems.map((p) => ({
            id: p.id,
            name: p.name,
            kind: p.kind,
            station: p.station,
            ...(p.deleted ? { deleted: true } : {}),
          })),
          locked: false,
        };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const c = JSON.parse(decodeBody(req.body)) as { device?: string };
        const idx = boxes.findIndex((b) => (b as { device?: string }).device === c.device);
        if (idx >= 0) boxes[idx] = { ...c, sub: "s1" };
        else boxes.push({ ...c, sub: "s1" });
        return { box: { ...c, sub: "s1" } };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults] };
      case "PUT /vault/vaults": {
        putVaultCount++;
        if (failNextPutVault) {
          failNextPutVault = false;
          return status(503, { error: "put_vault_failed" });
        }
        const v = JSON.parse(decodeBody(req.body)) as { id?: string };
        const idx = vaults.findIndex((x) => (x as { id?: string }).id === v.id);
        if (idx >= 0) vaults[idx] = v;
        else vaults.push(v);
        return { vault: v };
      }
      case "GET /vault/items":
      case "GET /vault/asks":
        return { items: [], asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /v1/me/personal-lock":
      case "POST /v1/me/personal-lock":
        return { entries: cloudPersonEntries };
      default:
        return undefined;
    }
  };

  const makeDev = async (label: string, meshDev: ReturnType<typeof makeMesh>) => {
    const s = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      // (its station seen lately in the cloud's view: only such a station's word can make a pinned device `replaced`)
      x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: Math.floor(x.host.nowMs() / 1000) }] };
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
    });
    s.core.inner.mesh = () => Effect.succeed(meshDev as never);
    s.core.inner.meshNow = () => meshDev as never;
    prefsDevice(s.core.inner.data, { app: "desktop", machine: label });
    await s.core.inner.runner.run(s.core.inner.adb.personal().refresh("s1"));
    let reqId = 800;
    const emitted: ReturnType<typeof s.host.takeEmitted> = [];
    const ask = async (op: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = ++reqId;
      call(s.core, 1, id, op, { workspace: "ws", ...params });
      for (let i = 0; i < 40; i++) {
        await s.host.time.pass(50);
        emitted.push(...s.host.takeEmitted());
        const ans = answers(emitted, id);
        if (ans) {
          if ("error" in ans) {
            const e = ans.error as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? e.code ?? "error"), { code: e.code });
          }
          return ans.ok;
        }
      }
      throw new Error(`no answer for ${op}`);
    };
    return { ...s, ask };
  };

  const sA = await makeDev("MacBook A", meshA);
  const sB = await makeDev("iPad B", meshB);

  try {
    await sB.ask("vault.setupPreview", {});
    await sB.core.inner.runner.run(new Vaults(sB.core.inner, "ws", null).preRegSetUp());
    const recB = preReg.get(meshB.deviceId())!;
    assert.ok(recB);

    // 1. Codex R7 P1 #1: Cloud fallback caches full `[g0, devB]` into `#candidates`; later station recovers
    // returning ONLY genesis prefix `[g0]` (partial station read) while B is revoked.
    // Cloud-cached full chain MUST NOT supply station commit proof!
    const prev1 = (await sA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowB1 = prev1.devices.find((d) => d.base === meshB.deviceId())!;
    stationsOffline = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev1.snapshotId, trustDevices: [{ base: rowB1.base, digest: rowB1.digest }] }));
    const wal1 = sA.core.inner.adb.personal().tofuWal("s1")!;
    assert.equal(wal1.stage, "publishing");
    // Step 1a: Stations unreachable -> cloud returns full `wal1.chain` into `#candidates`.
    stationPersonOffline = true;
    cloudPersonEntries = wal1.chain;
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing");
    // Step 1b: Station returns ONLY genesis prefix `[g0]` via `heardFrom` (preserving prior `#candidates`), and B is revoked!
    stationPersonOffline = false;
    stationsOffline = false;
    personChains.set(wal1.root, [wal1.chain[0]!]);
    preReg.delete(recB.base);
    revoked.set(recB.base, recB.at + 5);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().heardFrom("s1", [[wal1.chain[0]!]]));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "publishing", "cloud-cached full chain must NOT promote a station genesis-only prefix");
    assert.equal(sA.core.inner.adb.personal().pinnedOf("s1").length, 0);
    postPersonCount = 0;
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
    );
    assert.equal(postPersonCount, 0, "revoked peer with cloud-cached full chain + station prefix must send 0 POSTs");

    // 2. Codex R7 P1 #2: Committed WAL (`cert_published`) resuming AFTER another root puts standing into `replaced`
    // MUST preserve `replaced` standing (never call `#tookAll` / wipe `#seen`) and reject `tofu_already_pinned`!
    personChains.clear();
    cloudPersonEntries = [];
    revoked.clear();
    preReg.set(recB.base, recB);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    const prev2 = (await sA.ask("vault.setupPreview", {})) as typeof prev1;
    const rowB2 = prev2.devices.find((d) => d.base === meshB.deviceId())!;
    failNextPutVault = true;
    await assert.rejects(sA.ask("vault.setup", { snapshotId: prev2.snapshotId, trustDevices: [{ base: rowB2.base, digest: rowB2.digest }] }));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1")?.stage, "cert_published");
    // Station now reports a competing root -> A transitions to `replaced`.
    const oldRoot2 = sA.core.inner.adb.personal().tofuWal("s1")!.root;
    const oldChain2 = [...(personChains.get(oldRoot2) ?? [])];
    personChains.clear();
    personChains.set(competingRoot, [competingGenesis]);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().standing("s1"), "replaced");
    // Now simulate a STALE station that returns ONLY the old root on resume (Codex R8 P1 #1)!
    personChains.clear();
    personChains.set(oldRoot2, oldChain2);
    postPersonCount = 0;
    putVaultCount = 0;
    await assert.rejects(
      sA.ask("vault.setup", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_already_pinned",
    );
    assert.equal(sA.core.inner.adb.personal().standing("s1"), "replaced", "resuming committed WAL against a stale station returning old root must NEVER wipe #seen or erase replaced standing");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "replaced root retires in-flight WAL completely so old root/chain cannot be resurrected");
    assert.equal(sA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "unverified", "replaced root with plannedVault (503 delivery unknown) migrates to unverified recovery keep without lying committed");
    assert.equal((vaultsView(sA.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery_unverified", "replaced standing preserves explicit confirm_recovery_unverified entry");
    assert.equal(postPersonCount, 0);
    assert.equal(putVaultCount, 0);

    // 2b. A station keeping the pinned root beside the competing one: not `replaced` (anyone can sign a genesis and a
    // station can serve any; only all the stations keeping the other alone say the lock was begun anew), and the
    // retired WAL stays retired. Every station keeping the competing root alone again: `replaced` again.
    personChains.clear();
    personChains.set(oldRoot2, oldChain2);
    personChains.set(competingRoot, [competingGenesis]);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().standing("s1"), "member", "a station keeping the pinned root says it was not begun anew");
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "the retired WAL is not resurrected");
    personChains.delete(oldRoot2);
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().refresh("s1"));
    assert.equal(sA.core.inner.adb.personal().standing("s1"), "replaced");

    // Calling forget() on replaced root also preserves unconfirmed recovery words (never silently destroys them before user confirms)!
    await sA.core.inner.runner.run(sA.core.inner.adb.personal().forget("s1", "forget-replaced"));
    assert.equal(sA.core.inner.adb.personal().tofuWal("s1"), null, "forget() leaves no in-flight WAL");
    assert.equal(sA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "unverified", "forget() preserves unverified recovery keep");
    const revealedAfterForget = (await sA.ask("vault.revealPendingRecovery", {})) as { words: string; unverified?: boolean };
    assert.equal(revealedAfterForget.words.split(" ").length, 24, "user can still explicitly reveal 24 recovery words after replaced + forget()");
    assert.equal(revealedAfterForget.unverified, true, "unverified plannedVault delivery must honestly report unverified=true");
    await sA.ask("vault.confirmRecovery", {});
    assert.equal(sA.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"), null, "confirmRecovery durably clears preserved recovery keep");
    // 2c. Codex R9 P1 #3: Device B rejects competing root, accepts valid root via `acceptTofu`,
    // then station returns BOTH chains on next `refresh` -> B MUST remain `member` (NEVER `replaced`)!
    const meshBRef = makeMesh(217);
    const bRef = await makeDev("iPad B Reject", meshBRef);
    try {
      personChains.clear();
      await bRef.ask("vault.setupPreview", {});
      await bRef.core.inner.runner.run(new Vaults(bRef.core.inner, "ws", null).preRegSetUp());
      const preBRef = preReg.get(meshBRef.deviceId())!;
      assert.ok(preBRef && bRef.core.inner.adb.personal().preRegMeta("s1"), "bRef must hold its own preRegMeta");
      const kInit = makeEd(218);
      const gOk = signE(kInit, {
        v: 1,
        ws: "person:s1",
        seq: 0,
        prev: null,
        at: 1_795_890_200,
        kind: "genesis",
        body: {
          sub: "s1",
          device: {
            key: kInit.id,
            id: meshA.deviceId(),
            label: "MacBook A",
            sign_key: kInit.id,
            base_sig: hex(meshA.sign(tofuGenesisBaseBytes({ sub: "s1", base: meshA.deviceId(), key: kInit.id, sign_key: kInit.id })).signature),
          },
        },
      });
      const addOk = signE(kInit, {
        v: 1,
        ws: "person:s1",
        seq: 1,
        prev: entryHash(gOk),
        at: 1_795_890_201,
        kind: "device",
        body: { key: preBRef.key, id: preBRef.base, label: preBRef.label, sign_key: preBRef.sign_key },
      });
      personChains.clear();
      personChains.set(competingRoot, [competingGenesis]);
      personChains.set(entryHash(gOk), [gOk, addOk]);
      await bRef.core.inner.runner.run(bRef.core.inner.adb.personal().refresh("s1"));
      await bRef.core.inner.runner.run(bRef.core.inner.adb.personal().rejectTofu("s1", competingRoot));
      await bRef.core.inner.runner.run(bRef.core.inner.adb.personal().refresh("s1"));
      const candB = bRef.core.inner.adb.personal().tofuCandidate("s1");
      assert.ok(candB && candB.genesis === entryHash(gOk), "after rejecting competingRoot, valid root must become sole candidate");
      await bRef.core.inner.runner.run(
        bRef.core.inner.adb.personal().acceptTofu("s1", {
          genesis: candB.genesis,
          head: candB.head,
          lockCodeDigest: candB.lockCodeDigest,
          reason: "accept",
        }),
      );
      assert.equal(bRef.core.inner.adb.personal().standing("s1"), "member");
      // Next station sync returns BOTH chains (valid root + previously rejected competing root)!
      await bRef.core.inner.runner.run(bRef.core.inner.adb.personal().refresh("s1"));
      assert.equal(bRef.core.inner.adb.personal().standing("s1"), "member", "Device B reading both pinned root and rejected competing root must remain member");
    } finally {
      bRef.core.close();
    }

    // 3. Codex R7 P1 #3: Personal chain `[A, B]` committed, `PUT /vault/vaults` failed (vault not on station),
    // then user legitimately revokes B (`removeDevice`). Resume MUST safely cancel the stale WAL (clearing unused
    // recovery from `myCert`), and the next `vault.setup` MUST succeed cleanly for `[A]` only (no deadlock!).
    const sA3 = await makeDev("MacBook A3", meshA);
    try {
      personChains.clear();
      boxes.length = 0;
      vaults.length = 0;
      await sA3.core.inner.runner.run(sA3.core.inner.adb.personal().refresh("s1"));
      const prev3 = (await sA3.ask("vault.setupPreview", {})) as typeof prev1;
      const rowB3 = prev3.devices.find((d) => d.base === meshB.deviceId())!;
      failNextPutVault = true;
      await assert.rejects(sA3.ask("vault.setup", { snapshotId: prev3.snapshotId, trustDevices: [{ base: rowB3.base, digest: rowB3.digest }] }));
      assert.equal(sA3.core.inner.adb.personal().tofuWal("s1")?.stage, "cert_published");
      assert.equal(vaults.length, 0);
      // Legitimately revoke B on personal lock before vault is created!
      await sA3.core.inner.runner.run(sA3.core.inner.adb.personal().removeDevice("s1", recB.key, "revoke-b"));
      assert.equal(sA3.core.inner.adb.personal().pinnedOf("s1").length, 3);
      // Resume sees `!own && !readFailed` + B no longer trusted -> cancels stale WAL with tofu_snapshot_stale!
      await assert.rejects(
        sA3.ask("vault.setup", {}),
        (e: unknown) => e instanceof Error && (e as { code?: string }).code === "tofu_snapshot_stale",
      );
      assert.equal(sA3.core.inner.adb.personal().tofuWal("s1"), null, "stale WAL with revoked recipient must be cleared once confirmed uncreated");
      // Next setup succeeds without deadlock, creates vault for A ONLY, and returns valid 24 words!
      const ok3 = (await sA3.ask("vault.setup", {})) as { words: string | null; made: string | null };
      assert.ok(typeof ok3.made === "string" && ok3.made.length > 0, "subsequent setup must succeed after stale WAL cancellation");
      assert.ok(typeof ok3.words === "string" && ok3.words.split(" ").length === 24, "fresh setup after cancelled WAL must return fresh 24 recovery words");
      const createdV = vaults.find((v) => (v as { id?: string }).id === ok3.made) as { id: string; epoch: number; recovery: string; keys: { cert: { device: string } }[] };
      assert.ok(createdV);
      assert.equal(createdV.keys.some((k) => k.cert.device === recB.base), false, "revoked device B must NOT receive a vault key");
      const opened3 = openSeal(recoveryPair(fromWords(ok3.words)).priv, createdV.recovery, keyContext("ws", createdV.id, createdV.epoch));
      assert.ok(opened3.length > 0, "fresh words must unseal newly created personal vault");
    } finally {
      sA3.core.close();
    }

    // 4. Codex R7 P1 #4: `vault.lock` (`bumpAllVaults`) fires DURING automatic `migrate()` inside `vault.setup` ->
    // `vault.setup` MUST reject (never returning plaintext `words`), while WAL stays `vault_committed` for safe later reveal!
    const sA4 = await makeDev("MacBook A4", meshA);
    try {
      personChains.clear();
      boxes.length = 0;
      vaults.length = 0;
      plainItems.length = 0;
      plainItems.push({ id: "plain-1", name: "API Key", kind: "secret", fields: { value: "top-secret" }, station: "st" });
      await sA4.core.inner.runner.run(sA4.core.inner.adb.personal().refresh("s1"));
      const prev4 = (await sA4.ask("vault.setupPreview", {})) as typeof prev1;
      const rowB4 = prev4.devices.find((d) => d.base === meshB.deviceId())!;
      onPlainOpen = () => {
        sA4.core.inner.store.authGen.bumpAllVaults();
      };
      await assert.rejects(
        sA4.ask("vault.setup", { snapshotId: prev4.snapshotId, trustDevices: [{ base: rowB4.base, digest: rowB4.digest }] }),
        (e: unknown) => e instanceof Error && (e as { code?: string }).code === "auth_stale",
      );
      assert.equal(sA4.core.inner.adb.personal().tofuWal("s1"), null, "committed TOFU vault deletes in-flight WAL");
      assert.equal(sA4.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed", "committed TOFU vault keeps decoupled recovery keep so user can reveal words after re-unlock");
      const revealed4 = (await sA4.ask("vault.revealPendingRecovery", {})) as { words: string };
      assert.equal(revealed4.words.split(" ").length, 24);

      // 5a. Retryable secureGet failure (e.g. Linux `Secret Service unavailable`) while WAL has `localRecoveryPub`
      // on an existing personal vault MUST fail retryably AND preserve WAL in `cert_published` (never `cleanup_pending`)!
      const walKey4 = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
      const keepKey4 = `personal-tofu-rec-keep-${hex(new TextEncoder().encode("s1"))}`;
      const recKey4 = `personal-tofu-rec-${hex(new TextEncoder().encode("s1"))}`;
      const keep4 = sA4.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")!;
      const pinned4 = sA4.core.inner.adb.personal().pinnedOf("s1");
      // Synthesize a pre-commit `cert_published` WAL (removing the committed recovery keep) to test in-flight recovery-loss paths.
      sA4.host.storage.delete(keepKey4);
      sA4.host.storage.set(
        walKey4,
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            sub: "s1",
            ws: "ws",
            root: entryHash(pinned4[0]!),
            chain: pinned4,
            certs: {},
            chainStations: ["ws/s-1"],
            stage: "cert_published",
            localRecoveryPub: keep4.localRecoveryPub,
            plannedVaultId: keep4.vaultId,
          }),
        ),
      );
      const savedRec4 = sA4.host.secure.get(recKey4)!;
      const runWithSecureMode = async (mode: "retryable" | "missing" | "key_invalidated", clearVaults: boolean) => {
        const savedVaults = [...vaults];
        if (clearVaults) vaults.length = 0;
        const inst = await started(base(), 0, undefined, (x) => {
          x.cloud.role = "owner";
          x.host.appKeys = true;
          stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
          for (const [k, v] of sA4.host.storage.entries()) x.host.storage.set(k, v.slice());
          for (const [k, v] of sA4.host.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
          if (mode === "missing") x.host.secure.delete(recKey4);
          const origGet = x.host.secureGet!.bind(x.host);
          x.host.secureGet = (k: string, opts: { user: boolean; reason?: string }) => {
            if (k === recKey4 && mode === "retryable") return Effect.fail(new HostError("secure.get: Secret Service unavailable"));
            if (k === recKey4 && mode === "key_invalidated") return Effect.fail(new HostError("key_invalidated"));
            return origGet(k, opts);
          };
        });
        try {
          inst.core.inner.mesh = () => Effect.succeed(meshA as never);
          inst.core.inner.meshNow = () => meshA as never;
          await inst.core.inner.runner.run(inst.core.inner.adb.personal().refresh("s1"));
          const em: ReturnType<typeof inst.host.takeEmitted> = [];
          call(inst.core, 1, 955, "vault.setup", { workspace: "ws" });
          let ans: { ok?: unknown; error?: { code?: string; message?: string } } | null = null;
          for (let i = 0; i < 40; i++) {
            await inst.host.time.pass(50);
            em.push(...inst.host.takeEmitted());
            const a = answers(em, 955);
            if (a) {
              ans = a as { ok?: unknown; error?: { code?: string; message?: string } };
              break;
            }
          }
          return {
            ans,
            wal: inst.core.inner.adb.personal().tofuWal("s1"),
            keep: inst.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"),
            setupPending: (vaultsView(inst.core.inner, "ws") as { setupPending?: string }).setupPending,
          };
        } finally {
          inst.core.close();
          if (clearVaults) {
            vaults.length = 0;
            vaults.push(...savedVaults);
          }
        }
      };

      const rRetry = await runWithSecureMode("retryable", false);
      assert.equal(rRetry.ans?.error?.code, "vault_refused", "transient Secret Service unavailability must fail retryably");
      assert.equal(rRetry.wal?.stage, "cert_published", "transient failure must NOT destroy WAL or enter cleanup_pending");

      // 5b. Opus + Codex R9 P1: Permanent loss (`missing` AND `key_invalidated`) when personal vault ALREADY exists (`own === true`)
      // MUST clear WAL (no dead end!), hide `setupPending`, and return `{ words: null, recoveryLost: true }`!
      for (const permMode of ["missing", "key_invalidated"] as const) {
        const rOwn = await runWithSecureMode(permMode, false);
        const okOwn = rOwn.ans?.ok as { words: string | null; recoveryLost?: boolean } | undefined;
        assert.ok(okOwn, `${permMode} with own vault must finish cleanly without deadlock`);
        assert.equal(okOwn.words, null, `${permMode} must not emit wrong words`);
        assert.equal(okOwn.recoveryLost, true, `${permMode} must signal recoveryLost`);
        assert.equal(rOwn.wal, null, `${permMode} must clear dead WAL`);
        assert.equal(rOwn.setupPending, undefined, `${permMode} must clear setupPending banner`);
      }

      // 5c. Opus + Codex R9 P1: Permanent loss (`missing` AND `key_invalidated`) when ALL stations confirm NO vault exists (`!own`)
      // MUST self-heal by regenerating fresh recovery entropy + fresh vault, returning valid 24 words!
      for (const permMode of ["missing", "key_invalidated"] as const) {
        const rHeal = await runWithSecureMode(permMode, true);
        const okHeal = rHeal.ans?.ok as { words: string | null; made: string | null } | undefined;
        assert.ok(okHeal && typeof okHeal.words === "string" && okHeal.words.split(" ").length === 24, `${permMode} with !own must self-heal with fresh 24 words`);
        assert.ok(typeof okHeal.made === "string" && okHeal.made.length > 0, `${permMode} with !own must create personal vault`);
        assert.equal(rHeal.wal, null, "self-healed commit must delete in-flight WAL");
        assert.equal(rHeal.keep?.status, "committed", "self-healed commit must persist committed recovery keep");
      }
      void savedRec4;
    } finally {
      onPlainOpen = null;
      plainItems.length = 0;
      sA4.core.close();
    }
  } finally {
    stationsOffline = false;
    stationPersonOffline = false;
    failNextPutVault = false;
    onPlainOpen = null;
    plainItems.length = 0;
    sA.core.close();
    sB.core.close();
  }
});

test("R12 architecture convergence: decoupled TofuRecoveryKeep prevents forget/restart resurrection, PendingRecoveryCert survives crash-before-alignedCert across confirmRecovery + #rekey, non-TOFU setup never publishes uncommitted recovery, and unverified keep reconciles landed vault", async () => {
  // 1. Opus R11 P1: commitTofuRecovery deletes in-flight WAL so forget() and restart() NEVER resurrect the old root!
  {
    const cluster = makeStationCluster();
    const cloud = makeCloud();
    const a = makeDevice("MacBook A R12", 41, cluster, cloud);
    try {
      await a.runner.run(a.lock.refresh(ALICE));
      const first = await a.runner.run(a.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "on" }));
      const recEnt = new Uint8Array(32).fill(77);
      const recPub = recoveryPair(recEnt).pub;
      const slot = await a.runner.run(a.lock.saveTofuWalRecovery(ALICE, recEnt, recPub));
      await a.runner.run(a.lock.commitTofuRecovery(ALICE, { ws: WS, localRecoveryPub: recPub, vaultId: "v_1", recoverySlot: slot }));
      assert.equal(a.lock.tofuWal(ALICE), null, "commitTofuRecovery must delete in-flight WAL");
      assert.equal(a.lock.tofuRecoveryKeep(ALICE, WS)?.status, "committed");

      // forget() must NOT leave an in-flight WAL; a subsequent beginBatch MUST create a fresh root (NOT resurrect first.root)!
      await a.runner.run(a.lock.forget(ALICE, "forget"));
      assert.equal(a.lock.pinnedOf(ALICE).length, 0);
      assert.equal(a.lock.tofuWal(ALICE), null);
      assert.equal(a.lock.tofuRecoveryKeep(ALICE, WS)?.status, "committed", "forget() preserves decoupled recovery keep");
      cluster.chains.clear();
      cloud.entries.length = 0;
      await a.host.time.pass(2_000);
      const second = await a.runner.run(a.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "on again" }));
      assert.notEqual(second.root, first.root, "second beginBatch after forget() must NEVER resurrect forgotten root");
      assert.equal(entryHash(a.lock.pinnedOf(ALICE)[0]!), second.root, "pinned root must be the new root");

      // restart() also retires any in-flight WAL and never resurrects the replaced root!
      await a.host.time.pass(2_000);
      await a.runner.run(a.lock.restart(ALICE, "restart"));
      const afterRestartRoot = entryHash(a.lock.pinnedOf(ALICE)[0]!);
      assert.notEqual(afterRestartRoot, second.root);
      assert.notEqual(afterRestartRoot, first.root);
      assert.equal(a.lock.tofuWal(ALICE), null, "restart() must retire in-flight WAL");
      assert.equal(a.lock.tofuRecoveryKeep(ALICE, WS)?.status, "committed", "restart() keeps decoupled recovery keep intact");
    } finally {
      a.runner.shutdown();
    }
  }

  // 2. Codex R11 P1 #1 + #2 + #3: full station harness for:
  //    (2a) commit -> fail alignedCert publish (simulate crash) -> restart -> reveal + confirmRecovery -> revoke peer -> #rekey
  //         MUST publish alignedCert, keep v.recovery on epoch 1, and allow original 24 words to open epoch 1 DEK!
  //    (2b) ordinary non-TOFU setup when PUT /vault/vaults fails NEVER publishes uncommitted recovery on BoxCert & returns words=null;
  //         and an unbacked legacy peer BoxCert.recovery with no committed personal vault is NEVER borrowed!
  //    (2c) unverified recovery keep reconciles via openSeal and promotes to committed when the planned vault actually landed!
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const personChains = new Map<string, Entry[]>();
  let failAlignedCertPut = false;
  let failPutVault = false;
  let putBoxCalls = 0;

  const makeEd = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      pub,
      id: `ed25519:${pub}`,
      sign: (b: Uint8Array) => hex(ed25519.sign(b, seed)),
    };
  };
  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (b: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(b, seed) }),
      dropLink: () => {},
    };
  };

  const items = new Map<string, Item>();
  const handler = (nowFn: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
    switch (key) {
      case "POST /v1/me/personal-lock":
        return { entries: body.entries ?? [] };
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
        if (incoming.length === 0) return status(400, { code: "bad_request" });
        const first = incoming[0]!;
        let root: string | null = null;
        if (first.kind === "genesis") {
          root = entryHash(first);
        } else {
          for (const [r, c] of personChains.entries()) {
            if (c.some((e) => entryHash(e) === first.prev)) {
              root = r;
              break;
            }
          }
        }
        if (!root) return status(409, { code: "lock_conflict" });
        const cur = [...(personChains.get(root) ?? [])];
        for (const e of incoming) {
          if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
        }
        personChains.set(root, cur);
        return { genesis: root, length: cur.length, chain: cur };
      }
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(body, { ws: "ws", sub: "s1", nowSecs: nowFn() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/device-keys":
        return { devices: [...preReg.values()], revoked: [] };
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        putBoxCalls++;
        if (failAlignedCertPut && typeof body.recovery === "string") {
          return status(503, { code: "station_unavailable", error: "simulated crash before alignedCert" });
        }
        boxes.set(body.device, body as BoxCert);
        return { box: { ...body, sub: "s1" } };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        if (failPutVault) return status(503, { code: "station_unavailable", error: "simulated put failure" });
        const v = body as Vault;
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [...items.values()] };
      case "PUT /vault/items": {
        const it = body as Item;
        items.set(it.id, it);
        return { item: it };
      }
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      default:
        return status(404, { code: "not_found" });
    }
  };

  let seqId = 1000;
  const makeDev = async (
    name: string,
    mesh: ReturnType<typeof makeMesh>,
    seedFrom?: { storage: Map<string, Uint8Array>; secure: Map<string, { value: Uint8Array; user: boolean }> },
  ) => {
    const dev = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      if (seedFrom) {
        for (const [k, v] of seedFrom.storage.entries()) x.host.storage.set(k, v.slice());
        for (const [k, v] of seedFrom.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
      }
    });
    dev.core.inner.mesh = () => Effect.succeed(mesh as never);
    dev.core.inner.meshNow = () => mesh as never;
    prefsDevice(dev.core.inner.data, { app: "desktop", machine: name });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const id = ++seqId;
      const em: ReturnType<typeof dev.host.takeEmitted> = [];
      call(dev.core, 1, id, method, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await dev.host.time.pass(50);
        em.push(...dev.host.takeEmitted());
        const a = answers(em, id);
        if (a) {
          if ("error" in a && a.error) {
            const errObj = a.error as { message?: string; code?: string };
            const err = new Error(errObj.message ?? errObj.code ?? "error") as Error & { code?: string };
            err.code = errObj.code;
            throw err;
          }
          return a.ok;
        }
      }
      throw new Error(`timeout calling ${method}`);
    };
    return { ...dev, ask };
  };

  // --- 2a. Codex R11 P1 #1: commit -> fail alignedCert -> restart -> reveal + confirmRecovery -> revoke peer -> #rekey ---
  const meshA = makeMesh(241);
  const meshB = makeMesh(242);
  const devA = await makeDev("MacBook A Rekey", meshA);
  const devB = await makeDev("iPhone B Rekey", meshB);
  let devA2: Awaited<ReturnType<typeof makeDev>> | null = null;
  try {
    await devB.ask("vault.setupPreview", {});
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    const prev = (await devA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowB = prev.devices.find((d) => d.base === meshB.deviceId())!;

    // Fail the post-commit alignedCert PUT (simulating crash between vault commit and alignedCert publish).
    failAlignedCertPut = true;
    const setupRes = (await devA.ask("vault.setup", {
      snapshotId: prev.snapshotId,
      trustDevices: [{ base: rowB.base, digest: rowB.digest }],
    })) as { words: string; made: string; device: string };
    assert.equal(setupRes.words.split(" ").length, 24);
    assert.ok(setupRes.made);
    assert.equal(boxes.get(setupRes.device)?.recovery, undefined, "alignedCert publish failed: station BoxCert has no recovery yet");

    // Restart A while alignedCert publish is STILL failing during reveal + confirmRecovery, so confirmRecovery finishes
    // deleting private recovery entropy while PendingRecoveryCert remains durably on disk!
    devA2 = await makeDev("MacBook A Rekey", meshA, { storage: devA.host.storage, secure: devA.host.secure });
    await devA2.core.inner.runner.run(devA2.core.inner.adb.personal().refresh("s1"));
    const rev = (await devA2.ask("vault.revealPendingRecovery", {})) as { words: string; unverified?: boolean };
    assert.equal(rev.words, setupRes.words);
    assert.equal(rev.unverified, undefined);
    await devA2.ask("vault.confirmRecovery", {});
    assert.equal(devA2.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"), null, "confirmRecovery cleared private recovery keep");
    assert.equal(boxes.get(setupRes.device)?.recovery, undefined, "station still lacked recovery cert while offline during confirm");

    // Now station comes back for BoxCert, A opens the vaults page, unseals the vault, and revokes Device B -> #rekey MUST preserve v.recovery AND flush alignedCert!
    failAlignedCertPut = false;
    subscribe(devA2.core, 1, 777, { topic: "vaults", workspace: "ws" });
    for (let i = 0; i < 10; i++) await devA2.host.time.pass(50);
    await devA2.ask("vault.putItem", {
      vault: setupRes.made,
      plain: { kind: "token", name: "Secret", fields: { value: "tok" }, domains: [], notes: "" },
    });
    const bKeyOnLock = preReg.get(meshB.deviceId())!.key;
    await devA2.core.inner.runner.run(devA2.core.inner.adb.personal().removeDevice("s1", bKeyOnLock, "revoke B"));
    await devA2.core.inner.runner.run(new Vaults(devA2.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 20; i++) await devA2.host.time.pass(50);

    const rekeyed = vaults.get(setupRes.made)!;
    assert.equal(rekeyed.epoch, 1, "revoking B must rekey vault to epoch 1");
    assert.equal(typeof rekeyed.recovery, "string", "rekeyed epoch 1 MUST preserve recovery wrap from durable PendingRecoveryCert");
    assert.equal(
      boxes.get(setupRes.device)?.recovery,
      recoveryPair(fromWords(setupRes.words)).pub,
      "#rekey must also flush alignedCert with recovery pubkey",
    );
    const openedEpoch1 = openSeal(recoveryPair(fromWords(setupRes.words)).priv, rekeyed.recovery!, keyContext("ws", rekeyed.id, 1));
    assert.equal(openedEpoch1.length, 32, "original 24 recovery words MUST still unseal the rekeyed epoch 1 DEK!");
  } finally {
    failAlignedCertPut = false;
    devA.core.close();
    devB.core.close();
    devA2?.core.close();
  }

  // --- 2b. Codex R11 P1 #2: non-TOFU setup never publishes uncommitted recovery & unbacked peer BoxCert.recovery is never borrowed ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  personChains.clear();
  putBoxCalls = 0;
  const meshC = makeMesh(243);
  const meshD = makeMesh(244);
  const devC = await makeDev("MacBook C NonTofu", meshC);
  const devD = await makeDev("iPhone D LegacyPeer", meshD);
  try {
    // Give C an established personal lock WITHOUT any TOFU WAL (ordinary non-TOFU setup path), then fail PUT /vault/vaults.
    await devC.core.inner.runner.run(devC.core.inner.adb.personal().open("s1", "open lock"));
    failPutVault = true;
    const failedNonTofu = (await devC.ask("vault.setup", {})) as { words: string | null; made: string | null; device: string };
    failPutVault = false;
    assert.equal(vaults.size, 0, "PUT /vault/vaults failed so no vault landed on station");
    assert.equal(boxes.get(failedNonTofu.device)?.recovery, undefined, "non-TOFU setup must NEVER publish uncommitted recovery pubkey on an online station when PUT /vault/vaults fails");

    // Even if a legacy peer device on the lock published a BoxCert carrying an uncommitted recovery pubkey while NO
    // personal vault exists on any station, a fresh device D MUST NOT borrow that unbacked pubkey!
    const unbackedPeerRecPub = recoveryPair(new Uint8Array(32).fill(99)).pub;
    const legacyCert = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        device: failedNonTofu.device,
        box: boxes.get(failedNonTofu.device)!.box,
        recovery: unbackedPeerRecPub,
        at: Math.floor(devC.host.nowMs() / 1000) + 10,
      },
      TAG.box,
      (await devC.core.inner.runner.run(Signer.load(devC.host)))!,
    );
    boxes.set(failedNonTofu.device, legacyCert);
    // Restart C cleanly (so local fallback memory from the failed attempt is gone, simulating crash after cert publish)
    // and run setup again: C sees the unbacked `legacyCert` on station with NO personal vault and MUST NOT borrow it!
    const devC2 = await makeDev("MacBook C Restarted", meshC, { storage: devC.host.storage, secure: devC.host.secure });
    try {
      await devC2.core.inner.runner.run(devC2.core.inner.adb.personal().refresh("s1"));
      const okNonTofu = (await devC2.ask("vault.setup", {})) as { words: string | null; made: string | null; device: string };
      assert.ok(typeof okNonTofu.words === "string" && okNonTofu.words.split(" ").length === 24, "must generate fresh backed recovery words instead of borrowing unbacked peer cert");
      assert.ok(okNonTofu.made);
      const myFreshPub = recoveryPair(fromWords(okNonTofu.words!)).pub;
      assert.notEqual(myFreshPub, unbackedPeerRecPub);
      assert.equal(boxes.get(okNonTofu.device)?.recovery, myFreshPub, "post-commit alignedCert publishes the committed recovery pubkey");
      const vFresh = vaults.get(okNonTofu.made!)!;
      const dekFresh = openSeal(recoveryPair(fromWords(okNonTofu.words!)).priv, vFresh.recovery!, keyContext("ws", vFresh.id, 0));
      assert.equal(dekFresh.length, 32);
    } finally {
      devC2.core.close();
    }
  } finally {
    failPutVault = false;
    devC.core.close();
    devD.core.close();
  }

  // --- 2c. Codex R11 P1 #3: unverified keep reconciles via openSeal and promotes to committed if planned vault landed ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  personChains.clear();
  const meshE = makeMesh(245);
  const meshF = makeMesh(246);
  const devE = await makeDev("MacBook E Reconcile", meshE);
  const devF = await makeDev("iPhone F Reconcile", meshF);
  try {
    await devF.ask("vault.setupPreview", {});
    await devF.core.inner.runner.run(new Vaults(devF.core.inner, "ws", null).preRegSetUp());
    const prevE = (await devE.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowF = prevE.devices.find((d) => d.base === meshF.deviceId())!;

    // Fail PUT /vault/vaults so WAL has `plannedVault` + `localRecoveryPub`.
    failPutVault = true;
    await assert.rejects(
      devE.ask("vault.setup", { snapshotId: prevE.snapshotId, trustDevices: [{ base: rowF.base, digest: rowF.digest }] }),
    );
    failPutVault = false;
    const plannedBeforeReplace = devE.core.inner.adb.personal().tofuWal("s1")!.plannedVault as Vault;
    assert.ok(plannedBeforeReplace && typeof plannedBeforeReplace.id === "string");

    // Suppose that plannedVault actually landed on the station AND another device replaced the root -> retireTofuWal
    // creates an `"unverified"` keep, then `revealPendingRecovery` reconciles via `openSeal` and promotes to `"committed"`!
    vaults.set(plannedBeforeReplace.id, plannedBeforeReplace);
    await devE.core.inner.runner.run(devE.core.inner.adb.personal().forget("s1", "forget-after-planned"));
    assert.equal(devE.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "unverified");
    assert.equal((vaultsView(devE.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery_unverified");

    const reconciled = (await devE.ask("vault.revealPendingRecovery", {})) as { words: string; unverified?: boolean };
    assert.equal(reconciled.words.split(" ").length, 24);
    assert.equal(reconciled.unverified, undefined, "live openSeal reconciliation must promote landed plannedVault from unverified to committed");
    assert.equal(devE.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status, "committed");
    assert.equal((vaultsView(devE.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery");
    const dekRec = openSeal(recoveryPair(fromWords(reconciled.words)).priv, plannedBeforeReplace.recovery!, keyContext("ws", plannedBeforeReplace.id, 0));
    assert.equal(dekRec.length, 32);
    await devE.ask("vault.confirmRecovery", {});
    assert.equal(devE.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws"), null);
  } finally {
    failPutVault = false;
    devE.core.close();
    devF.core.close();
  }
});

test("R13 final invariants: revocation wins over missing recovery cert, ordinary setup crash recovers words, 2-vault per-vault rekey keeps distinct recovery keys, HTTP 200 stale cert preserves pending, recoveryId isolates confirmRecovery, vault.lock blocks reveal, and forget() WAL delete failure never re-pins", async () => {
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const personChains = new Map<string, Entry[]>();
  let failAlignedCertPut = false;
  let staleRecoveryLessCert: BoxCert | null = null;
  let commitThenDropReceipt = false;
  let onGetVaults: (() => void) | null = null;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (b: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(b, seed) }),
      dropLink: () => {},
    };
  };

  const handler = (nowFn: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
    switch (key) {
      case "POST /v1/me/personal-lock":
        return { entries: body.entries ?? [] };
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
        if (incoming.length === 0) return status(400, { code: "bad_request" });
        const first = incoming[0]!;
        let root: string | null = null;
        if (first.kind === "genesis") {
          root = entryHash(first);
        } else {
          for (const [r, c] of personChains.entries()) {
            if (c.some((e) => entryHash(e) === first.prev)) {
              root = r;
              break;
            }
          }
        }
        if (!root) return status(409, { code: "lock_conflict" });
        const cur = [...(personChains.get(root) ?? [])];
        for (const e of incoming) {
          if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
        }
        personChains.set(root, cur);
        return { genesis: root, length: cur.length, chain: cur };
      }
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(body, { ws: "ws", sub: "s1", nowSecs: nowFn() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/device-keys":
        return { devices: [...preReg.values()], revoked: [] };
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        if (failAlignedCertPut && typeof body.recovery === "string") {
          return status(503, { code: "station_unavailable", error: "alignedCert blocked" });
        }
        if (staleRecoveryLessCert !== null && typeof body.recovery === "string" && body.at <= staleRecoveryLessCert.at) {
          // Simulate station holding a newer recovery-less cert and returning HTTP 200 with `{ box: had }`!
          return { box: staleRecoveryLessCert };
        }
        boxes.set(body.device, body as BoxCert);
        return { box: body };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        if (onGetVaults !== null) {
          const cb = onGetVaults;
          onGetVaults = null;
          cb();
        }
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        const v = body as Vault;
        if (commitThenDropReceipt) {
          commitThenDropReceipt = false;
          // Station commits the vault, then connection drops before client gets HTTP 200!
          vaults.set(v.id, v);
          return status(503, { code: "station_unavailable", error: "lost receipt after commit" });
        }
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [...items.values()] };
      case "PUT /vault/items": {
        const it = body as Item;
        items.set(it.id, it);
        return { item: it };
      }
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      default:
        return status(404, { code: "not_found" });
    }
  };

  let seqId = 2000;
  const makeDev = async (
    name: string,
    mesh: ReturnType<typeof makeMesh>,
    seedFrom?: { storage: Map<string, Uint8Array>; secure: Map<string, { value: Uint8Array; user: boolean }> },
    customize?: (host: FakeHost) => void,
  ) => {
    const dev = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      if (seedFrom) {
        for (const [k, v] of seedFrom.storage.entries()) x.host.storage.set(k, v.slice());
        for (const [k, v] of seedFrom.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
      }
      customize?.(x.host);
    });
    dev.core.inner.mesh = () => Effect.succeed(mesh as never);
    dev.core.inner.meshNow = () => mesh as never;
    prefsDevice(dev.core.inner.data, { app: "desktop", machine: name });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const id = ++seqId;
      const em: ReturnType<typeof dev.host.takeEmitted> = [];
      call(dev.core, 1, id, method, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await dev.host.time.pass(50);
        em.push(...dev.host.takeEmitted());
        const a = answers(em, id);
        if (a) {
          if ("error" in a && a.error) {
            const errObj = a.error as { message?: string; code?: string };
            const err = new Error(errObj.message ?? errObj.code ?? "error") as Error & { code?: string };
            err.code = errObj.code;
            throw err;
          }
          return a.ok;
        }
      }
      throw new Error(`timeout calling ${method}`);
    };
    return { ...dev, ask };
  };

  // --- 1. Opus R12 P1: A creates vault while alignedCert fails -> B adopts via acceptTofu -> A is stolen ->
  //        B revokes A -> #rekey MUST still rotate DEK removing A, and vaultsView MUST report recoveryLost=true! ---
  const meshA = makeMesh(251);
  const meshB = makeMesh(252);
  const devA = await makeDev("MacBook A Lost", meshA);
  const devB = await makeDev("iPhone B Revoker", meshB);
  try {
    await devB.ask("vault.setupPreview", {});
    await devB.core.inner.runner.run(new Vaults(devB.core.inner, "ws", null).preRegSetUp());
    const prev = (await devA.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowB = prev.devices.find((d) => d.base === meshB.deviceId())!;

    failAlignedCertPut = true;
    const setupA = (await devA.ask("vault.setup", {
      snapshotId: prev.snapshotId,
      trustDevices: [{ base: rowB.base, digest: rowB.digest }],
    })) as { words: string; made: string; device: string; recoveryId?: string };
    assert.equal(boxes.get(setupA.device)?.recovery, undefined, "A's alignedCert never landed on station");

    // B adopts via acceptTofu and unseals the personal vault (B has no recovery cert and no PendingRecoveryCert).
    await devB.core.inner.runner.run(devB.core.inner.adb.personal().refresh("s1"));
    const candB = devB.core.inner.adb.personal().tofuCandidate("s1")!;
    assert.ok(candB);
    await devB.ask("vault.acceptTofu", { genesis: candB.genesis, head: candB.head, lockCodeDigest: candB.lockCodeDigest });
    subscribe(devB.core, 1, 801, { topic: "vaults", workspace: "ws" });
    for (let i = 0; i < 10; i++) await devB.host.time.pass(50);
    // Also seed a legacy recovery-unbound personal vault `vNoRec` (NO embedded recovery cert in `v.keys`) BEFORE A is
    // revoked, AND put an unrelated `pubOther` on `/vault/boxes` so we test BOTH cases on a single revocation by B:
    // - `setupA.made` (created with embedded `v.keys` recovery cert) -> preserves A's exact recovery words across B's rekey!
    // - `vNoRec` (no embedded recovery cert) -> still rotates DEK immediately, omits `recovery` (never borrows unrelated
    //   `/vault/boxes` pubkey), and surfaces `recoveryLost=true` on `vaultsView`!
    const vNoRecId = "v_01JA0000000000000000000099";
    const signerB = (await devB.core.inner.runner.run(Signer.load(devB.host)))!;
    const signerA = (await devA.core.inner.runner.run(Signer.load(devA.host)))!;
    const vNoRecKey = new Uint8Array(32).fill(77);
    const vNoRecCtx = keyContext("ws", vNoRecId, 0);
    const bPlainCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: meshB.deviceId(), box: boxes.get(meshB.deviceId())!.box, at: Math.floor(devB.host.nowMs() / 1000) + 1 },
      TAG.box,
      signerB,
    );
    const aPlainCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: setupA.device, box: boxes.get(setupA.device)!.box, at: Math.floor(devB.host.nowMs() / 1000) + 1 },
      TAG.box,
      signerA,
    );
    const unrelatedPub = recoveryPair(new Uint8Array(32).fill(123)).pub;
    boxes.set(
      meshB.deviceId(),
      signVaultRecord(
        { v: 1 as const, ws: "ws", device: meshB.deviceId(), box: bPlainCert.box, recovery: unrelatedPub, at: bPlainCert.at + 5 },
        TAG.box,
        signerB,
      ),
    );
    const vNoRec = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vNoRecId,
        seq: 0,
        owner: "s1",
        name: "Legacy NoRec",
        members: ["s1"],
        epoch: 0,
        keys: [
          { cert: bPlainCert, wrapped: sealWith(bPlainCert.box, vNoRecKey, vNoRecCtx, new Uint8Array(32).fill(11)) },
          { cert: aPlainCert, wrapped: sealWith(aPlainCert.box, vNoRecKey, vNoRecCtx, new Uint8Array(32).fill(12)) },
        ],
        recovery: sealWith(recoveryPair(new Uint8Array(32).fill(99)).pub, vNoRecKey, vNoRecCtx, new Uint8Array(32).fill(13)),
        at: Math.floor(devB.host.nowMs() / 1000) + 2,
      },
      TAG.vault,
      signerB,
    );
    vaults.set(vNoRecId, vNoRec);
    // Restart B cleanly so it fetches BOTH `setupA.made` and `vNoRec` before revoking A, unlocks both, then revokes A!
    const devB2 = await makeDev("iPhone B Revoker 2", meshB, { storage: devB.host.storage, secure: devB.host.secure });
    try {
      await devB2.core.inner.runner.run(devB2.core.inner.adb.personal().refresh("s1"));
      subscribe(devB2.core, 1, 809, { topic: "vaults", workspace: "ws" });
      for (let i = 0; i < 10; i++) await devB2.host.time.pass(50);
      await devB2.ask("vault.putItem", {
        vault: setupA.made,
        plain: { kind: "token", name: "Keep", fields: { value: "v" }, domains: [], notes: "" },
      });
      await devB2.ask("vault.putItem", {
        vault: vNoRecId,
        plain: { kind: "token", name: "KeepNoRec", fields: { value: "v" }, domains: [], notes: "" },
      });

      // B revokes A (stolen device) and triggers #rekey: A MUST be stripped from BOTH vaults immediately!
      const aKeyOnLock = (devB2.core.inner.adb.personal().pinnedOf("s1")[0]!.body as { device: { key: string } }).device.key;
      await devB2.core.inner.runner.run(devB2.core.inner.adb.personal().removeDevice("s1", aKeyOnLock, "revoke stolen A"));
      await devB2.core.inner.runner.run(new Vaults(devB2.core.inner, "ws", null).rekeyGone());
      for (let i = 0; i < 15; i++) await devB2.host.time.pass(50);

      const vAfter = vaults.get(setupA.made)!;
      assert.equal(vAfter.epoch, 1, "revocation MUST proceed even when A's /vault/boxes alignedCert failed");
      assert.equal(vAfter.keys.some((k) => k.cert.device === setupA.device), false, "revoked device A MUST NOT hold a key in epoch 1");
      assert.ok(vAfter.recovery, "v.keys embedded recovery cert preserves vault recovery across B's rekey");
      const dekAfter = openSeal(recoveryPair(fromWords(setupA.words)).priv, vAfter.recovery!, keyContext("ws", vAfter.id, 1));
      assert.equal(dekAfter.length, 32, "original recovery words STILL unseal epoch 1 after B revokes A");

      const vNoRecAfter = vaults.get(vNoRecId)!;
      assert.equal(vNoRecAfter.epoch, 1, "revocation MUST proceed even when no per-vault recovery binding exists");
      assert.equal(vNoRecAfter.keys.some((k) => k.cert.device === setupA.device), false, "revoked device A stripped from epoch 1");
      assert.equal(vNoRecAfter.recovery, undefined, "MUST NOT borrow unrelated /vault/boxes pubkey when vault has no recovery binding");
      const viewB2 = vaultsView(devB2.core.inner, "ws") as { recoveryLost?: boolean };
      assert.equal(viewB2.recoveryLost, true, "vaultsView MUST surface recoveryLost=true when personal vault has no recovery wrap");
    } finally {
      devB2.core.close();
    }
  } finally {
    failAlignedCertPut = false;
    devA.core.close();
    devB.core.close();
  }

  // --- 2. Codex R12 P1 #1 + #5: Ordinary non-TOFU setup commits vault on station then drops receipt (503) ->
  //        restart recovers words via revealPendingRecovery; vault.lock during reveal rejects with auth_stale! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const meshC = makeMesh(253);
  const devC = await makeDev("MacBook C OrdinaryCrash", meshC);
  let devC2: Awaited<ReturnType<typeof makeDev>> | null = null;
  try {
    await devC.core.inner.runner.run(devC.core.inner.adb.personal().open("s1", "open"));
    commitThenDropReceipt = true;
    await devC.ask("vault.setup", {});
    assert.equal(vaults.size, 1, "station DID commit the ordinary setup vault before dropping receipt");
    const committedVault = [...vaults.values()][0]!;

    // Restart devC (simulating process crash before words were shown to user).
    devC2 = await makeDev("MacBook C OrdinaryCrash", meshC, { storage: devC.host.storage, secure: devC.host.secure });
    await devC2.core.inner.runner.run(devC2.core.inner.adb.personal().refresh("s1"));
    assert.equal((vaultsView(devC2.core.inner, "ws") as { setupPending?: string }).setupPending, "confirm_recovery_unverified");

    // Codex R12 P1 #5: vault.lock firing DURING revealPendingRecovery's station reconciliation MUST reject with auth_stale!
    onGetVaults = () => {
      devC2!.core.inner.store.authGen.bumpAllVaults();
    };
    await assert.rejects(
      devC2.ask("vault.revealPendingRecovery", {}),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "auth_stale",
    );

    // Retry revealPendingRecovery cleanly: reconciles via openSeal, promotes to committed, returns exact 24 words + recoveryId!
    const revC = (await devC2.ask("vault.revealPendingRecovery", {})) as { words: string; recoveryId: string; unverified?: boolean };
    assert.equal(revC.words.split(" ").length, 24);
    assert.equal(revC.unverified, undefined, "reconciled ordinary-setup vault promoted to committed");
    assert.equal(revC.recoveryId, recoveryPair(fromWords(revC.words)).pub);
    const dekC = openSeal(recoveryPair(fromWords(revC.words)).priv, committedVault.recovery!, keyContext("ws", committedVault.id, 0));
    assert.equal(dekC.length, 32, "recovered ordinary-setup words open the committed vault DEK");
  } finally {
    commitThenDropReceipt = false;
    onGetVaults = null;
    devC.core.close();
    devC2?.core.close();
  }

  // --- 3. Codex R12 P1 #2 + #3 + #4: Two vaults with distinct recovery pubkeys rekey without cross-contamination,
  //        HTTP 200 stale recovery-less BoxCert does NOT clear pending, and recoveryId isolates confirmRecovery! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const meshD = makeMesh(254);
  const meshE = makeMesh(255);
  const devD = await makeDev("MacBook D Multi", meshD);
  const devE = await makeDev("iPhone E Peer", meshE);
  try {
    await devE.ask("vault.setupPreview", {});
    await devE.core.inner.runner.run(new Vaults(devE.core.inner, "ws", null).preRegSetUp());
    const prevD = (await devD.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const rowE = prevD.devices.find((d) => d.base === meshE.deviceId())!;

    // First pre-seed a newer recovery-less cert on the station (`at = now + 100`) so PUT /vault/boxes returns HTTP 200 `{ box: had }`!
    const signerD = (await devD.core.inner.runner.run(Signer.make(devD.host)))!;
    const futureAt = Math.floor(devD.host.nowMs() / 1000) + 100;
    staleRecoveryLessCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: meshD.deviceId(), box: boxPublic(new Uint8Array(32).fill(5)), at: futureAt },
      TAG.box,
      signerD,
    );
    const setupD = (await devD.ask("vault.setup", {
      snapshotId: prevD.snapshotId,
      trustDevices: [{ base: rowE.base, digest: rowE.digest }],
    })) as { words: string; made: string; device: string; recoveryId: string };
    const pub1 = recoveryPair(fromWords(setupD.words)).pub;
    assert.equal(setupD.recoveryId, pub1);

    // Codex R12 P1 #3: Because station returned HTTP 200 with a newer recovery-less cert, `pending` MUST NOT be cleared!
    const pendingStorageKey = `vault-pending-rec-cert-${hex(new TextEncoder().encode("s1"))}-${hex(new TextEncoder().encode("ws"))}`;
    const rawState1 = JSON.parse(new TextDecoder().decode(devD.host.storage.get(pendingStorageKey)!)) as {
      byVault: Record<string, string>;
      pending: { vaultId: string; recoveryPub: string }[];
    };
    assert.equal(rawState1.byVault[setupD.made], pub1);
    assert.equal(rawState1.pending.some((p) => p.vaultId === setupD.made && p.recoveryPub === pub1), true, "HTTP 200 stale recovery-less box MUST NOT clear pending recovery cert");
    staleRecoveryLessCert = null;

    // Codex R12 P1 #4: Stage a SECOND unrelated recovery keep in the same workspace; confirmRecovery({ recoveryId: pub1 })
    // MUST delete ONLY pub1 and leave pub2 untouched!
    const ent2 = new Uint8Array(32).fill(88);
    const pub2 = recoveryPair(ent2).pub;
    const slot2 = await devD.core.inner.runner.run(devD.core.inner.adb.personal().saveTofuWalRecovery("s1", ent2, pub2));
    await devD.core.inner.runner.run(
      devD.core.inner.adb.personal().stageUnverifiedTofuRecovery("s1", {
        ws: "ws",
        localRecoveryPub: pub2,
        vaultId: "v_second_vault",
        plannedVault: { id: "v_second_vault" },
        recoverySlot: slot2,
      }),
    );
    await devD.ask("vault.confirmRecovery", { recoveryId: pub1 });
    const remainingKeep = devD.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws");
    assert.equal(remainingKeep?.localRecoveryPub, pub2, "confirmRecovery(recoveryId=pub1) MUST NOT delete unrelated pub2 keep");
    assert.equal(devD.host.secure.has(slot2), true, "pub2's sealed entropy MUST remain intact");

    // Codex R13 P1 #2: Create a real second personal vault `v2` sealed with `pub2` (embedding `signerD`'s signed cert
    // with `recovery: pub2` inside `v2.keys`, just as `create()` does) and put `certWithPub2` on `/vault/boxes`.
    // Then have a SECOND TRUSTED DEVICE (`devE`, completely separate MemHost with ZERO local storage from `devD`!)
    // adopt via `acceptTofu`, revoke `devD`, and rekey BOTH `v1` and `v2`!
    const v1 = vaults.get(setupD.made)!;
    const v2Key = new Uint8Array(32).fill(42);
    const v2Id = "v_01JA0000000000000000000002";
    const { sig: _s, ...v1Rest } = v1;
    const v2Ctx = keyContext("ws", v2Id, 0);
    const certWithPub2 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: setupD.device, box: boxes.get(setupD.device)!.box, recovery: pub2, at: futureAt + 10 },
      TAG.box,
      signerD,
    );
    const v2Real = signVaultRecord(
      {
        ...v1Rest,
        id: v2Id,
        seq: 0,
        epoch: 0,
        keys: v1.keys.map((k, idx) => ({
          cert: k.cert,
          wrapped: sealWith(k.cert.box, v2Key, v2Ctx, new Uint8Array(32).fill(60 + idx)),
        })),
        recovery: sealWith(pub2, v2Key, v2Ctx, new Uint8Array(32).fill(69)),
        recoveryPub: pub2,
        recoveryEpoch: 0,
        at: v1.at + 1,
      },
      TAG.vault,
      signerD,
    );
    vaults.set(v2Id, v2Real);
    // Station `/vault/boxes` holds ONLY `certWithPub2` for `devD` (NO `pub1` anywhere on `/vault/boxes`!).
    boxes.set(setupD.device, certWithPub2);

    // Device E (ZERO local storage from Device D!) adopts via acceptTofu, unlocks BOTH v1 & v2, revokes Device D,
    // and runs `rekeyGone()`: v1 MUST preserve pub1 and v2 MUST preserve pub2 with zero cross-contamination!
    await devE.core.inner.runner.run(devE.core.inner.adb.personal().refresh("s1"));
    const candE = devE.core.inner.adb.personal().tofuCandidate("s1")!;
    assert.ok(candE);
    await devE.ask("vault.acceptTofu", { genesis: candE.genesis, head: candE.head, lockCodeDigest: candE.lockCodeDigest });
    // Codex R14 P1 #1 (mixed-version old-client setLasts): give E a recipient cert carrying `pub2` inside v1.keys
    // AND simulate an OLD-VERSION client on E re-signing v1 via `setLasts` (preserving `...rest` including
    // `recoveryPub: pub1`, while `v1.sig.key` is now E's key whose cert in `v1.keys` carries `pub2`!).
    const signerE = (await devE.core.inner.runner.run(Signer.load(devE.host)))!;
    const eCertWithPub2 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: meshE.deviceId(), box: v1.keys.find((k) => k.cert.device === meshE.deviceId())!.cert.box, recovery: pub2, at: futureAt + 15 },
      TAG.box,
      signerE,
    );
    const v1OldClientResigned = signVaultRecord(
      {
        ...v1Rest,
        seq: 1,
        lasts: "hour" as const,
        keys: v1.keys.map((k) => (k.cert.device === meshE.deviceId() ? { ...k, cert: eCertWithPub2 } : k)),
        at: v1.at + 2,
      },
      TAG.vault,
      signerE,
    );
    vaults.set(setupD.made, v1OldClientResigned);
    subscribe(devE.core, 1, 802, { topic: "vaults", workspace: "ws" });
    for (let i = 0; i < 10; i++) await devE.host.time.pass(50);
    await devE.ask("vault.putItem", {
      vault: setupD.made,
      plain: { kind: "token", name: "V1", fields: { value: "1" }, domains: [], notes: "" },
    });
    await devE.ask("vault.putItem", {
      vault: v2Id,
      plain: { kind: "token", name: "V2", fields: { value: "2" }, domains: [], notes: "" },
    });
    const dKeyOnLock = (devE.core.inner.adb.personal().pinnedOf("s1")[0]!.body as { device: { key: string } }).device.key;
    await devE.core.inner.runner.run(devE.core.inner.adb.personal().removeDevice("s1", dKeyOnLock, "revoke D from E"));
    await devE.core.inner.runner.run(new Vaults(devE.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 15; i++) await devE.host.time.pass(50);

    const v1Epoch1 = vaults.get(setupD.made)!;
    const v2Epoch1 = vaults.get(v2Id)!;
    assert.equal(v1Epoch1.epoch, 1, "v1 must rekey to epoch 1 on second device E");
    assert.equal(v2Epoch1.epoch, 1, "v2 must rekey to epoch 1 on second device E");
    assert.equal(v1Epoch1.keys.some((k) => k.cert.device === setupD.device), false, "D stripped from v1");
    assert.equal(v2Epoch1.keys.some((k) => k.cert.device === setupD.device), false, "D stripped from v2");
    const dekV1 = openSeal(recoveryPair(fromWords(setupD.words)).priv, v1Epoch1.recovery!, keyContext("ws", v1Epoch1.id, 1));
    assert.equal(dekV1.length, 32, "v1 epoch 1 on Device E MUST keep pub1 even with zero local storage from D and pub2 on /vault/boxes!");
    assert.throws(() => openSeal(recoveryPair(ent2).priv, v1Epoch1.recovery!, keyContext("ws", v1Epoch1.id, 1)));
    const dekV2 = openSeal(recoveryPair(ent2).priv, v2Epoch1.recovery!, keyContext("ws", v2Epoch1.id, 1));
    assert.equal(dekV2.length, 32, "v2 epoch 1 on Device E MUST keep pub2 without cross-contamination!");
    assert.throws(() => openSeal(recoveryPair(fromWords(setupD.words)).priv, v2Epoch1.recovery!, keyContext("ws", v2Epoch1.id, 1)));
    assert.equal(v1Epoch1.recoveryPub, pub1, "v1 carries explicit signed recoveryPub=pub1 for future hops");
    assert.equal(v2Epoch1.recoveryPub, pub2, "v2 carries explicit signed recoveryPub=pub2 for future hops");
  } finally {
    staleRecoveryLessCert = null;
    devD.core.close();
    devE.core.close();
  }

  // --- 4. Codex R12 P1 #6: forget() with storageDelete(tofuWalAs) failing STILL durably writes cleanup_pending BEFORE
  //        clearing keptAs, so cold reboot against a station holding ONLY the old chain NEVER silently re-pins it! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const meshF = makeMesh(256);
  const walKeyF = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
  let blockWalDelete = false;
  const devF = await makeDev("MacBook F ForgetFail", meshF, undefined, (host) => {
    const origDel = host.storageDelete.bind(host);
    host.storageDelete = (k: string) => {
      if (blockWalDelete && k === walKeyF) return Effect.fail(new HostError("disk EIO deleting wal"));
      return origDel(k);
    };
  });
  let devF2: Awaited<ReturnType<typeof makeDev>> | null = null;
  try {
    // Create an in-flight TOFU WAL on devF by failing PUT /vault/vaults with 503 (using commitThenDropReceipt=false?
    // Even simpler: beginBatch directly leaves WAL in `chain_taken` while station holds the chain!).
    const batchF = await devF.core.inner.runner.run(
      devF.core.inner.adb.personal().beginBatch("s1", { ws: "ws", devices: [], certs: {}, reason: "on" }),
    );
    assert.ok(devF.host.storage.has(walKeyF));

    // Inject storageDelete failure on `walKeyF` during `forget()`!
    blockWalDelete = true;
    await devF.core.inner.runner.run(devF.core.inner.adb.personal().forget("s1", "forget-with-wal-del-fail"));
    blockWalDelete = false;
    assert.equal(devF.core.inner.adb.personal().pinnedOf("s1").length, 0);
    // The leftover WAL file on disk MUST already be marked `cleanup_pending`!
    const leftoverRaw = devF.host.storage.get(walKeyF);
    assert.ok(leftoverRaw, "simulated failed storageDelete left walKeyF on disk");
    assert.equal((JSON.parse(new TextDecoder().decode(leftoverRaw)) as { stage: string }).stage, "cleanup_pending");

    // Cold reboot devF2 while station still holds ONLY the old chain `batchF.root`: `#heard` MUST NOT re-pin it!
    devF2 = await makeDev("MacBook F Reboot", meshF, { storage: devF.host.storage, secure: devF.host.secure });
    await devF2.core.inner.runner.run(devF2.core.inner.adb.personal().refresh("s1"));
    assert.equal(devF2.core.inner.adb.personal().pinnedOf("s1").length, 0, "cold reboot with cleanup_pending WAL MUST NEVER re-pin the forgotten root");
    assert.equal(devF2.core.inner.adb.personal().tofuWal("s1"), null);
    void batchF;
  } finally {
    blockWalDelete = false;
    devF.core.close();
    devF2?.core.close();
  }
});

test("TOFU R14 invariants: unauthorized BoxCert spoof rejected, concurrent recovery keep serialized, localFallback gated, rekey non-blocking", async () => {
  const preReg = new Map<string, ReturnType<typeof verifyPreRegClient> & object>();
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const personChains = new Map<string, Entry[]>();
  const recoveredBoxPuts: BoxCert[] = [];
  let spoofBoxCertSigner: Signer | null = null;
  let failVaultPut503 = false;
  let hangBoxPut = false;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (b: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(b, seed) }),
      dropLink: () => {},
    };
  };

  const handler = (nowFn: () => number) => (req: HttpRequest): unknown => {
    const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
    switch (key) {
      case "POST /v1/me/personal-lock":
        return { entries: body.entries ?? [] };
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
        if (incoming.length === 0) return status(400, { code: "bad_request" });
        const first = incoming[0]!;
        let root: string | null = null;
        if (first.kind === "genesis") {
          root = entryHash(first);
        } else {
          for (const [r, c] of personChains.entries()) {
            if (c.some((e) => entryHash(e) === first.prev)) {
              root = r;
              break;
            }
          }
        }
        if (!root) return status(409, { code: "lock_conflict" });
        const cur = [...(personChains.get(root) ?? [])];
        for (const e of incoming) {
          if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
        }
        personChains.set(root, cur);
        return { genesis: root, length: cur.length, chain: cur };
      }
      case "PUT /lock/device-keys": {
        const rec = verifyPreRegClient(body, { ws: "ws", sub: "s1", nowSecs: nowFn() });
        if (!rec) return status(400, { error: "invalid" });
        preReg.set(rec.base, rec);
        return { device: rec };
      }
      case "GET /lock/device-keys":
        return { devices: [...preReg.values()], revoked: [] };
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const cert = body as BoxCert;
        if (typeof cert.recovery === "string") recoveredBoxPuts.push(cert);
        if (spoofBoxCertSigner !== null && typeof cert.recovery === "string") {
          // Malicious station returns a validly signed BoxCert with matching ws/device/recovery,
          // EXCEPT signed by an unauthorized foreign keypair!
          const { sig: _ignored, ...rest } = cert;
          const spoofed = signVaultRecord(rest, TAG.box, spoofBoxCertSigner);
          return { box: spoofed };
        }
        boxes.set(cert.device, cert);
        return { box: cert };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        if (failVaultPut503) {
          return status(503, { code: "station_unavailable", error: "vault put 503 -> localFallback" });
        }
        const v = body as Vault;
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [...items.values()] };
      case "PUT /vault/items": {
        const it = body as Item;
        items.set(it.id, it);
        return { item: it };
      }
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      default:
        return status(404, { code: "not_found" });
    }
  };

  let seqId = 3000;
  const makeDev = async (name: string, mesh: ReturnType<typeof makeMesh>, customize?: (host: FakeHost) => void) => {
    const dev = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      stationLater(x.host, (req: HttpRequest) => {
        if (hangBoxPut && req.method === "PUT" && req.url.endsWith("/vault/boxes")) {
          const body = req.body ? (JSON.parse(new TextDecoder().decode(req.body)) as BoxCert) : undefined;
          if (typeof body?.recovery === "string") {
            recoveredBoxPuts.push(body);
            return new Promise(() => {});
          }
        }
        return undefined;
      });
      customize?.(x.host);
    });
    dev.core.inner.mesh = () => Effect.succeed(mesh as never);
    dev.core.inner.meshNow = () => mesh as never;
    prefsDevice(dev.core.inner.data, { app: "desktop", machine: name });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const id = ++seqId;
      const em: ReturnType<typeof dev.host.takeEmitted> = [];
      call(dev.core, 1, id, method, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await dev.host.time.pass(50);
        em.push(...dev.host.takeEmitted());
        const a = answers(em, id);
        if (a) {
          if ("error" in a && a.error) {
            const errObj = a.error as { message?: string; code?: string };
            const err = new Error(errObj.message ?? errObj.code ?? "error") as Error & { code?: string };
            err.code = errObj.code;
            throw err;
          }
          return a.ok;
        }
      }
      throw new Error(`timeout calling ${method}`);
    };
    return { ...dev, ask };
  };

  // --- 1. Codex R13 P1 #3: Spoofed BoxCert signed by an unauthorized foreign key MUST NOT clear pending! ---
  const mesh1 = makeMesh(261);
  const attackerHost = (await makeDev("Attacker", makeMesh(262)));
  const dev1 = await makeDev("MacBook SpoofCheck", mesh1);
  try {
    spoofBoxCertSigner = (await attackerHost.core.inner.runner.run(Signer.make(attackerHost.host)))!;
    await dev1.core.inner.runner.run(dev1.core.inner.adb.personal().open("s1", "open"));
    const setup1 = (await dev1.ask("vault.setup", {})) as { words: string; made: string; device: string; recoveryId: string };
    const pub1 = recoveryPair(fromWords(setup1.words)).pub;
    const pendingStorageKey = `vault-pending-rec-cert-${hex(new TextEncoder().encode("s1"))}-${hex(new TextEncoder().encode("ws"))}`;
    const stateAfterSpoof = JSON.parse(new TextDecoder().decode(dev1.host.storage.get(pendingStorageKey)!)) as {
      byVault: Record<string, string>;
      pending: { vaultId: string; recoveryPub: string }[];
    };
    assert.equal(stateAfterSpoof.byVault[setup1.made], pub1);
    assert.equal(
      stateAfterSpoof.pending.some((p) => p.vaultId === setup1.made && p.recoveryPub === pub1),
      true,
      "unauthorized foreign-key BoxCert response MUST NOT clear pending recovery cert",
    );
  } finally {
    spoofBoxCertSigner = null;
    attackerHost.core.close();
    dev1.core.close();
  }

  // --- 2. Codex R13 P1 #4: Concurrent confirmAndClearTofuRecovery (paused secureDelete) + stageUnverifiedTofuRecovery
  //        from another workspace MUST NOT lose the newly staged record! ---
  let releaseDelete!: () => void;
  let deleteStarted!: () => void;
  const deleteStartedP = new Promise<void>((r) => { deleteStarted = r; });
  const pauseDeleteP = new Promise<void>((r) => { releaseDelete = r; });
  let pauseSlot = "";
  const dev2 = await makeDev("MacBook ConcurrentKeep", makeMesh(263), (host) => {
    const origDel = host.secureDelete!.bind(host);
    host.secureDelete = (k: string) => {
      if (k === pauseSlot) {
        return Effect.promise(async () => {
          deleteStarted();
          await pauseDeleteP;
        }).pipe(Effect.andThen(origDel(k)));
      }
      return origDel(k);
    };
  });
  try {
    const personal = dev2.core.inner.adb.personal();
    const entOld = new Uint8Array(32).fill(11);
    const pubOld = recoveryPair(entOld).pub;
    const slotOld = await dev2.core.inner.runner.run(personal.saveTofuWalRecovery("s1", entOld, pubOld));
    await dev2.core.inner.runner.run(
      personal.stageUnverifiedTofuRecovery("s1", {
        ws: "ws-old",
        localRecoveryPub: pubOld,
        vaultId: "v_01JA0000000000000000000011",
        plannedVault: { id: "v_01JA0000000000000000000011" },
        recoverySlot: slotOld,
      }),
    );
    pauseSlot = slotOld;
    const confirmP = dev2.core.inner.runner.run(personal.confirmAndClearTofuRecovery("s1", { localRecoveryPub: pubOld }));
    await deleteStartedP;

    const entNew = new Uint8Array(32).fill(22);
    const pubNew = recoveryPair(entNew).pub;
    // Concurrently stage a brand-new recovery keep for another workspace while old confirm is suspended on secureDelete!
    const stageP = (async () => {
      const slotNew = await dev2.core.inner.runner.run(personal.saveTofuWalRecovery("s1", entNew, pubNew));
      await dev2.core.inner.runner.run(
        personal.stageUnverifiedTofuRecovery("s1", {
          ws: "ws-new",
          localRecoveryPub: pubNew,
          vaultId: "v_01JA0000000000000000000022",
          plannedVault: { id: "v_01JA0000000000000000000022" },
          recoverySlot: slotNew,
        }),
      );
      return slotNew;
    })();
    releaseDelete();
    const [, slotNew] = await Promise.all([confirmP, stageP]);

    assert.equal(personal.tofuRecoveryKeep("s1", "ws-old"), null, "confirmed old keep removed");
    assert.equal(personal.tofuRecoveryKeep("s1", "ws-new")?.localRecoveryPub, pubNew, "concurrent new keep MUST NOT be overwritten");
    assert.equal(dev2.host.secure.has(slotNew), true, "new keep sealed entropy preserved");
    const keepKey = `personal-tofu-rec-keep-${hex(new TextEncoder().encode("s1"))}`;
    const persisted = JSON.parse(new TextDecoder().decode(dev2.host.storage.get(keepKey)!)) as { localRecoveryPub: string }[];
    assert.equal(persisted.some((k) => k.localRecoveryPub === pubNew), true, "new keep durably persisted on disk");
  } finally {
    pauseSlot = "";
    dev2.core.close();
  }

  // --- 3. Codex R13 P1 #5: Ordinary setup hitting localFallback (503 on PUT /vault/vaults) MUST NOT publish
  //        uncommitted recovery pubkey onto /vault/boxes during setup OR confirmRecovery! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  recoveredBoxPuts.length = 0;
  const dev3 = await makeDev("MacBook LocalFallbackGate", makeMesh(264));
  try {
    await dev3.core.inner.runner.run(dev3.core.inner.adb.personal().open("s1", "open"));
    failVaultPut503 = true;
    const setup3 = (await dev3.ask("vault.setup", {})) as { words: string; made: string; recoveryId: string };
    assert.ok(setup3.made);
    assert.equal(vaults.size, 0, "station refused PUT /vault/vaults -> localFallback only");
    assert.equal(recoveredBoxPuts.length, 0, "localFallback MUST NOT publish uncommitted recoveryPub to /vault/boxes during setup");
    assert.equal(boxes.get(makeMesh(264).deviceId())?.recovery, undefined, "station box cert has no uncommitted recoveryPub");

    // Calling confirmRecovery while the vault still hasn't landed on any station MUST ALSO respect the same gate!
    await dev3.ask("vault.confirmRecovery", { recoveryId: setup3.recoveryId });
    assert.equal(recoveredBoxPuts.length, 0, "confirmRecovery MUST NOT flush uncommitted recoveryPub to /vault/boxes");
    assert.equal(boxes.get(makeMesh(264).deviceId())?.recovery, undefined);
  } finally {
    failVaultPut503 = false;
    dev3.core.close();
  }

  // --- 4. Codex R13 P2 #6: #rekey MUST send revoking PUT /vault/vaults FIRST without blocking on hung PUT /vault/boxes! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const mesh4A = makeMesh(265);
  const mesh4B = makeMesh(266);
  const dev4A = await makeDev("MacBook 4A RekeyFast", mesh4A);
  const dev4B = await makeDev("iPhone 4B Revoked", mesh4B);
  try {
    await dev4B.ask("vault.setupPreview", {});
    await dev4B.core.inner.runner.run(new Vaults(dev4B.core.inner, "ws", null).preRegSetUp());
    const prev4 = (await dev4A.ask("vault.setupPreview", {})) as { snapshotId: string; devices: { base: string; digest: string }[] };
    const row4B = prev4.devices.find((d) => d.base === mesh4B.deviceId())!;

    // Hang PUT /vault/boxes with recovery so alignedCert stays pending AND hangs if awaited during #rekey!
    hangBoxPut = false;
    const setup4 = (await dev4A.ask("vault.setup", {
      snapshotId: prev4.snapshotId,
      trustDevices: [{ base: row4B.base, digest: row4B.digest }],
    })) as { words: string; made: string; device: string; recoveryId: string };
    // Force a pending entry in VaultRecoveryState AND make PUT /vault/boxes hang forever!
    const pendingKey4 = `vault-pending-rec-cert-${hex(new TextEncoder().encode("s1"))}-${hex(new TextEncoder().encode("ws"))}`;
    const pub4 = recoveryPair(fromWords(setup4.words)).pub;
    dev4A.host.storage.set(
      pendingKey4,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [setup4.made]: pub4 }, pending: [{ vaultId: setup4.made, recoveryPub: pub4 }] })),
    );
    hangBoxPut = true;
    await dev4A.ask("vault.putItem", {
      vault: setup4.made,
      plain: { kind: "token", name: "Item4", fields: { value: "x" }, domains: [], notes: "" },
    });
    const bKey4 = preReg.get(mesh4B.deviceId())!.key;
    await dev4A.core.inner.runner.run(dev4A.core.inner.adb.personal().removeDevice("s1", bKey4, "revoke 4B"));
    // If #rekey awaited PUT /vault/boxes before PUT /vault/vaults, this call would hang forever!
    const rekeyDone = await Promise.race([
      dev4A.core.inner.runner.run(new Vaults(dev4A.core.inner, "ws", null).rekeyGone()).then(() => "done"),
      new Promise<string>((r) => setTimeout(() => r("hung"), 2000)),
    ]);
    assert.equal(rekeyDone, "done", "#rekey MUST NOT block on hung PUT /vault/boxes before sending revoking PUT /vault/vaults");
    const v4After = vaults.get(setup4.made)!;
    assert.equal(v4After.epoch, 1);
    assert.equal(v4After.keys.some((k) => k.cert.device === mesh4B.deviceId()), false);
    assert.equal(openSeal(recoveryPair(fromWords(setup4.words)).priv, v4After.recovery!, keyContext("ws", v4After.id, 1)).length, 32);
  } finally {
    hangBoxPut = false;
    dev4A.core.close();
    dev4B.core.close();
  }

  // --- 5. Codex R14 P1 #2: Offline setup (0 stations) -> first station joins and accepts BoxCert while vault copy
  //        fails with 503 -> station MUST hold ONLY base cert (NO recovery); once vault copy succeeds, alignedCert flushes! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  recoveredBoxPuts.length = 0;
  const mesh5 = makeMesh(267);
  // First establish the personal lock on a workspace with a station, then run `vault.setup` on a zero-station offline
  // workspace (`stations: []`) so we test the exact zero-station offline setup -> first station joins path!
  const dev5Init = await makeDev("OfflineDev5Init", mesh5);
  await dev5Init.core.inner.runner.run(dev5Init.core.inner.adb.personal().open("s1", "open"));
  const seed5Storage = new Map(dev5Init.host.storage.entries());
  const seed5Secure = new Map(dev5Init.host.secure.entries());
  dev5Init.core.close();

  const dev5 = await started(base(), 0, undefined, (x) => {
    x.cloud.role = "owner";
    x.host.appKeys = true;
    x.cloud.also = { stations: [] };
    stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
    for (const [k, v] of seed5Storage.entries()) x.host.storage.set(k, v.slice());
    for (const [k, v] of seed5Secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
  });
  dev5.core.inner.mesh = () => Effect.succeed(mesh5 as never);
  dev5.core.inner.meshNow = () => mesh5 as never;
  prefsDevice(dev5.core.inner.data, { app: "desktop", machine: "OfflineDev5" });
  let dev5b: Awaited<ReturnType<typeof started>> | null = null;
  try {
    await dev5.core.inner.runner.run(Effect.ignore(dev5.core.inner.adb.personal().refresh("s1")));
    const id5 = ++seqId;
    const em5: ReturnType<typeof dev5.host.takeEmitted> = [];
    call(dev5.core, 1, id5, "vault.setup", { workspace: "ws" });
    for (let i = 0; i < 40; i++) {
      await dev5.host.time.pass(50);
      em5.push(...dev5.host.takeEmitted());
      if (answers(em5, id5)) break;
    }
    const setup5 = (answers(em5, id5) as { ok: { words: string; made: string; device: string } }).ok;
    const pub5 = recoveryPair(fromWords(setup5.words)).pub;
    // First station joins (simulated via reconnect/restart carrying persisted offline storage) while PUT /vault/vaults fails with 503!
    failVaultPut503 = true;
    dev5b = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler(() => Math.floor(x.host.nowMs() / 1000)));
      for (const [k, v] of dev5.host.storage.entries()) x.host.storage.set(k, v.slice());
      for (const [k, v] of dev5.host.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
    });
    dev5b.core.inner.mesh = () => Effect.succeed(mesh5 as never);
    dev5b.core.inner.meshNow = () => mesh5 as never;
    const savedVaultRec = dev5.core.inner.data.record("vault", "ws");
    if (savedVaultRec !== undefined) dev5b.core.inner.data.put("vault", "ws", savedVaultRec);
    await dev5b.core.inner.runner.run(dev5b.core.inner.adb.personal().refresh("s1"));
    subscribe(dev5b.core, 1, 855, { topic: "vaults", workspace: "ws" });
    for (let i = 0; i < 15; i++) await dev5b.host.time.pass(50);
    assert.ok(boxes.get(setup5.device), "first station received base BoxCert");
    assert.equal(boxes.get(setup5.device)?.recovery, undefined, "base BoxCert MUST NOT leak uncommitted recoveryPub when vault copy fails");
    assert.equal(recoveredBoxPuts.length, 0);

    // Now vault copy succeeds -> spread confirms vault on station and IMMEDIATELY flushes alignedCert with recoveryPub!
    failVaultPut503 = false;
    await dev5b.core.inner.runner.run(new Vaults(dev5b.core.inner, "ws", null).flushPendingRecovery("s1", setup5.made));
    assert.equal(boxes.get(setup5.device)?.recovery, undefined, "flushPendingRecovery STILL gated before vault lands");
    const { spread: spreadVault } = await import("../src/views/vault.ts");
    await dev5b.core.inner.runner.run(spreadVault(dev5b.core.inner, "ws/st"));
    assert.ok(vaults.get(setup5.made), "vault landed on station");
    assert.equal(boxes.get(setup5.device)?.recovery, pub5, "alignedCert flushed AFTER vault landed on station");
  } finally {
    failVaultPut503 = false;
    dev5.core.close();
    dev5b?.core.close();
  }

  // --- 6. Codex R14 P1 #3: Late setTofuWalStage MUST NEVER resurrect a cleanup_pending WAL after forget() EIO! ---
  preReg.clear();
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const mesh6 = makeMesh(268);
  const walKey6 = `personal-tofu-wal-${hex(new TextEncoder().encode("s1"))}`;
  let blockDel6 = false;
  const dev6 = await makeDev("MacBook LateWalGuard", mesh6, (host) => {
    const origDel = host.storageDelete.bind(host);
    host.storageDelete = (k: string) => {
      if (blockDel6 && k === walKey6) return Effect.fail(new HostError("disk EIO"));
      return origDel(k);
    };
  });
  try {
    const batch6 = await dev6.core.inner.runner.run(
      dev6.core.inner.adb.personal().beginBatch("s1", { ws: "ws", devices: [], certs: {}, reason: "on" }),
    );
    blockDel6 = true;
    await dev6.core.inner.runner.run(dev6.core.inner.adb.personal().forget("s1", "forget-eio"));
    blockDel6 = false;
    assert.equal((JSON.parse(new TextDecoder().decode(dev6.host.storage.get(walKey6)!)) as { stage: string }).stage, "cleanup_pending");

    // Simulate a late in-flight `#publish(myCert)` calling `setTofuWalStage("cert_published")` AFTER forget():
    await dev6.core.inner.runner.run(
      dev6.core.inner.adb.personal().setTofuWalStage("s1", "cert_published", { expectedRoot: batch6.root }),
    );
    assert.equal(
      (JSON.parse(new TextDecoder().decode(dev6.host.storage.get(walKey6)!)) as { stage: string }).stage,
      "cleanup_pending",
      "late setTofuWalStage MUST NOT transition cleanup_pending back to active stage",
    );
  } finally {
    blockDel6 = false;
    dev6.core.close();
  }

  // --- 7. Codex R14 P1 #4: Two online stations (fast empty A + slower 60ms B holding existing personal vault):
  //        ordinary vault.setup MUST check BOTH stations and NOT create a duplicate second personal vault! ---
  const vaultsA = new Map<string, Vault>();
  const vaultsB = new Map<string, Vault>();
  const boxesA = new Map<string, BoxCert>();
  const boxesB = new Map<string, BoxCert>();
  const chains7 = new Map<string, Entry[]>();
  const mesh7 = makeMesh(269);
  const dev7 = await started(
    base(),
    0,
    (host) => {
      const innerWire = new HostWire(host);
      return {
        request: (st, head, body, wrote, guard) =>
          innerWire.request(st, { ...head, headers: [...head.headers, ["x-test-station", st.station]] }, body, wrote, guard),
      };
    },
    (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      x.cloud.also = {
        stations: [
          { id: "stA", name: "fastA", online: true, last_seen: 1_700_000_000 },
          { id: "stB", name: "slowB", online: true, last_seen: 1_700_000_000 },
        ],
      };
      const handle7 = (req: HttpRequest): unknown => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        const k = `${req.method} ${api}`;
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const vMap = stId === "stB" ? vaultsB : vaultsA;
        const bMap = stId === "stB" ? boxesB : boxesA;
        switch (k) {
          case "GET /lock":
            return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
          case "GET /lock/person":
            return { chains: [...chains7.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["device-keys"], builds: {} };
          case "POST /lock/person": {
            const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
            const root = incoming[0]!.kind === "genesis" ? entryHash(incoming[0]!) : [...chains7.keys()][0]!;
            const cur = [...(chains7.get(root) ?? [])];
            for (const e of incoming) if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
            chains7.set(root, cur);
            return { genesis: root, length: cur.length, chain: cur };
          }
          case "GET /lock/devices":
            return { devices: [] };
          case "GET /vault/boxes":
            return { boxes: [...bMap.values()], memberChains: {}, memberRoles: { s1: "owner" } };
          case "PUT /vault/boxes":
            bMap.set(body.device, body as BoxCert);
            return { box: body };
          case "GET /vault/vaults":
          case "POST /vault/vaults/latest":
            return { vaults: [...vMap.values()] };
          case "PUT /vault/vaults":
            vMap.set(body.id, body as Vault);
            return { vault: body };
          case "GET /vault/items":
            return { items: [] };
          case "GET /vault/requests":
            return { requests: [] };
          case "GET /vault/uses":
          case "GET /vault/cross-uses":
            return { uses: [] };
          case "GET /vault/plain":
            return { items: [], locked: false };
          case "POST /v1/me/personal-lock":
            return { entries: body.entries ?? [] };
          default:
            return status(404, { code: "not_found" });
        }
      };
      stationReplies(x.host, handle7);
      stationLater(x.host, (req: HttpRequest) => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        const k = `${req.method} ${api}`;
        if (stId === "stB" && (k === "PUT /vault/boxes" || k === "GET /vault/vaults" || k === "POST /vault/vaults/latest")) {
          return Effect.runPromise(x.host.time.clock.sleep(Duration.millis(60))).then(() => jsonResponse(200, handle7(req)));
        }
        return undefined;
      });
  });
  dev7.core.inner.mesh = () => Effect.succeed(mesh7 as never);
  dev7.core.inner.meshNow = () => mesh7 as never;
  prefsDevice(dev7.core.inner.data, { app: "desktop", machine: "TwoStDev7" });
  try {
    await dev7.core.inner.runner.run(dev7.core.inner.adb.personal().open("s1", "open"));
    const signer7 = (await dev7.core.inner.runner.run(Signer.load(dev7.host)))!;
    const existingPub = recoveryPair(new Uint8Array(32).fill(55)).pub;
    const existingBoxCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: mesh7.deviceId(), box: boxPublic(new Uint8Array(32).fill(7)), recovery: existingPub, at: Math.floor(dev7.host.nowMs() / 1000) },
      TAG.box,
      signer7,
    );
    const existingVaultId = "v_01JA0000000000000000000077";
    const existingKey = new Uint8Array(32).fill(33);
    const existingVault = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: existingVaultId,
        seq: 0,
        owner: "s1",
        name: "Existing on Slow B",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: existingBoxCert, wrapped: sealWith(existingBoxCert.box, existingKey, keyContext("ws", existingVaultId, 0), new Uint8Array(32).fill(9)) }],
        recovery: sealWith(existingPub, existingKey, keyContext("ws", existingVaultId, 0), new Uint8Array(32).fill(10)),
        recoveryPub: existingPub,
        recoveryEpoch: 0,
        at: Math.floor(dev7.host.nowMs() / 1000),
      },
      TAG.vault,
      signer7,
    );
    // ONLY slow station B holds the existing personal vault; fast station A is completely empty!
    vaultsB.set(existingVaultId, existingVault);
    boxesB.set(existingBoxCert.device, existingBoxCert);

    const id7 = ++seqId;
    const em7: ReturnType<typeof dev7.host.takeEmitted> = [];
    call(dev7.core, 1, id7, "vault.setup", { workspace: "ws" });
    for (let i = 0; i < 60; i++) {
      await dev7.host.time.pass(50);
      em7.push(...dev7.host.takeEmitted());
      if (answers(em7, id7)) break;
    }
    const setup7 = (answers(em7, id7) as { ok: { made: string | null } }).ok;
    assert.equal(setup7.made, null, "ordinary setup MUST discover existing vault on slower online station B instead of creating a duplicate");
    assert.equal(vaultsB.size, 1, "no duplicate second personal vault created on station B");
  } finally {
    dev7.core.close();
  }
});

test("TOFU R16 invariants: old-client rekey epoch mismatch detected & healed, late beginBatch after forget cannot re-pin, unified spread/readStation recovery gate, silent station B recovery", async () => {
  const boxes = new Map<string, BoxCert>();
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const personChains = new Map<string, Entry[]>();
  let holdPersonPost: (() => void) | null = null;
  let shouldHoldPersonPost = false;
  let spreadResponseMode: "normal" | "missing_vault" | "competing_vault" = "normal";
  let directPutMissingVault = false;
  let competingVaultReply: Vault | null = null;

  const makeMesh = (seedByte: number) => {
    const seed = new Uint8Array(32).fill(seedByte);
    const pub = hex(ed25519.getPublicKey(seed));
    return {
      deviceId: () => pub,
      sign: (b: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(b, seed) }),
      dropLink: () => {},
    };
  };

  const handler = () => (req: HttpRequest): unknown => {
    const url = new URL(req.url);
    const api = url.pathname.replace(/^\/admin\/api/, "");
    const key = `${req.method} ${api}`;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
    switch (key) {
      case "POST /v1/me/personal-lock":
        return { entries: body.entries ?? [] };
      case "GET /lock":
        return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        return {
          chains: [...personChains.entries()].map(([genesis, entries]) => ({ genesis, entries })),
          serves: ["device-keys"],
          builds: {},
        };
      case "POST /lock/person": {
        const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
        if (incoming.length === 0) return status(400, { code: "bad_request" });
        const first = incoming[0]!;
        let root: string | null = null;
        if (first.kind === "genesis") root = entryHash(first);
        else {
          for (const [r, c] of personChains.entries()) {
            if (c.some((e) => entryHash(e) === first.prev)) {
              root = r;
              break;
            }
          }
        }
        if (!root) return status(409, { code: "lock_conflict" });
        const cur = [...(personChains.get(root) ?? [])];
        for (const e of incoming) if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
        personChains.set(root, cur);
        return { genesis: root, length: cur.length, chain: cur };
      }
      case "GET /lock/devices":
        return { devices: [] };
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()], memberChains: {}, memberRoles: { s1: "owner" } };
      case "PUT /vault/boxes": {
        const cert = body as BoxCert;
        boxes.set(cert.device, cert);
        return { box: cert };
      }
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [...vaults.values()] };
      case "PUT /vault/vaults": {
        if (url.searchParams.get("copy") === "1") {
          if (spreadResponseMode === "missing_vault") return { ok: true };
          if (spreadResponseMode === "competing_vault" && competingVaultReply !== null) {
            return { vault: competingVaultReply };
          }
        } else if (directPutMissingVault) {
          return { ok: true };
        }
        const v = body as Vault;
        vaults.set(v.id, v);
        return { vault: v };
      }
      case "GET /vault/items":
        return { items: [...items.values()] };
      case "PUT /vault/items": {
        const it = body as Item;
        items.set(it.id, it);
        return { item: it };
      }
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      default:
        return status(404, { code: "not_found" });
    }
  };

  let seqId = 4000;
  const makeDev = async (name: string, mesh: ReturnType<typeof makeMesh>, extra?: (x: { cloud: { also?: unknown; role?: string }; host: FakeHost }) => void) => {
    const dev = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      const syncHandler = handler();
      stationReplies(x.host, syncHandler);
      stationLater(x.host, (req: HttpRequest) => {
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        if (shouldHoldPersonPost && req.method === "POST" && api === "/lock/person") {
          shouldHoldPersonPost = false;
          const reply = syncHandler(req);
          return new Promise((resolve) => {
            holdPersonPost = () => resolve(jsonResponse(200, reply));
          });
        }
        return undefined;
      });
      extra?.(x);
    });
    dev.core.inner.mesh = () => Effect.succeed(mesh as never);
    dev.core.inner.meshNow = () => mesh as never;
    prefsDevice(dev.core.inner.data, { app: "desktop", machine: name });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const id = ++seqId;
      const em: ReturnType<typeof dev.host.takeEmitted> = [];
      call(dev.core, 1, id, method, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await dev.host.time.pass(50);
        em.push(...dev.host.takeEmitted());
        const a = answers(em, id);
        if (a) {
          if ("error" in a && a.error) {
            const errObj = a.error as { message?: string; code?: string };
            const err = new Error(errObj.message ?? errObj.code ?? "error") as Error & { code?: string };
            err.code = errObj.code;
            throw err;
          }
          return a.ok;
        }
      }
      throw new Error(`timeout calling ${method}`);
    };
    return { ...dev, ask };
  };

  // --- 1. Codex R15 P1 #1: Old-client `#rekey` bumps epoch leaving stale (recoveryPub=P1, recoveryEpoch=0) while
  //        re-wrapping recovery under P2 -> vaultsView immediately flags recoveryLost, next rekey fails closed
  //        (never re-wrapping stale P1), recover(words2) heals recoveryPub=P2 & recoveryEpoch=1, AND legacy
  //        unattested vault with 1 cert carrying recovery in v.keys NEVER guesses recoveryPub on rekey! ---
  const mesh1 = makeMesh(271);
  const dev1 = await makeDev("MacBook OldClientRekey", mesh1);
  try {
    await dev1.core.inner.runner.run(dev1.core.inner.adb.personal().open("s1", "open"));
    const setup1 = (await dev1.ask("vault.setup", {})) as { words: string; made: string; device: string };
    const pub1 = recoveryPair(fromWords(setup1.words)).pub;
    const v1 = vaults.get(setup1.made)!;
    assert.equal(v1.recoveryPub, pub1);
    assert.equal(v1.recoveryEpoch, 0);

    // (1a) Single-key workspace + OLD client `#rekey` picking the RIGHT P1 (leaving `recoveryEpoch: 0` on `epoch: 1`):
    //      MUST NOT falsely show `recoveryLost`, and next new-client `#rekey` MUST preserve P1 & re-attest `recoveryEpoch: 2`!
    const signer1 = (await dev1.core.inner.runner.run(Signer.load(dev1.host)))!;
    const ent2 = new Uint8Array(32).fill(91);
    const words2 = toWords(ent2);
    const pub2 = recoveryPair(ent2).pub;
    const phantomHost = new FakeHost();
    phantomHost.appKeys = true;
    const phantomSigner = await dev1.core.inner.runner.run(Signer.make(phantomHost));
    const phantomId = hex(ed25519.getPublicKey(new Uint8Array(32).fill(92)));
    const phantomBoxCert = signVaultRecord(
      { v: 1 as const, ws: "ws", device: phantomId, box: boxPublic(new Uint8Array(32).fill(93)), at: v1.at + 1 },
      TAG.box,
      phantomSigner,
    );
    const epoch1Key = new Uint8Array(32).fill(94);
    const ctx1 = keyContext("ws", v1.id, 1);
    const alignedCertPub1 = boxes.get(setup1.device)!;
    assert.equal(alignedCertPub1.recovery, pub1, "alignedCert carries pub1 before old-client rekey");
    const { sig: _oldSig, recovery: _oldRec, ...v1Rest } = v1;
    const v1OldClientRightKey = signVaultRecord(
      {
        ...v1Rest,
        seq: 1,
        epoch: 1,
        keys: [{ cert: alignedCertPub1, wrapped: sealWith(alignedCertPub1.box, epoch1Key, ctx1, new Uint8Array(32).fill(11)) }],
        recovery: sealWith(pub1, epoch1Key, ctx1, new Uint8Array(32).fill(21)),
        at: v1.at + 5,
      },
      TAG.vault,
      signer1,
    );
    assert.equal(v1OldClientRightKey.recoveryPub, pub1);
    assert.equal(v1OldClientRightKey.recoveryEpoch, 0);
    vaults.set(v1.id, v1OldClientRightKey);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(
      (vaultsView(dev1.core.inner, "ws") as { recoveryLost?: boolean }).recoveryLost,
      undefined,
      "single-key workspace old-client rekey with right P1 MUST NOT falsely show recoveryLost",
    );
    await dev1.ask("vault.putItem", {
      vault: v1.id,
      plain: { kind: "token", name: "SingleKeyOk", fields: { value: "ok" }, domains: [], notes: "" },
    });
    const { sig: _sRight, ...v1RightRest } = v1OldClientRightKey;
    vaults.set(
      v1.id,
      signVaultRecord(
        {
          ...v1RightRest,
          seq: 2,
          keys: [
            ...v1OldClientRightKey.keys,
            { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, epoch1Key, ctx1, new Uint8Array(32).fill(18)) },
          ],
          at: v1.at + 6,
        },
        TAG.vault,
        signer1,
      ),
    );
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    const v1SingleKeyEpoch2 = vaults.get(v1.id)!;
    assert.equal(v1SingleKeyEpoch2.epoch, 2);
    assert.equal(v1SingleKeyEpoch2.recoveryPub, pub1, "single-key workspace next rekey MUST preserve P1");
    assert.equal(v1SingleKeyEpoch2.recoveryEpoch, 2, "single-key workspace next rekey MUST re-attest recoveryEpoch=2");
    assert.equal(
      openSeal(recoveryPair(fromWords(setup1.words)).priv, v1SingleKeyEpoch2.recovery!, keyContext("ws", v1.id, 2)).length,
      32,
      "original words1 MUST still unseal epoch 2",
    );

    // (1b) Pre-upgrade legacy single personal vault (NO recoveryPub, NO recoveryEpoch, NO localByVault entry,
    //      single workspace recovery cert P1): `#rekey` MUST preserve P1 and upgrade to attested `(P1, epoch=1)`!
    const vPreUpgradeId = "v_01JA0000000000000000000080";
    const vPreUpgradeCtx = keyContext("ws", vPreUpgradeId, 0);
    const vPreUpgradeKey = new Uint8Array(32).fill(97);
    const vPreUpgrade = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vPreUpgradeId,
        seq: 0,
        owner: "s1",
        name: "PreUpgradeSingle",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: alignedCertPub1, wrapped: sealWith(alignedCertPub1.box, vPreUpgradeKey, vPreUpgradeCtx, new Uint8Array(32).fill(51)) }],
        recovery: sealWith(pub1, vPreUpgradeKey, vPreUpgradeCtx, new Uint8Array(32).fill(55)),
        at: v1.at + 7,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vPreUpgradeId, vPreUpgrade);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.ask("vault.putItem", {
      vault: vPreUpgradeId,
      plain: { kind: "token", name: "PreUp", fields: { value: "1" }, domains: [], notes: "" },
    });
    const { sig: _sPre, ...vPreRest } = vPreUpgrade;
    vaults.set(
      vPreUpgradeId,
      signVaultRecord(
        {
          ...vPreRest,
          seq: 1,
          keys: [
            ...vPreUpgrade.keys,
            { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, vPreUpgradeKey, vPreUpgradeCtx, new Uint8Array(32).fill(56)) },
          ],
          at: v1.at + 8,
        },
        TAG.vault,
        signer1,
      ),
    );
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    const vPreEpoch1 = vaults.get(vPreUpgradeId)!;
    assert.equal(vPreEpoch1.epoch, 1);
    assert.equal(vPreEpoch1.recoveryPub, pub1, "pre-upgrade single vault MUST preserve P1 on first new-client rekey");
    assert.equal(vPreEpoch1.recoveryEpoch, 1, "pre-upgrade single vault upgraded to recoveryEpoch=1");
    assert.equal(
      openSeal(recoveryPair(fromWords(setup1.words)).priv, vPreEpoch1.recovery!, keyContext("ws", vPreUpgradeId, 1)).length,
      32,
      "original words1 MUST still unseal pre-upgrade single vault after rekey",
    );
    vaults.delete(vPreUpgradeId);

    // (1c) Multi-key workspace (`boxes` carries conflicting P2) + OLD client `#rekey` picking P2 (leaving stale
    //      `recoveryPub: pub1, recoveryEpoch: 0` on `epoch: 1`): vaultsView IMMEDIATELY flags `recoveryLost: true`,
    //      next new-client `#rekey` fails closed (never wraps stale P1), AND `recover(words2)` heals `(P2, epoch=1)`!
    const certWithPub2 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: setup1.device, box: boxes.get(setup1.device)!.box, recovery: pub2, at: v1.at + 10 },
      TAG.box,
      signer1,
    );
    boxes.set(setup1.device, certWithPub2);
    const vDriftId = "v_01JA0000000000000000000081";
    const vDriftCtx = keyContext("ws", vDriftId, 1);
    const vDriftKey = new Uint8Array(32).fill(95);
    const vDrift = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vDriftId,
        seq: 1,
        owner: "s1",
        name: "DriftedMultiKey",
        members: ["s1"],
        epoch: 1,
        keys: v1.keys.map((k, idx) => ({ cert: k.cert, wrapped: sealWith(k.cert.box, vDriftKey, vDriftCtx, new Uint8Array(32).fill(31 + idx)) })),
        recovery: sealWith(pub2, vDriftKey, vDriftCtx, new Uint8Array(32).fill(39)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 11,
      },
      TAG.vault,
      signer1,
    );
    vaults.delete(v1.id);
    vaults.set(vDriftId, vDrift);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(
      (vaultsView(dev1.core.inner, "ws") as { recoveryLost?: boolean }).recoveryLost,
      true,
      "multi-key workspace old-client rekey with recoveryEpoch !== epoch MUST immediately flag recoveryLost",
    );

    // Unseal vDriftKey and trigger rekey -> MUST fail closed (omit recovery, never wrap under stale P1)!
    await dev1.ask("vault.putItem", {
      vault: vDriftId,
      plain: { kind: "token", name: "Drift", fields: { value: "x" }, domains: [], notes: "" },
    });
    const vDriftFailId = "v_01JA0000000000000000000083";
    const vDriftFailCtx = keyContext("ws", vDriftFailId, 1);
    const vDriftFailKey = new Uint8Array(32).fill(98);
    const vDriftFail = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vDriftFailId,
        seq: 1,
        owner: "s1",
        name: "DriftFailClosed",
        members: ["s1"],
        epoch: 1,
        keys: v1.keys.map((k, idx) => ({ cert: k.cert, wrapped: sealWith(k.cert.box, vDriftFailKey, vDriftFailCtx, new Uint8Array(32).fill(61 + idx)) })),
        recovery: sealWith(pub2, vDriftFailKey, vDriftFailCtx, new Uint8Array(32).fill(65)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 12,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vDriftFailId, vDriftFail);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.ask("vault.putItem", {
      vault: vDriftFailId,
      plain: { kind: "token", name: "DF", fields: { value: "z" }, domains: [], notes: "" },
    });
    const { sig: _sDf, ...vDfRest } = vDriftFail;
    vaults.set(
      vDriftFailId,
      signVaultRecord(
        {
          ...vDfRest,
          seq: 2,
          keys: [
            ...vDriftFail.keys,
            { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, vDriftFailKey, vDriftFailCtx, new Uint8Array(32).fill(66)) },
          ],
          at: v1.at + 13,
        },
        TAG.vault,
        signer1,
      ),
    );
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    const vDfEpoch2 = vaults.get(vDriftFailId)!;
    assert.equal(vDfEpoch2.epoch, 2);
    assert.equal(vDfEpoch2.recovery, undefined, "drifted multi-key vault rekey MUST fail closed and NEVER wrap stale P1");
    vaults.delete(vDriftFailId);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));

    // Codex R16 P1 #3: Seed stale pending `{ vaultId: vDriftId, recoveryPub: pub1 }` BEFORE `recover(words2)`!
    const recStateKey1 = `vault-pending-rec-cert-${hex(new TextEncoder().encode("s1"))}-${hex(new TextEncoder().encode("ws"))}`;
    dev1.host.storage.set(
      recStateKey1,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [vDriftId]: pub1 }, pending: [{ vaultId: vDriftId, recoveryPub: pub1 }] })),
    );
    await dev1.ask("vault.recover", { words: words2 });
    const healed = vaults.get(vDriftId)!;
    assert.equal(healed.recoveryPub, pub2, "recover(words2) MUST heal recoveryPub to proven pub2");
    assert.equal(healed.recoveryEpoch, 1, "recover(words2) MUST heal recoveryEpoch to current epoch=1");
    assert.equal((vaultsView(dev1.core.inner, "ws") as { recoveryLost?: boolean }).recoveryLost, undefined, "recoveryLost cleared after recover(words2) heals attestation");
    const stateAfterHeal = JSON.parse(new TextDecoder().decode(dev1.host.storage.get(recStateKey1)!)) as {
      byVault: Record<string, string>;
      pending: { vaultId: string; recoveryPub: string }[];
    };
    assert.equal(stateAfterHeal.byVault[vDriftId], pub2);
    assert.equal(
      stateAfterHeal.pending.some((p) => p.vaultId === vDriftId && p.recoveryPub === pub1),
      false,
      "recover(words2) MUST clear stale pending pub1 for healed vault",
    );

    // Belt-and-suspenders R16 P1 #3: even if stale pending `{ vaultId: vDriftId, recoveryPub: pub1 }` were still
    // present AND a lagging station served the older signed historical version (`seq: 0, recoveryPub: pub1,
    // recoveryEpoch: 0`), `readStation` MUST keep authoritative `healed` (seq 2, pub2) and NEVER flush stale pub1!
    dev1.host.storage.set(
      recStateKey1,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [vDriftId]: pub2 }, pending: [{ vaultId: vDriftId, recoveryPub: pub1 }] })),
    );
    const historicalP1 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vDriftId,
        seq: 0,
        owner: "s1",
        name: "DriftedMultiKey",
        members: ["s1"],
        epoch: 0,
        keys: v1.keys,
        recovery: sealWith(pub1, vDriftKey, keyContext("ws", vDriftId, 0), new Uint8Array(32).fill(37)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 1,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vDriftId, historicalP1);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    assert.equal(
      boxes.get(setup1.device)?.recovery,
      pub2,
      "lagging station serving historical P1 version MUST NEVER flush stale P1 over authoritative P2",
    );
    // Restore healed P2 on station before (1d).
    vaults.set(vDriftId, healed);

    // (1d) Legacy unattested vault in a MULTI-KEY workspace (localByVault / otherVault has conflicting pub1 vs pub2)
    //      MUST fail closed on rekey rather than guessing!
    const vLegId = "v_01JA0000000000000000000082";
    const vLegCtx = keyContext("ws", vLegId, 0);
    const vLegKey = new Uint8Array(32).fill(96);
    const vLegacy = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vLegId,
        seq: 0,
        owner: "s1",
        name: "LegacyUnattested",
        members: ["s1"],
        epoch: 0,
        keys: [
          { cert: certWithPub2, wrapped: sealWith(certWithPub2.box, vLegKey, vLegCtx, new Uint8Array(32).fill(41)) },
        ],
        recovery: sealWith(pub1, vLegKey, vLegCtx, new Uint8Array(32).fill(43)),
        at: v1.at + 14,
      },
      TAG.vault,
      signer1,
    );
    // Put a competing pub1 cert alongside pub2 (via localByVault for v1.id -> pub1) so workspace is multi-key!
    dev1.host.storage.set(
      recStateKey1,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [v1.id]: pub1, [vDriftId]: pub2 }, pending: [] })),
    );
    vaults.set(vLegId, vLegacy);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.ask("vault.putItem", {
      vault: vLegId,
      plain: { kind: "token", name: "Leg", fields: { value: "y" }, domains: [], notes: "" },
    });
    const { sig: _sLeg, ...vLegRest } = vLegacy;
    vaults.set(
      vLegId,
      signVaultRecord(
        {
          ...vLegRest,
          seq: 1,
          keys: [
            ...vLegacy.keys,
            { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, vLegKey, vLegCtx, new Uint8Array(32).fill(42)) },
          ],
          at: v1.at + 15,
        },
        TAG.vault,
        signer1,
      ),
    );
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    const vLegEpoch1 = vaults.get(vLegId)!;
    assert.equal(vLegEpoch1.epoch, 1);
    assert.equal(vLegEpoch1.recovery, undefined, "legacy unattested vault in multi-key workspace MUST fail closed rather than guessing");

    // (1e) Codex R17 P1 #1 (converged cert set after P2 device revoked/updated): ONLY ONE personal vault exists AND
    //      `boxes` has converged back to ONLY `pub1` (no P2 cert visible on `/vault/boxes`), yet `v.keys` on this
    //      epoch=1 old-client-rekeyed vault still carries a revoked/updated cert with `pub2`:
    //      vaultsView MUST STILL flag `recoveryLost: true`, and next `#rekey` MUST STILL fail closed!
    vaults.clear();
    boxes.set(setup1.device, alignedCertPub1);
    dev1.host.storage.delete(recStateKey1);
    const vConvId = "v_01JA0000000000000000000084";
    const vConvCtx = keyContext("ws", vConvId, 1);
    const vConvKey = new Uint8Array(32).fill(99);
    const revokedCertWithPub2 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: phantomId, box: boxPublic(new Uint8Array(32).fill(93)), recovery: pub2, at: v1.at + 2 },
      TAG.box,
      phantomSigner,
    );
    const vConv = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vConvId,
        seq: 1,
        owner: "s1",
        name: "ConvergedAfterP2Revoked",
        members: ["s1"],
        epoch: 1,
        keys: [
          { cert: alignedCertPub1, wrapped: sealWith(alignedCertPub1.box, vConvKey, vConvCtx, new Uint8Array(32).fill(71)) },
          { cert: revokedCertWithPub2, wrapped: sealWith(revokedCertWithPub2.box, vConvKey, vConvCtx, new Uint8Array(32).fill(72)) },
        ],
        recovery: sealWith(pub2, vConvKey, vConvCtx, new Uint8Array(32).fill(73)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 16,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vConvId, vConv);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(
      (vaultsView(dev1.core.inner, "ws") as { recoveryLost?: boolean }).recoveryLost,
      true,
      "converged boxes with only P1 MUST STILL flag recoveryLost when signed v.keys carries P2 from old-client rekey",
    );
    // Unlock vConvKey via `recover(words2)`? No, unlock via `vConv` without phantom? Actually `rekeyGone` only needs
    // `vConvKey` in `keptKey` — prove via `vault.recover(words2)` would heal, so instead seed `vConvSingle` first
    // with `certWithPub2` (still trusted device) -> unseal -> then add phantom and rekey!
    const vConv2Id = "v_01JA0000000000000000000085";
    const vConv2Ctx = keyContext("ws", vConv2Id, 1);
    const vConv2Key = new Uint8Array(32).fill(100);
    const vConv2 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vConv2Id,
        seq: 1,
        owner: "s1",
        name: "ConvergedUpdatedCert",
        members: ["s1"],
        epoch: 1,
        keys: [{ cert: certWithPub2, wrapped: sealWith(certWithPub2.box, vConv2Key, vConv2Ctx, new Uint8Array(32).fill(74)) }],
        recovery: sealWith(pub2, vConv2Key, vConv2Ctx, new Uint8Array(32).fill(75)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 17,
      },
      TAG.vault,
      signer1,
    );
    vaults.clear();
    vaults.set(vConv2Id, vConv2);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(
      (vaultsView(dev1.core.inner, "ws") as { recoveryLost?: boolean }).recoveryLost,
      true,
      "boxes converged to P1 while v.keys still carries updated cert P2 MUST flag recoveryLost",
    );
    await dev1.ask("vault.putItem", {
      vault: vConv2Id,
      plain: { kind: "token", name: "Conv", fields: { value: "c" }, domains: [], notes: "" },
    });
    const { sig: _sC2, ...vC2Rest } = vConv2;
    vaults.set(
      vConv2Id,
      signVaultRecord(
        {
          ...vC2Rest,
          seq: 2,
          keys: [
            ...vConv2.keys,
            { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, vConv2Key, vConv2Ctx, new Uint8Array(32).fill(76)) },
          ],
          at: v1.at + 18,
        },
        TAG.vault,
        signer1,
      ),
    );
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    const vConv2Epoch2 = vaults.get(vConv2Id)!;
    assert.equal(vConv2Epoch2.epoch, 2);
    assert.equal(
      vConv2Epoch2.recovery,
      undefined,
      "converged P1-only boxes MUST NOT overwrite P2 recovery when v.keys exposes P2",
    );

    // (1f) Codex R17 P1 #2: Direct PUT /vault/vaults during `#rekey` returning 200 with OLD valid epoch=0 version
    //      MUST NOT be accepted as committed and MUST NOT poison epoch=0's cached DEK!
    vaults.clear();
    items.clear();
    boxes.set(setup1.device, alignedCertPub1);
    const vStaleId = "v_01JA0000000000000000000086";
    const vStaleCtx = keyContext("ws", vStaleId, 0);
    const vStaleKey = new Uint8Array(32).fill(101);
    const vStaleEpoch0 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vStaleId,
        seq: 0,
        owner: "s1",
        name: "StaleReceiptCheck",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: alignedCertPub1, wrapped: sealWith(alignedCertPub1.box, vStaleKey, vStaleCtx, new Uint8Array(32).fill(77)) }],
        recovery: sealWith(pub1, vStaleKey, vStaleCtx, new Uint8Array(32).fill(78)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 19,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vStaleId, vStaleEpoch0);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    const putItemStale = (await dev1.ask("vault.putItem", {
      vault: vStaleId,
      plain: { kind: "token", name: "KeepMe", fields: { value: "secret-epoch0" }, domains: [], notes: "" },
    })) as { id: string };
    const { sig: _sStale, ...vStaleRest } = vStaleEpoch0;
    const vStaleNeedsRekey = signVaultRecord(
      {
        ...vStaleRest,
        seq: 1,
        keys: [
          ...vStaleEpoch0.keys,
          { cert: phantomBoxCert, wrapped: sealWith(phantomBoxCert.box, vStaleKey, vStaleCtx, new Uint8Array(32).fill(79)) },
        ],
        at: v1.at + 20,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vStaleId, vStaleNeedsRekey);
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    // Intercept direct PUT /vault/vaults and return 200 with OLD valid `vStaleNeedsRekey` (epoch 0, seq 1)!
    stationLater(dev1.host, (req: HttpRequest) => {
      const u = new URL(req.url);
      if (req.method === "PUT" && u.pathname.endsWith("/vault/vaults") && u.searchParams.get("copy") !== "1") {
        return Promise.resolve(jsonResponse(200, { vault: vStaleNeedsRekey }));
      }
      return undefined;
    });
    await dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).rekeyGone());
    for (let i = 0; i < 10; i++) await dev1.host.time.pass(50);
    // Restore station normal behavior and restore trusted vStaleEpoch0 -> the item encrypted under epoch 0 MUST
    // still open cleanly (proving epoch 0's cached DEK was NOT overwritten by epoch 1's new random DEK)!
    stationLater(dev1.host, () => undefined);
    const { sig: _sStale2, ...vStaleRest2 } = vStaleEpoch0;
    vaults.set(vStaleId, signVaultRecord({ ...vStaleRest2, seq: 2, at: v1.at + 21 }, TAG.vault, signer1));
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    const openedStale = (await dev1.ask("vault.open", { item: putItemStale.id })) as { plain: { fields: { value: string } } };
    assert.equal(openedStale.plain.fields.value, "secret-epoch0", "mismatched old-version 200 direct write receipt MUST NOT poison epoch 0 DEK cache");

    // (1g) Codex R17 P1 #3: An ALREADY-STARTED `flushPendingRecovery` paused mid-flight on `storageGet("vault-box-pub")`
    //      while `recover(words2)` heals the vault to P2 and clears pending P1 MUST abort before signing/sending P1!
    vaults.clear();
    boxes.set(setup1.device, certWithPub2);
    const vRaceId = "v_01JA0000000000000000000087";
    const vRaceCtx = keyContext("ws", vRaceId, 0);
    const vRaceKey = new Uint8Array(32).fill(102);
    const vRaceP1 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vRaceId,
        seq: 0,
        owner: "s1",
        name: "FlushRace",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: alignedCertPub1, wrapped: sealWith(alignedCertPub1.box, vRaceKey, vRaceCtx, new Uint8Array(32).fill(80)) }],
        recovery: sealWith(pub2, vRaceKey, vRaceCtx, new Uint8Array(32).fill(81)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 22,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vRaceId, vRaceP1);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    dev1.host.storage.set(
      recStateKey1,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [vRaceId]: pub1 }, pending: [{ vaultId: vRaceId, recoveryPub: pub1 }] })),
    );
    let boxPubGetStarted!: () => void;
    const boxPubGetStartedP = new Promise<void>((r) => { boxPubGetStarted = r; });
    let resumeBoxPubGet!: () => void;
    const pauseBoxPubGetP = new Promise<void>((r) => { resumeBoxPubGet = r; });
    let interceptBoxPub = true;
    const origGet = dev1.host.storageGet.bind(dev1.host);
    dev1.host.storageGet = (k: string) => {
      if (interceptBoxPub && k === "vault-box-pub") {
        interceptBoxPub = false;
        return Effect.promise(async () => {
          boxPubGetStarted();
          await pauseBoxPubGetP;
          return dev1.host.storage.get(k) ?? null;
        });
      }
      return origGet(k);
    };
    const flushRaceP = dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).flushPendingRecovery("s1", vRaceId));
    await boxPubGetStartedP;
    // While `flushPendingRecovery` has PASSED its initial check and is suspended reading BOX_PUB,
    // `recover(words2)` heals `vRaceId` to P2 and clears pending P1!
    await dev1.ask("vault.recover", { words: words2 });
    assert.equal(vaults.get(vRaceId)!.recoveryPub, pub2);
    // Resume the paused flush -> MUST abort before signing/sending P1!
    resumeBoxPubGet();
    await flushRaceP;
    dev1.host.storageGet = origGet;
    assert.equal(
      boxes.get(setup1.device)?.recovery,
      pub2,
      "in-flight flushPendingRecovery paused before signing MUST NOT publish stale P1 after recover(words2) healed vault to P2",
    );

    // (1h) Codex R18 P1 #2 + R19 P1: Even when `flushPendingRecovery` has ALREADY signed `alignedCert(P1)`, sent
    //      `PUT /vault/boxes(P1)` to a real station that PERSISTS P1 on disk AND broadcasts it back (via `GET
    //      /vault/boxes` / `vault-box`), `recover(words2)` MUST NOT leave stale P1 in `h.boxes` AND MUST supersede
    //      the already-persisted P1 on the station at `at > P1.at` with P2 so neither `GET /vault/boxes` nor
    //      ordinary `readStation` backfill can EVER re-introduce stale P1!
    vaults.clear();
    boxes.clear();
    const vRace2Id = "v_01JA0000000000000000000088";
    const vRace2Ctx = keyContext("ws", vRace2Id, 0);
    const vRace2Key = new Uint8Array(32).fill(103);
    const baseCertNoRec = signVaultRecord(
      { v: 1 as const, ws: "ws", device: setup1.device, box: alignedCertPub1.box, at: v1.at + 20 },
      TAG.box,
      signer1,
    );
    boxes.set(setup1.device, baseCertNoRec);
    const vRace2P1 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: vRace2Id,
        seq: 0,
        owner: "s1",
        name: "FlushInFlightGuard",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: baseCertNoRec, wrapped: sealWith(baseCertNoRec.box, vRace2Key, vRace2Ctx, new Uint8Array(32).fill(82)) }],
        recovery: sealWith(pub2, vRace2Key, vRace2Ctx, new Uint8Array(32).fill(83)),
        recoveryPub: pub1,
        recoveryEpoch: 0,
        at: v1.at + 23,
      },
      TAG.vault,
      signer1,
    );
    vaults.set(vRace2Id, vRace2P1);
    dev1.core.inner.data.forgetRecord("vault", "ws");
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    dev1.host.storage.set(
      recStateKey1,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [vRace2Id]: pub1 }, pending: [{ vaultId: vRace2Id, recoveryPub: pub1 }] })),
    );
    let boxPutEntered!: () => void;
    const boxPutEnteredP = new Promise<void>((r) => { boxPutEntered = r; });
    let releaseBoxPut!: () => void;
    const holdBoxPutP = new Promise<void>((r) => { releaseBoxPut = r; });
    let heldP1Put: BoxCert | null = null;
    stationLater(dev1.host, (req: HttpRequest) => {
      if (heldP1Put === null && req.method === "PUT" && req.url.endsWith("/vault/boxes")) {
        const c = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as BoxCert;
        if (c.recovery === pub1) {
          heldP1Put = c;
          // Real station persists P1 BEFORE returning the HTTP response!
          boxes.set(c.device, c);
          boxPutEntered();
          return holdBoxPutP.then(() => jsonResponse(200, { box: c }));
        }
      }
      return undefined;
    });
    const flushInFlightP = dev1.core.inner.runner.run(new Vaults(dev1.core.inner, "ws", null).flushPendingRecovery("s1", vRace2Id));
    await boxPutEnteredP;
    assert.ok(heldP1Put !== null, "flush entered #publishConfirmedRecovery PUT /vault/boxes and station persisted P1");
    // While PUT /vault/boxes(P1) is in flight, `h.boxes` MUST NOT yet contain stale P1!
    const heldDuringFlight = (dev1.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[setup1.device];
    assert.equal(heldDuringFlight?.recovery, undefined, "#publishConfirmedRecovery MUST NOT pre-write P1 into h.boxes before confirmation");
    // Even if `GET /vault/boxes` pulls the persisted P1 back from the station before `recover(words2)` finishes:
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(boxes.get(setup1.device)?.recovery, pub1, "station persisted P1 prior to HTTP receipt");
    // Now `recover(words2)` heals vRace2Id to P2, replaces pending P1 -> P2, and schedules superseding flush(P2)!
    await dev1.ask("vault.recover", { words: words2 });
    assert.equal(vaults.get(vRace2Id)!.recoveryPub, pub2);
    // Release the stale PUT /vault/boxes(P1) response -> guard drops it, then queued flush(P2) supersedes P1 at `at > P1.at`!
    releaseBoxPut();
    await flushInFlightP;
    stationLater(dev1.host, () => undefined);
    for (let i = 0; i < 15; i++) await dev1.host.time.pass(50);
    assert.equal(boxes.get(setup1.device)?.recovery, pub2, "recover(words2) superseding flush MUST overwrite persisted P1 with P2 on station");
    assert.ok(boxes.get(setup1.device)!.at > (heldP1Put as BoxCert).at, "superseded P2 cert has strictly newer timestamp than persisted P1");
    // Subsequent ordinary `readStation` backfill to a fresh station lacking any box cert MUST backfill P2, NEVER P1!
    boxes.clear();
    await dev1.core.inner.runner.run(readStation(dev1.core.inner, "ws/st", { force: true }));
    assert.equal(
      boxes.get(setup1.device)?.recovery,
      pub2,
      "ordinary readStation backfill after superseding flush MUST publish P2, never stale P1",
    );
  } finally {
    dev1.core.close();
  }

  // --- 2. Codex R15 P1 #2: Late beginBatch receipt arriving AFTER concurrent read-pin + forget() MUST NOT re-pin! ---
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const mesh2 = makeMesh(272);
  const dev2 = await makeDev("MacBook LateBeginBatch", mesh2);
  try {
    shouldHoldPersonPost = true;
    const beginPromise = dev2.core.inner.runner.run(
      dev2.core.inner.adb.personal().beginBatch("s1", { ws: "ws", devices: [], certs: {}, reason: "on" }),
    );
    // Wait until POST /lock/person reached station (storing the chain) and paused its response.
    for (let i = 0; i < 40 && holdPersonPost === null; i++) await dev2.host.time.pass(20);
    assert.ok(holdPersonPost !== null, "beginBatch paused awaiting station receipt");
    assert.equal(personChains.size, 1, "station already stored chain");

    // Concurrent station read sees and pins the chain; then user calls forget() which wipes pin and retires WAL!
    await dev2.core.inner.runner.run(dev2.core.inner.adb.personal().refresh("s1"));
    assert.ok(dev2.core.inner.adb.personal().pinnedOf("s1").length > 0, "concurrent station read pinned chain");
    await dev2.core.inner.runner.run(dev2.core.inner.adb.personal().forget("s1", "forget-before-late-receipt"));
    assert.equal(dev2.core.inner.adb.personal().pinnedOf("s1").length, 0);
    assert.equal(dev2.core.inner.adb.personal().tofuWal("s1"), null);

    // Now release the late bringBatch HTTP receipt: beginBatch MUST reject and MUST NEVER re-pin the forgotten root!
    const release = holdPersonPost as () => void;
    holdPersonPost = null;
    release();
    await assert.rejects(beginPromise, (e: { code?: string }) => e?.code === "tofu_already_pinned");
    assert.equal(dev2.core.inner.adb.personal().pinnedOf("s1").length, 0, "late beginBatch receipt MUST NEVER re-pin after forget()");
    assert.equal(dev2.core.inner.adb.personal().tofuWal("s1"), null);
  } finally {
    shouldHoldPersonPost = false;
    holdPersonPost = null;
    dev2.core.close();
  }

  // --- 3. Codex R15 P1 #3: Unified vault confirmation gate: spread ignores 200 without vault AND 200 returning
  //        competing vault with different recoveryPub; lost write receipt discovered via readStationChecked
  //        automatically flushes alignedCert! ---
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const mesh3 = makeMesh(273);
  const dev3Init = await makeDev("MacBook UnifiedConfirmInit", mesh3);
  await dev3Init.core.inner.runner.run(dev3Init.core.inner.adb.personal().open("s1", "open"));
  const seed3Storage = new Map(dev3Init.host.storage.entries());
  const seed3Secure = new Map(dev3Init.host.secure.entries());
  dev3Init.core.close();

  const dev3 = await makeDev("MacBook UnifiedConfirm", mesh3, (x) => {
    x.cloud.also = { stations: [] };
    for (const [k, v] of seed3Storage.entries()) x.host.storage.set(k, v.slice());
    for (const [k, v] of seed3Secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
  });
  let dev3Online: Awaited<ReturnType<typeof started>> | null = null;
  try {
    await dev3.core.inner.runner.run(Effect.ignore(dev3.core.inner.adb.personal().refresh("s1")));
    const setup3 = (await dev3.ask("vault.setup", {})) as { words: string; made: string; device: string };
    const pub3 = recoveryPair(fromWords(setup3.words)).pub;
    const savedLocalVault = (dev3.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[setup3.made]!;
    assert.equal(savedLocalVault.recoveryPub, pub3);
    assert.equal(savedLocalVault.recoveryEpoch, 0);

    // Boot online with 1 station, copying offline storage + vault record.
    dev3Online = await started(base(), 0, undefined, (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      stationReplies(x.host, handler());
      for (const [k, v] of dev3.host.storage.entries()) x.host.storage.set(k, v.slice());
      for (const [k, v] of dev3.host.secure.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
    });
    dev3Online.core.inner.mesh = () => Effect.succeed(mesh3 as never);
    dev3Online.core.inner.meshNow = () => mesh3 as never;
    dev3Online.core.inner.data.put("vault", "ws", dev3.core.inner.data.record("vault", "ws")!);
    await dev3Online.core.inner.runner.run(dev3Online.core.inner.adb.personal().refresh("s1"));

    // (a) Station returns 200 `{ ok: true }` (missing `vault`) on PUT /vault/vaults?copy=1 -> MUST NOT flush alignedCert!
    spreadResponseMode = "missing_vault";
    await dev3Online.core.inner.runner.run(spreadVault(dev3Online.core.inner, "ws/st"));
    assert.equal(boxes.get(setup3.device)?.recovery, undefined, "200 without vault MUST NOT flush recovery BoxCert");

    // (b) Station returns 200 `{ vault: competingWithOtherPub }` -> MUST NOT flush pub3!
    const signer3 = (await dev3Online.core.inner.runner.run(Signer.load(dev3Online.host)))!;
    const otherPub = recoveryPair(new Uint8Array(32).fill(99)).pub;
    const { sig: _s3, ...rest3 } = savedLocalVault;
    competingVaultReply = signVaultRecord(
      { ...rest3, recoveryPub: otherPub, recoveryEpoch: 0, at: savedLocalVault.at + 1 },
      TAG.vault,
      signer3,
    );
    spreadResponseMode = "competing_vault";
    await dev3Online.core.inner.runner.run(spreadVault(dev3Online.core.inner, "ws/st"));
    assert.equal(boxes.get(setup3.device)?.recovery, undefined, "200 returning vault with different recoveryPub MUST NOT flush pub3");

    // (c) Lost write receipt: station actually stores `savedLocalVault` (with pub3, recoveryEpoch=0); client learns it
    //     only via GET /vault/vaults (`readStationChecked`, where spreadAll skips it as already held) -> MUST flush pub3!
    spreadResponseMode = "normal";
    competingVaultReply = null;
    vaults.set(setup3.made, savedLocalVault);
    dev3Online.core.inner.data.forgetRecord("vault", "ws");
    await dev3Online.core.inner.runner.run(readStation(dev3Online.core.inner, "ws/st", { force: true }));
    for (let i = 0; i < 15; i++) await dev3Online.host.time.pass(50);
    assert.equal(boxes.get(setup3.device)?.recovery, pub3, "readStationChecked MUST flush pending alignedCert when confirming vault from lost write receipt");
  } finally {
    spreadResponseMode = "normal";
    competingVaultReply = null;
    dev3.core.close();
    dev3Online?.core.close();
  }

  // --- 3b. Codex R16 P1 #2: Direct `PUT /vault/vaults` (non-copy) returning 200 `{ ok: true }` WITHOUT `{ vault }`
  //         MUST NOT fabricate `h.on` or publish `alignedCert` on EITHER ordinary setup OR TOFU setup! ---
  boxes.clear();
  vaults.clear();
  items.clear();
  personChains.clear();
  const mesh3b = makeMesh(275);
  const dev3b = await makeDev("MacBook DirectPutMissingVault", mesh3b);
  const mesh3c = makeMesh(276);
  const dev3c = await makeDev("MacBook TofuDirectPutMissing", mesh3c);
  try {
    // Ordinary setup with direct PUT /vault/vaults (and background spread ?copy=1) returning 200 `{ ok: true }` (no `vault`):
    await dev3b.core.inner.runner.run(dev3b.core.inner.adb.personal().open("s1", "open"));
    directPutMissingVault = true;
    spreadResponseMode = "missing_vault";
    const setup3b = (await dev3b.ask("vault.setup", {})) as { words: string; made: string; device: string };
    assert.ok(setup3b.made);
    assert.equal(boxes.get(setup3b.device)?.recovery, undefined, "ordinary setup direct PUT 200 without vault MUST NOT publish alignedCert");
    assert.equal(
      dev3b.core.inner.adb.personal().tofuRecoveryKeep("s1", "ws")?.status,
      "unverified",
      "ordinary setup direct PUT 200 without vault MUST keep recovery unverified for reconciliation",
    );

    // TOFU setup (active TOFU WAL -> `allowLocalFallback: false`) with direct PUT /vault/vaults returning 200 `{ ok: true }` (no `vault`):
    boxes.clear();
    vaults.clear();
    personChains.clear();
    await dev3c.core.inner.runner.run(
      dev3c.core.inner.adb.personal().beginBatch("s1", { ws: "ws", devices: [], certs: {}, reason: "on" }),
    );
    await assert.rejects(
      dev3c.ask("vault.setup", {}),
      (e: { code?: string }) => e?.code === "vault_station_offline",
      "TOFU setup direct PUT 200 without vault MUST fail vault_station_offline and retain WAL for reconciliation",
    );
    assert.equal(boxes.get(mesh3c.deviceId())?.recovery, undefined, "TOFU setup direct PUT 200 without vault MUST NOT publish alignedCert");
    assert.ok(dev3c.core.inner.adb.personal().tofuWal("s1") !== null, "TOFU WAL retained for safe retry/reconciliation");
  } finally {
    directPutMissingVault = false;
    spreadResponseMode = "normal";
    dev3b.core.close();
    dev3c.core.close();
  }

  // --- 4. Codex R15 P1 #4: Station B previously marked silent in `silentOf` recovers (answers in 60ms) with an
  //        existing personal vault while fast Station A is empty -> ordinary vault.setup MUST STILL wait for B
  //        and NOT create a duplicate second personal vault! ---
  const vaultsA4 = new Map<string, Vault>();
  const vaultsB4 = new Map<string, Vault>();
  const boxesA4 = new Map<string, BoxCert>();
  const boxesB4 = new Map<string, BoxCert>();
  const chains4 = new Map<string, Entry[]>();
  let bSilentHang = true;
  const mesh4 = makeMesh(274);
  const dev4 = await started(
    base(),
    0,
    (host) => {
      const innerWire = new HostWire(host);
      return {
        request: (st, head, body, wrote, guard) =>
          innerWire.request(st, { ...head, headers: [...head.headers, ["x-test-station", st.station]] }, body, wrote, guard),
      };
    },
    (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      x.cloud.also = {
        stations: [
          { id: "stA", name: "fastA", online: true, last_seen: 1_700_000_000 },
          { id: "stB", name: "recoveredB", online: true, last_seen: 1_700_000_000 },
        ],
      };
      const handle4 = (req: HttpRequest): unknown => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        const k = `${req.method} ${api}`;
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const vMap = stId === "stB" ? vaultsB4 : vaultsA4;
        const bMap = stId === "stB" ? boxesB4 : boxesA4;
        switch (k) {
          case "GET /lock":
            return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
          case "GET /lock/person":
            return { chains: [...chains4.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["device-keys"], builds: {} };
          case "POST /lock/person": {
            const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
            const root = incoming[0]!.kind === "genesis" ? entryHash(incoming[0]!) : [...chains4.keys()][0]!;
            const cur = [...(chains4.get(root) ?? [])];
            for (const e of incoming) if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
            chains4.set(root, cur);
            return { genesis: root, length: cur.length, chain: cur };
          }
          case "GET /lock/devices":
            return { devices: [] };
          case "GET /vault/boxes":
            return { boxes: [...bMap.values()], memberChains: {}, memberRoles: { s1: "owner" } };
          case "PUT /vault/boxes":
            bMap.set(body.device, body as BoxCert);
            return { box: body };
          case "GET /vault/vaults":
          case "POST /vault/vaults/latest":
            return { vaults: [...vMap.values()] };
          case "PUT /vault/vaults":
            vMap.set(body.id, body as Vault);
            return { vault: body };
          case "GET /vault/items":
            return { items: [] };
          case "GET /vault/requests":
            return { requests: [] };
          case "GET /vault/uses":
          case "GET /vault/cross-uses":
            return { uses: [] };
          case "GET /vault/plain":
            return { items: [], locked: false };
          case "POST /v1/me/personal-lock":
            return { entries: body.entries ?? [] };
          default:
            return status(404, { code: "not_found" });
        }
      };
      stationReplies(x.host, handle4);
      stationLater(x.host, (req: HttpRequest) => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        const k = `${req.method} ${api}`;
        if (stId === "stB" && bSilentHang) {
          return new Promise(() => {});
        }
        if (stId === "stB" && (k === "PUT /vault/boxes" || k === "GET /vault/vaults" || k === "POST /vault/vaults/latest")) {
          return Effect.runPromise(x.host.time.clock.sleep(Duration.millis(60))).then(() => jsonResponse(200, handle4(req)));
        }
        return undefined;
      });
    },
  );
  dev4.core.inner.mesh = () => Effect.succeed(mesh4 as never);
  dev4.core.inner.meshNow = () => mesh4 as never;
  prefsDevice(dev4.core.inner.data, { app: "desktop", machine: "SilentRecoveryDev4" });
  try {
    // Step 1: While stB is hanging (`bSilentHang = true`), run `answersOf(..., ["ws/stA", "ws/stB"])` so `"ws/stB"`
    // is explicitly cached inside `silentOf`!
    const { answersOf: runAnswersOf } = await import("../src/views/lock.ts");
    const prime = dev4.core.inner.runner.run(
      runAnswersOf(
        dev4.core.inner,
        [Effect.succeed("okA"), Effect.never],
        () => 100,
        ["ws/stA", "ws/stB"],
      ),
    );
    await dev4.host.time.pass(200);
    await prime;

    await dev4.core.inner.runner.run(dev4.core.inner.adb.personal().open("s1", "open"));
    const signer4 = (await dev4.core.inner.runner.run(Signer.load(dev4.host)))!;
    const existingPub4 = recoveryPair(new Uint8Array(32).fill(56)).pub;
    const existingBoxCert4 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: mesh4.deviceId(), box: boxPublic(new Uint8Array(32).fill(8)), recovery: existingPub4, at: Math.floor(dev4.host.nowMs() / 1000) },
      TAG.box,
      signer4,
    );
    const existingVaultId4 = "v_01JA0000000000000000000078";
    const existingKey4 = new Uint8Array(32).fill(34);
    const existingVault4 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: existingVaultId4,
        seq: 0,
        owner: "s1",
        name: "Existing on Previously-Silent B",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: existingBoxCert4, wrapped: sealWith(existingBoxCert4.box, existingKey4, keyContext("ws", existingVaultId4, 0), new Uint8Array(32).fill(12)) }],
        recovery: sealWith(existingPub4, existingKey4, keyContext("ws", existingVaultId4, 0), new Uint8Array(32).fill(13)),
        recoveryPub: existingPub4,
        recoveryEpoch: 0,
        at: Math.floor(dev4.host.nowMs() / 1000),
      },
      TAG.vault,
      signer4,
    );
    vaultsB4.set(existingVaultId4, existingVault4);
    boxesB4.set(existingBoxCert4.device, existingBoxCert4);

    // Step 2: Station B recovers (answers in 60ms instead of hanging); fast empty A answers immediately.
    // Ordinary vault.setup MUST still wait for B despite `"ws/stB"` being in `silentOf`!
    bSilentHang = false;
    const id4 = ++seqId;
    const em4: ReturnType<typeof dev4.host.takeEmitted> = [];
    call(dev4.core, 1, id4, "vault.setup", { workspace: "ws" });
    for (let i = 0; i < 60; i++) {
      await dev4.host.time.pass(50);
      em4.push(...dev4.host.takeEmitted());
      if (answers(em4, id4)) break;
    }
    const setup4 = (answers(em4, id4) as { ok: { made: string | null } }).ok;
    assert.equal(setup4.made, null, "ordinary setup MUST NOT skip previously-silent station B once it recovers");
    assert.deepEqual(
      [...new Set([...vaultsA4.keys(), ...vaultsB4.keys()])],
      [existingVaultId4],
      "no duplicate second personal vault created across either station (only existingVaultId4 replicated)",
    );
  } finally {
    bSilentHang = false;
    dev4.core.close();
  }

  // --- 5. Codex R20 P1: Two-station out-of-order P1/P2 delivery in the SAME wall-clock second!
  //        P1's receipt on stA is dropped by guard (never entering `h.boxes`), P1 to stB is delayed in flight,
  //        `recover(words2)` signs P2 in the SAME second -> `nextBoxCertAt` guarantees `P2.at > P1.at`!
  //        Verify BOTH: (a) late P1 arriving at stB AFTER P2 is rejected by real station `at < existing.at` rule,
  //        AND (b) if stB missed P2 and received late P1 first, `readStation(stB)` refuses P1 in `h.boxes` AND
  //        backfills P2 (`P2.at > P1.at`) onto stB! ---
  const vaultsA5 = new Map<string, Vault>();
  const vaultsB5 = new Map<string, Vault>();
  const boxesA5 = new Map<string, BoxCert>();
  const boxesB5 = new Map<string, BoxCert>();
  const chains5 = new Map<string, Entry[]>();
  const mesh5 = makeMesh(277);
  let p1OnAEntered!: () => void;
  const p1OnAEnteredP = new Promise<void>((r) => { p1OnAEntered = r; });
  let releaseP1OnA!: () => void;
  const holdP1OnAP = new Promise<void>((r) => { releaseP1OnA = r; });
  let releaseP1OnB!: () => void;
  const holdP1OnBP = new Promise<void>((r) => { releaseP1OnB = r; });
  let p1CertCaptured: BoxCert | null = null;
  let dropP2OnB = false;
  const ent5A = new Uint8Array(32).fill(111);
  const pub5A = recoveryPair(ent5A).pub;
  const ent5B = new Uint8Array(32).fill(112);
  const words5B = toWords(ent5B);
  const pub5B = recoveryPair(ent5B).pub;

  const dev5 = await started(
    base(),
    0,
    (host) => {
      const innerWire = new HostWire(host);
      return {
        request: (st, head, body, wrote, guard) =>
          innerWire.request(st, { ...head, headers: [...head.headers, ["x-test-station", st.station]] }, body, wrote, guard),
      };
    },
    (x) => {
      x.cloud.role = "owner";
      x.host.appKeys = true;
      x.cloud.also = {
        stations: [
          { id: "stA", name: "stA", online: true, last_seen: 1_700_000_000 },
          { id: "stB", name: "stB", online: true, last_seen: 1_700_000_000 },
        ],
      };
      const putBoxReal = (bMap: Map<string, BoxCert>, incoming: BoxCert) => {
        const had = bMap.get(incoming.device);
        // Real station rule (`station/src/api/routes/vault.ts:403`): rejects strictly smaller `at`, allows equal/greater.
        if (had !== undefined && incoming.at < had.at) return { box: had };
        bMap.set(incoming.device, incoming);
        return { box: incoming };
      };
      const handle5 = (req: HttpRequest): unknown => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        const k = `${req.method} ${api}`;
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const vMap = stId === "stB" ? vaultsB5 : vaultsA5;
        const bMap = stId === "stB" ? boxesB5 : boxesA5;
        switch (k) {
          case "GET /lock":
            return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
          case "GET /lock/person":
            return { chains: [...chains5.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["device-keys"], builds: {} };
          case "POST /lock/person": {
            const incoming = (body.chain ?? body.entries ?? (body.entry ? [body.entry] : [])) as Entry[];
            const root = incoming[0]!.kind === "genesis" ? entryHash(incoming[0]!) : [...chains5.keys()][0]!;
            const cur = [...(chains5.get(root) ?? [])];
            for (const e of incoming) if (!cur.some((x) => entryHash(x) === entryHash(e))) cur.push(e);
            chains5.set(root, cur);
            return { genesis: root, length: cur.length, chain: cur };
          }
          case "GET /lock/devices":
            return { devices: [] };
          case "GET /vault/boxes":
            return { boxes: [...bMap.values()], memberChains: {}, memberRoles: { s1: "owner" } };
          case "PUT /vault/boxes":
            return putBoxReal(bMap, body as BoxCert);
          case "GET /vault/vaults":
          case "POST /vault/vaults/latest":
            return { vaults: [...vMap.values()] };
          case "PUT /vault/vaults":
            vMap.set(body.id, body as Vault);
            return { vault: body };
          case "GET /vault/items":
            return { items: [] };
          case "GET /vault/requests":
            return { requests: [] };
          case "GET /vault/uses":
          case "GET /vault/cross-uses":
            return { uses: [] };
          case "GET /vault/plain":
            return { items: [], locked: false };
          case "POST /v1/me/personal-lock":
            return { entries: body.entries ?? [] };
          default:
            return status(404, { code: "not_found" });
        }
      };
      stationReplies(x.host, handle5);
      stationLater(x.host, (req: HttpRequest) => {
        const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
        const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
        if (req.method === "PUT" && api === "/vault/boxes") {
          const c = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as BoxCert;
          if (c.recovery === pub5A) {
            p1CertCaptured = c;
            if (stId === "stA") {
              p1OnAEntered();
              return holdP1OnAP.then(() => jsonResponse(200, putBoxReal(boxesA5, c)));
            }
            if (stId === "stB") {
              return holdP1OnBP.then(() => jsonResponse(200, putBoxReal(boxesB5, c)));
            }
          }
          if (c.recovery === pub5B && stId === "stB" && dropP2OnB) {
            return Promise.resolve(jsonResponse(503, { code: "unavailable", error: "stB temporarily unreachable for P2" }));
          }
        }
        return undefined;
      });
    },
  );
  dev5.core.inner.mesh = () => Effect.succeed(mesh5 as never);
  dev5.core.inner.meshNow = () => mesh5 as never;
  prefsDevice(dev5.core.inner.data, { app: "desktop", machine: "TwoStationOutOfOrderDev5" });
  try {
    await dev5.core.inner.runner.run(dev5.core.inner.adb.personal().open("s1", "open"));
    const signer5 = (await dev5.core.inner.runner.run(Signer.load(dev5.host)))!;
    // Create a base box key + recovery-less cert on both stations.
    const id5Setup = ++seqId;
    const em5Setup: ReturnType<typeof dev5.host.takeEmitted> = [];
    call(dev5.core, 1, id5Setup, "vault.setup", { workspace: "ws" });
    for (let i = 0; i < 60; i++) {
      await dev5.host.time.pass(50);
      em5Setup.push(...dev5.host.takeEmitted());
      if (answers(em5Setup, id5Setup)) break;
    }
    const baseBoxPub5 = boxesA5.get(mesh5.deviceId())!.box;
    const baseAt5 = boxesA5.get(mesh5.deviceId())!.at + 1;
    const baseNoRec5 = signVaultRecord(
      { v: 1 as const, ws: "ws", device: mesh5.deviceId(), box: baseBoxPub5, at: baseAt5 },
      TAG.box,
      signer5,
    );
    boxesA5.set(mesh5.deviceId(), baseNoRec5);
    boxesB5.set(mesh5.deviceId(), baseNoRec5);
    vaultsA5.clear();
    vaultsB5.clear();
    const v5Id = "v_01JA0000000000000000000099";
    const v5Key = new Uint8Array(32).fill(113);
    const v5P1 = signVaultRecord(
      {
        v: 1 as const,
        ws: "ws",
        id: v5Id,
        seq: 0,
        owner: "s1",
        name: "TwoStationRace",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: baseNoRec5, wrapped: sealWith(baseNoRec5.box, v5Key, keyContext("ws", v5Id, 0), new Uint8Array(32).fill(85)) }],
        recovery: sealWith(pub5B, v5Key, keyContext("ws", v5Id, 0), new Uint8Array(32).fill(86)),
        recoveryPub: pub5A,
        recoveryEpoch: 0,
        at: baseAt5,
      },
      TAG.vault,
      signer5,
    );
    vaultsA5.set(v5Id, v5P1);
    vaultsB5.set(v5Id, v5P1);
    dev5.core.inner.data.forgetRecord("vault", "ws");
    await dev5.core.inner.runner.run(readStation(dev5.core.inner, "ws/stA", { force: true }));
    await dev5.core.inner.runner.run(readStation(dev5.core.inner, "ws/stB", { force: true }));
    const recKey5 = `vault-pending-rec-cert-${hex(new TextEncoder().encode("s1"))}-${hex(new TextEncoder().encode("ws"))}`;
    dev5.host.storage.set(
      recKey5,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [v5Id]: pub5A }, pending: [{ vaultId: v5Id, recoveryPub: pub5A }] })),
    );

    // Start P1 flush across BOTH stations: stA pauses before receipt (guard will drop it so P1 NEVER enters h.boxes);
    // stB delays P1 until AFTER P2 is confirmed on stA!
    dropP2OnB = true;
    const p1FlushP = dev5.core.inner.runner.run(new Vaults(dev5.core.inner, "ws", null).flushPendingRecovery("s1", v5Id));
    await p1OnAEnteredP;
    assert.ok(p1CertCaptured !== null);
    const p1At = (p1CertCaptured as BoxCert).at;
    // Snapshot the ACTUAL persisted host storage written by `nextBoxCertAt` right before P1 was sent (no manual seeding!).
    const boxAtKey5 = lastBoxAtAs("ws", mesh5.deviceId(), "s1");
    const p1StorageSnap = new Map(Array.from(dev5.host.storage.entries(), ([k, v]) => [k, v.slice()]));
    const p1SecureSnap = new Map(Array.from(dev5.host.secure.entries(), ([k, v]) => [k, { ...v, value: v.value.slice() }]));
    assert.equal(
      new TextDecoder().decode(p1StorageSnap.get(boxAtKey5) ?? new Uint8Array()),
      String(p1At),
      "nextBoxCertAt MUST durably persist the exact P1 watermark before sending P1",
    );

    // In the SAME wall-clock second, `recover(words5B)` heals v5Id to pub5B and schedules flush(pub5B)!
    const id5Rec = ++seqId;
    const em5Rec: ReturnType<typeof dev5.host.takeEmitted> = [];
    call(dev5.core, 1, id5Rec, "vault.recover", { workspace: "ws", words: words5B });
    for (let i = 0; i < 40; i++) {
      await dev5.host.time.pass(10);
      em5Rec.push(...dev5.host.takeEmitted());
      if (answers(em5Rec, id5Rec)) break;
    }
    assert.ok(answers(em5Rec, id5Rec), "vault.recover completed");
    // Release P1 on stA (guard drops receipt, so P1 NEVER enters h.boxes), letting queued P2 flush run on stA!
    releaseP1OnA();
    await p1FlushP;
    for (let i = 0; i < 15; i++) await dev5.host.time.pass(10);
    const p2OnA = boxesA5.get(mesh5.deviceId())!;
    assert.equal(p2OnA.recovery, pub5B, "stA accepted superseding P2");
    assert.ok(p2OnA.at > p1At, "nextBoxCertAt MUST give P2 a strictly greater timestamp than discarded in-flight P1 even in the same wall-clock second");

    // (a) Simulate stB ALREADY having P2 when late P1 arrives: real station rejects P1 (`p1At < p2OnA.at`)!
    boxesB5.set(mesh5.deviceId(), p2OnA);
    dropP2OnB = false;
    releaseP1OnB();
    for (let i = 0; i < 10; i++) await dev5.host.time.pass(20);
    assert.equal(boxesB5.get(mesh5.deviceId())?.recovery, pub5B, "stB with P2 MUST reject late out-of-order P1 because P1.at < P2.at");

    // (b) Simulate stB having missed P2 and stored ONLY late P1 (`at = p1At`): `readStation(stB)` MUST reject P1
    //     in `h.boxes` (`heldOver`) AND ordinary backfill (`p1At < mine.at`) MUST overwrite stB with P2!
    boxesB5.set(mesh5.deviceId(), p1CertCaptured as BoxCert);
    await dev5.core.inner.runner.run(readStation(dev5.core.inner, "ws/stB", { force: true }));
    assert.equal(boxesB5.get(mesh5.deviceId())?.recovery, pub5B, "readStation(stB) MUST backfill P2 over older late P1 because P1.at < P2.at");
    const heldAfter5 = (dev5.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[mesh5.deviceId()];
    assert.equal(heldAfter5?.recovery, pub5B, "local h.boxes MUST remain P2");

    // (c) Codex R21/R22 P1: Cold-restart durability + fail-closed host storage I/O!
    //     Use the ACTUAL `p1StorageSnap` captured right when P1 was sent (zero manual watermark seeding),
    //     with B holding late P1 (`p1At`), A holding healed vault P2 + old baseNoRec5, and `pending` holding P2.
    //     1. While `storageGet(boxAtKey5)` fails (EIO): MUST NOT send any `PUT /vault/boxes`, MUST NOT overwrite
    //        persisted `p1At` on disk, and MUST retain `pending` P2!
    //     2. While `storageSet(boxAtKey5)` fails (EIO): MUST NOT send any `PUT /vault/boxes`, MUST NOT bump disk
    //        watermark, and MUST retain `pending` P2!
    //     3. Once host storage recovers: rebooted Core MUST read real persisted `p1At`, allocate & persist
    //        `at > p1At`, flush P2 to A, and overwrite B to P2 when B reconnects!
    const healedV5 = vaultsA5.get(v5Id)!;
    assert.equal(healedV5.recoveryPub, pub5B);
    boxesA5.set(mesh5.deviceId(), baseNoRec5);
    boxesB5.set(mesh5.deviceId(), p1CertCaptured as BoxCert);
    const rebootStorage5 = new Map(Array.from(p1StorageSnap.entries(), ([k, v]) => [k, v.slice()]));
    rebootStorage5.set(
      recKey5,
      new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [v5Id]: pub5B }, pending: [{ vaultId: v5Id, recoveryPub: pub5B }] })),
    );
    const rebootSecure5 = new Map(Array.from(p1SecureSnap.entries(), ([k, v]) => [k, { ...v, value: v.value.slice() }]));

    dropP2OnB = true;
    let failBoxAtGet = true;
    let failBoxAtSet = false;
    let failRecGet = false;
    let failRecSet = false;
    let rebootPutBoxCount = 0;
    let dev5Reboot: Awaited<ReturnType<typeof started>> | null = null;
    try {
      dev5Reboot = await started(
        base(),
        0,
        (host) => {
          const innerWire = new HostWire(host);
          return {
            request: (st, head, body, wrote, guard) =>
              innerWire.request(st, { ...head, headers: [...head.headers, ["x-test-station", st.station]] }, body, wrote, guard),
          };
        },
        (x) => {
          x.cloud.role = "owner";
          x.host.appKeys = true;
          x.cloud.also = {
            stations: [
              { id: "stA", name: "stA", online: true, last_seen: 1_700_000_000 },
              { id: "stB", name: "stB", online: true, last_seen: 1_700_000_000 },
            ],
          };
          for (const [k, v] of rebootStorage5.entries()) x.host.storage.set(k, v.slice());
          for (const [k, v] of rebootSecure5.entries()) x.host.secure.set(k, { ...v, value: v.value.slice() });
          const origStorageGet = x.host.storageGet.bind(x.host);
          const origStorageSet = x.host.storageSet.bind(x.host);
          x.host.storageGet = (key: string) => {
            if (failBoxAtGet && key === boxAtKey5) return Effect.fail(new HostError("EIO: storageGet boxAt"));
            if (failRecGet && key === recKey5) return Effect.fail(new HostError("EIO: storageGet recKey"));
            return origStorageGet(key);
          };
          x.host.storageSet = (key: string, value: Uint8Array) => {
            if (failBoxAtSet && key === boxAtKey5) return Effect.fail(new HostError("EIO: storageSet boxAt"));
            if (failRecSet && key === recKey5) return Effect.fail(new HostError("EIO: storageSet recKey"));
            return origStorageSet(key, value);
          };
          const putBoxRealR = (bMap: Map<string, BoxCert>, incoming: BoxCert) => {
            rebootPutBoxCount += 1;
            const had = bMap.get(incoming.device);
            if (had !== undefined && incoming.at < had.at) return { box: had };
            bMap.set(incoming.device, incoming);
            return { box: incoming };
          };
          stationReplies(x.host, (req: HttpRequest) => {
            const stId = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "stA";
            const api = new URL(req.url).pathname.replace(/^\/admin\/api/, "");
            const k = `${req.method} ${api}`;
            const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
            const vMap = stId === "stB" ? vaultsB5 : vaultsA5;
            const bMap = stId === "stB" ? boxesB5 : boxesA5;
            if (stId === "stB" && dropP2OnB) return status(503, { code: "unavailable" });
            switch (k) {
              case "GET /lock":
                return { head: null, entries: [], requests: [], serves: ["told", "forks", "device-keys"] };
              case "GET /lock/person":
                return { chains: [...chains5.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["device-keys"], builds: {} };
              case "GET /lock/devices":
                return { devices: [] };
              case "GET /vault/boxes":
                return { boxes: [...bMap.values()], memberChains: {}, memberRoles: { s1: "owner" } };
              case "PUT /vault/boxes":
                return putBoxRealR(bMap, body as BoxCert);
              case "GET /vault/vaults":
              case "POST /vault/vaults/latest":
                return { vaults: [...vMap.values()] };
              case "PUT /vault/vaults": {
                const v = body as Vault;
                vMap.set(v.id, v);
                return { vault: v };
              }
              case "GET /vault/items":
                return { items: [] };
              case "GET /vault/requests":
                return { requests: [] };
              case "GET /vault/uses":
              case "GET /vault/cross-uses":
                return { uses: [] };
              case "GET /vault/plain":
                return { items: [], locked: false };
              case "POST /v1/me/personal-lock":
                return { entries: body.entries ?? [] };
              default:
                return status(404, { code: "not_found" });
            }
          });
        },
      );
      dev5Reboot.core.inner.mesh = () => Effect.succeed(mesh5 as never);
      dev5Reboot.core.inner.meshNow = () => mesh5 as never;
      await dev5Reboot.core.inner.runner.run(dev5Reboot.core.inner.adb.personal().refresh("s1"));
      // Phase 1: `storageGet` fails with EIO -> MUST NOT sign/send cert, MUST NOT overwrite persisted `p1At`, MUST keep `pending`!
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stA", { force: true }));
      await dev5Reboot.core.inner.runner.run(new Vaults(dev5Reboot.core.inner, "ws", null).flushPendingRecovery("s1", v5Id));
      for (let i = 0; i < 10; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(rebootPutBoxCount, 0, "storageGet EIO MUST abort before signing/sending any BoxCert");
      assert.equal(
        new TextDecoder().decode(dev5Reboot.host.storage.get(boxAtKey5) ?? new Uint8Array()),
        String(p1At),
        "storageGet EIO MUST NOT overwrite persisted watermark on disk",
      );
      const pendingAfterGetErr = JSON.parse(new TextDecoder().decode(dev5Reboot.host.storage.get(recKey5)!)) as {
        pending: { vaultId: string; recoveryPub: string }[];
      };
      assert.equal(pendingAfterGetErr.pending.length, 1, "pending recovery cert MUST remain retained after storageGet EIO");

      // Phase 2: `storageGet` healthy, `storageSet` fails with EIO -> MUST NOT sign/send cert, MUST keep `p1At` and `pending`!
      failBoxAtGet = false;
      failBoxAtSet = true;
      await dev5Reboot.core.inner.runner.run(new Vaults(dev5Reboot.core.inner, "ws", null).flushPendingRecovery("s1", v5Id));
      for (let i = 0; i < 10; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(rebootPutBoxCount, 0, "storageSet EIO MUST abort before signing/sending any BoxCert");
      assert.equal(
        new TextDecoder().decode(dev5Reboot.host.storage.get(boxAtKey5) ?? new Uint8Array()),
        String(p1At),
        "storageSet EIO MUST leave persisted watermark unchanged",
      );
      const pendingAfterSetErr = JSON.parse(new TextDecoder().decode(dev5Reboot.host.storage.get(recKey5)!)) as {
        pending: { vaultId: string; recoveryPub: string }[];
      };
      assert.equal(pendingAfterSetErr.pending.length, 1, "pending recovery cert MUST remain retained after storageSet EIO");

      // Phase 3: host storage recovers -> reads REAL persisted `p1At`, persists `at > p1At`, flushes P2 to stA!
      failBoxAtSet = false;
      await dev5Reboot.core.inner.runner.run(new Vaults(dev5Reboot.core.inner, "ws", null).flushPendingRecovery("s1", v5Id));
      for (let i = 0; i < 15; i++) await dev5Reboot.host.time.pass(20);
      const p2AfterReboot = boxesA5.get(mesh5.deviceId())!;
      assert.equal(p2AfterReboot.recovery, pub5B, "cold-restarted Core MUST flush P2 to stA once storage recovers");
      assert.ok(p2AfterReboot.at > p1At, "cold-restarted Core MUST strictly exceed persisted p1At watermark even when system clock <= p1At");
      assert.equal(
        new TextDecoder().decode(dev5Reboot.host.storage.get(boxAtKey5) ?? new Uint8Array()),
        String(p2AfterReboot.at),
        "nextBoxCertAt MUST durably persist the new P2 watermark on disk",
      );

      // Now stB reconnects holding persisted P1 (`at = p1At`): `readStation(stB)` MUST keep P2 locally AND backfill P2 onto stB!
      dropP2OnB = false;
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stB", { force: true }));
      assert.equal(boxesB5.get(mesh5.deviceId())?.recovery, pub5B, "stB reconnecting after cold restart MUST converge strictly to P2");
      const heldReboot = (dev5Reboot.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[mesh5.deviceId()];
      assert.equal(heldReboot?.recovery, pub5B, "cold-restarted local h.boxes MUST remain P2");

      // (d) Codex R23 P1: `vault-pending-rec-cert-*` (`recKey5`) EIO during `recover()` MUST fail closed BEFORE
      //     committing healed P2 vault (never reporting success while leaving stale P1 in pending/stations),
      //     AND once host storage recovers (or even if `recKey5` is empty while authoritative healed vault P2 is
      //     confirmed on stA), BOTH stations MUST still converge strictly to P2!
      const staleBoxP1 = signVaultRecord(
        { v: 1 as const, ws: "ws", device: mesh5.deviceId(), box: baseBoxPub5, recovery: pub5A, at: p2AfterReboot.at + 1 },
        TAG.box,
        signer5,
      );
      vaultsA5.set(v5Id, v5P1);
      vaultsB5.set(v5Id, v5P1);
      boxesA5.set(mesh5.deviceId(), staleBoxP1);
      boxesB5.set(mesh5.deviceId(), staleBoxP1);
      dev5Reboot.host.storage.set(
        recKey5,
        new TextEncoder().encode(JSON.stringify({ v: 1, ws: "ws", byVault: { [v5Id]: pub5A }, pending: [{ vaultId: v5Id, recoveryPub: pub5A }] })),
      );
      dev5Reboot.core.inner.data.forgetRecord("vault", "ws");
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stA", { force: true }));
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stB", { force: true }));

      // 1. `storageGet(recKey5)` EIO during `recover()` -> MUST fail BEFORE `#putVault`, leaving `v5P1` and `recKey5` intact!
      failRecGet = true;
      const recErrGet = await dev5Reboot.core.inner.runner.run(
        Effect.result(new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B)),
      );
      assert.equal(recErrGet._tag, "Failure", "recover() MUST fail closed on storageGet(recKey5) EIO before committing vault");
      assert.equal(vaultsA5.get(v5Id)?.recoveryPub, pub5A, "stA vault MUST NOT be updated when recKey5 storageGet fails");

      // 2. `storageSet(recKey5)` EIO during `recover()` -> MUST fail BEFORE `#putVault`!
      failRecGet = false;
      failRecSet = true;
      const recErrSet = await dev5Reboot.core.inner.runner.run(
        Effect.result(new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B)),
      );
      assert.equal(recErrSet._tag, "Failure", "recover() MUST fail closed on storageSet(recKey5) EIO before committing vault");
      assert.equal(vaultsA5.get(v5Id)?.recoveryPub, pub5A, "stA vault MUST NOT be updated when recKey5 storageSet fails");

      // 3. Storage recovers -> `recover()` persists P2 pending WAL BEFORE `#putVault`, commits P2 vault, and flushes P2 cert!
      failRecSet = false;
      dropP2OnB = true;
      const recOk5d = (await dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B),
      )) as { recovered: number };
      assert.equal(recOk5d.recovered, 1, "recover() MUST succeed once recKey5 storage recovers");
      for (let i = 0; i < 15; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(vaultsA5.get(v5Id)?.recoveryPub, pub5B, "stA vault MUST carry healed pub5B");
      assert.equal(boxesA5.get(mesh5.deviceId())?.recovery, pub5B, "stA BoxCert MUST be aligned to pub5B");
      assert.ok(boxesA5.get(mesh5.deviceId())!.at > staleBoxP1.at, "healed BoxCert.at MUST strictly exceed stale P1 cert");

      // 4. Even when `v5` on stA ALREADY carries healed `pub5B` (`alreadyKeyed && !needsRecoveryHeal`) while
      //    stA & stB still hold stale `BoxCert(pub5A)` and `recKey5` is absent:
      //    - `recover(words5B)` with `recKey5` EIO MUST fail closed instead of falsely returning `{ recovered: 1 }`;
      //    - Once `recKey5` storage is healthy, `recover(words5B)` enqueues `pub5B`, flushes `BoxCert(pub5B)` to
      //      stA at `at > stale.at`, and `readStation(stB)` converges stB strictly to `pub5B`!
      const staleBoxP1Again = signVaultRecord(
        { v: 1 as const, ws: "ws", device: mesh5.deviceId(), box: baseBoxPub5, recovery: pub5A, at: boxesA5.get(mesh5.deviceId())!.at + 1 },
        TAG.box,
        signer5,
      );
      boxesA5.set(mesh5.deviceId(), staleBoxP1Again);
      boxesB5.set(mesh5.deviceId(), staleBoxP1Again);
      dev5Reboot.host.storage.delete(recKey5);
      dev5Reboot.core.inner.data.forgetRecord("vault", "ws");
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stA", { force: true }));
      failRecSet = true;
      const recAlreadyKeyedErr = await dev5Reboot.core.inner.runner.run(
        Effect.result(new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B)),
      );
      assert.equal(recAlreadyKeyedErr._tag, "Failure", "recover() on already-healed vault with stale BoxCert MUST fail closed on recKey5 EIO");
      failRecSet = false;
      const recAlreadyKeyedOk = (await dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B),
      )) as { recovered: number };
      assert.equal(recAlreadyKeyedOk.recovered, 1, "recover() on already-healed vault MUST re-enqueue and align stale BoxCert once storage recovers");
      for (let i = 0; i < 15; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(boxesA5.get(mesh5.deviceId())?.recovery, pub5B, "already-healed recover() retry MUST align BoxCert to pub5B on stA");
      assert.ok(boxesA5.get(mesh5.deviceId())!.at > staleBoxP1Again.at, "aligned BoxCert.at MUST strictly exceed stale P1");
      dropP2OnB = false;
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stB", { force: true }));
      assert.equal(boxesB5.get(mesh5.deviceId())?.recovery, pub5B, "stB MUST converge strictly to pub5B after already-healed recover() alignment");

      // (e) Codex R24/R25 P1: `vault.create` pending-read, fresh-cert selection, and signing are serialized under
      //     `recoveryStateLock` with `recordVaultRecovery` / `clearPendingRecoveryCert` (released before network I/O):
      //     (1) While `vault.create` pauses in `storageGet(recKey5)` after pre-reading `empty` (null), a concurrent
      //         `recover(words5B)` MUST block on `recoveryStateLock` (NEVER committing P2 vault while `vault.create`
      //         holds a stale pre-read empty table!).
      //     (2) Once `recover(words5B)` commits P2 vault on stA while P2 BoxCert receipt is still in flight (so
      //         `h.boxes` is still stale `pub5A` and `pending` holds `pub5B`), `vault.create` MUST pick `pub5B`
      //         and produce a new vault unsealable by `words5B`!
      //     (3) Once P2 BoxCert confirms on stA (updating `h.boxes` to `pub5B` and clearing `pending`), a concurrent
      //         `vault.create` that started with stale `pub5A` MUST re-read fresh `certs` and still pick `pub5B`!
      const staleBoxForCreate = signVaultRecord(
        { v: 1 as const, ws: "ws", device: mesh5.deviceId(), box: baseBoxPub5, recovery: pub5A, at: boxesA5.get(mesh5.deviceId())!.at + 1 },
        TAG.box,
        signer5,
      );
      vaultsA5.set(v5Id, v5P1);
      vaultsB5.set(v5Id, v5P1);
      boxesA5.set(mesh5.deviceId(), staleBoxForCreate);
      boxesB5.set(mesh5.deviceId(), staleBoxForCreate);
      dev5Reboot.host.storage.delete(recKey5);
      dev5Reboot.core.inner.data.forgetRecord("vault", "ws");
      await dev5Reboot.core.inner.runner.run(readStation(dev5Reboot.core.inner, "ws/stA", { force: true }));
      assert.equal(
        (dev5Reboot.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[mesh5.deviceId()]?.recovery,
        pub5A,
        "setup precondition: h.boxes starts at stale pub5A before vault.create/recover race",
      );
      const prevGet5e = dev5Reboot.host.storageGet.bind(dev5Reboot.host);
      let createPausedOnEmptyRec!: () => void;
      const createPausedOnEmptyRecP = new Promise<void>((r) => { createPausedOnEmptyRec = r; });
      let releaseCreateEmptyRec!: () => void;
      const releaseCreateEmptyRecP = new Promise<void>((r) => { releaseCreateEmptyRec = r; });
      let interceptEmptyRec = true;
      dev5Reboot.host.storageGet = (key: string) => {
        if (interceptEmptyRec && key === recKey5) {
          interceptEmptyRec = false;
          // Capture the pre-read empty value BEFORE pausing (Codex R25 interleaving)!
          const preRead = dev5Reboot!.host.storage.get(key) ?? null;
          return Effect.promise(async () => {
            createPausedOnEmptyRec();
            await releaseCreateEmptyRecP;
            return preRead;
          });
        }
        return prevGet5e(key);
      };
      const preRecoverCreateP = dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).create("PreRecoverSerialized", "stA"),
      ) as Promise<{ id: string }>;
      await createPausedOnEmptyRecP;
      // Hold `boxAtKey5` writes in flight so after `recover(words5B)` commits P2 vault, P2 BoxCert flush stays pending!
      failBoxAtSet = true;
      const recoverRaceP = dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).recover(words5B),
      ) as Promise<{ recovered: number }>;
      for (let i = 0; i < 5; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(
        vaultsA5.get(v5Id)?.recoveryPub,
        pub5A,
        "recover() MUST block on recoveryStateLock and NOT commit P2 vault while vault.create holds a pre-read empty pending table",
      );
      // Release pre-recover `vault.create` -> finishes and releases `recoveryStateLock` -> `recover()` now commits P2 vault!
      releaseCreateEmptyRec();
      await preRecoverCreateP;
      dev5Reboot.host.storageGet = prevGet5e;
      const recoverRaceRes = await recoverRaceP;
      assert.equal(recoverRaceRes.recovered, 1);
      for (let i = 0; i < 5; i++) await dev5Reboot.host.time.pass(20);
      assert.equal(vaultsA5.get(v5Id)?.recoveryPub, pub5B, "stA vault MUST now be committed with pub5B");
      assert.equal(
        (dev5Reboot.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[mesh5.deviceId()]?.recovery,
        pub5A,
        "P2 BoxCert receipt has NOT landed yet: h.boxes is still stale pub5A while pending holds pub5B",
      );

      // (2) With P2 vault committed on stA and P2 BoxCert still pending (`h.boxes` still `pub5A`), `vault.create`
      //     MUST read `pending` under `recoveryStateLock` and bind the new vault to `pub5B` (openable by `words5B`)!
      const createdWhilePending = (await dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).create("DuringPendingP2", "stA"),
      )) as { id: string };
      const vaultWhilePending = vaultsA5.get(createdWhilePending.id)!;
      assert.equal(vaultWhilePending.recoveryPub, pub5B, "vault.create while P2 cert is pending MUST select pub5B");
      assert.equal(vaultWhilePending.recoveryEpoch, 0);
      assert.ok(
        openSeal(recoveryPair(fromWords(words5B)!).priv, vaultWhilePending.recovery!, keyContext("ws", vaultWhilePending.id, 0)).length === 32,
        "words5B MUST unseal new vault created while P2 cert is still pending",
      );

      // (3) Now allow P2 BoxCert flush to finish (updating `h.boxes` to `pub5B` and clearing `pending`) and verify
      //     `vault.create` after `pending` is cleared ALSO binds to `pub5B`!
      failBoxAtSet = false;
      await dev5Reboot.core.inner.runner.run(new Vaults(dev5Reboot.core.inner, "ws", null).flushPendingRecovery("s1", v5Id));
      const stateAfterFlush5e = JSON.parse(new TextDecoder().decode(dev5Reboot.host.storage.get(recKey5)!)) as {
        pending: { vaultId: string; recoveryPub: string }[];
      };
      assert.equal(stateAfterFlush5e.pending.length, 0, "P2 flush MUST clear pending");
      assert.equal(
        (dev5Reboot.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> }).boxes[mesh5.deviceId()]?.recovery,
        pub5B,
        "P2 flush MUST update h.boxes to pub5B",
      );
      const createdAfterClear = (await dev5Reboot.core.inner.runner.run(
        new Vaults(dev5Reboot.core.inner, "ws", null).create("AfterPendingCleared", "stA"),
      )) as { id: string };
      const vaultAfterClear = vaultsA5.get(createdAfterClear.id)!;
      assert.equal(vaultAfterClear.recoveryPub, pub5B, "vault.create after pending cleared MUST select fresh pub5B");
      assert.ok(
        openSeal(recoveryPair(fromWords(words5B)!).priv, vaultAfterClear.recovery!, keyContext("ws", vaultAfterClear.id, 0)).length === 32,
        "words5B MUST unseal new vault created after pending cleared",
      );
    } finally {
      dev5Reboot?.core.close();
    }
  } finally {
    dropP2OnB = false;
    dev5.core.close();
  }
});

test("beginBatch fails closed when a station is offline and Cloud is down, and succeeds via Cloud CAS when Cloud confirms empty (FB-126)", async () => {
  const cluster = makeStationCluster();
  const cloud = makeCloud();
  const a = makeDevice("Mac A", 181, cluster, cloud);
  try {
    cluster.setAllAnswered(false);
    cloud.setOnline(false);
    const prompts = a.prompts.length;
    await assert.rejects(
      a.runner.run(a.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "on" })),
      (e: unknown) => e instanceof CoreError && e.code === "personal_unknown",
    );
    assert.equal(cluster.chains.size, 0, "no genesis brought while Cloud is down");
    assert.equal(a.lock.tofuWal(ALICE), null);
    assert.equal(a.prompts.length, prompts, "nobody asked");
    // Cloud reachable and confirms `entries: []` even while another station remains offline (FB-126): begun via Cloud CAS.
    cloud.setOnline(true);
    const done = await a.runner.run(a.lock.beginBatch(ALICE, { ws: WS, devices: [], certs: {}, reason: "on" }));
    assert.equal(cluster.chains.has(done.root), true);
  } finally {
    a.runner.shutdown();
  }
});
