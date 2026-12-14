import { join } from "node:path";
import { LeafAttachments } from "./leaf.ts";
// The station on the mesh, once it is in a workspace (cloud.json there): its endpoint, its relays, its presence at
// its control plane, members' connections, and the control plane's gateways' (the device tools, mesh/tools.ts). Everything here lives in the layer's scope: stopping the station closes
// the endpoint and every connection and loop it started.
import { watchRelay } from "./relay-watch.ts";
import { RelayRecords } from "./relay-records.ts";
import { ScopeSync } from "./scope-sync.ts";
import { RelayEnrollment } from "./enrollment.ts";
import { EnrollmentDoor, ENROLLMENT_ALPN, workspaceScope } from "./enrollment-door.ts";
import { closePeerRelays } from "./peer-relays.ts";
import { Cause, Clock, Effect, FiberSet, Layer, Option, Schedule, Scope, Stream } from "effect";
import { stationFeature } from "../features.ts";
import { log } from "../ops/log.ts";
import { stationLog } from "../ops/log-export.ts";
import { AdminApi, ControlPlane, Events, Key, MeshNative, MeshSide, Own, Parts, Paths, Peers, Previous, RigSide, ScreenRegistry, StationConfig, Store, Up } from "../services.ts";
import { readerBinary } from "../read/mb-reader.ts";
import { DeviceTools, accessOf } from "../device/tools.ts";
import { TOOLS_ALPN, adminSessions, presenceTools, serveTools } from "./tools.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, STOPPING, peerCall, servePeer } from "./peer.ts";
import { DeviceRefused, PEER_HTTP_ALPN, PeerHttp, rigAllowed, serveHttp } from "./peer-http.ts";
import { followLock } from "./lock-sync.ts";
import { followPersons } from "./person-sync.ts";
import { tellLocks } from "./lock-events.ts";
import { followMarks, stationMarksOf, tellMarks } from "./station-marks.ts";
import { followWays, tellWays, waysOf } from "./ways.ts";
import { personChainsOf } from "./serve.ts";
import { deviceBuildsOf } from "./device-builds.ts";
import { Traces } from "./traces.ts";
import { SubscriptionRef } from "effect";
import { fileRecoverStore, keepRelays, wantedRelays } from "./relays.ts";
import { relayTokensOf } from "./relay-token.ts";
import { screenSeen } from "../api/seen.ts";
import { ALPN, type Members, answerGiven, handledGiven, sawBuild, seenDevicesOf, serve } from "./serve.ts";
import { FRONT_ROUTES, Served } from "./served.ts";
import { BUILD_HEADER } from "../api/oldest.ts";
import { accept } from "./accept.ts";
import { backupTimingOf, congestionOf } from "./settings.ts";
import { bindStation, type Endpoint } from "./native.ts";
import { lanAddrs, tailnetAddrs } from "./lan.ts";
import { Superseded } from "./superseded.ts";
import { Storms } from "./storms.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { followHub } from "./hub-sync.ts";
import { hubDialFor } from "./hub-client.ts";
import { RESCUE_ID_LOOK_MS, RescueRelayToken, RescueTrustSync } from "../rescue/trust.ts";
import { dialRescueOnce } from "../rescue/client.ts";

