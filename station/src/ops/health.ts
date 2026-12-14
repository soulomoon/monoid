// How the running station's process is, as it says it itself, for `stillfail status` (cli.ts) on this machine:
// <data>/run/health.json, written by the process serving every HELD_EVERY_MS from its main thread's loop (main.ts) and
// as what it says changes. Written there, it is fresh only while that loop runs: a process whose thread is held writes
// nothing, and what it wrote last grows old (HEALTH_FRESH_MS), which is how a hung station is told from one that serves.
// What presence.json says (the cloud's socket) is not enough: a station whose link to its front is gone, or whose main
// thread is held, stays "online" there.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renameRetrying, type RenameRetry } from "./files.ts";

/// The endpoint as this process has it: bound by itself (`direct`), the front's and linked to it (`ok`), or the front's
/// and linking to it again (`reconnecting`: the front ended, or the link went; devices cannot reach the station).
export type FrontLink = "ok" | "reconnecting" | "direct";

/// Event-loop lag histogram summary over the last sampling window (milliseconds, monotonic clock).
/// `samples` semantics differ by engine: Node counts `monitorEventLoopDelay` resolution timer ticks in the window,
/// while Pion counts `run_daemon` main event-loop iterations in the window; `p50Ms`/`p99Ms`/`maxMs` are excess lag
/// above the idle baseline (0 ms when idle on both engines).
export type LoopLag = {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  samples: number;
  windowMs: number;
};

/// Result of the latest authenticated outbound peer `describe` probe over the mesh.
/// Scope: directly detects local `front` detachment (such as `part(client_id)` leaving `client.gone=true, bound=0`,
/// where subsequent `front` `connect`/`describe` immediately fails locally). Pure inbound-only routing failures where
/// outbound dials still succeed are outside this probe's scope and require reverse probing from a remote peer.
export type PeerProbe = {
  ok: boolean;
  checkedAt: number;
  peer?: string;
  rttMs?: number;
  error?: string;
};

export type ProbeCandidate = {
  id: string;
  workspace: string;
  home: boolean;
  /// Cloud membership peers (`{ id, name, version }`) omit `online`; only explicit `false` excludes a peer.
  online?: boolean;
  /// Whether this station already has a live mesh connection to the peer (prioritized before cold peers).
  live?: boolean;
};

export type Health = {
  /// The process that wrote it (Node's; station.json names the launcher's).
  pid: number;
  /// When, ms since the epoch (the machine's clock: read by another process).
  updatedAt: number;
  /// The longest its main thread was held in the window before (ms).
  heldMaxMs: number;
  front: FrontLink;
  /// Whether it hears the cloud on its presence socket.
  presenceOnline: boolean;
  /// Whether this process is currently attached to its mesh/front endpoint (`false` when detached or reconnecting).
  frontAttached?: boolean;
  /// End-to-end mesh/front reachability (distinct from outbound cloud `presenceOnline`).
  meshReachable?: boolean;
  /// Event-loop lag histogram over the last sampling window.
  loopLag?: LoopLag;
  /// Latest authenticated peer `describe` probe result (omitted in single-station workspaces or before first probe).
  peerProbe?: PeerProbe;
  /// Whether a relay holds its endpoint inactive for another of its id (mesh/native.ts `relayConflict`): another
  /// station on its key. None from a release from before it said it.
  relayConflict?: boolean;
  /// Its open file descriptors (handles on Windows), and its resident memory in bytes, where the system says them: a
  /// leak or a drift seen from outside. None from a release from before it said them, or where it could not read them.
  openFds?: number;
  rssBytes?: number;
};

/// What written longer ago than this is taken for the word of a process that no longer runs its loop: some six windows
/// (main.ts HELD_EVERY_MS), well short of the launcher's limit (native/launcher `heartbeat`, 90 s), after which it is
/// killed and started again.
export const HEALTH_FRESH_MS = 60_000;

/// Event-loop delay histogram resolution (ms): kept at 50 ms (20 Hz) to avoid extra laptop wakeups and preserve
/// `heldMaxMs` comparability; `loopLagFromHistogram` subtracts this baseline so idle p50 is 0 ms while sub-50 ms
/// excess lag remains observable.
export const LOOP_LAG_RESOLUTION_MS = 50;

/// Low-frequency fallback heartbeat interval (ms) for authenticated peer `describe` reachability probe.
export const PEER_PROBE_HEARTBEAT_MS = 300_000;

/// Minimum cooldown (ms) between event-driven peer `describe` probes to avoid burst storms (including front flaps).
export const PEER_PROBE_MIN_INTERVAL_MS = 15_000;

/// Per-attempt timeout (ms) for an authenticated peer `describe` probe.
export const PEER_PROBE_TIMEOUT_MS = 10_000;

