// Shared Bitwarden Base domain (0) exclusion list, used by both client/core-ts (deciding which logins to offer on a
// sign-in card) and station (deciding whether a tab's origin may receive the login at write time).
// Mirrors `DomainMatchBlacklist` in bitwarden/clients `libs/common/src/platform/misc/utils.ts`.

export const BITWARDEN_DOMAIN_MATCH_BLACKLIST: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["google.com", new Set(["script.google.com"])],
]);

/// Whether Base domain (0) matching for `targetHost` on registrable `baseDomain` is excluded by Bitwarden's
/// blacklist (e.g. `script.google.com` on `google.com`). Bitwarden checks only the target page host.
export function isBitwardenDomainExcluded(baseDomain: string, targetHost: string): boolean {
  const excluded = BITWARDEN_DOMAIN_MATCH_BLACKLIST.get(baseDomain.toLowerCase());
  return excluded !== undefined && excluded.has(targetHost.toLowerCase());
}
