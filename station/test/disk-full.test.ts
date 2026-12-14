// A full disk (ENOSPC) refuses the station's writes: the station goes on without what it could not write, and never
// ends. Twice a full disk ended a station: a presence frame whose cloud.json rename failed (thrown out of the socket's
// message event), and the next process's status socket whose rename failed (a defect that failed its layer). Each
// failure is made here by the file system's own functions, swapped for ones that refuse as a full disk does (the
// station imports them by name; `syncBuiltinESMExports` passes the swap on).
import assert from "node:assert/strict";
import fsModule, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Clock, Duration, Effect, Exit, Fiber, Layer, Queue, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { entryHash, type Entry } from "../../shared/lock.ts";
import { StatusLive, statusSocket } from "../src/api/status.ts";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import * as presenceTs from "../src/cloud/presence.ts";
import { Cloud, joinedLockPath, lockPath, meshDir, writeState } from "../src/cloud/state.ts";
// (by namespace: a function the station before lacked fails its own case alone, the rest run as they did there)
import * as fibersTs from "../src/ops/fibers.ts";
import * as filesTs from "../src/ops/files.ts";
import { mcpPortFile, rememberedMcpPort } from "../src/ops/files.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { platform } from "../src/platform/index.ts";
import { AgentsSide, ControlPlane, MeshNative, Paths, Store } from "../src/services.ts";
import { Store as StoreImpl } from "../src/store/store.ts";
import { mcpSocket, openAgentsDoor } from "../src/tools/http.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";
import { key as simKey, signed as simSigned } from "./lock-world-sim.ts";

/// cloud.json (state.ts `statePath`).
const statePath = (data: string) => join(meshDir(data), "cloud.json");

const readdirOf = (dir: string) => (existsSync(dir) ? fsModule.readdirSync(dir) : []);

/// Once `what` holds of the station's cloud state, looked at again as it changes (no timer).
const whenCloud = (cloud: Cloud, what: () => boolean) =>
  new Promise<void>((resolve) => {
    if (what()) return resolve();
    const off = cloud.listen(() => {
      if (!what()) return;
      off();
      resolve();
    });
  });

/// The error a full disk gives, as Node gives it.
const enospc = (syscall: string, path: string, dest?: string) =>
  Object.assign(new Error(`ENOSPC: no space left on device, ${syscall} '${path}'${dest ? ` -> '${dest}'` : ""}`), { code: "ENOSPC", errno: -28, syscall, path, ...(dest ? { dest } : {}) });