export const MeshLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const cloud = plane;
    const store = yield* Store;
    const key = yield* Key;
    const native = yield* MeshNative;
    const admin = yield* AdminApi;
    const up = yield* Up;
    // What it shares with the agents' side (services.ts MeshSide), filled by the one that has it.
    const side = yield* MeshSide;
    const own = yield* Own;
    const previous = yield* Previous;
    const peers = yield* Peers;
    const parts = yield* Parts;
    const config = yield* StationConfig;
    const screens = yield* ScreenRegistry;
    const events = yield* Events;
    const rigSide = yield* RigSide;
    const { restartFront, onHubSleep, data, app } = yield* Paths;
    const run = Effect.gen(function* () {
      // Not in a workspace yet: on the mesh once `enroll` writes cloud.json.
      if (!cloud.state.state) yield* cloud.changes.pipe(Stream.filter(() => cloud.state.state !== null), Stream.runHead);
      // The launcher starts this process before stopping the old one. Its fixed UDP socket cannot be shared;
      // wait in this background fiber (not layer construction, which must signal ready to start the handover).
      // An unset address or port 0 gets a fresh port and can bind alongside the old process.
      // (Kept by the front, the endpoint is bound once and stays: taken over as it is.)
      if (!process.env.STILLFAIL_MESH_FRONT && Number(process.env.STILLFAIL_MESH_BIND_ADDR?.split(":").at(-1)) > 0) {
        yield* Effect.promise(() => previous.gone);
      }
      // (the devices' builds kept in the store, made before binding the endpoint so a busy-write retry on first start
      //  never tears down a live UDP socket whose graceful close can outlive a short shutdown cap)
      deviceBuildsOf(cloud.state, store);
      // (and the members' devices seen, read before the first hello, not as it comes)
      seenDevicesOf(cloud.state);
      // The order is the one the endpoint prefers: a station asking for web requests offers the station transport's
      // protocol after it (to tell a station from before it), and is to be answered in the first (peer-http.ts).
      const bound = wantedRelays(cloud.state);
      // (the relay token kept from before, so the endpoint carries it from its first connect: relay-token.ts)
      const tokens = relayTokensOf(cloud.state);
      yield* Effect.promise(() => tokens.load());
      const relayToken = tokens.current(yield* Clock.currentTimeMillis)?.token;
      // (handed on to this machine's rescue as each comes, the one kept now, and as the rescue says a new id: rescue/trust.ts)
      const rescue = new RescueRelayToken(data, key);
      const handOn = (written: Promise<boolean>) => void written.catch((e) => log.warn("mesh", "the relay token was not handed on to the rescue", { error: (e as Error).message }));
      if (relayToken) handOn(rescue.hand(relayToken));
      yield* Effect.acquireRelease(Effect.sync(() => tokens.hear((t) => handOn(rescue.hand(t.token)))), (off) => Effect.sync(off));
      // (whether this machine's rescue said a new id, `<data>/rescue/node_id`)
      yield* Effect.acquireRelease(Effect.sync(() => wall.every(RESCUE_ID_LOOK_MS, () => handOn(rescue.look()))), (off) => Effect.sync(off)); // timer: a sample of this machine
      const bind = Effect.tryPromise(() => bindStation(native, { secretKey: key.seed, alpns: [ALPN, PEER_HTTP_ALPN, PEER_BYTES_ALPN, PEER_ALPN, TOOLS_ALPN, ENROLLMENT_ALPN], relayUrls: bound, discovery: process.env.STILLFAIL_NO_DISCOVERY !== "1", dht: process.env.STILLFAIL_NO_DHT !== "1", congestion: congestionOf(config.raw()), ...backupTimingOf(config.raw(), stationFeature("stationBackupSlowTiming", config.raw(), app) && process.env.STILLFAIL_NO_BACKUP_SLOW_TIMING !== "1"), ...(relayToken ? { relayToken } : {}) }));
      const acquire = Effect.acquireRelease(
        bind,
        // iroh closes gracefully, waiting on every connection (the keepers' too): up to ~12 s. A station stopping or
        // handing over doesn't wait that long: a second, then it is gone (clients reconnect, as they do anyway).
        (endpoint) => Effect.ignore(Effect.timeoutOption(Effect.promise(() => endpoint.close()), "1 second")),
      );
      let endpoint = yield* acquire.pipe(Effect.catch((error) => {
        // A front introduced during this handover has no endpoint yet: the old Node may still hold its fixed port.
        // A front already holding the endpoint can bind at once, keeping its connections across the handover.
        if (!process.env.STILLFAIL_MESH_FRONT || previous.pid === null || !(Number(process.env.STILLFAIL_MESH_BIND_ADDR?.split(":").at(-1)) > 0)) return Effect.fail(error);
        log.warn("mesh", "the front could not bind; trying again after the previous station exits", { error: String(error.cause ?? error) });
        return Effect.succeed(null);
      }));
      if (!endpoint) {
        // Wait outside acquireRelease's uninterruptible acquisition so shutdown never waits on the old process.
        yield* Effect.promise(() => previous.exited);
        endpoint = yield* acquire;
      }
      log.info("mesh", "mesh listening", { station: endpoint.id(), workspace: cloud.state.state!.workspace_name, sockets: endpoint.sockets() });
      // The advanced network settings as they are saved, on the running endpoint (no restart needed).
      yield* Effect.acquireRelease(Effect.sync(() => applyNetwork(endpoint, config)), (off) => Effect.sync(off));
      // What other stations are told of this one's relay (jobs/load.ts), while it is on the mesh.
      yield* Effect.acquireRelease(Effect.sync(() => side.net.attach(() => endpoint.home())), (off) => Effect.sync(off));
      // An endpoint found stuck by its relays' probes (relays.ts `PROBE`): the launcher's front restarted, the Node handed
      // over to the new one; where there is no front, closed, so its `accept` ends this run and keptRunning binds anew.
      // Reached end to end through a relay (a connection taken through one, `accept` below) is the probe passed (`PROBE`).
      const stuck = endpoint;
      // (on the clock the probes go by)
      const clock = yield* Clock.Clock;
      let lastRelayReachAt: number | null = null;
      yield* Effect.forkScoped(keepRelays(endpoint, side.net, bound, {
        onUnhealthy: restartFront ? () => restartFront() : () => void stuck.close(),
        lastRelayReachAt: () => lastRelayReachAt,
        recoverStore: fileRecoverStore(join(data, "run", "relay-probe-recover.json")),
      }));
      // Online at the cloud only once a relay can reach the station: a device that saw "online" and connected before
      // the relay link was up had its first packets dropped (~3 s of retransmits). Its members' connections are taken
      // meanwhile (below): those that reach it already (on its LAN, or by a relay it is on) are not kept waiting. Taken
      // only after this, every device lost the station some 7 s at each update (a station, 2026-10-24: its relay link took
      // that long, 32 updates that day).
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const online = yield* Effect.timeoutOption(Effect.promise(() => endpoint.online()), "15 seconds");
          if (Option.isNone(online)) log.warn("mesh", `no relay link after 15 s; going online at ${plane.spec().name} anyway`);
          yield* plane.presence;
        }),
      );
      // The workspace's other stations: asked through this endpoint, their tasks stopped once they are not in it.
      // And the stations of other workspaces chats are shared with or from (xshare/index.ts).
      let meshDirectory: ScopeSync | undefined;
      const irohCall = peerCall(endpoint, cloud.state, undefined, { reaches: (target, workspace) => side.outside?.reaches(target, workspace) === true }, undefined, {},
        (target, workspace) => meshDirectory?.scopeFor(target, workspace));
      const hub = yield* followHub(plane, () => config.raw(), {
        station: endpoint.id(), data, iroh: irohCall, peers, side,
        admin, up: () => SubscriptionRef.getUnsafe(up), accepted: plane.credential, sleep: onHubSleep ? { store, onSleep: onHubSleep } : undefined,
        dial: hubDialFor(native),
        answerDirectory: (peer, workspace, request) => meshDirectory === undefined
          ? Promise.reject(new Error("native mesh directory is not available"))
          : meshDirectory.answer(peer, workspace, request),
      }, (ws) => meshDirectory?.hubChanged(ws));
      const hubCarries = (ws: string): boolean => hub()?.carries(ws) ?? false;
      const watchHub = (f: () => void): () => void => {
        const hub = side.hub;
        if (hub === undefined) return () => {};
        const listener = () => f();
        hub.listeners.add(listener);
        return () => {
          hub.listeners.delete(listener);
        };
      };
      const call = Object.assign(
        ((station: string, request: any, opts?: any) => (hub()?.call ?? irohCall)(station, request, opts)) as typeof irohCall,
        {
          rtts: () => irohCall.rtts?.() ?? [],
          connected: (k: string) => (hub()?.call.connected?.(k) ?? false) || (irohCall.connected?.(k) ?? false),
          close: () => irohCall.close?.(),
          arrived: (conn: any) => irohCall.arrived?.(conn),
        },
      );
      if (endpoint.meshConfigure && endpoint.meshRemove && endpoint.meshListen) {
        meshDirectory = new ScopeSync(endpoint, store.db, cloud.state, key, call, (args) => admin.readers.read("internalMeshControl", args, "en"), undefined, restartFront, hubCarries, watchHub);
        const relayControl = { list: (workspace: string) => meshDirectory!.relays(workspace), revoke: (workspace: string, node: string) => meshDirectory!.revoke(workspace, node) };
        side.relayControl = relayControl;
        yield* Effect.addFinalizer(() => Effect.promise(async () => {
          if (side.relayControl === relayControl) side.relayControl = undefined;
          await meshDirectory!.close();
        }));
      }
      peers.attach(call);
      // (off the mesh once this run ends, until keptRunning's next one attaches its own)
      yield* Effect.addFinalizer(() => Effect.sync(() => peers.detach(call)));
      // (its watch of the ways, which lets go of connections through a relay turned off, ends with the mesh)
      yield* Effect.addFinalizer(() => Effect.sync(() => { irohCall.close?.(); closePeerRelays(endpoint); }));
      // The agents' door's way to the other stations' web services (peer-http.ts).
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const http = new PeerHttp(endpoint, cloud.state, undefined, undefined, (target, workspace) => meshDirectory?.scopeFor(target, workspace));
          side.peers.route = http;
          return http;
        }),
        (http) => Effect.sync(() => {
          if (side.peers.route === http) side.peers.route = null;
          http.close();
        }),
      );
      // The workspace lock, kept level with the other stations it names (lock-sync.ts).
      // (for workspaces carried by a hub, locks and the rest are kept level by it, hub-sync.ts: the rigs alone here;
      // non-hub and locked workspaces keep full peer-to-peer sync)
      yield* Effect.acquireRelease(
        Effect.sync(() => followLock(cloud.state, call, undefined, hubCarries, watchHub)),
        (stop) => Effect.sync(stop),
      );
      // Each person's own lock, kept level with the stations of the workspaces it was heard in (person-sync.ts), and
      // the locks' changes told to the devices (lock-events.ts).
      yield* Effect.acquireRelease(
        Effect.sync(() => followPersons(cloud.state, personChainsOf(cloud.state), call, undefined, hubCarries, watchHub)),
        (stop) => Effect.sync(stop),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => tellLocks(cloud.state, personChainsOf(cloud.state), (event, data, of, to) => events.tell(event, data, of, to))),
        (stop) => Effect.sync(stop),
      );
      // The workspaces' ways (mesh/ways.ts): kept level with their other stations, and their changes told to the devices.
      yield* Effect.acquireRelease(
        Effect.sync(() => followWays(waysOf(cloud.state), call, undefined, hubCarries, watchHub)),
        (stop) => Effect.sync(stop),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => tellWays(waysOf(cloud.state), (event, data, of, to) => events.tell(event, data, of, to))),
        (stop) => Effect.sync(stop),
      );
      // The stations' names and marks (mesh/station-marks.ts): a copy kept by each station of a workspace, and their
      // changes told to the devices. Hub-carried workspaces sync marks through HubSyncBridge instead.
      yield* Effect.acquireRelease(
        Effect.sync(() => followMarks(stationMarksOf(cloud.state), call, undefined, hubCarries, watchHub)),
        (stop) => Effect.sync(stop),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => tellMarks(stationMarksOf(cloud.state), (event, data, of, to) => events.tell(event, data, of, to))),
        (stop) => Effect.sync(stop),
      );
      // Offline rescue trust snapshot (<data>/rescue/trust.json + .bak), debounced on cloud/ways/lock changes.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const sync = new RescueTrustSync(data, cloud.state, key.id);
          sync.start();
          return sync;
        }),
        (sync) => Effect.promise(() => sync.close()),
      );
      // Dedicated one-shot `stillfail/rescue/1` dialer directly on this endpoint (never shares PeerCall pools).
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dial = (addr: Parameters<typeof dialRescueOnce>[1], req: Parameters<typeof dialRescueOnce>[2], timeoutMs: number) =>
            dialRescueOnce(endpoint, addr, req, timeoutMs);
          side.rescueDial = dial;
          return dial;
        }),
        (dial) => Effect.sync(() => {
          if (side.rescueDial === dial) side.rescueDial = null;
        }),
      );
      const connections = yield* FiberSet.make();
      // The mesh's spans (read at start, as the Rust does): `telemetry.traces` false, none; true, every one; unset, only
      // a failed or slow one.
      const traces = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const said = config.raw()?.telemetry?.traces;
          const t = said === false ? new Traces(false) : said === true ? new Traces(true) : new Traces(true, { tailOnly: true });
          side.traces = t;
          return t;
        }),
        (traces) => Effect.promise(async () => {
          if (side.traces === traces) side.traces = null;
          await traces.close();
        }),
      );
      if (traces.enabled) traces.exportTo((spans) => Effect.runPromise(plane.traces(spans)));
      // The station's log, waiting since it started (ops/log-export.ts).
      stationLog.sendWith((body) => Effect.runPromise(plane.logs(body)), plane);
      const members: Members = { ...(meshDirectory && endpoint.meshAttachLeaf ? {leaves:new LeafAttachments(endpoint,meshDirectory,cloud.state)} : {}), cloud: cloud.state, admin, up: () => SubscriptionRef.getUnsafe(up), streams: (head: any) => parts.streamOf(head), screens, canSeeScreen: (viewer, source) => screenSeen(store, viewer, source), traces, accepted: plane.credential, lan: () => lanAddrs(endpoint.sockets()), tailnet: () => tailnetAddrs(endpoint.sockets()), connected: () => parts.connected() };
      // The reads the reader answers itself (served.ts), where the front keeps the endpoint and the program is
      // here: the front hands it their streams, and this process only who each connection's member is.
      const route = endpoint.route?.bind(endpoint);
      // (no admin API: a test's mesh alone)
      const readers = admin?.readers;
      if (route !== undefined && readers != null && readers.mbReader !== null) {
        const explicitBinary = readers.explicitMbReader;
        let serveBinary: string | null = explicitBinary;
        let resolveServeBinary: (() => Promise<string>) | undefined;
        if (serveBinary === null) {
          try {
            serveBinary = readerBinary();
            resolveServeBinary = async () => readerBinary();
          } catch (e) {
            log.warn("mesh", "the serving reader binary could not be resolved; answering requests in Node", { error: (e as Error).message });
          }
        }
        if (serveBinary !== null) {
          const binary = serveBinary;
          const served = yield* Effect.acquireRelease(
            Effect.sync(() => new Served(binary, readers.data,
              (viewer, head, body) => handledGiven(members, viewer, head, body),
              (viewer, build) => void sawBuild(cloud.state, viewer, build === null ? {} : { [BUILD_HEADER]: String(build) }),
              (viewer, head, body) => answerGiven(members, viewer, head, body),
              resolveServeBinary !== undefined ? { resolveBinary: resolveServeBinary } : {})),
            (served) => Effect.promise(() => served.close()),
          );
          members.served = served;
          served.changed = (changes, titled) => {
            for (const thread of titled) store?.retitled(thread);
            store?.told(changes);
          };
          served.says = { claim: (viewer, path, key, lang) => admin.claimSay(viewer, path, key, lang), said: (...args) => admin.saidElsewhere(...args) };
          // (a program that ended or missed liveness probes is taken off live routes at once, and put back once healthy
          // or replaced on a fresh socket path; the front pushes updates to existing connections via conn.routes)
          served.onRoutes = (paths, ack) => void route(ALPN, paths, FRONT_ROUTES, ack).catch(() => {});
          // Routed before the first connection is taken (and updated live via conn.routes as workers come and go).
          // Not started, this process answers every request until a worker listens.
          yield* Effect.promise(async () => {
            try {
              const paths = await served.start();
              if (!(await route(ALPN, paths, FRONT_ROUTES, served.routesAck()))) log.info("mesh", "the front routes nothing (one from before); every request is this process's");
              else log.info("mesh", "requests routed to the reader program", { routes: FRONT_ROUTES, ack: served.routesAck() });
            } catch (e) {
              log.warn("mesh", "the reader program that answers requests did not start", { error: (e as Error).message });
            }
          });
        }
      }
      // The control plane's gateways: the device tools, as far as the station's own setting lets them.
      const device = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new DeviceTools({
            // Never reachable: the station's data (its key, cloud.json, the profiles' homes), its config, the machine's
            // runtime logins.
            protect: () => own.paths(),
            sessions: adminSessions(
              () => admin,
              () => store,
              () => side.runtimes(),
              () => cloud.state.state?.workspace ?? "",
              endpoint.id(),
            ),
          }),
        ),
        (tools) => Effect.sync(() => tools.close()),
      );
      const gateways = { cloud: cloud.state, tools: device, access: () => accessOf(config.raw()), enabled: () => plane.spec().tools };
      // The same tools for requests Comma pushes on the presence socket.
      cloud.state.toolCalls = presenceTools(gateways);
      yield* Effect.addFinalizer(() => Effect.sync(() => (cloud.state.toolCalls = null)));
      // A member's device connecting again: its connections left by a process that died are found and closed.
      const superseded = new Superseded();
      // Connections trading only packets that carry nothing, thousands a second: said, and closed (storms.ts).
      const { storms } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const fibers = new Fibers("mesh");
          const storms = new Storms(fibers);
          storms.start();
          return { storms, fibers };
        }),
        ({ fibers }) => Effect.promise(() => fibers.close()),
      );
      const relayRecords = new RelayRecords(store.db);
      const enrollment = new EnrollmentDoor(new RelayEnrollment(store.db, key.id, wall.now),
        (scope) => cloud.state.fullMemberships().some((m) => workspaceScope(cloud.state.state!.origin, m.workspace) === scope),
        (text) => key.sign(text),
        async (scope, node) => JSON.parse(await admin.readers.read("internalMeshControl", { kind: "registration", scope, node, issuer: key.id }, "en")),
        async (signed) => {
          relayRecords.take(signed, JSON.parse(signed.body).scope, new Set([key.id]));
          await meshDirectory?.registration(signed);
        }, async (scope, node, first, stream, conn, reader) => {
          if (!meshDirectory) throw new Error("native mesh directory is not available");
          await watchRelay(meshDirectory, scope, node, first, stream, conn, reader);
        });
      // Its connections (accept.ts), each served by its protocol's own. Their fibers are of the set made above, before
      // the traces, the device tools and the storms' watch: as the station stops they end after those have.
      yield* accept(endpoint, {
        connections,
        arrived: (conn) => {
          if (conn.via?.() === "relay") lastRelayReachAt = clock.currentTimeMillisUnsafe();
          storms.watch(conn);
          if (conn.alpn().equals(ALPN)) void superseded.arrived(conn);
          // (another station: what this one keeps to it, from before it started again, asked whether it is still there)
          else if (conn.alpn().equals(PEER_BYTES_ALPN) || conn.alpn().equals(PEER_ALPN) || conn.alpn().equals(PEER_HTTP_ALPN)) irohCall.arrived(conn);
        },
        serve: (conn) =>
          conn.alpn().equals(PEER_BYTES_ALPN) || conn.alpn().equals(PEER_ALPN) ? servePeer(conn, cloud.state, peers, meshDirectory ? (peer, workspace, request) => meshDirectory.answer(peer, workspace, request) : undefined)
          : conn.alpn().equals(PEER_HTTP_ALPN) ? serveHttp(conn, cloud.state, {
              allowed: rigAllowed(rigSide, (workspace) => cloud.state.rigIn(workspace) !== null),
              forwarded: (port) => side.forwarded(port),
              device: (peer, workspace, session, device, probe) =>
                cloud.state.rigIn(workspace) !== null
                  ? (rigSide.current === null ? Promise.reject(new DeviceRefused(503, "the rig is starting")) : rigSide.current.device(peer, workspace, session, device, probe))
                  : (side.device == null ? Promise.reject(new DeviceRefused(404, "no devices here yet")) : side.device(peer, workspace, session, device, probe)),
            })
          : conn.alpn().equals(ENROLLMENT_ALPN) ? enrollment.serve(conn)
          : conn.alpn().equals(TOOLS_ALPN) ? serveTools(gateways, conn)
          : serve(members, conn),
        closing: STOPPING,
      });
      // (an endpoint that gives no more connections while the station runs, its driver ended, serves nothing again:
      // failed, so keptRunning closes what this run holds and binds again after its backoff; a station stopping
      // interrupts `accept` before it gets here)
      return yield* Effect.fail(new Error("mesh endpoint accept ended"));
    });
    yield* Effect.forkScoped(keptRunning(run));
    // (LIFO: closes the bus before keptRunning is interrupted so shutdown never leaves peers detached waiting MESH_WAIT_MS)
    yield* Effect.addFinalizer(() => Effect.sync(() => peers.close()));
    // Run once on station shutdown, while the last transport is still attached.
    yield* Effect.addFinalizer(() => Effect.promise(async () => { await side.beforePeersClose?.(); }));
  }),
);

