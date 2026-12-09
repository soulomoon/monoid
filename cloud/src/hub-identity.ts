// Zero-secret post-quantum ML-DSA-87 (FIPS 204) authentication for Hub -> Cloud requests.
// Cloud derives `<hub_origin>/.well-known/monoid-hub-identity` from the admin-configured
// `hub_config.url`, caches Hub's ML-DSA-87 public keys with a config-version fence, and
// verifies short-lived, request-bound `monoid-hub-service+jwt` bearer tokens on
// `/v1/hub/load` and `/v1/hub/wake`.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { readText } from "./auth";

export const HUB_SERVICE_JWT_ALG = "ML-DSA-87";
export const HUB_SERVICE_JWT_TYP = "monoid-hub-service+jwt";
export const HUB_SERVICE_JWT_ISS = "monoid-hub";
export const HUB_IDENTITY_PATH = "/.well-known/monoid-hub-identity";

const MLDSA87_PUBLIC_KEY_BYTES = 2592;
const MLDSA87_SIGNATURE_BYTES = 4627;
const MAX_JWT_CHARS = 16 * 1024;
const MAX_IDENTITY_DOC_BYTES = 16 * 1024;
const MAX_IDENTITY_KEYS = 8;
const MAX_JWT_LIFETIME_SEC = 120;
const CLOCK_SKEW_SEC = 30;

export interface ParsedHubServiceJwt {
  kid: string;
  jti: string;
  exp: number;
  signingInput: Uint8Array;
  signature: Uint8Array;
}

export function normalizeCloudOrigin(raw: string): string {
  const parsed = URL.parse(raw.trim());
  return parsed ? parsed.origin : raw.trim().replace(/\/+$/, "");
}

/** Extracts an ML-DSA-87 Hub service JWT from Authorization: Bearer (up to 16 KiB; ML-DSA-87 JWTs are ~6.5 KiB). */
export function hubBearerToken(request: Request): string | null {
  const raw = request.headers.get("authorization");
  if (!raw || raw.length > MAX_JWT_CHARS + 7) return null;
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(raw);
  return match?.[1] ?? null;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isIpLiteral(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return /^[\d.]+$/.test(bare) || bare.includes(":");
}

/** Derives the HTTPS (or loopback HTTP in local dev/tests) origin of the configured Hub for identity discovery. */
export function hubIdentityOrigin(hubUrl: string, allowInsecure: boolean): string | null {
  const trimmed = hubUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.username !== "" || parsed.password !== "") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  const loopback = isLoopbackHost(host);
  if (parsed.protocol === "wss:" || parsed.protocol === "https:") {
    parsed.protocol = "https:";
  } else if (parsed.protocol === "ws:" || parsed.protocol === "http:") {
    if (!loopback || !allowInsecure) return null;
    parsed.protocol = "http:";
  } else {
    return null;
  }
  if (loopback) {
    return allowInsecure ? parsed.origin : null;
  }
  // Public-only egress policy: refuse raw IP literals (v4/v6, private/link-local/metadata) and .localhost.
  if (parsed.protocol !== "https:" || !host.includes(".") || isIpLiteral(host) || host.endsWith(".localhost")) {
    return null;
  }
  return parsed.origin;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64urlDecode(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  try {
    const raw = atob(input.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function sha256B64Url(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return b64urlEncode(new Uint8Array(digest));
}

export async function readRequestBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = Number(request.headers.get("content-length"));
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) throw new Error("body_too_large");
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel();
          throw new Error("body_too_large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function parseHubServiceJwt(
  token: string,
  expectedAud: string,
  expectedMethod: string,
  expectedPath: string,
  expectedBsh: string,
  nowSec: number,
): ParsedHubServiceJwt | null {
  if (!token || token.length > MAX_JWT_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [hB64, pB64, sB64] = parts as [string, string, string];
  const hBytes = b64urlDecode(hB64);
  const pBytes = b64urlDecode(pB64);
  const sigBytes = b64urlDecode(sB64);
  if (!hBytes || !pBytes || !sigBytes || sigBytes.byteLength !== MLDSA87_SIGNATURE_BYTES) return null;

  let header: unknown;
  let payload: unknown;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    header = JSON.parse(dec.decode(hBytes));
    payload = JSON.parse(dec.decode(pBytes));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;

  const h = header as Record<string, unknown>;
  const p = payload as Record<string, unknown>;
  if (h.alg !== HUB_SERVICE_JWT_ALG || h.typ !== HUB_SERVICE_JWT_TYP) return null;
  if (typeof h.kid !== "string" || h.kid.length === 0 || h.kid.length > 128) return null;

  if (p.iss !== HUB_SERVICE_JWT_ISS) return null;
  if (typeof p.aud !== "string" || normalizeCloudOrigin(p.aud) !== expectedAud) return null;
  if (p.htm !== expectedMethod || p.htu !== expectedPath || p.bsh !== expectedBsh) return null;
  if (typeof p.jti !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(p.jti)) return null;

  const iat = p.iat;
  const exp = p.exp;
  if (typeof iat !== "number" || !Number.isSafeInteger(iat)) return null;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return null;
  if (exp <= iat || exp - iat > MAX_JWT_LIFETIME_SEC) return null;
  if (iat > nowSec + CLOCK_SKEW_SEC || exp <= nowSec - CLOCK_SKEW_SEC) return null;

  return {
    kid: h.kid,
    jti: p.jti,
    exp,
    signingInput: new TextEncoder().encode(`${hB64}.${pB64}`),
    signature: sigBytes,
  };
}

export function verifyHubServiceJwtSignature(parsed: ParsedHubServiceJwt, publicKeyB64: string): boolean {
  const pubBytes = b64urlDecode(publicKeyB64);
  if (!pubBytes || pubBytes.byteLength !== MLDSA87_PUBLIC_KEY_BYTES) return false;
  try {
    return ml_dsa87.verify(parsed.signature, parsed.signingInput, pubBytes);
  } catch {
    return false;
  }
}

export async function fetchHubIdentityKeys(origin: string): Promise<Map<string, string> | null> {
  // timer: bound Hub identity discovery fetch and response body read.
  const signal = AbortSignal.timeout(5000);
  try {
    const response = await fetch(origin + HUB_IDENTITY_PATH, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (response.status !== 200) {
      void response.body?.cancel();
      return null;
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
    if (!contentType || !/^application\/json$/i.test(contentType)) {
      void response.body?.cancel();
      return null;
    }
    const data: unknown = JSON.parse(await readText(response, MAX_IDENTITY_DOC_BYTES));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const rawKeys = (data as Record<string, unknown>).keys;
    if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > MAX_IDENTITY_KEYS) return null;
    const keys = new Map<string, string>();
    for (const item of rawKeys) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.kid !== "string" ||
        entry.kid.length === 0 ||
        entry.kid.length > 128 ||
        keys.has(entry.kid) ||
        entry.alg !== HUB_SERVICE_JWT_ALG ||
        entry.use !== "sig" ||
        typeof entry.public_key !== "string"
      ) {
        return null;
      }
      const decoded = b64urlDecode(entry.public_key);
      if (!decoded || decoded.byteLength !== MLDSA87_PUBLIC_KEY_BYTES) return null;
      keys.set(entry.kid, entry.public_key);
    }
    return keys;
  } catch {
    return null;
  }
}
