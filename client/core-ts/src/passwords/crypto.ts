// Wire formats and cryptographic primitives for third-party password manager grants and denials.
// Canonical wire spec: see `station/src/passwords/crypto.ts`.
// Mirrors `station/src/passwords/crypto.ts` (and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/crypto.pion`).
// Separate from the built-in vault (`stillfail-password-grant/1`, `stillfail-password-deny/1`, `stillfail-password-seal/1`).
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { hybridSealInfo, isValidMlKem768EkEncoding, parseBoxKey } from "../../../../shared/box-keys.ts";
import { type Sig, type Signer, canonical } from "../lock.ts";
import { base64url, utf8 } from "../util.ts";

export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
} as const;

export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

export type PasswordMode = "proxy" | "env" | "ssh" | "file";
export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordScope = "once" | "hour" | "chat";
export type PasswordTimeout = { kind: "idle" | "fixed"; seconds: number };

export const PASSWORD_LASTS: Record<PasswordScope, number> = {
  once: 3600,
  hour: 3600,
  chat: 30 * 86400,
};

export type PasswordSecret = {
  kind: PasswordKind;
  name: string;
  provider: string;
  fields: Record<string, string>;
};

export type PasswordGrant = {
  v: 1;
  ws: string;
  request: string;
  provider: string;
  matchedName: string;
  mode: PasswordMode;
  hosts: string[];
  scope: PasswordScope;
  exp: number;
  timeout?: PasswordTimeout;
  secret: string;
  at: number;
  sig: Sig;
};

export type PasswordDeny = {
  v: 1;
  ws: string;
  request: string;
  reason?: string;
  at: number;
  sig: Sig;
};

export type PasswordUseEntry = {
  at: number;
  command: string;
  host?: string;
};

export type PasswordRequest = {
  id: string;
  ws: string;
  chat: string;
  session: string;
  owner: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason: string;
  command?: string;
  mode: PasswordMode;
  hosts: string[];
  timeout?: PasswordTimeout;
  box: string;
  at: number;
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  decidedAt?: number;
  matched?: { provider: string; name: string; kind: PasswordKind };
  uses?: PasswordUseEntry[];
};

export type PasswordHistoryEntry = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason?: string;
  mode: PasswordMode;
  hosts: string[];
  status: PasswordRequest["status"];
  at: number;
  decidedAt?: number;
  provider?: string;
  matchedName?: string;
  uses: PasswordUseEntry[];
};

export function passwordGrantContext(ws: string, request: string): string {
  return `${PASSWORD_TAG.grant}\0${ws}\0${request}`;
}

function fromHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error("not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/// Seal `plain` to a station's one-time request box (`x25519:<hex>` or `x25519-mlkem768:<base64url>`)
/// using `PASSWORD_SEAL_INFO` (or its `/x25519-mlkem768` hybrid domain-separated info).
export function sealPasswordSecret(to: string, plain: Uint8Array, context: string, eph: Uint8Array, kemCoins?: Uint8Array): string {
  if (to.startsWith("x25519-mlkem768:")) {
    const parsed = parseBoxKey(to);
    if (!parsed || parsed.alg !== "x25519-mlkem768") throw new Error("invalid hybrid box key");
    if (!isValidMlKem768EkEncoding(parsed.mlkem768)) throw new Error("invalid ml-kem-768 box key");
    const ephPub = x25519.getPublicKey(eph);
    const shared = x25519.getSharedSecret(eph, parsed.x25519);
    if (!shared.some((b) => b !== 0)) {
      shared.fill(0);
      throw new Error("invalid private or public key received");
    }
    const { cipherText: kemCt, sharedSecret: kemSs } = kemCoins
      ? ml_kem768.encapsulate(parsed.mlkem768, kemCoins)
      : ml_kem768.encapsulate(parsed.mlkem768);
    const ikm = new Uint8Array(kemSs.length + shared.length);
    ikm.set(kemSs, 0);
    ikm.set(shared, kemSs.length);
    const salt = new Uint8Array(ephPub.length + parsed.x25519.length + kemCt.length + parsed.mlkem768.length);
    let off = 0;
    salt.set(ephPub, off); off += ephPub.length;
    salt.set(parsed.x25519, off); off += parsed.x25519.length;
    salt.set(kemCt, off); off += kemCt.length;
    salt.set(parsed.mlkem768, off);
    const key = hkdf(sha256, ikm, salt, utf8(hybridSealInfo(PASSWORD_SEAL_INFO)), 32);
    try {
      const body = chacha20poly1305(key, new Uint8Array(12), utf8(context)).encrypt(plain);
      const out = new Uint8Array(ephPub.length + kemCt.length + body.length);
      out.set(ephPub, 0);
      out.set(kemCt, ephPub.length);
      out.set(body, ephPub.length + kemCt.length);
      return base64url(out);
    } finally {
      shared.fill(0);
      kemSs.fill(0);
      ikm.fill(0);
      key.fill(0);
    }
  }
  if (!to.startsWith("x25519:")) throw new Error("box key is not x25519");
  const pub = fromHex(to.slice(7));
  if (pub.length !== 32) throw new Error("box key is not 32 bytes");
  const ephPub = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, pub);
  const salt = new Uint8Array(64);
  salt.set(ephPub, 0);
  salt.set(pub, 32);
  const key = hkdf(sha256, shared, salt, utf8(PASSWORD_SEAL_INFO), 32);
  try {
    const body = chacha20poly1305(key, new Uint8Array(12), utf8(context)).encrypt(plain);
    const out = new Uint8Array(32 + body.length);
    out.set(ephPub, 0);
    out.set(body, 32);
    return base64url(out);
  } finally {
    shared.fill(0);
    key.fill(0);
  }
}

/// Bytes signed for a password grant or denial (identical to vault `signedBytes`):
/// `utf8("<tag>\0") || sha256(utf8(canonical(withoutSig(obj))))`.
export function signedPasswordBytes(o: Record<string, unknown>, tag: (typeof PASSWORD_TAG)[keyof typeof PASSWORD_TAG]): Uint8Array {
  const { sig: _, ...rest } = o;
  const prefix = utf8(`${tag}\0`);
  const digest = sha256(utf8(canonical(rest)));
  const out = new Uint8Array(prefix.length + digest.length);
  out.set(prefix, 0);
  out.set(digest, prefix.length);
  return out;
}

/// Sign a password grant or denial body with the device's lock `Signer` using the vault `Sig` convention.
export function signPasswordObject<T extends Record<string, unknown>>(
  body: T,
  tag: (typeof PASSWORD_TAG)[keyof typeof PASSWORD_TAG],
  signer: Signer,
): T & { sig: Sig } {
  const sig: Sig = {
    key: signer.id,
    alg: "Ed25519",
    sig: signer.signBytes(signedPasswordBytes(body, tag)),
  };
  return { ...body, sig };
}
