// The operator's console without the core (web/src/admin/auth.ts, api.ts, store.ts, time.ts): the accounts where the
// core keeps them, read and written both ways; a token refreshed once at a time and across tabs, a refused one refreshed
// and the call made again, a session gone signing the account out; what the cloud says changed and what a write
// changed read again; the console shown at once for one account and put away for one refused; whole lists and pages; and every word the console says in every language.
import "./admin-words.ts";
import type { Topic } from "../web/src/admin/store.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

import { FakeDb, FakeIndexedDB, MemoryStorage } from "./admin-storage.ts";

const root = new URL("..", import.meta.url);

// ── a browser, as much of one as the console uses ──────────────────────────

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
/** Calls waited for (`called`). */
let waiting: { match: (c: Call) => boolean; done: (c: Call) => void }[] = [];
/** The next call the cloud gets that `match` takes, once it gets it (asked before it comes). */
const called = (match: (c: Call) => boolean) => new Promise<Call>((done) => waiting.push({ match, done }));
const to = (path: string) => (c: Call) => new URL(c.url).pathname === path;
let answer: (call: Call) => Response | Promise<Response> = () => new Response("{}", { status: 404 });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function browser(): { idb: FakeIndexedDB; local: MemoryStorage } {
  const idb = new FakeIndexedDB();
  const local = new MemoryStorage();
  Object.assign(globalThis, { indexedDB: idb, localStorage: local });
  Object.defineProperty(globalThis, "location", { value: new URL("https://admin.example.test/overview"), configurable: true });
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const call: Call = { url: String(url), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    for (const w of [...waiting]) if (w.match(call)) { waiting.splice(waiting.indexOf(w), 1); w.done(call); }
    return answer(call);
  }) as typeof fetch;
  return { idb, local };
}

const NOW_S = () => Math.floor(Date.now() / 1000);
const account = (over: Record<string, unknown> = {}) => ({ sub: "op", email: "op@example.test", name: "Op", picture: "", access: "a1", refresh: "r1", access_expires: NOW_S() + 3600, session: "01SESSION", ...over });
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const stored = (idb: FakeIndexedDB) => JSON.parse(new TextDecoder().decode(idb.dbs.get("stillfail-core")!.stores.get("values")!.get("accounts") as Uint8Array));

async function fresh() {
  const auth = await import("../web/src/admin/auth.ts");
  const store = await import("../web/src/admin/store.ts");
  auth.resetForTests();
  store.resetStoreForTests();
  return { auth, store, api: await import("../web/src/admin/api.ts") };
}

// (nothing of a test left running: the accounts' channel, the lists' retries and the minute's tick)
after(async () => {
  (await import("../web/src/admin/auth.ts")).resetForTests();
  (await import("../web/src/admin/store.ts")).resetStoreForTests();
});

// ── the accounts where the core keeps them ─────────────────────────────────

test("accounts are read from and written to the core's stillfail-core values/accounts, the sign-in page's handed on taken in", async () => {
  const { idb, local } = browser();
  const db = new FakeDb();
  db.version = 2;
  db.createObjectStore("values");
  db.createObjectStore("records");
  db.stores.get("values")!.set("accounts", bytes([account()]));
  idb.dbs.set("stillfail-core", db);
  // And the sign-in page handed on a new account and a newer session of the one kept.
  local.setItem("stillfail.signedIn", JSON.stringify([
    { sub: "new", email: "new@example.test", name: "New", picture: "", access: "na", refresh: "nr", accessExpires: NOW_S() + 100 },
    { sub: "op", email: "op@example.test", name: "Op", picture: "p", access: "a2", refresh: "r2", accessExpires: NOW_S() + 7200 },
  ]));
  const { auth } = await fresh();
  const list = await auth.loadAccounts();
  assert.deepEqual(list.map((a) => a.sub), ["op", "new"]);
  // (handed on and kept: gone from the page's records)
  assert.equal(local.getItem("stillfail.signedIn"), null);
  const disk = stored(idb);
  assert.equal(disk[0].refresh, "r2");
  assert.notEqual(disk[0].session, "01SESSION", "a newer sign-in of an account kept is a sign-in of its own");
  assert.match(disk[0].session, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.match(disk[1].session, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.deepEqual(Object.keys(disk[1]), ["sub", "email", "name", "picture", "access", "refresh", "access_expires", "session"]);
  assert.deepEqual(disk.map((a: { sub: string }) => a.sub), ["op", "new"]);
});

test("a database nobody made is made with both of the core's stores", async () => {
  const { idb } = browser();
  const { auth } = await fresh();
  assert.deepEqual(await auth.loadAccounts(), []);
  assert.deepEqual([...idb.dbs.get("stillfail-core")!.stores.keys()].sort(), ["records", "values"]);
  assert.equal(idb.dbs.get("stillfail-core")!.version, 2);
});

// ── tokens ──────────────────────────────────────────────────────────────────

test("an expiring token is refreshed once for every caller, the rotated session kept and told", async () => {
  const { idb } = browser();
  await (async () => { const { auth } = await fresh(); void auth; })();
  idb.dbs.set("stillfail-core", Object.assign(new FakeDb(), { version: 2 }));
  const db = idb.dbs.get("stillfail-core")!;
  db.createObjectStore("values");
  db.createObjectStore("records");
  db.stores.get("values")!.set("accounts", bytes([account({ access_expires: NOW_S() + 10 })]));
  const { auth } = await fresh();
  await auth.loadAccounts();
  answer = (c) => c.url.endsWith("/v1/auth/refresh") ? json({ access_token: "a2", refresh_token: "r2", subject: "op", email: "op@example.test", expires_at: NOW_S() + 3600 }) : json({});
  const tokens = await Promise.all([auth.accessToken("op"), auth.accessToken("op"), auth.accessToken("op")]);
  assert.deepEqual(tokens, ["a2", "a2", "a2"]);
  const refreshes = calls.filter((c) => c.url.endsWith("/v1/auth/refresh"));
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0]!.headers.authorization, "Bearer r1");
  assert.match(String((refreshes[0]!.body as { request_id: string }).request_id), /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(stored(idb)[0].refresh, "r2");
  assert.equal(stored(idb)[0].session, "01SESSION");
  // Fresh now: no refresh.
  assert.equal(await auth.accessToken("op"), "a2");
  assert.equal(calls.length, 1);
});

test("a token another tab refreshed meanwhile is taken as it is: the rotated refresh token is never sent twice", async () => {
  const { idb } = browser();
  const { auth } = await fresh();
  await auth.loadAccounts();
  const db = idb.dbs.get("stillfail-core")!;
  db.stores.get("values")!.set("accounts", bytes([account({ access_expires: NOW_S() + 10 })]));
  auth.resetForTests();
  await auth.loadAccounts();
  // Another tab holds the account's lock, refreshes, and writes what it got before letting go.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const other = navigator.locks.request("stillfail-admin-refresh-op", async () => {
    await held;
    db.stores.get("values")!.set("accounts", bytes([account({ access: "theirs", refresh: "r-theirs", access_expires: NOW_S() + 3600 })]));
  });
  answer = () => json({}, 500);
  const mine = auth.accessToken("op");
  release();
  await other;
  assert.equal(await mine, "theirs");
  assert.equal(calls.length, 0);
});

test("a call the cloud refuses (401) is made once more with a refreshed token; a session gone signs the account out everywhere", async () => {
  const { idb } = browser();
  const { auth, api } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes([account()]));
  auth.resetForTests();
  await auth.loadAccounts();
  answer = (c) => {
    if (c.url.endsWith("/v1/auth/refresh")) return json({ access_token: "a2", refresh_token: "r2", subject: "op", email: "op@example.test", expires_at: NOW_S() + 3600 });
    return c.headers.authorization === "Bearer a2" ? json({ email: "op@example.test" }) : json({ error: "invalid_token" }, 401);
  };
  assert.deepEqual(await api.call("op", "GET", "/v1/admin/me"), { email: "op@example.test" });
  assert.deepEqual(calls.map((c) => [c.url.replace("https://admin.example.test", ""), c.headers.authorization]), [["/v1/admin/me", "Bearer a1"], ["/v1/auth/refresh", "Bearer r1"], ["/v1/admin/me", "Bearer a2"]]);

  // The session ended (signed out elsewhere): the refresh answers 401, the account goes.
  calls = [];
  answer = (c) => c.url.endsWith("/v1/auth/refresh") ? json({ error: "refresh_reused" }, 401) : json({ error: "invalid_token" }, 401);
  await assert.rejects(() => api.call("op", "GET", "/v1/admin/users"), (e: { code: string; status: number }) => e.code === "signed_out" && e.status === 401);
  assert.deepEqual(stored(idb), []);
  assert.deepEqual(auth.accounts(), []);
});

test("signing out ends the session at the cloud and forgets the account", async () => {
  const { idb } = browser();
  const { auth } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes([account(), account({ sub: "two", refresh: "rt" })]));
  auth.resetForTests();
  await auth.loadAccounts();
  answer = () => json({ ok: true });
  await auth.signOut("op");
  assert.deepEqual(calls.map((c) => [c.url.replace("https://admin.example.test", ""), c.headers.authorization, c.body]), [["/v1/auth/logout", "Bearer r1", { all: false }]]);
  assert.deepEqual(stored(idb).map((a: { sub: string }) => a.sub), ["two"]);
});

// ── lists read again ──────────────────────────────────────────────────────

test("what the cloud says changed, and what a write changed, is read again where shown; the rest when next shown", async () => {
  const { idb } = browser();
  const { auth, store, api } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes([account()]));
  auth.resetForTests();
  await auth.loadAccounts();
  let n = 0;
  answer = (c) => json({ path: new URL(c.url).pathname, n: ++n });
  const got = (list: string) => calls.filter((c) => c.url.endsWith(`/v1/admin/${list}`)).length;
  const stopUsers = store.show("op", "users");
  const stopCodes = store.show("op", "invite-codes");
  const stopShown = store.show("op", "keys");
  stopShown();
  await store.read("op", "users");
  // (asked twice while a read is under way: read once more after it, not twice)
  await Promise.all([store.read("op", "invite-codes"), store.read("op", "invite-codes"), store.read("op", "invite-codes")]);
  await store.settledForTests();
  const before = [got("users"), got("invite-codes"), got("keys")];
  store.heard("op", JSON.stringify({ type: "admin", lists: ["users", "keys"] }));
  await store.settledForTests();
  assert.equal(got("users"), before[0]! + 1, "a shown list it names is read again");
  assert.equal(got("keys"), before[2], "one not shown is read as it is next shown");
  assert.equal(got("invite-codes"), before[1], "one it does not name is not");
  const again = store.show("op", "keys");
  await store.settledForTests();
  assert.equal(got("keys"), before[2]! + 1);
  again();

  // A write answers once the lists it changed are read again (sync/cloud.ts afterWrite).
  const codes = got("invite-codes");
  await api.admin.revokeCode("op", "CODE-1");
  assert.equal(got("invite-codes"), codes + 1);
  assert.ok(calls.some((c) => c.url.endsWith("/v1/admin/invite-codes/CODE-1/revoke") && c.method === "POST"));
  stopUsers();
  stopCodes();
});

test("each write invalidates only its lists, unknown paths invalidate all", async () => {
  const { adminListsForWrite } = await import("../web/src/admin/store.ts");
  const groups: [string[], string[]][] = [
    [[], ["me", "keys", "keys/k/revoke", "keys/scoped", "hub", "hub/rotate-key"]],
    [["feedback"], ["feedback/F1/status", "feedback/F1/reply"]],
    [["invite-codes"], ["invite-codes", "invite-codes/C/revoke"]],
    [["users", "workspaces"], ["pending", "pending/remove", "users/u/may-create"]],
    [["users"], ["users/u/beta", "users/u/block"]],
    [["workspaces", "users"], ["workspaces", "workspaces/w/limits", "workspaces/w/hub", "workspaces/w/delete", "workspaces/w/enrollments", "workspaces/w/added/remove", "workspaces/w/owners"]],
    [["users", "workspaces", "invite-codes", "feedback"], ["relays/put", "relays/remove", "relays/token", "relays/token/revoke", "other"]],
  ];
  for (const [expected, paths] of groups) for (const path of paths) {
    assert.deepEqual(adminListsForWrite("/v1/admin/" + path), expected, path);
  }
});

