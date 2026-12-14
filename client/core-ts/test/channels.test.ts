// Channels (src/channels): what a station only adds to, kept in sync by number. Driven on its own here: a station that
// holds channels whole and answers reads of them, a device's store and a lane of tasks, all in memory. No core, database
// or stream is in it (station-flows.test.ts has the channels of a core: a thread's entries, a session's transcript).
//
// What is random (what a push drops, doubles or delays) runs on the seeds of sim-seeds.ts: a failure names its seed,
// and SIM_SEED=<seed> runs it again as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { type Channel, Channels, type Held, type Kind, type Reach } from "../src/channels/channels.ts";
import { behind, latestMissing, missing, next } from "../src/channels/fill.ts";
import { CoreError } from "../src/error.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { seeds } from "./sim-seeds.ts";

const run = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

// ── which read comes next (fill.ts) ──

test("nothing_held_asks_the_latest_page_and_all_held_asks_nothing", () => {
  assert.deepEqual(next([], 0, 50), { latest: true });
  assert.deepEqual(next([], 120, 50), { latest: true });
  assert.equal(next(run(1, 12), 12, 50), null);
  assert.equal(missing(run(1, 12), 12), null);
  // Held past what the summary says (a message just told, the summary on its way): nothing to ask.
  assert.equal(next(run(1, 12), 10, 50), null);
});

test("what_came_after_what_is_held_is_asked_first", () => {
  assert.deepEqual(next(run(1, 12), 15, 50), { after: 12 });
  // Though there is a hole below too: the latest first.
  assert.deepEqual(next([1, 2, 3, 7, 8], 15, 50), { after: 8 });
  assert.equal(latestMissing(8, 15), true);
  assert.equal(latestMissing(15, 15), false);
  assert.equal(latestMissing(null, 0), true);
});

test("a_hole_is_asked_from_just_past_what_is_held_below_it_a_page_at_most", () => {
  // Told 13 while 11 and 12 went missing.
  assert.deepEqual(next([...run(1, 10), 13], 13, 50), { from: 11, to: 12 });
  assert.equal(behind([...run(1, 10), 13], 13), true);
  // Two holes: the higher first, then (it filled) the lower.
  assert.deepEqual(next([1, 2, 5, 6, 9], 9, 50), { from: 7, to: 8 });
  assert.deepEqual(next([1, 2, 5, 6, 7, 8, 9], 9, 50), { from: 3, to: 4 });
  // A hole wider than a page: its top page.
  assert.deepEqual(next([1, 200], 200, 50), { from: 150, to: 199 });
});

test("history_before_what_is_held_is_no_hole_but_is_asked_page_by_page", () => {
  // The latest page alone is held: nothing told went missing…
  assert.equal(behind(run(151, 200), 200), false);
  // …and what is before it comes a page at a time, down to the first.
  assert.deepEqual(next(run(151, 200), 200, 50), { from: 101, to: 150 });
  assert.deepEqual(next(run(3, 200), 200, 50), { from: 1, to: 2 });
  assert.equal(missing(run(151, 200), 200), 150);
});

test("behind_is_going_further_than_what_is_held_or_a_hole_in_it", () => {
  // It goes further than what is held.
  assert.equal(behind(run(1, 12), 15), true);
  assert.equal(behind(run(151, 200), 203), true);
  // All of it held, or held past what is said of it.
  assert.equal(behind(run(1, 12), 12), false);
  assert.equal(behind(run(1, 12), 10), false);
  // None of it held: not behind, it is yet to be brought.
  assert.equal(behind([], 12), false);
});

// ── a channel told, said to go so far, and read (channels.ts) ──

const PAGE = 5;
const ST = "ws/st";

/// A kind as the station of these tests takes its reads: `<id>?latest`, `?after=3`, `?from=4&to=5`, `?before=6`.
const kind = (whole: boolean): Kind => ({
  name: whole ? "log" : "tail",
  first: 1,
  page: PAGE,
  whole,
  task: (id) => `read/${id}`,
  path: (id, read) => `${id}?${"latest" in read ? "latest" : "after" in read ? `after=${read.after}` : "before" in read ? `before=${read.before}` : `from=${read.from}&to=${read.to}`}`,
  items: (answer) => (answer as { items: [number, unknown][] }).items,
  last: (answer) => (whole ? (answer as { last: number }).last : null),
});
/// One brought whole (as a thread's entries are), and one whose latest page is (as a transcript's).
const LOG = kind(true);
const TAIL = kind(false);
const log = (id: string): Channel => ({ kind: LOG, station: ST, id });
const tail = (id: string): Channel => ({ kind: TAIL, station: ST, id });
const item = (id: string, n: number) => `${id}:${n}`;

