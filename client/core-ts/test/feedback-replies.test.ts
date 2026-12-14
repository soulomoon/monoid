// The still.fail team's replies on a chat's bug reports (feedback-replies.ts): read from still.fail cloud with the
// person's sign-in as its events socket opens and as it says they changed, shown in that chat alone, answered as
// the person.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { chatFeedback, feedbackRevision } from "../src/feedback-replies.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { account, answers, apply, call, nowS, subscribe, v } from "./helpers.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const report = (number: number, session: string, replies: J[], station = "st") => ({ id: `FB${number}`, number, title: `报告 ${number}`, station, session, thread: null, replies });
const team = (id: string, text: string, at = 1_790_000_000) => ({ id, from: "team", name: "", text, created_at: at });

test("a chat shows only its own reports the team replied on, the team's latest first line on its card", () => {
  const kept = {
    feedback: [
      report(12, "chat:c-1", [team("r1", "能发一下日志吗？\n谢谢"), { id: "r2", from: "person", name: "阿一", text: "好的", created_at: 1_790_000_100 }, team("r3", "\n  收到，已修复。  ")]),
      report(11, "chat:c-2", [team("r4", "别的对话的")]),
      report(10, "chat:c-1", [team("r5", "另一个站的")], "other"),
      report(9, "chat:c-1", [{ id: "r6", from: "agent", name: "", text: "只有 agent 回过", created_at: 1 }]),
    ],
  };
  const shown = chatFeedback(kept, "w1/st", "chat:c-1", 1_790_000_200_000, 0);
  assert.deepEqual(shown.reports.map((r: J) => [r.label, r.workspace, r.heading, r.latest, r.latestId, r.dismissed]), [["FB-12", "w1", "still.fail 团队回复了 FB-12", "收到，已修复。", "r3", false]]);
  assert.equal(chatFeedback(kept, "w1/st", "chat:c-1", 1_790_000_200_000, 0, "", { FB12: "r3" }).reports[0].dismissed, true);
  assert.equal(chatFeedback(kept, "w1/st", "chat:c-1", 1_790_000_200_000, 0, "", { FB12: "r1" }).reports[0].dismissed, false, "a newer team reply brings it back");
  assert.deepEqual(shown.reports[0].replies.map((r: J) => [r.from, r.who, r.text]), [
    ["team", "still.fail 团队", "能发一下日志吗？\n谢谢"],
    ["person", "阿一", "好的"],
    ["team", "still.fail 团队", "\n  收到，已修复。  "],
  ]);
  assert.deepEqual(chatFeedback(undefined, "w1/st", "chat:c-1", 0, 0), { reports: [] });
});

