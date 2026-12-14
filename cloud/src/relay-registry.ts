// The cloud's list of relays (relays.ts), kept by the Directory (directory.ts `relayEnrolled` and the rest) and told to
// every station in its state frame and every device in its `/v1/me` as it changes: what a deploy's config used to say
// (RELAY_URLS and the rest), which the Directory took as its list once (2026-11-17). Its operator keeps it, on
// the console or with ADMIN_TOKEN (api.ts `relayAdmin`): a relay put on it, a name changed, one taken off.
//
// A relay of another's is never put on it by deploying one (the user, 2026-11-17): only the operator puts one, or a
// relay holding a token the operator made for it (`relay_tokens`, a day, used once, naming what the relay is called and
// maybe its URL), which it gives `POST /v1/relays/enroll` from its machine (relay-enroll.sh). It is given a secret
// of its own then, kept here as its digest, which its counters come with (relay-load.sh, relay-load.ts); one listed
// with none (as the config listed them) is believed by the address its counters come from, as before. The cloud does
// not reach a relay to see that it answers (a Worker reaches no bare address, nor most ports): a device and a station
// measure each relay and pass over one that does not answer (client/core-ts mesh.ts), and the console shows one whose
// counters stopped coming. Who may carry packets through a relay is not asked: they are end to end encrypted, and a
// relay that asked the cloud would stop carrying them while the cloud is down.
import type { ProbeLine } from "./probes";
import type { Listed, Relays } from "./relays";
import { allRelayUrls, relayUrl, sameUrl } from "./relays";

