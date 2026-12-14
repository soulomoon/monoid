import { sbxWakeHandle } from "../src/mesh/wake-handle.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue, Stream } from "effect";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { PeerBus } from "../src/mesh/bus.ts";
import { HubClient } from "../src/mesh/hub-client.ts";
import { effectiveHubSettings, followHub, hubCursorPath, hubIdle, hubWorkspaces, startHub } from "../src/mesh/hub-sync.ts";
import { SLEEP_EXIT, sleepAction } from "../src/ops/launcher.ts";
import { HUB_CONNECTORS, HUB_PROTOCOL } from "../src/mesh/hub-protocol.ts";
import { followMarks, StationMarks } from "../src/mesh/station-marks.ts";
import { MeshSide } from "../src/services.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

test("HubClient: dynamic tokenProvider fetches, caches, and refreshes station ML-DSA-87 JWT on workspace change or expiry", async () => {
  const hub = new MockHub();
  const timers = manualTimers();
  let nowMs = 1_700_000_000_000;
  let workspaces = ["ws-1"];
  let calls = 0;
  const seenPkSha: string[] = [];

  const station = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-auto",
    workspaces: () => workspaces,
    cursorPath: null,
    dial: hub.dial,
    after: timers.after,
    now: () => nowMs,
    tokenProvider: async (pkSha256) => {
      calls++;
      seenPkSha.push(pkSha256);
      return {
        token: `jwt-${calls}`,
        expiresAt: Math.floor(nowMs / 1000) + 3600,
        workspaces: [...workspaces],
      };
    },
  });

  station.start();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 1);
  assert.equal(seenPkSha[0]!.length, 64);

  // Reconnect while token is fresh & workspaces unchanged -> reuses cached token (0 extra calls).
  station.reconnect();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 1);

  // No-op workspacesChanged() returns false and does not reconnect.
  assert.equal(station.workspacesChanged(), false);
  assert.equal(calls, 1);

  // Workspaces change -> returns true, invalidates cached token and fetches fresh JWT covering new workspace.
  workspaces = ["ws-1", "ws-2"];
  assert.equal(station.workspacesChanged(), true);
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 2);

  // Advance clock within 10-minute refresh margin -> reconnect fetches fresh JWT.
  nowMs += 3100 * 1000;
  station.reconnect();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 3);

  station.stop();
});

