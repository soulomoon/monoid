// List/reconnect sync reads (`sessions`, `threads`) are classified as `bounded` while slow `changed` ops
// (`chats`/`sessions`/`threads`) and `policyChecks` stay `bulk` so they cannot starve `interactive` reads;
// default 3-slot `Readers` strictly reserves the 3rd slot for `interactive` reads even when slow `bulk`
// (`recentConnectPeople`) and slow `bounded` (`threads`) occupy the first two slots; `background: true` stays `bulk`;
// concurrent `threads` reads coalesce strictly per real `Viewer` scope; `waitWarm` waits for all kept `moved`
// warm slots (`Math.min(2, size)`) or fails open; and `IDLE_MS` keeps 2 warm `moved` slots while reclaiming slot 3
// (and `trimIdle()` still reclaims all idle slots).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Viewer } from "../src/mesh/credential.ts";
import { wall } from "../src/ops/fibers.ts";
import { MbReader, type Ask } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";

function makeViewer(overrides: Partial<Viewer> = {}): Viewer {
  return {
    sub: "u-lin",
    email: "lin@example.com",
    name: "Lin",
    role: "owner",
    workspace: "ws-1",
    device: "dev-1",
    home: true,
    ...overrides,
  };
}

function writeIdleStub(dir: string): string {
  const stub = join(dir, "stub-reader.cjs");
  writeFileSync(stub, "#!/usr/bin/env node\nprocess.stdin.resume();\n", "utf8");
  chmodSync(stub, 0o755);
  return stub;
}

