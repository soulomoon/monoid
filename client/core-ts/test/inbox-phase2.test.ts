// Client Core Phase 2 tests: inbox.dismiss, inbox.snooze (deadline + early wakeSeq),
// the system items answered in place (pairing, approvals, vault key asks), and 50-item persistent notices ring buffer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyInboxState, inboxStateOf, mergeInboxState } from "../src/inbox-state.ts";
import { applyInboxPhase2Mark, collectSystemInboxItems } from "../src/views/inbox-marks.ts";
import { KEEP, Notices } from "../src/notices.ts";
import { Workspaces } from "../src/workspace.ts";

test("applyInboxPhase2Mark: dismiss, snooze, early wakeSeq, and the system items answered in place", () => {
  const now = 10_000;
  const baseMark = {
    alert: 1,
    wait: 1,
    unread: 1,
    badge: 3,
    items: [
      { kind: "alert", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "s1", title: "Build", what: "failed", failure: "w1/st1/s1@100", at: 9000 },
      { kind: "wait", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "s2", title: "Deploy", what: "Approve?", seq: 5, at: 8000 },
      { kind: "done", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "s3", title: "Done", what: "ok", seq: 2, at: 7000 },
    ],
  };

  // 1. Empty state + no system items -> exact reference identity (zero allocations)
  const unchanged = applyInboxPhase2Mark(baseMark, emptyInboxState(), [], {}, now, false);
  assert.equal(unchanged, baseMark);

  // 2. Collect the system items answered in place, using real LockPromptsView / VaultKeyAsk shapes. What would lead
  // away from the inbox (a station's accounts, connects or trouble, invitations, billed notices) is never one, even
  // where a caller still hands it over.
  const joinedWorkspaces = new Set(["w1", "w2"]);
  const sys = collectSystemInboxItems({
    workspace: "w1",
    now,
    isPrimaryWorkspace: true,
    joinedWorkspaces,
    lockPrompts: {
      pairing: [{ device: "dev-1", deviceText: "MacBook Pro", code: "123456", workspaces: [{ id: "w1", name: "Home" }], created_at: 1700000009 }],
      pendingApprovals: [{ id: "pa1", device: "dev-2", deviceText: "iPad Air", email: "lin@example.com", workspaces: [{ id: "w1", name: "Home" }], created_at: 1700000008 }],
      asks: [{ workspace: "w1", vault: "v1", vaultName: "Team Vault", device: "dev-3", deviceText: "Mac Studio", ownerName: "Kai", at: 1700000007 }],
    },
    ...({
      stations: [{ id: "st1", address: "w1/st1", name: "Willow", online: false, downSince: 5000, troubleReason: "Offline" }],
      alertsOf: () => ({ connects: [{ id: "c1", name: "Slack", state: "error", error: "token_revoked" }], profiles: [{ id: "p1", name: "Work", runtime: "claude", state: "login", at: 6000 }] }),
      invitations: [{ id: "inv1", workspace: "w-new", name: "Design", inviter: "kai@example.com", created_at: 1700000006 }],
      billedNotices: [{ kind: "billed", workspace: "w1", station: "w1/st1", title: "Willow", body: "Switched", tag: "t", at: 9100 }],
    } as object),
  });
  assert.deepEqual(sys.map((x) => x.source).sort(), ["lock_pair", "lock_pending", "vault_ask"]);
  const askItem = sys.find((x) => x.source === "vault_ask");
  assert.equal(askItem.dismissKey, "vault_ask:w1:v1:dev-3:1700000007");
  assert.equal(askItem.at, 1700000007000, "unix seconds normalized to ms");

  // 2b. Secondary workspace must NOT duplicate account-level unjoined invitations or non-matching lock prompts
  const sysSecondary = collectSystemInboxItems({
    workspace: "w2",
    now,
    isPrimaryWorkspace: false,
    joinedWorkspaces,
    lockPrompts: {
      pairing: [{ device: "dev-1", deviceText: "MacBook Pro", code: "123456", workspaces: [{ id: "w1", name: "Home" }], created_at: 1700000009 }],
      asks: [{ workspace: "w1", vault: "v1", vaultName: "Team Vault", device: "dev-3", at: 1700000007 }],
    },
  });
  assert.equal(sysSecondary.length, 0, "secondary workspace must not duplicate prompts of another workspace");

  // 3. Dismiss failure + a pairing, snooze wait item (with wakeSeq = 5 -> hidden while seq == 5)
  const pairKey = "lock_pair:w1:dev-1";
  const state = inboxStateOf({
    v: 1,
    dismissed: { "fail:w1/st1/s1@100": { at: 9500 }, [pairKey]: { at: 9600 } },
    snoozed: { "chat:w1/st1/s2": { until: now + 3600_000, at: 9500, wakeSeq: 5 } },
  });
  const filtered = applyInboxPhase2Mark(baseMark, state, sys, {}, now, false);
  assert.equal(filtered.snoozedCount, 1);
  assert.equal(filtered.snoozedItems.length, 1);
  assert.equal(filtered.snoozedItems[0].session, "s2");
  assert.equal(filtered.items.some((x: any) => x.session === "s1"), false, "dismissed failure hidden");
  assert.equal(filtered.items.some((x: any) => x.dismissKey === pairKey), false, "dismissed pairing hidden");
  assert.equal(filtered.items.some((x: any) => x.source === "lock_pending"), true, "an approval waiting is listed");
  assert.equal(filtered.items.some((x: any) => x.session === "s2"), false, "snoozed wait hidden");

  // 4. Early wake when chat receives a newer card (seq = 6 > wakeSeq = 5)
  const wokenMark = {
    ...baseMark,
    items: baseMark.items.map((x) => (x.session === "s2" ? { ...x, seq: 6 } : x)),
  };
  const woken = applyInboxPhase2Mark(wokenMark, state, [], {}, now, false);
  assert.equal(woken.snoozedCount, undefined);
  assert.equal(woken.items.some((x: any) => x.session === "s2"), true, "woken early by seq > wakeSeq");

  // 5. Snooze expiry wakes at now >= until
  const expired = applyInboxPhase2Mark(baseMark, state, [], {}, now + 3600_000, false);
  assert.equal(expired.snoozedCount, undefined);
  assert.equal(expired.items.some((x: any) => x.session === "s2"), true, "woken on expiry");

  // 6. P0-1: summary=true deducts dismissed + snoozed items from counts/actionCount/tone/snoozedCount and returns items=[]
  const summaryFiltered = applyInboxPhase2Mark(
    { ...baseMark, itemCount: 3, itemTone: "alert", actionCount: 2 },
    state,
    [],
    { badgeKinds: { on: true, failed: true, wait: true, done: false } },
    now,
    true,
  );
  assert.deepEqual(summaryFiltered.items, []);
  assert.equal(summaryFiltered.snoozedItems, undefined);
  assert.equal(summaryFiltered.snoozedCount, 1);
  assert.equal(summaryFiltered.alert, 0);
  assert.equal(summaryFiltered.wait, undefined);
  assert.equal(summaryFiltered.actionCount, 0);
  assert.equal(summaryFiltered.tone, "done");

  // 7. P1-2: badge respects prefs.badgeKinds (done: false excludes unread/done system items from badge)
  const doneOnlySys = [{ kind: "done", source: "lock_pair", workspace: "w1", dismissKey: "d1", at: now }];
  const badgeRes = applyInboxPhase2Mark(
    { alert: 0, unread: 1, badge: 0, items: [] },
    emptyInboxState(),
    doneOnlySys,
    { badgeKinds: { on: true, failed: true, wait: true, done: false } },
    now,
    false,
  );
  assert.equal(badgeRes.badge, 0, "done=false in badgeKinds must not increment badge");
});

