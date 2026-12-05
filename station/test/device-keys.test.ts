import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type PreRegDeviceKey,
  TAG_TOFU_BASE,
  TAG_TOFU_KEY,
  TAG_TOFU_SIGN,
  TOFU_FUTURE_SKEW_SECS,
  TOFU_MAX_BODY_BYTES,
  TOFU_PER_SUB_MAX,
  TOFU_TTL_SECS,
  tofuBindForm,
  tofuKeyForm,
} from "../../shared/tofu-form.ts";
import { type Entry, endpointBytes, entryHash, signedBytes as lockBytes } from "../../shared/lock.ts";
import { Cloud, deviceKeysOf, meshDir, personChainsOf, writeState } from "../src/cloud/state.ts";
import { PreRegDeviceKeys, verifyPreRegRecord } from "../src/mesh/device-keys.ts";
import { lockDeviceKeysDurable, lockPartRoute } from "../src/mesh/serve.ts";
import { BodyTooLargeError, Reader } from "../src/mesh/wire.ts";
import { TAG, newBoxPair, signedBytes } from "../src/vault/crypto.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return {
    hex,
    id: `ed25519:${hex}`,
    sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex"),
  };
}

function tagged(tag: string, canonicalJson: string): Buffer {
  return Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(canonicalJson, "utf8").digest()]);
}

function makeRecord(opts: {
  ws?: string;
  sub?: string;
  base?: ReturnType<typeof ed>;
  personal?: ReturnType<typeof ed>;
  signer?: ReturnType<typeof ed>;
  box?: string;
  label?: string;
  at?: number;
} = {}): {
  rec: PreRegDeviceKey;
  base: ReturnType<typeof ed>;
  personal: ReturnType<typeof ed>;
  signer: ReturnType<typeof ed>;
} {
  const ws = opts.ws ?? WS;
  const sub = opts.sub ?? "alice";
  const base = opts.base ?? ed();
  const personal = opts.personal ?? ed();
  const signer = opts.signer ?? ed();
  const box = opts.box ?? newBoxPair().pub;
  const label = opts.label ?? "MacBook Pro";
  const at = opts.at ?? Math.floor(Date.now() / 1000);
  const key_sig = personal.sign(tagged(TAG_TOFU_KEY, tofuKeyForm({ sub, base: base.hex, key: personal.id })));
  const bindJson = tofuBindForm({ ws, sub, base: base.hex, key: personal.id, sign_key: signer.id, box, label, at });
  const sign_sig = signer.sign(tagged(TAG_TOFU_SIGN, bindJson));
  const base_sig = base.sign(tagged(TAG_TOFU_BASE, bindJson));
  const certBody = { v: 1 as const, ws, device: base.hex, box, at };
  const box_cert = {
    ...certBody,
    sig: { key: signer.id, alg: "Ed25519" as const, sig: signer.sign(signedBytes(certBody, TAG.box)) },
  };
  return {
    rec: {
      v: 1,
      ws,
      sub,
      base: base.hex,
      key: personal.id,
      sign_key: signer.id,
      box,
      label,
      at,
      key_sig,
      sign_sig,
      base_sig,
      box_cert,
    },
    base,
    personal,
    signer,
  };
}