/// A station, a device and the lane between them.
function world(boundedAfter = false) {
  // The station: how far each channel goes (its items are 1 to there, item n of `id` being `id:n`).
  const there = new Map<string, number>();
  const asked: string[] = [];
  const state: { failing: CoreError | null; reached: boolean } = { failing: null, reached: true };
  const answer = (path: string) => {
    const [id, query] = path.split("?") as [string, string];
    const last = there.get(id) ?? 0;
    const q = new URLSearchParams(query);
    let [from, to] = [1, last];
    if (query === "latest") from = Math.max(1, last - PAGE + 1);
    else if (q.has("after")) {
      from = Number(q.get("after")) + 1;
      if (boundedAfter) to = Math.min(last, from + PAGE - 1);
    }
    else if (q.has("before")) [from, to] = [Math.max(1, Number(q.get("before")) - PAGE), Number(q.get("before")) - 1];
    else [from, to] = [Number(q.get("from")), Math.min(last, Number(q.get("to")))];
    return { last, items: run(from, Math.min(to, last)).map((n) => [n, item(id, n)] as [number, unknown]) };
  };

  // The device: the items it holds by number, how far each channel is known to go, and those let go for room.
  const items = new Map<string, Map<number, unknown>>();
  const heads = new Map<string, number>();
  const letGo = new Set<string>();
  const key = (c: Channel) => `${c.kind.name}/${c.id}`;
  const of = (c: Channel) => items.get(key(c)) ?? new Map<number, unknown>();
  const numbers = (c: Channel) => [...of(c).keys()].sort((a, b) => a - b);
  const held: Held = {
    numbers,
    span: (c) => (of(c).size === 0 ? null : { min: numbers(c)[0]!, max: numbers(c).at(-1)!, count: of(c).size }),
    count: (c, from, to) => numbers(c).filter((n) => n >= from && n <= to).length,
    put: (c, put, cutAfter) => {
      const mine = of(c);
      items.set(key(c), mine);
      for (const [n, v] of put) mine.set(n, v);
      if (cutAfter !== null) for (const n of [...mine.keys()]) if (n > cutAfter) mine.delete(n);
    },
    letGo: (c) => letGo.has(key(c)),
    // Only of one brought whole is it kept how far it goes (a thread's summary says; nothing says of a transcript).
    head: (c) => (c.kind.whole ? (heads.get(key(c)) ?? 0) : 0),
    raise: (c, n) => {
      if (c.kind.whole && n > (heads.get(key(c)) ?? 0)) heads.set(key(c), n);
    },
  };

  // The lane: a task a name (asked for again while it waits, it is the same task), the most urgent first.
  type Task = { name: string; priority: number; work: Effect.Effect<void, CoreError>; done: Deferred.Deferred<void, CoreError> };
  const waiting: Task[] = [];
  const later: Effect.Effect<void>[] = [];
  const answers: [string, string | null, boolean][] = [];
  const reach: Reach = {
    read: (_station, path) =>
      Effect.suspend(() => {
        asked.push(path);
        return state.failing ? Effect.fail(state.failing) : Effect.succeed(answer(path) as unknown);
      }),
    reached: () => state.reached,
    enqueue: (_station, name, priority, work) => {
      const same = waiting.find((t) => t.name === name);
      if (same) {
        same.priority = Math.max(same.priority, priority);
        return same.done;
      }
      const task: Task = { name, priority, work, done: Deferred.makeUnsafe<void, CoreError>() };
      waiting.push(task);
      return task.done;
    },
    later: (_station, work) => void later.push(work),
    now: () => 0,
    firstWaiting: () => false,
    turn: () => Effect.yieldNow,
    answered: (c, error, nothing) => void answers.push([c.id, error?.code ?? null, nothing]),
  };
  const channels = new Channels(held, reach);

  /// Runs what waits until nothing does (a task may ask for another), and `until` is over if given.
  const work = async (until?: Promise<unknown>) => {
    let over = until === undefined;
    until?.then(() => (over = true), () => (over = true));
    for (let turn = 0; turn < 1000 && (!over || waiting.length > 0); turn++) {
      waiting.sort((a, b) => b.priority - a.priority);
      const task = waiting.shift();
      if (task) Deferred.doneUnsafe(task.done, await Effect.runPromise(Effect.exit(task.work)));
      else await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(over && waiting.length === 0, "the lane came to rest");
  };
  /// The burst of what the station is saying is over.
  const burstOver = async () => {
    for (const w of later.splice(0)) await Effect.runPromise(w);
  };
  /// The station says items of a channel as they are added (the push).
  const tell = (c: Channel, ...ns: number[]) => channels.told(c, ns.map((n) => [n, item(c.id, n)]));
  return { reach, there, asked, state, letGo, heads, held, numbers, of, waiting, answers, channels, work, burstOver, tell };
}

test("what_is_told_in_order_is_held_and_nothing_is_read", async () => {
  const w = world();
  const c = log("c");
  for (const n of run(1, 12)) {
    w.there.set("c", n);
    w.tell(c, n);
    // Its summary says so too, before or after: by the time the burst is over the item is held.
    w.channels.goesTo(c, n);
  }
  await w.burstOver();
  await w.work();
  assert.deepEqual(w.numbers(c), run(1, 12));
  assert.equal(w.of(c).get(7), "c:7");
  assert.equal(w.held.head(c), 12);
  assert.deepEqual(w.asked, []);
  assert.equal(w.channels.behind(c), false);
});

test("a_hole_what_was_told_left_is_read_at_once_and_once", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 7);
  w.tell(c, 1, 2, 3);
  // 4 and 5 never came: 6 shows the hole, and 7 comes before it is read.
  w.tell(c, 6);
  assert.equal(w.channels.behind(c), true);
  w.tell(c, 7);
  assert.deepEqual(w.waiting.map((t) => `${t.name}@${t.priority}`), [`read/c@${Priority.shown}`], "one task, however often it is found behind");
  await w.work();
  assert.deepEqual(w.asked, ["c?from=4&to=5"]);
  assert.deepEqual(w.numbers(c), run(1, 7));
  assert.equal(w.channels.behind(c), false);
});