test("the console sends each write once, with the cloud's path, method and fields", async () => {
  const { idb } = browser();
  const { auth, api } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes([account()]));
  auth.resetForTests();
  await auth.loadAccounts();
  // (each answer as its route gives it: what its page reads of it there)
  const ANSWERS: [RegExp, unknown][] = [
    [/^\/v1\/admin\/invite-codes$/, { code: "C", url: "https://app.example.test/?invite=C" }],
    [/^\/v1\/admin\/pending$/, { email: "e@x", sub: null }],
    [/^\/v1\/admin\/workspaces$/, { id: "w", joined: [], added: [] }],
    [/\/owners$/, { joined: [], added: [], already: [], unmailed: [] }],
    [/\/enrollments$/, { token: "t", expires_at: 1, install: "i", command: "run" }],
    [/^\/v1\/admin\/relays\/token$/, { token: "t", name: "r", url: null, expires_at: 1, command: "run" }],
    [/^\/v1\/admin\/keys(\/scoped)?$/, { id: "k", key: "sfa_k", origin: "https://admin.example.test", host: "admin.example.test", scopes: ["read"] }],
  ];
  answer = (c) => json(ANSWERS.find(([path]) => path.test(new URL(c.url).pathname))?.[1] ?? { ok: true });
  const a = api.admin;
  const cases: [() => Promise<unknown>, string, unknown][] = [
    [() => a.createCode("op", "n", 14, true), "invite-codes", { note: "n", days: 14, beta: true }],
    [() => a.revokeCode("op", "C 1"), "invite-codes/C%201/revoke", null],
    [() => a.setBeta("op", "u", true), "users/u/beta", { on: true }],
    [() => a.setMayCreate("op", "u", false), "users/u/may-create", { on: false }],
    [() => a.block("op", "u", true), "users/u/block", { on: true }],
    [() => a.setPending("op", "e@x", { beta: true }), "pending", { email: "e@x", beta: true }],
    [() => a.removePending("op", "e@x"), "pending/remove", { email: "e@x" }],
    [() => a.deleteWorkspace("op", "w"), "workspaces/w/delete", null],
    [() => a.createWorkspace("op", { name: "W", owners: ["o@x"], members: 5, stations: 3 }), "workspaces", { name: "W", owners: ["o@x"], members: 5, stations: 3 }],
    [() => a.setLimits("op", "w", { reset: true }), "workspaces/w/limits", { reset: true }],
    [() => a.addOwners("op", "w", ["o@x"]), "workspaces/w/owners", { emails: ["o@x"] }],
    [() => a.removeAdded("op", "w", "o@x"), "workspaces/w/added/remove", { email: "o@x" }],
    [() => a.enroll("op", "w", "box"), "workspaces/w/enrollments", { name: "box", lang: "zh" }],
    [() => a.feedbackStatus("op", "F1", "fixed"), "feedback/F1/status", { status: "fixed" }],
    [() => a.feedbackReply("op", "F1", "hi"), "feedback/F1/reply", { text: "hi" }],
    [() => a.relayToken("op", "r", "", "t"), "relays/token", { name: "r", target: "t" }],
    [() => a.relayTokenRevoke("op", "i"), "relays/token/revoke", { id: "i" }],
    [() => a.relayPut("op", "wss://r", "R"), "relays/put", { url: "wss://r", name: "R" }],
    [() => a.relayRemove("op", "wss://r"), "relays/remove", { url: "wss://r" }],
    [() => a.createKey("op", "k", 30), "keys", { name: "k", days: 30 }],
    [() => a.createKey("op", "k", undefined, ["read"]), "keys/scoped", { name: "k", scopes: ["read"] }],
    [() => a.revokeKey("op", "k"), "keys/k/revoke", null],
    [() => a.hubSet("op", { url: "https://hub", mode: "all" }), "hub", { url: "https://hub", mode: "all" }],
    [() => a.hubRotateKey("op"), "hub/rotate-key", null],
    [() => a.workspaceSetHub("op", "ws-other", true), "workspaces/ws-other/hub", { enabled: true }],
    [() => a.createKey("op", "Provision", 30, ["read", "workspaces:provision"]), "keys/scoped", { name: "Provision", days: 30, scopes: ["read", "workspaces:provision"] }],
    [() => a.createKey("op", "ReadOnly"), "keys", { name: "ReadOnly" }],
  ];
  for (const [run, path, body] of cases) {
    calls = [];
    await run();
    const writes = calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);
    assert.deepEqual(writes, [["POST", "https://admin.example.test/v1/admin/" + path, body]], path);
  }
  const { setLang } = await import("../web/ui/src/words.ts");
  try {
    setLang({ now: () => "ja", use: () => "ja" });
    calls = [];
    await a.enroll("op", "w", "mini");
    assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => [c.url, c.body]),
      [["https://admin.example.test/v1/admin/workspaces/w/enrollments", { name: "mini", lang: "ja" }]]);
  } finally {
    setLang({ now: () => "zh", use: () => "zh" });
  }
});

// ── whose console it is ─────────────────────────────────────────────────────

test("an invite code made with no link to it is not taken for made", async () => {
  const { idb } = browser();
  const { api } = await signedIn(idb, [account()]);
  answer = (c) => (c.method === "POST" ? json({ code: "C" }) : json({ codes: [] }));
  await assert.rejects(() => api.admin.createCode("op", "n", 14), (e: { code?: string }) => e.code === "invalid_response");
  answer = (c) => (c.method === "POST" ? json({ code: "C", links: [{ product: "monoid", url: "https://app.monoid.build/?invite=C" }] }) : json({ codes: [] }));
  assert.equal((await api.admin.createCode("op", "n", 14)).code, "C");
});

test("one account is shown at once while asked; refused (403/404) it is put away; unreachable it says so", async () => {
  const { chosen } = await import("../web/src/admin/account.ts");
  const one = [{ sub: "op", email: "op@x", name: "", picture: "", session: "s1" }];
  assert.equal(chosen(one, () => undefined, null).account, one[0], "shown before /v1/admin/me answers");
  assert.equal(chosen(one, () => "yes", null).account, one[0]);
  assert.equal(chosen(one, () => "no", null).account, null, "no permission");
  const down = new Error("network");
  assert.deepEqual(chosen(one, () => undefined, down), { account: undefined, error: down }, "unreachable");
  const two = [...one, { sub: "b", email: "b@x", name: "", picture: "", session: "s2" }];
  assert.equal(chosen(two, () => undefined, null).account, undefined, "several: asked first");
  assert.equal(chosen(two, (s) => (s === "b" ? "yes" : "no"), null).account, two[1]);
  assert.equal(chosen(undefined, () => undefined, null).account, undefined);
});

/** The accounts `list` stored, read in afresh (auth.ts and store.ts as a page starts). */
async function signedIn(idb: FakeIndexedDB, list: Record<string, unknown>[]) {
  const { auth, store, api } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes(list));
  auth.resetForTests();
  await auth.loadAccounts();
  store.resetStoreForTests();
  return { auth, store, api };
}
const pathsOf = () => calls.map((c) => `${c.url.replace("https://admin.example.test", "")} ${c.headers.authorization ?? ""}`.trim());
const refreshed = (access: string, refresh: string) => json({ access_token: access, refresh_token: refresh, subject: "op", email: "op@example.test", expires_at: NOW_S() + 3600 });

test("/v1/admin/me is asked once for every caller; a 404 is asked of /v1/me before it is believed", async () => {
  const { idb } = browser();
  // Not the operator: /v1/admin/me 404, /v1/me answers with the same token. No.
  let { store } = await signedIn(idb, [account(), account({ sub: "x" })]);
  answer = (c) => (c.url.endsWith("/v1/admin/me") ? json({ error: "not_found" }, 404) : json({ user: {} }));
  assert.deepEqual(await Promise.all([store.probe("op"), store.probe("op")]), ["no", "no"]);
  assert.deepEqual(pathsOf(), ["/v1/admin/me Bearer a1", "/v1/me Bearer a1"]);
  assert.equal(store.operator("op"), "no");

  // The operator, whose token the cloud no longer takes (it says 404 on /v1/admin/*, 401 elsewhere): refreshed through
  // /v1/me, asked again. Yes.
  calls = [];
  ({ store } = await signedIn(idb, [account()]));
  answer = (c) => {
    if (c.url.endsWith("/v1/auth/refresh")) return refreshed("a2", "r2");
    if (c.headers.authorization !== "Bearer a2") return c.url.endsWith("/v1/me") ? json({ error: "invalid_token" }, 401) : json({ error: "not_found" }, 404);
    return json({ email: "op@example.test" });
  };
  assert.equal(await store.probe("op"), "yes");
  assert.deepEqual(pathsOf(), ["/v1/admin/me Bearer a1", "/v1/me Bearer a1", "/v1/auth/refresh Bearer r1", "/v1/me Bearer a2", "/v1/admin/me Bearer a2"]);

  // Limited (the cloud says 404 on /v1/admin/* for a 429 too): /v1/me says what it is, never taken for no.
  calls = [];
  ({ store } = await signedIn(idb, [account()]));
  answer = (c) => (c.url.endsWith("/v1/admin/me") ? json({ error: "not_found" }, 404) : json({ error: "rate_limited" }, 403));
  await assert.rejects(() => store.probe("op"), (e: { status?: number }) => e.status === 403);
  assert.equal(store.operator("op"), undefined);

  // A refusal of a list is not said as a failure while whose console it is is not known.
  store.resetStoreForTests();
  answer = () => json({ error: "not_found" }, 404);
  const [users] = store.listsOf({ topic: "adminList", account: "op", list: "users" });
  const stop = store.show("op", users!);
  await store.read("op", users!);
  assert.deepEqual(store.viewOf({ topic: "adminList", account: "op", list: "users" }), { value: undefined, error: null });
  store.knownOperator("op", "yes");
  assert.equal(store.viewOf({ topic: "adminList", account: "op", list: "users" }).error?.status, 404);
  stop();
});

// ── whole lists and pages ─────────────────────────────────

test("each view falls back to its whole lists on an older cloud", async () => {
  const { idb } = browser();
  const { auth, store } = await fresh();
  await auth.loadAccounts();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes([account()]));
  auth.resetForTests();
  await auth.loadAccounts();
  const S = NOW_S();
  const DAY = 86_400;
  const lists: Record<string, unknown> = {
    users: { users: [{ sub: "a", email: "ann@x.io", name: "Ann", picture: "", created_at: S - 2 * DAY, last_seen: S - 3600, admission: "code", workspaces: [{ id: "w1", name: "W", role: "owner" }], beta: false, may_create: true }] },
    workspaces: { workspaces: [{ id: "w1", name: "W", created_at: S - 2 * DAY, created_by: { sub: "a", email: "ann@x.io", name: "Ann", picture: "" }, members: [{ sub: "a", email: "ann@x.io", name: "Ann", picture: "", role: "owner", added_at: S - DAY, last_seen: S - 60 }], stations: [{ id: "s1", name: "studio", version: "0.1.1212", last_seen: S - 60 }], invitations: [{ id: "i", role: "member", email: null, inviter: "Ann", expires_at: S + DAY }] }] },
    "invite-codes": { codes: [{ code: "C1", note: "n", created_at: S - DAY, expires_at: S + 3 * DAY, used_at: null, revoked_at: null }] },
    feedback: { feedback: [{ id: "F1", number: 1, channel: "stable", station: null, workspace: null, account: null, title: "t", body: "b", area: "web", reporter: "", context: null, logs: null, status: "new", created_at: S - 60, updated_at: S - 30 }] },
    "feedback/F1": { item: { id: "F1", number: 1, channel: "stable", station: null, workspace: null, account: null, title: "t", body: "b", area: "web", reporter: "", context: null, logs: "x", status: "new", created_at: S - 60, updated_at: S - 30, replies: [] } },
    keys: { keys: [{ id: "k", name: "ci", prefix: "sfa_ab", created_at: S - DAY, last_used_at: S - 60, expires_at: S + DAY, revoked_at: null, scopes: ["read"] }] },
    audit: { audit: [{ id: "e", kind: "user", action: "beta", target: "a", actor: "op@x", created_at: S - 60 }] },
    relays: { relays: [], tokens: [] },
    "hub/load": {},
    "client-metrics": {},
    hub: { url: "https://hub.example.test", mode: "allowlist", updated_at: S - 60, enabled_workspaces: 1 },
    // (whose console: a cloud from before says nothing of pages)
    me: { email: "op@example.test" },
  };
  // (a cloud from before the console's pages: it answers none of them, a page asked of a list with the whole list)
  answer = (c) => {
    const list = decodeURIComponent(new URL(c.url).pathname.slice("/v1/admin/".length));
    return list in lists ? json(lists[list], 200) : new Response("Not found", { status: 404 });
  };
  store.knownOperator("op", "yes");
  await store.reprobe("op", true);
  const views: [Topic, string[]][] = [
    [{ topic: "adminOverview", account: "op" }, ["users", "workspaces", "invite-codes", "feedback"]],
    ...["users", "workspaces", "invite-codes", "keys", "audit", "feedback"].map((list): [Topic, string[]] =>
      [{ topic: "adminList", account: "op", list, query: "" }, [list]]),
    [{ topic: "adminItem", account: "op", list: "users", id: "a" }, ["users", "workspaces", "invite-codes"]],
    [{ topic: "adminItem", account: "op", list: "workspaces", id: "w1" }, ["workspaces", "users"]],
    [{ topic: "adminItem", account: "op", list: "feedback", id: "F1" }, ["feedback", "feedback/F1"]],
    [{ topic: "adminRelays", account: "op", range: "day" }, ["relays"]],
    [{ topic: "adminHubLoad", account: "op" }, ["hub/load"]],
    [{ topic: "adminClientMetrics", account: "op" }, ["client-metrics"]],
    [{ topic: "admin", account: "op", list: "hub" }, ["hub"]],
  ];
  for (const [view, names] of views) {
    for (const list of store.listsOf(view)) await store.read("op", list);
    assert.deepEqual(store.listsOf(view), names);
    for (const list of names) await store.read("op", list);
    const { value, error } = store.viewOf<{ id: string; rows: { id: string }[]; stats: { value: number }[] }>(view);
    assert.equal(error, null);
    assert.ok(value, view.topic);
    if (view.topic === "adminItem") assert.equal(value.id, view.id);
    if (view.topic === "adminList") assert.deepEqual(value.rows.map((r) => r.id), [{ users: "a", workspaces: "w1", "invite-codes": "C1", keys: "k", audit: "e", feedback: "F1" }[String(view.list)]]);
    if (view.topic === "adminOverview") assert.deepEqual(value.stats.map((s) => s.value), [1, 1, 1, 1]);
  }
  // A list's times in words are there to draw.
  const codes = store.viewOf<{ rows: { time: Record<string, { ago: string; full: string }> }[] }>({ topic: "adminList", account: "op", list: "invite-codes", query: "" }).value!;
  assert.ok(codes.rows[0]!.time.created_at!.ago);
});