/// The mesh's run (a station's, a rig's) in a scope of its own, started again after a backoff whenever it fails. A
/// failed start (including a synchronous database error) must not leave a live process without its mesh: everything
/// the attempt acquired is closed before binding again, and an interruption (the process stopping) is never retried.
export function keptRunning<E, R>(run: Effect.Effect<void, E, R>, what = "mesh"): Effect.Effect<void, Cause.Cause<E>, Exclude<R, Scope.Scope>> {
  const attempt = Effect.scoped(run).pipe(Effect.catchCause((cause) => {
    if (Cause.hasInterrupts(cause)) return Effect.interrupt;
    log.error("mesh", `${what} stopped; trying again`, { error: Cause.pretty(cause) });
    return Effect.fail(cause);
  }));
  const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]); // timer: backoff after a mesh failure
  return attempt.pipe(Effect.retry(backoff));
}

/// Follows the saved network settings on a running endpoint: a congestion controller chosen applies to the connections
/// made from then on. Gives what stops following.
export function applyNetwork(endpoint: Pick<Endpoint, "setCongestion">, config: { raw(): any; listen(f: (raw: any) => void): () => void }): () => void {
  let congestion = congestionOf(config.raw());
  return config.listen((raw) => {
    const nextCongestion = congestionOf(raw);
    if (nextCongestion !== congestion) {
      congestion = nextCongestion;
      try { endpoint.setCongestion?.(congestion); }
      catch (e) { log.warn("mesh", "congestion controller not changed", { error: (e as Error).message }); }
      log.info("mesh", "congestion controller for new connections", { congestion });
    }
  });
}
