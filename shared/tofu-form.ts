// First-time personal vault TOFU pre-registration canonical forms, domain-separated tags, and 80-bit verification codes.
// Pure: zero Node/browser dependencies so station (`station/src/mesh/device-keys.ts`), Pion (`device_keys.pion`), and
// client core (`client/core-ts/`) compute identical signed bytes, UTF-8 byte bounds, and verification codes.
import { canonical } from "../client/core-ts/src/lock-form.ts";

/// Ed25519 signature by the device's per-sub pre-registration personal key over immutable `{v: 1, sub, base, key}`.
export const TAG_TOFU_KEY = "stillfail-tofu-key/1";
/// Ed25519 signature by the device's workspace `sign_key` over `{v: 1, ws, sub, base, key, sign_key, box, label, at}`.
export const TAG_TOFU_SIGN = "stillfail-tofu-sign/1";
/// Ed25519 signature by the device's endpoint `base` key over `{v: 1, ws, sub, base, key, sign_key, box, label, at}`.
export const TAG_TOFU_BASE = "stillfail-tofu-base/1";
/// Ed25519 signature by the initiating device's `base` key inside personal genesis over `{v: 1, sub, base, key, sign_key}`.
export const TAG_TOFU_GENESIS_BASE = "stillfail-tofu-genesis-base/1";
/// Hash tag for the 80-bit device verification code (A checks B; shown on A's confirm sheet and B's vault page).
export const TAG_TOFU_DEVICE_CODE = "stillfail-tofu-device/1";
/// Hash tag for the 80-bit lock root verification code (B checks A; shown on A's vault page and B's adopt card).
export const TAG_TOFU_LOCK_CODE = "stillfail-tofu-root/1";
/// Hash tag for the immutable snapshot entry digest passed from UI confirm to `vault.setup`.
export const TAG_TOFU_DIGEST = "stillfail-tofu-digest/1";

/// Maximum age of a pre-registered device key record (31 days, checked against signed `at`).
export const TOFU_TTL_SECS = 31 * 86400;
/// Maximum age for default-checked selection on workspace owner's first-time setup (7 days).
export const TOFU_DEFAULT_FRESH_SECS = 7 * 86400;
/// Maximum allowed forward clock skew on signed `at` (5 minutes).
export const TOFU_FUTURE_SKEW_SECS = 300;
/// Maximum number of other devices that may be enrolled in a single first-time setup (matches `PENDING_MOST` & `CARRY_BYTES`).
export const TOFU_MAX_TRUST = 8;
/// Maximum raw HTTP body size accepted by `PUT /lock/device-keys` (enforced while streaming, before JSON parse).
export const TOFU_MAX_BODY_BYTES = 8 * 1024;
/// Maximum pre-registration records stored per `(ws, sub)` on a station.
export const TOFU_PER_SUB_MAX = 16;
/// Maximum total pre-registration records stored across all workspaces on a station.
export const TOFU_STATION_MAX = 1024;
/// Maximum label length stored in a pre-registration record (in UTF-8 bytes, matching Pion `to_bytes().length()`).
export const TOFU_LABEL_MAX = 120;
/// Maximum workspace ID length in UTF-8 bytes.
export const TOFU_WS_MAX = 128;
/// Maximum account `sub` length in UTF-8 bytes.
export const TOFU_SUB_MAX = 200;

const HEX32 = /^[0-9a-f]{64}$/;
const ED_KEY = /^ed25519:[0-9a-f]{64}$/;
const BOX_KEY = /^x25519:[0-9a-f]{64}$/;
const ED_SIG = /^[0-9a-f]{128}$/;

const RECORD_KEYS = new Set([
  "v", "ws", "sub", "base", "key", "sign_key", "box", "label", "at",
  "key_sig", "sign_sig", "base_sig", "box_cert",
]);
const BOX_CERT_KEYS = new Set(["v", "ws", "device", "box", "at", "sig"]);
const SIG_KEYS = new Set(["key", "alg", "sig"]);

export type TofuBoxCert = {
  v: 1;
  ws: string;
  device: string;
  box: string;
  at: number;
  sig: { key: string; alg: "Ed25519"; sig: string };
};

export type PreRegDeviceKey = {
  v: 1;
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
  key_sig: string;
  sign_sig: string;
  base_sig: string;
  box_cert: TofuBoxCert;
};

/// UTF-8 byte length of a JS string without platform globals (Hermes + Node identical).
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/// Truncate `s` to at most `maxBytes` UTF-8 bytes without splitting UTF-16 surrogate pairs.
export function truncateUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0 || s.length === 0) return "";
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    let step = 1;
    let charBytes = 3;
    if (c < 0x80) {
      charBytes = 1;
    } else if (c < 0x800) {
      charBytes = 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        charBytes = 4;
      }
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
    end = i;
  }
  return s.slice(0, end);
}

