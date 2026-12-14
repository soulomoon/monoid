import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { handoverFile, keptSendsFile, sessionKey } from "../src/sessions/hub.ts";
import { CUT_OFF_AT, CUT_OFF_KEPT, CUT_OFF_LAST, CUT_OFF_LED, CUT_OFF_LET_BE } from "../src/store/store.ts";
import { FakeDriver, Rig, message, settle, testClock } from "./hub-fakes.ts";

test("handOver aborts an in-flight user-message open, drains before beforeFreeze, and the next station delivers it", async () => {
  const gate = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const first = new Rig();
  first.claude.openGate = async () => {
    opened.resolve();
    await gate.promise;
  };

  const m = message({ text: "<@UBOT> open during handover" });
  await first.accept(m);
  await opened.promise;
  const key = sessionKey("cl", "C1", m.threadTs);

  let settledBeforeDoorClose = false;
  const beforeFreeze = async () => {
    settledBeforeDoorClose = [...first.hub.actors.values()].every((a) => a.settled());
  };

  const handing = first.hub.handOver(5_000, beforeFreeze);
  const handed = await handing;
  assert.equal(settledBeforeDoorClose, true, "actors must settle before beforeFreeze closes the MCP door");
  assert.ok(existsSync(handoverFile(first.dir)), "handover.json written");
  assert.equal(handed.sessions.length, 0, "no cold session snapshotted");
  assert.equal(first.store.hasPending(key), true, "user message stays pending after handover open abort");

  // Release the orphaned open gate so any late FakeSession is disposed cleanly.
  gate.resolve();
  await settle();
  if (first.claude.count() > 0) assert.equal(first.claude.last().disposed, true, "late-resolved session is disposed");

  // Successor station takes up handover.json and delivers the pending user message automatically.
  const claude = new FakeDriver("claude");
  const next = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [claude, new FakeDriver("codex")],
    internal: false,
  });
  await next.takeUp();
  next.recover();
  await settle();

  assert.equal(next.interruptedIn({ workspace: "", home: true }).count, 0);
  assert.equal(claude.count(), 1);
  assert.ok(claude.last().prompts[0]!.includes("open during handover"));

  await next.shutdown();
  await first.close();
});

test("handOver aborts a non-input recovery open and keeps running=true so the next station resumes it", async () => {
  const first = new Rig();
  const m = message({ text: "<@UBOT> start turn" });
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await first.hub.shutdown();
  assert.equal(first.store.getSession(key)!.running, true);
  assert.equal(first.store.hasPending(key), false);

  // Second hub starts recovering the cut-off turn via launcher handover, but blocks inside driver.open().
  const gate = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const claude2 = new FakeDriver("claude");
  claude2.openGate = async () => {
    opened.resolve();
    await gate.promise;
  };
  const second = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [claude2, new FakeDriver("codex")],
    internal: false,
    handedOver: () => true,
  });
  await second.takeUp();
  second.recover();
  await opened.promise;

  // Another handover arrives mid-open: aborts the open and preserves running=true for the third station.
  await second.handOver(5_000);
  assert.equal(first.store.getSession(key)!.running, true, "non-input aborted turn stays running=true for next station");
  gate.resolve();
  await settle();

  const claude3 = new FakeDriver("claude");
  const third = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [claude3, new FakeDriver("codex")],
    internal: false,
  });
  await third.takeUp();
  third.recover();
  await settle();

  assert.equal(third.interruptedIn({ workspace: "", home: true }).count, 0);
  assert.equal(claude3.count(), 1);
  assert.ok(claude3.last().prompts[0]!.includes("restarted while you were in the middle of a turn"));

  await third.shutdown();
  await first.close();
});

test("handOver aborting a speculative warm open does not mark an idle session running", async () => {
  const first = new Rig();
  const m = message({ text: "<@UBOT> finish cleanly" });
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await first.call(key, "chat_state", { kind: "all_done", done: "answered the question in thread" });
  first.claude.last().complete();
  await settle();
  await first.hub.actor(first.store.getSession(key)!).evict(true);
  await settle();
  assert.equal(first.store.getSession(key)!.running, false);

  const gate = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  first.claude.openGate = async () => {
    opened.resolve();
    await gate.promise;
  };

  const warming = first.hub.actor(first.store.getSession(key)!).warm();
  await opened.promise;

  await first.hub.handOver(5_000);
  gate.resolve();
  await warming.catch(() => {});
  await settle();

  assert.equal(first.store.getSession(key)!.running, false, "aborted warm open must not mark idle session running");
  await first.close();
});

