// The still.fail station, in TypeScript. This file is the composition root: every part is a layer
// made here and given what it needs (src/services.ts); nothing registers itself anywhere. Stopping the station is
// interrupting it: every part's scope closes, and with it what it opened. Commands as the Rust station takes them:
//
//   run --app DIR [--port N] [--data DIR] [--with-parent] [--launcher-fds a,b,c]
//   enroll <cloud> <token> [--provider stillfail|comma] [--lock HASH] [--rig HASH] [--join | --stay] [--data DIR]   status [--data DIR]   id [--data DIR]
//   channel [stable|beta] [--app DIR] [--data DIR]   update [--beta|--stable] --app DIR [--data DIR]
//   lock status|reset [--workspace ID] [--data DIR]
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { PerformanceObserver, monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { Effect, Fiber, Layer, SubscriptionRef } from "effect";
import { enroll, id, isRig, joinWorkspace, lockCommand, staysIn, status } from "./cli.ts";
import { readState } from "./cloud/state.ts";
import { loadKey } from "./cloud/key.ts";
import { shortCode } from "../../shared/lock.ts";
import { MeshLive } from "./mesh/mesh.ts";
import { AwakeLive } from "./ops/awake.ts";
import { AgentsLive } from "./sessions/agents.ts";
import { Browser } from "./browser/service.ts";
import { dataDir, flag, ownData, positionals, tellInRun } from "./ops/files.ts";
import { setStationLang, stationLang, tr } from "./ops/i18n.ts";
import { SLEEP_EXIT, type Control, launcher, sleepAction } from "./ops/launcher.ts";
import { HELD, heldBy } from "./ops/held.ts";
import { hearLines, log } from "./ops/log.ts";
import { exitWords, recordNodeCrash, reportLauncherEvents, reportNodeCrash } from "./ops/launcher-events.ts";
import { stationLog } from "./ops/log-export.ts";
import { Forewarn, lookAt } from "./ops/forewarn.ts";
import { pressureNow, pressureSince } from "./ops/pressure.ts";
import { ConfigFile } from "./ops/config.ts";
import { InvalidJsonFile } from "./ops/json-file.ts";
import { answer, langOfBrowser } from "./ops/loopback.ts";
import { ownPorts } from "./ops/own.ts";
import { version } from "./ops/version.ts";
import { AdminApi, AgentsSide, AdminHost, CheckpointsLive, ControlPlane, DeviceSources, Events, Grants, Helper, HelperFolders, Key, MeshNative, MeshSide, Own, Parts, Paths, Peers, Previous, Readers, ReadersAndStore, RigSide, ScreenRegistry, StationConfig, StationDrive, StationPacked, Up } from "./services.ts";
import { VaultLive } from "./vault/module.ts";
import { PasswordsLive } from "./passwords/module.ts";
import { AdbLive } from "./adb/module.ts";
import { TerminalsLive } from "./terminals/module.ts";
import { BrowserLive } from "./browser/module.ts";
import { LinksLive } from "./links/module.ts";
import { FeaturesLive } from "./features.ts";
import { FeedbackLive } from "./feedback/module.ts";
import { AgentHomeLive } from "./agenthome/module.ts";
import { LoginsLive } from "./logins/module.ts";
import { GitIdentityLive } from "./git-identity/module.ts";
import { DriveTransfersLive } from "./drive/module.ts";
import { UsageLive } from "./usage/module.ts";
import { ElevationLive } from "./elevation/module.ts";
import { ScreenServiceLive } from "./screens/service-module.ts";
import { ResourcesLive } from "./resources/module.ts";
import { SearchLive } from "./search/module.ts";
import { SlackLive } from "./slack/module.ts";
import { FeishuLive } from "./feishu/module.ts";
import { CommaLive } from "./comma/module.ts";
import { GroupLive } from "./group/module.ts";
import { WeixinLive } from "./weixin/module.ts";
import { TelegramLive } from "./telegram/module.ts";
import { WorkspaceConnectsLive } from "./connects/workspace.ts";
import { ModelsLive } from "./models/module.ts";
import { CopiesLive } from "./replica/module.ts";
import { MovesLive } from "./move/live.ts";
import { takeBackSoon } from "./replica/restore.ts";
import { PROVIDERS, type Provider } from "./cloud/provider.ts";
import { wall } from "./ops/fibers.ts";
import { protectSelfOomScore } from "./jobs/linux-cgroup.ts";
import { agentScopes } from "./jobs/agent-scope.ts";
import {
  LOOP_LAG_RESOLUTION_MS,
  PEER_PROBE_HEARTBEAT_MS,
  PEER_PROBE_MIN_INTERVAL_MS,
  PEER_PROBE_TIMEOUT_MS,
  computeMeshReachable,
  loopLagFromHistogram,
  pickProbeTargets,
  takingOver,
  writeHealth,
  type LoopLag,
  type PeerProbe,
  type ProbeCandidate,
} from "./ops/health.ts";
import { answerCpuProfileRequests, cpuProfileCommand, parseCpuProfileSeconds } from "./ops/cpu-profile.ts";
import { answerHeapRequests, heapCommand } from "./ops/heap.ts";
import { timeFiles, timeProcesses } from "./ops/file-waits.ts";
import { longestWaits } from "./ops/waits.ts";
import { takeQueries } from "./store/timed.ts";
import { platform } from "./platform/index.ts";
import { MbProcess } from "./read/mb-reader.ts";
import { readerTelemetry } from "./read/reader-telemetry.ts";
import { keepRunnerIn } from "./platform/processes.ts";
import { becomeOther } from "./ops/restart.ts";
import { MixedRigLive, RigLive, RigMeshLive } from "./rig/main.ts";
import { RigsLive } from "./rigs/module.ts";
import { DevicesLive } from "./devices/module.ts";
import { StatusLive } from "./api/status.ts";

// What reads HOME (the machine's logins, its transcripts) finds the user's home there, where the machine names it
// otherwise (Windows: USERPROFILE).
if (!process.env.HOME && platform.home(process.env)) process.env.HOME = platform.home(process.env);
// An adb server anything here starts (a chat's grant's, one an agent's command brings up) connects by itself to no phone
// it finds on the network: with this machine's key a phone lent to one chat would be in them all.
process.env.ADB_MDNS_AUTO_CONNECT = "0";
// The launcher's malloc setting (native/launcher/src/run.rs) is this process's: read by malloc as it started, it goes
// no further, to the agents and their tools.
delete process.env.MallocSpaceEfficient;
// Node tries a host's addresses one after another and gives up on each after this long, not keeping it going while the
// next is tried: its 250 ms is less than a connect over a slow line takes (a Tailscale exit across an ocean, IPv6 not
// reached), so every address failed and the station never reached still.fail cloud (user's 128, 2026-11-03). A
// family that is not there fails at once anyway; this only waits longer on one that says nothing. For the presence
// socket and every fetch alike, which take this default.
setDefaultAutoSelectFamilyAttemptTimeout(2_000);

const args = process.argv.slice(2);
const data = dataDir(args);
const command =
  (args[0] === "-C" && args[2] === "worktree") || (args[0]?.startsWith("-C") && args[0].length > 2 && args[1] === "worktree")
    ? "worktree"
    : args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && args[i - 1] !== "--with-parent"));
