// A serverless station asleep and woken through its hub (src/mesh/hub-sleep.ts) against the mock hub
// (test/mock-hub.ts): let sleep once idle, kept awake by a message that came as it asked (nothing lost), woken by one
// told it asleep and given it as a later epoch, the earlier connection let go, and never awake by itself when the answer
// to its asking was lost with the connection.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PeerBus } from "../src/mesh/bus.ts";
import { HubClient, generateHubPqKey, type HubPqKey } from "../src/mesh/hub-client.ts";
import { HubSleep } from "../src/mesh/hub-sleep.ts";
import { attachHubInbound } from "../src/mesh/hub-transport.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const A = "a".repeat(64);
const B = "b".repeat(64);

function station(hub: MockHub, id: string, cursorPath: string | null = null, pqKey?: HubPqKey) {
  const timers = manualTimers();
  let now = 0;
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => [WS], mode: "serverless", cursorPath,
    ...(pqKey ? { pqKey } : {}), now: () => 0, dial: hub.dial, after: timers.after,
  });
  const bus = new PeerBus({ sleep: async () => {} });
  const got: string[] = [];
  bus.on("session.message", async (_peer, request) => {
    got.push(request.text);
    return {};
  });
  attachHubInbound(client, (peer, ws, request) => bus.handle(ws, peer, request));
  let busy = false;
  const slept: number[] = [];
  const sleep = new HubSleep(client, { idle: () => !busy, onSleep: (seq) => slept.push(seq), idleMs: 1000, sampleMs: 100, after: timers.after, now: () => now });
  return {
    client, sleep, got, slept, timers,
    tick: (ms: number) => {
      now += ms;
      timers.fire(100);
    },
    busy: (b: boolean) => void (busy = b),
  };
}

test("idle long enough, the station drains and is let sleep; busy, it never asks", async () => {
  const hub = new MockHub();
  const b = station(hub, B);
  b.client.start();
  b.sleep.start();
  await settle(hub);
  b.busy(true);
  for (let i = 0; i < 30; i++) b.tick(100);
  await settle(hub);
  assert.equal(hub.frames("in", "sleep.req"), 0, "busy: not asked");
  b.busy(false);
  b.tick(100);
  b.tick(500);
  await settle(hub);
  assert.equal(b.sleep.state, "awake", "idle for less than idleMs");
  b.tick(500);
  assert.equal(b.sleep.state, "draining");
  await settle(hub);
  assert.equal(b.sleep.state, "asleep");
  assert.equal(b.client.connected(), false, "its connection let go before it stops");
  b.timers.fire();
  await settle(hub);
  assert.equal(b.client.connected(), false, "and not opened again");
  assert.deepEqual(b.slept, [0]);
  assert.equal(hub.stateOf(B), "asleep");
});

test("a message told as the station asks to sleep keeps it awake, and is taken: none lost", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  a.client.start();
  b.client.start();
  await settle(hub);
  // The message reaches the hub just before the station's asking (both on their way at once).
  const told = a.client.tell(WS, B, { method: "session.message", workspace: WS, text: "late" }, "m-late");
  const drained = b.sleep.drain();
  assert.equal(b.sleep.state, "draining");
  assert.equal(await drained, "awake");
  assert.equal((await told).seq, 1);
  await settle(hub);
  assert.equal(hub.frames("out", "sleep.rejected"), 1);
  assert.deepEqual(b.got, ["late"]);
  assert.deepEqual(b.slept, []);
  assert.equal(hub.stateOf(B), "online");
  // Taken and acknowledged: asked again, it is let sleep.
  assert.equal(await b.sleep.drain(), "asleep");
  assert.deepEqual(b.slept, [1]);
});

test("one told a station asleep wakes it; woken as a later epoch it is given what it missed", async () => {
  const hub = new MockHub();
  const dir = mkdtempSync(join(tmpdir(), "hub-sleep-"));
  const cursor = join(dir, "hub-cursor.json");
  const bKey = generateHubPqKey();
  const a = station(hub, A);
  const old = station(hub, B, cursor, bKey);
  a.client.start();
  old.client.start();
  await settle(hub);
  assert.equal(await old.sleep.drain(), "asleep");
  await old.client.written();
  await settle(hub);
  assert.equal(hub.open(), 1, "the station asleep let its connection go");

  let woke: ReturnType<typeof station> | null = null;
  hub.waker = () => {
    // The waker starts the station again: a new process, its cursor read, a later epoch.
    woke = station(hub, B, cursor, bKey);
    woke.client.start();
  };
  const told = await a.client.tell(WS, B, { method: "session.message", workspace: WS, text: "wake up" }, "m-1");
  assert.equal(told.waking, true);
  await settle(hub);
  assert.ok(woke !== null);
  const now = woke as ReturnType<typeof station>;
  assert.equal(now.client.epoch, old.client.epoch + 1);
  assert.deepEqual(now.got, ["wake up"]);
  assert.deepEqual(old.got, []);
  assert.equal(hub.open(), 2);
  assert.equal(hub.stateOf(B), "online");
});

test("a later session of a station takes the place of an earlier one still connected, which does not connect again", async () => {
  const hub = new MockHub();
  const dir = mkdtempSync(join(tmpdir(), "hub-sleep-"));
  const cursor = join(dir, "hub-cursor.json");
  const bKey = generateHubPqKey();
  const old = station(hub, B, cursor, bKey);
  old.client.start();
  await settle(hub);
  await old.client.written();
  const kicked: string[] = [];
  old.client.onKicked((r) => kicked.push(r));
  const later = station(hub, B, cursor, bKey);
  assert.equal(later.client.epoch, old.client.epoch + 1);
  later.client.start();
  await settle(hub);
  assert.deepEqual(kicked, ["replaced"]);
  assert.equal(old.client.connected(), false);
  assert.equal(later.client.connected(), true);
  old.timers.fire();
  await settle(hub);
  assert.equal(old.client.connected(), false);
  assert.equal(hub.open(), 1);
});

test("work begun here as the station asked to sleep keeps it awake, said to the hub as a later epoch", async () => {
  const hub = new MockHub();
  const b = station(hub, B);
  b.client.start();
  await settle(hub);
  const epoch = b.client.epoch;
  const drained = b.sleep.drain();
  // (a job of its own begun while the asking was on its way)
  b.busy(true);
  assert.equal(await drained, "awake");
  await settle(hub);
  assert.deepEqual(b.slept, []);
  assert.equal(b.client.epoch, epoch + 1);
  assert.equal(b.client.connected(), true);
  assert.equal(hub.stateOf(B), "online");
});

test("the connection lost while asking to sleep: never awake by itself, awake again only as a later epoch the hub welcomed", async () => {
  const hub = new MockHub();
  const b = station(hub, B);
  b.client.start();
  await settle(hub);
  const epoch = b.client.epoch;
  // The hub took the asking (it may have let it sleep), and the connection went before the answer came.
  hub.drop = (f) => f.type === "sleep.req";
  const drained = b.sleep.drain();
  await settle(hub);
  hub.cut(B);
  assert.equal(await drained, "draining");
  await settle(hub);
  assert.equal(b.sleep.state, "draining", "not awake by itself");
  assert.equal(b.client.epoch, epoch + 1);
  hub.drop = null;
  // Its backoff over, it connects again as a later session of itself.
  b.timers.fire();
  await settle(hub);
  assert.equal(b.client.connected(), true);
  assert.equal(b.sleep.state, "awake");
  assert.deepEqual(b.slept, []);
});
