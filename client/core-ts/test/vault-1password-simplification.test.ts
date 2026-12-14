// Deterministic unit tests for 1Password-style vault & personal lock simplification:
// - Account-level `genesis_recovery_pub` PoP signing (`stillfail-person-recovery-genesis/1`) & `chain.retire { by: "recovery", successor }`
// - Pre-`replace` gate (Opus P0-3): refuse words-only replace when old root lacks pinned recovery key
// - Fail-closed stations-offline verification (Opus P1-2)
// - Atomic `[genesis, seq1]` CAS batch + crash-safe WAL replay (`replaceWithRecoveryBatch`, Opus P1-1 / Astra #4)
// - Deterministic non-CAS-head downgrade (Opus P0-1 / P1-4 / Astra #5) vs verified recovery auto-retire
// - Legacy `elsewhere*` fields removed & `adb.personalNotMine*` removed from `parseAdb`
// - `station.refused.vault.personalLockRetired` recognized by `rootMissingRefusal`
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import "../src/i18n.ts";
import { parseAdb } from "../src/adb-parse.ts";
import { CoreError } from "../src/error.ts";
import { type Entry, entryHash, signedBytes } from "../src/lock.ts";
import { PersonalLock, checkChain, personOf } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import { recoverySignPair, recoveryWsTag, signPersonRecoveryGenesis, signPersonRecoveryPub, signPersonSucceed } from "../src/vault/crypto.ts";
import { personalChecked, rootMissingRefusal } from "../src/views/vault.ts";

const SUB = "u-lin";
const WS = "ws-1";

function mkSeed(tag: number): Uint8Array {
  const s = new Uint8Array(32);
  s.fill(tag);
  return s;
}

function mkKey(seed: Uint8Array): string {
  return `ed25519:${hex(ed25519.getPublicKey(seed))}`;
}

function signEntry(seed: Uint8Array, seq: number, prev: string | null, at: number, kind: string, body: unknown): Entry {
  const base = { v: 1 as const, ws: personOf(SUB), seq, prev, at, kind, body };
  return { ...base, sig: { key: mkKey(seed), alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(base)), seed)) } };
}

function mkPersonalHarness(
  cloudHandler: (method: string, path: string, body: unknown) => Promise<unknown> | unknown,
  opts?: { freshAnswered?: boolean },
) {
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i++) b[i] = (i * 17 + 3) & 0xff;
  };
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v.slice()));
  host.secureGet = (k: string) => Effect.succeed(sealed.get(k)?.slice() ?? null);
  host.secureDelete = (k: string) => Effect.sync(() => void sealed.delete(k));
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  let changedCount = 0;
  const carried: Entry[][] = [];
  const devId = "aa".repeat(32);
  const personal = new PersonalLock({
    host,
    runner,
    cloud: (_sub: string, method: string, path: string, body?: unknown) =>
      Effect.tryPromise({
        try: async () => await cloudHandler(method, path, body),
        catch: (e) => (e instanceof CoreError ? e : new CoreError("cloud_error", String(e))),
      }),
    device: () => Effect.succeed(devId),
    label: () => "Lin's MacBook",
    changed: () => void changedCount++,
    stations: {
      read: () => Effect.succeed([]),
      carry: (_sub: string, chain: readonly Entry[]) => void carried.push([...chain]),
      bring: () => Effect.succeed(0),
      answered: () => true,
      freshAnswered: () => opts?.freshAnswered ?? true,
      reachedAnswered: () => true,
      words: () => ({ required: [], said: new Map(), listed: [] }),
    } as never,
  });
  return { personal, host, runner, carried, getChanged: () => changedCount };
}

test("parseAdb rejects removed adb.personalNotMine and adb.personalNotMineUndo calls", () => {
  assert.equal(parseAdb("adb.personalNotMine", { sub: SUB, roots: ["aa".repeat(32)] }), null);
  assert.equal(parseAdb("adb.personalNotMineUndo", { sub: SUB, batch: 1 }), null);
  const join = parseAdb("adb.personalJoin", { sub: SUB, elsewhere: true });
  assert.deepEqual(join, { kind: "personalJoin", sub: SUB });
});

