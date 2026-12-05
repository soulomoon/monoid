// Generic tagged record signature verification, lock-device signer lookup, and X25519 one-time sealed boxes,
// shared by the built-in vault and third-party password-manager grants.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import { canonical, publicKey, signatureOk, type LockState } from "../../../shared/lock.ts";
import * as rules from "../../../shared/rules-runtime.ts";

/// A signature as the lock's (no passkeys here): Ed25519 in hex, ES256 as base64url P1363.
export type Sig = { key: string; alg: "Ed25519" | "ES256"; sig: string };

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
  if (typeof s.key !== "string" || s.key.length > 200 || typeof s.sig !== "string" || s.sig.length > 256) return false;
  if (s.alg === "Ed25519") {
    return ED_KEY.test(s.key) && ED_SIG.test(s.sig);
  }
  if (s.alg === "ES256") {
    return s.key.startsWith("p256:") && B64URL.test(s.key.slice(5)) && s.key.slice(5).length % 4 !== 1 && B64URL.test(s.sig) && s.sig.length % 4 !== 1;
  }
  return false;
}

// X25519 keys as raw 32 bytes, wrapped in the DER node:crypto takes.
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const privateX25519 = (raw: Uint8Array) => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const publicX25519 = (raw: Uint8Array) => createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
const rawPublic = (priv: Uint8Array) => Buffer.from(createPublicKey(privateX25519(priv)).export({ format: "jwk" }).x!, "base64url");
const PROBE_X25519 = privateX25519(Buffer.alloc(32, 9));

export const BOX = /^x25519:[0-9a-f]{64}$/;
/// A box key's raw bytes from `x25519:<hex>`; throws when it is not one.
export function boxBytes(pub: string): Buffer {
  if (!BOX.test(pub)) throw new Error("not an x25519 key");
  return Buffer.from(pub.slice(7), "hex");
}

/// The public half of a raw X25519 private key, as `x25519:<hex>`.
export const boxPublic = (priv: Uint8Array) => `x25519:${rawPublic(priv).toString("hex")}`;

/// A fresh box key pair.
export function newBoxPair(): { pub: string; priv: Uint8Array } {
  const priv = new Uint8Array(randomBytes(32));
  return { pub: boxPublic(priv), priv };
}

/// Whether a 32-byte little-endian X25519 u-coordinate is in canonical range `[0, 2^255 - 19)`.
function isCanonicalX25519(raw: Uint8Array): boolean {
  if (raw.length !== 32) return false;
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

/// Whether `pub` is a usable canonical X25519 box public key (rejecting malformed or non-canonical encodings and
/// low-order/all-zero shared secrets so HKDF binds the exact public key bytes used by `openSeal`).
export function usableBoxKey(pub: string): boolean {
  if (!BOX.test(pub)) return false;
  const raw = Buffer.from(pub.slice(7), "hex");
  if (!isCanonicalX25519(raw)) return false;
  try {
    const shared = diffieHellman({ privateKey: PROBE_X25519, publicKey: publicX25519(raw) });
    return shared.some((b) => b !== 0);
  } catch {
    return false;
  }
}

export const SEAL_INFO = "stillfail-vault-seal/1";
const NONCE0 = Buffer.alloc(12);

function sealKey(shared: Uint8Array, eph: Uint8Array, to: Uint8Array, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([eph, to]), info, 32));
}

/// `plain` sealed to the box key `pub` under `context`, with this ephemeral private key (tests pin it; else random).
export function sealWith(pub: string, plain: Uint8Array, context: string, eph: Uint8Array, info = SEAL_INFO): string {
  const to = boxBytes(pub);
  const ephPub = rawPublic(eph);
  const shared = diffieHellman({ privateKey: privateX25519(eph), publicKey: publicX25519(to) });
  const c = createCipheriv("chacha20-poly1305", sealKey(shared, ephPub, to, info), NONCE0, { authTagLength: 16 });
  c.setAAD(Buffer.from(context), { plaintextLength: plain.length });
  return Buffer.concat([ephPub, c.update(plain), c.final(), c.getAuthTag()]).toString("base64url");
}

/// `plain` sealed to the box key `pub` under `context`: only that key's holder opens it, and only under that context.
export const seal = (pub: string, plain: Uint8Array, context: string, info = SEAL_INFO): string => sealWith(pub, plain, context, randomBytes(32), info);

/// What `seal` sealed to `priv`'s public half under `context`; throws when it is not.
export function openSeal(priv: Uint8Array, sealed: string, context: string, info = SEAL_INFO): Uint8Array {
  const b = Buffer.from(sealed, "base64url");
  if (b.length < 48) throw new Error("not a seal");
  const ephPub = b.subarray(0, 32), ct = b.subarray(32, b.length - 16), tag = b.subarray(b.length - 16);
  const shared = diffieHellman({ privateKey: privateX25519(priv), publicKey: publicX25519(ephPub) });
  const d = createDecipheriv("chacha20-poly1305", sealKey(shared, ephPub, rawPublic(priv), info), NONCE0, { authTagLength: 16 });
  d.setAAD(Buffer.from(context), { plaintextLength: ct.length });
  d.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
}
