// Hub WebSocket control plane and streams-v1 routing for member requests.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Deferred, Effect, Fiber, Queue, Scope, Semaphore } from "effect";
import { decodeHubStream, encodeHubStream, HUB_RESET, HUB_STREAM_ID_MAX, hubStreamAddress, STREAMS_V1, type HubStreamFrame } from "../../../../shared/hub-stream-frame.ts";
import { hubAdminPath, hubIrohOnlyPath } from "../../../../shared/hub-stream-routes.ts";
import { CoreError } from "../error.ts";
import type { DuplexSocket, Host, WsFrame } from "../host.ts";
import { t } from "../i18n.ts";
import { laterSleep, type Runner } from "../runtime.ts";
import { utf8 } from "../util.ts";
import type { Mesh } from "../mesh.ts";
import { StationAddr } from "./addr.ts";
import { BULK, BULK_LANE, HUB_BYPASS, HUB_FALLBACK_CODE, P2P_DIAL, READS, WAKE, wireHeaders } from "./requests.ts";
import { HubTransfer, type HubInbound } from "./hub-stream.ts";
import type { HubStatus, LinkNet, PeerDiag, RequestHead, ScreenAsk, StationWire, TerminalAsk, WireReply, WireSocket } from "./wire.ts";

// deno-lint-ignore no-explicit-any
type J = any;

export const HUB_PROTOCOL = 1;
/// Single WebSocket keepalive interval shared across all stations on one Hub: each wake after the handshake sends a
/// probe `ping` (`hub_wire.pion` `HUB_PING_MS`).
export const HUB_PING_MS = 25_000;
/// How long a probe sent as the socket fell under suspicion waits for anything to come back before the socket is given up
/// (`hub_wire.pion` `HUB_PROBE_GRACE_MS`).
export const HUB_PROBE_GRACE_MS = 5_000;
/// Bytes that must come down a socket under suspicion within each HUB_PROBE_GRACE_MS for its probe to wait one grace
/// more (never past HUB_PING_MS from the probe): a socket busy carrying a burst, whose `pong` waits behind it
/// (`hub_wire.pion` `HUB_PROBE_BUSY_BYTES`). Far above what keeps a half-dead socket's downstream talking (a
/// `client.life` is about 214 bytes; quiet sockets carry about 2.3 KB a grace: the 10th percentile of long-lived
/// client sockets' downstream at the Hub's load balancer, 2026-12-10), far below a burst that hid a `pong` (about
/// 580 KB a grace: 3.8 MB in the 33 s before such sockets were given up, median).
export const HUB_PROBE_BUSY_BYTES = 64 * 1024;
/// How long the challenge, hello, welcome and first rosters may take before the socket is given up (`hub_wire.pion`
/// `HUB_HANDSHAKE_MS`).
export const HUB_HANDSHAKE_MS = 10_000;
/// Default RPC deadline over the Hub.
export const HUB_REQ_TIMEOUT_MS = 30_000;
/// A handshake a wake finds this old, when how long the device was away is not known, was begun before it went away
/// (`hub_wire.pion` `HUB_WAKE_STALE_DIAL_MS`).
export const HUB_WAKE_STALE_DIAL_MS = 2_000;
export type HubConnectorMethod =
  | "connect.list" | "connect.upsert" | "connect.delete" | "connect.verify"
  | "connect.reconnect" | "connect.admin" | "connect.route";

export class HubConnectorRefused extends CoreError {}

type StationLife = "online" | "sleeping" | "wake_failed" | "offline";
type LifeObservation = { status: StationLife; mode: "resident" | "serverless"; at: number };

function lifeOf(frame: J): LifeObservation {
  const status = frame.status;
  return {
    status: status === "online" || status === "sleeping" || status === "wake_failed" ? status : "offline",
    mode: frame.mode === "serverless" ? "serverless" : "resident",
    at: typeof frame.at === "number" ? frame.at : 0,
  };
}

function sleepingError(): CoreError {
  return new CoreError("station_sleeping", t("station.core.sleeping"));
}

function wakeFailed(): CoreError {
  return new CoreError("station_wake_failed", t("station.core.wakeFailed"));
}

/// The first wait before an `/events` stream fallen back to P2P while the Hub still serves its station is handed to the
/// Hub again, doubled at each handover that did not hold, at most HUB_RETURN_MOST_MS (`hub_wire_station.pion`).
export const HUB_RETURN_MS = 30_000;
export const HUB_RETURN_MOST_MS = 600_000;

/// The wait before the `attempt`-th handover back to the Hub: `min(HUB_RETURN_MS * 2^attempt, HUB_RETURN_MOST_MS)`.
export function hubReturnDelayMs(attempt: number): number {
  let ms = HUB_RETURN_MS;
  for (let n = attempt; n > 0 && ms < HUB_RETURN_MOST_MS; n--) ms *= 2;
  return Math.min(ms, HUB_RETURN_MOST_MS);
}

/// How many times one read fallen back to P2P is asked of the Hub again as the Hub comes back for its station before
/// its P2P dial is answered (`#raceHub`); past it the dial alone answers, so a Hub going up and down never holds the
/// read off P2P for good (`hub_wire_station.pion` `HUB_REGAIN_MOST`).
export const HUB_REGAIN_MOST = 2;

export const HUB_FALLBACK = new Set(["station_offline", "workspace_locked", "unsupported", "hub_down", "hub_timeout", "bad_hub_url"]);
/// Storage key for the client's 32-byte ML-DSA-87 identity seed.
const HUB_PQ_SEED_KEY = "hub-mldsa87-seed";

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHA.length; i++) B64_REV[B64_ALPHA.charCodeAt(i)] = i;
B64_REV[45] = 62; // '-'
B64_REV[95] = 63; // '_'

/// Hermes-safe standard base64 encoder (no Node `Buffer` or `btoa` dependency).
export function toBase64(bytes: Uint8Array, urlSafe = false): string {
  const len = bytes.length;
  let out = "";
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < len ? bytes[i + 1]! : 0;
    const c = i + 2 < len ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHA[(n >> 18) & 63]! + B64_ALPHA[(n >> 12) & 63]!;
    out += i + 1 < len ? B64_ALPHA[(n >> 6) & 63]! : (urlSafe ? "" : "=");
    out += i + 2 < len ? B64_ALPHA[n & 63]! : (urlSafe ? "" : "=");
  }
  return urlSafe ? out.replace(/\+/g, "-").replace(/\//g, "_") : out;
}

/// Hermes-safe base64 / base64url decoder.
export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let j = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = i + 1 < clean.length ? clean.charCodeAt(i + 1) : 65;
    const c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : 65;
    const c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : 65;
    const v0 = c0 < 128 ? B64_REV[c0]! : -1;
    const v1 = c1 < 128 ? B64_REV[c1]! : -1;
    const v2 = c2 < 128 ? B64_REV[c2]! : -1;
    const v3 = c3 < 128 ? B64_REV[c3]! : -1;
    if (v0 < 0 || v1 < 0) break;
    const n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out[j++] = (n >> 16) & 0xff;
    if (i + 2 < clean.length && v2 >= 0) out[j++] = (n >> 8) & 0xff;
    if (i + 3 < clean.length && v3 >= 0) out[j++] = n & 0xff;
  }
  return out.subarray(0, j);
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, "0");
  return s;
}

/// Pure post-quantum ML-DSA-87 client identity (FIPS 204 / CNSA 2.0).
export type ClientHubPqKey = {
  /// Base64url-encoded raw 2592-byte ML-DSA-87 public key.
  readonly publicKey: string;
  /// Lowercase hex SHA-256 of the raw 2592-byte public key.
  readonly pkSha256: string;
  /// Signs a UTF-8 message with ML-DSA-87, returning the base64url-encoded 4627-byte signature.
  sign(message: string): string;
};

export function makeClientHubPqKey(seed: Uint8Array, host?: Pick<Host, "mldsa87Keygen" | "mldsa87Sign">): ClientHubPqKey {
  const seedCopy = new Uint8Array(seed);
  const nativePub = host?.mldsa87Keygen?.(seedCopy) ?? null;
  let secretKey: Uint8Array | null = null;
  const publicKey = nativePub !== null && nativePub.length === 2592
    ? nativePub
    : (() => {
        const pair = ml_dsa87.keygen(seedCopy);
        secretKey = pair.secretKey;
        return pair.publicKey;
      })();
  const pubB64 = toBase64(publicKey, true);
  const pkSha256 = toHex(sha256(publicKey));
  return {
    publicKey: pubB64,
    pkSha256,
    sign: (message: string) => {
      const msg = utf8(message);
      const nativeSig = host?.mldsa87Sign?.(seedCopy, msg) ?? null;
      if (nativeSig !== null && nativeSig.length === 4627) return toBase64(nativeSig, true);
      secretKey ??= ml_dsa87.keygen(seedCopy).secretKey;
      return toBase64(ml_dsa87.sign(msg, secretKey), true);
    },
  };
}

/// Canonical string signed by a client's ML-DSA-87 key over the Hub's challenge nonce (`epoch = 0`).
export function hubClientHelloSignMessage(nonce: string, clientId: string, workspaces: readonly string[]): string {
  const uniq = [...new Set(workspaces)];
  uniq.sort();
  return `monoid-hub:v1:${nonce}:${clientId}:0:${uniq.join(",")}`;
}

export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback))) return null;
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/hub/ws";
  return url.href;
}

/// Whether a station request must stay on direct iroh rather than going through the Hub.
export function isClientHubIrohOnly(head: RequestHead): boolean {
  return hubIrohOnlyPath(head.path) || head.headers.some(([key]) => {
    const name = key.toLowerCase();
    return name === BULK || name === BULK_LANE;
  });
}

/// Whether a request that goes on P2P alone may dial a P2P link to a station the Hub carries: what writes, a bulk
/// transfer (BULK, BULK_LANE), and what a person or a decision waits on (P2P_DIAL, or WAKE: asked to wake the station,
/// it may dial it). Any other read goes only on a link already up (`p2p_not_dialed`), so a read no one waits on never
/// dials one, however it was added.
export function mayDialP2p(head: RequestHead): boolean {
  const method = head.method.toUpperCase();
  return (method !== "GET" && method !== "HEAD") || head.headers.some(([key]) => {
    const name = key.toLowerCase();
    return name === P2P_DIAL || name === WAKE || name === BULK || name === BULK_LANE;
  });
}

/// Whether a request only reads: a GET or HEAD (an `/events` stream too), or one marked READS (`POST /batch`,
/// `POST /changed/*`). Asked again of the Hub after its P2P dial was let go of, it can have done nothing.
export function onlyReads(head: RequestHead): boolean {
  const method = head.method.toUpperCase();
  return method === "GET" || method === "HEAD" || head.headers.some(([key]) => key.toLowerCase() === READS);
}

function isEventsRequest(head: RequestHead): boolean {
  return head.method.toUpperCase() === "GET" && hubAdminPath(head.path).split("?", 1)[0] === "/events";
}

function eventsPath(path: string): { path: string; cold: boolean } {
  const question = path.indexOf("?");
  if (question < 0) return { path: `${path}?noping=1`, cold: true };
  const parts = path.slice(question + 1).split("&").filter((part) => part !== "");
  const key = (part: string) => part.split("=", 1)[0];
  const cold = !parts.some((part) => key(part) === "since");
  return { path: `${path.slice(0, question)}?${["noping=1", ...parts.filter((part) => key(part) !== "noping")].join("&")}`, cold };
}

export type WorkspaceHubConfig = {
  url: string;
  token?: string;
  account?: string;
  session?: string;
  readOnly?: boolean;
  /// When true (default), falls back to direct iroh `MeshWire` if Hub is down, station is offline, or payload is too large.
  fallback?: boolean;
};

export type HubTokenGrant = {
  token: string;
  expiresAt: number;
  workspaces?: readonly string[];
  hubUrl?: string;
};

export type HubStationWireEnv = {
  host: Host;
  runner: Runner;
  mesh?: () => Effect.Effect<Mesh, CoreError>;
  meshNow?: () => Mesh | null;
  connectorsChanged?: (workspace: string, available: boolean) => void;
  /// Told as a Hub link's roster or connection moves (its own row on the stations list, `hubStatus`, shows it at once).
  hubChanged?: () => void;
  /// Returns the Hub config for `workspace`, or null if this workspace does not use a Hub.
  hubFor: (workspace: string) => WorkspaceHubConfig | null;
  /// All workspaces of `account` sharing `url` (sent in `hello.workspaces` so 1 Hub WS serves that account's workspaces).
  workspacesForUrl?: (url: string, account?: string) => string[];
  /// Cached member credential for the `OPEN` metadata.
  credential?: (workspace: string) => string | undefined;
  /// Fetches (or reads from cache) a Cloud-signed member credential JWT for `workspace` bound to `device` (`pkSha256`).
  fetchCredential?: (workspace: string, device: string, fresh: boolean) => Effect.Effect<string | undefined, CoreError>;
  /// Returns true when `workspace` has a workspace lock active (safe mode stays on direct iroh).
  lockActive?: (workspace: string) => boolean;
  /// Fetches a Cloud-signed ML-DSA-87 `monoid-hub+jwt` bound to `pkSha256` when `hubFor` has no static token.
  fetchHubToken?: (workspace: string, pkSha256: string, account?: string, session?: string) => Effect.Effect<HubTokenGrant | null, CoreError>;
  /// Optional pre-generated ML-DSA-87 key (tests).
  pqKey?: ClientHubPqKey;
};

function decodeHubJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64(parts[1])));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function jwtHubWorkspaces(token: string): string[] | null {
  const parsed = decodeHubJwtPayload(token);
  if (parsed !== null && Array.isArray(parsed.workspaces) && parsed.workspaces.every((w): w is string => typeof w === "string")) {
    return parsed.workspaces;
  }
  return null;
}

function jwtHubReadOnly(token: string | undefined): boolean | undefined {
  if (token === undefined) return undefined;
  const parsed = decodeHubJwtPayload(token);
  return parsed !== null && typeof parsed.readOnly === "boolean" ? parsed.readOnly : undefined;
}

