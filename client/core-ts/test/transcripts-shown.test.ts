// An agent's history (its transcript, GET /sessions/:key/timeline) is never brought onto the device by itself: not as a
// station is read or its stream goes on, not as its summary says it went further, not as a chat of its agent opens.
// It is read while something shows it (its history page, its agent's card, a chat that shows what it said in Slack
// from it), and what was read of it stays. The station's stream tells the live events of the sessions shown alone
// (`spare=1`, `open=<key>`), but while a station's rates are shown. Chats come in two layers: a station's latest and
// those with something unread first, what it catches up on (sync.ts PRIORITY_THREADS); every other only while its lane
// is idle, giving way to anything asked, or as it is opened. What is held of any stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { transcriptOf } from "../src/station/channel-kinds.ts";
import { type FakeHost, jsonResponse } from "../src/testing.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, entries, session, started, stationLater, stationReplies, status, threadView } from "./station-fixture.ts";

const S = "ws/st";
// deno-lint-ignore no-explicit-any
type J = any;

function threeSessions() {
  const b = base();
  const s1 = { ...session("k1"), transcriptLength: 1 };
  const s2 = { ...session("k2"), transcriptLength: 1 };
  const s3 = { ...session("k3"), transcriptLength: 1 };
  b["GET /sessions"] = [s1, s2, s3];
  b["GET /sessions/k1"] = { session: s1, threads: [], turns: [], jobs: [] };
  b["GET /sessions/k2"] = { session: s2, threads: [], turns: [], jobs: [] };
  b["GET /sessions/k3"] = { session: s3, threads: [], turns: [], jobs: [] };
  for (const k of ["k1", "k2", "k3"]) b[`GET /sessions/${k}/timeline?before=1000000000000000&limit=200&brief=1`] = { start: 0, end: 1, entries: [{ kind: "step", text: `${k}-0` }] };
  return b;
}

/// Every transcript read asked of the station, alone or in a batch, as its path.
const timelines = (host: FakeHost): string[] =>
  host.requests.flatMap((r) => {
    const path = r.url.replace("https://stillfail.test/admin/api", "");
    if (r.method === "POST" && path === "/batch") return (JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]).filter((g) => g.includes("/timeline"));
    return path.includes("/timeline") ? [path] : [];
  });
const streamOf = (s: { streams: { path: string; closed?: boolean }[] }) => s.streams.filter((x) => !x.closed).at(-1)!.path;

test("no_transcript_is_read_as_a_station_is_read_its_sessions_change_or_a_chat_of_its_agent_opens", async () => {
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  const values = new Map();
  try {
    await s.host.time.pass(2_000, 40);
    // Read whole as its stream opened (the lists, every chat's messages, every agent's detail): no transcript, and
    // its stream names no session to follow.
    assert.deepEqual(timelines(s.host), []);
    assert.ok(streamOf(s).endsWith("&spare=1"), streamOf(s));
    // What its stream tells of a session not shown is not taken; its summary saying it went further reads nothing.
    s.push("live", { key: "k2", type: "timeline", start: 1, entries: [{ kind: "step", text: "k2-dropped" }] });
    s.push("session", { ...session("k2"), transcriptLength: 3 });
    s.push("session", { ...session("k3"), transcriptLength: 3, process: "running" });
    await s.host.time.pass(2_000, 40);
    assert.equal(s.core.inner.data.logSpan("transcript", S, "k2"), null);
    // A still.fail chat of an agent never in Slack, Feishu, Comma or a group opens with its messages alone.
    subscribe(s.core, ui, 1, { topic: "chat", station: S, thread: 7, session: null });
    await s.host.time.pass(2_000, 40);
    apply(s.host, values);
    assert.equal(v(values, 1).messages.length, 3);
    assert.deepEqual(timelines(s.host), []);
    assert.ok(streamOf(s).endsWith("&spare=1"), streamOf(s));
    // A station's rates shown: its stream follows every session (they are every session's), and nothing more is read.
    subscribe(s.core, ui, 2, { topic: "stationRates", station: S });
    await s.host.time.pass(500, 10);
    assert.ok(!streamOf(s).includes("spare=1"), streamOf(s));
    s.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await s.host.time.pass(500, 10);
    assert.ok(streamOf(s).includes("spare=1"), streamOf(s));
    assert.deepEqual(timelines(s.host), []);
  } finally {
    s.core.close();
  }
});