test("HubClient: a workspace notice repeating what the socket will say leaves it be, before and after its hello", async () => {
  // Each dial is held by the test: it says when the hub's challenge comes, and when each token answer comes.
  type Held = { on: { open: () => void; message: (t: string) => void; close: (c: number, r: string) => void }; hellos: any[]; closed: boolean };
  const socks: Held[] = [];
  const dial = (_url: string, on: Held["on"]) => {
    const held: Held = { on, hellos: [], closed: false };
    socks.push(held);
    return {
      send(text: string | Uint8Array) {
        const frame = JSON.parse(String(text));
        if (frame.type === "hello") held.hellos.push(frame);
      },
      close() {
        held.closed = true;
      },
    };
  };
  const challenge = (i: number) => {
    socks[i]!.on.open();
    socks[i]!.on.message(JSON.stringify({ type: "challenge", nonce: `n-${i}` }));
  };
  const welcome = (i: number) =>
    socks[i]!.on.message(JSON.stringify({ type: "welcome", protocol: HUB_PROTOCOL, hubId: "h1", station: "st-dup", epoch: socks[i]!.hellos[0].epoch, caps: [HUB_CONNECTORS] }));
  const answers: Array<(allowed: string[]) => void> = [];
  const timers = manualTimers();
  const nowMs = 1_700_000_000_000;
  let workspaces = ["ws-b", "ws-a"];
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-dup",
    workspaces: () => workspaces,
    cursorPath: null,
    dial,
    after: timers.after,
    now: () => nowMs,
    tokenProvider: () =>
      new Promise((resolve) => {
        answers.push((allowed) => resolve({ token: `jwt-${answers.length}`, expiresAt: Math.floor(nowMs / 1000) + 7200, workspaces: allowed }));
      }),
  });
  const turn = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  client.start();
  assert.equal(socks.length, 1);
  // Before the challenge: the notice that comes with every dial (the same set, reordered, repeated) is not a change.
  assert.equal(client.workspacesChanged(), false);
  workspaces = ["ws-a", "ws-b", "ws-a"];
  assert.equal(client.workspacesChanged(), false);
  assert.equal(client.counts.dials, 1);
  assert.equal(socks[0]!.closed, false);

  // A real change closes it and dials again at once; the same notice right after leaves the new socket be.
  workspaces = ["ws-a", "ws-c"];
  assert.equal(client.workspacesChanged(), true);
  assert.equal(socks[0]!.closed, true);
  assert.equal(client.counts.dials, 2);
  assert.equal(client.workspacesChanged(), false);
  assert.equal(client.counts.dials, 2);

  // Two changes while hellos wait on their tokens: each closes its socket at once, and neither old answer, coming
  // before or after the newest socket's hello, sends a hello or alters what is compared.
  challenge(1);
  await turn();
  assert.equal(answers.length, 1);
  assert.equal(client.workspacesChanged(), false);
  workspaces = ["ws-c"];
  assert.equal(client.workspacesChanged(), true);
  assert.equal(socks[1]!.closed, true);
  challenge(2);
  await turn();
  assert.equal(answers.length, 2);
  assert.equal(client.workspacesChanged(), false);
  workspaces = ["ws-c", "ws-g"];
  assert.equal(client.workspacesChanged(), true);
  assert.equal(socks[2]!.closed, true);
  assert.equal(client.counts.dials, 4);
  answers[0]!(["ws-a", "ws-c"]);
  await turn();
  assert.deepEqual(socks[1]!.hellos, []);
  assert.equal(client.workspacesChanged(), false);
  challenge(3);
  await turn();
  answers[2]!(["ws-c", "ws-g"]);
  await turn();
  assert.deepEqual(socks[3]!.hellos.map((h) => h.workspaces), [["ws-c", "ws-g"]]);
  welcome(3);
  assert.equal(client.connected(), true);
  answers[1]!(["ws-c"]);
  await turn();
  assert.deepEqual(socks[2]!.hellos, []);
  assert.equal(client.workspacesChanged(), false);
  assert.equal(client.carriesConnectors("ws-g"), true);
  assert.equal(socks[3]!.closed, false);
  assert.equal(client.counts.dials, 4);

  // Leaving every workspace is a change, said at once; the empty set said is then the set compared.
  workspaces = [];
  assert.equal(client.workspacesChanged(), true);
  assert.equal(client.counts.dials, 5);
  assert.equal(client.workspacesChanged(), false);
  challenge(4);
  await turn();
  answers[3]!([]);
  await turn();
  assert.deepEqual(socks[4]!.hellos.map((h) => h.workspaces), [[]]);
  welcome(4);
  assert.equal(client.workspacesChanged(), false);
  assert.equal(client.counts.dials, 5);

  // After a hello, what it really said decides: a token that allows less leaves the rest to be said again.
  workspaces = ["ws-d", "ws-e"];
  assert.equal(client.workspacesChanged(), true);
  assert.equal(client.counts.dials, 6);
  challenge(5);
  await turn();
  answers[4]!(["ws-d"]);
  await turn();
  assert.deepEqual(socks[5]!.hellos.map((h) => h.workspaces), [["ws-d"]]);
  welcome(5);
  assert.equal(client.connected(), true);
  assert.equal(client.workspacesChanged(), true);
  assert.equal(client.counts.dials, 7);
  client.stop();
});

