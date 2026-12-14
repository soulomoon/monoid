// Single source of truth for post-quantum FIPS 204 ML-DSA-87 identity, lock, vault record,
// and cloud offline credential/relay-token encodings. Zero Node-only imports so station,
// client/core-ts, and cloud Workers share one strict, non-malleable parser.
import {
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIGNATURE_BYTES,
  MLDSA87_SPKI_PREFIX_HEX,
} from "./release-keys.ts";

export { MLDSA87_PUBLIC_KEY_BYTES, MLDSA87_SIGNATURE_BYTES, MLDSA87_SPKI_PREFIX_HEX };

export const MLDSA87_ALG = "ML-DSA-87" as const;
export const MLDSA87_KEY_PREFIX = "ml-dsa-87:" as const;
export const MLDSA87_SEED_BYTES = 32;
/// 2592 bytes -> 2592 * 4 / 3 = 3456 base64url chars (exact multiple of 3, 0 unused trailing bits).
export const MLDSA87_PUB_B64URL_LEN = 3456;
/// 4627 bytes -> ceil(4627 * 4 / 3) = 6170 unpadded base64url chars (4627 % 3 == 1 -> 4 unused trailing bits).
export const MLDSA87_SIG_B64URL_LEN = 6170;
/// `"ml-dsa-87:"` (10) + 3456 = 3466 chars.
export const MLDSA87_KEY_ID_LEN = MLDSA87_KEY_PREFIX.length + MLDSA87_PUB_B64URL_LEN;
/// Maximum signing key ID length accepted by lock rules for app devices (covers classical <= 200 and ML-DSA-87 3466).
export const SIGN_KEY_ID_MAX_LEN = 3500;

/// IETF JOSE Asymmetric Key Pair (AKP) JWK fields for ML-DSA-87 cloud grant keys.
export const GRANT_MLDSA87_KTY = "AKP" as const;
export const GRANT_MLDSA87_ALG = "ML-DSA-87" as const;
export const GRANT_MLDSA87_KID = "grant-pq-1" as const;

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_VAL = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64URL_ALPHABET.length; i++) t[B64URL_ALPHABET.charCodeAt(i)] = i;
  return t;
})();

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]! + B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/// Strict unpadded base64url decoder: rejects padding, invalid chars, and non-zero unused trailing bits.
export function decodeBase64UrlStrict(text: string): Uint8Array | null {
  const len = text.length;
  const rem = len % 4;
  if (rem === 1) return null;
  const outLen = Math.floor(len / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);
  let oi = 0;
  let i = 0;
  for (; i + 3 < len; i += 4) {
    const c0 = text.charCodeAt(i);
    const c1 = text.charCodeAt(i + 1);
    const c2 = text.charCodeAt(i + 2);
    const c3 = text.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) >= 128) return null;
    const v0 = B64URL_VAL[c0]!;
    const v1 = B64URL_VAL[c1]!;
    const v2 = B64URL_VAL[c2]!;
    const v3 = B64URL_VAL[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[oi++] = (n >>> 16) & 0xff;
    out[oi++] = (n >>> 8) & 0xff;
    out[oi++] = n & 0xff;
  }
  if (rem === 2) {
    const c0 = text.charCodeAt(i);
    const c1 = text.charCodeAt(i + 1);
    if ((c0 | c1) >= 128) return null;
    const v0 = B64URL_VAL[c0]!;
    const v1 = B64URL_VAL[c1]!;
    if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return null;
    out[oi++] = (v0 << 2) | (v1 >>> 4);
  } else if (rem === 3) {
    const c0 = text.charCodeAt(i);
    const c1 = text.charCodeAt(i + 1);
    const c2 = text.charCodeAt(i + 2);
    if ((c0 | c1 | c2) >= 128) return null;
    const v0 = B64URL_VAL[c0]!;
    const v1 = B64URL_VAL[c1]!;
    const v2 = B64URL_VAL[c2]!;
    if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return null;
    out[oi++] = (v0 << 2) | (v1 >>> 4);
    out[oi++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
  }
  return out;
}

const B64URL_PUB_RE = /^[A-Za-z0-9_-]{3456}$/;
const B64URL_SIG_RE = /^[A-Za-z0-9_-]{6169}[AQgw]$/;

/// Whether `text` is a canonical unpadded base64url encoding of a 2592-byte ML-DSA-87 public key.
export function isMlDsa87PubB64Url(text: unknown): text is string {
  return typeof text === "string" && text.length === MLDSA87_PUB_B64URL_LEN && B64URL_PUB_RE.test(text);
}

/// Whether `id` is a canonical `ml-dsa-87:<3456 base64url>` signing key ID.
export function isMlDsa87KeyId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length === MLDSA87_KEY_ID_LEN &&
    id.startsWith(MLDSA87_KEY_PREFIX) &&
    B64URL_PUB_RE.test(id.slice(MLDSA87_KEY_PREFIX.length))
  );
}

/// Parses `ml-dsa-87:<3456 base64url>` into its raw 2592-byte public key, or null.
export function parseMlDsa87KeyId(id: string): Uint8Array | null {
  if (!isMlDsa87KeyId(id)) return null;
  const raw = decodeBase64UrlStrict(id.slice(MLDSA87_KEY_PREFIX.length));
  return raw !== null && raw.length === MLDSA87_PUBLIC_KEY_BYTES ? raw : null;
}

/// Whether `sig` is a canonical unpadded base64url encoding of a 4627-byte ML-DSA-87 signature.
export function isMlDsa87SigEncoding(sig: unknown): sig is string {
  return typeof sig === "string" && sig.length === MLDSA87_SIG_B64URL_LEN && B64URL_SIG_RE.test(sig);
}

/// Parses a canonical base64url ML-DSA-87 signature into its raw 4627 bytes, or null.
export function parseMlDsa87Sig(sig: string): Uint8Array | null {
  if (!isMlDsa87SigEncoding(sig)) return null;
  const raw = decodeBase64UrlStrict(sig);
  return raw !== null && raw.length === MLDSA87_SIGNATURE_BYTES ? raw : null;
}

export function formatMlDsa87KeyId(pub: Uint8Array): string {
  if (pub.length !== MLDSA87_PUBLIC_KEY_BYTES) throw new Error(`expected ${MLDSA87_PUBLIC_KEY_BYTES}-byte ML-DSA-87 public key`);
  return `${MLDSA87_KEY_PREFIX}${encodeBase64Url(pub)}`;
}

export function formatMlDsa87Sig(sig: Uint8Array): string {
  if (sig.length !== MLDSA87_SIGNATURE_BYTES) throw new Error(`expected ${MLDSA87_SIGNATURE_BYTES}-byte ML-DSA-87 signature`);
  return encodeBase64Url(sig);
}