function jwtHubExp(token: string | undefined): number | undefined {
  if (token === undefined) return undefined;
  const parsed = decodeHubJwtPayload(token);
  return parsed !== null && typeof parsed.exp === "number" ? parsed.exp : undefined;
}

/// Whether `nextToken` grants the exact same effective Hub identity and permissions for `negotiatedWorkspaces`
/// as `prevToken` while `prevToken` is still well within its validity window (so an online socket does not need
/// to tear down in-flight streams solely because Cloud re-signed a fresh JWT with identical claims).
function sameEffectiveHubGrant(
  prevToken: string | undefined,
  prevExpiresAt: number | undefined,
  nextToken: string,
  negotiatedWorkspaces: readonly string[],
  nowSec: number,
): boolean {
  if (prevToken === undefined) return false;
  if (prevToken === nextToken) return true;
  if (prevExpiresAt !== undefined && prevExpiresAt <= nowSec + 300) return false;
  const prev = decodeHubJwtPayload(prevToken);
  const next = decodeHubJwtPayload(nextToken);
  if (prev === null || next === null) return false;
  if (typeof prev.exp === "number" && prev.exp <= nowSec + 300) return false;
  if (prev.iss !== next.iss || prev.role !== next.role || prev.sub !== next.sub ||
      prev.account !== next.account || prev.pk_sha256 !== next.pk_sha256 ||
      Boolean(prev.readOnly) !== Boolean(next.readOnly)) {
    return false;
  }
  const nextWs = Array.isArray(next.workspaces) && next.workspaces.every((w): w is string => typeof w === "string")
    ? next.workspaces
    : null;
  if (nextWs === null || !negotiatedWorkspaces.every((ws) => nextWs.includes(ws))) return false;
  const scopedAdmin = (claim: unknown): string[] | null => {
    if (claim === undefined) return [];
    if (!Array.isArray(claim) || !claim.every((w): w is string => typeof w === "string")) return null;
    return claim.filter((ws) => negotiatedWorkspaces.includes(ws)).sort();
  };
  const prevAdmin = scopedAdmin(prev.admin_workspaces);
  const nextAdmin = scopedAdmin(next.admin_workspaces);
  if (prevAdmin === null || nextAdmin === null) return false;
  return prevAdmin.join(",") === nextAdmin.join(",");
}

function grantWorkspacesOf(grant: HubTokenGrant): readonly string[] | null {
  if (Array.isArray(grant.workspaces)) return grant.workspaces;
  return jwtHubWorkspaces(grant.token);
}

function hubTokenCovers(grant: HubTokenGrant, normalizedUrl: string, workspaces: readonly string[], nowSec: number): boolean {
  if (grant.expiresAt - nowSec <= 300) return false;
  if (grant.hubUrl !== undefined) {
    const grantUrl = normalizeHubUrl(grant.hubUrl);
    if (grantUrl === null || grantUrl !== normalizedUrl) return false;
  }
  const allowed = grantWorkspacesOf(grant);
  if (allowed !== null) {
    for (const ws of workspaces) if (!allowed.includes(ws)) return false;
  }
  return true;
}

function hubLinkKey(normalizedUrl: string, account?: string, session?: string): string {
  const scope = account !== undefined && account !== ""
    ? (session !== undefined && session !== "" ? `${account}\0${session}` : account)
    : "";
  return scope !== "" ? `${scope}\0${normalizedUrl}` : normalizedUrl;
}

function isHubTokenRefused(error: CoreError): boolean {
  if (error.status === 401 || error.status === 403 || error.status === 404) return true;
  return error.code === "auth_stale" ||
    error.code === "signed_out" ||
    error.code === "unauthorized" ||
    error.code === "forbidden" ||
    error.code === "not_found" ||
    error.code === "hub_not_enabled" ||
    error.code === "hub_not_configured";
}

/// One authenticated connection and one monotonic stream-id space per Hub URL.
class SharedHubLink {
  readonly url: string;
  readonly host: string;
  readonly #host: Host;
  readonly #runner: Runner;
  readonly #key: ClientHubPqKey;
  readonly #rosterChanged: () => void;
  readonly #connectorsChanged: NonNullable<HubStationWireEnv["connectorsChanged"]>;
  readonly #accountKey: string | undefined;
  readonly #sessionKey: string | undefined;
  readonly #beforeRetry?: () => Effect.Effect<{ token?: string; tokenExpiresAt?: number; workspaces?: string[]; readOnly?: boolean } | null, CoreError>;
  #retired = false;
  #workspaces: string[];
  #token: string | undefined;
  #tokenExpiresAt: number | undefined;
  #handshakedToken: string | undefined;
  #handshakedTokenExpiresAt: number | undefined;
  #account: string;
  #readOnly: boolean;
  #socket: DuplexSocket | null = null;
  #ready: Deferred.Deferred<void, CoreError> | null = null;
  #fiber: Fiber.Fiber<void, never> | null = null;
  #retry: Fiber.Fiber<void> | null = null;
  #fallbacks = 0;
  #generation = 0;
  #negotiated = false;
  #connectors = false;
  #ids = 0;
  #control = 0;
  #heardAt = 0;
  #pongAt = -1;
  #heardSeq = 0;
  #rttMs: number | null = null;
  #rxBytes = 0;
  #txBytes = 0;
  #ping: { id: string; at: number } | null = null;
  /// The liveness probe sent at the last wake, cleared only by a proven outbound->inbound round-trip (`pong`
  /// or post-probe `RES`), and whether the socket is under suspicion (`HUB_PROBE_GRACE_MS` grace).
  #pingFiber: Fiber.Fiber<void, never> | null = null;
  #aborted: Deferred.Deferred<never, CoreError> | null = null;
  #probe: { id: string; sentAt: number; heardSeq: number; rx: number; rxAt: number } | null = null;
  #suspect = false;
  readonly #streamOpenedAt = new Map<number, number>();
  #wakeProbe = false;
  /// The next retry dials at once (`hub_wire.pion` `probe_lost`, `note_wake`): the socket was judged dead by an unanswered
  /// probe, or a wake back from the background found it down. Cleared as a dial starts.
  #redialNow = false;
  /// When the dial under way began (`monotonicMs`).
  #dialAt = 0;
  #keepaliveWake = Deferred.makeUnsafe<void>();
  readonly #stationsReq = new Map<string, string>();
  readonly #connectorCalls = new Map<string, { method: HubConnectorMethod; reply: Deferred.Deferred<J, CoreError> }>();
  #clientWake = false;
  readonly #life = new Map<string, Map<string, LifeObservation>>();
  readonly #lifeDuringRoster = new Map<string, Map<string, LifeObservation>>();
  readonly #wakes = new Map<string, { id: string; reply: Deferred.Deferred<void, CoreError> }>();
  readonly #streams = new Map<number, HubTransfer>();
  readonly #draining = new Set<HubTransfer>();
  readonly #cold = Semaphore.makeUnsafe(8);
  readonly #opening = Semaphore.makeUnsafe(1);
  #decoder = Semaphore.makeUnsafe(1);
  readonly counts = { dials: 0, sent: 0, heard: 0 };

  constructor(
    url: string,
    env: HubStationWireEnv,
    key: ClientHubPqKey,
    workspaces: string[],
    opts: { token?: string; tokenExpiresAt?: number; account?: string; session?: string; readOnly?: boolean },
    rosterChanged: () => void,
    beforeRetry?: () => Effect.Effect<{ token?: string; tokenExpiresAt?: number; workspaces?: string[]; readOnly?: boolean } | null, CoreError>,
  ) {
    this.#rosterChanged = rosterChanged;
    this.#beforeRetry = beforeRetry;
    this.url = url;
    this.host = new URL(url).host;
    this.#host = env.host;
    this.#runner = env.runner;
    this.#connectorsChanged = env.connectorsChanged ?? (() => {});
    this.#key = key;
    this.#workspaces = [...new Set(workspaces)].sort();
    this.#token = opts.token;
    this.#tokenExpiresAt = opts.tokenExpiresAt;
    this.#accountKey = opts.account;
    this.#sessionKey = opts.session;
    this.#account = opts.account ?? this.#clientId();
    this.#readOnly = opts.readOnly === true;
  }

