// Signing in to a site from a card (vault/signin.ts 登录态 "Signing in from a card"): one call of the
// agent's, the vault's sign-in asked for where it keeps one; else a card the person answers from their app, what their
// password manager gave typed in by the station step by step, a code asked on the card, a person given the tab where
// only they can go on, the agent told when the page left its sign-in and kept in the vault, with no card of its own,
// once it says it is signed in. Nothing waits on time: the browser and the vault are the test's.
import assert from "node:assert/strict";
import { signinRefusalCode } from "../src/vault/refusal-codes.ts";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Driven, FormField, FormValues } from "../src/browser/signin-form.ts";
import type { Request } from "../src/vault/crypto.ts";
import { FARVIEW_UNSUPPORTED, SignIns, siteOf } from "../src/vault/signin.ts";
import { type LoginRule, loginMatches, loginRuleOf } from "../src/browser/login-match.ts";
import { TabForm, drive } from "../src/browser/signin-form.ts";
import { vaultTools } from "../src/vault/tool.ts";
import { installSigninSaveIndex, queueSigninSave, stepSigninSaveIndex } from "./reference/backfill/signin-save-index.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import { dbFile } from "./temp-dir.ts";

const tick = () => new Promise((r) => setImmediate(r));

function world(o: { listed?: string; held?: string; surface?: string; db?: DatabaseSync; previousGone?: Promise<void>; isFarview?: boolean } = {}) {
  const cards: { ts: string; card: any; text: string }[] = [];
  const withdrawn: string[] = [];
  const told: string[] = [];
  const driven: { values: FormValues; used: FormField[] }[] = [];
  const rules: (LoginRule | undefined)[] = [];
  const kept: { site: string; made: (r: string) => void }[] = [];
  const used: string[] = [];
  const answers: Driven[] = [];
  const subscribers: ((c: { type: string; key?: string }) => void)[] = [];
  const sessions = new Map<string, { archivedAt?: number | null }>([["s1", {}]]);
  let n = 0;
  let hidden = false;
  let now = 1_800_000_000_000;
  let tabs = [{ id: "T1", url: "https://github.com/login" }];
  let form = { username: true, password: true, code: false, blocked: false };
  const hub = {
    store: {
      getSession: (k: string) => sessions.get(k) ?? null,
      starter: () => "pat@example.com",
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: o.surface ?? STILLFAIL_SURFACE } }) as any,
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: o.surface ?? STILLFAIL_SURFACE } }) as any,
      insertMessage: (m: any) => {
        cards.push({ ts: m.ts, card: m.card, text: m.text });
        hidden = false;
        return [++n];
      },
      pendingCardHeader: (): [{ ts: string }, unknown] | null => hidden || cards.length === 0 ? null : [{ ts: cards.at(-1)!.ts }, cards.at(-1)!.card],
      withdrawCard: (_a: string, _t: number, ts: string) => (withdrawn.push(ts), true),
      restateCard: (_a: string, _t: number, ts: string, f: (was: any) => any) => {
        const c = cards.find((x) => x.ts === ts)!;
        c.card = f(c.card);
        return true;
      },
      subscribe: (f: (c: { type: string; key?: string }) => void) => void subscribers.push(f),
    },
    chat: () => ({ post: async () => `t${n + 1}` }),
    shared: () => {},
    notify: (_s: string, text: string) => void told.push(text),
  };
  const timers: (() => void)[] = [];
  const db = o.db ?? new DatabaseSync(":memory:");
  const signIns = new SignIns({
    db, hub, now: () => now, after: (_ms, f) => (timers.push(f), () => {}),
    backfill: { previousGone: o.previousGone },
    workspace: () => "ws", screenLink: (tab) => `https://app/w/ws/s/st/screen/browser%3A${tab}`, id: () => "g1",
    browser: {
      tabs: () => tabs,
      look: async () => form,
      drive: async (_s, _t, _site, values, usedFields, given) => {
        driven.push({ values: { ...values }, used: [...usedFields] });
        rules.push(given);
        const a = answers.shift() ?? { state: "left" };
        for (const k of ["username", "password", "code"] as const) if (values[k] !== undefined && a.state !== "person") usedFields.add(k);
        return a;
      },
      ...(o.isFarview !== undefined ? { isFarview: () => o.isFarview === true } : {}),
    },
    vault: {
      listed: () => o.listed ?? null,
      held: () => o.held ?? null,
      use: async (_s, item) => (used.push(item), `Asked for ${item}.`),
      keep: async (_s, site, _reason, made) => {
        kept.push({ site, made });
        made("r_save");
        return `Asked to keep ${site}.`;
      },
    },
  });
  return {
    db, hub, signIns, cards, withdrawn, told, driven, rules, kept, used, answers, timers, hideCard: () => { hidden = true; }, showCard: () => { hidden = false; }, pass: (ms: number) => { now += ms; },
    setTabs: (t: typeof tabs) => void (tabs = t), setForm: (f: typeof form) => void (form = f),
    archive: (s: string) => {
      sessions.set(s, { archivedAt: 1 });
      for (const f of subscribers) f({ type: "session", key: s });
    },
  };
}