test("behind_by_several_holes_it_is_read_until_it_is_not_and_no_further_back", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 20);
  // Held from 8 on, with three holes and short of its end: what came after first, then each hole from the highest down.
  w.tell(c, 8, 9, 12, 15, 16, 18);
  w.channels.goesTo(c, 20);
  await w.burstOver();
  await w.work();
  assert.deepEqual(w.asked, ["c?after=18", "c?from=17&to=17", "c?from=13&to=14", "c?from=10&to=11"]);
  assert.deepEqual(w.numbers(c), run(8, 20));
  assert.equal(w.channels.behind(c), false);
  // What is before all that is held is not read for that: it is brought whole, in the background.
  assert.deepEqual(w.channels.next(c), { from: 3, to: 7 });
  // A hole the station does not fill (it answers nothing for it) is asked once, not over and over.
  w.there.set("c", 22);
  w.tell(c, 22);
  w.there.set("c", 20);
  const asked = w.asked.length;
  await w.work();
  assert.deepEqual(w.asked.slice(asked), ["c?from=21&to=21"]);
  assert.equal(w.channels.behind(c), true);
});

test("said_to_go_further_it_is_read_once_the_burst_is_over_whoever_said_so", async () => {
  const w = world();
  const c = log("c");
  w.tell(c, 1, 2, 3);
  // Its summary alone says it goes to 5 (the items were never told): not read before the burst is over.
  w.there.set("c", 5);
  w.channels.goesTo(c, 5);
  await w.work();
  assert.deepEqual(w.asked, []);
  await w.burstOver();
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3"]);
  assert.deepEqual(w.numbers(c), run(1, 5));
  // The answer to a read says how far it goes as well: the station went on to 8, and only 7 was told. The read of
  // the hole is answered that it goes to 8, and what came after is read with it.
  w.there.set("c", 8);
  w.tell(c, 7);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3", "c?from=6&to=6", "c?after=7"]);
  assert.deepEqual(w.numbers(c), run(1, 8));
  await w.burstOver();
  await w.work();
  assert.equal(w.asked.length, 3);
  // Said to go no further than what is held: nothing.
  w.channels.goesTo(c, 6);
  await w.burstOver();
  await w.work();
  assert.equal(w.asked.length, 3);
  assert.equal(w.held.head(c), 8, "how far it goes is never lowered");
});

test("a_further_summary_arriving_while_other_channels_are_checked_is_not_lost", async () => {
  const w = world();
  for (let id = 1; id <= 60; id++) {
    w.there.set(String(id), 3);
    w.tell(log(String(id)), 1, 2, 3);
    w.channels.goesTo(log(String(id)), 3);
  }
  // (each check of a channel reads its span: channels.ts `behind`)
  const span = w.held.span;
  let checked = 0;
  let checkedAtChange: number | null = null;
  w.held.span = (c) => {
    const held = span(c);
    checked++;
    if (checked === 1) setImmediate(() => {
      checkedAtChange = checked;
      w.there.set("1", 5);
      w.channels.goesTo(log("1"), 5);
    });
    return held;
  };
  await w.burstOver();
  await w.burstOver();
  await w.work();
  assert.ok(checkedAtChange !== null && checkedAtChange < 60, "the new summary arrived before the burst was finished");
  assert.deepEqual(w.asked, ["1?after=3"]);
  assert.deepEqual(w.numbers(log("1")), [1, 2, 3, 4, 5]);
});

test("forgetting_a_station_during_a_burst_stops_the_old_checks_but_keeps_new_ones", async () => {
  const w = world();
  for (let id = 1; id <= 60; id++) {
    w.tell(log(String(id)), 1);
    w.channels.goesTo(log(String(id)), 1);
  }
  w.there.set("new", 2);
  w.tell(log("new"), 1);
  const span = w.held.span;
  const checked: string[] = [];
  let forgotten = false;
  w.held.span = (c) => {
    const held = span(c);
    checked.push(c.id);
    if (checked.length === 1) setImmediate(() => {
      forgotten = true;
      w.channels.forget(ST);
      w.channels.goesTo(log("new"), 2);
    });
    return held;
  };
  await w.burstOver();
  assert.ok(forgotten && checked.length < 60, "the old checks stopped when the station was let go");
  await w.burstOver();
  await w.work();
  assert.deepEqual(w.asked, ["new?after=1"]);
  assert.deepEqual(w.numbers(log("new")), [1, 2]);
});

test("none_of_it_held_it_is_not_behind_and_is_brought_from_its_latest_page_back_to_its_first", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 12);
  // Said to go to 12 with nothing held: that is no hole, and nothing is read for it.
  w.channels.goesTo(c, 12);
  await w.burstOver();
  await w.work();
  assert.deepEqual(w.asked, []);
  assert.equal(w.channels.latestMissing(c), true);
  // A UI shows it: its latest page alone, at once.
  w.channels.bring(c, Priority.shown, "latest");
  await w.work();
  assert.deepEqual(w.asked, ["c?latest"]);
  assert.deepEqual(w.numbers(c), run(8, 12));
  assert.equal(w.channels.latestMissing(c), false);
  assert.equal(w.channels.behind(c), false, "what is before all that is held is not a hole");
  // In the background: the pages before, down to its first, a page a run.
  w.channels.bring(c, Priority.background);
  await w.work();
  assert.deepEqual(w.asked, ["c?latest", "c?from=3&to=7", "c?from=1&to=2"]);
  assert.deepEqual(w.numbers(c), run(1, 12));
  assert.equal(w.channels.next(c), null);
  w.channels.bring(c, Priority.background);
  await w.work();
  assert.equal(w.asked.length, 3, "all of it held: nothing more is read");
});