export type EventLoopDelayLike = {
  readonly count: number;
  readonly max: number;
  percentile(percentile: number): number;
};

/// Extract a non-negative integer-ms excess `LoopLag` snapshot from Node's `monitorEventLoopDelay` histogram,
/// subtracting `resolutionMs` (since Node's histogram includes the sampling interval itself) so an idle loop
/// reports `p50Ms === 0` matching Pion.
export function loopLagFromHistogram(
  hist: EventLoopDelayLike,
  windowMs: number,
  resolutionMs = LOOP_LAG_RESOLUTION_MS,
): LoopLag {
  const win = Number.isFinite(windowMs) && windowMs > 0 ? Math.round(windowMs) : 0;
  const base = Number.isFinite(resolutionMs) && resolutionMs > 0 ? resolutionMs : 0;
  const samples = Number.isFinite(hist.count) && hist.count > 0 ? Math.trunc(hist.count) : 0;
  if (samples === 0) return { p50Ms: 0, p99Ms: 0, maxMs: 0, samples: 0, windowMs: win };
  const toExcessMs = (ns: number) => (Number.isFinite(ns) && ns > 0 ? Math.max(0, Math.round(ns / 1e6 - base)) : 0);
  const p50Ms = toExcessMs(hist.percentile(50));
  const p99Ms = Math.max(p50Ms, toExcessMs(hist.percentile(99)));
  const maxMs = Math.max(p99Ms, toExcessMs(hist.max));
  return { p50Ms, p99Ms, maxMs, samples, windowMs: win };
}

/// Derive end-to-end mesh/front reachability independently of outbound cloud `presenceOnline`.
/// Note: outbound `peerProbe.ok === false` marks `meshReachable = false` for diagnostics/monitoring without
/// causing `workingOf` to misclassify a healthy station as `frontDown` when remote peers sleep/restart.
export function computeMeshReachable(i: {
  front: FrontLink;
  frontAttached: boolean;
  relayConflict?: boolean;
  peerProbe?: PeerProbe | null;
}): boolean {
  if (!i.frontAttached || i.front === "reconnecting") return false;
  if (i.relayConflict === true) return false;
  if (i.peerProbe && !i.peerProbe.ok) return false;
  return true;
}

/// Pick up to `limit` unique remote peers strictly from the station's home workspace, rotated from `startIndex`.
/// Excludes guest/joined workspaces (`!c.home`), explicitly offline peers (`c.online === false`; missing `online` is
/// eligible since cloud peer listings send `{ id, name, version }`), `selfId`, and any peer matching `exclude`
/// (e.g. `peers.cameHere` aliases redirected back to self). Live-connected peers (`c.live === true`) are ordered
/// ahead of cold peers. Returns `{ targets, total }` where `total` is the deduplicated eligible candidate count.
export function pickProbeTargets(
  candidates: readonly ProbeCandidate[],
  selfId: string | null,
  startIndex: number,
  limit = 2,
  exclude?: (id: string, workspace: string) => boolean,
): { targets: { id: string; workspace: string }[]; total: number } {
  const live: { id: string; workspace: string }[] = [];
  const rest: { id: string; workspace: string }[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!c.home || c.online === false || !c.id || c.id === selfId || seen.has(c.id)) continue;
    if (exclude?.(c.id, c.workspace)) continue;
    seen.add(c.id);
    (c.live === true ? live : rest).push({ id: c.id, workspace: c.workspace });
  }
  const unique = live.length > 0 ? [...live, ...rest] : rest;
  const total = unique.length;
  if (total === 0 || limit <= 0) return { targets: [], total: 0 };
  const start = ((startIndex % total) + total) % total;
  const count = Math.min(limit, total);
  const targets: { id: string; workspace: string }[] = [];
  for (let i = 0; i < count; i++) targets.push(unique[(start + i) % total]!);
  return { targets, total };
}

export const healthPath = (data: string) => join(data, "run", "health.json");

/// As this process takes the station over: health.json said again once the process before is gone (`gone`,
/// Previous's). In a handover the file may for a while be missing or still the process before's last word; once that
/// one has ended, this process's next write that succeeds puts its own in place whole. (`gone` that ends at
/// PREVIOUS_LIMIT_MS with the one before still there is put right by the next write after it ends.)
export function takingOver(gone: Promise<void>, say: () => void): void {
  void gone.then(say);
}

/// Written whole: to a file of this process's own beside it, then renamed into place (a reader never sees half of it),
/// waiting out a Windows lock on it (`stillfail status` reading it, a scanner); its own file gone when that fails.
export async function writeHealth(data: string, health: Health, opts?: RenameRetry): Promise<void> {
  const path = healthPath(data);
  const own = `${path}.${health.pid}`;
  try {
    await writeFile(own, JSON.stringify(health) + "\n", { mode: 0o600 });
    await renameRetrying(own, path, opts);
  } catch (error) {
    await rm(own, { force: true }).catch(() => {});
    throw error;
  }
}