test("failed handOver keeps drain held and abandonHandover restores aborted recovery opens", async () => {
  const first = new Rig();
  const m = message({ text: "<@UBOT> start turn" });
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await first.hub.shutdown();

  const gate = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const claude2 = new FakeDriver("claude");
  claude2.openGate = async () => {
    opened.resolve();
    await gate.promise;
  };
  const second = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [claude2, new FakeDriver("codex")],
    internal: false,
    handedOver: () => true,
  });
  await second.takeUp();
  second.recover();
  await opened.promise;

  await assert.rejects(
    () => second.handOver(5_000, async () => { throw new Error("door failed"); }),
    /door failed/,
  );
  assert.equal(second.holds("drain"), true, "drain stays held after handOver failure");
  await second.abandonHandover();
  assert.equal(first.store.getSession(key)!.running, true, "aborted recovery open restored after actorsProgram closes");
  gate.resolve();
  await settle();
  await first.close();
});

test("abandonHandover detaches live drivers without killing runners and preserves kept sends", async () => {
  const time = testClock();
  const first = new Rig({ clock: time.clock });
  let detached = 0;
  first.claude.detach = () => {
    detached++;
  };
  const m = message({ text: "<@UBOT> healthy active turn" });
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const liveSession = first.claude.last();
  assert.equal(liveSession.busy(), true);

  const sampleKept = { viewer: "lin@example.com", thread: 1, key: "k1", status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }), at: 1 };
  first.hub.attachKeptSends(
    () => [sampleKept],
    () => {},
  );

  // Force handOver to fail via beforeFreeze error (simulating any handover timeout/failure during shutdown).
  await assert.rejects(
    () => first.hub.handOver(5_000, async () => { throw new Error("sessions did not settle within 10 s"); }),
    /sessions did not settle/,
  );

  await first.hub.abandonHandover();
  assert.equal(detached, 1, "driver.detach() called during abandonHandover");
  assert.equal(first.claude.shutdowns, 0, "driver.shutdown() must NOT be called during abandonHandover");
  assert.equal(liveSession.disposed, false, "live runner session must NOT be disposed/killed");
  assert.equal(existsSync(handoverFile(first.dir)), false, "handover.json not written when abandoned");
  assert.equal(existsSync(keptSendsFile(first.dir)), true, "kept-sends.json still preserved on abandon");
  assert.deepEqual(JSON.parse(readFileSync(keptSendsFile(first.dir), "utf8")), {
    keptSends: [sampleKept],
  });
  assert.equal(first.store.getSession(key)!.running, true, "active session remains running in store");

  await first.close();
});

