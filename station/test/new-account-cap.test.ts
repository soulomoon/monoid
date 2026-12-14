// Per-account configurable concurrency cap (`maxConcurrentSessions`), FIFO overflow queueing,
// automatic slot-release drain, and manual jump-the-queue start.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Accounts as AccountManager, checkConfig, DEFAULT_NEW_SUBSCRIPTION_MAX_CONCURRENT_SESSIONS } from "../src/accounts/index.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { code, render } from "../src/ops/notice-code.ts";
import { postNotice } from "../src/sessions/actor.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { AccountCapError } from "../src/sessions/accounts.ts";
import { continueMachineSession, newSession, say as sayIn } from "../src/sessions/lifecycle.ts";
import { type SlotCoordinator } from "../src/sessions/hub.ts";
import { isSessionCapped, pickProfile } from "../src/sessions/pool.ts";
import { portable } from "../src/share/index.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver, Rig, given, message, settle, testClock } from "./hub-fakes.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function okQuota(now: number, fivePct: number, weekPct: number, weekResetsInMs = 5 * DAY) {
  return {
    state: "ok",
    checkedAt: now,
    windows: [
      { label: "5 小时", usedPercent: fivePct, resetsAt: now + 3 * HOUR, minutes: 300 },
      { label: "每周", usedPercent: weekPct, resetsAt: now + weekResetsInMs, minutes: 10080 },
    ],
  };
}

test("pool: legacy unlimited accounts keep full urgency; capped accounts cap pace at 1.0 and prefer uncapped over capped without spilling to billed-per-use", () => {
  const now = 1_800_000_000_000;
  const cfg = hubConfig(
    {
      profiles: [
        { id: "legacy", name: "Legacy", runtime: "claude", access: { kind: "subscription" }, home: "h/legacy", models: ["opus"] },
        { id: "capped", name: "Capped", runtime: "claude", access: { kind: "subscription" }, home: "h/capped", models: ["opus"], maxConcurrentSessions: 2 },
        { id: "openrouter", name: "OpenRouter", runtime: "claude", access: { kind: "api-provider", provider: "openrouter", key: "k" }, home: "h/or", models: ["opus"] },
      ],
    },
    "/data",
  );
  const [legacy, capped, openrouter] = cfg.profiles;
  assert.equal(legacy!.maxConcurrentSessions, undefined);
  assert.equal(capped!.maxConcurrentSessions, 2);
  assert.equal(isSessionCapped(legacy!, legacy!.maxConcurrentSessions, 100), false);
  assert.equal(isSessionCapped(capped!, capped!.maxConcurrentSessions, 1), false);
  assert.equal(isSessionCapped(capped!, capped!.maxConcurrentSessions, 2), true);
  assert.equal(isSessionCapped(openrouter!, 1, 10), false);

  // Near-expiry weekly window on capped account has raw pace = 0.8 * 7 / 1 = 5.6,
  // but its pace is capped at 1.0 so it does NOT steal traffic from a legacy account with pace 2.0.
  const healths: Record<string, any> = {
    legacy: { check: { state: "ok" }, quota: okQuota(now, 10, 20, 2.8 * DAY) }, // pace = 0.8 * 7 / 2.8 = 2.0
    capped: { check: { state: "ok" }, quota: okQuota(now, 10, 20, 1.0 * DAY) }, // raw pace = 5.6 -> capped at 1.0
    openrouter: { check: { state: "ok" }, quota: { state: "unsupported", windows: [] } },
  };
  const chosenPace = pickProfile(
    [legacy!, capped!],
    "opus",
    { health: (id) => healths[id], load: () => 0, active: () => 0, lastPicked: () => 0, now: () => now },
    true,
  );
  assert.equal(chosenPace.id, "legacy", "capped account must not steal traffic with pace > 1.0");

  // Warm processes (load=4, active=0) do NOT count toward the cap.
  const chosenWarm = pickProfile(
    [capped!, openrouter!],
    "opus",
    { health: (id) => healths[id], load: (id) => (id === "capped" ? 4 : 0), active: () => 0, lastPicked: () => 0, now: () => now },
    true,
  );
  assert.equal(chosenWarm.id, "capped");

  // When capped account has active >= 2, legacy account is preferred even if legacy has higher load.
  const chosenOverflow = pickProfile(
    [capped!, legacy!],
    "opus",
    {
      health: (id) => healths[id],
      load: (id) => (id === "legacy" ? 10 : 2),
      active: (id) => (id === "legacy" ? 10 : 2),
      lastPicked: () => 0,
      now: () => now,
    },
    true,
  );
  assert.equal(chosenOverflow.id, "legacy");

  // When only capped subscription + billed-per-use remain, pickProfile still ranks capped subscription above billed-per-use.
  const chosenNoBilled = pickProfile(
    [capped!, openrouter!],
    "opus",
    { health: (id) => healths[id], load: () => 2, active: () => 2, lastPicked: () => 0, now: () => now },
    true,
  );
  assert.equal(chosenNoBilled.id, "capped");
});

test("warm idle processes on a capped account do NOT cause false queueing", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
    });
    // Start 4 sessions and finish their turns so all 4 stay warm (idle, not running).
    for (let i = 1; i <= 4; i++) {
      const th = `${i * 1000}.1`;
      const m = message({ ts: `${i}.0`, threadTs: th, text: `hello ${i}` });
      await r.accept(m);
      await settle();
      const agent = r.claude.last();
      await r.call(agent.options.route, "chat_post", { to: `C1/${th}`, text: `ok ${i}`, kind: "all_done", done: `completed warm test ${i} and replied in thread` });
      agent.complete();
      await settle();
    }
    assert.equal(r.claude.sessions.length, 4);

    // 5th session arrives while 4 warm (0 running) processes exist: must start immediately!
    const m5 = message({ ts: "5.0", threadTs: "5000.1", text: "hello 5" });
    await r.accept(m5);
    await settle();
    assert.equal(r.claude.sessions.length, 5, "5th session must start when only warm idle processes exist");
    const lastPost = r.chat.posts.at(-1)?.[1] ?? "";
    assert.ok(!lastPost.includes("排队中"), `unexpected queued notice: ${lastPost}`);
  } finally {
    await r.close();
  }
});

test("overflow routes to legacy account when available; when only capped account remains, FIFO queues, drains one-by-one without duplicate notices, and never spills to billed-per-use", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].name = "新订阅号A";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
      raw.profiles[0].models = ["opus"];
      raw.profiles.push({
        id: "openrouter",
        name: "OpenRouter",
        runtime: "claude",
        access: { kind: "api-provider", provider: "openrouter", key: "sk-or-test" },
        home: "homes/or",
        models: ["opus"],
      });
    });

    // Start sessions 1 and 2 (filling cap 2/2).
    const s1m = message({ ts: "1.0", threadTs: "1000.1", text: "task 1" });
    await r.accept(s1m);
    await settle();
    const a1 = r.claude.sessions[0]!;
    const k1 = a1.options.route;

    const s2m = message({ ts: "2.0", threadTs: "2000.1", text: "task 2" });
    await r.accept(s2m);
    await settle();
    const a2 = r.claude.sessions[1]!;
    const k2 = a2.options.route;

    // Session 1 and 2 are running on cc; existing running sessions continue unaffected on next turn check (except = key).
    assert.equal(r.hub.accounts.runOn(k1).id, "cc");
    assert.equal(r.hub.accounts.runOn(k2).id, "cc");

    // Sessions 3 and 4 arrive while 2/2 running: both must queue (not start, not spill to OpenRouter).
    const s3m = message({ ts: "3.0", threadTs: "3000.1", text: "task 3" });
    await r.accept(s3m);
    await settle();
    const s4m = message({ ts: "4.0", threadTs: "4000.1", text: "task 4" });
    await r.accept(s4m);
    await settle();

    assert.equal(r.claude.sessions.length, 2, "sessions 3 and 4 must not start while 2/2 are running");
    const t3Posts = r.chat.posts.filter(([t]) => t.threadTs === "3000.1");
    const t4Posts = r.chat.posts.filter(([t]) => t.threadTs === "4000.1");
    assert.equal(t3Posts.length, 1);
    assert.equal(t4Posts.length, 1);
    assert.ok(t3Posts[0]![1].includes("新订阅号A") && t3Posts[0]![1].includes("2/2"), t3Posts[0]![1]);
    assert.ok(t4Posts[0]![1].includes("新订阅号A") && t4Posts[0]![1].includes("2/2"), t4Posts[0]![1]);

    // Pending messages are preserved and repeated kicks do not re-enter or duplicate notices.
    const k3 = r.store.listSessions().find((s) => s.key.endsWith("3000.1"))!.key;
    const k4 = r.store.listSessions().find((s) => s.key.endsWith("4000.1"))!.key;
    assert.equal(r.store.hasPending(k3), true);
    assert.equal(r.store.hasPending(k4), true);
    assert.equal(r.session(k3).profile, "cc", "must not switch to billed-per-use OpenRouter");
    await r.hub.actor(r.session(k3)).kick();
    await settle();
    assert.equal(r.chat.posts.filter(([t]) => t.threadTs === "3000.1").length, 1, "repeated kick must not duplicate notice");

    // Session 1 finishes -> ONLY session 3 dequeues and starts (FIFO); session 4 stays queued with NO duplicate notice!
    await r.call(k1, "chat_post", { to: "C1/1000.1", text: "done 1", kind: "all_done", done: "completed task 1 and posted result" });
    a1.complete();
    await settle();

    assert.equal(r.claude.sessions.length, 3, "only session 3 should dequeue when 1 slot frees");
    const a3 = r.claude.sessions[2]!;
    assert.equal(a3.options.route, k3, "FIFO: session 3 must dequeue before session 4");
    assert.ok(a3.prompts[0]!.includes("task 3"));
    assert.equal(r.store.hasPending(k4), true, "session 4 must remain queued");
    assert.equal(r.chat.posts.filter(([t]) => t.threadTs === "4000.1").length, 1, "session 4 must NOT receive a duplicate notice");

    // Session 2 finishes -> session 4 now dequeues and starts!
    await r.call(k2, "chat_post", { to: "C1/2000.1", text: "done 2", kind: "all_done", done: "completed task 2 and posted result" });
    a2.complete();
    await settle();

    assert.equal(r.claude.sessions.length, 4, "session 4 must dequeue when 2nd slot frees");
    const a4 = r.claude.sessions[3]!;
    assert.equal(a4.options.route, k4);
    assert.ok(a4.prompts[0]!.includes("task 4"));
  } finally {
    await r.close();
  }
});