function loopLagOf(v: unknown): LoopLag | undefined {
  const l = v as Partial<LoopLag> | null | undefined;
  if (l === null || l === undefined || typeof l !== "object") return undefined;
  const okNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!okNum(l.p50Ms) || !okNum(l.p99Ms) || !okNum(l.maxMs) || !Number.isInteger(l.samples) || l.samples! < 0 || !okNum(l.windowMs)) return undefined;
  return { p50Ms: l.p50Ms, p99Ms: l.p99Ms, maxMs: l.maxMs, samples: l.samples!, windowMs: l.windowMs };
}

function peerProbeOf(v: unknown): PeerProbe | undefined {
  const p = v as Partial<PeerProbe> | null | undefined;
  if (p === null || p === undefined || typeof p !== "object") return undefined;
  if (typeof p.ok !== "boolean" || typeof p.checkedAt !== "number" || !Number.isFinite(p.checkedAt)) return undefined;
  return {
    ok: p.ok,
    checkedAt: p.checkedAt,
    ...(typeof p.peer === "string" && p.peer.length > 0 ? { peer: p.peer } : {}),
    ...(typeof p.rttMs === "number" && Number.isFinite(p.rttMs) && p.rttMs >= 0 ? { rttMs: p.rttMs } : {}),
    ...(typeof p.error === "string" && p.error.length > 0 ? { error: p.error } : {}),
  };
}

/// What it says, where it reads as such.
export function healthOf(text: unknown): Health | null {
  const h = text as Partial<Health> | null;
  if (h === null || typeof h !== "object") return null;
  if (!Number.isInteger(h.pid) || typeof h.updatedAt !== "number" || !["ok", "reconnecting", "direct"].includes(h.front as string)) return null;
  const loopLag = loopLagOf(h.loopLag);
  const peerProbe = peerProbeOf(h.peerProbe);
  return {
    pid: h.pid!,
    updatedAt: h.updatedAt,
    heldMaxMs: typeof h.heldMaxMs === "number" ? h.heldMaxMs : 0,
    front: h.front!,
    presenceOnline: h.presenceOnline === true,
    ...(typeof h.frontAttached === "boolean" ? { frontAttached: h.frontAttached } : {}),
    ...(typeof h.meshReachable === "boolean" ? { meshReachable: h.meshReachable } : {}),
    ...(loopLag !== undefined ? { loopLag } : {}),
    ...(peerProbe !== undefined ? { peerProbe } : {}),
    ...(h.relayConflict === true ? { relayConflict: true } : {}),
    ...(Number.isInteger(h.openFds) && h.openFds! >= 0 ? { openFds: h.openFds } : {}),
    ...(typeof h.rssBytes === "number" && Number.isFinite(h.rssBytes) && h.rssBytes >= 0 ? { rssBytes: h.rssBytes } : {}),
  };
}

/// How the station works, for `stillfail status`: from whether it runs (station.json's launcher there), what its process
/// said last of itself (`health`: none from a release from before it said it, or not yet), whether that process is
/// still there (one that ended said it last: a handover's, a crash's; what the one after says is not known yet), and
/// the presence socket's word (presence.json).
export type Working =
  | { is: "stopped" }
  /// Its process there, but its main thread said nothing for `silentMs`.
  | { is: "unresponsive"; silentMs: number }
  | { is: "front" }
  /// Another station (another machine with a copy of its data, or a second process here, a front left from before)
  /// connects with its key: the cloud takes each one's presence socket in turn (presence.ts `Replaced`), or a relay
  /// holds its endpoint inactive for the other's (health.json's `relayConflict`), so devices reach the other one.
  | { is: "conflict" }
  | { is: "offline" }
  | { is: "normal" };

export function workingOf(i: { running: boolean; health: Health | null; healthAlive: boolean; online: boolean; conflict?: boolean; now: number }): Working {
  if (!i.running) return { is: "stopped" };
  const h = i.health;
  if (h !== null && i.healthAlive) {
    const silentMs = i.now - h.updatedAt;
    if (silentMs > HEALTH_FRESH_MS) return { is: "unresponsive", silentMs };
    if (h.front === "reconnecting" || h.frontAttached === false) return { is: "front" };
    if (h.relayConflict === true) return { is: "conflict" };
  }
  // (the cloud's word: its presence socket replaced again and again, cloud/presence.ts `Replaced`)
  if (i.conflict === true) return { is: "conflict" };
  if (!i.online) return { is: "offline" };
  return { is: "normal" };
}
