// The requests between stations on the platform's bus (src/mesh/bus.ts): each answered by the part that said it
// answers it (a method's name, or a prefix), the rest by what answers the others; another workspace's stations by what
// hears them; a request asked before the transport waits for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PeerBus } from "../src/mesh/bus.ts";

const bus = () => new PeerBus({ waitMs: 50, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });

test("a request goes to the part that answers its method, else its prefix, else the rest", async () => {
  const b = bus();
  b.on("search.query", async (peer, request, ws) => ({ searched: request.query, peer, ws }));
  b.on("share.", async () => "shares");
  b.otherwise(async (_p, request) => ({ task: request.method }));
  // search.query was answered as a task before the bus (2026-10-19): other stations' searches of this one failed.
  assert.deepEqual(await b.handle("w", "p", { method: "search.query", query: "q" }), { searched: "q", peer: "p", ws: "w" });
  assert.equal(await b.handle("w", "p", { method: "share.list" }), "shares");
  assert.deepEqual(await b.handle("w", "p", { method: "task.start" }), { task: "task.start" });
  assert.equal(b.hearsOutside(), false);
  await assert.rejects(b.handleOutside("p", { method: "xshare.read" }), /starting/);
});

test("asked before the transport is there, a request waits for it; not there in time, it says so", async () => {
  const b = bus();
  const asked = b.ask("st", { method: "describe", workspace: "w" });
  let started = false;
  b.whenAttached(() => (started = true));
  b.attach(async (station, workspace, request) => ({ station, workspace, method: request.method }));
  assert.deepEqual(await asked, { station: "st", workspace: "w", method: "describe" });
  assert.equal(started, true);
  await assert.rejects(bus().ask("st", { method: "describe" }), /not ready/);
});

test("a transport gone is let go: requests wait for the next, and only its own run lets it go", async () => {
  const b = bus();
  const first = async () => "first";
  const second = async () => "second";
  b.attach(first);
  assert.equal(b.isAttached(), true);
  b.detach(first);
  assert.equal(b.isAttached(), false, "off the mesh once its run ended (health.json frontAttached: false)");
  const asked = b.ask("st", { method: "describe" });
  b.attach(second);
  assert.equal(await asked, "second", "asked meanwhile, it went by the next transport");
  // A run before it, ending late, never takes the newer one away.
  b.detach(first);
  assert.equal(b.isAttached(), true);
  assert.equal(await b.ask("st", { method: "describe" }), "second");
  b.detach(second);
  await assert.rejects(b.ask("st", { method: "describe" }), /not ready/);
});

test("closing the bus on shutdown wakes parked requests and rejects subsequent ones without waiting waitMs", async () => {
  let sleeps = 0;
  // Never-resolving sleep proves close() itself wakes parked waiters and leaves zero real timers behind.
  const b = new PeerBus({ waitMs: 5_000, sleep: () => { sleeps++; return new Promise<void>(() => {}); } });
  const first = async () => "first";
  b.attach(first);
  b.detach(first);
  let attachedAgain = false;
  b.whenAttached(() => (attachedAgain = true));

  const parked = b.ask("st", { method: "describe" });
  const parkedSelf = b.askItself("st", { method: "describe" });
  assert.equal(sleeps, 2, "parked requests entered wait while detached");
  b.close();

  await assert.rejects(parked, /station stopping/);
  await assert.rejects(parkedSelf, /station stopping/);
  assert.equal(b.isAttached(), false);
  assert.equal(attachedAgain, false);

  // Subsequent asks reject immediately without entering sleep at all.
  await assert.rejects(b.ask("st", { method: "describe" }), /station stopping/);
  await assert.rejects(b.askItself("st", { method: "describe" }), /station stopping/);
  assert.equal(sleeps, 2, "post-close requests never entered sleep");

  // Late attach/detach/whenAttached after close cannot re-open the bus or re-arm a pending wait.
  b.attach(first);
  assert.equal(b.isAttached(), false);
  b.detach(first);
  b.whenAttached(() => (attachedAgain = true));
  assert.equal(attachedAgain, false);
  await assert.rejects(b.ask("st", { method: "describe" }), /station stopping/);
  assert.equal(sleeps, 2, "detach after close never re-armed waitMs");
});