test("a session the account's cap queued says no status, neither as it first meets the cap nor woken into a full account, and says it once its turn runs (FB-149, FB-145)", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 1;
    });
    await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "task 1" }));
    await settle();
    const a1 = r.claude.sessions[0]!;
    const statusOf = (thread: string) => r.chat.statuses.filter(([t, , status]) => t === `C1/${thread}` && status !== "").length;
    // A person's message in another thread: the account is full, so it is queued and told so, and nothing of working is
    // said before it has a process: a Feishu card opened for that try would be left saying the turn was done.
    await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "task 2" }));
    await settle();
    assert.equal(r.claude.sessions.length, 1, "queued, not started");
    assert.equal(r.chat.posts.filter(([t]) => t.threadTs === "2000.1").length, 1, "told it is queued");
    const first = statusOf("2000.1");
    assert.equal(first, 0, "the try that met the cap says no status");
    // Woken again and again (turns ending elsewhere) while the account stays full: nothing said.
    for (let i = 0; i < 5; i++) {
      r.hub.drainCapQueue();
      await settle();
    }
    assert.equal(r.claude.sessions.length, 1, "still queued");
    assert.equal(statusOf("2000.1"), first, "wakes into a full account say no status");
    assert.equal(r.chat.posts.filter(([t]) => t.threadTs === "2000.1").length, 1, "no notice again");
    // A slot frees: its turn runs and says it works.
    await r.call(a1.options.route, "chat_post", { to: "C1/1000.1", text: "done 1", kind: "all_done", done: "completed task 1 and posted result" });
    a1.complete();
    await settle();
    assert.equal(r.claude.sessions.length, 2, "its turn runs once a slot frees");
    assert.ok(statusOf("2000.1") > first, "the turn that runs says it works");
  } finally {
    await r.close();
  }
});

test("manual jump-the-queue via retryFailed and via direct user reply bypasses queue and concurrency cap", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].name = "新订阅号B";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
    });

    // Fill 2/2 slots.
    await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "s1" }));
    await settle();
    await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "s2" }));
    await settle();

    // Queue sessions 3, 4, 5.
    await r.accept(message({ ts: "3.0", threadTs: "3000.1", text: "s3 original" }));
    await settle();
    await r.accept(message({ ts: "4.0", threadTs: "4000.1", text: "s4 original" }));
    await settle();
    await r.accept(message({ ts: "5.0", threadTs: "5000.1", text: "s5 original" }));
    await settle();
    assert.equal(r.claude.sessions.length, 2);

    const k3 = r.store.listSessions().find((s) => s.key.endsWith("3000.1"))!.key;
    const k4 = r.store.listSessions().find((s) => s.key.endsWith("4000.1"))!.key;
    const k5 = r.store.listSessions().find((s) => s.key.endsWith("5000.1"))!.key;

    // Path A: User taps Retry on session 4 (jumping ahead of session 3 even while 2/2 are running!).
    const last4 = r.store.lastTurn(k4);
    assert.equal(last4?.outcome, "failed");
    assert.equal(last4?.detail, "other: session_cap");
    assert.ok(last4?.about, "queued turn must have about bound to notice");
    await r.hub.retryFailed(k4, last4.about.thread, last4.about.seq);
    await settle();

    assert.equal(r.claude.sessions.length, 3, "session 4 must jump the queue and start immediately");
    const a4 = r.claude.sessions[2]!;
    assert.equal(a4.options.route, k4);
    assert.ok(a4.prompts[0]!.includes("s4 original"), "original pending message must be delivered");
    assert.equal(r.store.hasPending(k3), true, "session 3 must remain queued");

    // Path B: User replies directly to queued session 5 -> jumps the queue and delivers original + new reply!
    await r.accept(message({ ts: "5.1", threadTs: "5000.1", text: "s5 force start" }));
    await settle();

    assert.equal(r.claude.sessions.length, 4, "session 5 must jump the queue on direct reply");
    const a5 = r.claude.sessions[3]!;
    assert.equal(a5.options.route, k5);
    assert.ok(a5.prompts[0]!.includes("s5 original") && a5.prompts[0]!.includes("s5 force start"), a5.prompts[0]);
    assert.equal(r.store.hasPending(k3), true, "session 3 must still remain queued");
  } finally {
    await r.close();
  }
});

test("a chat a person started past the concurrency cap is not queued by it again on that account", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
    });
    // Fill 2/2 slots, queue a third.
    await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "s1" }));
    await settle();
    await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "s2" }));
    await settle();
    await r.accept(message({ ts: "3.0", threadTs: "3000.1", text: "s3 original" }));
    await settle();
    assert.equal(r.claude.sessions.length, 2);
    const k3 = r.store.listSessions().find((s) => s.key.endsWith("3000.1"))!.key;
    const profile = r.store.getSession(k3)!.profile;
    assert.equal(r.store.capAdmitted(k3), null);

    // The person taps Retry: it starts past the cap, and is kept let on that profile.
    const queued = r.store.lastTurn(k3)!;
    await r.hub.retryFailed(k3, queued.about!.thread, queued.about!.seq);
    await settle();
    assert.equal(r.claude.sessions.length, 3);
    const a3 = r.claude.sessions[2]!;
    assert.equal(a3.options.route, k3);
    assert.equal(r.store.capAdmitted(k3), profile);
    await r.call(k3, "chat_post", { to: "C1/3000.1", text: "ok", kind: "all_done", done: "answered s3 in its thread" });
    a3.complete();
    await settle();

    // Its next message, with both other turns still running (2/2), starts at once on its process: no queue, no notice.
    const posts = r.chat.posts.length;
    await r.accept(message({ ts: "3.1", threadTs: "3000.1", text: "s3 again" }));
    await settle();
    assert.equal(r.claude.sessions.length, 3, "no new process");
    assert.equal(a3.prompts.length, 2, "its second message must start a turn past the cap");
    assert.ok(a3.prompts[1]!.includes("s3 again"), a3.prompts[1]);
    assert.notEqual(r.store.lastTurn(k3)?.detail, "other: session_cap");
    assert.ok(!r.chat.posts.slice(posts).some((p) => String(p[1]).includes("排队中")), "no queued notice");
    // Another chat still queues: the cap holds for those not let past it.
    await r.accept(message({ ts: "4.0", threadTs: "4000.1", text: "s4" }));
    await settle();
    const k4 = r.store.listSessions().find((s) => s.key.endsWith("4000.1"))!.key;
    assert.equal(r.store.lastTurn(k4)?.detail, "other: session_cap");
    assert.equal(r.store.capAdmitted(k4), null);
  } finally {
    await r.close();
  }
});

test("raising or clearing maxConcurrentSessions auto-drains queued sessions", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 1;
    });

    await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "s1" }));
    await settle();
    await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "s2" }));
    await settle();
    await r.accept(message({ ts: "3.0", threadTs: "3000.1", text: "s3" }));
    await settle();
    assert.equal(r.claude.sessions.length, 1);

    // Raise cap from 1 -> 2 and notify drainCapQueue -> only session 2 starts!
    r.edit((raw) => {
      raw.profiles[0].maxConcurrentSessions = 2;
    });
    r.hub.drainCapQueue();
    await settle();
    assert.equal(r.claude.sessions.length, 2, "raising cap 1->2 should drain 1 queued session");

    // Clear cap (unlimited) -> session 3 starts immediately!
    r.edit((raw) => {
      delete raw.profiles[0].maxConcurrentSessions;
    });
    r.hub.drainCapQueue();
    await settle();
    assert.equal(r.claude.sessions.length, 3, "clearing cap should drain remaining queued session");
  } finally {
    await r.close();
  }
});

/// What the station logs while `f` runs: a start the account's concurrency cap queued is no failure.
async function capLogs(f: (lines: Line[]) => Promise<void>) {
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    await f(lines);
  } finally {
    hearLines(null);
  }
  const failed = lines.filter((l) => l.level === "ERROR" && l.message === "session task failed");
  assert.deepEqual(failed, [], "an account concurrency cap queue is logged as no failure");
}

/// A session left with no process (as one taken up after a handover), then 2/2 slots filled on its account.
async function idleThenFull(r: Rig) {
  r.edit((raw) => {
    raw.profiles[0].name = "新订阅号N";
    raw.profiles[0].access = { kind: "subscription" };
    raw.profiles[0].maxConcurrentSessions = 2;
  });
  await r.accept(message({ ts: "3.0", threadTs: "3000.1", text: "s3 first" }));
  await settle();
  const a3 = r.claude.last();
  const k3 = a3.options.route;
  await r.call(k3, "chat_post", { to: "C1/3000.1", text: "ok 3", kind: "all_done", done: "answered s3 first in its thread" });
  a3.complete();
  await settle();
  await r.hub.evict(k3);
  await settle();
  await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "s1" }));
  await settle();
  await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "s2" }));
  await settle();
  assert.equal(r.claude.sessions.length, 3);
  const a1 = r.claude.sessions[1]!;
  return { k3, a1, k1: a1.options.route };
}

test("notices refused a turn by the account's concurrency cap wait in the queue, gather, and are given once a slot frees", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    await capLogs(async (lines) => {
      const { k3, a1, k1 } = await idleThenFull(r);
      const posts3 = () => r.chat.posts.filter(([t]) => t.threadTs === "3000.1").length;
      const before = posts3();

      await r.hub.actor(r.session(k3)).notify("background job A finished");
      await settle();
      assert.equal(r.claude.sessions.length, 3, "a notice must not start a turn while 2/2 run");
      assert.equal(posts3(), before + 1, "queued once, said once");
      assert.ok(r.chat.posts.at(-1)![1].includes("2/2"), r.chat.posts.at(-1)![1]);
      assert.ok(lines.some((l) => l.level === "INFO" && l.message === "session queued by account concurrency cap" && l.fields.cap === 2));
      const opens = lines.filter((l) => l.message === "session queued by account concurrency cap").length;

      // (another while it waits: kept with the first, said nothing again, no start tried for it)
      await r.hub.actor(r.session(k3)).notify("background job B finished");
      await settle();
      assert.equal(r.claude.sessions.length, 3);
      assert.equal(posts3(), before + 1, "a second notice while queued must not be said again");
      assert.equal(r.store.lastTurn(k3)?.detail, "other: session_cap");
      assert.equal(lines.filter((l) => l.message === "session queued by account concurrency cap").length, opens);

      // A slot frees: the queued session wakes on its own with both notices in one turn.
      await r.call(k1, "chat_post", { to: "C1/1000.1", text: "done 1", kind: "all_done", done: "completed s1 and posted result" });
      a1.complete();
      await settle();
      assert.equal(r.claude.sessions.length, 4, "the notice-queued session must wake when a slot frees");
      const woke = r.claude.last();
      assert.equal(woke.options.route, k3);
      assert.ok(woke.prompts[0]!.includes("background job A finished") && woke.prompts[0]!.includes("background job B finished"), woke.prompts[0]);
    });
  } finally {
    await r.close();
  }
});