test("missing handover.json during launcher handover resumes cut-off turns instead of non-update manual resume", async () => {
  // Case 1: launcher handover (handedOver=true) with no handover.json (e.g. older predecessor retiring_killed).
  {
    const first = new Rig();
    const m = message({ text: "<@UBOT> active before update" });
    await first.accept(m);
    await settle();
    await first.hub.shutdown();
    assert.equal(existsSync(handoverFile(first.dir)), false);

    const claude = new FakeDriver("claude");
    const next = first.newHub({
      chats: (id) => (id === "cl" ? first.chat : undefined),
      drivers: [claude, new FakeDriver("codex")],
      internal: false,
      handedOver: () => true,
    });
    await next.takeUp();
    next.recover();
    await settle();

    assert.equal(next.interruptedIn({ workspace: "", home: true }).count, 0, "launcher handover must not mark turns interrupted");
    assert.ok(!first.chat.posts.some((p) => p[1].includes("station 重启导致本轮中断")));
    assert.equal(claude.count(), 1, "cut-off turn resumes automatically after launcher handover");
    assert.ok(claude.last().prompts[0]!.includes("restarted while you were in the middle of a turn"));

    await next.shutdown();
    await first.close();
  }

  // Case 2: unexpected crash/reboot (handedOver=false, no handover.json) still stops cut-off turns for manual resume.
  {
    const first = new Rig();
    const m = message({ text: "<@UBOT> active before crash" });
    await first.accept(m);
    await settle();
    await first.hub.shutdown();
    assert.equal(existsSync(handoverFile(first.dir)), false);

    const claude = new FakeDriver("claude");
    const next = first.newHub({
      chats: (id) => (id === "cl" ? first.chat : undefined),
      drivers: [claude, new FakeDriver("codex")],
      internal: false,
      handedOver: () => false,
    });
    await next.takeUp();
    next.recover();
    await settle();

    assert.equal(claude.count(), 0, "unexpected crash restart does not auto-spawn agent");
    assert.equal(next.interruptedIn({ workspace: "", home: true }).count, 1, "crash restart records interrupted session");
    const item = next.interruptedIn({ workspace: "", home: true }).items[0]!;
    assert.equal(typeof item.at, "number", "says when it was cut off");
    await next.shutdown();

    // A second restart before anyone took it up still offers it (kept in the store, not in memory alone).
    const again = first.newHub({
      chats: (id) => (id === "cl" ? first.chat : undefined),
      drivers: [claude, new FakeDriver("codex")],
      internal: false,
      handedOver: () => false,
    });
    await again.takeUp();
    again.recover();
    await settle();
    assert.equal(claude.count(), 0, "a second restart does not auto-spawn it either");
    assert.deepEqual(again.interruptedIn({ workspace: "", home: true }).items.map((i) => i.key), [item.key], "still offered after a second restart");
    assert.equal(again.dismissInterrupted({ workspace: "", home: true }, [item.key]), 1);
    await again.shutdown();

    // Let be: a restart after does not offer it again.
    const third = first.newHub({
      chats: (id) => (id === "cl" ? first.chat : undefined),
      drivers: [claude, new FakeDriver("codex")],
      internal: false,
      handedOver: () => false,
    });
    await third.takeUp();
    third.recover();
    await settle();
    assert.equal(third.interruptedIn({ workspace: "", home: true }).count, 0, "let be stays let be");
    await third.shutdown();
    await first.close();
  }
});

test("the store's cut-off statements are one text with the Pion station's", () => {
  const pion = readFileSync(new URL("../../pion/station-host/host_sessions/src/cut_off_kept.pion", import.meta.url), "utf8");
  for (const sql of [CUT_OFF_KEPT, CUT_OFF_AT, CUT_OFF_LAST, CUT_OFF_LED, CUT_OFF_LET_BE]) assert.ok(pion.includes(JSON.stringify(sql)), sql);
});

test("fifty chats a restart cut off: the overview says the first 20, GET /interrupted all 50 in the same order, each taken up or let be alone", async () => {
  const first = new Rig();
  for (let i = 0; i < 50; i++) await first.accept(message({ text: `<@UBOT> chat ${i}` }));
  await settle();
  await first.hub.shutdown();
  const claude = new FakeDriver("claude");
  const next = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false, handedOver: () => false });
  await next.takeUp();
  next.recover();
  await settle();
  const viewer = { workspace: "", home: true };
  assert.equal(claude.count(), 0, "none started again by itself");
  const shown = next.interruptedIn(viewer);
  assert.equal(shown.count, 50);
  assert.equal(shown.items.length, 20, "the overview says the first 20");
  const all = next.interruptedIn(viewer, Infinity);
  assert.equal(all.count, 50);
  const keys = all.items.map((i) => i.key);
  assert.equal(new Set(keys).size, 50, "each once");
  assert.deepEqual(keys.slice(0, 20), shown.items.map((i) => i.key), "in the overview's order");
  assert.deepEqual(next.interruptedIn(viewer, Infinity).items.map((i) => i.key), keys, "the same order read again");
  // (the station's own chats: none of another workspace's viewer, as the overview's)
  assert.deepEqual(next.interruptedIn({ workspace: "w2", home: false }, Infinity), { count: 0, items: [] });
  // (the 50th let be alone: the other 49 still offered, in their order)
  assert.equal(next.dismissInterrupted(viewer, [keys[49]!]), 1);
  assert.deepEqual(next.interruptedIn(viewer, Infinity).items.map((i) => i.key), keys.slice(0, 49));
  // (the 25th taken up alone: the 48 others still offered)
  assert.equal(next.resumeInterrupted(viewer, [keys[24]!]), 1);
  await settle();
  assert.deepEqual(next.interruptedIn(viewer, Infinity).items.map((i) => i.key), [...keys.slice(0, 24), ...keys.slice(25, 49)]);
  await next.shutdown();
  await first.close();
});
