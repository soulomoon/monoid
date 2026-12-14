import { RelayEnrollment } from "../mesh/enrollment.ts";
import { workspaceScope } from "../mesh/enrollment-door.ts";
import { stationAddr } from "../mesh/relays.ts";
import { NoLink } from "../mesh/bus.ts";
// The agents' side of the station (server.rs `App::start`): the hub with its drivers, background jobs, tasks for other
// stations, the agents' tools and their door (/mcp). Made here and given to the rest; nothing else starts an agent.
//
// What the previous station process ran goes on (已定 1): a station that stops hands its sessions
// over (run/handover.json) and the next takes them up, runtimes and all, from their runners. Under the launcher the
// next process is up before the previous one hands over: it takes up only once that one is gone (run/hub.json says
// which process holds the sessions), and opens the agents' door only then, so no call reaches a hub without its session.
import { COLAB_REAP_MS, allColabAccounts, colabAccountsFor, effectiveSandboxes, reapColab } from "../agents/sandbox.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Schedule, Stream, SubscriptionRef } from "effect";
import { Fibers, eachHeard, wall } from "../ops/fibers.ts";
import { CLAUDE_TOOL_LOADED, CLAUDE_TURN_ENDED, ClaudeDriver } from "../agents/claude.ts";
import { readSiteInstructions } from "../agents/instructions.ts";
import { CodexDriver } from "../agents/codex.ts";
import { DshDriver } from "../agents/dsh.ts";
import { GrokDriver } from "../agents/grok.ts";
import { CursorDriver } from "../agents/cursor.ts";
import { HermesDriver } from "../agents/hermes.ts";
import { MarDriver } from "../agents/mar.ts";
import { PiDriver } from "../agents/pi.ts";
import { AGY_TOOL_BUDGET, AgyDriver, agyRenew } from "../agents/agy.ts";
import { type RuntimeKind, runtimeKind } from "../agents/runtime.ts";
import { DevinDriver } from "../agents/devin.ts";
import { copilotDoor } from "../share/copilot-door.ts";
import { CopilotDriver } from "../agents/copilot.ts";
import { CodebuddyDriver } from "../agents/codebuddy.ts";
import { KiroDriver } from "../agents/kiro.ts";
import { GenericAcpDriver } from "../agents/generic-acp.ts";
import { FxDriver } from "../agents/fx.ts";
import { Jobs, liveMachine, notifyEndpoint, screenEndpoint } from "../jobs/jobs.ts";
import { candidates as modelsRun } from "./model-choice.ts";
import { liveMemory } from "../jobs/memory.ts";
import { WorkspaceWatch, workspaceWorking, type WorkspaceReading } from "../jobs/workspace-size.ts";
import { MIRROR_LOW_RECENT_MS, Remote, followRoster } from "../jobs/remote.ts";
import { ConfigFile } from "../ops/config.ts";
import { DISK_EVERY_MS, DISK_LOW_BYTES, type DiskTier, diskEvery, diskFree, diskLow, diskSoft, diskTier } from "../ops/disk.ts";
import { Upkeep, diskOf } from "../ops/storage.ts";
import { resolveJobsTtlMs } from "../store/job-ttl-prune.ts";
import { ModelServers, modelRunnersDir } from "../agents/model-servers.ts";
import { sweepRunners } from "../agents/runner.ts";
import type { Control } from "../ops/launcher.ts";
import { log } from "../ops/log.ts";
import { mcpPortFile, ownData, portsToTry, rememberedMcpPort, tellInRun } from "../ops/files.ts";
import { AdminHost, ControlPlane, Events, Grants, HelperFolders, Key, Own, Parts, Paths, Peers, Previous, Readers, RigSide, ScreenRegistry, StationConfig, StationPacked, Store, Up, AgentsSide, MeshSide, type HubNow } from "../services.ts";
import { claudeCredentialsFile, codexAuthFile } from "../agents/machine-logins.ts";
import { permissionsView } from "../api/routes/permissions.ts";
import { Net, measure } from "../jobs/load.ts";
import { BilledCooldown, Notifier, ProfileLoginCooldown } from "../cloud/notify.ts";
import { type Cloud as CloudState } from "../cloud/state.ts";
import { RescuePeerCache, readOwnRescueBinding } from "../rescue/trust.ts";
import { resolveRescueTarget } from "../rescue/client.ts";
import { screenTools } from "../tools/screen.ts";
import { permissionTools } from "../tools/permissions.ts";
import { HelperFiles } from "../helper/files.ts";
import { Places } from "../ops/places.ts";
import { platform } from "../platform/index.ts";
import { Computer, computerTools } from "../tools/computer.ts";
import { archiveTools } from "../tools/archive.ts";
import { chatTools } from "../tools/chat.ts";
import { projectTools } from "../tools/projects.ts";
import { type AgentsDoor, type PeerRoute, mcpSocket, openAgentsDoor } from "../tools/http.ts";
import { jobTools } from "../tools/jobs.ts";
import { forwardTools } from "../tools/forward.ts";
import { Forwards } from "../mesh/peer-forward.ts";
import { nameOf, peerNamed } from "../mesh/peer-http.ts";
import { stationMarksOf } from "../mesh/station-marks.ts";
import { type Listing, McpEndpoint, UNBOUND_REFUSAL } from "../tools/mcp.ts";
import { ManagedMcp } from "../tools/managed-mcp.ts";
import { ManagedMcpAsks, mcpServerTools } from "../tools/managed-mcp-tool.ts";
import { Refused } from "../mesh/bus.ts";
import { STILLFAIL_SURFACE } from "../store/rows.ts";
import { type CardHub, postCard } from "./card-place.ts";
import { remoteTools } from "../tools/remote.ts";
import { workspaceSizeTools } from "../tools/workspace-size.ts";
import { relayTools } from "../tools/relays.ts";
import { versionTools } from "../tools/version.ts";
import { waysOf } from "../mesh/ways.ts";
import { type Accounts, checkConfig, type LoginLost, makeAccounts } from "../accounts/index.ts";
import { Sharing } from "../share/index.ts";
import { MemorySync, sharesSkill } from "../share/memory.ts";
import { ChatShares } from "../xshare/index.ts";
import { composeOutside } from "../share/pool.ts";
import { POOL_LOGIN_VIEWER } from "../share/pool-login.ts";
import { ChatShareIndexBuilder } from "../xshare/index-builder.ts";
import { overview, type OverviewRound } from "../api/overview.ts";
import { builtAt } from "../ops/version.ts";
import type { ConnectKind } from "../connects/connections.ts";
import { agentsRoutes } from "../api/admin.ts";
import type { ChatEvent, ChatSurface } from "./chat.ts";
import type { NameBook } from "../connects/names.ts";
import { rootViewThrough } from "../drive/drive.ts";
import type { Viewer } from "../mesh/credential.ts";
import { stationLang, tr, type Lang } from "../ops/i18n.ts";
import { type Updates, makeUpdates } from "../updates/updates.ts";
import { allowedIn, type Connect, type HubConfig, hubConfig, runtimeTitle } from "./config.ts";
import type { TailState } from "../read/transcript.ts";
import { followLatestThreadRequests } from "../read/latest-thread-requests.ts";
import { rowsMadeWith } from "../read/views.ts";
import { ColdRooms } from "./cold.ts";
import { Hub } from "./hub.ts";
import { LiveLocator } from "./live-locator.ts";
import { peekPackedProgram } from "./packed-mb.ts";
import { buildWorkspaceActivity } from "./workspace-activity-builder.ts";
import { buildConversationBackfill } from "./conversation-backfill.ts";
import { buildSessionCounts } from "./session-count-builder.ts";
import { PostBlockBuilder } from "./post-block-builder.ts";
import { closeFootprintProgram, peekFootprintProgram, roomOfSoon } from "./footprint.ts";
import { InternalChat } from "./internal.ts";
import { ARCHIVE_UPKEEP_STARTUP_GRACE_MS, expireArchived, nextArchiveUpkeepAt, relieveLowDiskFull, runArchiveUpkeepIfDue, startAutoArchiveTimer } from "./lifecycle.ts";
import { fromPeer, sharedTitle, sender } from "./messages.ts";
import { CREATE, CREATE_PRESET, CREATE_SPEED, CREATE_PRESET_SPEED, CREATE_PRESET_TUI, NOTICE, createForPeer, noticeForPeer } from "./opened.ts";
import { ARCHIVE, archiveForPeer } from "./chat-archive.ts";
import { CONFIGURE, configureForPeer } from "./chat-configure.ts";
import { PROJECTS_NAMES, THREAD_CLASSIFY, classifyForPeer, projectNamesForPeer } from "./projects.ts";
import { chatsTouched, forPeer, LIST, listForPeer, READ, validateWirePeerRequest } from "./others.ts";
import { FILE, fileForPeer, PUT, putForPeer } from "./peer-files.ts";
import { reviewUndecided, startReview } from "./review.ts";
import { readAgentEnvFrom } from "../ops/agent-env.ts";
import { CardOutcomeWorker } from "../store/card-outbox-worker.ts";
import { type PageBase, pageOrigin, sessionPage } from "./page.ts";

/// server.rs `encode` (encodeURIComponent).
const encode = encodeURIComponent;

/// What a runtime needs of its sessions' list of tools (tools/mcp.ts `Listing`), each by what was measured of it
/// (agents/agy.ts, agents/claude.ts); one not named here is declared every tool as it is.
const LISTINGS: Partial<Record<RuntimeKind, Listing>> = {
  agy: { budget: AGY_TOOL_BUDGET },
  claude: { loaded: CLAUDE_TOOL_LOADED, ended: CLAUDE_TURN_ENDED },
};

/// A session's listing. A TUI session keeps its closing request: its turn ends on a hook, and only print mode was
/// measured ending on a tool result.
export function listingFor(runtime: RuntimeKind, tui: boolean): Listing | undefined {
  const listing = LISTINGS[runtime];
  if (!tui || listing?.ended === undefined) return listing;
  const { ended: _ended, ...rest } = listing;
  return rest;
}

/// How often the old sandbox-name lookup is looked for, to take it down (hub.ts `sweepSandboxes`).
const SWEEP_MS = 3 * 60_000;
/// Handover shutdown budgets fitted inside the launcher's 30 s `times.exit` window (`station/native/launcher/src/lifecycle.rs`):
/// `hub.handOver(HANDOVER_SETTLE_MS, closeDoor)` aborts in-flight `node.open` calls and
/// drains actors before closing the MCP door, with three explicitly bounded steps: `hub.handOver` settling
/// (`HANDOVER_SETTLE_MS`, 10 s shared across pre- and post-freeze settles), `door.close(DOOR_CLOSE_MS)` (8 s), and
/// `managedMcp.close()` (<= 3 s stdio / 2 s HTTP DELETE in parallel), totaling 21 s worst case. On handover failure,
/// `hub.abandonHandover()` detaches all drivers without killing live runners (bounded 2 s detach wait). Other teardown
/// steps (`memorySync.stop()`, `forwards`, `flushWorkload`, `jobs`, `updates`, `accounts`) log
/// `handover shutdown step was slow` at >= `SLOW_SHUTDOWN_STEP_MS` so any future `retiring_killed` names its culprit.
const DOOR_CLOSE_MS = 8_000;
const HANDOVER_SETTLE_MS = 10_000;
const SLOW_SHUTDOWN_STEP_MS = 2_000;

