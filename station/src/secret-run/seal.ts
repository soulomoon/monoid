// Generic tagged record signature verification, lock-device signer lookup, and X25519 one-time sealed boxes,
// shared by the built-in vault and third-party password-manager grants.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman, encapsulate, hkdfSync, randomBytes } from "node:crypto";
import {
  CLASSICAL_SEAL_OVERHEAD,
  HYBRID_BOX_PRIV_BYTES,
  HYBRID_SEAL_OVERHEAD,
  MLKEM768_CT_BYTES,
  MLKEM768_EK_BYTES,
  MLKEM768_PKCS8_SEED_PREFIX_HEX,
  MLKEM768_SEED_BYTES,
  MLKEM768_SPKI_PREFIX_HEX,
  X25519_KEY_BYTES,
  decodeBase64UrlStrict,
  formatHybridBoxKey,
  hybridSealInfo,
  isBoxKeyShape,
  isCanonicalX25519,
  isValidMlKem768EkEncoding,
  parseBoxKey,
} from "../../../shared/box-keys.ts";
import { canonical, publicKey, signatureOk, type LockState } from "../../../shared/lock.ts";
import { MLDSA87_ALG, isMlDsa87KeyId, isMlDsa87SigEncoding, parseMlDsa87Sig } from "../../../shared/pq-sig.ts";
import * as rules from "../../../shared/rules-runtime.ts";

/// A signature as the lock's (no passkeys here): Ed25519 in hex, ES256 as base64url P1363, or ML-DSA-87 in strict base64url.
export type Sig = { key: string; alg: "Ed25519" | "ES256" | "ML-DSA-87"; sig: string };

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

/// The bytes a record's signature is over: its tag, a NUL, then the sha256 (32 raw bytes) of the record without `sig`.
export function signedBytes(o: Record<string, unknown>, tag: string): Buffer {
  const { sig: _, ...rest } = o;
  return Buffer.concat([Buffer.from(`${tag}\0`), sha256(canonical(rest))]);
}

/// Whether `sig` is its key's over `bytes`.
export function sigOver(sig: Sig, bytes: Uint8Array): boolean {
  try {
    if (sig === null || typeof sig !== "object" || typeof sig.sig !== "string") return false;
    const { alg } = publicKey(sig.key);
    if (sig.alg !== alg) return false;
    if (alg === MLDSA87_ALG) {
      const raw = parseMlDsa87Sig(sig.sig);
      return raw !== null && signatureOk(sig.key, Buffer.from(raw), Buffer.from(bytes));
    }
    return signatureOk(sig.key, Buffer.from(sig.sig, alg === "Ed25519" ? "hex" : "base64url"), Buffer.from(bytes));
  } catch {
    return false;
  }
}

/// Whether `o.sig` is its key's signature over `o` under `tag` (which key may sign is the caller's to check).
export function signedOk(o: { sig: Sig } & Record<string, unknown>, tag: string): boolean {
  try {
    return sigOver(o.sig, signedBytes(o, tag));
  } catch {
    return false;
  }
}

/// The member and lock device whose app `sign_key` is `keyId`; null when no app device in the lock signs with it, or
/// the one that does is not its person's own (one an admin put in under their name: cloud/lock.ts Device `own`).
export function signerOf(lock: LockState, keyId: string): { sub: string; device: string } | null {
  return rules.signer_of_js(lock, keyId);
}

/// Every `{sub, device}` pair of own app devices in `lock` whose current `sign_key` is `keyId`.
export function signersOf(lock: LockState, keyId: string): { sub: string; device: string }[] {
  return rules.signers_of_js(lock, keyId);
}

const ED_KEY = /^ed25519:[0-9a-f]{64}$/;
const ED_SIG = /^[0-9a-f]{128}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const SIG_KEYS = new Set(["key", "alg", "sig"]);

export function sigShapeOk(sig: unknown): sig is Sig {
  if (sig === null || typeof sig !== "object" || Array.isArray(sig)) return false;
  const sigKeys = Object.keys(sig);
  if (sigKeys.length !== SIG_KEYS.size || !sigKeys.every((k) => SIG_KEYS.has(k))) return false;
  const s = sig as Partial<Sig>;
  if (typeof s.key !== "string" || typeof s.sig !== "string") return false;
  if (s.alg === MLDSA87_ALG) {
    return isMlDsa87KeyId(s.key) && isMlDsa87SigEncoding(s.sig);
  }
  if (s.key.length > 200 || s.sig.length > 256) return false;
  if (s.alg === "Ed25519") {
    return ED_KEY.test(s.key) && ED_SIG.test(s.sig);
  }
  if (s.alg === "ES256") {
    return s.key.startsWith("p256:") && B64URL.test(s.key.slice(5)) && s.key.slice(5).length % 4 !== 1 && B64URL.test(s.sig) && s.sig.length % 4 !== 1;
  }
  return false;
}