test("retryFailed starts at once a session the account's concurrency cap queued on a notice", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    await capLogs(async () => {
      const { k3 } = await idleThenFull(r);
      await r.hub.actor(r.session(k3)).notify("background job C finished");
      await settle();
      assert.equal(r.claude.sessions.length, 3);
      const last = r.store.lastTurn(k3)!;
      assert.equal(last.detail, "other: session_cap");
      assert.ok(last.about, "the queued turn is bound to its notice");
      await r.hub.retryFailed(k3, last.about.thread, last.about.seq);
      await settle();
      assert.equal(r.claude.sessions.length, 4, "retryFailed must start the notice-queued session past the cap");
      const started = r.claude.last();
      assert.equal(started.options.route, k3);
      assert.ok(started.prompts[0]!.includes("background job C finished"), started.prompts[0]);
    });
  } finally {
    await r.close();
  }
});

test("a recovery with no messages waiting that the account's concurrency cap queues resumes once a slot frees", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
    });
    await capLogs(async (lines) => {
      // A turn of session 3 left running by a station that stopped.
      await r.accept(message({ ts: "3.0", threadTs: "3000.1", text: "s3 long task" }));
      await settle();
      const k3 = r.claude.last().options.route;
      await r.hub.shutdown();
      assert.equal(r.store.listTurns(k3).at(-1)!.summary.endedAt, null, "left running by the station that stopped");
      // The next station: 2/2 run on the account before session 3 recovers.
      const claude = new FakeDriver("claude");
      r.hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
      await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "s1" }));
      await settle();
      await r.accept(message({ ts: "2.0", threadTs: "2000.1", text: "s2" }));
      await settle();
      assert.equal(claude.count(), 2);
      const a1 = claude.sessions[0]!;
      assert.equal(r.store.hasPending(k3), false, "nothing waits for session 3 but its cut-off turn");

      await r.hub.actor(r.session(k3)).recover();
      await settle();
      assert.equal(claude.count(), 2, "the recovery must queue while 2/2 run");
      assert.equal(r.store.lastTurn(k3)?.detail, "other: session_cap");
      assert.ok(lines.some((l) => l.message === "session queued by account concurrency cap"));

      await r.call(a1.options.route, "chat_post", { to: "C1/1000.1", text: "done 1", kind: "all_done", done: "completed s1 and posted result" });
      a1.complete();
      await settle();
      assert.equal(claude.count(), 3, "the queued recovery must resume when a slot frees");
      const resumed = claude.last();
      assert.equal(resumed.options.route, k3);
      assert.ok(resumed.prompts[0]!.includes("restarted while you were in the middle of a turn"), resumed.prompts[0]);
    });
  } finally {
    await r.close();
  }
});

test("billed-per-use upgrading back to a capped subscription respects !capped && !crowded", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].id = "or";
      raw.profiles[0].name = "OpenRouter";
      raw.profiles[0].access = { kind: "api-provider", provider: "openrouter", key: "k" };
      raw.profiles[0].models = ["opus"];
      raw.profiles.push({
        id: "sub-new",
        name: "New Sub",
        runtime: "claude",
        access: { kind: "subscription" },
        home: "homes/sub-new",
        models: ["opus"],
        maxConcurrentSessions: 1,
      });
    });
    const now = time.clock.currentTimeMillisUnsafe();
    let subCrowded = false;
    r.hub.accounts.setHealth((id) => ({
      check: { state: "ok" },
      quota: id === "sub-new" ? okQuota(now, subCrowded ? 85 : 20, 20) : { state: "unsupported", windows: [] },
    }));

    // Start 1 session on sub-new (fills cap 1/1).
    await r.accept(message({ ts: "1.0", threadTs: "1000.1", text: "on sub" }));
    await settle();
    const k1 = r.claude.sessions[0]!.options.route;
    assert.equal(r.session(k1).profile, "sub-new");

    // Create a 2nd session currently on OpenRouter.
    const k2 = "s-on-or";
    r.store.insertSession({ key: k2, connect: "chat", runtime: "claude", profile: "or", workspace: "/tmp", model: "opus", token: "tok-k2", createdAt: now, lastActiveAt: now });
    // sub-new is at cap 1/1 -> must NOT upgrade onto sub-new.
    assert.equal(r.hub.accounts.runOn(k2).id, "or");

    // Complete session 1 so active=0, but mark sub-new crowded (5h >= 80%) -> still must NOT upgrade onto capped sub-new.
    await r.call(k1, "chat_post", { to: "C1/1000.1", text: "done", kind: "all_done", done: "completed sub-new task and posted result" });
    r.claude.sessions[0]!.complete();
    await settle();
    subCrowded = true;
    assert.equal(r.hub.accounts.runOn(k2).id, "or");

    // Once sub-new is both uncapped AND uncrowded -> upgrades cleanly!
    subCrowded = false;
    assert.equal(r.hub.accounts.runOn(k2).id, "sub-new");
  } finally {
    await r.close();
  }
});

test("spend failover queues when only capped subscription remains and supports manual retryFailed start", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].id = "sub1";
      raw.profiles[0].name = "Sub 1";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].models = ["opus"];
      raw.profiles.push({
        id: "sub2",
        name: "Sub 2",
        runtime: "claude",
        access: { kind: "subscription" },
        home: "homes/sub2",
        models: ["opus"],
        maxConcurrentSessions: 1,
      });
    });

    // Session A runs on sub1; Session B runs on sub2 (filling sub2's cap 1/1).
    await r.accept(message({ ts: "1.0", threadTs: "6000.1", text: "A" }));
    await settle();
    const aA = r.claude.sessions[0]!;
    const kA = aA.options.route;

    await r.accept(message({ ts: "2.0", threadTs: "7000.1", text: "B" }));
    await settle();
    const aB = r.claude.sessions[1]!;
    const kB = aB.options.route;
    assert.notEqual(r.session(kA).profile, r.session(kB).profile);
    const [onSub1Agent, onSub1Key] = r.session(kA).profile === "sub1" ? [aA, kA] : [aB, kB];
    const onSub1Thread = r.session(kA).profile === "sub1" ? "6000.1" : "7000.1";

    // Session on sub1 hits rate_limit -> spend sees only capped sub2 -> queues with notice!
    onSub1Agent.end({ kind: "failed", reason: "rate_limit", message: "rate limit reached: try again later" });
    await settle();

    const notices = r.chat.posts.filter(([t]) => t.threadTs === onSub1Thread);
    assert.equal(notices.length, 1);
    assert.ok(notices[0]![1].includes("Sub 2") && notices[0]![1].includes("1/1"), notices[0]![1]);
    const last = r.store.lastTurn(onSub1Key);
    assert.equal(last?.detail, "other: session_cap");
    assert.ok(last?.about);

    // User taps Retry -> jumps queue, bypasses cap, and starts on sub2!
    const beforeCount = r.claude.sessions.length;
    await r.hub.retryFailed(onSub1Key, last.about.thread, last.about.seq);
    await settle();
    assert.equal(r.claude.sessions.length, beforeCount + 1);
    assert.equal(r.session(onSub1Key).profile, "sub2");
  } finally {
    await r.close();
  }
});

test("stop on a session paused at the account concurrency cap aborts its session_cap turn and prevents stale queued state", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].id = "sub1";
      raw.profiles[0].name = "Sub 1";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].models = ["opus"];
      raw.profiles[0].maxConcurrentSessions = 1;
    });

    // Session 1 occupies the single slot on sub1.
    await r.accept(message({ ts: "1.0", threadTs: "8100.1", text: "first" }));
    await settle();
    assert.equal(r.claude.sessions.length, 1);
    const s1 = r.claude.sessions[0]!;
    const k1 = s1.options.route;

    // Session 2 hits the account concurrency cap and enters the queue.
    await r.accept(message({ ts: "2.0", threadTs: "8200.1", text: "queued task" }));
    await settle();
    const k2 = r.store.listSessions().find((s) => s.key !== k1)!.key;
    assert.equal(r.claude.sessions.length, 1);
    assert.equal(r.store.hasPending(k2), true);
    assert.equal(r.store.lastTurn(k2)?.outcome, "failed");
    assert.equal(r.store.lastTurn(k2)?.detail, "other: session_cap");

    // User stops Session 2 while it is queued: pending messages are cleared, the session_cap turn becomes aborted,
    // and only one stopped notice is posted.
    const beforePosts = r.chat.posts.filter(([t]) => t.threadTs === "8200.1").length;
    await r.hub.stop(k2);
    await settle();
    assert.equal(r.store.hasPending(k2), false);
    assert.equal(r.store.lastTurn(k2)?.outcome, "aborted");
    assert.notEqual(r.store.lastTurn(k2)?.detail, "other: session_cap");
    const afterPosts = r.chat.posts.filter(([t]) => t.threadTs === "8200.1").slice(beforePosts);
    assert.equal(afterPosts.length, 1);

    // Freeing Session 1's slot must not wake the stopped Session 2.
    await r.call(k1, "chat_state", { kind: "all_done", done: "completed first task and posted result" });
    s1.complete();
    await settle();
    assert.equal(r.claude.sessions.length, 1, "stopped cap-paused session must not start when a slot opens");
  } finally {
    await r.close();
  }
});