test("hubWorkspaces excludes locked (safe-mode) and non-allowlisted workspaces; effectiveHubSettings and hubCursorPath", () => {
  const lockedSet = new Set<string>(["ws-locked"]);
  const multiCloud = {
    state: {
      workspace: "ws-home",
      hub: { url: "https://hub.example.com", workspaces: ["ws-home", "ws-locked", "ws-other"] },
    },
    peersCurrent: true,
    home: () => "ws-home",
    fullMemberships: () => [
      { workspace: "ws-home", revocations: [], peers: [] },
      { workspace: "ws-locked", revocations: [], peers: [] },
      { workspace: "ws-off", revocations: [], peers: [] },
    ],
    locked: (ws: string | null) => {
      const id = ws === null ? "ws-home" : ws;
      return lockedSet.has(id) ? { waiting: false } : null;
    },
  } as any;

  // Without allowlist: excludes locked ws-locked, keeps unlocked ws-home & ws-off.
  assert.deepEqual(hubWorkspaces(multiCloud, null), ["ws-home", "ws-off"]);
  // With allowlist: excludes BOTH ws-locked (safe mode) AND ws-off (not in allowlist).
  assert.deepEqual(hubWorkspaces(multiCloud, ["ws-home", "ws-locked"]), ["ws-home"]);
  // Locking home workspace excludes it immediately, and effectiveHubSettings returns null when all allowlisted workspaces are locked.
  lockedSet.add("ws-home");
  assert.deepEqual(hubWorkspaces(multiCloud, ["ws-home", "ws-locked"]), []);
  assert.equal(effectiveHubSettings({}, multiCloud, {}), null);

  // Unlocking ws-home enables Cloud-managed Hub; local hub.url still overrides Cloud.
  lockedSet.delete("ws-home");
  const effCloud = effectiveHubSettings({}, multiCloud, {});
  assert.ok(effCloud);
  assert.equal(effCloud.cloudManaged, true);
  assert.equal(effCloud.settings.url, "wss://hub.example.com/v1/hub/ws");

  const effLocal = effectiveHubSettings({ hub: { url: "wss://local.example.com/v1/hub/ws", token: "tok" } }, multiCloud, {});
  assert.ok(effLocal);
  assert.equal(effLocal.cloudManaged, false);
  assert.equal(effLocal.settings.url, "wss://local.example.com/v1/hub/ws");

  assert.equal(effectiveHubSettings({ hub: { mode: "serverless" } }, multiCloud, {})?.settings.mode, "serverless");
  assert.equal(effectiveHubSettings({}, multiCloud, { STILLFAIL_HUB_MODE: "serverless" })?.settings.mode, "serverless");
  assert.equal(effectiveHubSettings({ hub: { mode: "resident" } }, multiCloud, { STILLFAIL_HUB_MODE: "serverless" })?.settings.mode, "resident");

  // hubCursorPath isolates persisted inbox cursors per Hub URL.
  const p1 = hubCursorPath("/tmp/station-data", "wss://hub-a.example.com/v1/hub/ws");
  const p2 = hubCursorPath("/tmp/station-data", "wss://hub-b.example.com/v1/hub/ws");
  assert.notEqual(p1, p2);
});

test("HubClient: unauthorized error before welcome invalidates cached JWT for immediate refresh on reconnect", async () => {
  const timers = manualTimers();
  let nowMs = 1_700_000_000_000;
  let tokenCalls = 0;
  let helloCount = 0;
  const seenTokens: string[] = [];

  const dial = (_url: string, on: { open: () => void; message: (t: string) => void; close: (c: number, r: string) => void }) => {
    const sock = {
      send(text: string) {
        const frame = JSON.parse(text);
        if (frame.type === "hello") {
          helloCount++;
          seenTokens.push(frame.token);
          if (helloCount === 1) {
            on.message(JSON.stringify({ type: "error", code: "unauthorized", error: "rotated key" }));
            on.close(1008, "unauthorized");
          } else {
            on.message(JSON.stringify({ type: "welcome", protocol: HUB_PROTOCOL, hubId: "h1", station: "st-rot", epoch: frame.epoch }));
          }
        }
      },
      close() {},
    };
    queueMicrotask(() => {
      on.open();
      on.message(JSON.stringify({ type: "challenge", nonce: `n-${helloCount + 1}` }));
    });
    return sock;
  };

  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-rot",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    dial,
    after: timers.after,
    now: () => nowMs,
    tokenProvider: async () => {
      tokenCalls++;
      return { token: `jwt-v${tokenCalls}`, expiresAt: Math.floor(nowMs / 1000) + 7200, workspaces: ["ws-1"] };
    },
  });

  client.start();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tokenCalls, 1);
  assert.equal(client.connected(), false);

  // Backoff reconnect must fetch a fresh JWT instead of reusing rejected jwt-v1.
  timers.fire(10_000);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tokenCalls, 2);
  assert.deepEqual(seenTokens, ["jwt-v1", "jwt-v2"]);
  assert.equal(client.connected(), true);
  client.stop();
});