test("one_not_brought_whole_has_its_latest_page_and_what_is_before_as_asked", async () => {
  const w = world();
  const t = tail("t");
  w.there.set("t", 12);
  w.channels.bring(t, Priority.background);
  await w.work();
  assert.deepEqual(w.asked, ["t?latest"]);
  assert.deepEqual(w.numbers(t), run(8, 12));
  // Nothing more by itself. What is told past a hole is put as it is: of its hole, what is in its latest page is read
  // (a stream that came back past an item), never what is before it.
  w.channels.bring(t, Priority.background);
  w.there.set("t", 20);
  w.tell(t, 20);
  w.channels.catchUp(t, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["t?latest", "t?from=16&to=19"]);
  assert.deepEqual(w.numbers(t), [...run(8, 12), ...run(16, 20)]);
  assert.equal(w.channels.behind(t), false);
  // Gone back to: the page before, read where not all of it is held.
  await Effect.runPromise(w.channels.older(t, 8, { quiet: false }));
  assert.deepEqual(w.asked, ["t?latest", "t?from=16&to=19", "t?before=8"]);
  assert.deepEqual(w.numbers(t), [...run(3, 12), ...run(16, 20)]);
  await Effect.runPromise(w.channels.older(t, 8, { quiet: false }));
  await Effect.runPromise(w.channels.older(t, 1, { quiet: false }));
  assert.equal(w.asked.length, 3, "held, or nothing before it: not read");
});

test("catching up through bounded pages brings every item once", async () => {
  const w = world(true);
  const c = log("c");
  w.tell(c, 1, 2, 3);
  w.there.set("c", 16);
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3", "c?after=8", "c?after=13"]);
  assert.deepEqual(w.numbers(c), run(1, 16));
  assert.equal(w.channels.behind(c), false);
});

test("a_stream_that_was_away_has_it_asked_what_came_after_what_is_held_whatever_is_said_of_it", async () => {
  const w = world();
  const c = log("c");
  w.tell(c, 1, 2, 3);
  // The station went on to 5 and nothing said so (the stream was away): how far it goes is as old as what is held.
  w.there.set("c", 5);
  assert.equal(w.channels.behind(c), false);
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3"]);
  assert.deepEqual(w.numbers(c), run(1, 5));
  assert.equal(w.held.head(c), 5);
  // Nothing came since: asked all the same, as nothing else would say so.
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3", "c?after=5"]);
  // Asked while a read of it waits: the same task, which asks what came after first.
  w.there.set("c", 6);
  const d = log("d");
  w.there.set("d", 9);
  w.tell(d, 5, 6);
  w.channels.bring(d, Priority.background);
  w.channels.catchUp(d, Priority.shown);
  assert.deepEqual(w.waiting.map((t) => `${t.name}@${t.priority}`), [`read/d@${Priority.shown}`]);
  await w.work();
  assert.deepEqual(w.asked.slice(2), ["d?after=6", "d?from=1&to=4"]);
  assert.deepEqual(w.numbers(d), run(1, 9));
  // A shown channel none of which arrived (its first read may have failed) starts with its latest page again.
  w.there.set("e", 4);
  w.channels.catchUp(log("e"), Priority.shown);
  await w.work();
  assert.deepEqual(w.asked.slice(4), ["e?latest"]);
  assert.deepEqual(w.numbers(log("e")), run(1, 4));
});

test("a_stretch_and_the_page_before_are_read_for_one_who_waits_and_fail_as_the_read_does", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 30);
  w.tell(c, ...run(20, 30));
  await Effect.runPromise(w.channels.range(c, 12, 14, { quiet: false }));
  await Effect.runPromise(w.channels.older(c, 12, { quiet: false }));
  assert.deepEqual(w.asked, ["c?from=12&to=14", "c?before=12"]);
  assert.deepEqual(w.numbers(c), [...run(7, 14), ...run(20, 30)]);
  // All held, or nothing asked: no read.
  await Effect.runPromise(w.channels.range(c, 20, 25, { quiet: false }));
  await Effect.runPromise(w.channels.range(c, 9, 8, { quiet: false }));
  assert.equal(w.asked.length, 2);
  // It fails as the read does, and nothing is put.
  w.state.failing = new CoreError("http_500", "坏了", 500);
  const failed = await Effect.runPromise(Effect.result(w.channels.range(c, 15, 19, { quiet: false })));
  assert.equal(failed._tag === "Failure" && failed.failure.code, "http_500");
  assert.deepEqual(w.numbers(c), [...run(7, 14), ...run(20, 30)]);
  // Only what was asked for is put, whatever the answer holds: a read of items 3 to 4 answered with more.
  w.state.failing = null;
  assert.equal(await Effect.runPromise(w.channels.read(c, { before: 5 }, { quiet: true })), 4);
  assert.deepEqual(w.numbers(c).slice(0, 4), run(1, 4));
});

test("a long requested range is read in pages, with incomplete pages retried", async () => {
  const w = world();
  const c = log("range");
  w.there.set(c.id, 12);
  w.tell(c, ...run(1, 5));
  const first = await Effect.runPromise(Effect.result(w.channels.range(c, 1, 16, { quiet: false })));
  assert.equal(first._tag === "Failure" && first.failure.code, "bad_response");
  assert.deepEqual(w.asked, ["range?from=6&to=10", "range?from=11&to=15"]);
  assert.deepEqual(w.numbers(c), run(1, 12), "already received records stay on the device");
  w.there.set(c.id, 16);
  await Effect.runPromise(w.channels.range(c, 1, 16, { quiet: false }));
  assert.deepEqual(w.asked.slice(2), ["range?from=11&to=15", "range?from=16&to=16"]);
  assert.deepEqual(w.numbers(c), run(1, 16));
});

