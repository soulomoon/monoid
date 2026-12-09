// Regression tests for P0 0-ms refill spin loop:
// 1. Accounts.refillsAt / takeAcross eligibility parity (cross-runtime session cap, disabled runtimes, toolsOut, stale timestamps).
// 2. End-to-end Hub + Pion sessions_actors anti-spin backoff floor when refillsAt returns <= now after a failure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GO_ON_AFTER_REFILL } from "../src/agents/instructions.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

const HOUR = 60 * 60 * 1000;
const chat = (runtime: "claude" | "codex" = "claude") => ({ runtime, createdBy: "local" });

test("refillsAt does not return now when the only other candidate is session-capped, disabled, or tools-out", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    const now = time.clock.currentTimeMillisUnsafe();
    r.edit((raw) => {
      const cc = raw.profiles.find((p: any) => p.id === "cc");
      const cx = raw.profiles.find((p: any) => p.id === "cx");
      cc.models = ["gemini-4-argon"];
      cc.model = "gemini-4-argon";
      cc.access = { kind: "subscription" };
      cx.models = ["gemini-4-argon"];
      cx.model = "gemini-4-argon";
      cx.access = { kind: "subscription" };
      cx.maxConcurrentSessions = 1;
      raw.profiles.push({ ...cc, id: "cc2", name: "cc2", home: "homes/cc2" });
      raw.connects[0].bind = { runtime: "claude", model: "gemini-4-argon" };
      const gpt = raw.connects.find((c: any) => c.id === "gpt");
      if (gpt) gpt.bind = { runtime: "codex", model: "gemini-4-argon", profile: "cx" };
    });

    const full = { quota: { state: "ok", checkedAt: now, windows: [{ label: "5 小时", minutes: 300, usedPercent: 100, resetsAt: now + 2 * HOUR }] } };
    const healthy = { quota: { state: "ok", checkedAt: now, windows: [{ label: "5 小时", minutes: 300, usedPercent: 10, resetsAt: now + 2 * HOUR }] } };

    // Case 1: Both Claude profiles spent; cross-runtime Codex profile is healthy but at maxConcurrentSessions=1.
    r.hub.accounts.setHealth((id) => (id === "cx" ? healthy : full));
    await r.accept(message(), "gpt");
    await settle();
    assert.equal(r.codex.count(), 1);
    const holder = r.codex.last().options.route;

    const [s1] = await newSession(r.hub, { ...chat("claude"), model: "gemini-4-argon" });
    assert.equal(r.hub.accounts.spend(s1, "cc"), null, "spend must return null when cross-runtime candidate is session-capped");
    assert.ok(r.hub.accounts.refillsAt(s1) > now, "refillsAt must not return now when only cross-runtime candidate is session-capped");

    // End the holder turn so cx is uncapped, then disable codex runtime: both spend and refillsAt must skip disabled runtime.
    r.codex.last().end({ kind: "completed" });
    await settle();
    await r.hub.evict(holder);
    await settle();

    r.edit((raw) => {
      raw.disabledRuntimes = ["codex"];
    });
    assert.equal(r.hub.accounts.spend(s1, "cc"), null, "takeAcross must skip disabledRuntimes");
    assert.ok(r.hub.accounts.refillsAt(s1) > now, "refillsAt must not return now when only cross-runtime candidate is on a disabled runtime");

    // Case 2: Same-runtime cc2 is healthy in quota, but marked toolsUnreachable (toolsOutOf).
    r.hub.accounts.setHealth((id) => (id === "cc2" ? healthy : full));
    r.hub.accounts.toolsUnreachable(s1, "cc2", "claude");
    assert.equal(r.hub.accounts.spend(s1, "cc"), null, "spend skips toolsOutOf profile");
    assert.ok(r.hub.accounts.refillsAt(s1) > now, "refillsAt must not return now when only same-runtime candidate is toolsOutOf");
  } finally {
    await r.close();
  }
});

test("hub does not spin at 0ms when cross-runtime candidate is session-capped or refillsAt returns <= now", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    const now = time.clock.currentTimeMillisUnsafe();
    r.edit((raw) => {
      const cc = raw.profiles.find((p: any) => p.id === "cc");
      const cx = raw.profiles.find((p: any) => p.id === "cx");
      cc.models = ["gemini-4-argon"];
      cc.model = "gemini-4-argon";
      cc.access = { kind: "subscription" };
      cx.models = ["gemini-4-argon"];
      cx.model = "gemini-4-argon";
      cx.access = { kind: "subscription" };
      cx.maxConcurrentSessions = 1;
      raw.connects[0].bind = { runtime: "claude", model: "gemini-4-argon" };
      const gpt = raw.connects.find((c: any) => c.id === "gpt");
      if (gpt) gpt.bind = { runtime: "codex", model: "gemini-4-argon", profile: "cx" };
    });

    const full = { quota: { state: "ok", checkedAt: now, windows: [{ label: "5 小时", minutes: 300, usedPercent: 100, resetsAt: now + 2 * HOUR }] } };
    const healthy = { quota: { state: "ok", checkedAt: now, windows: [{ label: "5 小时", minutes: 300, usedPercent: 10, resetsAt: now + 2 * HOUR }] } };
    r.hub.accounts.setHealth((id) => (id === "cx" ? healthy : full));

    // Occupy the single Codex slot so cross-runtime failover is blocked by session cap.
    await r.accept(message(), "gpt");
    await settle();
    assert.equal(r.codex.count(), 1);

    // Start a Claude turn and fail it with rate_limit.
    await r.accept(message());
    await settle();
    const agent = r.claude.last();
    const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "usage limit reached" };
    agent.end(spent);
    await settle();

    // Advancing 5 seconds must NOT spin or start any retry turn.
    await time.adjust(5_000);
    await settle();
    assert.equal(agent.prompts.length, 1, "capped cross-runtime candidate must not trigger 0ms refill spin");

    // Defense-in-depth: even if refillsAt is forced to return now (0ms), actor enforces 60s -> 120s backoff floor.
    const origRefillsAt = r.hub.accounts.refillsAt.bind(r.hub.accounts);
    (r.hub.accounts as any).refillsAt = () => time.clock.currentTimeMillisUnsafe();
    try {
      await r.accept(message());
      await settle();
      const agent2 = r.claude.last();
      agent2.end(spent);
      await settle();

      // 5s later: still 0 retries (no 0ms spin).
      await time.adjust(5_000);
      await settle();
      assert.equal(agent2.prompts.length, 1, "must not retry within 60s floor even if refillsAt returns now");

      // At 60s: 1st refill retry fires.
      await time.adjust(55_000);
      await settle();
      assert.equal(agent2.prompts.length, 2, "1st retry fires at 60s floor");
      assert.ok(agent2.prompts[1]!.includes(GO_ON_AFTER_REFILL));

      // Fail again: must back off to 120s (still 2 prompts after 60s, 3rd prompt after 120s).
      agent2.end(spent);
      await settle();
      await time.adjust(60_000);
      await settle();
      assert.equal(agent2.prompts.length, 2, "2nd failure backs off past 60s to 120s");

      await time.adjust(60_000);
      await settle();
      assert.equal(agent2.prompts.length, 3, "2nd retry fires at 120s backoff");
      assert.ok(agent2.prompts[2]!.includes(GO_ON_AFTER_REFILL));
    } finally {
      (r.hub.accounts as any).refillsAt = origRefillsAt;
    }
  } finally {
    await r.close();
  }
});
