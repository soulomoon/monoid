// The Stats index's oldest day and its rows' keys: a build at any hour reads its first day whole, and the rows the
// station tells apart (usagegroups.pion: by chat and by Fast too) stay apart in the index.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BUILD_DAYS, buildFrom, CommaStats, statsRowsOf, type Read, type StationRows } from "../src/comma/stats.ts";
import { wall } from "../src/ops/fibers.ts";

const DAY_MS = 24 * 60 * 60_000;
const quiet = () => () => {};

/// Calls as a station recorded them, read as `outflowUsage` adds them up: by UTC day, from `from` on.
type Call = { at: number; input: number };
const readOf = (calls: Call[], seen: number[]): Read => async (from, to) => {
  seen.push(from);
  const days = new Map<string, number>();
  for (const c of calls) {
    if (c.at < from || c.at >= to) continue;
    const day = new Date(c.at).toISOString().slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + c.input);
  }
  const rows = [...days].map(([day, input]) => ({ day, session: "s", thread: 1, person: "ann@x", account: "cc", runtime: "claude", model: "m", calls: 1, input, cacheRead: 0, cacheWrite: 0, output: 0 }));
  return { stations: [{ usage: { rows, people: {} }, chats: [] }], unread: [] };
};

const inputOf = (stats: CommaStats, day: string): number | undefined => {
  const rows = stats.stats.since(0, 1000).filter((r) => !r.removed).map((r) => JSON.parse(r.json)).filter((r) => r.day === day);
  return rows.length === 0 ? undefined : rows.reduce((n, r) => n + r.input, 0);
};

test("a build at noon reads its oldest day whole: that day's morning is not lost as it nears the window's end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-day-"));
  const realNow = wall.now;
  let stats: CommaStats | undefined;
  try {
    const first = Date.UTC(2026, 10, 1); // the oldest day the later build still covers
    const calls = [{ at: first + 6 * 3600_000, input: 100 }, { at: first + 18 * 3600_000, input: 7 }];
    const seen: number[] = [];
    stats = CommaStats.at(dir, readOf(calls, seen), quiet);
    // At midnight of the next day, the whole of `first` is read.
    wall.now = () => first + DAY_MS;
    stats.build();
    await stats.settled();
    assert.equal(inputOf(stats, "2026-11-01"), 107);
    // At noon BUILD_DAYS later, `first` is still the oldest day covered: it is read from its start, not from noon.
    const noon = first + BUILD_DAYS * DAY_MS + 12 * 3600_000;
    wall.now = () => noon;
    stats.build();
    await stats.settled();
    assert.equal(seen.at(-1), first, "read from the start of the oldest day");
    assert.equal(buildFrom(noon), first);
    assert.equal(inputOf(stats, "2026-11-01"), 107, "the morning's 100 kept, not written over by the afternoon's 7");
  } finally {
    wall.now = realNow;
    stats?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one session's two chats and its Fast calls on one day are rows of their own, adding up to what was spent", () => {
  const row = (thread: number, fast: boolean, input: number) => ({ day: "2026-11-02", session: "s", thread, person: "ann@x", account: "cc", runtime: "claude", model: "m", fast, calls: 1, input, cacheRead: 0, cacheWrite: 0, output: 1 });
  const given: StationRows = { usage: { rows: [row(1, false, 10), row(2, false, 20), row(1, true, 40)], people: {} }, chats: [] };
  const rows = [...statsRowsOf(given, "2026-11-01").values()].map((r) => JSON.parse(r.json));
  assert.equal(rows.length, 3);
  assert.equal(rows.reduce((n, r) => n + r.input, 0), 70);
  assert.deepEqual(rows.map((r) => [r.thread, r.fast]), [[1, false], [2, false], [1, true]]);
  // Written to an index, each stays.
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-day-"));
  const stats = CommaStats.at(dir, async () => ({ stations: [], unread: [] }), quiet);
  try {
    stats.apply([given], [], Date.UTC(2026, 10, 1));
    assert.equal(inputOf(stats, "2026-11-02"), 70);
  } finally {
    stats.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