test("a_history_shown_is_read_and_kept_and_no_longer_read_once_closed_then_reopened_from_what_is_kept_and_what_came_since", async () => {
  const answers = threeSessions();
  let end = 3;
  const step = (i: number) => ({ kind: "step", text: `k2-${i}` });
  const s = await started(answers, 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    stationReplies(f.host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
      const after = url.searchParams.get("after");
      const from = after !== null ? Number(after) + 1 : 0;
      return { start: from, end, entries: Array.from({ length: end - from }, (_, i) => step(from + i)) };
    });
  });
  const ui = s.core.connect();
  const k2 = { topic: "history", station: S, key: "k2" };
  const held = () => s.core.inner.data.logCount("transcript", S, "k2", 0, 100);
  try {
    await s.host.time.pass(500, 10);
    // Shown: read at once, its live events followed.
    subscribe(s.core, ui, 1, k2);
    await s.host.time.pass(500, 10);
    assert.equal(held(), 3);
    assert.ok(streamOf(s).includes("spare=1&open=k2"), streamOf(s));
    // Closed: at once (not once the page is let go of, EVICT_AFTER_MS), what its stream or summary says of it reads
    // nothing, and what was read stays. The stream that carries it goes on as it is (link.ts `covers`).
    const carrying = streamOf(s);
    s.core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await s.host.time.pass(500, 10);
    assert.equal(streamOf(s), carrying);
    const asked = timelines(s.host).length;
    end = 5;
    s.push("session", { ...session("k2"), transcriptLength: 5 });
    await s.host.time.pass(2_000, 40);
    assert.equal(timelines(s.host).length, asked, JSON.stringify(timelines(s.host).slice(asked)));
    assert.equal(held(), 3, "what was read stays on the device");
    // Shown again: what is held at once, and only what came since is read.
    subscribe(s.core, ui, 2, k2);
    await s.host.time.pass(500, 10);
    assert.deepEqual(timelines(s.host).slice(asked), ["/sessions/k2/timeline?after=2&before=1000000000000000&limit=200&brief=1"]);
    assert.equal(held(), 5);
    assert.ok(streamOf(s).includes("spare=1&open=k2"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("an_agents_card_and_history_ask_the_latest_page_once_and_load_older_pages_on_demand", async () => {
  const answers = threeSessions();
  const far = { ...session("k2"), transcriptLength: 5001 };
  answers["GET /sessions"] = [far];
  answers["GET /sessions/k2"] = { session: far, threads: [], turns: [], jobs: [] };
  const step = (i: number) => ({ kind: "step", text: `k2-${i}` });
  const s = await started(answers, 0, undefined, (f) => {
    stationReplies(f.host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
      const q = (k: string) => url.searchParams.get(k);
      const end = Math.min(Number(q("before") ?? 5001), 5001);
      // (a stretch asked whole `from`..`to`; else what comes after `after`, or the page before `before`)
      const from = q("from") !== null ? Number(q("from")) : q("after") !== null ? Number(q("after")) + 1 : Math.max(0, end - 200);
      const to = q("to") !== null ? Number(q("to")) + 1 : q("after") !== null ? Math.min(from + 200, end) : end;
      return { start: from, end: 5001, entries: Array.from({ length: Math.max(0, to - from) }, (_, i) => step(from + i)) };
    });
  });
  const ui = s.core.connect();
  try {
    await s.host.time.pass(500, 10);
    // What a history once read: its first 101 steps.
    s.core.inner.data.putItems("transcript", S, "k2", Array.from({ length: 101 }, (_, i) => [i, step(i)] as [number, unknown]));
    const asked = timelines(s.host).length;
    // Its card: its latest page alone, nothing between.
    subscribe(s.core, ui, 1, { topic: "agentCard", station: S, key: "k2" });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host).slice(asked), ["/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1"]);
    // Its history: does not automatically backfill the thousands of steps between.
    subscribe(s.core, ui, 2, { topic: "history", station: S, key: "k2" });
    await s.host.time.pass(5_000, 200);
    assert.equal(timelines(s.host).length, asked + 1);
    assert.equal(s.core.inner.data.logCount("transcript", S, "k2", 0, 5000), 301);
    // Scrolling up (`history.older`) loads the page directly before the latest window on demand.
    s.core.receive(ui, { kind: "call", id: 3, call: "history.older", params: { station: S, key: "k2" } });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host).slice(asked), [
      "/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1",
      "/sessions/k2/timeline?before=4801&limit=200&brief=1",
    ]);
    assert.equal(s.core.inner.data.logCount("transcript", S, "k2", 0, 5000), 501);
  } finally {
    s.core.close();
  }
});

