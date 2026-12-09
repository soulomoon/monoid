// A login card is kept only while its login is known to run (logins/card-sync.ts): one of this station's as it starts
// (none runs: closed, its agent told), one of a station gone from the workspace, one another station says ended or does
// not know (`login.state`, asked as it is heard from); what is told another station's agent is told again with a
// backoff until taken, at once as that station is heard from. On a TestClock, no sleeps.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Refused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { LoginCardSync, TOLD_AGAIN_MS, loginState, wireLoginCards } from "../src/logins/card-sync.ts";
import type { Login } from "../src/logins/index.ts";
import { QUIET_AFTER_MS, SystemCards } from "../src/sessions/system-cards.ts";
import type { Json } from "../src/store/store.ts";
import { Store, newMessage } from "../src/store/store.ts";

const HERE = "a".repeat(64), THERE = "b".repeat(64), GONE = "c".repeat(64);

function world() {
  const dir = mkdtempSync(join(tmpdir(), "login-card-sync-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope)) as Clock.Clock & { adjust: (d: string) => Effect.Effect<void> };
  const fibers = new Fibers("test", clock);
  const told: [string, string][] = [];
  const cards = new SystemCards(store, (session, text) => told.push([session, text]));
  store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "s1", createdAt: 1, lastActiveAt: 1, ws: "w" } as Parameters<Store["insertSession"]>[0]);
  const thread = store.openThread("ember", "CHAT", "t", "t", null).id;
  store.joinThread(thread, "s1", "ember");
  let ts = 0;
  const post = (card: Json, ago = 0) => {
    store.insertMessage({ ...newMessage(thread, String(++ts), "agent", "s1", "log in here"), card, at: store.now() - ago } as ReturnType<typeof newMessage>);
    return Number(store.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(thread)!.n);
  };
  const waiting = () => (store.db.prepare("SELECT n FROM pending_system_cards ORDER BY n").all() as { n: number }[]).map((r) => r.n);
  const logins = new Map<string, Login>();
  const asked: [string, Json][] = [];
  let answer: (station: string, request: Json) => Promise<Json> = async () => ({});
  let stations: Set<string> | null = new Set([HERE, THERE]);
  const sync = new LoginCardSync({
    cards, fibers, here: () => HERE, stations: () => stations, login: (id) => logins.get(id) ?? null, workspaceOf: () => "w",
    ask: (station, request) => { asked.push([station, request]); return answer(station, request); },
  });
  return {
    store, cards, sync, told, post, waiting, logins, asked, thread,
    setAnswer: (f: typeof answer) => (answer = f),
    setStations: (s: Set<string> | null) => (stations = s),
    move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)),
    close: () => { sync.close(); fibers.close(); store.close(); Effect.runSync(Scope.close(scope, Effect.void as never) as never); rmSync(dir, { recursive: true, force: true }); },
  };
}

const live = (id: string): Login => ({ id, name: "gh", command: ["gh", "auth", "login"], state: "waiting", waiting: true, by: { email: "p@x", name: "P" }, startedAt: 1, expiresAt: 2 } as unknown as Login);

test("as the station starts, a card left a day or more for a login of its own that does not run is closed quietly, one posted since its agent told; one ending later, told", () => {
  const w = world();
  try {
    const gone = w.post({ type: "login", login: "gone1" }, QUIET_AFTER_MS);
    const running = w.post({ type: "login", login: "run1" });
    const mine = w.post({ type: "login", login: "mine1", station: HERE }, QUIET_AFTER_MS + 1);
    const fresh = w.post({ type: "login", login: "fresh1" }, 120_000);
    const theirs = w.post({ type: "login", login: "far1", station: THERE });
    w.logins.set("run1", live("run1"));
    w.cards.holds("login", (c) => w.sync.holds(c));
    // (nothing before the station took up what the process before left)
    assert.equal(w.cards.settle(["login"]), 0);
    assert.equal(w.waiting().length, 5);
    w.cards.start();
    assert.deepEqual(w.waiting(), [running, theirs]);
    assert.ok(!w.waiting().includes(gone) && !w.waiting().includes(mine) && !w.waiting().includes(fresh));
    assert.equal(w.told.length, 1, "left a day before: closed quietly; posted two minutes before the restart: its agent told");
    assert.match(w.told[0]![1], /login fresh1 was closed/);
    // One ended here since closes as its part is asked again, its agent told.
    w.logins.set("run1", { ...live("run1"), endedAt: 5 } as Login);
    assert.equal(w.cards.settle(["login"]), 1);
    assert.deepEqual(w.waiting(), [theirs]);
    assert.equal(w.told.length, 2);
    assert.ok(w.told.every(([s, t]) => s === "s1" && /was closed/.test(t)));
  } finally { w.close(); }
});

test("a card for a login of a station gone from the workspace is closed; while the stations are not known it waits", () => {
  const w = world();
  try {
    const gone = w.post({ type: "login", login: "x1", station: GONE });
    const kept = w.post({ type: "login", login: "x2", station: THERE });
    w.setStations(null);
    w.cards.holds("login", (c) => w.sync.holds(c));
    w.cards.start();
    assert.deepEqual(w.waiting(), [gone, kept]);
    w.setStations(new Set([HERE, THERE]));
    assert.equal(w.cards.settle(["login"]), 1);
    assert.deepEqual(w.waiting(), [kept]);
  } finally { w.close(); }
});