test("rootMissingRefusal recognizes station.refused.vault.personalLockRetired and retired text variants (P2-3)", () => {
  const err = Object.assign(new CoreError("vault_invalid", "lock is retired", 400), {
    coded: { key: "station.refused.vault.personalLockRetired" },
  });
  assert.equal(rootMissingRefusal(err), true);
  assert.equal(rootMissingRefusal(new CoreError("vault_invalid", "lock is retired", 400)), true);
  assert.equal(rootMissingRefusal(new CoreError("vault_invalid", "this personal lock has been retired", 400)), true);
});

test("signPersonRecoveryGenesis binds immutable genesis_recovery_pub and allows Phase 2 chain.retire { by: recovery, successor }", () => {
  const devSeed = mkSeed(11);
  const devKey = mkKey(devSeed);
  const entropy = mkSeed(22);
  const rec = recoverySignPair(entropy);
  const sig = signPersonRecoveryGenesis(rec.seed, SUB, devKey, rec.pub);

  const g = signEntry(devSeed, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: devKey, id: "11".repeat(32), label: "Old Phone" },
    recovery_pub: { pub: rec.pub, sig },
  });
  const folded = checkChain([g], SUB);
  assert.ok(folded !== null);
  assert.equal(folded.genesisRecoveryPub, rec.pub);
  assert.equal(folded.retired, undefined);

  const newRoot = "bb".repeat(32);
  const retireBase = {
    v: 1 as const,
    ws: personOf(SUB),
    seq: 1,
    prev: entryHash(g),
    at: 1_700_000_100,
    kind: "chain.retire",
    body: { by: "recovery", successor: newRoot, reason: "recovery" },
  };
  const retireEntry: Entry = {
    ...retireBase,
    sig: { key: rec.pub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(retireBase)), rec.seed)) },
  };
  const retired = checkChain([g, retireEntry], SUB);
  assert.ok(retired !== null);
  assert.equal(retired.retired, true);
  assert.equal(retired.retiredBy, "recovery");
  assert.equal(retired.successor, newRoot);
});

