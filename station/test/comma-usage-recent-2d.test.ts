// A spending-only Comma refresh (`usageOf`, not a full hourly build) reads only the last two UTC days of usage
// (`recentUsageFrom`: yesterday's UTC midnight) while keeping the full 31-day `buildFrom` window for `outflowChats`,
// so older stats and tasks are never tombstoned and the hourly full build reconciles anything older than two days.
import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceRead } from "../src/comma/peer.ts";
import { buildFrom, CommaStats, recentUsageFrom, type MovedSaid } from "../src/comma/stats.ts";

const DAY = 86_400_000;
const dayOf = (ms: number) => new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);
const usageRow = (day: string, session: string, input: number, person = "ann@x") =>
  ({ day, session, thread: 1, person, account: "cc", runtime: "claude", model: "m", calls: 1, input, cacheRead: 0, cacheWrite: 0, output: 0 });
const chatRow = (thread: number, title: string, updatedAt: number) =>
  ({ thread, title, createdBy: "ann@x", updatedAt, state: "done", active: false });

const activeUsageByDay = (stats: CommaStats) => {
  const out = new Map<string, number>();
  for (const r of stats.stats.since(0, 1000)) {
    if (r.removed || r.kind !== "usage") continue;
    const j = JSON.parse(r.json);
    out.set(`${j.day}:${j.session}`, j.input);
  }
  return out;
};

const activeTaskThreads = (stats: CommaStats) =>
  stats.tasks.since(0, 1000).filter((r) => !r.removed).map((r) => JSON.parse(r.json).task).sort();

test("recentUsageFrom aligns to yesterday UTC midnight and differs from 31-day buildFrom", () => {
  const noon = Date.UTC(2026, 11, 13, 12, 34, 56);
  assert.equal(recentUsageFrom(noon), Date.UTC(2026, 11, 12, 0, 0, 0));
  assert.equal(recentUsageFrom(Date.UTC(2026, 11, 13, 0, 0, 0)), Date.UTC(2026, 11, 12, 0, 0, 0));
  assert.equal(buildFrom(noon), Date.UTC(2026, 10, 12, 0, 0, 0));
});

