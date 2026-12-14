import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
  GRANT_MLDSA87_ALG,
  GRANT_MLDSA87_KID,
  GRANT_MLDSA87_KTY,
  MLDSA87_ALG,
  MLDSA87_KEY_ID_LEN,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIG_B64URL_LEN,
  encodeBase64Url,
  formatMlDsa87KeyId,
  formatMlDsa87Sig,
  isMlDsa87KeyId,
  isMlDsa87SigEncoding,
  parseMlDsa87KeyId,
  parseMlDsa87Sig,
} from "../shared/pq-sig.ts";
import { entryHash, fold, sigValid, signedBytes as lockSignedBytes, validKeyId } from "../shared/lock.ts";
import { STILLFAIL } from "../station/src/cloud/provider.ts";
import { verifyMember } from "../station/src/mesh/credential.ts";
import { sigOver, sigShapeOk, signedBytes as vaultSignedBytes, signedOk } from "../station/src/secret-run/seal.ts";
import { checkLock } from "../client/core-ts/src/vault/lock-check.ts";
import { TAG, signedOk as coreSignedOk } from "../client/core-ts/src/vault/crypto.ts";
// @ts-expect-error -- untyped Pion Wasm rules wrapper
import * as pionRules from "../pion/rules/js/rules-wasm.mjs";

const NODE_KP = generateKeyPairSync("ml-dsa-87");
const NODE_PUB = new Uint8Array(
  NODE_KP.publicKey.export({ format: "der", type: "spki" }).subarray(-MLDSA87_PUBLIC_KEY_BYTES),
);
const NODE_KEY_ID = formatMlDsa87KeyId(NODE_PUB);

function signMlDsa87(msg: Uint8Array): Uint8Array {
  return new Uint8Array(nodeSign(null, Buffer.from(msg), NODE_KP.privateKey));
}

function makeMlDsa87Jwt(payload: Record<string, unknown>): string {
  const header = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ alg: GRANT_MLDSA87_ALG, typ: STILLFAIL.credential.types[0], kid: GRANT_MLDSA87_KID }),
    ),
  );
  const body = encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const input = `${header}.${body}`;
  const sig = formatMlDsa87Sig(signMlDsa87(new TextEncoder().encode(input)));
  return `${input}.${sig}`;
}

describe("PQ Identity: ML-DSA-87 Credentials, Lock Chains, and Vault Records", () => {
  it("validates strict ML-DSA-87 key IDs and signature encodings", () => {
    assert.equal(NODE_KEY_ID.length, MLDSA87_KEY_ID_LEN);
    assert.equal(isMlDsa87KeyId(NODE_KEY_ID), true);
    assert.equal(validKeyId(NODE_KEY_ID), true);
    assert.deepEqual(parseMlDsa87KeyId(NODE_KEY_ID), NODE_PUB);

    const rawSig = signMlDsa87(new TextEncoder().encode("test"));
    const sigStr = formatMlDsa87Sig(rawSig);
    assert.equal(sigStr.length, MLDSA87_SIG_B64URL_LEN);
    assert.equal(isMlDsa87SigEncoding(sigStr), true);
    assert.deepEqual(parseMlDsa87Sig(sigStr), rawSig);

    // Reject non-canonical trailing base64url bits on signature
    const badTrail = sigStr.slice(0, -1) + "B";
    assert.equal(isMlDsa87SigEncoding(badTrail), false);
    assert.equal(parseMlDsa87Sig(badTrail), null);
  });

  it("verifies ML-DSA-87 AKP member credentials in Node station and rejects tampered signatures", () => {
    const jwks = {
      keys: [
        {
          kty: GRANT_MLDSA87_KTY,
          alg: GRANT_MLDSA87_ALG,
          kid: GRANT_MLDSA87_KID,
          pub: encodeBase64Url(NODE_PUB),
        },
      ],
    };
    const now = Math.floor(Date.now() / 1000);
    const token = makeMlDsa87Jwt({
      iss: STILLFAIL.credential.issuers[0],
      sub: "u_lin",
      email: "lin@example.com",
      name: "Lin",
      ws: "ws_pq",
      role: "owner",
      device: "a".repeat(64),
      sid: "sid_1",
      iat: now,
      exp: now + 300,
    });
    const admitted = verifyMember(token, jwks, "ws_pq", "a".repeat(64), []);
    assert.equal(admitted.viewer.sub, "u_lin");
    assert.equal(admitted.viewer.role, "owner");

    const parts = token.split(".");
    const tamperedSig = (parts[2]!.startsWith("A") ? "B" : "A") + parts[2]!.slice(1);
    assert.throws(() => verifyMember(`${parts[0]}.${parts[1]}.${tamperedSig}`, jwks, "ws_pq", "a".repeat(64), []));
  });

  it("folds ML-DSA-87 workspace lock genesis & verifies vault records across Node, Core-TS, and Pion Wasm", () => {
    const devId = "b".repeat(64);
    const body = {
      owner: "u_lin",
      origins: ["https://app.still.fail"],
      rp_id: "app.still.fail",
      cloud_keys: { keys: [] },
      members: [{ sub: "u_lin", email: "lin@example.com", role: "owner" }],
      devices: [{ id: devId, sub: "u_lin", kind: "app", label: "PQ Laptop", sign_key: NODE_KEY_ID }],
      passkeys: [],
      stations: [],
      gateways: [],
    };
    const unsigned = { v: 1 as const, ws: "ws_pq", seq: 0, prev: null, at: 1000, kind: "genesis", body };
    const hash = entryHash(unsigned as any);
    const lockSig = formatMlDsa87Sig(signMlDsa87(lockSignedBytes(hash)));
    const entry = { ...unsigned, sig: { key: NODE_KEY_ID, alg: MLDSA87_ALG, sig: lockSig } };

    // 1. Node shared/lock.ts sigValid & fold (Pion rules)
    assert.equal(sigValid(entry.sig, hash, body.origins, body.rp_id, false), true);
    assert.equal(sigValid(entry.sig, hash, body.origins, body.rp_id, true), false); // never passkey
    const st = fold([entry], 1000);
    assert.equal(st.devices.get(devId)?.sign_key, NODE_KEY_ID);

    // 2. Client core-ts checkLock (@noble/post-quantum verifying Node OpenSSL 3.5 signature!)
    const checked = checkLock([entry as any], 1000);
    assert.equal(checked.devices.get(devId)?.sign_key, NODE_KEY_ID);

    // 3. Vault BoxCert signed with ML-DSA-87 verified by Node, Core-TS, and Pion Wasm rules
    const certBody = {
      v: 1 as const,
      ws: "ws_pq",
      device: devId,
      box: `x25519:${"11".repeat(32)}`,
      at: 1001,
    };
    const certSig = formatMlDsa87Sig(signMlDsa87(vaultSignedBytes(certBody, TAG.box)));
    const cert = { ...certBody, sig: { key: NODE_KEY_ID, alg: MLDSA87_ALG, sig: certSig } };

    assert.equal(sigShapeOk(cert.sig), true);
    assert.equal(signedOk(cert, TAG.box), true);
    assert.equal(coreSignedOk(cert, TAG.box), true);

    const lockView = {
      ws: st.ws,
      members: st.members,
      devices: st.devices,
      signKeys: st.signKeys,
    };
    const rulesCrypto = {
      recordSigValid: (sig: any, tag: string, text: string) =>
        sigOver(sig, Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(text).digest()])),
    };
    assert.equal(pionRules.cert_ok_js(lockView, cert, false, rulesCrypto), null);
  });
});
