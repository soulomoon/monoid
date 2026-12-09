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
import { type Lang, tr } from "../src/ops/i18n.ts";
import { render, validCode } from "../src/ops/notice-code.ts";
import { Readers } from "../src/read/pool.ts";
import { type Profile, hubConfig, noProfileHere, noProfileHereCode } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

type Scenario = { name: string; status: number; body: string };
const { scenarios } = JSON.parse(readFileSync(new URL("./fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: Scenario[] };
const scenario = (name: string): Scenario => scenarios.find((s) => s.name === name) ?? assert.fail(`no scenario ${name}`);

const member = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];

function rig(raw: Record<string, unknown>) {
  const data = mkdtempSync(join(tmpdir(), "rc-"));
  const config = hubConfig(raw, data);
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
  return { hub, ask, close };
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

test("noProfileHere is the rendered noProfileHereCode, lent or not, in every language", () => {
  const own = { id: "a", name: "own", runtime: "claude", runtimes: ["claude"], enabled: true } as unknown as Profile;
  const lent = { id: "b", name: "lent@x", runtime: "claude", runtimes: ["claude"], enabled: true, share: { borrowed: true } } as unknown as Profile;
  const off = { ...own, id: "c", name: "off", enabled: false } as unknown as Profile;
  for (const all of [[own], [lent], [lent, off], [own, lent], [off], []]) {
    const wantLent = all.some((p) => p.enabled !== false) && all.filter((p) => p.enabled !== false).every((p) => (p.share as { borrowed?: unknown } | undefined)?.borrowed === true);
    const c = noProfileHereCode("claude", all);
    assert.equal(c.key, wantLent ? "station.session.noProfileLent" : "station.session.noProfileHere");
    assert.ok(validCode(c), JSON.stringify(c));
    for (const lang of LANGS) assert.equal(render(c, lang), noProfileHere(lang, "claude", all), `${lang} ${JSON.stringify(all.map((p) => p.id))}`);
  }
  assert.equal(render(noProfileHereCode("claude", [lent]), "en"), tr("en", "station.session.noProfileLent", { runtime: "Claude Code", profiles: "lent@x" }));
  assert.equal(render(noProfileHereCode("claude", [own]), "ja"), tr("ja", "station.session.noProfileHere", { runtime: "Claude Code" }));
});
