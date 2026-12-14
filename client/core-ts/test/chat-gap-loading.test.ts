// A chat kept to its end whose device holds an entry past a gap (39 missed in a stream's handover, 40 come): its
// window is not at its end (`end` false, the chat's `newer`), the gap is read by itself, and `chat.newer` /
// `chat.latest` read it rather than answering that there is nothing to read; a station that has not got it is not
// asked again and again (topics.ts #thread, #mendGap, newer, latest; Pion `cc_chat_gap.pion`).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HttpResponse } from "../src/host-of.ts";
import { jsonResponse } from "../src/testing.ts";
import { apply as applyOps } from "../src/delta.ts";
import { call, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { base, entries, started, stationLater, threadView } from "./station-fixture.ts";

const ST = "ws/st";

/// A device holding 1..38 of chat 7 (read to its end), its station holding `has` of what it has said (38 at first, 40
/// once `missed`); reads asked after `missed` wait to be let go where `hold`.
/// `serve`: which entries a read of query `q` answers with (`has` alone otherwise); `holdOnce`: the first read of that query
/// waits to be let go, then answers none; `lastAtOpen`: the chat's last (and read) as it opens, its station's too;
/// `holdIf`: reads of these queries wait (`held` says which each in `waiting` is); `read`: the chat read to there as it
/// opens, the rest unread.
async function gapped(has: (n: number) => boolean, opts: { hold?: boolean; fail?: number; holdIf?: (q: string) => boolean; threadOnly?: boolean; serve?: (q: string, n: number) => boolean; holdOnce?: string; lastAtOpen?: number; read?: number } = {}) {
  const answers = base();
  answers["GET /threads"] = [threadView(7, 38)];
  answers["GET /threads/7/entries?limit=50"] = { last: 38, entries: entries(1, 38) };
  const state = { setup: true, top: 38, hold: false, fail: opts.fail ?? 0 };
  const asked: string[] = [];
  const all: string[] = [];
  const waiting: (() => void)[] = [];
  const held: string[] = [];
  const s = await started(answers, 0, undefined, (f) => {
    stationLater(f.host, (req) => {
      if (!req.url.includes("/threads/7/entries?") || state.setup) return undefined;
      const q = new URL(req.url).searchParams;
      const query = new URL(req.url).search.slice(1);
      asked.push(query);
      all.push(query);
      const answer = (): HttpResponse => {
        const from = q.has("from") ? Number(q.get("from")) : q.has("after") ? Number(q.get("after")) + 1 : 1;
        const to = Math.min(q.has("to") ? Number(q.get("to")) : state.top, state.top);
        return jsonResponse(200, { last: state.top, entries: to < from ? [] : entries(from, to).filter((e) => (opts.serve ? opts.serve(query, e.n) : has(e.n))) });
      };
      if (opts.holdOnce === query && all.filter((a) => a === query).length === 1) {
        held.push(query);
        return new Promise((resolve) => waiting.push(() => resolve(jsonResponse(200, { last: state.top, entries: [] }))));
      }
      if (state.top === 40 && state.fail > 0) {
        state.fail--;
        return Promise.resolve(jsonResponse(503, { error: "busy" }));
      }
      if (state.hold || opts.holdIf?.(query)) {
        held.push(query);
        return new Promise((resolve) => waiting.push(() => resolve(answer())));
      }
      return Promise.resolve(answer());
    });
  });
  await s.host.time.pass(1000, 50);
  state.setup = false;
  // (its station's list says it so too, as a stream opened again reads it)
  if (opts.lastAtOpen !== undefined) {
    state.top = opts.lastAtOpen;
    answers["GET /threads"] = [threadView(7, opts.lastAtOpen)];
  }
  const last = opts.lastAtOpen ?? 38;
  s.core.inner.data.putThread(ST, threadView(7, last, opts.read ?? last, last - (opts.read ?? last)));
  s.core.inner.data.putItems("entry", ST, "7", entries(1, 38).map((e): [number, unknown] => [e.n, e]));
  await run(s.core.inner.data.written);
  const core = s.core;
  s.host.takeEmitted();
  const ui = core.connect();
  const values = new Map();
  call(core, ui, 9, "chat.window", { station: ST, thread: 7, rows: 20 });
  if (!opts.threadOnly) subscribe(core, ui, 1, { topic: "chat", station: ST, thread: 7, session: null });
  subscribe(core, ui, 2, { topic: "thread", station: ST, thread: 7 });
  await s.host.time.pass(1000, 10);
  asked.length = 0;
  /// What came since, applied: topics' values kept, calls' answers by id.
  const said = new Map<number, Record<string, unknown>>();
  const pull = () => {
    for (const [, message] of s.host.takeEmitted()) {
      const m = message as Record<string, unknown>;
      if ("ok" in m || "error" in m) said.set(m.id as number, m);
      else if ("value" in m) values.set(m.id as number, m.value);
      else if ("delta" in m && values.has(m.id as number)) values.set(m.id as number, applyOps(values.get(m.id as number), m.delta as never));
    }
  };
  const answer = (id: number) => {
    pull();
    return said.get(id);
  };
  const shown = () => {
    pull();
    return { chat: v(values, 1), thread: v(values, 2) };
  };
  /// 40 come, 39 missed (as a stream's handover leaves it).
  const missed = async () => {
    state.top = 40;
    state.hold = opts.hold === true;
    core.inner.data.putItems("entry", ST, "7", [[40, entries(40, 40)[0]]]);
    await run(core.inner.data.written);
    await s.host.time.pass(500, 10);
  };
  return { ...s, core, ui, asked, all, waiting, held, shown, missed, state, values, answer, pull };
}

const seqs = (chat: { messages: { seq: number }[] } | undefined) => chat?.messages.map((m) => m.seq) ?? [];

test("a_gap_in_a_chat_kept_to_its_end_is_not_its_end_and_is_read_by_itself", async () => {
  const r = await gapped(() => true, { hold: true });
  try {
    assert.equal(r.shown().thread.end, true, "at its end");
    assert.deepEqual(r.asked, []);
    await r.missed();
    const held = r.shown();
    assert.equal(held.thread.end, false, "a gap: not at its end");
    assert.equal(held.chat.newer, true, "the chat says more comes after");
    assert.ok(!seqs(held.chat).includes(40), "not shown past the gap");
    assert.deepEqual(r.asked, ["from=39&to=40"], "the gap read by itself");
    r.waiting.shift()!();
    await r.host.time.pass(500, 10);
    const mended = r.shown();
    assert.equal(mended.thread.end, true, "mended: at its end");
    assert.equal(mended.chat.newer, false);
    assert.deepEqual(seqs(mended.chat).slice(-2), [39, 40]);
  } finally {
    r.core.close();
  }
});

test("chat_newer_and_chat_latest_read_the_gap_of_a_window_kept_to_its_end", async () => {
  const station = { has39: false };
  const r = await gapped((n) => n !== 39 || station.has39);
  try {
    await r.missed();
    assert.deepEqual(r.asked, ["from=39&to=40"], "read by itself, not had");
    assert.equal(r.shown().thread.end, false);
    // (newer: the station answered that very ask without it, said so again, not asked of it again)
    call(r.core, r.ui, 5, "chat.newer", { station: ST, thread: 7 });
    await r.host.time.pass(300, 10);
    assert.equal(r.asked.length, 1, `newer asked nothing: ${r.asked.join(" ")}`);
    assert.equal((r.answer(5) as { error?: { code?: string } } | undefined)?.error?.code, "bad_response");
    // (latest, asked by the reader, reads it again: the station has it now)
    station.has39 = true;
    call(r.core, r.ui, 6, "chat.latest", { station: ST, thread: 7 });
    await r.host.time.pass(500, 10);
    assert.equal(r.asked.length, 2, `latest read: ${r.asked.join(" ")}`);
    assert.equal(r.asked[1], "from=1&to=40", "its latest page whole");
    const after = r.shown();
    assert.equal(after.thread.end, true, "at its end");
    assert.ok(seqs(after.chat).includes(39), "39 shown");
  } finally {
    r.core.close();
  }
});

test("a_gap_its_station_has_not_got_is_not_asked_again_and_again", async () => {
  const r = await gapped((n) => n !== 39);
  try {
    await r.missed();
    await r.host.time.pass(1000, 10);
    assert.deepEqual(r.asked, ["from=39&to=40"]);
    for (let i = 0; i < 5; i++) {
      r.core.inner.store.invalidate({ topic: "thread", station: ST, thread: 7 });
      await r.host.time.pass(1000, 10);
    }
    assert.deepEqual(r.asked, ["from=39&to=40"], "asked once");
    assert.equal(r.shown().thread.end, false, "still short of 40");
  } finally {
    r.core.close();
  }
});

test("a_gap_read_that_failed_is_asked_again_after_its_backoff", async () => {
  const r = await gapped(() => true, { fail: 1 });
  try {
    await r.missed();
    assert.deepEqual(r.asked, ["from=39&to=40"], "asked, failed");
    assert.equal(r.shown().thread.end, false);
    await r.host.time.pass(5000, 100);
    assert.deepEqual(r.asked, ["from=39&to=40", "from=39&to=40"], "asked again after its backoff");
    assert.equal(r.shown().thread.end, true, "mended");
  } finally {
    r.core.close();
  }
});

test("a_gap_its_station_had_not_is_asked_again_as_its_stream_opens_again", async () => {
  const station = { has39: false };
  const r = await gapped((n) => n !== 39 || station.has39);
  try {
    await r.missed();
    assert.deepEqual(r.asked, ["from=39&to=40"]);
    await r.host.time.pass(5000, 100);
    assert.deepEqual(r.asked, ["from=39&to=40"], "not asked again on the same stream");
    station.has39 = true;
    // (its stream ends and opens again, nothing else said: asked again)
    r.end();
    await r.host.time.pass(20_000, 100);
    // (asked again as the stream opened again: by its own read, or the sync's of what the station holds past it)
    assert.ok(r.asked.length >= 2, `asked again on the stream opened again: ${r.asked.join(" ")}`);
    assert.equal(r.shown().thread.end, true, "had at last");
  } finally {
    r.core.close();
  }
});

test("a_gap_read_let_go_of_with_its_topic_is_let_go_of_at_once_and_the_one_opened_after_asks_its_own", async () => {
  const r = await gapped(() => true, { hold: true, threadOnly: true });
  try {
    await r.missed();
    assert.deepEqual(r.asked, ["from=39&to=40"]);
    // (no one shows it a moment, far short of its topic let go of: its read let go of all the same)
    r.core.receive(r.ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await r.host.time.pass(1000, 100);
    subscribe(r.core, r.ui, 3, { topic: "thread", station: ST, thread: 7 });
    await r.host.time.pass(200, 10);
    // (its own asked at once, not held behind the one let go of, which is still not answered)
    assert.deepEqual(r.asked, ["from=39&to=40", "from=39&to=40"], "asked again at once");
    r.waiting[1]!();
    await r.host.time.pass(200, 10);
    r.pull();
    assert.equal(v(r.values, 3).end, true, "the one opened after at its end");
    // (the old answer, come late, breaks nothing)
    r.waiting[0]!();
    await r.host.time.pass(200, 10);
    r.pull();
    assert.equal(v(r.values, 3).end, true);
  } finally {
    r.core.close();
  }
});

test("around_the_entry_after_a_gap_is_found_there_as_pion_finds_it", async () => {
  const r = await gapped((n) => n !== 39);
  try {
    await r.missed();
    call(r.core, r.ui, 6, "chat.around", { station: ST, thread: 7, seq: 40 });
    await r.host.time.pass(300, 10);
    const said = r.answer(6);
    assert.deepEqual((said as { ok?: unknown } | undefined)?.ok, { seq: 40 }, `around 40: ${JSON.stringify(said)}`);
    r.core.inner.store.invalidate({ topic: "thread", station: ST, thread: 7 });
    await r.host.time.pass(100, 10);
    const thread = r.shown().thread;
    assert.deepEqual([thread.first, thread.last], [40, 40], "the window about it");
  } finally {
    r.core.close();
  }
});

test("chat_newer_does_not_ask_what_the_gap_read_asks_already", async () => {
  const r = await gapped(() => true, { hold: true });
  try {
    await r.missed();
    assert.deepEqual(r.asked, ["from=39&to=40"]);
    call(r.core, r.ui, 7, "chat.newer", { station: ST, thread: 7 });
    await r.host.time.pass(300, 10);
    assert.deepEqual(r.asked, ["from=39&to=40"], "asked once");
    const said = r.answer(7);
    assert.ok(said && "ok" in said, `newer answered: ${JSON.stringify(said)}`);
    r.waiting.shift()!();
    await r.host.time.pass(300, 10);
    assert.equal(r.shown().thread.end, true);
  } finally {
    r.core.close();
  }
});

test("a_page_after_answered_after_a_jump_asked_after_it_moves_nothing", async () => {
  const r = await gapped(() => true, { hold: true });
  try {
    // (the window 1..38 short of a chat of 200)
    r.state.top = 200;
    r.state.hold = true;
    r.core.inner.data.putItems("entry", ST, "7", [[200, entries(200, 200)[0]]]);
    await run(r.core.inner.data.written);
    call(r.core, r.ui, 5, "chat.latest", { station: ST, thread: 7 });
    call(r.core, r.ui, 6, "chat.newer", { station: ST, thread: 7 });
    await r.host.time.pass(200, 10);
    const latest = r.asked.findIndex((a) => a.startsWith("from=151"));
    const newer = r.asked.findIndex((a) => a.startsWith("from=39"));
    assert.ok(latest >= 0 && newer >= 0, `both asked: ${r.asked.join(" ")}`);
    // (latest answers first, then newer)
    r.waiting[latest]!();
    await r.host.time.pass(200, 10);
    r.waiting[newer]!();
    await r.host.time.pass(200, 10);
    const thread = r.shown().thread;
    assert.equal(thread.first >= 151 && (thread.last === 200 || thread.end === true), true, `at the latest page: ${JSON.stringify([thread.first, thread.last, thread.end])}`);
    assert.ok(thread.first <= thread.last, "never a window ending before it begins");
  } finally {
    r.core.close();
  }
});

test("a_gap_read_on_the_stream_before_is_let_go_of_as_it_opens_again_its_late_empty_answer_writes_nothing", async () => {
  // (39 had by the gap read alone, not the sync's own reads: what mends it is the read on the stream opened again)
  const r = await gapped(() => true, { serve: (q, n) => n !== 39 || q === "from=39&to=40", holdOnce: "from=39&to=40" });
  try {
    await r.missed();
    assert.equal(r.all.filter((a) => a === "from=39&to=40").length, 1, "on its way, held");
    r.end();
    await r.host.time.pass(20_000, 100);
    assert.equal(r.all.filter((a) => a === "from=39&to=40").length, 2, `asked again on the stream opened again: ${r.all.join(" ")}`);
    assert.equal(r.shown().thread.end, true, "had on the new one, not held behind the one before");
    // (the read of the stream before answers late, empty: nothing of it undoes that, nothing asked again)
    r.waiting[0]!();
    await r.host.time.pass(500, 10);
    assert.equal(r.shown().thread.end, true);
    assert.equal(r.all.filter((a) => a === "from=39&to=40").length, 2);
  } finally {
    r.core.close();
  }
});

test("a_window_not_open_yet_asks_its_latest_page_again_as_the_stream_opens_again", async () => {
  // (151..200 had by its latest page's read alone, nothing else the station answers: only the read asked again opens it)
  const r = await gapped(() => false, { lastAtOpen: 200, holdOnce: "from=151&to=200", threadOnly: true, serve: (q, n) => q === "from=151&to=200" && n >= 151 });
  try {
    assert.deepEqual(r.all, ["from=151&to=200"], "its latest page asked, held");
    assert.equal(r.shown().thread, undefined, "not open yet");
    r.end();
    await r.host.time.pass(20_000, 100);
    const page = () => r.all.filter((a) => a === "from=151&to=200").length;
    assert.equal(page(), 2, `asked again once on the stream opened again, the one before still not answered: ${r.all.join(" ")}`);
    const opened = r.shown().thread;
    assert.ok(opened && opened.first >= 151 && opened.last === 200, `open on its latest page: ${JSON.stringify(opened && [opened.first, opened.last])}`);
    r.waiting[0]!();
    await r.host.time.pass(500, 10);
    assert.equal(r.shown().thread.last, 200, "the late empty answer undoes nothing");
    assert.equal(page(), 2, `not asked again: ${r.all.join(" ")}`);
  } finally {
    r.core.close();
  }
});

test("chat_newer_moves_to_what_came_whole_after_the_station_answered_without_it", async () => {
  // (a chat of 300; its station gives 51..150 to the read about 101 alone, nothing of 151..299)
  const r = await gapped(() => false, { serve: (q, n) => n <= 38 || n === 300 || q === "from=51&to=150" });
  try {
    r.state.top = 300;
    r.core.inner.data.putItems("entry", ST, "7", [[300, entries(300, 300)[0]]]);
    await run(r.core.inner.data.written);
    await r.host.time.pass(300, 10);
    call(r.core, r.ui, 4, "chat.around", { station: ST, thread: 7, seq: 101 });
    await r.host.time.pass(300, 10);
    assert.deepEqual((r.answer(4) as { ok?: unknown } | undefined)?.ok, { seq: 101 });
    const at = r.shown().thread;
    assert.deepEqual([at.first, at.last, at.end], [51, 150, false], "the window about 101, short of its end");
    call(r.core, r.ui, 5, "chat.newer", { station: ST, thread: 7 });
    await r.host.time.pass(300, 10);
    assert.equal(r.all.filter((a) => a === "from=151&to=200").length, 1, `asked after 150: ${r.all.join(" ")}`);
    assert.equal((r.answer(5) as { error?: { code?: string } } | undefined)?.error?.code, "bad_response", "answered without it");
    assert.equal(r.shown().thread.last, 150, "not moved");
    const before = r.all.length;
    // (151..200 come by another way, the chat's latest and its stream as they were)
    r.core.inner.data.putItems("entry", ST, "7", entries(151, 200).map((e): [number, unknown] => [e.n, e]));
    await run(r.core.inner.data.written);
    call(r.core, r.ui, 6, "chat.newer", { station: ST, thread: 7 });
    await r.host.time.pass(300, 10);
    assert.ok("ok" in (r.answer(6) ?? {}), `moved: ${JSON.stringify(r.answer(6))}`);
    assert.equal(r.all.length, before, `nothing asked: ${r.all.slice(before).join(" ")}`);
    assert.equal(r.shown().thread.last, 200, "on to 200");
  } finally {
    r.core.close();
  }
});

test("around_a_hundred_entries_wide_is_one_read", async () => {
  const r = await gapped(() => true);
  try {
    await r.missed();
    r.state.top = 200;
    r.core.inner.data.putItems("entry", ST, "7", [[200, entries(200, 200)[0]]]);
    await run(r.core.inner.data.written);
    const before = r.all.length;
    call(r.core, r.ui, 6, "chat.around", { station: ST, thread: 7, seq: 120 });
    await r.host.time.pass(500, 10);
    const reads = r.all.slice(before).filter((a) => a.startsWith("from=70"));
    assert.deepEqual(reads, ["from=70&to=169"], `one read: ${r.all.slice(before).join(" ")}`);
    assert.deepEqual((r.answer(6) as { ok?: unknown } | undefined)?.ok, { seq: 120 });
  } finally {
    r.core.close();
  }
});

test("a_thread_let_go_of_leaves_its_letters_read", async () => {
  // (a chat of 100 read to 37, 1..38 held: the thread opens about 38 and reads 1..87 itself, its letters 1..100 whole;
  // each of the two reads held apart)
  const r = await gapped(() => true, { threadOnly: true, lastAtOpen: 100, read: 37, holdIf: (q) => q.startsWith("from=1&") });
  try {
    const thread = [...r.held];
    assert.ok(thread.length === 1 && thread[0] === "from=1&to=87", `the thread's opening read on its way: ${r.all.join(" ")}`);
    subscribe(r.core, r.ui, 8, { topic: "letters", station: ST, thread: 7 });
    await r.host.time.pass(300, 10);
    r.pull();
    assert.notEqual(v(r.values, 8)?.whole, true, "its letters not whole yet");
    assert.ok(r.held.length === 2 && r.held[1]!.startsWith("from=1&"), `its letters' read from 1 on its way beside it: ${r.held.join(" ")}`);
    // (the thread let go of; only its letters' read answered, the thread's held still)
    r.core.receive(r.ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await r.host.time.pass(300, 10);
    for (let i = 1; i < r.waiting.length; i++) {
      r.waiting[i]!();
      await r.host.time.pass(300, 10);
    }
    r.pull();
    assert.equal(v(r.values, 8)?.whole, true, `its letters read whole, the thread's read let go of: ${r.held.join(" ")}`);
    r.waiting[0]!();
    await r.host.time.pass(300, 10);
    r.pull();
    assert.equal(v(r.values, 8)?.whole, true);
  } finally {
    r.core.close();
  }
});
