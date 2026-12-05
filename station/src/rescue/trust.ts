// Offline trust snapshot (<data>/rescue/trust.json + .bak), domain-separated rescue identity binding
// (<data>/rescue/node_id signed by station_key), and verified peer rescue cache (<data>/rescue/peers.json).
//
// Synced 1:1 with `pion/station-main/packages/station_cloud/src/rescue_trust.pion` and consumed offline
// by `station/native/rescue` (`stillfail-rescue`).
import { createPublicKey, randomBytes, verify as edVerify } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { StationKey } from "../cloud/key.ts";
import type { Cloud } from "../cloud/state.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { onRelaysChanged, oursOff } from "../mesh/relays.ts";
import { offRelays, sameUrl, type Ways, waysOf, workspaceRelays } from "../mesh/ways.ts";

/// Domain-separated binding prefix signed by the station's `<data>/mesh/secret.key`:
/// - v1: `"stillfail-rescue-bind-v1\0" || stationId || rescueId`
/// - v2: `"stillfail-rescue-bind-v2\0" || stationId || rescueId || "\0" || canonicalAddrsJoined || "\0" || expiryMs`
export const RESCUE_BIND_PREFIX = "stillfail-rescue-bind-v1\0";
export const RESCUE_BIND_V2_PREFIX = "stillfail-rescue-bind-v2\0";
export const RESCUE_BIND_V2_TTL_MS = 24 * 60 * 60 * 1000;
export const RESCUE_TRUST_VERSION = 1;
export const RESCUE_TRUST_DEBOUNCE_MS = 1000;
export const RESCUE_MAX_DIRECT_CANDIDATES = 4;
export const RESCUE_MAX_RAW_DIRECT_SCAN = 64;
export const RESCUE_MIN_DIRECT_PORT = 1024;

// SubjectPublicKeyInfo (SPKI) DER prefix for a raw 32-byte Ed25519 public key.
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export type DirectDialPolicy = {
  /// Loopback (`127.0.0.0/8`, `::1`) is rejected by default in production and allowed
  /// only when explicitly enabled for local loopback tests.
  allowLoopback?: boolean;
};

export type RejectedDirectCandidate = {
  raw: string;
  reason: string;
};

export type DirectCandidateValidation = {
  accepted: string[];
  rejected: RejectedDirectCandidate[];
};

export type RescueWorkspaceTrust = {
  id: string;
  rig: boolean;
  safeMode: boolean;
  allowedPeers: string[];
  relays: string[];
  disabledRelays: string[];
};

export type RescueTrustSnapshot = {
  v: 1;
  updatedAt: number;
  stationId: string;
  workspaces: RescueWorkspaceTrust[];
  oursOff: boolean;
};

export type RescueBinding = {
  rescueId: string;
  rescueBindSig: string;
  rescueDirectAddrs?: string[];
  rescueDirectExpiryMs?: number;
  rescueBindV2Sig?: string;
};

export type RescuePeerEntry = {
  stationId: string;
  name: string;
  rescueId: string;
  rescueBindSig: string;
  directAddrs?: string[];
  directExpiryMs?: number;
  rescueBindV2Sig?: string;
  relays: string[];
  disabledRelays: string[];
  updatedAt: number;
};

export const rescueDir = (data: string) => join(data, "rescue");
export const rescueNodeIdPath = (data: string) => join(rescueDir(data), "node_id");
export const rescueDirectAddrsPath = (data: string) => join(rescueDir(data), "direct_addrs.json");
export const rescueTrustPath = (data: string) => join(rescueDir(data), "trust.json");
export const rescueTrustBakPath = (data: string) => join(rescueDir(data), "trust.json.bak");
export const rescuePeersPath = (data: string) => join(rescueDir(data), "peers.json");
/// The station's relay token handed on to its rescue daemon (`rescueRelayToken`), which `stillfail-rescue` reads and
/// gives its relays (station/native/rescue/src/mesh.rs): it never reads the station's key.
export const rescueRelayTokenPath = (data: string) => join(rescueDir(data), "relay-token");

/// What still.fail's relays check a token handed on by its owner's key to another endpoint against (zzj3720/iroh
/// `iroh_relay::delegate`): `<RELAY_HAND_ON>:<endpoint id hex>:<token>`.
export const RELAY_HAND_ON = "stillfail-relay-delegate/1";

