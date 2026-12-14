// Station-managed third-party MCP servers lifecycle manager:
// starts enabled servers after handover, reconnects with exponential backoff and circuit breaker on unexpected exits,
// persists local and peer-shared tool catalogs to `<data>/mcp-catalog.json` so `tools/list` is pure snapshot reads
// (zero RPCs, zero waits, never blanking tools on transient disconnects), and syncs cross-station catalogs over mesh
// digest events (`mcp.digest` / `mcp.changed` / per-server `mcp.list`).
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "effect";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { NoBytes, Refused } from "../mesh/bus.ts";
import { LocalStreamHandoffError } from "../mesh/front.ts";
import { PeerStopped } from "../mesh/peer.ts";
import type { Content, Tool, ToolReply } from "./mcp.ts";
import { type FetchLike, type McpClient, type McpClientEvents, type UpstreamTool, createMcpClient } from "./managed-mcp-client.ts";
import {
  type ManagedMcpServerConfig,
  type ManagedMcpServerView,
  type ManagedMcpStatus,
  type RemoteMcpServerConfig,
  canonicalJson,
  exportedToolNames,
  localToolNames,
  MAX_MOUNT_DISPLAY_LEN,
  MOST_TOOLS_PER_SERVER,
  managedMcpConfig,
  maskServerView,
  mountDisplayName,
  mountOf,
  normalizeToolSchema,
  parseMount,
  truncateContent,
} from "./managed-mcp-config.ts";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_CONSECUTIVE_FAILURES = 5;
const STABLE_RUN_MS = 60_000;
const SHORT_CRASH_MS = 10_000;
const PEER_LIST_TIMEOUT_MS = 2_000;
const RESYNC_COOLDOWN_MS = 10_000;
const SYNCED_REVALIDATE_MS = 60_000;
export const PEER_OFFLINE_GRACE_MS = 15 * 60 * 1000;
const MAX_CATALOG_TOOLS_PER_SERVER = MOST_TOOLS_PER_SERVER;
const MAX_CATALOG_BYTES = 12 * 1024 * 1024;

export const MCP_CATALOG_FILE = "mcp-catalog.json";

export type ManagedMcpPeer = { id: string; name: string };

export type DynamicMcpSpec = {
  name: string;
  workspace: string | null;
  cfg: RemoteMcpServerConfig;
};

export type ManagedMcpDeps = {
  config: { raw(): unknown };
  /// Station data directory where `<data>/mcp-catalog.json` is persisted (optional in unit tests).
  dataDir?: string;
  clock?: Clock.Clock;
  /// Called whenever server status or tool list changes (e.g., to push `overviewChanged`).
  onStatusChanged?: () => void;
  /// Workspaces this station belongs to (used for background peer sync and `mcp.changed` broadcast).
  workspaces?: () => readonly string[];
  /// Other stations in a workspace (for cross-station shared MCP discovery), or `null` when workspace membership is unavailable.
  peers?: (workspace: string) => readonly ManagedMcpPeer[] | null;
  /// Send a mesh peer RPC (`mcp.digest` / `mcp.list` / `mcp.changed` / `mcp.call`) to another station in the workspace.
  ask?: (station: string, request: Record<string, unknown>) => Promise<unknown>;
  /// Grace period before an unreachable peer's cached tools are omitted from new session tool lists (default 15 min).
  peerGraceMs?: number;
  /// Injectable client factory for deterministic tests.
  makeClient?: (name: string, cfg: ManagedMcpServerConfig, events: McpClientEvents) => McpClient;
  /// Injectable fetch for remote HTTP/SSE clients.
  fetchImpl?: FetchLike;
};

type ServerEntry = {
  name: string;
  configKey: string;
  cfg: ManagedMcpServerConfig;
  workspace: string | null;
  status: ManagedMcpStatus;
  client: McpClient | null;
  tools: UpstreamTool[];
  toolsTruncated: boolean;
  error: string | null;
  failures: number;
  connectedAt: number | null;
  cancelRetry: (() => void) | null;
  generation: number;
};

type ExposedEntry = {
  server: string;
  originalName: string;
  workspace: string | null;
  tool: Tool;
};

type LocalSnapshotEntry = {
  tools: UpstreamTool[];
  toolsTruncated: boolean;
};

type DynamicSnapshotEntry = {
  shared: boolean;
  tools: UpstreamTool[];
  toolsTruncated?: boolean;
  /// The connect that registered it (`setDynamicServer`'s key), kept so its explicit clear removes it after a restart.
  source?: string;
};

type CachedServerCatalog = {
  hash: string;
  tools: UpstreamTool[];
  toolsTruncated?: boolean;
};

type PeerCatalogEntry = {
  peerName: string;
  servers: Map<string, CachedServerCatalog>;
  /// Timestamp (ms) of the first consecutive failed contact/call to this peer; cleared on any success.
  unreachableSince?: number;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseUpstreamTools(raw: unknown): { tools: UpstreamTool[]; truncated: boolean } {
  if (!Array.isArray(raw)) return { tools: [], truncated: false };
  const out: UpstreamTool[] = [];
  let truncated = false;
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name) continue;
    if (out.length >= MAX_CATALOG_TOOLS_PER_SERVER) {
      truncated = true;
      break;
    }
    const description = typeof item.description === "string" ? item.description : "";
    out.push({ name, description, inputSchema: normalizeToolSchema(item.inputSchema) });
  }
  return { tools: out, truncated };
}

/// Deterministic 16-hex SHA-256 digest of an upstream server's tool catalog.
export function toolsCatalogHash(tools: readonly UpstreamTool[]): string {
  const normalized = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex").slice(0, 16);
}

export class ManagedMcp {
  private readonly deps: ManagedMcpDeps;
  private readonly fibers: Fibers;
  private readonly servers = new Map<string, ServerEntry>();
  private readonly dynamicServers = new Map<string, DynamicMcpSpec>();
  private running = false;
  private closed = false;
  private exposedList: ExposedEntry[] = [];
  /// Last-known local tools per configured static server name, persisted to `<data>/mcp-catalog.json`.
  private readonly localSnapshots = new Map<string, LocalSnapshotEntry>();
  /// Last-known local tools for workspace-scoped dynamic servers (`workspace -> serverName -> { shared, tools }`).
  private readonly dynamicSnapshots = new Map<string, Map<string, DynamicSnapshotEntry>>();
  /// Cached peer-shared catalogs strictly partitioned by `workspace -> peerId`.
  private readonly peerCatalog = new Map<string, Map<string, PeerCatalogEntry>>();
  /// Last shared digest broadcast per workspace so unchanged digests are not resent.
  private readonly lastBroadcastDigest = new Map<string, string>();
  /// Single-flight guard for background `syncPeer(ws, peer)`.
  private readonly peerSyncInFlight = new Map<string, Promise<void>>();
  /// Peers whose digest sync has succeeded at least once (`${ws}\0${peerId}`).
  private readonly peerSynced = new Set<string>();
  /// Last background re-sync attempt timestamp per unsynced peer (`${ws}\0${peerId}`).
  private readonly peerLastAttemptAt = new Map<string, number>();
  private peersSyncRunning = false;
  private peersSyncPending = false;
  private syncQueue: Promise<void> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();
  private persistDirty = false;
  private persistSeq = 0;

  constructor(deps: ManagedMcpDeps) {
    this.deps = deps;
    this.fibers = new Fibers("managed-mcp", deps.clock);
  }

  /// Loads cached tool catalogs from disk, starts managing enabled servers, and begins background peer sync.
  async start(): Promise<void> {
    if (this.closed) return;
    this.running = true;
    await this.loadCatalog();
    await this.syncConfig();
    this.schedulePeerSyncAll();
  }