test("the replies are read as the events socket opens and as the cloud says they changed; a person answers as themselves", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 3600)]);
  let kept: J = { feedback: [] };
  const posted: J[] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1" }, workspaces: [{ id: "w1", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/w1") return jsonResponse(200, { id: "w1", stations: [{ id: "st", name: "一号", online: false }] });
    if (path === "/v1/workspaces/w1/feedback" && req.method === "GET") return jsonResponse(200, kept);
    if (path === "/v1/workspaces/w1/feedback/FB12/reply" && req.method === "POST") {
      const body = JSON.parse(new TextDecoder().decode(req.body!));
      posted.push(body);
      kept = { feedback: [report(12, "chat:c-1", [...kept.feedback[0].replies, { id: "r9", from: "person", name: "阿一", text: body.text, created_at: 1_790_000_300 }])] };
      return jsonResponse(200, { id: "r9" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "chatFeedback", station: "w1/st", session: "chat:c-1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 1), { reports: [] });
  const reads = () => host.requests.filter((r) => r.url.endsWith("/v1/workspaces/w1/feedback")).length;
  assert.equal(reads(), 1, "read as the socket opened");

  // The team replies: the cloud says so, and it is read again, shown in its chat.
  kept = { feedback: [report(12, "chat:c-1", [team("r1", "能发一下日志吗？")])] };
  host.socketSend("/v1/events", '{"type":"feedback","workspace":"w1"}');
  await host.settle();
  apply(host, values);
  assert.equal(reads(), 2);
  assert.deepEqual(v(values, 1).reports.map((r: J) => [r.label, r.account, r.latest, r.replies.length]), [["FB-12", "s1", "能发一下日志吗？", 1]]);
  // Another workspace's word is not this one's.
  host.socketSend("/v1/events", '{"type":"feedback","workspace":"w9"}');
  await host.settle();
  assert.equal(reads(), 2);

  // The person answers in the app: as themselves, and what it holds read again.
  call(core, ui, 2, "workspace.feedbackReply", { account: "s1", workspace: "w1", id: "FB12", text: "昨天下午三点" });
  await host.settle();
  const emitted = host.takeEmitted();
  assert.ok(answers(emitted, 2) && "ok" in answers(emitted, 2)!, JSON.stringify(answers(emitted, 2)));
  host.emitted.push(...emitted);
  apply(host, values);
  assert.deepEqual(posted, [{ text: "昨天下午三点" }]);
  assert.ok(host.requests.some((r) => r.url.endsWith("/feedback/FB12/reply") && r.headers.some(([k, val]) => k === "authorization" && val === "Bearer a1")));
  assert.deepEqual(v(values, 1).reports[0].replies.map((r: J) => [r.from, r.who, r.text]), [["team", "still.fail 团队", "能发一下日志吗？"], ["person", "阿一", "昨天下午三点"]]);
  assert.equal(v(values, 1).reports[0].dismissed, false);

  // Dismissed on this device up to r1: kept across restarts and person replies, shown again when the team replies anew.
  call(core, ui, 3, "feedback.dismiss", { workspace: "w1", id: "FB12", reply: "r1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual([v(values, 1).reports[0].latestId, v(values, 1).reports[0].dismissed], ["r1", true]);
  core.close();

  const core2 = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui2 = core2.connect();
  const values2 = new Map();
  subscribe(core2, ui2, 1, { topic: "chatFeedback", station: "w1/st", session: "chat:c-1" });
  await host.settle();
  apply(host, values2);
  assert.deepEqual([v(values2, 1).reports[0].latestId, v(values2, 1).reports[0].dismissed], ["r1", true], "persisted in the workspace's database");

  kept = { feedback: [report(12, "chat:c-1", [...kept.feedback[0].replies, team("r10", "查到了，0.1.8701 已修。")])] };
  host.socketSend("/v1/events", '{"type":"feedback","workspace":"w1"}');
  await host.settle();
  apply(host, values2);
  assert.deepEqual([v(values2, 1).reports[0].latestId, v(values2, 1).reports[0].dismissed, v(values2, 1).reports[0].latest], ["r10", false, "查到了，0.1.8701 已修。"]);
  core2.close();
});

test("startup and reconnect skip /feedback when /v1/me feedback_latest confirms empty or unchanged, and clear removed feedback locally", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 3600)]);
  const workspaces = Array.from({ length: 12 }, (_, i) => ({ id: `w${i + 1}`, name: `W${i + 1}` }));
  let w1Kept: J = { feedback: [report(12, "chat:c-1", [team("r1", "第一条回复")])] };
  let feedbackLatest: Record<string, string> = { w1: feedbackRevision(w1Kept)! };
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") {
      return jsonResponse(200, { user: { sub: "s1" }, workspaces, invitations: [], relay_url: "https://relay.test", feedback_latest: feedbackLatest });
    }
    const wsMatch = /^\/v1\/workspaces\/(w\d+)$/.exec(path);
    if (wsMatch) return jsonResponse(200, { id: wsMatch[1], stations: [{ id: "st", name: "一号", online: false }] });
    if (path === "/v1/workspaces/w1/feedback" && req.method === "GET") return jsonResponse(200, w1Kept);
    if (/^\/v1\/workspaces\/w\d+\/feedback$/.test(path) && req.method === "GET") return jsonResponse(200, { feedback: [] });
    if (path === "/v1/auth/sessions") return jsonResponse(200, { sessions: [] });
    return jsonResponse(404, { error: "not_found" });
  });

  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "chatFeedback", station: "w1/st", session: "chat:c-1" });
  const fbPaths = (since = 0) =>
    host.requests.slice(since).map((r) => r.url.replace("https://stillfail.test", "")).filter((p) => p.endsWith("/feedback"));
  try {
    await host.settle();
    apply(host, values);
    // Only w1 has an entry in feedback_latest -> w2..w12 make 0 feedback requests.
    assert.deepEqual(fbPaths(0), ["/v1/workspaces/w1/feedback"]);
    assert.equal(v(values, 1).reports.length, 1);

    // Reconnect with unchanged feedback_latest -> 0 feedback requests across all 12 workspaces.
    const beforeReconnect = host.requests.length;
    host.sockets.at(-1)!.end();
    await host.time.pass(5_000, 50);
    await host.settle();
    assert.deepEqual(fbPaths(beforeReconnect), []);

    // Reconnect with a new reply in feedback_latest -> fetches ONLY w1 once.
    w1Kept = { feedback: [report(12, "chat:c-1", [team("r1", "第一条回复"), team("r2", "第二条回复")])] };
    feedbackLatest = { w1: feedbackRevision(w1Kept)! };
    const beforeUpdated = host.requests.length;
    host.sockets.at(-1)!.end();
    await host.time.pass(5_000, 50);
    await host.settle();
    apply(host, values);
    assert.deepEqual(fbPaths(beforeUpdated), ["/v1/workspaces/w1/feedback"]);
    assert.equal(v(values, 1).reports[0].latestId, "r2");

    // Reconnect when feedback_latest no longer lists w1 -> clears cached feedback locally with 0 HTTP.
    feedbackLatest = {};
    const beforeClear = host.requests.length;
    host.sockets.at(-1)!.end();
    await host.time.pass(5_000, 50);
    await host.settle();
    apply(host, values);
    assert.deepEqual(fbPaths(beforeClear), []);
    assert.deepEqual(v(values, 1), { reports: [] });
  } finally {
    core.close();
  }
});

