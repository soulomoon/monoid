// Single source of truth (SSOT) for vault and password-manager box key formats,
// hybrid X25519 + ML-KEM-768 wire dimensions, and canonical input validation.
// Zero runtime dependencies: safe in Node, Cloudflare Workers, browsers, and Hermes.

export const X25519_BOX_PREFIX = "x25519:";
export const HYBRID_BOX_PREFIX = "x25519-mlkem768:";

export const X25519_KEY_BYTES = 32;
export const MLKEM768_EK_BYTES = 1184;
export const MLKEM768_SEED_BYTES = 64;
export const MLKEM768_CT_BYTES = 1088;
export const MLKEM768_SS_BYTES = 32;
export const HYBRID_BOX_PUB_BYTES = X25519_KEY_BYTES + MLKEM768_EK_BYTES; // 1216
export const HYBRID_BOX_PRIV_BYTES = X25519_KEY_BYTES + MLKEM768_SEED_BYTES; // 96
export const HYBRID_BOX_PUB_B64URL_LEN = 1622; // ceil(1216 * 4 / 3) unpadded
export const HYBRID_BOX_KEY_LEN = HYBRID_BOX_PREFIX.length + HYBRID_BOX_PUB_B64URL_LEN; // 1638

export const CLASSICAL_SEAL_OVERHEAD = X25519_KEY_BYTES + 16; // 48
export const HYBRID_SEAL_OVERHEAD = X25519_KEY_BYTES + MLKEM768_CT_BYTES + 16; // 1136

/// Domain-separation suffix appended to classical seal HKDF `info` strings
/// (e.g. `stillfail-vault-seal/1/x25519-mlkem768`, `stillfail-password-seal/1/x25519-mlkem768`).
export const HYBRID_SEAL_INFO_SUFFIX = "/x25519-mlkem768";
export const hybridSealInfo = (baseInfo: string): string => `${baseInfo}${HYBRID_SEAL_INFO_SUFFIX}`;

/// Maximum base64url character length of wrapped DEK / recovery sealed blobs in rules.
/// Classical 32B DEK seal = 80B (107 chars); hybrid 32B DEK seal = 1168B (1558 chars).
export const SEALED_WRAPPED_MAX_B64 = 2048;

/// DER SPKI prefix (22 bytes) for FIPS 203 ML-KEM-768 (OID 2.16.840.1.101.3.4.4.2).
export const MLKEM768_SPKI_PREFIX_HEX = "308204b2300b0609608648016503040402038204a100";
/// DER PKCS#8 seed-only prefix (22 bytes) for FIPS 203 ML-KEM-768 64-byte `(d, z)` seed (RFC 9935 / OpenSSL 3.5).
export const MLKEM768_PKCS8_SEED_PREFIX_HEX = "3054020100300b060960864801650304040204428040";

