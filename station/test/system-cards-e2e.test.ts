// Each part that holds a system card's request (phone, password, rig, vault, sign-in), end to end on a real Store, a
// real SystemCards over it and a real CardOutcomeWorker, its time a TestClock's: nothing is closed before the station
// starts though the part said `holds`; as it starts (`SystemCards.start`) a card a day old whose request is not here
// and one whose request is past its day are closed quietly (no agent told), one posted within the day whose request is
// not here closed with its agent told once, the one still within its day kept; and as that day ends its request is let
// go by the part's own timer, its card closed through the card outbox and its agent told once
// (sessions/system-cards.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PhoneGrants } from "../src/adb/grants.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Passwords } from "../src/passwords/passwords.ts";
import { RigRequests } from "../src/rigs/requests.ts";
import { Proxy } from "../src/secret-run/proxy.ts";
import { strandedNotice, SystemCards, type SystemCardKind } from "../src/sessions/system-cards.ts";
import { cardEditPage, cardMessagePage, cardOutcomeHeads, type CardOutcomeSaver } from "../src/store/card-outbox.ts";
import { CardOutcomeWorker } from "../src/store/card-outbox-worker.ts";
import { STILLFAIL_SURFACE, Store } from "../src/store/store.ts";
import { SignIns } from "../src/vault/signin.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { vaultStore } from "../src/vault/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;
const WS = "work";
const SESSIONS = ["a", "b", "c", "d"] as const;
type Who = (typeof SESSIONS)[number];

/// One station's store, cards, outbox and clock, with sessions a, b, c, d each in a chat of its own.
async function station() {
  const t = testClock();
  await t.adjust(T0);
  const now = () => t.clock.currentTimeMillisUnsafe();
  const store = Store.open(":memory:", null, t.clock);
  const threads = {} as Record<Who, number>;
  for (const key of SESSIONS) {
    store.insertSession({ key, connect: "app", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 1, createdBy: "pat@example.com", ws: WS });
    const thread = store.openThread(STILLFAIL_SURFACE, `C${key}`, "1.1", null, null);
    store.joinThread(thread.id, key, "app");
    threads[key] = thread.id;
  }
  const told: { session: string; text: string }[] = [];
  const notify = (session: string, text: string) => void told.push({ session, text });
  const systemCards = new SystemCards(store, notify);
  const worker = new CardOutcomeWorker(store, Promise.resolve(),
    async (thread, target, before) => cardEditPage(store.db, thread, target, before),
    async (thread, target, before) => cardMessagePage(store.db, thread, target, before));
  /// What the parts hand the real outbox (a pass-through: the worker queues and says each as ever).
  const saved: { thread: number; ts: string; close: boolean; status: unknown }[] = [];
  const outbox: CardOutcomeSaver = {
    save: (item, save) => {
      saved.push({ thread: item.thread, ts: item.ts, close: item.close, status: (item.outcome as { status?: unknown }).status });
      return worker.save(item, save);
    },
  };
  let posts = 0;
  const hub = {
    store, clock: t.clock, systemCards, notify,
    chat: () => ({ post: async () => `2.${++posts}` }),
    shared: () => {},
  };
  const pass = async (ms: number) => {
    await settle();
    await t.adjust(ms);
    await settle();
  };
  /// The card a session's chat holds (its one system card), as the store has it.
  const card = (who: Who) => {
    const row = store.db.prepare("SELECT n, ts FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'agent' AND card IS NOT NULL ORDER BY n DESC LIMIT 1")
      .get(threads[who]) as { n: number; ts: string } | undefined;
    assert.ok(row, `session ${who} has a card`);
    return row;
  };
  const closed = (who: Who) => store.db.prepare("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?").get(threads[who], card(who).n) !== undefined;
  const waiting = (who: Who) => store.db.prepare("SELECT 1 FROM pending_system_cards WHERE thread = ? AND n = ?").get(threads[who], card(who).n) !== undefined;
  const queued = (who?: Who) => saved.filter((x) => who === undefined || (x.thread === threads[who] && x.ts === card(who).ts));
  /// The card's last word on its post: the latest edit of it (the outbox's), its `field`.
  const lastSaid = (who: Who, field: string) => {
    const { n } = card(who);
    const row = store.db.prepare("SELECT card FROM entries WHERE thread = ? AND kind = 'edit' AND target = ? ORDER BY n DESC LIMIT 1").get(threads[who], n) as { card: string | null } | undefined;
    return row?.card == null ? undefined : (JSON.parse(row.card) as Record<string, { outcome?: { status?: string } }>)[field];
  };
  return { t, now, store, threads, told, systemCards, worker, outbox, hub, pass, card, closed, waiting, queued, lastSaid };
}
type Station = Awaited<ReturnType<typeof station>>;

