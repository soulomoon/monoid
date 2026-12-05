// Bitwarden cryptographic primitives: PBKDF2-SHA256 and Argon2id master-key derivation, HKDF-Expand stretched keys,
// EncString type 2 (AES-256-CBC + HMAC-SHA256) decryption, and per-item cipher keys.
//
// References: Bitwarden SDK (`crates/bitwarden-crypto`):
// - KDF 0 (PBKDF2-SHA256): PBKDF2(password, email.trim().toLowerCase(), iterations, 32)
// - KDF 1 (Argon2id): Argon2id(password, SHA-256(email.trim().toLowerCase()), t=iterations, m=memory*1024 KiB, p=parallelism, 32)
// - Master password hash (sent to /identity/connect/token): base64(PBKDF2(masterKey, password, 1, 32))
// - Stretched master key: HKDF-Expand(PRK=masterKey, info="enc", 32) || HKDF-Expand(PRK=masterKey, info="mac", 32)
// - EncString type 2: "2.<iv_b64>|<ct_b64>|<mac_b64>", MAC = HMAC-SHA256(macKey, iv || ct), constant-time verified
// - User key: 64 bytes (encKey[0..32], macKey[32..64]), decrypted from `profile.key` / token `Key`
// - Item cipher key (optional `cipher.key`): 64-byte EncString type 2 encrypted under user key; when present, all
//   encrypted fields of that cipher are decrypted under the item key instead of the user key.
import { cbc } from "@noble/ciphers/aes.js";
import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";
import { expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64, fromBase64, fromUtf8, utf8 } from "../util.ts";

export type KdfConfig =
  | { kdf: 0; kdfIterations: number }
  | { kdf: 1; kdfIterations: number; kdfMemory: number; kdfParallelism: number };

export type SymmetricKey = {
  readonly encKey: Uint8Array;
  readonly macKey: Uint8Array;
};

export type Argon2Runner = (
  password: Uint8Array,
  salt: Uint8Array,
  opts: { iterations: number; memoryKiB: number; parallelism: number; length: number },
) => Uint8Array | null;

/// PBKDF2-HMAC-SHA256 run by the host (`HostOf.pbkdf2Sha256`): null where it cannot.
export type Pbkdf2Runner = (password: Uint8Array, salt: Uint8Array, iterations: number, length: number) => Uint8Array | null;

/// PBKDF2-HMAC-SHA256 to 32 bytes: the host's where it has one (native, off Hermes' interpreter, where 600,000
/// iterations in JS take a minute or more), else `@noble/hashes`.
function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, iterations: number, native?: Pbkdf2Runner): Uint8Array {
  const out = native?.(password, salt, iterations, 32);
  if (out && out.length === 32) return out;
  return pbkdf2(sha256, password, salt, { c: iterations, dkLen: 32 });
}

/// Constant-time equality for equal-length byte arrays.
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/// Normalize a Bitwarden account email as salt (trim + lowercase UTF-8).
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/// Derive the 32-byte Bitwarden master key from password, email, and KDF parameters.
/// Uses the native shell's Argon2id (`argon2`) and PBKDF2 (`pbkdf2Native`) when available, falling back to
/// `@noble/hashes`.
export function deriveMasterKey(
  password: string,
  email: string,
  config: KdfConfig,
  argon2?: Argon2Runner,
  pbkdf2Native?: Pbkdf2Runner,
): Uint8Array {
  const pwBytes = utf8(password);
  const emailBytes = utf8(normalizeEmail(email));
  if (config.kdf === 0) {
    if (!Number.isInteger(config.kdfIterations) || config.kdfIterations < 5000 || config.kdfIterations > 2_000_000) {
      throw new Error("invalid PBKDF2 iterations");
    }
    return pbkdf2Sha256(pwBytes, emailBytes, config.kdfIterations, pbkdf2Native);
  }
  if (config.kdf === 1) {
    if (
      !Number.isInteger(config.kdfIterations) || config.kdfIterations < 2 || config.kdfIterations > 64
      || !Number.isInteger(config.kdfMemory) || config.kdfMemory < 16 || config.kdfMemory > 1024
      || !Number.isInteger(config.kdfParallelism) || config.kdfParallelism < 1 || config.kdfParallelism > 16
    ) {
      throw new Error("invalid Argon2id parameters");
    }
    const salt = sha256(emailBytes);
    const memoryKiB = config.kdfMemory * 1024;
    const native = argon2?.(pwBytes, salt, {
      iterations: config.kdfIterations,
      memoryKiB,
      parallelism: config.kdfParallelism,
      length: 32,
    });
    if (native && native.length === 32) return native;
    return nobleArgon2id(pwBytes, salt, {
      t: config.kdfIterations,
      m: memoryKiB,
      p: config.kdfParallelism,
      dkLen: 32,
    });
  }
  throw new Error(`unsupported Bitwarden KDF type: ${String((config as { kdf: unknown }).kdf)}`);
}

/// Derive the base64 master password hash sent to Bitwarden's `/identity/connect/token`.
export function deriveMasterPasswordHash(masterKey: Uint8Array, password: string): string {
  if (masterKey.length !== 32) throw new Error("master key must be 32 bytes");
  return base64(pbkdf2(sha256, masterKey, utf8(password), { c: 1, dkLen: 32 }));
}

