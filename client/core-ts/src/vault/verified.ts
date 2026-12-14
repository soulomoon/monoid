// Signatures checked once on this device: whether a key signed some bytes never changes, so what a check found is kept
// (in memory, and in the device's storage: `keepVerified`) by the key, the signature and the bytes, and asked again
// is answered as it was. A P-256 signature checked in JS takes a phone hundreds of ms in Hermes: the lock's entries and a
// device's certificate checked again as each chat with vault cards was made, and again each time the app started, were
// 0.87 s of opening one (2026-10-31).
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { hex, utf8 } from "../util.ts";

/// The host's own check, where it has one (a native app's shell: libcrux, formally verified), set as the core starts;
/// none, or one answering null: noble's here.
export type Check = (alg: "Ed25519" | "ES256" | "ES256-der" | "ML-DSA-87", key: Uint8Array, signature: Uint8Array, message: Uint8Array) => boolean | null;
let hostCheck: Check | null = null;
export function checkWith(c: Check | null): void {
  hostCheck = c;
}

/// Where what was found is kept past this run (the device's storage), set as the core starts.
export type Kept = { get(key: string): unknown; put(key: string, ok: boolean): void };
let kept: Kept | null = null;

/// The most verdicts the device's storage keeps: what is checked comes from the cloud and stations, so the table is
/// bounded by this and not by what they send. A verdict let go of is only checked again.
export const VERIFIED_KEPT_MOST = 4096;

/// A table of the device's (`Data` `device`, its keys in the order first written) kept as `Kept`, at most `most`
/// verdicts: past it the oldest written are let go of as one more is written. A table read over it stays whole until then.
export function boundedKept(table: { get(key: string): unknown; put(key: string, ok: boolean | undefined): void; keys(): string[] }, most = VERIFIED_KEPT_MOST): Kept {
  let order: string[] | null = null;
  let head = 0;
  let at: Set<string> | null = null;
  return {
    get: (key) => table.get(key),
    put(key, ok) {
      if (order === null || at === null) {
        order = table.keys();
        head = 0;
        at = new Set(order);
      }
      table.put(key, ok);
      if (!at.has(key)) {
        at.add(key);
        order.push(key);
      }
      const over = order.length - head - most;
      if (over > 0) {
        const stop = head + over;
        for (let i = head; i < stop; i++) {
          const k = order[i]!;
          at.delete(k);
          table.put(k, undefined);
        }
        head = stop;
        if (head >= most && head * 2 >= order.length) {
          order = order.slice(head);
          head = 0;
        }
      }
    },
  };
}
type Entry = { ok: boolean; persisted: boolean };
const here = new Map<string, Entry>();
const HERE_MOST = 4096;

/// How many signatures were checked in fact (not answered as checked before).
export const verifies = { count: 0 };

export function keepVerified(k: Kept | null): void {
  if (k !== kept) {
    kept = k;
    for (const entry of here.values()) entry.persisted = false;
  }
}

/// What was found this run let go of, as a run anew has none (what is kept stays): tests'.
export function forgetVerifiedHere(): void {
  here.clear();
}

/// Whether `alg`'s signature `sig` by `pub` over `msg` is good, checked once (`check`) for that signature over those bytes.
function once(alg: string, pub: Uint8Array, sig: Uint8Array, msg: Uint8Array, check: () => boolean): boolean {
  const key = hex(sha256(utf8(`${alg}\u0000${hex(pub)}\u0000${hex(sig)}\u0000${hex(sha256(msg))}`)));
  const mine = here.get(key);
  if (mine !== undefined) {
    if (kept !== null && !mine.persisted) {
      if (typeof kept.get(key) !== "boolean") kept.put(key, mine.ok);
      mine.persisted = true;
    }
    return mine.ok;
  }
  const stored = kept?.get(key);
  if (typeof stored === "boolean") {
    if (here.size >= HERE_MOST) here.delete(here.keys().next().value!);
    here.set(key, { ok: stored, persisted: true });
    return stored;
  }
  const ok = check();
  verifies.count++;
  if (here.size >= HERE_MOST) here.delete(here.keys().next().value!);
  here.set(key, { ok, persisted: kept !== null });
  kept?.put(key, ok);
  return ok;
}

export function ed25519Ok(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
  return once("Ed25519", pub, sig, msg, () => hostCheck?.("Ed25519", pub, sig, msg) ?? ed25519.verify(sig, msg, pub));
}

/// Strict RFC 8032 Ed25519 verification (`zip215: false`, rejecting non-canonical encodings and small-order keys),
/// matching Node's `node:crypto`, Pion's verifier, and native libcrux across all platforms.
export function ed25519StrictOk(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
  return once("Ed25519-strict", pub, sig, msg, () => hostCheck?.("Ed25519", pub, sig, msg) ?? ed25519.verify(sig, msg, pub, { zip215: false }));
}

/// A P-256 signature (`der`: DER-encoded, as WebAuthn gives it; else raw r‖s) over `msg`, hashed as it is checked.
export function p256Ok(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array, der = false): boolean {
  return once(der ? "ES256-der" : "ES256", pub, sig, msg, () =>
    hostCheck?.(der ? "ES256-der" : "ES256", pub, sig, msg) ?? p256.verify(sig, msg, pub, der ? { prehash: true, lowS: false, format: "der" } : { prehash: true, lowS: false }));
}

/// A FIPS 204 ML-DSA-87 signature (4627 bytes) by a 2592-byte public key over `msg`.
/// Uses cache namespace `"ML-DSA-87-v2"` to stay aligned with Pion and ignore legacy pre-upgrade false negatives.
export function mldsa87Ok(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
  if (pub.length !== 2592 || sig.length !== 4627) return false;
  return once("ML-DSA-87-v2", pub, sig, msg, () =>
    hostCheck?.("ML-DSA-87", pub, sig, msg) ?? ml_dsa87.verify(sig, msg, pub));
}
