import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  GRANT_MLDSA87_ALG,
  GRANT_MLDSA87_KID,
  GRANT_MLDSA87_KTY,
  MLDSA87_ALG,
  MLDSA87_SIG_B64URL_LEN,
  MLDSA87_SPKI_PREFIX_HEX,
  decodeBase64UrlStrict,
  encodeBase64Url,
  formatMlDsa87KeyId,
  isMlDsa87SigEncoding,
  parseMlDsa87KeyId,
} from "../../shared/pq-sig.ts";
import { entryHash, signedBytes, type Entry } from "../../shared/lock.ts";
import { grantKeys, signCredential } from "../src/grants";
import { harness } from "./harness.ts";

const DET_SEED = (() => {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = 0x30 + i;
  return b;
})();

function makeTestEnv() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return {
    GRANT_SIGNING_JWK: JSON.stringify({ ...jwk, kid: "grant-ed-1" }),
    GRANT_MLDSA87_SEED: encodeBase64Url(DET_SEED),
  } as any;
}

describe("Cloud PQ grants & workerd ML-DSA-87 locks", () => {
  it("publishes AKP JWK alongside OKP, caches public key, and verifies opt-in ML-DSA-87 member credentials", async () => {
    const env = makeTestEnv();
    const jwks = grantKeys(env);
    assert.equal(jwks.keys.length, 2);
    const pqJwk = jwks.keys[1] as { kty: string; alg: string; kid: string; pub: string };
    assert.equal(pqJwk.kty, GRANT_MLDSA87_KTY);
    assert.equal(pqJwk.alg, GRANT_MLDSA87_ALG);
    assert.equal(pqJwk.kid, GRANT_MLDSA87_KID);
    assert.equal(pqJwk.pub.length, 3456);
    // Repeated grantKeys() hits the isolate public-key cache and returns the identical AKP JWK
    assert.deepEqual(grantKeys(env).keys[1], pqJwk);

    const claims = {
      sub: "u_lin",
      email: "lin@example.com",
      name: "Lin",
      ws: "ws_pq",
      role: "owner",
      device: "a".repeat(64),
      sid: "sid_1",
    };

    // Default remains EdDSA (zero breaking change)
    const edCred = await signCredential(env, claims);
    const edParts = edCred.credential.split(".");
    assert.equal(edParts.length, 3);
    const edHeader = JSON.parse(Buffer.from(decodeBase64UrlStrict(edParts[0]!)!).toString("utf8")) as { alg: string; kid: string };
    assert.equal(edHeader.alg, "EdDSA");
    const edKey = createPublicKey({ key: jwks.keys[0] as any, format: "jwk" });
    assert.equal(
      verify(null, Buffer.from(`${edParts[0]}.${edParts[1]}`), edKey, Buffer.from(decodeBase64UrlStrict(edParts[2]!)!)),
      true,
    );

    // Opt-in ML-DSA-87 member credential signed by @noble/post-quantum verifies via Node OpenSSL 3.5 SPKI
    const pqCred = await signCredential(env, claims, GRANT_MLDSA87_ALG);
    const parts = pqCred.credential.split(".");
    assert.equal(parts.length, 3);
    assert.equal(parts[2]!.length, MLDSA87_SIG_B64URL_LEN);
    assert.equal(isMlDsa87SigEncoding(parts[2]!), true);
    const pqHeader = JSON.parse(Buffer.from(decodeBase64UrlStrict(parts[0]!)!).toString("utf8")) as { alg: string; kid: string };
    assert.equal(pqHeader.alg, GRANT_MLDSA87_ALG);
    assert.equal(pqHeader.kid, GRANT_MLDSA87_KID);
    const pqClaims = JSON.parse(Buffer.from(decodeBase64UrlStrict(parts[1]!)!).toString("utf8")) as { sub: string; role: string };
    assert.equal(pqClaims.sub, "u_lin");
    assert.equal(pqClaims.role, "owner");
    const spkiDer = Buffer.concat([Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex"), Buffer.from(decodeBase64UrlStrict(pqJwk.pub)!)]);
    const pqPubKey = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    assert.equal(
      verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), pqPubKey, Buffer.from(decodeBase64UrlStrict(parts[2]!)!)),
      true,
    );

    // Tampered ML-DSA-87 signature MUST fail
    const tamperedSig = (parts[2]!.startsWith("A") ? "B" : "A") + parts[2]!.slice(1);
    assert.equal(
      verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), pqPubKey, Buffer.from(decodeBase64UrlStrict(tamperedSig)!)),
      false,
    );

    const pqKeyId = `ml-dsa-87:${pqJwk.pub}`;
    assert.ok(parseMlDsa87KeyId(pqKeyId));
    assert.equal(formatMlDsa87KeyId(parseMlDsa87KeyId(pqKeyId)!), pqKeyId);
  });

  it("verifies ML-DSA-87 workspace lock and personal lock entries live inside Cloudflare workerd", async () => {
    const h = await harness();
    const kp = ml_dsa87.keygen(DET_SEED);
    try {
      const pqKeyId = formatMlDsa87KeyId(kp.publicKey);
      const lin = h.as(await h.login("lin"));
      const me = ((await (await lin("GET", "/v1/me")).json()) as { user: { sub: string; email: string } }).user;
      const ws = ((await (await lin("POST", "/v1/workspaces", { name: "PQ Home" })).json()) as { id: string }).id;

      // 1. Workspace lock genesis signed by ML-DSA-87
      const wsBase = {
        v: 1 as const,
        ws,
        seq: 0,
        prev: null,
        at: h.now(),
        kind: "genesis" as const,
        body: {
          owner: me.sub,
          origins: [h.origin],
          rp_id: new URL(h.origin).hostname,
          cloud_keys: null,
          members: [{ sub: me.sub, email: me.email, role: "owner" }],
          devices: [{ id: "cd".repeat(32), sub: me.sub, kind: "app", label: "PQ Mac", sign_key: pqKeyId }],
          passkeys: [],
          stations: [],
          gateways: [],
        },
      };
      const wsHash = entryHash(wsBase as unknown as Entry);
      const wsSig = encodeBase64Url(ml_dsa87.sign(signedBytes(wsHash), kp.secretKey));
      const wsEntry = { ...wsBase, sig: { key: pqKeyId, alg: MLDSA87_ALG, sig: wsSig } };
      const wsBadEntry = {
        ...wsBase,
        sig: { key: pqKeyId, alg: MLDSA87_ALG, sig: (wsSig.startsWith("A") ? "B" : "A") + wsSig.slice(1) },
      };

      assert.equal((await lin("POST", `/v1/workspaces/${ws}/lock`, { entries: [wsBadEntry] })).status, 409);
      const wsRes = await lin("POST", `/v1/workspaces/${ws}/lock`, { entries: [wsEntry] });
      assert.equal(wsRes.status, 200);
      const wsLock = (await (await lin("GET", `/v1/workspaces/${ws}/lock`)).json()) as { entries: unknown[]; head: { seq: number; hash: string } };
      assert.equal(wsLock.head.seq, 0);
      assert.equal(wsLock.head.hash, wsHash);
      assert.equal(wsLock.entries.length, 1);

      // 2. Personal lock genesis signed by ML-DSA-87 (~13.4 KB, proves MAX_ENTRY >= 16384 + workerd DO persistence)
      const pBase = {
        v: 1 as const,
        ws: `person:${me.sub}`,
        seq: 0,
        prev: null,
        at: h.now(),
        kind: "genesis" as const,
        body: {
          sub: me.sub,
          device: { key: pqKeyId, id: "ef".repeat(32), label: "PQ Phone" },
        },
      };
      const pHash = entryHash(pBase as unknown as Entry);
      const pSig = encodeBase64Url(ml_dsa87.sign(signedBytes(pHash), kp.secretKey));
      const pEntry = { ...pBase, sig: { key: pqKeyId, alg: MLDSA87_ALG, sig: pSig } };
      assert.ok(JSON.stringify(pEntry).length > 10_000, "ML-DSA-87 personal-lock entry must exceed legacy 4096-byte cap");
      const pBadEntry = {
        ...pBase,
        sig: { key: pqKeyId, alg: MLDSA87_ALG, sig: (pSig.startsWith("A") ? "B" : "A") + pSig.slice(1) },
      };

      assert.equal((await lin("POST", "/v1/me/personal-lock", { entries: [pBadEntry], cas: true })).status, 409);
      const pRes = await lin("POST", "/v1/me/personal-lock", { entries: [pEntry], cas: true });
      assert.equal(pRes.status, 200);
      const pLock = (await (await lin("GET", "/v1/me/personal-lock")).json()) as { entries: unknown[]; head: { seq: number; hash: string } };
      assert.equal(pLock.head.seq, 0);
      assert.equal(pLock.head.hash, pHash);
      assert.equal(pLock.entries.length, 1);
    } finally {
      kp.secretKey.fill(0);
      await h.close();
    }
  });
});