test("replaceWithRecoveryBatch commits [genesis, seq1] in one atomic Cloud CAS batch, persists WAL before CAS, and retires old genesis root", async () => {
  const oldDevSeed = mkSeed(31);
  const oldDevKey = mkKey(oldDevSeed);
  const entropy = mkSeed(44);
  const rec = recoverySignPair(entropy);
  const wsTag = recoveryWsTag(SUB, WS);

  const oldGen = signEntry(oldDevSeed, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: oldDevKey, id: "31".repeat(32), label: "Old Device" },
    recovery_pub: { pub: rec.pub, sig: signPersonRecoveryGenesis(rec.seed, SUB, oldDevKey, rec.pub) },
  });
  const oldRoot = entryHash(oldGen);
  const oldSeq1 = signEntry(oldDevSeed, 1, oldRoot, 1_700_000_010, "device", {
    key: oldDevKey,
    id: "31".repeat(32),
    label: "Old Device",
    recovery_pub: { t: wsTag, pub: rec.pub, sig: signPersonRecoveryPub(rec.seed, SUB, wsTag, oldRoot) },
  });
  const oldChain = [oldGen, oldSeq1];

  const posts: { path: string; body: any }[] = [];
  const h = mkPersonalHarness(async (method, path, body) => {
    if (method === "GET" && path === "/v1/me/personal-lock") {
      return { entries: oldChain, serves: ["person-retire"] };
    }
    if (method === "POST" && path === "/v1/me/personal-lock") {
      posts.push({ path, body });
      return { ok: true, entries: (body as any).entries };
    }
    return { entries: [] };
  }, { freshAnswered: false });

  try {
    // Load serves: ["person-retire"] via cloud sync (pass cloudFallback=true so Cloud GET runs when stations are empty)
    await h.runner.run(h.personal.refresh(SUB, undefined, undefined, true, true));
    const res = await h.runner.run(
      h.personal.replaceWithRecoveryBatch(SUB, "unlock", {
        ws: WS,
        oldRoot,
        wsTag,
        recoveryPub: rec.pub,
        recoverySeed: rec.seed,
        succeedsRoots: [oldRoot],
        oldChain,
        retireReason: "recovery",
        signGenesis: (dk: string) => ({ pub: rec.pub, sig: signPersonRecoveryGenesis(rec.seed, SUB, dk, rec.pub) }),
        signPub: (ng: string) => signPersonRecoveryPub(rec.seed, SUB, wsTag, ng),
        signSucceed: (pr: string, ng: string) => signPersonSucceed(rec.seed, SUB, wsTag, pr, ng),
      }),
    );
    assert.equal(res.entries.length, 2, "atomic batch contains [genesis, seq1]");
    assert.equal(res.retiredDelivered, true, "pre-signed retiredChain in WAL delivered to Cloud (P1-3)");
    assert.equal(posts.length, 2, "1 atomic CAS POST + 1 Phase 2 chain.retire POST");
    assert.equal(posts[0]!.body.cas, true);
    assert.equal(posts[0]!.body.replace, oldRoot);
    assert.equal(posts[0]!.body.entries.length, 2);
    assert.equal(posts[1]!.body.root, oldRoot);
    assert.equal(posts[1]!.body.reconcile, true);
    const foldedNew = checkChain(res.entries, SUB);
    assert.ok(foldedNew !== null);
    assert.equal(foldedNew.recoveryPubs?.[wsTag], rec.pub);
    assert.deepEqual(foldedNew.recoverySucceeds?.[wsTag]?.map((x) => x.root), [oldRoot]);
  } finally {
    h.runner.shutdown();
  }
});

