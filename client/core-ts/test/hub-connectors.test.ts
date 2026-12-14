import assert from "node:assert/strict";
import test from "node:test";
import { Clock, Effect, Queue } from "effect";
import { testClock } from "../../../station/test/hub-fakes.ts";
import type { Inner } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import type { DuplexSocket, Host, WsFrame } from "../src/host.ts";
import { hubOperation } from "../src/ops.ts";
import { Runner } from "../src/runtime.ts";
import { deleteHubConnect, moveToHub, moveToStation } from "../src/station/hub-connect-move.ts";
import { HubConnectors, mergeHubConnectSettings } from "../src/station/hub-connectors.ts";
import { HubConnectorRefused, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";

test("Hub capability gates connector calls and status events on the existing socket", async (t) => {
  for (const supported of [false, true]) {
    const inbox = Effect.runSync(Queue.unbounded<WsFrame | null>());
    const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
    const calls: string[] = [];
    const changes: [string, boolean][] = [];
    const sock = {
      take: Queue.take(inbox),
      send: (raw: WsFrame) => Effect.sync(() => {
        if (typeof raw !== "string") return;
        const frame = JSON.parse(raw);
        calls.push(frame.type);
        if (frame.type === "hello") {
          say({ type: "welcome", caps: supported ? ["streams-v1", "connectors"] : ["streams-v1"] });
        } else if (frame.type === "client.stations") {
          say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
        } else if (frame.type === "connect.list") {
          say({ type: "connect.status.event", workspace: "other", connectId: "example" });
          say({ type: "connect.status.event", workspace: "ws", connectId: "example" });
          say({ type: "connect.list.ok", id: frame.id, connects: [{ connectId: "example", kind: "slack" }] });
        } else {
          say({ type: "error", id: frame.id, code: "forbidden", error: "workspace owner required" });
        }
      }),
    } as DuplexSocket;
    const host = {
      nowMs: () => 0, monotonicMs: () => 0,
      websocketDuplex: () => Effect.sync(() => {
        say({ type: "challenge", nonce: "demo" });
        return sock;
      }),
    } as unknown as Host;
    const runner = new Runner();
    const wire = new HubStationWire({ request: () => Effect.fail(new CoreError("offline", "offline")) }, {
      host, runner, pqKey: makeClientHubPqKey(new Uint8Array(32)),
      hubFor: () => ({ url: "ws://127.0.0.1/hub" }),
      connectorsChanged: (workspace, available) => changes.push([workspace, available]),
    });
    t.after(() => { wire.closeAll(); runner.shutdown(); });
    if (supported) {
      const answer = await Effect.runPromise(wire.connector("ws", "connect.list"));
      assert.deepEqual(answer.connects, [{ connectId: "example", kind: "slack" }]);
      assert.equal(wire.connectorsAvailable("ws"), true);
      assert.deepEqual(changes, [["ws", true], ["ws", true]]);
      await assert.rejects(Effect.runPromise(wire.connector("ws", "connect.delete", { connectId: "example" })), HubConnectorRefused);
      wire.closeAll();
      assert.deepEqual(changes.at(-1), ["ws", false]);
    } else {
      await assert.rejects(Effect.runPromise(wire.connector("ws", "connect.list")), (e: unknown) => e instanceof CoreError && e.code === "unsupported");
      assert.equal(wire.connectorsAvailable("ws"), false);
      assert.deepEqual(calls, ["hello", "client.stations"]);
      assert.deepEqual(changes, []);
    }
  }
});

test("Slack callback locates the workspace from Hub OAuth state and preserves the Station path", () => {
  const code = "fictional-code";
  const state = "ws/hub~A123~nonce";
  assert.deepEqual(hubOperation("slack.installed", { code, state, workspace: "ws" }), {
    workspace: "ws", action: "admin", body: { kind: "slack", action: "installApp", params: { state, code } },
  });
  assert.equal(hubOperation("slack.installed", { state: "ws/st~A123~nonce", code }), null);
  assert.throws(() => hubOperation("slack.installed", { code, state, workspace: "other" }));
  assert.throws(() => hubOperation("slack.installed", { state: "ws/hub~A123", code }));
  assert.throws(() => hubOperation("connect.hubAdmin", { workspace: "ws", kind: "slack", action: "exportForStation", id: "test" }));
});

const prepared = {
  id: "connect", localId: "local", token: "demo", config: { kind: "feishu" },
  threads: [{ channel: "group", threadTs: "thread", station: "station" }],
  feishuThreads: { chats: {}, topics: {}, seen: {} },
};

test("Station handoff preserves provider threads and routes before enabling and finishing", async () => {
  const sent: unknown[][] = [];
  await Effect.runPromise(moveToHub((method, body) => Effect.sync(() => {
    sent.push([method, body]);
    if (method === "connect.list") return { connects: [] };
    if (method === "connect.upsert") return { revision: 42 };
    return {};
  }), (id, phase, body) => Effect.sync(() => {
    sent.push([id, phase, body]);
    return prepared;
  }), "local"));
  assert.deepEqual(sent, [
    ["local", "prepare", {}],
    ["connect.list", undefined],
    ["connect.upsert", { connectId: "connect", expectedRev: 0, config: { kind: "feishu", enabled: false } }],
    ["connect.admin", { connectId: "connect", action: "importThreads", params: prepared.feishuThreads }],
    ["connect.route", { connectId: "connect", channel: "group", threadTs: "thread", station: "station", expectedRev: 0 }],
    ["connect.upsert", { connectId: "connect", expectedRev: 42, config: { enabled: true } }],
    ["local", "finish", { token: "demo" }],
  ]);
});

test("Station handoff skips historical routes for retired non-source stations but aborts if source is absent", async () => {
  const mixed = {
    ...prepared,
    threads: [
      { channel: "C1", threadTs: "1.1", station: "retired-station" },
      { channel: "C2", threadTs: "2.2", station: "source-station" },
    ],
  };
  const routed: string[] = [];
  const res = await Effect.runPromise(moveToHub((method, body) => Effect.suspend<unknown, CoreError, never>(() => {
    if (method === "connect.list") return Effect.succeed({ connects: [] });
    if (method === "connect.upsert") return Effect.succeed({ revision: 7 });
    if (method === "connect.route") {
      if (body?.read === true) return Effect.succeed({ found: false, station: null, revision: 0 });
      if (body?.station === "retired-station") return Effect.fail(new HubConnectorRefused("invalid", "target station is not in this workspace"));
      routed.push(String(body?.station));
      return Effect.succeed({ revision: 1 });
    }
    return Effect.succeed({});
  }), (_id, _phase) => Effect.succeed(mixed), "local", "source-station"));
  assert.deepEqual(res, { id: "connect" });
  assert.deepEqual(routed, ["source-station"]);

  // If the active source station itself is unknown to Hub, migration still aborts.
  const phases: string[] = [];
  await assert.rejects(Effect.runPromise(moveToHub((method, body) => Effect.suspend<unknown, CoreError, never>(() => {
    if (method === "connect.list") return Effect.succeed({ connects: [] });
    if (method === "connect.upsert") return Effect.succeed({ revision: 7 });
    if (method === "connect.route") {
      if (body?.read === true) return Effect.succeed({ found: false, station: null, revision: 0 });
      return Effect.fail(new HubConnectorRefused("invalid", "target station is not in this workspace"));
    }
    return Effect.succeed({});
  }), (_id, phase) => Effect.sync(() => { phases.push(phase); return mixed; }), "local", "source-station")), /target station is not in this workspace/);
  assert.deepEqual(phases, ["prepare", "abort"]);
});

test("a refused activation aborts on the Station, and a lost successful activation only finishes", async () => {
  for (const lost of [false, true]) {
    const phases: string[] = [];
    let read = 0;
    const operation = moveToHub((method, body) => Effect.suspend<unknown, CoreError, never>(() => {
      if (method === "connect.list") return Effect.succeed({ connects: read++ === 0 ? [] : [{ connectId: "connect", enabled: true }] });
      if (method === "connect.upsert" && (body?.config as { enabled: boolean }).enabled) {
        return Effect.fail(lost ? new CoreError("hub_timeout", "lost") : new HubConnectorRefused("duplicate", "duplicate"));
      }
      return Effect.succeed({ revision: 42 });
    }), (_id, phase) => Effect.sync(() => { phases.push(phase); return prepared; }), "local");
    if (lost) {
      assert.deepEqual(await Effect.runPromise(operation), { id: "connect" });
      assert.deepEqual(phases, ["prepare", "finish"]);
    } else {
      await assert.rejects(Effect.runPromise(operation), /duplicate/);
      assert.deepEqual(phases, ["prepare", "abort"]);
    }
  }
});

test("move to Station waits for explicit lease release before exporting and deleting", async () => {
  const steps: string[] = [];
  const time = testClock();
  let listed = 0;
  const config = { enabled: false, kind: "feishu" };
  const work = moveToStation((method, body) => Effect.sync(() => {
    steps.push(method);
    if (method === "connect.list") {
      listed++;
      return { connects: [{ connectId: "connect", enabled: listed === 1, leaseHeld: listed !== 3, revision: listed === 1 ? 4 : 5 }] };
    }
    if (method === "connect.admin") return { result: { connectId: "connect", revision: 5, config, feishuThreads: prepared.feishuThreads } };
    if (method === "connect.delete") assert.deepEqual(body, { connectId: "connect", expectedRev: 5, cleanup: true });
    return { revision: 5 };
  }), (id, phase, body) => Effect.sync(() => {
    steps.push(phase);
    assert.equal(id, "connect");
    assert.deepEqual(body, { config, feishuThreads: prepared.feishuThreads });
    return { id: "local" };
  }), "connect", 4);
  const result = Effect.runPromise(Effect.provideService(work, Clock.Clock, time.clock));
  await time.begun(1);
  assert.deepEqual(steps, ["connect.list", "connect.upsert", "connect.list"]);
  await time.adjust(250);
  assert.deepEqual(await result, { id: "local" });
  assert.deepEqual(steps, ["connect.list", "connect.upsert", "connect.list", "connect.list", "connect.admin", "import", "connect.delete"]);
});

test("Hub edits preserve settings omitted by the caller", () => {
  const patches = [
    { domain: "lark", threads: true, directThreads: false },
    { team: { id: "T123", name: "Example" }, botImage: "https://example.com/bot.png" },
  ];
  for (const settings of patches) {
    const previous = { settings: { ...settings, botName: "Original" } };
    const patch = { settings: { botName: "Renamed" }, mode: "single-session" };
    assert.deepEqual(mergeHubConnectSettings(patch, previous), {
      ...patch, settings: { ...settings, botName: "Renamed" },
    });
    assert.equal(previous.settings.botName, "Original");
  }
});

test("delete waits for a running Hub connector to stop and uses its new revision", async () => {
  for (const removedWhileWaiting of [false, true]) {
    const time = testClock();
    const revisions: unknown[] = [];
    let listed = 0;
    const work = deleteHubConnect((method, body) => Effect.suspend<unknown, CoreError, never>(() => {
      if (method === "connect.delete") {
        revisions.push(body?.expectedRev);
        assert.equal(body?.cleanup, true);
        return revisions.length === 1
          ? Effect.fail(new HubConnectorRefused("unavailable", "connector is stopping"))
          : Effect.succeed({});
      }
      assert.equal(method, "connect.list");
      listed++;
      const row = { connectId: "connect", enabled: false, leaseHeld: listed === 1, revision: 8 };
      return Effect.succeed({ connects: removedWhileWaiting && listed > 1 ? [] : [row] });
    }), "connect", 5);
    const result = Effect.runPromise(Effect.provideService(work, Clock.Clock, time.clock));
    await time.begun(1);
    assert.deepEqual(revisions, [5]);
    await time.adjust(250);
    await result;
    assert.deepEqual(revisions, removedWhileWaiting ? [5] : [5, 8]);
  }
});

test("Hub probes again after failure and disconnect with no online Station", async (t) => {
  const time = testClock();
  const runner = new Runner(time.clock);
  const dials: number[] = [];
  let generation = 1;
  const wire = new HubStationWire({ request: () => Effect.fail(new CoreError("offline", "offline")) }, {
    host: {} as Host, runner, pqKey: makeClientHubPqKey(new Uint8Array(32)), hubFor: () => null,
  });
  wire.probeConnectors = (_workspace, current) => Effect.suspend(() => {
    assert.equal(current(), true);
    dials.push(generation);
    return dials.length === 1 ? Effect.fail(new CoreError("hub_down", "offline")) : Effect.void;
  });
  const connectors = new HubConnectors({
    runner,
    cloudSync: { workspaceHub: () => ({ account: "account", url: "ws://localhost/hub" }) },
    data: { shared: () => ({ role: "admin" }) },
    stations: { requests: { wire } },
    store: { authGen: { workspaceAuthGen: () => generation }, isAuthorized: () => true },
    workspaces: { owner: () => "account" },
    pendingAuthConfirm: new Map(),
  } as unknown as Inner);
  t.after(() => runner.shutdown());
  connectors.discover("ws");
  await time.begun(1);
  assert.deepEqual(dials, [1]);
  await time.adjust(2000);
  assert.deepEqual(dials, [1, 1]);

  connectors.changed("ws", false);
  await time.begun(2);
  await time.adjust(2000);
  assert.deepEqual(dials, [1, 1, 1]);

  connectors.changed("ws", false);
  await time.begun(3);
  generation = 2;
  connectors.discover("ws");
  await time.adjust(30000);
  assert.deepEqual(dials, [1, 1, 1, 2]);
});

test("an administrator can abort a pending transfer over Station without a Hub link", async () => {
  let role = "admin";
  const calls: unknown[][] = [];
  const connectors = new HubConnectors({
    workspaces: { owner: () => "account" },
    data: { shared: () => ({ role }) },
    store: { authGen: { workspaceAuthGen: () => 1 }, isAuthorized: () => true },
    pendingAuthConfirm: new Map(),
    stations: {
      requests: {
        wire: null,
        call: (_station: unknown, method: string, path: string, body: unknown, { guard }: { guard: () => boolean }) =>
          Effect.sync(() => {
            assert.equal(guard(), true);
            calls.push([method, path, body]);
            return null;
          }),
      },
      refreshWorkspace: () => {},
    },
  } as unknown as Inner);
  const resume = connectors.run({ action: "resume", id: "local", station: "ws/st", workspace: "ws", resume: "abort" });
  await Effect.runPromise(resume);
  assert.deepEqual(calls, [["POST", "/connects/local/hub/abort", { resume: true }]]);
  role = "member";
  await assert.rejects(Effect.runPromise(resume), (error: unknown) => error instanceof CoreError && error.code === "hub_connectors_unavailable");
  assert.equal(calls.length, 1);
});

test("a Hub model edit sends the original revision and refreshes from the Hub, never a station", async (t) => {
  const runner = new Runner(testClock().clock);
  t.after(() => runner.shutdown());
  const wire = new HubStationWire({ request: () => Effect.fail(new CoreError("offline", "offline")) }, {
    host: {} as Host, runner, pqKey: makeClientHubPqKey(new Uint8Array(32)), hubFor: () => null,
  });
  const calls: unknown[] = [];
  const bind = { runtime: "codex", model: "gpt-6.3-astra", effort: "medium" };
  let role = "admin";
  const refreshed = Promise.withResolvers<void>();
  wire.connectorsAvailable = () => true;
  wire.connector = (workspace, method, body, guard) => Effect.sync(() => {
    assert.equal(guard?.(), true);
    calls.push([workspace, method, body]);
    if (method === "connect.upsert") return { revision: 4 };
    assert.equal(method, "connect.list");
    refreshed.resolve();
    return { connects: [{ connectId: "bot", kind: "slack", revision: 4, bind }] };
  });
  const connectors = new HubConnectors({
    runner, workspaces: { owner: () => "account" }, pendingAuthConfirm: new Map(),
    data: { shared: () => ({ role }) }, stations: { requests: { wire } },
    store: { authGen: { workspaceAuthGen: () => 1 }, isAuthorized: () => true },
  } as unknown as Inner);
  const op = hubOperation("connect.hubUpsert", { workspace: "ws", id: "bot", revision: 3, config: { bind } });
  assert.ok(op);
  await Effect.runPromise(connectors.run(op));
  await refreshed.promise;
  assert.deepEqual(calls, [["ws", "connect.upsert", { connectId: "bot", expectedRev: 3, config: { bind } }], ["ws", "connect.list", {}]]);
  assert.deepEqual(connectors.shown("ws").rows[0]?.bind, bind);
  role = "member";
  await assert.rejects(Effect.runPromise(connectors.run(op)), (error: unknown) => error instanceof CoreError && error.code === "hub_connectors_unavailable");
  assert.equal(calls.length, 2);
});