const X25519_BOX_RE = /^x25519:[0-9a-f]{64}$/;
const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_DECODE = (() => {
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
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/// Strictly decode unpadded RFC 4648 base64url, rejecting non-alphabet chars, padding,
/// impossible lengths (`len % 4 === 1`), and non-zero unused trailing bits.
export function decodeBase64UrlStrict(s: string): Uint8Array | null {
  const len = s.length;
  const rem = len % 4;
  if (rem === 1) return null;
  const outLen = Math.floor(len / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);
  let oi = 0;
  const full = len - rem;
  for (let i = 0; i < full; i += 4) {
    const c0 = s.charCodeAt(i);
    const c1 = s.charCodeAt(i + 1);
    const c2 = s.charCodeAt(i + 2);
    const c3 = s.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) > 127) return null;
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    const v2 = B64URL_DECODE[c2]!;
    const v3 = B64URL_DECODE[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[oi++] = (n >>> 16) & 0xff;
    out[oi++] = (n >>> 8) & 0xff;
    out[oi++] = n & 0xff;
  }
  if (rem === 2) {
    const c0 = s.charCodeAt(full);
    const c1 = s.charCodeAt(full + 1);
    if ((c0 | c1) > 127) return null;
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return null;
    out[oi] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = s.charCodeAt(full);
    const c1 = s.charCodeAt(full + 1);
    const c2 = s.charCodeAt(full + 2);
    if ((c0 | c1 | c2) > 127) return null;
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    const v2 = B64URL_DECODE[c2]!;
    if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return null;
    const n = (v0 << 10) | (v1 << 4) | (v2 >>> 2);
    out[oi++] = (n >>> 8) & 0xff;
    out[oi] = n & 0xff;
  }
  return out;
}

/// Whether a 32-byte little-endian X25519 u-coordinate is in canonical range `[0, 2^255 - 19)`.
export function isCanonicalX25519(raw: Uint8Array): boolean {
  if (raw.length !== X25519_KEY_BYTES) return false;
  if ((raw[31]! & 0x80) !== 0) return false;
  if (raw[31] === 0x7f) {
    let allFF = true;
    for (let i = 1; i <= 30; i++) {
      if (raw[i] !== 0xff) {
        allFF = false;
        break;
      }
    }
    if (allFF && raw[0]! >= 0xed) return false;
  }
  return true;
}

/// FIPS 203 Section 7.2 encapsulation key input-validation check:
/// exact 1184-byte length and every 12-bit coefficient in the packed `t_hat` vector (`ek[0..1152]`) is `< 3329`.
export function isValidMlKem768EkEncoding(ek: Uint8Array): boolean {
  if (ek.length !== MLKEM768_EK_BYTES) return false;
  for (let i = 0; i < 1152; i += 3) {
    const b0 = ek[i]!;
    const b1 = ek[i + 1]!;
    const b2 = ek[i + 2]!;
    const d0 = b0 | ((b1 & 0x0f) << 8);
    const d1 = (b1 >>> 4) | (b2 << 4);
    if (d0 >= 3329 || d1 >= 3329) return false;
  }
  return true;
}

export type ParsedBoxKey =
  | { alg: "x25519"; x25519: Uint8Array }
  | { alg: "x25519-mlkem768"; x25519: Uint8Array; mlkem768: Uint8Array };

function hexToBytes32(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.length; i++) out += b[i]!.toString(16).padStart(2, "0");
  return out;
}

/// Parse a classical (`x25519:<64 lower hex>`) or hybrid (`x25519-mlkem768:<1622 strict base64url>`) box key.
/// Returns `null` on any malformed prefix, length, or encoding.
export function parseBoxKey(pub: string): ParsedBoxKey | null {
  if (X25519_BOX_RE.test(pub)) {
    return { alg: "x25519", x25519: hexToBytes32(pub.slice(X25519_BOX_PREFIX.length)) };
  }
  if (pub.startsWith(HYBRID_BOX_PREFIX) && pub.length === HYBRID_BOX_KEY_LEN) {
    const raw = decodeBase64UrlStrict(pub.slice(HYBRID_BOX_PREFIX.length));
    if (!raw || raw.length !== HYBRID_BOX_PUB_BYTES) return null;
    return {
      alg: "x25519-mlkem768",
      x25519: raw.subarray(0, X25519_KEY_BYTES),
      mlkem768: raw.subarray(X25519_KEY_BYTES),
    };
  }
  return null;
}

/// Syntactic shape check for classical or hybrid box public keys (no cryptographic curve probe).
export function isBoxKeyShape(pub: string): boolean {
  return parseBoxKey(pub) !== null;
}

export function formatClassicalBoxKey(x25519Pub: Uint8Array): string {
  if (x25519Pub.length !== X25519_KEY_BYTES) throw new Error("expected 32-byte x25519 public key");
  return `${X25519_BOX_PREFIX}${bytesToHex(x25519Pub)}`;
}

export function formatHybridBoxKey(x25519Pub: Uint8Array, mlkem768Ek: Uint8Array): string {
  if (x25519Pub.length !== X25519_KEY_BYTES) throw new Error("expected 32-byte x25519 public key");
  if (mlkem768Ek.length !== MLKEM768_EK_BYTES) throw new Error("expected 1184-byte ML-KEM-768 encapsulation key");
  const combined = new Uint8Array(HYBRID_BOX_PUB_BYTES);
  combined.set(x25519Pub, 0);
  combined.set(mlkem768Ek, X25519_KEY_BYTES);
  return `${HYBRID_BOX_PREFIX}${encodeBase64Url(combined)}`;
}