test("cloud Hub rotation keeps the new token off the saved Hub and admin disable closes the new connection", async () => {
  const data = mkdtempSync(join(tmpdir(), "hub-reload-"));
  const station = "a".repeat(64);
  const workspace = "ws-home";
  const oldUrl = "ws://127.0.0.1:8001/v1/hub/ws";
  const newUrl = "ws://127.0.0.1:8002/v1/hub/ws";
  const oldHub = new MockHub();
  const newHub = new MockHub();
  const token = "new-hub-token";
  const receivedTokens: Array<string | undefined> = [];
  newHub.drop = (frame) => {
    if (frame.type === "hello") receivedTokens.push(frame.token);
    return false;
  };
  writeState(data, {
    origin: "https://app.still.fail", station, workspace, workspace_name: "Home", name: "s0",
    relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
    hub: { url: oldUrl, workspaces: [workspace] },
  });
  const cloud = new Cloud(data, false);
  const changes = Stream.callback<void>((queue) => Effect.acquireRelease(
    Effect.sync(() => cloud.listen(() => void Queue.offerUnsafe(queue, undefined))),
    (unlisten) => Effect.sync(unlisten),
  ));
  const roster = { type: "state", workspace, peers: [{ id: station, name: "s0" }] };
  let tokenRequests = 0;
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const side = yield* MeshSide;
      const peers = new PeerBus({ sleep: async () => {} });
      peers.on("describe", async () => ({ name: "s0" }));
      const current = yield* followHub({
        state: cloud, changes,
        hubToken: () => Effect.sync(() => {
          tokenRequests++;
          return { hub_url: "http://127.0.0.1:8002", token, expires_at: 2_000_000_000, workspaces: [workspace] };
        }),
      }, () => ({}), {
        station, data, peers, side,
        dial: (url, on) => {
          assert.ok(url === oldUrl || url === newUrl);
          return (url === oldUrl ? oldHub : newHub).dial(url, on);
        },
        iroh: async () => { throw new Error("unexpected iroh request"); },
        answerDirectory: async () => ({}),
      });

      yield* Effect.promise(() => settle(oldHub));
      assert.ok(oldHub.counts.dials > 0);
      assert.ok(tokenRequests > 0);
      assert.equal(oldHub.frames("in", "hello"), 0, "the saved Hub receives no hello with the new token");
      assert.equal(oldHub.open(), 0);

      applyState(cloud, JSON.stringify({ ...roster, hub: { url: newUrl, workspaces: [workspace] } }));
      yield* Effect.promise(() => settle(newHub));
      assert.deepEqual(receivedTokens, [token]);
      const active = current();
      assert.ok(active);
      assert.ok(active.carries(workspace));
      const epoch = active.client.epoch;

      cloud.reload();
      yield* Effect.promise(() => settle(newHub));
      assert.equal(current(), active);
      assert.ok(active.carries(workspace));

      applyState(cloud, JSON.stringify(roster));
      yield* Effect.promise(() => settle(newHub));
      assert.equal(current(), undefined, "the change stream closes the Hub while the mesh scope is still open");
      assert.equal(side.hub?.current, null);
      assert.equal(active.client.connected(), false);
      assert.equal(newHub.open(), 0);
      assert.equal(active.client.epoch, epoch);
      assert.equal(newHub.counts.dials, 1);
    }).pipe(Effect.provide(MeshSide.layer))));
  } finally {
    await cloud.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("startHub: refuses inbound ask.in for locked & non-allowlisted workspaces and fails over to P2P when Hub disconnects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-start-test-"));
  try {
    const hub = new MockHub();
    const sentFrames: any[] = [];
    let stationOnMessage: ((text: string) => void) | null = null;
    const spyDial: typeof hub.dial = (url, on) => {
      stationOnMessage = on.message;
      const inner = hub.dial(url, on);
      return {
        send: (text) => {
          if (typeof text === "string") sentFrames.push(JSON.parse(text));
          inner.send(text);
        },
        close: () => inner.close(),
      };
    };

    const peerId = "b".repeat(64);
    const myId = "a".repeat(64);
    const lockedSet = new Set(["ws-locked"]);
    const listeners = new Set<() => void>();
    const cloud = {
      data: dir,
      path: join(dir, "cloud.json"),
      state: {
        station: myId,
        workspace: "ws-open",
        hub: { url: "ws://127.0.0.1/v1/hub/ws", workspaces: ["ws-open", "ws-locked"] },
        joined: [
          { workspace: "ws-locked", peers: [{ id: peerId }] },
          { workspace: "ws-off", peers: [{ id: peerId }] },
        ],
        peers: [{ id: peerId }],
      },
      peersCurrent: true,
      home: () => "ws-open",
      membership: (ws: string) =>
        ws === "ws-open" || ws === "ws-locked" || ws === "ws-off"
          ? { workspace: ws, home: ws === "ws-open", revocations: [], peers: [{ id: peerId }] }
          : null,
      fullMemberships: () => [
        { workspace: "ws-open", home: true, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-locked", home: false, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-off", home: false, revocations: [], peers: [{ id: peerId }] },
      ],
      memberships: () => [
        { workspace: "ws-open", home: true, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-locked", home: false, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-off", home: false, revocations: [], peers: [{ id: peerId }] },
      ],
      rigIn: () => null,
      rigOf: () => null,
      unprotected: () => [],
      waiting: () => false,
      rigs: () => [],
      chain: () => null,
      lockOff: () => null,
      locked: (ws: string | null) => {
        const id = ws === null ? "ws-open" : ws;
        return lockedSet.has(id) ? { waiting: false } : null;
      },
      listen: (f: () => void) => {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    } as any;

    const handled: { ws: string; from: string; method: string }[] = [];
    const peers = {
      async handle(ws: string, from: string, req: any) {
        handled.push({ ws, from, method: String(req?.method ?? "") });
        return { ok: true, ws };
      },
    } as any;
    const irohCalls: { peer: string; ws: string | null; method: string }[] = [];
    const iroh = (async (peer: string, ws: string | null, req: any) => {
      irohCalls.push({ peer, ws, method: String(req?.method ?? "") });
      return { marks: {} };
    }) as any;
    const side = {
      hub: { current: null as any, listeners: new Set<(h: any) => void>() },
      peers: { route: null },
      busy: new Set<() => boolean>(),
    } as any;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* startHub(
            { url: "ws://127.0.0.1/v1/hub/ws", mode: "resident", fallback: true },
            {
              cloud,
              station: myId,
              data: dir,
              iroh,
              peers,
              side,
              cloudManaged: true,
              answerDirectory: async () => ({}),
              dial: spyDial,
            },
          );
          yield* Effect.promise(() => settle(hub));
          assert.equal(started.client.connected(), true);
          assert.equal(started.carries("ws-open"), true);
          assert.equal(started.carries("ws-locked"), false);
          assert.equal(started.carries("ws-off"), false);

          // 1. Rogue Hub injects ask.in & inbox.msg targeting locked workspace & non-allowlisted workspace: MUST be refused!
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "atk-locked", workspace: "ws-locked", from: peerId, request: { method: "describe" } }));
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "atk-off", workspace: "ws-off", from: peerId, request: { method: "describe" } }));
          stationOnMessage!(JSON.stringify({ type: "inbox.msg", seq: 1, msgId: "m-locked", workspace: "ws-locked", from: peerId, request: { method: "session.notice" } }));
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "ok-open", workspace: "ws-open", from: peerId, request: { method: "describe" } }));
          yield* Effect.promise(() => settle(hub));

          const errLocked = sentFrames.find((f) => f.type === "reply" && f.id === "atk-locked");
          const errOff = sentFrames.find((f) => f.type === "reply" && f.id === "atk-off");
          const okOpen = sentFrames.find((f) => f.type === "reply" && f.id === "ok-open");
          assert.equal(errLocked?.refused, true, "inbound ask.in on locked workspace must be refused");
          assert.equal(errOff?.refused, true, "inbound ask.in on non-allowlisted workspace must be refused");
          assert.equal(okOpen?.result?.ok, true, "inbound ask.in on allowed unlocked workspace succeeds");
          assert.deepEqual(handled.filter((h) => h.from === peerId).map((h) => h.ws), ["ws-open"]);
          assert.equal(handled.some((h) => h.ws === "ws-locked" || h.ws === "ws-off"), false);

          // 2. Disconnect failover: followMarks skips ws-open while Hub is connected, then immediately syncs over P2P on disconnect.
          const marks = new StationMarks(cloud);
          const p2pMarkCalls: string[] = [];
          const p2pCall = async (_peer: string, ws: string | null, req: any) => {
            p2pMarkCalls.push(`${ws ?? "ws-open"}:${req?.method}`);
            return { marks: {} };
          };
          const watchHub = (f: () => void) => {
            const listener = () => f();
            side.hub.listeners.add(listener);
            return () => { side.hub.listeners.delete(listener); };
          };
          const stopMarks = followMarks(marks, p2pCall, undefined, started.carries, watchHub);
          try {
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
            // While Hub is connected: ws-open is skipped (synced via HubSyncBridge), while ws-locked & ws-off sync P2P.
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-open:")), false);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-locked:")), true);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-off:")), true);

            // Hub drops -> carries("ws-open") becomes false & watchHub triggers immediate P2P failover!
            hub.cut(myId);
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
            assert.equal(started.carries("ws-open"), false);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-open:")), true, "followMarks must immediately fail over to P2P when Hub disconnects");
          } finally {
            stopMarks();
          }
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hello reads the injected handle afresh, omitting a missing or empty file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-handle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "handle");
  const hub = new MockHub();
  const hello: (string | undefined)[] = [];
  hub.drop = (f) => {
    if (f.type === "hello") hello.push(f.wake?.handle);
    return false;
  };
  const client = new HubClient({ url: "ws://127.0.0.1", station: "test", workspaces: () => ["test"], cursorPath: null, wakeHandleFile: path, dial: hub.dial });
  t.after(() => client.stop());
  for (const handle of [undefined, "21:34", "21:35", ""]) {
    if (handle !== undefined) {
      rmSync(path, { force: true });
      writeFileSync(path, handle + "\n", { mode: 0o400 });
    }
    const connected = new Promise<void>((resolve) => {
      const off = client.onConnected(() => { off(); resolve(); });
    });
    if (hello.length === 0) client.start();
    else { client.nextEpoch(); client.reconnect(); }
    await connected;
  }
  assert.deepEqual(hello, [undefined, "21:34", "21:35", undefined]);
});