test("accounts: madeOfLogin defaults maxConcurrentSessions=8, putProfile sets/clears/validates/allows machine, checkConfig & portable() preserve it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cap-acct-"));
  const time = testClock();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [], connects: [] }));
  const store = Store.open(":memory:", null, time.clock);
  const config = new ConfigFile(dir);
  config.check = checkConfig;
  const accounts = new AccountManager({
    data: dir,
    store,
    config,
    clock: time.clock,
    machine: null,
    checkOnStart: false,
    check: async () => ({ state: "ok", detail: "ok", models: ["opus"], checkedAt: time.clock.currentTimeMillisUnsafe() }),
    quota: null,
  });
  const viewer = { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", home: true, workspace: "w1" } as any;
  try {
    assert.equal(DEFAULT_NEW_SUBSCRIPTION_MAX_CONCURRENT_SESSIONS, 8);

    // madeOfLogin writes maxConcurrentSessions: 8 automatically.
    const loginHome = join(dir, "homes", "login-1");
    mkdirSync(loginHome, { recursive: true });
    writeFileSync(join(loginHome, ".credentials.json"), "{}");
    await (accounts as any).madeOfLogin(
      "login-1",
      { runtime: "claude", home: loginHome, by: viewer, created: null, error: null },
      "sub-auto",
      join(dir, "homes", "sub-auto"),
      null,
      false,
      "new@example.com",
      "zh",
      () => false,
    );
    const rawAuto = config.raw().profiles.find((p: any) => p.id === "sub-auto");
    assert.equal(rawAuto?.maxConcurrentSessions, 8);
    assert.equal(rawAuto?.newAccountProtection, true);
    const viewAuto = accounts.profilesView(viewer).find((p: any) => p.id === "sub-auto") as any;
    assert.equal(viewAuto?.maxConcurrentSessions, 8);
    assert.equal(viewAuto?.newAccountProtection, true);

    // putProfile edits other fields -> preserves maxConcurrentSessions: 8 and newAccountProtection: true.
    await accounts.putProfile("sub-auto", { name: "Renamed" }, viewer);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.maxConcurrentSessions, 8);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.newAccountProtection, true);

    // putProfile sets custom cap -> updates to 3 and exits new-account protection.
    await accounts.putProfile("sub-auto", { maxConcurrentSessions: 3 }, viewer);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.maxConcurrentSessions, 3);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.newAccountProtection, undefined);
    assert.equal((accounts.profilesView(viewer).find((p: any) => p.id === "sub-auto") as any)?.newAccountProtection, undefined);

    // putProfile rejects invalid values (negative, float, string).
    await assert.rejects(() => accounts.putProfile("sub-auto", { maxConcurrentSessions: -1 }, viewer), /positive integer or null/);
    await assert.rejects(() => accounts.putProfile("sub-auto", { maxConcurrentSessions: 2.5 }, viewer), /positive integer or null/);
    await assert.rejects(() => accounts.putProfile("sub-auto", { maxConcurrentSessions: "4" }, viewer), /positive integer or null/);

    // putProfile clears cap with null or 0 (and one-click disable clears both).
    await accounts.putProfile("sub-auto", { maxConcurrentSessions: 0 }, viewer);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.maxConcurrentSessions, undefined);
    assert.equal(accounts.profilesView(viewer).find((p: any) => p.id === "sub-auto")?.maxConcurrentSessions, undefined);
    await accounts.putProfile("sub-auto", { maxConcurrentSessions: 5 }, viewer);
    await accounts.putProfile("sub-auto", { maxConcurrentSessions: null, newAccountProtection: false }, viewer);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.maxConcurrentSessions, undefined);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "sub-auto")?.newAccountProtection, undefined);

    // machine profile also allows editing maxConcurrentSessions.
    await config.updateSoon((raw) => {
      raw.profiles.push({ id: "machine-claude", name: "Machine", runtime: "claude", access: { kind: "subscription" }, home: "homes/machine-claude", env: {}, machine: true });
    });
    await accounts.putProfile("machine-claude", { maxConcurrentSessions: 6 }, viewer);
    assert.equal(config.raw().profiles.find((p: any) => p.id === "machine-claude")?.maxConcurrentSessions, 6);

    // checkConfig validates non-negative integer and boolean newAccountProtection.
    assert.doesNotThrow(() => checkConfig({ profiles: [{ id: "p1", runtime: "claude", access: { kind: "subscription" }, home: "h/p1", maxConcurrentSessions: 0, newAccountProtection: false }] }, dir));
    assert.throws(() => checkConfig({ profiles: [{ id: "p1", runtime: "claude", access: { kind: "subscription" }, home: "h/p1", maxConcurrentSessions: -1 }] }, dir), /non-negative integer/);
    assert.throws(() => checkConfig({ profiles: [{ id: "p1", runtime: "claude", access: { kind: "subscription" }, home: "h/p1", maxConcurrentSessions: 1.5 }] }, dir), /non-negative integer/);
    assert.throws(() => checkConfig({ profiles: [{ id: "p1", runtime: "claude", access: { kind: "subscription" }, home: "h/p1", newAccountProtection: "yes" }] }, dir), /boolean/);

    // portable() preserves maxConcurrentSessions and newAccountProtection.
    const port = portable({ id: "p1", home: "h/p1", name: "N", maxConcurrentSessions: 4, newAccountProtection: true });
    assert.equal(port.maxConcurrentSessions, 4);
    assert.equal(port.newAccountProtection, true);

    // Direct runOn throws AccountCapError with structured fields including protection.
    assert.throws(() => {
      throw new AccountCapError("Sub", "sub1", 2, 2, true);
    }, (e: any) => e instanceof AccountCapError && e.sessionCap === true && e.active === 2 && e.cap === 2 && e.protection === true);
  } finally {
    await accounts.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-station concurrency cap via Hub SlotCoordinator: enforces global cap across host and borrower, queues and drains on remote release, falls back on host rejection, and supports forceCap", async () => {
  const time = testClock();
  const hostRig = new Rig({ clock: time.clock });
  const borrowerRig = new Rig({ clock: time.clock });
  try {
    hostRig.edit((raw) => {
      raw.profiles[0].id = "sub-host";
      raw.profiles[0].name = "共享订阅A";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
      raw.profiles[0].newAccountProtection = true;
      raw.profiles[0].models = ["opus"];
    });
    borrowerRig.edit((raw) => {
      raw.profiles[0].id = "sub-borrowed";
      raw.profiles[0].name = "共享订阅A";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
      raw.profiles[0].newAccountProtection = true;
      raw.profiles[0].models = ["opus"];
      raw.profiles[0].share = { id: "sh-sub", borrowed: true, host: "host-a" };
    });

    // In-memory coordinator mirroring Host <-> Borrower slot ledger.
    const remoteSlots = new Set<string>();
    const syncDrain = (prevBorrowerOther: number) => {
      const nextBorrowerOther = hostRig.hub.localActiveForAccount(hostRig.hub.accounts.accountKeyOf("sub-host"));
      if (nextBorrowerOther < prevBorrowerOther) borrowerRig.hub.drainCapQueue();
    };
    let lastHostLocal = 0;
    const hostCoord: SlotCoordinator = {
      remoteActive: (id) => (id === "sub-host" ? remoteSlots.size : 0),
      needsRemoteSlot: () => false,
      claimBorrowedSlot: async () => ({ ok: true }),
      adoptBorrowedSlot: () => {},
      hasBorrowedSlot: () => false,
      releaseBorrowedSlot: () => {},
      localActiveChanged: () => {
        const prev = lastHostLocal;
        lastHostLocal = hostRig.hub.localActiveForAccount(hostRig.hub.accounts.accountKeyOf("sub-host"));
        syncDrain(prev);
      },
    };
    const borrowerCoord: SlotCoordinator = {
      remoteActive: (id) => (id === "sub-borrowed" ? lastHostLocal : 0),
      needsRemoteSlot: (p) => p.id === "sub-borrowed",
      claimBorrowedSlot: async (_p, session, force) => {
        const localOnHost = hostRig.hub.localActiveForAccount(hostRig.hub.accounts.accountKeyOf("sub-host"));
        lastHostLocal = localOnHost;
        if (remoteSlots.has(session)) return { ok: true };
        const total = localOnHost + remoteSlots.size;
        if (!force && total >= 2) {
          return { ok: false, capped: true, active: total, cap: 2, protection: true };
        }
        remoteSlots.add(session);
        return { ok: true };
      },
      adoptBorrowedSlot: (_p, session) => { remoteSlots.add(session); },
      hasBorrowedSlot: (session) => remoteSlots.has(session),
      releaseBorrowedSlot: (session) => {
        if (remoteSlots.delete(session)) hostRig.hub.drainCapQueue();
      },
      localActiveChanged: () => {},
    };
    hostRig.hub.setSlotCoordinator(hostCoord);
    borrowerRig.hub.setSlotCoordinator(borrowerCoord);

    // 1. Host starts 1 session, Borrower starts 1 session -> global 2/2 reached!
    await hostRig.accept(message({ ts: "1.0", threadTs: "1000.1", text: "host 1" }));
    await settle();
    assert.equal(hostRig.claude.sessions.length, 1);

    await borrowerRig.accept(message({ ts: "2.0", threadTs: "2000.1", text: "borrower 1" }));
    await settle();
    assert.equal(borrowerRig.claude.sessions.length, 1);
    assert.equal(remoteSlots.size, 1);

    // 2. Both Borrower's 2nd session AND Host's 2nd session must queue at 2/2!
    await borrowerRig.accept(message({ ts: "3.0", threadTs: "3000.1", text: "borrower 2" }));
    await settle();
    assert.equal(borrowerRig.claude.sessions.length, 1, "borrower 2nd session must queue at global 2/2");
    const bNotice = borrowerRig.chat.posts.filter(([t]) => t.threadTs === "3000.1")[0]?.[1] ?? "";
    assert.ok(bNotice.includes("共享订阅A") && bNotice.includes("2/2"), bNotice);

    await hostRig.accept(message({ ts: "4.0", threadTs: "4000.1", text: "host 2" }));
    await settle();
    assert.equal(hostRig.claude.sessions.length, 1, "host 2nd session must also queue when borrower holds 1 slot");

    // 3. Host's 1st session finishes -> wakes borrower's queued session (and/or host's queued session);
    // once borrower's 1st session finishes too, both queued sessions have run without exceeding cap 2!
    const h1 = hostRig.claude.sessions[0]!;
    await hostRig.call(h1.options.route, "chat_post", { to: "C1/1000.1", text: "done h1", kind: "all_done", done: "finished host 1" });
    h1.complete();
    await settle();
    assert.equal(hostRig.claude.sessions.length + borrowerRig.claude.sessions.length, 3, "exactly one queued session wakes when one global slot opens");

    const b1 = borrowerRig.claude.sessions[0]!;
    await borrowerRig.call(b1.options.route, "chat_post", { to: "C1/2000.1", text: "done b1", kind: "all_done", done: "finished borrower 1" });
    b1.complete();
    await settle();
    assert.equal(hostRig.claude.sessions.length, 2, "host queued session ran once slot freed");
    assert.equal(borrowerRig.claude.sessions.length, 2, "borrower queued session ran once slot freed");

    // 4. Manual jump-the-queue on borrower bypasses global cap with force=true and still registers slot.
    await borrowerRig.accept(message({ ts: "5.0", threadTs: "5000.1", text: "borrower 3" }));
    await settle();
    assert.equal(borrowerRig.claude.sessions.length, 2, "borrower 3 queued at global 2/2");
    await borrowerRig.accept(message({ ts: "5.1", threadTs: "5000.1", text: "force now" }));
    await settle();
    assert.equal(borrowerRig.claude.sessions.length, 3, "manual reply jump-the-queue starts immediately with force=true");
  } finally {
    await hostRig.close();
    await borrowerRig.close();
  }
});