test("a_session_said_at_work_is_what_a_message_sent_to_it_waited_for_though_its_live_events_are_not_told", async () => {
  const s = await started(threeSessions());
  const live: string[] = [];
  s.core.inner.sendTrace.onLive = (_station: string, session: string) => void live.push(session);
  try {
    await s.host.time.pass(500, 10);
    s.push("session", { ...session("k2"), process: "warm" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(live, []);
    s.push("session", { ...session("k2"), process: "running", running: true });
    await s.host.time.pass(500, 10);
    assert.deepEqual(live, ["k2"]);
  } finally {
    s.core.close();
  }
});

test("a_chat_of_an_agent_in_slack_reads_its_history_and_one_never_there_does_not", async () => {
  const answers = threeSessions();
  // k1's chat 7; k2 is also in a Slack thread, which shows what it said there in its own still.fail chat 8.
  const slack = { ...threadView(9, 1), surface: "slack:T1", channel: "C1", threadTs: "100.0", sessions: [{ thread: 9, session: "k2", connect: "slack1", joinedAt: 1 }] };
  const chat8 = { ...threadView(8, 2), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] };
  answers["GET /threads"] = [threadView(7, 3), chat8, slack];
  answers["GET /threads/8/entries?limit=50"] = { last: 2, entries: entries(1, 2).map((e) => ({ ...e, thread: 8 })) };
  answers["GET /threads/9/entries?limit=50"] = { last: 1, entries: entries(1, 1).map((e) => ({ ...e, thread: 9 })) };
  answers["GET /sessions/k2"] = { session: { ...session("k2"), transcriptLength: 1 }, threadIds: [8, 9], turns: [], jobs: [] };
  const s = await started(answers);
  const ui = s.core.connect();
  try {
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), []);
    // k1's chat: k1 was never elsewhere.
    subscribe(s.core, ui, 1, { topic: "chat", station: S, thread: 7, session: null });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), []);
    // k2's chat: its history is read for what it said in Slack (views.ts `#heardElsewhere`).
    subscribe(s.core, ui, 2, { topic: "chat", station: S, thread: 8, session: null });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), ["/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1"]);
    assert.ok(streamOf(s).includes("open=k2"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("a_slack_agents_page_reads_its_own_history_alone", async () => {
  const answers = base();
  const others = Array.from({ length: 20 }, (_, i) => `o${i}`);
  answers["GET /sessions"] = [...others.map((k) => ({ ...session(k), lastActiveAt: 1000 })), session("k1")];
  for (const k of others) answers[`GET /sessions/${k}`] = { session: session(k), threads: [], turns: [], jobs: [] };
  answers["GET /threads"] = [];
  answers["GET /chats?shared=1"] = [];
  const prompt = `<message via="slack" connect="c1" you="Bot (<@UB>)" thread="C1/100.0" from="Ann (U1)" ts="100.0">\nhello there\n</message>`;
  answers["GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"] = { start: 0, end: 1, entries: [{ at: "2026-11-11T08:00:00.000Z", kind: "user", text: prompt }] };
  const s = await started(answers);
  try {
    const ui = s.core.connect();
    const values = new Map();
    subscribe(s.core, ui, 2, { topic: "chat", station: S, session: "k1" });
    await s.host.time.pass(2_000, 40);
    apply(s.host, values);
    assert.deepEqual(v(values, 2)?.elsewhere?.map((e: J) => e.text), ["hello there"]);
    assert.deepEqual(timelines(s.host), ["/sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"], "none of the other agents' histories");
  } finally {
    s.core.close();
  }
});

/// A station of 25 chats read (25 the latest, 1 the oldest) and one older still with something unread (26), each of
/// two messages; and 22 agents, k0 at work last.
function manyChats(): J {
  const answers: J = base();
  const read = Array.from({ length: 25 }, (_, i) => threadView(i + 1, 2));
  const unread = { ...threadView(26, 2, 1, 1), createdAt: 0, lastMessage: { ...threadView(26, 2).lastMessage, createdAt: 0 } };
  answers["GET /threads"] = [...read, unread];
  for (let id = 1; id <= 26; id++) answers[`GET /threads/${id}/entries?limit=50`] = { last: 2, entries: entries(1, 2).map((e) => ({ ...e, thread: id })) };
  const sessions = Array.from({ length: 22 }, (_, i) => ({ ...session(`k${i}`), lastActiveAt: 1000 - i }));
  answers["GET /sessions"] = sessions;
  for (const s of sessions) answers[`GET /sessions/${s.key}`] = { session: s, threads: [], turns: [], jobs: [] };
  return answers;
}
const batchGets = (host: FakeHost): string[][] => host.requests.filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch")).map((r) => JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]);
const threadsOf = (gets: string[]) => gets.flatMap((g) => /^\/threads\/(\d+)\//.exec(g)?.[1] ?? []).map(Number);

test("the_latest_chats_and_those_unread_come_first_the_rest_once_the_lane_is_idle_and_no_transcript", async () => {
  const s = await started(manyChats());
  try {
    await s.host.time.pass(2_000, 40);
    const all = batchGets(s.host).flat();
    const at = all.findIndex((g) => g.startsWith("/threads/5/"));
    const [first, rest] = [all.slice(0, at), all.slice(at)];
    // First: the 20 latest chats and the old one unread, then the 20 agents at work last.
    assert.deepEqual(threadsOf(first), [25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 26]);
    assert.deepEqual(first.slice(21).map((g) => g.split("?")[0]), Array.from({ length: 20 }, (_, i) => `/sessions/k${i}`));
    // Then, the lane idle, the rest: chats 5 to 1, and the two agents left.
    assert.deepEqual(threadsOf(rest), [5, 4, 3, 2, 1]);
    assert.deepEqual(rest.slice(5).map((g) => g.split("?")[0]), ["/sessions/k20", "/sessions/k21"]);
    const data = s.core.inner.data;
    assert.ok(Array.from({ length: 26 }, (_, i) => data.logNumbers("entry", S, String(i + 1)).length).every((n) => n === 2));
    assert.deepEqual(timelines(s.host), []);
  } finally {
    s.core.close();
  }
});

test("the_rest_brought_while_the_lane_is_idle_holds_no_catching_up_back_gives_way_to_anything_asked_and_goes_on_after_it", async () => {
  let held = true;
  let asked = 0;
  const s = await started(manyChats(), 0, undefined, (f) => {
    stationLater(f.host, (req) => {
      if (!req.url.endsWith("/admin/api/batch") || !new TextDecoder().decode(req.body!).includes("/threads/5/")) return undefined;
      asked++;
      // The first asking of the rest hangs (a slow link) till something else is asked of the lane.
      return held ? new Promise<never>(() => {}) : undefined;
    });
  });
  try {
    await s.host.time.pass(2_000, 40);
    assert.equal(asked, 1);
    // What is caught up on is over, the rest still under way: it holds nothing back (正在同步 ends).
    assert.equal(s.core.inner.stations.link(S)?.catching ?? null, null);
    // A person's request: the rest gives way at once, and is not asked again meanwhile.
    held = false;
    const done = s.core.inner.scheduler.foregroundBegin(S);
    await s.host.time.pass(2_000, 40);
    assert.equal(asked, 1);
    assert.equal(s.core.inner.data.logNumbers("entry", S, "5").length, 0);
    // Over: asked again from where it was, and brought.
    done();
    await s.host.time.pass(2_000, 40);
    assert.equal(asked, 2);
    assert.ok([1, 2, 3, 4, 5].every((id) => s.core.inner.data.logNumbers("entry", S, String(id)).length === 2));
    assert.deepEqual(timelines(s.host), []);
  } finally {
    s.core.close();
  }
});

test("a_chat_pinned_to_the_top_comes_first_whenever_it_was_said_in", async () => {
  const answers = manyChats();
  // (the station's one chat row, of chat 2, pinned)
  answers["GET /chats?shared=1"] = [{ ...(answers["GET /chats?shared=1"] as J[])[0], thread: 2 }];
  answers["GET /chats?marks=1"] = { ...answers["GET /chats?marks=1"], pins: { k1: 9 } };
  const s = await started(answers);
  try {
    await s.host.time.pass(2_000, 40);
    const all = batchGets(s.host).flat();
    const at = all.findIndex((g) => g.startsWith("/sessions/"));
    assert.ok(threadsOf(all.slice(0, at)).includes(2), JSON.stringify(threadsOf(all)));
    assert.deepEqual(threadsOf(all.slice(at)), [5, 4, 3, 1]);
  } finally {
    s.core.close();
  }
});

test("the_rest_waits_for_what_is_caught_up_on_though_its_first_batch_is_asked_again_after_a_failure", async () => {
  let failed = 0;
  const s = await started(manyChats(), 0, undefined, (f) => {
    stationLater(f.host, (req) => {
      if (failed > 0 || !req.url.endsWith("/admin/api/batch") || !new TextDecoder().decode(req.body!).includes("/threads/25/")) return undefined;
      failed++;
      return Promise.resolve(jsonResponse(502, { error: "bad gateway" }));
    });
  });
  try {
    // The first batch failed, asked again after a while: meanwhile the lane is empty, and the rest is not asked.
    await s.host.time.pass(300, 10);
    assert.equal(failed, 1);
    assert.deepEqual(batchGets(s.host).filter((b) => b.some((g) => g.startsWith("/threads/5/"))), []);
    await s.host.time.pass(10_000, 200);
    assert.ok(Array.from({ length: 26 }, (_, i) => s.core.inner.data.logNumbers("entry", S, String(i + 1)).length).every((n) => n === 2));
    assert.equal(s.core.inner.stations.link(S)?.catching ?? null, null);
  } finally {
    s.core.close();
  }
});

test("an_agents_card_reads_a_hole_its_stream_left_in_its_latest_page_and_nothing_before_it", async () => {
  const answers = threeSessions();
  const far = { ...session("k2"), transcriptLength: 5001 };
  answers["GET /sessions"] = [far];
  answers["GET /sessions/k2"] = { session: far, threads: [], turns: [], jobs: [] };
  const step = (i: number) => ({ kind: "step", text: `k2-${i}` });
  const s = await started(answers, 0, undefined, (f) => {
    stationReplies(f.host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
      const q = (k: string) => url.searchParams.get(k);
      const from = q("from") !== null ? Number(q("from")) : q("after") !== null ? Number(q("after")) + 1 : 4801;
      const to = q("to") !== null ? Number(q("to")) + 1 : 5001;
      return { start: from, end: 5001, entries: Array.from({ length: Math.max(0, to - from) }, (_, i) => step(from + i)) };
    });
  });
  const ui = s.core.connect();
  try {
    await s.host.time.pass(500, 10);
    subscribe(s.core, ui, 1, { topic: "agentCard", station: S, key: "k2" });
    await s.host.time.pass(1_000, 20);
    assert.equal(s.core.inner.data.logSpan("transcript", S, "k2")?.max, 5000);
    const asked = timelines(s.host).length;
    // Its stream comes back past 5001: told 5002 alone.
    s.push("live", { key: "k2", type: "timeline", start: 5002, entries: [step(5002)] });
    await s.host.time.pass(1_000, 20);
    assert.equal(s.core.inner.data.logCount("transcript", S, "k2", 5001, 5001), 1, "the hole in its latest page is read");
    assert.ok(timelines(s.host).slice(asked).every((p) => !p.includes("before=4801") && !p.includes("from=4") && !p.includes("from=3")), JSON.stringify(timelines(s.host).slice(asked)));
    assert.equal(s.core.inner.data.logSpan("transcript", S, "k2")?.min, 4801, "nothing before its latest page");
  } finally {
    s.core.close();
  }
});

test("a_chat_not_brought_yet_is_read_as_it_opens_and_an_agents_detail_as_it_shows", async () => {
  let held = true;
  const s = await started(manyChats(), 0, undefined, (f) => {
    // (the rest never comes on its own here)
    stationLater(f.host, (req) => (held && req.url.endsWith("/admin/api/batch") && new TextDecoder().decode(req.body!).includes("/threads/5/") ? new Promise<never>(() => {}) : undefined));
  });
  try {
    await s.host.time.pass(2_000, 40);
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "thread", station: S, thread: 3 });
    subscribe(s.core, ui, 2, { topic: "session", station: S, key: "k21" });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(s.core.inner.data.logNumbers("entry", S, "3"), [1, 2]);
    assert.ok(s.core.inner.data.get({ topic: "session", station: S, key: "k21" }) !== undefined);
    held = false;
  } finally {
    s.core.close();
  }
});

