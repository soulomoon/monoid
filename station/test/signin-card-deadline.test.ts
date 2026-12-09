// A sign-in nobody answers is let go the second its day is out though nothing reads it (vault/signin.ts): its card
// closed, its agent told. Nothing is armed or closed before the station has taken up what the process before left
// (`SystemCards.start`); then a waiting sign-in card whose ask is not here, or is over, is closed as the sign-ins say
// which of their cards still wait (sessions/system-cards.ts), quietly if posted a day or more before (else its agent
// told), and those past their day let go, quietly; after it, the rest are let go when theirs comes, and a card a later
// `settle` finds stranded, its agent told. Time is a TestClock's.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Fibers } from "../src/ops/fibers.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import { SignIns } from "../src/vault/signin.ts";

const DAY = 86_400;
const START = 1_800_000_000;
const scopes: Scope.Closeable[] = [];
const fibers: Fibers[] = [];
after(async () => {
  for (const f of fibers) await f.close();
  for (const s of scopes) await Effect.runPromise(Scope.close(s, Exit.void));
});

async function testClock(): Promise<Clock.Clock & { move(ms: number): Promise<void> }> {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(START * 1000));
  return Object.assign(clock, { move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)) });
}

type Card = { thread: number; n: number; ts: string; author: string; at: number; card: unknown };

async function world() {
  const db = new DatabaseSync(":memory:");
  const clock = await testClock();
  const timers = new Fibers("signin deadline test", clock);
  fibers.push(timers);
  const told: { session: string; text: string }[] = [];
  const outcomes: { ts: string; close: boolean; outcome: Record<string, unknown> }[] = [];
  const waiting: Card[] = [];
  const closed: number[] = [];
  // (a card its request's outcome closed, by its ts: as the store closes it, so waiting no more)
  const answered = new Set<string>();
  let n = 0, ids = 0;
  const chat = { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE };
  const store = {
    getSession: (k: string) => (k === "s1" ? { archivedAt: null } : null),
    starter: () => "pat@example.com",
    latestThread: () => ({ connect: "c", thread: chat }) as never,
    sessionThreadById: () => ({ connect: "c", thread: chat }) as never,
    pendingCardHeader: () => null,
    insertMessage: () => [++n],
    withdrawCard: () => true,
    restateCard: () => true,
    subscribe: () => {},
    now: () => clock.currentTimeMillisUnsafe(),
    waitingSystemCards: (at: [number, number], limit: number) =>
      waiting.filter((c) => !closed.includes(c.n) && !answered.has(c.ts) && (c.thread > at[0] || (c.thread === at[0] && c.n > at[1]))).slice(0, limit),
    closeStrandedCard: (_t: number, c: number) => (closed.includes(c) ? false : (closed.push(c), true)),
  };
  const notify = (session: string, text: string) => void told.push({ session, text });
  // (each part opened is a station process of its own, with its own SystemCards, started as the station would)
  let cards = new SystemCards(store as never, notify);
  const open = () => {
    cards = new SystemCards(store as never, notify);
    const hub = { store, chat: () => ({ post: async () => `t${n + 1}` }), shared: () => {}, notify, systemCards: cards };
    return new SignIns({
      db, hub, now: () => clock.currentTimeMillisUnsafe(), after: (ms, f) => timers.after(ms, f), id: () => `g${++ids}`,
      cardOutcomes: { save: (item, save) => { save(); outcomes.push(item); if (item.close) answered.add(item.ts); return String(outcomes.length); } },
      workspace: () => "ws", screenLink: () => null,
      browser: {
        tabs: () => [{ id: "T1", url: "https://github.com/login" }],
        look: async () => ({ username: true, password: true, code: false, blocked: false }),
        drive: async () => ({ state: "left" }),
      },
      vault: { listed: () => null, held: () => null, use: async () => "", keep: async () => "" },
    });
  };
  /// An ask written as a station before this one left it, made `at` (unix seconds).
  const put = (id: string, status: string, at: number, more: Record<string, unknown> = {}) =>
    db.prepare("INSERT INTO signin_asks (id, session, owner, status, body) VALUES (?, 's1', 'pat@example.com', ?, ?)")
      .run(id, status, JSON.stringify({ id, session: "s1", chat: "", owner: "pat@example.com", site: "github.com", tab: "T1", reason: "PR", at, status, thread: 1, cardTs: `t-${id}`, ...more }));
  await open().close();
  const status = (id: string) => (db.prepare("SELECT status FROM signin_asks WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  return { db, clock, told, outcomes, waiting, closed, open, start: () => cards.start(), settleCards: () => cards.settle(), put, status };
}

test("a sign-in nobody answers is let go as its day is out, its card closed and its agent told", async () => {
  const w = await world();
  const signIns = w.open();
  w.start();
  try {
    assert.match(await signIns.ask("s1", { site: "github.com", reason: "看 PR" }), /Asked pat@example.com/);
    const id = "g1";
    await w.clock.move(DAY * 1000);
    assert.equal(w.status(id), "pending", "not before its day is out");
    await w.clock.move(1000);
    assert.equal(w.status(id), "expired");
    assert.deepEqual(w.outcomes.map((o) => [o.close, o.outcome.status]), [[true, "expired"]]);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!.text, /github\.com \(g1\) was let go/);
  } finally { await signIns.close(); }
});

test("after a restart a sign-in past its day is let go quietly as the station starts and one within it when its day is out, its agent told", async () => {
  const w = await world();
  w.put("old", "pending", START - DAY - 10);
  w.put("new", "pending", START - 60);
  const signIns = w.open();
  try {
    await w.clock.move(0);
    assert.deepEqual([w.status("old"), w.status("new")], ["pending", "pending"], "nothing let go before the station starts");
    assert.equal(w.outcomes.length, 0);
    w.start();
    await w.clock.move(0);
    assert.equal(w.status("old"), "expired");
    assert.equal(w.status("new"), "pending");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["t-old"]);
    assert.equal(w.told.length, 0, "what was left before the start is let go quietly");
    await w.clock.move((DAY - 59) * 1000);
    assert.equal(w.status("new"), "expired");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["t-old", "t-new"]);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!.text, /github\.com \(new\) was let go/);
  } finally { await signIns.close(); }
});