// X25519 & FIPS 203 ML-KEM-768 raw keys wrapped in the DER prefixes Node 24 / OpenSSL 3.5 takes.
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_MLKEM768_SEED = Buffer.from(MLKEM768_PKCS8_SEED_PREFIX_HEX, "hex");
const SPKI_MLKEM768 = Buffer.from(MLKEM768_SPKI_PREFIX_HEX, "hex");
const privateX25519 = (raw: Uint8Array) => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const publicX25519 = (raw: Uint8Array) => createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
const rawPublic = (priv: Uint8Array) => Buffer.from(createPublicKey(privateX25519(priv)).export({ format: "jwk" }).x!, "base64url");
const privateMlKem768 = (seed: Uint8Array) => {
  if (seed.length !== MLKEM768_SEED_BYTES) throw new Error("expected 64-byte ML-KEM-768 seed");
  return createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM768_SEED, seed]), format: "der", type: "pkcs8" });
};
const publicMlKem768 = (ek: Uint8Array) => {
  if (ek.length !== MLKEM768_EK_BYTES) throw new Error("expected 1184-byte ML-KEM-768 encapsulation key");
  return createPublicKey({ key: Buffer.concat([SPKI_MLKEM768, ek]), format: "der", type: "spki" });
};
const rawMlKem768Public = (seed: Uint8Array): Buffer => {
  const spki = createPublicKey(privateMlKem768(seed)).export({ format: "der", type: "spki" });
  return spki.subarray(SPKI_MLKEM768.length);
};
const PROBE_X25519 = privateX25519(Buffer.alloc(32, 9));

export const BOX = /^x25519:[0-9a-f]{64}$/;
export { isBoxKeyShape };
/// A classical box key's raw 32 bytes from `x25519:<hex>`; throws when it is not one.
export function boxBytes(pub: string): Buffer {
  if (!BOX.test(pub)) throw new Error("not an x25519 key");
  return Buffer.from(pub.slice(7), "hex");
}

/// The public half of a box private key: 32-byte X25519 (`x25519:<hex>`) or
/// 96-byte hybrid X25519 || ML-KEM-768 seed (`x25519-mlkem768:<base64url>`).
export function boxPublic(priv: Uint8Array): string {
  if (priv.length === X25519_KEY_BYTES) {
    return `x25519:${rawPublic(priv).toString("hex")}`;
  }
  if (priv.length === HYBRID_BOX_PRIV_BYTES) {
    const xPub = rawPublic(priv.subarray(0, X25519_KEY_BYTES));
    const kemEk = rawMlKem768Public(priv.subarray(X25519_KEY_BYTES));
    return formatHybridBoxKey(xPub, kemEk);
  }
  throw new Error("invalid box private key length");
}

/// A fresh classical X25519 box key pair (default for wire compatibility with older peers).
export function newBoxPair(): { pub: string; priv: Uint8Array } {
  const priv = new Uint8Array(randomBytes(X25519_KEY_BYTES));
  return { pub: boxPublic(priv), priv };
}

/// A fresh hybrid X25519 + ML-KEM-768 box key pair (`x25519-mlkem768:<base64url>`, 96-byte private seed).
export function newHybridBoxPair(): { pub: string; priv: Uint8Array } {
  const priv = new Uint8Array(randomBytes(HYBRID_BOX_PRIV_BYTES));
  return { pub: boxPublic(priv), priv };
}

/// Whether `pub` is a usable canonical classical (`x25519:`) or hybrid (`x25519-mlkem768:`) box public key,
/// rejecting malformed/non-canonical encodings, low-order X25519 points, and invalid FIPS 203 ML-KEM-768 keys.
export function usableBoxKey(pub: string): boolean {
  const parsed = parseBoxKey(pub);
  if (!parsed) return false;
  if (!isCanonicalX25519(parsed.x25519)) return false;
  try {
    const shared = diffieHellman({ privateKey: PROBE_X25519, publicKey: publicX25519(parsed.x25519) });
    if (!shared.some((b) => b !== 0)) return false;
    if (parsed.alg === "x25519-mlkem768") {
      if (!isValidMlKem768EkEncoding(parsed.mlkem768)) return false;
      publicMlKem768(parsed.mlkem768);
    }
    return true;
  } catch {
    return false;
  }
}

export const SEAL_INFO = "stillfail-vault-seal/1";
const NONCE0 = Buffer.alloc(12);

function sealKey(shared: Uint8Array, eph: Uint8Array, to: Uint8Array, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([eph, to]), info, 32));
}

function hybridSealKey(
  kemSs: Uint8Array,
  x25519Ss: Uint8Array,
  ephPub: Uint8Array,
  toX25519: Uint8Array,
  kemCt: Uint8Array,
  toEk: Uint8Array,
  info: string,
): Buffer {
  const ikm = Buffer.concat([kemSs, x25519Ss]);
  const salt = Buffer.concat([ephPub, toX25519, kemCt, toEk]);
  try {
    return Buffer.from(hkdfSync("sha256", ikm, salt, hybridSealInfo(info), 32));
  } finally {
    ikm.fill(0);
  }
}