/// `name` of node:fs (`sync`) or node:fs/promises refusing as a full disk does for the paths `refuses` picks, until
/// what is given back is called.
function full(name: string, refuses: (path: string, dest?: string) => boolean, promises = false): () => void {
  const where = (promises ? fsModule.promises : fsModule) as any;
  const real = where[name];
  where[name] = (path: any, ...rest: any[]) => {
    const dest = typeof rest[0] === "string" ? rest[0] : undefined;
    if (typeof path === "string" && refuses(path, dest)) {
      const e = enospc(name.replace(/Sync$/, ""), path, dest);
      if (promises) return Promise.reject(e);
      throw e;
    }
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  return () => {
    where[name] = real;
    syncBuiltinESMExports();
  };
}

/// The log's lines while `f` runs.
async function heard<T>(f: (lines: Line[]) => Promise<T>): Promise<T> {
  const lines: Line[] = [];
  hearLines((l) => void lines.push(l));
  try {
    return await f(lines);
  } finally {
    hearLines(null);
  }
}

/// The status socket's layer with what it asks for given and nothing more.
function statusLayer(data: string) {
  const store = StoreImpl.open(":memory:");
  const listen = () => () => {};
  return {
    store,
    layer: StatusLive.pipe(
      Layer.provide(Layer.succeed(Paths)({ data } as any)),
      Layer.provide(Layer.succeed(Store)(store as any)),
      Layer.provide(Layer.succeed(ControlPlane)({ state: { state: null, reached: false, listen } } as any)),
      Layer.provide(Layer.succeed(AgentsSide)({ current: null } as any)),
      Layer.provide(Layer.succeed(MeshNative)({} as any)),
    ),
  };
}

for (const step of ["rename", "chmod"] as const) {
  test(`a status socket whose ${step} a full disk refuses is not had, and the station's layer is made all the same`, { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
    const data = mkdtempSync(join("/tmp", "sf-status-"));
    const path = statusSocket(data);
    const restore = full(step, (p) => basename(p).startsWith("status.sock"), true);
    const { store, layer } = statusLayer(data);
    try {
      await heard(async (lines) => {
        const built = await Effect.runPromise(Effect.exit(Effect.scoped(Layer.build(layer))) as Effect.Effect<Exit.Exit<unknown, unknown>>);
        assert.equal(built._tag, "Success", `the layer is made (no defect): ${Exit.isFailure(built) ? String(built.cause) : ""}`);
        const warned = lines.find((l) => l.level === "WARN" && l.message === "the local status's socket is not had");
        assert.ok(warned, "said as a warning");
        assert.equal(warned!.fields?.code, "ENOSPC");
        assert.equal(warned!.fields?.path, path);
      });
      assert.equal(existsSync(path), false, "no status socket");
      assert.deepEqual(readdirOf(join(data, "run")), [], "nothing of this process's left beside it");
    } finally {
      restore();
      store.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
}

test("a status socket the disk lets be is had as before", { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
  const data = mkdtempSync(join("/tmp", "sf-status-"));
  const { store, layer } = statusLayer(data);
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* Layer.build(layer);
      assert.equal(lstatSync(statusSocket(data)).isSocket(), true);
      assert.equal(lstatSync(statusSocket(data)).mode & 0o777, 0o600);
    })) as Effect.Effect<void>);
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("an agents' MCP socket whose rename a full disk refuses is not had; the door opens on its port all the same", { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
  const dir = mkdtempSync(join("/tmp", "sf-mcp-"));
  const sockPath = mcpSocket(dir);
  const restore = full("rename", (p) => basename(p).startsWith("mcp.sock"), true);
  try {
    await heard(async (lines) => {
      const mcp = new McpEndpoint(() => undefined, []);
      const door = await openAgentsDoor({ port: 0 }, mcp, () => ({ status: 404, body: undefined }), () => null, () => [], () => ({ status: 404, body: undefined }), sockPath);
      try {
        assert.equal(door.unixSocket, null, "no Unix socket: agents are told the HTTP loopback address");
        assert.deepEqual(await (await fetch(`http://127.0.0.1:${door.port}/health`)).json(), { ok: true });
        const warned = lines.find((l) => l.level === "WARN" && l.message === "the agents' Unix MCP socket is not had");
        assert.match(String(warned?.fields?.error), /ENOSPC/);
      } finally {
        await door.close(0);
      }
    });
    assert.equal(existsSync(sockPath), false);
    assert.deepEqual(readdirOf(join(dir, "run")).filter((n) => n.startsWith("mcp.sock")), []);
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

/// A TestClock whose sleeps are said as they begin (presence-conflict.test.ts's).
function testClock() {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const begun: number[] = [];
  let heardSleep: (() => void) | null = null;
  const wrapped: Clock.Clock = {
    ...clock,
    sleep: (d) =>
      Effect.suspend(() => {
        begun.push(Duration.toMillis(d));
        heardSleep?.();
        return clock.sleep(d);
      }),
  };
  let seen = 0;
  const asleep = async (ms: number, what: string) => {
    while (seen === begun.length) await new Promise<void>((r) => (heardSleep = r));
    heardSleep = null;
    assert.equal(begun[seen++], ms, what);
  };
  /// The next sleep the station begins, passed at once.
  const next = async () => {
    while (seen === begun.length) await new Promise<void>((r) => (heardSleep = r));
    heardSleep = null;
    await Effect.runPromise(clock.adjust(begun[seen++]!));
  };
  return { clock: wrapped, asleep, next, adjust: (ms: number) => Effect.runPromise(clock.adjust(ms)), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

test("a presence frame whose cloud.json a full disk refuses is not taken, ends nothing, and is taken as the plane says it again on the next socket", async (t) => {
  const w = await presenceAt(t, "sf-presence-full-");
  const { fake, state, key, data } = w;
  const keysBefore = structuredClone(state.state!.grant_keys);
  const revocationsBefore = structuredClone(state.state!.revocations);

  // The plane rotates the workspace's grant key and revokes a device: what credentials are checked with.
  const rotated = { keys: [{ ...fake.grant.jwk, kid: "k2" }] };
  const revoked = [{ kind: "device", id: "d1", at: 1 }];
  const base = fake.state.bind(fake);
  fake.state = (station: string) => ({ ...base(station), grant_keys: rotated, revocations: revoked });
  w.restore = full("renameSync", (_from, dest) => dest === statePath(data));
  fake.push(key.id);
  // The station ends the socket that brought what it could not write.
  await w.until(fake.when(() => fake.sockets[0]!.readyState === fake.sockets[0]!.CLOSED));
  assert.deepEqual(w.escaped, [], "nothing thrown out of the socket's events");
  assert.deepEqual(state.state!.grant_keys, keysBefore, "the grant keys are those on disk, not the frame's");
  assert.deepEqual(state.state!.revocations, revocationsBefore, "the revocations are those on disk, not the frame's");
  assert.deepEqual(w.onDisk().grant_keys, keysBefore);
  const said = w.lines.find((l) => l.level === "ERROR" && l.at === "presence");
  assert.ok(said, "said as an error");
  assert.equal(said!.fields?.code, "ENOSPC");
  assert.equal(said!.fields?.dest, statePath(data));
  assert.match(String(said!.fields?.path), /cloud\.json\.\d+\.\d+\.tmp$/);
  assert.deepEqual(readdirOf(meshDir(data)).filter((n) => n.endsWith(".tmp")), [], "no half-written file left");

  // The disk has room again; the next socket after the backoff: the plane's state frame again, taken and written.
  w.restore();
  w.restore = () => {};
  await w.until(w.time.asleep(1000, "the backoff after the socket ended"));
  await w.time.adjust(1000);
  await w.until(fake.when(() => fake.sockets.length === 2));
  await w.until(whenCloud(state, () => state.state?.grant_keys?.keys?.[0]?.kid === "k2"));
  assert.deepEqual(state.state!.revocations, revoked);
  assert.deepEqual(w.onDisk().grant_keys, rotated);
  assert.deepEqual(w.onDisk().revocations, revoked);
  assert.deepEqual(w.escaped, []);
});

function genesis(ws: string, station: string, n: number): Entry {
  const k = simKey(n);
  return simSigned({
    v: 1, ws, seq: 0, prev: null, at: 1_800_000_000, kind: "genesis",
    body: {
      owner: "s1", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: { keys: [] },
      members: [{ sub: "s1", email: "a@example.test", role: "owner" }],
      devices: [{ id: "11".repeat(32), sub: "s1", kind: "app", label: "mac", sign_key: k.id }],
      passkeys: [], stations: [{ key: station, name: "box" }], gateways: [],
    },
  }, k);
}

/// A station enrolled at a fake still.fail cloud, its presence socket kept on a TestClock: what escapes a socket's
/// events (which would end the process) kept in `escaped`.
async function presenceAt(t: { after(f: () => Promise<void>): void }, prefix: string, joins = false) {
  const fake = new FakeControlPlane({ provider: "stillfail", joins });
  if (joins) fake.joined = [{ workspace: "ws2", workspace_name: "Two", name: "studio", peers: [], revocations: [] }];
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), prefix));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const time = testClock();
  const escaped: unknown[] = [];
  // (what escapes fails the wait on what would never come after it, at once: `until`)
  let escape: (error: unknown) => void = () => {};
  const escapes = new Promise<never>((_, reject) => (escape = reject));
  escapes.catch(() => {});
  const monitor = (error: unknown) => {
    escaped.push(error);
    escape(new Error(`thrown out of the socket's events, which ends the process: ${(error as Error)?.message ?? String(error)}`));
  };
  process.on("uncaughtExceptionMonitor", monitor);
  const lines: Line[] = [];
  const hearing: (() => void)[] = [];
  hearLines((l) => {
    lines.push(l);
    for (const f of [...hearing]) f();
  });
  /// Once a line of the log says `what` (no timer).
  const said = (what: RegExp) => new Promise<Line>((resolve) => {
    const look = () => {
      const l = lines.find((x) => what.test(x.message));
      if (l === undefined) return false;
      const at = hearing.indexOf(look as () => void);
      if (at >= 0) hearing.splice(at, 1);
      resolve(l);
      return true;
    };
    if (!look()) hearing.push(look as () => void);
  });
  // (what would end the process, kept: a lock handover failed half way)
  const fatals: Error[] = [];
  let fatalHeard: () => void = () => {};
  const fatal = (error: Error) => {
    fatals.push(error);
    fatalHeard();
  };
  const ended = () => new Promise<void>((resolve) => (fatals.length > 0 ? resolve() : (fatalHeard = resolve)));
  const fiber = Effect.runFork(presenceTs.presence({ cloud: { state, changes: Stream.never }, key, up, spec, every: () => () => {}, fatal }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  const until = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, escapes]);
  const w = { fake, data, state, key, time, escaped, lines, until, said, fatals, ended, restore: () => {}, onDisk: () => JSON.parse(readFileSync(statePath(data), "utf8")) };
  t.after(async () => {
    w.restore();
    hearLines(null);
    process.off("uncaughtExceptionMonitor", monitor);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  await fake.when(() => fake.sockets.length === 1);
  await whenCloud(state, () => state.state?.peers?.length === 1);
  return w;
}

for (const how of ["refused 404", "closed 4004"] as const) {
  test(`a removal the cloud says (${how}) that a full disk keeps out of cloud.json is in force all the same, and written as the cloud says it again`, async (t) => {
    const w = await presenceAt(t, "sf-removed-full-");
    w.fake.removing = true;
    w.restore = full("renameSync", (_from, dest) => dest === statePath(w.data));
    if (how === "closed 4004") w.fake.sockets[0]!.close(4004, "station_removed");
    else {
      w.fake.sockets[0]!.close(1012, "restart");
      await w.until(w.time.next());
    }
    // (said as it was not written; removed in this process at once, or never)
    await w.until(w.said(/removal from its workspace was not written/));
    assert.equal(w.state.removed(), true, "removed in this process, though not on disk");
    assert.deepEqual(w.escaped, [], "nothing thrown out of the socket's events");
    assert.equal(w.state.removalUnwritten(), true);
    assert.notEqual(w.state.state?.removed_at, undefined, "what reads the state reads it removed");
    assert.equal(w.onDisk().removed_at, undefined, "not on disk");
    w.state.reload();
    assert.equal(w.state.removed(), true, "read again from cloud.json, still removed");
    assert.ok(w.lines.some((l) => l.level === "ERROR" && l.at === "presence" && l.fields?.code === "ENOSPC"), "said as an error");
    // The disk has room again: the cloud refuses the next socket, and the removal is written then.
    w.restore();
    w.restore = () => {};
    const refused = w.fake.refused;
    await w.until(w.time.next());
    await w.until(w.fake.when(() => w.fake.refused > refused));
    await w.until(whenCloud(w.state, () => !w.state.removalUnwritten()));
    assert.equal(w.state.removed(), true);
    assert.notEqual(w.onDisk().removed_at, undefined, "on disk now");
  });
}

test("a removal kept out of cloud.json by a full disk is let go as the cloud takes the station again", async (t) => {
  const w = await presenceAt(t, "sf-removed-back-");
  w.fake.removing = true;
  w.restore = full("renameSync", (_from, dest) => dest === statePath(w.data));
  w.fake.sockets[0]!.close(1012, "restart");
  await w.until(w.time.next());
  await w.until(w.said(/removal from its workspace was not written/));
  assert.equal(w.state.removed(), true, "removed in this process, though not on disk");
  // Added again before the disk had room: the next socket is taken.
  w.fake.removing = false;
  w.restore();
  w.restore = () => {};
  await w.until(w.time.next());
  await w.until(w.fake.when(() => w.fake.sockets.length === 2));
  await w.until(whenCloud(w.state, () => !w.state.removed()));
  assert.equal(w.state.removalUnwritten(), false);
  assert.equal(w.onDisk().removed_at, undefined);
  w.state.reload();
  assert.equal(w.state.removed(), false, "nothing of the removal read again");
});

/// A station of two workspaces, each lock pinned (`home` the home one's, `joined` the joined one's): the files of its
/// mesh directory as `files` reads them.
function twoLocks(prefix: string, joinedPinned = true) {
  const data = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(meshDir(data), { recursive: true });
  const station = loadKey(data).id;
  writeState(data, {
    origin: "https://stillfail.test", station, workspace: "ws_home", workspace_name: "Home", name: "box", relay_url: "",
    relay_urls: [], grant_keys: null, peers: [], revocations: [],
    joined: [{ workspace: "ws_join", workspace_name: "Join", name: "box", peers: [], revocations: [] }],
  } as any);
  const cloud = new Cloud(data, false);
  const home = genesis("ws_home", station, 9201);
  const joined = genesis("ws_join", station, 9202);
  cloud.takeLock([home], null);
  if (joinedPinned) cloud.takeLock([joined], "ws_join");
  return { data, cloud, station, home, joined, close: () => { cloud.close(); rmSync(data, { recursive: true, force: true }); } };
}

/// Every file of the lock's places (the mesh directory and its locks/), by name, with its bytes; cloud.json left out.
function lockFiles(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dir of [meshDir(data), join(meshDir(data), "locks")]) {
    for (const n of readdirOf(dir)) {
      const p = join(dir, n);
      if (n === "cloud.json" || !lstatSync(p).isFile()) continue;
      out[p.slice(meshDir(data).length + 1)] = readFileSync(p, "utf8");
    }
  }
  return out;
}

/// The plane's state frame that makes the joined workspace the home one (`demote`: the home one listed as joined now).
const takeOver = (station: string, demote: boolean) => JSON.stringify({
  type: "state", workspace: "ws_join", workspace_name: "Join", name: "box", origin: "https://stillfail.test", relay_urls: [],
  peers: [{ id: station, name: "box" }], grant_keys: null, revocations: [],
  workspaces: demote ? [{ workspace: "ws_home", workspace_name: "Home", name: "box", peers: [], revocations: [] }] : [],
});

for (const where of ["mesh", "mesh/locks"] as const) {
  test(`a state frame handing the home lock over, where a full disk refuses ${where}/ the room it asks first, moves no lock file and is taken whole as the plane says it again`, () => {
    const w = twoLocks("sf-handover-room-");
    try {
      const before = lockFiles(w.data);
      const stateBefore = readFileSync(statePath(w.data), "utf8");
      const was = { reached: w.cloud.reached, rostersSaid: w.cloud.rostersSaid };
      const dir = where === "mesh" ? meshDir(w.data) : join(meshDir(w.data), "locks");
      const restore = full("renameSync", (_from, dest) => dest !== undefined && dest.startsWith(join(dir, ".handover-room-")));
      try {
        assert.throws(() => presenceTs.applyState(w.cloud, takeOver(w.station, true)), (e: Error) => e.name !== "HandoverFailed" && /ENOSPC/.test(e.message), "refused as any frame not written, not as a handover failed half way");
      } finally {
        restore();
      }
      assert.deepEqual(lockFiles(w.data), before, "no lock file moved");
      assert.equal(readFileSync(statePath(w.data), "utf8"), stateBefore, "cloud.json as it was");
      assert.equal(w.cloud.state?.workspace, "ws_home");
      assert.equal(w.cloud.chain()?.state?.genesis, entryHash(w.home), "this process goes by the home lock still");
      assert.equal(w.cloud.chain("ws_join")?.state?.genesis, entryHash(w.joined));
      assert.equal(w.cloud.reached, was.reached);
      assert.equal(w.cloud.rostersSaid, was.rostersSaid);
      assert.deepEqual(readdirOf(dir).filter((n) => n.startsWith(".handover-room-")), [], "nothing of the room asked left");
      // The disk has room again: the same frame hands it over whole.
      presenceTs.applyState(w.cloud, takeOver(w.station, true));
      assert.equal(w.cloud.state?.workspace, "ws_join");
      assert.equal(w.cloud.chain()?.state?.genesis, entryHash(w.joined));
      assert.equal(readFileSync(joinedLockPath(w.data, "ws_home"), "utf8"), before["lock.json"], "the old home's lock kept among the joined");
    } finally {
      w.close();
    }
  });
}

// What this change leaves as it was, until a handover is one step with cloud.json (a change of its own): one begun
// that fails half way is thrown as a handover failed, never taken as a frame not written.
test("a handover begun whose cloud.json a full disk refuses after it is thrown as a handover failed half way", () => {
  const w = twoLocks("sf-handover-half-");
  try {
    const restore = full("renameSync", (_from, dest) => dest === statePath(w.data));
    try {
      assert.throws(() => presenceTs.applyState(w.cloud, takeOver(w.station, true)), (e: Error) => e.name === "HandoverFailed" && /ENOSPC/.test(e.message));
    } finally {
      restore();
    }
  } finally {
    w.close();
  }
});

// The `fatal` given here is what is called; the station's own (presence.ts `endProcess`) throws it on a tick of its own,
// and main.ts handles no `uncaughtException` (it only watches, `uncaughtExceptionMonitor`), so the process ends there.
test("a handover that fails half way on the presence socket is not taken as a frame not written: the process ends", async (t) => {
  const w = await presenceAt(t, "sf-handover-socket-", true);
  await w.until(whenCloud(w.state, () => w.state.state?.joined?.some((j) => j.workspace === "ws2") === true));
  // The plane makes the joined workspace the home one; cloud.json is refused after the handover began.
  const base = w.fake.state.bind(w.fake);
  w.fake.state = (station: string) => ({ ...base(station), workspace: "ws2", workspace_name: "Two", workspaces: [{ workspace: "ws1", workspace_name: "Team", name: "studio", peers: [], revocations: [] }] });
  w.restore = full("renameSync", (_from, dest) => dest === statePath(w.data));
  w.fake.push(w.key.id);
  // (ended, or taken as a frame not written: whichever comes, at once)
  await w.until(Promise.race([w.ended(), w.said(/was not taken; taken as it says it again/).then(() => {})]));
  assert.equal(w.fatals.length, 1);
  assert.equal(w.fatals[0]?.name, "HandoverFailed", String(w.fatals[0]));
  assert.equal(w.lines.filter((l) => /was not taken; taken as it says it again/.test(l.message)).length, 0, "not said as a frame not taken");
  assert.ok(w.lines.some((l) => l.level === "ERROR" && /handover failed half way/.test(l.message)));
  assert.deepEqual(w.escaped, []);
});

test("a listener of cloud.json that throws is said, the others told, and the frame written stays taken", () => {
  const w = twoLocks("sf-listener-");
  const lines: Line[] = [];
  hearLines((l) => void lines.push(l));
  try {
    let told = 0;
    const offs = [w.cloud.listen(() => told++), w.cloud.listen(() => {
      throw new Error("a listener's own failure");
    }), w.cloud.listen(() => told++)];
    const rostersSaid = w.cloud.rostersSaid;
    presenceTs.applyState(w.cloud, JSON.stringify({
      type: "state", workspace: "ws_home", workspace_name: "Home renamed", name: "box", origin: "https://stillfail.test", relay_urls: [],
      peers: [{ id: w.station, name: "box" }], grant_keys: null, revocations: [],
      workspaces: [{ workspace: "ws_join", workspace_name: "Join", name: "box", peers: [], revocations: [] }],
    }));
    assert.equal(told, 2, "the other listeners told");
    assert.equal(JSON.parse(readFileSync(statePath(w.data), "utf8")).workspace_name, "Home renamed", "written");
    assert.equal(w.cloud.state?.workspace_name, "Home renamed", "and taken in this process");
    assert.equal(w.cloud.rostersSaid, rostersSaid + 1, "nothing put back");
    assert.ok(lines.some((l) => l.level === "ERROR" && l.at === "cloud" && l.fields?.error === "a listener's own failure"));
    for (const off of offs) off();
  } finally {
    hearLines(null);
    w.close();
  }
});

test("a listener that throws as cloud.json's watch reads it again is said, and nothing escapes the watch", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "sf-watch-listener-"));
  mkdirSync(meshDir(data), { recursive: true });
  const station = loadKey(data).id;
  const at = (name: string) => ({ origin: "https://stillfail.test", station, workspace: "ws_home", workspace_name: name, name: "box", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }) as any;
  writeState(data, at("Home"));
  const cloud = new Cloud(data);
  const escaped: unknown[] = [];
  const monitor = (error: unknown) => void escaped.push(error);
  process.on("uncaughtExceptionMonitor", monitor);
  t.after(() => {
    process.off("uncaughtExceptionMonitor", monitor);
    cloud.close();
    rmSync(data, { recursive: true, force: true });
  });
  let heard: () => void = () => {};
  const read = new Promise<void>((resolve) => (heard = resolve));
  cloud.listen(() => cloud.state?.workspace_name === "Renamed" && heard());
  cloud.listen(() => {
    throw new Error("a listener's own failure");
  });
  // Written by another process (`stillfail` at the machine): the watch reads it again and tells the listeners.
  writeState(data, at("Renamed"));
  await read;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(escaped, [], "nothing thrown out of the watch");
});

test("a frame that would hand over no lock (the home one pinned, the workspace's not) asks no room and is taken as before", () => {
  const w = twoLocks("sf-handover-none-", false);
  const opened: string[] = [];
  const real = fsModule.openSync;
  (fsModule as any).openSync = (p: any, ...rest: any[]) => {
    if (typeof p === "string" && p.includes(".handover-room-")) opened.push(p);
    return (real as any)(p, ...rest);
  };
  syncBuiltinESMExports();
  const restore = full("renameSync", (_from, dest) => dest !== undefined && dest.includes(".handover-room-"));
  try {
    const said = w.cloud.rostersSaid;
    presenceTs.applyState(w.cloud, takeOver(w.station, true));
    assert.deepEqual(opened, [], "no room asked");
    assert.equal(w.cloud.rostersSaid, said + 1, "the frame taken");
    assert.equal(w.cloud.state?.workspace, "ws_home", "the station where its lock keeps it");
    assert.equal(w.cloud.chain()?.state?.genesis, entryHash(w.home));
  } finally {
    restore();
    (fsModule as any).openSync = real;
    syncBuiltinESMExports();
    w.close();
  }
});

test("the room a handover asks, left by a process that ended before it removed it, is removed as it is asked again", () => {
  const w = twoLocks("sf-handover-left-");
  try {
    const left = [join(meshDir(w.data), ".handover-room-99999"), join(meshDir(w.data), "locks", ".handover-room-99999")];
    for (const p of left) fsModule.writeFileSync(p, "left");
    presenceTs.applyState(w.cloud, takeOver(w.station, true));
    assert.equal(w.cloud.state?.workspace, "ws_join", "handed over");
    for (const p of left) assert.equal(existsSync(p), false, `${basename(p)} removed`);
    assert.deepEqual([...readdirOf(meshDir(w.data)), ...readdirOf(join(meshDir(w.data), "locks"))].filter((n) => n.startsWith(".handover-room-")), []);
  } finally {
    w.close();
  }
});

for (const how of ["the change", "its text"] as const) {
  test(`cloud.json's change that throws (${how}) puts the state back as it was, tells none, and writes nothing`, () => {
    const w = twoLocks("sf-update-throws-");
    try {
      let told = 0;
      const off = w.cloud.listen(() => told++);
      const before = structuredClone(w.cloud.state);
      const onDisk = readFileSync(statePath(w.data), "utf8");
      const written = (w.cloud as any).written;
      assert.throws(() => w.cloud.update((st) => {
        st.grant_keys = { keys: [{ kid: "k9" }] };
        st.revocations = [{ kind: "device", id: "d9", at: 9 }];
        if (how === "the change") throw new Error("a change's own failure");
        (st as any).name = 1n;
      }));
      assert.deepEqual(w.cloud.state, before, "the state as it was, field by field");
      assert.equal(told, 0, "none told");
      assert.equal((w.cloud as any).written, written, "what was written last as it was");
      assert.equal(readFileSync(statePath(w.data), "utf8"), onDisk);
      off();
    } finally {
      w.close();
    }
  });
}

test("a private file a nearly full disk takes a part of at a time is written whole; one it takes none of is refused, the file as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-short-write-"));
  const real = fsModule.writeSync;
  try {
    const path = join(dir, "state.json");
    const text = `{"a":"${"x".repeat(40)}"}\n`;
    // Three bytes, then eight, then the rest.
    const takes = [3, 8];
    (fsModule as any).writeSync = (fd: number, buf: Uint8Array, off?: number, len?: number) => {
      const most = takes.shift();
      const from = typeof off === "number" ? off : 0;
      const left = typeof len === "number" ? len : buf.length - from;
      return real(fd, buf, from, most === undefined ? left : Math.min(most, left));
    };
    syncBuiltinESMExports();
    filesTs.writePrivate(path, text);
    assert.equal(readFileSync(path, "utf8"), text, "written whole");
    // None taken at all.
    (fsModule as any).writeSync = () => 0;
    syncBuiltinESMExports();
    assert.throws(() => filesTs.writePrivate(path, `{"b":1}\n`), (e: NodeJS.ErrnoException) => e.code === "ENOSPC");
    assert.equal(readFileSync(path, "utf8"), text, "the file as it was");
    assert.deepEqual(readdirOf(dir).filter((n) => n.endsWith(".tmp")), [], "nothing left beside it");
  } finally {
    (fsModule as any).writeSync = real;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a removal held in this process is let go once cloud.json is another station's or workspace's", () => {
  const w = twoLocks("sf-removal-other-");
  try {
    w.cloud.holdRemoval(1_800_000_000, 404);
    assert.equal(w.cloud.removed(), true);
    // Enrolled again at the machine, in another workspace.
    writeState(w.data, { ...JSON.parse(readFileSync(statePath(w.data), "utf8")), workspace: "ws_other" });
    w.cloud.reload();
    assert.equal(w.cloud.removed(), false, "not removed from the workspace it is in now");
    assert.equal(w.cloud.removalUnwritten(), false, "the removal of before let go");
    // And not taken up again should the workspace of before come back.
    writeState(w.data, { ...JSON.parse(readFileSync(statePath(w.data), "utf8")), workspace: "ws_home" });
    w.cloud.reload();
    assert.equal(w.cloud.removed(), false);
  } finally {
    w.close();
  }
});

