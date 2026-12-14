// Approving a new device face to face ( 新设备): a code shown on a trusted device, typed on the
// new one, proved over the connection between them without being sent. The two run CPace (draft-irtf-cfrg-cpace) on
// ristretto255: each picks a secret, sends its share of a generator made from the code and from who the two are as
// each sees the connection; the same code and the same two ends give the same key, which each proves with a MAC.
// Someone between them (a cloud handing out a false lock, a relay) learns nothing of the code from what goes by and
// gets one guess per try; a device that dialled someone else binds the key to that one, and it does not match.
import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { canonical } from "./lock-form.ts";
import { hex, isObject, utf8 } from "./util.ts";

/// The protocol a trusted device takes a new one's connection on.
export const PAIR_ALPN = utf8("stillfail/pair/1");
/// How many wrong codes one connection is allowed.
export const PAIR_TRIES = 3;

/// A fresh code: six digits, as a phone's keypad types them (20 bits: each try is one of PAIR_TRIES, each connection
/// put up on the trusted device), drawn without favouring any.
export function pairCode(randomBytes: (into: Uint8Array) => void): string {
  const b = new Uint8Array(4);
  for (;;) {
    randomBytes(b);
    const n = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
    // Below the largest multiple of a million under 2^32: each code as likely as the next.
    if (n < 4294000000) return String(n % 1_000_000).padStart(6, "0");
  }
}

/// A code as typed (spaces and dashes are the person's): its six digits, or null when it is not one.
export function typedCode(typed: string): string | null {
  // (full-width digits, as a Chinese input method types them, are the digits they are)
  const digits = typed.replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xff10 + 48)).replace(/[\s\-–—]/g, "");
  return /^[0-9]{6}$/.test(digits) ? digits : null;
}

const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/// What both ends bind the exchange to, each as it sees the connection: the new device's key, the trusted one's
/// (iroh ids, hex), the workspaces asked for.
export function pairSession(newId: string, trustedId: string, workspaces: string[]): Uint8Array {
  return sha512(utf8(`stillfail-pair/1 session\0${newId}\0${trustedId}\0${[...workspaces].sort().join(",")}`));
}

/// ristretto255's group order (BigInt by call, not literal: as noble writes it, for every engine the core runs on).
const ORDER = BigInt("7237005577332262213973186563042994240857116359379907606001950938285454250989");

/// One try's secret and the share it sends.
export type Pake = { secret: bigint; share: Uint8Array; session: Uint8Array; generator: ReturnType<typeof ristretto255_hasher.hashToCurve> };

export function pakeStart(code: string, session: Uint8Array, randomBytes: (into: Uint8Array) => void): Pake {
  const generator = ristretto255_hasher.hashToCurve(join(utf8("stillfail-pair/1 generator\0"), utf8(code), session), { DST: "stillfail-pair/1" });
  const zero = BigInt(0);
  let secret = zero;
  while (secret === zero) {
    const b = new Uint8Array(64);
    randomBytes(b);
    secret = [...b].reverse().reduce((n, x) => n * BigInt(256) + BigInt(x), zero) % ORDER;
  }
  return { secret, share: generator.multiply(secret).toBytes(), session, generator };
}

/// The MAC this end sends and the one it expects, from the other's share; null when that share is no point (or the
/// identity: someone forcing the key).
export function pakeKeys(p: Pake, theirs: Uint8Array, role: "new" | "trusted"): { mine: Uint8Array; theirs: Uint8Array } | null {
  let shared;
  try {
    shared = ristretto255.Point.fromBytes(theirs).multiply(p.secret);
  } catch {
    return null;
  }
  if (shared.equals(ristretto255.Point.ZERO)) return null;
  const [ofNew, ofTrusted] = role === "new" ? [p.share, theirs] : [theirs, p.share];
  const key = sha512(join(utf8("stillfail-pair/1 key\0"), p.session, ofNew, ofTrusted, shared.toBytes()));
  const macNew = hmac(sha512, key, utf8("new"));
  const macTrusted = hmac(sha512, key, utf8("trusted"));
  return role === "new" ? { mine: macNew, theirs: macTrusted } : { mine: macTrusted, theirs: macNew };
}

