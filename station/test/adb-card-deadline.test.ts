// A phone request nobody decides is let go after a day as a rig's is (adb/grants.ts `#live`, `#arm`): refused as
// unattended as it is read or as its day ends, read or not, its card closed and its agent told, so the card does not
// keep its chat waiting for ever. Nothing is armed or closed before the station has taken up what the process before
// left (`SystemCards.start`); then a card whose request is not here is closed (quietly if posted a day or more before,
// else its agent told) and one already past its day let go, quietly (no agent told); after it, a request reaching its
// day, or a card a later `settle` finds stranded, tells its agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Clock } from "effect";
import { PhoneGrants } from "../src/adb/grants.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { STILLFAIL_SURFACE, Store } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const DAY = 86400_000;
const WS = "work";

async function world(timed = true) {
  const t = testClock();
  await t.adjust(1_800_000_000_000);
  const now = () => t.clock.currentTimeMillisUnsafe();
  const store = Store.open(":memory:", null, t.clock);
  for (const key of ["a", "b"]) {
    store.insertSession({ key, connect: "app", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 1, createdBy: "pat@example.com", ws: WS });
    const thread = store.openThread(STILLFAIL_SURFACE, `C${key}`, "1.1", null, null);
    store.joinThread(thread.id, key, "app");
  }
  const told: string[] = [];
  const notify = (_s: string, text: string) => void told.push(text);
  let n = 0;
  let ids = 0;
  const open: PhoneGrants[] = [];
  // (each part made is a station process of its own, with its own SystemCards, started as the station would: `start`)
  let cards = new SystemCards(store, notify);
  const make = () => {
    cards = new SystemCards(store, notify);
    const hub = {
      store,
      ...(timed ? { clock: t.clock as Clock.Clock } : {}),
      systemCards: cards,
      chat: () => ({ post: async () => `2.${++n}` }),
      shared: () => {},
      notify,
    };
    const g = new PhoneGrants({ db: store.db, hub: hub as never, home: () => WS, title: () => null, now, id: () => `q${++ids}` });
    open.push(g);
    return g;
  };
  const start = () => cards.start();
  const settleCards = () => cards.settle();
  const waiting = () => store.waitingSystemCards([-1, -1], 16).map((c) => (c.card as { adb: { request: string } }).adb.request);
  const status = (id: string) => (store.db.prepare("SELECT status FROM adb_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  const pass = async (ms: number) => {
    await settle();
    await t.adjust(ms);
    await settle();
  };
  const close = async () => {
    for (const g of open) await g.close();
    store.close();
  };
  return { store, told, make, start, settleCards, waiting, status, pass, close };
}

test("a phone request nobody reads is refused as its day ends: its card closed, its agent told", async () => {
  const w = await world();
  try {
    const grants = w.make();
    w.start();
    const { id } = await grants.ask("a", "debug the app");
    assert.deepEqual(w.waiting(), [id]);
    await w.pass(DAY - 1000);
    assert.equal(w.status(id), "pending", "not before its day is over");
    await w.pass(1000);
    assert.equal(w.status(id), "denied");
    assert.deepEqual(w.waiting(), [], "its card waits no more");
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!, new RegExp(`${id} to debug pat@example.com's phone was refused \\(`));
  } finally {
    await w.close();
  }
});

test("a phone request past its day is let go as it is read, with no clock to wait on it", async () => {
  const w = await world(false);
  try {
    const grants = w.make();
    w.start();
    const { id } = await grants.ask("a", "debug the app");
    await w.pass(DAY - 1000);
    assert.deepEqual(grants.ofOwner("pat@example.com").map((r) => r.id), [id]);
    await w.pass(1000);
    assert.deepEqual(grants.ofOwner("pat@example.com"), []);
    assert.equal(w.status(id), "denied");
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1);
    // (asked again, a new request: not the one let go)
    const again = await grants.ask("a", "debug the app");
    assert.notEqual(again.id, id);
    assert.equal(again.status, "pending");
  } finally {
    await w.close();
  }
});

test("as the station starts, a phone request past its day is let go at once, quietly, and one within it as its own ends, its agent told", async () => {
  const w = await world();
  try {
    const before = w.make();
    w.start();
    const old = (await before.ask("a", "debug")).id;
    await w.pass(12 * 3600_000);
    const recent = (await before.ask("b", "debug")).id;
    await before.close();
    await w.pass(13 * 3600_000);
    assert.deepEqual([w.status(old), w.status(recent)], ["pending", "pending"]);
    w.make();
    await w.pass(0);
    assert.deepEqual([w.status(old), w.status(recent)], ["pending", "pending"], "nothing let go before the station starts");
    assert.deepEqual(w.waiting(), [old, recent]);
    w.start();
    await w.pass(0);
    assert.deepEqual([w.status(old), w.status(recent)], ["denied", "pending"]);
    assert.deepEqual(w.waiting(), [recent]);
    assert.equal(w.told.length, 0, "what was left before the start is let go quietly");
    await w.pass(11 * 3600_000);
    assert.equal(w.status(recent), "denied");
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!, new RegExp(`${recent} to debug pat@example.com's phone was refused \\(`));
  } finally {
    await w.close();
  }
});

test("a phone card whose request is not here is closed as the station starts, quietly if a day old and its agent told if newer, and one found later its agent told", async () => {
  const w = await world();
  try {
    // (a station before, never started: one card posted a day before this start, one an hour before, both requests lost)
    const before = w.make();
    const old = (await before.ask("a", "debug")).id;
    w.store.db.prepare("DELETE FROM adb_requests WHERE id = ?").run(old);
    await w.pass(DAY - 3600_000);
    const fresh = (await before.ask("b", "debug")).id;
    w.store.db.prepare("DELETE FROM adb_requests WHERE id = ?").run(fresh);
    await before.close();
    await w.pass(3600_000);
    const grants = w.make();
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.deepEqual(w.waiting(), [old, fresh]);
    w.start();
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1, "the day-old card closed quietly, the newer one's agent told once");
    assert.match(w.told[0]!, new RegExp(`adb request ${fresh} was closed`));
    // (one stranded once the station runs: closed by a later settle, its agent told)
    const later = (await grants.ask("b", "debug")).id;
    w.store.db.prepare("DELETE FROM adb_requests WHERE id = ?").run(later);
    assert.equal(w.settleCards(), 1);
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 2);
    assert.match(w.told[1]!, new RegExp(`adb request ${later} was closed`));
  } finally {
    await w.close();
  }
});

test("the phone requests past their day are found by their index, a page at a time", async () => {
  const w = await world();
  try {
    w.make();
    w.start();
    const plan = (sql: string, ...args: number[]) => (w.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((p) => p.detail).join("; ");
    const first = plan("SELECT json_extract(body, '$.at') AS at FROM adb_requests WHERE status = 'pending' ORDER BY json_extract(body, '$.at') LIMIT 1");
    assert.match(first, /adb_requests_by_status_at/);
    const due = plan("SELECT body FROM adb_requests WHERE status = 'pending' AND json_extract(body, '$.at') <= ? ORDER BY json_extract(body, '$.at') LIMIT ?", 0, 64);
    assert.match(due, /adb_requests_by_status_at/);
    assert.doesNotMatch(`${first}; ${due}`, /TEMP B-TREE/);
  } finally {
    await w.close();
  }
});