test("a state frame whose cloud.json a full disk refuses changes nothing this process holds of the roster or the locks", () => {
  const w = twoLocks("sf-frame-memory-");
  try {
    presenceTs.applyState(w.cloud, JSON.stringify({
      type: "state", workspace: "ws_home", workspace_name: "Home", name: "box", origin: "https://stillfail.test", relay_urls: [],
      peers: [{ id: w.station, name: "box" }], grant_keys: null, revocations: [], lock: null,
      workspaces: [{ workspace: "ws_join", workspace_name: "Join", name: "box", peers: [], revocations: [], lock: { seq: 0, hash: entryHash(w.joined) } }],
    }));
    w.cloud.lapsed();
    const was = {
      reached: w.cloud.reached, peersCurrent: w.cloud.peersCurrent, rostersSaid: w.cloud.rostersSaid,
      peers: structuredClone(w.cloud.filtered(w.cloud.state!).peers), seqs: [...w.cloud.planeLockSeqs], seq: w.cloud.planeLockSeq,
    };
    assert.ok(w.cloud.planeLockSeqs.has("ws_join"));
    const restore = full("renameSync", (_from, dest) => dest === statePath(w.data));
    try {
      // A new roster, and the joined workspace no longer listed.
      assert.throws(() => presenceTs.applyState(w.cloud, JSON.stringify({
        type: "state", workspace: "ws_home", workspace_name: "Home", name: "box", origin: "https://stillfail.test", relay_urls: [],
        peers: [{ id: w.station, name: "box" }, { id: "ab".repeat(32), name: "other" }], grant_keys: null, revocations: [], workspaces: [],
      })), /ENOSPC/);
    } finally {
      restore();
    }
    assert.equal(w.cloud.reached, was.reached);
    assert.equal(w.cloud.peersCurrent, was.peersCurrent);
    assert.equal(w.cloud.rostersSaid, was.rostersSaid, "no new roster counted");
    assert.deepEqual(w.cloud.filtered(w.cloud.state!).peers, was.peers, "the roster gone by is the one written");
    assert.deepEqual([...w.cloud.planeLockSeqs], was.seqs, "the joined workspace's lock as the plane said it before");
    assert.equal(w.cloud.planeLockSeq, was.seq);
  } finally {
    w.close();
  }
});

