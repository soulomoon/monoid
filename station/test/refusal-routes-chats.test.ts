// What the chat routes (routes/hub.ts, routes/marks.ts, routes/chats.ts, routes/search.ts, sessions/lifecycle.ts)
// refuse a person with: `error` byte for byte as before codes (or the requester's words where the site worded it with
// `tr`) and `errorCode` beside it. The bodies are those of the shared fixture (test/fixtures/refusal-routes.json): a
// station that answers a scenario otherwise is a test failing here and, for the Pion station, in
// pion/station-host/tests/e2e/blackbox-http-refusals.test.ts. The routes are the real ones over a real store and hub.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { routes as searchRoutes } from "../src/api/routes/search.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { type Lang, setStationLang, stationLang, tr } from "../src/ops/i18n.ts";
import { render, validCode } from "../src/ops/notice-code.ts";
import { Readers } from "../src/read/pool.ts";
import { type Profile, hubConfig, noProfileHere, noProfileHereCode } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

type Scenario = { name: string; status: number; body: string };
const { scenarios } = JSON.parse(readFileSync(new URL("./fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: Scenario[] };
const scenario = (name: string): Scenario => scenarios.find((s) => s.name === name) ?? assert.fail(`no scenario ${name}`);

const member = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];

function rig(raw: Record<string, unknown>, catalog?: (id: string) => readonly string[] | null) {
  const data = mkdtempSync(join(tmpdir(), "rc-"));
  const config = hubConfig(raw, data, catalog);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude"), new FakeDriver("codex")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const readers = new Readers(data, 1);
  readers.processes = () => hub.readProcesses();
  const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
  /// The answer as it is: its status and its body's bytes.
  const ask = async (method: string, path: string, body: unknown = undefined, lang: Lang = "en", query: [string, string][] = []) => {
    const r: Request = { method, path, query, headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer: member, lang };
    const a = await admin.handle(r);
    return { status: a.status, body: String(a.body) };
  };
  const close = async () => {
    await hub.shutdown();
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  };
  return { hub, store, ask, close };
}

const cc = { id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] };

test("S13: a chat on a runtime no profile runs keeps its text and status and says what to do (noneForRuntime)", async () => {
  const r = rig({ profiles: [{ id: "cx", runtime: "codex", home: "homes/cx" }] });
  try {
    const a = await r.ask("POST", "/sessions", { runtime: "claude" });
    const fixed = scenario("noProfile");
    assert.deepEqual([a.status, a.body], [fixed.status, fixed.body]);
    assert.deepEqual(JSON.parse(a.body), { error: "no claude profile configured", errorCode: { key: "station.refused.profile.noneForRuntime", args: { runtime: "Claude Code" } } });
    assert.ok(validCode(JSON.parse(a.body).errorCode));
  } finally { await r.close(); }
});

test("S14: a disabled profile is said in the requester's language beside its code (tier A)", async () => {
  const r = rig({ profiles: [{ ...cc, name: "Spare", enabled: false }] });
  try {
    for (const lang of ["en", "ja"] as const) {
      const a = await r.ask("POST", "/sessions", { runtime: "claude", profile: "cc" }, lang);
      assert.equal(a.status, 400);
      assert.deepEqual(JSON.parse(a.body), { error: tr(lang, "station.profile.disabled", { profile: "Spare" }), errorCode: { key: "station.profile.disabled", args: { profile: "Spare" } } });
      if (lang === "ja") assert.equal(a.body, scenario("profileDisabled").body);
    }
  } finally { await r.close(); }
});

test("new chats name disabled accounts or workspace scope as the reason no account is available", async () => {
  const args = { runtime: "Claude Code" };
  for (const [profile, key] of [
    [{ ...cc, name: "Spare", enabled: false, withheld: ["w"] }, "station.session.allProfilesDisabled"],
    [{ ...cc, name: "Spare", withheld: ["w"] }, "station.session.noProfileHere"],
  ] as const) {
    const r = rig({ profiles: [profile] });
    try {
      for (const lang of LANGS) {
        const a = await r.ask("POST", "/sessions", { runtime: "claude", model: "opus" }, lang);
        assert.equal(a.status, 400);
        assert.deepEqual(JSON.parse(a.body), { error: tr(lang, key, args), errorCode: { key, args } });
      }
    } finally { await r.close(); }
  }
});

test("a new chat can use an enabled account when another account is disabled", async () => {
  const r = rig({ profiles: [{ ...cc, id: "off", enabled: false }, cc] });
  try {
    const a = await r.ask("POST", "/sessions", { runtime: "claude", model: "opus" });
    assert.equal(a.status, 200);
    assert.equal(r.hub.store.getSession(JSON.parse(a.body).key)?.profile, "cc");
  } finally { await r.close(); }
});

test("S15: a plain error thrown behind a hub route is answered as text alone: no code of any kind", async () => {
  const r = rig({ profiles: [cc] });
  try {
    r.hub.config = () => { throw new Error("boom"); };
    const a = await r.ask("POST", "/sessions", { runtime: "claude" });
    const fixed = scenario("thrownPlain");
    assert.deepEqual([a.status, a.body], [fixed.status, fixed.body]);
    assert.equal(a.body, '{"error":"boom"}');
  } finally { await r.close(); }
});

test("S16: a `Said` thrown behind a hub route keeps its code and its words", async () => {
  const r = rig({ profiles: [cc], disabledRuntimes: ["claude"] });
  try {
    const a = await r.ask("POST", "/sessions", { runtime: "claude" });
    const fixed = scenario("saidPassthrough");
    assert.deepEqual([a.status, a.body], [fixed.status, fixed.body]);
  } finally { await r.close(); }
});

test("a chat that is gone, on each route that says so: main's text, the chat-gone code beside it", async () => {
  const r = rig({ profiles: [cc] });
  try {
    const gone = { key: "station.refused.chat.gone" };
    for (const [method, path, text, status] of [
      ["POST", "/sessions/nope/archive", "unknown session nope", 404],
      ["POST", "/threads/999/messages", "unknown thread 999", 404],
      ["POST", "/threads/x/messages", "unknown thread x", 404],
      ["PUT", "/threads/999/read", "unknown thread 999", 404],
      ["POST", "/sessions/nope/title", "unknown session nope", 404],
    ] as const) {
      const a = await r.ask(method, path, method === "PUT" ? { n: 1 } : {});
      assert.deepEqual([a.status, JSON.parse(a.body)], [status, { error: text, errorCode: gone }], `${method} ${path}`);
    }
    const x = await r.ask("GET", "/threads/x/entries");
    assert.deepEqual([x.status, JSON.parse(x.body)], [404, { error: "unknown thread x", errorCode: gone }]);
  } finally { await r.close(); }
});

test("a search too long, and search settings for a member: main's text, the key beside it", async () => {
  // (the search part's routes, as routes/search.ts makes them: it has no admin of its own in this rig)
  const found = searchRoutes({ search: {} as never, config: {} as never });
  const handle = (method: string, path: string, query: [string, string][] = [], body = "") => {
    const route = found.find((x) => x.method === method && x.pattern.test(path)) ?? assert.fail(`no route ${method} ${path}`);
    return (route.handle as (r: Request) => unknown)({ method, path, query, headers: {}, body: Buffer.from(body), viewer: member, lang: "en" }) as Promise<{ status: number; body: Buffer }>;
  };
  const long = await handle("GET", "/search", [["q", "x".repeat(201)]]);
  assert.deepEqual([long.status, JSON.parse(String(long.body))], [400, { error: "a search is at most 200 characters", errorCode: { key: "station.refused.search.tooLong", args: { limit: 200 } } }]);
  const set = await handle("PUT", "/search/settings", [], "{}");
  assert.deepEqual([set.status, JSON.parse(String(set.body))], [403, { error: "only the workspace's owners and admins set what the station's search finds", errorCode: { key: "station.refused.search.managersOnly" } }]);
});

test("noProfileHere renders the same availability reason in every language", () => {
  const own = { id: "a", name: "own", runtime: "claude", runtimes: ["claude"], enabled: true } as unknown as Profile;
  const lent = { id: "b", name: "lent@x", runtime: "claude", runtimes: ["claude"], enabled: true, share: { borrowed: true } } as unknown as Profile;
  const off = { ...own, id: "c", name: "off", enabled: false } as unknown as Profile;
  for (const [all, key] of [
    [[own], "station.session.noProfileHere"],
    [[lent], "station.session.noProfileLent"],
    [[lent, off], "station.session.noProfileLent"],
    [[own, lent], "station.session.noProfileHere"],
    [[off], "station.session.allProfilesDisabled"],
    [[], "station.session.noProfileHere"],
  ] as const) {
    const c = noProfileHereCode("claude", [...all]);
    assert.equal(c.key, key);
    assert.ok(validCode(c), JSON.stringify(c));
    for (const lang of LANGS) assert.equal(render(c, lang), noProfileHere(lang, "claude", [...all]), `${lang} ${JSON.stringify(all.map((p) => p.id))}`);
  }
  assert.equal(render(noProfileHereCode("claude", [lent]), "en"), tr("en", "station.session.noProfileLent", { runtime: "Claude Code", profiles: "lent@x" }));
  assert.equal(render(noProfileHereCode("claude", [own]), "ja"), tr("ja", "station.session.noProfileHere", { runtime: "Claude Code" }));
});

test("a chat started where every model of every profile is off says it by the code of noModelEnabled, its words as they were", async () => {
  const r = rig({ profiles: [{ id: "off", runtime: "claude", home: "homes/off", access: { kind: "subscription" }, disabledModels: ["claude-opus-5-5"] }] }, () => ["claude-opus-5-5"]);
  try {
    const a = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.equal(a.status, 400);
    assert.equal(a.body, '{"error":"no profile has any model enabled; enable a model on a profile first","errorCode":{"key":"station.refused.profile.noModelEnabled","args":{"runtime":"Claude Code"}}}');
  } finally { await r.close(); }
});

test("S55 to S60: a message with nothing in it, an attachment not in uploads, a chat archived by hand, a bad read mark and a card closed badly say their codes (tier A)", async () => {
  const r = rig({ profiles: [cc] });
  try {
    const made = JSON.parse((await r.ask("POST", "/sessions", { runtime: "claude" })).body);
    const thread = made.thread.id;
    const same = (a: { status: number; body: string }, name: string, status?: number) => {
      const fixed = scenario(name);
      assert.deepEqual([a.status, a.body], [status ?? fixed.status, fixed.body], name);
      assert.ok(validCode(JSON.parse(a.body).errorCode), name);
    };
    same(await r.ask("POST", `/threads/${thread}/messages`, { text: "" }), "message.empty");
    same(await r.ask("POST", `/threads/${thread}/messages`, { text: " ", attachments: [] }), "message.empty");
    same(await r.ask("POST", `/threads/${thread}/messages`, { text: "x", attachments: [{ path: "/nowhere/ghost.txt" }] }), "message.notUploaded");
    same(await r.ask("PUT", `/threads/${thread}/read`, { n: "x" }), "read.badN");
    same(await r.ask("PUT", `/threads/${thread}/closed-card`, { n: 0, option: "x" }), "card.badN");
    same(await r.ask("PUT", `/threads/${thread}/closed-card`, { n: 1 }), "card.badOption");
    // (a chat archived by hand: Node answers 500 for a `Said` thrown behind a hub route, Pion 409, one body)
    assert.equal((await r.ask("POST", `/sessions/${encodeURIComponent(made.key)}/archive`)).status, 200);
    // (in the station's own words, not the asker's: the fixture's are English, as its config.json says)
    const was = stationLang();
    setStationLang("en");
    try { same(await r.ask("POST", `/threads/${thread}/messages`, { text: "hello" }, "zh"), "message.archived"); } finally { setStationLang(was); }
  } finally { await r.close(); }
});

test("S17, S21: a retry with messages to deliver, or with no failed turn to retry, is 200 on Node (Pion says 409 and a code): Node's actual answers", async () => {
  const r = rig({ profiles: [cc] });
  try {
    const made = JSON.parse((await r.ask("POST", "/sessions", { runtime: "claude" })).body);
    const key = encodeURIComponent(made.key);
    const thread = made.thread.id;
    // (no failed turn at all)
    assert.deepEqual(await r.ask("POST", `/sessions/${key}/retry`, { thread, seq: 1 }), { status: 200, body: '{"ok":true}' });
    // (a failed turn and a message of the chat still to be delivered)
    const [seq] = r.store.insertMessage(newMessage(thread, "2.0", "station", "station", "oops"));
    r.store.startTurn("lost", made.key, "input");
    r.store.setAbout("lost", [thread, seq, "2.0"]);
    r.store.endTurn("lost", "failed", "network: fetch failed", null, null);
    const [pn] = r.store.insertMessage(newMessage(thread, "3.0", "person", "a@x", "again"));
    r.store.db.prepare("INSERT OR IGNORE INTO deliveries (thread, n, session) VALUES (?, ?, ?)").run(thread, pn, made.key);
    assert.equal(r.store.hasPending(made.key), true);
    assert.deepEqual(await r.ask("POST", `/sessions/${key}/retry`, { thread, seq }), { status: 200, body: '{"ok":true}' });
  } finally { await r.close(); }
});