  #clientId(): string {
    return `cli-${this.#key.pkSha256.slice(0, 16)}`;
  }

  #helloSubject(): string {
    const part = this.#token?.split(".")[1];
    if (part) {
      try {
        const sub = JSON.parse(new TextDecoder().decode(fromBase64(part)))?.sub;
        if (typeof sub === "string" && sub !== "") return sub;
      } catch {}
    }
    return this.#clientId();
  }

  connected(): boolean {
    return this.#negotiated && this.#ready === null && this.#socket !== null;
  }

  /// Under suspicion: a probe went unanswered a whole keepalive wake (`#keepalive`), the next one's grace running.
  suspect(): boolean {
    return this.#suspect;
  }

  connectorsAvailable(workspace: string): boolean {
    return this.connected() && this.#connectors && this.#workspaces.includes(workspace);
  }

  /// Not connected now but on its way back: a handshake under way or a retry waiting its turn.
  reconnecting(): boolean {
    return !this.connected() && (this.#ready !== null || this.#retry !== null || this.#fiber !== null);
  }

  /// The addresses (`<workspace>/<station>`) of `workspace`'s stations the Hub says are online now, in order (none
  /// while the Hub itself is not).
  onlineStationIds(workspace: string): string[] {
    if (!this.connected()) return [];
    const ids: string[] = [];
    for (const [station, life] of this.#life.get(workspace) ?? []) if (life.status === "online") ids.push(`${workspace}/${station}`);
    return ids.sort();
  }

  probe(): Effect.Effect<void, CoreError> {
    return this.#connect().pipe(Effect.asVoid);
  }

  /// A fallback events stream keeps one shared retry alive until it closes or the Hub returns.
  reconnect(): Effect.Effect<void, never, Scope.Scope> {
    if (this.#retired) return Effect.void;
    return Effect.acquireRelease(Effect.sync(() => {
      if (this.#retired) return;
      this.#fallbacks++;
      this.#startRetry();
    }), () => Effect.sync(() => {
      if (this.#fallbacks > 0 && --this.#fallbacks === 0) this.#stopRetry();
    }));
  }

  #startRetry(): void {
    if (this.#retired || this.connected() || this.#retry !== null) return;
    let now = this.#redialNow;
    this.#redialNow = false;
    // (a fiber forked on a runner already shut down ends before `fork` returns: its `ensuring` sees no `retry` yet)
    let ended = false;
    const retry: Fiber.Fiber<void, never> = this.#runner.fork(Effect.gen({ self: this }, function* () {
      let delay = 1000;
      // A first attempt made at once leaves the backoff at its start: the next waits 1s.
      const next = () => {
        if (now) now = false;
        else delay = Math.min(delay * 2, HUB_REQ_TIMEOUT_MS);
      };
      while (!this.#retired && !this.connected()) {
        // (at once still yields first: `fork` runs the fiber until it waits, and a dial refused before `#retry` is set
        // would start a second retry from `#closed`)
        if (now) yield* Effect.yieldNow;
        else yield* laterSleep(delay); // timer: reconnect a failed Hub WebSocket with backoff
        if (this.#retired || this.connected()) break;
        if (this.#beforeRetry !== undefined) {
          const prep = yield* Effect.result(this.#beforeRetry());
          if (this.#retired || this.connected()) break;
          if (prep._tag === "Failure") {
            next();
            continue;
          }
          if (prep.success !== null) {
            if (prep.success.token !== undefined) {
              this.#token = prep.success.token;
              this.#tokenExpiresAt = prep.success.tokenExpiresAt;
            }
            if (prep.success.workspaces !== undefined) {
              const next = [...new Set(prep.success.workspaces)].sort();
              for (const ws of this.#life.keys()) if (!next.includes(ws)) this.#life.delete(ws);
              this.#workspaces = next;
            }
            if (prep.success.readOnly !== undefined) {
              this.#readOnly = prep.success.readOnly;
            }
          }
        }
        if (this.#retired || this.connected()) break;
        yield* Effect.ignore(this.probe().pipe(
          Effect.timeoutOption(HUB_REQ_TIMEOUT_MS), // timer: bound each failed WebSocket reconnect
        ));
        next();
      }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      ended = true;
      if (this.#retry !== null && this.#retry === retry) this.#retry = null;
    }))));
    if (!ended) this.#retry = retry;
  }

  #stopRetry(): void {
    if (this.#retry !== null) this.#runner.interrupt(this.#retry);
    this.#retry = null;
  }

  connector(workspace: string, method: HubConnectorMethod, body: Record<string, unknown>, maySend: () => boolean): Effect.Effect<J, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.#connect();
      if (!maySend()) return yield* Effect.fail(new CoreError("auth_stale", "Workspace access changed"));
      const socket = self.#socket;
      if (socket === null || !self.connectorsAvailable(workspace)) {
        return yield* Effect.fail(CoreError.unsupported());
      }
      const id = `c${++self.#control}`;
      const reply = Deferred.makeUnsafe<J, CoreError>();
      self.#connectorCalls.set(id, { method, reply });
      return yield* self.#text(socket, { ...body, type: method, id, workspace }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.ensuring(Effect.sync(() => { self.#connectorCalls.delete(id); })),
      );
    }).pipe(Effect.timeoutOrElse({
      duration: HUB_REQ_TIMEOUT_MS,
      orElse: () => Effect.fail(new CoreError("hub_timeout", t("core-logic.mesh.timed_out"))),
    }));
  }

  net(): LinkNet {
    return { path: "hub", relay: this.host || null, rttMs: this.#rttMs, rxBytes: this.#rxBytes, txBytes: this.#txBytes, packets: null, measured: null, today: null };
  }

  onlineStations(): StationAddr[] {
    return this.connected()
      ? [...this.#life].flatMap(([workspace, stations]) => [...stations]
        .filter(([, life]) => life.status === "online").map(([station]) => new StationAddr(workspace, station)))
      : [];
  }

  isStationOnline(workspace: string, station: string): boolean {
    return this.#life.get(workspace)?.get(station)?.status === "online";
  }

  isStationSleeping(workspace: string, station: string): boolean {
    const life = this.#life.get(workspace)?.get(station);
    return life?.status === "sleeping" || life?.status === "wake_failed" ||
      (life?.status === "offline" && life.mode === "serverless");
  }

  prepare(workspace: string, station: string, wake: boolean, guard?: () => boolean, connectTimeoutMs?: number): Effect.Effect<boolean, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const connect = connectTimeoutMs === undefined
        ? self.#connect()
        : connectTimeoutMs <= 0
          ? Effect.fail(new CoreError("hub_timeout", "Hub connect timed out"))
          : self.#connect().pipe(Effect.timeoutOrElse({
              duration: connectTimeoutMs,
              orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub connect timed out")),
            }));
      yield* connect;
      if (!self.isStationSleeping(workspace, station)) return false;
      if (!wake || !self.#clientWake) return yield* Effect.fail(sleepingError());
      if (guard && !guard()) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      yield* self.#wake(workspace, station, guard);
      return true;
    });
  }

  #wake(workspace: string, station: string, guard?: () => boolean): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      const key = JSON.stringify([workspace, station]);
      const pending = self.#wakes.get(key);
      if (pending !== undefined) return Deferred.await(pending.reply);
      const socket = self.#socket;
      if (socket === null) return Effect.fail(wakeFailed());
      const id = `w${++self.#control}`;
      const reply = Deferred.makeUnsafe<void, CoreError>();
      self.#wakes.set(key, { id, reply });
      const send = Effect.suspend(() => guard && !guard()
        ? Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")))
        : self.#text(socket, { type: "client.wake", id, workspace, station, timeoutMs: HUB_REQ_TIMEOUT_MS }));
      self.#runner.fork(send.pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.timeoutOrElse({ duration: HUB_REQ_TIMEOUT_MS + 5_000, orElse: () => Effect.fail(wakeFailed()) }),
        Effect.catch((error) => Effect.sync(() => Deferred.doneUnsafe(reply, Effect.fail(error.code === "forbidden" || error.code === "auth_stale" ? error : wakeFailed())))),
        Effect.ensuring(Effect.sync(() => {
          if (self.#wakes.get(key)?.id === id) self.#wakes.delete(key);
          Deferred.doneUnsafe(reply, Effect.fail(wakeFailed()));
        })),
      ));
      return Deferred.await(reply);
    });
  }

  #wakeAnswered(frame: J): void {
    for (const [key, wake] of this.#wakes) {
      if (wake.id !== frame.id || Deferred.isDoneUnsafe(wake.reply)) continue;
      if (frame.type === "client.wake.ok" && frame.status === "online") {
        const [workspace, station] = JSON.parse(key) as [string, string];
        const life = this.#life.get(workspace);
        const previous = life?.get(station);
        if (previous !== undefined) life?.set(station, { ...previous, status: "online" });
        this.#rosterChanged();
        Deferred.doneUnsafe(wake.reply, Effect.void);
      } else {
        const error = frame.code === "forbidden"
          ? new CoreError("forbidden", t("station.core.wakeForbidden"))
          : wakeFailed();
        Deferred.doneUnsafe(wake.reply, Effect.fail(error));
      }
      return;
    }
  }

  updateConfig(workspaces: string[], opts: { token?: string; tokenExpiresAt?: number; account?: string; readOnly?: boolean }): void {
    const next = [...new Set(workspaces)].sort();
    const workspacesChanged = next.join(",") !== this.#workspaces.join(",");
    const accountChanged = opts.account !== undefined && opts.account !== this.#account;
    const readOnlyChanged = opts.readOnly !== undefined && opts.readOnly !== this.#readOnly;
    const activeToken = this.#fiber !== null && this.#handshakedToken !== undefined ? this.#handshakedToken : this.#token;
    const activeExpiresAt = this.#fiber !== null && this.#handshakedToken !== undefined ? this.#handshakedTokenExpiresAt : this.#tokenExpiresAt;
    const nowSec = Math.floor(this.#host.nowMs() / 1000);
    const tokenRequiresRehandshake = opts.token !== undefined && !sameEffectiveHubGrant(activeToken, activeExpiresAt, opts.token, next, nowSec);
    this.#workspaces = next;
    if (opts.token !== undefined) {
      this.#token = opts.token;
      this.#tokenExpiresAt = opts.tokenExpiresAt;
    }
    if (opts.account !== undefined) this.#account = opts.account;
    if (opts.readOnly !== undefined) this.#readOnly = opts.readOnly;
    if (workspacesChanged || tokenRequiresRehandshake || accountChanged || readOnlyChanged) {
      if (workspacesChanged) {
        for (const ws of this.#life.keys()) if (!next.includes(ws)) this.#life.delete(ws);
      }
      if (this.#fiber !== null) this.close();
    }
  }

  workspaces(): readonly string[] {
    return this.#workspaces;
  }

  account(): string | undefined {
    return this.#accountKey;
  }

  session(): string | undefined {
    return this.#sessionKey;
  }

  retired(): boolean {
    return this.#retired;
  }

  /// Whether this link is already connected for `workspace` with an unexpired handshaked grant,
  /// allowing live reads to continue across a transient Cloud 503 after an unrelated cache eviction.
  liveFor(workspace: string, nowSec: number, requireToken: boolean): boolean {
    if (this.#retired || !this.connected() || !this.#workspaces.includes(workspace)) return false;
    if (requireToken && this.#handshakedToken === undefined) return false;
    if (this.#handshakedTokenExpiresAt !== undefined && this.#handshakedTokenExpiresAt <= nowSec) return false;
    const jwtExp = jwtHubExp(this.#handshakedToken);
    if (jwtExp !== undefined && jwtExp <= nowSec) return false;
    return true;
  }

  retire(): void {
    this.#retired = true;
    this.close();
  }

  close(): void {
    const fiber = this.#fiber;
    const failure = new CoreError("hub_down", "hub link closed");
    this.#closed(failure);
    this.#stopRetry();
    for (const stream of this.#draining) stream.fail(failure);
    this.#draining.clear();
    if (fiber !== null) this.#runner.fork(Fiber.interrupt(fiber));
  }

  #closed(failure: CoreError, remoteEOF = false): void {
    this.#generation++;
    const ready = this.#ready;
    this.#ready = null;
    this.#fiber = null;
    this.#socket = null;
    this.#aborted = null;
    this.#decoder = Semaphore.makeUnsafe(1);
    this.#negotiated = false;
    if (this.#connectors) {
      this.#connectors = false;
      for (const workspace of this.#workspaces) this.#connectorsChanged(workspace, false);
    }
    for (const { reply } of this.#connectorCalls.values()) Deferred.doneUnsafe(reply, Effect.fail(failure));
    this.#connectorCalls.clear();
    this.#stationsReq.clear();
    for (const [workspace, stations] of this.#life) {
      for (const station of stations.keys()) {
        if (!this.isStationSleeping(workspace, station)) stations.delete(station);
      }
    }
    this.#lifeDuringRoster.clear();
    this.#clientWake = false;
    this.#handshakedToken = undefined;
    this.#handshakedTokenExpiresAt = undefined;
    for (const { reply } of this.#wakes.values()) Deferred.doneUnsafe(reply, Effect.fail(wakeFailed()));
    this.#wakes.clear();
    this.#rosterChanged();
    this.#ids = 0;
    const pingFiber = this.#pingFiber;
    this.#pingFiber = null;
    if (pingFiber !== null) this.#runner.fork(Fiber.interrupt(pingFiber));
    this.#ping = null;
    this.#probe = null;
    this.#pongAt = -1;
    this.#suspect = false;
    this.#streamOpenedAt.clear();
    this.#wakeProbe = false;
    this.#keepaliveWake = Deferred.makeUnsafe<void>();
    if (ready !== null) Deferred.doneUnsafe(ready, Effect.fail(failure));
    for (const stream of this.#streams.values()) {
      if (remoteEOF && !stream.finished()) {
        this.#draining.add(stream);
        stream.eof(failure);
      } else stream.fail(failure);
    }
    this.#streams.clear();
    if (!this.#retired && this.#fallbacks > 0) this.#startRetry();
  }

  #connect(): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      if (self.#retired) return Effect.fail(new CoreError("hub_down", "hub link retired"));
      if (self.connected()) return Effect.void;
      if (self.#ready !== null) return Deferred.await(self.#ready);
      const duplex = self.#host.websocketDuplex;
      if (duplex === undefined) return Effect.fail(new CoreError("unsupported", "host has no bidirectional websocket"));
      const ready = Deferred.makeUnsafe<void, CoreError>();
      const generation = ++self.#generation;
      self.#redialNow = false;
      self.#dialAt = self.#host.monotonicMs();
      self.#ready = ready;
      self.counts.dials++;
      self.#fiber = self.#runner.fork(Effect.scoped(Effect.gen(function* () {
        const dialStartedAt = self.#host.monotonicMs();
        const sock = yield* Effect.mapError(duplex.call(self.#host, self.url, []), (error) => CoreError.plainly("hub_down", error)).pipe(
          Effect.timeoutOrElse({ // timer: bound Hub WebSocket upgrade within HUB_HANDSHAKE_MS
            duration: HUB_HANDSHAKE_MS,
            orElse: () => Effect.fail(new CoreError("hub_down", "hub websocket upgrade timed out")),
          }),
        );
        if (self.#generation !== generation) return;
        const aborted = Deferred.makeUnsafe<never, CoreError>();
        self.#socket = sock;
        self.#aborted = aborted;
        self.#heardAt = self.#host.monotonicMs();
        self.#pongAt = -1;
        self.#heardSeq += 1;
        self.#probe = null;
        self.#suspect = false;
        // The handshake (upgrade + challenge/welcome) bounded by HUB_HANDSHAKE_MS alone.
        const handshakeBudget = Math.max(1, HUB_HANDSHAKE_MS - (self.#host.monotonicMs() - dialStartedAt));
        const handshake = Deferred.await(ready).pipe(
          Effect.timeoutOrElse({ // timer: bound one Hub WebSocket's handshake
            duration: handshakeBudget,
            orElse: () => Effect.fail(new CoreError("hub_down", "hub handshake timed out")),
          }),
          Effect.andThen(Effect.never),
        );
        let wakeDelayMs = HUB_PING_MS;
        const keepalive = Effect.forever(Effect.suspend(() => { // timer: one keepalive per Hub WebSocket
          const sleep = laterSleep(wakeDelayMs);
          const wake = Deferred.await(self.#keepaliveWake).pipe(
            Effect.tap(() => Effect.sync(() => { self.#keepaliveWake = Deferred.makeUnsafe<void>(); })),
          );
          return Effect.raceFirst(sleep, wake);
        }).pipe(
          Effect.andThen(Effect.suspend(() => self.#keepalive(sock))),
          Effect.tap((nextDelay) => Effect.sync(() => { wakeDelayMs = nextDelay; })),
        ));
        yield* Effect.raceFirst(
          Deferred.await(aborted),
          Effect.raceFirst(self.#read(sock, ready), Effect.raceFirst(handshake, keepalive)),
        );
      })).pipe(
        Effect.catch((error) => Effect.sync(() => {
          if (generation === self.#generation) self.#closed(error);
        })),
        Effect.ensuring(Effect.sync(() => {
          if (generation === self.#generation) self.#closed(new CoreError("hub_down", "hub websocket disconnected"));
        })),
      ));
      return Deferred.await(ready);
    });
  }

  /// One wake of the keepalive (`hub_wire.pion` `heartbeat_k`): silence alone never closes the socket, since a timer
  /// held back (a tab in the background, the machine asleep) wakes long after anything could have been heard. A probe
  /// is sent instead; one still unanswered at the next wake puts the socket under suspicion and sends another, given
  /// HUB_PROBE_GRACE_MS; that one unanswered as well (two wakes in a row with nothing heard) the Hub is down. A burst
  /// still coming down holds that grace open a grace at a time, never past HUB_PING_MS from the probe (`#keepalive`).
  #sendProbe(sock: DuplexSocket, now: number): void {
    const prev = this.#pingFiber;
    this.#pingFiber = null;
    if (prev !== null) this.#runner.fork(Fiber.interrupt(prev));
    const id = `p${++this.#control}`;
    this.#probe = { id, sentAt: now, heardSeq: this.#heardSeq, rx: this.#rxBytes, rxAt: now };
    this.#ping = { id, at: now };
    const self = this;
    let fiber: Fiber.Fiber<void, never> | null = null;
    fiber = this.#runner.fork(
      this.#text(sock, { type: "ping", id }).pipe(
        Effect.catch((error) => Effect.sync(() => {
          if (sock === self.#socket && self.#aborted !== null) {
            Deferred.doneUnsafe(self.#aborted, Effect.fail(error));
          }
        })),
        Effect.ensuring(Effect.sync(() => {
          if (fiber !== null && self.#pingFiber === fiber) self.#pingFiber = null;
        })),
      ),
    );
    this.#pingFiber = fiber;
  }

  /// A stream's head missed its deadline on a socket not yet under suspicion (`hub_wire.pion` `suspect_on_timeout`): it
  /// falls under suspicion at once (`hubAlive` false, so nothing new is handed to it and a stream it carries is read
  /// again), a probe sent now unless one is still inside its grace, and the keepalive woken to judge that probe after
  /// its grace alone. A socket whose upstream died while its downstream still talks is let go of within the head's
  /// deadline and one grace, never a whole keepalive wake later; a real round trip (`#noteRoundtrip`) clears it, so a
  /// healthy socket that only answered one stream slowly stays.
  #suspectOnTimeout(): void {
    const sock = this.#socket;
    if (!this.#negotiated || sock === null || this.#suspect) return;
    const now = this.#host.monotonicMs();
    const probe = this.#probe;
    if (probe === null || this.#pongAt >= probe.sentAt || now - probe.sentAt >= HUB_PROBE_GRACE_MS) this.#sendProbe(sock, now);
    this.#suspect = true;
    Deferred.doneUnsafe(this.#keepaliveWake, Effect.void);
  }

  #keepalive(sock: DuplexSocket): Effect.Effect<number, CoreError> {
    if (!this.#negotiated || sock !== this.#socket) return Effect.succeed(HUB_PING_MS);
    const now = this.#host.monotonicMs();
    const probe = this.#probe;
    const wakeProbe = this.#wakeProbe;
    this.#wakeProbe = false;
    if (probe !== null && this.#pongAt < probe.sentAt) {
      const age = now - probe.sentAt;
      if (age < HUB_PROBE_GRACE_MS) {
        if (wakeProbe) this.#suspect = true;
        // An early probe is still inside its pong grace window: keep its id and wake when its grace expires.
        return Effect.succeed(Math.max(1, HUB_PROBE_GRACE_MS - age));
      }
      if (this.#suspect) {
        // A burst still coming down: its `pong` may wait behind what the socket carries (events replayed down a slow
        // link), so the probe waits one grace more while each grace brings HUB_PROBE_BUSY_BYTES, never past
        // HUB_PING_MS from its sending. A half-dead socket's drips (`client.life`, a stream's keepalive) never hold
        // it, and a burst that stops is given up one grace after. Only a round trip clears the suspicion
        // (`hub_wire.pion` `heartbeat_k`).
        const window = now - probe.rxAt;
        if (age < HUB_PING_MS && window < HUB_PROBE_GRACE_MS) {
          return Effect.succeed(Math.max(1, Math.min(HUB_PROBE_GRACE_MS - window, HUB_PING_MS - age)));
        }
        if (age < HUB_PING_MS && this.#rxBytes - probe.rx >= HUB_PROBE_BUSY_BYTES) {
          probe.rx = this.#rxBytes;
          probe.rxAt = now;
          return Effect.succeed(Math.max(1, Math.min(HUB_PROBE_GRACE_MS, HUB_PING_MS - age)));
        }
        // Judged dead by a probe: the Hub is dialled again at once, not after a backoff.
        this.#redialNow = true;
        return Effect.fail(new CoreError("hub_down", "hub ping timeout"));
      }
      this.#suspect = true;
    } else {
      this.#suspect = wakeProbe;
    }
    this.#sendProbe(sock, now);
    return Effect.succeed(this.#suspect ? HUB_PROBE_GRACE_MS : HUB_PING_MS);
  }

  /// Tells an active Hub socket about a device wake or network switch (`hub_wire.pion` `note_wake`).
  /// Only explicit network changes or user-requested retries (`suspect`) tear down the socket immediately;
  /// returning after being away (`checks`) sends an immediate liveness probe instead of closing on silence alone,
  /// and where the socket is already gone and a retry waits its backoff (grown while away), dials at once with the
  /// backoff started over. A handshake begun before the device went away (`away` ms before the wake, or
  /// HUB_WAKE_STALE_DIAL_MS when `away` is not known) is given up and dialled again at once; one begun since is left
  /// to its own deadline.
  noteWake(suspect: boolean, checks: boolean, away = 0): void {
    if (this.#retired) return;
    if (suspect) {
      const wasActive = this.#socket !== null || this.#ready !== null || this.#fiber !== null || this.#retry !== null;
      const fiber = this.#fiber;
      if (this.#socket !== null || this.#ready !== null || fiber !== null) {
        this.#closed(new CoreError("hub_down", "hub websocket reset on wake"));
        if (fiber !== null) this.#runner.fork(Fiber.interrupt(fiber));
      }
      this.#stopRetry();
      if (wasActive && this.#workspaces.length > 0) {
        this.#runner.fork(Effect.ignore(this.#connect()));
      }
    } else if (checks && this.#negotiated && this.#socket !== null) {
      this.#wakeProbe = true;
      Deferred.doneUnsafe(this.#keepaliveWake, Effect.void);
    } else if (checks && !this.connected()) {
      const now = this.#host.monotonicMs();
      const stale = this.#ready !== null && this.#dialAt <= now - (away > 0 ? away : HUB_WAKE_STALE_DIAL_MS);
      if (!stale && this.#retry === null) return;
      // (a dial no fallback stream waits on is made once, as `suspect` makes it)
      const retrying = this.#retry !== null || this.#fallbacks > 0;
      this.#stopRetry();
      this.#redialNow = true;
      if (stale) {
        const fiber = this.#fiber;
        // (with a fallback stream waiting, `#closed` starts the retry itself, at once)
        this.#closed(new CoreError("hub_down", "hub handshake from before the wake given up"));
        if (fiber !== null) this.#runner.fork(Fiber.interrupt(fiber));
      }
      if (retrying) this.#startRetry();
      else this.#runner.fork(Effect.ignore(this.#connect()));
    }
  }

  #read(sock: DuplexSocket, ready: Deferred.Deferred<void, CoreError>): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      let helloSentAt: number | null = null;
      for (;;) {
        const message = yield* Effect.mapError(sock.take, (error) => CoreError.plainly("hub_down", error));
        if (sock !== self.#socket) return;
        if (message === null) {
          self.#closed(new CoreError("hub_down", "hub websocket disconnected"), true);
          return;
        }
        self.counts.heard++;
        self.#heardAt = self.#host.monotonicMs();
        self.#heardSeq += 1;
        // Only a real outbound->inbound round-trip (`pong` or post-probe `RES`) clears `#probe`/`#suspect`,
        // so inbound-only `/events` SSE drips or `client.life` cannot mask an outbound-dead socket.
        if (typeof message !== "string") {
          self.#rxBytes += message.length;
          if (!self.#negotiated) continue;
          const frame = decodeHubStream(message);
          const address = frame ?? hubStreamAddress(message);
          if (address === null) continue;
          const stream = self.#streams.get(address.id);
          if (stream === undefined) continue;
          if (frame === null) yield* stream.reset(HUB_RESET.PROTOCOL_ERROR, "invalid stream frame");
          else {
            if (frame.kind === "RES" && self.#probe !== null) {
              const openedAt = self.#streamOpenedAt.get(address.id);
              if (openedAt !== undefined && openedAt >= self.#probe.sentAt) {
                self.#noteRoundtrip(self.#host.monotonicMs());
              }
            }
            yield* stream.enqueueFrame(frame);
          }
          continue;
        }
        self.#rxBytes += utf8(message).length;
        let frame: J;
        try { frame = JSON.parse(message); } catch { continue; }
        if (!frame || typeof frame.type !== "string") continue;
        switch (frame.type) {
          case "challenge": {
            if (helloSentAt !== null || typeof frame.nonce !== "string") break;
            helloSentAt = self.#host.monotonicMs();
            const subject = self.#helloSubject();
            const msg = hubClientHelloSignMessage(frame.nonce, subject, self.#workspaces);
            self.#handshakedToken = self.#token;
            self.#handshakedTokenExpiresAt = self.#tokenExpiresAt;
            yield* self.#text(sock, {
              type: "hello", protocol: HUB_PROTOCOL, role: "client", station: subject,
              account: self.#account, readOnly: self.#readOnly, workspaces: self.#workspaces, epoch: 0,
              caps: [STREAMS_V1, "connectors"], publicKey: self.#key.publicKey, signature: self.#key.sign(msg),
              ...(self.#token ? { token: self.#token } : {}),
            });
            break;
          }
          case "welcome":
            if (self.#negotiated) break;
            if (helloSentAt === null || !Array.isArray(frame.caps) || !frame.caps.includes(STREAMS_V1)) {
              return yield* Effect.fail(new CoreError("unsupported", "Hub does not offer streams-v1"));
            }
            self.#negotiated = true;
            self.#connectors = frame.caps.includes("connectors");
            self.#clientWake = frame.caps.includes("client-wake");
            self.#rttMs = Math.max(1, Math.round(self.#host.monotonicMs() - helloSentAt));
            for (const workspace of self.#workspaces) self.#lifeDuringRoster.set(workspace, new Map());
            for (const workspace of self.#workspaces) {
              const id = `s${++self.#control}`;
              self.#stationsReq.set(id, workspace);
              yield* self.#text(sock, { type: "client.stations", id, workspace });
            }
            self.#markReady(ready);
            break;
          case "ping":
            if (typeof frame.id === "string") yield* self.#text(sock, { type: "pong", id: frame.id });
            break;
          case "pong": {
            const now = self.#host.monotonicMs();
            if (self.#ping !== null && typeof frame.id === "string" && frame.id !== "" && self.#ping.id === frame.id) {
              self.#rttMs = Math.max(1, Math.round(now - self.#ping.at));
              self.#ping = null;
              self.#noteRoundtrip(now);
            }
            break;
          }
          case "client.stations.ok": {
            const ws = self.#stationsReq.get(frame.id);
            if (ws === undefined || ws !== frame.workspace) break;
            const life = new Map<string, LifeObservation>();
            if (Array.isArray(frame.stations)) for (const station of frame.stations) {
              if (typeof station?.station === "string") life.set(station.station, lifeOf(station));
            }
            for (const [station, observed] of self.#lifeDuringRoster.get(ws) ?? []) {
              if (observed.at >= (life.get(station)?.at ?? 0)) life.set(station, observed);
            }
            self.#life.set(ws, life);
            self.#lifeDuringRoster.delete(ws);
            self.#stationsReq.delete(frame.id);
            self.#markReady(ready);
            break;
          }
          case "client.life": {
            if (typeof frame.workspace !== "string" || typeof frame.station !== "string") break;
            const life = self.#lifeDuringRoster.get(frame.workspace) ?? self.#life.get(frame.workspace);
            const observed = lifeOf(frame);
            if (observed.at === 0 || observed.at >= (life?.get(frame.station)?.at ?? 0)) {
              life?.set(frame.station, observed);
              self.#rosterChanged();
            }
            break;
          }
          case "client.wake.ok":
          case "client.wake.err":
            self.#wakeAnswered(frame);
            break;
          case "connect.status.event":
            if (self.connectorsAvailable(frame.workspace) && typeof frame.connectId === "string") {
              self.#connectorsChanged(frame.workspace, true);
            }
            break;
          case "kicked":
            return yield* Effect.fail(new CoreError("hub_down", `Hub closed the connection: ${String(frame.reason)}`));
          case "error":
            if (!self.#negotiated) return yield* Effect.fail(new CoreError("hub_down", String(frame.error ?? frame.code ?? "Hub rejected the connection")));
            const ws = self.#stationsReq.get(frame.id);
            if (ws !== undefined) {
              self.#stationsReq.delete(frame.id);
              const buffered = self.#lifeDuringRoster.get(ws);
              self.#lifeDuringRoster.delete(ws);
              if (!self.#life.has(ws)) self.#life.set(ws, buffered ?? new Map());
              self.#markReady(ready);
            } else {
              const call = self.#connectorCalls.get(frame.id);
              if (call !== undefined) Deferred.doneUnsafe(call.reply, Effect.fail(new HubConnectorRefused(
                typeof frame.code === "string" ? frame.code : "hub_protocol",
                typeof frame.error === "string" ? frame.error : "Hub refused the connector request",
              )));
              else self.#wakeAnswered(frame);
            }
            break;
          default: {
            const call = self.#connectorCalls.get(frame.id);
            if (call !== undefined && frame.type === `${call.method}.ok`) {
              Deferred.doneUnsafe(call.reply, Effect.succeed(frame));
            }
            break;
          }
        }
      }
    });
  }

  #markReady(ready: Deferred.Deferred<void, CoreError>): void {
    if (this.#ready !== ready || this.#stationsReq.size !== 0) return;
    this.#ready = null;
    Deferred.doneUnsafe(ready, Effect.void);
    this.#rosterChanged();
    if (this.#connectors) {
      for (const workspace of this.#workspaces) this.#connectorsChanged(workspace, true);
    }
  }

  #noteRoundtrip(now: number): void {
    if (now > this.#pongAt) this.#pongAt = now;
    this.#probe = null;
    this.#suspect = false;
  }

  #text(sock: DuplexSocket, frame: object): Effect.Effect<void, CoreError> {
    return this.#send(sock, JSON.stringify(frame));
  }

  #send(sock: DuplexSocket, frame: WsFrame): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      if (sock !== this.#socket) return Effect.fail(new CoreError("hub_down", "hub websocket replaced"));
      this.counts.sent++;
      this.#txBytes += typeof frame === "string" ? utf8(frame).length : frame.length;
      return Effect.mapError(sock.send(frame), (error) => new CoreError("hub_down", error.message));
    });
  }

  request(workspace: string, station: string, head: RequestHead, body: Uint8Array, credential: string | undefined, wrote?: (sent: number) => void, guard?: () => boolean, headTimeoutMs?: number): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    const events = isEventsRequest(head) ? eventsPath(head.path) : null;
    const headBudget = headTimeoutMs ?? HUB_REQ_TIMEOUT_MS;
    const timeoutHub = () => {
      self.#suspectOnTimeout();
      return Effect.fail(new CoreError("hub_timeout", "Hub stream response timed out"));
    };
    const reqDeadline = self.#host.monotonicMs() + headBudget;
    const remainingBudget = () => Math.max(0, reqDeadline - self.#host.monotonicMs());
    const attempt = (release: Effect.Effect<unknown> = Effect.void) => Effect.suspend(() => {
      const ms = remainingBudget();
      if (ms <= 0) return timeoutHub();
      return Effect.gen(function* () {
        yield* self.#connect();
        const sock = self.#socket;
        if (sock === null) return yield* Effect.fail(new CoreError("hub_down", "hub websocket disconnected"));
        const { stream, drop } = yield* self.#opening.withPermit(Effect.gen(function* () {
          if (self.#ids >= HUB_STREAM_ID_MAX) {
            self.close();
            return yield* Effect.fail(new CoreError("hub_down", "hub stream id space exhausted"));
          }
          const id = ++self.#ids;
          const send = (frame: HubStreamFrame) => Effect.try({
            try: () => encodeHubStream(frame),
            catch: () => new CoreError("hub_protocol", "cannot encode Hub stream frame"),
          }).pipe(Effect.flatMap((bytes) => self.#send(sock, bytes)));
          const inbound = yield* Queue.unbounded<HubInbound>();
          const stream = new HubTransfer(id, events !== null, events?.cold === true, send, yield* Queue.unbounded<Uint8Array | null, CoreError>(), inbound, (effect) => { self.#runner.fork(effect); });
          yield* Effect.forkScoped(stream.receiveFrames(self.#host, self.#decoder).pipe(
            Effect.ensuring(Effect.sync(() => self.#draining.delete(stream))),
          ));
          self.#streams.set(id, stream);
          self.#streamOpenedAt.set(id, self.#host.monotonicMs());
          const drop = () => Effect.sync(() => {
            if (self.#streams.get(id) === stream) {
              self.#streams.delete(id);
              self.#streamOpenedAt.delete(id);
            }
            if (!stream.finished()) {
              const sendRst = stream.beginReset(HUB_RESET.CANCEL, "");
              self.#runner.fork(sendRst.pipe(Effect.timeoutOption(HUB_REQ_TIMEOUT_MS), Effect.asVoid)); // timer: bound background RST flush
            }
          });
          yield* Effect.addFinalizer(() => drop());
          yield* Effect.raceFirst(
            stream.open(workspace, station, {
              method: head.method, path: events?.path ?? head.path, headers: wireHeaders(head.headers), sse: events !== null,
              ...(credential !== undefined ? { credential } : {}),
            }, body.length === 0, guard),
            Effect.asVoid(Deferred.await(stream.head)),
          ).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? drop() : Effect.void));
          return { stream, drop };
        }));
        if (events?.cold) yield* Effect.forkScoped(Deferred.await(stream.ready).pipe(Effect.ensuring(release)));
        if (body.length !== 0) yield* Effect.forkScoped(stream.write(body, wrote, guard).pipe(Effect.catch((error) => stream.abort(error))));
        const meta = yield* Deferred.await(stream.head).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? drop() : Effect.void));
        return { ...stream.reply(meta), drop: () => { self.#runner.fork(drop()); } };
      }).pipe(Effect.timeoutOrElse({
        duration: ms,
        orElse: timeoutHub,
      }));
    });
    if (!events?.cold) return attempt();
    return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const waitMs = remainingBudget();
      const timeoutCold = () => Effect.fail(new CoreError("hub_timeout", "Hub cold stream admission timed out"));
      if (waitMs <= 0) return yield* timeoutCold();
      yield* restore(self.#cold.take(1).pipe(Effect.timeoutOrElse({
        duration: waitMs,
        orElse: timeoutCold,
      })));
      let held = true;
      const release = Effect.suspend(() => {
        if (!held) return Effect.void;
        held = false;
        return Effect.asVoid(self.#cold.release(1));
      });
      yield* Effect.addFinalizer(() => release);
      return yield* restore(attempt(release)).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? release : Effect.void));
    }));
  }
}

/// A `StationWire` that routes Hub-configured workspaces through ONE shared ML-DSA-87 WebSocket per Hub URL,
/// falling back transparently to `inner` (`MeshWire`) for bulk/media/lock traffic or stations outside the Hub.
type HubTokenFetchResult =
  | { readonly _tag: "Success"; readonly success: HubTokenGrant | null }
  | { readonly _tag: "Failure"; readonly failure: CoreError };

type HubTokenCacheEntry = {
  readonly grant: HubTokenGrant;
  readonly url: string;
  readonly account: string | undefined;
  readonly session: string | undefined;
  readonly sampleWorkspace: string;
};

type HubTokenInFlight = {
  readonly d: Deferred.Deferred<HubTokenFetchResult>;
  fiber: Fiber.Fiber<void, never> | undefined;
  readonly url: string;
  readonly account: string | undefined;
  readonly session: string | undefined;
  readonly sampleWorkspace: string;
  waiters: number;
  cancelled: boolean;
};

export class HubStationWire implements StationWire {
  readonly #inner: StationWire;
  readonly #env: HubStationWireEnv;
  readonly #links = new Map<string, SharedHubLink>();
  readonly #tokens = new Map<string, HubTokenCacheEntry>();
  readonly #tokenInFlight = new Map<string, HubTokenInFlight>();
  #closeGen = 0;
  #onDemand = new Set<string>();
  readonly #onlineGen = new Map<string, number>();
  #rosterChanged = Deferred.makeUnsafe<void>();
  /// Stations whose previous Hub `/events` stream returned HTTP 200 but timed out before its first SSE event;
  /// consumed once on the next `/events` attempt to fall back to P2P without disturbing other stations on the Hub.
  #hubEventsStalled = new Set<string>();
  /// Per station, how many times in a row a stream fallen back to P2P while the Hub served it was handed back to the Hub
  /// without one established there (`hub_wire_station.pion` `hub_return_attempt`).
  readonly #hubReturnAttempt = new Map<string, number>();
  #demandMesh: Mesh | null = null;
  /// Told of each station the Hub serves again (`onServesAgain`).
  #servesAgain: (address: string) => void = () => {};
  readonly #warmingP2p = new Set<string>();
  #pqKey: ClientHubPqKey | null;
  #pqLoading: Deferred.Deferred<ClientHubPqKey, CoreError> | null = null;

  constructor(inner: StationWire, env: HubStationWireEnv) {
    this.#inner = inner;
    this.#env = env;
    this.#pqKey = env.pqKey ?? null;
  }

  /// Diagnostics (tests): number of active Hub links and frame counts for a Hub URL.
  linkStats(url?: string): { links: number; dials: number; sent: number; heard: number } {
    const links = url === undefined ? [...this.#links.values()] : [...this.#links.values()].filter((link) => link.url === url);
    return links.reduce((acc, { counts }) => ({
      links: acc.links + 1, dials: acc.dials + counts.dials, sent: acc.sent + counts.sent, heard: acc.heard + counts.heard,
    }), { links: 0, dials: 0, sent: 0, heard: 0 });
  }

  #keyStillActive(key: string, url: string, account: string | undefined, sampleWorkspace: string): boolean {
    if (this.#env.workspacesForUrl !== undefined) {
      for (const ws of this.#env.workspacesForUrl(url, account)) {
        const cfg = this.#env.hubFor(ws);
        const u = cfg === null ? null : normalizeHubUrl(cfg.url);
        if (u === url && hubLinkKey(u, cfg?.account, cfg?.session) === key) return true;
      }
      return false;
    }
    const cfg = this.#env.hubFor(sampleWorkspace);
    const u = cfg === null ? null : normalizeHubUrl(cfg.url);
    return u === url && hubLinkKey(u, cfg?.account, cfg?.session) === key;
  }

  #cancelInFlight(key: string, reason = "hub token fetch cancelled"): void {
    const entry = this.#tokenInFlight.get(key);
    if (entry === undefined) return;
    entry.cancelled = true;
    this.#tokenInFlight.delete(key);
    Deferred.doneUnsafe(entry.d, Effect.succeed({ _tag: "Failure", failure: new CoreError("hub_down", reason) }));
    if (entry.fiber !== undefined) this.#env.runner.fork(Fiber.interrupt(entry.fiber));
  }

  closeAll(): void {
    this.#closeGen++;
    for (const link of this.#links.values()) link.retire();
    this.#links.clear();
    this.#tokens.clear();
    const entries = [...this.#tokenInFlight.values()];
    this.#tokenInFlight.clear();
    for (const entry of entries) {
      entry.cancelled = true;
      Deferred.doneUnsafe(entry.d, Effect.succeed({ _tag: "Failure", failure: new CoreError("hub_down", "hub wire closed") }));
      if (entry.fiber !== undefined) this.#env.runner.fork(Fiber.interrupt(entry.fiber));
    }
  }

  #linkOf(cfg: WorkspaceHubConfig | null): SharedHubLink | undefined {
    const url = cfg === null ? null : normalizeHubUrl(cfg.url);
    if (url === null) return undefined;
    return this.#links.get(hubLinkKey(url, cfg?.account, cfg?.session));
  }

  /// Updates existing Hub links to match the currently linked workspaces. Preserves an active link for workspaces
  /// still covered by its cached Hub grant when a newly added workspace has not been authorized yet, so existing
  /// streams are not torn down before a wider grant is fetched.
  reconcileWorkspaces(): void {
    if (this.#env.workspacesForUrl === undefined) return;
    const nowSec = Math.floor(this.#env.host.nowMs() / 1000);
    for (const [key, link] of [...this.#links]) {
      const workspaces = this.#eligibleWorkspacesFor(link.url, key, link.account(), link.workspaces());
      if (workspaces.length === 0) {
        this.#cancelInFlight(key);
        this.#links.delete(key);
        this.#tokens.delete(key);
        link.retire();
        this.syncOnDemand();
        this.#env.hubChanged?.();
      } else {
        const cached = this.#tokens.get(key)?.grant;
        if (cached !== undefined) {
          const grantUrl = cached.hubUrl === undefined ? link.url : normalizeHubUrl(cached.hubUrl);
          const granted = grantWorkspacesOf(cached);
          const covered = (cached.expiresAt - nowSec <= 300 || grantUrl !== link.url)
            ? []
            : (granted === null ? workspaces : workspaces.filter((ws) => granted.includes(ws)));
          if (covered.length === 0) {
            this.#links.delete(key);
            link.retire();
            this.syncOnDemand();
            this.#env.hubChanged?.();
          } else {
            link.updateConfig(covered, {
              token: cached.token,
              tokenExpiresAt: cached.expiresAt,
              readOnly: this.#linkReadOnlyFor(covered, cached.token),
            });
          }
        } else {
          const sampleCfg = this.#env.hubFor(workspaces[0]!);
          const tokenGated = this.#env.fetchHubToken !== undefined && sampleCfg?.token === undefined;
          if (tokenGated) {
            // Without a cached grant, never expand the live link ahead of a confirmed token; only prune ineligible workspaces.
            const retained = link.workspaces().filter((ws) => workspaces.includes(ws));
            if (retained.length === 0) {
              this.#links.delete(key);
              link.retire();
              this.syncOnDemand();
              this.#env.hubChanged?.();
            } else {
              link.updateConfig(retained, {});
            }
          } else {
            link.updateConfig(workspaces, {
              readOnly: this.#linkReadOnlyFor(workspaces, sampleCfg?.token),
            });
          }
        }
      }
    }
    this.#pruneInactiveTokens();
  }

  /// Handles an `AuthGenTracker` boundary without disturbing unrelated accounts or connections:
  /// - `workspace` boundary (role/lock/membership digest change): retires live links, invalidates cached grants, and
  ///   cancels in-flight fetches for the owning account/session (since Cloud computes account-level `readOnly` and
  ///   `admin_workspaces` across all Hub-enabled workspaces of that account) as well as any link that negotiated
  ///   `workspace`; for other accounts sharing membership in `workspace` without negotiating it, only invalidates
  ///   their cached grant while keeping their unrelated live socket usable.
  /// - `global` boundary (account added/removed/switched): reconciles active `(url, account, session)` keys via `syncOnDemand()`.
  authBoundary(workspace?: string): void {
    if (workspace !== undefined) {
      const tokenAffected = new Set<string>();
      const inFlightAffected = new Set<string>();
      const cfg = this.#env.hubFor(workspace);
      const cfgUrl = cfg === null ? null : normalizeHubUrl(cfg.url);
      const ownerKey = cfgUrl === null ? null : hubLinkKey(cfgUrl, cfg?.account, cfg?.session);
      const matchesOwner = (key: string, account: string | undefined, session: string | undefined): boolean => {
        if (cfg === null) return false;
        if (cfg.account !== undefined) return account === cfg.account && session === cfg.session;
        return ownerKey !== null && key === ownerKey;
      };
      if (ownerKey !== null) {
        tokenAffected.add(ownerKey);
        inFlightAffected.add(ownerKey);
      }
      for (const [key, entry] of this.#tokens) {
        const granted = grantWorkspacesOf(entry.grant);
        if (
          matchesOwner(key, entry.account, entry.session) ||
          entry.sampleWorkspace === workspace ||
          (granted !== null && granted.includes(workspace))
        ) {
          tokenAffected.add(key);
        }
      }
      for (const [key, entry] of this.#tokenInFlight) {
        if (matchesOwner(key, entry.account, entry.session) || entry.sampleWorkspace === workspace) {
          tokenAffected.add(key);
          inFlightAffected.add(key);
        }
      }
      let linkChanged = false;
      for (const [key, link] of [...this.#links.entries()]) {
        if (matchesOwner(key, link.account(), link.session()) || link.workspaces().includes(workspace)) {
          tokenAffected.add(key);
          inFlightAffected.add(key);
          this.#links.delete(key);
          link.retire();
          linkChanged = true;
        }
      }
      for (const key of inFlightAffected) this.#cancelInFlight(key);
      for (const key of tokenAffected) this.#tokens.delete(key);
      if (linkChanged) this.#env.hubChanged?.();
    }
    this.syncOnDemand();
  }

  /// Retires live Hub links, invalidates cached grants, and cancels in-flight fetches for one `(account, session)`
  /// when that account's own Cloud `/v1/me` Hub membership or role set changes (including non-routed shared workspaces),
  /// leaving every other account's links and grants untouched.
  accountAuthBoundary(account: string, session?: string): void {
    const matchSession = (s: string | undefined): boolean => session === undefined || session === "" || s === session;
    for (const [key, entry] of [...this.#tokens.entries()]) {
      if (entry.account === account && matchSession(entry.session)) this.#tokens.delete(key);
    }
    for (const [key, entry] of [...this.#tokenInFlight.entries()]) {
      if (entry.account === account && matchSession(entry.session)) this.#cancelInFlight(key);
    }
    let linkChanged = false;
    for (const [key, link] of [...this.#links.entries()]) {
      if (link.account() === account && matchSession(link.session())) {
        this.#links.delete(key);
        link.retire();
        linkChanged = true;
      }
    }
    if (linkChanged) this.#env.hubChanged?.();
    this.syncOnDemand();
  }

  #pruneInactiveTokens(): void {
    for (const [key, entry] of [...this.#tokens.entries()]) {
      if (!this.#keyStillActive(key, entry.url, entry.account, entry.sampleWorkspace)) {
        this.#tokens.delete(key);
      }
    }
    for (const [key, entry] of [...this.#tokenInFlight.entries()]) {
      if (!this.#keyStillActive(key, entry.url, entry.account, entry.sampleWorkspace)) {
        this.#cancelInFlight(key, "auth session changed");
      }
    }
  }

  #onlineLink(station: StationAddr): SharedHubLink | undefined {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg === null || this.#env.lockActive?.(station.workspace) === true) return undefined;
    const link = this.#linkOf(cfg);
    return link?.connected() && link.workspaces().includes(station.workspace) && link.isStationOnline(station.workspace, station.station)
      ? link
      : undefined;
  }

  syncOnDemand(): void {
    for (const [key, link] of [...this.#links.entries()]) {
      const remaining = link.workspaces().filter((ws) => {
        const cfg = this.#env.hubFor(ws);
        const url = cfg === null ? null : normalizeHubUrl(cfg.url);
        return url !== null && hubLinkKey(url, cfg?.account, cfg?.session) === key;
      });
      if (remaining.length === 0) {
        this.#cancelInFlight(key);
        this.#links.delete(key);
        this.#tokens.delete(key);
        link.retire();
      } else if (remaining.length !== link.workspaces().length) {
        link.updateConfig(remaining, {});
      }
    }
    this.#pruneInactiveTokens();
    const online = new Set([...this.#links.values()].flatMap((link) => link.onlineStations()
      .filter((station) => this.#onlineLink(station) === link).map(String)));
    const mesh = this.#env.meshNow?.() ?? null;
    const added = [...online].filter((addr) => !this.#onDemand.has(addr));
    if (mesh !== null) {
      for (const addr of this.#onDemand) if (!online.has(addr)) mesh.setOnDemand(addr, false);
      for (const addr of mesh === this.#demandMesh ? added : online) mesh.setOnDemand(addr, true);
    }
    this.#demandMesh = mesh;
    this.#onDemand = online;
    if (added.length > 0) {
      for (const addr of added) this.#onlineGen.set(addr, (this.#onlineGen.get(addr) ?? 0) + 1);
      const changed = this.#rosterChanged;
      this.#rosterChanged = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(changed, Effect.void);
      // (the Hub back for each: its stream waiting to be tried again tries now, as the cloud saying it is back does)
      for (const addr of added) this.#servesAgain(addr);
    }
  }

  /// `told` each station the Hub serves again, as `syncOnDemand` finds it: not served, then served (its life back
  /// online, or the Hub's socket back with it on the roster). `hub_wire_station.pion` `serves_again`.
  onServesAgain(told: (address: string) => void): void {
    this.#servesAgain = told;
  }

  hubConfigured(workspace: string): boolean {
    return this.#env.host.websocketDuplex !== undefined && this.#env.hubFor(workspace) !== null &&
      this.#env.lockActive?.(workspace) !== true;
  }

  /// The Hub carries the station (on it now, else its workspace routed to a Hub: `cc_personal_read.pion` `carried`) and
  /// no P2P link to it is up (`wire.coldP2p`).
  coldP2p(station: StationAddr): boolean {
    const carried = this.#onlineLink(station) !== undefined || this.hubConfigured(station.workspace);
    return carried && (this.#inner.net?.(station) ?? null) === null;
  }

  hubRouted(station: StationAddr): boolean {
    return this.#onlineLink(station) !== undefined;
  }

  hubAlive(station: StationAddr): boolean {
    const link = this.#onlineLink(station);
    return link !== undefined && !link.suspect();
  }

  /// The workspace's Hub as its own row shows it; null where it has none (or safe mode keeps it off the Hub).
  hubStatus(workspace: string): HubStatus | null {
    const cfg = this.#env.hubFor(workspace);
    const url = cfg === null ? null : normalizeHubUrl(cfg.url);
    if (url === null || !this.hubConfigured(workspace)) return null;
    const link = this.#links.get(hubLinkKey(url, cfg?.account, cfg?.session));
    const covers = link !== undefined && link.workspaces().includes(workspace);
    const online = covers && link.connected();
    const routed = covers ? link.onlineStationIds(workspace) : [];
    return {
      host: link?.host ?? new URL(url).host,
      online,
      // No link yet (or link does not negotiate this workspace): connectors discovery is dialing/refreshing it.
      reconnecting: !online && (!covers || link.reconnecting()),
      routedStations: routed.length,
      routedStationIds: routed,
      net: online ? link.net() : null,
    };
  }

  /// Single unified workspace selector for initial connect, redial, and reconcile: keeps only unlocked workspaces
  /// currently routed to `(normalized, key)` for `account`.
  #eligibleWorkspacesFor(
    normalized: string,
    key: string,
    account: string | undefined,
    fallback: readonly string[] = [],
  ): string[] {
    const raw = this.#env.workspacesForUrl !== undefined
      ? this.#env.workspacesForUrl(normalized, account)
      : [...fallback];
    return raw.filter((ws) => {
      if (this.#env.lockActive?.(ws) === true) return false;
      const cfg = this.#env.hubFor(ws);
      const url = cfg === null ? null : normalizeHubUrl(cfg.url);
      return url === normalized && hubLinkKey(url, cfg?.account, cfg?.session) === key;
    });
  }

  /// Returns the Hub hello workspace set containing `workspace`, or `null` when `workspace` is locked or excluded
  /// by `workspacesForUrl` (e.g. `prefs.otherWorkspaces` is `"off"` and `workspace` is not currently linked).
  #hubWorkspacesFor(workspace: string, cfg: WorkspaceHubConfig): string[] | null {
    if (this.#env.lockActive?.(workspace) === true) return null;
    const normalized = normalizeHubUrl(cfg.url);
    if (normalized === null) return null;
    const key = hubLinkKey(normalized, cfg.account, cfg.session);
    const scoped = this.#eligibleWorkspacesFor(normalized, key, cfg.account, [workspace]);
    return scoped.includes(workspace) ? scoped : null;
  }

  /// Bootstrap readers can wait for the roster using the same Hub connection as station sync.
  hubOnline(station: StationAddr): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      if (this.#onlineLink(station) !== undefined) return Effect.succeed(true);
      const cfg = this.#env.hubFor(station.workspace);
      if (cfg === null || !this.hubConfigured(station.workspace) || this.#hubWorkspacesFor(station.workspace, cfg) === null) {
        return Effect.succeed(false);
      }
      return Effect.andThen(this.#linkFor(station.workspace, cfg), (link) => link.probe()).pipe(
        Effect.timeoutOption(HUB_REQ_TIMEOUT_MS), // timer: bound initial Hub roster discovery before direct fallback
        Effect.map(() => this.#onlineLink(station) !== undefined),
        Effect.orElseSucceed(() => false),
      );
    });
  }

  connectorsAvailable(workspace: string): boolean {
    const cfg = this.#env.hubFor(workspace);
    const url = cfg === null ? null : normalizeHubUrl(cfg.url);
    return url !== null && this.#env.lockActive?.(workspace) !== true &&
      this.#links.get(hubLinkKey(url, cfg?.account, cfg?.session))?.connectorsAvailable(workspace) === true;
  }

  probeConnectors(workspace: string, current: () => boolean): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      const cfg = this.#env.hubFor(workspace);
      if (cfg === null || this.#env.lockActive?.(workspace) === true || !current() || this.#hubWorkspacesFor(workspace, cfg) === null) return Effect.void;
      return this.#linkFor(workspace, cfg).pipe(Effect.flatMap((link) => current() ? link.probe() : Effect.void));
    }).pipe(Effect.timeoutOrElse({
      duration: HUB_REQ_TIMEOUT_MS,
      orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub handshake timed out")),
    }));
  }

  connector(workspace: string, method: HubConnectorMethod, body: Record<string, unknown> = {}, guard?: () => boolean): Effect.Effect<J, CoreError> {
    return Effect.suspend(() => {
      const cfg = this.#env.hubFor(workspace);
      const maySend = () => {
        const now = this.#env.hubFor(workspace);
        return now?.url === cfg?.url && now?.account === cfg?.account && now?.session === cfg?.session &&
          this.#env.lockActive?.(workspace) !== true && (guard?.() ?? true);
      };
      if (cfg === null || !maySend() || this.#hubWorkspacesFor(workspace, cfg) === null) {
        return Effect.fail(new CoreError("unsupported", t("core-logic.hubConnect.unavailable")));
      }
      return this.#linkFor(workspace, cfg).pipe(
        Effect.flatMap((link) => link.connector(workspace, method, body, maySend)),
      );
    });
  }

  #getPqKey(): Effect.Effect<ClientHubPqKey, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      if (self.#pqKey !== null) return Effect.succeed(self.#pqKey);
      if (self.#pqLoading !== null) return Deferred.await(self.#pqLoading);
      const d = Deferred.makeUnsafe<ClientHubPqKey, CoreError>();
      self.#pqLoading = d;
      self.#env.runner.fork(
        Effect.gen(function* () {
          let seed = yield* Effect.catch(self.#env.host.storageGet(HUB_PQ_SEED_KEY), () => Effect.succeed(null));
          if (seed === null || seed.length !== 32) {
            seed = new Uint8Array(32);
            self.#env.host.randomBytes(seed);
            yield* Effect.ignore(self.#env.host.storageSet(HUB_PQ_SEED_KEY, seed));
          }
          const key = makeClientHubPqKey(seed, self.#env.host);
          self.#pqKey = key;
          self.#pqLoading = null;
          Deferred.doneUnsafe(d, Effect.succeed(key));
        }),
      );
      return Deferred.await(d);
    });
  }

  #fetchTokenSingleFlight(
    key: string,
    normalized: string,
    workspace: string,
    pkSha256: string,
    account: string | undefined,
    session: string | undefined,
  ): Effect.Effect<{ joined: boolean; cancelled: boolean; result: HubTokenFetchResult }, never> {
    const self = this;
    return Effect.suspend(() => {
      const existing = self.#tokenInFlight.get(key);
      let entry: HubTokenInFlight;
      let joined: boolean;
      if (existing !== undefined && !existing.cancelled) {
        entry = existing;
        entry.waiters++;
        joined = true;
      } else {
        const d = Deferred.makeUnsafe<HubTokenFetchResult>();
        const fetcher = self.#env.fetchHubToken!;
        let settled = false;
        const finish = (result: HubTokenFetchResult): void => {
          if (settled) return;
          settled = true;
          if (self.#tokenInFlight.get(key)?.d === d) self.#tokenInFlight.delete(key);
          Deferred.doneUnsafe(d, Effect.succeed(result));
        };
        entry = { d, fiber: undefined, url: normalized, account, session, sampleWorkspace: workspace, waiters: 1, cancelled: false };
        self.#tokenInFlight.set(key, entry);
        const forked = self.#env.runner.fork(
          Effect.result(
            fetcher(workspace, pkSha256, account, session).pipe(
              Effect.timeoutOrElse({
                duration: HUB_REQ_TIMEOUT_MS,
                orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub token fetch timed out")),
              }),
            ),
          ).pipe(
            Effect.flatMap((result) => Effect.sync(() => finish(result))),
            Effect.onInterrupt(() => Effect.sync(() => {
              finish({ _tag: "Failure", failure: new CoreError("hub_down", "hub token fetch interrupted") });
            })),
          ),
        );
        entry.fiber = forked;
        if (entry.cancelled) self.#env.runner.fork(Fiber.interrupt(forked));
        if (settled && self.#tokenInFlight.get(key) === entry) self.#tokenInFlight.delete(key);
        joined = false;
      }
      let counted = true;
      const releaseWaiter = (interrupted: boolean): void => {
        if (!counted) return;
        counted = false;
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (interrupted && entry.waiters === 0 && self.#tokenInFlight.get(key) === entry) {
          entry.cancelled = true;
          self.#tokenInFlight.delete(key);
          Deferred.doneUnsafe(entry.d, Effect.succeed({ _tag: "Failure", failure: new CoreError("hub_down", "hub token fetch cancelled") }));
          if (entry.fiber !== undefined) self.#env.runner.fork(Fiber.interrupt(entry.fiber));
        }
      };
      return Deferred.await(entry.d).pipe(
        Effect.onInterrupt(() => Effect.sync(() => releaseWaiter(true))),
        Effect.ensuring(Effect.sync(() => releaseWaiter(false))),
        Effect.map((result): { joined: boolean; cancelled: boolean; result: HubTokenFetchResult } => ({
          joined,
          cancelled: entry.cancelled,
          result,
        })),
      );
    });
  }

  #evictHubKey(key: string): void {
    this.#cancelInFlight(key);
    this.#tokens.delete(key);
    const link = this.#links.get(key);
    if (link !== undefined) {
      this.#links.delete(key);
      link.retire();
      this.syncOnDemand();
      this.#env.hubChanged?.();
    }
  }

  /// Stores a valid Cloud grant and reconciles any existing SharedHubLink whose negotiated workspaces include
  /// workspaces no longer granted. Retiring a stale link never invalidates the newly stored grant for valid waiters.
  #applyExcludedGrant(
    key: string,
    normalized: string,
    account: string | undefined,
    session: string | undefined,
    sampleWorkspace: string,
    fetched: HubTokenGrant,
    granted: readonly string[],
  ): void {
    if (granted.length === 0) {
      this.#evictHubKey(key);
      return;
    }
    this.#tokens.set(key, { grant: fetched, url: normalized, account, session, sampleWorkspace });
    const link = this.#links.get(key);
    if (link === undefined) return;
    const remaining = link.workspaces().filter((ws) => granted.includes(ws));
    if (remaining.length === 0) {
      this.#links.delete(key);
      link.retire();
      this.syncOnDemand();
      this.#env.hubChanged?.();
    } else {
      const shrank = remaining.length !== link.workspaces().length;
      link.updateConfig(remaining, { token: fetched.token, tokenExpiresAt: fetched.expiresAt });
      if (shrank) {
        this.syncOnDemand();
        this.#env.hubChanged?.();
      }
    }
  }

  /// Connection-level `readOnly` flag for a shared Hub link: follows the granted Cloud JWT's account-level
  /// `readOnly` claim when present (matching `cloud/src/directory/hub.ts`), otherwise the union across the link's
  /// negotiated workspaces so alternating between member and viewer workspaces never flaps the shared socket.
  #linkReadOnlyFor(workspaces: readonly string[], token: string | undefined): boolean {
    const grantReadOnly = jwtHubReadOnly(token);
    if (grantReadOnly !== undefined) return grantReadOnly;
    return workspaces.some((ws) => this.#env.hubFor(ws)?.readOnly === true);
  }

  #beforeLinkRetry(
    key: string,
    normalized: string,
    account: string | undefined,
    session: string | undefined,
    linkRef: () => SharedHubLink | undefined,
  ): Effect.Effect<{ token?: string; tokenExpiresAt?: number; workspaces?: string[]; readOnly?: boolean } | null, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const link = linkRef();
      if (link === undefined || link.retired() || self.#links.get(key) !== link) {
        return yield* Effect.fail(new CoreError("hub_down", "hub link retired"));
      }
      const workspaces = self.#eligibleWorkspacesFor(normalized, key, account, link.workspaces());
      if (workspaces.length === 0) {
        self.#evictHubKey(key);
        return yield* Effect.fail(new CoreError("hub_down", "no workspaces linked to Hub"));
      }
      const ws = workspaces[0]!;
      const cfg = self.#env.hubFor(ws);
      const cfgUrl = cfg === null ? null : normalizeHubUrl(cfg.url);
      if (cfg === null || cfgUrl !== normalized || cfg.account !== account || cfg.session !== session) {
        self.#evictHubKey(key);
        return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      }
      if (cfg.token !== undefined || self.#env.fetchHubToken === undefined) {
        return {
          ...(cfg.token !== undefined ? { token: cfg.token } : {}),
          workspaces,
          readOnly: self.#linkReadOnlyFor(workspaces, cfg.token),
        };
      }
      const nowSec = Math.floor(self.#env.host.nowMs() / 1000);
      const cached = self.#tokens.get(key)?.grant;
      if (cached !== undefined && hubTokenCovers(cached, normalized, workspaces, nowSec)) {
        return {
          token: cached.token,
          tokenExpiresAt: cached.expiresAt,
          workspaces,
          readOnly: self.#linkReadOnlyFor(workspaces, cached.token),
        };
      }
      const pqKey = yield* self.#getPqKey();
      const outcome: { joined: boolean; cancelled: boolean; result: HubTokenFetchResult } = yield* self.#fetchTokenSingleFlight(
        key,
        normalized,
        ws,
        pqKey.pkSha256,
        account,
        session,
      );
      if (outcome.cancelled || link.retired() || self.#links.get(key) !== link) {
        return yield* Effect.fail(new CoreError("hub_down", "hub link retired"));
      }
      const workspacesAfter = self.#eligibleWorkspacesFor(normalized, key, account, workspaces);
      if (workspacesAfter.length === 0) {
        self.#evictHubKey(key);
        return yield* Effect.fail(new CoreError("hub_down", "no workspaces linked to Hub"));
      }
      const { result } = outcome;
      if (result._tag === "Success" && result.success !== null) {
        const fetched = result.success;
        const grantUrl: string | null = fetched.hubUrl === undefined ? normalized : normalizeHubUrl(fetched.hubUrl);
        const granted = grantWorkspacesOf(fetched);
        if (grantUrl !== normalized) return yield* Effect.fail(new CoreError("hub_down", "hub token URL mismatch"));
        const covered = granted === null ? workspacesAfter : workspacesAfter.filter((w) => granted.includes(w));
        if (covered.length === 0) {
          self.#applyExcludedGrant(key, normalized, account, session, ws, fetched, granted ?? []);
          return yield* Effect.fail(new CoreError("hub_down", "hub token does not cover workspaces"));
        }
        self.#tokens.set(key, { grant: fetched, url: normalized, account, session, sampleWorkspace: ws });
        return {
          token: fetched.token,
          tokenExpiresAt: fetched.expiresAt,
          workspaces: covered,
          readOnly: self.#linkReadOnlyFor(covered, fetched.token),
        };
      }
      if (result._tag === "Failure" && isHubTokenRefused(result.failure)) {
        self.#evictHubKey(key);
        return yield* Effect.fail(new CoreError("hub_down", result.failure.message));
      }
      const cachedAfter = self.#tokens.get(key)?.grant;
      if (cachedAfter !== undefined && cachedAfter.expiresAt - Math.floor(self.#env.host.nowMs() / 1000) > 300) {
        const grantUrl = cachedAfter.hubUrl === undefined ? normalized : normalizeHubUrl(cachedAfter.hubUrl);
        if (grantUrl === normalized) {
          const granted = grantWorkspacesOf(cachedAfter);
          const covered = granted === null ? workspacesAfter : workspacesAfter.filter((w) => granted.includes(w));
          if (covered.length > 0) {
            return {
              token: cachedAfter.token,
              tokenExpiresAt: cachedAfter.expiresAt,
              workspaces: covered,
              readOnly: self.#linkReadOnlyFor(covered, cachedAfter.token),
            };
          }
        }
      }
      return yield* Effect.fail(new CoreError("hub_down", "failed to refresh hub token"));
    });
  }

  #linkFor(workspace: string, cfg: WorkspaceHubConfig): Effect.Effect<SharedHubLink, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const closeAtStart = self.#closeGen;
      const normalized = normalizeHubUrl(cfg.url);
      if (normalized === null) return yield* Effect.fail(new CoreError("bad_hub_url", `invalid hub url: ${cfg.url}`));
      const key = hubLinkKey(normalized, cfg.account, cfg.session);
      let workspaces = self.#hubWorkspacesFor(workspace, cfg);
      if (workspaces === null) return yield* Effect.fail(new CoreError("hub_down", "workspace is not linked to Hub"));
      const pqKey = yield* self.#getPqKey();
      const verifyOwner = (): string[] | null => {
        if (self.#closeGen !== closeAtStart) return null;
        const latest = self.#env.hubFor(workspace);
        const latestUrl = latest === null ? null : normalizeHubUrl(latest.url);
        if (latest === null || latestUrl !== normalized || latest.account !== cfg.account || latest.session !== cfg.session) {
          return null;
        }
        return self.#hubWorkspacesFor(workspace, latest);
      };
      const verifiedBefore = verifyOwner();
      if (verifiedBefore === null) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      workspaces = verifiedBefore;
      let token = cfg.token;
      let tokenExpiresAt: number | undefined;
      if (token === undefined && self.#env.fetchHubToken !== undefined) {
        const nowSec = Math.floor(self.#env.host.nowMs() / 1000);
        const cachedBefore = self.#tokens.get(key)?.grant;
        // Fast path: if the cached grant already covers the requested workspace (with >300s left), use it immediately
        // without blocking on any unrelated expansion fetch for newly added workspaces on the same Hub.
        if (cachedBefore !== undefined && hubTokenCovers(cachedBefore, normalized, [workspace], nowSec)) {
          const granted = grantWorkspacesOf(cachedBefore);
          if (granted !== null) {
            workspaces = workspaces.filter((ws) => granted.includes(ws));
          }
          token = cachedBefore.token;
          tokenExpiresAt = cachedBefore.expiresAt;
        } else {
          for (let attempt = 0; attempt < 2; attempt++) {
            const outcome: { joined: boolean; cancelled: boolean; result: HubTokenFetchResult } = yield* self.#fetchTokenSingleFlight(
              key,
              normalized,
              workspace,
              pqKey.pkSha256,
              cfg.account,
              cfg.session,
            );
            const { joined, cancelled, result } = outcome;
            const verifiedAfter = verifyOwner();
            if (verifiedAfter === null) {
              return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
            }
            if (cancelled) {
              return yield* Effect.fail(new CoreError("hub_down", "hub token fetch cancelled"));
            }
            workspaces = verifiedAfter;
            const nowAfter = Math.floor(self.#env.host.nowMs() / 1000);
            if (result._tag === "Success" && result.success !== null) {
              const fetched = result.success;
              const grantUrl: string | null = fetched.hubUrl === undefined ? normalized : normalizeHubUrl(fetched.hubUrl);
              const granted = grantWorkspacesOf(fetched);
              if (grantUrl !== normalized) {
                return yield* Effect.fail(new CoreError("hub_down", "hub token URL mismatch"));
              }
              if (granted !== null && !granted.includes(workspace)) {
                if (joined && attempt === 0) continue;
                self.#applyExcludedGrant(key, normalized, cfg.account, cfg.session, workspace, fetched, granted);
                return yield* Effect.fail(new CoreError("hub_down", "hub token does not cover workspace"));
              }
              self.#tokens.set(key, { grant: fetched, url: normalized, account: cfg.account, session: cfg.session, sampleWorkspace: workspace });
              if (granted !== null) {
                workspaces = workspaces.filter((ws) => granted.includes(ws));
              }
              token = fetched.token;
              tokenExpiresAt = fetched.expiresAt;
              break;
            }
            if (result._tag === "Failure" && isHubTokenRefused(result.failure)) {
              self.#evictHubKey(key);
              return yield* Effect.fail(new CoreError("hub_down", result.failure.message));
            }
            const cachedAfter = self.#tokens.get(key)?.grant;
            if (cachedAfter !== undefined && hubTokenCovers(cachedAfter, normalized, [workspace], nowAfter)) {
              const granted = grantWorkspacesOf(cachedAfter);
              if (granted !== null) {
                workspaces = workspaces.filter((ws) => granted.includes(ws));
              }
              token = cachedAfter.token;
              tokenExpiresAt = cachedAfter.expiresAt;
              break;
            }
            const existing = self.#links.get(key);
            if (existing !== undefined && existing.liveFor(workspace, nowAfter, true)) {
              return existing;
            }
            return yield* Effect.fail(new CoreError("hub_down", "failed to fetch hub token"));
          }
        }
      }
      const linkReadOnly = self.#linkReadOnlyFor(workspaces, token);
      let link = self.#links.get(key);
      if (link === undefined) {
        let created: SharedHubLink | undefined;
        created = new SharedHubLink(
          normalized,
          self.#env,
          pqKey,
          workspaces,
          {
            ...(token !== undefined ? { token } : {}),
            ...(tokenExpiresAt !== undefined ? { tokenExpiresAt } : {}),
            ...(cfg.account !== undefined ? { account: cfg.account } : {}),
            ...(cfg.session !== undefined ? { session: cfg.session } : {}),
            readOnly: linkReadOnly,
          },
          () => {
            self.syncOnDemand();
            self.#env.hubChanged?.();
          },
          () => self.#beforeLinkRetry(key, normalized, cfg.account, cfg.session, () => created),
        );
        link = created;
        self.#links.set(key, link);
      } else {
        link.updateConfig(workspaces, {
          ...(token !== undefined ? { token } : {}),
          ...(tokenExpiresAt !== undefined ? { tokenExpiresAt } : {}),
          ...(cfg.account !== undefined ? { account: cfg.account } : {}),
          readOnly: linkReadOnly,
        });
      }
      return link;
    });
  }

  request(
    station: StationAddr,
    head: RequestHead,
    body: Uint8Array,
    wrote?: (sent: number) => void,
    guard?: () => boolean,
  ): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    return this.#request(station, head, body, wrote, guard, 0);
  }

  /// `regained`: how many times this request was already asked of the Hub again as it came back (`#raceHub`).
  #request(
    station: StationAddr,
    head: RequestHead,
    body: Uint8Array,
    wrote: ((sent: number) => void) | undefined,
    guard: (() => boolean) | undefined,
    regained: number,
  ): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    return Effect.gen(function* () {
      const cfg = self.#env.hubFor(station.workspace);
      if (
        cfg === null ||
        self.#env.host.websocketDuplex === undefined ||
        self.#env.lockActive?.(station.workspace) === true ||
        self.#hubWorkspacesFor(station.workspace, cfg) === null
      ) {
        return yield* self.#inner.request(station, head, body, wrote, guard);
      }
      const fallback = cfg.fallback !== false;
      const direct = isClientHubIrohOnly(head);
      const wake = head.headers.some(([key]) => key.toLowerCase() === WAKE);
      const mayHub = () => {
        const now = self.#env.hubFor(station.workspace);
        return self.#env.lockActive?.(station.workspace) !== true &&
          now?.url === cfg.url && now?.account === cfg.account && now?.session === cfg.session && (guard?.() ?? true);
      };
      if (!mayHub()) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      const known = self.#linkOf(cfg);
      let linkAt = known;
      const sleeping = () => linkAt?.isStationSleeping(station.workspace, station.station) === true;
      // (on P2P alone: on a link already up, or dialed where something waits on it)
      const p2p = Effect.suspend(() => !mayDialP2p(head) && (self.#inner.net?.(station) ?? null) === null
        ? Effect.fail(new CoreError("p2p_not_dialed", "no P2P link is up to the station and nothing waits on this read"))
        : self.#inner.request(station, head, body, wrote, guard));
      if (direct && !sleeping()) return yield* p2p;
      const bypassEntry = head.headers.find(([key]) => key.toLowerCase() === HUB_BYPASS);
      if (bypassEntry !== undefined && (head.method === "GET" || head.method === "HEAD") && !isEventsRequest(head) && !direct && fallback && !sleeping()) {
        const stripped = head.headers.filter(([key]) => key.toLowerCase() !== HUB_BYPASS);
        const reason = bypassEntry[1] && bypassEntry[1] !== "1" ? bypassEntry[1] : "hub_timeout";
        const fellBack: RequestHead = { ...head, headers: [...stripped, [HUB_FALLBACK_CODE, reason]] };
        return yield* self.#inner.request(station, fellBack, body, wrote, guard);
      }
      const stKey = `${station.workspace}/${station.station}`;
      if (isEventsRequest(head) && !direct && fallback && !sleeping() && self.#hubEventsStalled.delete(stKey)) {
        const fellBack: RequestHead = { ...head, headers: [...head.headers, [HUB_FALLBACK_CODE, "hub_timeout"]] };
        const meshRequest = self.#inner.request(station, fellBack, body, wrote, guard);
        const curLink = self.#linkOf(cfg);
        const reconnect = curLink !== undefined && !curLink.retired() ? curLink.reconnect() : undefined;
        if (reconnect !== undefined) yield* reconnect;
        const changed = self.#rosterChanged, wasLink = self.#onlineLink(station), wasGen = self.#onlineGen.get(String(station)) ?? 0;
        const preferred = yield* self.#preferHub(station, changed, wasLink, wasGen, true);
        const reply = yield* self.#raceHub(station, head, meshRequest, regained, changed, wasLink, wasGen);
        if (reply === null) return yield* self.#request(station, head, body, wrote, guard, regained + 1);
        return { ...reply, preferred };
      }
      let mustUseHub = sleeping();
      const attemptDeadline = self.#env.host.monotonicMs() + HUB_REQ_TIMEOUT_MS;
      const budgetRemaining = () => Math.max(0, attemptDeadline - self.#env.host.monotonicMs());
      const withinBudget = <A>(effect: Effect.Effect<A, CoreError>): Effect.Effect<A, CoreError> => Effect.suspend(() => {
        const ms = budgetRemaining();
        if (ms <= 0) return Effect.fail(new CoreError("hub_timeout", "Hub stream response timed out"));
        return effect.pipe(Effect.timeoutOrElse({
          duration: ms,
          orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub stream response timed out")),
        }));
      });
      const attempted = yield* Effect.result(Effect.gen(function* () {
        const link = yield* (sleeping() ? self.#linkFor(station.workspace, cfg) : withinBudget(self.#linkFor(station.workspace, cfg)));
        linkAt = link;
        if (!mayHub()) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
        mustUseHub = yield* link.prepare(station.workspace, station.station, wake, mayHub, sleeping() ? undefined : budgetRemaining());
        // A route that requires iroh keeps that transport once the station is awake.
        if (direct) return yield* p2p;
        const pqKey = yield* self.#getPqKey();
        const fetch = self.#env.fetchCredential;
        let credential = self.#env.credential?.(station.workspace);
        if (credential === undefined && fetch !== undefined) {
          credential = yield* (mustUseHub
            ? fetch(station.workspace, pqKey.pkSha256, false)
            : withinBudget(fetch(station.workspace, pqKey.pkSha256, false)));
        }
        const send = (value: string | undefined, headTimeoutMs?: number) =>
          link.request(station.workspace, station.station, head, body, value, wrote, mayHub, headTimeoutMs);
        const first = yield* send(credential, mustUseHub ? HUB_REQ_TIMEOUT_MS : budgetRemaining());
        if (first.status !== 401 || fetch === undefined) return first;
        const renewed = yield* (mustUseHub
          ? fetch(station.workspace, pqKey.pkSha256, true)
          : withinBudget(fetch(station.workspace, pqKey.pkSha256, true)));
        if (renewed === undefined || renewed === credential) return first;
        first.drop?.();
        return yield* send(renewed, mustUseHub ? HUB_REQ_TIMEOUT_MS : budgetRemaining());
      }));
      if (attempted._tag === "Success") {
        const reply = attempted.success;
        if (!isEventsRequest(head)) return reply;
        const origDrop = reply.drop;
        return {
          ...reply,
          drop: (why?: string) => {
            if (why === "first_event_timeout") self.#hubEventsStalled.add(stKey);
            origDrop?.(why);
          },
          established: () => { self.#hubReturnAttempt.delete(String(station)); },
        };
      }
      if (direct || !fallback || mustUseHub || sleeping() || !HUB_FALLBACK.has(attempted.failure.code)) {
        return yield* Effect.fail(attempted.failure);
      }
      // (why: said on the P2P dial's span, `stillfail.hub_fallback_code`; the wire alone reads it)
      const fellBack: RequestHead = { ...head, headers: [...head.headers, [HUB_FALLBACK_CODE, attempted.failure.code]] };
      const meshRequest = self.#inner.request(station, fellBack, body, wrote, guard);
      const events = isEventsRequest(head);
      const races = self.#racesHub(station, head, regained);
      if (!events && !races) return yield* meshRequest;
      // (the Hub's link tried again while its stream or the read's dial waits: its coming back is what both race)
      const reconnect = linkAt !== undefined && !linkAt.retired() && self.#linkOf(cfg) === linkAt ? linkAt.reconnect() : undefined;
      if (reconnect !== undefined) yield* reconnect;
      // Arm before opening iroh so a roster update during the fallback dial also prompts a handover.
      // Pass the current online link for THIS station so another station's presence update cannot evict a recovered P2P stream.
      const changed = self.#rosterChanged, wasLink = self.#onlineLink(station), wasGen = self.#onlineGen.get(String(station)) ?? 0;
      // Fallen back while the Hub still serves the station: a backoff hands it back, never where it said it cannot
      // carry the stream at all (`unsupported`, RST 6).
      const retry = attempted.failure.code !== "unsupported";
      const preferred = events ? yield* self.#preferHub(station, changed, wasLink, wasGen, retry) : undefined;
      const reply = yield* self.#raceHub(station, head, meshRequest, regained, changed, wasLink, wasGen);
      if (reply === null) return yield* self.#request(station, head, body, wrote, guard, regained + 1);
      return preferred === undefined ? reply : { ...reply, preferred };
    });
  }

  /// Whether a request fallen back to P2P races its dial against the Hub coming back (`#raceHub`): it only reads, no
  /// P2P link to its station is up (one up answers at once), and it was not yet asked of the Hub again HUB_REGAIN_MOST
  /// times. A write never does: one let go of mid-dial may have been sent, and is never taken as not done.
  #racesHub(station: StationAddr, head: RequestHead, regained: number): boolean {
    return regained < HUB_REGAIN_MOST && onlyReads(head) && (this.#inner.net?.(station) ?? null) === null;
  }

  /// A read fallen back to P2P while no P2P link to its station is up: its dial (or the link's) races the Hub's
  /// presence of the station coming back (`#hubEdge`, from what it was as the read fell back). The P2P reply first:
  /// it, as ever. The Hub first: the dial is let go of and null says to ask the Hub again, so a read waits on the
  /// Hub's return (its link's own backoff, `reconnect`), not on a dial that may hang until its deadline.
  #raceHub(
    station: StationAddr,
    head: RequestHead,
    meshRequest: Effect.Effect<WireReply, CoreError, Scope.Scope>,
    regained: number,
    changed: Deferred.Deferred<void>,
    wasLink: unknown,
    wasGen: number,
  ): Effect.Effect<WireReply | null, CoreError, Scope.Scope> {
    if (!this.#racesHub(station, head, regained)) return meshRequest;
    return Effect.raceFirst(meshRequest, Effect.as(this.#hubEdge(station, changed, wasLink, wasGen), null));
  }

  /// Resolves as an `/events` stream fallen back to P2P should go back to the Hub: the Hub's presence of the station
  /// came back (an edge: its link or roster), or, where the Hub still served it as it fell back (`retry`), a backoff
  /// ran out (`#hubReturn`). Watched once, in the reply's scope (let go of as the stream ends): what is returned only
  /// awaits it, so a reader racing it against each read of the stream (`link.ts`) never starts its wait again.
  #preferHub(station: StationAddr, changed: Deferred.Deferred<void>, wasLink: unknown, wasGen: number, retry = false): Effect.Effect<Effect.Effect<void>, never, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      const edge = this.#hubEdge(station, changed, wasLink, wasGen);
      const wait = retry && wasLink !== undefined ? Effect.raceFirst(edge, this.#hubReturn(station)) : edge;
      const done = Deferred.makeUnsafe<void>();
      yield* Effect.forkScoped(Effect.andThen(wait, Deferred.succeed(done, undefined)));
      return Deferred.await(done);
    });
  }

  #hubEdge(station: StationAddr, changed: Deferred.Deferred<void>, wasLink: unknown, wasGen: number): Effect.Effect<void> {
    return Effect.andThen(Deferred.await(changed), () => {
      const nowLink = this.#onlineLink(station);
      const nowGen = this.#onlineGen.get(String(station)) ?? 0;
      if (nowLink !== undefined && (nowLink !== wasLink || nowGen !== wasGen)) {
        // (the Hub back: its backoff begins anew)
        this.#hubReturnAttempt.delete(String(station));
        return Effect.void;
      }
      return this.#hubEdge(station, this.#rosterChanged, nowLink, nowGen);
    });
  }

  /// No edge of the Hub's presence will hand back a stream that fell back while it served the station (its head late,
  /// its first event stalled, its cold gate's budget out, `workspace_locked`), so a backoff does (`hub_wire_station.pion`
  /// `arm_hub_return`): handed back where the Hub is heard now (`hubAlive`), the next wait doubled until a stream is
  /// established there; under suspicion, the same wait again; not serving it, only its coming back (`#hubEdge`) will.
  #hubReturn(station: StationAddr): Effect.Effect<void> {
    return Effect.suspend(() => {
      const key = String(station);
      const delay = hubReturnDelayMs(this.#hubReturnAttempt.get(key) ?? 0);
      return Effect.andThen(laterSleep(delay), () => { // timer: a backoff before a stream fallen back to P2P is handed to the Hub again
        if (this.hubAlive(station)) {
          this.#hubReturnAttempt.set(key, (this.#hubReturnAttempt.get(key) ?? 0) + 1);
          return Effect.void;
        }
        return this.#onlineLink(station) !== undefined ? this.#hubReturn(station) : Effect.never;
      });
    });
  }

  sleeping(station: StationAddr): boolean {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg === null || this.#env.lockActive?.(station.workspace)) return false;
    return this.#linkOf(cfg)?.isStationSleeping(station.workspace, station.station) === true;
  }

  reset(station: StationAddr): void {
    this.#inner.reset?.(station);
  }
  noteWake(suspect: boolean, checks: boolean, away = 0): void {
    for (const link of this.#links.values()) link.noteWake(suspect, checks, away);
    this.#inner.noteWake?.(suspect, checks, away);
  }
  races(): boolean {
    return this.#inner.races?.() ?? false;
  }
  replaced(station: StationAddr): Effect.Effect<void> {
    return this.#inner.replaced ? this.#inner.replaced(station) : Effect.never;
  }
  standing(station: StationAddr): boolean {
    if (this.#onlineLink(station) !== undefined) return true;
    return this.#inner.standing?.(station) ?? false;
  }
  healthChange(station: StationAddr, was: boolean): Effect.Effect<boolean> {
    return this.#inner.healthChange ? this.#inner.healthChange(station, was) : Effect.never;
  }
  net(station: StationAddr): LinkNet | null {
    const inner = this.#inner.net?.(station) ?? null;
    const link = this.#onlineLink(station);
    if (link === undefined) return inner;
    const hub = link.net();
    if (inner !== null) {
      return { ...hub, measured: inner.measured ?? hub.measured, lan: inner.lan ?? hub.lan, p2p: inner };
    }
    if (this.#env.meshNow?.()?.isStandby(station.toString()) === true) {
      return { ...hub, p2p: { path: "standby", relay: null, rttMs: null, rxBytes: 0, txBytes: 0, rxBps: 0, txBps: 0, measured: null, today: null, packets: null, standby: true } };
    }
    return hub;
  }
  way(station: StationAddr): { path: string | null; relay: string | null } | null {
    const link = this.#onlineLink(station);
    if (link !== undefined) return { path: "hub", relay: link.host !== "" ? link.host : null };
    return this.#inner.way?.(station) ?? null;
  }
  bulkLanes(station: StationAddr): number {
    return this.#inner.bulkLanes?.(station) ?? 1;
  }
  diag(station: StationAddr): PeerDiag | null {
    return this.#inner.diag?.(station) ?? null;
  }
  measure(station: StationAddr): Effect.Effect<void, CoreError> {
    const innerMeasure = this.#inner.measure;
    if (!innerMeasure) return Effect.void;
    const self = this;
    return Effect.scoped(Effect.gen(function* () {
      if (self.#onlineLink(station) !== undefined) yield* self.warmP2p(station);
      yield* innerMeasure.call(self.#inner, station);
    }));
  }
  warmP2p(station: StationAddr): Effect.Effect<void, CoreError, Scope.Scope> {
    const innerWarm = this.#inner.warmP2p;
    if (innerWarm === undefined) return Effect.void;
    const self = this;
    const key = station.toString();
    return Effect.gen(function* () {
      if (self.#onlineLink(station) === undefined) return;
      if (self.#env.mesh !== undefined) {
        const mesh = yield* self.#env.mesh();
        yield* mesh.hold(key, "detail-view");
      }
      if (self.#inner.net?.(station) != null || self.#warmingP2p.has(key)) return;
      self.#warmingP2p.add(key);
      yield* innerWarm.call(self.#inner, station).pipe(
        Effect.ensuring(Effect.sync(() => void self.#warmingP2p.delete(key))),
      );
    });
  }
  socket(station: StationAddr, head: RequestHead): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.socket) return this.#inner.socket(station, head);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  screen(station: StationAddr, head: RequestHead, screen: ScreenAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.screen) return this.#inner.screen(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  terminal(station: StationAddr, head: RequestHead, terminal: TerminalAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.terminal) return this.#inner.terminal(station, head, terminal);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  farview(station: StationAddr, head: RequestHead, screen: string): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.farview) return this.#inner.farview(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
}