test("usageOf refresh narrows outflowUsage to 2 UTC days, keeps 31-day outflowChats (whole), and preserves 5-25d stats and tasks", async () => {
  const now = Date.now();
  const old20d = dayOf(now - 20 * DAY);
  const old7d = dayOf(now - 7 * DAY);
  const yesterday = dayOf(now - DAY);
  const today = dayOf(now);
  const oldChatAt = now - 15 * DAY;
  const freshChatAt = now - 60_000;

  let usageRows = [
    usageRow(old20d, "s-20d", 200),
    usageRow(old7d, "s-7d", 70),
    usageRow(yesterday, "s-yest", 10),
    usageRow(yesterday, "s-drop", 5),
    usageRow(today, "s-today", 1),
  ];
  const chatRows = [
    chatRow(10, "Old 15d chat", oldChatAt),
    chatRow(11, "Fresh chat", freshChatAt),
  ];

  const asked: { op: string; from?: number; to?: number; since?: number }[] = [];
  const read = workspaceRead({
    of: () => ({ workspace: "home", home: true }),
    others: async () => [],
    there: async () => { throw new Error("unused"); },
    here: async (op, args) => {
      if (op === "outflowUsage") {
        asked.push({ op, from: args.from, to: args.to });
        const to = Math.min(args.to, args.from + 32 * DAY);
        const fromDay = dayOf(args.from);
        return JSON.stringify({
          from: args.from,
          to,
          tz: 0,
          since: null,
          rows: usageRows.filter((r) => r.day >= fromDay),
          people: { "ann@x": { email: "ann@x" } },
        });
      }
      asked.push({ op, since: args.since });
      return JSON.stringify({
        chats: chatRows.filter((c) => c.updatedAt >= args.since),
        more: false,
      });
    },
  });

  let tell: ((fast: boolean, moved?: MovedSaid) => void) | null = null;
  const timers: { ms: number; fn: () => void }[] = [];
  const stats = new CommaStats(":memory:", read, (changed) => { tell = changed; return () => {}; }, undefined, undefined, { after: (ms, fn) => { timers.push({ ms, fn }); return () => {}; } });
  try {
    // 1. Initial full build(true) via start(): reads full 31-day span for both usage and chats.
    stats.start();
    await stats.settled();
    assert.equal(asked.filter((a) => a.op === "outflowUsage").length, 1);
    assert.equal(asked[0]!.from, buildFrom(asked[0]!.to!));
    assert.deepEqual([...activeUsageByDay(stats).entries()].sort(), [
      [`${old20d}:s-20d`, 200],
      [`${old7d}:s-7d`, 70],
      [`${yesterday}:s-drop`, 5],
      [`${yesterday}:s-yest`, 10],
      [`${today}:s-today`, 1],
    ]);
    assert.deepEqual(activeTaskThreads(stats), ["10", "11"]);

    // 2. Spending refresh + whole-station chat move:
    //    - s-7d removed from source (simulates historical divergence), s-drop removed from yesterday, s-today updated to 99.
    //    - outflowUsage must receive recentUsageFrom(to) (only 1 read even against 31d cap),
    //      while outflowChats (whole: true) must still receive buildFrom(to).
    asked.length = 0;
    usageRows = [
      usageRow(old20d, "s-20d", 200),
      usageRow(yesterday, "s-yest", 10),
      usageRow(today, "s-today", 99),
    ];
    // Mark whole station moved + spending changed, then fire the spending build (includeUsage=false).
    timers.length = 0;
    tell!(true); // whole=true for ""
    tell!(false); // schedules usageSettle (60s)
    timers.find((t) => t.ms === 60_000)!.fn(); // fires usageSettle -> #spent.add("") + build(false)
    await stats.settled();

    const usageCalls = asked.filter((a) => a.op === "outflowUsage");
    const chatCalls = asked.filter((a) => a.op === "outflowChats");
    assert.equal(usageCalls.length, 1, "2-day span answered in one read");
    assert.equal(usageCalls[0]!.from, recentUsageFrom(usageCalls[0]!.to!), "usageOf passes startOfYesterdayUTC to outflowUsage");
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0]!.since, buildFrom(usageCalls[0]!.to!), "outflowChats keeps full 31-day buildFrom even on whole read");

    // 5-25d stats (s-20d, s-7d) are 100% preserved (zero false tombstone), while yesterday's s-drop is tombstoned and today's s-today updated.
    assert.deepEqual([...activeUsageByDay(stats).entries()].sort(), [
      [`${old20d}:s-20d`, 200],
      [`${old7d}:s-7d`, 70],
      [`${yesterday}:s-yest`, 10],
      [`${today}:s-today`, 99],
    ]);
    // 15-day-old task 10 is 100% preserved under whole:true because outflowChats used buildFrom(now).
    assert.deepEqual(activeTaskThreads(stats), ["10", "11"]);

    // 3. Full hourly build(true): reads full 31-day buildFrom and reconciles/tombstones 7-day-old s-7d + backfills new 12-day-old row.
    asked.length = 0;
    const old12d = dayOf(now - 12 * DAY);
    usageRows = [
      usageRow(old20d, "s-20d", 200),
      usageRow(old12d, "s-12d", 120),
      usageRow(yesterday, "s-yest", 10),
      usageRow(today, "s-today", 99),
    ];
    stats.build(true);
    await stats.settled();
    const fullUsageCalls = asked.filter((a) => a.op === "outflowUsage");
    assert.equal(fullUsageCalls.length, 1);
    assert.equal(fullUsageCalls[0]!.from, buildFrom(fullUsageCalls[0]!.to!), "full build(true) still uses 31-day buildFrom");
    assert.deepEqual([...activeUsageByDay(stats).entries()].sort(), [
      [`${old20d}:s-20d`, 200],
      [`${old12d}:s-12d`, 120],
      [`${yesterday}:s-yest`, 10],
      [`${today}:s-today`, 99],
    ]);
    assert.deepEqual(activeTaskThreads(stats), ["10", "11"]);
  } finally {
    stats.close();
  }
});