/// A part under test: its requests asked or put (a, b, c, d), a's and b's 25 h before the start, c's and d's 13 h, a's
/// and d's then gone.
type Part = {
  field: string;
  /// What a request let go at its day's end becomes.
  ended: string;
  status(id: string): string | undefined;
  close(): Promise<void>;
};
type Made = Part & { ids: Record<Who, string> };

async function check(name: string, make: (s: Station) => Promise<Made>) {
  const s = await station();
  let part: Made | undefined;
  try {
    part = await make(s);
    const { ids, field, ended, status } = part;
    // Before the start: every card waits, none closed, nothing queued, nobody told, though `holds` was said.
    for (const who of SESSIONS) {
      assert.equal(s.waiting(who), true, `${name}: ${who}'s card waits before the start`);
      assert.equal(s.closed(who), false, `${name}: ${who}'s card is not closed before the start`);
    }
    assert.equal(status(ids.a), undefined, `${name}: a's request is not here`);
    assert.equal(status(ids.d), undefined, `${name}: d's request is not here`);
    assert.equal(status(ids.b), "pending");
    assert.equal(status(ids.c), "pending");
    assert.deepEqual(s.queued(), [], `${name}: no outcome queued before the start`);
    assert.equal(s.told.length, 0, `${name}: nobody told before the start`);

    s.systemCards.start();
    await s.pass(0);
    // (a) stranded a day old and (b) past its day: closed, quietly; (d) stranded within the day: closed, its agent told.
    for (const who of ["a", "b", "d"] as const) {
      assert.equal(s.closed(who), true, `${name}: ${who}'s card closed as the station starts`);
      assert.equal(s.waiting(who), false, `${name}: ${who}'s card waits no more`);
    }
    assert.equal(status(ids.b), ended, `${name}: b's request let go as the station starts`);
    assert.deepEqual(s.told.map((x) => x.session), ["d"], `${name}: only d's agent told of what the start closed`);
    assert.equal(s.told[0]!.text, strandedNotice({ thread: s.threads.d, n: s.card("d").n, ts: s.card("d").ts, author: "d", at: 0, request: { kind: field as SystemCardKind, id: ids.d } }),
      `${name}: d's agent told its card was closed`);
    // (b's outcome went through the outbox, and the worker said it on its card; a's and d's cards were only closed)
    assert.deepEqual(s.queued("a"), [], `${name}: a's card had no outcome to say`);
    assert.deepEqual(s.queued("d"), [], `${name}: d's card had no outcome to say`);
    assert.deepEqual(s.queued("b").map((x) => [x.close, x.status]), [[true, ended]], `${name}: b's outcome queued, closing it`);
    assert.equal(cardOutcomeHeads(s.store.db, "0").length, 0, `${name}: the outbox drained`);
    assert.equal(s.lastSaid("b", field)?.outcome?.status, ended, `${name}: b's card says its outcome`);
    // (c) within its day: kept.
    assert.equal(status(ids.c), "pending");
    assert.equal(s.waiting("c"), true, `${name}: c's card still waits`);
    assert.equal(s.closed("c"), false);

    // c's day ends: its own timer lets it go, through the outbox, its agent told once.
    await s.pass(11 * HOUR - 2000);
    assert.equal(status(ids.c), "pending", `${name}: c not let go before its day is out`);
    await s.pass(4000);
    assert.equal(status(ids.c), ended, `${name}: c let go as its day ends`);
    assert.deepEqual(s.queued("c").map((x) => [x.close, x.status]), [[true, ended]], `${name}: c's outcome queued in the outbox, closing it`);
    assert.equal(s.closed("c"), true, `${name}: c's card closed`);
    assert.equal(s.waiting("c"), false, `${name}: c's card waits no more`);
    assert.equal(cardOutcomeHeads(s.store.db, "0").length, 0, `${name}: the outbox drained`);
    assert.equal(s.lastSaid("c", field)?.outcome?.status, ended, `${name}: c's card says its outcome`);
    assert.deepEqual(s.told.map((x) => x.session), ["d", "c"], `${name}: c's agent told once, nobody else`);
    assert.match(s.told[1]!.text, new RegExp(ids.c));
  } finally {
    await part?.close();
    await s.worker.close();
    s.store.close();
  }
}

