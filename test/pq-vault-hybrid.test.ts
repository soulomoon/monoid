import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HYBRID_BOX_KEY_LEN,
  HYBRID_BOX_PRIV_BYTES,
  HYBRID_BOX_PUB_BYTES,
  decodeBase64UrlStrict,
  encodeBase64Url,
  isBoxKeyShape,
  isValidMlKem768EkEncoding,
  parseBoxKey,
} from "../shared/box-keys.ts";
// @ts-expect-error -- untyped Pion Wasm rules wrapper
import * as pionRules from "../pion/rules/js/rules-wasm.mjs";
import * as stSeal from "../station/src/secret-run/seal.ts";
import * as coreVault from "../client/core-ts/src/vault/crypto.ts";
import * as corePw from "../client/core-ts/src/passwords/crypto.ts";

const DET_PRIV = (() => {
  const b = new Uint8Array(HYBRID_BOX_PRIV_BYTES);
  for (let i = 0; i < 32; i++) b[i] = 0xa0 + i;
  for (let i = 0; i < 64; i++) b[32 + i] = i + 1;
  return b;
})();
const DET_EPH = new Uint8Array(32).fill(0x11);
const DET_COINS = new Uint8Array(32).fill(0x42);
const DET_PLAIN = new TextEncoder().encode("post-quantum-vault-secret-2026");
const DET_VCTX = "stillfail-vault-key/1\x00ws1\x00v_01HZZZZZZZZZZZZZZZZZZZZZZZ\x000";
const DET_PCTX = corePw.passwordGrantContext("ws1", "req-pq-1");