test("an active sign-in is found without reading the session's completed sign-ins", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  const insert = w.db.prepare("INSERT INTO signin_asks (id, session, owner, status, body) VALUES (?, 's1', 'pat@example.com', 'done', ?)");
  for (let n = 0; n < 200; n++) insert.run(`old-${n}`, JSON.stringify({ id: `old-${n}`, session: "s1", site: "github.com", status: "done" }));
  let read = 0;
  w.db.function("count_signin", (body) => { read++; return body; });
  const prepare = w.db.prepare.bind(w.db);
  let selected = "";
  w.db.prepare = ((sql: string) => {
    if (sql.startsWith("SELECT body FROM signin_asks WHERE session = ?")) selected = sql;
    return prepare(sql.replace("SELECT body FROM signin_asks WHERE session = ?",
      "SELECT count_signin(body) AS body FROM signin_asks WHERE session = ?"));
  }) as typeof w.db.prepare;
  assert.match(await w.signIns.ask("s1", { site: "github.com" }), /waits for pat@example.com/);
  assert.equal(read, 1, "only the active sign-in is read");
  const plan = (prepare(`EXPLAIN QUERY PLAN ${selected}`).all("s1", "pending", "filling", "code", "person", "left") as { detail: string }[])
    .map((r) => r.detail).join(" | ");
  assert.match(plan, /signin_asks_by_session \(session=\? AND status=\?\)/);
  read = 0;
  w.archive("s1");
  assert.equal(read, 1, "archiving also reads only active sign-ins");
  assert.equal(w.signIns.get("g1")!.status, "ended");
});

test("a sign-in reask does not post after its chat is archived during old card preparation", async () => {
  const w = world(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await w.signIns.ask("s1", { site: "github.com", reason: "look" });
    w.hideCard();
    let ready = false;
    (w.hub.store as any).pendingCardHeaderIfReady = () => ready ? w.hub.store.pendingCardHeader() : undefined;
    (w.hub as any).prepareCardPosts = async () => { started.resolve(); await release.promise; ready = true; };
    const reask = w.signIns.ask("s1", { site: "github.com", reask: true });
    void reask.catch(() => {});
    const waiting = await Promise.race([started.promise.then(() => true), reask.then(() => false, () => false)]);
    assert.equal(waiting, true, "the reask waits for old card preparation");
    w.archive("s1");
    release.resolve();
    await assert.rejects(reask, /archived or gone/);
    assert.equal(w.cards.length, 1);
  } finally { release.resolve(); await w.signIns.close(); w.db.close(); }
});