function parseStrictPort(portStr: string): { port: number } | { error: string } {
  if (portStr.length === 0 || portStr.length > 5 || !/^[0-9]+$/.test(portStr)) {
    return { error: "invalid port" };
  }
  if (portStr.length > 1 && portStr.startsWith("0")) {
    return { error: "non-canonical port rejected" };
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return { error: "invalid port" };
  }
  if (port === 0) return { error: "port 0 rejected" };
  if (port < RESCUE_MIN_DIRECT_PORT) return { error: "privileged port rejected" };
  return { port };
}

function parseStrictIpv4(host: string): { octets: [number, number, number, number] } | { error: string } {
  const parts = host.split(".");
  if (parts.length !== 4) return { error: "invalid literal ip:port" };
  const octets: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const p = parts[i]!;
    if (p.length === 0 || p.length > 3 || !/^[0-9]+$/.test(p)) {
      return { error: "invalid literal ip:port" };
    }
    if (p.length > 1 && p.startsWith("0")) {
      return { error: "non-canonical ipv4 encoding rejected" };
    }
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return { error: "invalid literal ip:port" };
    }
    octets[i] = n;
  }
  return { octets };
}

function parseStrictIpv6Groups(host: string): { groups: number[] } | { error: string } {
  if (host.length === 0 || host.includes("%")) {
    return { error: "invalid literal ip:port" };
  }
  if (host.includes(".")) {
    return { error: "embedded ipv4 in ipv6 literal rejected" };
  }
  const halves = host.split("::");
  if (halves.length > 2) return { error: "invalid literal ip:port" };
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.length === 0 || tok.length > 4 || !/^[0-9a-fA-F]+$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]!);
  if (left === null) return { error: "invalid literal ip:port" };
  if (halves.length === 1) {
    if (left.length !== 8) return { error: "invalid literal ip:port" };
    return { groups: left };
  }
  const right = parseSide(halves[1]!);
  if (right === null) return { error: "invalid literal ip:port" };
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return { error: "invalid literal ip:port" };
  return { groups: [...left, ...Array<number>(missing).fill(0), ...right] };
}

/// Formats 8 IPv6 16-bit groups in canonical lowercase RFC 5952 compressed form
/// (matching Rust `Ipv6Addr::to_string()` byte-for-byte for cross-language `binding v2` signatures).
function formatRfc5952Ipv6(groups: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
  return `${left}::${right}`;
}