test("cross-station TOCTOU fallback: when host rejects borrowed profile claim as capped, borrower falls back to another uncapped profile without queueing", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].id = "borrowed-full";
      raw.profiles[0].name = "满载共享号";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 2;
      raw.profiles[0].models = ["opus"];
      raw.profiles[0].share = { id: "sh-full", borrowed: true, host: "host-x" };
      raw.profiles.push({
        id: "local-free",
        name: "本地空闲号",
        runtime: "claude",
        access: { kind: "subscription" },
        home: "homes/local-free",
        models: ["opus"],
      });
    });

    // Simulate stale remoteActive=0 so synchronous runOn initially picks borrowed-full,
    // then host rejects claimBorrowedSlot with capped=true (2/2).
    let otherActive = 0;
    let claims = 0;
    r.hub.setSlotCoordinator({
      remoteActive: (id) => (id === "borrowed-full" ? otherActive : 0),
      needsRemoteSlot: (p) => p.id === "borrowed-full",
      claimBorrowedSlot: async () => {
        claims++;
        otherActive = 2;
        return { ok: false, capped: true, active: 2, cap: 2, protection: false };
      },
      adoptBorrowedSlot: () => {},
      hasBorrowedSlot: () => false,
      releaseBorrowedSlot: () => {},
      localActiveChanged: () => {},
    });

    // Pin initial session preference to borrowed-full (non-pinned) by starting with it in pool:
    // give borrowed-full higher urgency so pickProfile chooses it first.
    const now = time.clock.currentTimeMillisUnsafe();
    r.hub.accounts.setHealth((id) => ({
      check: { state: "ok" },
      quota: id === "borrowed-full" ? okQuota(now, 5, 5, 5 * DAY) : okQuota(now, 70, 70, 5 * DAY),
    }));

    await r.accept(message({ ts: "1.0", threadTs: "8000.1", text: "fallback test" }));
    await settle();
    assert.equal(claims, 1, "host was probed once for borrowed-full");
    assert.equal(r.claude.sessions.length, 1, "session started immediately on local-free after host rejected borrowed-full");
    const k = r.claude.sessions[0]!.options.route;
    assert.equal(r.session(k).profile, "local-free");
    const posts = r.chat.posts.filter(([t]) => t.threadTs === "8000.1");
    assert.equal(posts.some(([, text]) => text.includes("排队中")), false, "no cap pause notice posted when uncapped fallback succeeded");
    assert.equal(posts.some(([, text]) => text.includes("已切换账号")), false, "no account switch notice posted before first runtime process ever opened");
  } finally {
    await r.close();
  }
});

test("cross-station concurrency: the hub tells the coordinator only when what a session counts against changes, and counts without store reads", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[0].id = "sub-one";
      raw.profiles[0].access = { kind: "subscription" };
      raw.profiles[0].maxConcurrentSessions = 5;
      raw.profiles[0].models = ["opus"];
      raw.profiles.push({ id: "sub-two", name: "Two", runtime: "claude", access: { kind: "subscription" }, home: "homes/sub-two", models: ["opus"], maxConcurrentSessions: 5 });
    });
    const one = r.hub.accounts.accountKeyOf("sub-one");
    const two = r.hub.accounts.accountKeyOf("sub-two");
    const told: string[][] = [];
    r.hub.setSlotCoordinator({
      remoteActive: () => 0,
      needsRemoteSlot: () => false,
      claimBorrowedSlot: async () => ({ ok: true }),
      adoptBorrowedSlot: () => {},
      hasBorrowedSlot: () => false,
      releaseBorrowedSlot: () => {},
      localActiveChanged: (keys) => { told.push(keys === undefined ? ["*"] : [...keys].sort()); },
    });
    const store = r.hub.store as unknown as { getSession: (key: string) => unknown };
    const getSession = store.getSession.bind(store);
    let reads = 0;
    store.getSession = (key) => (reads++, getSession(key));

    // Two at work and one whose turn ended. Resolve each session by its thread rather than
    // r.claude.sessions insertion order, since each session's actor opens its runtime on its own, in any order.
    for (const n of [1, 2, 3]) await r.accept(message({ ts: `${n}.0`, threadTs: `${n}00.1`, text: `start ${n}` }));
    await settle();
    assert.equal(r.claude.sessions.length, 3);
    const sessionFor = (threadTs: string) => {
      const s = r.claude.sessions.find((x) => (x.options.route as string).endsWith(`:${threadTs}`));
      assert.ok(s, `expected session for thread ${threadTs}, got ${r.claude.sessions.map((x) => x.options.route).join(", ")}`);
      return s;
    };
    const a1 = sessionFor("100.1");
    const a2 = sessionFor("200.1");
    const a3 = sessionFor("300.1");
    const [s1, s2, s3] = [a1, a2, a3].map((s) => s.options.route as string);
    for (const k of [s1, s2, s3]) r.hub.store.setSessionProfile(k!, "sub-one", true);
    await settle();
    await r.call(s3!, "chat_post", { to: "C1/300.1", text: "done", kind: "all_done", done: "finished 3" });
    told.length = 0;
    a3.complete();
    await settle();
    assert.ok(told.some((k) => k.includes(one)), "the turn that ended told its account");
    const active = r.hub.localActiveForAccount(one);
    assert.equal(active, 2, `two at work counted, saw ${active}`);

    // Writes to idle sessions' rows (usage repriced, a title, a heartbeat) tell nothing and read nothing for slots.
    told.length = 0;
    for (let i = 0; i < 100; i++) r.hub.store.setSessionUsage(s3!, { costUsd: i });
    await settle();
    assert.deepEqual(told as string[][], [], "an idle session's writes move no count");

    // Counting reads no session row.
    reads = 0;
    for (let i = 0; i < 50; i++) assert.equal(r.hub.localActiveForAccount(one), active);
    assert.equal(reads, 0, "running sessions' profiles are kept, not read");

    // A running session moved to another account tells both.
    told.length = 0;
    r.hub.store.setSessionProfile(s2!, "sub-two", true);
    assert.deepEqual(told as string[][], [[one, two].sort()]);
    assert.equal(r.hub.localActiveForAccount(two), 1);
    assert.equal(r.hub.localActiveForAccount(one), active - 1);

    // Its turn ending tells its account.
    told.length = 0;
    await r.call(s1!, "chat_post", { to: "C1/100.1", text: "done", kind: "all_done", done: "finished 1" });
    a1.complete();
    await settle();
    assert.ok(told.length > 0 && told.every((k) => k.length === 1), `told per account: ${JSON.stringify(told)}`);
  } finally {
    await r.close();
  }
});

const subscription = (id: string, cap = 1) => ({
  id, name: id, runtime: "claude", models: ["opus"], home: `homes/${id}`,
  access: { kind: "subscription" }, maxConcurrentSessions: cap,
});

function capRig(link = false) {
  const time = testClock();
  const r = new Rig({ clock: time.clock, link });
  r.edit((raw) => { raw.profiles = [subscription("a")]; });
  const counts = new Map<string, number>();
  const slots = new Set<string>();
  const coord: SlotCoordinator = {
    remoteActive: (id) => counts.get(id) ?? 0,
    needsRemoteSlot: () => false,
    claimBorrowedSlot: async () => ({ ok: true }),
    adoptBorrowedSlot: (_, key) => { slots.add(key); },
    hasBorrowedSlot: (key) => slots.has(key),
    releaseBorrowedSlot: (key) => { slots.delete(key); },
    localActiveChanged: () => {},
  };
  r.hub.setSlotCoordinator(coord);
  const input = async (threadTs: string, text: string) => {
    await r.accept(message({ threadTs, text }));
    await settle();
  };
  const start = async (threadTs: string) => {
    await input(threadTs, "first turn");
    const agent = r.claude.last();
    const key = agent.options.route;
    await r.call(key, "chat_post", { to: `C1/${threadTs}`, text: "ok", kind: "all_done", done: "completed first turn" });
    agent.complete();
    await settle();
    return { agent, key };
  };
  const queue = async (threadTs: string, key: string, notice = "accountCapChoice") => {
    await input(threadTs, "pending input");
    const last = r.store.latestTurnWithProfile(key)!;
    assert.equal(last.summary.detail, "other: session_cap");
    const about = last.summary.about!;
    assert.ok(about);
    const entry = r.store.getEntry(about.thread, about.seq)!;
    assert.equal(entry.noticeCode?.key, `station.notice.${notice}`);
    assert.equal(entry.text, render(entry.noticeCode!));
    assert.equal(entry.ts, about.ts);
    assert.equal(last.profile, r.session(key).profile);
    assert.equal(r.store.hasPending(key), true);
    return about;
  };
  return { r, time, counts, slots, coord, input, start, queue };
}

test("new chats leave 7/8 for returning chats only for a healthy alternative, including after prewarm", async () => {
  const { r, time, counts } = capRig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "lin@example.com" });
    await r.hub.warm(key);
    await settle();
    assert.ok(r.session(key).runtimeSessionId);
    assert.equal(r.store.hasTurns(key), false);
    r.edit((raw) => { raw.profiles = [subscription("a", 8), subscription("b", 8)]; });
    counts.set("a", 7);
    const now = time.clock.currentTimeMillisUnsafe();
    const pick = (pct: number) => {
      r.hub.accounts.setHealth((id) => ({ quota: id === "a" ? okQuota(now, 0, 0) : okQuota(now, pct, 75, 7 * DAY) }));
      return r.hub.accounts.pick(r.config.profiles, "opus", true, { newChat: "claude" }).id;
    };
    assert.equal(pick(85), "a", "a crowded alternative cannot take priority");
    assert.equal(pick(97), "a");
    assert.equal(pick(65), "b", "the usual urgency winner a has only one slot left");
    assert.equal(r.hub.accounts.pick(r.config.profiles, "opus", true, key).id, "a", "other decisions keep their ranking");
    sayIn(r.hub, thread.id, "lin@example.com", "first real turn");
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(r.claude.last().options.resume, undefined);
    assert.match(r.claude.last().prompts[0]!, /first real turn/);
    assert.doesNotMatch(r.claude.last().prompts[0]!, /earlier one in this session/);
    counts.set("b", 8);
    assert.equal(pick(65), "a", "the last seat is not a reservation");
  } finally { await r.close(); }
});