test("a cloud that serves the console a page at a time: the first page's counts, a list's pages read on as more is shown, an item read alone, each read again as told, a search's answer never another's", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const DAY = 86_400;
  const users = Array.from({ length: 120 }, (_, i) => ({ sub: `u${i}`, email: `u${i}@x.io`, name: `U${i}`, picture: "", created_at: S - i * 3600, last_seen: S - i * 60, admission: "code", workspaces: [], beta: false, may_create: false }));
  const counts = { now: S, users: { total: 120, active7d: 100, new7d: 120, stuck: 3 }, workspaces: { total: 4, active7d: 1, bare: 2 }, stations: { total: 5, active24h: 2, stale7d: 1, outdated: 1, newest_version: "0.1.9911" }, invite_codes: { expiring3d: 1 }, feedback: { fresh: 2, replied: 0 }, weeks: Array.from({ length: 12 }, (_, i) => ({ start: S - (12 - i) * 7 * DAY, end: S - (11 - i) * 7 * DAY, count: i })) };
  const item = { user: users[3], workspaces: [], codes: [] };
  let served = users;
  // (pages by where the last ended, `cursor` its index: what the cloud's cursor says is its own, admin-scale.test.ts)
  const page = (c: Call) => {
    const p = new URL(c.url).searchParams;
    const from = Number(p.get("cursor") ?? 0);
    const rows = served.filter((u) => !p.get("q") || u.email.includes(p.get("q")!)).slice(from, from + Number(p.get("limit")));
    const end = from + rows.length;
    const total = served.filter((u) => !p.get("q") || u.email.includes(p.get("q")!)).length;
    return { users: rows, pending: [], now: S, all: served.length, total, counts: { all: total, active: 7 }, filter: "all", sort: "seen", next_cursor: end < total ? String(end) : null, has_more: end < total };
  };
  const held = holding();
  let hold = false;
  answer = (c) => {
    const path = new URL(c.url).pathname;
    if (path === "/v1/admin/overview") return json(counts);
    if (path === "/v1/admin/users/u3") return json(item);
    if (path === "/v1/admin/users/gone") return json({ error: "user_not_found" }, 404);
    if (path === "/v1/admin/users") return hold && new URL(c.url).searchParams.get("q") === "u1" ? held.answer(c) : json(page(c));
    return json({}, 404);
  };
  const now = Date.now();

  // The first page: one read, its counts in the console's words.
  const overview = { topic: "adminOverview", account: "op" };
  assert.deepEqual(store.listsOf(overview), ["overview"]);
  const stopOverview = store.show("op", "overview");
  await store.settledForTests();
  const first = store.viewOf<{ stats: { value: number }[]; weeks: { count: number }[] }>(overview, now).value!;
  assert.deepEqual(first.stats.map((s) => s.value), [120, 100, 4, 5]);
  assert.deepEqual(first.weeks.map((w) => w.count), counts.weeks.map((w) => w.count));
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ["/v1/admin/overview"]);

  // A list's first page (50), more read on from where it ended as more is shown, in order.
  const topic = { topic: "adminList", account: "op", list: "users", query: "" };
  const [key] = store.listsOf(topic);
  assert.equal(key, "page:users?");
  calls = [];
  const stopList = store.show("op", key!);
  await store.settledForTests();
  const view = (limit: number) => store.viewOf<{ rows: { id: string }[]; more: boolean; total: number; found: number; filters: { id: string; count: number }[] }>({ ...topic, limit }, now).value!;
  assert.deepEqual(view(50).rows.map((r) => r.id), users.slice(0, 50).map((u) => u.sub));
  assert.equal(view(50).more, true);
  assert.equal(view(50).filters.find((f) => f.id === "active")!.count, 7);
  store.wantRows("op", key!, 100);
  await store.settledForTests();
  assert.deepEqual(calls.map((c) => new URL(c.url).search), ["?limit=50", "?limit=50&cursor=50"]);
  const loaded = view(100);
  assert.deepEqual(loaded.rows.map((r) => r.id), users.slice(0, 100).map((u) => u.sub));
  assert.deepEqual([loaded.total, loaded.found, loaded.more], [120, 120, true]);
  for (const { id, count } of loaded.filters) assert.equal(count, id === "all" ? 120 : id === "active" ? 7 : 0);
  // Told the users changed: what is shown read again from the first, the rows shown in one read.
  calls = [];
  served = [users[119]!, ...users.slice(0, 119)];
  store.heard("op", JSON.stringify({ type: "admin", lists: ["users"] }));
  await store.settledForTests();
  assert.deepEqual(calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`).sort(), ["/v1/admin/overview", "/v1/admin/users?limit=100"]);
  assert.ok(view(100).rows.some((r) => r.id === "u119") && !view(100).rows.some((r) => r.id === "u99"));

  // A search's answer that comes after the next search's is that search's alone; a search no longer shown is let go of.
  hold = true;
  const [slow] = store.listsOf({ ...topic, query: "u1" });
  const [fast] = store.listsOf({ ...topic, query: "u2" });
  const stopSlow = store.show("op", slow!);
  stopSlow();
  const stopFast = store.show("op", fast!);
  const late = await held.take((c) => new URL(c.url).searchParams.get("q") === "u1");
  late(json(page({ url: "https://admin.example.test/v1/admin/users?limit=50&q=u1", method: "GET", headers: {}, body: null })));
  await store.settledForTests();
  assert.ok(store.viewOf<{ rows: { id: string }[] }>({ ...topic, query: "u2" }, now).value!.rows.every((r) => r.id.startsWith("u2")));
  assert.equal(store.viewOf({ ...topic, query: "u1" }, now).value, undefined);
  stopFast();

  // An item read alone, including an item gone.
  const one = { topic: "adminItem", account: "op", list: "users", id: "u3" };
  assert.deepEqual(store.listsOf(one), ["users/u3"]);
  const stopOne = store.show("op", "users/u3");
  const stopGone = store.show("op", "users/gone");
  await store.settledForTests();
  const detail = store.viewOf<{ id: string; email: string; seen: number; time: { last_seen: { at: number } } }>(one, now).value!;
  assert.deepEqual([detail.id, detail.email, detail.time.last_seen.at], ["u3", "u3@x.io", (S - 180) * 1000]);
  const gone = store.viewOf({ ...one, id: "gone" }, now);
  assert.equal(gone.value, undefined);
  assert.equal((gone.error as { status?: number } | null)?.status, 404);
  for (const stop of [stopOverview, stopList, stopOne, stopGone]) stop();
});

test("the pages' reads as their lists change: told while reading on, a change is read from the first; an item gone is said gone; one change one read; a cloud that serves pages never taken for one from before; what the clock turns read again", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const users = Array.from({ length: 120 }, (_, i) => ({ sub: `u${i}`, email: `u${i}@x.io`, name: `U${i}`, picture: "", created_at: S - i * 3600, last_seen: S - i * 60, admission: "code", workspaces: [], beta: false, may_create: false }));
  const page = (c: Call) => {
    const p = new URL(c.url).searchParams;
    const from = Number(p.get("cursor") ?? 0);
    const rows = users.slice(from, from + Number(p.get("limit")));
    const end = from + rows.length;
    return { users: rows, pending: [], now: S, all: 120, total: 120, counts: { all: 120 }, filter: "all", sort: "seen", next_cursor: end < 120 ? String(end) : null, has_more: end < 120 };
  };
  const held = holding();
  let hold = false;
  let item: Response | null = null;
  const counts = { now: S, users: { total: 1, active7d: 1, new7d: 1, stuck: 0 }, workspaces: { total: 0, active7d: 0, bare: 0 }, stations: { total: 0, active24h: 0, stale7d: 0, outdated: 0, newest_version: null }, invite_codes: { expiring3d: 0 }, feedback: { fresh: 0, replied: 0 }, weeks: [] };
  let overview: () => Response = () => json(counts);
  let codes = [{ code: "C1", note: "", created_at: S - 60, expires_at: S + 120, used_at: null, revoked_at: null, used_by: null, workspace: null }];
  answer = (c) => {
    const path = new URL(c.url).pathname;
    if (path === "/v1/admin/users") return hold ? held.answer(c) : json(page(c));
    if (path === "/v1/admin/users/u3") return item ?? json({ user: users[3], workspaces: [], codes: [] });
    if (path === "/v1/admin/overview") return overview();
    if (path === "/v1/admin/me") return json({ email: "op@example.test", pages: true });
    if (path === "/v1/admin/invite-codes") return json({ codes, now: S, all: 1, total: 1, counts: { all: 1, open: 1 }, filter: "all", sort: "created", next_cursor: null, has_more: false });
    return new Response("Not found", { status: 404 });
  };
  const topic = { topic: "adminList", account: "op", list: "users", query: "" };
  const [key] = store.listsOf(topic);
  const stop = store.show("op", key!);
  await store.settledForTests();

  // Reading on (more shown) with a change told meanwhile: the change waits for a read from the first, as far as shown.
  hold = true;
  calls = [];
  store.wantRows("op", key!, 100);
  const more = await held.take(() => true);
  let answered = false;
  const told = store.told("op", "users").then(() => { answered = true; });
  more(json(page({ url: "https://admin.example.test/v1/admin/users?limit=50&cursor=50", method: "GET", headers: {}, body: null })));
  const again = await held.take(() => true);
  const againCall = calls.at(-1)!;
  assert.equal(answered, false, "a page read on does not answer a change");
  assert.equal(new URL(againCall.url).searchParams.get("cursor"), null);
  assert.equal(new URL(againCall.url).searchParams.get("limit"), "100");
  again(json(page(againCall)));
  await told;
  // More asked while a change is read from the first: that read goes on as far as is shown now, from where it ended.
  const first = store.told("op", "users");
  const full = await held.take(() => true);
  store.wantRows("op", key!, 150);
  full(json(page(calls.at(-1)!)));
  const on = await held.take(() => true);
  const onCall = calls.at(-1)!;
  assert.equal(new URL(onCall.url).searchParams.get("cursor"), "100");
  assert.equal(new URL(onCall.url).searchParams.get("limit"), "50");
  on(json(page(onCall)));
  await first;
  hold = false;
  await store.settledForTests();
  stop();

  // An item and a list it rests on both told at once: read once. Gone, said gone, its page no longer shown.
  const one = { topic: "adminItem", account: "op", list: "users", id: "u3" };
  const stopOne = store.show("op", "users/u3");
  await store.settledForTests();
  calls = [];
  store.heard("op", JSON.stringify({ type: "admin", lists: ["users", "workspaces", "invite-codes"] }));
  await store.settledForTests();
  assert.equal(calls.filter(to("/v1/admin/users/u3")).length, 1);
  assert.ok(store.viewOf(one).value);
  item = json({ error: "user_not_found" }, 404);
  await store.told("op", "users");
  assert.equal(store.viewOf(one).value, undefined);
  assert.equal((store.viewOf(one).error as { status?: number } | null)?.status, 404);
  stopOne();

  // A cloud that says it serves pages: a 404 of one is a failure said, never its whole lists read instead.
  await store.reprobe("op", true);
  overview = () => new Response("Not found", { status: 404 });
  const stopOverview = store.show("op", "overview");
  await store.settledForTests();
  assert.deepEqual(store.listsOf({ topic: "adminOverview", account: "op" }), ["overview"]);
  overview = () => json(counts);
  stopOverview();

  // What the clock turns: the first page's counts shown again past a minute, a code's page past one expiring.
  const now = Date.now;
  try {
    const shown = store.show("op", "overview");
    await store.settledForTests();
    shown();
    calls = [];
    store.show("op", "overview")();
    assert.equal(calls.length, 0);
    Date.now = () => now() + 61_000;
    store.show("op", "overview")();
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/overview")).length, 1);
    const [codesKey] = store.listsOf({ topic: "adminList", account: "op", list: "invite-codes", query: "" });
    const stopCodes = store.show("op", codesKey!);
    await store.settledForTests();
    calls = [];
    Date.now = () => now() + 200_000;
    codes = [{ ...codes[0]!, expires_at: S - 1 }];
    store.minute();
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/invite-codes")).length, 1, "read again as the minute turns past a code expiring");
    calls = [];
    store.minute();
    await store.settledForTests();
    assert.equal(calls.length, 0, "none open: nothing more");
    stopCodes();
    store.show("op", codesKey!)();
  } finally {
    Date.now = now;
  }
});

test("a search is asked once typed, and at once where it is emptied or the list changes; a list asked anew is shown from its first rows in the same draw", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = await drawing();
  const { useSettled, useRows } = await import("../web/src/admin/settled.ts");
  const seen: string[] = [];
  try {
    function Search({ q, list }: { q: string; list: string }) {
      const v = useSettled(q, list);
      seen.push(`${list}:${v}`);
      return dom.h("p", null, v);
    }
    dom.draw(dom.h(Search, { q: "", list: "users" }));
    dom.flush();
    dom.draw(dom.h(Search, { q: "alice", list: "users" }));
    dom.flush();
    t.mock.timers.tick(199);
    dom.flush();
    assert.equal(dom.text(), "", "not yet at 199 ms");
    t.mock.timers.tick(1);
    dom.flush();
    assert.equal(dom.text(), "alice", "at 200 ms");
    seen.length = 0;
    // Another list (its own search empty): at once, never the last list's words.
    dom.draw(dom.h(Search, { q: "", list: "workspaces" }));
    dom.flush();
    assert.ok(!seen.some((x) => x === "workspaces:alice"), seen.join(", "));
    assert.equal(dom.text(), "");
    // The same words on another list: at once too.
    dom.draw(dom.h(Search, { q: "bob", list: "workspaces" }));
    dom.flush();
    t.mock.timers.tick(200);
    dom.flush();
    seen.length = 0;
    dom.draw(dom.h(Search, { q: "bob", list: "invite-codes" }));
    dom.flush();
    assert.ok(seen.every((x) => x === "invite-codes:bob"), seen.join(", "));
    // Typed, then gone before it settled: nothing more drawn.
    dom.draw(dom.h(Search, { q: "carol", list: "invite-codes" }));
    dom.flush();
    dom.draw(null);
    dom.flush();
    seen.length = 0;
    t.mock.timers.tick(500);
    dom.flush();
    assert.deepEqual(seen, []);

    // Rows shown: more at each ask, and a list asked anew from its first in the very draw that asks it.
    const drawn: number[] = [];
    let ask: () => void = () => undefined;
    function Rows({ of }: { of: string }) {
      const [n, more] = useRows(of, 50);
      ask = more;
      drawn.push(n);
      return dom.h("p", null, String(n));
    }
    dom.draw(dom.h(Rows, { of: "users" }));
    dom.flush();
    for (let i = 0; i < 19; i++) {
      ask();
      dom.flush();
    }
    assert.equal(dom.text(), "1000");
    drawn.length = 0;
    dom.draw(dom.h(Rows, { of: "users q=example" }));
    dom.flush();
    assert.deepEqual(drawn.slice(0, 1), [50]);
    assert.ok(drawn.every((n) => n === 50), drawn.join(", "));
    // Back to the list shown deep: from its first rows too.
    drawn.length = 0;
    dom.draw(dom.h(Rows, { of: "users" }));
    dom.flush();
    assert.ok(drawn.length > 0 && drawn.every((n) => n === 50), drawn.join(", "));
    dom.draw(null);
    dom.flush();
  } finally {
    dom.done();
  }
});

test("pages read on to the end yet fewer than counted are read again from the first, once; a list asked anew asks one page; a code expiring off the page shown is read again; a 404 of a cloud not known to serve pages asks before it reads the whole lists", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const row = (id: string, i: number) => ({ sub: id, email: `${id}@x.io`, name: id, picture: "", created_at: S - i * 3600, last_seen: S - i * 60, admission: "code", workspaces: [], beta: false, may_create: false });
  const [a, b, c, d] = [row("a", 1), row("b", 2), row("c", 3), row("d", 4)];
  const pageOf = (rows: unknown[], more: boolean, cursor: string | null, total = 4) => json({ users: rows, pending: [], now: S, all: 4, total, counts: { all: total }, filter: "all", sort: "seen", next_cursor: cursor, has_more: more });
  // A B first; C moves before the cursor (seen just now); reading on gives D alone, of 4.
  answer = (call) => {
    const p = new URL(call.url).searchParams;
    if (new URL(call.url).pathname !== "/v1/admin/users") return new Response("Not found", { status: 404 });
    if (p.get("cursor") === "2") return pageOf([d], false, null);
    return calls.filter(to("/v1/admin/users")).length === 1 ? pageOf([a, b], true, "2") : pageOf([c, a, b, d], false, null);
  };
  // (read on at once, a page short of what is shown: the same as reading on as more is shown)
  const topic = { topic: "adminList", account: "op", list: "users", query: "" };
  const [key] = store.listsOf(topic);
  calls = [];
  const stop = store.show("op", key!);
  await store.settledForTests();
  assert.deepEqual(calls.map((x) => new URL(x.url).search), ["?limit=50", "?limit=48&cursor=2", "?limit=50"]);
  assert.deepEqual(store.viewOf<{ rows: { id: string }[] }>(topic).value!.rows.map((r) => r.id).sort(), ["a", "b", "c", "d"]);
  stop();

  // Shown deep (1000 rows), then another search: its first page alone.
  answer = (call) => {
    const p = new URL(call.url).searchParams;
    const from = Number(p.get("cursor") ?? 0);
    const n = Number(p.get("limit"));
    const rows = Array.from({ length: Math.min(n, 5000 - from) }, (_, i) => row(`u${from + i}`, from + i));
    return pageOf(rows, from + rows.length < 5000, String(from + rows.length), 5000);
  };
  const deep = store.listsOf(topic)[0]!;
  const stopDeep = store.show("op", deep);
  store.wantRows("op", deep, 1000);
  await store.settledForTests();
  calls = [];
  const [other] = store.listsOf({ ...topic, query: "example" });
  stopDeep();
  const stopOther = store.show("op", other!);
  store.wantRows("op", other!, 50);
  await store.settledForTests();
  assert.deepEqual(calls.map((x) => new URL(x.url).search), ["?q=example&limit=50"]);
  stopOther();

  // A code expiring that no page shown holds (the expired filter's page empty): read again as the minute turns past it.
  answer = () => json({ codes: [], now: S, all: 1, total: 0, counts: { all: 1, expired: 0, open: 1 }, filter: "expired", sort: "created", next_cursor: null, has_more: false, next_expiry: S + 90 });
  const [expired] = store.listsOf({ topic: "adminList", account: "op", list: "invite-codes", query: "", filter: "expired" });
  const stopExpired = store.show("op", expired!);
  await store.settledForTests();
  const now = Date.now;
  try {
    calls = [];
    store.minute();
    await store.settledForTests();
    assert.equal(calls.length, 0);
    Date.now = () => now() + 91_000;
    store.minute();
    await store.settledForTests();
    assert.equal(calls.length, 1);
  } finally {
    Date.now = now;
  }
  stopExpired();

  // Whose console, asked of /v1/me (its /v1/admin/me refused once): what it serves not known. Its first page's 404 asks
  // again, and told it serves pages, the first page is read again, never the whole lists.
  const { store: s2 } = await signedIn(idb, [account()]);
  const counts = { now: S, users: { total: 1, active7d: 1, new7d: 1, stuck: 0 }, workspaces: { total: 0, active7d: 0, bare: 0 }, stations: { total: 0, active24h: 0, stale7d: 0, outdated: 0, newest_version: null }, invite_codes: { expiring3d: 0 }, feedback: { fresh: 0, replied: 0 }, weeks: [] };
  let me = 0;
  let firstPage = 0;
  answer = (call) => {
    const path = new URL(call.url).pathname;
    if (path === "/v1/admin/me") return me++ === 0 ? json({ error: "not_found" }, 404) : json({ email: "op@example.test", pages: true });
    if (path === "/v1/me") return json({ operator: true });
    if (path === "/v1/admin/overview") return firstPage++ === 0 ? new Response("Not found", { status: 404 }) : json(counts);
    return json({ users: [], pending: [] });
  };
  assert.equal(await s2.probe("op"), "yes");
  const stopFirst = s2.show("op", "overview");
  await s2.settledForTests();
  assert.deepEqual(s2.listsOf({ topic: "adminOverview", account: "op" }), ["overview"]);
  assert.ok(s2.viewOf({ topic: "adminOverview", account: "op" }).value, "the first page, of its counts");
  assert.equal(calls.filter(to("/v1/admin/users")).length, 0);
  stopFirst();
});

test("the first page and a list shown are read again once as what they count by the clock changes (the cloud's next_expiry), never before it nor without one", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const DAY = 86_400;
  // A code expiring in 90 s on the first page; an account seen a week ago less two minutes on the active users' page.
  let past = false;
  const counts = () => ({ now: past ? S + 91 : S, users: { total: 2, active7d: past ? 1 : 2, new7d: 0, stuck: 0 }, workspaces: { total: 0, active7d: 0, bare: 0 }, stations: { total: 0, active24h: 0, stale7d: 0, outdated: 0, newest_version: null }, invite_codes: { expiring3d: past ? 0 : 1 }, feedback: { fresh: 0, replied: 0 }, weeks: Array.from({ length: 12 }, (_, i) => ({ start: S - (12 - i) * 7 * DAY, end: S - (11 - i) * 7 * DAY, count: 0 })), next_expiry: past ? null : S + 90 });
  const user = (sub: string, seen: number) => ({ sub, email: `${sub}@x.io`, name: sub, picture: "", created_at: S - 30 * DAY, last_seen: seen, admission: "code", workspaces: [], beta: false, may_create: false });
  const active = () => {
    const rows = past ? [user("a", S - 60)] : [user("a", S - 60), user("b", S - 7 * DAY + 120)];
    return { users: rows, pending: [], now: past ? S + 121 : S, all: 2, total: rows.length, counts: { all: 2, active: rows.length }, filter: "active", sort: "seen", next_cursor: null, has_more: false, next_expiry: past ? null : S + 120 };
  };
  let said = true;
  const without = (v: Record<string, unknown>) => { const { next_expiry: _, ...rest } = v; return rest; };
  answer = (c) => {
    const path = new URL(c.url).pathname;
    if (path === "/v1/admin/overview") return json(said ? counts() : without(counts()));
    if (path === "/v1/admin/users") return json(said ? active() : without(active()));
    return json({}, 404);
  };
  const now = Date.now;
  const T = now();
  try {
    Date.now = () => T;
    const stopOverview = store.show("op", "overview");
    const [activeKey] = store.listsOf({ topic: "adminList", account: "op", list: "users", query: "", filter: "active" });
    const stopActive = store.show("op", activeKey!);
    await store.settledForTests();
    const overviewNow = () => store.viewOf<Record<string, unknown>>({ topic: "adminOverview", account: "op" }).value;
    const activeNow = () => store.viewOf<{ rows: { id: string }[] }>({ topic: "adminList", account: "op", list: "users", query: "", filter: "active" }).value!.rows.map((r) => r.id);
    const before = JSON.stringify(overviewNow());
    assert.deepEqual(activeNow(), ["a", "b"]);
    // Before either: nothing asked as the minute turns.
    calls = [];
    Date.now = () => T + 89_000;
    store.minute();
    await store.settledForTests();
    assert.equal(calls.length, 0);
    // Past the code: the first page once, the users' page not yet.
    past = true;
    Date.now = () => T + 91_000;
    store.minute();
    await store.settledForTests();
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ["/v1/admin/overview"]);
    assert.notEqual(JSON.stringify(overviewNow()), before, "the first page shows what it counts now");
    // Past the account's week: its page once; then, none said, nothing more.
    calls = [];
    Date.now = () => T + 121_000;
    store.minute();
    await store.settledForTests();
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ["/v1/admin/users"]);
    assert.deepEqual(activeNow(), ["a"]);
    calls = [];
    Date.now = () => T + 3_600_000;
    store.minute();
    await store.settledForTests();
    assert.equal(calls.length, 0);
    stopOverview();
    stopActive();
    // A cloud from before says nothing of when: its first page and users' page are never read again as the minute turns.
    said = false;
    past = false;
    const { store: s2 } = await signedIn(idb, [account()]);
    s2.knownOperator("op", "yes");
    Date.now = () => T;
    const stop1 = s2.show("op", "overview");
    const stop2 = s2.show("op", activeKey!);
    await s2.settledForTests();
    calls = [];
    Date.now = () => T + 200_000;
    s2.minute();
    await s2.settledForTests();
    assert.equal(calls.length, 0);
    stop1();
    stop2();
  } finally {
    Date.now = now;
  }
});

test("a read again as the cloud's next_expiry passes is made once: failing, it waits as a failure does (a 400 not again, a 429 its Retry-After), and a failure's wait under way is never cut short by it", async (t) => {
  // (the minute's turns this tab's clock makes, from a minute's start)
  const T = Math.ceil(Date.now() / 60_000) * 60_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T });
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = T / 1000;
  const DAY = 86_400;
  const counts = (next: number | null) => ({ now: Math.floor(Date.now() / 1000), users: { total: 1, active7d: 1, new7d: 0, stuck: 0 }, workspaces: { total: 0, active7d: 0, bare: 0 }, stations: { total: 0, active24h: 0, stale7d: 0, outdated: 0, newest_version: null }, invite_codes: { expiring3d: 1 }, feedback: { fresh: 0, replied: 0 }, weeks: Array.from({ length: 12 }, (_, i) => ({ start: S - (12 - i) * 7 * DAY, end: S - (11 - i) * 7 * DAY, count: 0 })), next_expiry: next });
  const limited = () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "180" } });
  let answering: () => Response = () => json(counts(S + 60));
  answer = (c) => (new URL(c.url).pathname === "/v1/admin/overview" ? answering() : json({}, 404));
  // Whether the first page was asked for in the next `ms`, the minute turning at its end (the console's tick: useView).
  const asked = async (ms: number) => {
    calls = [];
    t.mock.timers.tick(ms);
    await store.settledForTests();
    store.minute();
    await store.settledForTests();
    return calls.filter(to("/v1/admin/overview")).length;
  };
  for (const [failure, label] of [[() => json({ error: "invalid_request" }, 400), "400"], [limited, "429"]] as const) {
    answering = () => json(counts(Math.floor(Date.now() / 1000) + 60));
    const stop = store.show("op", "overview");
    await store.settledForTests();
    // Past what it said: read once, refused.
    answering = failure;
    assert.equal(await asked(60_100), 1, `${label}: read as it passed`);
    assert.equal(await asked(60_000), 0, `${label}: not at the next minute`);
    assert.equal(await asked(60_000), 0, `${label}: nor the one after`);
    if (label === "429") {
      // (asked at 60.1 s, it said 180 s: again at 240.1 s, and only then)
      answering = () => json(counts(null));
      assert.equal(await asked(59_899), 0, "429: not before its Retry-After");
      assert.equal(await asked(200), 1, "429: at its Retry-After");
    } else assert.equal(await asked(60_000), 0, "400: not again");
    stop();
    t.mock.timers.tick(60_000 - (Date.now() % 60_000));
  }
  // A 429's wait under way (a change told, refused) as the time it said passes: the wait is kept, nothing asked sooner;
  // the read at its end stands for the time passed too (answered, or refused with a 400: nothing more).
  for (const [end, label] of [[() => json(counts(null)), "answered"], [() => json({ error: "invalid_request" }, 400), "refused"]] as const) {
    t.mock.timers.tick(60_000 - (Date.now() % 60_000));
    const U = Date.now();
    answering = () => json(counts(Math.floor(U / 1000) + 90));
    const stop = store.show("op", "overview");
    await store.settledForTests();
    answering = limited;
    calls = [];
    t.mock.timers.tick(30_000);
    await store.told("op", "users").catch(() => undefined);
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/overview")).length, 1, `${label}: the change told: read, refused`);
    answering = end;
    // (the time said passes at U + 90 s, the minute turning at U + 209 s past it: its wait ends at U + 210 s)
    assert.equal(await asked(179_000), 0, `${label}: never sooner than its Retry-After`);
    assert.equal(await asked(1_100), 1, `${label}: at its Retry-After, once`);
    assert.equal(await asked(60_000), 0, `${label}: not at the next minute`);
    assert.equal(await asked(60_000), 0, `${label}: nor the one after`);
    stop();
  }
});

test("more asked while pages are read is read by that read, none after a list is let go of, and as many as are shown exactly; codes expiring as their pages come are read again; a cloud that comes to serve pages is read so", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const row = (i: number) => ({ sub: `u${i}`, email: `u${i}@x.io`, name: `U${i}`, picture: "", created_at: S - i * 3600, last_seen: S - i * 60, admission: "code", workspaces: [], beta: false, may_create: false });
  const page = (c: Call) => {
    const p = new URL(c.url).searchParams;
    const from = Number(p.get("cursor") ?? 0);
    const rows = Array.from({ length: Math.max(0, Math.min(Number(p.get("limit")), 1000 - from)) }, (_, i) => row(from + i));
    const end = from + rows.length;
    return json({ users: rows, pending: [], now: S, all: 1000, total: 1000, counts: { all: 1000 }, filter: "all", sort: "seen", next_cursor: end < 1000 ? String(end) : null, has_more: end < 1000 });
  };
  const held = holding();
  let hold = false;
  answer = (c) => (hold ? held.answer(c) : page(c));
  const topic = { topic: "adminList", account: "op", list: "users", query: "" };

  // Held reading on (50 → 100), more asked (150), then let go of: nothing more asked.
  const [key] = store.listsOf(topic);
  let stop = store.show("op", key!);
  await store.settledForTests();
  hold = true;
  calls = [];
  store.wantRows("op", key!, 100);
  const on = await held.take(() => true);
  store.wantRows("op", key!, 150);
  stop();
  on(page(calls.at(-1)!));
  await store.settledForTests();
  assert.equal(calls.length, 1, calls.map((x) => new URL(x.url).search).join(" "));

  // Shown 150 exactly: read to 150, no page of one more.
  hold = false;
  calls = [];
  stop = store.show("op", key!);
  store.wantRows("op", key!, 150);
  await store.settledForTests();
  assert.ok(!calls.some((x) => new URL(x.url).searchParams.get("limit") === "1"), calls.map((x) => new URL(x.url).search).join(" "));
  assert.equal(store.viewOf<{ rows: unknown[] }>({ ...topic, limit: 150 }).value!.rows.length, 150);
  stop();

  // Codes: the first page says one expires in a second; the next (as it came) says none. Read again past that second.
  const code = (i: number) => ({ code: `C${i}`, note: "", created_at: S - i, expires_at: S + 3600, used_at: null, revoked_at: null, used_by: null, workspace: null });
  answer = (c) => {
    const cursor = new URL(c.url).searchParams.get("cursor");
    return cursor === null
      ? json({ codes: Array.from({ length: 50 }, (_, i) => code(i)), now: S, all: 51, total: 51, counts: { all: 51, open: 51 }, filter: "all", sort: "created", next_cursor: "c50", has_more: true, next_expiry: S + 1 })
      : json({ codes: [code(50)], now: S + 2, all: 51, total: 51, counts: { all: 51, open: 50 }, filter: "all", sort: "created", next_cursor: null, has_more: false, next_expiry: null });
  };
  const [codes] = store.listsOf({ topic: "adminList", account: "op", list: "invite-codes", query: "" });
  const stopCodes = store.show("op", codes!);
  store.wantRows("op", codes!, 100);
  await store.settledForTests();
  const now = Date.now;
  try {
    calls = [];
    Date.now = () => now() + 2_000;
    store.minute();
    await store.settledForTests();
    assert.ok(calls.length >= 1, "read again past the first page's code expiring");
  } finally {
    Date.now = now;
  }
  stopCodes();

  // A cloud from before (its /v1/admin/me says nothing of pages, its first page 404): its whole lists; updated (pages),
  // as its socket opens again and whose console it is is asked, its first page again.
  const { store: s2 } = await signedIn(idb, [account()]);
  let pages = false;
  answer = (c) => {
    const path = new URL(c.url).pathname;
    if (path === "/v1/admin/me") return json({ email: "op@example.test", ...(pages ? { pages: true } : {}) });
    if (path === "/v1/admin/overview" && pages) return json({ now: S, users: { total: 0, active7d: 0, new7d: 0, stuck: 0 }, workspaces: { total: 0, active7d: 0, bare: 0 }, stations: { total: 0, active24h: 0, stale7d: 0, outdated: 0, newest_version: null }, invite_codes: { expiring3d: 0 }, feedback: { fresh: 0, replied: 0 }, weeks: [] });
    if (path === "/v1/admin/overview") return new Response("Not found", { status: 404 });
    return json({ users: [], pending: [], workspaces: [], codes: [], feedback: [] });
  };
  assert.equal(await s2.probe("op"), "yes");
  const overview = { topic: "adminOverview", account: "op" };
  const first = s2.show("op", "overview");
  await s2.settledForTests();
  first();
  assert.notDeepEqual(s2.listsOf(overview), ["overview"]);
  pages = true;
  await s2.reprobe("op", true);
  assert.deepEqual(s2.listsOf(overview), ["overview"]);
});

test("reading on that fails waits as a failure does (a 503 its backoff, a 429 its Retry-After, a 400 not again), never read again at once; a code's page keeps when its first page's code expires as more are read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  const S = NOW_S();
  const row = (i: number) => ({ sub: `u${i}`, email: `u${i}@x.io`, name: `U${i}`, picture: "", created_at: S - i * 3600, last_seen: S - i * 60, admission: "code", workspaces: [], beta: false, may_create: false });
  let failing: Response | (() => Response) | null = null;
  answer = (c) => {
    if (failing) return typeof failing === "function" ? failing() : failing.clone();
    const p = new URL(c.url).searchParams;
    const from = Number(p.get("cursor") ?? 0);
    const rows = Array.from({ length: Math.min(Number(p.get("limit")), 1000 - from) }, (_, i) => row(from + i));
    const end = from + rows.length;
    return json({ users: rows, pending: [], now: S, all: 1000, total: 1000, counts: { all: 1000 }, filter: "all", sort: "seen", next_cursor: end < 1000 ? String(end) : null, has_more: end < 1000 });
  };
  const topic = { topic: "adminList", account: "op", list: "users", query: "" };
  const [key] = store.listsOf(topic);
  const stop = store.show("op", key!);
  await store.settledForTests();
  const asked = async (ms: number) => {
    calls = [];
    t.mock.timers.tick(ms);
    await store.settledForTests();
    return calls.length;
  };
  // 503: once, then its backoff (a second, then two).
  failing = () => json({ error: "unavailable" }, 503);
  calls = [];
  store.wantRows("op", key!, 100);
  await store.settledForTests();
  assert.equal(calls.length, 1);
  assert.equal(await asked(999), 0);
  assert.equal(await asked(1), 1);
  assert.equal(await asked(1999), 0);
  assert.equal(await asked(1), 1);
  // 429: as long as it says.
  failing = () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } });
  assert.equal(await asked(4000), 1);
  assert.equal(await asked(4999), 0);
  assert.equal(await asked(1), 1);
  // 400: not again.
  failing = () => json({ error: "invalid_cursor" }, 400);
  assert.equal(await asked(5000), 1);
  assert.equal(await asked(120_000), 0);
  // A retry waiting when a change is told: the read told answers it, its own wait the next (429), none (400, 200).
  for (const [said, next] of [[() => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } }), 5000], [() => json({ error: "invalid_cursor" }, 400), null], [null, null]] as const) {
    failing = null;
    await store.told("op", "users");
    failing = () => json({ error: "unavailable" }, 503);
    await store.told("op", "users").catch(() => undefined);
    await store.settledForTests();
    failing = said;
    assert.equal(await asked(100), 0, "its retry waits a second");
    calls = [];
    void store.told("op", "users");
    await store.settledForTests();
    assert.equal(calls.length, 1);
    assert.equal(await asked(900), 0, `${said === null ? 200 : "refused"}: the 503's retry no longer`);
    if (next !== null) {
      assert.equal(await asked(next - 901), 0);
      assert.equal(await asked(1), 1, "the 429's own wait");
    } else assert.equal(await asked(120_000), 0);
  }
  // Answered again (more asked): read on to what is shown.
  failing = null;
  calls = [];
  store.wantRows("op", key!, 100);
  await store.settledForTests();
  assert.equal(store.viewOf<{ rows: unknown[] }>({ ...topic, limit: 100 }).value!.rows.length, 100);
  stop();

  // Codes: the first page says one expires in 100 s; read on at 99 s, the next (at 101 s) says none: read again at 120 s.
  t.mock.timers.reset();
  const now = Date.now;
  const T = now();
  const code = (i: number) => ({ code: `C${i}`, note: "", created_at: S - i, expires_at: S + 3600, used_at: null, revoked_at: null, used_by: null, workspace: null });
  answer = (c) => {
    const cursor = new URL(c.url).searchParams.get("cursor");
    if (cursor === null) return json({ codes: Array.from({ length: 50 }, (_, i) => code(i)), now: S, all: 151, total: 151, counts: { all: 151, open: 151 }, filter: "all", sort: "created", next_cursor: "c50", has_more: true, next_expiry: S + 100 });
    return json({ codes: Array.from({ length: 50 }, (_, i) => code(50 + i)), now: S + 101, all: 151, total: 150, counts: { all: 151, open: 150 }, filter: "all", sort: "created", next_cursor: "c100", has_more: true, next_expiry: null });
  };
  try {
    const [codes] = store.listsOf({ topic: "adminList", account: "op", list: "invite-codes", query: "" });
    const stopCodes = store.show("op", codes!);
    await store.settledForTests();
    Date.now = () => T + 99_000;
    store.wantRows("op", codes!, 100);
    await store.settledForTests();
    calls = [];
    Date.now = () => T + 120_000;
    store.minute();
    await store.settledForTests();
    assert.ok(calls.length >= 1 && new URL(calls[0]!.url).searchParams.get("cursor") === null, "read again from the first past the first page's code expiring");
    stopCodes();
  } finally {
    Date.now = now;
  }
});