describe("PQ Vault & Password-Manager Hybrid Boxes (X25519 + ML-KEM-768)", () => {
  it("matches deterministic cross-runtime vectors across Node OpenSSL 3.5 and @noble/post-quantum", () => {
    const pubNode = stSeal.boxPublic(DET_PRIV);
    const pubCore = coreVault.boxPublic(DET_PRIV);
    assert.equal(pubNode, pubCore);
    assert.equal(pubNode.length, HYBRID_BOX_KEY_LEN);
    assert.ok(pubNode.startsWith("x25519-mlkem768:YFpyXSpK3-6xop4X7dYhwbdZPujNvESs"));
    assert.ok(pubNode.endsWith("sc_POhjBKBlOpkng"));
    assert.equal(stSeal.usableBoxKey(pubNode), true);
    assert.equal(coreVault.usableBoxKey(pubNode), true);
    assert.equal(isBoxKeyShape(pubNode), true);

    const parsed = parseBoxKey(pubNode);
    assert.ok(parsed && parsed.alg === "x25519-mlkem768");
    assert.equal(parsed.x25519.length, 32);
    assert.equal(parsed.mlkem768.length, 1184);
    assert.equal(isValidMlKem768EkEncoding(parsed.mlkem768), true);

    // Core deterministic seal -> Node and Core open identically
    const vSeal = coreVault.sealWith(pubNode, DET_PLAIN, DET_VCTX, DET_EPH, DET_COINS);
    assert.equal(vSeal.length, 1555);
    assert.deepEqual(stSeal.openSeal(DET_PRIV, vSeal, DET_VCTX), DET_PLAIN);
    assert.deepEqual(coreVault.openSeal(DET_PRIV, vSeal, DET_VCTX), DET_PLAIN);

    // Node random encapsulation -> Core and Node open identically
    const nodeSeal = stSeal.seal(pubNode, DET_PLAIN, DET_VCTX);
    assert.deepEqual(coreVault.openSeal(DET_PRIV, nodeSeal, DET_VCTX), DET_PLAIN);
    assert.deepEqual(stSeal.openSeal(DET_PRIV, nodeSeal, DET_VCTX), DET_PLAIN);

    // Password-manager domain separation
    const pSeal = corePw.sealPasswordSecret(pubNode, DET_PLAIN, DET_PCTX, DET_EPH, DET_COINS);
    assert.equal(pSeal.length, 1555);
    assert.notEqual(pSeal, vSeal);
    assert.deepEqual(stSeal.openSeal(DET_PRIV, pSeal, DET_PCTX, corePw.PASSWORD_SEAL_INFO), DET_PLAIN);
    assert.throws(() => stSeal.openSeal(DET_PRIV, pSeal, DET_PCTX, stSeal.SEAL_INFO));
    assert.throws(() => coreVault.openSeal(DET_PRIV, pSeal, DET_PCTX));
  });

  it("rejects adversarial tampering across ephemeral key, KEM ciphertext, AEAD tag, context, and malformed keys", () => {
    const pair = stSeal.newHybridBoxPair();
    const sealed = stSeal.seal(pair.pub, DET_PLAIN, DET_VCTX);
    const raw = decodeBase64UrlStrict(sealed)!;

    // Flip byte in ephemeral X25519 pub (offset 0), ML-KEM-768 ct (offset 32), AEAD ct (offset 1120), tag (end)
    for (const off of [0, 31, 32, 600, 1119, 1120, raw.length - 1]) {
      const bad = new Uint8Array(raw);
      bad[off] = (bad[off]! ^ 0xff) & 0xff;
      const badStr = encodeBase64Url(bad);
      assert.throws(() => stSeal.openSeal(pair.priv, badStr, DET_VCTX), `Node must reject tamper at offset ${off}`);
      assert.throws(() => coreVault.openSeal(pair.priv, badStr, DET_VCTX), `Core must reject tamper at offset ${off}`);
    }

    // Wrong context AAD
    assert.throws(() => stSeal.openSeal(pair.priv, sealed, `${DET_VCTX}x`));
    assert.throws(() => coreVault.openSeal(pair.priv, sealed, `${DET_VCTX}x`));

    // Classical 32B key cannot open hybrid seal; hybrid 96B key cannot open classical seal
    const classical = stSeal.newBoxPair();
    const classicalSeal = stSeal.seal(classical.pub, DET_PLAIN, DET_VCTX);
    assert.throws(() => stSeal.openSeal(classical.priv, sealed, DET_VCTX));
    assert.throws(() => stSeal.openSeal(pair.priv, classicalSeal, DET_VCTX));
    assert.throws(() => coreVault.openSeal(pair.priv, classicalSeal, DET_VCTX));

    // Non-canonical trailing base64url bits on hybrid key MUST be rejected
    const badLastChar = pair.pub.slice(0, -1) + (pair.pub.endsWith("A") ? "B" : "A");
    if (!["A", "Q", "g", "w"].includes(badLastChar.slice(-1))) {
      assert.equal(parseBoxKey(badLastChar), null);
      assert.equal(stSeal.usableBoxKey(badLastChar), false);
      assert.equal(coreVault.usableBoxKey(badLastChar), false);
    }

    // Invalid FIPS 203 ML-KEM-768 EK (12-bit coeff 0xfff = 4095 >= 3329) MUST be rejected
    const parsed = parseBoxKey(pair.pub)!;
    assert.equal(parsed.alg, "x25519-mlkem768");
    const badRaw = new Uint8Array(HYBRID_BOX_PUB_BYTES);
    badRaw.set(parsed.x25519, 0);
    badRaw.set(parsed.mlkem768, 32);
    badRaw[32] = 0xff;
    badRaw[33] = (badRaw[33]! | 0x0f) & 0xff;
    const badEkKey = `x25519-mlkem768:${encodeBase64Url(badRaw)}`;
    assert.equal(stSeal.usableBoxKey(badEkKey), false);
    assert.equal(coreVault.usableBoxKey(badEkKey), false);
    assert.equal(coreVault.trySealWith(badEkKey, DET_PLAIN, DET_VCTX, DET_EPH), null);

    // Low-order X25519 point inside hybrid key MUST be rejected
    const lowXRaw = new Uint8Array(HYBRID_BOX_PUB_BYTES);
    lowXRaw.set(parsed.mlkem768, 32);
    const lowXKey = `x25519-mlkem768:${encodeBase64Url(lowXRaw)}`;
    assert.equal(stSeal.usableBoxKey(lowXKey), false);
    assert.equal(coreVault.usableBoxKey(lowXKey), false);
  });

  it("accepts hybrid box keys and 1558-char hybrid wrapped/recovery seals in Pion Wasm rules", () => {
    const pub = coreVault.boxPublic(DET_PRIV);
    const dek = new Uint8Array(32).fill(0x77);
    const wrapped = coreVault.sealWith(pub, dek, DET_VCTX, DET_EPH, DET_COINS);
    assert.equal(wrapped.length, 1558);

    const devId = "a".repeat(64);
    const signKey = `ed25519:${"b".repeat(64)}`;
    const lock = {
      ws: "ws1",
      members: new Map([["alice", { sub: "alice", email: "", role: "owner" }]]),
      devices: new Map([
        [devId, { id: devId, sub: "alice", kind: "app", sign_key: signKey, own: true }],
      ]),
      signKeys: new Map([[devId, [signKey]]]),
    };
    const cert = {
      v: 1,
      ws: "ws1",
      device: devId,
      box: pub,
      at: 1000,
      sig: { key: signKey, alg: "Ed25519", sig: "aa" },
    };
    const vault = {
      v: 1,
      ws: "ws1",
      id: "v_01HZZZZZZZZZZZZZZZZZZZZZZZ",
      seq: 0,
      owner: "alice",
      name: "Personal",
      members: ["alice"],
      epoch: 0,
      keys: [{ cert, wrapped }],
      recovery: wrapped,
      at: 1000,
      sig: { key: signKey, alg: "Ed25519", sig: "aa" },
    };
    const alwaysOk = { recordSigValid: () => true };

    assert.equal(pionRules.cert_ok_js(lock, cert, false, alwaysOk), null);
    assert.equal(pionRules.vault_ok_js(lock, null, vault, false, alwaysOk), null);

    // Non-canonical trailing char on hybrid box key MUST be rejected
    const badCert = { ...cert, box: `${pub.slice(0, -1)}B` };
    assert.notEqual(pionRules.cert_ok_js(lock, badCert, false, alwaysOk), null);

    // Wrapped > 2048 chars MUST be rejected
    const hugeVault = { ...vault, keys: [{ cert, wrapped: "A".repeat(2049) }] };
    assert.notEqual(pionRules.vault_ok_js(lock, null, hugeVault, false, alwaysOk), null);
  });

  it("derives deterministic hybrid recovery key pairs from 24-word entropy", () => {
    const ent = new Uint8Array(32).fill(0x55);
    const classical = coreVault.recoveryPair(ent);
    const hybrid = coreVault.hybridRecoveryPair(ent);
    assert.equal(hybrid.priv.length, 96);
    assert.deepEqual(hybrid.priv.subarray(0, 32), classical.priv);
    assert.equal(stSeal.usableBoxKey(hybrid.pub), true);
    assert.deepEqual(coreVault.openSeal(hybrid.priv, stSeal.seal(hybrid.pub, DET_PLAIN, DET_VCTX), DET_VCTX), DET_PLAIN);
  });
});
