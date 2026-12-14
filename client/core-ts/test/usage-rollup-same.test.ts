// The chats a rollup keeps (usage-rollup.ts, kept by suffix) are those ranking every suffix of its window whole keeps,
// in the order their window's rows first name them, and the 7 and 30 days built together are each the one built
// alone, field by field: on documents shaped to break them (rows out of order, ties of cost and calls, costs of
// nothing, a chat across days, a 25th chat first each week, a day taking cost away or bringing a chat back to none).
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUsageRollup, buildUsageRollups } from "../src/views/usage-rollup.ts";
import { nano } from "../src/views/usage.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const DAY = 86_400_000;

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const back = (d: string, n: number) => dayOf(Date.parse(`${d}T00:00:00Z`) - n * DAY);

/// Every suffix [start .. last day] of the `w` days ranked whole: each titled chat's cost (billionths), calls and first
/// row of the suffix, its Top 24 by list order and Top 6 by chart order, named and untitled apart; what any kept, in
/// the order the window's rows first name them. Of a document with days of offset 0 and no `detailSince`.
function keptByRanking(d: J, w: number): string[] {
  const rows: J[] = d.rows;
  const last = rows.map((r) => r.day as string).reduce((a, b) => (b > a ? b : a));
  const at = new Map<string, Map<string, { cost: number; calls: number; first: number }>>();
  rows.forEach((r, i) => {
    const t = typeof r.thread === "number" ? String(r.thread) : null;
    if (t === null || typeof d.threads[t]?.title !== "string" || r.day < back(last, w - 1)) return;
    let days = at.get(t);
    if (days === undefined) at.set(t, (days = new Map()));
    const was = days.get(r.day) ?? { cost: 0, calls: 0, first: i };
    days.set(r.day, { cost: was.cost + (typeof r.cost === "number" ? nano(r.cost) : 0), calls: was.calls + (r.calls ?? 0), first: Math.min(was.first, i) });
  });
  const kept = new Set<string>();
  for (let k = 0; k < w; k++) {
    const start = back(last, w - 1 - k);
    const ranked: { t: string; title: string; cost: number; calls: number; first: number }[] = [];
    for (const [t, days] of at) {
      let cost = 0, calls = 0, first = Infinity;
      for (const [day, v] of days) if (day >= start) (cost += v.cost), (calls += v.calls), (first = Math.min(first, v.first));
      if (cost !== 0 || calls !== 0) ranked.push({ t, title: d.threads[t].title, cost, calls, first });
    }
    const byTitle = (a: { title: string; first: number }, b: { title: string; first: number }) => (a.title !== b.title ? (a.title < b.title ? -1 : 1) : a.first - b.first);
    for (const named of [true, false]) {
      const group = ranked.filter((x) => (x.title !== "") === named);
      for (const x of [...group].sort((a, b) => b.cost - a.cost || b.calls - a.calls || byTitle(a, b)).slice(0, 24)) kept.add(x.t);
      for (const x of [...group].sort((a, b) => b.cost - a.cost || byTitle(a, b)).slice(0, 6)) kept.add(x.t);
    }
  }
  const firstOf = (t: string) => Math.min(...[...at.get(t)!.values()].map((v) => v.first));
  return [...kept].sort((a, b) => firstOf(a) - firstOf(b));
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function doc(seed: number, opts: { chats: number; rows: number; negative: boolean; weekly: boolean }): J {
  const r = rng(seed);
  const now = Date.UTC(2026, 11, 12, 10);
  const today = Date.UTC(2026, 11, 12);
  const from = today - 59 * DAY;
  const day = (n: number) => new Date(today - n * DAY).toISOString().slice(0, 10);
  const threads: Record<string, J> = {};
  for (let c = 0; c < opts.chats; c++) threads[String(100 + c)] = { title: c % 5 === 0 ? "" : `chat ${c % 7}`, surface: c % 3 === 0 ? "slack" : "chat", home: `s-${c}`, archived: c % 11 === 0 };
  const rows: J[] = [];
  for (let n = 0; n < opts.rows; n++) {
    const c = Math.floor(r() * opts.chats);
    const ago = Math.floor(r() * 45);
    const tie = r() < 0.4;
    let cost: number | null = tie ? 0.25 : Math.round(r() * 400) / 100;
    if (r() < 0.1) cost = 0;
    if (r() < 0.05) cost = null;
    if (opts.negative && r() < 0.04) cost = -Math.round(r() * 300) / 100;
    rows.push({
      day: day(ago),
      thread: r() < 0.06 ? 999_000 + n : 100 + c,
      session: r() < 0.05 ? `channel:cmft-${c}` : `s-${c}`,
      person: r() < 0.3 ? "system:auto" : r() < 0.5 ? "a@example.com" : "b@example.com",
      profile: "p",
      model: ["m1", "m2", "m3"][Math.floor(r() * 3)],
      calls: tie ? 2 : Math.floor(r() * 5),
      input: 10,
      cacheRead: 1,
      cacheWrite: 1,
      output: 3,
      cost,
    });
  }
  if (opts.weekly) {
    // (a chat of its own first each week by a cent, below 24 others the rest of the time)
    for (let w = 0; w < 6; w++) {
      rows.push({ day: day(w * 7), thread: 100 + opts.chats - 1 - w, session: "s-w", person: "a@example.com", profile: "p", model: "m1", calls: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1, cost: 1000.01 });
      for (let k = 0; k < 24; k++) rows.push({ day: day(w * 7 + 1), thread: 100 + k, session: "s-k", person: "a@example.com", profile: "p", model: "m2", calls: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1, cost: 1000 });
    }
  }
  // (rows out of the station's order)
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return { from, to: now, since: from, reading: false, rows, threads, owners: { "s-1": "a@example.com" }, people: { "a@example.com": { id: "a@example.com" } } };
}

test("the chats kept are those every suffix ranked whole keeps, 7 and 30 days, alone or together alike", () => {
  let cases = 0;
  for (let seed = 1; seed <= 60; seed++) {
    for (const opts of [
      { chats: 40, rows: 600, negative: false, weekly: false },
      { chats: 120, rows: 1500, negative: seed % 2 === 0, weekly: true },
      { chats: 8, rows: 80, negative: true, weekly: false },
    ]) {
      const d = doc(seed, opts);
      const both = buildUsageRollups(d, 0, [7, 30]);
      for (const w of [7, 30]) {
        const alone = buildUsageRollup(d, 0, w)!;
        assert.deepEqual(alone.chats.map((c) => c.thread), keptByRanking(d, w), `seed ${seed} ${JSON.stringify(opts)} ${w} days`);
        assert.deepEqual(both.get(w), alone, `seed ${seed} ${JSON.stringify(opts)} ${w} days built with the other`);
        cases++;
      }
    }
  }
  assert.equal(cases, 60 * 3 * 2);
});

test("a document with no rows, one preparing its details, one with details since a day: 7 and 30 days together alike", () => {
  const d = doc(7, { chats: 20, rows: 200, negative: false, weekly: false });
  for (const v of [{ ...d, rows: [] }, { ...d, detailsPreparing: true }, { ...d, detailSince: d.from + 40 * DAY }, { ...d, detailSince: d.from + 57 * DAY }, null]) {
    const both = buildUsageRollups(v, 480, [7, 30]);
    for (const w of [7, 30]) assert.deepEqual(both.get(w), buildUsageRollup(v, 480, w));
  }
});

test("a day taking cost away from a chat in the top lets the 25th in: the suffix ranked again whole", () => {
  const today = Date.UTC(2026, 11, 12);
  const day = (n: number) => new Date(today - n * DAY).toISOString().slice(0, 10);
  const threads: Record<string, J> = {};
  const rows: J[] = [];
  const row = (n: number, t: number, cost: number) => ({ day: day(n), thread: t, session: `s-${t}`, person: "a@example.com", profile: "p", model: "m1", calls: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1, cost });
  for (let t = 0; t < 25; t++) {
    threads[String(t)] = { title: `chat ${t}`, surface: "chat", home: `s-${t}`, archived: false };
    rows.push(row(0, t, t === 24 ? 5 : 10));
  }
  // (the day before: chat 0, first today, gives back more than it spent)
  rows.push({ ...row(1, 0, -20), calls: 0 });
  const d = { from: today - 59 * DAY, to: today + 3600_000, since: today - 59 * DAY, reading: false, rows, threads, people: {} };
  for (const w of [7, 30]) {
    const built = buildUsageRollup(d, 0, w)!;
    assert.deepEqual(built.chats.map((c) => c.thread), keptByRanking(d, w), `${w} days`);
    assert.ok(built.chats.some((c) => c.thread === "24"), "the 25th kept, ranked in the week once chat 0 fell");
  }
});

test("25 chats of one title back to nothing: the one a day brings to none leaves room for the 25th", () => {
  const today = Date.UTC(2026, 11, 12);
  const day = (n: number) => new Date(today - n * DAY).toISOString().slice(0, 10);
  const threads: Record<string, J> = {};
  const rows: J[] = [];
  for (let t = 1; t <= 25; t++) {
    threads[String(t)] = { title: "A", surface: "chat", home: `s-${t}`, archived: false };
    rows.push({ day: day(0), thread: t, session: `s-${t}`, person: "a@example.com", profile: "p", model: "m1", calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: -t });
  }
  rows.push({ day: day(1), thread: 1, session: "s-1", person: "a@example.com", profile: "p", model: "m1", calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 1 });
  const d = { from: today - 59 * DAY, to: today + 3600_000, since: today - 59 * DAY, reading: false, rows, threads, people: {} };
  for (const w of [7, 30]) {
    const built = buildUsageRollup(d, 0, w)!;
    assert.deepEqual(built.chats.map((c) => c.thread), keptByRanking(d, w), `${w} days`);
    assert.equal(built.chats.length, 25, "every one of the 25 kept");
  }
});