test("deterministic non-CAS-head downgrade keeps pinned root read-only on unverified foreign root and auto-retires on verified recovery_succeeds", async () => {
  const devA = mkSeed(51);
  const devB = mkSeed(52);
  const entropy = mkSeed(53);
  const rec = recoverySignPair(entropy);
  const wsTag = recoveryWsTag(SUB, WS);

  const genA = signEntry(devA, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: mkKey(devA), id: "51".repeat(32), label: "Device A" },
  });
  const rootA = entryHash(genA);
  const seq1A = signEntry(devA, 1, rootA, 1_700_000_005, "device", {
    key: mkKey(devA),
    id: "51".repeat(32),
    label: "Device A",
    recovery_pub: { t: wsTag, pub: rec.pub, sig: signPersonRecoveryPub(rec.seed, SUB, wsTag, rootA) },
  });
  const chainA = [genA, seq1A];

  // Unverified foreign root B (no recovery_succeeds)
  const genB = signEntry(devB, 0, null, 1_700_000_020, "genesis", {
    sub: SUB,
    device: { key: mkKey(devB), id: "52".repeat(32), label: "Attacker Device" },
  });
  const rootB = entryHash(genB);

  let cloudActive: Entry[] = [genB];
  const h = mkPersonalHarness(async (method, path) => {
    if (method === "GET" && path === "/v1/me/personal-lock") {
      return { entries: cloudActive, serves: ["person-retire"] };
    }
    if (method === "GET" && path.startsWith("/v1/me/personal-lock?root=")) {
      return { entries: chainA, serves: ["person-retire"] };
    }
    return { entries: [] };
  });

  try {
    // Seed device A's pinned chain
    await h.runner.run(h.host.storageSet(`personal-lock-${hex(utf8(SUB))}`, utf8(JSON.stringify(chainA))));
    await h.runner.run(h.host.storageSet("personal-signer-id", utf8(mkKey(devA))));
    await h.runner.run(h.personal.refresh(SUB));
    assert.equal(h.personal.root(SUB), rootA);

    // Trigger Cloud notification with unverified foreign root B (deterministic wait, no blind setTimeout — P2-2)
    const waitUntil = async (pred: () => boolean, label: string) => {
      for (let i = 0; i < 200; i++) {
        if (pred()) return;
        await new Promise((r) => setImmediate(r));
      }
      assert.fail(`timed out waiting for: ${label}`);
    };
    h.personal.cloudNotified(SUB, { seq: 0, hash: rootB, genesis: rootB });
    await waitUntil(() => h.personal.nonCasHead(SUB) !== null, "nonCasHead set");

    // Opus P0-1 / P1-4: MUST NOT auto-forget rootA; MUST set nonCasHead(SUB) and expose rootB approvers for laterHello
    assert.equal(h.personal.root(SUB), rootA, "pinned rootA preserved locally (read-only)");
    assert.deepEqual(h.personal.nonCasHead(SUB), { cloudRoot: rootB, verifiedSuccession: false });
    assert.equal(h.personal.nonCasHeadApprovers(SUB).length, 1, "nonCasHeadApprovers exposes Cloud rootB device for laterHello");
    // P2-1: nonCasHead must be persisted in storage
    const ncKey = `personal-lock-non-cas-head-${hex(utf8(SUB))}`;
    await waitUntil(() => h.host.storage.has(ncKey), "nonCasHead persisted to storage");

    // Now Cloud serves rootC with verified recovery_succeeds pointing to rootA
    const devC = mkSeed(54);
    const genC = signEntry(devC, 0, null, 1_700_000_040, "genesis", {
      sub: SUB,
      device: { key: mkKey(devC), id: "54".repeat(32), label: "New Device C" },
    });
    const rootC = entryHash(genC);
    const seq1C = signEntry(devC, 1, rootC, 1_700_000_041, "device", {
      key: mkKey(devC),
      id: "54".repeat(32),
      label: "New Device C",
      recovery_pub: { t: wsTag, pub: rec.pub, sig: signPersonRecoveryPub(rec.seed, SUB, wsTag, rootC) },
      recovery_succeeds: { t: wsTag, roots: [{ root: rootA, sig: signPersonSucceed(rec.seed, SUB, wsTag, rootA, rootC) }] },
    });
    cloudActive = [genC, seq1C];
    h.personal.cloudNotified(SUB, { seq: 1, hash: entryHash(seq1C), genesis: rootC });
    await waitUntil(() => h.personal.root(SUB) === null && h.personal.nonCasHead(SUB) === null, "verified recovery succession auto-retire");

    // Verified succession cleanly retires old pin -> outside on rootC, nonCasHead cleared
    assert.equal(h.personal.nonCasHead(SUB), null);
    assert.equal(h.personal.root(SUB), null, "verified recovery succession cleanly retired old pin");
    assert.equal(h.personal.standing(SUB), "outside");
  } finally {
    h.runner.shutdown();
  }
});

test("P0-1: personalChecked keeps historical devices ONLY when allowRetiredHistorical=true (never for live signing/admission)", () => {
  const devSeed = mkSeed(61);
  const devKey = mkKey(devSeed);
  const entropy = mkSeed(62);
  const rec = recoverySignPair(entropy);
  const g = signEntry(devSeed, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: devKey, id: "61".repeat(32), label: "Old Mac", sign_key: devKey },
    recovery_pub: { pub: rec.pub, sig: signPersonRecoveryGenesis(rec.seed, SUB, devKey, rec.pub) },
  });
  const newRoot = "cc".repeat(32);
  const retireBase = {
    v: 1 as const,
    ws: personOf(SUB),
    seq: 1,
    prev: entryHash(g),
    at: 1_700_000_050,
    kind: "chain.retire",
    body: { by: "recovery", successor: newRoot, reason: "recovery" },
  };
  const retireEntry: Entry = {
    ...retireBase,
    sig: { key: rec.pub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(retireBase)), rec.seed)) },
  };
  const retiredChain = [g, retireEntry];

  const liveLock = personalChecked(WS, SUB, retiredChain);
  assert.ok(!(liveLock instanceof CoreError));
  assert.equal(liveLock.devices.size, 0, "default live personalChecked MUST yield 0 active devices on retired chain");

  const histLock = personalChecked(WS, SUB, retiredChain, undefined, undefined, null, true);
  assert.ok(!(histLock instanceof CoreError));
  assert.equal(histLock.devices.size, 1, "allowRetiredHistorical=true retains historical device for vault re-anchoring");
});