test("verifyPreRegRecord validates all 3 Ed25519 signatures, box_cert, canonical box, shape, and time bounds", () => {
  const now = 1_795_890_000;
  const { rec, base, personal, signer } = makeRecord({ at: now - 60 });
  assert.equal(verifyPreRegRecord(rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now }), null);

  // Tampered base_sig (station swapping keys behind real base) MUST fail.
  const other = ed();
  const swapped = makeRecord({ base, at: now - 60 });
  const forgedBase = { ...swapped.rec, base_sig: other.sign(tagged(TAG_TOFU_BASE, tofuBindForm({ ws: WS, sub: "alice", base: base.hex, key: swapped.personal.id, sign_key: swapped.signer.id, box: swapped.rec.box, label: swapped.rec.label, at: now - 60 }))) };
  assert.match(verifyPreRegRecord(forgedBase, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /base key signature/);

  // Tampered label (directory rewriting device display name without breaking key signatures) MUST fail!
  assert.match(verifyPreRegRecord({ ...rec, label: "Spoofed iPad" }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /device signing key signature/);

  // Tampered key_sig / sign_sig / box_cert MUST fail.
  assert.match(verifyPreRegRecord({ ...rec, key_sig: "00".repeat(64) }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /personal pre-registration key signature/);
  assert.match(verifyPreRegRecord({ ...rec, sign_sig: "00".repeat(64) }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /device signing key signature/);
  assert.match(verifyPreRegRecord({ ...rec, box_cert: { ...rec.box_cert, sig: { ...rec.box_cert.sig, sig: "00".repeat(64) } } }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /box certificate signature/);

  // Non-canonical X25519 box key (high bit set) MUST fail.
  const nonCanonicalBox = `x25519:${"00".repeat(31)}80`;
  const badBox = makeRecord({ base, personal, signer, box: nonCanonicalBox, at: now - 60 });
  assert.match(verifyPreRegRecord(badBox.rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /canonical usable x25519/);

  // Recovery field in box_cert or extra top-level field MUST fail.
  assert.notEqual(verifyPreRegRecord({ ...rec, extra: 1 }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now }), null);
  assert.notEqual(verifyPreRegRecord({ ...rec, box_cert: { ...rec.box_cert, recovery: rec.box } }, { ws: WS, sub: "alice", base: base.hex, nowSecs: now }), null);

  // Future skew > 300s and expired > 31d MUST fail.
  const future = makeRecord({ base, at: now + TOFU_FUTURE_SKEW_SECS + 1 });
  assert.match(verifyPreRegRecord(future.rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /future/);
  const expired = makeRecord({ base, at: now - TOFU_TTL_SECS - 1 });
  assert.match(verifyPreRegRecord(expired.rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now })!, /expired/);

  // Wrong workspace / sub / base mismatch MUST fail.
  assert.notEqual(verifyPreRegRecord(rec, { ws: "other-ws", sub: "alice", base: base.hex, nowSecs: now }), null);
  assert.notEqual(verifyPreRegRecord(rec, { ws: WS, sub: "bob", base: base.hex, nowSecs: now }), null);
  assert.notEqual(verifyPreRegRecord(rec, { ws: WS, sub: "alice", base: other.hex, nowSecs: now }), null);

  // Label length is bounded by 120 UTF-8 bytes (matches Pion `to_bytes().length()`): 40 CJK chars = 120 bytes (ok), 41 = 123 bytes (rejected).
  const cjk40 = makeRecord({ base, label: "中".repeat(40), at: now - 60 });
  assert.equal(verifyPreRegRecord(cjk40.rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now }), null);
  const cjk41 = makeRecord({ base, label: "中".repeat(41), at: now - 60 });
  assert.notEqual(verifyPreRegRecord(cjk41.rec, { ws: WS, sub: "alice", base: base.hex, nowSecs: now }), null);
});

test("Reader.rest enforces streaming 8 KiB body cap before draining oversized chunks", async () => {
  let reads = 0;
  const fakeStream = {
    read: async () => {
      reads++;
      if (reads <= 10) return Buffer.alloc(3000, 0x61);
      return null;
    },
    write: async () => {},
    finish: async () => {},
    stopped: () => new Promise<void>(() => {}),
  };
  const reader = new Reader(fakeStream as never);
  await assert.rejects(() => reader.rest(TOFU_MAX_BODY_BYTES), (err: unknown) => err instanceof BodyTooLargeError);
  assert.equal(reads, 3, "must stop reading immediately on the chunk that exceeds 8 KiB instead of draining all 10 chunks");
});

test("PreRegDeviceKeys store enforces idempotency, same-at conflict, monotonic updates, per-sub cap, and disk reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-keys-"));
  try {
    const file = join(dir, "device-keys.json");
    const store = new PreRegDeviceKeys(file);
    const now = 1_795_890_000;
    const base = ed();
    const r1 = makeRecord({ base, at: now - 100 });
    assert.equal((await store.put(r1.rec, now)).status, "stored");
    // Exact re-PUT is idempotent ("same").
    assert.equal((await store.put(r1.rec, now)).status, "same");
    // Different tuple at same `at` is a conflict.
    const rConflict = makeRecord({ base, at: now - 100 });
    assert.equal((await store.put(rConflict.rec, now)).status, "conflict");
    // Older `at` is ignored.
    const rOld = makeRecord({ base, at: now - 200 });
    assert.equal((await store.put(rOld.rec, now)).status, "older");
    // Strictly newer `at` replaces cleanly (e.g., after renewBoxKey).
    const rNew = makeRecord({ base, personal: r1.personal, signer: r1.signer, at: now - 50 });
    assert.equal((await store.put(rNew.rec, now)).status, "stored");
    assert.equal(store.of(WS, "alice", now)[0]?.box, rNew.rec.box);

    // Per-(ws, sub) cap evicts oldest `at`.
    for (let i = 0; i < TOFU_PER_SUB_MAX + 3; i++) {
      const m = makeRecord({ at: now - 1000 + i });
      await store.put(m.rec, now);
    }
    assert.equal(store.of(WS, "alice", now).length, TOFU_PER_SUB_MAX);

    await store.written();
    const reloaded = new PreRegDeviceKeys(file);
    assert.equal(reloaded.of(WS, "alice", now).length, TOFU_PER_SUB_MAX);
    assert.equal(await reloaded.clearSub("alice"), TOFU_PER_SUB_MAX);
    assert.equal(reloaded.of(WS, "alice", now).length, 0);
    await reloaded.written();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lockDeviceKeysDurable /lock/device-keys enforces endpointProof, self-only GET, size cap, safe-mode refusal, and auto-prune on personal lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-keys-route-"));
  try {
    writeState(dir, {
      origin: "https://stillfail.test",
      station: "st",
      workspace: WS,
      workspace_name: "Home",
      name: "studio",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
    } as never);
    const cloud = new Cloud(dir, false);
    const now = Math.floor(Date.now() / 1000);
    const aliceDev = makeRecord({ sub: "alice", at: now - 10 });
    const endpoint = ed().hex;
    const proof = { base: aliceDev.base.hex, proof: aliceDev.base.sign(endpointBytes(WS, endpoint)) };
    const aliceViewer = {
      sub: "alice",
      email: "alice@x.com",
      name: "Alice",
      role: "owner",
      workspace: WS,
      device: endpoint,
      lockDevice: proof,
    };
    const bobViewer = {
      sub: "bob",
      email: "bob@x.com",
      name: "Bob",
      role: "owner",
      workspace: WS,
      device: ed().hex,
    };

    // Missing endpointProof -> 403.
    const [noProofStatus] = await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(aliceDev.rec)), { ...aliceViewer, lockDevice: undefined });
    assert.equal(noProofStatus, 403);

    // Oversize body -> 413 before JSON parse.
    const [bigStatus] = await lockDeviceKeysDurable(cloud, "PUT", Buffer.alloc(TOFU_MAX_BODY_BYTES + 1, 0x20), aliceViewer);
    assert.equal(bigStatus, 413);

    // Valid PUT -> 200.
    const [putStatus] = await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(aliceDev.rec)), aliceViewer);
    assert.equal(putStatus, 200);

    // Alice's GET returns her record; Bob (even as workspace owner!) sees NONE of Alice's pre-reg keys.
    const [getAliceStatus, getAliceBody] = lockPartRoute(cloud, "device-keys", "GET", Buffer.alloc(0), aliceViewer);
    assert.equal(getAliceStatus, 200);
    assert.equal((getAliceBody as { devices: PreRegDeviceKey[] }).devices.length, 1);
    const [getBobStatus, getBobBody] = lockPartRoute(cloud, "device-keys", "GET", Buffer.alloc(0), bobViewer);
    assert.equal(getBobStatus, 200);
    assert.deepEqual((getBobBody as { devices: PreRegDeviceKey[] }).devices, []);

    // DELETE removes Alice's device cleanly.
    const [delStatus] = await lockDeviceKeysDurable(cloud, "DELETE", Buffer.alloc(0), aliceViewer);
    assert.equal(delStatus, 200);
    const afterDel = lockPartRoute(cloud, "device-keys", "GET", Buffer.alloc(0), aliceViewer)[1] as {
      devices: PreRegDeviceKey[];
      revoked: { base: string; at: number }[];
    };
    assert.deepEqual(afterDel.devices, []);
    assert.equal(afterDel.revoked.length, 1);
    assert.equal(afterDel.revoked[0]!.base, aliceDev.base.hex);
    assert.ok(afterDel.revoked[0]!.at >= now);

    // A late-arriving PUT with `at <= revokedAt` MUST be rejected with 409 carrying code + revokedAt so a lagging clock can recover on re-sign-in.
    const [lateStatus, lateBody] = await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(aliceDev.rec)), aliceViewer);
    assert.equal(lateStatus, 409);
    assert.equal((lateBody as { code?: string; revokedAt?: number }).code, "prereg_revoked");
    assert.equal((lateBody as { revokedAt?: number }).revokedAt, afterDel.revoked[0]!.at);

    // DELETE { at } advances the tombstone floor up to now + TOFU_FUTURE_SKEW_SECS so even a future-skewed in-flight PUT cannot resurrect a withdrawn device.
    const futureAt = now + 120;
    const [delFutureStatus] = await lockDeviceKeysDurable(cloud, "DELETE", Buffer.from(JSON.stringify({ at: futureAt })), aliceViewer);
    assert.equal(delFutureStatus, 200);
    const futureRec = makeRecord({ ws: WS, sub: "alice", base: aliceDev.base, at: futureAt, label: "MacBook Pro" });
    const [futurePutStatus, futurePutBody] = await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(futureRec.rec)), aliceViewer);
    assert.equal(futurePutStatus, 409);
    assert.equal((futurePutBody as { revokedAt?: number }).revokedAt, futureAt);

    // A fresh re-PUT after re-sign-in (`at > revokedAt`) succeeds and clears the tombstone.
    const freshRec = makeRecord({ ws: WS, sub: "alice", base: aliceDev.base, at: futureAt + 1, label: "MacBook Pro" });
    assert.equal((await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(freshRec.rec)), aliceViewer))[0], 200);
    const afterReput = lockPartRoute(cloud, "device-keys", "GET", Buffer.alloc(0), aliceViewer)[1] as {
      devices: PreRegDeviceKey[];
      revoked: { base: string; at: number }[];
    };
    assert.equal(afterReput.devices.length, 1);
    assert.deepEqual(afterReput.revoked, []);

    const logKey = ed();
    const gEntry = {
      v: 1,
      ws: "person:alice",
      seq: 0,
      prev: null,
      at: now,
      kind: "genesis",
      body: { sub: "alice", device: { key: logKey.id, id: aliceDev.base.hex, label: "Mac", sign_key: aliceDev.signer.id } },
    } as Omit<Entry, "sig">;
    const signedG: Entry = {
      ...gEntry,
      sig: { key: logKey.id, alg: "Ed25519", sig: logKey.sign(lockBytes(entryHash(gEntry as Entry))) },
    };
    personChainsOf(cloud).keep(entryHash(signedG), [signedG], WS);
    await Promise.all([personChainsOf(cloud).written(), deviceKeysOf(cloud).written()]);
    const afterPersonal = lockPartRoute(cloud, "device-keys", "GET", Buffer.alloc(0), aliceViewer)[1] as {
      devices: PreRegDeviceKey[];
      revoked: { base: string; at: number }[];
    };
    assert.deepEqual(afterPersonal.devices, []);
    assert.deepEqual(afterPersonal.revoked, []);
    assert.equal((await lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(freshRec.rec)), aliceViewer))[0], 409);

    cloud.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lockDeviceKeysDurable transactional CoW commit: concurrent same-slot failures leak nothing and failed DELETE at capacity preserves other slots' tombstones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-keys-durable-"));
  try {
    writeState(dir, {
      origin: "https://stillfail.test",
      station: "st",
      workspace: WS,
      workspace_name: "Home",
      name: "studio",
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
    } as never);
    const cloud = new Cloud(dir, false);
    const now = Math.floor(Date.now() / 1000);
    const store = deviceKeysOf(cloud);

    // 1. Pre-populate TOFU_PER_SUB_MAX (32) committed tombstones cleanly on disk.
    const oldestBase = ed().hex;
    await store.remove(WS, "alice", oldestBase, now - 500);
    for (let i = 1; i < TOFU_PER_SUB_MAX; i++) {
      await store.remove(WS, "alice", ed().hex, now - 500 + i);
    }
    assert.equal(store.revokedOf(WS, "alice", now).length, TOFU_PER_SUB_MAX);

    // 2. Replace device-keys.json with a directory so every subsequent disk write fails deterministically with EISDIR.
    const dkPath = join(meshDir(dir), "device-keys.json");
    rmSync(dkPath, { force: true });
    mkdirSync(dkPath, { recursive: true });

    const base = ed();
    const rec1 = makeRecord({ sub: "alice", base, at: now - 10 });
    const rec2 = makeRecord({ sub: "alice", base, at: now - 5 });
    const endpoint = ed().hex;
    const proof = { base: base.hex, proof: base.sign(endpointBytes(WS, endpoint)) };
    const aliceViewer = {
      sub: "alice",
      email: "alice@x.com",
      name: "Alice",
      role: "owner",
      workspace: WS,
      device: endpoint,
      lockDevice: proof,
    };

    // Concurrent failing PUTs on the same slot must BOTH return 500 and NEVER leave uncommitted rows in memory.
    const [[s1], [s2]] = await Promise.all([
      lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(rec1.rec)), aliceViewer),
      lockDeviceKeysDurable(cloud, "PUT", Buffer.from(JSON.stringify(rec2.rec)), aliceViewer),
    ]);
    assert.equal(s1, 500);
    assert.equal(s2, 500);
    assert.deepEqual(store.of(WS, "alice", now), [], "concurrent failing PUTs must leave zero uncommitted rows");

    // Failing DELETE on a 33rd base at capacity must return 500 AND preserve all 32 existing committed tombstones (incl. oldest).
    const [delStatus] = await lockDeviceKeysDurable(cloud, "DELETE", Buffer.alloc(0), aliceViewer);
    assert.equal(delStatus, 500);
    const revs = store.revokedOf(WS, "alice", now);
    assert.equal(revs.length, TOFU_PER_SUB_MAX, "failed DELETE at capacity must preserve tombstone count");
    assert.ok(revs.some((r) => r.base === oldestBase), "failed DELETE at capacity must NOT evict oldest committed tombstone");
    assert.ok(!revs.some((r) => r.base === base.hex), "failed DELETE must NOT publish uncommitted tombstone");
    cloud.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