test("a_read_in_the_background_says_how_it_was_answered_and_a_station_not_reached_is_not_asked", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 9);
  // Not reached: nothing is asked.
  w.state.reached = false;
  w.channels.bring(c, Priority.background);
  await w.work();
  assert.deepEqual(w.asked, []);
  // Reached, and answered no: said so, with none of it held; nothing is asked after it.
  w.state.reached = true;
  w.state.failing = new CoreError("http_403", "不是你的", 403);
  w.channels.bring(c, Priority.background);
  await w.work();
  assert.deepEqual(w.asked, ["c?latest"]);
  assert.deepEqual(w.answers, [["c", "http_403", true]]);
  assert.deepEqual(w.numbers(c), []);
  // Answered: said so too (what was said of it before no longer holds).
  w.state.failing = null;
  w.channels.bring(c, Priority.background, "latest");
  await w.work();
  assert.deepEqual(w.answers.at(-1), ["c", null, true]);
  assert.deepEqual(w.numbers(c), run(5, 9));
});

test("one_let_go_for_room_is_left_as_it_is", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 9);
  w.tell(c, 1, 2, 3);
  w.letGo.add("log/c");
  // Told: it goes that far, and nothing is put or read.
  w.tell(c, 9);
  w.channels.goesTo(c, 9);
  w.channels.bring(c, Priority.shown);
  w.channels.catchUp(c, Priority.shown);
  await w.burstOver();
  await w.work();
  assert.equal(w.held.head(c), 9);
  assert.deepEqual(w.numbers(c), [1, 2, 3]);
  assert.deepEqual(w.asked, []);
  assert.equal(w.channels.next(c), null);
  // Shown again: behind, and read.
  w.letGo.delete("log/c");
  w.channels.settle(c);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=3"]);
  assert.deepEqual(w.numbers(c), run(1, 9));
});

test("written_anew_from_before_its_end_what_was_past_that_goes", () => {
  const w = world();
  const t = tail("t");
  w.tell(t, 1, 2, 3, 4, 5);
  // Items 3 and 4 written anew, and the channel ending there now.
  w.channels.told(t, [[3, "t:3 again"], [4, "t:4 again"]], 4);
  assert.deepEqual(w.numbers(t), [1, 2, 3, 4]);
  assert.equal(w.of(t).get(3), "t:3 again");
  // Written anew as nothing from 2 on.
  w.channels.told(t, [], 1);
  assert.deepEqual(w.numbers(t), [1]);
});

test("a_channels_next_read_as_one_of_a_batch", () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 12);
  // A sweep asks each channel its next read, and gives it the answer; it goes on while items come.
  const paths: string[] = [];
  for (let read = w.channels.batched(c), turn = 0; read !== null && turn < 10; read = w.channels.batched(c), turn++) {
    paths.push(read.path);
    const [id, query] = read.path.split("?");
    const from = query === "latest" ? 8 : Number(new URLSearchParams(query).get("from"));
    const to = query === "latest" ? 12 : Number(new URLSearchParams(query).get("to"));
    assert.equal(read.took({ _tag: "Success", success: { last: 12, items: run(from, to).map((n) => [n, item(id!, n)]) } }), to - from + 1);
  }
  assert.deepEqual(paths, ["c?latest", "c?from=3&to=7", "c?from=1&to=2"]);
  assert.deepEqual(w.numbers(c), run(1, 12));
  // One that fails says so, and brings nothing.
  const d = log("d");
  assert.equal(w.channels.batched(d)!.took({ _tag: "Failure", failure: new CoreError("http_404", "没有", 404) }), 0);
  assert.deepEqual(w.answers.at(-1), ["d", "http_404", true]);
  // One not brought whole: its latest page while none is held, then nothing.
  const t = tail("t");
  assert.equal(w.channels.batched(t)!.path, "t?latest");
  w.tell(t, 4);
  assert.equal(w.channels.batched(t), null);
});

/// A generator of numbers in [0, 1) from a seed (mulberry32).
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("whatever_the_push_drops_doubles_or_delays_a_channel_ends_whole_once_anything_says_how_far_it_goes", async () => {
  for (const seed of seeds()) {
    const next = random(seed);
    const w = world();
    const c = log("c");
    const LAST = 80;
    // What happened, for a failure to say.
    const did: string[] = [];
    const delayed: number[] = [];
    const tell = (n: number, how: string) => {
      did.push(`${how} ${n}`);
      w.tell(c, n);
    };
    for (let n = 1; n <= LAST; n++) {
      w.there.set("c", n);
      // The push of item n: lost, late (after others), or as it should be and at times twice.
      const push = next();
      if (push < 0.2) did.push(`lost ${n}`);
      else if (push < 0.35) delayed.push(n);
      else {
        tell(n, "told");
        if (next() < 0.1) tell(n, "again");
      }
      if (delayed.length > 0 && next() < 0.4) tell(delayed.splice(Math.floor(next() * delayed.length), 1)[0]!, "late");
      // And between pushes, in any order: reads run, a summary says how far it goes, a burst ends, a stream comes back.
      const between = next();
      if (between < 0.2) {
        did.push("reads run");
        await w.work();
      } else if (between < 0.3) {
        did.push(`summary ${n}`);
        w.channels.goesTo(c, n);
      } else if (between < 0.4) {
        did.push("burst over");
        await w.burstOver();
      } else if (between < 0.45) {
        did.push("stream back");
        w.channels.catchUp(c, Priority.shown);
      }
    }
    const told = `seed ${seed}: ${did.join(", ")}`;
    // The last word: its summary says how far it goes. No push after it, nothing else.
    w.channels.goesTo(c, LAST);
    await w.burstOver();
    await w.work();
    await w.burstOver();
    await w.work();
    const numbers = w.numbers(c);
    assert.ok(numbers.length > 0, told);
    assert.deepEqual(numbers, run(numbers[0]!, LAST), `nothing is missing from the first item held on. ${told}`);
    assert.equal(w.channels.behind(c), false, told);
    for (const n of numbers) assert.equal(w.of(c).get(n), item("c", n), told);
    // What was lost before anything was held is no hole: it comes with the rest, in the background.
    w.channels.bring(c, Priority.background);
    await w.work();
    assert.deepEqual(w.numbers(c), run(1, LAST), `all of it, brought in the background. ${told}`);
    // And nothing was read that was held: no read asks what came after the last item, or a stretch held whole.
    assert.ok(w.asked.length <= LAST, `${w.asked.length} reads. ${told}`);
  }
});