test("a choice keeps replies and context on the original account, even across repeated wakes and stale presses", async () => {
  const { r, counts, start, input, queue } = capRig(true);
  try {
    const { agent, key } = await start("6400.1");
    const first = r.chat.statuses.length;
    const working = () => r.chat.statuses.slice(first).filter(([, , status]) => status !== "").length;
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6400.1", key);
    assert.equal(working(), 0, "a warm process meeting the cap says no status");
    const entry = r.store.getEntry(thread, seq)!;
    const label = tr(stationLang(), "station.slack.viewSession");
    assert.equal(r.chat.lastText(), `${entry.text}\n<${r.hub.link(key)}|${label}>`);
    assert.equal(r.chat.marked.at(-1), r.chat.posts.length - 1);
    r.hub.drainCapQueue();
    await settle();
    assert.equal(working(), 0, "the original input still waits");
    const before = r.store.latestTurn(key);
    await r.hub.reassign(key, thread, seq + 1);
    await r.hub.reassign(key, thread + 1, seq);
    await input("6400.1", "follow up");
    r.hub.drainCapQueue();
    await settle();
    assert.equal(working(), 0, "the reply and another wake still wait");
    assert.equal(r.store.capAdmitted(key), null);
    assert.deepEqual(r.store.latestTurn(key), before);
    assert.equal(agent.prompts.length, 1);
    assert.equal(r.session(key).profile, "a");
    counts.set("a", 0);
    r.hub.drainCapQueue();
    await settle();
    await r.hub.reassign(key, thread, seq);
    assert.equal(r.session(key).profile, "a");
    assert.equal(agent.prompts.length, 2);
    assert.equal(working(), 1, "the reused process announces the admitted turn once");
    assert.match(agent.prompts[1]!, /pending input[\s\S]*follow up/);
    assert.equal(r.store.hasPending(key), false);
  } finally { await r.close(); }
});

test("a cap choice claims the new account once, preserves pending input, and never spends or admits either account", async () => {
  const { r, counts, start, queue } = capRig(true);
  try {
    Object.assign(r.chat, { platform: () => "feishu", sessionLink: () => null });
    const { agent, key } = await start("6410.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles[0].newAccountProtection = true; raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6410.1", key, "accountCapProtectionChoice");
    const entry = r.store.getEntry(thread, seq)!;
    assert.equal(r.chat.lastText(), `${entry.text}\n${tr(stationLang(), "station.slack.viewSession")} ${r.hub.link(key)}`);
    await Promise.all([r.hub.reassign(key, thread, seq), r.hub.reassign(key, thread, seq)]);
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(agent.disposed, true);
    assert.equal(r.claude.sessions.length, 2);
    assert.equal(r.claude.last().options.resume, undefined);
    assert.equal(r.claude.last().prompts.length, 1);
    assert.match(r.claude.last().prompts[0]!, /earlier one in this session/);
    assert.match(r.claude.last().prompts[0]!, /pending input/);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.store.capAdmitted(key), null);
    assert.ok(!r.hub.accounts.healthOf("a").spent);
  } finally { await r.close(); }
});

test("only the external copy of a choice links the session, and only on its own thread", async () => {
  const r = new Rig({ link: true });
  try {
    const notice = code("station.notice.accountCapChoice", { profile: "a", active: 1, cap: 1 });
    const text = render(notice);
    const label = tr(stationLang(), "station.slack.viewSession");
    const post = (key: string) => postNotice(r.hub.deps, key, text, null, null, undefined, undefined, notice);
    await r.accept(message());
    await settle();
    const key = r.claude.last().options.route;
    const page = r.hub.link(key)!;
    Object.assign(r.chat, { platform: () => "weixin", sessionLink: (url: string, name: string) => `${name}: ${url}` });
    assert.ok(await post(key));
    assert.equal(r.chat.lastText(), `${text}\n${label}: ${page}`);
    Object.assign(r.chat, { platform: () => "group", sessionLink: () => null });
    assert.ok(await post(key));
    assert.equal(r.chat.lastText(), `${text}\n${label}`);
    await r.accept(message({ channel: "C2", text: "<@UTEAM> hello" }), "team");
    await settle();
    const bound = r.store.binding("team")!;
    assert.ok(r.hub.link(bound));
    assert.ok(await post(bound));
    assert.equal(r.teamChat.lastText(), `${text}\n${label}`);
    const [internal, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "lin@example.com" });
    assert.ok(await post(internal));
    const entry = r.store.entriesAfter(thread.id, 0).at(-1)!;
    assert.equal(entry.text, text);
    assert.deepEqual(entry.noticeCode, notice);
  } finally { await r.close(); }
});

test("choice is still bound after restart, a vanished target leaves it queued, and stop invalidates the button", async () => {
  const { r, coord, counts, start, queue } = capRig();
  try {
    const { key } = await start("6420.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6420.1", key);
    assert.equal(r.chat.lastText(), `${r.store.getEntry(thread, seq)!.text}\n${tr(stationLang(), "station.slack.viewSession")}`);
    const before = r.store.latestTurn(key);
    await r.hub.shutdown();
    r.hub = r.newHub({ chats: (id) => id === "cl" ? r.chat : undefined });
    r.hub.setSlotCoordinator(coord);
    counts.set("b", 1);
    r.hub.recover();
    await settle();
    assert.deepEqual(r.store.latestTurn(key), before);
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.equal(r.store.getEntry(thread, seq + 1)?.noticeCode?.key, "station.notice.accountCapChoiceUnavailable");
    assert.deepEqual(r.store.latestTurn(key), before);
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.store.hasPending(key), true);
    await r.hub.stop(key);
    await settle();
    counts.clear();
    const posts = r.chat.posts.length;
    await r.hub.reassign(key, thread, seq);
    r.hub.drainCapQueue();
    await settle();
    assert.equal(r.chat.posts.length, posts);
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.claude.count(), 1);
  } finally { await r.close(); }
});

test("one runtime drains account b while a stays full and keeps FIFO for a", async () => {
  const { r, counts, start, queue } = capRig();
  try {
    const a1 = await start("6430.1");
    const a2 = await start("6430.2");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const b = await start("6430.3");
    assert.equal(r.session(b.key).profile, "b");
    counts.set("b", 1);
    r.edit((raw) => { raw.profiles.push(subscription("c")); });
    await queue("6430.1", a1.key);
    await queue("6430.2", a2.key);
    await queue("6430.3", b.key);
    const status = r.chat.statuses.length;
    r.hub.drainCapQueue();
    await settle();
    assert.equal(r.chat.statuses.filter(([, , s], i) => i >= status && s !== "").length, 0);
    counts.set("b", 0);
    r.hub.drainCapQueue();
    await settle();
    assert.equal(b.agent.prompts.length, 2);
    assert.equal(a1.agent.prompts.length, 1);
    assert.equal(a2.agent.prompts.length, 1);
    counts.set("a", 0);
    r.hub.drainCapQueue();
    await settle();
    assert.equal(a1.agent.prompts.length, 2);
    assert.equal(a2.agent.prompts.length, 1);
  } finally { await r.close(); }
});

test("a remote refusal keeps the original queue, only an explicit retry forces the original owner", async () => {
  const { r, coord, slots, counts, start, queue } = capRig();
  try {
    const { key, agent } = await start("6440.1");
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const claims: string[] = [];
    coord.needsRemoteSlot = () => true;
    coord.claimBorrowedSlot = async (profile, session, force) => {
      claims.push(profile.id + (force ? "!" : ""));
      if (force) { slots.add(session); return { ok: true }; }
      counts.set(profile.id, 1);
      return { ok: false, capped: true, active: 1, cap: 1, protection: false };
    };
    const { thread, seq } = await queue("6440.1", key);
    const before = r.store.latestTurn(key);
    r.hub.drainCapQueue();
    await settle();
    assert.deepEqual(claims, ["a"], "a fresh refusal suppresses unrelated wakes");
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.deepEqual(claims, ["a", "b"]);
    assert.deepEqual(r.store.latestTurn(key), before);
    assert.equal(r.store.hasPending(key), true);
    assert.equal(slots.size, 0);
    assert.equal(r.store.capAdmitted(key), null);
    await r.hub.retryFailed(key, thread, seq);
    await settle();
    assert.deepEqual(claims, ["a", "b", "a!"]);
    assert.equal(r.store.capAdmitted(key), "a");
    assert.equal(agent.prompts.length, 2);
    assert.equal(r.store.hasPending(key), false);
  } finally { await r.close(); }
});

test("a full borrowed snapshot needs a real grant on the original owner, never a fallback", async () => {
  const { r, time, coord, slots, counts, start, queue } = capRig();
  try {
    const { key, agent } = await start("6450.1");
    counts.set("a", 1);
    const claims: string[] = [];
    coord.needsRemoteSlot = () => true;
    coord.claimBorrowedSlot = async (profile, session, force) => {
      claims.push(profile.id + (force ? "!" : ""));
      slots.add(session);
      return claims.length === 1 ? { ok: true, fallback: true } : { ok: true };
    };
    const { thread, seq } = await queue("6450.1", key, "accountCapPaused");
    assert.equal(r.chat.lastText(), r.store.getEntry(thread, seq)!.text);
    assert.deepEqual(claims, ["a"]);
    assert.equal(slots.size, 0);
    assert.equal(agent.prompts.length, 1);
    await time.adjust(6000);
    r.hub.drainCapQueue();
    await settle();
    assert.deepEqual(claims, ["a", "a"]);
    assert.equal(agent.prompts.length, 2);
    assert.equal(r.store.capAdmitted(key), null);
    assert.equal(slots.has(key), true);
  } finally { await r.close(); }
});

test("a remote switch gives back a fallback, then claims a real slot only once", async () => {
  const { r, coord, slots, counts, start, queue } = capRig();
  try {
    const { key } = await start("6460.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6460.1", key);
    const claims: string[] = [];
    coord.needsRemoteSlot = (p) => p.id === "b";
    coord.claimBorrowedSlot = async (profile, session, force) => {
      claims.push(profile.id + (force ? "!" : ""));
      slots.add(session);
      return claims.length === 1 ? { ok: true, fallback: true } : { ok: true };
    };
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.store.hasPending(key), true);
    assert.equal(slots.size, 0);
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.deepEqual(claims, ["b", "b"]);
    assert.equal(slots.has(key), true);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.store.capAdmitted(key), null);
    assert.equal(r.claude.last().prompts.length, 1);
  } finally { await r.close(); }
});

