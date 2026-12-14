// The workspace lock on the device (src/lock.ts): the hash the stations and the cloud compute (the same values in
// their tests), the device's claim for an endpoint, an app's signing key, which a web page never has.
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
// @ts-ignore: MoonBit JS rules build
import * as rules from "../src/rules-frozen.js";
import { MLDSA87_ALG, encodeBase64Url, formatMlDsa87KeyId } from "../../../shared/pq-sig.ts";
import { HostError } from "../src/error.ts";
import { Signer, endpointBytes, entryHash, lockClaim, next, shortCode, signedBytes } from "../src/lock.ts";
import { crypto as personalLockCrypto } from "../src/personal-lock.ts";
import { FakeHost } from "../src/testing.ts";

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const publicOf = (hex: string) => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(hex, "hex").toString("base64url") }, format: "jwk" });

test("the hash and the short code are the stations' and the cloud's", () => {
  const e = { v: 1 as const, ws: "01HZZZZZZZZZZZZZZZZZZZZZZZ", seq: 3, prev: "ab".repeat(32), at: 1700000000, kind: "device", body: { sub: "s", id: "cd".repeat(32), kind: "web", label: "Chrome · 名字", exp: 1702592000 } };
  assert.equal(entryHash(e), "27e965570b626031e9640b781bdba3b5bb111ba2307b81bd9af8d14158f8578a");
  assert.equal(shortCode("cd".repeat(32)), "UJV-HA9");
  assert.deepEqual(next("w", null, 1.7, "genesis", {}), { v: 1, ws: "w", seq: 0, prev: null, at: 1, kind: "genesis", body: {} });
  assert.deepEqual(next("w", { seq: 4, hash: "h", genesis: "g" }, 9, "member", {}).prev, "h");
});

test("a device's claim: its base key (its iroh id) vouches for one endpoint in one workspace", () => {
  const seed = new Uint8Array(32).fill(7);
  const id = Buffer.from(createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" })).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  const claim = lockClaim(seed, "ws1", "ef".repeat(32));
  assert.equal(claim.device, id);
  assert.ok(verify(null, Buffer.from(endpointBytes("ws1", "ef".repeat(32))), publicOf(id), Buffer.from(claim.proof, "hex")));
  assert.ok(!verify(null, Buffer.from(endpointBytes("ws2", "ef".repeat(32))), publicOf(id), Buffer.from(claim.proof, "hex")));
});

test("a device's claim is signed by the host where it signs (a native app's shell), the same claim", () => {
  const seed = new Uint8Array(32).fill(7);
  const asked: string[] = [];
  const signs = {
    ed25519Sign(s: Uint8Array, message: Uint8Array) {
      asked.push(Buffer.from(message).toString("utf8"));
      const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, s]), format: "der", type: "pkcs8" });
      const publicKey = new Uint8Array(Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url"));
      return { publicKey, signature: new Uint8Array(sign(null, message, key)) };
    },
  };
  assert.deepEqual(lockClaim(seed, "ws1", "ef".repeat(32), signs), lockClaim(seed, "ws1", "ef".repeat(32)));
  assert.equal(asked.length, 1);
  // (a host that cannot: the core signs it)
  assert.deepEqual(lockClaim(seed, "ws1", "ef".repeat(32), { ed25519Sign: () => null }), lockClaim(seed, "ws1", "ef".repeat(32)));
});

test("an app keeps a signing key and signs entries with it; a web page has none", async () => {
  const web = new FakeHost();
  assert.equal(await Effect.runPromise(Signer.load(web)), null);
  await assert.rejects(Effect.runPromise(Signer.make(web)), /web page signs nothing/);
  const app = new FakeHost();
  app.appKeys = true;
  const signer = await Effect.runPromise(Signer.make(app));
  assert.equal((await Effect.runPromise(Signer.load(app)))?.id, signer.id, "kept");
  const e = signer.sign(next("ws1", null, 1000, "genesis", { owner: "a" }));
  assert.ok(verify(null, Buffer.from(signedBytes(entryHash(e))), publicOf(signer.id.slice(8)), Buffer.from(e.sig.sig, "hex")));
});

/// An app's host that seals values (Android's Keystore, the desktop's safeStorage), in memory: what it was asked to keep
/// and how, and a failure to give where a test wants one.
class SealingHost extends FakeHost {
  readonly sealed = new Map<string, { value: Uint8Array; user: boolean }>();
  failSet = false;
  constructor() {
    super();
    this.appKeys = true;
  }
  override secureGet = (key: string, opts: { user: boolean }): Effect.Effect<Uint8Array | null, HostError> =>
    Effect.suspend(() => {
      const kept = this.sealed.get(key);
      if (kept && kept.user !== opts.user) return Effect.fail(new HostError("kept with the other `user`"));
      return Effect.succeed(kept?.value ?? null);
    });
  override secureSet = (key: string, value: Uint8Array, opts: { user: boolean }): Effect.Effect<void, HostError> =>
    Effect.suspend(() => (this.failSet ? Effect.fail(new HostError("the keystore said no")) : Effect.sync(() => void this.sealed.set(key, { value, user: opts.user }))));
  override secureDelete = (key: string): Effect.Effect<void, HostError> => Effect.sync(() => void this.sealed.delete(key));
}