/// Stretch a 32-byte master key into a 64-byte SymmetricKey using HKDF-SHA256 Expand (Bitwarden's `stretch()`).
export function stretchMasterKey(masterKey: Uint8Array): SymmetricKey {
  if (masterKey.length !== 32) throw new Error("master key must be 32 bytes");
  return {
    encKey: hkdfExpand(sha256, masterKey, utf8("enc"), 32),
    macKey: hkdfExpand(sha256, masterKey, utf8("mac"), 32),
  };
}

/// Split a 64-byte Bitwarden symmetric key into `{ encKey, macKey }`.
export function splitSymmetricKey(raw: Uint8Array): SymmetricKey {
  if (raw.length !== 64) throw new Error(`expected 64-byte symmetric key, got ${raw.length}`);
  return {
    encKey: raw.slice(0, 32),
    macKey: raw.slice(32, 64),
  };
}

/// Serialize a SymmetricKey back to 64 bytes.
export function joinSymmetricKey(key: SymmetricKey): Uint8Array {
  const out = new Uint8Array(64);
  out.set(key.encKey, 0);
  out.set(key.macKey, 32);
  return out;
}

/// Encrypt bytes into a Bitwarden EncString type 2 (`2.<iv_b64>|<ct_b64>|<mac_b64>`).
/// Used for tests and local PIN-protected user-key wrapping.
export function encryptEncString(plain: Uint8Array, key: SymmetricKey, iv: Uint8Array): string {
  if (iv.length !== 16) throw new Error("AES-CBC IV must be 16 bytes");
  const ct = cbc(key.encKey, iv).encrypt(plain);
  const macInput = new Uint8Array(iv.length + ct.length);
  macInput.set(iv, 0);
  macInput.set(ct, iv.length);
  const mac = hmac(sha256, key.macKey, macInput);
  return `2.${base64(iv)}|${base64(ct)}|${base64(mac)}`;
}

/// Decrypt a Bitwarden EncString type 2 (`2.<iv_b64>|<ct_b64>|<mac_b64>`) into raw bytes.
/// Verifies HMAC-SHA256(macKey, iv || ct) in constant time before AES-256-CBC decryption.
export function decryptEncStringBytes(encString: string, key: SymmetricKey): Uint8Array {
  const dot = encString.indexOf(".");
  if (dot <= 0) throw new Error("malformed EncString");
  const type = encString.slice(0, dot);
  if (type !== "2") throw new Error(`unsupported EncString type ${type}`);
  const parts = encString.slice(dot + 1).split("|");
  if (parts.length !== 3) throw new Error("malformed EncString type 2 parts");
  const iv = fromBase64(parts[0]!);
  const ct = fromBase64(parts[1]!);
  const mac = fromBase64(parts[2]!);
  if (!iv || iv.length !== 16 || !ct || ct.length === 0 || ct.length % 16 !== 0 || !mac || mac.length !== 32) {
    throw new Error("invalid EncString type 2 payload");
  }
  const macInput = new Uint8Array(iv.length + ct.length);
  macInput.set(iv, 0);
  macInput.set(ct, iv.length);
  const expectedMac = hmac(sha256, key.macKey, macInput);
  if (!constantTimeEqual(mac, expectedMac)) {
    throw new Error("EncString MAC verification failed");
  }
  return cbc(key.encKey, iv).decrypt(ct);
}

/// Decrypt a Bitwarden EncString type 2 into a UTF-8 string.
export function decryptEncString(encString: string, key: SymmetricKey): string {
  return fromUtf8(decryptEncStringBytes(encString, key));
}

/// Decrypt the protected symmetric user key (`profile.key` / token `Key`) with the stretched master key.
export function decryptUserKey(protectedSymmetricKey: string, masterKey: Uint8Array): SymmetricKey {
  const stretched = stretchMasterKey(masterKey);
  const raw = decryptEncStringBytes(protectedSymmetricKey, stretched);
  return splitSymmetricKey(raw);
}

/// Decrypt an item's per-cipher key (`cipher.key`) with the user key.
export function decryptCipherKey(cipherKeyEncString: string, userKey: SymmetricKey): SymmetricKey {
  const raw = decryptEncStringBytes(cipherKeyEncString, userKey);
  return splitSymmetricKey(raw);
}

/// Wrap a 64-byte user key with a user PIN (PBKDF2-SHA256 100,000 iterations + EncString type 2).
export function wrapUserKeyWithPin(userKey: SymmetricKey, pin: string, salt: Uint8Array, iv: Uint8Array, pbkdf2Native?: Pbkdf2Runner): string {
  const pinMaster = pbkdf2Sha256(utf8(pin), salt, 100_000, pbkdf2Native);
  const pinKey = stretchMasterKey(pinMaster);
  return encryptEncString(joinSymmetricKey(userKey), pinKey, iv);
}

/// Unwrap a PIN-protected user key. Throws on wrong PIN or corrupt ciphertext.
export function unwrapUserKeyWithPin(wrapped: string, pin: string, salt: Uint8Array, pbkdf2Native?: Pbkdf2Runner): SymmetricKey {
  const pinMaster = pbkdf2Sha256(utf8(pin), salt, 100_000, pbkdf2Native);
  const pinKey = stretchMasterKey(pinMaster);
  const raw = decryptEncStringBytes(wrapped, pinKey);
  return splitSymmetricKey(raw);
}
