// FB-39: auth_retry short-circuiting on dead profiles, and skipping passive turns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "../src/sessions/hub.ts";
import { configure } from "../src/sessions/lifecycle.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

test("auth_retry short-circuits when recheck confirms profile is login/failed and no healthy fallback exists", async () => {
  const r = new Rig();
  let state: "ok" | "login" | "failed" = "ok";
  let rechecks = 0;
  r.hub.accounts.setHealth((id) => (id === "cc" ? { check: { state, detail: "", models: null, checkedAt: 0 } } : {}));
  r.hub.accounts.setRecheck(async (id) => {
    if (id === "cc") {
      rechecks++;
      state = "login";
    }
  });
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(r.claude.count(), 1);
  r.claude.last().end({ kind: "failed", reason: "auth", message: "OAuth token revoked" });
  await settle();
  assert.equal(rechecks, 1, "recheck ran once");
  assert.equal(r.claude.count(), 1, "no second process opened when profile is confirmed dead with no fallback");
  assert.ok(r.chat.texts().some((t) => t.includes("OAuth token revoked") || t.includes("⚠️")), "failure notice posted");
  await r.close();
});

test("auth_retry short-circuits when session is pinned to a dead profile even if another healthy profile exists", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2", models: ["opus"] });
  });
  const states: Record<string, "ok" | "login"> = { cc: "ok", cc2: "ok" };
  r.hub.accounts.setHealth((id) => ({ check: { state: states[id] ?? "ok", detail: "", models: null, checkedAt: 0 } }));
  r.hub.accounts.setRecheck(async (id) => {
    if (id === "cc") states.cc = "login";
  });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await configure(r.hub, key, { profile: "cc" });
  await settle();
  assert.equal(r.claude.count(), 1);
  r.claude.last().end({ kind: "failed", reason: "auth", message: "token expired" });
  await settle();
  assert.equal(r.claude.count(), 1, "pinned session does not spawn a second process on a confirmed dead profile");
  await r.close();
});

test("auth_retry still switches to a healthy fallback when unpinned and recheck marks failed profile as login", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2" });
  });
  const states: Record<string, "ok" | "login"> = { cc: "ok", cc2: "ok" };
  r.hub.accounts.setHealth((id) => ({ check: { state: states[id] ?? "ok", detail: "", models: null, checkedAt: 0 } }));
  r.hub.accounts.setRecheck(async (id) => {
    if (id === "cc") states.cc = "login";
  });
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(r.claude.count(), 1);
  r.claude.last().end({ kind: "failed", reason: "auth", message: "token expired" });
  await settle();
  assert.equal(r.claude.count(), 2, "unpinned session reopens on healthy fallback");
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.store.getSession(key)?.profile, "cc2");
  await r.close();
});

test("passive turns (nudge, title, refill) do not trigger automatic auth_retry", async () => {
  const r = new Rig({ maxNudges: 2 });
  // Even when profile health is ok (would normally allow auth_retry), a passive nudge turn must not auto-retry.
  r.hub.accounts.setHealth(() => ({ check: { state: "ok", detail: "", models: null, checkedAt: 0 } }));
  const m = message();
  await r.accept(m);
  await settle();
  // End first turn without declaring a state -> triggers passive "nudge" turn.
  r.claude.last().end({ kind: "completed" });
  await settle();
  assert.equal(r.claude.last().prompts.length, 2, "nudge turn started");
  const countBefore = r.claude.count();
  r.claude.last().end({ kind: "failed", reason: "auth", message: "401 unauthorized" });
  await settle();
  assert.equal(r.claude.count(), countBefore, "passive nudge turn did not reopen for auth_retry");
  assert.ok(r.chat.texts().some((t) => t.includes("401 unauthorized") || t.includes("⚠️")), "failure notice posted");
  await r.close();
});