for (const [name, keep, replacement] of [
  ["replaces two items without changing the length", 1, ["new middle", "new last"]],
  ["cuts the last item", 2, []],
  ["cuts the whole transcript", 0, []],
] as const) {
  test(`opening a history after the station ${name} while it was not shown`, async () => {
    const original = ["first", "old middle", "old last"];
    const steps = (texts: readonly string[]) => texts.map((text) => ({ kind: "step", text }));
    let timeline = steps(original);
    let reads = 0;
    const s = await started(threeSessions(), 0, undefined, (f) => {
      f.gate.marks = true;
      f.gate.resumes = true;
      stationReplies(f.host, (req) => {
        const url = new URL(req.url);
        if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
        reads++;
        const after = url.searchParams.get("after");
        const from = after !== null ? Number(after) + 1 : Number(url.searchParams.get("from") ?? 0);
        return { start: from, end: timeline.length, entries: timeline.slice(from) };
      });
    });
    const ui = s.core.connect();
    const held = () => [...s.core.inner.data.logRange("transcript", S, "k2", 0, 2).values()];
    try {
      // Its history shown: read, and kept.
      subscribe(s.core, ui, 3, { topic: "history", station: S, key: "k2" });
      await s.host.time.pass(500, 10);
      assert.deepEqual(held(), steps(original));
      s.core.inner.data.raiseTranscript(S, "k2", original.length);
      const pending = s.core.inner.stations.channels.batched(transcriptOf(S, "k2"));
      assert.ok(pending);
      assert.match(pending.path, /after=2/);
      // Its history no longer shown (its card let go): what the station tells of it is not taken.
      s.core.receive(ui, { kind: "unsubscribe", id: 3, unsubscribe: true });
      await s.host.time.pass(500, 10);
      const before = reads;
      timeline = steps([...original.slice(0, keep), ...replacement]);
      s.push("live", { key: "k2", type: "timeline", start: keep, entries: steps(replacement) });
      await s.host.time.pass(500, 10);
      assert.equal(reads, before, "spared transcripts do not make a network request");
      const cached = held();
      assert.deepEqual(cached, steps(original.slice(0, cached.length)), "new items wait until open");
      subscribe(s.core, ui, 2, { topic: "history", station: S, key: "k2" });
      await s.host.time.pass(2_000, 40);
      assert.deepEqual(held(), timeline);
      pending.took({ _tag: "Success", success: { start: 3, end: 4, entries: steps(["outdated reply"]) } });
      assert.deepEqual([...s.core.inner.data.logRange("transcript", S, "k2", 0, 3).values()], timeline);
    } finally {
      s.core.close();
    }
  });
}