test("lock entries the plane brings that a full disk refuses to write are not taken for its chain parting", () => {
  const w = twoLocks("sf-take-full-");
  try {
    // The plane's head is one this station does not keep yet: the entry it brings now.
    const next = simSigned({ v: 1, ws: "ws_home", seq: 1, prev: entryHash(w.home), at: 1_800_000_001, kind: "member", body: { sub: "s2", email: "b@example.test", role: "member" } }, simKey(9201));
    w.cloud.planeLockHashes.set("", entryHash(next));
    const sent: any[] = [];
    const lines: Line[] = [];
    hearLines((l) => void lines.push(l));
    const restore = full("renameSync", (_from, dest) => dest === lockPath(w.data));
    try {
      assert.throws(() => presenceTs.applyState(w.cloud, JSON.stringify({ type: "lock", entries: [next] }), (f) => void sent.push(f)), /ENOSPC/);
    } finally {
      restore();
      hearLines(null);
    }
    assert.equal(sent.length, 0, `no lock.put given the plane: ${JSON.stringify(sent)}`);
    assert.equal(lines.filter((l) => /parted/.test(l.message)).length, 0, "no parting said");
    // Written once the disk has room: the plane's head is kept, nothing parted.
    presenceTs.applyState(w.cloud, JSON.stringify({ type: "lock", entries: [next] }), (f) => void sent.push(f));
    assert.equal(w.cloud.chain()?.state?.seq, 1);
    assert.equal(sent.length, 0, JSON.stringify(sent));
  } finally {
    w.close();
  }
});

