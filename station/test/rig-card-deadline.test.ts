// A rig request nobody decides is let go as its day ends (rigs/requests.ts `#arm`), read or not: refused as unattended,
// its card closed and its agent told, so the card does not keep its chat waiting for ever. Nothing is armed or closed
// before the station has taken up what the process before left (`SystemCards.start`); then a card whose request is not
// here is closed (quietly if posted a day or more before, else its agent told) and one already past its day let go,
// quietly; after it, a request reaching its day, or a card a later `settle` finds stranded, tells its agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RigRequests } from "../src/rigs/requests.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { STILLFAIL_SURFACE, Store } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const DAY = 86400_000;
const WS = "work";
const RIG = { id: "aa".repeat(32), name: "build-box", owner: "pat", owner_email: "pat@example.com" };

async function world() {
  const t = testClock();
  await t.adjust(1_800_000_000_000);
  const now = () => t.clock.currentTimeMillisUnsafe();
  const store = Store.open(":memory:", null, t.clock);
  store.insertSession({ key: "a", connect: "app", runtime: "claude", profile: "cc", workspace: "/w/a", token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "lee@example.com", ws: WS });
  const thread = store.openThread(STILLFAIL_SURFACE, "C1", "1.1", null, null);
  store.joinThread(thread.id, "a", "app");
  const told: string[] = [];
  const notify = (_s: string, text: string) => void told.push(text);
  let n = 0;
  let ids = 0;
  const open: RigRequests[] = [];
  // (each part made is a station process of its own, with its own SystemCards, started as the station would: `start`)
  let cards = new SystemCards(store, notify);
  const make = () => {
    cards = new SystemCards(store, notify);
    const hub = { store, clock: t.clock, systemCards: cards, chat: () => ({ post: async () => `2.${++n}` }), shared: () => {}, notify };
    const r = new RigRequests({
      db: store.db, hub: hub as never, home: () => WS, self: () => "bb".repeat(32), title: () => "chat", now,
      bring: async () => { throw new Error("away"); }, release: () => {}, id: () => `r${++ids}`,
    });
    open.push(r);
    return r;
  };
  const waiting = () => store.waitingSystemCards([-1, -1], 16).map((c) => (c.card as { rig: { request: string } }).rig.request);
  const status = (id: string) => (store.db.prepare("SELECT status FROM rig_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  const ask = async (r: RigRequests, device?: string) => (await r.ask("a", RIG, WS, "build", undefined, undefined, device === undefined ? undefined : { id: device, name: device })).id;
  const pass = async (ms: number) => {
    await settle();
    await t.adjust(ms);
    await settle();
  };
  const close = async () => {
    for (const r of open) await r.close();
    store.close();
  };
  return { store, told, make, start: () => cards.start(), settleCards: () => cards.settle(), waiting, status, ask, pass, close };
}

test("a rig request nobody reads is refused as its day ends: its card closed, its agent told", async () => {
  const w = await world();
  try {
    const requests = w.make();
    w.start();
    const id = await w.ask(requests);
    assert.deepEqual(w.waiting(), [id]);
    await w.pass(DAY - 1000);
    assert.equal(w.status(id), "pending", "not before its day is over");
    await w.pass(1000);
    assert.equal(w.status(id), "denied");
    assert.deepEqual(w.waiting(), [], "its card waits no more");
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!, new RegExp(`${id} for the tasks-only station build-box was refused \\(`));
  } finally {
    await w.close();
  }
});

test("as the station starts, a rig request past its day is let go at once, quietly, and one within it as its own ends, its agent told", async () => {
  const w = await world();
  try {
    const before = w.make();
    w.start();
    const old = await w.ask(before, "d1");
    await w.pass(12 * 3600_000);
    const recent = await w.ask(before, "d2");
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
    assert.match(w.told[0]!, new RegExp(`${recent} for the device d2 \\(on the tasks-only station build-box\\) was refused \\(`));
  } finally {
    await w.close();
  }
});

test("a rig card whose request is not here is closed as the station starts, quietly if a day old and its agent told if newer, and one found later its agent told", async () => {
  const w = await world();
  try {
    // (a station before, never started: one card posted a day before this start, one an hour before, both requests lost)
    const before = w.make();
    const old = await w.ask(before);
    w.store.db.prepare("DELETE FROM rig_requests WHERE id = ?").run(old);
    await w.pass(DAY - 3600_000);
    const fresh = await w.ask(before, "d1");
    w.store.db.prepare("DELETE FROM rig_requests WHERE id = ?").run(fresh);
    await before.close();
    await w.pass(3600_000);
    const requests = w.make();
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.deepEqual(w.waiting(), [old, fresh]);
    w.start();
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1, "the day-old card closed quietly, the newer one's agent told once");
    assert.match(w.told[0]!, new RegExp(`rig request ${fresh} was closed`));
    // (one stranded once the station runs: closed by a later settle, its agent told)
    const later = await w.ask(requests, "d9");
    w.store.db.prepare("DELETE FROM rig_requests WHERE id = ?").run(later);
    assert.equal(w.settleCards(), 1);
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 2);
    assert.match(w.told[1]!, new RegExp(`rig request ${later} was closed`));
  } finally {
    await w.close();
  }
});

test("the rig requests past their day are found by their index, a page at a time", async () => {
  const w = await world();
  try {
    w.make();
    w.start();
    const plan = (sql: string, ...args: number[]) => (w.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((p) => p.detail).join("; ");
    const first = plan("SELECT json_extract(body, '$.at') AS at FROM rig_requests WHERE status = 'pending' ORDER BY json_extract(body, '$.at') LIMIT 1");
    assert.match(first, /rig_requests_by_status_at/);
    const due = plan("SELECT body FROM rig_requests WHERE status = 'pending' AND json_extract(body, '$.at') <= ? ORDER BY json_extract(body, '$.at') LIMIT ?", 0, 64);
    assert.match(due, /rig_requests_by_status_at/);
    assert.doesNotMatch(`${first}; ${due}`, /TEMP B-TREE/);
  } finally {
    await w.close();
  }
});
