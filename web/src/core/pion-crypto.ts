// Browser ML-DSA-87 and ML-KEM-768 primitives for the Pion shell (`crypto.*` asks).
// Kept out of `pion-shell.ts` so bare-Node Wasm host tests without `node_modules` can import `pion-shell.ts`.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import type { ShellCrypto } from "./pion-shell.ts";

function string(v: unknown): string {
  if (typeof v !== "string") throw new Error("Expected a string");
  return v;
}

function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("Invalid hex string");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function encodeHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function mldsa87Seed(raw: unknown): Uint8Array {
  const bytes = decodeHex(string(raw));
  if (bytes.length !== 32) throw new Error("seed must be 32 bytes in hex");
  return bytes;
}

function mlkem768Seed(raw: unknown): Uint8Array {
  const bytes = decodeHex(string(raw));
  if (bytes.length !== 64) throw new Error("seed must be 64 bytes in hex");
  return bytes;
}

function isValidMlKem768Ek(ek: Uint8Array): boolean {
  if (ek.length !== 1184) return false;
  for (let i = 0; i < 1152; i += 3) {
    const b0 = ek[i]!;
    const b1 = ek[i + 1]!;
    const b2 = ek[i + 2]!;
    const c0 = b0 | ((b1 & 0x0f) << 8);
    const c1 = (b1 >> 4) | (b2 << 4);
    if (c0 >= 3329 || c1 >= 3329) return false;
  }
  return true;
}

export const pionCrypto: ShellCrypto = {
  ask(op, args) {
    if (op === "crypto.mldsa87Keygen") {
      const seed = args.seed == null ? crypto.getRandomValues(new Uint8Array(32)) : mldsa87Seed(args.seed);
      const { publicKey, secretKey } = ml_dsa87.keygen(seed);
      try {
        return { value: { seed: encodeHex(seed), publicKey: encodeHex(publicKey) } };
      } finally {
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    if (op === "crypto.mldsa87Sign") {
      const seed = mldsa87Seed(args.seed);
      const message = decodeHex(string(args.message));
      const { secretKey } = ml_dsa87.keygen(seed);
      try {
        const signature = ml_dsa87.sign(message, secretKey);
        return { value: { signature: encodeHex(signature) } };
      } finally {
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    if (op === "crypto.mldsa87Verify") {
      const message = decodeHex(string(args.message));
      let ok = false;
      try {
        const publicKey = decodeHex(string(args.publicKey));
        const signature = decodeHex(string(args.signature));
        ok = publicKey.length === 2592 && signature.length === 4627 && ml_dsa87.verify(signature, message, publicKey);
      } catch {
        ok = false;
      }
      return { value: { ok } };
    }
    if (op === "crypto.mlkem768Public") {
      const seed = mlkem768Seed(args.seed);
      const { publicKey, secretKey } = ml_kem768.keygen(seed);
      secretKey.fill(0);
      seed.fill(0);
      return { value: { publicKey: encodeHex(publicKey) } };
    }
    if (op === "crypto.mlkem768ValidatePublic") {
      let ok = false;
      try {
        ok = isValidMlKem768Ek(decodeHex(string(args.publicKey)));
      } catch {
        ok = false;
      }
      return { value: { ok } };
    }
    if (op === "crypto.mlkem768Encapsulate") {
      const publicKey = decodeHex(string(args.publicKey));
      if (!isValidMlKem768Ek(publicKey)) throw new Error("publicKey must be 1184 bytes in hex");
      const coins = typeof args.coins === "string" ? decodeHex(args.coins) : undefined;
      if (coins !== undefined && coins.length !== 32) throw new Error("coins must be 32 bytes in hex");
      const { cipherText, sharedSecret } = coins ? ml_kem768.encapsulate(publicKey, coins) : ml_kem768.encapsulate(publicKey);
      try {
        return { value: { ciphertext: encodeHex(cipherText), sharedSecret: encodeHex(sharedSecret) } };
      } finally {
        sharedSecret.fill(0);
        coins?.fill(0);
      }
    }
    if (op === "crypto.mlkem768Decapsulate") {
      const seed = mlkem768Seed(args.seed);
      const ciphertext = decodeHex(string(args.ciphertext));
      if (ciphertext.length !== 1088) throw new Error("ciphertext must be 1088 bytes in hex");
      const { secretKey } = ml_kem768.keygen(seed);
      let sharedSecret: Uint8Array | undefined;
      try {
        sharedSecret = ml_kem768.decapsulate(ciphertext, secretKey);
        return { value: { sharedSecret: encodeHex(sharedSecret) } };
      } finally {
        sharedSecret?.fill(0);
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    return undefined;
  },
};