function movedHarness(t: TestContext, size?: number, slowOps: ReadonlySet<string> = new Set(["usageWorkload", "outflowChats", "outflowUsage"])) {
  const dir = mkdtempSync(join(tmpdir(), "read-pool-bounded-lists-"));
  const stub = writeIdleStub(dir);
  const readers = size === undefined ? new Readers(dir) : new Readers(dir, size);
  readers.mbReader = stub;
  t.after(() => {
    readers.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = 0;
  const starts: { ask: Ask; at: number }[] = [];
  const running: { ask: Ask; end: number; reply: () => void }[] = [];
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "after", (ms: number, fn: () => void) => {
    const entry = { at: now + ms, fn, cancelled: false };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  });
  t.mock.method(MbReader.prototype, "postMessage", function (this: MbReader, ask: Ask) {
    const cost = slowOps.has(ask.op) ? 5000 : 1;
    starts.push({ ask, at: now });
    const viewer = (ask.args as { viewer?: Viewer } | undefined)?.viewer;
    running.push({
      ask,
      end: now + cost,
      reply: () =>
        this.emit("message", {
          id: ask.id,
          text: JSON.stringify({
            op: ask.op,
            id: ask.id,
            email: viewer?.email ?? null,
            sub: viewer?.sub ?? null,
          }),
        }),
    });
  });
  function drain() {
    while (running.length > 0 || timers.some((tm) => !tm.cancelled)) {
      const nextRun = running.length > 0 ? running.reduce((a, b) => (a.end <= b.end ? a : b)) : null;
      const activeTimers = timers.filter((tm) => !tm.cancelled);
      const nextTimer = activeTimers.length > 0 ? activeTimers.reduce((a, b) => (a.at <= b.at ? a : b)) : null;
      if (nextRun !== null && (nextTimer === null || nextRun.end <= nextTimer.at)) {
        running.splice(running.indexOf(nextRun), 1);
        now = nextRun.end;
        nextRun.reply();
      } else if (nextTimer !== null) {
        nextTimer.cancelled = true;
        now = Math.max(now, nextTimer.at);
        nextTimer.fn();
      }
    }
  }
  return { readers, starts, running, timers, drain };
}

test("sessions and threads are bounded, while changed(chats/sessions/threads) and policyChecks stay bulk", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  // Occupy the single bulk slot with a 5000ms aggregate.
  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  // Queue slow sync ops that must NOT borrow the reserved interactive slot.
  const changedThreads = readers.read("changed", { op: "threads", args: { viewer } }, "en");
  const changedSessions = readers.read("changed", { op: "sessions", args: { viewer } }, "en");
  const changedChats = readers.read("changed", { op: "chats", args: { viewer } }, "en");
  const policyChecks = readers.read("policyChecks", { viewer }, "en");
  // Interactive and bounded reads queued AFTER them still take the reserved slot immediately.
  const interactiveThread = readers.read("thread", { viewer, id: "1" }, "en");
  const interactiveChats = readers.read("chats", { viewer }, "en");
  const sessions = readers.read("sessions", { viewer }, "en");
  const threads = readers.read("threads", { viewer, session: null }, "en");

  drain();
  await Promise.all([
    slowBulk,
    changedThreads,
    changedSessions,
    changedChats,
    policyChecks,
    interactiveThread,
    interactiveChats,
    sessions,
    threads,
  ]);

  const startOf = (pred: (ask: Ask) => boolean) => starts.find((s) => pred(s.ask));

  for (const [label, entry] of [
    ["thread (interactive)", startOf((a) => a.op === "thread")],
    ["chats (interactive)", startOf((a) => a.op === "chats")],
    ["sessions (bounded)", startOf((a) => a.op === "sessions")],
    ["threads (bounded)", startOf((a) => a.op === "threads")],
  ] as const) {
    assert.ok(entry, `${label} started`);
    assert.ok(entry.at < 100, `${label} took the reserved slot immediately instead of waiting behind bulk (started at ${entry.at}ms)`);
  }

  for (const [label, entry] of [
    ["changed(threads)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "threads")],
    ["changed(sessions)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "sessions")],
    ["changed(chats)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "chats")],
    ["policyChecks", startOf((a) => a.op === "policyChecks")],
  ] as const) {
    assert.ok(entry, `${label} started`);
    assert.ok(entry.at >= 5000, `${label} must stay bulk and never borrow the reserved interactive slot (started at ${entry.at}ms)`);
  }
});

test("interactive reads still preempt queued bounded sessions and threads when both slots are busy", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  // Occupy both slots: 1 bulk + 1 interactive.
  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  const firstInteractive = readers.read("session", { viewer, key: "s1" }, "en");
  // Queue bounded reads BEFORE a second interactive read.
  const queuedSessions = readers.read("sessions", { viewer }, "en");
  const queuedThreads = readers.read("threads", { viewer, session: null }, "en");
  const laterInteractive = readers.read("chatMarks", { viewer }, "en");

  drain();
  await Promise.all([slowBulk, firstInteractive, queuedSessions, queuedThreads, laterInteractive]);

  const idxMarks = starts.findIndex((s) => s.ask.op === "chatMarks");
  const idxSessions = starts.findIndex((s) => s.ask.op === "sessions");
  const idxThreads = starts.findIndex((s) => s.ask.op === "threads");
  assert.ok(idxMarks > 0 && idxSessions > 0 && idxThreads > 0);
  assert.ok(idxMarks < idxSessions && idxMarks < idxThreads, `interactive chatMarks (${idxMarks}) must run before bounded sessions (${idxSessions}) and threads (${idxThreads})`);
});

test("background sessions and threads reads remain bulk and yield behind foreground bulk reads", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  const bgSessions = readers.read("sessions", { viewer }, "en", { background: true });
  const bgThreads = readers.read("threads", { viewer, session: null }, "en", { background: true });

  drain();
  await Promise.all([slowBulk, bgSessions, bgThreads]);

  const bgSessionsStart = starts.find((s) => s.ask.op === "sessions")!;
  const bgThreadsStart = starts.find((s) => s.ask.op === "threads")!;
  assert.ok(bgSessionsStart.at >= 5000, `background sessions must wait for bulk slot (started at ${bgSessionsStart.at}ms)`);
  assert.ok(bgThreadsStart.at >= 5000, `background threads must wait for bulk slot (started at ${bgThreadsStart.at}ms)`);
});

test("threads coalescing isolates viewers differing only by email or sub and coalesces same user across devices", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  // Same workspace, home, role, name — differing ONLY by email.
  const viewerEmailA = makeViewer({ sub: "u-shared", email: "lin@example.com", name: "Lin", role: "member", device: "dev-1" });
  const viewerEmailB = makeViewer({ sub: "u-shared", email: "bob@example.com", name: "Lin", role: "member", device: "dev-2" });
  // Same workspace, home, role, email, name — differing ONLY by sub.
  const viewerSubB = makeViewer({ sub: "u-other", email: "lin@example.com", name: "Lin", role: "member", device: "dev-3" });
  // Same user as viewerEmailA on a second device (different device/lockId/lockDevice) — MUST coalesce.
  const viewerSameUserOtherDevice = makeViewer({
    sub: "u-shared",
    email: "lin@example.com",
    name: "Lin",
    role: "member",
    device: "dev-mobile",
    lockId: "lock-mobile",
    lockDevice: { base: "b64-base", proof: "b64-proof" },
  });

  const abortFirst = new AbortController();
  const r1 = readers.read("threads", { viewer: viewerEmailA, session: null, lang: "en" }, "en", { signal: abortFirst.signal });
  const rSameUserOtherDev = readers.read("threads", { viewer: viewerSameUserOtherDevice, session: null, lang: "en" }, "en");
  const rDiffEmail = readers.read("threads", { viewer: viewerEmailB, session: null, lang: "en" }, "en");
  const rDiffSub = readers.read("threads", { viewer: viewerSubB, session: null, lang: "en" }, "en");

  // Aborting one coalesced waiter must not cancel the shared underlying read for the second device.
  abortFirst.abort();
  await assert.rejects(r1, /read cancelled/);

  drain();
  const [ansOtherDev, ansDiffEmail, ansDiffSub] = await Promise.all([rSameUserOtherDev, rDiffEmail, rDiffSub]);
  assert.equal(JSON.parse(ansOtherDev).email, "lin@example.com");
  assert.equal(JSON.parse(ansOtherDev).sub, "u-shared");
  assert.equal(JSON.parse(ansDiffEmail).email, "bob@example.com");
  assert.equal(JSON.parse(ansDiffSub).sub, "u-other");

  const threadStarts = starts.filter((s) => s.ask.op === "threads");
  assert.equal(
    threadStarts.length,
    3,
    "same user across two devices coalesced into 1, while distinct email and distinct sub each ran their own read",
  );
});

