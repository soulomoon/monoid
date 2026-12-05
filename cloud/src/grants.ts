// A member's credential: what lets a device into its workspace's stations. An Ed25519-signed JWT naming the account,
// the workspace, its role there, the device's key and the sign-in session it was asked for with. Stations verify it
// offline with the public key they pinned when they enrolled (and check the device against the iroh connection's
// peer), so once a device has one it reaches its stations without still.fail cloud — on a LAN, or with the cloud down —
// until it runs out. It lasts MEMBER_TTL_SEC and a device asks for a new one each day it can; what is revoked
// meanwhile (a member removed, a role changed, a session signed out) stations learn from still.fail cloud (directory.ts).
// Stations accept both generations of issuer/type. Newly issued credentials use stillfail; already issued
// credentials remain valid until expiry or revocation.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { importJWK, SignJWT, type JWK } from "jose";
import { nowSeconds } from "./auth";
import type { Env } from "./env";

export const MEMBER_TTL_SEC = 30 * 24 * 60 * 60;
export const CREDENTIAL_ISSUER = "stillfail-cloud";

export interface MemberClaims {
  sub: string;
  email: string;
  name: string;
  ws: string;
  role: string;
  /** The client's iroh public key (hex). */
  device: string;
  /** The sign-in session it was asked for with: signing that session out revokes it. */
  sid: string;
}

function privateJwk(env: Env): JWK & { kid: string } {
  const jwk = JSON.parse(env.GRANT_SIGNING_JWK) as JWK & { kid?: string };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.d || !jwk.x) throw new Error("grant key misconfigured");
  return { ...jwk, kid: jwk.kid ?? "grant-1" };
}

/** The public half, as stations fetch it. */
export function grantKeys(env: Env): { keys: JWK[] } {
  const { d: _secret, ...rest } = privateJwk(env);
  return { keys: [{ ...rest, alg: "EdDSA", use: "sig" }] };
}

