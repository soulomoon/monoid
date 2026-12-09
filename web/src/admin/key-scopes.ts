// Pure scope-verification helper for Admin API key creation in the operator console.
// Guards against version skew (e.g. a new console talking to a rolled-back Cloud API that ignores `scopes` and mints
// a legacy full-access key with no `scopes` field) by revoking any mismatched key immediately and failing closed.
import type { AdminKeyScope } from "../../../cloud/src/types.ts";

/** Normalizes a scope list into a sorted, deduplicated array for exact-set comparison. */
export function normalizeAdminScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes)].sort();
}

/** Returns true iff `granted` is a string array whose unique elements match `requested` exactly. */
export function grantedScopesMatch(requested: readonly AdminKeyScope[], granted: unknown): granted is AdminKeyScope[] {
  if (!Array.isArray(granted) || !granted.every((s): s is string => typeof s === "string")) return false;
  const expected = normalizeAdminScopes(requested);
  const actual = normalizeAdminScopes(granted);
  return expected.length === actual.length && expected.every((s, i) => s === actual[i]);
}

export type CreatedAdminKeyLike = {
  id: string;
  key: string;
  origin: string;
  host: string;
  scopes?: AdminKeyScope[];
};

export type AdminKeyScopeMismatchCode = "scope_mismatch_revoked" | "scope_mismatch_revoke_failed";

export class AdminKeyScopeMismatchError extends Error {
  readonly code: AdminKeyScopeMismatchCode;
  readonly keyId: string;
  constructor(code: AdminKeyScopeMismatchCode, keyId: string, message: string) {
    super(message);
    this.name = "AdminKeyScopeMismatchError";
    this.code = code;
    this.keyId = keyId;
  }
}

/**
 * Runs `create()` and verifies the server returned the exact requested `scopes`.
 * On missing or mismatched `scopes`, immediately calls `revoke(made.id)` and throws `AdminKeyScopeMismatchError`
 * distinguishing whether automatic revocation succeeded or requires manual operator cleanup.
 */
export async function createScopedAdminKey<T extends CreatedAdminKeyLike>(
  requested: readonly AdminKeyScope[],
  create: () => Promise<T>,
  revoke: (id: string) => Promise<unknown>,
  messages: { revoked: string; revokeFailed: (id: string) => string },
): Promise<T & { scopes: AdminKeyScope[] }> {
  const made = await create();
  if (grantedScopesMatch(requested, made.scopes)) {
    return { ...made, scopes: made.scopes };
  }
  try {
    await revoke(made.id);
  } catch {
    throw new AdminKeyScopeMismatchError("scope_mismatch_revoke_failed", made.id, messages.revokeFailed(made.id));
  }
  throw new AdminKeyScopeMismatchError("scope_mismatch_revoked", made.id, messages.revoked);
}