test("a fixed profile, a restricted pool and aliases never offer a switch", async () => {
  const { r, counts, start, queue } = capRig();
  try {
    const { key } = await start("6470.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    r.store.setSessionProfile(key, "a", true);
    assert.equal(r.hub.accounts.runOn(key).id, "a");
    assert.deepEqual(r.hub.accounts.capAlternatives(r.session(key)), []);
    r.store.setSessionProfile(key, "a", false, ["a"]);
    assert.deepEqual(r.hub.accounts.capAlternatives(r.session(key)), []);
    r.store.setSessionProfile(key, "a", false);
    r.hub.accounts.setHealth(() => ({ account: "shared" }));
    await queue("6470.1", key, "accountCapPaused");
    assert.equal(r.session(key).profile, "a");
  } finally { await r.close(); }
});

test("retrying a choice after the original login fails grants no admission to its replacement", async () => {
  const { r, counts, slots, coord, start, queue } = capRig();
  try {
    const { key } = await start("6480.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6480.1", key);
    r.hub.accounts.setHealth((id) => id === "a" ? { check: { state: "login" } } : {});
    const claims: string[] = [];
    coord.needsRemoteSlot = (p) => p.id === "b";
    coord.claimBorrowedSlot = async (profile, session, force) => {
      claims.push(profile.id + (force ? "!" : ""));
      slots.add(session);
      return { ok: true };
    };
    await r.hub.retryFailed(key, thread, seq);
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.deepEqual(claims, ["b"]);
    assert.equal(r.store.capAdmitted(key), null);
    assert.equal(r.store.hasPending(key), false);
  } finally { await r.close(); }
});

test("only the current transcript counts, including legacy turns and missing source profiles", async () => {
  const { r, time, start } = capRig();
  try {
    const { key } = await start("6490.1");
    const hasContext = () => r.store.hasRunInContext(r.session(key));
    assert.equal(hasContext(), true);
    await time.adjust(10);
    r.store.setRuntimeSessionId(key, "warm");
    r.store.ranIn(key, "warm", "a");
    assert.equal(hasContext(), false);
    r.store.startTurn("legacy", key, "input");
    r.store.endTurn("legacy", "completed", null, null, null);
    assert.equal(hasContext(), true);
    await time.adjust(10);
    r.store.setRuntimeSessionId(key, "unknown");
    r.store.ranIn(key, "unknown", null);
    r.store.startTurnFor("current", key, "input", { profile: "a", person: null, thread: null });
    assert.equal(hasContext(), false);
    r.store.endTurn("current", "completed", null, null, null);
    r.store.startTurn("synthetic", key, "input");
    r.store.endTurn("synthetic", "failed", "other: session_cap", null, null);
    assert.equal(hasContext(), true);
    r.store.ranIn(key, "unknown", "b");
    assert.equal(hasContext(), false);
  } finally { await r.close(); }
});

test("a real release bypasses a recent refusal of a borrowed slot", async () => {
  const { r, counts, slots, coord, start, queue } = capRig();
  try {
    const { key, agent } = await start("6491.1");
    counts.set("a", 1);
    coord.needsRemoteSlot = () => true;
    const claims: string[] = [];
    coord.claimBorrowedSlot = async (profile, session, force) => {
      claims.push(profile.id + (force ? "!" : ""));
      if (counts.get("a")) return { ok: false, capped: true, active: 1, cap: 1, protection: false };
      slots.add(session);
      return { ok: true };
    };
    await queue("6491.1", key, "accountCapPaused");
    counts.set("a", 0);
    r.hub.drainCapQueue();
    await settle();
    assert.deepEqual(claims, ["a", "a"]);
    assert.equal(agent.prompts.length, 2);
    assert.equal(r.store.hasPending(key), false);
  } finally { await r.close(); }
});

test("a stop while waiting for a remote switch returns the late grant and never moves the chat", async () => {
  const { r, coord, counts, slots, start, queue } = capRig();
  const granted = Promise.withResolvers<void>();
  try {
    const { key } = await start("6492.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6492.1", key);
    coord.needsRemoteSlot = (p) => p.id === "b";
    const asked = Promise.withResolvers<void>();
    coord.claimBorrowedSlot = async (_, session) => {
      asked.resolve();
      await granted.promise;
      slots.add(session);
      return { ok: true };
    };
    const move = r.hub.reassign(key, thread, seq);
    await given(asked.promise, "the switch requests a slot from the remote owner");
    const stop = r.hub.stop(key);
    granted.resolve();
    await Promise.all([stop, move]);
    await settle();
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.store.hasPending(key), false);
    assert.equal(slots.size, 0);
    assert.equal(r.claude.count(), 1);
  } finally { granted.resolve(); await r.close(); }
});

test("a legacy host resumes a queued chat under the local cap only after a release", async () => {
  const { r, counts, coord, start, queue } = capRig();
  try {
    const { key, agent } = await start("6493.1");
    counts.set("a", 1);
    let legacy = false;
    let claims = 0;
    coord.needsRemoteSlot = () => !legacy;
    coord.claimBorrowedSlot = async () => {
      claims++;
      legacy = true;
      return { ok: true, fallback: true };
    };
    await queue("6493.1", key, "accountCapPaused");
    assert.equal(claims, 1);
    assert.equal(agent.prompts.length, 1);
    counts.clear();
    r.hub.drainCapQueue();
    await settle();
    assert.equal(claims, 1);
    assert.equal(agent.prompts.length, 2);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.store.capAdmitted(key), null);
  } finally { await r.close(); }
});

for (const refilled of [false, true]) {
  test(`a timeout keeps the chat queued and a legacy reply rechecks the cap (refilled=${refilled})`, async () => {
    const { r, counts, coord, slots, start, queue } = capRig();
    try {
      const { key, agent } = await start("6494.1");
      counts.set("a", 1);
      await queue("6494.1", key, "accountCapPaused");
      counts.clear();
      let legacy = false;
      let claims = 0;
      coord.needsRemoteSlot = () => !legacy;
      coord.claimBorrowedSlot = async (_, session) => {
        if (++claims === 1) slots.add(session);
        else {
          legacy = true;
          if (refilled) counts.set("a", 1);
        }
        return { ok: true, fallback: true };
      };
      r.hub.drainCapQueue();
      await settle();
      assert.equal(claims, 1);
      assert.equal(slots.size, 0);
      assert.equal(r.store.hasPending(key), true);
      r.hub.drainCapQueue();
      await settle();
      assert.equal(claims, 2);
      assert.equal(r.store.hasPending(key), refilled);
      assert.equal(agent.prompts.length, refilled ? 1 : 2);
      assert.equal(r.store.capAdmitted(key), null);
    } finally { await r.close(); }
  });
}

test("a choice pressed before recovery validates the saved notice and delivers the original input once", async () => {
  const { r, coord, counts, start, queue } = capRig();
  try {
    const { key } = await start("6495.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6495.1", key);
    const before = r.store.latestTurn(key);
    await r.hub.shutdown();
    r.hub = r.newHub({ chats: (id) => id === "cl" ? r.chat : undefined });
    r.hub.setSlotCoordinator(coord);
    await r.hub.reassign(key, thread, seq - 1);
    assert.equal(r.session(key).profile, "a");
    assert.deepEqual(r.store.latestTurn(key), before);
    assert.equal(r.store.hasPending(key), true);
    await r.hub.reassign(key, thread, seq);
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.claude.count(), 2);
    assert.equal(r.claude.last().prompts.length, 1);
    assert.match(r.claude.last().prompts[0]!, /pending input/);
    assert.equal(r.store.capAdmitted(key), null);
  } finally { await r.close(); }
});

test("a stop during disposal after a switch releases the new slot without delivering", async () => {
  const { r, coord, counts, slots, start, queue } = capRig();
  const disposing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    const { key, agent } = await start("6496.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6496.1", key);
    coord.needsRemoteSlot = (p) => p.id === "b";
    coord.claimBorrowedSlot = async (_, session) => {
      slots.add(session);
      return { ok: true };
    };
    const dispose = agent.dispose.bind(agent);
    agent.dispose = async () => {
      disposing.resolve();
      await finish.promise;
      await dispose();
    };
    const move = r.hub.reassign(key, thread, seq);
    await given(disposing.promise, "the old agent retires after the switch");
    assert.equal(r.session(key).profile, "b");
    assert.equal(slots.has(key), true);
    const stop = r.hub.stop(key);
    finish.resolve();
    await Promise.all([move, stop]);
    await settle();
    assert.equal(slots.size, 0);
    assert.equal(r.hub.localActiveForAccount(r.hub.accounts.accountKeyOf("b")), 0);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.claude.count(), 1);
  } finally { finish.resolve(); await r.close(); }
});

test("a spare account must preserve the default model for both selection and a cap choice", async () => {
  const { r, counts, time } = capRig();
  try {
    const now = time.clock.currentTimeMillisUnsafe();
    const key = "cl:C1:6497.1";
    r.store.insertSession({ key, connect: "chat", runtime: "claude", profile: "a", workspace: "workspace", token: "test", createdAt: now, lastActiveAt: now });
    counts.set("a", 7);
    r.hub.accounts.setHealth((id) => ({ quota: id === "a" ? okQuota(now, 0, 0) : okQuota(now, 65, 75, 7 * DAY) }));
    const check = (a: string | undefined, b: string | undefined, eligible: boolean) => {
      r.edit((raw) => {
        raw.profiles = [
          { ...subscription("a", 8), model: a },
          { ...subscription("b", 8), model: b, models: ["anthropic/opus", "sonnet"] },
        ];
      });
      const pick = r.hub.accounts.pick(r.config.profiles, null, true, { newChat: "claude" });
      assert.equal(pick.id, eligible ? "b" : "a");
      assert.deepEqual(r.hub.accounts.capAlternatives(r.session(key)).map((p) => p.id), eligible ? ["b"] : []);
    };
    check("opus", "anthropic/opus", true);
    check("opus", "sonnet", false);
    check(undefined, "anthropic/opus", false);
    check("opus", undefined, false);
    check(undefined, undefined, true);
    r.store.insertSession({ key: "continued", connect: "chat", runtime: "claude", profile: "a", workspace: "workspace",
      cwd: "project", runtimeSessionId: "existing", token: "continued", createdAt: now, lastActiveAt: now });
    assert.equal(r.hub.accounts.runOn("continued").id, "a", "an imported terminal session is not a new chat");
  } finally { await r.close(); }
});