test("threads coalescing fails safe to uncoalesced reads on unknown keys or invalid types", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  const rExtraArg1 = readers.read("threads", { viewer, session: null, extra: "x" }, "en");
  const rExtraArg2 = readers.read("threads", { viewer, session: null, extra: "x" }, "en");
  const rExtraViewer1 = readers.read("threads", { viewer: { ...viewer, unexpected: "v1" }, session: null }, "en");
  const rExtraViewer2 = readers.read("threads", { viewer: { ...viewer, unexpected: "v1" }, session: null }, "en");

  drain();
  await Promise.all([rExtraArg1, rExtraArg2, rExtraViewer1, rExtraViewer2]);

  const threadStarts = starts.filter((s) => s.ask.op === "threads");
  assert.equal(threadStarts.length, 4, "unknown keys in args or viewer must bypass coalescing (fail-safe)");
});

test("default Readers(dir) without STILLFAIL_READERS reserves 3rd slot strictly for interactive during slow bulk + slow bounded", async (t) => {
  const prev = process.env.STILLFAIL_READERS;
  delete process.env.STILLFAIL_READERS;
  t.after(() => {
    if (prev === undefined) delete process.env.STILLFAIL_READERS;
    else process.env.STILLFAIL_READERS = prev;
  });

  const { readers, starts, drain } = movedHarness(
    t,
    undefined,
    new Set(["recentConnectPeople", "threads", "sessions"]),
  );
  const viewer = makeViewer();

  // Slot A: slow bulk (5000ms). Slot B: slow bounded `threads` (5000ms) — reproduces the real st-3f3288 combination.
  const slowBulk = readers.read("recentConnectPeople", { viewer }, "en");
  const slowBounded = readers.read("threads", { viewer, session: null }, "en");
  // Additional bounded and bulk reads must NOT take the 3rd interactive-reserved slot.
  const queuedBounded = readers.read("sessions", { viewer }, "en");
  const queuedBulk = readers.read("changed", { op: "threads", args: { viewer } }, "en");
  // Interactive reads arriving while both bulk + bounded are running take slot C immediately (0ms).
  const interactiveJob = readers.read("job", { id: "j-1" }, "en");
  const interactiveMarks = readers.read("chatMarks", { viewer }, "en");
  const interactiveShared = readers.read("sharedOf", { viewer, thread: 1 }, "en");

  drain();
  await Promise.all([
    slowBulk,
    slowBounded,
    queuedBounded,
    queuedBulk,
    interactiveJob,
    interactiveMarks,
    interactiveShared,
  ]);

  const jobStart = starts.find((s) => s.ask.op === "job")!;
  const marksStart = starts.find((s) => s.ask.op === "chatMarks")!;
  const sharedStart = starts.find((s) => s.ask.op === "sharedOf")!;
  const queuedSessionsStart = starts.find((s) => s.ask.op === "sessions")!;
  const queuedChangedThreadsStart = starts.find((s) => s.ask.op === "changed" && (s.ask.args as { op?: string })?.op === "threads")!;

  assert.equal(jobStart.at, 0, `first interactive read must take reserved 3rd slot at 0ms (started at ${jobStart.at}ms)`);
  assert.ok(marksStart.at < 50, `interactive chatMarks must start immediately on 3rd slot (started at ${marksStart.at}ms)`);
  assert.ok(sharedStart.at < 50, `interactive sharedOf must start immediately on 3rd slot (started at ${sharedStart.at}ms)`);
  assert.ok(queuedSessionsStart.at >= 5000, `queued bounded sessions must not steal 3rd interactive slot (started at ${queuedSessionsStart.at}ms)`);
  assert.ok(queuedChangedThreadsStart.at >= 5000, `queued bulk changed(threads) must not steal 3rd interactive slot (started at ${queuedChangedThreadsStart.at}ms)`);
});