/// Validates direct-dial candidate addresses fail-closed using **filter -> dedupe -> truncate to 4**.
/// 1:1 parity with Rust `station/native/rescue/src/direct.rs` and Pion
/// `pion/station-main/packages/station_cloud/src/rescue_trust.pion`.
export function validateDirectDialCandidates(
  raw: readonly string[] | undefined,
  policy: DirectDialPolicy = {},
): DirectCandidateValidation {
  if (!raw || raw.length === 0) {
    return { accepted: [], rejected: [] };
  }
  const allowLoopback = policy.allowLoopback === true;
  const accepted: string[] = [];
  const rejected: RejectedDirectCandidate[] = [];
  const seen = new Set<string>();
  const scanLen = Math.min(raw.length, RESCUE_MAX_RAW_DIRECT_SCAN);

  for (let idx = 0; idx < scanLen; idx++) {
    const item = raw[idx];
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > 64 ||
      /[\s\x00-\x1f\x7f]/.test(item) ||
      item.includes("://") ||
      item.includes("/") ||
      item.includes("%")
    ) {
      rejected.push({ raw: String(item ?? ""), reason: "malformed candidate syntax" });
      continue;
    }

    if (item.startsWith("[")) {
      const closeIdx = item.indexOf("]:");
      if (closeIdx < 1) {
        rejected.push({ raw: item, reason: "invalid literal ip:port" });
        continue;
      }
      const host = item.slice(1, closeIdx);
      const portStr = item.slice(closeIdx + 2);
      const pRes = parseStrictPort(portStr);
      if ("error" in pRes) {
        rejected.push({ raw: item, reason: pRes.error });
        continue;
      }
      const gRes = parseStrictIpv6Groups(host);
      if ("error" in gRes) {
        rejected.push({ raw: item, reason: gRes.error });
        continue;
      }
      const g = gRes.groups;
      const isUnspecified = g.every((x) => x === 0);
      if (isUnspecified) {
        rejected.push({ raw: item, reason: "unspecified address rejected" });
        continue;
      }
      const isLoopback = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
      if (isLoopback) {
        if (!allowLoopback) {
          rejected.push({ raw: item, reason: "loopback address rejected" });
          continue;
        }
      } else {
        const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
        const isV4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
        const isV4Translated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
        if (isV4Mapped || isV4Compat || isV4Translated) {
          rejected.push({ raw: item, reason: "ipv4-mapped/compatible/translated ipv6 address rejected" });
          continue;
        }
        const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0x0001 || (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0));
        if (isNat64) {
          rejected.push({ raw: item, reason: "nat64 address rejected" });
          continue;
        }
        if (g[0] === 0x2002) {
          rejected.push({ raw: item, reason: "6to4 address rejected" });
          continue;
        }
        if (g[0] === 0x2001 && g[1] === 0x0000) {
          rejected.push({ raw: item, reason: "teredo address rejected" });
          continue;
        }
        if ((g[0]! & 0xffc0) === 0xfe80) {
          rejected.push({ raw: item, reason: "link-local/metadata address rejected" });
          continue;
        }
        if ((g[0]! & 0xffc0) === 0xfec0) {
          rejected.push({ raw: item, reason: "site-local address rejected" });
          continue;
        }
        if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
          rejected.push({ raw: item, reason: "cloud metadata address rejected" });
          continue;
        }
        if ((g[0]! & 0xff00) === 0xff00) {
          rejected.push({ raw: item, reason: "multicast address rejected" });
          continue;
        }
      }
      const canon = `[${formatRfc5952Ipv6(g)}]:${pRes.port}`;
      if (seen.has(canon)) continue;
      seen.add(canon);
      if (accepted.length >= RESCUE_MAX_DIRECT_CANDIDATES) {
        rejected.push({ raw: item, reason: "direct candidate limit reached" });
      } else {
        accepted.push(canon);
      }
      continue;
    }

    const colon = item.lastIndexOf(":");
    if (colon <= 0) {
      rejected.push({ raw: item, reason: "invalid literal ip:port" });
      continue;
    }
    const host = item.slice(0, colon);
    if (host.includes(":")) {
      rejected.push({ raw: item, reason: "unbracketed ipv6 rejected" });
      continue;
    }
    const portStr = item.slice(colon + 1);
    const pRes = parseStrictPort(portStr);
    if ("error" in pRes) {
      rejected.push({ raw: item, reason: pRes.error });
      continue;
    }
    const v4Res = parseStrictIpv4(host);
    if ("error" in v4Res) {
      rejected.push({ raw: item, reason: v4Res.error });
      continue;
    }
    const [a, b, c, d] = v4Res.octets;
    if (a === 0) {
      rejected.push({ raw: item, reason: "unspecified address rejected" });
      continue;
    }
    if (a === 127) {
      if (!allowLoopback) {
        rejected.push({ raw: item, reason: "loopback address rejected" });
        continue;
      }
    } else if (a === 169 && b === 254) {
      rejected.push({ raw: item, reason: "link-local/metadata address rejected" });
      continue;
    } else if (a === 100 && b === 100 && c === 100 && d === 200) {
      rejected.push({ raw: item, reason: "cloud metadata address rejected" });
      continue;
    } else if (a === 198 && (b === 18 || b === 19)) {
      rejected.push({ raw: item, reason: "benchmarking/fake-ip address rejected" });
      continue;
    } else if (a >= 224 && a <= 239) {
      rejected.push({ raw: item, reason: "multicast address rejected" });
      continue;
    } else if (a >= 240) {
      rejected.push({ raw: item, reason: "reserved/broadcast address rejected" });
      continue;
    }
    const canon = `${a}.${b}.${c}.${d}:${pRes.port}`;
    if (seen.has(canon)) continue;
    seen.add(canon);
    if (accepted.length >= RESCUE_MAX_DIRECT_CANDIDATES) {
      rejected.push({ raw: item, reason: "direct candidate limit reached" });
    } else {
      accepted.push(canon);
    }
  }
  if (raw.length > RESCUE_MAX_RAW_DIRECT_SCAN) {
    rejected.push({ raw: `(${raw.length - RESCUE_MAX_RAW_DIRECT_SCAN} extra candidates)`, reason: "direct candidate limit reached" });
  }
  return { accepted, rejected };
}

export function isValidRescueNodeId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw);
}

export function isValidHexSig(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{128}$/.test(raw);
}

export function rescueBindingPayload(stationId: string, rescueId: string): Buffer {
  return Buffer.from(`${RESCUE_BIND_PREFIX}${stationId}${rescueId}`, "utf8");
}

export function signRescueBinding(key: StationKey, rescueId: string): RescueBinding | null {
  if (!isValidRescueNodeId(key.id) || !isValidRescueNodeId(rescueId)) return null;
  const sig = key.sign(`${RESCUE_BIND_PREFIX}${key.id}${rescueId}`);
  return { rescueId, rescueBindSig: sig };
}