// ── every word the console says, in every language ─────────────────────────

function files(dir: string, keep: (f: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

test("every key the console says is in every language's words (as the catalog falls back), never shown as the key", async () => {
  const { LANGS, catalog, keysIn, said } = await import("../web/admin-build.ts");
  const all = Object.fromEntries(LANGS.map((l) => [l, catalog(l)])) as Record<(typeof LANGS)[number], Record<string, unknown>>;
  const keys = [...new Set(LANGS.flatMap((l) => Object.keys(all[l])))];
  const here = (p: string) => new URL(p, root).pathname;
  const sources = [
    ...files(here("web/src/admin"), (f) => /\.tsx?$/.test(f)),
    ...files(here("web/ui/src"), (f) => /\.tsx?$/.test(f) && !f.endsWith(".css.ts")),
    ...["client/format.ts", "web/src/ui.tsx", "web/src/brand.tsx", "web/src/cloud/gate.tsx", "web/src/samples.ts"].map(here),
  ];
  const codes = sources.map((f) => readFileSync(f, "utf8"));
  const used = keysIn(codes, keys);
  // (every literal key-like string the console's own files say is one of the catalog's)
  const own = files(here("web/src/admin"), (f) => /\.tsx?$/.test(f)).map((f) => readFileSync(f, "utf8"));
  for (const code of own) {
    for (const m of code.matchAll(/\bt\("((?:web-pages|core-views|core-logic|core-misc|common)\.[A-Za-z0-9_.-]+)"/g)) assert.ok(keys.includes(m[1]!), `${m[1]} is in the catalog`);
  }
  assert.ok(used.size > 500, `${used.size} keys`);
  for (const key of ["web-pages.admin.title", "core-views.admin.stat.users", "core-logic.format.day.today", "common.close", "core-logic.accounts.session_expired", "web-pages.accounts.signOutFailed"]) {
    assert.ok(used.has(key) || !keys.includes(key), key);
  }
  const missing: string[] = [];
  for (const lang of LANGS) for (const key of used) if (said(all, lang, key) === undefined) missing.push(`${lang} ${key}`);
  assert.deepEqual(missing, []);
});

// ── what the reviews found (one sign-in's, timed out, cut off, told twice, asked in turn) ──

/** Answers held until the test lets each go (`held.take(match)` resolves the first held call it takes). */
function holding() {
  const held: { call: Call; answer: (r: Response) => void }[] = [];
  const arrived: (() => void)[] = [];
  return {
    answer: (call: Call) => new Promise<Response>((r) => { held.push({ call, answer: r }); for (const f of arrived.splice(0)) f(); }),
    /** The held call `match` takes, once it is held. */
    async take(match: (c: Call) => boolean): Promise<(r: Response) => void> {
      for (;;) {
        const i = held.findIndex((h) => match(h.call));
        if (i >= 0) return held.splice(i, 1)[0]!.answer;
        await new Promise<void>((r) => arrived.push(r));
      }
    },
    count: (match: (c: Call) => boolean) => held.filter((h) => match(h.call)).length,
  };
}

/** The accounts' next change (another tab's, told on the channel). */
const changedAccounts = async () => {
  const { onAccounts } = await import("../web/src/admin/auth.ts");
  return new Promise<void>((done) => { const stop = onAccounts(() => { stop(); done(); }); });
};

/** Another tab changed the accounts: told on the origin's channel, read again here. */
async function otherTab(idb: FakeIndexedDB, list: Record<string, unknown>[]) {
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes(list));
  const read = changedAccounts();
  const tab = new BroadcastChannel("stillfail-admin-accounts");
  tab.postMessage("accounts");
  tab.close();
  await read;
}

/** Preact, drawn into a document as much as it draws text into, its renders and effects run only as `flush` says. */
async function drawing() {
  class Node { childNodes: Node[] = []; parentNode: Node | null = null; nodeType = 1; data = ""; localName = "div"; style = {};
    get firstChild(): Node | null { return this.childNodes[0] ?? null; }
    get nextSibling(): Node | null { const s = this.parentNode?.childNodes ?? []; return s[s.indexOf(this) + 1] ?? null; }
    appendChild(n: Node) { return this.insertBefore(n, null); }
    insertBefore(n: Node, ref: Node | null) { n.parentNode?.removeChild(n); const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n); n.parentNode = this; return n; }
    removeChild(n: Node) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
    remove() { this.parentNode?.removeChild(this); }
    setAttribute() {} removeAttribute() {} addEventListener() {} removeEventListener() {}
    get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  }
  const doc = { createElement: () => new Node(), createElementNS: () => new Node(), createTextNode: (data: string) => Object.assign(new Node(), { nodeType: 3, data }), createComment: () => Object.assign(new Node(), { nodeType: 8 }) };
  Object.assign(globalThis, { document: doc });
  const preact = await import("preact");
  const options = preact.options as Record<string, unknown>;
  const was = { raf: options.requestAnimationFrame, debounce: options.debounceRendering };
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (f: () => void) => queued.push(f);
  options.debounceRendering = (f: () => void) => queued.push(f);
  const parent = new Node();
  return {
    // (typed loosely here: what it draws is the test's own)
    h: preact.h as unknown as (type: unknown, props: unknown, ...children: unknown[]) => unknown,
    draw: (vnode: unknown) => preact.render(vnode as never, parent as never),
    text: () => parent.textContent,
    /** What was put off (renders, effects) run, till nothing is. */
    flush() { while (queued.length) queued.shift()!(); },
    done() {
      preact.render(null, parent as never);
      options.requestAnimationFrame = was.raf;
      options.debounceRendering = was.debounce;
      Reflect.deleteProperty(globalThis, "document");
    },
  };
}

test("a refresh that never answers is given up: the account kept, the lock let go, the next one asked", async () => {
  const { idb } = browser();
  const { auth } = await signedIn(idb, [account({ access_expires: NOW_S() + 10 })]);
  // (a minute, as the core's, cut short here)
  auth.setRefreshTimeoutForTests(20);
  let hang = true;
  globalThis.fetch = ((url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body: null });
    if (!hang) return Promise.resolve(refreshed("a2", "r2"));
    return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  await assert.rejects(auth.accessToken("op"), (e: { code?: string }) => e.code === "timeout");
  assert.equal(calls.length, 1);
  assert.equal(stored(idb).length, 1, "kept");
  hang = false;
  assert.equal(await auth.accessToken("op"), "a2", "asked again, the lock free");
});

test("a refresh whose body is cut off at the deadline is the deadline's, not an unreadable answer", async () => {
  const { idb } = browser();
  const { auth } = await signedIn(idb, [account({ access_expires: NOW_S() + 10 })]);
  auth.setRefreshTimeoutForTests(20);
  globalThis.fetch = ((_url: string, init: RequestInit = {}) => Promise.resolve(new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('{"access_token":')); init.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
  }), { status: 200, headers: { "content-type": "application/json" } }))) as typeof fetch;
  await assert.rejects(auth.accessToken("op"), (e: { code?: string }) => e.code === "timeout");
  assert.equal(stored(idb).length, 1, "kept");
});