// The cloud's minute, as it says to wait to its end (`Retry-After`, cloud/src/account.ts `charge`).
const FEEDBACK_LIMITED_MS = 60_000;

test("a 429 on /feedback halts remaining queued feedback reads for that account, allows forced self-reply, and retries once as long after as the cloud said", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 3600)]);
  const workspaces = Array.from({ length: 12 }, (_, i) => ({ id: `w${i + 1}`, name: `W${i + 1}` }));
  let rateLimit = true;
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    // Omit feedback_latest (older cloud) so all 12 workspaces enqueue /feedback on startup.
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1" }, workspaces, invitations: [], relay_url: "https://relay.test" });
    const wsMatch = /^\/v1\/workspaces\/(w\d+)$/.exec(path);
    if (wsMatch) return jsonResponse(200, { id: wsMatch[1], stations: [{ id: "st", name: "一号", online: false }] });
    if (/^\/v1\/workspaces\/w\d+\/feedback$/.test(path) && req.method === "GET") {
      if (rateLimit) {
        const limited = jsonResponse(429, { error: "rate_limited" });
        return { ...limited, headers: [...limited.headers, ["retry-after", String(FEEDBACK_LIMITED_MS / 1000)] as [string, string]] };
      }
      return jsonResponse(200, { feedback: [report(12, "chat:c-1", [team("r1", "ok")])] });
    }
    if (path === "/v1/workspaces/w1/feedback/FB12/reply" && req.method === "POST") return jsonResponse(200, { id: "r2" });
    if (path === "/v1/auth/sessions") return jsonResponse(200, { sessions: [] });
    return jsonResponse(404, { error: "not_found" });
  });

  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "chatFeedback", station: "w12/st", session: "chat:c-1" });
  const fbPaths = (since = 0) =>
    host.requests.slice(since).map((r) => r.url.replace("https://stillfail.test", "")).filter((p) => p.endsWith("/feedback"));
  try {
    await host.settle();
    // Background tasks on the cloud lane run one at a time: the 1st /feedback gets 429 and halts the remaining 11.
    assert.equal(fbPaths(0).length, 1);
    // /v1/auth/sessions was enqueued before feedback and succeeded.
    assert.ok(host.requests.some((r) => r.url.endsWith("/v1/auth/sessions")));

    // A forced read (user's own workspace.feedbackReply) bypasses the background 429 cooldown immediately.
    const beforeForce = host.requests.length;
    rateLimit = false;
    call(core, ui, 2, "workspace.feedbackReply", { account: "s1", workspace: "w1", id: "FB12", text: "补充说明" });
    await host.settle();
    assert.deepEqual(fbPaths(beforeForce), ["/v1/workspaces/w1/feedback"]);

    // Background cooldown does not fire before FEEDBACK_LIMITED_MS (keep the events socket alive with a pong at 30s so
    // SOCKET_IDLE_MS does not trigger an unrelated reconnect at 60s).
    const beforeWait = host.requests.length;
    await host.time.pass(30_000, 1_000);
    host.socketSend("/v1/events", "pong");
    await host.time.pass(FEEDBACK_LIMITED_MS - 31_000, 1_000);
    await host.settle();
    assert.deepEqual(fbPaths(beforeWait), []);

    // Once FEEDBACK_LIMITED_MS elapses, the 11 remaining deferred workspaces retry (w1 already succeeded via forced self-reply).
    const beforeRetry = host.requests.length;
    await host.time.pass(1_100, 100);
    await host.settle();
    apply(host, values);
    assert.equal(fbPaths(beforeRetry).length, 11);
    assert.equal(v(values, 1).reports.length, 1);
  } finally {
    core.close();
  }
});

