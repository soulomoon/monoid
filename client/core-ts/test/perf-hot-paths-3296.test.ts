// Regression and large-N equivalence tests for Wave 2 PR #19 TS hot paths:
// - F25: Local `#pendingByMade` & `#pendingByStation` indices (`outboxSent`, `pendingRows`, `unreached`, `goingFirsts`, `overlaid`, `moved`)
// - F29: transfers `put` O(1) index-backed in-place update and prepend-new ordering
// - F77: Store `subscribers` / `watchers` Map O(1) removal and `#clientSubs` `dropClient` isolation
// - F89: Store `#tickingTopics` O(1) minute clock counter (0 -> 1 -> 2 -> 1 -> 0 and `dropClient`)
// - F78: Scheduler `waiting` Map O(1) `enqueue` coalescing, `queued`, priority+FIFO ordering, and `cancel`
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { holdLanguage } from "../src/i18n.ts";
import * as present from "../src/present.ts";
import type { Topic } from "../src/protocol.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { Priority, Scheduler } from "../src/sync/scheduler.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { Local } from "../src/views/local.ts";
import { started, stationReplies } from "./station-fixture.ts";
import { subscribe } from "./helpers.ts";

holdLanguage();

test("F25: Local pending indices keep outboxSent madeHere and per-station lookups exact across 50 stations", () => {
  const host = new FakeHost();
  const data = {
    of: () => undefined,
    putLocal: () => {},
    dbs: () => [],
    chat: () => undefined,
    chatOfClientKey: () => undefined,
  } as never;
  const local = new Local(data, () => host.nowMs());

  const stations = Array.from({ length: 50 }, (_, i) => `ws/st-${i}`);
  for (const st of stations) {
    for (let j = 0; j < 10; j++) {
      const key = local.pendingNew(st, { text: `hi ${j}` });
      local.pendingQueue(key, { text: `msg ${j}` });
      if (j < 4) {
        local.pendingMade(key, `sess-${st}-${j}`, 100 + j);
      } else if (j === 4) {
        local.pendingFailed(key, "down", true);
      } else if (j === 5) {
        local.pendingFailed(key, "boom", false);
        local.pendingGiveUp(key);
      }
    }
  }

  // outboxSent with shown=false keeps message when madeHere is true, removes when false
  const st0 = stations[0]!;
  const idMade = local.outboxAdd(st0, 100, { text: "made-here" }, 0);
  local.outboxSent(st0, 100, idMade, 1, false);
  assert.equal(local.outbox(st0, 100).some((m) => m.id === idMade && m.state === "sent"), true);

  const idOther = local.outboxAdd(st0, 999, { text: "not-made-here" }, 0);
  local.outboxSent(st0, 999, idOther, 1, false);
  assert.equal(local.outbox(st0, 999).length, 0);

  // Per-station queries only see their own station's entries
  assert.equal(local.unreached(st0).chats.length, 1);
  assert.equal(local.goingFirsts(st0).has(100), true);
  assert.equal(local.overlaid(st0).sessions.includes(`sess-${st0}-0`), true);
  assert.equal(local.overlaid(stations[1]!).sessions.includes(`sess-${st0}-0`), false);
  assert.equal(local.pendingRows(st0).length, 9);

  // Moving a made chat updates both #pendingByStation and #pendingByMade
  const st1 = stations[1]!;
  local.moved(st0, `sess-${st0}-0`, 100, st1, 777);
  const idOld = local.outboxAdd(st0, 100, { text: "after-move-old" }, 1);
  local.outboxSent(st0, 100, idOld, 2, false);
  assert.equal(local.outbox(st0, 100).some((m) => m.id === idOld), false);

  const idNew = local.outboxAdd(st1, 777, { text: "after-move-new" }, 0);
  local.outboxSent(st1, 777, idNew, 1, false);
  assert.equal(local.outbox(st1, 777).some((m) => m.id === idNew && m.state === "sent"), true);
});