/// Asks a and b at T0, c and d 12 h on, a's and d's requests then dropped, and 13 h more pass with the station down.
async function asked(s: Station, ask: (who: Who) => Promise<string>, drop: (id: string) => void): Promise<Record<Who, string>> {
  const a = await ask("a");
  const b = await ask("b");
  drop(a);
  await s.pass(12 * HOUR);
  const c = await ask("c");
  const d = await ask("d");
  drop(d);
  await s.pass(13 * HOUR);
  return { a, b, c, d };
}

/// Puts what a station before left: a card in each chat, a's and b's posted 25 h before the start, c's and d's 13 h; b's
/// request 25 h old, c's 13 h, a's and d's none.
async function left(s: Station, put: (who: Who, id: string, at: number, ts: string) => void, cardOf: (id: string) => unknown): Promise<Record<Who, string>> {
  const ids = { a: "ra", b: "rb", c: "rc", d: "rd" };
  const post = (who: Who) => void s.store.insertMessage({ thread: s.threads[who], ts: `9.${who}`, authorKind: "agent", author: who, text: "card", card: cardOf(ids[who]) as never });
  post("a");
  post("b");
  await s.pass(12 * HOUR);
  post("c");
  post("d");
  await s.pass(13 * HOUR);
  const secs = Math.floor(s.now() / 1000);
  put("b", ids.b, secs - 25 * 3600, "9.b");
  put("c", ids.c, secs - 13 * 3600, "9.c");
  await s.pass(0);
  return ids;
}