test("waitWarm resolves when kept moved slots (Math.min(2, size)) are ready (out-of-order) and fails open on timeout, exit, or trimIdle", async (t) => {
  const prev = process.env.STILLFAIL_READERS;
  delete process.env.STILLFAIL_READERS;
  const dir = mkdtempSync(join(tmpdir(), "read-pool-wait-warm-"));
  const stub = writeIdleStub(dir);
  const readers = new Readers(dir);
  readers.mbReader = stub;
  const readersOne = new Readers(dir, 1);
  readersOne.mbReader = stub;
  const readersExit0 = new Readers(dir);
  readersExit0.mbReader = stub;
  const readersExit1 = new Readers(dir);
  readersExit1.mbReader = stub;
  const readersTrim = new Readers(dir);
  readersTrim.mbReader = stub;
  const extraWorkers: MbReader[] = [];
  t.after(async () => {
    if (prev === undefined) delete process.env.STILLFAIL_READERS;
    else process.env.STILLFAIL_READERS = prev;
    readers.close();
    readersOne.close();
    readersExit0.close();
    readersExit1.close();
    readersTrim.close();
    for (const w of extraWorkers) await w.terminate();
    rmSync(dir, { recursive: true, force: true });
  });

  let now = 0;
  const timers: { ms: number; at: number; fn: () => void; cancelled: boolean }[] = [];
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "after", (ms: number, fn: () => void) => {
    const entry = { ms, at: now + ms, fn, cancelled: false };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  });
  const activeDeadlines = () => timers.filter((tm) => !tm.cancelled && tm.ms === 2000).length;

  const movedSlotsOf = (r: Readers) => (r as unknown as { moved: { slots: { worker: MbReader; ready?: boolean }[] } }).moved.slots;

  // Case 1: default size = 3 warms 2 moved slots; timeout fails open when ready never arrives.
  readers.warm();
  const movedSlots = movedSlotsOf(readers);
  assert.equal(movedSlots.length, 2, "default size=3 warm() starts 2 moved slots");
  let timedOut = false;
  const pTimeout = readers.waitWarm(2000).then(() => { timedOut = true; });
  await Promise.resolve();
  assert.equal(timedOut, false, "waitWarm waits while warm slots are not ready");
  assert.equal(activeDeadlines(), 1, "one deadline timer armed");
  now = 2000;
  timers[0]!.fn();
  await pTimeout;
  assert.equal(timedOut, true, "waitWarm resolves fail-open on timeout");
  assert.equal(activeDeadlines(), 0, "deadline timer cleaned up on timeout");

  // Case 2: out-of-order ready — slots[1] ready alone keeps waiting; slots[0] ready resolves and cancels timer.
  let becameReady = false;
  const pReady = readers.waitWarm(2000).then(() => { becameReady = true; });
  await Promise.resolve();
  assert.equal(becameReady, false, "waitWarm waits before ready messages");
  assert.equal(activeDeadlines(), 1, "one deadline timer armed");
  movedSlots[1]!.worker.emit("message", { ready: { loadedMs: 1, openedMs: 1, slowUs: 200_000 } });
  await Promise.resolve();
  assert.equal(becameReady, false, "waitWarm still waits when only slots[1] is ready");
  assert.equal(activeDeadlines(), 1, "deadline timer still armed while slots[0] is not ready");
  movedSlots[0]!.worker.emit("message", { ready: { loadedMs: 1, openedMs: 1, slowUs: 200_000 } });
  await pReady;
  assert.equal(becameReady, true, "waitWarm resolves immediately once both warm slots are ready");
  assert.equal(activeDeadlines(), 0, "deadline timer cancelled on ready (no leak)");

  // Case 3: already ready resolves immediately without arming any timer.
  const beforeTimers = timers.length;
  await readers.waitWarm(2000);
  assert.equal(timers.length, beforeTimers, "already-ready waitWarm arms no timer");

  // Case 4: size = 1 warms only 1 moved slot and resolves as soon as slots[0] is ready.
  readersOne.warm();
  const oneSlots = movedSlotsOf(readersOne);
  assert.equal(oneSlots.length, 1, "size=1 warm() starts only 1 moved slot");
  let oneReady = false;
  const pOne = readersOne.waitWarm(2000).then(() => { oneReady = true; });
  await Promise.resolve();
  assert.equal(oneReady, false, "size=1 waitWarm waits before slots[0] ready");
  oneSlots[0]!.worker.emit("message", { ready: { loadedMs: 1, openedMs: 1, slowUs: 200_000 } });
  await pOne;
  assert.equal(oneReady, true, "size=1 waitWarm resolves when slots[0] is ready");
  assert.equal(activeDeadlines(), 0, "size=1 deadline timer cancelled");

  // Case 5: early exit of either warm slot (slots[0] or slots[1]) resolves waitWarm fail-open immediately.
  for (const [label, target, exitIdx] of [["slots[0]", readersExit0, 0], ["slots[1]", readersExit1, 1]] as const) {
    target.warm();
    let exitedEarly = false;
    const pExit = target.waitWarm(2000).then(() => { exitedEarly = true; });
    await Promise.resolve();
    assert.equal(exitedEarly, false, `${label}: waitWarm waits before exit`);
    assert.equal(activeDeadlines(), 1, `${label}: one deadline timer armed`);
    const slots = movedSlotsOf(target);
    assert.equal(slots.length, 2, `${label}: warm started 2 slots`);
    const w = slots[exitIdx]!.worker;
    extraWorkers.push(w);
    w.emit("exit", 1);
    await pExit;
    assert.equal(exitedEarly, true, `${label}: waitWarm resolves fail-open immediately on early exit`);
    assert.equal(activeDeadlines(), 0, `${label}: deadline timer cancelled on exit`);
  }

  // Case 6: trimIdle() while waitWarm is pending settles waiters immediately and cancels deadline timer.
  readersTrim.warm();
  let trimmedEarly = false;
  const pTrim = readersTrim.waitWarm(2000).then(() => { trimmedEarly = true; });
  await Promise.resolve();
  assert.equal(trimmedEarly, false, "waitWarm waits before trimIdle");
  assert.equal(activeDeadlines(), 1, "one deadline timer armed before trimIdle");
  assert.equal(readersTrim.trimIdle(), 2, "trimIdle reclaims both warm slots");
  await pTrim;
  assert.equal(trimmedEarly, true, "waitWarm resolves fail-open immediately on trimIdle");
  assert.equal(activeDeadlines(), 0, "deadline timer cancelled on trimIdle");
});