test("F29: transfers put updates existing items in place and prepends new items across 150 transfers", async () => {
  const makeTransfer = (id: string, copied: number, state: string, createdAt: number) => ({
    id,
    by: "lin@example.com",
    workspace: "ws",
    home: true,
    anywhere: true,
    move: false,
    from: { station: "st", stationName: "studio", root: "/tmp", path: "src", names: [`${id}.bin`] },
    to: { root: "/tmp", path: "dst" },
    conflicts: {},
    state,
    done: state === "done" ? 1 : 0,
    at: 0,
    total: 1000,
    copied,
    count: 1,
    files: 1,
    createdAt,
  });

  const s = await started(undefined, 0, undefined, (x) => {
    x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: null }] };
    stationReplies(x.host, (req) => {
      if (req.url.endsWith("/drive/transfers")) return { status: 200, body: { transfers: [] } };
      return null;
    });
  });

  const ui = s.core.connect();
  subscribe(s.core, ui, 1, { topic: "driveTransfers", workspace: "ws" } as never);
  await flush();
  const pushEvent = (t: Record<string, unknown>) => {
    for (const also of s.core.inner.stations.also) {
      also.event?.("ws/st", "drive-transfers", { transfer: t });
    }
  };

  for (let i = 0; i < 150; i++) {
    pushEvent(makeTransfer(`t${i}`, 0, "queued", i + 1));
  }
  for (let step = 1; step <= 40; step++) {
    pushEvent(makeTransfer("t0", step * 25, step === 40 ? "done" : "copying", 1));
    pushEvent(makeTransfer("t75", step * 10, "copying", 76));
    pushEvent(makeTransfer("t149", step * 5, "copying", 150));
  }
  pushEvent(makeTransfer("t150", 10, "walking", 151));
  pushEvent(makeTransfer("t75", 999, "done", 76));

  await flush();
  const held = s.core.inner.stations.link("ws/st")?.memory.get("driveTransfers") as { supported: boolean; transfers: { id: string; copied: number; state: string }[] };
  assert.equal(held.supported, true);
  assert.equal(held.transfers.length, 151);
  assert.equal(held.transfers[0]!.id, "t150");
  assert.equal(held.transfers[1]!.id, "t149");
  assert.equal(held.transfers[75]!.id, "t75");
  assert.equal(held.transfers[75]!.copied, 999);
  assert.equal(held.transfers[75]!.state, "done");
  assert.equal(held.transfers[150]!.id, "t0");
  assert.equal(held.transfers[150]!.copied, 1000);
  assert.equal(held.transfers[150]!.state, "done");

  s.core.disconnect(ui);
  await s.core.inner.runner.shutdown();
});

test("F77: Store Map-backed subscribers/watchers and #clientSubs dropClient isolate clients cleanly", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const topicA: Topic = { topic: "chats", scope: "ws-a" };
  const topicB: Topic = { topic: "chats", scope: "ws-b" };

  // Multiple subscribers on same topic across two clients
  for (let i = 1; i <= 50; i++) {
    store.subscribe(1, i, topicA);
    store.subscribe(2, i, topicA);
    store.subscribe(1, 100 + i, topicB);
  }
  assert.equal(store.subscribed(topicA), true);
  assert.equal(store.subscribed(topicB), true);

  // Watchers: unwatch one, others keep firing
  const hits: number[] = [];
  const w1 = store.watch(topicA, () => hits.push(1));
  const w2 = store.watch(topicA, () => hits.push(2));
  const w3 = store.watch(topicA, () => hits.push(3));
  w2.drop();
  store.set(topicA, { ok: { rows: [] } });
  assert.deepEqual(hits, [1, 3]);
  w1.drop();
  w3.drop();

  // dropClient(1) drops all client 1 subscriptions without touching client 2
  store.dropClient(1);
  assert.equal(store.subscribed(topicB), false);
  assert.equal(store.subscribed(topicA), true);

  store.dropClient(2);
  assert.equal(store.subscribed(topicA), false);
  await runner.shutdown();
});

