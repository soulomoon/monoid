// A Bitwarden login's URIs with their match detection (https://bitwarden.com/help/uri-match-detection/), narrowed to
// Base domain (0) and Host (1) on sign-in cards: Starts with (2), Exact (3), Regex (4) and Never (5) are skipped
// because the card only knows the site's host. The single matched URI and its resolved rule (0 or 1) are sent to the
// station's `fill-for`, which enforces the same rule against the tab's origin right before typing
// (station/src/browser/login-match.ts).
import { getDomain } from "tldts";
import { isBitwardenDomainExcluded } from "../../../../shared/bitwarden-match.ts";

/// A URI's match detection as Bitwarden keeps it (`login.uris[].match`): 0 base domain, 1 host, 2 starts with, 3 exact,
/// 4 regular expression, 5 never; null inherits the account/organization default.
export type UriMatch = 0 | 1 | 2 | 3 | 4 | 5 | null;
export type Match = Exclude<UriMatch, null>;

/// Match rules supported on sign-in cards: Base domain (0) and Host (1).
export type CardMatch = 0 | 1;

export type UriRule = { readonly uri: string; readonly match: UriMatch };

/// The single matched URI rule sent to the station, with its effective rule resolved to 0 or 1.
export type SentRule = { readonly uri: string; readonly match: CardMatch };

/// What a URI kept without its own match detection follows unless an org policy or plugin setting sets another:
/// Bitwarden's Base domain default.
export const DEFAULT_MATCH: Match = 0;

const PSL = { allowPrivateDomains: true } as const;

/// A host as compared: lower case, no trailing dot.
const normal = (host: string) => host.trim().toLowerCase().replace(/\.+$/, "");

/// `host`'s registrable domain, private suffixes included (`alice.github.io`); itself where it has none (an address,
/// `localhost`).
const domainOf = (host: string): string => getDomain(host, PSL) ?? host;

const LDH_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

/// Whether `host` is a canonical ASCII hostname: either a canonical IPv4 literal (4 decimal octets 0..255 with no
/// leading zeros) or lower-case LDH labels (no Unicode/IDNA, percent-encoding, IPv6, uppercase, or trailing dot).
export function isCanonicalAsciiHost(host: string): boolean {
  if (host === "" || host.length > 253) return false;
  if (IPV4_RE.test(host)) {
    return host.split(".").every((o) => Number(o) <= 255);
  }
  const labels = host.split(".");
  if (/^\d+$/.test(labels[labels.length - 1]!)) return false;
  return labels.every((label) => LDH_LABEL.test(label));
}

/// Parse a card's exact secure target origin (`scheme://host[:port]`): only `https` or loopback `http`
/// (`localhost` / `127.0.0.1`), canonical ASCII host (lower-case LDH labels or IPv4 literal), and optional
/// non-default port `1..65535` (no path, query, fragment, userinfo, Unicode, percent-encoding, or IPv6). Returns
/// `null` for anything else.
export function parseCanonicalOrigin(raw: string): { scheme: "http" | "https"; hostname: string; port: string; hostPort: string; origin: string } | null {
  const m = /^(https?):\/\/([^/:?#\\]+)(?::([1-9]\d{0,4}))?$/.exec(raw);
  if (!m) return null;
  const scheme = m[1] as "http" | "https";
  const hostname = m[2]!;
  const port = m[3] ?? "";
  if (!isCanonicalAsciiHost(hostname)) return null;
  if (scheme === "http" && hostname !== "localhost" && hostname !== "127.0.0.1") return null;
  if (port !== "") {
    const n = Number(port);
    if (n < 1 || n > 65535) return null;
    if ((scheme === "http" && n === 80) || (scheme === "https" && n === 443)) return null;
  }
  const hostPort = port !== "" ? `${hostname}:${port}` : hostname;
  return { scheme, hostname, port, hostPort, origin: `${scheme}://${hostPort}` };
}

/// Parse an http(s) URI (or bare `host[:port][/...]`) into normalized hostname and `host[:port]`.
/// Scheme-less URIs are prefixed with `http://` (matching Bitwarden's `Utils.getHost`) so explicit `:443` is kept.
function parseWebUri(raw: string): { hostname: string; hostPort: string } | null {
  const text = raw.trim();
  if (text === "") return null;
  let u: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      u = new URL(text);
    } else if (/^(?:\[[^\]]+\]|[^/:]+):\d+(?:[/?#]|$)/.test(text)) {
      u = new URL(`http://${text}`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      return null;
    } else {
      u = new URL(`http://${text}`);
    }
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const hostname = normal(u.hostname);
  if (!isCanonicalAsciiHost(hostname)) return null;
  const hostPort = u.port !== "" ? `${hostname}:${u.port}` : hostname;
  return { hostname, hostPort };
}

/// The host of `uri` as Bitwarden reads one; null where it names no canonical web host.
export function hostOf(uri: string): string | null {
  return parseWebUri(uri)?.hostname ?? null;
}

/// Whether `r` (already resolved to Base domain 0 or Host 1) matches the card's exact canonical origin `site`.
/// - Host (1): login's host (and port, when present) must equal the card's host[:port] exactly.
/// - Base domain (0): same registrable domain with private suffixes (`allowPrivateDomains: true`), honoring
///   Bitwarden's `DomainMatchBlacklist` on the target host (e.g. `script.google.com` on `google.com`).
export function ruleMayFill(r: SentRule, site: string): boolean {
  const target = parseCanonicalOrigin(site);
  const login = parseWebUri(r.uri);
  if (target === null || login === null) return false;
  if (r.match === 1) return login.hostPort === target.hostPort;
  const dTarget = domainOf(target.hostname);
  const dLogin = domainOf(login.hostname);
  if (dTarget !== dLogin) return false;
  return !isBitwardenDomainExcluded(dTarget, target.hostname);
}

/// Return the first URI rule matching `site` under Base domain (0) or Host (1), or `null` if none matches.
/// URIs whose effective rule (`r.match ?? fallback`) is Starts with (2), Exact (3), Regex (4) or Never (5) are skipped.
export function matchSiteUri(site: string, rules: readonly UriRule[], fallback: Match = DEFAULT_MATCH): SentRule | null {
  for (const r of rules) {
    const uri = r.uri.trim();
    if (uri === "") continue;
    const match: Match = r.match ?? fallback;
    if (match !== 0 && match !== 1) continue;
    const candidate: SentRule = { uri, match };
    if (ruleMayFill(candidate, site)) return candidate;
  }
  return null;
}

/// A URI's `match` as Bitwarden sends it (a number 0 to 5; anything else the default).
export function uriMatchOf(v: unknown): UriMatch {
  return v === 0 || v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : null;
}