test("a cancelled sign-in reask does not post after old card preparation", async () => {
  const w = world(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const controller = new AbortController();
  try {
    await w.signIns.ask("s1", { site: "github.com", reason: "look" });
    w.hideCard();
    let ready = false, passed: AbortSignal | undefined;
    (w.hub.store as any).pendingCardHeaderIfReady = () => ready ? w.hub.store.pendingCardHeader() : undefined;
    (w.hub as any).prepareCardPosts = async (_threads: number[], signal?: AbortSignal) => { passed = signal; started.resolve(); await release.promise; ready = true; };
    const tool = vaultTools(null as never, () => "/chat/s1", w.signIns).find((t) => t.name === "sign_in")!;
    const reask = tool.run("s1", { site: "github.com", reask: true }, controller.signal);
    void reask.catch(() => {});
    assert.equal(await Promise.race([started.promise.then(() => true), reask.then(() => false, () => false)]), true);
    assert.equal(passed, controller.signal);
    controller.abort();
    release.resolve();
    const error = await reask.then(() => null, (e: Error) => e);
    assert.equal(w.cards.length, 1, "the cancelled call did not issue a new card");
    assert.equal(error?.name, "AbortError");
  } finally { release.resolve(); await w.signIns.close(); w.db.close(); }
});

test("a sign-in reask does not record a card after final old-card preparation", async () => {
  const w = world(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await w.signIns.ask("s1", { site: "github.com", reason: "look" });
    w.hideCard();
    let reads = 0, ready = false;
    (w.hub.store as any).pendingCardHeaderIfReady = () => ++reads === 1 || ready ? w.hub.store.pendingCardHeader() : undefined;
    (w.hub as any).prepareCardPosts = async () => { started.resolve(); await release.promise; ready = true; };
    const reask = w.signIns.ask("s1", { site: "github.com", reask: true });
    const waiting = await Promise.race([started.promise.then(() => true), reask.then(() => false)]);
    assert.equal(waiting, true, "the final card check waits for preparation");
    w.archive("s1");
    release.resolve();
    await reask;
    assert.equal(w.cards.length, 1, "an archived chat did not get another card");
  } finally { release.resolve(); await w.signIns.close(); w.db.close(); }
});

test("a vault decision finds its sign-in without reading the session's completed sign-ins", async () => {
  const w = world();
  const insert = w.db.prepare("INSERT INTO signin_asks (id,session,owner,status,body) VALUES (?,'s1','pat@example.com','done',?)");
  for (let n=0; n<500; n++) insert.run(`old-${n}`, JSON.stringify({ id: `old-${n}`, session: "s1", site: "github.com", status: "done" }));
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  w.signIns.fill("pat@example.com", "ws", "g1", { username: "pat", password: "pw", keep: true });
  await tick();
  await w.signIns.ask("s1", { site: "github.com", done: true });
  let examined = 0;
  w.db.function("json_extract", { deterministic: true }, (body, path) => {
    if (path === "$.save") examined++;
    return JSON.parse(String(body))[String(path).slice(2)] ?? null;
  });
  w.signIns.heard({ id: "r_save", session: "s1", status: "granted", save: { kind: "browser" } } as unknown as Request);
  assert.equal(w.cards[0]!.card.signin.outcome.kept, "granted");
  assert.ok(examined <= 1, `only the sign-in for this save is examined (examined ${examined})`);
});

test("a pending old sign-in decision is recovered after the previous station exits", async () => {
  const db = new DatabaseSync(dbFile("signin-recovered-"), { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE signin_asks (id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX signin_asks_by_session ON signin_asks (session, status);`);
  const insert = db.prepare("INSERT INTO signin_asks VALUES (?, 's1', 'pat@example.com', 'done', ?)");
  db.exec("BEGIN");
  for (let n=0; n<130; n++) insert.run(`old-${n}`, JSON.stringify({ id:`old-${n}`, session:"s1", owner:"pat@example.com", status:"done", save:`save-${n}` }));
  db.exec("COMMIT");
  const previous = Promise.withResolvers<void>();
  const w = world({ db, previousGone: previous.promise });
  try {
    w.signIns.heard({ id:"save-129", session:"s1", status:"granted", save:{kind:"browser"} } as unknown as Request);
    await Promise.resolve();
    assert.equal(w.signIns.get("old-129")!.kept, undefined);
    previous.resolve();
    while (w.signIns.get("old-129")!.kept !== "granted") await tick();
    assert.equal(w.signIns.get("old-128")!.kept, undefined);
  } finally { previous.resolve(); await w.signIns.close(); db.close(); }
});

test("a recovered sign-in decision finishes updating its card after an interruption", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE signin_asks (id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX signin_asks_by_session ON signin_asks (session, status);`);
  db.prepare("INSERT INTO signin_asks VALUES ('old', 's1', 'pat@example.com', 'done', ?)")
    .run(JSON.stringify({id:"old",session:"s1",owner:"pat@example.com",status:"done",site:"github.com",save:"save",kept:"granted",thread:1,cardTs:"old-card"}));
  installSigninSaveIndex(db);
  stepSigninSaveIndex(db, "s1");
  queueSigninSave(db, "s1", "save", "granted");
  const previous = Promise.withResolvers<void>();
  const w = world({ db, previousGone: previous.promise });
  w.cards.push({ ts:"old-card", card:{signin:{}}, text:"" });
  try {
    previous.resolve();
    await Promise.resolve();
    await tick();
    assert.equal(w.cards[0]!.card.signin.outcome.kept, "granted");
    assert.deepEqual(w.withdrawn, ["old-card"]);
    assert.equal(db.prepare("SELECT 1 FROM signin_save_pending").get(), undefined);
  } finally { previous.resolve(); await w.signIns.close(); db.close(); }
});

test("a site as asked: its host, without scheme, path, port or www.", () => {
  assert.equal(siteOf("https://www.GitHub.com/login?x=1"), "github.com");
  assert.equal(siteOf("accounts.google.com:443"), "accounts.google.com");
});

test("an expired sign-in is not reissued as an actionable card", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  w.hideCard();
  w.pass(86401_000);
  await assert.rejects(w.signIns.ask("s1", { site: "github.com", reask: true }), /expired/);
  assert.equal(w.cards.length, 1);
  assert.equal(w.signIns.get("g1")!.status, "expired");
});

test("a still-needed sign-in can be asked again after its card stopped waiting", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  w.hideCard();
  assert.match(await w.signIns.ask("s1", { site: "github.com" }), /card is no longer pending/);
  assert.equal(w.cards.length, 1, "checking does not ask the person again");
  w.cards.push({ ts: "another", text: "another question", card: { type: "text" } });
  w.showCard();
  await assert.rejects(w.signIns.ask("s1", { site: "github.com", reask: true }), /Another card is pending/);
  w.hideCard();
  await w.signIns.ask("s1", { site: "github.com", reask: true });
  assert.equal(w.cards.length, 3);
  assert.equal(w.cards[2]!.card.signin.id, "g1", "the original sign-in is reused");
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", { username: "pat", password: "pw" }), null);
  await tick();
  assert.equal(w.cards[2]!.card.signin.outcome.status, "left");
});

test("a sign-in the vault keeps (or grants already) is asked for as any secret: no card of the sign-in's", async () => {
  const w = world({ listed: "i_gh" });
  assert.match(await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" }), /Asked for i_gh/);
  assert.deepEqual(w.used, ["i_gh"]);
  assert.equal(w.cards.length, 0);
  const held = world({ held: "Granted already." });
  assert.match(await held.signIns.ask("s1", { site: "github.com", reason: "看 PR" }), /Granted already/);
  // ran out: asked anew
  const again = world({ listed: "i_gh" });
  await again.signIns.ask("s1", { site: "github.com", reason: "看 PR", again: true });
  assert.equal(again.used.length, 0);
  assert.equal(again.cards.length, 1);
});

test("none kept: a card on the chat's tab on the site, refused without one or without a sign-in form there", async () => {
  const w = world();
  w.setTabs([]);
  await assert.rejects(w.signIns.ask("s1", { site: "github.com", reason: "看 PR" }), /no tab on github.com/);
  w.setTabs([{ id: "T1", url: "https://github.com/" }]);
  w.setForm({ username: false, password: false, code: false, blocked: false });
  await assert.rejects(w.signIns.ask("s1", { site: "github.com", reason: "看 PR" }), /no sign-in form/);
  await assert.rejects(w.signIns.ask("s1", { site: "github.com" }), /reason is required/);
  w.setForm({ username: true, password: true, code: false, blocked: false });
  const said = await w.signIns.ask("s1", { site: "https://github.com/login", reason: "看 PR" });
  assert.match(said, /card in your chat/);
  assert.equal(w.cards.length, 1);
  assert.equal(w.cards[0]!.text, "要登录 github.com：看 PR");
  assert.equal(w.cards[0]!.card.assignee, "pat@example.com");
  assert.deepEqual(w.cards[0]!.card.signin, { id: "g1", site: "github.com", origin: "https://github.com", farview: false, reason: "看 PR", screen: "browser:T1" });
  // asked again meanwhile: the same one
  assert.match(await w.signIns.ask("s1", { site: "github.com", reason: "again" }), /waits for pat@example.com/);
  assert.equal(w.cards.length, 1);
});

test("in Slack there is no card: the words give the tab's screen", async () => {
  const w = world({ surface: "slack" });
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(w.cards[0]!.card, null);
  assert.match(w.cards[0]!.text, /screen\/browser%3AT1/);
});

test("filled from the person's app: typed in step by step, a code asked on the card, the agent told once the page left its sign-in, kept with no card of its own once it says so", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  // only the person the agent works for, in its workspace
  assert.match(w.signIns.fill("eve@x.com", "ws", "g1", { password: "pw" })!, /only the person/);
  assert.equal(signinRefusalCode(w.signIns.fill("eve@x.com", "ws", "g1", { password: "pw" })!)?.key, "station.refused.signin.notYours");
  assert.match(w.signIns.fill("pat@example.com", "other", "g1", { password: "pw" })!, /no such sign-in/);
  assert.equal(signinRefusalCode(w.signIns.fill("pat@example.com", "other", "g1", { password: "pw" })!)?.key, "station.refused.signin.gone");
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", {})!, /nothing to fill/);
  assert.equal(signinRefusalCode(w.signIns.fill("pat@example.com", "ws", "g1", {})!)?.key, "station.refused.signin.nothing");
  w.answers.push({ state: "code" });
  assert.equal(w.signIns.fill("Pat@Example.com", "ws", "g1", { username: "pat", password: "pw", keep: true }), null);
  assert.equal(w.cards[0]!.card.signin.outcome.status, "filling");
  await tick();
  assert.deepEqual(w.cards[0]!.card.signin.outcome, { status: "code", keep: true });
  assert.equal(w.told.length, 0);
  // the code: typed with what was given before, the account and password not again
  w.answers.push({ state: "left" });
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", { code: "123456" }), null);
  await tick();
  assert.deepEqual(w.driven[1], { values: { username: "pat", password: "pw", code: "123456" }, used: ["username", "password"] });
  assert.equal(w.cards[0]!.card.signin.outcome.status, "left");
  assert.match(w.told[0]!, /left its sign-in.*done: true.*keeps the sign-in in their vault/s);
  assert.doesNotMatch(w.told[0]!, /pw|123456/, "nothing typed told");
  // the agent looked: kept, the request on the card for the app to approve in place; its card waits for that
  assert.match(await w.signIns.ask("s1", { site: "github.com", done: true }), /Signed in to github.com. Asked to keep github.com/);
  assert.equal(w.kept[0]!.site, "github.com");
  assert.deepEqual(w.cards[0]!.card.signin.outcome, { status: "done", keep: true, save: "r_save" });
  assert.deepEqual(w.withdrawn, []);
  w.signIns.heard({ id: "r_save", session: "s1", status: "granted", save: { kind: "browser" } } as unknown as Request);
  assert.equal(w.cards[0]!.card.signin.outcome.kept, "granted");
  assert.deepEqual(w.withdrawn, ["t1"]);
  // done: answered no more
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", { password: "pw" })!, /done already/);
  assert.equal(signinRefusalCode(w.signIns.fill("pat@example.com", "ws", "g1", { password: "pw" })!)?.key, "station.refused.signin.ended");
});

test("where only the person can go on, the card gives them the tab; they say when they are done, or the agent says what is left", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  w.answers.push({ state: "person", why: "blocked" });
  w.signIns.fill("pat@example.com", "ws", "g1", { username: "pat", password: "pw", keep: false });
  await tick();
  assert.deepEqual(w.cards[0]!.card.signin.outcome, { status: "person", why: "blocked", keep: false });
  assert.equal(w.signIns.self("pat@example.com", "ws", "g1", true), null);
  assert.match(w.told[0]!, /signed in to github.com themselves/);
  assert.doesNotMatch(w.told[0]!, /keeps the sign-in/, "they chose not to keep it");
  assert.match(await w.signIns.ask("s1", { site: "github.com", stuck: "去邮箱点确认链接" }), /screen/);
  assert.deepEqual(w.cards[0]!.card.signin.outcome, { status: "person", why: "agent", said: "去邮箱点确认链接", keep: false });
  assert.match(await w.signIns.ask("s1", { site: "github.com", done: true }), /chose not to keep it/);
  assert.equal(w.kept.length, 0);
  assert.deepEqual(w.withdrawn, ["t1"]);
});

