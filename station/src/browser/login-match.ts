// Whether a password manager's login may be typed into a page, decided by the station on the page's own origin just
// before typing (vault/signin.ts `fill-for`): only Base domain (0) and Host (1) are supported.
// - 0 Base domain: same registrable domain of the public suffix list (private suffixes included, so `alice.github.io`
//   is not `mallory.github.io`), honoring Bitwarden's shared `DomainMatchBlacklist` (e.g. `script.google.com` is
//   excluded from `google.com`), and falling back to host equality for IPs / `localhost`.
// - 1 Host: exact normalized host and port equality.
import { isBitwardenDomainExcluded } from "../../../shared/bitwarden-match.ts";
import { normalizeHost, registrableDomain } from "./psl.ts";

export type LoginMatch = 0 | 1;
export type LoginRule = { uri: string; match: LoginMatch };

const URI_LONGEST = 2048;

/// Parse an http(s) URI (or bare `host[:port][/...]`) as Bitwarden reads one.
/// Scheme-less URIs are prefixed with `http://` (matching Bitwarden's `Utils.getHost`) so explicit `:443` is kept.
function parsed(uri: string): URL | null {
  const text = uri.trim();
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
  return u.protocol === "http:" || u.protocol === "https:" ? u : null;
}

/// Validate `v` as a single `{ uri, match: 0 | 1 }` login rule; null otherwise.
export function loginRuleOf(v: unknown): LoginRule | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const { uri, match } = v as { uri?: unknown; match?: unknown };
  if (typeof uri !== "string" || uri.trim() === "" || uri.length > URI_LONGEST) return null;
  if (match !== 0 && match !== 1) return null;
  const trimmed = uri.trim();
  if (parsed(trimmed) === null) return null;
  return { uri: trimmed, match };
}

const hostOf = (u: URL) => normalizeHost(u.hostname);
const domainOf = (h: string) => (h === "" ? "" : (registrableDomain(h) ?? h));

/// Whether `r` (Base domain 0 or Host 1) lets its login be typed into `page`.
export function ruleMatches(r: LoginRule, page: URL): boolean {
  const u = parsed(r.uri);
  if (u === null) return false;
  const lh = hostOf(u);
  const ph = hostOf(page);
  if (lh === "" || ph === "") return false;
  if (r.match === 1) return lh === ph && u.port === page.port;
  const dl = domainOf(lh);
  const dp = domainOf(ph);
  if (dl === "" || dl !== dp) return false;
  return !isBitwardenDomainExcluded(dp, ph);
}

/// Whether `rule` lets its login be typed into the page at `url`.
export function loginMatches(url: string, rule: LoginRule): boolean {
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  return ruleMatches(rule, page);
}
