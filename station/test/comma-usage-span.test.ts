// What a Comma connect's build reads of usage: from the start of the day BUILD_DAYS ago until now (stats.ts buildFrom),
// up to a day more than BUILD_DAYS. The reader answers all of it at once; a station from before, which answers 31 days
// at most, is read once more from where it stopped; and a row's person is never another's of `people`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workspaceRead } from "../src/comma/peer.ts";
import { BUILD_DAYS, buildFrom, CommaStats, statsRowsOf } from "../src/comma/stats.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const DAY = 86_400_000;
const quiet = () => () => {};
const empty = async () => ({ stations: [], unread: [] });
// (noon, BUILD_DAYS days after the oldest day a build at that hour reads)
const first = Date.UTC(2026, 10, 1);
const now = first + BUILD_DAYS * DAY + 12 * 3600_000;
const today = new Date(now).toISOString().slice(0, 10);
const row = (day: string, session: string, input: number, person: string | null = "ann@x") =>
  ({ day, session, thread: 1, person, account: "cc", runtime: "claude", model: "m", calls: 1, input, cacheRead: 0, cacheWrite: 0, output: 0 });
const inputOf = (stats: CommaStats, day: string) =>
  stats.stats.since(0, 1000).filter((r) => !r.removed).map((r) => JSON.parse(r.json)).filter((r) => r.day === day).reduce((n, r) => n + r.input, 0);

test("a build after midnight reads its whole span", () => {
  assert.equal(buildFrom(now), first);
  assert.ok(now - first > (BUILD_DAYS) * DAY && now - first < (BUILD_DAYS + 1) * DAY);
});