test("refused on the card, or its chat archived: let go, the card withdrawn, what was given forgotten", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(w.signIns.deny("pat@example.com", "ws", "g1"), null);
  assert.match(w.told[0]!, /chose not to sign in/);
  assert.deepEqual(w.withdrawn, ["t1"]);
  assert.equal(w.signIns.get("g1")!.status, "denied");
  // also denied while filling or waiting for agent confirmation (`left`): in-flight fill is ignored
  const f = world();
  await f.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(f.signIns.fill("pat@example.com", "ws", "g1", { username: "pat", password: "pw" }), null);
  assert.equal(f.signIns.get("g1")!.status, "filling");
  assert.equal(f.signIns.deny("pat@example.com", "ws", "g1"), null);
  await tick();
  assert.equal(f.signIns.get("g1")!.status, "denied");
  assert.equal(f.cards[0]!.card.signin.outcome.status, "denied");
  assert.deepEqual(f.withdrawn, ["t1"]);
  assert.equal(f.told.length, 1);
  const l = world();
  await l.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(l.signIns.self("pat@example.com", "ws", "g1", true), null);
  assert.equal(l.signIns.get("g1")!.status, "left");
  assert.equal(l.signIns.deny("pat@example.com", "ws", "g1"), null);
  assert.equal(l.signIns.get("g1")!.status, "denied");
  assert.deepEqual(l.withdrawn, ["t1"]);
  const a = world();
  await a.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  a.archive("s1");
  assert.equal(a.signIns.get("g1")!.status, "ended");
});