test("unlinked workspace feedback event marks dirty and fetches on switch; stale /v1/me never clears newer live feedback", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 3600)]);
  const workspaces = [{ id: "w1", name: "W1" }, { id: "w2", name: "W2" }];
  let w2Kept: J = { feedback: [] };
  let meLatest: Record<string, string> = {};
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") {
      return jsonResponse(200, { user: { sub: "s1" }, workspaces, invitations: [], relay_url: "https://relay.test", feedback_latest: meLatest });
    }
    const wsMatch = /^\/v1\/workspaces\/(w\d+)$/.exec(path);
    if (wsMatch) return jsonResponse(200, { id: wsMatch[1], stations: [{ id: "st", name: "一号", online: false }] });
    if (path === "/v1/workspaces/w2/feedback" && req.method === "GET") return jsonResponse(200, w2Kept);
    if (path === "/v1/workspaces/w1/feedback" && req.method === "GET") return jsonResponse(200, { feedback: [] });
    if (path === "/v1/auth/sessions") return jsonResponse(200, { sessions: [] });
    return jsonResponse(404, { error: "not_found" });
  });

  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "chatFeedback", station: "w2/st", session: "chat:c-2" });
  const fbPaths = (since = 0) =>
    host.requests.slice(since).map((r) => r.url.replace("https://stillfail.test", "")).filter((p) => p.endsWith("/feedback"));
  try {
    call(core, ui, 10, "prefs.set", { otherWorkspaces: "off", workspace: "w1" });
    await host.settle();
    assert.deepEqual(fbPaths(0), []);

    // Live feedback event arrives for unlinked w2 -> 0 HTTP while unlinked, marks dirty.
    w2Kept = { feedback: [report(21, "chat:c-2", [team("r21", "已收到")])] };
    const beforeEvent = host.requests.length;
    host.socketSend("/v1/events", '{"type":"feedback","workspace":"w2"}');
    await host.settle();
    assert.deepEqual(fbPaths(beforeEvent), []);

    // Switching to w2 lazily fetches w2 feedback once even though /v1/me still had feedback_latest: {}.
    const beforeSwitch = host.requests.length;
    call(core, ui, 11, "client.focus", { visible: true, focused: true, workspace: "w2" });
    await host.settle();
    apply(host, values);
    assert.deepEqual(fbPaths(beforeSwitch), ["/v1/workspaces/w2/feedback"]);
    assert.equal(v(values, 1).reports[0].latestId, "r21");

    // A live feedback fetch starts and stays in flight while a reconnect kicks off /v1/me with stale
    // feedback_latest: {}. The live fetch finishes with r22 before /v1/me resolves; the stale /v1/me must NOT wipe r22.
    w2Kept = { feedback: [report(21, "chat:c-2", [team("r21", "已收到"), team("r22", "已修复")])] };
    const releaseFb = host.hold("/v1/workspaces/w2/feedback");
    host.socketSend("/v1/events", '{"type":"feedback","workspace":"w2"}');
    await host.settle();

    const releaseMe = host.hold("/v1/me");
    const meCountBefore = host.requests.filter((r) => r.url.endsWith("/v1/me")).length;
    host.sockets.at(-1)!.end();
    await host.time.pass(5_000, 50);
    assert.ok(host.requests.filter((r) => r.url.endsWith("/v1/me")).length > meCountBefore, "reconnect /v1/me should be in flight");

    releaseFb();
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).reports[0].latestId, "r22");

    releaseMe();
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).reports.length, 1);
    assert.equal(v(values, 1).reports[0].latestId, "r22");

    // Conversely, when /v1/me carries a non-null mismatching token (r23) while a prior live fetch completes with r22,
    // the mismatch still triggers a fetch rather than being suppressed by liveSeq > meSeq.
    w2Kept = { feedback: [report(21, "chat:c-2", [team("r21", "已收到"), team("r22", "已修复")])] };
    const releaseFb2 = host.hold("/v1/workspaces/w2/feedback");
    host.socketSend("/v1/events", '{"type":"feedback","workspace":"w2"}');
    await host.settle();

    meLatest = { w2: "1:21:3:r23" };
    const releaseMe2 = host.hold("/v1/me");
    host.sockets.at(-1)!.end();
    await host.time.pass(5_000, 50);

    releaseFb2();
    await host.settle();
    w2Kept = { feedback: [report(21, "chat:c-2", [team("r21", "已收到"), team("r22", "已修复"), team("r23", "已验证")])] };
    releaseMe2();
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).reports[0].latestId, "r23");
  } finally {
    core.close();
  }
});

