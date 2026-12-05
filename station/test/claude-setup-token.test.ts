// A Claude subscription signed in by a token `claude setup-token` made (accounts/claude-token.ts): taken only once
// Anthropic lists models for it, kept as its login in Claude Code's own form with no refresh token and a year's end, the
// login before (its sign-in under way, its account, its being found over) gone with it; its allowance, which it may not
// read, said not told rather than refused, here and on a station borrowing it; handed out and lent as any login, its
// refusal at the end the refusal of a login with nothing to renew it with. Its allowance is what Claude Code tells
// (`claude -p`'s `rate_limit_event`): as its turns run, or as a probe of a turn of its own does where it is due
// (accounts/claude-probe.ts), until it is signed in anew.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "effect";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { type ClaudeProbe, claudeProbe, PROBE_ARGS, PROBE_MODEL, probeTold } from "../src/accounts/claude-probe.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { checkedClaudeToken, claudeTokenOf, ClaudeTokenRefused } from "../src/accounts/claude-token.ts";
import { CLAUDE_TOKEN_LIFE_MS, claudeOAuthToken, claudeTokenLogin, saveClaudeToken } from "../src/accounts/oauth.ts";
import { RenewRefused } from "../src/accounts/console.ts";
import { URLS, type ProfileQuota, type QuotaWindow } from "../src/accounts/profiles.ts";
import { claudeRateLimitQuota, claudeUsage, claudeWithRefresh } from "../src/accounts/quota.ts";
import { routes } from "../src/api/routes/accounts.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { exe, fakeLogin, provider, script, temp, upon } from "./accounts-fakes.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

const TOKEN = "sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_bbbb-cccc";
const OTHER = "sk-ant-oat01-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ_yyyy-xxxx";
const owner = { sub: "sub-owner", email: "owner@example.com", name: "", role: "owner", workspace: "ws", device: "d" };

/// What Claude Code 2.1.332 told of the account's allowance as a turn ran, as it wrote it (its `rate_limit_event`).
const RATE_LIMIT = {
  status: "allowed",
  resetsAt: 1795960200,
  rateLimitType: "five_hour",
  overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled",
  isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.08, resetsAt: 1795960200, status: "allowed" },
    seven_day: { utilization: 0.17, resetsAt: 1796313600, status: "allowed" },
  },
};

/// What Claude Code tells of a five-hour window `used` (a fraction) and the week as before.
const five = (used: number) => ({ status: "allowed", unifiedWindows: { five_hour: { utilization: used, resetsAt: 1795960200, status: "allowed" }, seven_day: { utilization: 0.17, resetsAt: 1796313600, status: "allowed" } } });

/// A Claude subscription's allowance asked as a station asks it (claudeWithRefresh), of the provider at `base`: a token
/// login's is not asked of it (`unsupported`), and the station has Claude Code tell it.
const asEver = (base: string): AccountsDeps["quota"] => (profile) => claudeWithRefresh({}, profile.home, { ...URLS, anthropic: base, claudeToken: base }, "zh");

/// Claude Code's probe standing in: each one tells what is next said (`tell`), else nothing; `hold` keeps the next on
/// its way until let go with what it tells.
function prober(...first: ClaudeProbe[]) {
  const said = [...first];
  let asked = 0;
  let held: ((let_go: (p: ClaudeProbe) => void) => void) | null = null;
  return {
    probe: async (): Promise<ClaudeProbe> => {
      asked++;
      if (held !== null) {
        const reached = held;
        held = null;
        return new Promise((resolve) => reached(resolve));
      }
      return said.shift() ?? { silent: true };
    },
    asked: () => asked,
    tell: (...more: ClaudeProbe[]) => void said.push(...more),
    hold: () => new Promise<(p: ClaudeProbe) => void>((reached) => { held = reached; }),
  };
}

const creds = (home: string) => JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"));

/// Anthropic standing in: the model list answered `models` (its status), the allowance 403 for want of `user:profile`.
async function anthropic(models: () => number) {
  return provider((asked) => {
    if (asked.url.startsWith("/v1/models")) return models() === 200 ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: models(), body: { error: { message: "no" } } };
    if (asked.url.startsWith("/api/oauth/usage")) return { status: 403, body: { error: { type: "permission_error", error_code: "oauth_scope_insufficient", required_scopes: ["user:profile"] } } };
    return { status: 404, body: {} };
  });
}

