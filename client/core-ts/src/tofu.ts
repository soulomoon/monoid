// Hermes-safe client-core TOFU cryptographic signing, verification, and 80-bit verification codes.
// Shares exact canonical forms and tags with `station/src/mesh/device-keys.ts` via `../../../shared/tofu-form.ts`.
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  type PreRegDeviceKey,
  TAG_TOFU_BASE,
  TAG_TOFU_DEVICE_CODE,
  TAG_TOFU_DIGEST,
  TAG_TOFU_GENESIS_BASE,
  TAG_TOFU_KEY,
  TAG_TOFU_LOCK_CODE,
  TAG_TOFU_SIGN,
  TOFU_FUTURE_SKEW_SECS,
  TOFU_TTL_SECS,
  crockford16,
  tofuBindForm,
  tofuDeviceCodeText,
  tofuDigestText,
  tofuGenesisBaseForm,
  tofuKeyForm,
  tofuLockCodeText,
  tofuRecordShapeOk,
} from "../../../shared/tofu-form.ts";
import { canonical } from "./lock-form.ts";
import { hex, sha256, utf8 } from "./util.ts";
import { TAG, usableBoxKey } from "./vault/crypto.ts";
import { ed25519StrictOk } from "./vault/verified.ts";

export * from "../../../shared/tofu-form.ts";

const unhex = (h: string): Uint8Array =>
  /^([0-9a-f]{2})*$/.test(h) ? Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16)) : new Uint8Array();

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

export function tofuTaggedBytes(tag: string, canonicalJson: string): Uint8Array {
  return concatBytes(utf8(`${tag}\0`), sha256(utf8(canonicalJson)));
}

function edVerify(keyId: string, sigHex: string, msg: Uint8Array): boolean {
  if (!keyId.startsWith("ed25519:") || keyId.length !== 72 || sigHex.length !== 128) return false;
  try {
    return ed25519StrictOk(unhex(sigHex), msg, unhex(keyId.slice(8)));
  } catch {
    return false;
  }
}

/// Sign the immutable per-account pre-registration key proof (`TAG_TOFU_KEY`) with `personalSeed`.
export function signTofuKeyPop(personalSeed: Uint8Array, p: { sub: string; base: string; key: string }): string {
  return hex(ed25519.sign(tofuTaggedBytes(TAG_TOFU_KEY, tofuKeyForm(p)), personalSeed));
}

/// Sign the workspace-bound tuple (`TAG_TOFU_SIGN`) with the device's workspace signer seed (or custom signer callback).
export function tofuSignBytes(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
}): Uint8Array {
  return tofuTaggedBytes(TAG_TOFU_SIGN, tofuBindForm(p));
}

/// Bytes signed by the device's endpoint `base` key (`mesh.sign`) to bind the full workspace pre-reg tuple (`TAG_TOFU_BASE`).
export function tofuBaseBytes(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
}): Uint8Array {
  return tofuTaggedBytes(TAG_TOFU_BASE, tofuBindForm(p));
}

/// Bytes signed by the initiating device's `base` key (`mesh.sign`) inside its personal genesis entry (`TAG_TOFU_GENESIS_BASE`).
export function tofuGenesisBaseBytes(p: { sub: string; base: string; key: string; sign_key: string }): Uint8Array {
  return tofuTaggedBytes(TAG_TOFU_GENESIS_BASE, tofuGenesisBaseForm(p));
}

/// Verify `base_sig` on a personal genesis device entry so device B confirms the genesis `base` genuinely signed it.
export function verifyTofuGenesisBaseSig(p: {
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  base_sig: unknown;
}): boolean {
  if (typeof p.base_sig !== "string" || p.base_sig.length !== 128) return false;
  return edVerify(`ed25519:${p.base}`, p.base_sig, tofuGenesisBaseBytes(p));
}

/// 80-bit device verification code (`XXXX-XXXX-XXXX-XXXX`, A checks B).
export function tofuDeviceCode(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
}): string {
  return crockford16(sha256(utf8(tofuDeviceCodeText(p))));
}

/// 80-bit lock root verification code (`XXXX-XXXX-XXXX-XXXX`, B checks A).
export function tofuLockCode(p: {
  sub: string;
  root: string;
  base: string;
  key: string;
  sign_key: string;
}): string {
  return crockford16(sha256(utf8(tofuLockCodeText(p))));
}

/// Full 256-bit hex digest of a lock root code tuple (used to bind `acceptTofu` to the exact viewed root).
export function tofuLockCodeDigest(p: {
  sub: string;
  root: string;
  base: string;
  key: string;
  sign_key: string;
}): string {
  return hex(sha256(utf8(tofuLockCodeText(p))));
}

/// Immutable snapshot digest binding `{ws, sub, base, key, sign_key, box, label, at}` between UI preview and `vault.setup`.
export function tofuRecordDigest(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
}): string {
  return hex(sha256(utf8(tofuDigestText(p))));
}

/// Full local cryptographic verification of a station-returned pre-registration record on Device A.
/// Returns the narrowed `PreRegDeviceKey`, or `null` if any shape, time, X25519, or signature check fails.
export function verifyPreRegClient(
  raw: unknown,
  expected: { ws: string; sub: string; nowSecs: number },
): PreRegDeviceKey | null {
  if (!tofuRecordShapeOk(raw)) return null;
  if (raw.ws !== expected.ws || raw.sub !== expected.sub) return null;
  if (raw.at > expected.nowSecs + TOFU_FUTURE_SKEW_SECS) return null;
  if (raw.at < expected.nowSecs - TOFU_TTL_SECS) return null;
  if (!usableBoxKey(raw.box)) return null;
  if (!edVerify(raw.key, raw.key_sig, tofuTaggedBytes(TAG_TOFU_KEY, tofuKeyForm({ sub: raw.sub, base: raw.base, key: raw.key })))) {
    return null;
  }
  const bindJson = tofuBindForm({
    ws: raw.ws,
    sub: raw.sub,
    base: raw.base,
    key: raw.key,
    sign_key: raw.sign_key,
    box: raw.box,
    label: raw.label,
    at: raw.at,
  });
  if (!edVerify(raw.sign_key, raw.sign_sig, tofuTaggedBytes(TAG_TOFU_SIGN, bindJson))) return null;
  if (!edVerify(`ed25519:${raw.base}`, raw.base_sig, tofuTaggedBytes(TAG_TOFU_BASE, bindJson))) return null;
  const { sig: bcSig, ...bcBody } = raw.box_cert;
  if (!edVerify(bcSig.key, bcSig.sig, tofuTaggedBytes(TAG.box, canonical(bcBody)))) return null;
  return raw;
}
