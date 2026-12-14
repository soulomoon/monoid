import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  Accounts,
  MONTHLY_LIMIT_SPENT_BASE_MS,
  SPENT_BACKOFF_MAX_MS,
  SPENT_FOR_MS,
  SPENT_STRIKE_DECAY_MS,
  isMonthlyLimitMessage,
  spentCooldownMs,
} from "../src/sessions/accounts.ts";
import type { Profile } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { testClock } from "./hub-fakes.ts";

const ultraProfile = (id: string, name: string): Profile => ({
  id,
  name,
  runtime: "pi",
  runtimes: ["pi"],
  home: `homes/${id}`,
  access: { kind: "subscription", plan: "google-ai-ultra" },
  models: ["gemini-4-hydrogen"],
  named: ["gemini-4-hydrogen"],
  model: "gemini-4-hydrogen",
  disabledModels: [],
  backgroundOnMessage: true,
});

const MONTHLY_429 =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key or wait for it to reset.";

test("isMonthlyLimitMessage and spentCooldownMs back off unsupported-quota limits while keeping ok-quota cooldown fixed", () => {
  assert.equal(isMonthlyLimitMessage(MONTHLY_429), true);
  assert.equal(isMonthlyLimitMessage("Monthly quota exceeded"), true);
  assert.equal(isMonthlyLimitMessage("Rate limit reached, try again later"), false);
  assert.equal(isMonthlyLimitMessage("You have hit your monthly usage limit."), true);
  assert.equal(isMonthlyLimitMessage("Your monthly budget is used up"), true);
  assert.equal(isMonthlyLimitMessage("429 Rate limit per minute exceeded. Monthly quota remaining: 90%"), false, "what is left of a monthly quota is no monthly limit");
  assert.equal(isMonthlyLimitMessage("Rate limit exceeded; monthly quota left: 12 requests"), false);
  assert.equal(isMonthlyLimitMessage("Your monthly limit resets on the 1st"), false, "a monthly limit named, none said used up");

  // Accounts with a working quota API keep the fixed SPENT_FOR_MS (cleared early by quota polls).
  assert.equal(spentCooldownMs(true, MONTHLY_429, 1), SPENT_FOR_MS);
  assert.equal(spentCooldownMs(true, MONTHLY_429, 4), SPENT_FOR_MS);

  // Unsupported-quota accounts back off exponentially from 1h (generic) or 6h (monthly), capped at 24h.
  assert.equal(spentCooldownMs(false, "rate limit reached", 1), SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 2), 2 * SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 3), 4 * SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 6), SPENT_BACKOFF_MAX_MS);

  assert.equal(spentCooldownMs(false, MONTHLY_429, 1), MONTHLY_LIMIT_SPENT_BASE_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 2), 2 * MONTHLY_LIMIT_SPENT_BASE_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 3), SPENT_BACKOFF_MAX_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 5), SPENT_BACKOFF_MAX_MS);
});