test("IDLE_MS keeps 2 warm moved slots, reclaims slot 3, serves 2 concurrent steady reads with zero spawn, preserves 3-tier isolation, and trimIdle reclaims all", async (t) => {
  const prev = process.env.STILLFAIL_READERS;
  delete process.env.STILLFAIL_READERS;
  t.after(() => {
    if (prev === undefined) delete process.env.STILLFAIL_READERS;
    else process.env.STILLFAIL_READERS = prev;
  });

  const { readers, starts, timers, drain } = movedHarness(
    t,
    undefined,
    new Set(["summary", "recentConnectPeople", "threads"]),
  );
  const viewer = makeViewer();
  const movedSlotsOf = () => (readers as unknown as { moved: { slots: { worker: MbReader; held: unknown }[] } }).moved.slots;

  // Track MbReader.prototype.terminate calls without killing the real stub until test cleanup,
  // while still simulating process exit so line.slots updates identically to production.
  const terminated: MbReader[] = [];
  const origTerminate = MbReader.prototype.terminate;
  t.mock.method(MbReader.prototype, "terminate", function (this: MbReader) {
    terminated.push(this);
    const p = origTerminate.call(this);
    this.emit("exit", 0);
    return p;
  });

  // 1. Warm starts 2 moved slots; firing IDLE_MS (none armed yet or after reads) keeps both.
  readers.warm();
  assert.equal(movedSlotsOf().length, 2, "warm() starts 2 moved slots");
  const [warm0, warm1] = movedSlotsOf();
  assert.ok(warm0 && warm1);

  // 2. Drive 3 concurrent reads (bulk + bounded + interactive) to lazily start slot 3, then drain all reads + IDLE_MS timers.
  const rBulk = readers.read("recentConnectPeople", { viewer }, "en");
  const rBounded = readers.read("threads", { viewer, session: null }, "en");
  const rInteractive = readers.read("job", { id: "j-3tier" }, "en");
  assert.equal(movedSlotsOf().length, 3, "3-tier concurrent reads lazily spawn slot 3 for interactive");
  const slot2 = movedSlotsOf()[2]!;
  drain();
  await Promise.all([rBulk, rBounded, rInteractive]);

  assert.equal(movedSlotsOf().length, 2, "IDLE_MS keeps warm slots[0] and slots[1] and reclaims slot 3");
  assert.equal(movedSlotsOf()[0], warm0, "original warm slot 0 retained across IDLE_MS");
  assert.equal(movedSlotsOf()[1], warm1, "original warm slot 1 retained across IDLE_MS");
  assert.deepEqual(terminated, [slot2.worker], "only slot 3 was terminated by IDLE_MS");

  // 3. Steady-state 2-way concurrency (reproduces production slow summary + turnNotices): zero new spawn(), 0ms wait.
  starts.length = 0;
  const steadySummary = readers.read("summary", { viewer }, "en");
  const steadyNotices = readers.read("turnNotices", { viewer, session: "s1", turns: [1] }, "en");
  assert.equal(movedSlotsOf().length, 2, "2 concurrent steady reads spawn zero new readers");
  assert.equal(movedSlotsOf()[0], warm0, "warm slot 0 reused");
  assert.equal(movedSlotsOf()[1], warm1, "warm slot 1 reused");
  drain();
  await Promise.all([steadySummary, steadyNotices]);
  const summaryStart = starts.find((s) => s.ask.op === "summary")!;
  const noticesStart = starts.find((s) => s.ask.op === "turnNotices")!;
  assert.equal(noticesStart.at - summaryStart.at, 0, "turnNotices starts immediately on warm slot 1 with 0ms wait");

  // 4. 3-tier isolation still works after steady state: bulk + bounded occupy warm0/warm1, interactive lazily takes slot 3, then IDLE_MS reclaims slot 3.
  starts.length = 0;
  terminated.length = 0;
  const isoBulk = readers.read("recentConnectPeople", { viewer }, "en");
  const isoBounded = readers.read("threads", { viewer, session: null }, "en");
  const isoInteractive = readers.read("chatMarks", { viewer }, "en");
  assert.equal(movedSlotsOf().length, 3, "interactive lazily spawns slot 3 when both warm slots are busy");
  const isoSlot2 = movedSlotsOf()[2]!;
  drain();
  await Promise.all([isoBulk, isoBounded, isoInteractive]);
  const isoBulkStart = starts.find((s) => s.ask.op === "recentConnectPeople")!;
  const isoMarksStart = starts.find((s) => s.ask.op === "chatMarks")!;
  assert.equal(isoMarksStart.at - isoBulkStart.at, 0, "interactive chatMarks starts immediately on slot 3");
  assert.equal(movedSlotsOf().length, 2, "IDLE_MS reclaims slot 3 again while keeping both warm slots");
  assert.deepEqual(terminated, [isoSlot2.worker], "only slot 3 terminated after 3-tier burst");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 0, "no leaked idle timers after drain");

  // 5. trimIdle() under memory pressure reclaims both idle warm slots.
  const trimmedCount = readers.trimIdle();
  assert.ok(trimmedCount >= 2, `trimIdle() must reclaim both idle warm slots (got ${trimmedCount})`);
  assert.equal(movedSlotsOf().length, 0, "moved.slots is empty after trimIdle()");
});