export function verifyRescueBinding(stationId: string, rescueId: string, sigHex: string): boolean {
  if (!isValidRescueNodeId(stationId) || !isValidRescueNodeId(rescueId) || !isValidHexSig(sigHex)) return false;
  try {
    const pubDer = Buffer.concat([SPKI_ED25519, Buffer.from(stationId, "hex")]);
    const pubKey = createPublicKey({ key: pubDer, format: "der", type: "spki" });
    return edVerify(null, rescueBindingPayload(stationId, rescueId), pubKey, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}

export function rescueBindingV2Payload(
  stationId: string,
  rescueId: string,
  canonicalAddrs: readonly string[],
  expiryMs: number,
): Buffer {
  return Buffer.from(
    `${RESCUE_BIND_V2_PREFIX}${stationId}${rescueId}\0${canonicalAddrs.join(",")}\0${Math.floor(expiryMs)}`,
    "utf8",
  );
}

export function signRescueBindingV2(
  key: StationKey,
  rescueId: string,
  rawDirectAddrs: readonly string[],
  expiryMs: number,
  policy: DirectDialPolicy = {},
): RescueBinding | null {
  const base = signRescueBinding(key, rescueId);
  if (base === null) return null;
  const validated = validateDirectDialCandidates(rawDirectAddrs, policy);
  if (validated.accepted.length === 0 || !Number.isSafeInteger(expiryMs) || expiryMs <= 0) {
    return base;
  }
  const payload = rescueBindingV2Payload(key.id, rescueId, validated.accepted, expiryMs);
  const sigV2 = key.sign(payload.toString("utf8"));
  return {
    ...base,
    rescueDirectAddrs: validated.accepted,
    rescueDirectExpiryMs: expiryMs,
    rescueBindV2Sig: sigV2,
  };
}

export function verifyRescueBindingV2(
  stationId: string,
  rescueId: string,
  rawDirectAddrs: readonly string[],
  expiryMs: number,
  sigHex: string,
  nowMs?: number,
  policy: DirectDialPolicy = {},
): string[] | null {
  if (!isValidRescueNodeId(stationId) || !isValidRescueNodeId(rescueId) || !isValidHexSig(sigHex)) return null;
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= 0) return null;
  if (nowMs !== undefined && nowMs > expiryMs) return null;
  if (!Array.isArray(rawDirectAddrs) || rawDirectAddrs.length === 0 || rawDirectAddrs.length > RESCUE_MAX_DIRECT_CANDIDATES) {
    return null;
  }
  const validated = validateDirectDialCandidates(rawDirectAddrs, policy);
  if (validated.rejected.length > 0 || validated.accepted.length !== rawDirectAddrs.length) {
    return null;
  }
  try {
    const pubDer = Buffer.concat([SPKI_ED25519, Buffer.from(stationId, "hex")]);
    const pubKey = createPublicKey({ key: pubDer, format: "der", type: "spki" });
    const ok = edVerify(null, rescueBindingV2Payload(stationId, rescueId, validated.accepted, expiryMs), pubKey, Buffer.from(sigHex, "hex"));
    return ok ? validated.accepted : null;
  } catch {
    return null;
  }
}

/// Lazily reads `<data>/rescue/node_id` (rejecting symlinks and non-64-hex values).
export async function readOwnRescueId(data: string): Promise<string | null> {
  const path = rescueNodeIdPath(data);
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 256) return null;
    const raw = (await readFile(path, "utf8")).trim();
    return isValidRescueNodeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

/// The station's relay token handed on to its rescue daemon `rescueId`: `<token>~<the station key's signature over
/// RELAY_HAND_ON:rescueId:token, base64url>`, which the relays take from that endpoint alone and only while the token
/// holds.
export function rescueRelayToken(key: StationKey, rescueId: string, token: string): string {
  return `${token}~${Buffer.from(key.sign(`${RELAY_HAND_ON}:${rescueId}:${token}`), "hex").toString("base64url")}`;
}

/// How often the station looks whether this machine's rescue said a new id (`<data>/rescue/node_id`): one installed or
/// given a new key after the last token came is handed it then.
export const RESCUE_ID_LOOK_MS = 60_000;

/// The station's relay token handed on to this machine's rescue daemon (mesh.ts): written to `<data>/rescue/relay-token`
/// (0600) as each token comes, the same again too, and as the rescue's id (`<data>/rescue/node_id`) is seen to be new;
/// nothing where the rescue said no id. The rescue keeps reaching still.fail's relays only while the last one written
/// holds: a station stopped for longer than a token's life leaves it with none they take.
export class RescueRelayToken {
  #token: string | null = null;
  #handedTo: string | null = null;
  #writing: Promise<boolean> = Promise.resolve(false);
  readonly #data: string;
  readonly #key: StationKey;

  constructor(data: string, key: StationKey) {
    this.#data = data;
    this.#key = key;
  }

  /// A token come (or the one kept, at start): handed on.
  hand(token: string): Promise<boolean> {
    if (token.length === 0) return this.#writing;
    this.#token = token;
    return this.#turn(true);
  }

  /// The rescue's id read again: handed on where it is not the one handed to.
  look(): Promise<boolean> {
    return this.#turn(false);
  }

  /// One write at a time, the newest token last: each runs whatever the one before it came to. One that fails leaves
  /// the rescue handed nothing known, so the next look hands it the token again.
  #turn(always: boolean): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const token = this.#token;
      if (token === null) return false;
      const rescueId = await readOwnRescueId(this.#data);
      if (rescueId === null || (!always && rescueId === this.#handedTo)) return false;
      try {
        await writeAtomicPrivate(rescueRelayTokenPath(this.#data), Buffer.from(`${rescueRelayToken(this.#key, rescueId, token)}\n`));
      } catch (e) {
        this.#handedTo = null;
        throw e;
      }
      this.#handedTo = rescueId;
      return true;
    };
    return (this.#writing = this.#writing.catch(() => false).then(run));
  }
}

export type OwnRescueDirectAddrs = {
  addrs: string[];
  writtenAtMs: number;
};

/// Lazily reads `<data>/rescue/direct_addrs.json` written by `stillfail-rescue` (rejecting symlinks,
/// oversized files, mismatched `rescueId`, and missing/non-positive `writtenAtMs`), returning
/// validated direct `ip:port` candidates and their authoritative `writtenAtMs` timestamp.
export async function readOwnRescueDirectAddrs(
  data: string,
  expectedRescueId: string,
  policy: DirectDialPolicy = {},
): Promise<OwnRescueDirectAddrs | null> {
  if (!isValidRescueNodeId(expectedRescueId)) return null;
  const path = rescueDirectAddrsPath(data);
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16 * 1024) return null;
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (o.v !== 1 || o.rescueId !== expectedRescueId || !Array.isArray(o.addrs)) return null;
    if (typeof o.writtenAtMs !== "number" || !Number.isSafeInteger(o.writtenAtMs) || o.writtenAtMs <= 0) return null;
    const raw = o.addrs.filter((a): a is string => typeof a === "string");
    const addrs = validateDirectDialCandidates(raw, policy).accepted;
    return addrs.length > 0 ? { addrs, writtenAtMs: o.writtenAtMs } : null;
  } catch {
    return null;
  }
}

/// Lazily reads `<data>/rescue/node_id` and `<data>/rescue/direct_addrs.json`, signing both v1
/// (`stationId -> rescueId`) and, when non-expired validated direct addresses exist, backward-compatible v2.
/// Anchors `expiryMs = writtenAtMs + RESCUE_BIND_V2_TTL_MS` so stale snapshots are never infinitely renewed
/// and unchanged snapshots produce identical signatures across `describe` calls (zero `peers.json` churn).
export async function readOwnRescueBinding(
  data: string,
  key: StationKey,
  nowMs = wall.now(),
  policy: DirectDialPolicy = {},
): Promise<RescueBinding | null> {
  const rescueId = await readOwnRescueId(data);
  if (rescueId === null) return null;
  const direct = await readOwnRescueDirectAddrs(data, rescueId, policy);
  if (direct === null) {
    return signRescueBinding(key, rescueId);
  }
  const expiryMs = direct.writtenAtMs + RESCUE_BIND_V2_TTL_MS;
  if (nowMs > expiryMs) {
    return signRescueBinding(key, rescueId);
  }
  return signRescueBindingV2(key, rescueId, direct.addrs, expiryMs, policy);
}

function dedupeUrls(urls: string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    if (typeof u !== "string" || u.length === 0) continue;
    const norm = sameUrl(u);
    if (!out.some((x) => sameUrl(x) === norm)) out.push(u);
  }
  return out;
}

/// Computes the offline trust snapshot matching `station/native/rescue/src/trust.rs`.
/// Returns `null` when `cloud.state === null` and `!cloud.removed()` (e.g. startup before
/// `cloud.json` is loaded) or `selfStationId` is not a valid 64-hex key, so callers skip writing
/// instead of replacing a valid snapshot with an empty one.
/// On `cloud.removed()`, returns a valid `v: 1` snapshot carrying `selfStationId` and
/// `workspaces: []` so `stillfail-rescue` accepts primary `trust.json` and never falls back to `.bak`.
export function buildTrustSnapshot(
  cloud: Cloud,
  selfStationId: string,
  nowMs: number,
  ways: Ways = waysOf(cloud),
): RescueTrustSnapshot | null {
  if (!isValidRescueNodeId(selfStationId)) return null;
  if (cloud.removed()) {
    return {
      v: RESCUE_TRUST_VERSION,
      updatedAt: nowMs,
      stationId: selfStationId,
      workspaces: [],
      oursOff: false,
    };
  }
  const st = cloud.state;
  if (st === null) return null;
  const workspaces: RescueWorkspaceTrust[] = [];
  for (const m of cloud.memberships()) {
    const rig = cloud.rigIn(m.workspace) !== null;
    const safeMode = cloud.locked(m.workspace) !== null;
    const unprotected = new Set(
      cloud.unprotected(m.workspace).map((p: any) => (typeof p?.id === "string" ? p.id : "")),
    );
    const allowedPeers: string[] = [];
    if (!rig) {
      for (const p of m.peers ?? []) {
        const pid = typeof p?.id === "string" ? p.id : "";
        if (isValidRescueNodeId(pid) && pid !== selfStationId && !unprotected.has(pid) && !allowedPeers.includes(pid)) {
          allowedPeers.push(pid);
        }
      }
    }
    const relays = dedupeUrls(workspaceRelays(ways, m.workspace));
    const disabledRelays = dedupeUrls(offRelays(ways, m.workspace));
    workspaces.push({
      id: m.workspace,
      rig,
      safeMode,
      allowedPeers,
      relays,
      disabledRelays,
    });
  }
  return {
    v: RESCUE_TRUST_VERSION,
    updatedAt: nowMs,
    stationId: selfStationId,
    workspaces,
    oursOff: oursOff(cloud, ways),
  };
}

export function isValidTrustSnapshot(raw: unknown): raw is RescueTrustSnapshot {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (o.v !== RESCUE_TRUST_VERSION) return false;
  if (typeof o.updatedAt !== "number" || !Number.isFinite(o.updatedAt)) return false;
  if (!isValidRescueNodeId(o.stationId)) return false;
  if (!Array.isArray(o.workspaces)) return false;
  if (typeof o.oursOff !== "boolean") return false;
  for (const ws of o.workspaces) {
    if (ws === null || typeof ws !== "object" || Array.isArray(ws)) return false;
    const w = ws as Record<string, unknown>;
    if (typeof w.id !== "string" || w.id.length === 0 || typeof w.rig !== "boolean" || typeof w.safeMode !== "boolean") return false;
    if (!Array.isArray(w.allowedPeers) || !Array.isArray(w.relays) || !Array.isArray(w.disabledRelays)) return false;
    for (const p of w.allowedPeers) {
      if (!isValidRescueNodeId(p)) return false;
    }
  }
  return true;
}

async function writeAtomicPrivate(path: string, bytes: Buffer): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const tmp = join(dir, `.rescue-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/// Atomically writes `<data>/rescue/trust.json` (`0600`) inside `<data>/rescue/` (`0700`).
/// Rotates the previous `trust.json` to `trust.json.bak` ONLY if the previous file is a
/// non-symlink containing a valid `v: 1` snapshot (never overwrites a valid `.bak` with corrupt data).
/// When `snap.workspaces` is empty (station removed/revoked), writes `snap` to BOTH `trust.json`
/// and `trust.json.bak` so a subsequent corruption of primary cannot resurrect revoked peers from `.bak`.
export async function writeTrustSnapshot(data: string, snap: RescueTrustSnapshot): Promise<void> {
  const dir = rescueDir(data);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);

  const primary = rescueTrustPath(data);
  const bak = rescueTrustBakPath(data);
  const nextBytes = Buffer.from(`${JSON.stringify(snap, null, 2)}\n`, "utf8");

  if (snap.workspaces.length === 0) {
    await writeAtomicPrivate(primary, nextBytes);
    await writeAtomicPrivate(bak, nextBytes);
    return;
  }

  try {
    const st = await lstat(primary);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024) {
      const prevBytes = await readFile(primary);
      const parsed: unknown = JSON.parse(prevBytes.toString("utf8"));
      if (isValidTrustSnapshot(parsed)) {
        await writeAtomicPrivate(bak, prevBytes);
      }
    }
  } catch {
    // Missing or unreadable/corrupt primary: intentionally do not overwrite `.bak`.
  }

  await writeAtomicPrivate(primary, nextBytes);
}

/// Debounced synchronizer keeping `<data>/rescue/trust.json` aligned with `Cloud` and `Ways`.
export class RescueTrustSync {
  private readonly data: string;
  private readonly cloud: Cloud;
  private readonly selfStationId: string;
  private readonly debounceMs: number;
  private stopListening: (() => void) | null = null;
  private cancelTimer: (() => void) | null = null;
  private writing: Promise<void> | null = null;
  private pending = false;
  private closed = false;

  constructor(data: string, cloud: Cloud, selfStationId: string, debounceMs = RESCUE_TRUST_DEBOUNCE_MS) {
    this.data = data;
    this.cloud = cloud;
    this.selfStationId = selfStationId;
    this.debounceMs = debounceMs;
  }

  start(): void {
    if (this.closed || this.stopListening !== null) return;
    this.stopListening = onRelaysChanged(this.cloud, () => {
      if (this.cloud.removed()) {
        if (this.cancelTimer !== null) {
          this.cancelTimer();
          this.cancelTimer = null;
        }
        void this.writeNow();
      } else {
        this.schedule();
      }
    });
    void this.writeNow();
  }

  schedule(): void {
    if (this.closed) return;
    if (this.cancelTimer !== null) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    // timer: debounce trust.json writes on bursty cloud/ways updates
    this.cancelTimer = wall.after(this.debounceMs, () => {
      this.cancelTimer = null;
      void this.writeNow();
    });
  }

  async writeNow(): Promise<void> {
    if (this.writing !== null) {
      this.pending = true;
      await this.writing;
      return;
    }
    const task = (async () => {
      do {
        this.pending = false;
        const snap = buildTrustSnapshot(this.cloud, this.selfStationId, wall.now());
        if (snap === null) continue;
        try {
          await writeTrustSnapshot(this.data, snap);
        } catch (err) {
          log.warn("rescue", "failed to write rescue trust.json", { error: String(err) });
        }
      } while (this.pending);
    })();
    this.writing = task;
    try {
      await task;
    } finally {
      if (this.writing === task) this.writing = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.stopListening !== null) {
      this.stopListening();
      this.stopListening = null;
    }
    const hadPendingTimer = this.cancelTimer !== null;
    if (this.cancelTimer !== null) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    if (hadPendingTimer) {
      await this.writeNow();
    } else if (this.writing !== null) {
      await this.writing.catch(() => undefined);
    }
  }
}

/// Offline cache of cryptographically verified peer `rescueId` bindings (`<data>/rescue/peers.json`).
export class RescuePeerCache {
  private readonly data: string;
  private readonly entries = new Map<string, RescuePeerEntry>();
  private loading: Promise<void> | null = null;
  private saving: Promise<void> | null = null;
  private dirty = false;

  constructor(data: string) {
    this.data = data;
  }

  async load(nowMs = wall.now()): Promise<void> {
    if (this.loading !== null) return this.loading;
    this.loading = (async () => {
      const path = rescuePeersPath(this.data);
      try {
        const st = await lstat(path);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) return;
        const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
        if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as any).peers)) return;
        for (const raw of (parsed as any).peers) {
          if (raw === null || typeof raw !== "object") continue;
          const stationId = raw.stationId;
          const rescueId = raw.rescueId;
          const rescueBindSig = raw.rescueBindSig;
          if (!verifyRescueBinding(stationId, rescueId, rescueBindSig)) continue;
          const rawDirect = Array.isArray(raw.directAddrs)
            ? raw.directAddrs.filter((u: unknown): u is string => typeof u === "string")
            : [];
          const rawExpiry = typeof raw.directExpiryMs === "number" && Number.isSafeInteger(raw.directExpiryMs) ? raw.directExpiryMs : 0;
          const rawV2Sig = typeof raw.rescueBindV2Sig === "string" ? raw.rescueBindV2Sig : "";
          const verifiedDirect =
            rawDirect.length > 0 && rawExpiry > 0 && rawV2Sig.length > 0
              ? verifyRescueBindingV2(stationId, rescueId, rawDirect, rawExpiry, rawV2Sig, nowMs)
              : null;
          this.entries.set(stationId, {
            stationId,
            name: typeof raw.name === "string" ? raw.name : stationId,
            rescueId,
            rescueBindSig,
            ...(verifiedDirect !== null
              ? { directAddrs: verifiedDirect, directExpiryMs: rawExpiry, rescueBindV2Sig: rawV2Sig }
              : {}),
            relays: Array.isArray(raw.relays) ? raw.relays.filter((u: unknown): u is string => typeof u === "string") : [],
            disabledRelays: Array.isArray(raw.disabledRelays) ? raw.disabledRelays.filter((u: unknown): u is string => typeof u === "string") : [],
            updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
          });
        }
      } catch {
        // Missing or invalid peers.json: start empty.
      }
    })();
    return this.loading;
  }

  get(stationId: string): RescuePeerEntry | null {
    return this.entries.get(stationId) ?? null;
  }

  list(): RescuePeerEntry[] {
    return [...this.entries.values()];
  }

  /// Records a peer's `{ rescueId, rescueBindSig }` from its `describe` payload ONLY after
  /// verifying the domain-separated Ed25519 signature against `stationId`.
  async recordFromDescribe(
    stationId: string,
    name: string,
    described: unknown,
    relays: string[],
    disabledRelays: string[],
    nowMs = wall.now(),
  ): Promise<boolean> {
    if (described === null || typeof described !== "object") return false;
    const d = described as Record<string, unknown>;
    const rescueId = d.rescueId;
    const rescueBindSig = d.rescueBindSig;
    if (typeof rescueId !== "string" || typeof rescueBindSig !== "string") return false;
    if (!verifyRescueBinding(stationId, rescueId, rescueBindSig)) {
      log.warn("rescue", "refused unverified rescueId binding from peer describe", { stationId });
      return false;
    }
    const rawDirect = Array.isArray(d.rescueDirectAddrs)
      ? d.rescueDirectAddrs.filter((u: unknown): u is string => typeof u === "string")
      : [];
    const rawExpiry = typeof d.rescueDirectExpiryMs === "number" && Number.isSafeInteger(d.rescueDirectExpiryMs) ? d.rescueDirectExpiryMs : 0;
    const rawV2Sig = typeof d.rescueBindV2Sig === "string" ? d.rescueBindV2Sig : "";
    const verifiedDirect =
      rawDirect.length > 0 && rawExpiry > 0 && rawV2Sig.length > 0
        ? verifyRescueBindingV2(stationId, rescueId, rawDirect, rawExpiry, rawV2Sig, nowMs)
        : null;
    await this.load();
    const prev = this.entries.get(stationId);
    const next: RescuePeerEntry = {
      stationId,
      name: name || stationId,
      rescueId,
      rescueBindSig,
      ...(verifiedDirect !== null
        ? { directAddrs: verifiedDirect, directExpiryMs: rawExpiry, rescueBindV2Sig: rawV2Sig }
        : {}),
      relays: dedupeUrls(relays),
      disabledRelays: dedupeUrls(disabledRelays),
      updatedAt: nowMs,
    };
    const unchanged =
      prev !== undefined &&
      prev.name === next.name &&
      prev.rescueId === next.rescueId &&
      prev.rescueBindSig === next.rescueBindSig &&
      JSON.stringify(prev.directAddrs ?? []) === JSON.stringify(next.directAddrs ?? []) &&
      (prev.directExpiryMs ?? 0) === (next.directExpiryMs ?? 0) &&
      (prev.rescueBindV2Sig ?? "") === (next.rescueBindV2Sig ?? "") &&
      JSON.stringify(prev.relays) === JSON.stringify(next.relays) &&
      JSON.stringify(prev.disabledRelays) === JSON.stringify(next.disabledRelays);
    this.entries.set(stationId, next);
    if (!unchanged) {
      await this.persist();
    }
    return true;
  }

  private async persist(): Promise<void> {
    if (this.saving !== null) {
      this.dirty = true;
      await this.saving;
      return;
    }
    const task = (async () => {
      do {
        this.dirty = false;
        const body = JSON.stringify({ v: 1, peers: [...this.entries.values()] }, null, 2) + "\n";
        try {
          await writeAtomicPrivate(rescuePeersPath(this.data), Buffer.from(body, "utf8"));
        } catch (err) {
          log.warn("rescue", "failed to persist rescue peers.json", { error: String(err) });
        }
      } while (this.dirty);
    })();
    this.saving = task;
    try {
      await task;
    } finally {
      if (this.saving === task) this.saving = null;
    }
  }
}