test("profile_spent persists across station restarts and backs off monthly unsupported-quota limits until cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-profile-spent-"));
  const dbPath = join(dir, "stillfail.db");
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const profiles: Profile[] = [
    ultraProfile("pi-1", "acct-1"),
    ultraProfile("pi-2", "acct-2"),
    ultraProfile("pi-3", "acct-3"),
  ];
  const config = () => ({ dataDir: dir, profiles, disabledRuntimes: [] as string[] } as any);
  const makePool = (store: Store, quotaFor?: (id: string) => any) => {
    const pool = new Accounts({ config, store, running: () => [], clock: time.clock });
    pool.setHealth((id) => ({
      check: { state: "ok", detail: "ok", models: ["gemini-4-hydrogen"], checkedAt: now() },
      quota: quotaFor ? quotaFor(id) : { state: "unsupported", windows: [], checkedAt: now() },
    }));
    return pool;
  };
  try {
    const store1 = Store.open(dbPath, null, time.clock);
    try {
      const pool1 = makePool(store1);
      store1.insertSession({
        key: "chat:s1",
        connect: "chat",
        scope: "thread",
        title: null,
        createdBy: "local",
        runtime: "pi",
        profile: "pi-1",
        profilePinned: false,
        profiles: null,
        model: "gemini-4-hydrogen",
        effort: null,
        fast: null,
        speed: null,
        tui: false,
        context: null,
        runtimeSessionId: null,
        workspace: dir,
        token: "tok-s1",
        createdAt: now(),
        lastActiveAt: now(),
        ws: null,
      });

      // pi-1 hits monthly allowance limit; session moves pi-1 -> pi-2.
      assert.deepEqual(pool1.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-2"]);

      // Concurrent hit on pi-1 during its active cooldown does not inflate strikes.
      await time.adjust(2_000);
      pool1.spend("chat:s1", "pi-1", null, MONTHLY_429);
      const rows = store1.listProfileSpent(0);
      const row1 = rows.find((r) => r.account === "pi-1" && r.scope === "");
      assert.ok(row1, "pi-1 persisted in profile_spent");
      assert.equal(row1.strikes, 1, "concurrent hit during active cooldown stays at 1 strike");
      assert.equal(row1.untilAt - row1.spentAt, MONTHLY_LIMIT_SPENT_BASE_MS);

      // 1 hour later, pi-2 also hits its monthly limit -> moves to pi-3.
      await time.adjust(60 * 60_000);
      assert.deepEqual(pool1.spend("chat:s1", "pi-2", null, MONTHLY_429), ["acct-2", "acct-3"]);
    } finally {
      store1.close();
    }

    // Simulate station auto-update restart 30 minutes later: fresh Store + fresh Accounts must skip pi-1 and pi-2.
    await time.adjust(30 * 60_000);
    const store2 = Store.open(dbPath, null, time.clock);
    try {
      const pool2 = makePool(store2);
      assert.equal(pool2.pick(profiles, "gemini-4-hydrogen", true).id, "pi-3", "restarted station picks pi-3 directly");

      // Still skipped 5.5 hours after pi-1's hit (inside the 6h monthly cooldown).
      await time.adjust(4 * 60 * 60_000);
      assert.equal(pool2.pick(profiles, "gemini-4-hydrogen", true).id, "pi-3", "still skipped inside 6h monthly window");

      // After pi-1's 6h cooldown expires (while pi-2 is still within its 6h window), pi-1 is probeable;
      // hitting monthly 429 again backs off to 12h (strike 2) and switches directly to pi-3.
      await time.adjust(35 * 60_000);
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true, "pi-1 eligible to probe after 6h");
      assert.equal(pool2.canRun("pi-2", "gemini-4-hydrogen"), false, "pi-2 still cooling down");
      store2.setSessionProfile("chat:s1", "pi-1", false, null);
      assert.deepEqual(pool2.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-3"]);
      const after2 = store2.listProfileSpent(0).find((r) => r.account === "pi-1" && r.scope === "");
      assert.ok(after2);
      assert.equal(after2.strikes, 2, "second hit after cooldown bumps strikes to 2");
      assert.equal(after2.untilAt - after2.spentAt, 2 * MONTHLY_LIMIT_SPENT_BASE_MS, "strike 2 cools down for 12h");

      // Turn started before spentAt finishing during active cooldown must NOT clear pi-1's spent mark.
      store2.setSessionProfile("chat:s1", "pi-1", false, null);
      store2.startTurn("t-old", "chat:s1", "input");
      store2.db.prepare("UPDATE turns SET started_at = ? WHERE id = ?").run(after2.spentAt - 5_000, "t-old");
      store2.endTurn("t-old", "completed", null, "all_done", null);
      pool2.noteTurnSucceeded("chat:s1");
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), false, "in-flight pre-limit turn does not clear active cooldown");

      // After 12h + 1ms, a probe that succeeds clears persisted strikes so a later hit starts back at 6h.
      await time.adjust(after2.untilAt - now() + 1_000);
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true);
      store2.startTurn("t-probe", "chat:s1", "input");
      store2.endTurn("t-probe", "completed", null, "all_done", null);
      pool2.noteTurnSucceeded("chat:s1");
      assert.equal(store2.listProfileSpent(0).find((r) => r.account === "pi-1"), undefined, "succeeding probe clears profile_spent row");

      // Re-hitting after reset starts back at strike 1 (6h).
      assert.deepEqual(pool2.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-2"]);
      assert.equal(store2.listProfileSpent(0).find((r) => r.account === "pi-1")?.strikes, 1);

      // resetAllowance clears both memory and SQLite.
      pool2.resetAllowance("pi-1");
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true);
      assert.equal(store2.listProfileSpent(0).find((r) => r.account === "pi-1"), undefined);

      // Past strike decay window, stale expired strikes reset cleanly to 1.
      pool2.spend("chat:s1", "pi-2", null, MONTHLY_429);
      const row2 = store2.listProfileSpent(0).find((r) => r.account === "pi-2")!;
      await time.adjust(row2.untilAt - now() + SPENT_STRIKE_DECAY_MS + 1_000);
      assert.equal(pool2.canRun("pi-2", "gemini-4-hydrogen"), true);
      assert.equal(store2.listProfileSpent(0).find((r) => r.account === "pi-2"), undefined, "expired row past decay is pruned");
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const session = (key: string, profile: string, dir: string, at: number, model = "gemini-4-hydrogen") => ({
  key,
  connect: "chat",
  scope: "thread" as const,
  title: null,
  createdBy: "local",
  runtime: "pi",
  profile,
  profilePinned: false,
  profiles: null,
  model,
  effort: null,
  fast: null,
  speed: null,
  tui: false,
  context: null,
  runtimeSessionId: null,
  workspace: dir,
  token: `tok-${key}`,
  createdAt: at,
  lastActiveAt: at,
  ws: null,
});

