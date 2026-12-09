// A password request nobody decides is let go as its day ends (passwords.ts `#arm`), read or not: its card closed and
// its agent told, so the card does not keep its chat waiting for ever. Nothing is armed or closed before the station
// has taken up what the process before left (`SystemCards.start`); then a card whose request is not here is closed
// (`holds`, quietly if posted a day or more before, else its agent told) and one already past its day let go, quietly;
// after it, a request reaching its day, or a card a later `settle` finds stranded, tells its agent.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Passwords } from "../src/passwords/passwords.ts";
import { Proxy } from "../src/secret-run/proxy.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { STILLFAIL_SURFACE, Store } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const DAY = 86400_000;
const WS = "ws_dl";

async function world() {
  const t = testClock();
  await t.adjust(1_800_000_000_000);
  const now = () => t.clock.currentTimeMillisUnsafe();
  const store = Store.open(":memory:", null, t.clock);
  store.insertSession({ key: "a", connect: "app", runtime: "claude", profile: "cc", workspace: "/w/a", token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "pat@example.com", ws: WS });
  const thread = store.openThread(STILLFAIL_SURFACE, "C1", "1.1", null, null);
  store.joinThread(thread.id, "a", "app");
  const told: string[] = [];
  const notify = (_s: string, text: string) => void told.push(text);
  let n = 0;
  const dir = mkdtempSync(join(tmpdir(), "sf-pw-dl-"));
  const proxy = new Proxy(join(dir, "proxy"), now);
  const open: Passwords[] = [];
  // (each part made is a station process of its own, with its own SystemCards, started as the station would: `start`)
  let cards = new SystemCards(store, notify);
  const make = () => {
    cards = new SystemCards(store, notify);
    const hub = { store, clock: t.clock, systemCards: cards, chat: () => ({ post: async () => `2.${++n}` }), shared: () => {}, notify };
    const pw = new Passwords({ db: store.db, data: dir, home: () => WS, now, hub, proxy });
    open.push(pw);
    return pw;
  };
  const waiting = () => store.waitingSystemCards([-1, -1], 16).map((c) => (c.card as { password: { request: string } }).password.request);
  const status = (id: string) => (store.db.prepare("SELECT status FROM password_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  const ask = async (pw: Passwords, name: string) => (JSON.parse(await pw.ask("a", { name, reason: "deploy", mode: "env" })) as { request: string }).request;
  // (a wait begun is on the clock once its fiber has gone on: settle before moving time, and after for what it ran)
  const pass = async (ms: number) => {
    await settle();
    await t.adjust(ms);
    await settle();
  };
  const close = async () => {
    for (const pw of open) await pw.close();
    proxy.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, told, make, start: () => cards.start(), settleCards: () => cards.settle(), waiting, status, ask, pass, close };
}

test("a password request nobody reads is let go as its day ends: its card closed, its agent told", async () => {
  const w = await world();
  try {
    const pw = w.make();
    w.start();
    const id = await w.ask(pw, "Prod Token");
    assert.deepEqual(w.waiting(), [id]);
    await w.pass(DAY);
    assert.equal(w.status(id), "pending", "not before its day is over");
    await w.pass(1000);
    assert.equal(w.status(id), "expired");
    assert.deepEqual(w.waiting(), [], "its card waits no more");
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!, new RegExp(`${id} \\(Prod Token\\) expired`));
  } finally {
    await w.close();
  }
});

test("as the station starts, a request past its day is let go at once, quietly, and one within it as its own ends, its agent told", async () => {
  const w = await world();
  try {
    const before = w.make();
    w.start();
    const old = await w.ask(before, "Old");
    await w.pass(12 * 3600_000);
    const recent = await w.ask(before, "Recent");
    await before.close();
    // (the station down meanwhile: nothing is waited on)
    await w.pass(13 * 3600_000);
    assert.deepEqual([w.status(old), w.status(recent)], ["pending", "pending"]);
    w.make();
    await w.pass(0);
    assert.deepEqual([w.status(old), w.status(recent)], ["pending", "pending"], "nothing let go before the station starts");
    assert.deepEqual(w.waiting(), [old, recent]);
    w.start();
    await w.pass(0);
    assert.deepEqual([w.status(old), w.status(recent)], ["expired", "pending"]);
    assert.deepEqual(w.waiting(), [recent]);
    assert.equal(w.told.length, 0, "what was left before the start is let go quietly");
    await w.pass(11 * 3600_000 + 1000);
    assert.equal(w.status(recent), "expired");
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!, new RegExp(`${recent} \\(Recent\\) expired`));
  } finally {
    await w.close();
  }
});

test("a password card whose request is not here is closed as the station starts, quietly if a day old and its agent told if newer, and one found later its agent told", async () => {
  const w = await world();
  try {
    // (a station before, never started: one card posted a day before this start, one an hour before, both requests lost)
    const before = w.make();
    const old = await w.ask(before, "Lost");
    w.store.db.prepare("DELETE FROM password_requests WHERE id = ?").run(old);
    await w.pass(DAY - 3600_000);
    const fresh = await w.ask(before, "Fresh");
    w.store.db.prepare("DELETE FROM password_requests WHERE id = ?").run(fresh);
    await before.close();
    await w.pass(3600_000);
    const pw = w.make();
    assert.equal(w.settleCards(), 0, "none closed before the start");
    assert.deepEqual(w.waiting(), [old, fresh]);
    w.start();
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 1, "the day-old card closed quietly, the newer one's agent told once");
    assert.match(w.told[0]!, new RegExp(`password request ${fresh} was closed`));
    // (one stranded once the station runs: closed by a later settle, its agent told)
    const later = await w.ask(pw, "Later");
    w.store.db.prepare("DELETE FROM password_requests WHERE id = ?").run(later);
    assert.equal(w.settleCards(), 1);
    assert.deepEqual(w.waiting(), []);
    assert.equal(w.told.length, 2);
    assert.match(w.told[1]!, new RegExp(`password request ${later} was closed`));
  } finally {
    await w.close();
  }
});

test("the requests past their day are found by their index, a page at a time", async () => {
  const w = await world();
  try {
    w.make();
    w.start();
    const plan = (sql: string, ...args: number[]) => (w.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((p) => p.detail).join("; ");
    assert.match(plan("SELECT at FROM password_requests WHERE status = 'pending' ORDER BY at LIMIT 1"), /password_requests_by_status_at/);
    const due = plan("SELECT body FROM password_requests WHERE status = 'pending' AND at < ? ORDER BY at LIMIT ?", 0, 64);
    assert.match(due, /password_requests_by_status_at/);
    assert.doesNotMatch(due, /TEMP B-TREE/);
  } finally {
    await w.close();
  }
});