test("what is not the cloud's answer (a page, a body cut off, not JSON, a write's without what its page reads) is never taken for a success, nor a write made again", async () => {
  const { idb } = browser();
  const { store, api } = await signedIn(idb, [account()]);
  for (const bad of [
    () => new Response("<!doctype html><title>console</title>", { status: 200, headers: { "content-type": "text/html" } }),
    () => new Response('{"email":"op@exa', { status: 200, headers: { "content-type": "application/json" } }),
    () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"a"')); c.error(new Error("reset")); } }), { status: 200 }),
  ]) {
    store.resetStoreForTests();
    calls = [];
    answer = bad;
    await assert.rejects(() => store.probe("op"), (e: { code?: string }) => e.code === "invalid_response" || e.code === "network");
    assert.equal(store.operator("op"), undefined, "not taken for yes");
    answer = (c) => (c.method === "POST" ? bad() : json({ users: [] }));
    const shown = store.show("op", "users");
    await store.settledForTests();
    calls = [];
    await assert.rejects(() => api.admin.setBeta("op", "u1", true), (e: { code?: string }) => e.code === "invalid_response" || e.code === "network");
    await store.settledForTests();
    assert.equal(calls.filter((c) => c.method === "POST").length, 1, "never made again");
    assert.equal(calls.filter(to("/v1/admin/users")).length, 1, "the lists it may have changed read again");
    shown();
  }
  // Whole JSON, but not what the page goes on with (a workspace's id): not taken for made.
  store.resetStoreForTests();
  calls = [];
  answer = (c) => (c.method === "POST" ? json({ ok: true }) : json({ workspaces: [] }));
  const shown = store.show("op", "workspaces");
  await store.settledForTests();
  await assert.rejects(() => api.admin.createWorkspace("op", { name: "W", owners: [], members: 5, stations: 3 }), (e: { code?: string }) => e.code === "invalid_response");
  await store.settledForTests();
  assert.equal(calls.filter(to("/v1/admin/workspaces")).filter((c) => c.method === "GET").length, 2, "read again");
  shown();
});