test("withdrawn by the agent via sign_in {site, cancel: true}: closes the card without notifying, forgets held values, and allows a fresh ask", async () => {
  let seq = 0;
  const w = world();
  const tool = vaultTools(null as never, () => "/chat/s1", w.signIns).find((t) => t.name === "sign_in")!;
  await assert.rejects(tool.run("s1", { site: "github.com", cancel: true }), /No sign-in to github.com is under way/);
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  const said = await tool.run("s1", { site: "github.com", cancel: true });
  assert.match(said, /Withdrew sign-in to github.com \(g1\)/);
  assert.equal(w.signIns.get("g1")!.status, "withdrawn");
  assert.equal(w.cards[0]!.card.signin.outcome.status, "withdrawn");
  assert.deepEqual(w.withdrawn, ["t1"]);
  assert.equal(w.told.length, 0, "agent-initiated cancel does not re-notify the session");
  // expired sign-in cancelled: closes cleanly
  const e = world();
  await e.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  e.pass(86401_000);
  assert.match(await e.signIns.ask("s1", { site: "github.com", cancel: true }), /already expired/);
  assert.equal(e.signIns.get("g1")!.status, "expired");
  assert.deepEqual(e.withdrawn, ["t1"]);
  // withdrawn while filling: in-flight fill does not overwrite withdrawn, and a new ask can start after
  const f = world();
  await f.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(f.signIns.fill("pat@example.com", "ws", "g1", { username: "pat", password: "pw" }), null);
  assert.match(await f.signIns.ask("s1", { site: "github.com", cancel: true }), /Withdrew sign-in/);
  await tick();
  assert.equal(f.signIns.get("g1")!.status, "withdrawn");
  assert.equal(f.told.length, 0);
  // fresh ask after cancel works
  const db = new DatabaseSync(":memory:");
  const fresh = new SignIns({
    db, hub: w.hub, now: () => 1_800_000_000_000, after: () => () => {},
    workspace: () => "ws", screenLink: () => null, id: () => `g${++seq}`,
    browser: { tabs: () => [{ id: "T1", url: "https://github.com/login" }], look: async () => ({ username: true, password: true, code: false, blocked: false }), drive: async () => ({ state: "left" }) },
    vault: { listed: () => null, held: () => null, use: async () => "", keep: async () => "" },
  });
  await fresh.ask("s1", { site: "github.com", reason: "first" });
  await fresh.ask("s1", { site: "github.com", cancel: true });
  assert.equal(fresh.get("g1")!.status, "withdrawn");
  assert.match(await fresh.ask("s1", { site: "github.com", reason: "second" }), /sign-in g2/);
  assert.equal(fresh.get("g2")!.status, "pending");
  await fresh.close();
  db.close();
});