// A valid HTTP/JSON response is not proof that the requested records arrived.
test("an_incomplete_page_fails_without_losing_the_cache_and_can_be_retried", async () => {
  const w = world();
  const c = log("short");
  w.there.set(c.id, 12);
  w.tell(c, 1, 2, 3);
  const result = await Effect.runPromise(Effect.result(w.channels.range(c, 10, 15, { quiet: false })));
  assert.equal(result._tag === "Failure" && result.failure.code, "bad_response");
  assert.deepEqual(w.numbers(c), [1, 2, 3, 10, 11, 12], "keep both the prior and partial records");
  w.there.set(c.id, 15);
  await Effect.runPromise(w.channels.range(c, 10, 15, { quiet: false }));
  assert.deepEqual(w.numbers(c), [1, 2, 3, ...run(10, 15)]);
  const older = await Effect.runPromise(Effect.result(w.channels.older(c, 20, { quiet: false })));
  assert.equal(older._tag === "Failure" && older.failure.code, "bad_response", "an empty older page must release the UI into retry");
});

test("catchUp_stops_after_failed_after_read_without_following_up_on_existing_holes", async () => {
  const w = world();
  const c = log("c");
  w.there.set("c", 6);
  w.tell(c, 1, 5, 6);
  assert.equal(w.channels.behind(c), true);
  w.state.failing = new CoreError("http_500", "err", 500);
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["c?after=6"]);
});

test("catchUp_does_not_queue_second_shown_bring_after_in_flight_revision_mismatch", async () => {
  const base = world();
  const c = log("c");
  base.there.set("c", 6);
  let rev = 1;
  const queued: number[] = [];
  const items = new Map<number, unknown>([[1, "c:1"], [5, "c:5"], [6, "c:6"]]);
  const channels = new Channels(
    {
      numbers: () => [...items.keys()].sort((a, b) => a - b),
      span: () => ({ min: 1, max: 6, count: items.size }),
      count: (_c, from, to) => [...items.keys()].filter((n) => n >= from && n <= to).length,
      put: () => {},
      letGo: () => false,
      head: () => 6,
      raise: () => {},
      revision: () => rev,
    },
    {
      read: (_station, path) => {
        base.asked.push(path);
        rev++;
        return Effect.succeed({ last: 6, items: [] });
      },
      reached: () => true,
      enqueue: (_station, _name, priority, work) => {
        queued.push(priority);
        base.waiting.push({ name: "read/c", priority, work, done: Deferred.makeUnsafe<void, CoreError>() });
        return Deferred.makeUnsafe<void, CoreError>();
      },
      later: () => {},
      now: () => 0,
      firstWaiting: () => false,
      turn: () => Effect.yieldNow,
      answered: () => {},
    },
  );
  channels.catchUp(c, Priority.shown);
  const first = base.waiting.shift()!;
  await Effect.runPromise(Effect.exit(first.work));
  assert.deepEqual(base.asked, ["c?after=6"]);
  assert.deepEqual(queued, [Priority.shown, Priority.background]);
});

test("a channel held whole is behind or not, and its next read said, as fill.ts says of its numbers: read of its span, its numbers only where it has a hole", () => {
  // (a fixed sequence of pseudo-random holdings: the same every run)
  let seed = 11;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  for (let round = 0; round < 400; round++) {
    const w = world();
    const c = log(`r${round}`);
    const from = 1 + rand(12);
    const held = run(from, from + rand(15)).filter(() => rand(6) !== 0);
    const head = rand(3) === 0 ? 0 : rand(40);
    w.held.put(c, held.map((n) => [n, item(c.id, n)]), null);
    if (head > 0) w.held.raise(c, head);
    let read = 0;
    const numbers = w.held.numbers;
    w.held.numbers = (x) => (read++, numbers(x));
    const last = w.held.head(c);
    assert.equal(w.channels.behind(c), behind(held, last), `behind, round ${round}`);
    assert.deepEqual(w.channels.next(c), next(held, last, PAGE), `next, round ${round}`);
    const unbroken = held.length === 0 || held.length === held[held.length - 1]! - held[0]! + 1;
    if (unbroken) assert.equal(read, 0, `none of its numbers read, round ${round}`);
  }
});