export const RELAY_TABLES = `
  CREATE TABLE IF NOT EXISTS relays (url TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', target TEXT, secret_hash TEXT, added_at INTEGER NOT NULL, added_by TEXT NOT NULL DEFAULT '', quarantined_at INTEGER, move_to TEXT);
  CREATE TABLE IF NOT EXISTS relay_tokens (token_hash TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT, target TEXT, made_by TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;

/** At most this many on the list: every station's state frame and every `/v1/me` carries it whole. */
export const RELAYS_MOST = 32;
/** How long a token made for a relay is good for. */
export const RELAY_TOKEN_TTL_SEC = 86_400;
/** At most this long a name. */
const NAME_MOST = 40;
/** How long a listed relay must be silent on `POST /v1/relays/load` before auto-quarantine can exclude it. */
export const QUARANTINE_SILENT_SEC = 30 * 60;
/** Grace period after a relay is first added before auto-quarantine can exclude it. */
export const QUARANTINE_GRACE_SEC = 30 * 60;
/** Maximum age of Globalping probe results used to confirm a silent relay is completely unreachable. */
export const QUARANTINE_PROBE_MAX_AGE_SEC = 2 * 3600;
/** Maximum number of allowed move targets (`move_to`) per relay. */
export const RELAY_MOVE_TO_MAX = 16;
/** How long the current URL must be quiet on `POST /v1/relays/load` before a movable relay may switch to another allowed target. */
export const RELAY_MOVE_QUIET_SEC = 150;
/** How often the cron reconciles relay quarantine between probe rounds, in minutes. */
export const QUARANTINE_CHECK_EVERY_MIN = 10;

/** A relay on the list as the console shows it: when it was put there and by whom (an email, `admin-token` by ADMIN_TOKEN, `config` for one the
 * deploy's config listed, `token` for one that came with a token), whether it has a secret of its own, when it was auto-quarantined (null: active),
 * and the operator-approved IPv4 (or IPv4:port) targets it may move to on its own (`null`: immovable). */
export type RelayListed = Listed & { added_at: number; added_by: string; enrolled: boolean; quarantined_at: number | null; move_to: string[] | null };
/** What the operator says of a relay to put on the list, or of a token to make for one. */
export type RelayTokenInput = { name?: unknown; url?: unknown; target?: unknown; move_to?: unknown };
/** Per-relay row fields needed by quarantine reconciliation. */
export type RelayQuarantineRow = { url: string; target: string | null; added_at: number; quarantined_at: number | null };
/** Snapshot of load-sample freshness and latest reachability probes from RelayLoad. */
export type RelayHealthSnapshot = {
  lastSampled: Record<string, number | null>;
  probes: Record<string, { at: number; lines: ProbeLine[] }>;
};
/** A quarantine state transition to apply to `relays`. */
export type QuarantineChange = { url: string; quarantined_at: number | null };

/** Whether a single Globalping TCP probe reached the relay at all. Relays with partial/regional packet loss still return true. */
export const isProbeReachable = (line: ProbeLine): boolean =>
  line.status === "finished" && line.rtt_avg !== undefined && (line.loss === undefined || line.loss < 100);

/**
 * Pure quarantine policy for official listed relays:
 * - Only long-term disconnected relays are quarantined: BOTH silent on load reporting (>= QUARANTINE_SILENT_SEC, after
 *   QUARANTINE_GRACE_SEC from added_at) AND 100% unreachable across all fresh probe lines.
 * - Relays with regional packet loss or active traffic elsewhere (fresh load samples OR any reachable probe line) are NEVER quarantined.
 * - A quarantined relay recovers immediately on fresh load samples OR any reachable probe line.
 * - Fail-open safety floor: never quarantine every non-own listed relay simultaneously.
 */
export function evaluateRelayQuarantine(
  own: string,
  rows: RelayQuarantineRow[],
  health: RelayHealthSnapshot,
  now: number,
): QuarantineChange[] {
  const ownNorm = sameUrl(own);
  const candidates = rows.filter((r) => r.target === null && sameUrl(r.url) !== ownNorm);
  if (candidates.length === 0) return [];

  const want = new Map<string, boolean>();
  for (const r of candidates) {
    const sampled = health.lastSampled[r.url] ?? null;
    const sampleFresh = sampled !== null && now - sampled < QUARANTINE_SILENT_SEC;
    const probe = health.probes[r.url];
    const probeFresh = probe !== undefined && now - probe.at <= QUARANTINE_PROBE_MAX_AGE_SEC && probe.lines.length > 0;
    const probeAnyReachable = probeFresh && probe.lines.some(isProbeReachable);
    const probeAllDead = probeFresh && !probeAnyReachable;

    if (r.quarantined_at !== null) {
      want.set(r.url, !(sampleFresh || probeAnyReachable));
    } else {
      const pastGrace = now - r.added_at >= QUARANTINE_GRACE_SEC;
      want.set(r.url, pastGrace && !sampleFresh && probeAllDead);
    }
  }

  // Fail-open floor: if every candidate relay would be quarantined simultaneously, quarantine none.
  if (candidates.every((c) => want.get(c.url))) {
    for (const c of candidates) want.set(c.url, false);
  }

  const changes: QuarantineChange[] = [];
  for (const r of candidates) {
    const was = r.quarantined_at !== null;
    const next = want.get(r.url) ?? false;
    if (was !== next) changes.push({ url: r.url, quarantined_at: next ? now : null });
  }
  return changes;
}

const nameOf = (raw: unknown): string | null => (raw === undefined || raw === null ? "" : typeof raw === "string" && raw.trim().length <= NAME_MOST ? raw.trim() : null);

/** Strict dotted-quad IPv4 literal check (no leading zeros except "0"). */
export function isIpv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

/** Parse one `move_to` entry: `IPv4` (keeps current port) or `IPv4:port` (1..65535). */
function parseMoveTarget(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const colon = s.indexOf(":");
  if (colon === -1) return isIpv4Literal(s) ? s : null;
  const host = s.slice(0, colon);
  const portStr = s.slice(colon + 1);
  if (!isIpv4Literal(host) || !/^[1-9]\d{0,4}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return null;
  return `${host}:${port}`;
}

/** Parse operator `move_to` input: `null`/`""`/`[]` clears; comma-separated string or string array of 1..16 IPv4 / IPv4:port entries. */
export function parseMoveTo(raw: unknown): string[] | null | "invalid_move_to" {
  if (raw === null || raw === "") return null;
  let items: string[];
  if (typeof raw === "string") {
    items = raw.split(",").map((s) => s.trim());
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    if (!raw.every((x): x is string => typeof x === "string")) return "invalid_move_to";
    items = raw.map((s) => s.trim());
  } else {
    return "invalid_move_to";
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const parsed = parseMoveTarget(item);
    if (parsed === null) return "invalid_move_to";
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  if (out.length === 0 || out.length > RELAY_MOVE_TO_MAX) return "invalid_move_to";
  return out;
}

/** Decode stored SQLite `move_to` column (comma-separated string or NULL). */
export function parseStoredMoveTo(stored: unknown): string[] | null {
  if (typeof stored !== "string" || stored === "") return null;
  const parsed = parseMoveTo(stored);
  return Array.isArray(parsed) ? parsed : null;
}

/** Whether `candidateUrl` is an authorized move target from `currentUrl` under `moveTo`.
 * Both URLs must be bare IPv4 literals with identical scheme and pathname; a bare `IPv4` entry keeps the current port,
 * while an `IPv4:port` entry authorizes that exact port. */
export function moveTargetAllowed(moveTo: string[], currentUrl: string, candidateUrl: string): boolean {
  let cur: URL;
  let cand: URL;
  try {
    cur = new URL(currentUrl);
    cand = new URL(candidateUrl);
  } catch {
    return false;
  }
  if (cur.protocol !== cand.protocol || cur.pathname !== cand.pathname) return false;
  const curHost = cur.hostname.replace(/^\[|\]$/g, "");
  const candHost = cand.hostname.replace(/^\[|\]$/g, "");
  if (!isIpv4Literal(curHost) || !isIpv4Literal(candHost)) return false;
  const defaultPort = cur.protocol === "https:" ? "443" : "80";
  const curPort = cur.port || defaultPort;
  const candPort = cand.port || defaultPort;
  for (const entry of moveTo) {
    const colon = entry.indexOf(":");
    if (colon === -1) {
      if (entry === candHost && curPort === candPort) return true;
    } else {
      if (entry.slice(0, colon) === candHost && entry.slice(colon + 1) === candPort) return true;
    }
  }
  return false;
}

/**
 * A relay to put on the list as `input` says: its URL as one is kept, its name, and (an entry) the relay of the list it
 * is a way into; or why it cannot be (`invalid_relay`, `invalid_name`, `invalid_target`, `invalid_move_to`, `too_many_relays`). A URL on
 * the list already is put anew (its name, what it is a way into); the cloud's own relay only named.
 */
export function relayPut(input: RelayTokenInput, r: Relays, insecure: boolean): (Listed & { move_to?: string[] | null }) | string {
  const url = relayUrl(input.url, insecure);
  if (url === null) return "invalid_relay";
  const name = nameOf(input.name);
  if (name === null) return "invalid_name";
  let target: string | null = null;
  if (input.target !== undefined && input.target !== null && input.target !== "") {
    const said = relayUrl(input.target, insecure);
    const all = allRelayUrls(r);
    const relay = said === null ? undefined : all.find((u) => sameUrl(u) === sameUrl(said));
    // An entry is a way into a relay of the list, and is no relay itself (the cloud's own one either).
    if (relay === undefined || all.some((u) => sameUrl(u) === sameUrl(url))) return "invalid_target";
    target = relay;
  }
  let move_to: string[] | null | undefined;
  if (input.move_to !== undefined) {
    const parsed = parseMoveTo(input.move_to);
    if (parsed === "invalid_move_to") return "invalid_move_to";
    if (parsed !== null && (target !== null || sameUrl(url) === sameUrl(r.own) || !isIpv4Literal(new URL(url).hostname.replace(/^\[|\]$/g, "")))) {
      return "invalid_move_to";
    }
    move_to = parsed;
  }
  if (!r.listed.some((l) => sameUrl(l.url) === sameUrl(url)) && r.listed.length >= RELAYS_MOST) return "too_many_relays";
  return move_to !== undefined ? { url, name, target, move_to } : { url, name, target };
}

/** A token to make for a relay as `input` says: what it will be called, and the URL it must enroll (null: any, the
 * machine saying its own as it enrolls), and what it is a way into (an entry of a relay of the list); or why it
 * cannot be. */
export function relayTokenOf(input: RelayTokenInput, r: Relays, insecure: boolean): { name: string; url: string | null; target: string | null } | string {
  const name = nameOf(input.name);
  if (name === null || name === "") return "invalid_name";
  if (input.url === undefined || input.url === null || input.url === "") {
    if (input.target === undefined || input.target === null || input.target === "") return { name, url: null, target: null };
    // An entry whose machine says its URL as it enrolls (relay-enroll.sh): a way into a relay of the list.
    const said = relayUrl(input.target, insecure);
    const relay = said === null ? undefined : allRelayUrls(r).find((u) => sameUrl(u) === sameUrl(said));
    return relay === undefined ? "invalid_target" : { name, url: null, target: relay };
  }
  const put = relayPut({ ...input, name }, r, insecure);
  return typeof put === "string" ? put : { name, url: put.url, target: put.target };
}