test("a host that seals keeps the signing key sealed, read without asking; one in a plain file moves in", async () => {
  // Made new: sealed, no file.
  const fresh = new SealingHost();
  const made = await Effect.runPromise(Signer.make(fresh));
  assert.deepEqual([...fresh.sealed.keys()], ["lock-signer"]);
  assert.equal(fresh.sealed.get("lock-signer")?.user, false);
  assert.equal(fresh.stored("lock-signer"), undefined);
  assert.equal((await Effect.runPromise(Signer.load(fresh)))?.id, made.id);

  // An app from before kept it as a file: the same key, now sealed, and the file gone.
  const before = new FakeHost();
  before.appKeys = true;
  before.secureGet = before.secureSet = before.secureDelete = undefined;
  const old = await Effect.runPromise(Signer.make(before));
  const moved = new SealingHost();
  moved.store("lock-signer", before.stored("lock-signer")!);
  assert.equal((await Effect.runPromise(Signer.load(moved)))?.id, old.id);
  assert.equal(moved.stored("lock-signer"), undefined, "the file is gone");
  assert.equal(moved.sealed.get("lock-signer")?.user, false);
  assert.equal((await Effect.runPromise(Signer.make(moved))).id, old.id, "and it is the one used from then on");

  // Sealing fails: the file stays, and nothing is signed with a key of another.
  const stuck = new SealingHost();
  stuck.store("lock-signer", before.stored("lock-signer")!);
  stuck.failSet = true;
  const keystore = (e: unknown) => /keystore said no/.test(String((e as Error).cause ?? (e as Error).message));
  await assert.rejects(Effect.runPromise(Signer.load(stuck)), keystore);
  await assert.rejects(Effect.runPromise(Signer.make(stuck)), keystore);
  assert.ok(stuck.stored("lock-signer"), "the file is kept");
  stuck.failSet = false;
  assert.equal((await Effect.runPromise(Signer.load(stuck)))?.id, old.id, "and moves in once sealing works");

  // Both there (a move cut short after sealing): the sealed one is the key, and the file goes.
  const both = new SealingHost();
  both.sealed.set("lock-signer", { value: before.stored("lock-signer")!, user: false });
  both.store("lock-signer", before.stored("lock-signer")!);
  assert.equal((await Effect.runPromise(Signer.load(both)))?.id, old.id);
  assert.equal(both.stored("lock-signer"), undefined);

  // Async storageDelete (mobile native bridge): Signer.load returns immediately without blocking on storageDelete,
  // while the leftover plain file is still deleted in the background and subsequent loads skip redundant deletes.
  const delayed = new SealingHost();
  delayed.sealed.set("lock-signer", { value: before.stored("lock-signer")!, user: false });
  delayed.store("lock-signer", before.stored("lock-signer")!);
  const deleteGate = Deferred.makeUnsafe<void>();
  let deleteCalls = 0;
  const origDelete = delayed.storageDelete.bind(delayed);
  delayed.storageDelete = (key: string) =>
    Effect.gen(function* () {
      deleteCalls++;
      yield* Deferred.await(deleteGate);
      yield* origDelete(key);
    });
  const loaded = await Effect.runPromise(Signer.load(delayed));
  assert.equal(loaded?.id, old.id, "Signer.load must not block on storageDelete");
  assert.equal(deleteCalls, 1, "background cleanup started");
  assert.ok(delayed.stored("lock-signer") !== undefined, "file still present until deferred delete completes");
  Deferred.doneUnsafe(deleteGate, Effect.void);
  await delayed.settle();
  assert.equal(delayed.stored("lock-signer"), undefined, "leftover plain file deleted once background cleanup finishes");
  assert.equal((await Effect.runPromise(Signer.load(delayed)))?.id, old.id);
  assert.equal(deleteCalls, 1, "subsequent loads on the same host skip redundant storageDelete");
});

test("personal-lock crypto verifies valid ML-DSA-87 genesis & tagged signatures and rejects tampered ones", () => {
  const seed = new Uint8Array(32).fill(0x42);
  const kp = ml_dsa87.keygen(seed);
  try {
    const pqKeyId = formatMlDsa87KeyId(kp.publicKey);
    assert.equal(personalLockCrypto.validKeyId(pqKeyId), true);
    const sub = "u_lin";
    const base = {
      v: 1 as const,
      ws: `person:${sub}`,
      seq: 0,
      prev: null,
      at: 1700000000,
      kind: "genesis" as const,
      body: { sub, device: { key: pqKeyId, id: "ef".repeat(32), label: "PQ Phone" } },
    };
    const hash = entryHash(base);
    const sig = encodeBase64Url(ml_dsa87.sign(signedBytes(hash), kp.secretKey));
    const good = { ...base, sig: { key: pqKeyId, alg: MLDSA87_ALG, sig } };
    const tampered = { ...base, sig: { key: pqKeyId, alg: MLDSA87_ALG, sig: (sig.startsWith("A") ? "B" : "A") + sig.slice(1) } };

    const folded = rules.person_fold_js([good], sub, personalLockCrypto) as { error?: string; head?: string };
    assert.equal(folded.error, undefined);
    assert.equal(folded.head, hash);

    const refused = rules.person_fold_js([tampered], sub, personalLockCrypto) as { error?: string };
    assert.ok(typeof refused.error === "string" && refused.error.length > 0);

    const digestHex = "ab".repeat(32);
    const tag = "stillfail-person-test/1";
    const taggedMsg = Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digestHex, "hex")]);
    const taggedSig = encodeBase64Url(ml_dsa87.sign(taggedMsg, kp.secretKey));
    assert.equal(personalLockCrypto.taggedSigValid(pqKeyId, taggedSig, tag, digestHex), true);
    assert.equal(personalLockCrypto.taggedSigValid(pqKeyId, (taggedSig.startsWith("A") ? "B" : "A") + taggedSig.slice(1), tag, digestHex), false);
  } finally {
    kp.secretKey.fill(0);
  }
});