export function tofuKeyForm(p: { sub: string; base: string; key: string }): string {
  return canonical({ v: 1, sub: p.sub, base: p.base, key: p.key });
}

export function tofuBindForm(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
}): string {
  return canonical({
    v: 1,
    ws: p.ws,
    sub: p.sub,
    base: p.base,
    key: p.key,
    sign_key: p.sign_key,
    box: p.box,
    label: p.label,
    at: p.at,
  });
}

export function tofuGenesisBaseForm(p: { sub: string; base: string; key: string; sign_key: string }): string {
  return canonical({ v: 1, sub: p.sub, base: p.base, key: p.key, sign_key: p.sign_key });
}

export function tofuDeviceCodeText(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
}): string {
  return `${TAG_TOFU_DEVICE_CODE}\0${canonical({
    ws: p.ws,
    sub: p.sub,
    base: p.base,
    key: p.key,
    sign_key: p.sign_key,
    box: p.box,
  })}`;
}

export function tofuLockCodeText(p: {
  sub: string;
  root: string;
  base: string;
  key: string;
  sign_key: string;
}): string {
  return `${TAG_TOFU_LOCK_CODE}\0${canonical({
    sub: p.sub,
    root: p.root,
    base: p.base,
    key: p.key,
    sign_key: p.sign_key,
  })}`;
}

export function tofuDigestText(p: {
  ws: string;
  sub: string;
  base: string;
  key: string;
  sign_key: string;
  box: string;
  label: string;
  at: number;
}): string {
  return `${TAG_TOFU_DIGEST}\0${tofuBindForm(p)}`;
}

/// 80-bit verification code (16 Crockford Base32 chars formatted `XXXX-XXXX-XXXX-XXXX`) from the first 10 bytes of a SHA-256 digest.
export function crockford16(hash: Uint8Array): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < 10 && out.length < 16; i++) {
    acc = (acc << 8) | (hash[i] ?? 0);
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      bits -= 5;
      out += alphabet[(acc >>> bits) & 31]!;
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

/// Strict structural check of a pre-registration device key record before signature verification (zero unknown fields).
export function tofuRecordShapeOk(raw: unknown): raw is PreRegDeviceKey {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const keys = Object.keys(raw);
  if (keys.length !== RECORD_KEYS.size || !keys.every((k) => RECORD_KEYS.has(k))) return false;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return false;
  if (typeof r.ws !== "string" || r.ws.length === 0 || utf8ByteLength(r.ws) > TOFU_WS_MAX) return false;
  if (typeof r.sub !== "string" || r.sub.length === 0 || utf8ByteLength(r.sub) > TOFU_SUB_MAX) return false;
  if (typeof r.base !== "string" || !HEX32.test(r.base)) return false;
  if (typeof r.key !== "string" || !ED_KEY.test(r.key)) return false;
  if (typeof r.sign_key !== "string" || !ED_KEY.test(r.sign_key)) return false;
  if (typeof r.box !== "string" || !BOX_KEY.test(r.box)) return false;
  if (typeof r.label !== "string" || utf8ByteLength(r.label) > TOFU_LABEL_MAX) return false;
  if (typeof r.at !== "number" || !Number.isSafeInteger(r.at) || r.at < 0) return false;
  if (typeof r.key_sig !== "string" || !ED_SIG.test(r.key_sig)) return false;
  if (typeof r.sign_sig !== "string" || !ED_SIG.test(r.sign_sig)) return false;
  if (typeof r.base_sig !== "string" || !ED_SIG.test(r.base_sig)) return false;
  const bc = r.box_cert;
  if (bc === null || typeof bc !== "object" || Array.isArray(bc)) return false;
  const bcKeys = Object.keys(bc);
  if (bcKeys.length !== BOX_CERT_KEYS.size || !bcKeys.every((k) => BOX_CERT_KEYS.has(k))) return false;
  const c = bc as Record<string, unknown>;
  if (c.v !== 1 || c.ws !== r.ws || c.device !== r.base || c.box !== r.box || c.at !== r.at) return false;
  const sig = c.sig;
  if (sig === null || typeof sig !== "object" || Array.isArray(sig)) return false;
  const sigKeys = Object.keys(sig);
  if (sigKeys.length !== SIG_KEYS.size || !sigKeys.every((k) => SIG_KEYS.has(k))) return false;
  const s = sig as Record<string, unknown>;
  if (s.alg !== "Ed25519" || s.key !== r.sign_key || typeof s.sig !== "string" || !ED_SIG.test(s.sig)) return false;
  return true;
}

/// Whether two pre-registration records carry the exact same cryptographic tuple (used for idempotency & conflict detection).
export function tofuSameTuple(a: PreRegDeviceKey, b: PreRegDeviceKey): boolean {
  return (
    a.ws === b.ws &&
    a.sub === b.sub &&
    a.base === b.base &&
    a.key === b.key &&
    a.sign_key === b.sign_key &&
    a.box === b.box
  );
}
