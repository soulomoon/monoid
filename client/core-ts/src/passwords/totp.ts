// A login's one-time code (RFC 6238 TOTP) from what Bitwarden keeps in its `totp` field: a bare base32 secret or an
// `otpauth://totp/…` URI (its `secret`, `algorithm` SHA1/SHA256/SHA512, `digits` 6 to 8, `period`). What this cannot
// read (Steam's `steam://`, a HOTP URI, a broken secret) gives none: the sign-in goes on without a code, and the site's
// page asks it on the card as it does for 1Password.
import { hmac } from "@noble/hashes/hmac.js";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";

type Totp = { secret: Uint8Array; hash: typeof sha1 | typeof sha256 | typeof sha512; digits: number; period: number };

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// The bytes of a base32 string (RFC 4648, any case, spaces and dashes ignored, padding only at its end); null where it
/// is not one: a character outside the alphabet, padding within it or of another count than its length's, a length no
/// whole number of bytes leaves, or bits left over that are not zero.
export function base32Bytes(text: string): Uint8Array | null {
  const padded = text.replace(/[\s-]/g, "").toUpperCase();
  const s = padded.replace(/=+$/, "");
  if (s === "" || s.includes("=")) return null;
  const pad: Record<number, number> = { 0: 0, 2: 6, 4: 4, 5: 3, 7: 1 };
  const want = pad[s.length % 8];
  if (want === undefined) return null;
  if (padded.length !== s.length && padded.length - s.length !== want) return null;
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of s) {
    const v = BASE32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0) return null;
  return out.length === 0 ? null : new Uint8Array(out);
}

function parse(field: string): Totp | null {
  const text = field.trim();
  if (text === "") return null;
  if (!/^otpauth:/i.test(text)) {
    const secret = base32Bytes(text);
    return secret ? { secret, hash: sha1, digits: 6, period: 30 } : null;
  }
  const m = /^otpauth:\/\/([^/?#]+)\/?[^?#]*(\?[^#]*)?/i.exec(text);
  if (!m || m[1]!.toLowerCase() !== "totp") return null;
  const params = new Map<string, string>();
  for (const pair of (m[2] ?? "").replace(/^\?/, "").split("&")) {
    if (pair === "") continue;
    const at = pair.indexOf("=");
    // (a broken escape reads as no code: the page asks it on the card)
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(at < 0 ? pair : pair.slice(0, at)).toLowerCase();
      value = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    } catch {
      return null;
    }
    params.set(key, value);
  }
  const secret = base32Bytes(params.get("secret") ?? "");
  if (!secret) return null;
  const algorithm = (params.get("algorithm") ?? "SHA1").toUpperCase();
  const hash = algorithm === "SHA1" ? sha1 : algorithm === "SHA256" ? sha256 : algorithm === "SHA512" ? sha512 : null;
  if (!hash) return null;
  const digits = Number(params.get("digits") ?? "6");
  const period = Number(params.get("period") ?? "30");
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) return null;
  if (!Number.isInteger(period) || period < 1 || period > 3600) return null;
  return { secret, hash, digits, period };
}

/// The code `field` gives at Unix second `now`, as the page asks it (zero-padded); null where `field` is none this reads.
export function totpCode(field: string, now: number): string | null {
  const t = parse(field);
  if (!t) return null;
  const counter = Math.floor(now / t.period);
  const msg = new Uint8Array(8);
  // (the counter as a big-endian 64-bit number: well within 2^53 for any time)
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c % 256;
    c = Math.floor(c / 256);
  }
  const mac = hmac(t.hash, t.secret, msg);
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 10 ** t.digits).padStart(t.digits, "0");
}
