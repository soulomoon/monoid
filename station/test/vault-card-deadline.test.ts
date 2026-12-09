// A vault request nobody decides is let go at its deadline (a day) though nothing reads it: its card closed, its agent
// told. Nothing is armed or closed before the station has taken up what the process before left (`SystemCards.start`);
// then a waiting vault card whose request is not here is closed as the vault says which of its cards still wait
// (sessions/system-cards.ts), quietly if posted a day or more before (else its agent told), and those past their
// deadline let go, quietly; one asking to keep a secret lost as the station restarted, still within its day, let go
// with its agent told; after it, the rest are let go when theirs comes, and a card a later `settle` finds stranded, its
// agent told. Time is a TestClock's.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

const DAY = 86_400;
const START = 1_800_000_000;
const scopes: Scope.Closeable[] = [];
after(async () => { for (const s of scopes) await Effect.runPromise(Scope.close(s, Exit.void)); });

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
  const vaults = new VaultStore(db);
  const clock = await testClock();
  const told: { session: string; text: string }[] = [];
  const outcomes: { thread: number; ts: string; close: boolean; outcome: Record<string, unknown> }[] = [];
  const waiting: Card[] = [];
  const closed: number[] = [];
  // (a card its request's outcome closed, by its ts: as the store closes it, so waiting no more)
  const answered = new Set<string>();
  const store = {
    subscribe() {},
    now: () => clock.currentTimeMillisUnsafe(),
    getSession: (k: string) => (k === "s" ? { ws: "w", archivedAt: null } : null),
    waitingSystemCards: (at: [number, number], limit: number) =>
      waiting.filter((c) => !closed.includes(c.n) && !answered.has(c.ts) && (c.thread > at[0] || (c.thread === at[0] && c.n > at[1]))).slice(0, limit),
    closeStrandedCard: (_t: number, n: number) => (closed.includes(n) ? false : (closed.push(n), true)),
  };
  const notify = (session: string, text: string) => void told.push({ session, text });
  // (each vault opened is a station process of its own, with its own SystemCards, started as the station would)
  let cards = new SystemCards(store as never, notify);
  const open = () => {
    cards = new SystemCards(store as never, notify);
    const hub = { store, notify, systemCards: cards };
    return new Secrets({
      db, vaults, plain: {} as never, data: ".", proxy: {} as never, home: () => "w", lock: () => null,
      hub: hub as never, clock, now: () => clock.currentTimeMillisUnsafe(),
      cardOutcomes: { save: (item, save) => { save(); outcomes.push(item); if (item.close) answered.add(item.ts); return String(outcomes.length); } },
    });
  };
  /// A request waiting since `at` (unix seconds), its card at `ts` in thread 1.
  const put = (id: string, at: number) => db.prepare("INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES ('w', ?, 's', 'pending', ?, 1, ?)")
    .run(id, JSON.stringify({ id, ws: "w", vault: "v", item: "i", session: "s", chat: "", mode: "env", reason: "deploy", box: "", at, status: "pending" }), `c-${id}`);
  // (the vault's tables made by one opened and closed again, as a station before this one)
  await open().close();
  const status = (id: string) => (db.prepare("SELECT status FROM vault_requests WHERE ws = 'w' AND id = ?").get(id) as { status: string } | undefined)?.status;
  return { db, clock, told, outcomes, waiting, closed, open, start: () => cards.start(), settleCards: () => cards.settle(), put, status };
}

test("a vault request nobody reads is let go at its deadline, its card closed and its agent told", async () => {
  const w = await world();
  w.put("r1", START - 100);
  w.put("r2", START + 3600);
  const secrets = w.open();
  w.start();
  try {
    assert.equal(w.status("r1"), "pending");
    await w.clock.move((DAY - 101) * 1000);
    assert.equal(w.status("r1"), "pending", "not before its day is out");
    await w.clock.move(1000);
    assert.equal(w.status("r1"), "expired");
    assert.deepEqual(w.outcomes.map((o) => [o.ts, o.close, o.outcome.status]), [["c-r1", true, "expired"]]);
    assert.equal(w.told.length, 1);
    assert.equal(w.told[0]!.session, "s");
    assert.match(w.told[0]!.text, /r1[\s\S]*within a day/);
    assert.equal(w.status("r2"), "pending");
    // (the next one armed once the first was let go)
    await w.clock.move(3700 * 1000);
    assert.equal(w.status("r2"), "expired");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["c-r1", "c-r2"]);
    assert.equal(w.told.length, 2);
  } finally { await secrets.close(); }
});

