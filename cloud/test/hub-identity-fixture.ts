import { createHash, randomBytes } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { HUB_SERVICE_JWT_TYP } from "../src/hub-identity.ts";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function sha256B64UrlSync(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("base64url");
}

export interface MockHubKey {
  kid: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
}

export function makeHubIdentityKey(): MockHubKey {
  const { publicKey, secretKey } = ml_dsa87.keygen(randomBytes(32));
  const kid = "hub-id-" + createHash("sha256").update(publicKey).digest("hex").slice(0, 12);
  return { kid, publicKey, secretKey, publicKeyB64: b64url(publicKey) };
}

export function hubIdentityPayload(keys: MockHubKey[]): string {
  return JSON.stringify({
    keys: keys.map((k) => ({
      kid: k.kid,
      alg: "ML-DSA-87",
      use: "sig",
      public_key: k.publicKeyB64,
    })),
  });
}

export function signHubServiceJwt(
  key: MockHubKey,
  options: {
    aud: string;
    htm: "POST";
    htu: "/v1/hub/load" | "/v1/hub/wake";
    body: string;
    now: number;
    iat?: number;
    exp?: number;
    jti?: string;
    iss?: string;
    kid?: string;
    bsh?: string;
  },
): string {
  const iat = options.iat ?? options.now;
  const exp = options.exp ?? iat + 60;
  const header = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        alg: "ML-DSA-87",
        typ: HUB_SERVICE_JWT_TYP,
        kid: options.kid ?? key.kid,
      }),
    ),
  );
  const payload = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: options.iss ?? "monoid-hub",
        aud: options.aud,
        iat,
        exp,
        jti: options.jti ?? randomBytes(16).toString("base64url"),
        htm: options.htm,
        htu: options.htu,
        bsh: options.bsh ?? sha256B64UrlSync(options.body),
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const sig = ml_dsa87.sign(new TextEncoder().encode(signingInput), key.secretKey);
  return `${signingInput}.${b64url(sig)}`;
}