  /// Stops all managed servers without permanently closing the manager (e.g. when station leaves workspace).
  async stop(): Promise<void> {
    this.running = false;
    await this.enqueue(async () => {
      const closes: Promise<void>[] = [];
      for (const entry of this.servers.values()) {
        entry.generation++;
        entry.cancelRetry?.();
        entry.cancelRetry = null;
        if (entry.client) {
          const c = entry.client;
          entry.client = null;
          closes.push(c.close().catch(() => {}));
        }
        entry.tools = [];
        entry.toolsTruncated = false;
        entry.status = entry.cfg.enabled === false ? "disabled" : "stopped";
        entry.connectedAt = null;
      }
      await Promise.all(closes);
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Permanent shutdown (called in `AgentsLive` finalizer after `door.close`). Preserves disk snapshot across handovers.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.running = false;
    await this.fibers.close();
    const closes: Promise<void>[] = [];
    for (const entry of this.servers.values()) {
      entry.generation++;
      entry.cancelRetry?.();
      entry.cancelRetry = null;
      if (entry.client) {
        const c = entry.client;
        entry.client = null;
        closes.push(c.close().catch(() => {}));
      }
      entry.tools = [];
      entry.toolsTruncated = false;
      entry.status = "stopped";
    }
    await Promise.all(closes);
    this.servers.clear();
    this.exposedList = [];
    await this.flushPersist();
  }

  /// Reconciles running servers against current `config.json` and active dynamic connect MCPs, and drops the kept
  /// snapshots of connects it no longer has (at start too: a connect deleted while the station was down).
  /// Never restarts active agent sessions; chats discover updated tools on demand via `tools/list` or `station_tool`.
  async syncConfig(): Promise<void> {
    let connects: Promise<void>[] = [];
    await this.enqueue(async () => {
      const raw = this.deps.config.raw();
      if (this.pruneUnconfiguredSnapshots(raw)) this.persistSoon();
      connects = await this.reconcile(this.effectiveEntries(raw));
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
    if (connects.length > 0) await Promise.all(connects);
  }

  /// Registers or updates an ephemeral in-memory MCP server owned by an active connect (e.g. Comma `connected.mcp`).
  /// Explicit `config.json` entries always take precedence on name collision; never persisted to `config.json`.
  async setDynamicServer(sourceKey: string, spec: DynamicMcpSpec): Promise<void> {
    if (this.closed) return;
    let connects: Promise<void>[] = [];
    await this.enqueue(async () => {
      if (this.closed) return;
      this.dynamicServers.set(sourceKey, spec);
      connects = await this.reconcile(this.effectiveEntries(this.deps.config.raw()));
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
    if (connects.length > 0) await Promise.all(connects);
  }

  /// Removes an ephemeral connect-owned MCP server and tears down its upstream client immediately.
  /// A connect that says it has no MCP clears its server even when it has not registered since this station started:
  /// its snapshot, kept with its `source`, is declared until then.
  async clearDynamicServer(sourceKey: string): Promise<void> {
    let connects: Promise<void>[] = [];
    await this.enqueue(async () => {
      const removed = this.dynamicServers.get(sourceKey);
      if (!removed) {
        if (this.pruneSnapshotsOf(sourceKey)) {
          this.persistSoon();
          this.rebuildExposed();
          this.broadcastChanged();
          this.deps.onStatusChanged?.();
        }
        return;
      }
      const beforeNames = new Map<string, string | null>();
      for (const [n, e] of this.servers) beforeNames.set(n, e.workspace);
      this.dynamicServers.delete(sourceKey);
      const next = this.effectiveEntries(this.deps.config.raw());
      let snapPruned = false;
      for (const [n, ws] of beforeNames) {
        if (ws !== null && !next.has(n)) {
          const wsSnaps = this.dynamicSnapshots.get(ws);
          if (wsSnaps?.delete(n)) {
            if (wsSnaps.size === 0) this.dynamicSnapshots.delete(ws);
            snapPruned = true;
          }
        }
      }
      if (this.pruneSnapshotsOf(sourceKey)) snapPruned = true;
      connects = await this.reconcile(next);
      if (snapPruned) this.persistSoon();
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
    if (connects.length > 0) await Promise.all(connects);
  }

  /// Manually reconnects one server (or all enabled servers), resetting circuit-breaker state.
  /// Marks targets as `connecting` synchronously so non-blocking callers (e.g. HTTP routes) immediately see it.
  /// Keeps last-known tools across reconnect until the fresh `tools/list` succeeds.
  reload(name?: string): Promise<void> {
    const cfgNow = managedMcpConfig(this.deps.config.raw());
    const initialTargets = name ? (cfgNow[name] ? [name] : []) : Object.keys(cfgNow);
    for (const n of initialTargets) {
      if (cfgNow[n]?.enabled === false) continue;
      const live = this.servers.get(n);
      if (live) {
        live.status = "connecting";
        live.error = null;
      }
    }
    return this.enqueue(async () => {
      const cfg = managedMcpConfig(this.deps.config.raw());
      const targets = name ? (cfg[name] ? [name] : []) : Object.keys(cfg);
      if (targets.length === 0) return;
      const tasks: Promise<void>[] = [];
      for (const n of targets) {
        const serverCfg = cfg[n]!;
        if (serverCfg.enabled === false) continue;
        const existing = this.servers.get(n);
        if (existing) {
          existing.failures = 0;
          existing.error = null;
          tasks.push(this.restartEntry(existing));
        } else if (this.running) {
          const created = this.makeEntry(n, serverCfg, null);
          this.servers.set(n, created);
          tasks.push(this.connectEntry(created));
        }
      }
      await Promise.all(tasks);
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Called when workspace membership or peer addresses change (e.g. `cloud.listen`).
  /// Coalesces rapid events, triggers background digest sync, and prunes peers/workspaces that were left.
  peersChanged(): void {
    if (this.closed || !this.running) return;
    this.schedulePeerSyncAll();
    this.broadcastChanged();
  }

  /// Synchronizes peer-shared MCP catalogs for `workspace` in the background (digest-first, per-server `mcp.list`).
  /// Never clears cached snapshots on RPC timeout or transient peer failure; only explicit removals or workspace
  /// departure drop cached entries.
  async syncWorkspace(workspace: string): Promise<void> {
    if (this.closed || !workspace || !this.deps.peers || !this.deps.ask) return;
    const peers = this.deps.peers(workspace);
    if (peers === null) return;
    const liveIds = new Set(peers.map((p) => p.id));
    let pruned = false;
    const wsMap = this.peerCatalog.get(workspace);
    if (wsMap) {
      for (const peerId of [...wsMap.keys()]) {
        if (!liveIds.has(peerId)) {
          wsMap.delete(peerId);
          this.peerSynced.delete(`${workspace}\0${peerId}`);
          this.peerLastAttemptAt.delete(`${workspace}\0${peerId}`);
          pruned = true;
        }
      }
      if (wsMap.size === 0) this.peerCatalog.delete(workspace);
    }
    if (pruned) this.persistSoon();
    if (peers.length === 0) return;
    await Promise.all(peers.map((peer) => this.syncPeer(workspace, peer)));
  }

  /// Tools currently exposed globally to `McpEndpoint` (station-wide local tools ONLY; workspace-scoped dynamic tools
  /// and peer-shared tools are strictly isolated per workspace via `exposedFor`).
  exposed(): readonly Tool[] {
    return this.exposedList.filter((e) => e.workspace === null).map((e) => e.tool);
  }

  /// The merged `/mcp` view: local + cached peer-shared tools for `workspace` from the in-memory/disk snapshot (zero
  /// mesh RPCs, zero blocking waits), named as it always was (`<peerTag>_<server>` wherever two stations or this one
  /// share a name) and never thinned by the offline grace, which is for new Claude processes' mounts alone
  /// (`mountsFor`). Schedules a non-blocking single-flight background refresh for peers due one.
  async exposedFor(workspace: string | null | undefined): Promise<readonly Tool[]> {
    const ws = typeof workspace === "string" && workspace !== "" ? workspace : null;
    const local = this.exposedList
      .filter((e) => e.workspace === null || (ws !== null && e.workspace === ws))
      .map((e) => e.tool);
    if (!ws) return local;
    this.resyncUnsyncedPeers(ws);
    const peers = this.activePeers(ws, false);
    const localServers = this.localServersIn(ws);
    const counts = new Map<string, number>();
    for (const { servers } of peers) for (const [n, srv] of servers) if (srv.tools.length > 0) counts.set(n, (counts.get(n) ?? 0) + 1);
    const remoteTools: Tool[] = [];
    for (const { peerId, peerName, servers } of peers) {
      for (const srvName of [...servers.keys()].sort()) {
        const srv = servers.get(srvName)!;
        if (srv.tools.length === 0) continue;
        const prefix = localServers.has(srvName) || (counts.get(srvName) ?? 0) > 1 ? `${peerId.slice(0, 6)}_${srvName}` : srvName;
        const toolNames = srv.tools.map((t) => t.name);
        const mapped = exportedToolNames(prefix, toolNames);
        const localMapped = localToolNames(prefix, toolNames);
        for (const upstream of srv.tools) {
          remoteTools.push(this.makeRemoteTool(ws, peerId, peerName, srvName, prefix, upstream, mapped.get(upstream.name)!, localMapped.get(upstream.name)!));
        }
      }
    }
    return [...local, ...remoteTools];
  }

  /// What a new Claude process mounts for `workspace` (`parseMount`: `sf-<display>` -> `/mcp/x/<mount>`): this
  /// station's servers as `<display>=<server>`, strictly local, and each peer's by its real name pinned to that station
  /// (`<display>=<server>@<peerId>`) for the process's life whoever comes online later. Only here is the offline grace applied (a peer unreachable for
  /// `peerGraceMs` is left out) and an online peer preferred for the bare display name, a degraded one in its grace
  /// shown `<peerTag>_<server>`. A display too long for its tools' names is shortened (`mountDisplayName`), and one
  /// another mount shows already is told apart by the hash of its server and station: no two mounts share a path or
  /// a display name.
  mountsFor(workspace: string | null | undefined): string[] {
    const ws = typeof workspace === "string" && workspace !== "" ? workspace : null;
    const shown = new Set<string>();
    const out = new Set<string>();
    const add = (wanted: string, server: string, station?: string) => {
      let display = mountDisplayName(wanted);
      if (shown.has(display)) display = `${wanted.slice(0, MAX_MOUNT_DISPLAY_LEN - 7)}_${createHash("sha256").update(`${server}@${station ?? ""}`).digest("hex").slice(0, 6)}`;
      if (shown.has(display)) return;
      shown.add(display);
      out.add(mountOf(display, server, station));
    };
    const locals = new Set<string>();
    for (const e of this.exposedList) if (e.workspace === null || (ws !== null && e.workspace === ws)) locals.add(e.server);
    for (const n of [...locals].sort()) add(n, n);
    if (!ws) return [...out].sort();
    const peers = this.activePeers(ws, true);
    const localServers = this.localServersIn(ws);
    const onlineCounts = new Map<string, number>();
    const totalCounts = new Map<string, number>();
    for (const { online, servers } of peers) {
      for (const [n, srv] of servers) {
        if (srv.tools.length === 0) continue;
        totalCounts.set(n, (totalCounts.get(n) ?? 0) + 1);
        if (online) onlineCounts.set(n, (onlineCounts.get(n) ?? 0) + 1);
      }
    }
    for (const { peerId, online, servers } of peers) {
      for (const n of [...servers.keys()].sort()) {
        if (servers.get(n)!.tools.length === 0) continue;
        const oc = onlineCounts.get(n) ?? 0;
        const collides = localServers.has(n) || (online ? oc > 1 : oc > 0 || (totalCounts.get(n) ?? 0) > 1);
        add(collides ? `${peerId.slice(0, 6)}_${n}` : n, n, peerId);
      }
    }
    return [...out].sort();
  }

  /// The tools `/mcp/x/<mount>` lists for `workspace` (a `mountsFor` mount, or a bare name an older process mounted),
  /// from the full catalog: a pinned peer's stay while it is offline. Their names fit `sf-<display>`.
  serverToolsFor(workspace: string | null | undefined, server: string): readonly Tool[] {
    const ws = typeof workspace === "string" && workspace !== "" ? workspace : null;
    const mount = parseMount(server);
    if (mount.station === undefined) {
      const local = this.localEntriesOf(ws, mount.server);
      if (local.length > 0 || !ws || mount.named) return this.asMounted(local, mount.display, server);
    }
    if (!ws) return [];
    this.resyncUnsyncedPeers(ws);
    const hit = this.peerServerFor(ws, server);
    if (!hit) return [];
    const toolNames = hit.tools.map((t) => t.name);
    const mapped = exportedToolNames(hit.prefix, toolNames);
    const localMapped = localToolNames(hit.prefix, toolNames);
    return hit.tools.map((u) => ({
      ...this.makeRemoteTool(ws, hit.peerId, hit.peerName, hit.srvName, hit.prefix, u, mapped.get(u.name)!, localMapped.get(u.name)!),
      mcpServer: server,
    }));
  }

  private localEntriesOf(ws: string | null, server: string): ExposedEntry[] {
    return this.exposedList.filter((e) => e.server === server && (e.workspace === null || (ws !== null && e.workspace === ws)));
  }

  /// This station's tools of one server as mounted at `mount`, shown as `sf-<display>`: their bare names fit it (a bare
  /// mount of a process from before keeps the tools as they were).
  private asMounted(local: readonly ExposedEntry[], display: string, mount: string): Tool[] {
    if (local.length === 0 || mount === local[0]!.server) return local.map((e) => e.tool);
    const named = localToolNames(display, local.map((e) => e.originalName));
    return local.map((e) => ({ ...e.tool, mcpServer: mount, mcpTool: named.get(e.originalName)! }));
  }

  /// Peers of `ws` with cached servers, still in its roster; with `graced`, those unreachable past the grace left out.
  private activePeers(ws: string, graced: boolean): Array<{ peerId: string; peerName: string; online: boolean; servers: Map<string, CachedServerCatalog> }> {
    const wsMap = this.peerCatalog.get(ws);
    if (!wsMap) return [];
    const rawPeers = this.deps.peers ? this.deps.peers(ws) : null;
    const currentPeers = rawPeers !== null ? new Map(rawPeers.map((p) => [p.id, p.name])) : null;
    const now = this.fibers.now();
    const graceMs = this.deps.peerGraceMs ?? PEER_OFFLINE_GRACE_MS;
    const out: Array<{ peerId: string; peerName: string; online: boolean; servers: Map<string, CachedServerCatalog> }> = [];
    for (const peerId of [...wsMap.keys()].sort()) {
      if (currentPeers !== null && !currentPeers.has(peerId)) continue;
      const entry = wsMap.get(peerId)!;
      if (entry.servers.size === 0) continue;
      if (graced && entry.unreachableSince !== undefined && graceMs >= 0 && now - entry.unreachableSince >= graceMs) continue;
      out.push({ peerId, peerName: currentPeers?.get(peerId) ?? entry.peerName, online: entry.unreachableSince === undefined, servers: entry.servers });
    }
    return out;
  }

  /// The servers this station lists as its own in `ws`: those it runs, and its persisted connect servers not back yet.
  private localServersIn(ws: string): Set<string> {
    const out = new Set<string>(this.pendingSnapshotsIn(ws));
    for (const [name, entry] of this.servers) {
      if (entry.cfg.enabled !== false && (entry.workspace === null || entry.workspace === ws)) out.add(name);
    }
    return out;
  }

  /// The peer server `/mcp/x/<mount>` reaches in `ws`, with the prefix its tools are named under (its display). A
  /// pinned `<display>=<server>@<peerId>` (or `<server>@<peerId>`) is that peer's server of that real name alone; a
  /// pinned `<name>@<peerId>` of a process from before that names no such server is `<peerTag>_<server>` there. A
  /// bare `<prefix>` (mounted before mounts were pinned) is the exact `<peerTag>_<server>`, else the one online holder
  /// of `<server>` (or the one holder) unless this station has it.
  private peerServerFor(ws: string, server: string): { peerId: string; peerName: string; srvName: string; prefix: string; tools: UpstreamTool[] } | undefined {
    const peers = this.activePeers(ws, false);
    const holder = (peerId: string, srvName: string, prefix: string) => {
      const p = peers.find((x) => x.peerId === peerId);
      const tools = p?.servers.get(srvName)?.tools;
      return p && tools && tools.length > 0 ? { peerId, peerName: p.peerName, online: p.online, srvName, prefix, tools } : undefined;
    };
    const mount = parseMount(server);
    if (mount.station !== undefined) {
      const peerId = mount.station;
      const exact = holder(peerId, mount.server, mount.display);
      if (exact || mount.named) return exact;
      const tag = `${peerId.slice(0, 6)}_`;
      return mount.server.startsWith(tag) ? holder(peerId, mount.server.slice(tag.length), mount.display) : undefined;
    }
    if (mount.named) return undefined;
    for (const { peerId } of peers) {
      const tag = `${peerId.slice(0, 6)}_`;
      const hit = server.startsWith(tag) ? holder(peerId, server.slice(tag.length), server) : undefined;
      if (hit) return hit;
    }
    if (this.localServersIn(ws).has(server)) return undefined;
    const all = peers.map((p) => holder(p.peerId, server, server)).filter((h) => h !== undefined);
    const online = all.filter((h) => h.online);
    return online.length === 1 ? online[0] : online.length === 0 && all.length === 1 ? all[0] : undefined;
  }

  /// Resolves a managed/peer tool for `tools/call` against the FULL persisted catalog (never evicted by the offline
  /// grace and never broken when a listing renames a peer between `<peerTag>_<server>` and bare `<server>`).
  /// - With `server` (`/mcp/x/<server>`): this station's `server` first, else `peerServerFor`.
  /// - Without (merged `/mcp`): local exported name first, then exact `<peerTag>_<srv>__*`, then a bare `<srv>__*` only
  ///   where the merged view (`exposedFor`) lists it so now: one holder of `<srv>`, online or not, and none here. No
  ///   online-first choice (that is `mountsFor`'s alone), as before #11493 a call took the name the list showed.
  resolveToolFor(workspace: string | null | undefined, name: string, server?: string): Tool | undefined {
    const ws = typeof workspace === "string" && workspace !== "" ? workspace : null;
    if (server !== undefined) {
      const mount = parseMount(server);
      if (mount.station === undefined) {
        const full = `${server}__${name}`;
        for (const t of this.asMounted(this.localEntriesOf(ws, mount.server), mount.display, server)) {
          if (t.mcpTool === name || t.name === full || t.name === name) return t;
        }
      }
      if (!ws) return undefined;
      const hit = this.peerServerFor(ws, server);
      return hit && this.matchRemoteServerTool(ws, hit.peerId, hit.peerName, hit.srvName, hit.prefix, hit.tools, name);
    }

    // Merged `/mcp` call by exported tool name.
    for (const e of this.exposedList) {
      if (e.workspace !== null && (ws === null || e.workspace !== ws)) continue;
      if (e.tool.name === name) return e.tool;
    }
    if (!ws) return undefined;
    const wsMap = this.peerCatalog.get(ws);
    if (!wsMap || wsMap.size === 0) return undefined;
    const rawPeers = this.deps.peers ? this.deps.peers(ws) : null;
    const currentPeers = rawPeers !== null ? new Map(rawPeers.map((p) => [p.id, p.name])) : null;
    const peerIds = [...wsMap.keys()].sort();

    // 1. Exact `<peerTag>_<srvName>` exported name always routes to that peer.
    for (const peerId of peerIds) {
      if (currentPeers !== null && !currentPeers.has(peerId)) continue;
      const entry = wsMap.get(peerId)!;
      const peerTag = peerId.slice(0, 6);
      if (!name.startsWith(`${peerTag}_`)) continue;
      const peerName = currentPeers?.get(peerId) ?? entry.peerName;
      for (const srvName of [...entry.servers.keys()].sort()) {
        const srv = entry.servers.get(srvName)!;
        if (srv.tools.length === 0) continue;
        const prefix = `${peerTag}_${srvName}`;
        const toolNames = srv.tools.map((t) => t.name);
        const mapped = exportedToolNames(prefix, toolNames);
        const localMapped = localToolNames(prefix, toolNames);
        for (const upstream of srv.tools) {
          if (mapped.get(upstream.name) === name) {
            return this.makeRemoteTool(ws, peerId, peerName, srvName, prefix, upstream, name, localMapped.get(upstream.name)!);
          }
        }
      }
    }

    // 2. A bare `<srvName>` exported name, only where the merged view names it so: its one holder, none here.
    const localServers = this.localServersIn(ws);
    const totalCounts = new Map<string, number>();
    for (const { servers } of this.activePeers(ws, false)) {
      for (const [srvName, srv] of servers) if (srv.tools.length > 0) totalCounts.set(srvName, (totalCounts.get(srvName) ?? 0) + 1);
    }
    for (const { peerId, peerName, servers } of this.activePeers(ws, false)) {
      for (const srvName of [...servers.keys()].sort()) {
        const srv = servers.get(srvName)!;
        if (srv.tools.length === 0 || localServers.has(srvName) || totalCounts.get(srvName) !== 1) continue;
        const toolNames = srv.tools.map((t) => t.name);
        const mapped = exportedToolNames(srvName, toolNames);
        const localMapped = localToolNames(srvName, toolNames);
        for (const upstream of srv.tools) {
          if (mapped.get(upstream.name) === name) {
            return this.makeRemoteTool(ws, peerId, peerName, srvName, srvName, upstream, name, localMapped.get(upstream.name)!);
          }
        }
      }
    }
    return undefined;
  }

  private matchRemoteServerTool(
    ws: string,
    peerId: string,
    peerName: string,
    srvName: string,
    prefix: string,
    tools: UpstreamTool[],
    toolName: string,
  ): Tool | undefined {
    const toolNames = tools.map((t) => t.name);
    const localMapped = localToolNames(prefix, toolNames);
    const fullMapped = exportedToolNames(prefix, toolNames);
    const full = `${prefix}__${toolName}`;
    for (const upstream of tools) {
      const localName = localMapped.get(upstream.name)!;
      const exported = fullMapped.get(upstream.name)!;
      if (localName === toolName || exported === full || exported === toolName) {
        return this.makeRemoteTool(ws, peerId, peerName, srvName, prefix, upstream, exported, localName);
      }
    }
    return undefined;
  }

  private makeRemoteTool(
    ws: string,
    peerId: string,
    peerName: string,
    srvName: string,
    prefix: string,
    upstream: UpstreamTool,
    exported: string,
    localName: string,
  ): Tool {
    const origName = upstream.name;
    return {
      name: exported,
      mcpServer: prefix,
      mcpTool: localName,
      description: upstream.description
        ? `[${srvName} @ ${peerName}] ${upstream.description}`
        : `[${srvName} @ ${peerName}] ${origName}`,
      inputSchema: upstream.inputSchema,
      outward: true,
      run: async () => {
        throw new Error("remote managed MCP tools run via content()");
      },
      content: async (_session, args): Promise<ToolReply> => {
        if (!this.deps.ask) {
          return {
            content: [{ type: "text", text: `Remote MCP call to ${srvName} on ${peerName} failed: mesh unavailable` }],
            isError: true,
          };
        }
        try {
          const res = (await this.deps.ask(peerId, {
            method: "mcp.call",
            workspace: ws,
            server: srvName,
            tool: origName,
            arguments: args,
          })) as { content?: Content[]; isError?: boolean } | null;
          this.markPeerReachable(ws, peerId);
          const content = Array.isArray(res?.content) ? truncateContent(res!.content) : [{ type: "text" as const, text: "" }];
          return { content, ...(res?.isError === true ? { isError: true } : {}) };
        } catch (err) {
          if (this.isPeerUnreachableError(err, false)) {
            this.markPeerUnreachable(ws, peerId);
          }
          return {
            content: [{ type: "text", text: `Remote MCP call to ${srvName} on ${peerName} failed: ${(err as Error).message}` }],
            isError: true,
          };
        }
      },
    };
  }

  /// Classifies whether a peer RPC error reflects genuine transport unreachability (never local shutdown/abort,
  /// peer-replied Refused/409/busy/unknown-method, local front handoff saturation, or slow upstream `mcp.call` timeouts).
  private isPeerUnreachableError(err: unknown, allowTimeout: boolean): boolean {
    if (this.closed || !this.running) return false;
    if (err instanceof Refused || err instanceof NoBytes || err instanceof LocalStreamHandoffError || err instanceof PeerStopped) {
      return false;
    }
    if (err instanceof Error && err.name === "AbortError") return false;
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b(busy|409|stopped|aborted|unknown mcp peer method)\b/i.test(msg)) return false;
    if (msg === "peer transport busy") return false;
    if (!allowTimeout && /timed?\s*out/i.test(msg)) return false;
    return true;
  }

  /// Handles inbound mesh peer RPCs (`mcp.digest`, `mcp.list`, `mcp.changed`, `mcp.call`) from other stations in the
  /// same workspace. Workspace isolation is bound strictly to `authWorkspace` (verified by the mesh transport); a
  /// self-reported `request.workspace` that disagrees with `authWorkspace` is rejected.
  async handlePeer(peer: string, request: Record<string, unknown>, authWorkspace?: string): Promise<unknown> {
    const authedWs = typeof authWorkspace === "string" && authWorkspace !== "" ? authWorkspace : null;
    const bodyWs = typeof request.workspace === "string" && request.workspace !== "" ? request.workspace : null;
    const method = typeof request?.method === "string" ? request.method : "";
    if (authedWs !== null && bodyWs !== null && bodyWs !== authedWs) {
      if (method === "mcp.digest") return { servers: {} };
      if (method === "mcp.list") return { servers: [] };
      if (method === "mcp.changed") return { ok: false };
      if (method === "mcp.call") {
        return {
          content: [{ type: "text", text: "MCP workspace mismatch with authenticated mesh peer." }],
          isError: true,
        };
      }
    }
    const visibleInWs = (entry: ServerEntry): boolean => entry.workspace === null || (authedWs !== null && entry.workspace === authedWs);

    if (method === "mcp.digest") {
      const servers: Record<string, string> = {};
      for (const d of this.sharedDeclared(authedWs)) servers[d.name] = d.tools.length > 0 ? toolsCatalogHash(d.tools) : "";
      return { servers };
    }

    if (method === "mcp.list") {
      const only = typeof request.server === "string" && request.server !== "" ? request.server : null;
      const servers: { name: string; hash: string; status: ManagedMcpStatus; tools: UpstreamTool[]; toolsTruncated: boolean }[] = [];
      for (const d of this.sharedDeclared(authedWs)) {
        if (only !== null && d.name !== only) continue;
        servers.push({ name: d.name, hash: d.tools.length > 0 ? toolsCatalogHash(d.tools) : "", status: d.status, tools: d.tools, toolsTruncated: d.toolsTruncated });
      }
      return { servers };
    }

    if (method === "mcp.changed") {
      if (!authedWs || !peer || !isRecord(request.servers)) return { ok: false };
      const ws = authedWs;
      const digest: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.servers)) {
        if (k && typeof v === "string") digest[k] = v;
      }
      const peerList = this.deps.peers?.(ws) ?? null;
      const peerName = peerList?.find((p) => p.id === peer)?.name ?? peer;
      this.markPeerReachable(ws, peer);
      const toFetch = this.reconcilePeerDigest(ws, peer, peerName, digest);
      if (toFetch.length > 0 && !this.closed && this.deps.ask) {
        this.fibers.spawn(async () => {
          const allFetched = await this.fetchPeerServers(ws, peer, peerName, toFetch);
          if (allFetched) this.peerSynced.add(`${ws}\0${peer}`);
        });
      } else {
        this.peerSynced.add(`${ws}\0${peer}`);
      }
      return { ok: true };
    }

    if (method === "mcp.call") {
      const serverName = typeof request.server === "string" ? request.server : "";
      const toolName = typeof request.tool === "string" ? request.tool : "";
      const args = request.arguments && typeof request.arguments === "object" && !Array.isArray(request.arguments)
        ? (request.arguments as Record<string, unknown>)
        : {};
      const entry = this.servers.get(serverName);
      if (!entry || !visibleInWs(entry) || entry.cfg.enabled === false || entry.cfg.shared !== true || entry.status !== "ready" || !entry.client) {
        return {
          content: [{ type: "text", text: `MCP server ${serverName} is not shared or not ready on this station.` }],
          isError: true,
        };
      }
      return await this.callTool(serverName, toolName, args);
    }
    throw new Error(`unknown mcp peer method: ${method}`);
  }

  /// Masked config + live status view for `GET /overview` and `GET /mcp-servers`.
  view(): ManagedMcpServerView[] {
    const cfg = managedMcpConfig(this.deps.config.raw());
    return Object.keys(cfg)
      .sort()
      .map((name) => {
        const serverCfg = cfg[name]!;
        const live = this.servers.get(name);
        const status: ManagedMcpStatus = live
          ? live.status
          : serverCfg.enabled === false
            ? "disabled"
            : this.running
              ? "connecting"
              : "stopped";
        return maskServerView(name, serverCfg, {
          status,
          tools: live ? live.tools.map((t) => t.name) : [],
          toolsTruncated: live ? live.toolsTruncated : false,
          error: live ? live.error : null,
        });
      });
  }

  // ── Disk snapshot persistence ──────────────────────────────────────────────

  private catalogPath(): string | null {
    return this.deps.dataDir ? join(this.deps.dataDir, MCP_CATALOG_FILE) : null;
  }

  private async loadCatalog(): Promise<void> {
    const file = this.catalogPath();
    if (!file) return;
    let parsed: unknown;
    try {
      const raw = await readFile(file, "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_CATALOG_BYTES + 4 * 1024 * 1024) return;
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed) || parsed.v !== 1) return;
    if (isRecord(parsed.local)) {
      for (const [name, entry] of Object.entries(parsed.local)) {
        if (!name || !isRecord(entry)) continue;
        const { tools, truncated } = parseUpstreamTools(entry.tools);
        if (tools.length > 0) this.localSnapshots.set(name, { tools, toolsTruncated: truncated || entry.toolsTruncated === true });
      }
    }
    if (isRecord(parsed.dynamic)) {
      for (const [ws, wsEntries] of Object.entries(parsed.dynamic)) {
        if (!ws || !isRecord(wsEntries)) continue;
        const wsMap = new Map<string, DynamicSnapshotEntry>();
        for (const [name, entry] of Object.entries(wsEntries)) {
          if (!name || !isRecord(entry)) continue;
          const { tools, truncated } = parseUpstreamTools(entry.tools);
          const toolsTruncated = truncated || entry.toolsTruncated === true;
          if (tools.length > 0) wsMap.set(name, { shared: entry.shared === true, tools, ...(toolsTruncated ? { toolsTruncated: true } : {}), ...(typeof entry.source === "string" && entry.source ? { source: entry.source } : {}) });
        }
        if (wsMap.size > 0) this.dynamicSnapshots.set(ws, wsMap);
      }
    }
    if (isRecord(parsed.peers)) {
      for (const [ws, wsPeers] of Object.entries(parsed.peers)) {
        if (!ws || !isRecord(wsPeers)) continue;
        const peerMap = new Map<string, PeerCatalogEntry>();
        for (const [peerId, pEntry] of Object.entries(wsPeers)) {
          if (!peerId || !isRecord(pEntry) || !isRecord(pEntry.servers)) continue;
          const peerName = typeof pEntry.peerName === "string" && pEntry.peerName !== "" ? pEntry.peerName : peerId;
          const srvMap = new Map<string, CachedServerCatalog>();
          for (const [srvName, sEntry] of Object.entries(pEntry.servers)) {
            if (!srvName || !isRecord(sEntry)) continue;
            const { tools, truncated } = parseUpstreamTools(sEntry.tools);
            if (tools.length === 0) continue;
            const toolsTruncated = truncated || sEntry.toolsTruncated === true;
            const hash = typeof sEntry.hash === "string" && sEntry.hash !== "" ? sEntry.hash : toolsCatalogHash(tools);
            srvMap.set(srvName, { hash, tools, ...(toolsTruncated ? { toolsTruncated: true } : {}) });
          }
          const unreachableSince =
            typeof pEntry.unreachableSince === "number" && Number.isFinite(pEntry.unreachableSince) && pEntry.unreachableSince > 0
              ? pEntry.unreachableSince
              : undefined;
          if (srvMap.size > 0) peerMap.set(peerId, { peerName, servers: srvMap, ...(unreachableSince !== undefined ? { unreachableSince } : {}) });
        }
        if (peerMap.size > 0) this.peerCatalog.set(ws, peerMap);
      }
    }
  }

  private serializeCatalog(): string {
    const local: Record<string, { tools: UpstreamTool[]; toolsTruncated?: boolean }> = {};
    for (const name of [...this.localSnapshots.keys()].sort()) {
      const snap = this.localSnapshots.get(name)!;
      if (snap.tools.length > 0) {
        const truncated = snap.toolsTruncated || snap.tools.length > MAX_CATALOG_TOOLS_PER_SERVER;
        local[name] = { tools: snap.tools.slice(0, MAX_CATALOG_TOOLS_PER_SERVER), ...(truncated ? { toolsTruncated: true } : {}) };
      }
    }
    const dynamic: Record<string, Record<string, DynamicSnapshotEntry>> = {};
    for (const ws of [...this.dynamicSnapshots.keys()].sort()) {
      const wsMap = this.dynamicSnapshots.get(ws)!;
      const wsOut: Record<string, DynamicSnapshotEntry> = {};
      for (const name of [...wsMap.keys()].sort()) {
        const s = wsMap.get(name)!;
        if (s.tools.length > 0) {
          const truncated = s.toolsTruncated === true || s.tools.length > MAX_CATALOG_TOOLS_PER_SERVER;
          wsOut[name] = { shared: s.shared, tools: s.tools.slice(0, MAX_CATALOG_TOOLS_PER_SERVER), ...(truncated ? { toolsTruncated: true } : {}), ...(s.source ? { source: s.source } : {}) };
        }
      }
      if (Object.keys(wsOut).length > 0) dynamic[ws] = wsOut;
    }
    const peers: Record<string, Record<string, { peerName: string; unreachableSince?: number; servers: Record<string, CachedServerCatalog> }>> = {};
    let peerBytes = 0;
    for (const ws of [...this.peerCatalog.keys()].sort()) {
      const wsMap = this.peerCatalog.get(ws)!;
      const wsOut: Record<string, { peerName: string; unreachableSince?: number; servers: Record<string, CachedServerCatalog> }> = {};
      for (const peerId of [...wsMap.keys()].sort()) {
        const pEntry = wsMap.get(peerId)!;
        const srvOut: Record<string, CachedServerCatalog> = {};
        for (const srvName of [...pEntry.servers.keys()].sort()) {
          const s = pEntry.servers.get(srvName)!;
          if (s.tools.length === 0) continue;
          const truncated = s.toolsTruncated === true || s.tools.length > MAX_CATALOG_TOOLS_PER_SERVER;
          const capped: CachedServerCatalog = { hash: s.hash, tools: s.tools.slice(0, MAX_CATALOG_TOOLS_PER_SERVER), ...(truncated ? { toolsTruncated: true } : {}) };
          const sz = Buffer.byteLength(JSON.stringify(capped), "utf8");
          if (peerBytes + sz > MAX_CATALOG_BYTES) continue;
          peerBytes += sz;
          srvOut[srvName] = capped;
        }
        if (Object.keys(srvOut).length > 0) {
          wsOut[peerId] = {
            peerName: pEntry.peerName,
            ...(pEntry.unreachableSince !== undefined ? { unreachableSince: pEntry.unreachableSince } : {}),
            servers: srvOut,
          };
        }
      }
      if (Object.keys(wsOut).length > 0) peers[ws] = wsOut;
    }
    return JSON.stringify({ v: 1, local, ...(Object.keys(dynamic).length > 0 ? { dynamic } : {}), peers });
  }

  private persistSoon(): void {
    const file = this.catalogPath();
    if (!file) return;
    if (this.persistDirty) return;
    this.persistDirty = true;
    const run = async () => {
      while (this.persistDirty) {
        this.persistDirty = false;
        const payload = this.serializeCatalog();
        const tmp = `${file}.${process.pid}.${++this.persistSeq}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(tmp, payload, "utf8");
          await rename(tmp, file);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {});
          log.warn("mcp", "failed to write MCP catalog snapshot", { error: String(err) });
        }
      }
    };
    this.persistQueue = this.persistQueue.then(run, run);
  }

  private async flushPersist(): Promise<void> {
    await this.persistQueue.catch(() => {});
  }

  // ── Background mesh peer sync ──────────────────────────────────────────────

  private resyncUnsyncedPeers(ws: string): void {
    if (this.closed || !this.running || !this.deps.peers || !this.deps.ask) return;
    const peers = this.deps.peers(ws);
    if (!peers || peers.length === 0) return;
    const now = this.fibers.now();
    for (const peer of peers) {
      const k = `${ws}\0${peer.id}`;
      if (this.peerSyncInFlight.has(`${ws}:${peer.id}`)) continue;
      const cooldown = this.peerSynced.has(k) ? SYNCED_REVALIDATE_MS : RESYNC_COOLDOWN_MS;
      const last = this.peerLastAttemptAt.get(k);
      if (last !== undefined && now - last < cooldown) continue;
      this.peerLastAttemptAt.set(k, now);
      this.fibers.spawn(async () => {
        await this.syncPeer(ws, peer);
      });
    }
  }

  private schedulePeerSyncAll(): void {
    if (this.closed || !this.running || !this.deps.workspaces || !this.deps.peers || !this.deps.ask) return;
    if (this.peersSyncRunning) {
      this.peersSyncPending = true;
      return;
    }
    this.peersSyncRunning = true;
    this.fibers.spawn(async () => {
      try {
        do {
          this.peersSyncPending = false;
          const workspaces = [...(this.deps.workspaces?.() ?? [])];
          if (workspaces.length === 0) continue;
          // Prune cached peer catalogs and dynamic snapshots for workspaces this station has left.
          const liveWs = new Set(workspaces);
          let pruned = false;
          for (const ws of [...this.peerCatalog.keys()]) {
            if (!liveWs.has(ws)) {
              this.peerCatalog.delete(ws);
              pruned = true;
            }
          }
          for (const ws of [...this.dynamicSnapshots.keys()]) {
            if (!liveWs.has(ws)) {
              this.dynamicSnapshots.delete(ws);
              pruned = true;
            }
          }
          if (pruned) {
            this.persistSoon();
            this.rebuildExposed();
          }
          await Promise.all(workspaces.map((ws) => this.syncWorkspace(ws)));
        } while (this.peersSyncPending && !this.closed && this.running);
      } finally {
        this.peersSyncRunning = false;
      }
    });
  }

  private sharedDigestFor(ws: string): Record<string, string> {
    const digest: Record<string, string> = {};
    for (const d of this.sharedDeclared(ws)) digest[d.name] = d.tools.length > 0 ? toolsCatalogHash(d.tools) : "";
    return digest;
  }

  /// Every shared server this station declares to workspace `ws`'s peers (`mcp.digest`, `mcp.list`), tools known or
  /// not: its running ones, and the persisted shared connect servers its connects have not registered again since it
  /// started. A persisted one goes only as it is cleared, unshared or its workspace left, so a peer reads a server
  /// missing from a digest as removed, never as late (however long a connect takes to come back).
  private sharedDeclared(ws: string | null): Array<{ name: string; status: ManagedMcpStatus; tools: UpstreamTool[]; toolsTruncated: boolean }> {
    const out = new Map<string, { name: string; status: ManagedMcpStatus; tools: UpstreamTool[]; toolsTruncated: boolean }>();
    for (const [name, entry] of this.servers) {
      if ((entry.workspace === null || entry.workspace === ws) && entry.cfg.enabled !== false && entry.cfg.shared === true) {
        out.set(name, { name, status: entry.status, tools: entry.tools, toolsTruncated: entry.toolsTruncated });
      }
    }
    for (const name of ws !== null ? this.pendingSnapshotsIn(ws) : []) {
      const snap = this.dynamicSnapshots.get(ws!)!.get(name)!;
      if (snap.shared) out.set(name, { name, status: "stopped", tools: snap.tools, toolsTruncated: snap.toolsTruncated === true });
    }
    return [...out.keys()].sort().map((n) => out.get(n)!);
  }

  private broadcastChanged(): void {
    if (this.closed || !this.deps.workspaces || !this.deps.peers || !this.deps.ask) return;
    const ask = this.deps.ask;
    for (const ws of this.deps.workspaces()) {
      const digest = this.sharedDigestFor(ws);
      const key = canonicalJson(digest);
      const isEmpty = Object.keys(digest).length === 0;
      const peers = this.deps.peers(ws);
      if (!peers || peers.length === 0) continue;
      const targets: ManagedMcpPeer[] = [];
      for (const peer of peers) {
        const pk = `${ws}\0${peer.id}`;
        const prev = this.lastBroadcastDigest.get(pk);
        if (prev === undefined && isEmpty) {
          this.lastBroadcastDigest.set(pk, key);
          continue;
        }
        if (prev === key) continue;
        this.lastBroadcastDigest.set(pk, key);
        targets.push(peer);
      }
      if (targets.length === 0) continue;
      this.fibers.spawn(async () => {
        await Promise.all(
          targets.map(async (peer) => {
            const pk = `${ws}\0${peer.id}`;
            try {
              await wall.within(
                PEER_LIST_TIMEOUT_MS,
                ask(peer.id, { method: "mcp.changed", workspace: ws, servers: digest }),
                `mcp.changed timed out for ${peer.name}`,
              );
              this.markPeerReachable(ws, peer.id);
            } catch (err) {
              // A transport failure starts the grace clock like any other first failure (Pion `broadcast_changed`).
              if (this.isPeerUnreachableError(err, true)) this.markPeerUnreachable(ws, peer.id);
              // Mark with a non-empty retry sentinel so even an empty-digest removal retries on next trigger,
              // isolated per peer so one offline station never forces re-broadcasts to healthy peers.
              if (this.lastBroadcastDigest.get(pk) === key) {
                this.lastBroadcastDigest.set(pk, "__retry__");
              }
            }
          }),
        );
      });
    }
  }

  /// A peer answered at the transport (a digest, a per-server or legacy list however empty, an `mcp.changed` taken, a
  /// call, or its own `mcp.changed` heard): the offline grace it was in ends at once (Pion `mark_peer_reachable`).
  private markPeerReachable(ws: string, peerId: string): void {
    const pEntry = this.peerCatalog.get(ws)?.get(peerId);
    if (pEntry && pEntry.unreachableSince !== undefined) {
      delete pEntry.unreachableSince;
      this.persistSoon();
    }
  }

  private markPeerUnreachable(ws: string, peerId: string): void {
    const pEntry = this.peerCatalog.get(ws)?.get(peerId);
    if (pEntry && pEntry.unreachableSince === undefined) {
      pEntry.unreachableSince = this.fibers.now();
      this.persistSoon();
    }
  }

  private reconcilePeerDigest(ws: string, peerId: string, peerName: string, digest: Record<string, string>): Array<{ server: string; hash: string }> {
    let wsMap = this.peerCatalog.get(ws);
    let pEntry = wsMap?.get(peerId);
    let changed = false;
    if (pEntry) {
      if (pEntry.peerName !== peerName) {
        pEntry.peerName = peerName;
        changed = true;
      }
      for (const srvName of [...pEntry.servers.keys()]) {
        if (!(srvName in digest)) {
          pEntry.servers.delete(srvName);
          changed = true;
        }
      }
      if (pEntry.servers.size === 0 && Object.keys(digest).length === 0) {
        wsMap!.delete(peerId);
        if (wsMap!.size === 0) this.peerCatalog.delete(ws);
      }
    }
    const toFetch: Array<{ server: string; hash: string }> = [];
    for (const srvName of Object.keys(digest).sort()) {
      const hash = digest[srvName]!;
      // Empty hash (`""`) means "declared on host, tools not yet loaded": keep existing cache and skip fetch.
      if (hash === "") continue;
      const cached = pEntry?.servers.get(srvName);
      if (!cached || cached.hash !== hash) toFetch.push({ server: srvName, hash });
    }
    if (changed) this.persistSoon();
    return toFetch;
  }

  private async fetchPeerServers(ws: string, peerId: string, peerName: string, targets: Array<{ server: string; hash: string }>): Promise<boolean> {
    if (!this.deps.ask || targets.length === 0) return true;
    let changed = false;
    let allOk = true;
    for (const { server, hash } of targets) {
      if (this.closed) return false;
      try {
        const ans = (await wall.within(
          PEER_LIST_TIMEOUT_MS,
          this.deps.ask(peerId, { method: "mcp.list", workspace: ws, server }),
          `mcp.list(${server}) timed out for ${peerName}`,
        )) as { servers?: Array<{ name?: unknown; hash?: unknown; tools?: unknown; toolsTruncated?: unknown }> } | null;
        this.markPeerReachable(ws, peerId);
        if (!ans || !Array.isArray(ans.servers)) {
          allOk = false;
          continue;
        }
        const matched = ans.servers.find((s) => s?.name === server);
        const parsed = matched ? parseUpstreamTools(matched.tools) : { tools: [], truncated: false };
        const tools = parsed.tools;
        const toolsTruncated = parsed.truncated || matched?.toolsTruncated === true;
        // Never wipe cached tools on an empty per-server list; explicit removals are driven by `reconcilePeerDigest`.
        if (tools.length === 0) continue;
        let wsMap = this.peerCatalog.get(ws);
        if (!wsMap) {
          wsMap = new Map();
          this.peerCatalog.set(ws, wsMap);
        }
        let pEntry = wsMap.get(peerId);
        if (!pEntry) {
          pEntry = { peerName, servers: new Map() };
          wsMap.set(peerId, pEntry);
        } else {
          pEntry.peerName = peerName;
        }
        const effectiveHash = typeof matched?.hash === "string" && matched.hash !== "" ? matched.hash : hash || toolsCatalogHash(tools);
        pEntry.servers.set(server, { hash: effectiveHash, tools, ...(toolsTruncated ? { toolsTruncated: true } : {}) });
        changed = true;
      } catch (err) {
        // Keep any prior cached entry for this server; a transport failure starts the grace clock like any other.
        allOk = false;
        if (this.isPeerUnreachableError(err, true)) this.markPeerUnreachable(ws, peerId);
      }
    }
    if (changed) this.persistSoon();
    return allOk;
  }

  private syncPeer(ws: string, peer: ManagedMcpPeer): Promise<void> {
    const flightKey = `${ws}:${peer.id}`;
    const existing = this.peerSyncInFlight.get(flightKey);
    if (existing) return existing;
    const syncKey = `${ws}\0${peer.id}`;
    this.peerLastAttemptAt.set(syncKey, this.fibers.now());
    const task = (async () => {
      if (this.closed || !this.deps.ask) return;
      try {
        const ans = (await wall.within(
          PEER_LIST_TIMEOUT_MS,
          this.deps.ask(peer.id, { method: "mcp.digest", workspace: ws }),
          `mcp.digest timed out for ${peer.name}`,
        )) as { servers?: unknown } | null;
        this.markPeerReachable(ws, peer.id);
        if (ans && isRecord(ans.servers)) {
          const digest: Record<string, string> = {};
          for (const [k, v] of Object.entries(ans.servers)) {
            if (k && typeof v === "string") digest[k] = v;
          }
          const toFetch = this.reconcilePeerDigest(ws, peer.id, peer.name, digest);
          const allOk = toFetch.length > 0 ? await this.fetchPeerServers(ws, peer.id, peer.name, toFetch) : true;
          if (allOk) this.peerSynced.add(syncKey);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/unknown mcp peer method/i.test(msg)) {
          if (this.isPeerUnreachableError(err, true)) {
            this.markPeerUnreachable(ws, peer.id);
          }
          return;
        }
        // Legacy peer that predates `mcp.digest`: fall back to full `mcp.list` once.
        try {
          const ans = (await wall.within(
            PEER_LIST_TIMEOUT_MS,
            this.deps.ask(peer.id, { method: "mcp.list", workspace: ws }),
            `mcp.list timed out for ${peer.name}`,
          )) as { servers?: Array<{ name?: unknown; hash?: unknown; tools?: unknown; toolsTruncated?: unknown }> } | null;
          this.markPeerReachable(ws, peer.id);
          if (!ans || !Array.isArray(ans.servers)) return;
          const nextServers = new Map<string, CachedServerCatalog>();
          for (const s of ans.servers) {
            const srvName = typeof s?.name === "string" ? s.name : "";
            if (!srvName) continue;
            const { tools, truncated } = parseUpstreamTools(s.tools);
            if (tools.length === 0) continue;
            const toolsTruncated = truncated || s.toolsTruncated === true;
            const hash = typeof s.hash === "string" && s.hash !== "" ? s.hash : toolsCatalogHash(tools);
            nextServers.set(srvName, { hash, tools, ...(toolsTruncated ? { toolsTruncated: true } : {}) });
          }
          // Legacy peers send no digest and omit servers not ready, so their list says nothing of removals: merged
          // into what was known, never replacing it.
          if (nextServers.size > 0) {
            let wsMap = this.peerCatalog.get(ws);
            if (!wsMap) {
              wsMap = new Map();
              this.peerCatalog.set(ws, wsMap);
            }
            const pEntry = wsMap.get(peer.id);
            if (pEntry) {
              pEntry.peerName = peer.name;
              for (const [n, c] of nextServers) pEntry.servers.set(n, c);
            } else {
              wsMap.set(peer.id, { peerName: peer.name, servers: nextServers });
            }
            this.persistSoon();
          }
          this.peerSynced.add(syncKey);
        } catch (err2) {
          // Transient legacy fallback failure: keep existing cached snapshot intact and start grace clock if transport failed.
          if (this.isPeerUnreachableError(err2, true)) {
            this.markPeerUnreachable(ws, peer.id);
          }
        }
      }
    })().finally(() => {
      this.peerSyncInFlight.delete(flightKey);
    });
    this.peerSyncInFlight.set(flightKey, task);
    return task;
  }

  // ── Server lifecycle ───────────────────────────────────────────────────────

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.syncQueue.then(fn, fn);
    this.syncQueue = next.catch(() => {});
    return next;
  }

  private effectiveEntries(raw: unknown): Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }> {
    const out = new Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }>();
    const staticCfg = managedMcpConfig(raw);
    for (const [name, cfg] of Object.entries(staticCfg)) {
      out.set(name, { cfg, workspace: null });
    }
    const sortedDynamic = [...this.dynamicServers.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [sourceKey, spec] of sortedDynamic) {
      // Explicit config.json entry always wins over dynamic connect-provided MCP of the same name.
      if (spec.name in staticCfg) continue;
      let resolvedName = spec.name;
      if (out.has(resolvedName)) {
        const tag = createHash("sha256").update(sourceKey).digest("hex").slice(0, 6);
        const base = spec.name.slice(0, 57);
        resolvedName = `${base}_${tag}`;
      }
      out.set(resolvedName, { cfg: spec.cfg, workspace: spec.workspace });
    }
    return out;
  }

  private makeEntry(name: string, cfg: ManagedMcpServerConfig, workspace: string | null): ServerEntry {
    const cached =
      cfg.enabled !== false
        ? workspace === null
          ? this.localSnapshots.get(name)
          : this.dynamicSnapshots.get(workspace)?.get(name)
        : undefined;
    return {
      name,
      configKey: canonicalJson(cfg),
      cfg,
      workspace,
      status: cfg.enabled === false ? "disabled" : "stopped",
      client: null,
      tools: cached ? [...cached.tools] : [],
      toolsTruncated: cached?.toolsTruncated === true,
      error: null,
      failures: 0,
      connectedAt: null,
      cancelRetry: null,
      generation: 0,
    };
  }

  private async reconcile(cfg: Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }>): Promise<Promise<void>[]> {
    const teardowns: Promise<void>[] = [];
    const connects: Promise<void>[] = [];
    let snapshotChanged = false;

    // Stop & remove deleted servers (explicit removal).
    for (const [name, entry] of [...this.servers.entries()]) {
      if (!cfg.has(name)) {
        this.servers.delete(name);
        if (this.localSnapshots.delete(name)) snapshotChanged = true;
        teardowns.push(this.teardownEntry(entry, true));
      }
    }
    // Also prune stale disk entries for servers no longer in config.json.
    for (const name of [...this.localSnapshots.keys()]) {
      const target = cfg.get(name);
      if (!target || target.cfg.enabled === false) {
        this.localSnapshots.delete(name);
        snapshotChanged = true;
      }
    }

    // Add or update configured servers.
    for (const [name, target] of cfg.entries()) {
      const serverCfg = target.cfg;
      const key = canonicalJson(serverCfg);
      const existing = this.servers.get(name);
      if (!existing) {
        const entry = this.makeEntry(name, serverCfg, target.workspace);
        this.servers.set(name, entry);
        if (this.running && serverCfg.enabled !== false) {
          connects.push(this.connectEntry(entry));
        }
        continue;
      }
      existing.workspace = target.workspace;
      if (existing.configKey !== key) {
        existing.cfg = serverCfg;
        existing.configKey = key;
        existing.failures = 0;
        existing.error = null;
        if (serverCfg.enabled === false) {
          if (this.localSnapshots.delete(name)) snapshotChanged = true;
          teardowns.push(
            this.teardownEntry(existing, true).then(() => {
              existing.status = "disabled";
            }),
          );
        } else if (this.running) {
          connects.push(this.restartEntry(existing));
        } else {
          teardowns.push(
            this.teardownEntry(existing, false).then(() => {
              existing.status = "stopped";
            }),
          );
        }
      } else if (this.running && serverCfg.enabled !== false && existing.status === "stopped") {
        connects.push(this.connectEntry(existing));
      }
    }

    if (snapshotChanged) this.persistSoon();
    // Expose seeded cached tools immediately before slow handshakes finish.
    this.rebuildExposed();
    await Promise.all(teardowns);
    return connects;
  }

  private async teardownEntry(entry: ServerEntry, clearTools: boolean): Promise<void> {
    entry.generation++;
    entry.cancelRetry?.();
    entry.cancelRetry = null;
    if (clearTools) {
      entry.tools = [];
      entry.toolsTruncated = false;
    }
    entry.connectedAt = null;
    if (entry.client) {
      const c = entry.client;
      entry.client = null;
      await c.close().catch(() => {});
    }
  }

  private saveServerSnapshot(entry: ServerEntry, tools: UpstreamTool[], toolsTruncated: boolean): void {
    if (entry.workspace === null) {
      this.localSnapshots.set(entry.name, { tools, toolsTruncated });
    } else {
      let wsMap = this.dynamicSnapshots.get(entry.workspace);
      if (!wsMap) {
        wsMap = new Map();
        this.dynamicSnapshots.set(entry.workspace, wsMap);
      }
      const source = this.sourceOf(entry.workspace, entry.name);
      wsMap.set(entry.name, { shared: entry.cfg.shared === true, tools, ...(toolsTruncated ? { toolsTruncated: true } : {}), ...(source ? { source } : {}) });
    }
    this.persistSoon();
  }

  /// The connect whose dynamic server `effectiveEntries` names `name` in `ws` (its own name, or its name with its
  /// source's tag where another took the name).
  private sourceOf(ws: string, name: string): string | undefined {
    // (in `effectiveEntries`' order, so the bare name is the first of its connects')
    for (const [sourceKey, spec] of [...this.dynamicServers.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (spec.workspace !== ws) continue;
      if (spec.name === name || name === `${spec.name.slice(0, 57)}_${createHash("sha256").update(sourceKey).digest("hex").slice(0, 6)}`) return sourceKey;
    }
    return undefined;
  }

  /// Drops every kept snapshot the connect `sourceKey` registered; true when one was dropped.
  private pruneSnapshotsOf(sourceKey: string): boolean {
    let pruned = false;
    for (const [ws, wsMap] of [...this.dynamicSnapshots]) {
      for (const [name, snap] of [...wsMap]) if (snap.source === sourceKey) { wsMap.delete(name); pruned = true; }
      if (wsMap.size === 0) this.dynamicSnapshots.delete(ws);
    }
    return pruned;
  }

  private async restartEntry(entry: ServerEntry): Promise<void> {
    await this.teardownEntry(entry, false);
    if (this.running && !this.closed && entry.cfg.enabled !== false && this.servers.get(entry.name) === entry) {
      await this.connectEntry(entry);
    }
  }

  private async connectEntry(entry: ServerEntry): Promise<void> {
    if (!this.running || this.closed || entry.cfg.enabled === false || this.servers.get(entry.name) !== entry) return;
    const gen = ++entry.generation;
    entry.cancelRetry?.();
    entry.cancelRetry = null;
    entry.status = "connecting";
    this.deps.onStatusChanged?.();

    const events: McpClientEvents = {
      onToolsChanged: () => {
        if (entry.generation !== gen || this.closed || !this.running) return;
        // Upstream live tools/list_changed: refresh tool table only; do NOT restart active sessions.
        this.fibers.spawn(async () => {
          const client = entry.client;
          if (!client || entry.generation !== gen) return;
          try {
            const rawTools = await client.listTools();
            if (entry.generation !== gen) return;
            const toolsTruncated = client.toolsTruncated === true || rawTools.length > MAX_CATALOG_TOOLS_PER_SERVER;
            const tools = rawTools.length > MAX_CATALOG_TOOLS_PER_SERVER ? rawTools.slice(0, MAX_CATALOG_TOOLS_PER_SERVER) : rawTools;
            entry.tools = tools;
            entry.toolsTruncated = toolsTruncated;
            this.saveServerSnapshot(entry, tools, toolsTruncated);
            this.rebuildExposed();
            this.broadcastChanged();
            this.deps.onStatusChanged?.();
          } catch (err) {
            log.warn("mcp", "failed to refresh tools after list_changed", { server: entry.name, error: String(err) });
          }
        });
      },
      onExit: (err) => {
        if (entry.generation !== gen || this.closed || !this.running) return;
        this.onUnexpectedFailure(entry, gen, err);
      },
    };

    const client = this.deps.makeClient
      ? this.deps.makeClient(entry.name, entry.cfg, events)
      : createMcpClient(entry.name, entry.cfg, events, this.deps.fetchImpl);
    entry.client = client;

    try {
      const rawTools = await client.connect();
      if (entry.generation !== gen || this.closed || !this.running) {
        await client.close().catch(() => {});
        return;
      }
      const toolsTruncated = client.toolsTruncated === true || rawTools.length > MAX_CATALOG_TOOLS_PER_SERVER;
      const tools = rawTools.length > MAX_CATALOG_TOOLS_PER_SERVER ? rawTools.slice(0, MAX_CATALOG_TOOLS_PER_SERVER) : rawTools;
      entry.tools = tools;
      entry.toolsTruncated = toolsTruncated;
      entry.status = "ready";
      entry.error = null;
      entry.connectedAt = this.fibers.now();
      this.saveServerSnapshot(entry, tools, toolsTruncated);
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
      log.info("mcp", "managed MCP server connected", { server: entry.name, tools: tools.length, toolsTruncated });
    } catch (err) {
      if (entry.generation !== gen || this.closed || !this.running) {
        await client.close().catch(() => {});
        return;
      }
      await client.close().catch(() => {});
      if (entry.client === client) entry.client = null;
      this.onUnexpectedFailure(entry, gen, err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onUnexpectedFailure(entry: ServerEntry, gen: number, error: Error): void {
    if (entry.generation !== gen || this.closed || !this.running) return;
    const now = this.fibers.now();
    const uptime = entry.connectedAt !== null ? now - entry.connectedAt : 0;
    if (entry.connectedAt !== null && uptime >= STABLE_RUN_MS) {
      entry.failures = 0;
    }
    entry.connectedAt = null;
    entry.client = null;
    // Keep last-known `entry.tools` intact across transient disconnects/reconnects so `tools/list` never blanks;
    // reachability is enforced at `callTool` time.
    entry.error = error.message.slice(0, 500);
    entry.failures++;

    const shortLived = uptime < SHORT_CRASH_MS;
    if (entry.failures >= MAX_CONSECUTIVE_FAILURES && shortLived) {
      entry.status = "failed";
      this.rebuildExposed();
      this.deps.onStatusChanged?.();
      log.warn("mcp", "managed MCP server tripped circuit breaker", {
        server: entry.name,
        failures: entry.failures,
        error: entry.error,
      });
      return;
    }

    const delay = BACKOFF_MS[Math.min(entry.failures - 1, BACKOFF_MS.length - 1)]!;
    entry.status = "reconnecting";
    this.rebuildExposed();
    this.deps.onStatusChanged?.();
    log.warn("mcp", "managed MCP server disconnected; scheduling reconnect", {
      server: entry.name,
      failures: entry.failures,
      delayMs: delay,
      error: entry.error,
    });
    entry.cancelRetry?.();
    entry.cancelRetry = this.fibers.after(delay, () => { // timer: a retry after a failure, with a backoff (managed MCP reconnect)
      if (entry.generation !== gen || this.closed || !this.running) return;
      entry.cancelRetry = null;
      return this.connectEntry(entry);
    });
  }

  private rebuildExposed(): void {
    const list: ExposedEntry[] = [];
    const push = (serverName: string, workspace: string | null, tools: readonly UpstreamTool[], pending: boolean) => {
      const toolNames = tools.map((t) => t.name);
      const mapped = exportedToolNames(serverName, toolNames);
      const localMapped = localToolNames(serverName, toolNames);
      for (const upstream of tools) {
        const origName = upstream.name;
        const tool: Tool = {
          name: mapped.get(origName)!,
          mcpServer: serverName,
          mcpTool: localMapped.get(origName)!,
          description: upstream.description ? `[${serverName}] ${upstream.description}` : `[${serverName}] ${origName}`,
          inputSchema: upstream.inputSchema,
          outward: true,
          run: async () => {
            throw new Error("managed MCP tools run via content()");
          },
          content: pending
            ? async (): Promise<ToolReply> => ({
                content: [{ type: "text", text: `MCP server ${serverName} is not connected yet: the connect that serves it has not come back since this station started. Try again shortly.` }],
                isError: true,
              })
            : (_session, args, signal): Promise<ToolReply> => this.callTool(serverName, origName, args, signal),
        };
        list.push({ server: serverName, originalName: origName, workspace, tool });
      }
    };
    for (const serverName of [...this.servers.keys()].sort()) {
      const entry = this.servers.get(serverName)!;
      if (entry.cfg.enabled === false || entry.tools.length === 0) continue;
      push(serverName, entry.workspace, entry.tools, false);
    }
    for (const ws of [...this.dynamicSnapshots.keys()].sort()) {
      for (const name of this.pendingSnapshotsIn(ws)) push(name, ws, this.dynamicSnapshots.get(ws)!.get(name)!.tools, true);
    }
    this.exposedList = list;
  }

  /// The persisted connect servers of `ws` (kept with their `source`) whose connect has not registered since this
  /// station started: no server here runs by that name in `ws` (Pion `pending_snapshots`). The shared ones are declared
  /// to peers (`sharedDeclared`), tools known or none; those with tools are listed and mounted here too.
  private pendingSnapshotsIn(ws: string): string[] {
    const out: string[] = [];
    for (const [name, snap] of this.dynamicSnapshots.get(ws) ?? []) {
      const live = this.servers.get(name);
      // (a snapshot no connect is known to have made, kept from before sources were kept, seeds tools alone: no clear
      // could ever reach it)
      if (snap.source && (!live || (live.workspace !== null && live.workspace !== ws))) out.push(name);
    }
    return out.sort();
  }

  /// Drops the kept snapshots of connects `config.json` no longer has (one deleted while this station was down says no
  /// clear): a snapshot whose `source` is a Comma connect not configured and not registered here (Pion
  /// `prune_unconfigured_snapshots`). True when one was dropped.
  private pruneUnconfiguredSnapshots(raw: unknown): boolean {
    const connects = isRecord(raw) && Array.isArray(raw.connects) ? raw.connects : [];
    const configured = new Set<string>();
    for (const c of connects) if (isRecord(c) && c.kind === "comma" && typeof c.id === "string" && c.id !== "") configured.add(`comma:${c.id}`);
    let pruned = false;
    for (const [ws, wsMap] of [...this.dynamicSnapshots]) {
      for (const [name, snap] of [...wsMap]) {
        if (snap.source?.startsWith("comma:") && !configured.has(snap.source) && !this.dynamicServers.has(snap.source)) {
          wsMap.delete(name);
          pruned = true;
        }
      }
      if (wsMap.size === 0) this.dynamicSnapshots.delete(ws);
    }
    return pruned;
  }

  private async callTool(serverName: string, originalToolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolReply> {
    const entry = this.servers.get(serverName);
    if (!entry || entry.status !== "ready" || !entry.client) {
      return {
        content: [{ type: "text", text: `MCP server ${serverName} is not available right now (${entry?.status ?? "removed"}).` }],
        isError: true,
      };
    }
    return await entry.client.callTool(originalToolName, args, signal);
  }
}