// A session's steps keep coming while its transcript is not taken here (spared on cellular while its stream follows
// every session, as with stationRates in use; or let go for room). What is held stays where it was, so the steps that
// ended were never let go: its history, opened, showed a column of 正在思考… under 已到会话开头 and none of its entries.
test("steps_ended_while_a_transcript_is_not_taken_are_let_go_and_its_history_shows_them_only_once_it_holds_where_they_go_on_from", async () => {
  const answers = threeSessions();
  let reads = 0;
  let answering = false;
  const s = await started(answers, 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    stationReplies(f.host, (req) => {
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (!path.startsWith("/sessions/k2/timeline")) return undefined;
      // Its reads fail till it answers: it is read again while shown.
      reads++;
      if (!answering) return status(502, { error: "坏了" });
      return { start: 0, end: 22, entries: Array.from({ length: 22 }, (_, i) => ({ kind: "step", text: `k2-${i}` })) };
    });
  });
  const ui = s.core.connect();
  const k2 = { topic: "live", station: S, key: "k2" };
  const view = () => s.core.inner.stations.link(S)?.lives.get("k2");
  const live = () => (s.core.inner.stationTopics.compute(k2) as any).ok;
  try {
    await s.host.time.pass(500, 10);
    // stationRates: its stream follows every session, k2's steps too, while k2's transcript is spared.
    subscribe(s.core, ui, 12, { topic: "stationRates", station: S });
    await s.host.time.pass(500, 10);
    assert.ok(!s.streams.at(-1)!.path.includes("spare=1"), s.streams.at(-1)!.path);
    const push = (m: unknown) => s.push("live", { key: "k2", ...(m as object) });
    push({ type: "timeline", start: 1, entries: [], usage: {} });
    push({ type: "steps", steps: [], phase: null });
    // Ten model calls, each thinking and then a call, as the station tells them; their entries are not taken here.
    for (let i = 0; i < 10; i++) {
      push({ type: "step", event: { kind: "start", id: `said:${i}/thinking`, step: "thinking" } });
      push({ type: "step", event: { kind: "end", id: `said:${i}/thinking` } });
      push({ type: "step", event: { kind: "start", id: `call:${i}`, step: "tool", tool: "Bash", input: "ls" } });
      push({ type: "step", event: { kind: "end", id: `call:${i}` } });
      push({ type: "timeline", start: 1 + 2 * i, entries: [{ kind: "step", text: `t${i}` }, { kind: "step", text: `c${i}` }], usage: {} });
    }
    push({ type: "step", event: { kind: "start", id: "said:10/thinking", step: "thinking" } });
    push({ type: "step", event: { kind: "phase", phase: "responding" } });
    await s.host.time.pass(500, 10);
    assert.ok((s.core.inner.data.logSpan("transcript", S, "k2")?.max ?? 0) < 1, "its entries are not taken while spared");
    assert.deepEqual(view()?.steps.map((st: any) => st.id), ["said:10/thinking"], "what ended is let go: its entries come with the read that shows them");

    // Opened, its latest entries' read fails: what is held is behind where the steps go on from, so none is shown, and
    // nothing says it is all there is.
    subscribe(s.core, ui, 13, k2);
    await s.host.time.pass(200, 10);
    let x = live();
    assert.ok(reads >= 1);
    assert.deepEqual([x.loaded, x.steps, x.failed], [false, [], "坏了"]);
    assert.ok(x.timeline.length < 2, "none of what came while spared is held");
    assert.equal(x.phase, null, "nothing goes on from nothing held");

    // Read again: what is held reaches where its stream said it goes, and the step in flight goes on after it.
    answering = true;
    await s.host.time.pass(60_000, 500);
    x = live();
    assert.equal(x.loaded, true);
    assert.equal(x.timeline.length, 22);
    assert.deepEqual(x.steps.map((st: any) => st.id), ["said:10/thinking"]);
  } finally {
    s.core.close();
  }
});