const binary = pionBinary();
test("the reader answers a build's whole span at once: this morning's spending is read, not taken for gone", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "comma-usage-span-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const reader = readersOf(data, binary);
  const stats = new CommaStats(":memory:", empty, quiet);
  try {
    store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/a", token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x", ws: null });
    const thread = store.openThreadOf("ember", "CHAT", "100.1", "Chat", "ann@x", "a");
    store.joinThread(thread.id, "a", "ember");
    const call = (id: string, at: number, input: number) => [{ id, at, model: "claude-opus-5-5", subagent: false, fast: false, input, cacheRead: 0, cacheWrite: 0,
      cacheWriteLong: 0, output: 1, calls: 1, context: null, window: null }, { turn: null, person: "ann@x", thread: thread.id, profile: "cc" }];
    store.recordUsage("/a.jsonl", { session: "a", offset: 2, model: null }, "claude", [call("old", first + 6 * 3600_000, 100), call("new", now - 6 * 3600_000, 7)] as never);
    const asked: unknown[] = [];
    const read = workspaceRead({ of: () => ({ workspace: "home", home: true }), others: async () => [], there: async () => { throw new Error("unused"); },
      here: async (op, args) => { if (op === "outflowUsage") asked.push({ from: args.from, to: args.to, tz: args.tz }); return reader.read(op, { ...args, lang: "en" }, "en"); } });
    // (yesterday's build kept this morning's spending)
    stats.apply([{ usage: { rows: [row(today, "a", 7)], people: {} }, chats: [] }], [], first);
    const got = await read(first, now);
    assert.deepEqual(asked, [{ from: first, to: now, tz: 0 }], "one read of the whole span");
    assert.equal(got.stations[0]?.usage.to, now);
    assert.deepEqual(got.stations[0]?.usage.rows.map((r: { day: string; input: number }) => [r.day, r.input]), [["2026-11-01", 100], [today, 7]]);
    stats.apply(got.stations, got.unread, first);
    assert.equal(inputOf(stats, "2026-11-01"), 100);
    assert.equal(inputOf(stats, today), 7, "this morning's row kept");
  } finally {
    stats.close();
    reader.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

/// A station from before: its reader answers 31 days at most (ops-usage.ts SPAN_MAX_MS as it was).
const before = (rows: ReturnType<typeof row>[], asked: { from: number; to: number }[], tail?: (u: object) => object) => async (_station: string, op: string, args: string | object) => {
  if (op !== "outflowUsage") return JSON.stringify({ chats: [], more: false });
  const a = (typeof args === "string" ? JSON.parse(args) : args) as { from: number; to: number };
  asked.push({ from: a.from, to: a.to });
  const to = Math.min(a.to, a.from + 31 * DAY);
  const answer = { from: a.from, to, tz: 0, since: null, rows: rows.filter((r) => Date.parse(r.day) >= a.from && Date.parse(r.day) < to), people: asked.length === 1 ? { "ann@x": { email: "ann@x" } } : { "bo@x": { email: "bo@x" } } };
  return JSON.stringify(asked.length > 1 && tail !== undefined ? tail(answer) : answer);
};
const local = (op: string) => JSON.stringify(op === "outflowUsage" ? { rows: [], people: {} } : { chats: [], more: false });

test("a station from before is read once more from where it stopped, its two parts one answer", async () => {
  const asked: { from: number; to: number }[] = [];
  const rows = [row("2026-11-01", "s", 100), row(today, "t", 7, "bo@x")];
  const read = workspaceRead({ of: () => ({ workspace: "home", home: true }), here: async (op) => local(op), others: async () => ["away"], there: before(rows, asked) });
  const got = await read(first, now);
  assert.deepEqual(asked, [{ from: first, to: now }, { from: first + 31 * DAY, to: now }]);
  assert.deepEqual(got.unread, []);
  const usage = got.stations[1]?.usage;
  assert.equal(usage.to, now);
  assert.deepEqual(usage.rows, rows);
  assert.deepEqual(usage.people, { "ann@x": { email: "ann@x" }, "bo@x": { email: "bo@x" } });
  const stats = new CommaStats(":memory:", empty, quiet);
  try {
    stats.apply([{ station: "away", usage: { rows: [row(today, "t", 7, "bo@x")], people: {} }, chats: [] }], [], first);
    stats.apply(got.stations, got.unread, first);
    assert.equal(inputOf(stats, today), 7, "this morning's row kept");
    assert.equal(inputOf(stats, "2026-11-01"), 100);
  } finally { stats.close(); }
  // (a span a station from before answers whole is read once)
  const once: { from: number; to: number }[] = [];
  await workspaceRead({ of: () => ({ workspace: "home", home: true }), here: async (op) => local(op), others: async () => ["away"], there: before(rows, once) })(first, first + 31 * DAY);
  assert.equal(once.length, 1);
  // (one that stopped within a day, its days the first part's too: refused before a second read)
  const mid: { from: number; to: number }[] = [];
  const within = await workspaceRead({ of: () => ({ workspace: "home", home: true }), here: async (op) => local(op), others: async () => ["away"], there: before(rows, mid) })(first + 3600_000, now);
  assert.equal(mid.length, 1);
  assert.deepEqual(within.unread, ["away"]);
});

for (const [name, tail] of [
  ["its rest without rows", (u: object) => ({ ...u, rows: null })],
  ["its rest from elsewhere", (u: { from: number }) => ({ ...u, from: u.from + 1 })],
  ["its rest cut short", (u: { to: number }) => ({ ...u, to: u.to - 1 })],
  ["a row of its rest without its key", (u: object) => ({ ...u, rows: [{ day: "2026-12-02" }] })],
] as [string, (u: object) => object][]) {
  test(`a station from before whose rest is short (${name}) keeps its rows from before`, async () => {
    const asked: { from: number; to: number }[] = [];
    const read = workspaceRead({ of: () => ({ workspace: "home", home: true }), here: async (op) => local(op), others: async () => ["away"],
      there: before([row("2026-11-01", "s", 100), row(today, "t", 7)], asked, tail) });
    const stats = new CommaStats(":memory:", empty, quiet);
    try {
      stats.apply([{ station: "away", usage: { rows: [row(today, "t", 7)], people: {} }, chats: [] }], [], first);
      const got = await read(first, now);
      assert.equal(asked.length, 2);
      assert.deepEqual(got.unread, ["away"]);
      assert.deepEqual(stats.apply(got.stations, got.unread, first), { stats: 0, tasks: 0 });
      assert.equal(inputOf(stats, today), 7);
    } finally { stats.close(); }
  });
}

test("a row with no person is no one's of the answer's people", () => {
  // (as an answer is read: JSON's `__proto__` is a key of its own)
  const people = JSON.parse('{"null":{"email":"mallory@x"},"__proto__":{"email":"eve@x"}}');
  const given = { usage: { rows: [row("2026-11-02", "s", 1, null), row("2026-11-02", "t", 1, "__proto__"), row("2026-11-02", "u", 1, "toString")], people }, chats: [] };
  const rows = [...statsRowsOf(given, "2026-11-01").values()].map((r) => JSON.parse(r.json));
  assert.deepEqual(rows.map((r) => [r.session, r.person, r.personRef]), [["s", null, null], ["t", "eve@x", "__proto__"], ["u", "toString", "toString"]]);
});