test("a file under run/ an event writes, refused by a full disk, is given back and never thrown", () => {
  const data = mkdtempSync(join(tmpdir(), "sf-run-full-"));
  try {
    const path = join(data, "run", "ports.json");
    const refused = filesTs.tellInRun(path, "{}\n", (p) => {
      throw enospc("open", p);
    });
    assert.equal((refused as NodeJS.ErrnoException | null)?.code, "ENOSPC");
    assert.equal(filesTs.tellInRun(path, `{"admin":4760}\n`), null);
    assert.equal(readFileSync(path, "utf8"), `{"admin":4760}\n`);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

/// A full disk as it refuses `path` written: written in place, the file is cut to nothing and then the write refused;
/// written beside it, the file beside is refused as it opens. Given back: what puts the disk back.
function fullAt(path: string): () => void {
  const real = { writeFileSync: fsModule.writeFileSync, openSync: fsModule.openSync };
  (fsModule as any).writeFileSync = (p: any, ...rest: any[]) => {
    if (p !== path) return (real.writeFileSync as any)(p, ...rest);
    real.writeFileSync(p, "");
    throw enospc("write", p);
  };
  (fsModule as any).openSync = (p: any, ...rest: any[]) => {
    if (typeof p === "string" && p.startsWith(`${path}.`)) throw enospc("open", p);
    return (real.openSync as any)(p, ...rest);
  };
  syncBuiltinESMExports();
  return () => {
    Object.assign(fsModule, real);
    syncBuiltinESMExports();
  };
}

for (const name of ["ports.json", "mcp.json"]) {
  test(`run/${name}, refused by a full disk as it is written again, is given back and keeps what it said before`, () => {
    const data = mkdtempSync(join(tmpdir(), "sf-run-kept-"));
    try {
      const path = name === "mcp.json" ? mcpPortFile(data) : join(data, "run", name);
      const before = name === "mcp.json" ? `{"port":4750}\n` : `{"admin":4760}\n`;
      assert.equal(filesTs.tellInRun(path, before), null);
      const restore = fullAt(path);
      let refused: Error | null;
      try {
        refused = filesTs.tellInRun(path, name === "mcp.json" ? `{"port":4751}\n` : `{"admin":4761}\n`);
      } finally {
        restore();
      }
      assert.equal((refused as NodeJS.ErrnoException | null)?.code, "ENOSPC");
      assert.equal(readFileSync(path, "utf8"), before, "what it said before, whole");
      if (name === "mcp.json") assert.equal(rememberedMcpPort(data), 4750, "the port written before is still the one remembered");
      assert.deepEqual(readdirOf(join(data, "run")).filter((n) => n.endsWith(".tmp")), [], "nothing left beside it");
      assert.equal(filesTs.tellInRun(path, `{"port":4751}\n`), null, "written once the disk has room");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
}

test("what follows each change of cloud.json goes on after one whose write a full disk refused", async () => {
  const changes = Effect.runSync(Queue.unbounded<void>());
  const seen: number[] = [];
  const lines: Line[] = [];
  hearLines((l) => void lines.push(l));
  let heard: (() => void) | null = null;
  const fiber = Effect.runFork(fibersTs.eachHeard(Stream.fromQueue(changes), "station", "not all done", async () => {
    seen.push(seen.length + 1);
    heard?.();
    if (seen.length === 1) throw enospc("rename", "cloud.json.1.1.tmp", "cloud.json");
  }));
  // (the fiber ending fails the wait at once: no change after it would ever be heard)
  const ended = Effect.runPromise(Fiber.await(fiber)).then(() => {
    throw new Error("what follows the changes ended");
  });
  ended.catch(() => {});
  const change = (n: number) => Promise.race([ended, new Promise<void>((resolve) => {
    heard = () => seen.length >= n && resolve();
    Effect.runSync(Queue.offer(changes, undefined));
  })]);
  try {
    await change(1);
    await change(2);
    await change(3);
    assert.deepEqual(seen, [1, 2, 3], "each change after the refused one followed");
    const said = lines.find((l) => l.level === "ERROR" && l.at === "station");
    assert.equal(said?.fields?.code, "ENOSPC");
  } finally {
    hearLines(null);
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
});