test("after a restart a request past its deadline is let go quietly as the station starts and one not yet past it when its day is out, its agent told", async () => {
  const w = await world();
  w.put("old", START - DAY - 10);
  w.put("new", START - 60);
  const secrets = w.open();
  try {
    await w.clock.move(0);
    assert.deepEqual([w.status("old"), w.status("new")], ["pending", "pending"], "nothing let go before the station starts");
    assert.equal(w.outcomes.length, 0);
    w.start();
    await w.clock.move(0);
    assert.equal(w.status("old"), "expired");
    assert.equal(w.status("new"), "pending");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["c-old"]);
    assert.equal(w.told.length, 0, "what was left before the start is let go quietly");
    await w.clock.move((DAY - 60) * 1000);
    assert.equal(w.status("new"), "expired");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["c-old", "c-new"]);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!.text, /new[\s\S]*within a day/);
  } finally { await secrets.close(); }
});

test("a waiting vault card whose request is not here is closed as the station starts, quietly if a day old and its agent told if newer, one found later its agent told; one still waiting is kept", async () => {
  const w = await world();
  // (a card posted `ago` seconds before the start)
  const card = (n: number, request: string, ago = DAY): Card => ({ thread: 1, n, ts: `c-${request}`, author: "s", at: (START - ago) * 1000, card: { type: "options", vault: { request } } });
  w.waiting.push(card(1, "gone"), card(2, "live"), card(3, "due"), card(4, "fresh", 3600));
  w.put("live", START - 10);
  w.put("due", START - DAY - 10);
  const secrets = w.open();
  try {
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.deepEqual(w.closed, []);
    assert.equal(w.status("due"), "pending");
    w.start();
    assert.deepEqual(w.closed, [1, 4], "only the cards whose request is missing are closed as stranded");
    assert.equal(w.status("live"), "pending");
    // (one past its deadline let go by the vault itself: its card closed with its outcome)
    assert.equal(w.status("due"), "expired");
    assert.deepEqual(w.outcomes.map((o) => o.ts), ["c-due"]);
    // (the day-old card and the one past its deadline quietly; the card posted within the day, its agent told once)
    assert.equal(w.told.length, 1, "only the agent of the card posted within the day is told as the station starts");
    assert.equal(w.told[0]!.session, "s");
    assert.match(w.told[0]!.text, /vault request fresh was closed/);
    // (one stranded once the station runs: closed by a later settle, its agent told)
    w.waiting.push(card(5, "later", 0));
    assert.equal(w.settleCards(), 1);
    assert.deepEqual(w.closed, [1, 4, 5]);
    assert.equal(w.told.length, 2);
    assert.equal(w.told[1]!.session, "s");
    assert.match(w.told[1]!.text, /vault request later was closed/);
  } finally { await secrets.close(); }
});

test("a request to keep a secret still within its day whose secret was lost as the station restarted is let go as the station starts, its agent told", async () => {
  const w = await world();
  const save = { kind: "token", name: "Deploy Key", modes: ["env"], hosts: [] };
  w.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES ('w', 'kept', 's', 'pending', ?, 1, 'c-kept')")
    .run(JSON.stringify({ id: "kept", ws: "w", vault: "v", item: "i", session: "s", chat: "", mode: "env", reason: "deploy", box: "", at: START - 3600, status: "pending", save }));
  // (its card a day old: the request is what tells its agent, not the card's age)
  w.waiting.push({ thread: 1, n: 1, ts: "c-kept", author: "s", at: (START - DAY) * 1000, card: { type: "options", vault: { request: "kept" } } });
  const secrets = w.open();
  try {
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.equal(w.status("kept"), "pending");
    w.start();
    assert.equal(w.status("kept"), "expired");
    assert.deepEqual(w.outcomes.map((o) => [o.ts, o.close, o.outcome.status]), [["c-kept", true, "expired"]]);
    assert.deepEqual(w.closed, [], "closed by its outcome, not as stranded");
    assert.equal(w.told.length, 1, "its agent told once though the station is starting");
    assert.equal(w.told[0]!.session, "s");
    assert.match(w.told[0]!.text, /Deploy Key[\s\S]*lost as the station restarted/);
  } finally { await secrets.close(); }
});

test("the next deadline is read by its index, kept by the requests' own writes", async () => {
  const w = await world();
  const plan = (sql: string, ...args: unknown[]) => (w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[]).map((r) => r.detail).join("\n");
  const secrets = w.open();
  w.start();
  assert.match(plan("SELECT at FROM vault_pending_deadline INDEXED BY vault_pending_deadline_at ORDER BY at, ws, id LIMIT 1"), /vault_pending_deadline_at/);
  w.put("r1", START);
  assert.deepEqual(w.db.prepare("SELECT ws, id, at FROM vault_pending_deadline").all().map((r) => ({ ...r })), [{ ws: "w", id: "r1", at: START }]);
  w.db.prepare("UPDATE vault_requests SET status = 'denied' WHERE id = 'r1'").run();
  assert.deepEqual(w.db.prepare("SELECT id FROM vault_pending_deadline").all(), []);
  await secrets.close();
});