test("cards waiting on another station's logins are asked of it as it is heard from, at most every few minutes", async () => {
  const w = world();
  try {
    const ended = w.post({ type: "login", login: "e1", station: THERE });
    const unknown = w.post({ type: "login", login: "u1", station: THERE });
    const running = w.post({ type: "login", login: "r1", station: THERE });
    w.setAnswer(async (_s, r) => ({ state: r.login === "e1" ? "ended" : r.login === "u1" ? "unknown" : "live" }));
    assert.equal(await w.sync.askOf(THERE), 2);
    assert.deepEqual(w.waiting(), [running]);
    assert.ok(!w.waiting().includes(ended) && !w.waiting().includes(unknown));
    assert.deepEqual(w.asked.map(([s, r]) => [s, r.method, r.workspace]), [[THERE, "login.state", "w"], [THERE, "login.state", "w"], [THERE, "login.state", "w"]]);
    // A station from before answers no login.state: its cards wait.
    w.setAnswer(async () => { throw new Error("unknown method login.state"); });
    assert.equal(await w.sync.askOf(THERE), 0);
    assert.deepEqual(w.waiting(), [running]);
    // Heard from: asked once, not again at each request.
    w.asked.length = 0;
    w.sync.heard(THERE);
    w.sync.heard(THERE);
    await w.move(0);
    assert.equal(w.asked.length, 1);
  } finally { w.close(); }
});

test("a login's end is told another station's agent again with a backoff until taken, and at once as it is heard", async () => {
  const w = world();
  try {
    let fails = 3;
    w.setAnswer(async (_s, r) => { if (r.method === "login.told" && fails-- > 0) throw new Error("not reached"); return {}; });
    w.sync.tell(THERE, { method: "login.told", session: "s9", login: "l1", ended: true, text: "ended" });
    await w.move(0);
    assert.equal(w.asked.length, 1);
    await w.move(TOLD_AGAIN_MS - 1);
    assert.equal(w.asked.length, 1, "not before its backoff");
    await w.move(1);
    assert.equal(w.asked.length, 2);
    // Heard from before the next try (2 s): told at once.
    w.sync.heard(THERE);
    await w.move(0);
    const tells = () => w.asked.filter(([, r]) => r.method === "login.told").length;
    assert.equal(tells(), 3);
    await w.move(4 * TOLD_AGAIN_MS);
    assert.equal(tells(), 4, "taken the fourth time");
    await w.move(60 * 60_000);
    assert.equal(tells(), 4, "nothing more once taken");
  } finally { w.close(); }
});

test("a login here says of itself live, ended or unknown, in its workspace alone", () => {
  assert.equal(loginState(null, "w"), "unknown");
  assert.equal(loginState({ ...live("a"), workspace: "w" } as Login, "w"), "live");
  assert.equal(loginState({ ...live("a"), workspace: "w", endedAt: 3 } as Login, "w"), "ended");
  assert.equal(loginState({ ...live("a"), workspace: "v" } as Login, "w"), "elsewhere");
});

test("an end another station refuses to be told is not told it again", async () => {
  const w = world();
  try {
    w.setAnswer(async () => { throw new Refused("no such login of this station's"); });
    w.sync.tell(THERE, { method: "login.told", session: "s9", login: "l2", ended: true, text: "ended" });
    await w.move(0);
    await w.move(60 * 60_000);
    w.sync.heard(THERE);
    await w.move(0);
    assert.equal(w.asked.filter(([, r]) => r.method === "login.told").length, 1);
  } finally { w.close(); }
});

test("as the logins part wires it: the roster losing a station closes its cards, login.state answers in its workspace, live says what chat_post may post", async () => {
  const w = world();
  try {
    const listeners: (() => void)[] = [];
    let peers = [{ id: HERE }, { id: THERE }, { id: GONE }];
    const cloud = { peersCurrent: true, memberships: () => [{ workspace: "w", peers }], rigs: () => [], listen: (f: () => void) => { listeners.push(f); return () => {}; } };
    const heard: ((peer: string) => void)[] = [];
    const bus = { ask: async () => ({ state: "live" }), heard: (f: (peer: string) => void) => void heard.push(f) };
    const cards = new SystemCards(w.store, () => {});
    const scope = Effect.runSync(Scope.make());
    const fibers = new Fibers("wired", Effect.runSync(Scope.provide(TestClock.make(), scope)));
    const logins = new Map<string, Login>([["run1", { ...live("run1"), workspace: "w" } as Login]]);
    const wired = wireLoginCards({ cards, fibers, here: () => HERE, login: (id) => logins.get(id) ?? null, workspaceOf: () => "w", cloud, bus });
    const far = w.post({ type: "login", login: "x1", station: GONE });
    const kept = w.post({ type: "login", login: "x2", station: THERE });
    const pending = () => (w.store.db.prepare("SELECT n FROM pending_system_cards WHERE n IN (?, ?) ORDER BY n").all(far, kept) as { n: number }[]).map((r) => r.n);
    // (nothing before the station started)
    for (const f of listeners) f();
    assert.deepEqual(pending(), [far, kept]);
    cards.start();
    assert.deepEqual(pending(), [far, kept], "all three stations of the workspace still");
    peers = [{ id: HERE }, { id: THERE }];
    for (const f of listeners) f();
    assert.deepEqual(pending(), [kept], "the one gone from the roster: its card closed");
    assert.equal(heard.length, 1, "heard from other stations");
    assert.equal(wired.state("run1", "w"), "live");
    assert.equal(wired.state("run1", "v"), "elsewhere", "asked in another workspace: not said");
    assert.equal(wired.state("nope", "w"), "unknown");
    assert.equal(wired.state(7, "w"), "unknown");
    assert.equal(wired.live("run1", null), true);
    assert.equal(wired.live("gone1", null), false);
    assert.equal(wired.live("x9", THERE), true, "another station's: taken as so");
    assert.equal(wired.live("x9", GONE), false, "one gone from the workspace: no card for it");
    wired.close();
    fibers.close();
  } finally { w.close(); }
});