/// Flags that take a value: what follows them is no command's argument.
const VALUED = ["--data", "--provider", "--lock", "--rig", "--workspace", "--person", "--token-file"];
/// How often the main thread's longest hold is looked at, and from how long a hold is said.
const HELD_EVERY_MS = 10_000;
const HELD_MS = 1_000;

// What it says on this machine is in the station's language (config.json `language`).
try {
  const config = process.env.STILLFAIL_CONFIG || join(data, "config.json");
  setStationLang(JSON.parse(readFileSync(config, "utf8")).language);
} catch {}

function usage(): never {
  console.error("usage: stillfail-station run --app DIR [--port N] [--data DIR] | enroll <cloud> <token> [--provider stillfail|comma] [--lock HASH] [--rig HASH] [--join | --stay] | status | id | channel [stable|beta] | update [--beta|--stable] --app DIR | lock status | lock reset [--workspace ID | --person ACCOUNT] | heap | cpu-profile [seconds]");
  process.exit(2);
}

/// The loopback port (src/ops/loopback.ts): old page links sent on to still.fail cloud, `/healthz`. The port it got is
/// written to <data>/run/ports.json.
const Loopback = (control: Control) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const up = yield* Up;
      const cloud = yield* ControlPlane;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const server = createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://station");
            const s = cloud.state.state;
            const place = s ? { origin: s.origin, workspace: s.workspace, workspace_name: s.workspace_name, station: s.station, removed_at: s.removed_at } : null;
            const reply = answer(url.pathname, url.search ? url.search.slice(1) : null, SubscriptionRef.getUnsafe(up), place, langOfBrowser(req.headers));
            res.writeHead(reply.status, reply.headers).end(reply.body);
          });
          server.on("listening", () => {
            const port = (server.address() as AddressInfo).port;
            // Behind the launcher's entrance, the launcher's port is the one there is (the launcher wrote it too).
            const shown = control.ports?.admin ?? port;
            ownPorts.add(port).add(shown);
            const unsaid = tellInRun(join(data, "run", "ports.json"), `{"admin":${shown}}\n`);
            if (unsaid !== null) log.warn("station", "the loopback port was not written to run/ports.json", { error: unsaid.message });
            control.serving("admin", port);
            log.info("station", "loopback port listening (old /admin links go to still.fail cloud)", { port: shown });
          });
          if (control.loopbackFd !== undefined) server.listen({ fd: control.loopbackFd });
          else if (control.ports) server.listen(0, "127.0.0.1");
          else {
            // On its own (no launcher): 4760 on the machine's own data directory, or a free port when that is taken
            // (or another data directory) and none was named (local.rs).
            const named = flag(args, "--port");
            server.on("error", (e: NodeJS.ErrnoException) => {
              if (e.code === "EADDRINUSE" && !named) server.listen(0, "127.0.0.1");
              else log.error("station", "the loopback port is not had", { error: e.message });
            });
            server.listen(Number(named ?? (ownData(data) ? 4760 : 0)), "127.0.0.1");
          }
          return server;
        }),
        (server) => Effect.sync(() => server.close()),
      );
    }),
  );