test("a password manager's login (fill-for): site stays bare host, exact origin carried separately for Bitwarden, single matched rule, record replaced whole; refused on Farview and plain HTTP", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(w.cards[0]?.card?.signin?.site, "github.com");
  assert.equal(w.cards[0]?.card?.signin?.origin, "https://github.com");
  assert.equal(w.cards[0]?.card?.signin?.farview, false);
  assert.equal("host" in (w.cards[0]?.card?.signin ?? {}), false);
  const rule: LoginRule = { uri: "https://github.com/login", match: 1 };
  const pat = { username: "pat", password: "pw" };
  // the card's own exact origin only (neither bare host nor sibling subdomain accepted)
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "github.com", rule })!, /for https:\/\/github\.com, not github\.com/);
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "https://gist.github.com", rule })!, /for https:\/\/github\.com, not https:\/\/gist\.github\.com/);
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", { code: "123456" }, { site: "https://github.com", rule })!, /gives its password/);
  assert.equal(w.driven.length, 0);
  w.answers.push({ state: "code" });
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "https://github.com", rule }), null);
  await tick();
  assert.deepEqual(w.rules, [rule]);
  // a login of its own after it: refused; a code typed on the card goes on under the same rule
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", { password: "other" })!, /only another such login/);
  w.answers.push({ state: "code" });
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", { code: "123456" }), null);
  await tick();
  assert.deepEqual(w.rules, [rule, rule]);
  assert.deepEqual(w.driven[1], { values: { username: "pat", password: "pw", code: "123456" }, used: ["username", "password"] });
  // another login replaces the whole record: its values alone, nothing taken as typed, its rule
  const other: LoginRule = { uri: "github.com", match: 0 };
  w.answers.push({ state: "left" });
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", { password: "pw2" }, { site: "https://github.com", rule: other }), null);
  await tick();
  assert.deepEqual(w.driven[2], { values: { password: "pw2" }, used: [] });
  assert.deepEqual(w.rules[2], other);

  // Farview sets farview: true on card.signin and refuses fill-for with words pointing to Chrome or signing in on screen
  const fv = world({ isFarview: true });
  await fv.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(fv.cards[0]?.card?.signin?.farview, true);
  const why = fv.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "https://github.com", rule });
  assert.equal(why, FARVIEW_UNSUPPORTED);
  assert.equal(signinRefusalCode(why!)?.key, "station.refused.signin.farviewUnsupported");
  assert.match(why!, /Chrome/);
  assert.match(why!, /screen/);
  assert.equal(fv.driven.length, 0);

  // Card keeps bare host in site and carries exact origin preserving www. and non-default ports
  const ww = world();
  ww.setTabs([{ id: "T1", url: "https://www.github.com:8443/login" }]);
  await ww.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(ww.cards[0]?.card?.signin?.site, "github.com");
  assert.equal(ww.cards[0]?.card?.signin?.origin, "https://www.github.com:8443");
  assert.equal("host" in (ww.cards[0]?.card?.signin ?? {}), false);
  ww.answers.push({ state: "left" });
  const hostRule: LoginRule = { uri: "https://www.github.com:8443/login", match: 1 };
  assert.equal(ww.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "https://www.github.com:8443", rule: hostRule }), null);
  await tick();
  assert.deepEqual(ww.rules, [hostRule]);

  // Plain non-loopback HTTP tab: do not set origin on the card and refuse fill-for; loopback HTTP keeps origin
  const plain = world();
  plain.setTabs([{ id: "T1", url: "http://github.com/login" }]);
  await plain.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  assert.equal(plain.cards[0]?.card?.signin?.site, "github.com");
  assert.equal("origin" in (plain.cards[0]?.card?.signin ?? {}), false);
  assert.match(plain.signIns.fill("pat@example.com", "ws", "g1", pat, { site: "http://github.com", rule: { uri: "http://github.com/login", match: 1 } })!, /no exact origin/);
  const lo = world();
  lo.setTabs([{ id: "T1", url: "http://127.0.0.1:8080/login" }]);
  await lo.signIns.ask("s1", { site: "127.0.0.1", reason: "本地登录" });
  assert.equal(lo.cards[0]?.card?.signin?.site, "127.0.0.1");
  assert.equal(lo.cards[0]?.card?.signin?.origin, "http://127.0.0.1:8080");
});