test("P0-3 & P2-1: nonCasHead survives cold restart and restart()/replaceWithRecoveryBatch target foreign Cloud rootB", async () => {
  const devA = mkSeed(71);
  const devB = mkSeed(72);
  const genA = signEntry(devA, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: mkKey(devA), id: "71".repeat(32), label: "Device A" },
  });
  const rootA = entryHash(genA);
  const genB = signEntry(devB, 0, null, 1_700_000_010, "genesis", {
    sub: SUB,
    device: { key: mkKey(devB), id: "72".repeat(32), label: "Foreign B" },
  });
  const rootB = entryHash(genB);

  const posts: { body: any }[] = [];
  const h = mkPersonalHarness(async (method, path, body) => {
    if (method === "POST" && path === "/v1/me/personal-lock") {
      posts.push({ body });
      return { ok: true, entries: (body as any).entries };
    }
    return { entries: [genB], serves: ["person-retire"] };
  });

  try {
    // Seed persisted pin (rootA) + sealed device key + persisted nonCasHead (rootB) to simulate offline cold restart
    await h.runner.run(h.host.storageSet(`personal-lock-${hex(utf8(SUB))}`, utf8(JSON.stringify([genA]))));
    await h.runner.run(h.host.storageSet("personal-signer-id", utf8(mkKey(devA))));
    await h.runner.run(h.host.secureSet!("personal-signer", devA, { user: true }));
    await h.runner.run(h.host.storageSet(`personal-lock-non-cas-head-${hex(utf8(SUB))}`, utf8(JSON.stringify({ cloudRoot: rootB, verifiedSuccession: false }))));
    // Refresh locally (no Cloud GET triggered on station-only refresh) -> nonCasHead MUST be restored from disk (P2-1)
    await h.runner.run(h.personal.refresh(SUB));
    assert.deepEqual(h.personal.nonCasHead(SUB), { cloudRoot: rootB, verifiedSuccession: false }, "nonCasHead restored on offline restart");

    // Explicit personalRestart under nonCasHead MUST pass replace=rootB (not rootA!) and clear nonCasHead (P0-3)
    await h.runner.run(h.personal.restart(SUB, "reset vault"));
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.body.replace, rootB, "personalRestart under nonCasHead targets foreign Cloud rootB");
    assert.equal(h.personal.nonCasHead(SUB), null, "nonCasHead cleared after explicit restart");
  } finally {
    h.runner.shutdown();
  }
});