test("a forced read of a workspace's replies (a person just answered one) goes though the account's gate is closed and a background read of it already waits", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 3600)]);
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1" }, workspaces: [{ id: "w1", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/w1") return jsonResponse(200, { id: "w1", stations: [{ id: "st", name: "一号", online: false }] });
    if (path === "/v1/workspaces/w1/feedback" && req.method === "GET") return jsonResponse(200, { feedback: [] });
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  try {
    await host.settle();
    const inner = core.inner;
    const reads = () => host.requests.filter((r) => r.url.endsWith("/v1/workspaces/w1/feedback")).length;
    const before = reads();
    // The account turned away (its gate closed); something shown under way, so the background waits its turn.
    inner.cloudSync.limits.closeFor("s1", 60_000);
    inner.scheduler.enqueue("cloud", "test/hold", Priority.shown, Effect.never);
    inner.cloudSync.feedbackChanged("w1");
    await host.settle();
    assert.equal(reads(), before, "the background read waits");
    // The person answered: the read asked again, forced, joins the one waiting and goes.
    inner.cloudSync.feedbackChanged("w1", true);
    await host.settle();
    assert.equal(reads(), before + 1, "the forced read went");
    inner.scheduler.cancel("cloud", "test/hold");
  } finally {
    core.close();
  }
});