test("Notices: 50-item persistent ring buffer includes system notices", () => {
  assert.equal(KEEP, 50);
  const persisted = new Map<string, any[]>();
  // deno-lint-ignore no-explicit-any
  const ws = new Workspaces(null as any, null as any);
  const n1 = new Notices({
    workspaces: ws,
    members: () => [],
    slackUsers: () => [],
    emailOf: () => "lin@example.com",
    now: () => 1000,
    load: (w) => persisted.get(w) ?? [],
    save: (w, items) => persisted.set(w, structuredClone(items)),
  });
  for (let i = 0; i < 60; i++) {
    n1.recordSystem({ id: `n${i}`, kind: "billed", workspace: "w1", station: "w1/st1", stationId: "st1", session: "", thread: null, seq: null, title: `S${i}`, body: "b", tag: `t${i}`, url: "/w/w1", at: 1000 + i });
  }
  assert.equal(n1.value("w1").items.length, 50);
  assert.equal(n1.value("w1").items[0].id, "n10");

  // Re-open in a fresh Notices instance (simulated restart) -> hydrated from persisted storage
  const n2 = new Notices({
    // deno-lint-ignore no-explicit-any
    workspaces: new Workspaces(null as any, null as any),
    members: () => [],
    slackUsers: () => [],
    emailOf: () => "lin@example.com",
    now: () => 2000,
    load: (w) => persisted.get(w) ?? [],
    save: (w, items) => persisted.set(w, structuredClone(items)),
  });
  assert.equal(n2.value("w1").items.length, 50);
  assert.equal(n2.value("w1").items[49].id, "n59");
});