test("a transcript read whole is behind only on its latest page, and gone back in a page a bring, never a hole below its latest page in one go", async () => {
  const w = world();
  const c = tail("router");
  const wholeOf = new Set<string>([c.id]);
  w.held.whole = (x) => wholeOf.has(x.id);
  // (held from before: 1 to 8, unbroken; it went on since to 200, as a stream or a read says)
  w.held.put(c, run(1, 8).map((n) => [n, item(c.id, n)]), null);
  const heads = new Map<string, number>([[c.id, 200]]);
  w.held.head = (x) => heads.get(x.id) ?? 0;
  // Its latest page, not what came after what is held: what is between is a hole below its latest page.
  assert.equal(w.channels.behind(c), true);
  assert.deepEqual(w.channels.next(c), { latest: true });
  w.held.put(c, run(196, 200).map((n) => [n, item(c.id, n)]), null);
  // Its latest page held: not behind, and the page before it once a bring goes back, not the hole's highest page.
  assert.equal(w.channels.behind(c), false);
  assert.deepEqual(w.channels.next(c), { before: 196 });
  w.held.put(c, run(191, 195).map((n) => [n, item(c.id, n)]), null);
  assert.equal(w.channels.behind(c), false, "a page gone back in is not behind: no loop down the hole");
  assert.deepEqual(w.channels.next(c), { before: 191 });
  // Not read whole: nothing before its latest page but as asked.
  wholeOf.clear();
  assert.equal(w.channels.next(c), null);
  // A hole in its latest page is read.
  w.held.put(c, [[201, item(c.id, 201)], [203, item(c.id, 203)]], null);
  heads.set(c.id, 203);
  assert.equal(w.channels.behind(c), true);
  assert.deepEqual(w.channels.next(c), { from: 202, to: 202 });
});

test("entry gap old notice asks After once, then only an internal hole", async () => {
  for (const last of [5, 6]) {
    const w = world();
    const c = log("c");
    w.tell(c, 1, 3, 4, 5);
    w.held.raise(c, last);
    w.there.set("c", 5);
    const asked = Effect.runPromise(w.channels.pushed(c, null, Priority.focused));
    await w.work(asked);
    assert.deepEqual(w.asked, last === 5 ? ["c?after=5", "c?from=2&to=2"] : ["c?after=5"]);
  }
});

test("entry gap unrelated keys cannot advance a background range", async () => {
  const w = world();
  const c = log("c");
  w.tell(c, 1, 6);
  w.reach.read = (_, path) => {
    w.asked.push(path);
    return Effect.succeed({ last: 6, items: [[7, "outside"]] });
  };
  w.channels.bring(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["c?from=2&to=5"]);
  assert.equal(w.of(c).get(7), "outside");
});

test("entry gap automatic reads check the requested keys, manual reads still count items", async () => {
  const w = world();
  const c = log("c");
  w.tell(c, 1, 4);
  w.held.raise(c, 5);
  w.reach.read = (_, path) => {
    w.asked.push(path);
    return Effect.succeed({ last: 5, items: [[4, "updated"]] });
  };
  assert.equal(await Effect.runPromise(w.channels.readNext(c)), false);
  assert.equal(w.of(c).get(4), "updated");
  assert.equal(await Effect.runPromise(w.channels.read(c, { after: 4 }, { quiet: true })), 1);
  const after = w.channels.batched(c)!;
  assert.equal(after.took({ _tag: "Success", success: { last: 5, items: [[4, "again"]] } }), 1);
  assert.equal(after.progressed, false);
  w.tell(c, 5);
  const range = w.channels.batched(c)!;
  assert.equal(range.path, "c?from=2&to=3");
  assert.equal(range.took({ _tag: "Success", success: { last: 5, items: [[1, "outside"]] } }), 1);
  assert.equal(range.progressed, false);
  const concurrent = w.channels.batched(c)!;
  w.tell(c, 3);
  assert.equal(concurrent.took({ _tag: "Success", success: { last: 5, items: [] } }), 0);
  assert.equal(concurrent.progressed, true);
  assert.deepEqual(w.channels.next(c), { from: 2, to: 2 });
  assert.equal(await Effect.runPromise(w.channels.readNext(c)), false);
  assert.equal(w.of(c).get(4), "again", "foreground range still filters before writing");
  assert.deepEqual(w.asked, ["c?after=4", "c?after=4", "c?from=2&to=2"]);
  const latest = w.channels.batched(log("empty"))!;
  assert.equal(latest.took({ _tag: "Success", success: { items: [] } }), 0);
  assert.equal(latest.progressed, false);
});

test("entry gap a long catch-up yields between probes and verifies After from the ends alone", async () => {
  const w = world();
  const c = log("long");
  w.held.raise(c, 30000);
  w.held.put(c, [[1, "first"], [30000, "tail"]], null);
  w.held.ends = () => ({ min: 1, max: 30000 });
  w.held.kept = () => undefined;
  w.held.span = () => assert.fail("no span");
  w.held.numbers = () => assert.fail("no full numbers");
  let windows = 0;
  let turns = 0;
  w.reach.turn = () => Effect.sync(() => { turns++; });
  w.held.unbrokenLowStep = () => ++windows < 3 ? { done: false } : { done: true, low: 30000 };
  w.held.numbersBetween = () => [];
  w.reach.read = (_, path) => {
    w.asked.push(path);
    return Effect.succeed({ last: 30000, items: [[30000, "duplicate"]] });
  };
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  assert.deepEqual(w.asked, ["long?after=30000", "long?from=" + (30000 - c.kind.page) + "&to=29999"]);
  assert.equal(turns, 1);
  const batch = w.channels.batchedAs(c, { after: 30000 });
  assert.equal(batch.took({ _tag: "Success", success: { items: [[30000, "rewrite"]] } }), 1);
  assert.equal(batch.progressed, false);
  assert.equal(w.of(c).get(30000), "rewrite");
});