test("a phone card: a day-old stranded one and one past its due closed quietly at the start, a newer stranded one its agent told, the rest let go at its deadline through the outbox", async () => {
  await check("adb", async (s) => {
    let n = 0;
    const grants = new PhoneGrants({ db: s.store.db, hub: s.hub as never, cardOutcomes: s.outbox, home: () => WS, title: () => null, now: s.now, id: () => `p${++n}` });
    const status = (id: string) => (s.store.db.prepare("SELECT status FROM adb_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
    const ids = await asked(s, async (who) => (await grants.ask(who, "debug the app")).id,
      (id) => void s.store.db.prepare("DELETE FROM adb_requests WHERE id = ?").run(id));
    return { ids, field: "adb", ended: "denied", status, close: () => grants.close() };
  });
});

test("a password card: a day-old stranded one and one past its due closed quietly at the start, a newer stranded one its agent told, the rest let go at its deadline through the outbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cards-e2e-pw-"));
  try {
    await check("password", async (s) => {
      const proxy = new Proxy(join(dir, "proxy"), s.now);
      const pw = new Passwords({ db: s.store.db, data: dir, home: () => WS, now: s.now, hub: s.hub, proxy, cardOutcomes: s.outbox });
      const status = (id: string) => (s.store.db.prepare("SELECT status FROM password_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
      const ids = await asked(s, async (who) => (JSON.parse(await pw.ask(who, { name: `Token ${who}`, reason: "deploy", mode: "env" })) as { request: string }).request,
        (id) => void s.store.db.prepare("DELETE FROM password_requests WHERE id = ?").run(id));
      return { ids, field: "password", ended: "expired", status, close: async () => { await pw.close(); proxy.close(); } };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rig card: a day-old stranded one and one past its due closed quietly at the start, a newer stranded one its agent told, the rest let go at its deadline through the outbox", async () => {
  const RIG = { id: "aa".repeat(32), name: "build-box", owner: "pat", owner_email: "pat@example.com" };
  await check("rig", async (s) => {
    let n = 0;
    const rigs = new RigRequests({
      db: s.store.db, hub: s.hub as never, cardOutcomes: s.outbox, home: () => WS, self: () => "bb".repeat(32), title: () => "chat", now: s.now,
      bring: async () => { throw new Error("away"); }, release: () => {}, id: () => `r${++n}`,
    });
    const status = (id: string) => (s.store.db.prepare("SELECT status FROM rig_requests WHERE id = ?").get(id) as { status: string } | undefined)?.status;
    const ids = await asked(s, async (who) => (await rigs.ask(who, RIG, WS, "build", undefined)).id,
      (id) => void s.store.db.prepare("DELETE FROM rig_requests WHERE id = ?").run(id));
    return { ids, field: "rig", ended: "denied", status, close: () => rigs.close() };
  });
});

test("a vault card: a day-old stranded one and one past its due closed quietly at the start, a newer stranded one its agent told, the rest let go at its deadline through the outbox", async () => {
  await check("vault", async (s) => {
    const db = s.store.db;
    const secrets = new Secrets({
      db, vaults: vaultStore(db), plain: {} as never, data: ".", proxy: {} as never, home: () => WS, lock: () => null,
      hub: s.hub as never, clock: s.t.clock, now: s.now, cardOutcomes: s.outbox,
    });
    const status = (id: string) => (db.prepare("SELECT status FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { status: string } | undefined)?.status;
    const ids = await left(s,
      (who, id, at, ts) => void db.prepare("INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES (?, ?, ?, 'pending', ?, ?, ?)")
        .run(WS, id, who, JSON.stringify({ id, ws: WS, vault: "v", item: "i", session: who, chat: "", mode: "env", reason: "deploy", box: "", at, status: "pending" }), s.threads[who], ts),
      (id) => ({ type: "options", options: [], vault: { request: id, name: "Prod Token", reason: "deploy", mode: "env", hosts: [] } }));
    return { ids, field: "vault", ended: "expired", status, close: () => secrets.close() };
  });
});

test("a sign-in card: a day-old stranded one and one past its due closed quietly at the start, a newer stranded one its agent told, the rest let go at its deadline through the outbox", async () => {
  await check("signin", async (s) => {
    const db = s.store.db;
    const timers = new Fibers("signin e2e", s.t.clock);
    const signIns = new SignIns({
      db, hub: s.hub as never, cardOutcomes: s.outbox, now: s.now, after: (ms, f) => timers.after(ms, f),
      workspace: () => WS, screenLink: () => null,
      browser: { tabs: () => [], look: async () => ({ username: true, password: true, code: false, blocked: false }), drive: async () => ({ state: "left" }) },
      vault: { listed: () => null, held: () => null, use: async () => "", keep: async () => "" },
    });
    const status = (id: string) => (db.prepare("SELECT status FROM signin_asks WHERE id = ?").get(id) as { status: string } | undefined)?.status;
    const ids = await left(s,
      (who, id, at, ts) => void db.prepare("INSERT INTO signin_asks (id, session, owner, status, body) VALUES (?, ?, 'pat@example.com', 'pending', ?)")
        .run(id, who, JSON.stringify({ id, session: who, chat: "", owner: "pat@example.com", site: "github.com", tab: "T1", reason: "PR", at, status: "pending", thread: s.threads[who], cardTs: ts })),
      (id) => ({ type: "options", options: [], signin: { id, site: "github.com" } }));
    return { ids, field: "signin", ended: "expired", status, close: async () => { await signIns.close(); await timers.close(); } };
  });
});