export type AgentsParts = {
  /// The agents' predecessor-exit wait, also used before binding the mesh socket.
  previousGone: Promise<void>;
  /// The hub has taken up the predecessor's sessions and kept message receipts.
  takenUp: Promise<void>;
  cardOutcomes: CardOutcomeWorker;
  hub: Hub;
  jobs: Jobs;
  remote: Remote;
  mcp: McpEndpoint;
  managedMcp?: ManagedMcp;
  config: ConfigFile;
  updates: Updates;
  accounts: Accounts;
  /// What this station shares with the workspace's other stations, and uses of theirs.
  sharing: Sharing;
  /// The agents' memory, the same on every station of a workspace (share/memory.ts): what a person edits of it.
  memory: MemorySync;
  /// Chats shared with other workspaces, and theirs shared with this one.
  xshare: ChatShares;
  /// Where the agents' door sends /peer requests: the mesh's way to other stations' web services, once it is up
  /// (mesh/peer-http.ts).
  peers: { route: PeerRoute | null };
  /// Ports of other stations forwarded here (mesh/peer-forward.ts).
  forwards: Forwards;
  /// The connects' chats the hub takes and posts to (Slack's, slack/module.ts; Feishu's, feishu/module.ts): each part
  /// says those of its connects, and a connect's chat is whichever part has it.
  surfaces(chats: (connect: string) => ChatSurface | undefined): void;
  /// Connects the hub has besides config.json's: those of other stations whose chats run here (connects/remote.ts).
  connects(more: () => Connect[]): void;
  /// Takes what a connect's platform says: the hub's, or the route a part set (`route`, connects/remote.ts: to the
  /// station a chat of its thread runs on).
  receive(connect: string, event: ChatEvent): Promise<void>;
  route(f: (connect: string, event: ChatEvent) => Promise<void>): void;
  /// Each platform's names book (connects/names.ts), by its kind, as its part made it.
  nameBook(kind: string, book: NameBook): void;
  nameBooks: Map<string, NameBook>;
  /// The station of workspace `ws` a connect of `kind` with this part (its tokens) runs on already, by its name (null:
  /// none): a connect runs on one station (connects/workspace.ts says how it is asked).
  heldBy(ws: string | null, kind: string, own: unknown, hubOnly?: boolean): Promise<string | null>;
  connectHeld(f: (ws: string | null, kind: string, own: unknown, hubOnly?: boolean) => Promise<string | null>): void;
  /// How a kind of connect (config.json's `kind`) shows, is edited and is connected again, as its part says
  /// (connects/part.ts); and those said.
  connectKind(kind: string, view: ConnectKind): void;
  connectKinds: Map<string, ConnectKind>;
  /// This station's connects of a workspace, and each moved to another station of it, as the workspace's connects say
  /// (connects/workspace.ts), for a station retired from it (replica/retire.ts).
  retireConnects: { of(ws: string): string[]; named(ws: string): { id: string; name: string; kind: string }[]; move(ws: string, to: string): Promise<void>; takeHeld(ws: string): Promise<void> } | null;
  /// Settles once the station, starting, connected its own connects (`along` `taken`), or will not (not in its
  /// workspace, or its start failed): another station's call of one of them waits for it (connects/workspace.ts).
  connectsReady: Promise<void>;
  /// The workspace's connects (connects/workspace.ts), once made: what a chat handed over is re-pointed by (move/).
  workspaceConnects: import("../connects/workspace.ts").WorkspaceConnects | null;
  /// Settles once the workspace's connect directory was exchanged as the station starts (connects/workspace.ts `fence`,
  /// bounded): the station's own connects connect only after it, so one another station took meanwhile never does.
  connectsFence: Promise<void> | null;
  /// The Feishu connects as a move needs them, once made: where their chats' words go (feishu/threads.ts), handed on with
  /// one as it moves, and each stopped (what it was taking kept) before that and connected again if it stays.
  feishuMoves: { threads: import("../feishu/threads.ts").FeishuThreads; pause(id: string): Promise<void>; resume(id: string): Promise<void> } | null;
  /// What a part does as the station takes its sessions up and as its workspaces change (`Along`).
  along(a: Along): void;
  /// Whether the sessions are taken up (the process before is gone), and whether the station is in its workspace.
  taken(): boolean;
  bound(): boolean;
  /// A session's page in the app (`<origin>/o/…`), in still.fail cloud only.
  pageOf(key: string): string | undefined;
  /// Where the session pages are (sessions/page.ts), in still.fail cloud only: for a read off this thread to link them.
  /// Those of workspace `ws` (the home one when none is named) are on the origin its lock says (page.ts `pageOrigin`).
  pages(ws?: string | null): PageBase | null;
  /// Where the station is in its control plane while in a workspace.
  place(): { origin: string; workspace: string; station: string; name: string } | null;
  /// Where the station stands with its control plane: the workspaces it is in.
  cloud: CloudState;
  /// Its relay as the mesh sees it, for what other stations are told of its load (jobs/load.ts).
  net: Net;
  /// GET /overview as `viewer` sees it.
  overview(viewer: Viewer, lang: Lang, round?: OverviewRound): Promise<unknown>;
  /// The folders macOS protects, through still.fail Helper (helper/files.ts), shared by the drive and the directories
  /// people and agents name (ops/places.ts); null where there is no helper for them.
  helperFiles?: HelperFiles | null;
  /// Subscribes to periodic local disk-tier samples from `relieving()`.
  onDiskTier(fn: (tier: DiskTier) => void): () => void;
};

/// What a part of the agents' side does along with them (slack/module.ts), awaited in the order the agents need: as the
/// sessions are taken up in a workspace (`taken`, before they recover), as the station comes into its workspace
/// (`joined`, before they recover), as it leaves it (`left`, once they are suspended, before the jobs stop), and as one
/// of the workspaces it joined is left or back (`changed`).
export type Along = { taken?(): Promise<void>; joined?(): Promise<void>; left?(): Promise<void>; changed?(): Promise<void> };

export class Agents extends Context.Service<Agents, AgentsParts>()("stillfail/Agents") {}