test("a write answers once a read begun after it is done, not the one under way as it was told", async () => {
  const { idb } = browser();
  const { store, api } = await signedIn(idb, [account()]);
  const held = holding();
  answer = (c) => (c.method === "POST" ? json({ ok: true }) : held.answer(c));
  const stop = store.show("op", "invite-codes");
  const v0 = await held.take(to("/v1/admin/invite-codes"));
  let answered = false;
  const write = api.admin.revokeCode("op", "C").then(() => { answered = true; });
  await called(to("/v1/admin/invite-codes/C/revoke"));
  v0(json({ codes: [{ v: 0 }] }));
  const v1 = await held.take(to("/v1/admin/invite-codes"));
  assert.equal(answered, false, "v0 was asked before the write: not enough");
  v1(json({ codes: [{ v: 1 }] }));
  await write;
  assert.equal(answered, true);
  stop();
});

test("a list shown again while a read begun before it changed is under way is read once more after it", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  const held = holding();
  answer = held.answer;
  const first = store.show("op", "users");
  const r0 = await held.take(to("/v1/admin/users"));
  first();
  void store.told("op", "users");
  const again = store.show("op", "users");
  r0(json({ users: [{ v: 0 }] }));
  const r1 = await held.take(to("/v1/admin/users"));
  r1(json({ users: [{ v: 1 }] }));
  await store.settledForTests();
  assert.deepEqual(store.viewOf({ topic: "admin", account: "op", list: "users" }).value, { users: [{ v: 1 }] });
  again();
});

test("each sign-in is its own: a sign-out, a refresh, a write or an answer for the one before never lands on the next", async () => {
  const { idb } = browser();
  const signed = await signedIn(idb, [account({ access_expires: NOW_S() + 10 })]);
  const auth = signed.auth;
  let store = signed.store;
  const values = idb.dbs.get("stillfail-core")!.stores.get("values")!;
  // A refresh under way while the account signs in again elsewhere: what it got is not given to the new sign-in.
  let held = holding();
  answer = held.answer;
  const late = auth.accessToken("op");
  const refresh = await held.take(to("/v1/auth/refresh"));
  values.set("accounts", bytes([account({ access: "b1", refresh: "s1", session: "02NEWSIGNIN" })]));
  refresh(refreshed("a2", "r2"));
  await assert.rejects(late, (e: { code?: string }) => e.code === "signed_out");
  assert.equal(stored(idb)[0].refresh, "s1", "the new sign-in's tokens stay");

  // A sign-out of the one before, answered after the next sign-in: the next one stays.
  await signedIn(idb, [account()]);
  held = holding();
  answer = held.answer;
  const going = auth.signOut("op");
  const out = await held.take(to("/v1/auth/logout"));
  values.set("accounts", bytes([account({ access: "b1", refresh: "s1", session: "02NEWSIGNIN" })]));
  out(json({ ok: true }));
  await going;
  assert.deepEqual(stored(idb).map((a: { session: string }) => a.session), ["02NEWSIGNIN"]);

  // What was kept for one sign-in goes with it; its answers coming late are dropped.
  ({ store } = await signedIn(idb, [account()]));
  held = holding();
  answer = held.answer;
  const stop = store.show("op", "users");
  const users = await held.take(to("/v1/admin/users"));
  await otherTab(idb, [account({ session: "03AGAIN" })]);
  assert.equal(auth.accounts()?.[0]?.session, "03AGAIN");
  users(json({ users: [{ sub: "old" }] }));
  await store.settledForTests();
  assert.equal(store.viewOf({ topic: "admin", account: "op", list: "users" }).value, undefined);
  stop();

  // A write made as one sign-in, answered after the next: signed out, never read again as the next one.
  ({ store } = await signedIn(idb, [account()]));
  const { api } = await fresh().then(() => import("../web/src/admin/api.ts").then((api) => ({ api })));
  ({ store } = await signedIn(idb, [account()]));
  held = holding();
  answer = (c) => (c.method === "POST" ? held.answer(c) : json({ workspaces: [] }));
  const shown = store.show("op", "workspaces");
  await store.settledForTests();
  const made = api.admin.createWorkspace("op", { name: "W", owners: [], members: 5, stations: 3 });
  const write = await held.take(to("/v1/admin/workspaces"));
  await otherTab(idb, [account({ session: "04NEXT" })]);
  calls = [];
  write(json({ id: "w9", joined: [], added: [] }));
  await assert.rejects(made, (e: { code?: string }) => e.code === "signed_out");
  await store.settledForTests();
  assert.deepEqual(calls, [], "nothing read for the next sign-in on its account");
  shown();
});