// ── wire v2: the MACs bound to the transcript ──
//
// Both ends say `v: 2` (the trusted one on its `code`, the new one on its `pake` with a fresh 16-byte `nonce`); either
// that does not is answered as v1 (`pakeKeys`). Under v2 the key is tagged `stillfail-pair/2`, the trusted device's
// MAC binds both nonces, when its code is too old (`expiresAt`, ms) and the roots it says (`rootsCanon`), and the new
// device's MAC binds those and what it says of itself (`joinCanon`): its id, kind, personal key, signer, label and box
// certificates. Nothing said in the clear can be changed on the way, nor a confirmation taken from an earlier try.

/// The protocol version a v2 end says.
export const PAIR_WIRE_V2 = 2;

/// A fresh nonce: 16 random bytes, as 32 lowercase hex digits.
export function pairNonce(randomBytes: (into: Uint8Array) => void): string {
  const b = new Uint8Array(16);
  randomBytes(b);
  return hex(b);
}

/// Whether `s` is a nonce as `pairNonce` makes it.
export const isPairNonce = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);

/// The v2 key from the other's share; null when that share is no point (or the identity).
export function pakeKeyV2(p: Pake, theirs: Uint8Array, role: "new" | "trusted"): Uint8Array | null {
  let shared;
  try {
    shared = ristretto255.Point.fromBytes(theirs).multiply(p.secret);
  } catch {
    return null;
  }
  if (shared.equals(ristretto255.Point.ZERO)) return null;
  const [ofNew, ofTrusted] = role === "new" ? [p.share, theirs] : [theirs, p.share];
  return sha512(join(utf8("stillfail-pair/2 key\0"), p.session, ofNew, ofTrusted, shared.toBytes()));
}

/// The roots a trusted device says (`{sub: root}`), as both MACs bind them: `sub=root` sorted by `sub` (UTF-16 code
/// units), joined by newlines; empty for none.
export function rootsCanon(roots: Record<string, string> | null | undefined): string {
  if (roots === null || roots === undefined) return "";
  return Object.keys(roots).sort().map((s) => `${s}=${roots[s]}`).join("\n");
}

/// What a new device says of itself, as its v2 MAC binds it: canonical JSON (lock-form.ts `canonical`) of its id, its
/// kind (`app` or `web`), its personal key, its signer (an app's alone), its label as sent (not cut) and the SHA-256 of
/// the canonical JSON of its box certificates (an app's alone; empty where none or not canonical).
export type JoinFields = { device: string; kind: string; personalKey: string; signKey: string; label: string; boxCerts: unknown };
export function joinCanon(f: JoinFields): string {
  const app = f.kind === "app";
  let certs = "";
  if (app && f.boxCerts !== null && typeof f.boxCerts === "object" && !Array.isArray(f.boxCerts)) {
    try {
      certs = hex(sha256(utf8(canonical(f.boxCerts))));
    } catch {
      certs = "";
    }
  }
  return canonical({ boxCerts: certs, device: f.device, kind: app ? "app" : "web", label: f.label, personalKey: f.personalKey, signKey: app ? f.signKey : "" });
}

/// What a new device's `hello` and the `later` its confirmation carries say of it together (`later`'s word over the
/// hello's), for `joinCanon`: the same on both ends, made of what went over the wire.
export function joinFieldsOf(device: string, hello: unknown, later: unknown): JoinFields {
  const o = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const h = o(hello), l = o(later);
  const kind = h.kind === "app" ? "app" : "web";
  const certs = isObject(l.boxCerts) ? l.boxCerts : h.boxCerts;
  return {
    device,
    kind,
    personalKey: s(o(l.personal).key) ?? s(o(h.personal).key) ?? "",
    signKey: s(l.sign_key) ?? s(h.sign_key) ?? "",
    label: s(l.label) ?? s(h.label) ?? "",
    boxCerts: certs,
  };
}

const v2Text = (tag: string, nonce: string, tNonce: string, expiresAt: number, roots: string) =>
  `${tag}\0${nonce}\0${tNonce}\0${String(expiresAt)}\0${roots}`;

/// The trusted device's v2 MAC.
export function macTrustedV2(key: Uint8Array, nonce: string, tNonce: string, expiresAt: number, roots: string): Uint8Array {
  return hmac(sha512, key, utf8(v2Text("trusted-v2", nonce, tNonce, expiresAt, roots)));
}

/// The new device's v2 MAC.
export function macNewV2(key: Uint8Array, nonce: string, tNonce: string, expiresAt: number, roots: string, join: string): Uint8Array {
  return hmac(sha512, key, utf8(`${v2Text("new-v2", nonce, tNonce, expiresAt, roots)}\0${join}`));
}

/// Whether two MACs are the same, in time that does not tell where they differ.
export function sameMac(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}
