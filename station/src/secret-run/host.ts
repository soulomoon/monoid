// Host allowlist matching shared by the secret-run proxy and grant keepers.

/// Whether `host` is one of `patterns`: the same name, or under a `*.` pattern's domain (not the domain itself).
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}