test("what follows a write is done only while its page is (a dialog closed: nothing), or, outliving it, while its console is the one shown", async () => {
  const { useActionSaid, ConsoleActive } = await import("../web/src/admin/action-core.ts");
  const dom = await drawing();
  try {
    const said: string[] = [];
    const done: string[] = [];
    const pending: { release(v: string): void; fail(e: unknown): void }[] = [];
    const runs: Record<string, (n: number) => void> = {};
    function Button({ name, outlive }: { name: string; outlive?: boolean }) {
      const action = useActionSaid<number, string>((e) => said.push(`${name}:${(e as Error).message}`), () => new Promise<string>((release, fail) => pending.push({ release, fail })), (v) => done.push(`${name}:${v}`), { outlive: outlive === true });
      runs[name] = action.run;
      return dom.h("b", null, name);
    }
    /** A console of one sign-in (`who`), as console.tsx makes one: what is asked in it outlives its pages, never it. */
    function Console({ children }: { children: unknown }) {
      const active = useMemo(() => ({ current: true }), []);
      useLayoutEffect(() => () => { active.current = false; }, []);
      return dom.h(ConsoleActive.Provider, { value: active }, children as never);
    }
    const { useLayoutEffect, useMemo } = await import("preact/hooks");
    const page = (who: string, ...buttons: unknown[]) => dom.h(Console, { key: who }, ...(buttons as never[]));
    const settle = () => new Promise((r) => setImmediate(r));

    // A dialog's write (making a workspace), the dialog closed before it answers: nothing follows, nothing said.
    dom.draw(page("B", dom.h(Button, { name: "create" })));
    runs.create!(1);
    dom.draw(page("B"));
    pending.shift()!.release("w9");
    await settle();
    assert.deepEqual(done, []);
    // The same as another console takes its place (B's then A's): nothing.
    dom.draw(page("B", dom.h(Button, { name: "create" })));
    runs.create!(1);
    dom.draw(page("A"));
    pending.shift()!.release("w9");
    await settle();
    assert.deepEqual(done, []);

    // Deleting a workspace leaves its page as it is asked: its failure still said in the same console...
    dom.draw(page("A", dom.h(Button, { name: "delete", outlive: true })));
    runs.delete!(1);
    dom.draw(page("A"));
    pending.shift()!.fail(new Error("unavailable"));
    await settle();
    assert.deepEqual(said, ["delete:unavailable"]);
    // ...never in the next one's.
    dom.draw(page("A", dom.h(Button, { name: "delete", outlive: true })));
    runs.delete!(1);
    dom.draw(page("B"));
    pending.shift()!.fail(new Error("unavailable"));
    await settle();
    assert.deepEqual(said, ["delete:unavailable"]);

    // An email taken back: its page gone as its list is read again; done in its console, not once another is shown.
    dom.draw(page("B", dom.h(Button, { name: "remove", outlive: true })));
    runs.remove!(1);
    dom.draw(page("B"));
    pending.shift()!.release("ok");
    await settle();
    assert.deepEqual(done, ["remove:ok"]);
    dom.draw(page("B", dom.h(Button, { name: "remove", outlive: true })));
    runs.remove!(1);
    dom.draw(page("A"));
    pending.shift()!.release("ok");
    await settle();
    assert.deepEqual(done, ["remove:ok"]);
  } finally {
    dom.done();
  }
});

test("an item's id is its path's segment decoded once, from the router's location as it is", async () => {
  const { detailId, useDetailId } = await import("../web/src/admin/route.ts");
  assert.equal(detailId("/users/email%3Alin%2B1%40example.test", "/users"), "email:lin+1@example.test", "as the list links it");
  assert.equal(detailId("/users/email:lin+1@example.test", "/users"), "email:lin+1@example.test", "opened as typed");
  assert.equal(detailId("/users/100%2525", "/users"), "100%25", "decoded once, never twice");
  assert.equal(detailId("/users/%E0%A4%A", "/users"), "%E0%A4%A", "malformed: as it is");
  assert.equal(detailId("/users", "/users"), undefined);
  assert.equal(detailId("/users/", "/users"), undefined);
  assert.equal(detailId("/workspaces/w1", "/users"), undefined);

  const { Router } = await import("wouter-preact");
  const { memoryLocation } = await import("wouter-preact/memory-location");
  const dom = await drawing();
  try {
    function Open() {
      return dom.h("p", null, useDetailId("/users") ?? "none");
    }
    for (const [path, id] of [["/users/email%3Alin%2B1%40example.test", "email:lin+1@example.test"], ["/users/email:lin+1@example.test", "email:lin+1@example.test"], ["/users/%E0", "%E0"], ["/users/100%2525", "100%25"]]) {
      const at = memoryLocation({ path: path! });
      dom.draw(dom.h(Router, { hook: at.hook }, dom.h(Open, null)));
      dom.flush();
      assert.equal(dom.text(), id, path);
    }
    // Taken back, its page gone: back to the list only while that email's page is the one open.
    const at = memoryLocation({ path: "/users/email%3Alin%2B1%40example.test", record: true });
    const navigate = at.navigate;
    const back = (id: string) => { if (detailId(at.history.at(-1)!, "/users") === id) navigate("/users"); };
    back("email:lin+1@example.test");
    assert.equal(at.history.at(-1), "/users");
    navigate("/users/u2");
    back("email:lin+1@example.test");
    assert.equal(at.history.at(-1), "/users/u2", "another opened meanwhile: left there");
    dom.draw(null);
  } finally {
    dom.done();
  }
});

test("limited: lists refused one after another while it is waited out ask nothing more; with no Retry-After, the waits grow", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  let retryAfter: string | null = "45";
  const held = holding();
  answer = (c) => {
    if (to("/v1/admin/me")(c)) return json({ error: "not_found" }, 404);
    if (to("/v1/me")(c)) return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: retryAfter === null ? {} : { "retry-after": retryAfter } });
    return held.answer(c);
  };
  const waits: number[] = [];
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void, ms?: number) => { waits.push(ms ?? 0); return timeout(f, ms); }) as typeof setTimeout;
  try {
    const stops = ["users", "workspaces", "invite-codes", "feedback"].map((l) => store.show("op", l));
    // (refused one after another: the first asks, and is limited; the others come while that is waited out)
    const limited = called(to("/v1/me"));
    (await held.take(to("/v1/admin/users")))(json({ error: "not_found" }, 404));
    await limited;
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    for (const list of ["workspaces", "invite-codes", "feedback"]) {
      (await held.take(to(`/v1/admin/${list}`)))(json({ error: "not_found" }, 404));
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    }
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/me")).length, 1);
    assert.equal(calls.filter(to("/v1/me")).length, 1);
    assert.ok(waits.includes(45_000), "waited as the cloud said");
    // With no Retry-After (and a blank one): never 0, a wait that grows.
    for (const header of [null, " "]) {
      retryAfter = header;
      waits.length = 0;
      await store.reprobe("op", true);
      await store.reprobe("op", true);
      const backoff = waits.filter((ms) => ms >= 1000);
      assert.ok(backoff.length >= 2 && backoff[1]! > backoff[0]! && !waits.includes(0), `${JSON.stringify(header)}: ${waits}`);
    }
    for (const stop of stops) stop();
  } finally {
    globalThis.setTimeout = timeout;
    store.resetStoreForTests();
  }
});

test("an invite code's links: each a product's with its URL, the rest left out; one alone is its URL", async () => {
  const { idb } = browser();
  const { api } = await signedIn(idb, [account()]);
  answer = (c) => (c.method === "POST" ? json({ code: "C", links: [{ url: "https://x.test/?invite=C" }, { product: "monoid", url: "https://app.monoid.build/?invite=C" }, null, "x"] }) : json({ codes: [] }));
  const made = await api.admin.createCode("op", "n", 14);
  assert.equal(made.url, "https://app.monoid.build/?invite=C");
  assert.deepEqual(made.links, [{ product: "monoid", url: "https://app.monoid.build/?invite=C" }]);
});

test("a write of a sign-in replaced while its lists are read again answers signed out, never with what it made", async () => {
  const { idb } = browser();
  const { store, api } = await signedIn(idb, [account()]);
  const held = holding();
  answer = (c) => (c.method === "POST" ? json({ id: "w9", joined: [], added: [] }) : held.answer(c));
  const shown = store.show("op", "workspaces");
  (await held.take(to("/v1/admin/workspaces")))(json({ workspaces: [] }));
  await store.settledForTests();
  const made = api.admin.createWorkspace("op", { name: "W", owners: [], members: 5, stations: 3 });
  const again = await held.take(to("/v1/admin/workspaces"));
  await otherTab(idb, [account({ session: "05NEXT" })]);
  again(json({ workspaces: [{ id: "w9" }] }));
  await assert.rejects(made, (e: { code?: string }) => e.code === "signed_out");
  shown();
});

test("handed on what is kept already, nothing is written; this browser's accounts unreadable is not nobody signed in", async () => {
  const auth = await import("../web/src/admin/auth.ts");
  const kept = [account()] as never[];
  assert.equal(auth.merged(kept, [{ sub: "op", email: "op@example.test", name: "Op", picture: "", access: "a1", refresh: "r1", accessExpires: NOW_S() + 3600 }]).changed, false);
  assert.equal(auth.merged(kept, [{ sub: "op", email: "op@example.test", name: "Op", picture: "", access: "a0", refresh: "r0", accessExpires: NOW_S() + 60 }]).changed, false, "an older sign-in");

  const { idb, local } = browser();
  await fresh();
  await auth.loadAccounts();
  auth.resetForTests();
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes({ not: "a list" }));
  local.setItem("stillfail.signedIn", JSON.stringify([{ sub: "n", email: "n@x", name: "", picture: "", access: "a", refresh: "r", accessExpires: NOW_S() + 60 }]));
  await assert.rejects(() => auth.loadAccounts(), (e: Error) => e.name === "StorageError");
  assert.equal(auth.accounts(), undefined, "not none");
  assert.ok(auth.storageFailure());
  assert.notEqual(local.getItem("stillfail.signedIn"), null, "what the sign-in page handed on stays for the next try");
  assert.deepEqual(stored(idb), { not: "a list" }, "never written over");
});

test("a storage the browser refuses at once is asked again next time; a browser without channels reads its accounts all the same", async () => {
  const { idb } = browser();
  const auth = await import("../web/src/admin/auth.ts");
  auth.resetForTests();
  Object.assign(globalThis, { indexedDB: { open() { throw new Error("SecurityError"); } } });
  await assert.rejects(() => auth.loadAccounts(), (e: Error) => e.name === "StorageError");
  Object.assign(globalThis, { indexedDB: idb });
  assert.deepEqual(await auth.retryAccounts(), []);

  auth.resetForTests();
  const Channel = globalThis.BroadcastChannel;
  Object.assign(globalThis, { BroadcastChannel: class { constructor() { throw new Error("no channels"); } } });
  try {
    assert.deepEqual(await auth.loadAccounts(), []);
    assert.equal(auth.storageFailure(), null);
  } finally {
    Object.assign(globalThis, { BroadcastChannel: Channel });
    auth.resetForTests();
  }
});

test("a core worker of a build from before is told once this build is newer; where the origin serves another build (even one this tab told), this tab gives way; not known, nothing is done", async () => {
  const { idb } = browser();
  const heard: unknown[] = [];
  let waiter: (() => void) | null = null;
  const old = new BroadcastChannel("stillfail-core-builds");
  old.onmessage = (e) => { heard.push(e.data); waiter?.(); };
  const heardNext = () => new Promise<void>((r) => { waiter = () => { waiter = null; r(); }; });
  try {
    const auth = await import("../web/src/admin/auth.ts");
    let now: "ours" | "other" | "unknown" = "ours";
    let asked: () => void = () => {};
    const checked = () => new Promise<void>((r) => { asked = r; });
    const install = () => auth.setServedForTests(async () => { const n = now; queueMicrotask(asked); return n; });
    const first = heardNext();
    await signedIn(idb, [account()]);
    install();
    await first;
    assert.ok(typeof (heard[0] as { built?: unknown }).built === "number", "as it starts");
    // Still served: told once (twice speaking, once told: never back and forth).
    heard.length = 0;
    const reply = heardNext();
    old.postMessage({ built: 1 });
    await reply;
    const second = checked();
    old.postMessage({ built: 1 });
    await second;
    await new Promise((r) => setImmediate(r));
    assert.equal(heard.length, 1);
    // Not known (the origin could not be asked): neither told nor given way.
    now = "unknown";
    const unknown = checked();
    old.postMessage({ built: 1 });
    await unknown;
    await new Promise((r) => setImmediate(r));
    assert.equal(heard.length, 1);
    assert.equal(auth.isRetired(), false);
    // Rolled back to that very build (1 -> 1): asked again, it is another's now; this tab gives way.
    now = "other";
    const gaveWay = changedAccounts();
    old.postMessage({ built: 1 });
    await gaveWay;
    assert.equal(auth.isRetired(), true);
    await assert.rejects(auth.accessToken("op"), (e: { code?: string }) => e.code === "retired");
    assert.equal(heard.length, 1);
  } finally {
    old.close();
    (await import("../web/src/admin/auth.ts")).resetForTests();
  }
});