async function importedChat(r: Rig, cwd: boolean) {
  const id = "11111111-aaaa-bbbb-cccc-000000000001";
  const person = "lin@example.com";
  if (!cwd) {
    // An AGY import keeps an existing id but has no external cwd or local open record.
    const [key, thread] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: person });
    r.store.setRuntimeSessionId(key, id);
    return { key, thread, id, person };
  }
  const project = join(r.dir, "project");
  const roots = { claude: join(r.dir, "machine", "projects"), codex: join(r.dir, "machine", "sessions") };
  const folder = join(roots.claude, project.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(project);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, id + ".jsonl");
  const text = JSON.stringify({ type: "user", cwd: project, message: { content: "existing conversation" } }) + "\n";
  writeFileSync(path, text);
  const [key, thread] = await continueMachineSession(r.hub, roots, {
    runtime: "claude", id, cwd: project, path, first: "existing conversation", title: null, model: "opus",
    updatedAt: r.store.now(), size: Buffer.byteLength(text), session: null,
  }, person);
  return { key, thread, id, person };
}

for (const cwd of [true, false]) {
  for (const move of [false, true]) {
    test(`an import waits for its first station turn (cwd=${cwd}, switch=${move})`, async () => {
      const { r, counts } = capRig();
      try {
        const { key, thread, id, person } = await importedChat(r, cwd);
        assert.equal(r.store.hasTurns(key), false);
        assert.equal(r.store.db.prepare("SELECT 1 FROM runtime_sessions WHERE session_key = ? AND id = ?").get(key, id), undefined);
        assert.equal(r.store.hasRunInContext(r.session(key)), true);
        r.edit((raw) => { raw.profiles = [subscription("a", 8), subscription("b", 8)]; });
        counts.set("a", 7);
        assert.equal(r.hub.accounts.runOn(key).id, "a");
        counts.set("a", 8);
        sayIn(r.hub, thread.id, person, "first station message");
        await settle();
        const turn = r.store.latestTurnWithProfile(key)!;
        assert.equal(turn.summary.detail, "other: session_cap");
        const about = turn.summary.about!;
        const entries = () => r.store.entriesAfter(thread.id, 0);
        assert.equal(r.store.getEntry(thread.id, about.seq)?.noticeCode?.key, "station.notice.accountCapChoice");
        sayIn(r.hub, thread.id, person, "keep this reply too");
        await settle();
        assert.equal(r.session(key).profile, "a");
        assert.equal(r.session(key).runtimeSessionId, id);
        assert.equal(r.claude.count(), 0);
        assert.equal(r.store.hasPending(key), true);
        assert.equal(r.store.capAdmitted(key), null);
        if (move) await r.hub.reassign(key, thread.id, about.seq);
        else {
          counts.set("a", 7);
          r.hub.drainCapQueue();
        }
        await settle();
        assert.equal(r.session(key).profile, move ? "b" : "a");
        assert.equal(r.store.ranOn(key, id), "a");
        assert.equal(r.claude.count(), 1);
        assert.equal(r.claude.last().options.resume, move ? undefined : id);
        if (move) assert.match(r.claude.last().prompts[0]!, /earlier one in this session/);
        assert.equal(r.session(key).runtimeSessionId === id, !move);
        assert.equal(r.claude.last().prompts.length, 1);
        assert.match(r.claude.last().prompts[0]!, /first station message[\s\S]*keep this reply too/);
        assert.equal(r.store.hasPending(key), false);
        assert.deepEqual(entries().filter((e) => e.change).map((e) => [e.change!.was.profile, e.change!.now.profile]), move ? [["a", "b"]] : []);
      } finally { await r.close(); }
    });
  }
}

test("a local prewarm with no turn still reroutes silently when the account fills", async () => {
  const { r, counts } = capRig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "lin@example.com" });
    await r.hub.warm(key);
    await settle();
    assert.equal(r.store.ranOn(key, r.session(key).runtimeSessionId!), "a");
    assert.equal(r.store.hasRunInContext(r.session(key)), false);
    r.edit((raw) => { raw.profiles = [subscription("a", 8), subscription("b", 8)]; });
    counts.set("a", 8);
    sayIn(r.hub, thread.id, "lin@example.com", "first input");
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(r.claude.last().options.resume, undefined);
    assert.match(r.claude.last().prompts[0]!, /first input/);
    assert.doesNotMatch(r.claude.last().prompts[0]!, /earlier one in this session/);
    assert.equal(r.store.entriesAfter(thread.id, 0).some((e) => e.change), false);
  } finally { await r.close(); }
});

test("only consecutive unavailable notices collapse and a later switch can still succeed", async () => {
  const { r, counts, start, queue, input } = capRig();
  try {
    const { key } = await start("6500.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6500.1", key);
    const press = () => r.hub.reassign(key, thread, seq);
    const failures = () => r.store.entriesAfter(thread, 0).filter((e) => e.noticeCode?.key === "station.notice.accountCapChoiceUnavailable");
    counts.set("b", 1);
    await Promise.all([press(), press()]);
    await settle();
    assert.equal(failures().length, 1);
    assert.equal(r.session(key).profile, "a");
    await input("6500.1", "another reply");
    await press();
    await settle();
    assert.equal(failures().length, 2);
    assert.equal(r.store.hasPending(key), true);
    counts.delete("b");
    await press();
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.claude.last().prompts.length, 1);
    assert.match(r.claude.last().prompts[0]!, /pending input[\s\S]*another reply/);
  } finally { await r.close(); }
});

test("a local slot freed just before the switch click resumes the original account in order", async () => {
  const { r, coord, counts, start, queue } = capRig();
  try {
    const { key, agent } = await start("6501.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6501.1", key);
    const claims: string[] = [];
    coord.needsRemoteSlot = (p) => p.id === "b";
    coord.claimBorrowedSlot = async (p) => { claims.push(p.id); return { ok: true }; };
    counts.clear();
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.deepEqual(claims, []);
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.session(key).runtimeSessionId, agent.id());
    assert.equal(r.claude.count(), 1);
    assert.equal(agent.prompts.length, 2);
    assert.match(agent.prompts[1]!, /pending input/);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.store.capAdmitted(key), null);
  } finally { await r.close(); }
});

test("an interrupted first open still protects the sole imported id with no cwd or recorded profile", async () => {
  const { r, counts } = capRig();
  try {
    const { key, thread, id, person } = await importedChat(r, false);
    // openSession recorded the existing id, then aborted before the driver returned its profile.
    r.store.ranIn(key, id, null);
    assert.equal(r.store.hasTurns(key), false);
    assert.equal(r.store.hasRunInContext(r.session(key)), true);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    counts.set("a", 1);
    sayIn(r.hub, thread.id, person, "continue the import");
    await settle();
    const turn = r.store.latestTurnWithProfile(key)!;
    assert.equal(turn.summary.detail, "other: session_cap");
    assert.equal(r.store.getEntry(thread.id, turn.summary.about!.seq)?.noticeCode?.key, "station.notice.accountCapChoice");
    assert.equal(r.session(key).profile, "a");
    assert.equal(r.claude.count(), 0);
    assert.equal(r.store.hasPending(key), true);
    counts.clear();
    r.hub.drainCapQueue();
    await settle();
    assert.equal(r.claude.last().options.resume, id);
    assert.equal(r.claude.last().prompts.length, 1);
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.store.ranOn(key, id), "a");
  } finally { await r.close(); }
});

async function switchBehindWaiter(fresh: boolean) {
  const { r, counts, slots, coord, input, start, queue } = capRig();
  try {
    const c2 = fresh ? null : await start("6502.1");
    const firstKey = c2?.key ?? "cl:C1:6502.1";
    const c3 = await start("6503.1");
    counts.set("a", 1);
    // A new chat waits for the whole pool before B becomes available.
    if (!c2) {
      await input("6502.1", "pending input");
      assert.equal(r.session(firstKey).profile, "a");
      assert.ok(!r.session(firstKey).runtimeSessionId);
      assert.equal(r.claude.sessions.some((s) => s.options.route === firstKey), false);
      assert.equal(r.store.hasPending(firstKey), true);
      const last = r.store.latestTurnWithProfile(firstKey);
      assert.ok(last);
      assert.equal(last.profile, null);
      assert.equal(last.summary.detail, "other: session_cap");
      const about = last.summary.about;
      assert.ok(about);
      assert.equal(r.store.getEntry(about.thread, about.seq)?.noticeCode?.key, "station.notice.accountCapPaused");
    }
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    if (c2) await queue("6502.1", firstKey);
    const { thread, seq } = await queue("6503.1", c3.key);
    const claims: string[] = [];
    coord.needsRemoteSlot = (p) => p.id === "b";
    coord.claimBorrowedSlot = async (p, session, force) => {
      claims.push(p.id + (force ? "!" : ""));
      slots.add(session);
      return { ok: true };
    };
    counts.clear();
    await r.hub.reassign(c3.key, thread, seq);
    await settle();
    const first = c2?.agent ?? r.claude.sessions.find((s) => s.options.route === firstKey);
    assert.ok(first);
    assert.equal(r.session(firstKey).profile, "a");
    assert.equal(r.session(firstKey).runtimeSessionId, first.id());
    assert.equal(first.prompts.length, fresh ? 1 : 2);
    assert.match(first.prompts.at(-1)!, /pending input/);
    assert.equal(r.session(c3.key).profile, "b");
    assert.deepEqual(claims, ["b"]);
    assert.equal(slots.has(c3.key), true);
    assert.equal(c3.agent.prompts.length, 1);
    assert.equal(r.claude.count(), 3);
    const switched = r.claude.sessions.find((s) => s.options.route === c3.key && s !== c3.agent);
    assert.ok(switched);
    assert.equal(switched.prompts.length, 1);
    assert.match(switched.prompts[0]!, /pending input/);
    for (const key of [firstKey, c3.key]) {
      assert.equal(r.store.hasPending(key), false);
      assert.equal(r.store.capAdmitted(key), null);
    }
  } finally { await r.close(); }
}

test("the first waiter gets the one free slot and the next can still choose another account", () => switchBehindWaiter(false));
test("a new chat waiting for the whole pool can take the free slot while the next switches", () => switchBehindWaiter(true));

test("a saved switch click before recovery cannot rely on a drain with no queue position", async () => {
  const { r, coord, counts, start, queue } = capRig();
  try {
    const { key } = await start("6504.1");
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b")); });
    const { thread, seq } = await queue("6504.1", key);
    await r.hub.shutdown();
    counts.clear();
    r.hub = r.newHub({ chats: (id) => id === "cl" ? r.chat : undefined });
    r.hub.setSlotCoordinator(coord);
    await r.hub.reassign(key, thread, seq);
    await settle();
    assert.equal(r.session(key).profile, "b");
    assert.equal(r.store.hasPending(key), false);
    assert.equal(r.claude.last().prompts.length, 1);
    assert.equal(r.store.capAdmitted(key), null);
  } finally { await r.close(); }
});