/// A station's process whose machine is a rig now (made one in the app: sessions/agents.ts; or enrolled as one from
/// another process, `enroll --rig`) gives way to the rig's: its launcher asked to hand over, so its connections end
/// as a restart's do (a station that asks it next reaches the new process, not one gone without a word); with no
/// launcher, it ends for whoever started it to start it again.
const BecameRig = Layer.effectDiscard(
  Effect.gen(function* () {
    const cloud = (yield* ControlPlane).state;
    const { data } = yield* Paths;
    let asked = false;
    yield* Effect.acquireRelease(
      Effect.sync(() => cloud.listen(() => {
        if (!cloud.isRigOnly() || asked) return;
        asked = true;
        log.warn("station", "this machine is a rig now: the station's process gives way to the rig's");
        becomeOther(data);
      })),
      (off) => Effect.sync(off),
    );
  }),
);

function run() {
  const app = flag(args, "--app");
  if (!app) usage();
  // On its own (no launcher took the data directory's lock for it): refused where a station runs it already, as the
  // launcher refuses (ops/held.ts).
  if (!flag(args, "--launcher-fds") && !flag(args, "--launcher-pipe") && heldBy(data) !== null) {
    console.error(tr(stationLang(), "station.cli.held", { dir: data }));
    process.exit(HELD);
  }
  // Read the essential files before telling the launcher this process is ready. In particular, do not start with
  // defaults when another program has made config.json unreadable.
  const settings = new ConfigFile(data);
  settings.watch();
  // A rig-only station (tasks-only in every workspace): read once as it starts (`rigStation` below); mixed mode
  // (at least one full workspace) runs `station` with `Rig` mounted beside `AgentsLive`.
  const asRig = isRig(data);
  const control = launcher(args);
  // What brings the process down said in its log first: an exception nobody caught, or a promise's rejection nobody
  // handled, which Node ends the process with as well (a monitor, so it still ends as it did). The log's upload has no
  // time to send it before the process ends, so the first cause is kept in <data>/run/node-crash.json as well, and the
  // next station says it (ops/launcher-events.ts `reportNodeCrash`).
  let crashRecorded = false;
  const recordCrash = (origin: string, error: string) => {
    if (crashRecorded) return;
    crashRecorded = true;
    recordNodeCrash(data, { origin, error, version: version() });
  };
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    log.error("station", origin === "unhandledRejection" ? "unhandled rejection" : "uncaught exception", { error: message });
    recordCrash(origin, message);
  });
  // Runners (agents', jobs') from copies under the data directory on Windows, out of reach of the app's installer.
  keepRunnerIn(join(data, "run", "bin"));
  // Linux: the station less likely taken by the OOM killer than what its agents run (jobs/linux-cgroup.ts).
  void protectSelfOomScore();
  // Linux: what it starts for its agents in cgroup scopes of their own where config.json says so (jobs/agent-scope.ts),
  // read at each start; probed now, off the way.
  agentScopes.configure({ enabled: () => settings.raw()?.agentCgroup === true });
  void agentScopes.probe();
  // The station's id as cloud.json says it, held here: read once before the station serves, then as the control plane's
  // state says it changed (`main`). Read from the disk at each of the log's batches (every 5 s), a file of 3 KB held the
  // main thread a second at a time on a station whose disk was kept busy (2026-11-02).
  let stationKey: string | null = null;
  try {
    stationKey = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8")).station ?? null; // sync: before it serves
  } catch {}
  const stationId = () => stationKey;
  // Every line to still.fail, scrubbed, unless config.json turns it off (telemetry.logs: false); sent once the mesh is up.
  stationLog.configure({
    enabled: () => settings.raw()?.telemetry?.logs !== false, station: stationId, version,
    os: platform.buildOs ?? platform.os, arch: process.arch, runtime: "nodejs", role: asRig ? "rig" : "station",
  });
  hearLines((line) => stationLog.add(line));
  // A lost station's chats brought here to take back (replica/restore.ts): put in before the store opens.
  const beforeStore = () => takeBackSoon(data, join(data, "stillfail.db"), wall.now()).then(
    (restored) => { if (restored !== null) log.info("copies", "a lost station's chats taken back", { station: restored.origin, from: restored.from }); },
    (e: Error) => log.error("copies", "a lost station's chats not taken back", { error: e.message }),
  );
  const onHubSleep = sleepAction(control, () => stop("sleep approved by the hub", SLEEP_EXIT));
  const paths = Layer.succeed(Paths)({ data, app, beforeStore, onHubSleep, ...(control.restartFront ? { restartFront: control.restartFront } : {}) });
  // still.fail Helper, one for the screens and the drive, and one look at its grants.
  const configLayer = StationPacked.layer.pipe(Layer.provideMerge(StationConfig.layer));
  const base = Layer.mergeAll(Key.layer, ReadersAndStore, MeshNative.layer, Up.layer, ScreenRegistry.layer.pipe(Layer.provideMerge(Grants.layer), Layer.provideMerge(Helper.layer))).pipe(Layer.provideMerge(configLayer), Layer.provideMerge(Previous.layer), Layer.provideMerge(paths));
  const parts = ControlPlane.layer.pipe(Layer.provideMerge(base));
  // A rig (a station that only runs tasks: cloud.json's `rig`, written by `enroll --rig`) is another program of the same release: of a station's
  // parts only what another station asks of it (rig/main.ts). What a machine is, is read once, as it starts; enrolled
  // as the other meanwhile, the process ends and the launcher starts it again as that.
  const rigStation = Layer.mergeAll(RigMeshLive, Loopback(control), AwakeLive, CheckpointsLive).pipe(
    Layer.provideMerge(RigLive(control)),
    Layer.provideMerge(RigSide.layer),
    Layer.provideMerge(AdminHost.layer),
    Layer.provideMerge(Peers.layer),
    Layer.provideMerge(MeshSide.layer),
    Layer.provideMerge(Parts.layer),
    Layer.provideMerge(parts),
  );
  const station = Layer.mergeAll(MeshLive, Loopback(control), StatusLive, AwakeLive, CheckpointsLive, BecameRig).pipe(
    // The station's parts in its own process (parts.ts), made before the mesh answers anyone: each says what it adds.
    Layer.provideMerge(Layer.mergeAll(VaultLive, PasswordsLive, AdbLive, BrowserLive, LinksLive, FeedbackLive, AgentHomeLive, LoginsLive, GitIdentityLive, DriveTransfersLive, UsageLive, ElevationLive, ScreenServiceLive, ResourcesLive, SearchLive, SlackLive, FeishuLive, CommaLive, GroupLive, WeixinLive, TelegramLive, WorkspaceConnectsLive, ModelsLive, RigsLive, MixedRigLive, DevicesLive, CopiesLive, MovesLive, TerminalsLive, FeaturesLive)),
    Layer.provideMerge(AdminApi.layer),
    Layer.provideMerge(AgentsLive(control)),
    Layer.provideMerge(RigSide.layer),
    // The drive, the admin API's: the platform's, before the agents.
    Layer.provideMerge(StationDrive.layer),
    Layer.provideMerge(HelperFolders.layer),
    Layer.provideMerge(Events.layer),
    Layer.provideMerge(AdminHost.layer),
    // The station's browser, its tabs screens.
    Layer.provideMerge(Browser.layer),
    // config.json, what is the station's own, and the process before this one: the platform's, for every part.
    Layer.provideMerge(Own.layer),
    // The requests between the stations of the workspace (mesh/bus.ts): the mesh attaches them, the parts answer.
    Layer.provideMerge(Peers.layer),
    // What the mesh and the agents' side share, each filling in its own (services.ts MeshSide).
    Layer.provideMerge(MeshSide.layer),
    // Where devices come from besides the whole stations' (services.ts DeviceSources): the rigs' and phones' parts.
    Layer.provideMerge(DeviceSources.layer),
    Layer.provideMerge(Parts.layer),
    // The agents' side, once made (the admin API asks for it as a request comes).
    Layer.provideMerge(AgentsSide.layer),
    Layer.provideMerge(parts),
  );
  // What the parts hold only in memory (the vault's grants), carried over to the next process at a handover.
  let carry = async () => {};
  // Presence retires first as the station stops or hands over: its presence socket ends at once (presence.ts), while
  // the carry and the parts' drains take seconds and the next process connects with the same key; a socket of this
  // one's then replaced the next one's at the cloud, three in a row read as another station on the key. `Up` stays
  // true so mesh and hub requests keep being answered until the fiber stops. Handing over, presence.json is the next
  // process's from then on.
  let retire = (_handover: boolean) => {};
  // Said to the parts as the station hands over (services.ts MeshSide `handingOver`), before its fiber is interrupted.
  let markHandover = () => {};
  // Said of this process in <data>/run/health.json (ops/health.ts) until it stops or hands over: what the next one says
  // from then on.
  let healthSaid = true;
  // The samples' timers (one says the heartbeat), stopped as the process stops.
  const timers: (() => void)[] = [];
  const running = Effect.gen(function* () {
    const up = yield* Up;
    yield* SubscriptionRef.set(up, true);
    const stationParts = yield* Parts;
    const plane = yield* ControlPlane;
    retire = (handover) => plane.retirePresence(handover);
    const meshSide = yield* MeshSide;
    markHandover = () => { meshSide.handingOver = true; };
    stationKey = plane.state.state?.station ?? null;
    plane.state.listen((s) => void (stationKey = s?.station ?? null));
    control.carried((what) => stationParts.takeUp(what));
    carry = async () => control.carry(await stationParts.carried());
    // How this process is (ops/health.ts), said now (before it is ready: a handover's new process says it before the
    // one before stops saying it), with each sample of its thread, and as the cloud is heard or not.
    const mesh = yield* MeshNative;
    const peers = yield* Peers;
    let heldMs = 0;
    let lastLoopLag: LoopLag | null = null;
    let lastPeerProbe: PeerProbe | null = null;
    let probeInFlight = false;
    let lastProbeAt = 0;
    let probeCursor = 0;
    let lastOpenFds: number | null = null;
    let online = plane.state.reached;
    let lastFront = mesh.frontLink?.() ?? ("direct" as const);
    let lastFrontAttached = peers.isAttached() && lastFront !== "reconnecting";
    let healthWritten: Promise<void> = Promise.resolve();
    const sayHealth = () => {
      if (!healthSaid) return;
      const front = mesh.frontLink?.() ?? ("direct" as const);
      const frontAttached = peers.isAttached() && front !== "reconnecting";
      const relayConflict = mesh.relayConflict?.() === true;
      const meshReachable = computeMeshReachable({ front, frontAttached, relayConflict, peerProbe: lastPeerProbe });
      const health = {
        pid: process.pid,
        updatedAt: wall.now(),
        heldMaxMs: Math.round(heldMs),
        front,
        presenceOnline: plane.state.reached,
        frontAttached,
        meshReachable,
        ...(lastLoopLag !== null ? { loopLag: lastLoopLag } : {}),
        ...(lastPeerProbe !== null ? { peerProbe: lastPeerProbe } : {}),
        relayConflict,
        rssBytes: process.memoryUsage.rss(),
        ...(lastOpenFds !== null ? { openFds: lastOpenFds } : {}),
      };
      healthWritten = healthWritten.then(() => writeHealth(data, health)).catch((e: Error) => log.warn("station", "health.json not written", { error: e.message }));
    };
    const runPeerProbe = async (reason: "attach" | "front" | "online" | "heartbeat") => {
      if (!healthSaid || probeInFlight || !peers.isAttached()) return;
      const front = mesh.frontLink?.() ?? ("direct" as const);
      if (front === "reconnecting") return;
      const now = wall.now();
      if (!(reason === "attach" && lastProbeAt === 0) && lastProbeAt > 0 && now - lastProbeAt < PEER_PROBE_MIN_INTERVAL_MS) return;
      const liveIds = new Set(peers.rtts().map((r) => r.key));
      const candidates: ProbeCandidate[] = [];
      for (const m of plane.state.memberships()) {
        if (!m.home) continue;
        for (const p of m.peers ?? []) {
          if (typeof p?.id === "string" && p.id.length > 0) {
            candidates.push({
              id: p.id,
              workspace: m.workspace,
              home: m.home,
              ...(typeof p.online === "boolean" ? { online: p.online } : {}),
              live: liveIds.has(p.id),
            });
          }
        }
      }
      const { targets, total } = pickProbeTargets(
        candidates,
        stationKey,
        probeCursor,
        2,
        (id, ws) => peers.cameHere(id, ws),
      );
      if (targets.length === 0) {
        lastProbeAt = now;
        return;
      }
      probeInFlight = true;
      lastProbeAt = now;
      probeCursor = (probeCursor + 1) % total;
      try {
        let lastErr = "";
        let lastTarget = targets[0]!;
        for (const target of targets) {
          lastTarget = target;
          const t0 = wall.now();
          try {
            await wall.within(
              PEER_PROBE_TIMEOUT_MS,
              peers.ask(target.id, { method: "describe", workspace: target.workspace }),
              "peer describe timed out",
            );
            lastPeerProbe = {
              ok: true,
              checkedAt: wall.now(),
              peer: target.id,
              rttMs: Math.max(0, wall.now() - t0),
            };
            sayHealth();
            return;
          } catch (e) {
            lastErr = (e as Error)?.message ?? String(e);
          }
        }
        lastPeerProbe = {
          ok: false,
          checkedAt: wall.now(),
          peer: lastTarget.id,
          error: lastErr.slice(0, 160),
        };
        sayHealth();
      } finally {
        probeInFlight = false;
      }
    };
    sayHealth();
    peers.whenAttached(() => {
      lastFront = mesh.frontLink?.() ?? ("direct" as const);
      lastFrontAttached = peers.isAttached() && lastFront !== "reconnecting";
      sayHealth();
      void runPeerProbe("attach");
    });
    plane.state.listen(() => {
      const becameOnline = plane.state.reached && !online;
      if (plane.state.reached !== online) {
        online = plane.state.reached;
        sayHealth();
      }
      if (becameOnline && (lastPeerProbe === null || !lastPeerProbe.ok)) {
        void runPeerProbe("online");
      }
    });
    const readers = yield* Readers;
    yield* Effect.promise(() => readers.waitWarm(2000));
    control.ready(version());
    takingOver((yield* Previous).gone, sayHealth);
    log.info("station", asRig ? "rig up" : "station up", { version: version(), data });
    // What the launcher did to recover while none was up (lifecycle.rs `record`): said in this log, once.
    void reportLauncherEvents(data).catch(() => {});
    // What ended the process before this one, if it was a fatal error (`recordCrash` above): said in this log, once.
    void reportNodeCrash(data).catch(() => {});
    // Where the memory goes, in MB: the main thread's (and resident), and each reader's heap. Every ten minutes, or
    // every ten seconds with STILLFAIL_MEMLOG (for measuring).
    // `stillfail heap`: a snapshot of this thread's heap, asked for from the command line.
    answerHeapRequests(data);
    // `stillfail cpu-profile [seconds]`: a V8 CPU profile of this thread, asked for from the command line.
    timers.push(answerCpuProfileRequests(data));
    // The main thread held (a query of seconds, a long parse): said as it is let go, with how long (`heldMs`, the
    // longest one hold of the window). Every device's requests wait meanwhile. What may have held it is said two ways,
    // never to be added up against `heldMs`:
    // - the longest single wait of each kind in the window (`longestQueryMs`, `longestFileMs`, `longestProcessMs`,
    //   `gcLongestMs`): one of these as long as the hold was that hold, or in it;
    // - all of the window's (`window*`, over `windowMs`, some 10 s): the process's CPU (all its threads') and this
    //   thread's own, its garbage collected, pages of its memory read back from the disk, the times the system took its
    //   CPUs from it (`windowSwitches`: another process's work wanted them), its synchronous calls of node:fs and its
    //   statements (store/timed.ts) and the processes it waited on (ops/file-waits.ts), many short ones as much as a
    //   long one, with the longest by who made them.
    // - on Linux, what the machine went short of in the window (ops/pressure.ts `pressureSince`): the ms its tasks waited
    //   for a CPU or on memory, and the allocations it stalled to compact or reclaim memory.
    // Its own CPU near `heldMs` is work of its own; neither that nor a wait near it: it was not given a CPU (the machine's
    // waits say so), or waited on what is timed nowhere.
    // What runs out on this machine said before it does (ops/forewarn.ts), looked at with each sample.
    const forewarn = new Forewarn();
    const forewarned = () => void lookAt(data, mesh.relayConflict?.() === true).then((l) => {
      if (l.openFds !== null) lastOpenFds = l.openFds;
      for (const w of forewarn.look(l, wall.now())) log.warn(w.at, w.message, w.fields);
    }, () => {});
    const files = timeFiles();
    const processes = timeProcesses();
    const held = monitorEventLoopDelay({ resolution: LOOP_LAG_RESOLUTION_MS });
    held.enable();
    const gc = { ms: 0, longest: 0 };
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        gc.ms += e.duration;
        gc.longest = Math.max(gc.longest, e.duration);
      }
    }).observe({ entryTypes: ["gc"] });
    let cpu = process.cpuUsage();
    let ownCpu = process.threadCpuUsage();
    let usage = process.resourceUsage();
    let sampled = wall.now();
    // (read off the thread at each sample, the one before the window's start)
    let pressure = pressureNow();
    timers.push(wall.every(HELD_EVERY_MS, () => { // timer: a sample of this thread
      // Its loop runs: said to the launcher, which ends a process that says nothing for long (lifecycle.rs heartbeat).
      control.heartbeat();
      const now = wall.now();
      const ms = held.max > 0 ? held.max / 1e6 : 0;
      heldMs = ms;
      lastLoopLag = loopLagFromHistogram(held, now - sampled);
      const curFront = mesh.frontLink?.() ?? ("direct" as const);
      const curFrontAttached = peers.isAttached() && curFront !== "reconnecting";
      const frontChanged = curFront !== lastFront || curFrontAttached !== lastFrontAttached;
      lastFront = curFront;
      lastFrontAttached = curFrontAttached;
      sayHealth();
      if (frontChanged && curFrontAttached) {
        void runPeerProbe("front");
      } else if (curFrontAttached && (lastProbeAt === 0 || now - lastProbeAt >= PEER_PROBE_HEARTBEAT_MS)) {
        // timer: low-frequency mesh peer describe heartbeat (5m)
        void runPeerProbe("heartbeat");
      }
      forewarned();
      const used = process.cpuUsage(cpu);
      const own = process.threadCpuUsage(ownCpu);
      const nowUsage = process.resourceUsage();
      const waited = files.take();
      const spawned = processes.take();
      const queried = takeQueries();
      const before = pressure;
      pressure = pressureNow();
      if (ms >= HELD_MS) {
        const fields = {
          heldMs: Math.round(ms),
          longestQueryMs: Math.round(queried.longest), longestFileMs: Math.round(waited.longest), longestProcessMs: Math.round(spawned.longest), gcLongestMs: Math.round(gc.longest),
          windowMs: now - sampled,
          windowCpuMs: Math.round((used.user + used.system) / 1000), windowThreadCpuMs: Math.round((own.user + own.system) / 1000),
          windowGcMs: Math.round(gc.ms), windowPageFaults: nowUsage.majorPageFault - usage.majorPageFault,
          windowSwitches: nowUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
          windowFilesMs: Math.round(waited.ms), windowFiles: waited.calls, ...(waited.by.size > 0 ? { waitedOn: longestWaits(waited) } : {}),
          windowQueriesMs: Math.round(queried.ms), windowQueries: queried.calls, ...(queried.by.size > 0 ? { queriedBy: longestWaits(queried) } : {}),
          windowProcessesMs: Math.round(spawned.ms), windowProcesses: spawned.calls, ...(spawned.by.size > 0 ? { spawnedBy: longestWaits(spawned) } : {}),
        };
        void Promise.all([before, pressure]).then(([a, b]) => log.warn("station", "the main thread was held", { ...fields, ...pressureSince(a, b) }));
      }
      held.reset();
      cpu = process.cpuUsage();
      ownCpu = process.threadCpuUsage();
      usage = nowUsage;
      sampled = now;
      gc.ms = 0;
      gc.longest = 0;
    }));
    // With how the process is (as health.json says it) and what ops/forewarn.ts looks at: its descriptors, the data
    // directory's disk and the database's log.
    let rssInFlight: Promise<ReturnType<typeof readerTelemetry.lastRss>> | null = null;
    const rssNow = () => {
      const live = MbProcess.live();
      if (live.length === 0) return Promise.resolve(readerTelemetry.recordRssSnapshot(null, live, wall.now()));
      const now = wall.now();
      if (readerTelemetry.lastRssAgeMs(now) <= 60_000) return Promise.resolve(readerTelemetry.lastRss());
      if (rssInFlight !== null) return rssInFlight;
      rssInFlight = platform.processTable(false)
        .catch(() => null)
        .then((table) => readerTelemetry.recordRssSnapshot(table, MbProcess.live(), wall.now()))
        .finally(() => { rssInFlight = null; });
      return rssInFlight;
    };
    timers.push(wall.every(process.env.STILLFAIL_MEMLOG ? 10_000 : 600_000, () => {
      const m = process.memoryUsage();
      const mb = (v: number) => Math.round(v / 1048576);
      void Promise.all([readers.heaps(), lookAt(data, mesh.relayConflict?.() === true), rssNow()]).then(([heaps, l, rss]) => {
        log.info("memory", "now", {
          ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, mb(v)])), readers: heaps.map(mb),
          rssMb: mb(m.rss), ...(l.openFds !== null ? { openFds: l.openFds } : {}),
          front: mesh.frontLink?.() ?? "direct", presenceOnline: plane.state.reached, relayConflict: l.relayConflict,
          ...(l.diskFree !== null && l.diskTotal !== null ? { diskFreeMb: mb(l.diskFree), diskTotalMb: mb(l.diskTotal) } : {}),
          walBytes: l.walBytes,
          ...(rss.pionRssBytes !== null ? { pionRssMb: mb(rss.pionRssBytes) } : {}),
          pionProcs: rss.pionProcs,
        });
      });
    }));
    const telemetryMs = Math.max(1_000, Number(process.env.STILLFAIL_TELEMETRY_MS) || 600_000);
    timers.push(wall.every(telemetryMs, () => { // timer: a sample of this machine (reader engine telemetry summary)
      void rssNow().then(() => {
        for (const summary of readerTelemetry.flushWindow(wall.now())) {
          log.info("readers", "engine summary", summary);
        }
      });
    }));
    return yield* Effect.never;
  });
  const main = asRig ? running.pipe(Effect.provide(rigStation)) : running.pipe(Effect.provide(station));
  const fiber = Effect.runFork(main);

  let stopping = false;
  function stop(why: string, exitCode = 0) {
    if (stopping) return;
    stopping = true;
    healthSaid = false;
    // No more heartbeats or samples while it stops: the launcher may have closed the channel already.
    timers.splice(0).forEach((stopTimer) => stopTimer());
    log.info("station", "stopping", { why });
    process.exitCode = exitCode;
    retire(false);
    Effect.runFork(Fiber.interrupt(fiber)).addObserver(() => void stationLog.shutdown().finally(() => process.exit()));
  }
  control.on("stop", () => stop("asked to stop"));
  control.on("handover", () => {
    retire(true);
    markHandover();
    // (what the parts carry is given first: some is asked of the sessions' program, which answers at once)
    void (stopping ? Promise.resolve() : carry().catch((error) => log.warn("station", "nothing carried over", { error: (error as Error).message }))).then(() => stop("handed over to the next station process"));
  });
  fiber.addObserver((exit) => {
    if (!stopping) {
      // (with the defect's stack: which fiber it was)
      const message = exitWords(exit);
      log.error("station", "the station stopped by itself", { exit: message });
      recordCrash("fiberExit", message);
      process.exit(1);
    }
  });
}