/// `plain` sealed to a classical (`x25519:`) or hybrid (`x25519-mlkem768:`) box key `pub` under `context`,
/// with this X25519 ephemeral private key (tests pin it; else random).
export function sealWith(pub: string, plain: Uint8Array, context: string, eph: Uint8Array, info = SEAL_INFO): string {
  const parsed = parseBoxKey(pub);
  if (!parsed) throw new Error(pub.startsWith("x25519-mlkem768:") ? "not a valid hybrid box key" : "not an x25519 key");
  const ephPub = rawPublic(eph);
  const shared = diffieHellman({ privateKey: privateX25519(eph), publicKey: publicX25519(parsed.x25519) });
  if (!shared.some((b) => b !== 0)) {
    shared.fill(0);
    throw new Error("invalid box key");
  }
  if (parsed.alg === "x25519") {
    const key = sealKey(shared, ephPub, parsed.x25519, info);
    try {
      const c = createCipheriv("chacha20-poly1305", key, NONCE0, { authTagLength: 16 });
      c.setAAD(Buffer.from(context), { plaintextLength: plain.length });
      return Buffer.concat([ephPub, c.update(plain), c.final(), c.getAuthTag()]).toString("base64url");
    } finally {
      shared.fill(0);
      key.fill(0);
    }
  }
  if (!isValidMlKem768EkEncoding(parsed.mlkem768)) {
    shared.fill(0);
    throw new Error("invalid ml-kem-768 box key");
  }
  const { ciphertext: kemCt, sharedKey: kemSs } = encapsulate(publicMlKem768(parsed.mlkem768));
  const key = hybridSealKey(kemSs, shared, ephPub, parsed.x25519, kemCt, parsed.mlkem768, info);
  try {
    const c = createCipheriv("chacha20-poly1305", key, NONCE0, { authTagLength: 16 });
    c.setAAD(Buffer.from(context), { plaintextLength: plain.length });
    return Buffer.concat([ephPub, kemCt, c.update(plain), c.final(), c.getAuthTag()]).toString("base64url");
  } finally {
    shared.fill(0);
    kemSs.fill(0);
    key.fill(0);
  }
}

/// `plain` sealed to the box key `pub` under `context`: only that key's holder opens it, and only under that context.
export const seal = (pub: string, plain: Uint8Array, context: string, info = SEAL_INFO): string => sealWith(pub, plain, context, randomBytes(32), info);

/// What `seal` sealed to `priv`'s public half (32B classical or 96B hybrid) under `context`; throws when it is not.
export function openSeal(priv: Uint8Array, sealed: string, context: string, info = SEAL_INFO): Uint8Array {
  if (priv.length === X25519_KEY_BYTES) {
    const b = Buffer.from(sealed, "base64url");
    if (b.length < CLASSICAL_SEAL_OVERHEAD) throw new Error("not a seal");
    const ephPub = b.subarray(0, X25519_KEY_BYTES);
    const ct = b.subarray(X25519_KEY_BYTES, b.length - 16);
    const tag = b.subarray(b.length - 16);
    const shared = diffieHellman({ privateKey: privateX25519(priv), publicKey: publicX25519(ephPub) });
    if (!shared.some((v) => v !== 0)) {
      shared.fill(0);
      throw new Error("not a seal");
    }
    let key: Buffer | undefined;
    try {
      key = sealKey(shared, ephPub, rawPublic(priv), info);
      const d = createDecipheriv("chacha20-poly1305", key, NONCE0, { authTagLength: 16 });
      d.setAAD(Buffer.from(context), { plaintextLength: ct.length });
      d.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
    } finally {
      shared.fill(0);
      key?.fill(0);
    }
  }
  if (priv.length === HYBRID_BOX_PRIV_BYTES) {
    const b = decodeBase64UrlStrict(sealed);
    if (!b || b.length < HYBRID_SEAL_OVERHEAD) throw new Error("not a seal");
    const ephPub = b.subarray(0, X25519_KEY_BYTES);
    const kemCt = b.subarray(X25519_KEY_BYTES, X25519_KEY_BYTES + MLKEM768_CT_BYTES);
    const ct = b.subarray(X25519_KEY_BYTES + MLKEM768_CT_BYTES, b.length - 16);
    const tag = b.subarray(b.length - 16);
    const xPriv = priv.subarray(0, X25519_KEY_BYTES);
    const kemSeed = priv.subarray(X25519_KEY_BYTES);
    const shared = diffieHellman({ privateKey: privateX25519(xPriv), publicKey: publicX25519(ephPub) });
    if (!shared.some((v) => v !== 0)) {
      shared.fill(0);
      throw new Error("not a seal");
    }
    let kemSs: Buffer | undefined;
    let key: Buffer | undefined;
    try {
      kemSs = decapsulate(privateMlKem768(kemSeed), kemCt);
      key = hybridSealKey(kemSs, shared, ephPub, rawPublic(xPriv), kemCt, rawMlKem768Public(kemSeed), info);
      const d = createDecipheriv("chacha20-poly1305", key, NONCE0, { authTagLength: 16 });
      d.setAAD(Buffer.from(context), { plaintextLength: ct.length });
      d.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
    } finally {
      shared.fill(0);
      kemSs?.fill(0);
      key?.fill(0);
    }
  }
  throw new Error("invalid box private key length");
}