test("a waiting sign-in card whose ask is not here or is over is closed as the station starts, quietly if a day old and its agent told if newer, one found later its agent told; one under way or keeping is kept", async () => {
  const w = await world();
  // (a card posted `ago` seconds before the start)
  const card = (n: number, id: string, ago = DAY): Card => ({ thread: 1, n, ts: `t-${id}`, author: "s1", at: (START - ago) * 1000, card: { type: "options", signin: { id } } });
  w.waiting.push(card(1, "gone"), card(2, "person"), card(3, "denied"), card(4, "keeping"), card(5, "due"), card(6, "fresh", 3600));
  w.put("person", "person", START - 2 * DAY);
  w.put("denied", "denied", START);
  w.put("keeping", "done", START, { save: "r_save" });
  w.put("due", "pending", START - DAY - 10);
  const signIns = w.open();
  try {
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.deepEqual(w.closed, []);
    assert.equal(w.status("due"), "pending");
    w.start();
    assert.deepEqual(w.closed, [1, 3, 6]);
    // (one past its day let go by the sign-ins themselves: its card closed with its outcome)
    assert.equal(w.status("due"), "expired");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["t-due"]);
    // (the day-old cards and the ask past its day quietly; the card posted within the day, its agent told once)
    assert.equal(w.told.length, 1, "only the agent of the card posted within the day is told as the station starts");
    assert.equal(w.told[0]!.session, "s1");
    assert.match(w.told[0]!.text, /signin request fresh was closed/);
    // (one stranded once the station runs: closed by a later settle, its agent told)
    w.waiting.push(card(7, "later", 0));
    assert.equal(w.settleCards(), 1);
    assert.deepEqual(w.closed, [1, 3, 6, 7]);
    assert.equal(w.told.length, 2);
    assert.equal(w.told[1]!.session, "s1");
    assert.match(w.told[1]!.text, /signin request later was closed/);
  } finally { await signIns.close(); }
});

test("the next sign-in deadline is read by its index", async () => {
  const w = await world();
  const signIns = w.open();
  w.start();
  try {
    const plan = (w.db.prepare("EXPLAIN QUERY PLAN SELECT json_extract(body, '$.at') AS at FROM signin_asks INDEXED BY signin_asks_pending_at WHERE status = 'pending' ORDER BY json_extract(body, '$.at'), id LIMIT 1")
      .all() as { detail: string }[]).map((r) => r.detail).join("\n");
    assert.match(plan, /signin_asks_pending_at/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  } finally { await signIns.close(); }
});
