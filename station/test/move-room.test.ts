// 2026-12-11: a chat whose account ran out was moved onto one with 5% of its week left that another chat was running
// on, where both soon ran out again. A session moves only to an account whose tightest window leaves it
// MOVE_LEAST_LEFT_PERCENT shared with the sessions there; with none, it stays and waits for its own refill.
import assert from "node:assert/strict";
import { test } from "node:test";
import { newSession } from "../src/sessions/lifecycle.ts";
import { MOVE_LEAST_LEFT_PERCENT, roomToMove } from "../src/sessions/pool.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;

test("roomToMove shares what is left over the sessions already there", () => {
  const now = 1_000_000;
  const quota = (usedPercent: number) => ({ state: "ok", windows: [{ label: "每周", minutes: 10080, usedPercent, resetsAt: now + WEEK }] });
  assert.equal(MOVE_LEAST_LEFT_PERCENT, 5);
  assert.equal(roomToMove(quota(95), 1, now), false, "5% left, one chat there");
  assert.equal(roomToMove(quota(97), 0, now), false, "3% left, none there");
  assert.equal(roomToMove(quota(95), 0, now), true, "5% left, none there");
  assert.equal(roomToMove(quota(92), 1, now), false, "8% left, one chat there");
  assert.equal(roomToMove(quota(90), 1, now), true, "10% left, one chat there");
  assert.equal(roomToMove(quota(70), 2, now), true, "30% left, two chats there");
  assert.equal(roomToMove({ state: "unavailable" }, 3, now), true, "an allowance not read says nothing against it");
  assert.equal(roomToMove({ ...quota(100), credits: { hasCredits: true, unlimited: true } }, 3, now), true, "overage credits");
  assert.equal(roomToMove({ state: "ok", windows: [{ label: "每周", minutes: 10080, usedPercent: 99, resetsAt: now - 1 }] }, 2, now), true, "a window past its refill is empty");
});

test("a session out of allowance stays rather than move onto a nearly spent account in use, and moves once it is free", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      const cc = raw.profiles.find((p: any) => p.id === "cc");
      cc.access = { kind: "subscription" };
      raw.profiles.push({ ...cc, id: "cc2", name: "Claude 2", home: "homes/cc2" });
    });
    const now = time.clock.currentTimeMillisUnsafe();
    const week = (usedPercent: number) => ({ state: "ok", checkedAt: now, windows: [{ label: "每周", minutes: 10080, usedPercent, resetsAt: now + 3 * 24 * HOUR }] });
    // cc has 8% of its week left; cc2 is used up.
    r.hub.accounts.setHealth((id) => ({ quota: week(id === "cc" ? 92 : 100) }));
    // A chat is running on cc.
    await r.accept(message());
    await settle();
    const holder = r.claude.last().options.route;
    assert.equal(r.session(holder).profile, "cc");
    // Another, left to the station, ran on cc2.
    const [key] = await newSession(r.hub, { runtime: "claude", createdBy: "local" });
    r.hub.store.setSessionProfile(key, "cc2", false, null);
    assert.equal(r.hub.accounts.runOn(key).id, "cc2", "8% shared by two chats is too little to move for: it waits on its own");
    assert.equal(r.session(key).profile, "cc2");
    assert.equal(r.hub.accounts.spend(key, "cc2"), null, "a turn running into cc2's limit does not move it either");
    assert.equal(r.session(key).profile, "cc2");
    assert.ok(r.hub.accounts.refillsAt(key) > now, "and it is not woken at once for an account it would not move to");

    // The chat on cc ends and lets its process go: 8% is its alone, enough to move for.
    await r.call(holder, "chat_state", { kind: "all_done", done: "合进 main" });
    r.claude.last().end({ kind: "completed" });
    await settle();
    await r.hub.evict(holder);
    await settle();
    assert.equal(r.hub.accounts.refillsAt(key), time.clock.currentTimeMillisUnsafe(), "it can go on at once");
    assert.equal(r.hub.accounts.runOn(key).id, "cc");
    assert.equal(r.session(key).profile, "cc");
  } finally {
    await r.close();
  }
});