export async function signCredential(env: Env, claims: MemberClaims): Promise<{ credential: string; issued_at: number; expires_at: number }> {
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const now = nowSeconds();
  const expires = now + MEMBER_TTL_SEC;
  const { sub, ...rest } = claims;
  const credential = await new SignJWT(rest)
    .setProtectedHeader({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setSubject(sub)
    .setIssuedAt(now)
    .setExpirationTime(expires)
    .sign(key);
  return { credential, issued_at: now, expires_at: expires };
}

/**
 * A relay token: what still.fail's own relays (the Cloudflare container's iroh-relay and those on machines of their own)
 * ask a client for before carrying its packets, when their `access.signed_token` is on (relay-entrypoint.sh,
 * docs/operations.md). Signed with the credentials' key under a type of its own (a relay token is never a member's
 * credential, nor the other way round), naming the endpoint it is for, which the relay checks against the key its
 * handshake proved: a token copied off one endpoint is of no use to another. Given to signed-in devices with their
 * credential and to enrolled stations on their presence socket; `acc` / `st` say whose it is, for a relay's quotas
 * or a revocation later (none yet).
 */
export const RELAY_TOKEN_TYPE = "stillfail-relay+jwt";
export const RELAY_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;

export async function signRelayToken(env: Env, endpoint: string, whose: { acc: string } | { st: string }): Promise<{ token: string; expires_at: number }> {
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const now = nowSeconds();
  const expires = now + RELAY_TOKEN_TTL_SEC;
  const token = await new SignJWT({ ...whose })
    .setProtectedHeader({ alg: "EdDSA", typ: RELAY_TOKEN_TYPE, kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setSubject(endpoint)
    .setIssuedAt(now)
    .setExpirationTime(expires)
    .sign(key);
  return { token, expires_at: expires };
}

/** A station's relay token as a frame of its presence socket: `{ type: "relay_token", token, expires_at }`, which a
 * station from before it ignores (station.ts, and directory/sockets.ts where the sockets are the Directory's). */
export async function relayTokenFrame(env: Env, station: string): Promise<string> {
  const { token, expires_at } = await signRelayToken(env, station, { st: station });
  return JSON.stringify({ type: "relay_token", token, expires_at });
}

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
export const validKeyHex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Whether the signature is over any of `messages` (the ways one may read: compat.ts signedMessages). */
export async function verifyAnySignature(publicHex: string, signatureHex: string, messages: string[]): Promise<boolean> {
  for (const message of messages) if (await verifyKeySignature(publicHex, signatureHex, message)) return true;
  return false;
}

/** Checks an Ed25519 signature made with an iroh key over `message`. */
export async function verifyKeySignature(publicHex: string, signatureHex: string, message: string): Promise<boolean> {
  if (!validKeyHex(publicHex) || !/^[0-9a-f]{128}$/.test(signatureHex)) return false;
  const key = await crypto.subtle.importKey("raw", hexBytes(publicHex), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, hexBytes(signatureHex), new TextEncoder().encode(message));
}

// ── Post-quantum ML-DSA-87 Monoid Hub JWT (`monoid-hub+jwt`) ──

export const HUB_JWT_TYPE = "monoid-hub+jwt";
export const HUB_JWT_TTL_SEC = 12 * 60 * 60;
export const HUB_WS_PATH = "/v1/hub/ws";

export interface HubJwtClaims {
  role: "station" | "client";
  sub: string;
  account?: string;
  readOnly?: boolean;
  workspaces: string[];
  admin_workspaces?: string[];
  /** Lowercase 64-hex SHA-256 of the holder's raw 2592-byte ML-DSA-87 public key. */
  pk_sha256: string;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generates a fresh 32-byte FIPS 204 ML-DSA-87 signing seed (base64url) dynamically inside Directory storage. */
export function generateHubSigningSeed(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

function hubKeyPairFromSeed(seedB64: string): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = b64urlDecode(seedB64.trim());
  if (seed.length !== 32) throw new Error("Hub ML-DSA-87 seed must be 32 bytes base64url");
  return ml_dsa87.keygen(seed);
}

/** Base64url raw 2592-byte ML-DSA-87 public key derived from a 32-byte seed. */
export function hubPublicKeyFromSeed(seedB64: string): string {
  return b64urlEncode(hubKeyPairFromSeed(seedB64).publicKey);
}

/** Normalizes a Hub WebSocket URL (`wss://.../v1/hub/ws`; `ws://`/`http://` allowed on loopback only), matching Station & Client `hubUrl`. */
export function normalizeHubUrl(raw: unknown, _allowInsecure = false): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  const host = parsed.hostname.toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol === "http:") {
    if (!loopback) return null;
    parsed.protocol = "ws:";
  } else if (parsed.protocol === "ws:") {
    if (!loopback) return null;
  } else if (parsed.protocol !== "wss:") {
    return null;
  }
  if (!parsed.hostname) return null;
  if (parsed.pathname === "" || parsed.pathname === "/") parsed.pathname = HUB_WS_PATH;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** Signs a pure post-quantum FIPS 204 ML-DSA-87 `monoid-hub+jwt` (zero Ed25519/ECC/RSA). */
export function signHubJwtWithSeed(seedB64: string, claims: HubJwtClaims, kid?: string): { token: string; expires_at: number } {
  const kp = hubKeyPairFromSeed(seedB64);
  const now = nowSeconds();
  const exp = now + HUB_JWT_TTL_SEC;
  const enc = new TextEncoder();
  const head = b64urlEncode(enc.encode(JSON.stringify({ alg: "ML-DSA-87", typ: HUB_JWT_TYPE, ...(kid ? { kid } : {}) })));
  const body = b64urlEncode(
    enc.encode(
      JSON.stringify({
        iss: CREDENTIAL_ISSUER,
        role: claims.role,
        sub: claims.sub,
        ...(claims.account !== undefined ? { account: claims.account } : {}),
        ...(claims.readOnly !== undefined ? { readOnly: claims.readOnly } : {}),
        workspaces: claims.workspaces,
        ...(claims.admin_workspaces !== undefined ? { admin_workspaces: claims.admin_workspaces } : {}),
        pk_sha256: claims.pk_sha256,
        iat: now,
        exp,
      }),
    ),
  );
  const sig = ml_dsa87.sign(enc.encode(`${head}.${body}`), kp.secretKey);
  return { token: `${head}.${body}.${b64urlEncode(sig)}`, expires_at: exp };
}