test("a_transcript_shown_is_asked_once_its_first_value_is_out_and_not_once_it_is_let_go_of_before_that", async () => {
  // A chat's `live` took 741-1,041 ms of the core as it opened, bringing its transcript and opening the stream again
  // before the chat's first value went out (2026-12-04): both wait till what pages wait for is out (store.ts
  // `answered`), and a page left before that asks nothing.
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  const values = new Map();
  try {
    await s.host.time.pass(500, 10);
    const asked = timelines(s.host).length;
    // Shown and left in the same turn: neither read nor followed.
    subscribe(s.core, ui, 1, { topic: "live", station: S, key: "k1" });
    s.core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host).slice(asked), []);
    assert.ok(!streamOf(s).includes("open=k1"), streamOf(s));
    // Shown: its first value goes out, then it is read and followed.
    subscribe(s.core, ui, 2, { topic: "live", station: S, key: "k2" });
    assert.deepEqual(timelines(s.host).slice(asked), [], "nothing asked as it is subscribed");
    await s.host.time.pass(500, 10);
    apply(s.host, values);
    assert.ok(values.has(2), "its first value went out");
    assert.deepEqual(timelines(s.host).slice(asked), ["/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1"]);
    assert.ok(streamOf(s).includes("open=k2"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("going_out_of_a_chat_into_another_and_back_opens_no_stream_for_one_carried_already", async () => {
  // A stream opened again each time a chat was entered or left (a phone's 150 of 387 reopenings a day): one let go of
  // stays on the stream, and the few asked last are asked again with a new one (link.ts `covers`, `OPEN_KEPT`).
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  const opened = () => s.streams.length;
  try {
    await s.host.time.pass(500, 10);
    subscribe(s.core, ui, 1, { topic: "live", station: S, key: "k1" });
    await s.host.time.pass(500, 10);
    assert.ok(streamOf(s).includes("open=k1"), streamOf(s));
    const intoA = opened();
    s.core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await s.host.time.pass(500, 10);
    assert.equal(opened(), intoA, "leaving A opens nothing");
    subscribe(s.core, ui, 2, { topic: "live", station: S, key: "k2" });
    await s.host.time.pass(500, 10);
    assert.equal(opened(), intoA + 1, "B, never carried, opens one");
    assert.ok(streamOf(s).includes("open=k1") && streamOf(s).includes("open=k2"), streamOf(s));
    s.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    subscribe(s.core, ui, 3, { topic: "live", station: S, key: "k1" });
    await s.host.time.pass(500, 10);
    assert.equal(opened(), intoA + 1, "back into A opens nothing");
  } finally {
    s.core.close();
  }
});

test("what_a_stream_is_wanted_for_changing_while_it_opens_begins_it_never_again_and_is_taken_over_once_as_it_opens", async () => {
  // Every station's stream begun again for each switch of the bar while it opened (link.ts `openEvents`): one opening
  // goes on opening, and is taken over once, as it opens, by one asking as it is wanted then.
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    f.gate.stream = "held";
  });
  const ui = s.core.connect();
  try {
    const asked = s.gate.asked;
    assert.ok(asked >= 1, "its stream asked");
    for (const [id, key] of [[1, "k1"], [2, "k2"], [3, "k3"]] as const) {
      subscribe(s.core, ui, id, { topic: "live", station: S, key });
      await s.host.time.pass(100, 5);
    }
    assert.equal(s.gate.asked, asked, "none begun again while it opens");
    s.gate.stream = "open";
    await s.host.time.pass(1000, 20);
    assert.equal(s.gate.asked, asked + 1, "taken over once as it opened");
    assert.ok(streamOf(s).includes("open=k3"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("a_stream_that_could_not_open_is_tried_again_asking_as_it_is_wanted_now", async () => {
  // A change made while a stream opened was kept for when it opened: one that could not open was tried again asking
  // for what it was wanted for before the change.
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    f.gate.stream = "held";
  });
  const ui = s.core.connect();
  try {
    subscribe(s.core, ui, 1, { topic: "live", station: S, key: "k1" });
    await s.host.time.pass(100, 5);
    const asked = s.gate.asked;
    s.gate.stream = "fail";
    await s.host.time.pass(200, 5);
    s.gate.stream = "open";
    await s.host.time.pass(30_000, 60);
    assert.ok(s.gate.asked > asked, "tried again");
    assert.ok(s.streams.length > 0 && s.streams[0].path.includes("open=k1"), "the try asked for k1: " + s.streams.map((x) => x.path).join(" ; "));
  } finally {
    s.core.close();
  }
});

const alive = (s: { streams: { path: string; closed?: boolean }[] }) => s.streams.filter((x) => !x.closed).map((x) => x.path);
// (a host reading held: a meter let go of asks for none, `topics.ts` `needInitialHost`)
const HOST = { hostname: "studio", os: "macOS 26", arch: "arm64", cpus: 8, cpuModel: "M4", load: 0.2, uptimeSec: 100, memory: { totalBytes: 1024, usedBytes: 512, swapUsedBytes: null }, disk: { path: "/", totalBytes: 1024, freeBytes: 512 }, stationRssBytes: 10, checkedAt: 1 };

test("a_try_after_a_failed_open_asks_as_it_is_wanted_at_the_try_after_a_change_undone_while_it_opened", async () => {
  // What a change made while a stream opened was kept as a snapshot (`wantsNext`): a change undone meanwhile left it
  // standing, and the try after a failed open asked for it. A stream taking over for the host meter shown (`host=1`):
  // the meter left and shown again while it opened, then the open failed: the try asked without `host=1`, and nothing
  // looked again as it opened.
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  try {
    await s.host.time.pass(1000, 20);
    s.push("host", HOST);
    await s.host.time.pass(100, 5);
    assert.ok(!streamOf(s).includes("host=1"), streamOf(s));
    s.gate.stream = "held";
    subscribe(s.core, ui, 9, { topic: "host", station: S });
    await s.host.time.pass(100, 5);
    const asked = s.gate.asked;
    s.core.receive(ui, { kind: "unsubscribe", id: 9, unsubscribe: true });
    await s.host.time.pass(100, 5);
    subscribe(s.core, ui, 10, { topic: "host", station: S });
    await s.host.time.pass(100, 5);
    s.gate.stream = "fail";
    await s.host.time.pass(200, 5);
    s.gate.stream = "open";
    await s.host.time.pass(30_000, 60);
    const open = alive(s);
    assert.equal(open.length, 1, open.join(" ; "));
    assert.ok(open[0].includes("host=1"), "the host meter shown has its samples: " + open[0]);
    assert.equal(s.gate.asked, asked + 1, "one try after the failed one, asking as it is wanted then");
  } finally {
    s.core.close();
  }
});

test("a_try_after_a_failed_open_asks_for_nothing_no_longer_wanted_after_a_change_undone_while_it_opened", async () => {
  // The other way: a stream taking over for the meter let go of; the meter shown and let go of again while it opened,
  // then the open failed: the try asked `host=1`, and the stream kept it with no one looking.
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  try {
    subscribe(s.core, ui, 9, { topic: "host", station: S });
    await s.host.time.pass(1000, 20);
    s.push("host", HOST);
    await s.host.time.pass(100, 5);
    assert.ok(streamOf(s).includes("host=1"), streamOf(s));
    s.gate.stream = "held";
    s.core.receive(ui, { kind: "unsubscribe", id: 9, unsubscribe: true });
    await s.host.time.pass(100, 5);
    const asked = s.gate.asked;
    subscribe(s.core, ui, 10, { topic: "host", station: S });
    await s.host.time.pass(100, 5);
    s.core.receive(ui, { kind: "unsubscribe", id: 10, unsubscribe: true });
    await s.host.time.pass(100, 5);
    s.gate.stream = "fail";
    await s.host.time.pass(200, 5);
    s.gate.stream = "open";
    await s.host.time.pass(30_000, 60);
    const open = alive(s);
    assert.equal(open.length, 1, open.join(" ; "));
    assert.ok(!open[0].includes("host=1"), "no host samples asked with no one looking: " + open[0]);
    assert.equal(s.gate.asked, asked + 1, "one try after the failed one, asking as it is wanted then");
  } finally {
    s.core.close();
  }
});

test("stream wants keep every shown session beyond the recent limit, and distinguish rates from an empty spare list", async () => {
  const s = await started(threeSessions());
  const sync = s.core.inner.stations;
  const keys = Array.from({ length: 21 }, (_, i) => "key" + i);
  const ask = async (open: string[], rates: boolean) => {
    sync.wanted = () => ({ host: false, logs: [], open, rates });
    sync.openEvents(S, false);
    await s.host.time.pass(500, 20);
    return new URL(streamOf(s), "https://example.com").searchParams;
  };
  try {
    await s.host.time.pass(2_000, 40);
    const carried = await ask([...keys, keys[0]], false);
    assert.deepEqual(carried.getAll("open"), [...keys].sort());
    const count = s.streams.length;
    await ask([...keys].reverse(), false);
    await ask([], false);
    assert.equal(s.streams.length, count);
    assert.equal((await ask([], true)).has("spare"), false);
    const again = await ask([], false);
    assert.equal(again.get("spare"), "1");
    assert.equal(again.getAll("open").length, 4);
    assert.deepEqual(carried.getAll("open"), [...keys].sort());
  } finally {
    s.core.close();
  }
});