test("limited, /v1/admin/me says 404 and /v1/me says the operator: yes; a list refused meanwhile is read again", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  // (the cloud says 404 on /v1/admin/* to a call it limited: cloud/src/api.ts)
  let limited = true;
  answer = (c) => {
    if (to("/v1/me")(c)) return json({ user: {}, operator: true });
    if (limited) return json({ error: "not_found" }, 404);
    return to("/v1/admin/me")(c) ? json({ email: "op@example.test" }) : json({ users: [{ sub: "u1" }] });
  };
  const stop = store.show("op", "users");
  await store.settledForTests();
  assert.deepEqual(store.viewOf({ topic: "admin", account: "op", list: "users" }), { value: undefined, error: null }, "not said as a failure");
  const yes = store.probe("op");
  await called(to("/v1/me"));
  limited = false;
  assert.equal(await yes, "yes");
  await store.settledForTests();
  assert.deepEqual(store.viewOf({ topic: "admin", account: "op", list: "users" }).value, { users: [{ sub: "u1" }] });
  stop();

  // And /v1/me said 429 itself: what it is, never no.
  const again = await signedIn(idb, [account()]);
  answer = (c) => (to("/v1/me")(c) ? json({ error: "rate_limited" }, 429) : json({ error: "not_found" }, 404));
  const failed = again.store.reprobe("op");
  await failed;
  assert.equal(again.store.operator("op"), undefined);
});

test("a list of any page refused to the operator asks again whose console it is; that ask failing, a refusal while it is waited out asks nothing, the socket opening again asks", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  let keys = 200;
  let me: () => Response = () => json({ error: "unavailable" }, 503);
  answer = (c) => {
    if (to("/v1/admin/keys")(c)) return keys === 200 ? json({ keys: [] }) : json({ error: "not_found" }, keys);
    if (to("/v1/admin/me")(c)) return me();
    return json({ user: {}, operator: false });
  };
  const stop = store.show("op", "keys");
  await store.settledForTests();
  keys = 404;
  calls = [];
  await store.read("op", "keys");
  await store.settledForTests();
  assert.equal(calls.filter(to("/v1/admin/me")).length, 1, "asked once");
  assert.equal(store.operator("op"), "yes", "a failed ask decides nothing");
  // (it failed: waited out, a refusal meanwhile asks nothing; the socket opening again asks now: no longer the operator)
  me = () => json({ error: "not_found" }, 404);
  calls = [];
  await store.read("op", "keys");
  await store.settledForTests();
  assert.equal(calls.filter(to("/v1/admin/me")).length, 0);
  await store.reprobe("op", true);
  assert.equal(calls.filter(to("/v1/admin/me")).length, 1);
  assert.equal(store.operator("op"), "no");
  assert.deepEqual(store.viewOf({ topic: "admin", account: "op", list: "keys" }).value, undefined, "nothing kept shown");
  stop();
});

test("whose console it is is asked once at a time: asked again meanwhile (a socket opened again), what the ask under way answers decides nothing and it asks once more", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  const held = holding();
  answer = held.answer;
  const asked = store.probe("op");
  const first = await held.take(to("/v1/admin/me"));
  void store.reprobe("op", true);
  assert.equal(held.count(to("/v1/admin/me")), 0, "never two at once");
  first(json({ email: "op@example.test" }));
  (await held.take(to("/v1/admin/me")))(json({ error: "not_found" }, 404));
  (await held.take(to("/v1/me")))(json({ user: {}, operator: false }));
  assert.equal(await asked, "no");
  assert.equal(store.operator("op"), "no");
});

test("whose console it is failing as it is first asked is said (never waited on for ever), and asked again as told", async () => {
  const { idb } = browser();
  for (const order of ["probe then reprobe", "reprobe then probe"] as const) {
    const { store } = await signedIn(idb, [account()]);
    store.setAgainForTests([0, 0]);
    answer = () => json({ error: "unavailable" }, 503);
    const asks = order === "probe then reprobe" ? [store.probe("op"), store.reprobe("op")] : [store.reprobe("op"), store.probe("op")];
    const [a, b] = order === "probe then reprobe" ? asks : [asks[1]!, asks[0]!];
    await assert.rejects(a as Promise<unknown>, (e: { status?: number }) => e.status === 503, order);
    await b;
    assert.equal(calls.filter(to("/v1/admin/me")).length >= 1, true);
    answer = (c) => (to("/v1/admin/me")(c) ? json({ email: "op@example.test" }) : json({}));
    assert.equal(await store.probe("op"), "yes", "asked again");
    calls = [];
  }
});

test("four lists refused at once ask once whose console it is; limited, the console asks again as the cloud said and reads its lists again", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  let limited = false;
  let refuse = true;
  answer = (c) => {
    if (to("/v1/admin/me")(c)) return limited ? json({ error: "not_found" }, 404) : json({ email: "op@example.test" });
    if (to("/v1/me")(c)) return limited ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "0" } }) : json({ operator: true });
    return refuse ? json({ error: "not_found" }, 404) : json({ users: [], workspaces: [], codes: [], feedback: [] });
  };
  const stops = ["users", "workspaces", "invite-codes", "feedback"].map((l) => store.show("op", l));
  // (asked as they come back refused, and that ask said limited)
  limited = true;
  await store.settledForTests();
  assert.equal(calls.filter(to("/v1/admin/me")).length, 1, "one ask for all four");
  assert.equal(calls.filter(to("/v1/me")).length, 1);
  assert.equal(store.operator("op"), "yes");
  // The limit over: asked again by itself (Retry-After: 0), and what was refused read again.
  limited = false;
  refuse = false;
  const again = called(to("/v1/admin/me"));
  await again;
  await store.settledForTests();
  assert.deepEqual(store.viewOf({ topic: "admin", account: "op", list: "users" }).value, { users: [], workspaces: [], codes: [], feedback: [] });
  for (const stop of stops) stop();
});

test("the socket begun as the page starts goes wherever no console follows it", async () => {
  const { consoleFollows } = await import("../web/src/admin/early.ts");
  const page = { words: true, retired: false, unreadable: false, account: { sub: "op" } };
  assert.equal(consoleFollows(page), true);
  for (const off of [{ words: false }, { retired: true }, { unreadable: true }, { account: null }, { account: undefined }]) assert.equal(consoleFollows({ ...page, ...off }), false, JSON.stringify(off));
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  void store;
  const closed: number[] = [];
  const made: (() => void)[] = [];
  class FakeSocket {
    readyState = 0; onopen = null; onclose: (() => void) | null = null; onmessage = null; onerror = null;
    constructor() { for (const f of made.splice(0)) f(); }
    send() {}
    close() { closed.push(1); this.readyState = 3; this.onclose?.(); }
    static OPEN = 1;
  }
  const Socket = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: FakeSocket });
  try {
    const { followEarly, letEarlyGo } = await import("../web/src/admin/early.ts");
    const opened = new Promise<void>((r) => made.push(r));
    followEarly("op");
    await opened;
    letEarlyGo();
    assert.equal(closed.length, 1, "closed");
  } finally {
    Object.assign(globalThis, { WebSocket: Socket });
  }
});

test("another search, sort or page of the same lists asks nothing again; a socket open before a list is read reads it once", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  answer = () => json({ keys: [], users: [] });
  const dom = await drawing();
  try {
    function Keys({ query }: { query: string }) {
      const { value } = store.useView<{ total: number }>({ topic: "adminList", account: "op", list: "keys", query });
      return dom.h("p", null, value ? String(value.total) : "…");
    }
    dom.draw(dom.h(Keys, { query: "" }));
    dom.flush();
    await store.settledForTests();
    dom.flush();
    for (const query of ["a", "ab", "ci"]) {
      dom.draw(dom.h(Keys, { query }));
      dom.flush();
    }
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/keys")).length, 1);
    dom.draw(null);
    dom.flush();
  } finally {
    dom.done();
  }

  // The socket: open before the list is read, nothing read twice; open after, what was read before it, read again.
  const sockets: { open(): void }[] = [];
  const made: (() => void)[] = [];
  class FakeSocket {
    readyState = 0;
    onopen: (() => void) | null = null; onclose: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null; onerror: (() => void) | null = null;
    constructor() { sockets.push({ open: () => { this.readyState = 1; this.onopen?.(); } }); for (const f of made.splice(0)) f(); }
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
    static OPEN = 1;
  }
  const Socket = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: FakeSocket });
  try {
    for (const first of ["socket", "list"] as const) {
      const { store: s } = await signedIn(idb, [account()]);
      s.knownOperator("op", "yes");
      calls = [];
      const at = sockets.length;
      const opened = new Promise<void>((r) => made.push(r));
      const unfollow = s.follow("op");
      await opened;
      if (first === "socket") sockets[at]!.open();
      const stop = s.show("op", "users");
      await s.settledForTests();
      if (first === "list") sockets[at]!.open();
      await s.settledForTests();
      assert.equal(calls.filter(to("/v1/admin/users")).length, first === "socket" ? 1 : 2, first);
      stop();
      unfollow();
    }
  } finally {
    Object.assign(globalThis, { WebSocket: Socket });
  }
});

test("whose console it is, answered between a draw and its effects, is drawn (two accounts, two tokens)", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account(), account({ sub: "two", access: "t1", refresh: "rt", session: "02TWO" })]);
  const held = holding();
  answer = held.answer;
  const dom = await drawing();
  try {
    const { useAdminAccount } = await import("../web/src/admin/account.ts");
    // Both asked as show() asks them, before anything is drawn.
    const asked = [store.probe("op"), store.probe("two").catch(() => undefined)];
    function Shown() {
      const { account: a } = useAdminAccount();
      return dom.h("p", null, a === undefined ? "waiting" : a === null ? "none" : a.sub);
    }
    dom.draw(dom.h(Shown, null));
    assert.equal(dom.text(), "waiting");
    // Answered after the draw, before its effects run.
    (await held.take((c) => to("/v1/admin/me")(c) && c.headers.authorization === "Bearer t1"))(json({ error: "not_found" }, 404));
    (await held.take((c) => to("/v1/me")(c)))(json({ user: {}, operator: false }));
    (await held.take((c) => to("/v1/admin/me")(c) && c.headers.authorization === "Bearer a1"))(json({ email: "op@example.test" }));
    await Promise.all(asked);
    dom.flush();
    assert.equal(dom.text(), "op");
  } finally {
    dom.done();
  }
});

test("a page whose file did not come is said only while it is open", async () => {
  const { failedAt } = await import("../web/src/admin/page-failed.ts");
  const failed = { error: new Error("gone"), at: "/relays" };
  assert.equal(failedAt("/relays", failed), null, "kept on its page");
  assert.deepEqual(failedAt("/users", failed), { error: null, at: "/users" }, "another page drawn");
});

test("a limit waited out with nothing shown asks nothing; shown again, a refusal asks once more and what was kept goes", async () => {
  const { idb } = browser();
  const { store } = await signedIn(idb, [account()]);
  store.knownOperator("op", "yes");
  let keys = 200;
  let me: () => Response = () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "45" } });
  answer = (c) => {
    if (to("/v1/admin/keys")(c)) return keys === 200 ? json({ keys: [{ id: "k" }] }) : json({ error: "not_found" }, 404);
    if (to("/v1/admin/me")(c)) return json({ error: "not_found" }, 404);
    return me();
  };
  // (the limit's wait, let go of by the test as it ends)
  const timeout = globalThis.setTimeout;
  let waited: (() => void) | null = null;
  globalThis.setTimeout = ((f: () => void, ms?: number) => (ms === 45_000 ? ((waited = f), timeout(() => {}, 0)) : timeout(f, ms))) as typeof setTimeout;
  try {
    let stop = store.show("op", "keys");
    await store.settledForTests();
    keys = 404;
    await store.read("op", "keys");
    await store.settledForTests();
    assert.ok(waited, "limited: waited out");
    // (refused while it is waited out: nothing asked)
    calls = [];
    await store.read("op", "keys");
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/me")).length, 0);
    stop();
    calls = [];
    (waited as unknown as () => void)();
    await store.settledForTests();
    assert.deepEqual(calls, [], "nothing shown: nothing asked");
    // Shown again: refused, it asks once, and now it is answered no.
    me = () => json({ user: {}, operator: false });
    stop = store.show("op", "keys");
    await store.settledForTests();
    assert.equal(calls.filter(to("/v1/admin/me")).length, 1);
    assert.equal(store.operator("op"), "no");
    assert.equal(store.viewOf({ topic: "admin", account: "op", list: "keys" }).value, undefined, "what was kept gone");
    stop();
  } finally {
    globalThis.setTimeout = timeout;
  }
});

test("an invite code's links not a list are left out, its URL kept", async () => {
  const { idb } = browser();
  const { api } = await signedIn(idb, [account()]);
  answer = (c) => (c.method === "POST" ? json({ code: "C", url: "https://x.test/?invite=C", links: "bad" }) : json({ codes: [] }));
  const made = await api.admin.createCode("op", "n", 14);
  assert.equal(made.url, "https://x.test/?invite=C");
  assert.equal("links" in made, false);
});