test("a filled-by-login sign-in whose login was let go takes no code without it", async () => {
  const w = world();
  await w.signIns.ask("s1", { site: "github.com", reason: "看 PR" });
  w.answers.push({ state: "code" });
  assert.equal(w.signIns.fill("pat@example.com", "ws", "g1", { password: "pw" }, { site: "https://github.com", rule: { uri: "github.com", match: 0 } }), null);
  await tick();
  for (const f of w.timers.splice(0)) f();
  assert.match(w.signIns.fill("pat@example.com", "ws", "g1", { code: "123456" })!, /no longer held/);
});

test("a login's rule decides the page under Base domain (0) and Host (1) only, with private suffixes and Bitwarden blacklist", () => {
  const m = (url: string, uri: string, match: LoginRule["match"]) => loginMatches(url, { uri, match });
  assert.equal(m("https://gist.github.com/x", "https://github.com/login", 0), true);
  assert.equal(m("https://github.com.evil.test/", "https://github.com", 0), false);
  assert.equal(m("https://mallory.github.io/", "https://alice.github.io", 0), false);
  assert.equal(m("https://alice.github.io/app", "alice.github.io", 0), true);
  assert.equal(m("https://GitHub.com./", "github.com", 0), true);
  // Bitwarden DomainMatchBlacklist: only target host is checked (script.google.com target is excluded; google.com target is not)
  assert.equal(m("https://script.google.com/home", "https://google.com", 0), false);
  assert.equal(m("https://script.google.com/home", "https://accounts.google.com", 0), false);
  assert.equal(m("https://script.google.com/home", "https://script.google.com/home", 0), false);
  assert.equal(m("https://google.com/login", "https://script.google.com/home", 0), true);
  assert.equal(m("https://script.google.com/home", "https://script.google.com/home", 1), true);
  // Host (1): exact host and port
  assert.equal(m("https://xn--bcher-kva.example/", "https://bücher.example", 1), true);
  assert.equal(m("https://www.github.com/", "https://github.com", 1), false);
  assert.equal(m("https://github.com:8443/", "https://github.com", 1), false);
  assert.equal(m("https://github.com:8443/", "https://github.com:8443/x", 1), true);
  // Scheme-less Host items prefix http:// and keep explicit :443 so loopback port 80 does not match
  assert.equal(m("http://localhost/login", "localhost:443", 1), false);
  assert.equal(m("http://localhost:443/login", "localhost:443", 1), true);
  assert.equal(m("javascript:alert(1)", "github.com", 0), false);
  // loginRuleOf accepts only single { uri, match: 0 | 1 } objects
  assert.deepEqual(loginRuleOf({ uri: " github.com ", match: 0 }), { uri: "github.com", match: 0 });
  assert.deepEqual(loginRuleOf({ uri: "https://github.com/login", match: 1 }), { uri: "https://github.com/login", match: 1 });
  for (const bad of [2, 3, 4, 5, 6, null, undefined]) {
    assert.equal(loginRuleOf({ uri: "https://github.com/login", match: bad }), null);
  }
  assert.equal(loginRuleOf([]), null);
  assert.equal(loginRuleOf([{ uri: "github.com", match: 0 }]), null);
  assert.equal(loginRuleOf({ uri: "androidapp://com.github", match: 0 }), null);
});