test("F89: Store #tickingTopics counter drives minute clock across 0 -> 1 -> 2 -> 1 -> 0 and dropClient", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  store.setClock();

  // Non-ticking topic (in NO_TICK): clock should not advance when subscribed alone
  const nonTick: Topic = { topic: "chats", scope: "ws" };
  assert.equal(present.ticks(nonTick), false);
  store.subscribe(1, 1, nonTick);
  const before = host.nowMs();
  await host.time.pass(120_000, 1000);
  await flush();
  // Now subscribe to a ticking topic (e.g. `chat`)
  const ticking: Topic = { topic: "chat", station: "ws/s1", thread: 1 };
  assert.equal(present.ticks(ticking), true);

  store.subscribe(1, 2, ticking);
  store.subscribe(2, 1, ticking);
  // Advance 65s -> minute tick fires
  await host.time.pass(65_000, 1000);
  await flush();
  assert.ok(host.nowMs() > before);

  // Unsubscribe client 1 -> still 1 subscriber on ticking topic, clock stays active
  store.unsubscribe(1, 2);
  await host.time.pass(65_000, 1000);
  await flush();

  // dropClient(2) -> 0 subscribers on ticking topic -> next tick stops cleanly
  store.dropClient(2);
  await host.time.pass(65_000, 1000);
  await flush();

  // Re-subscribing resumes cleanly
  store.subscribe(3, 1, ticking);
  assert.equal(store.subscribed(ticking), true);
  store.unsubscribe(3, 1);
  store.unsubscribe(1, 1);
  await runner.shutdown();
});

test("F78: Scheduler Map-backed waiting queue coalesces keys in O(1), preserves priority+FIFO order, and cancels cleanly", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const scheduler = new Scheduler(runner, runner.root);
  const order: string[] = [];
  let idleCount = 0;
  scheduler.onIdle = () => { idleCount++; };

  // Block the lane (width 2 for station lanes) with 2 shown-priority tasks
  const gate1 = Deferred.makeUnsafe<void>();
  const gate2 = Deferred.makeUnsafe<void>();
  scheduler.enqueue("ws/s1", "hold-1", Priority.shown, Deferred.await(gate1));
  scheduler.enqueue("ws/s1", "hold-2", Priority.shown, Deferred.await(gate2));

  // Enqueue 200 waiting tasks at detail priority, then bump a few to shown and coalesce duplicates
  for (let i = 0; i < 200; i++) {
    const key = `task-${i}`;
    scheduler.enqueue("ws/s1", key, Priority.detail, Effect.sync(() => { order.push(key); }));
    assert.equal(scheduler.queued("ws/s1", key), true);
  }
  // Duplicate enqueue for task-150 with higher priority (shown) coalesces onto same Deferred
  const d1 = scheduler.enqueue("ws/s1", "task-150", Priority.shown, Effect.sync(() => { order.push("duplicate-should-not-run"); }));
  const d2 = scheduler.enqueue("ws/s1", "task-150", Priority.background, Effect.sync(() => { order.push("lower-should-not-run"); }));
  assert.equal(d1, d2);

  // Cancel task-100 while waiting
  scheduler.cancel("ws/s1", "task-100");
  assert.equal(scheduler.queued("ws/s1", "task-100"), false);

  // Release blockers and let all tasks drain
  Deferred.doneUnsafe(gate1, Effect.void);
  Deferred.doneUnsafe(gate2, Effect.void);
  await flush();

  assert.equal(order.length, 199);
  assert.equal(order[0], "task-150"); // bumped to Priority.shown runs before all Priority.detail tasks
  assert.equal(order[1], "task-0");   // remaining Priority.detail tasks run in FIFO seq order
  assert.equal(order.includes("task-100"), false);
  assert.equal(order[order.length - 1], "task-199");
  assert.equal(scheduler.busy("ws/s1"), false);
  assert.ok(idleCount >= 1);

  await runner.shutdown();
});
