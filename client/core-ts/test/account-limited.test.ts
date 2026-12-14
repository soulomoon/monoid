// An account the cloud turned away for too many asks (429, sync/limited.ts): its background reads wait behind one gate
// until the time the cloud said, then each is asked once; what a person asks goes as ever. (2026-12-10: 41 workspaces'
// views of an account were each asked again every 10 s until the cloud's minute turned, 206 asks refused in a minute.)
// `pion/client-core/packages/core_runtime/src/account_limited_test.pion` holds the Pion core to the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { holdLanguage } from "../src/i18n.ts";
import { LIMITED_MS } from "../src/sync/limited.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import type { HttpResponse } from "../src/host.ts";
import { account, call, nowS } from "./helpers.ts";

holdLanguage();

const WORKSPACES = 60;
const VIEW = /^\/v1\/workspaces\/(w\d+)$/;

type Asked = { path: string; at: number; status: number };

/// The cloud as it counts an account's asks: 120 a minute, the minute's own (cloud/src/account.ts `charge`), refused
/// ones not counted; its other devices spent `spent` of the first minute already. `retryAfter`: whether a refusal says
/// how long to wait (to the minute's end), as the cloud does now; without it (a cloud from before), `turns`: whether
/// the minute ever turns, else the account stays turned away.
function cloudOf(host: FakeHost, spent: number, retryAfter: boolean, turns = true) {
  const asked: Asked[] = [];
  const first = Math.floor(host.nowMs() / 60_000);
  const counted = new Map<number, number>([[first, spent]]);
  const workspaces = Array.from({ length: WORKSPACES }, (_, i) => ({ id: `w${i + 1}`, name: `W${i + 1}` }));
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    const now = host.nowMs();
    const minute = turns ? Math.floor(now / 60_000) : first;
    const used = counted.get(minute) ?? 0;
    let answer: HttpResponse;
    if (used >= 120) {
      const limited = jsonResponse(429, { error: "rate_limited" });
      answer = retryAfter ? { ...limited, headers: [...limited.headers, ["retry-after", String(60 - (Math.floor(now / 1000) % 60))]] } : limited;
    } else {
      counted.set(minute, used + 1);
      const view = VIEW.exec(path);
      if (path === "/v1/me") answer = jsonResponse(200, { user: { sub: "s1" }, workspaces, invitations: [], relay_url: "https://relay.test", feedback_latest: {}, operator: false });
      else if (view) answer = jsonResponse(200, { id: view[1], stations: [] });
      else if (path === "/v1/auth/sessions") answer = jsonResponse(200, { sessions: [] });
      else answer = jsonResponse(404, { error: "not_found" });
    }
    asked.push({ path, at: now, status: answer.status });
    return answer;
  });
  return asked;
}

/// Lets time pass with the events socket kept alive (a pong well within `SOCKET_IDLE_MS`), so that no reconnect reads
/// the account again.
async function pass(host: FakeHost, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 20_000) {
    await host.time.pass(Math.min(20_000, left), 500);
    host.socketSend("/v1/events", "pong");
  }
  await host.settle();
}

const views = (asked: Asked[], from = 0) => asked.slice(from).filter((a) => VIEW.test(a.path));

test("an account turned away waits as long as the cloud said: no view is asked again before, each once after, and what a person asks still goes", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 7200)]);
  // (the minute's 100 spent by the account's other devices: 20 asks of this one go, the rest turned away)
  const asked = cloudOf(host, 100, true);
  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  try {
    await host.settle();
    const first = asked.findIndex((a) => a.status === 429);
    assert.ok(first >= 0, "turned away");
    const at = asked[first]!.at;
    const opens = at + (60 - (Math.floor(at / 1000) % 60)) * 1000;
    // Until the minute ends: no background read goes (none was on its way as the first was turned away: the background
    // goes one at a time), and no pulse every 10 s.
    await pass(host, opens - host.nowMs() - 2_000);
    assert.deepEqual(views(asked, first + 1).map((a) => [a.path, a.status]), [], "no view asked while the gate is closed");
    assert.equal(core.inner.cloudSync.limits?.until("s1"), opens, "the gate closed to the minute's end, as the cloud said");
    // A person's read goes as ever, and says what the cloud answered.
    const before = asked.length;
    const read = await core.inner.runner.run(core.inner.cloudSync.readWorkspaceNow(`w${WORKSPACES}`));
    assert.deepEqual([read, views(asked, before).map((a) => [a.path, a.status])], [false, [[`/v1/workspaces/w${WORKSPACES}`, 429]]]);
    // The minute turns: each view not read yet is asked once, and is read.
    const unread = new Set(Array.from({ length: WORKSPACES }, (_, i) => `/v1/workspaces/w${i + 1}`).filter((p) => !asked.some((a) => a.path === p && a.status === 200)));
    assert.ok(unread.size > 30, "most were turned away");
    const opened = asked.length;
    await pass(host, 10_000);
    const after = views(asked, opened);
    assert.ok(after.every((a) => a.at >= opens), "none before the gate opened");
    assert.deepEqual(after.map((a) => a.path).sort(), [...unread].sort(), "each view not read asked once");
    assert.ok(after.every((a) => a.status === 200));
    for (let i = 1; i <= WORKSPACES; i++) assert.ok(core.inner.data.shared({ topic: "workspace", workspace: `w${i}` }), `w${i} read`);
    assert.equal(core.inner.cloudSync.limits?.until("s1"), undefined, "the gate gone once open");
  } finally {
    core.close();
  }
});

test("a refusal that says nothing of how long waits 10 s, and an account signed out takes its gate with it", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a1", "r", nowS(host) + 7200)]);
  // (a cloud from before, or the account provider in its place: no `Retry-After`)
  const asked = cloudOf(host, 110, false, false);
  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui = core.connect();
  try {
    await host.settle();
    const first = asked.findIndex((a) => a.status === 429);
    assert.ok(first >= 0, "turned away");
    const at = asked[first]!.at;
    await pass(host, LIMITED_MS - 1_000);
    assert.deepEqual(views(asked, first + 1).map((a) => [a.path, a.at - at]), [], "none before 10 s");
    assert.equal(core.inner.cloudSync.limits?.until("s1"), at + LIMITED_MS);
    await pass(host, 2_000);
    const again = views(asked, first + 1);
    assert.ok(again.length > 0 && again.every((a) => a.at >= at + LIMITED_MS), "asked again at 10 s");
    // Turned away again (the minute not over): the gate closes again, and the account signs out meanwhile.
    assert.ok(core.inner.cloudSync.limits?.until("s1") !== undefined);
    core.inner.cloudSync.lockLimits?.closeFor("s1", 60_000);
    call(core, ui, 1, "auth.signOut", { account: "s1" });
    await host.settle();
    assert.equal(core.inner.cloudSync.limits?.until("s1"), undefined, "its gate gone with it");
    assert.equal(core.inner.cloudSync.lockLimits?.until("s1"), undefined, "and its locks' gate");
    const out = asked.length;
    await host.time.pass(120_000, 1_000);
    await host.settle();
    assert.deepEqual(asked.slice(out).map((a) => a.path), [], "nothing asked of the cloud after");
  } finally {
    core.close();
  }
});