test("Hub retirement preserves running port jobs and unexpired waits and requires launcher sleep support", () => {
  const store = {
    anyRunning: () => false, liveSessions: () => [], lastTurnsOf: () => new Map(),
    jobsRunning: () => [], awakeJobs: () => [], awakeWait: (now: number) => now < 2000,
  };
  assert.equal(hubIdle([() => true], store, 3000), false, "a busy port job is still busy");
  assert.equal(hubIdle([() => false], store, 1000), false, "waiting work keeps its timer");
  assert.equal(hubIdle([() => false], store, 3000), true);
  let exit = 0;
  let asked = false;
  const stop = () => { exit = SLEEP_EXIT; };
  assert.equal(sleepAction({ managed: true }, stop), undefined);
  sleepAction({ managed: true, sleep: () => { asked = true; } }, stop)!();
  assert.equal(asked, true);
  assert.equal(exit, 0);
  sleepAction({ managed: false }, stop)!();
  assert.equal(exit, 42);
});


test("L4ES metadata accepts quoted and plain IDs without reading other values", () => {
  const metadata = "SBX_WORKSPACE_ID='21'\nIGNORED=anything\nSBX_SANDBOX_ID=34\n";
  assert.equal(sbxWakeHandle(metadata), "21:34");
  assert.equal(sbxWakeHandle(metadata, "22"), "22:34");
  assert.equal(sbxWakeHandle(metadata, "not-an-id", "35"), undefined);
  assert.equal(sbxWakeHandle("SBX_WORKSPACE_ID=21"), undefined);
  assert.equal(sbxWakeHandle("", "1", "9007199254740992"), undefined);
});