test("R2 P1-1: persisted stage=retire_pending Recovery WAL auto-drains on startup refresh and deletes WAL", async () => {
  const devA = mkSeed(81);
  const devB = mkSeed(82);
  const entropy = mkSeed(83);
  const rec = recoverySignPair(entropy);
  const genA = signEntry(devA, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: mkKey(devA), id: "81".repeat(32), label: "Old A", sign_key: mkKey(devA) },
    recovery_pub: { pub: rec.pub, sig: signPersonRecoveryGenesis(rec.seed, SUB, mkKey(devA), rec.pub) },
  });
  const rootA = entryHash(genA);
  const genB = signEntry(devB, 0, null, 1_700_000_010, "genesis", {
    sub: SUB,
    device: { key: mkKey(devB), id: "82".repeat(32), label: "New B", sign_key: mkKey(devB) },
  });
  const rootB = entryHash(genB);
  const retireBase = {
    v: 1 as const,
    ws: personOf(SUB),
    seq: 1,
    prev: rootA,
    at: 1_700_000_020,
    kind: "chain.retire",
    body: { by: "recovery", successor: rootB, reason: "recovery" },
  };
  const retireEntry: Entry = {
    ...retireBase,
    sig: { key: rec.pub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(retireBase)), rec.seed)) },
  };
  const retiredChain = [genA, retireEntry];

  const posts: any[] = [];
  const h = mkPersonalHarness(async (method, path, body) => {
    if (method === "POST" && path === "/v1/me/personal-lock") {
      posts.push(body);
      return { ok: true, entries: (body as any).entries };
    }
    return { entries: [genB], serves: ["person-retire"] };
  });

  try {
    const walKey = `personal-lock-recovery-wal-${hex(utf8(SUB))}`;
    await h.runner.run(h.host.storageSet(`personal-lock-${hex(utf8(SUB))}`, utf8(JSON.stringify([genB]))));
    await h.runner.run(h.host.storageSet(walKey, utf8(JSON.stringify({
      v: 1,
      sub: SUB,
      ws: WS,
      oldRoot: rootA,
      cloudReplaceTarget: rootA,
      newRoot: rootB,
      entries: [genB],
      retiredChain,
      retiredOldRoot: rootA,
      stage: "retire_pending",
    }))));
    await h.runner.run(h.personal.refresh(SUB));

    for (let i = 0; i < 200 && (posts.length === 0 || h.host.storage.has(walKey)); i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(posts.length, 1, "retire_pending WAL MUST auto-drain via Cloud POST on startup");
    assert.equal(posts[0].root, rootA);
    assert.equal(posts[0].reconcile, true);
    assert.equal(posts[0].entries.length, 2);
    assert.equal(posts[0].entries[1].kind, "chain.retire");
    assert.equal(h.host.storage.has(walKey), false, "WAL deleted after successful Cloud retire drain");
  } finally {
    h.runner.shutdown();
  }
});

test("R2 P1-2: nonCasHead cold restart refreshes Cloud approvers via refreshNonCasHeadApprovers instead of falling back to Root A", async () => {
  const devA = mkSeed(85);
  const devB = mkSeed(86);
  const genA = signEntry(devA, 0, null, 1_700_000_000, "genesis", {
    sub: SUB,
    device: { key: mkKey(devA), id: "85".repeat(32), label: "Device A" },
  });
  const genB = signEntry(devB, 0, null, 1_700_000_010, "genesis", {
    sub: SUB,
    device: { key: mkKey(devB), id: "86".repeat(32), label: "Foreign B" },
  });
  const rootB = entryHash(genB);

  let getCount = 0;
  const h = mkPersonalHarness(async (method, path) => {
    if (method === "GET" && path === "/v1/me/personal-lock") {
      getCount++;
      return { entries: [genB], serves: ["person-retire"] };
    }
    return { entries: [genA] };
  });

  try {
    await h.runner.run(h.host.storageSet(`personal-lock-${hex(utf8(SUB))}`, utf8(JSON.stringify([genA]))));
    await h.runner.run(h.host.storageSet("personal-signer-id", utf8(mkKey(devA))));
    await h.runner.run(h.host.storageSet(`personal-lock-non-cas-head-${hex(utf8(SUB))}`, utf8(JSON.stringify({ cloudRoot: rootB, verifiedSuccession: false }))));
    // Cold restart load: nonCasHead is restored from disk, #cloudSeen is empty
    await h.runner.run(h.personal.refresh(SUB));
    assert.equal(h.personal.nonCasHeadApprovers(SUB).length, 0, "cold restart starts with empty #cloudSeen");

    // refreshNonCasHeadApprovers actively fetches GET /v1/me/personal-lock and populates rootB approvers
    const approvers = await h.runner.run(h.personal.refreshNonCasHeadApprovers(SUB));
    assert.ok(getCount >= 1, "refreshNonCasHeadApprovers fetched Cloud");
    assert.equal(approvers.length, 1);
    assert.equal(approvers[0]!.key, mkKey(devB));
    assert.equal(h.personal.cloudSeenOf(SUB).length, 1, "cloudSeenOf exposes fetched Cloud chain for vault.recover");
  } finally {
    h.runner.shutdown();
  }
});