test("a tab's form decides on its address read once just before typing, by exact origin + rule, and stops on sibling-subdomain navigation", async () => {
  const sent: { method: string; params: any }[] = [];
  let url = "https://github.com/login";
  const cdp = {
    send: async (method: string, params: any) => {
      sent.push({ method, params });
      if (method === "Target.getTargetInfo") return { targetInfo: { url } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") return { result: { value: String(params.expression).startsWith("((kind") ? "done" : { username: false, password: true, code: false, blocked: false } } };
      return {};
    },
    close: () => {},
  } as any;
  const form = new TabForm(cdp, "S", "T");
  assert.equal(await form.type("password", "pw"), false, "nothing typed before the page is decided");
  assert.equal(await form.on("https://github.com", { uri: "https://gist.github.com/login", match: 1 }), false);
  assert.equal(await form.on("https://github.com", { uri: "https://github.com/login", match: 1 }), true);
  sent.length = 0;
  assert.equal(await form.type("password", "pw"), true);
  // the origin decided on carried into the page's own check, no second read of the address
  assert.equal(sent.filter((s) => s.method === "Target.getTargetInfo").length, 0);
  assert.ok(sent.find((s) => s.method === "Runtime.evaluate")!.params.expression.endsWith(`"https://github.com", true)`));
  // a sibling subdomain navigation between confirm and fill stops even with Base domain (0) rule
  url = "https://gist.github.com/login";
  const sibling = await drive(form, "https://github.com", { password: "pw" }, new Set(), async () => {}, { uri: "https://github.com/login", match: 0 });
  assert.deepEqual(sibling, { state: "person", why: "elsewhere" });
});