function longEntries(known: boolean) {
  const w = world();
  const c = log("thread");
  const top = 30000;
  w.held.raise(c, top);
  w.there.set(c.id, top);
  w.held.put(c, [[1, "first"], [top, "last"]], null);
  // A contiguous suffix starting at 22, with four pages missing below it.
  let low = 22;
  let windows = 0;
  const max = () => Math.max(...w.of(c).keys());
  w.held.ends = () => ({ min: 1, max: max() });
  w.held.kept = () => known ? { min: 1, max: max(), count: top - 21 + w.of(c).size - 1 } : undefined;
  w.held.span = () => assert.fail("foreground read counted the log");
  w.held.numbers = () => assert.fail("foreground read copied the log");
  w.held.numbersBetween = (_, from, to) => {
    assert.ok(to - from < PAGE);
    return w.numbers(c).filter((n) => n >= from && n <= to).reverse();
  };
  w.held.unbrokenLowStep = () => {
    if (++windows < 3) return { done: false };
    if (max() > top && !w.of(c).has(top + 1)) return { done: true, low: top + 2 };
    while (w.of(c).has(low - 1)) low--;
    return { done: true, low };
  };
  return { w, c, top };
}

test("entry gap foreground resolves four pages with either a known sparse span or an unknown one", async () => {
  for (const known of [true, false]) {
    const { w, c } = longEntries(known);
    let turns = 0;
    w.reach.turn = () => Effect.sync(() => { turns++; });
    for (let i = 0; i < 4; i++) {
      assert.equal(await Effect.runPromise(w.channels.readNext(c)), true);
      w.tell(c, 30000);
    }
    assert.equal(await Effect.runPromise(w.channels.readNext(c)), false);
    assert.equal(turns, 2);
    assert.deepEqual(w.asked, ["thread?from=17&to=21", "thread?from=12&to=16", "thread?from=7&to=11", "thread?from=2&to=6"]);
  }
});

test("entry gap a suspended foreground read rechecks the tail, reachability and eviction", async () => {
  for (const change of ["hole", "head", "offline", "evict"]) {
    const { w, c, top } = longEntries(false);
    w.reach.turn = () => Effect.sync(() => {
      if (change === "evict") w.letGo.add("log/thread");
      if (change === "offline") w.state.reached = false;
      if (change === "head") w.held.raise(c, top + 1);
      if (change === "hole") w.tell(c, top + 2);
      w.there.set(c.id, top + 1);
    });
    const path = change === "head" ? "thread?after=30000" : change === "hole" ? "thread?from=30001&to=30001" : null;
    assert.equal(await Effect.runPromise(w.channels.readNext(c)), path !== null, change);
    assert.deepEqual(w.asked, path ? [path] : []);
  }
});

test("entry gap exact coverage matches next even offline with zero, a prefix or eviction", () => {
  for (let mask = 0; mask < 64; mask++) {
    const { held, channels, state, letGo } = world();
    const c = log("held");
    const keys = run(0, 5).filter((n) => mask & (1 << n));
    held.put(c, keys.map((n) => [n, item(c.id, n)]), null);
    const span = held.span(c);
    let reads = 0;
    held.span = () => { reads++; return span; };
    held.numbers = () => assert.fail("exact answer copied keys");
    state.reached = false;
    for (const last of [0, 3, 6]) {
      held.raise(c, last);
      for (const gone of [false, true]) {
        if (gone) letGo.add("log/held"); else letGo.clear();
        reads = 0;
        assert.deepEqual(channels.coverage(c), { count: keys.length, max: keys.at(-1) ?? 0, whole: !gone && next(keys, last, PAGE) === null });
        assert.equal(reads, 1);
      }
    }
  }
});

test("entry gap a higher last on a duplicate answer cannot requeue that After at burst end", async () => {
  const w = world();
  const c = log("old");
  w.tell(c, 1, 3);
  w.reach.read = (_, path) => {
    w.asked.push(path);
    return Effect.succeed({ last: 4, items: [[3, "rewrite"]] });
  };
  w.channels.catchUp(c, Priority.shown);
  await w.work();
  await w.burstOver();
  await w.work();
  assert.equal(w.held.head(c), 4);
  assert.deepEqual(w.asked, ["old?after=3"]);
});

test("entry gap latest leaves a contiguous tail alone with a cold or cached span", async () => {
  for (const cached of [false, true]) {
    const w = world();
    const c = log("latest");
    w.held.raise(c, 200);
    w.held.put(c, run(151, 200).map((n) => [n, item(c.id, n)]), null);
    w.held.kept = () => cached ? { min: 151, max: 200, count: 50 } : undefined;
    w.held.ends = () => ({ min: 151, max: 200 });
    w.held.unbrokenLowStep = () => ({ done: true, low: 151 });
    w.held.numbersBetween = () => assert.fail("no read below the oldest held key");
    w.channels.bring(c, Priority.shown, "latest");
    await w.work();
    assert.deepEqual(w.asked, []);
    w.there.set(c.id, 200);
    assert.equal(await Effect.runPromise(w.channels.readNext(c)), true);
    assert.deepEqual(w.asked, ["latest?from=146&to=150"]);
  }
});