async function commandMain() {
if (command === "run") {
  run();
  return;
}
// A command of the command line: nothing else holds the loop while it waits (wall.hold).
const held = wall.hold();
try {
switch (command) {
  case "enroll": {
    const [, origin, suppliedToken] = positionals(args, VALUED);
    const tokenFile = flag(args, "--token-file");
    if (suppliedToken && tokenFile !== undefined) usage();
    const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : suppliedToken; // sync: the enrollment command before the station starts
    const provider = (flag(args, "--provider") ?? "stillfail") as Provider;
    const lock = flag(args, "--lock");
    // A rig (a station that only runs tasks): its person's own lock's hash, which the command that adds it names.
    const rig = flag(args, "--rig");
    if (!origin || !token || !PROVIDERS.includes(provider) || (lock !== undefined && !/^[0-9a-f]{64}$/.test(lock)) || (rig !== undefined && !/^[0-9a-f]{64}$/.test(rig))) usage();
    // One more workspace, staying in those it is in: at the control plane it is enrolled with.
    // --stay (the installers'): joins when the station is in a workspace already, else enrolls; at the control plane it
    // is enrolled with whatever host the command names (the test channel's app.youdid.wtf is still.fail's API too), a
    // token that plane does not know refused there.
    // (a rig is in one workspace: it enrolls, which refuses a machine that is a station now, and the other way round)
    const stay = !args.includes("--join") && args.includes("--stay") && staysIn(data);
    if (args.includes("--join") || stay) {
      const now = readState(data);
      if (!stay && now !== null && now.origin !== origin.replace(/\/+$/, "")) {
        console.error(`this station is enrolled at ${now.origin}; it joins workspaces there only`);
        process.exit(1);
      }
      // On this machine: its person may set aside a lock kept here for that workspace by naming another.
      const joined = await joinWorkspace(data, token, lock, { atMachine: true, rig }).catch((error) => {
        if (stay) console.error(`this station is in workspace ${now?.workspace_name || now?.workspace} (${now?.origin}): it was to join this one beside it, which did not go through. To move it here instead, remove it from that workspace first.`);
        throw error;
      });
      if (rig !== undefined) console.log(tr(stationLang(), "station.cli.rig.joined", { workspace: joined.workspace_name, name: joined.name, id: loadKey(data).id.slice(0, 12), owner: joined.owner ?? "" }));
      else console.log(tr(stationLang(), "station.cli.joined", { workspace: joined.workspace_name, name: joined.name, id: loadKey(data).id.slice(0, 12) }));
      // A locked workspace: its owner confirms this station by its code, as one enrolled with `--lock`.
      if (lock !== undefined) console.log(tr(stationLang(), rig !== undefined ? "station.cli.rig.pending" : "station.cli.lock.pending", { code: shortCode(loadKey(data).id) }));
      break;
    }
    await enroll(data, origin.replace(/\/+$/, ""), token, provider, lock, rig);
    break;
  }
  // The workspace lock on this machine: what is pinned, or taking it away.
  case "lock": {
    const [, what] = positionals(args, VALUED);
    const workspace = flag(args, "--workspace");
    const person = flag(args, "--person");
    // (a flag named with no value is no request for the whole lock reset)
    const none = (v: string | undefined) => !v || v.startsWith("--");
    if ((args.includes("--person") && none(person)) || (args.includes("--workspace") && none(workspace))) usage();
    if ((what !== "status" && what !== "reset") || ((workspace !== undefined || person !== undefined) && what !== "reset") || (workspace !== undefined && person !== undefined)) usage();
    console.log(lockCommand(data, what, workspace, person));
    break;
  }
  case "status":
    console.log(status(data));
    break;
  case "id":
    id(data);
    break;
  // The channel the station is updated on (`stillfail update`): set when one is named, then said.
  case "channel": {
    const { channelCommand } = await import("./updates/channel.ts");
    const code = await channelCommand(args, data);
    if (code === 2) usage();
    process.exitCode = code;
    break;
  }
  // What `stillfail update` runs, its release verified (updates/command.ts): said, not run, here.
  case "update": {
    const { updateCommand } = await import("./updates/command.ts");
    const code = await updateCommand(args, data);
    if (code === 2) usage();
    process.exitCode = code;
    break;
  }
  // A heap snapshot of the running station (ops/heap.ts).
  case "heap":
    process.exitCode = await heapCommand(data);
    break;
  // A V8 CPU profile of the running station (ops/cpu-profile.ts).
  case "cpu-profile": {
    const seconds = parseCpuProfileSeconds(args, [...VALUED, "--app"]);
    if (seconds === null) usage();
    process.exitCode = await cpuProfileCommand(data, seconds, { json: args.includes("--json") });
    break;
  }
  // Lockless CoW git worktree helper (sessions/worktree-cow.ts).
  case "worktree": {
    const { worktreeCommand } = await import("./sessions/worktree-cow.ts");
    process.exitCode = await worktreeCommand(args[0] === "worktree" ? args.slice(1) : args, process.cwd());
    break;
  }
  default:
    usage();
}
} finally {
  held();
}
}

try {
  await commandMain();
} catch (error) {
  if (!(error instanceof InvalidJsonFile)) throw error;
  // A previous launcher only reports the exit code; the new release's installer reads this alongside that report.
  // No file contents are written here. Its installer clears the previous attempt's report before each handover.
  if (command === "run" && (flag(args, "--launcher-pipe") || flag(args, "--launcher-fds"))) {
    try { writeFileSync(join(data, "run", "handoff-error"), error.message + "\n", { mode: 0o600 }); } catch {}
  }
  console.error(error.message);
  process.exitCode = 1;
}