function rig(o: {
  profiles?: unknown[];
  anthropic: string;
  quota?: AccountsDeps["quota"];
  shared?: AccountsDeps["shared"];
  resetQuota?: AccountsDeps["resetQuota"];
  store?: Store;
  probe?: AccountsDeps["claudeProbe"];
  clock?: Clock.Clock;
  check?: AccountsDeps["check"];
  active?: (id: string) => boolean;
}) {
  const data = temp("setup-token");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: o.profiles ?? [], connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const fake = join(data, "fake-login");
  script(fake, fakeLogin());
  let recheck: ((id: string, force?: boolean) => Promise<unknown>) | undefined;
  const accounts = new Accounts({
    data,
    store: o.store ?? Store.open(":memory:", null),
    config,
    loginCommands: { claude: exe(fake), codex: exe(fake) },
    machine: null,
    checkOnStart: false,
    check: o.check ?? (async () => ({ state: "ok", detail: "fake", models: ["claude-opus-5-5"], checkedAt: 0 })),
    quota: o.quota ?? null,
    // (no Claude Code runs here: a probe tells nothing unless the test's does)
    claudeProbe: o.probe ?? (async () => ({ silent: true })),
    clock: o.clock,
    resetQuota: o.resetQuota ?? null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    hub: { accounts: { setHealth: () => {}, healthOf: () => ({}), setRecheck: (f) => { recheck = f; }, profileActive: o.active } },
    shared: o.shared,
    urls: { ...URLS, anthropic: o.anthropic, claudeToken: o.anthropic },
  });
  accounts.start();
  const table = routes({ accounts, overview: () => ({ profiles: accounts.profilesView() }) });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, any]> => {
    const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer: owner, lang: "zh" };
    for (const route of table) {
      const found = route.method === method ? route.pattern.exec(path) : null;
      if (found) {
        const a = await route.handle(r, found.slice(1));
        return [a.status, JSON.parse(String(a.body))];
      }
    }
    return [404, { error: `no route ${method} ${path}` }];
  };
  const saved = () => JSON.parse(readFileSync(join(data, "config.json"), "utf8")).profiles as any[];
  return { data, accounts, call, saved, recheck: (id: string, force = false) => recheck!(id, force), close: () => accounts.close() };
}

