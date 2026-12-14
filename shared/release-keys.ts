// The keys still.fail's releases are signed with (scripts/release-sign.ts): raw public keys in base64, optionally
// prefixed with their algorithm (`ed25519:<base64>` for 32-byte Ed25519, `ml-dsa-87:<base64>` for 2592-byte FIPS 204
// ML-DSA-87; unprefixed entries default to Ed25519 for backwards compatibility). Pure TypeScript with zero Node-only
// imports so station, client/core-ts, and cloud Workers share one single source of truth.
export type ReleaseKeyAlg = "ed25519" | "ml-dsa-87";

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;
export const MLDSA87_PUBLIC_KEY_BYTES = 2592;
export const MLDSA87_SIGNATURE_BYTES = 4627;

/// ASN.1 DER SubjectPublicKeyInfo prefix for raw 2592-byte FIPS 204 ML-DSA-87 (OID 2.16.840.1.101.3.4.3.19) public keys.
export const MLDSA87_SPKI_PREFIX_HEX = "30820a32300b060960864801650304031303820a2100";

/// Maximum entries accepted in a signed release envelope's `signatures` array.
export const MAX_RELEASE_SIGNATURES = 16;

export interface ParsedReleaseKeySpec {
  alg: ReleaseKeyAlg;
  b64: string;
  entry: string;
}

/// Parses a single `RELEASE_KEYS` / `STILLFAIL_RELEASE_KEYS` entry. Skips blank entries and `__` placeholders.
export function parseReleaseKeySpec(raw: string): ParsedReleaseKeySpec | null {
  const entry = raw.trim();
  if (!entry || entry.startsWith("__")) return null;
  const colon = entry.indexOf(":");
  if (colon > 0) {
    const alg = entry.slice(0, colon);
    const b64 = entry.slice(colon + 1);
    if ((alg === "ed25519" || alg === "ml-dsa-87") && b64.length > 0) {
      return { alg, b64, entry };
    }
    return null;
  }
  return { alg: "ed25519", b64: entry, entry };
}

export function expectedReleaseKeyBytes(alg: ReleaseKeyAlg): number {
  return alg === "ml-dsa-87" ? MLDSA87_PUBLIC_KEY_BYTES : ED25519_PUBLIC_KEY_BYTES;
}

export function expectedReleaseSigBytes(alg: ReleaseKeyAlg): number {
  return alg === "ml-dsa-87" ? MLDSA87_SIGNATURE_BYTES : ED25519_SIGNATURE_BYTES;
}

export const RELEASE_KEYS: readonly string[] = [
  // release-1 (id 3c2d0f7ad7f9eca2): CI's RELEASE_SIGNING_KEY; its private key also kept in 1Password.
  "vJeYSXYJW04ANrn49w+I7nzS/8NFsh1MKwRCiJ8PVPI=",
  // recovery (id d3353d225efaaecd): kept offline (1Password) only, never in CI; signs a release that replaces release-1 should it be lost.
  "pvYJzkDfZGPRIPSLQ0jQDTXwhkwfbMsUtXxdVavugxc=",
];