export const AgentsLive = (control: Control) =>
  Layer.effect(
    Agents,
    Effect.gen(function* () {
      const { data, app } = yield* Paths;
      const store = yield* Store;
      const plane = yield* ControlPlane;
      const cloud = plane.state;
      const readers = yield* Readers;
      const events = yield* Events;
      const key = yield* Key;
      const screens = yield* ScreenRegistry;
      const grants = yield* Grants;
      const host = yield* AdminHost;
      const own = yield* Own;
      const up = yield* Up;
      const parts = yield* Parts;
      const prior = yield* Previous;
      const previous = prior.gone;
      const cardOutcomes = yield* Effect.acquireRelease(
        Effect.sync(() => new CardOutcomeWorker(store, prior.exited,
          (thread, target, before, signal) => readers.cardEditPage(thread, target, before, signal),
          (thread, target, before, signal) => readers.cardMessagePage(thread, target, before, signal))),
        (worker) => Effect.promise(() => worker.close()),
      );
      const run = join(data, "run");
      const config = yield* StationConfig;
      const packed = yield* StationPacked;
      // An edit is taken only if it checks out as config.rs `parse_config` would have it.
      config.check = checkConfig;
      // What it starts for its agents runs with the variables set in it (ops/agent-env.ts).
      readAgentEnvFrom(() => config.raw());
      const place = () => {
        const s = cloud.state;
        return s && s.workspace && !cloud.removed() && cloud.fullMemberships().length > 0 ? s : null;
      };
      const bound = () => cloud.fullMemberships().length > 0;
      // Session pages are still.fail cloud's (`<origin>/o/…`); other control planes have none to link to.
      // In the workspace its chat is in: on the origin its lock in force says (the same on each of its stations,
      // whichever channel or host each is enrolled on), else the station's own, never a test channel's (page.ts).
      const pages = (ws?: string | null): PageBase | null => {
        const s = place();
        if (!s || !plane.spec().pages) return null;
        const at = ws === undefined || ws === null || ws === s.workspace ? null : ws;
        return { origin: pageOrigin(s.origin, cloud.locked(at)?.state?.origins), workspace: s.workspace, station: s.station };
      };
      const pageOf = (key: string) => {
        const ws = store.sessionWs(key) ?? place()?.workspace;
        if (ws === undefined || (ws !== place()?.workspace && cloud.membership(ws) === null)) return undefined;
        const s = pages(ws);
        return s ? sessionPage(s, ws, key) : undefined;
      };

      // config.json as the hub reads it: the accounts' (each profile running the models its last check found besides
      // those config.json names, made again only as either changes), once they are made.
      let read = (): HubConfig => hubConfig(config.raw(), data);
      // config.json's connects and those of other stations whose chats run here (connects/remote.ts), said by the parts.
      const moreConnects: (() => Connect[])[] = [];
      const settings = () => {
        const made = read();
        const more = moreConnects.flatMap((m) => m());
        if (more.length === 0) return made;
        const remoteIds = new Set(more.map((c) => c.id));
        const rawConnects = config.raw().connects;
        const moving = new Set(Array.isArray(rawConnects) ? rawConnects.filter((c) => c?.hubTransfer != null).map((c) => c.id) : []);
        const retained = made.connects.filter((c) => !moving.has(c.id) || !remoteIds.has(c.id));
        return { ...made, connects: [...retained, ...more] };
      };
      // The folders macOS protects (Documents, Desktop, Downloads, disks) through still.fail Helper: the drive's and
      // the directories people and agents name (ops/places.ts), never touched on the station's thread.
      const helperFiles = yield* HelperFolders;
      const places = new Places({ helper: helperFiles, own: data });
      // What other stations of the workspace share with this one, and what it shares (made below, once the accounts are).
      let sharing: Sharing | null = null;
      const borrowed = (p: unknown) => sharing?.borrowedSubscription(p) === true;
      const copilot = new CopilotDriver({ data, lend: (p, rejected) => sharing!.lendCopilot(p, rejected) });
      const codebuddy = new CodebuddyDriver({ data });
      const hermes = new HermesDriver({ data });
      // (whether another station can be asked now: the mesh's, once it is made below)
      let meshAttached = () => true;
      const agy = new AgyDriver({ data, upstreamProxy: true, lent: { borrowed: (p) => borrowed(p), write: (p) => sharing!.lendAgy(p), reachable: () => meshAttached() } });
      const kiro = new KiroDriver({ data, restoreSignIn: (home) => accounts.logins.restoreKiro(home) });
      const fx = new FxDriver({ data });
      const acp = new GenericAcpDriver(data);
      // What the station before this one left, taken up (`start`): until then the codex app-servers its runners keep are
      // the sessions' that ran on them (agents/codex.ts `takenUp`).
      const takenUp = Promise.withResolvers<void>();
      const connectsReady = Promise.withResolvers<void>();
      let codexIncomplete = () => {};
      const codex = new CodexDriver({
        data,
        incompleteInstallation: () => codexIncomplete(),
        takenUp: takenUp.promise,
        taking: () => control.taking(),
        currentProfile: (id) => settings().profiles.find((p) => p.id === id),
        fast: (thread) => store.codexSessionFast(thread) ?? undefined,
        speed: (thread) => store.codexSessionSpeed(thread),
        lent: {
          borrowed: (p) => borrowed(p),
          write: (p) => sharing!.lendCodex(p, false),
        },
      });
      // What the parts of the agents' side add (slack/module.ts): the connects' chats, their overview, and what they do
      // as the station takes its sessions up and as its workspaces change, in the order the agents need.
      const surfaceChats: ((connect: string) => ChatSurface | undefined)[] = [];
      // What a connect's platform says goes to the hub, unless a part routes it elsewhere first (connects/remote.ts).
      let receive = (connect: string, event: ChatEvent) => hub.receive(connect, event);
      const nameBooks = new Map<string, NameBook>();
      let connectHeld: AgentsParts["heldBy"] = async () => null;
      const connectKinds = new Map<string, ConnectKind>();
      const along: Along[] = [];
      const cold = new ColdRooms(() => hub, { packed });
      // What the deployment adds to every session's instructions (STILLFAIL_SITE_INSTRUCTIONS), read once, as it starts.
      const siteInstructions = yield* Effect.promise(() => readSiteInstructions());
      if (siteInstructions !== "") log.info("agents", "the deployment's instructions are told to every session", { path: process.env.STILLFAIL_SITE_INSTRUCTIONS, chars: siteInstructions.length });
      const meshSide = yield* MeshSide;
      const hub = new Hub({
        config: settings,
        siteInstructions,
        homeWorkspace: () => cloud.home(),
        isRig: (ws) => {
          const w = ws ?? cloud.home();
          return w !== null && cloud.rigIn(w) !== null;
        },
        onProjectsChanged: (ws) => events.projectsChanged(ws),
        onPresetProjectsChanged: (ws, sub) => events.tell("presetProjects", { workspace: ws }, `presetProjects\0${ws}\0${sub}`, { workspace: ws, subs: [sub] }),
        taking: () => control.taking(),
        handedOver: () => control.handedOver?.() === true,
        store,
        previous,
        // The connects' chats (Slack's: slack/module.ts, which says them below); the station's own chat is the hub's.
        chats: (id) => {
          for (const chats of surfaceChats) {
            const chat = chats(id);
            if (chat !== undefined) return chat;
          }
          return undefined;
        },
        drivers: [
          new ClaudeDriver({
            data,
            machineToken: (env, rejected) => accounts.machineToken(env, rejected),
            subscriptionToken: (p, rejected) => accounts.claudeToken(p, rejected),
            lent: {
              borrowed: (p) => borrowed(p),
              token: (p, rejected) => (borrowed(p) ? sharing!.lendClaude(p, rejected) : accounts.claudeToken(p, rejected)),
            },
            rateLimit: (p, info) => void accounts.claudeRateLimit(p.id, info).catch(() => {}),
          }),
          codex,
          new DshDriver({ data }),
          new GrokDriver({ data }),
          new CursorDriver({ data }),
          new DevinDriver({ data }),
          copilot,
          hermes,
          agy,
          new PiDriver({ data }),
          codebuddy,
          kiro,
          fx,
          acp,
          new MarDriver({
            data,
            subscription: async p => {
              if (p.runtime === "codex" && sharing) return sharing.codexExecution(p);
              throw new Error("Subscription unavailable");
            },
          }),
        ],
        mcpUrl: () => door?.url ?? "",
        mcpServersFor: (session) => mcp.externalServersFor(session),
        toolsHeard: (session) => mcp.heard(session),
        internal: new InternalChat(),
        link: pageOf,
        linkAt: (station, ws, key) => {
          const s = pages(ws);
          return s ? sessionPage({ ...s, station }, ws, key) : undefined;
        },
        workspaces: () => cloud.fullMemberships().map((m) => m.workspace),
        station: () => cloud.state?.station ?? null,
        // (a preset's folder on another station told by that station's name: its own mark's, else the roster's)
        stationName: (id) => stationMarksOf(cloud).record(id)?.name ?? (nameOf(cloud, id) !== id ? nameOf(cloud, id) : null),
        cold,
        places,
        traces: () => meshSide.traces ?? null,
      });
      // The model servers this station starts for the sessions on them (agents/model-servers.ts): who uses one is the
      // hub's to say, from its sessions' processes.
      const modelServers = new ModelServers({
        data,
        clock: hub.clock,
        users: (id) => hub.modelServerUsers(id),
        moved: (id) => hub.modelServerMoved(id),
        changed: () => events.overviewSoon("processStatus"),
      });
      hub.setModelServers(modelServers);
      const workspaceActivity = yield* Effect.acquireRelease(
        Effect.sync(() => buildWorkspaceActivity(store, previous)),
        (builder) => Effect.promise(() => builder.close()),
      );
      hub.waitForWorkspaceActivity = () => workspaceActivity.ready;
      yield* Effect.acquireRelease(
        Effect.sync(() => buildConversationBackfill(store, previous)),
        (builder) => Effect.promise(() => builder.close()),
      );
      const sessionCounts = yield* Effect.acquireRelease(
        Effect.sync(() => buildSessionCounts(store, previous)),
        (builder) => Effect.promise(() => builder.close()),
      );
      hub.waitForSessionCounts = () => sessionCounts.ready;
      const postBlocks = yield* Effect.acquireRelease(
        Effect.sync(() => new PostBlockBuilder(store, previous)),
        (builder) => Effect.promise(() => builder.close()),
      );
      hub.preparePostsAfter = (messages, signal) => postBlocks.ready(messages, signal);
      // No turn until the agents' door is open: a runtime started before has no MCP endpoint, and Codex does not
      // connect to it again for that thread.
      hub.hold("starting");
      // Background jobs and web services: their agents told through the hub; a service's link is its session's page
      // with its port.
      let memoryHolding = () => false;
      const jobs = new Jobs({
        store,
        data,
        program: hub.program(),
        homeWorkspace: () => hub.wsOf(null),
        jobsEnds: (ids) => readers.jobsEnds(ids),
        machine: {
          ...liveMachine,
          pressure: async () => {
            const p = await liveMachine.pressure();
            return (p === "normal" || p === null) && memoryHolding() ? "high" : p;
          },
        },
        notify: (session, text) => {
          try {
            hub.notify(session, text);
          } catch (error) {
            log.warn("jobs", "job notice not given", { session, error: (error as Error).message });
          }
        },
        link: (session, job) => {
          const page = pageOf(session);
          return page ? `${page}?service=${encode(job)}` : null;
        },
      });
      const meshBus = yield* Peers;
      meshAttached = () => meshBus.isAttached();
      const rigSide = yield* RigSide;
      const rescuePeerCache = new RescuePeerCache(data);
      const remote = new Remote({
        data,
        store,
        jobs,
        jobsEnds: (ids, interactive, withNotices) => readers.jobsEnds(ids, undefined, { background: interactive !== true, withNotices }),
        notify: (session, text) => hub.notify(session, text),
        places: hub.places,
        bus: meshBus,
        acceptAutoChats: () => config.raw()?.acceptAutoChats === true,
        traces: () => meshSide.traces ?? null,
        rescueBinding: () => readOwnRescueBinding(data, key),
        rescuePeerCache,
        rescueAddrFor: (id, ws) => {
          const addr = stationAddr(cloud, id, ws || null);
          return { relays: addr.relays ?? [], disabledRelays: addr.disabledRelays };
        },
        rescueDial: () => meshSide.rescueDial ?? null,
        rescueTargetFor: (ws, named) =>
          resolveRescueTarget(cloud, rescuePeerCache, ws, named, (id, w) => {
            const addr = stationAddr(cloud, id, w || null);
            return { relays: addr.relays ?? [], disabledRelays: addr.disabledRelays };
          }),
        rescueOrigin: () => cloud.state?.origin ?? null,
      });
      // Its sandboxes (config.json's `sandboxes` + default Colab sandboxes when Colab profiles exist): wired once `accounts` is created below.
      // Measure only working chats, and only station-owned workspaces. A chat's remote workspaces are measured on the
      // machines that hold them; an offline or older station supplies no reading until it can answer.
      const working = (key: string): boolean => workspaceWorking(store, (session) => hub.processState(session), key);
      const workspaceWatch: WorkspaceWatch = new WorkspaceWatch({
        data,
        clock: hub.clock,
        working,
        notify: (session, text) => hub.notify(session, text),
        readings: async () => {
          const processes = [...hub.processes()].flatMap(([key, state]) => state === "running" ? [key] : []);
          const workingSessions: { key: string; workspace: string }[] = JSON.parse(await readers.read("sessionsAtWork", { processes }, "zh"));
          return (await Promise.all(workingSessions.map(async (s) => {
            const found: WorkspaceReading[] = [];
            if ((await roomOfSoon(data, s.workspace)) !== null) {
              const size = remote.workspaceReader.size(s.workspace, workspaceWatch.limit(s.key, ""));
              if (size !== null) found.push({ session: s.key, station: "", name: "this station", path: s.workspace, ...size });
            }
            const targets = remote.workspaceTargets(s.key);
            if (targets) {
              const others = await Promise.all(targets.stations.map(async (station): Promise<WorkspaceReading | null> => {
                const size = await remote.workspaceSize(s.key, station, workspaceWatch.limit(s.key, station)).catch(() => null);
                return size ? { session: s.key, station, name: nameOf(cloud, station), ...size } : null;
              }));
              found.push(...others.filter((r): r is WorkspaceReading => r !== null));
            }
            return found;
          }))).flat();
        },
      });
      workspaceWatch.start();
      yield* Effect.addFinalizer(() => Effect.promise(() => workspaceWatch.close()));
      // What the agents run here, watched for the machine's memory (jobs/memory.ts): their agents told when it is much,
      // the largest stopped only when the machine is about to run out.
      const memory = liveMemory({ data, store, jobs, notify: (session, text) => hub.notify(session, text),
        clock: hub.clock, runnerNames: (runners) => hub.runnerNameSessions(runners), directory: (dir) => hub.sessionInDirectory(dir),
        processJobs: hub.processJobLookup() });
      memoryHolding = () => memory.holdingQueue();
      memory.start();
      yield* Effect.addFinalizer(() => Effect.promise(() => memory.close()));
      // Tasks of stations no longer in the workspace, or no longer allowed, stop: once the mesh is up, and as the roster
      // or the config changes.
      let roster: (() => void) | null = null;
      remote.bus.whenAttached(() => void (roster = followRoster(cloud, remote, config)));
      yield* Effect.addFinalizer(() => Effect.sync(() => roster?.()));
      hub.setJobs(jobs);
      // Ports of other stations forwarded here (mesh/peer-forward.ts), each its session's: through the mesh's way, once
      // it is up (`peers`, below).
      const peers = meshSide.peers;
      const forwards = new Forwards({
        route: () => peers.route,
        resolve: (station) => {
          const { id } = peerNamed(cloud, station);
          return { id, name: nameOf(cloud, id) };
        },
        jobs: {
          job: (id) => {
            const job = store.getJob(id);
            return job ? { session: job.sessionKey, state: job.state, port: job.port } : null;
          },
          changes: (changed) => store.subscribe((change) => {
            if (change.type === "job" || change.type === "jobRemoved") changed(change.id);
          }),
        },
        clock: hub.clock,
        // (a device's forward lets only its chat's processes through: devices/)
        holders: platform.os === "windows" ? undefined : (port) => platform.tcpPortPids(port),
      });
      hub.onClose((session) => {
        remote.closeSession(session);
        if (!store.getSession(session)) workspaceWatch.forget(session);
        computer.closeSession(session);
        forwards.closeSession(session);
        parts.endSession(session);
      });
      // How busy this station is, told to the others' station_list (`describe`): the host page's measurements, the
      // GPUs (looked at once now, so the first to ask need not wait), what runs here and the relay.
      const gpus = host.gpus;
      void gpus.read().catch(() => null);
      const net = meshSide.net;
      remote.setLoad(() =>
        measure({
          host,
          gpus,
          running: () => {
            const j = store.runningJobs();
            return { remoteTasks: j.remote, jobs: j.jobs, services: j.services, turns: hub.running() };
          },
          relay: () => net.seen(),
        }),
      );
      // What other stations' sessions ask of this one's chats: those of the workspace asked in (`ws`; none: any, once
      // xshare checked what is shared). `targetWs`, when given, constrains the destination session's actual workspace.
      const local = async (peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null, outside = false) => {
        const request = validateWirePeerRequest(rawRequest);
        switch (request.method) {
          case READ:
            return forPeer(hub, peer, request, ws);
          case FILE:
            return fileForPeer(hub, request, ws, packed);
          case PUT:
            return putForPeer(hub, peer, request, ws, targetWs, outside);
          case CREATE:
          case CREATE_PRESET:
          case CREATE_SPEED:
          case CREATE_PRESET_TUI:
          case CREATE_PRESET_SPEED:
            return createForPeer(hub, peer, request, ws);
          case ARCHIVE:
            return archiveForPeer(hub, request, ws);
          case CONFIGURE:
            return configureForPeer(hub, request, ws, peer);
          case PROJECTS_NAMES:
            return projectNamesForPeer(hub, ws, typeof request.check === "string" ? request.check : undefined);
          case THREAD_CLASSIFY:
            return classifyForPeer(hub, request, ws);
          case LIST:
            return listForPeer(hub, request, ws);
          case NOTICE:
            return noticeForPeer(hub, peer, request, ws);
          default:
            return fromPeer(hub, peer, request, ws, targetWs, outside);
        }
      };
      // A station of the workspace asking for a session of another of its workspaces (`as`)
      // reaches what is shared with that one only.
      const inbox = async (peer: string, rawRequest: unknown, workspace?: string) => {
        const request = validateWirePeerRequest(rawRequest);
        return typeof request.as === "string" && request.as !== "" && workspace !== undefined && request.as !== workspace
          ? xshare.outside(peer, request, workspace)
          : local(peer, request, workspace ?? null);
      };
      remote.setInbox(inbox);
      // Chats shared with other workspaces, and theirs shared with this one: their stations are
      // asked and heard through it, for those chats only.
      const shareIndex = new ChatShareIndexBuilder(store, previous);
      yield* Effect.addFinalizer(() => Effect.promise(() => shareIndex.close()));
      const xshare = new ChatShares({
        data, store, cloud,
        prepareIndex: () => shareIndex.request(),
        previousGone: previous,
        previousExited: prior.exited,
        ask: (station, request) => remote.ask(station, request),
        link: (chat) => hub.link(chat) ?? null,
        linkAt: (station, ws, chat) => hub.linkAt(station, ws, chat) ?? null,
        // As its messages are headed (sender: as the chat list calls it).
        // (as the one chat its share gives is named: never its session's latest chat, which may not be shared)
        title: (chat, thread) => sharedTitle(hub, chat, thread),
        touches: (request) => chatsTouched(hub, request),
        // A read of another workspace's station is answered as its workspace (`as`) reaches: the one chat a share
        // gives (sessions/others.ts shareThreadOf), what xshare checked it may.
        inbox: (peer, request, targetWs) => {
          const r = request as Record<string, unknown>;
          const reader = (r.method === READ || r.method === FILE) && typeof r.as === "string" && r.as !== "" ? r.as : null;
          return local(peer, request, reader, targetWs ?? null, true);
        },
        chatWs: (chat) => {
          const ws = store.sessionWs(chat);
          return ws === undefined ? null : (ws ?? hub.wsOf(null));
        },
      });
      hub.onPeer((station, request) => xshare.send(station, request, (r) => remote.ask(station, r)));
      hub.onOutsideChats((ws) => xshare.borrowed(ws));
      // Stations of other workspaces: an account pool's `share.*` (share/pool.ts OUTSIDE_SHARE_METHODS) is the
      // shares', every other request xshare's; reached where either says.
      const outside = composeOutside({ xshare, pool: () => sharing });
      remote.setOutside({ inside: (peer, request, ws) => xshare.inside(peer, request, ws), outside: (peer, request, ws) => outside.handle(peer, request, ws) });

      const agentName = (session: string) => {
        let title = session;
        try {
          title = sender(hub, session)[0];
        } catch {}
        return `agent: ${title}`;
      };
      // The agents' own hands on the screens: a session's view of one shows among its people as its chat.
      const computer = new Computer({
        hub: screens,
        base: () => {
          const s = pages();
          return s ? `${s.origin}/w/${s.workspace}/s/${s.station}` : null;
        },
        name: agentName,
      });
      // The profiles' homes elsewhere and the machine's runtime logins are the station's own too (ops/own.ts): never
      // reached through the drive, the device tools or a search.
      own.add(() => [...hub.config().profiles.map((p) => p.home), claudeCredentialsFile(process.env), codexAuthFile(process.env)]);
      const tools = [
        ...chatTools(hub),
        ...archiveTools(hub),
        ...remoteTools(remote),
        ...workspaceSizeTools(workspaceWatch, remote),
        ...jobTools(jobs, (key) => store.getSession(key)?.workspace ?? null, hub.places),
        ...screenTools(screens, () => {
          const s = pages();
          return s ? `${s.origin}/w/${s.workspace}/s/${s.station}` : null;
        }, agentName),
        // What macOS lets still.fail Helper do here, and a grant asked of a person.
        ...permissionTools(grants, () => {
          const s = pages();
          return s ? `${s.origin}/w/${s.workspace}/s/${s.station}` : null;
        }),
        ...computerTools(computer),
        ...forwardTools(forwards),
        // The relays of the chat's workspace of its own (mesh/ways.ts), added by the agents themselves.
        ...relayTools({
          ways: () => (plane.state.state === null ? null : waysOf(plane.state)),
          meshList: (workspace) => meshSide.relayControl?.list(workspace) ?? [],
          revoke: async (workspace, node) => {
            if (!meshSide.relayControl) throw new Error("native mesh relay control is not available");
            return meshSide.relayControl.revoke(workspace, node);
          },
          enroll: (workspace, name, by) => {
            if (!meshSide.relayControl) throw new Error("native mesh relay enrollment is not available");
            const state = plane.state.state;
            if (!state || !plane.state.membership(workspace)) throw new Error("this station is not in the relay's workspace");
            const registry = new RelayEnrollment(store.db, key.id, wall.now);
            return { ...registry.issue(workspaceScope(state.origin, workspace), name, by), endpoint: stationAddr(plane.state, key.id, workspace) };
          },
          workspaceOf: (session) => store.sessionWs(session) ?? plane.state.home(),
          by: (session) => {
            try {
              return sender(hub, session)[0];
            } catch {
              return session;
            }
          },
        }),
      ];
      // The station's and the runtimes' versions, read at start, the station's again as the cloud says a release is out
      // and the runtimes' (other registries') every few hours; updated from the pages, or by itself while nothing runs
      // and nothing is asked of it (auto update), watched or not.
      const updates = makeUpdates({
        app,
        data,
        config,
        // Where its releases are: still.fail cloud's origin, Comma's `/stations` (ControlPlane.releaseBase).
        origin: () => plane.releaseBase(),
        running: () => hub.running(),
        runningOn: (runtime) => hub.runningOn(runtime),
        ...(control.runInstaller ? { launcherInstaller: control.runInstaller } : {}),
      });
      codexIncomplete = () => { void updates.check().catch((error) => log.warn("updates", "Codex installation not checked", { error: String(error) })); };
      updates.start();
      // Its agents' hand on its release: updated, or put back to an earlier one (tools/version.ts).
      parts.tools(versionTools(updates));
      plane.told("release", () => void updates.check(true, false).catch((error) => log.warn("updates", "the release not read", { error: String(error) })));
      // `stillfail update --beta|--stable` asks a running station by SIGHUP (run/channel-ask).
      control.on("hup", () => void updates.answerChannelAsk());

      // Outside a workspace its agents do not reach out of it: their outward tools are refused.
      // So are those of a session of a workspace the station has left.
      const inItsWorkspace = (session: string) => {
        const ws = store.sessionWs(session) ?? null;
        if (ws === null) {
          const home = cloud.home();
          return home !== null && cloud.rigIn(home) === null;
        }
        return cloud.membership(ws) !== null && cloud.rigIn(ws) === null;
      };
      // Station-managed third-party MCP servers (tools/managed-mcp.ts): started once this process takes over from its
      // predecessor, exposed through the station's own `stillfail` MCP endpoint for every runtime (and shared across
      // stations in the workspace over the mesh when `shared: true`).
      const managedMcp = new ManagedMcp({
        config,
        dataDir: data,
        clock: hub.clock,
        onStatusChanged: () => events.overviewSoon("processStatus"),
        workspaces: () => cloud.fullMemberships().map((m) => m.workspace),
        peers: (ws) => {
          const membership = cloud.membership(ws);
          if (!membership) return null;
          const selfId = cloud.state?.station ?? null;
          return membership.peers
            .filter((p) => p.id !== selfId)
            .map((p) => ({ id: p.id, name: p.name ?? p.id }));
        },
        ask: (station, req) => remote.ask(station, req),
      });
      remote.setMcp((peer, req, workspace) => managedMcp.handlePeer(peer, req as Record<string, unknown>, workspace));
      const mcpAsks = new ManagedMcpAsks({
        managedMcp,
        config,
        wsOf: (session) => hub.wsOf(session),
        cards: {
          post: async (session, text, card) => {
            let thread = hub.store.latestThreadIfReady(session);
            if (thread === undefined) {
              await hub.prepareLatestThreads?.([session]);
              thread = hub.store.latestThread(session);
            }
            if (thread === null) throw new Refused("this session has no chat to ask in");
            if (thread.thread.surface !== STILLFAIL_SURFACE) {
              throw new Refused("MCP server changes must be confirmed by a card in a still.fail chat of this workspace");
            }
            const ts = await postCard(hub as unknown as CardHub, session, thread, text, card, (why) => new Refused(why));
            return ts === null ? null : { thread: thread.thread.id, ts };
          },
        },
        notify: (session, text) => hub.notify(session, text),
      });
      parts.cardChoice("mcpServer", {
        may: (viewer, card, at) => mcpAsks.may(viewer, card, at),
        chosen: (viewer, card, option, at, optionId) => mcpAsks.chosen(viewer, card, option, at, optionId),
      });
      parts.tools(mcpServerTools(mcpAsks));
      along.push({
        // Bound startup wait so one slow/unreachable remote MCP server does not stall station recovery.
        taken: () => Promise.race([managedMcp.start(), wall.sleep(2_000)]), // timer: a timeout or deadline (bound startup wait for managed MCP servers)
        joined: () => Promise.race([managedMcp.start(), wall.sleep(2_000)]), // timer: a timeout or deadline (bound join wait for managed MCP servers)
        left: () => managedMcp.stop(),
      });
      // The agents' tools, and those the station's parts add as they are made (parts.ts).
      // A runtime that declares only so many bytes of tools to its model is given those that fit (Antigravity CLI); one
      // that keeps tools back until its model searches for them is told which every turn needs (Claude Code).
      const mcp = new McpEndpoint(
        (token) => store.sessionKeyByToken(token) ?? undefined,
        () => [...tools, ...projectTools(hub), ...parts.allTools(), ...managedMcp.exposed()],
        (session) => (bound() && inItsWorkspace(session) ? undefined : UNBOUND_REFUSAL),
        (session) => {
          const row = store.getSession(session);
          const runtime = runtimeKind(row?.runtime);
          return runtime === undefined ? undefined : listingFor(runtime, row?.tui === true);
        },
        {
          traces: () => meshSide.traces ?? null,
          runtimeOf: (session) => store.getSession(session)?.runtime ?? undefined,
          dynamicTools: async (session, server) => {
            const ws = store.sessionWs(session) ?? cloud.home();
            return server === undefined ? managedMcp.exposedFor(ws) : managedMcp.serverToolsFor(ws, server);
          },
          dynamicMounts: (session) => managedMcp.mountsFor(store.sessionWs(session) ?? cloud.home()),
          resolveDynamicTool: (session, name, server) => managedMcp.resolveToolFor(store.sessionWs(session) ?? cloud.home(), name, server),
        },
      );

      let taken = false;

      // Profiles, sign-ins, allowances and the machine's own logins; the Claude driver's machine token renewed by it.
      // (As the first of the station's workspaces it is in calls it, the home one first.)
      const hostName = (p: any) => {
        const host = p?.share?.host;
        return cloud.fullMemberships().flatMap((m) => m.peers).find((x) => x?.id === host)?.name ?? host ?? null;
      };
      // (told once the notifier is made, below)
      let loginLost: ((lost: LoginLost) => void) | null = null;
      let loginBack: ((id: string) => void) | null = null;
      const accounts: Accounts = makeAccounts({
        data, store, config, hub, modelServers, readProfileHours: (req, signal) => readers.profileHours(req, signal), reviewUndecided: () => startReview(hub), codex: () => codex as any, hermes: () => hermes, agy: () => agy, copilot: () => copilot, kiro: () => kiro, fx: () => fx, acp: () => acp, codebuddy: () => codebuddy, following: () => events.inUse() || hub.anyRunning(), checkOnStart: true,
        workspaces: () => hub.workspaces(),
        claudeVersion: () => updates.get().find((v) => v.id === "claude")?.version ?? null,
        loginLost: (lost) => loginLost?.(lost),
        loginBack: (id) => loginBack?.(id),
        shared: { status: (p, recheck, restricted) => sharing!.status(p, recheck === true, restricted), lendCodex: (p, rejected) => sharing!.lendCodex(p, rejected), lendAgy: (p, rejected) => sharing!.lendAgy(p, rejected), lendClaude: (p, rejected) => sharing!.lendClaude(p, rejected), isHostUnreachable: (p) => sharing?.isHostUnreachable(p) === true, quotaReset: (p, key) => sharing!.quotaReset(p.id, key), loginUpdated: (id) => { sharing?.loginUpdated(id); }, statusUpdated: (id) => { sharing?.statusUpdated(id); }, view: (p, ws) => sharing?.profileView(p, ws) ?? null, hostName },
      });
      read = () => accounts.settings();
      accounts.start();
      const homeWorkspace = () => cloud.state?.workspace ?? null;
      const colabFor = (workspace?: string) => colabAccountsFor(accounts.profiles(), workspace ?? null, homeWorkspace());
      const sandboxesFor = (workspace?: string) => effectiveSandboxes(config.raw(), colabFor(workspace).length);
      remote.setColabAccounts(colabFor);
      remote.setColabQuota((id) => accounts.health(id).quota);
      remote.setSandboxes(sandboxesFor);
      jobs.setColabAccounts(colabFor);
      jobs.setOnColabChange(() => accounts.colabPoolChanged());
      jobs.setSandboxes((name, workspace) => sandboxesFor(workspace).find((s) => s.name === name) ?? null);
      sharing = new Sharing({
        data, config, cloud,
        sign: (message) => key.sign(message),
        ask: (station, workspace, request) => remote.ask(station, workspace === null ? request : { workspace, ...request }),
        agentHome: () => settings().agentHome,
        env: process.env as Record<string, string | undefined>,
        machineEmail: (runtime) => accounts.machineLogins().find((login) => login.runtime === runtime && login.loggedIn)?.email ?? null,
        // (lent: its renewal waited for LEND_BOUND_MS at most, then what it has lent, the renewal going on behind)
        claudeToken: (p, rejected) => accounts.claudeToken(p, rejected, true),
        // In sandboxes no Codex here holds the refresh token: it is renewed here whenever it runs out.
        codexRenewRunning: async (id) => await codex.renewLogin(id),
        agyRenew: (home) => agyRenew(home),
        status: async (id, recheck, restricted) => { const h = await accounts.lentHealth(id, recheck === true, restricted); return { check: h.check ?? null, quota: h.quota ?? null, ...(h.quotaUnanswered === true ? { quotaUnanswered: true } : {}) }; },
        loginExpired: (id) => accounts.markLoginExpired(id),
        borrowUnavailable: (id, notRenewed) => accounts.markBorrowUnavailable(id, notRenewed),
        changed: () => events.overviewSoon("sharing"),
        recheck: (host) => accounts.recheckBorrowed(host),
        profileAdded: (id) => accounts.sharedAdded(id),
        profileChanged: (id, reset) => accounts.sharedChanged(id, reset),
        quotaReset: (id) => accounts.sharedQuotaReset(id),
        profileGone: (id, workspaces) => hub.profileGone(id, workspaces),
        itself: (station) => meshBus.cameHere(station),
        // (what it tells the others of itself: on the workspace's whitelist, as remote.ts `describe` says it)
        autoChats: () => {
          const home = cloud.home();
          return { accept: config.raw()?.acceptAutoChats === true, tasksOnly: home !== null && cloud.rigIn(home) !== null };
        },
        accountKey: (profileId) => hub.accounts.accountKeyOf(profileId),
        accountCap: (profileId) => hub.accounts.accountMaxSessions(profileId),
        accountProtection: (profileId) => hub.accounts.accountInProtection(profileId),
        localActiveForAccount: (accountKey) => hub.localActiveForAccount(accountKey),
        onSlotFreed: () => hub.drainCapQueue(),
        poolHealth: (id) => {
          const h = accounts.health(id);
          return { check: h.check ?? null, quota: h.quota ?? null };
        },
        poolLogins: {
          newLogin: (input) => accounts.newLogin(input, POOL_LOGIN_VIEWER, undefined, true),
          startLogin: (id) => accounts.startLogin(id, POOL_LOGIN_VIEWER, undefined, true),
          dropLogin: (key) => accounts.dropLogin(key),
          cancel: (key) => accounts.logins.cancel(key),
          job: (key) => accounts.logins.get(key),
          pending: (key) => accounts.pendingOf(key),
          submitCode: (key, code) => accounts.logins.submitCode(key, code),
          browserAvailable: () => accounts.logins.browserAvailable(),
          browser: (key) => accounts.logins.poolBrowser(key),
          openBrowser: (key, run) => accounts.logins.openPoolPage(key, run),
          changes: (f) => {
            const offLogins = accounts.logins.changes(f);
            const offAccounts = accounts.onChange(f);
            return () => { offLogins(); offAccounts(); };
          },
        },
      });
      hub.setSlotCoordinator(sharing);
      remote.setShares((peer, request, workspace) => sharing!.handle(peer, request, workspace));
      sharing.start();
      // (the program that reads its skills' files, idle, let go when the station is short of memory)
      readers.onTrim(() => sharing!.trimIdle());
      // The agents' memory, the same on every station of a workspace (share/memory.ts).
      const memorySync = new MemorySync({
        data, cloud,
        ask: (station, workspace, request) => remote.ask(station, { workspace, ...request }),
        agentHome: () => settings().agentHome,
        sharedSkill: (name) => sharesSkill(config.raw()?.sharedSkills, name),
        onProjectsChanged: (ws) => {
          events.projectsChanged(ws);
          hub.invalidateProjectsCache(ws);
        },
      });
      remote.setMemory((peer, request, workspace) => memorySync.handle(peer, request, workspace));
      // (busy for a serverless station's sleep while a turn, a job or a screen's view runs: mesh/hub-sleep.ts)
      const busy = () => hub.anyRunning() || jobs.runningCount() > 0 || screens.viewed();
      meshSide.busy?.add(busy);
      yield* Effect.addFinalizer(() => Effect.sync(() => void meshSide.busy?.delete(busy)));
      // (through the hub where the station is connected to one: mesh/hub-sync.ts)
      const useHub = (link: HubNow | null) => {
        memorySync.useHub(link?.mirror ?? null, link?.carries);
        remote.setConnectorDescription(link === null ? null : (workspace) => {
          if (!link.client.carriesConnectors(workspace)) return {};
          const profiles = hub.profilesIn(workspace);
          return {
            connectors: true,
            models: modelsRun(profiles, null),
            namedModels: modelsRun(profiles.map((p) => ({ ...p, models: p.named })), null).filter((c) => c.model !== null),
          };
        });
        // (station_list: 1 RTT live fan-out for fresh load from all online hub stations; sleeping stations are reported
        // without waking them, while offline/non-hub stations fall through to per-station ask / iroh fallback)
        remote.setDescribedAll(link === null ? null : async (ws) => {
          if (!link.client.connected() || !link.carries(ws)) return null;
          const answers = await link.client.fanoutAsk(ws, { method: "describe", workspace: ws }, { timeoutMs: 2_000 });
          const out = new Map<string, { ok: any } | { error: Error }>();
          for (const [id, ans] of Object.entries(answers)) {
            if ("ok" in ans && ans.ok != null) out.set(id, { ok: ans.ok });
            else if ("code" in ans && ans.code === "sleeping") out.set(id, { error: new NoLink(ans.error || "station is sleeping") });
          }
          return out;
        });
      };
      meshSide.hub?.listeners.add(useHub);
      yield* Effect.addFinalizer(() => Effect.sync(() => void meshSide.hub?.listeners.delete(useHub)));
      // (its program, idle, let go when the station is short of memory)
      readers.onTrim(() => memorySync.trimIdle());
      memorySync.start();
      useHub(meshSide.hub?.current ?? null);
      yield* Effect.addFinalizer(() => Effect.promise(() => memorySync.stop()));
      xshare.start();
      // (the workspace's connect directory, once its connects are made: the overview's `connectDirectory`)
      let directoryOf: (ws: string) => unknown[] = () => [];
      const platformView = (viewer: Viewer, lang: Lang, round?: OverviewRound) => overview({ store, hub, cloud, config: () => config.raw(), accounts, updates, connectKinds, connectDirectory: (ws) => directoryOf(ws), rootView: (p) => rootViewThrough(p, helperFiles), builtAt, mcpServers: () => managedMcp.view(), ...(grants ? { permissions: (v: Viewer) => permissionsView(grants, v) } : {}) }, viewer, lang, round);
      // And the fields the station's parts add (parts.ts).
      const view = async (viewer: Viewer, lang: Lang, round?: OverviewRound) => ({ ...((await platformView(viewer, lang, round)) as object), ...(await parts.overviewOf(viewer, lang, round)) });

      hub.live.heldTold = (key, message) => events.heldTold(key, message);
      hub.onInterruptedChanged(() => events.overviewSoon("interrupted"));
      // A transcript's past is read by the readers, which keep where its reading stands (read/transcripts.ts): the live
      // view goes on from there, and gives a listener what it lacks from them, none of it read on the main thread.
      hub.live.history = {
        state: async (key) => (JSON.parse(await readers.read("transcriptState", { key }, "zh")) as { states: TailState[] | null }).states,
        page: async (key, before, limit, brief) => JSON.parse(await readers.read("timeline", { key, before: String(before), limit: String(limit), lang: "zh", ...(brief ? { brief: "1" } : {}) }, "zh")),
      };
      // And what a watched transcript gains as it is written (stillfail-pion `read_soon`): parsed by them, not here.
      hub.live.tailRead = async (runtime, state) => JSON.parse(await readers.read("tailRead", { runtime, state }, "zh", { told: true }));
      // Resolving a live session's older transcript files may take a while; keep it off the station's thread.
      const liveLocator = new LiveLocator(data, (key) => store.getSession(key), () => hub.config().profiles);
      hub.live.locateAsync = (key, signal) => liveLocator.locate(key, signal);
      readers.onTrim(() => liveLocator.trimIdle());
      yield* Effect.addFinalizer(() => Effect.promise(() => liveLocator.close()));
      // The program that puts transcripts and workspaces away (sessions/packed-mb.ts), when one was made: let go under the
      // machine's pressure while nothing is asked of it, and ended with the agents (an ask under way failed, as at a
      // handover: the next process does it again).
      readers.onTrim(() => packed.trimIdle() + (peekPackedProgram()?.trimIdle() ?? 0) + (peekFootprintProgram()?.trimIdle() ?? 0));
      yield* Effect.addFinalizer(() => Effect.promise(async () => {
        await Promise.all([
          peekPackedProgram()?.close() ?? Promise.resolve(),
          closeFootprintProgram(),
        ]);
      }));
      // Not asked of them before the process before has handed over: what it carries says where each reading stands.
      hub.live.handover = previous;
      // Where each checklist was read to, for the next process to read on from (not back, at each update), and where each
      // transcript's reading stood, for it to read on from there (not ask the readers, at each update).
      const liveCarried = () => hub.live.carried();
      parts.carry("live.plans", async () => (await liveCarried()).plans, (what) => hub.live.takePlans(what));
      parts.carry("live.tails", async () => (await liveCarried()).tails, (what) => hub.live.takeTails(what));
      hub.threadList = async () => JSON.parse(await readers.read("threadList", {}, "zh"));
      hub.recentChatList = async (ws, home, limit, signal) => JSON.parse(await readers.read("recentChatList", { ws, home, limit }, "zh", { signal }));
      hub.searchChatList = async (ws, home, limit, query, filter) => JSON.parse(await readers.read("searchChatList", { ws, home, limit, query, ...(filter ?? {}) }, "zh"));
      hub.latestMessages = async (thread, limit) => JSON.parse(await readers.read("latestMessages", { thread, limit }, "zh"));
      hub.policyChecks = async (since, viewer) => JSON.parse(await readers.read("policyChecks", { since, viewer: { workspace: viewer.workspace, home: viewer.home } }, "zh"));
      hub.openedChatSaid = async (thread, author, agentOnly) => JSON.parse(await readers.read("openedChatSaid", { thread, author, agentOnly }, "zh"));
      hub.historyMessages = async (thread, before, limit) => JSON.parse(await readers.read("chatHistoryMessages", { thread, before, limit }, "zh"));
      hub.historyPendingCard = async (thread) => JSON.parse(await readers.read("historyPendingCard", { thread }, "zh"));
      hub.prepareCardPosts = (threads, signal) => readers.prepareCardPosts(threads, signal);
      hub.prepareLegacyEdits = (signal) => readers.prepareLegacyEdits(signal);
      hub.stateQuestion = async (key, threads, ts) => JSON.parse(await readers.read("stateQuestion", { key, threads, ts }, "zh"));
      hub.statePendingCard = async (threads) => JSON.parse(await readers.read("statePendingCard", { threads }, "zh"));
      hub.deliveryCardState = async (thread, n, signal) => JSON.parse(await readers.read("deliveryCardState", { thread, n }, "zh", { signal }));
      hub.pendingDeliveries = async (key, signal) => JSON.parse(await readers.read("pendingDeliveries", { key }, "zh", { signal }));
      hub.reviewPendingCard = async (thread) => JSON.parse(await readers.read("reviewPendingCard", { thread }, "zh", { background: true }));
      hub.prepareSessionUpJobs = (session) => readers.prepareSessionUpJobs([session]);
      hub.prepareWidgetSources = (threads, signal) => readers.prepareWidgetSources(threads, signal);
      hub.prepareCcSessions = (sessions, signal) => readers.prepareCcSessions(sessions, signal);
      hub.prepareSessionChatNames = (sessions, signal) => readers.prepareSessionChatNames(sessions, signal);
      hub.prepareLatestThreads = (sessions, signal) => readers.prepareLatestThreads(sessions, signal);
      const namesPreparing = new Set<string>();
      const requestSessionChat = (session: string) => {
        if (namesPreparing.has(session)) return;
        namesPreparing.add(session);
        void readers.prepareSessionChatNames([session]).catch((error: unknown) => {
          log.warn("store", "a session's chat name could not be prepared", { session, error: String(error) });
        }).finally(() => namesPreparing.delete(session));
      };
      store.requestSessionChat = requestSessionChat;
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        if (store.requestSessionChat === requestSessionChat) store.requestSessionChat = null;
      }));
      const stopLatestThreadRequests = followLatestThreadRequests(store, readers);
      yield* Effect.addFinalizer(() => Effect.sync(stopLatestThreadRequests));
      hub.followRunning();
      // The readers say what runs, and which chats clients made: the hub's.
      readers.processes = () => hub.readProcesses();
      readers.clientKeys = () => hub.clientKeys();
      events.follow({
        live: (key, from, last, send, brief) => {
          const id = hub.live.subscribe(key, from, last, send, brief);
          return () => hub.live.unsubscribe(key, id);
        },
        // The sessions at work, followed by the station itself: told to the streams that follow them, in brief.
        held: () => hub.live.held(),
        heldNow: (keys) => hub.live.nowOf(keys),
        overview: view,
        processState: (key) => hub.processState(key),
        followed: () => accounts.followed(),
      });
      // A runtime installed, updated or removed from the pages: the machine's logins read again.
      updates.onRuntimeChanged((kind, installed, replaced) => {
        void accounts.machine?.refresh().catch(() => {});
        // Installed: the sessions whose start found it missing take what waits.
        if (installed) hub.installed(kind);
        // Codex updated: its app-servers of the old version are replaced (their files are gone).
        void codex.runtimeChanged(kind === "codex" && replaced).catch((error) => log.warn("agents::codex", "codex app-servers not checked after an update", { error: String(error) }));
        // Another runtime: each session's process of it is started again on the new one (a Claude Code updated from the
        // page went on refusing a model its old processes did not support until each was restarted by hand, 2026-11-10).
        if (kind !== "codex") hub.runtimeUpdated(kind);
      });
      hub.deps.updateOldCodex = async (version) => {
        await updates.updateOldCodex(version);
        // Wait until old hosts are marked before any conversation can retry; other turns keep running there.
        await codex.runtimeChanged(version === null, true);
      };
      // A session found its runtime not installed: the pages read it again (removed since they last did).
      hub.onRuntimeMissing((runtime) => updates.missing(runtime));
      // Take the initial profile scopes once the hub's dependencies are ready, before listening for edits.
      hub.profilesChanged();
      // What the overview shows changes: told on the event streams.
      let rowsSaid = rowsMadeWith(config.raw());
      const unlistenOverview = [
        accounts.onChange(() => {
          events.overviewSoon("accounts");
          meshSide.hub?.current?.describeChanged?.();
        }),
        updates.changes(() => events.overviewSoon("updates")),
        // macOS's grants to still.fail Helper (the station's page shows them as they change).
        grants?.onChange(() => events.overviewChanged("grants")) ?? (() => {}),
        config.listen((raw) => {
          hub.profilesChanged();
          meshSide.hub?.current?.describeChanged?.();
          void managedMcp.syncConfig();
          events.overviewSoon("config");
          // Every chat row told again only where what the chat list is made with changed (read/views.ts `configOf`):
          // a profile shared or checked rewrites config.json, and `chat-changed` sent every device to read the whole
          // chat list again at once (40+ of them in the same second, 2026-11-23).
          const now = rowsMadeWith(raw);
          if (now === rowsSaid) return;
          rowsSaid = now;
          events.rowsChanged(null);
        }),
        cloud.listen(() => {
          managedMcp.peersChanged();
          events.overviewSoon("cloud");
        }),
      ];

      // In a workspace, or out of it, as cloud.json says, from now on; and in which of them.
      let inWorkspace = bound();
      let joinedNow = new Set(cloud.fullMemberships().filter((m) => !m.home).map((m) => m.workspace));
      let homeNow = cloud.home();
      const follow = async () => {
        // Listed as a rig in one or more workspaces now (cloud/state.ts `rig_due`): stop full-station work for each
        // such workspace, clear any stale rig grants for it, and apply its `rig` entry. If no full workspaces remain,
        // stop all connects/jobs so BecameRig hands over to RigLive; otherwise keep StationLive running in mixed mode.
        const dueList = cloud.state?.rig_due;
        if (dueList !== undefined && dueList.length > 0) {
          for (const ws of [...dueList]) {
            const due = cloud.state?.rig_pending?.[ws];
            if (due === undefined) {
              cloud.update((st) => {
                if (st.rig_due) st.rig_due = st.rig_due.filter((w) => w !== ws);
                if (st.rig_due?.length === 0) delete st.rig_due;
              });
              continue;
            }
            const remainingFull = cloud.fullMemberships().filter((m) => m.workspace !== ws);
            const onlyFull = remainingFull.length === 0;
            log.warn("station", "this station only runs tasks in workspace from now on", { workspace: ws, owner: due.owner, rigOnly: onlyFull });
            if (onlyFull) {
              hub.hold("unbound");
              await hub.suspendAll();
              for (const a of along) await a.left?.();
              await jobs.stopAll("this station only runs tasks now");
            } else {
              if (ws === homeNow) store.setSessionsWs(null, ws);
              await hub.leftWorkspace(ws);
            }
            rigSide.current?.grants.clearWorkspace(ws);
            cloud.update((st) => {
              const rigSelf = { owner: due.owner, owner_email: due.owner_email, owner_name: due.owner_name, person: due.person };
              if (ws === st.workspace) {
                st.rig = rigSelf;
                delete st.rigs;
              } else {
                const j = (st.joined ?? []).find((x) => x.workspace === ws);
                if (j !== undefined) {
                  j.rig = rigSelf;
                  delete j.rigs;
                }
              }
              if (st.rig_pending) {
                delete st.rig_pending[ws];
                if (Object.keys(st.rig_pending).length === 0) delete st.rig_pending;
              }
              if (st.rig_due) {
                st.rig_due = st.rig_due.filter((w) => w !== ws);
                if (st.rig_due.length === 0) delete st.rig_due;
              }
            });
            if (!onlyFull) {
              for (const a of along) await a.changed?.();
            }
          }
          if (cloud.isRigOnly()) return;
        }
        const now = bound();
        const joined = new Set(cloud.fullMemberships().filter((m) => !m.home).map((m) => m.workspace));
        // A new home workspace. One it had joined took over from a home it was taken out of: the old home's chats
        // (those that say no workspace) are said to be that one's, so they stay out of the new home's sight. Moved
        // (enrolled again elsewhere): its chats of the old home go along, as they always did.
        const home = cloud.home();
        if (home !== null && homeNow !== null && home !== homeNow) {
          if (joinedNow.has(home)) store.setSessionsWs(null, homeNow);
          else store.setSessionsWs(homeNow, null);
        }
        if (home !== null) homeNow = home;
        const left = [...joinedNow].filter((w) => !joined.has(w) && cloud.fullMemberships()[0]?.workspace !== w);
        const back = [...joined].filter((w) => !joinedNow.has(w));
        joinedNow = joined;
        if (now && now === inWorkspace) {
          for (const ws of left) {
            log.warn("station", "out of a workspace it had joined: its sessions' runtimes end", { workspace: ws });
            await hub.leftWorkspace(ws);
          }
          for (const ws of back) hub.backIn(ws);
          // Its connects: those of a workspace left disconnect, those of one back connect.
          if (left.length > 0 || back.length > 0) for (const a of along) await a.changed?.();
        }
        if (now === inWorkspace) return;
        inWorkspace = now;
        if (now) {
          log.info("station", "in a workspace: connects, turns and jobs go on");
          for (const a of along) await a.joined?.();
          hub.recover();
          await jobs.relaunch();
          hub.release("unbound");
        } else {
          const why = cloud.removed() ? "the station was removed from its workspace" : "the station is in no workspace";
          log.warn("station", "out of its workspace: ending the agents' runtimes, stopping jobs and services", { why });
          hub.hold("unbound");
          await hub.suspendAll();
          for (const a of along) await a.left?.();
          await jobs.stopAll(why);
        }
      };
      // (what a change could not do, a write of cloud.json a full disk refused, said: the next change heard as ever)
      yield* eachHeard(plane.changes, "station", "what cloud.json said was not all done; the next change of it is followed as ever", follow).pipe(Effect.forkScoped);

      // Its Colab sandboxes' VMs no task holds, stopped once kept warm long enough (agents/sandbox.ts).
      yield* Effect.promise(() => reapColab(data, allColabAccounts(accounts.profiles())).then(() => accounts.colabPoolChanged()).catch(() => {})).pipe(
        Effect.repeat(Schedule.spaced(COLAB_REAP_MS)), // timer: a deadline (an idle Colab VM is stopped 3 minutes after its last task; Colab tells nothing and never takes one back)
        Effect.forkScoped,
      );

      // The sandbox-name lookup of the sandboxes sessions once ran in, taken down.
      yield* Effect.promise(() => hub.sweepSandboxes().catch(() => {})).pipe(
        Effect.repeat(Schedule.spaced(SWEEP_MS)),
        Effect.forkScoped,
      );

      let door: AgentsDoor | null = null;
      const peerRoute = () => peers.route;
      parts.door(copilotDoor((key, id) => {
        const row = store.getSession(key);
        if (!row || row.archivedAt !== null || !bound() || !inItsWorkspace(key)) return undefined;
        const profile = settings().profiles.find((p) => p.id === id);
        if (!profile || !borrowed(profile) || profile.enabled === false || !allowedIn(profile, row.ws, homeWorkspace())) return undefined;
        if (row.profile !== id || row.runtime !== "copilot") return undefined;
        return row.token;
      }, async (id, rejected) => sharing!.lendCopilot(settings().profiles.find((p) => p.id === id), rejected)));
      const partRoutes = () => parts.doorRoutes();
      let handing = false;
      // Taken up once the previous process is gone; then the door opens, and what was cut off resumes.
      // (the connect directory's exchange as this station starts, once the workspace's connects are made: `connectsFence`)
      let fenceOf: () => Promise<void> | null = () => null;
      const start = async () => {
        // The station made whole (its parts, which say what they do along: `along`), then the process before it gone.
        await Effect.runPromise(Effect.gen(function* () {
          if (!(yield* SubscriptionRef.get(up))) yield* SubscriptionRef.changes(up).pipe(Stream.filter((now) => now), Stream.runHead);
        }));
        await previous;
        control.taking();
        await accounts.restoreKiroSignIns();
        mkdirSync(run, { recursive: true });
        writeFileSync(join(run, "hub.json"), prior.mark); // sync: once, as the station takes over (its mark before the sessions are taken up)
        if (!inWorkspace) hub.hold("unbound");
        // (a model server of before is taken up first: the sessions taken up on it are given its address)
        await modelServers.takeUp();
        try {
          await hub.takeUp();
        } finally {
          takenUp.resolve();
        }
        // Every session of before taken up: a model server none of them is on is kept warm from here, then ended.
        modelServers.settled();
        // The system cards whose request no longer waits, closed quietly; then each part's deadlines (system-cards.ts).
        hub.systemCards.start();
        // The launcher's socket; on its own, as the launcher's ports.rs would: the port config.json names; else the one
        // remembered (the agents left running know it), 4750 on the machine's own data directory, any free one.
        const named = config.raw()?.http?.port;
        const notified = (authorization: string | undefined, body: Buffer) => notifyEndpoint(jobs, authorization, body);
        const screened = (authorization: string | undefined, body: Buffer) => screenEndpoint(jobs, authorization, body);
        const unixMcp = platform.hasUnixSockets ? mcpSocket(data) : undefined;
        if (control.mcpFd !== undefined) door = await openAgentsDoor({ fd: control.mcpFd }, mcp, notified, peerRoute, partRoutes, screened, unixMcp);
        // Behind the launcher's entrance (launcher.ts `ports`): any port here, its port the one agents are told.
        else if (control.ports) door = await openAgentsDoor({ port: 0, shown: control.ports.mcp }, mcp, notified, peerRoute, partRoutes, screened, unixMcp);
        else {
          const remembered = rememberedMcpPort(data);
          const tries = portsToTry(named === undefined ? undefined : Number(named), remembered, 4750, ownData(data));
          for (const [i, port] of tries.entries()) {
            try {
              door = await openAgentsDoor({ port }, mcp, notified, peerRoute, partRoutes, screened, unixMcp);
              break;
            } catch (error) {
              // The one remembered is passed over whatever keeps it; the usual one only when it is taken.
              const passed = (port === remembered && port !== 4750) || (error as NodeJS.ErrnoException).code === "EADDRINUSE";
              if (!passed || i === tries.length - 1) throw error;
            }
          }
          // (not written, on a full disk: said, and the door serves all the same; the next start may take another port)
          const unsaid = tellInRun(mcpPortFile(data), `{"port":${door!.port}}\n`);
          if (unsaid !== null) log.warn("station", "the agents' door's port was not written to run/mcp.json", { error: unsaid.message });
        }
        const opened = door!;
        jobs.setNotifyUrl(opened.url.replace(/\/mcp$/, "/jobs/notify"));
        // Taken over and serving: the launcher's entrance comes here now (not before: launcher/src/lifecycle.rs).
        control.serving("mcp", opened.port);
        log.info("station", "agents' door open", { url: opened.url });
        // Processes taken up that were told another address start again (the port could not be had again).
        hub.toolsAt(opened.url);
        parts.doorOpen(opened.url);
        taken = true;
        // What was cut off is found while turns are still held (as `follow` does), so that releasing them starts each
        // session's once: its recovery, or what waits for it.
        try {
          // (a connect another station took while this one was down let go first: connects/workspace.ts `fence`)
          if (inWorkspace) await fenceOf();
          if (inWorkspace) for (const a of along) await a.taken?.();
        } finally {
          connectsReady.resolve();
        }
        if (inWorkspace) hub.recover();
        hub.release("starting");
        if (inWorkspace) {
          await jobs.relaunch();
        } else if (cloud.removed()) {
          // Removed, and the station stopped before it stopped its jobs (or crashed): what still runs is ended now.
          await jobs.stopAll("the station was removed from its workspace");
        }
        // (due to become a rig when it stopped, before it had: now)
        if ((cloud.state?.rig_due?.length ?? 0) > 0) await follow();
      };
      yield* Effect.forkScoped(Effect.promise(() => start().catch((e) => {
        connectsReady.resolve();
        log.error("hub", "the agents' side did not start", { error: (e as Error).message });
        control.failed(`the agents' side did not start: ${(e as Error).message}`);
      })));


      // What the chats' people hear about while no client of theirs runs: pushed by the control plane.
      const notifier = new Notifier(store, readers, cloud, (notices, ws) => Effect.runPromise(plane.notify(notices, ws)), { now: () => hub.clock.currentTimeMillisUnsafe(), deadline: (login) => hub.logins?.deadline?.(login) ?? null });
      const billedCooldown = new BilledCooldown();
      // A profile's login over: the managers of each workspace it serves are told whose it is, to sign it in again.
      const profileLoginCooldown = new ProfileLoginCooldown();
      loginLost = ({ id, profile, station, restricted }) => {
        if (cloud.provider() !== "stillfail") return;
        const home = cloud.home();
        const workspaces = cloud.fullMemberships().map((m) => m.workspace).filter((ws) => allowedIn(profile, ws, home));
        const runtime = profile.runtime;
        const stationName = station ?? cloud.state?.name ?? "still.fail";
        notifier.notifyProfileLogin({ workspaces, profileId: id, profile: profile.name, runtimeTitle: runtime === undefined ? "" : runtimeTitle(runtime), stationName, at: hub.now(), ...(restricted ? { restricted: true } : {}) }, profileLoginCooldown);
      };
      loginBack = (id) => profileLoginCooldown.clear(id);
      hub.onBilledFallback = (info) => {
        const ws = info.workspace ?? cloud.home();
        if (ws === null || cloud.membership(ws) === null) return;
        const at = hub.now();
        if (!billedCooldown.take(ws, info.runtime, at)) return;
        const title = runtimeTitle(info.runtime);
        const stationName = cloud.membership(ws)?.name ?? cloud.state?.name ?? "still.fail";
        if (cloud.provider() === "stillfail") {
          notifier.notifyBilledFallback({ workspace: ws, runtime: info.runtime, runtimeTitle: title, profile: info.profile.name, at }, { cooled: true });
        }
        events.sendLive("billed-fallback", { runtime: info.runtime, runtimeTitle: title, profile: info.profile.name, stationName, at }, { managers: true, workspace: ws });
      };

      // What runs on a clock here (on the hub's): ended at the handover, below.
      const time = new Fibers("station", hub.clock);

      // Chats idle long enough go to the archive: looked at when the next one comes due, and every ten minutes for what
      // was idle but not done (a job up, unread, at a block) and is done since, or the setting changed.
      const stopArchiving = startAutoArchiveTimer(hub, time, readers);

      // Chats archived long enough keep only their history and the files sent in them: looked at when the next one
      // comes due, and every hour for the setting changed. Also backfills unfinished archive packs and cleans
      // rebuildable directories of idle unarchived sessions (each bounded per round).
      const emptying = async () => {
        let next: number | null = null;
        try {
          next = await expireArchived(hub, hub.now());
        } catch (error) {
          log.warn("hub", "emptying long-archived workspaces failed", { error: (error as Error).message });
        }
        await runArchiveUpkeepIfDue(hub, hub.now());
        const nowAfter = hub.now();
        const nextExpire = next === null ? Infinity : next - nowAfter;
        const nextUpkeep = Math.max(1_000, nextArchiveUpkeepAt(hub) - nowAfter);
        time.after(Math.min(3_600_000, nextExpire, nextUpkeep), emptying);
      };
      time.after(ARCHIVE_UPKEEP_STARTUP_GRACE_MS, emptying);

      // The station's own files held to their bounds (ops/storage.ts): its logs, runners gone, jobs' logs, other
      // stations' rooms, the database's log, caches.
      const upkeep = new Upkeep({
        data,
        clock: hub.clock,
        // (and the files of model servers' runners gone, kept apart, agents/model-servers.ts: none alive is ended here,
        // its manager's alone to end)
        runners: async (now) => [...(await sweepRunners(data, now, (info) => hub.endOrphan(info, now))), ...(await sweepRunners(data, now, undefined, modelRunnersDir(data)))],
        jobs: (now) => jobs.upkeep(now),
        pruneJobs: (now) => store.pruneExpiredJobs(now, { ttlMs: resolveJobsTtlMs() }),
        remote: (now, disk) => remote.upkeep(now, disk),
        checkpoint: () => readers.checkpointHard(),
        orphans: store,
        clonesActive: () => hub.clones.hasActive(),
        rawConfig: () => config.raw(),
      });
      upkeep.start();

      const diskTierListeners = new Set<(tier: DiskTier) => void>();
      const notifyDiskTier = (tier: DiskTier) => {
        for (const fn of diskTierListeners) {
          try {
            fn(tier);
          } catch (error) {
            log.warn("hub", "disk tier listener failed", { error: (error as Error).message });
          }
        }
      };

      // The disk of the station's data getting full: what is made again when asked for goes, then the mirrors of other
      // stations' tasks not in use; below low, runs a full pass across idle unarchived rebuildables, archived
      // workspaces, orphan UUID transcripts, and unreferenced shared clones (throttled to once per RELIEVE_FULL_EVERY_MS).
      const relieving = async () => {
        const free = () => diskFree(data).catch(() => Infinity);
        let tier: DiskTier = "ok";
        try {
          const now = hub.now();
          const disk = await diskOf(data).catch(() => null);
          tier = disk === null ? "ok" : diskTier(disk.free, disk.total);
          notifyDiskTier(tier);
          remote.setDiskTier(tier);
          const low = disk === null ? DISK_LOW_BYTES : diskLow(disk.total);
          if (tier !== "ok") {
            await upkeep.renewables(now, tier);
            if (tier === "low") {
              await remote.relieve(now, low, { recentMs: MIRROR_LOW_RECENT_MS, evictRooms: true });
            }
            await remote.relieve(now, disk === null ? DISK_LOW_BYTES : diskSoft(disk.total));
          }
          await relieveLowDiskFull(hub, free, low);
        } catch (error) {
          log.warn("hub", "making room on the disk failed", { error: (error as Error).message });
        }
        time.after(diskEvery(tier), relieving); // timer: a sample of this machine (its disk)
      };
      time.after(DISK_EVERY_MS, relieving); // timer: a sample of this machine (its disk)

      // What the Rust station's archiving left (the transcripts kept twice): once, when the devices have come back.
      time.after(180_000, () => cold.finishLegacyCopies().then(() => cold.segmentHistories()));

      // The archive review turned on, or given another model: the done chats no decision has answered are reviewed then,
      // not only the ones that end all_done from now on; and once after the start (the profiles' checks read by then).
      const reviewing = () => void reviewUndecided(hub).catch((error) => log.warn("hub", "reviewing done chats failed", { error: (error as Error).message }));
      let rule = hub.config().automaticDecisions.completion;
      const unlistenRule = config.listen(() => {
        const cfg = hub.config();
        const now = cfg.automaticDecisions.completion;
        const changed = now.enabled && (!rule.enabled || now.model !== rule.model);
        rule = now;
        if (changed) reviewing();
        sharing?.localActiveChanged();
        hub.drainCapQueue();
      });
      time.after(120_000, reviewing);

      // A drain (SIGUSR1), asked before a restart: said at once. Nothing need wait for the running turns: stopping hands
      // them over to the next start (their runtimes run on under their runners), and holding turns meanwhile kept
      // people's messages waiting for up to 10 minutes.
      control.on("drain", () => {
        log.info("station", "drained: running turns are handed over to the next start");
        const unsaid = tellInRun(join(run, "drained"), "idle\n");
        if (unsaid !== null) log.warn("station", "the drain was not written to run/drained", { error: unsaid.message });
        control.drained("idle");
      });

      // Stopping hands the sessions over, whether to the next process now (handover) or the next start: their runtimes
      // run on under their runners.
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (handing) return;
          handing = true;
          hub.hold("drain");
          const step = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
            const at = wall.now();
            try {
              return await f();
            } finally {
              const ms = wall.now() - at;
              if (ms >= SLOW_SHUTDOWN_STEP_MS) log.warn("station", "handover shutdown step was slow", { step: name, ms });
            }
          };
          stopArchiving();
          await step("postBlocks", () => postBlocks.close());
          await step("workspaceActivity", () => workspaceActivity.close());
          await step("sessionCounts", () => sessionCounts.close());
          await step("time", () => time.close());
          await step("upkeep", () => upkeep.close());
          await step("memorySync", () => memorySync.stop());
          if (sharing) await step("sharing", () => sharing.close());
          await step("xshare", () => xshare.close());
          unlistenRule();
          notifier.close();
          let doorClosed = false;
          const closeDoor = async () => {
            if (doorClosed) return;
            doorClosed = true;
            if (door) await step("door", () => door!.close(DOOR_CLOSE_MS));
            await step("managedMcp", () => managedMcp.close());
            await step("forwards", () => forwards.close());
            await step("workload", () => host.flushWorkload());
          };
          try {
            await step("handOver", () => hub.handOver(HANDOVER_SETTLE_MS, closeDoor));
          } catch (error) {
            log.warn("hub", "sessions not handed over; detaching runners for cold takeup", { error: (error as Error).message });
            await closeDoor();
            await step("hubAbandon", () => hub.abandonHandover());
          }
          // (let go of, not ended: the sessions handed over are on them still, and the next station takes them up)
          await step("modelServers", () => modelServers.close());
          await step("jobs", () => jobs.shutdown());
          await step("updates", () => updates.close());
          await step("accounts", () => accounts.close());
          for (const stop of unlistenOverview) stop();
          if (existsSync(join(run, "hub.json"))) {
            try {
              if (JSON.parse(readFileSync(join(run, "hub.json"), "utf8")).pid === process.pid) rmSync(join(run, "hub.json"), { force: true });
            } catch {}
          }
        }),
      );
      const self = Agents.of({ pageOf, pages, previousGone: previous, takenUp: takenUp.promise, cardOutcomes, hub, jobs, remote, mcp, managedMcp, config, updates, accounts, sharing: sharing!, memory: memorySync, xshare, peers, forwards, overview: view, surfaces: (chats) => void surfaceChats.push(chats), connects: (more) => void moreConnects.push(more), receive: (connect, event) => receive(connect, event), route: (f) => void (receive = f), nameBook: (kind, book) => void nameBooks.set(kind, book), nameBooks, heldBy: (ws, kind, own, hubOnly) => connectHeld(ws, kind, own, hubOnly), connectHeld: (f) => void (connectHeld = f), connectKind: (kind, view) => void connectKinds.set(kind, view), connectKinds, retireConnects: null, connectsReady: connectsReady.promise, workspaceConnects: null, connectsFence: null, feishuMoves: null, along: (a) => void along.push(a), taken: () => taken, bound, cloud, net, helperFiles, onDiskTier: (fn) => { diskTierListeners.add(fn); return () => void diskTierListeners.delete(fn); }, place: () => { const s = place(); return s ? { origin: s.origin, workspace: s.workspace, station: s.station, name: s.name } : null; } });
      fenceOf = () => self.connectsFence;
      directoryOf = (ws) => self.workspaceConnects?.directoryView(ws) ?? [];
      // The admin API asks for the agents' side as a request comes (services.ts AgentsSide); its routes are a part.
      const agentsSide = yield* AgentsSide;
      agentsSide.current = self;
      if (agentsSide.keptSends) hub.attachKeptSends(agentsSide.keptSends.exportFn, agentsSide.keptSends.restoreFn);
      // And what the mesh asks of it (services.ts MeshSide).
      // (asked across workspaces: a station a chat is shared with, or an account pool's host or target)
      meshSide.outside = outside;
      meshSide.forwarded = (port) => forwards.forwarded(port);
      meshSide.runtimes = () => hub.config().profiles.flatMap((p) => p.runtimes);
      parts.routes(agentsRoutes(self, { store, events }));
      return self;
    }),
  );