test("a turn completed on the profile it ran on clears only that account's cooldown, never one a switch moved the session to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-profile-spent-switch-"));
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const profiles: Profile[] = [ultraProfile("pi-1", "acct-1"), ultraProfile("pi-2", "acct-2"), ultraProfile("pi-3", "acct-3")];
  const store = Store.open(join(dir, "stillfail.db"), null, time.clock);
  try {
    const pool = new Accounts({ config: () => ({ dataDir: dir, profiles, disabledRuntimes: [] }) as any, store, running: () => [], clock: time.clock });
    pool.setHealth(() => ({ check: { state: "ok", detail: "ok", models: ["gemini-4-hydrogen"], checkedAt: now() }, quota: { state: "unsupported", windows: [], checkedAt: now() } }));
    store.insertSession(session("chat:b", "pi-2", dir, now()));
    store.insertSession(session("chat:a", "pi-1", dir, now()));
    // pi-2 (B) runs into its allowance.
    pool.spend("chat:b", "pi-2", null, "rate limit reached");
    assert.equal(pool.canRun("pi-2", "gemini-4-hydrogen"), false);
    // A turn begins on pi-1 (A) after that; the person moves its session to pi-2 while it runs; it completes on pi-1.
    await time.adjust(1_000);
    store.startTurn("t-a", "chat:a", "input");
    store.setSessionProfile("chat:a", "pi-2", false, null);
    store.endTurn("t-a", "completed", null, "all_done", null);
    pool.noteTurnSucceeded("chat:a", { profile: "pi-1", model: "gemini-4-hydrogen" });
    assert.equal(pool.canRun("pi-2", "gemini-4-hydrogen"), false, "pi-1's turn clears nothing of pi-2");
    assert.ok(store.listProfileSpent(0).some((r) => r.account === "pi-2"), "pi-2's row is kept");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an API key's credit cooldown is not cleared by a turn begun before it, and is by one begun after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-profile-spent-credit-"));
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const key = (id: string, priority: number): Profile =>
    ({ id, name: id, runtime: "claude", runtimes: ["claude"], home: `homes/${id}`, access: { kind: "anthropic-api", key: `sk-${id}` }, models: ["claude-sonnet-4"], named: ["claude-sonnet-4"], model: "claude-sonnet-4", disabledModels: [], backgroundOnMessage: true, priority }) as any;
  const profiles: Profile[] = [key("k1", 0), key("k2", 1)];
  const store = Store.open(join(dir, "stillfail.db"), null, time.clock);
  try {
    const pool = new Accounts({ config: () => ({ dataDir: dir, profiles, disabledRuntimes: [] }) as any, store, running: () => [], clock: time.clock });
    pool.setHealth(() => ({ check: { state: "ok" }, quota: { state: "unsupported", windows: [], checkedAt: 0 } }) as any);
    store.insertSession({ ...session("chat:k", "k1", dir, now(), "claude-sonnet-4"), runtime: "claude" });
    store.startTurn("t-early", "chat:k", "input");
    const earlyStart = now();
    const err402 = "HTTP 402: This request requires more credits";
    await time.adjust(1_000);
    assert.deepEqual(pool.spend("chat:k", "k1", null, err402), { retry: 15, credit: true });
    // A turn begun before strike 1 does not reset creditStrikes.
    pool.noteTurnSucceeded("chat:k", { profile: "k1", model: null, startedAt: earlyStart });
    await time.adjust(15_000);
    assert.deepEqual(pool.spend("chat:k", "k1", null, err402), { retry: 30, credit: true });
    await time.adjust(30_000);
    pool.spend("chat:k", "k1", null, err402);
    const row = store.listProfileSpent(0).find((r) => r.account === "k1");
    assert.ok(row?.isApi, "k1 cooled down for its credits");
    // The turn begun before the cooldown completes: the cooldown stands.
    store.endTurn("t-early", "completed", null, "all_done", null);
    pool.noteTurnSucceeded("chat:k", { profile: "k1", model: null, startedAt: earlyStart });
    assert.equal(pool.canRun("k1", "claude-sonnet-4"), false, "a turn begun before the credit cooldown does not clear it");
    // One begun after it completes: cleared.
    await time.adjust(1_000);
    store.startTurn("t-late", "chat:k", "input");
    store.endTurn("t-late", "completed", null, "all_done", null);
    pool.noteTurnSucceeded("chat:k", { profile: "k1", model: null });
    assert.equal(pool.canRun("k1", "claude-sonnet-4"), true);
    assert.equal(store.listProfileSpent(0).find((r) => r.account === "k1"), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a profile drops its account's cooldown only when no profile left is of that account", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-profile-spent-delete-"));
  const time = testClock();
  let profiles: Profile[] = [ultraProfile("a1", "a1"), ultraProfile("a2", "a2"), ultraProfile("solo", "solo")];
  const account: Record<string, string> = { a1: "codex:shared", a2: "codex:shared", solo: "codex:own" };
  const store = Store.open(join(dir, "stillfail.db"), null, time.clock);
  try {
    const pool = new Accounts({ config: () => ({ dataDir: dir, profiles, disabledRuntimes: [] }) as any, store, running: () => [], clock: time.clock });
    pool.setHealth((id) => ({ check: { state: "ok" }, quota: { state: "unsupported", windows: [], checkedAt: 0 }, ...(account[id] ? { account: account[id] } : {}) }) as any);
    const at = time.clock.currentTimeMillisUnsafe();
    for (const acct of ["shared", "own"]) store.setProfileSpent({ account: acct, scope: "", spentAt: at, untilAt: at + SPENT_FOR_MS, strikes: 1, isApi: false });
    const goneShared = pool.accountKeyOf("a1");
    const goneOwn = pool.accountKeyOf("solo");
    profiles = profiles.filter((p) => p.id !== "a1");
    pool.forgetProfileSpent("a1", goneShared);
    assert.ok(store.listProfileSpent(0).some((r) => r.account === "shared"), "a2 is still of the shared account: kept");
    assert.equal(pool.canRun("a2", "gemini-4-hydrogen"), false);
    profiles = profiles.filter((p) => p.id !== "solo");
    pool.forgetProfileSpent("solo", goneOwn);
    assert.equal(store.listProfileSpent(0).find((r) => r.account === "own"), undefined, "no profile left of it: dropped");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