describe("a Claude subscription on a setup token", { concurrency: true }, () => {
  test("what is pasted is a token once a terminal's wrapping is taken out; a sign-in's code or an API key is not", () => {
    assert.equal(claudeTokenOf(`  ${TOKEN.slice(0, 20)}\n  ${TOKEN.slice(20)}\n`), TOKEN);
    assert.equal(claudeTokenOf("abcd#efgh"), null);
    assert.equal(claudeTokenOf("sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA"), null);
    assert.equal(claudeTokenOf("sk-ant-oat01-short"), null);
  });

  test("a token is taken once Anthropic lists models for it: refused is a 400, not reached a 502", async () => {
    let status = 200;
    const p = await anthropic(() => status);
    const urls = { ...URLS, anthropic: p.base };
    try {
      assert.equal(await checkedClaudeToken(TOKEN, urls, null, "zh"), TOKEN);
      const asked = p.asked.at(-1)!;
      assert.equal(asked.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(asked.headers["anthropic-beta"], "oauth-2025-04-20");
      for (const [s, expected] of [[401, 400], [403, 400], [503, 502]] as const) {
        status = s;
        await assert.rejects(checkedClaudeToken(TOKEN, urls, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === expected);
      }
      await assert.rejects(checkedClaudeToken("not a token", urls, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === 400);
      // Nothing listening: not reached.
      await assert.rejects(checkedClaudeToken(TOKEN, { ...URLS, anthropic: "http://127.0.0.1:1" }, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === 502);
    } finally {
      await p.close();
    }
  });

  test("a new profile is made of a token Anthropic takes, its login in Claude Code's form; one refused makes nothing", async () => {
    let status = 401;
    const p = await anthropic(() => status);
    const r = rig({ anthropic: p.base });
    try {
      const before = Date.now();
      const [refused, said] = await r.call("POST", "/profiles/claude-token", { token: TOKEN });
      assert.equal(refused, 400);
      assert.match(said.error, /401/);
      assert.deepEqual(r.saved(), [], "no profile");
      assert.deepEqual(existsSync(join(r.data, "homes")) ? readdirSync(join(r.data, "homes")) : [], [], "no home left");

      status = 200;
      const [made, body] = await r.call("POST", "/profiles/claude-token", { token: TOKEN });
      assert.equal(made, 200);
      assert.equal(body.id, "claude-subscription");
      const profile = r.saved().find((x) => x.id === body.id);
      assert.deepEqual([profile.runtime, profile.access, profile.home, profile.newAccountProtection], ["claude", { kind: "subscription" }, "homes/claude-subscription", true]);
      const home = join(r.data, "homes", body.id);
      const oauth = creds(home).claudeAiOauth;
      assert.equal(oauth.accessToken, TOKEN);
      assert.equal(oauth.refreshToken, undefined);
      assert.deepEqual(oauth.scopes, ["user:inference"]);
      assert.ok(oauth.expiresAt >= before + CLAUDE_TOKEN_LIFE_MS && oauth.expiresAt <= Date.now() + CLAUDE_TOKEN_LIFE_MS, "a year from now");
      assert.ok(claudeTokenLogin(oauth));
      if (process.platform !== "win32") assert.equal(statSync(join(home, ".credentials.json")).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(join(r.data, "homes")), [body.id], "its trial home renamed, none other left");
      assert.ok(body.overview.profiles.some((x: any) => x.id === body.id));
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("made in place of a sign-in under way, that sign-in is dropped", async () => {
    const p = await anthropic(() => 200);
    const r = rig({ anthropic: p.base });
    try {
      const [, started] = await r.call("POST", "/logins", { runtime: "claude" });
      await upon((wake) => r.accounts.onChange(wake), () => r.accounts.logins.get(started.id)?.state === "needs_code", "sign-in under way");
      const [status] = await r.call("POST", "/profiles/claude-token", { token: TOKEN, login: started.id });
      assert.equal(status, 200);
      assert.equal(r.accounts.hasPending(started.id), false);
      assert.equal(existsSync(join(r.data, "homes", started.id)), false, "its home taken away");
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("a subscription signed in anew by a token: the login before and whose it was are gone, found over no more", async () => {
    const p = await anthropic(() => 200);
    const sub = { id: "cc", name: "a@x.com", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } };
    const r = rig({ anthropic: p.base, profiles: [sub, { ...sub, id: "m", home: "homes/m", machine: true }, { ...sub, id: "cx", runtime: "codex", home: "homes/cx" }, { ...sub, id: "lent", home: "homes/lent", share: { borrowed: true, host: "h", id: "s" } }] });
    const home = join(r.data, "homes", "cc");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", refreshToken: "r1", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference", "user:profile"] } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "a@x.com" }, numStartups: 3 }));
    try {
      // Found over: a runtime refused on it, and its recheck said so.
      await r.recheck("cc", true);
      assert.equal(r.accounts.health("cc").check?.state, "login");

      const [status, body] = await r.call("POST", "/profiles/cc/login-token", { token: ` ${TOKEN}\n` });
      assert.equal(status, 200);
      assert.equal(body.id, "cc");
      assert.deepEqual(creds(home).claudeAiOauth.accessToken, TOKEN);
      assert.equal(creds(home).claudeAiOauth.refreshToken, undefined);
      assert.deepEqual(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")), { numStartups: 3 }, "the account signed in before no longer named");
      await upon((wake) => r.accounts.onChange(wake), () => r.accounts.health("cc").check?.state === "ok", "checked again, good");

      assert.equal((await r.call("POST", "/profiles/m/login-token", { token: TOKEN }))[0], 400, "the machine's login is the machine's");
      assert.equal((await r.call("POST", "/profiles/cx/login-token", { token: TOKEN }))[0], 400, "Claude's alone");
      assert.equal((await r.call("POST", "/profiles/lent/login-token", { token: TOKEN }))[0], 409, "another station's");
      assert.equal((await r.call("POST", "/profiles/none/login-token", { token: TOKEN }))[0], 404);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("its allowance, which it may not read, is not told rather than refused; one asked anyway and refused for want of leave is too", async () => {
    const p = await anthropic(() => 200);
    try {
      const home = temp("token-quota");
      await saveClaudeToken(home, TOKEN, Date.now(), "zh");
      const q = await claudeWithRefresh({}, home, { ...URLS, anthropic: p.base, claudeToken: p.base }, "zh");
      assert.deepEqual([q.state, q.detail, q.signedOut], ["unsupported", "还没读到这个账号的额度，对话后会显示。要看完整额度，在右上角 ⋯ 里点「重新登录」，改用浏览器登录", undefined]);
      assert.equal(p.asked.length, 0, "not asked");
      const asked = await claudeUsage(p.base, TOKEN, "zh");
      assert.deepEqual([asked.state, asked.signedOut], ["unsupported", undefined]);
    } finally {
      await p.close();
    }
  });

  test("rechecked after a refusal, an allowance not told is as good as one told: here and on a station borrowing it", async () => {
    const p = await anthropic(() => 200);
    const unsupported = (at: number): ProfileQuota => ({ state: "unsupported", windows: [], detail: "x", checkedAt: at });
    let hostRead = 1000;
    const r = rig({
      anthropic: p.base,
      profiles: [
        { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
        { id: "lent", name: "lent", runtime: "claude", home: "homes/lent", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a", id: "share-lent" } },
      ],
      quota: async () => unsupported(Date.now()),
      shared: { status: async (_p, recheck) => ({ check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: unsupported(recheck ? ++hostRead : hostRead) }) as any, view: () => null, hostName: () => "Host A" },
    });
    try {
      await r.accounts.check("cc");
      await r.recheck("cc");
      assert.equal(r.accounts.health("cc").check?.state, "ok");
      await r.accounts.check("lent");
      assert.equal(r.accounts.health("lent").check?.state, "ok");
      await r.recheck("lent");
      assert.equal(r.accounts.health("lent").check?.state, "ok", "its host read it anew: not taken for over");
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("its limits are not reset: it may not read them", async () => {
    const p = await anthropic(() => 200);
    const r = rig({ anthropic: p.base, profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }], resetQuota: async () => ({ outcome: "reset" }) });
    try {
      await saveClaudeToken(join(r.data, "homes", "cc"), TOKEN, Date.now(), "zh");
      const [status, body] = await r.call("POST", "/profiles/cc/reset-quota", {}, { "idempotency-key": "k1" });
      assert.deepEqual([status, body.error], [409, "用 claude setup-token 登录的账号无法重置额度"]);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("what a turn tells of the allowance is read as /usage reads it: fractions as percents, seconds as ms, a refused window used up, extra usage only where it says", () => {
    const told = claudeRateLimitQuota(RATE_LIMIT, null)!;
    assert.deepEqual(told, {
      state: "ok",
      windows: [
        { label: "5 小时", kind: "rolling", usedPercent: 8, resetsAt: 1795960200_000, minutes: 300 },
        { label: "每周", kind: "weekly", usedPercent: 17, resetsAt: 1796313600_000, minutes: 10080 },
      ],
      detail: null,
      checkedAt: 0,
      extraUsage: false,
    });
    // One window told: the other as told before; out of range, clamped; with extra usage in use.
    const five = { status: "allowed", rateLimitType: "five_hour", isUsingOverage: true, unifiedWindows: { five_hour: { utilization: 1.3, resetsAt: 1795970000, status: "allowed" } } };
    const one = claudeRateLimitQuota(five, { ...told, seenAt: 1 })!;
    assert.deepEqual(one.windows.map((w: QuotaWindow) => [w.label, w.usedPercent, w.resetsAt]), [["5 小时", 100, 1795970000_000], ["每周", 17, 1796313600_000]]);
    assert.equal(one.extraUsage, true);
    assert.equal(claudeRateLimitQuota({ status: "allowed", rateLimitType: "five_hour", utilization: 0.2 }, { ...told, seenAt: 1 })!.extraUsage, false, "nothing said of extra usage: as told before");
    // What was told before is what it tells over (a login's that reads /api/oauth/usage is never given it: Accounts
    // `#reading`), never taken to be seen in a chat or read of a model's own week.
    const before: ProfileQuota = { ...told, windows: [...told.windows, { label: "每周 · Opus", usedPercent: 40, resetsAt: null, minutes: 10080 }], scoped: [{ label: "每周 · Fable", usedPercent: 5, resetsAt: null, scope: "Fable" }], extraUsage: true, seenAt: 1 };
    const over = claudeRateLimitQuota({ status: "allowed", rateLimitType: "five_hour", utilization: 0.2 }, before)!;
    assert.deepEqual([over.windows.map((w) => [w.label, w.usedPercent]), over.scoped, over.extraUsage, over.seenAt], [[["5 小时", 20], ["每周", 17], ["每周 · Opus", 40]], undefined, true, undefined]);
    // A Claude Code from before `unifiedWindows`: the window it names, as it says it.
    const old = claudeRateLimitQuota({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.915, resetsAt: 1796313600 }, null)!;
    assert.deepEqual(old.windows, [{ label: "每周", kind: "weekly", usedPercent: 92, resetsAt: 1796313600_000, minutes: 10080 }]);
    assert.equal("extraUsage" in old, false, "nothing said of extra usage: none made up");
    // Refused: the window it names used up, though its fraction said less; one with no fraction refused is used up too.
    assert.deepEqual(claudeRateLimitQuota({ ...RATE_LIMIT, status: "rejected" }, null)!.windows.map((w: QuotaWindow) => w.usedPercent), [100, 17]);
    assert.deepEqual(claudeRateLimitQuota({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1795960200 }, null)!.windows, [{ label: "5 小时", kind: "rolling", usedPercent: 100, resetsAt: 1795960200_000, minutes: 300 }]);
    // Opus's and Sonnet's weeks: the account's, of a group, with no scope.
    assert.deepEqual(claudeRateLimitQuota({ unifiedWindows: { seven_day_sonnet: { utilization: 0.3 }, seven_day_opus: { utilization: 0.1 } } }, null)!.windows, [
      { label: "每周 · Opus", kind: "weekly", group: "Opus", usedPercent: 10, resetsAt: null, minutes: 10080 },
      { label: "每周 · Sonnet", kind: "weekly", group: "Sonnet", usedPercent: 30, resetsAt: null, minutes: 10080 },
    ]);
    // Nothing it can be read for: no allowance made of it.
    for (const info of [null, "x", [], {}, { status: "allowed" }, { unifiedWindows: { five_hour: { resetsAt: 1 } } }, { unifiedWindows: { constructor: { utilization: 0.5 }, toString: { utilization: 0.5 } } }, { rateLimitType: "overage", utilization: 0.5 }]) {
      assert.equal(claudeRateLimitQuota(info, told), null, JSON.stringify(info));
    }
  });

  test("a probe is one turn of Haiku with no tools, settings, MCP servers or session kept; what it tells is its first rate_limit_event", () => {
    assert.deepEqual(PROBE_ARGS.slice(0, 4), ["-p", "ok", "--model", PROBE_MODEL]);
    for (const [flag, value] of [["--tools", ""], ["--setting-sources", ""], ["--mcp-config", '{"mcpServers":{}}'], ["--max-turns", "1"], ["--output-format", "stream-json"], ["--effort", "low"]]) {
      assert.equal(PROBE_ARGS[PROBE_ARGS.indexOf(flag!) + 1], value, flag);
    }
    for (const flag of ["--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands", "--no-chrome", "--verbose"]) assert.ok(PROBE_ARGS.includes(flag), flag);
    const lines = [JSON.stringify({ type: "system", subtype: "init" }), '{"type":"rate_limit_event"', JSON.stringify({ type: "rate_limit_event", rate_limit_info: RATE_LIMIT }), JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } })];
    assert.deepEqual(probeTold(lines.join("\n")), RATE_LIMIT);
    assert.equal(probeTold(`${lines[0]}\n{"type":"result"}\n`), null);
  });

  test("a probe runs Claude Code in an empty directory of its own, the token in its environment alone and nothing that would sign it in otherwise; one that fails or says nothing says so", { skip: process.platform === "win32" ? "a fake claude on PATH is a POSIX script here" : false }, async () => {
    const bin = temp("probe-bin");
    const said = (body: string) => script(join(bin, "claude"), `#!/usr/bin/env node\n${body}\n`);
    said(`const fs = require("fs");
console.log(JSON.stringify({ type: "system", subtype: "init" }));
console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { token: process.env.CLAUDE_CODE_OAUTH_TOKEN, home: process.env.CLAUDE_CONFIG_DIR, key: process.env.ANTHROPIC_API_KEY ?? null, base: process.env.ANTHROPIC_BASE_URL ?? null, thinking: process.env.MAX_THINKING_TOKENS, quiet: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, files: fs.readdirSync(process.cwd()), args: process.argv.slice(2) } }));`);
    const env = { PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: "sk-ant-api03-other", ANTHROPIC_BASE_URL: "http://elsewhere", CLAUDE_CODE_OAUTH_TOKEN: "another", HOME: process.env.HOME ?? "/" };
    const told = (await claudeProbe(env, "/homes/cc", TOKEN)) as { told: any };
    assert.deepEqual(told.told, { token: TOKEN, home: "/homes/cc", key: null, base: null, thinking: "0", quiet: "1", files: [], args: PROBE_ARGS });
    assert.ok(!told.told.args.includes(TOKEN), "never in its arguments");
    said(`console.log(JSON.stringify({ type: "result", subtype: "success" }));`);
    assert.deepEqual(await claudeProbe(env, "/homes/cc", TOKEN), { silent: true });
    said(`console.error("Invalid API key"); process.exit(1);`);
    assert.deepEqual(await claudeProbe(env, "/homes/cc", TOKEN), { failed: true });
    assert.deepEqual(await claudeProbe({ PATH: "/nowhere" }, "/homes/cc", TOKEN), { failed: true }, "no Claude Code to run");
  });

  test("its allowance is told before any chat by a probe of a turn of its own: at once for a login none was told of, then once an hour; what its turns tell is seen in a chat, a probe after read now; kept across a start; signed in anew, probed at once for the new one", async () => {
    const p = await anthropic(() => 200);
    const store = Store.open(":memory:", null);
    const time = testClock();
    const probe = prober({ told: RATE_LIMIT });
    let told = 0;
    const shared = { status: async () => null, view: () => null, hostName: () => null, statusUpdated: () => { told++; } } as any;
    const profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }];
    const used = (q: ProfileQuota | null | undefined) => q?.windows.map((w: QuotaWindow) => w.usedPercent);
    try {
      const r = rig({ anthropic: p.base, profiles, quota: asEver(p.base), shared, store, probe: probe.probe, clock: time.clock });
      try {
        await saveClaudeToken(join(r.data, "homes", "cc"), TOKEN, Date.now(), "zh");
        const first = (await r.accounts.refreshQuota("cc"))!;
        assert.equal(probe.asked(), 1, "none told of this login: probed at once");
        assert.deepEqual([first.state, used(first), first.extraUsage, first.detail, first.seenAt], ["ok", [8, 17], false, null, undefined], "read now, not seen in a chat");
        assert.equal(told, 1, "its copies told it can be read now");
        // Its rounds, its borrowers and a person asking within the hour: what stands (a person's, a minute apart).
        assert.equal(await r.accounts.refreshQuota("cc"), first);
        assert.equal((await r.accounts.lentHealth("cc")).quota, first);
        assert.equal(await r.accounts.askedQuota("cc"), first);
        await time.adjust(5 * 60_000);
        assert.equal(await r.accounts.refreshQuota("cc"), first);
        assert.equal((await r.accounts.lentHealth("cc")).quota, first);
        assert.equal(probe.asked(), 1);
        await settle();
        probe.tell({ told: five(0.1) });
        assert.deepEqual(used(await r.accounts.askedQuota("cc")), [10, 17], "asked by hand a minute after: probed");
        assert.equal(probe.asked(), 2);
        // Its turns tell it: seen in a chat.
        await time.adjust(60_000);
        await r.accounts.claudeRateLimit("cc", five(0.3));
        const seen = r.accounts.health("cc").quota!;
        assert.deepEqual([used(seen), seen.seenAt], [[30, 17], seen.checkedAt]);
        // An hour after what stands was told: a round probes it; what that tells is read now.
        await time.adjust(59 * 60_000);
        assert.equal(await r.accounts.refreshQuota("cc"), seen, "not an hour yet");
        await time.adjust(60_000);
        probe.tell({ told: five(0.4) });
        const again = (await r.accounts.refreshQuota("cc"))!;
        assert.equal(probe.asked(), 3);
        assert.deepEqual([used(again), again.seenAt], [[40, 17], undefined]);
        assert.equal(p.asked.filter((a) => a.url.startsWith("/api/oauth/usage")).length, 0, "its allowance never asked of Anthropic");
      } finally {
        await r.close();
      }
      // Started again: what was told stands, not probed before its hour.
      const after = rig({ anthropic: p.base, profiles, quota: asEver(p.base), shared, store, probe: probe.probe, clock: time.clock });
      try {
        await saveClaudeToken(join(after.data, "homes", "cc"), TOKEN, Date.now(), "zh");
        assert.deepEqual(used(await after.accounts.refreshQuota("cc")), [40, 17]);
        assert.equal(probe.asked(), 3, "kept from the last run");
        // Signed in anew with another token: nothing of the one before; probed at once for this one.
        probe.tell({ told: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: 1796313600, status: "allowed" } } } });
        assert.equal((await after.call("POST", "/profiles/cc/login-token", { token: OTHER }))[0], 200);
        await upon((wake) => after.accounts.onChange(wake), () => probe.asked() === 4 && after.accounts.health("cc").quota?.state === "ok", "probed for the new login");
        assert.deepEqual(after.accounts.health("cc").quota!.windows.map((w: QuotaWindow) => [w.label, w.usedPercent]), [["每周", 40]], "nothing of the login before kept");
      } finally {
        await after.close();
      }
    } finally {
      await p.close();
    }
  });

  test("a probe that tells nothing leaves what stands, else says it is not told, and never counts as unanswered; one that failed has its login checked; none for a login signed out, nor while a turn of its own runs or a window it used up has not reset", async () => {
    const p = await anthropic(() => 200);
    const time = testClock();
    const probe = prober({ silent: true });
    let checks = 0;
    let state = "ok";
    let active = false;
    const r = rig({
      anthropic: p.base,
      profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
      quota: asEver(p.base),
      probe: probe.probe,
      clock: time.clock,
      check: async () => { checks++; return { state, detail: "fake", models: ["claude-opus-5-5"], checkedAt: 0 }; },
      active: () => active,
    });
    try {
      await saveClaudeToken(join(r.data, "homes", "cc"), TOKEN, Date.now(), "zh");
      // Checked, it has its allowance asked (probed): nothing told.
      await r.accounts.check("cc");
      await upon((wake) => r.accounts.onChange(wake), () => r.accounts.health("cc").quota != null, "its allowance asked after its check");
      assert.equal(probe.asked(), 1);
      assert.deepEqual([r.accounts.health("cc").quota?.state, r.accounts.health("cc").quota?.detail], ["unsupported", "还没读到这个账号的额度，对话后会显示。要看完整额度，在右上角 ⋯ 里点「重新登录」，改用浏览器登录"]);
      // Not probed again before the hour, though nothing was told; by hand a minute after, it is: timed out, not told.
      await time.adjust(5 * 60_000);
      await r.accounts.refreshQuota("cc");
      assert.equal(probe.asked(), 1);
      // (a person asking while a read is on its way is answered that one: asked after it)
      await settle();
      probe.tell({ timeout: true });
      assert.equal((await r.accounts.askedQuota("cc"))?.state, "unsupported", "no answer is not a refusal said to the person");
      assert.equal(probe.asked(), 2);
      await time.adjust(60_000);
      probe.tell({ told: RATE_LIMIT });
      const read = (await r.accounts.askedQuota("cc"))!;
      assert.equal(read.state, "ok");
      // An hour on, a probe fails: what stands stands (long past QUOTA_STANDS_MS too), and its login is checked.
      await time.adjust(60 * 60_000);
      probe.tell({ failed: true });
      const before = checks;
      assert.equal(await r.accounts.refreshQuota("cc"), read);
      assert.equal(probe.asked(), 4);
      await upon((wake) => r.accounts.onChange(wake), () => checks > before, "its login checked");
      await time.adjust(31 * 60_000);
      assert.equal(r.accounts.health("cc").quota, read, "never unanswered: never given up for unavailable");
      // A turn of its own running tells it: not probed.
      await time.adjust(60 * 60_000);
      active = true;
      await r.accounts.refreshQuota("cc");
      assert.equal(probe.asked(), 4);
      active = false;
      // A window used up till a time to come: not probed till then; one used up saying no time is probed within the hour.
      await r.accounts.claudeRateLimit("cc", { ...RATE_LIMIT, status: "rejected" });
      await time.adjust(60 * 60_000);
      await r.accounts.refreshQuota("cc");
      assert.equal(probe.asked(), 4, "used up till it resets");
      await r.accounts.claudeRateLimit("cc", { status: "rejected", rateLimitType: "five_hour" });
      assert.equal(r.accounts.health("cc").quota!.windows[0]!.resetsAt, null);
      await time.adjust(60 * 60_000);
      probe.tell({ told: RATE_LIMIT });
      await r.accounts.refreshQuota("cc");
      assert.equal(probe.asked(), 5, "used up with no time it is back: asked again within the hour");
      // Signed out: not probed, by a round or by hand.
      state = "login";
      await r.accounts.check("cc");
      await time.adjust(60 * 60_000);
      await r.accounts.refreshQuota("cc");
      await r.accounts.askedQuota("cc");
      assert.equal(probe.asked(), 5);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("a probe on its way when its turns tell the allowance is not kept over what they told", async () => {
    const p = await anthropic(() => 200);
    const time = testClock();
    const probe = prober();
    const r = rig({ anthropic: p.base, profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }], quota: asEver(p.base), probe: probe.probe, clock: time.clock });
    try {
      await saveClaudeToken(join(r.data, "homes", "cc"), TOKEN, Date.now(), "zh");
      const held = probe.hold();
      const reading = r.accounts.refreshQuota("cc");
      const release = await held;
      await r.accounts.claudeRateLimit("cc", five(0.3));
      release({ told: five(0.9) });
      await reading;
      const q = r.accounts.health("cc").quota!;
      assert.deepEqual([q.windows.map((w: QuotaWindow) => w.usedPercent), typeof q.seenAt], [[30, 17], "number"]);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("a reading that cannot tell the allowance (`unsupported`) does not end a profile's being passed over as spent; one that tells it has room does", async () => {
    const time = testClock();
    const r = new Rig({ clock: time.clock });
    try {
      let quota: Record<string, unknown> = { state: "unsupported", windows: [], detail: null, checkedAt: 0 };
      r.hub.accounts.setHealth(() => ({ check: { state: "ok" } as any, quota: quota as any }));
      await r.accept(message());
      await settle();
      const key = r.claude.last().options.route;
      await time.adjust(1_000);
      r.hub.accounts.spend(key, "cc", null, "usage limit reached");
      assert.equal(r.hub.accounts.healthOf("cc").spent, true);
      quota = { ...quota, checkedAt: 2_000 };
      assert.equal(r.hub.accounts.healthOf("cc").spent, true, "not told: still passed over");
      quota = { state: "ok", windows: [{ label: "5 小时", usedPercent: 20, resetsAt: null, minutes: 300 }], detail: null, checkedAt: 2_000 };
      assert.equal(Boolean(r.hub.accounts.healthOf("cc").spent), false, "told it has room: run on again");
    } finally {
      await r.close();
    }
  });

  test("told its allowance, a token login is weighed by it in the pool's picks as one read from its provider is; one not told runs as one half used", async () => {
    const r = new Rig();
    try {
      r.edit((raw) => {
        raw.profiles = ["a", "b", "n"].map((id) => ({ id, runtime: "claude", home: `homes/${id}`, access: { kind: "subscription" } }));
      });
      const told = (five: number): any => ({ state: "ok", windows: [{ label: "5 小时", usedPercent: five, resetsAt: null, minutes: 300 }, { label: "每周", usedPercent: 17, resetsAt: null, minutes: 10080 }], detail: null, checkedAt: 1 });
      const quotas: Record<string, any> = { a: told(90), b: told(10), n: { state: "unsupported", windows: [], detail: null, checkedAt: 1 } };
      r.hub.accounts.setHealth((id) => ({ check: { state: "ok" } as any, quota: quotas[id] }));
      assert.equal(r.hub.accounts.pick(r.config.profiles, null, true).id, "b", "the most room");
      quotas.b = told(100);
      assert.notEqual(r.hub.accounts.pick(r.config.profiles, null, true).id, "b", "used up: passed over");
      quotas.a = told(100);
      assert.equal(r.hub.accounts.pick(r.config.profiles, null, true).id, "n", "not told: still run on");
    } finally {
      await r.close();
    }
  });

  test("a login that reads its allowance keeps all it read (a model's week, its resets), whatever its turns tell; a borrowed one's is its host's, the machine's its own", async () => {
    const p = await anthropic(() => 200);
    const read: ProfileQuota = {
      state: "ok",
      windows: [{ label: "5 小时", usedPercent: 3, resetsAt: 1795960200_000, minutes: 300 }, { label: "每周", usedPercent: 9, resetsAt: 1796313600_000, minutes: 10080 }],
      scoped: [{ label: "每周 · Fable", usedPercent: 30, resetsAt: 1796313600_000, minutes: 10080, scope: "Fable" }],
      resets: [{ kind: "five_hour", left: 1 }] as any,
      resetCount: 1,
      extraUsage: true,
      detail: null,
      checkedAt: 0,
    };
    const sub = { runtime: "claude", access: { kind: "subscription" } };
    const r = rig({
      anthropic: p.base,
      profiles: [{ ...sub, id: "oauth", home: "homes/oauth" }, { ...sub, id: "m", home: "homes/m", machine: true }, { ...sub, id: "lent", home: "homes/lent", share: { borrowed: true, host: "h", id: "s" } }, { id: "cx", runtime: "codex", home: "homes/cx", access: { kind: "subscription" } }],
      quota: async () => ({ ...read }),
      shared: { status: async () => null, view: () => null, hostName: () => "Host" } as any,
    });
    try {
      const oauth = join(r.data, "homes", "oauth");
      mkdirSync(oauth, { recursive: true });
      writeFileSync(join(oauth, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference", "user:profile"] } }));
      for (const id of ["m", "lent", "cx"]) await saveClaudeToken(join(r.data, "homes", id), TOKEN, Date.now(), "zh");
      const before = await r.accounts.refreshQuota("oauth");
      for (const id of ["oauth", "m", "lent", "cx", "none"]) await r.accounts.claudeRateLimit(id, { ...RATE_LIMIT, status: "rejected" });
      assert.equal(r.accounts.health("oauth").quota, before, "all it read stands");
      assert.deepEqual(r.accounts.health("oauth").quota, { ...read, checkedAt: before!.checkedAt });
      for (const id of ["m", "lent", "cx"]) assert.notEqual(r.accounts.health(id).quota?.windows[0]?.usedPercent, 100, id);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("handed out and lent as any login: kept a year; refused, it has nothing to renew it with, unless a newer one was given meanwhile", async () => {
    const home = temp("token-renew");
    const now = Date.now();
    await saveClaudeToken(home, TOKEN, now, "zh");
    // (nothing is asked of the token endpoint: there is no refresh token to send)
    const endpoint = "http://127.0.0.1:1/token";
    const [given, expiresAt] = await claudeOAuthToken({}, home, null, endpoint, "zh", 3_600_000);
    assert.equal(given, TOKEN);
    assert.equal(expiresAt, now + CLAUDE_TOKEN_LIFE_MS, "a station borrowing it keeps it (one with no end it would not)");
    await assert.rejects(claudeOAuthToken({}, home, TOKEN, endpoint, "zh"), (e) => e instanceof RenewRefused && e.status === null);
    await saveClaudeToken(home, OTHER, now, "zh");
    assert.equal((await claudeOAuthToken({}, home, TOKEN, endpoint, "zh"))[0], OTHER, "a newer one pasted meanwhile is given");
    // Run out: over, as a login whose renewal is refused.
    await saveClaudeToken(home, OTHER, now - CLAUDE_TOKEN_LIFE_MS, "zh");
    await assert.rejects(claudeOAuthToken({}, home, null, endpoint, "zh"), (e) => e instanceof RenewRefused);
  });
});
