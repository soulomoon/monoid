// A pool station's subscriptions signed in from its machine's console (src/share/pool-login.ts, api/status.ts
// `/v1/pool/logins*`, a `login` in `PUT /v1/pool/config`): the station's own sign-ins driven on its status socket, and
// nothing said back but what a person needs in their browser. All names, accounts and tokens are made up.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { LoginCommitting, LoginManager, type LoginJob, type LoginState } from "../src/accounts/login.ts";
import { poolLoginOf, routeOf, statusOf, statusServer } from "../src/api/status.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Sharing } from "../src/share/index.ts";
import { routes as accountRoutes } from "../src/api/routes/accounts.ts";
import { parsePoolConfig, PoolConfigError, POOL_STATE_BUDGET } from "../src/share/pool.ts";
import { parsePoolLoginCode, parsePoolLoginDirective, parsePoolLoginStart, POOL_LOGIN_BUSY, POOL_LOGIN_KEPT_MS, POOL_LOGINS_FILE, POOL_LOGIN_UNWRITTEN, POOL_LOGIN_WORDS, POOL_NOT_POOL, PoolLoginRefused, PoolLogins, type PoolLoginDeps, saidUrl, saidUserCode } from "../src/share/pool-login.ts";
import { tr } from "../src/ops/i18n.ts";
import { exe, script, temp, upon } from "./accounts-fakes.ts";
import { testClock } from "./hub-fakes.ts";
import { WINDOWS } from "../src/platform/index.ts";

const SNAPSHOT_KEYS = ["id", "runtime", "profile_id", "state", "url", "user_code", "error", "started_at", "expires_at", "code_seq_applied", "browser_available", "browser_open"];
/// What a credential would look like if any leaked: never in anything the socket says.
const REFRESH = "sk-ant-ort01-" + "R".repeat(60);
const ACCESS = "sk-ant-oat01-" + "A".repeat(60);
const VERIFIER = "pkce-verifier-" + "v".repeat(50);

const refused = (status: number, message?: RegExp | string) => (e: unknown) => {
  assert.ok(e instanceof PoolLoginRefused, String(e));
  assert.equal(e.status, status, e.message);
  if (typeof message === "string") assert.equal(e.message, message);
  else if (message) assert.match(e.message, message);
  return true;
};

test("a pool login's requests are taken only of their shape", () => {
  assert.deepEqual(parsePoolLoginStart({ id: "plg_1", runtime: "claude" }), { id: "plg_1", runtime: "claude" });
  assert.deepEqual(parsePoolLoginStart({ id: "plg_1", runtime: "agy", enterprise: true }), { id: "plg_1", runtime: "agy", enterprise: true });
  assert.deepEqual(parsePoolLoginStart({ id: "plg_1", profile_id: "lin-example-com" }), { id: "plg_1", profile_id: "lin-example-com" });
  assert.deepEqual(parsePoolLoginStart({ id: "plg_1", runtime: "codex", code: "x#y", code_seq: 2 }), { id: "plg_1", runtime: "codex", code: "x#y", code_seq: 2 });
  for (const bad of [
    null, [], { id: "plg_1" }, { id: "a/b", runtime: "claude" }, { id: "x".repeat(129), runtime: "claude" },
    { id: "plg_1", runtime: "grok" }, { id: "plg_1", runtime: "kiro" }, { id: "plg_1", runtime: "claude", enterprise: true }, { id: "plg_1", runtime: "agy", enterprise: "yes" },
    { id: "plg_1", runtime: "claude", access_token: "x" }, { id: "plg_1", runtime: "claude", refresh_token: REFRESH },
    { id: "plg_1", runtime: "claude", code: "", code_seq: 1 }, { id: "plg_1", runtime: "claude", code: "x".repeat(2049) }, { id: "plg_1", runtime: "claude", code: "c", code_seq: -1 },
    { id: "plg_1", runtime: "claude", code: "c", code_seq: 1.5 }, { id: "plg_1", profile_id: "a b" },
  ]) assert.throws(() => parsePoolLoginStart(bad), refused(400), JSON.stringify(bad));
  assert.deepEqual(parsePoolLoginCode({ code: "abc#y" }), { code: "abc#y" });
  assert.deepEqual(parsePoolLoginCode({ code: "abc#y", seq: 3 }), { code: "abc#y", seq: 3 });
  for (const bad of [{}, { code: "" }, { code: 1 }, { code: "c", seq: "1" }, { code: "c", cookie: "x" }]) assert.throws(() => parsePoolLoginCode(bad), refused(400), JSON.stringify(bad));
  // A config's login: a code always with its sequence; a cancel by id alone.
  assert.deepEqual(parsePoolLoginDirective({ id: "plg_1", action: "cancel" }), { id: "plg_1", action: "cancel" });
  assert.deepEqual(parsePoolLoginDirective({ id: "plg_1", action: "run", runtime: "copilot" }), { id: "plg_1", action: "run", runtime: "copilot" });
  // §3.2's shapes as the console relays them: a new account before any code, a profile signed in again naming its
  // runtime, a code the console let go (its sequence alone): none asks a code typed in, none refused.
  assert.deepEqual(parsePoolLoginDirective({ id: "plg_1", action: "run", runtime: "claude", enterprise: false, code_seq: 0 }), { id: "plg_1", action: "run", runtime: "claude", code_seq: 0 });
  assert.deepEqual(parsePoolLoginDirective({ id: "plg_1", action: "run", runtime: "claude", profile_id: "p_1", code_seq: 0 }), { id: "plg_1", action: "run", runtime: "claude", profile_id: "p_1", code_seq: 0 });
  assert.deepEqual(parsePoolLoginDirective({ id: "plg_1", action: "run", runtime: "claude", code_seq: 1, code: null }), { id: "plg_1", action: "run", runtime: "claude", code_seq: 1 });
  assert.deepEqual(parsePoolLoginStart({ id: "plg_1", runtime: "claude", profile_id: "p_1", code_seq: 0 }), { id: "plg_1", runtime: "claude", profile_id: "p_1", code_seq: 0 });
  for (const bad of [{ id: "plg_1", action: "stop" }, { id: "plg_1", action: "run", runtime: "claude", code: "c" }, { id: "plg_1", action: "run", runtime: "claude", code: "c", code_seq: 0 }, { id: "plg_1", action: "run" }, { id: "plg_1", action: "run", runtime: "claude", verifier: VERIFIER }]) {
    assert.throws(() => parsePoolLoginDirective(bad), refused(400), JSON.stringify(bad));
  }
  // In a config: taken with the rest, refused whole as any field the contract does not name.
  const taken = parsePoolConfig({ revision: 1, role: "pool", leases: [], login: { id: "plg_1", action: "run", runtime: "claude", code: "c#y", code_seq: 1 } });
  assert.deepEqual(taken.login, { id: "plg_1", action: "run", runtime: "claude", code: "c#y", code_seq: 1 });
  assert.equal(parsePoolConfig({ revision: 1, role: "pool", leases: [] }).login, undefined);
  assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", login: { id: "plg_1", action: "run", runtime: "claude", token: ACCESS } }), (e: unknown) => e instanceof PoolConfigError && /unknown field token/.test(e.message));
  // The routes the status socket answers.
  assert.equal(routeOf("POST", "/v1/pool/logins"), "poolLogin");
  assert.equal(routeOf("GET", "/v1/pool/logins/plg_1"), "poolLogin");
  assert.equal(routeOf("POST", "/v1/pool/logins/plg_1/code"), "poolLogin");
  assert.equal(routeOf("DELETE", "/v1/pool/logins/plg_1"), "poolLogin");
  assert.equal(routeOf("GET", "/v1/pool/logins"), null);
  assert.equal(routeOf("PUT", "/v1/pool/logins/plg_1"), null);
  assert.equal(routeOf("POST", "/v1/pool/logins/plg_1/other"), null);
  assert.deepEqual(poolLoginOf("GET", "/v1/pool/logins/plg%3A1"), { kind: "get", id: "plg:1" });
  assert.equal(poolLoginOf("GET", "/v1/pool/logins/%E0%A4%A"), null);
});

test("what a pool login says is never a credential: its runtime's own sign-in page as a browser reads it, a device code", () => {
  const compact45 = "H8" + "aB9-_".repeat(8) + "xyz";
  const compact44 = "H" + "aB9-_".repeat(8) + "xyz";
  const compact128 = "H8" + "a".repeat(126);
  for (const [runtime, url] of [
    ["claude", "https://claude.com/cai/oauth/authorize?code=true&client_id=x&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&code_challenge=c-_9&code_challenge_method=S256&state=y"],
    ["claude", "https://claude.ai/oauth/authorize?state=y"], ["claude", "https://console.anthropic.com/oauth/authorize?client_id=x"],
    ["claude", "https://platform.claude.com/oauth/authorize?code=true&client_id=x&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=c-_9&code_challenge_method=S256&state=y"],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact44}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact128}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}&login_hint=alice%40example.com&login_method=google`],
    ["codex", "https://auth.openai.com/codex/device"], ["codex", "https://auth.openai.com/oauth/authorize?originator=codex_cli_rs&codex_cli_simplified_flow=true&state=y"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x.apps.googleusercontent.com&prompt=consent&redirect_uri=http%3A%2F%2Flocalhost%3A1&response_type=code&scope=openid&state=y"],
    ["agy", "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&%73tate=y"], ["copilot", "https://github.com/login/device"],
    ["copilot", "https://github.com/login/device?user_code=WDJB-MJHT"], ["codex", "https://auth.openai.com/codex/device?user_code=ABCD-12345"],
    ["codex", "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&scope=openid&code_challenge=c&code_challenge_method=S256&id_token_add_organizations=true&codex_cli_simplified_flow=true&state=y&originator=codex_cli_rs"],
    ["agy", "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&include_granted_scopes=true&access_type=online&state=y"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A8085%2F&state=%C3%A4"],
  ] as const) assert.equal(saidUrl(url, runtime), url, url);
  for (const [runtime, bad] of [
    ["claude", "http://claude.com/cai/oauth/authorize"], ["claude", "https://user:pass@claude.com/cai/oauth/authorize"], ["claude", "https://claude.com:8443/cai/oauth/authorize"],
    ["claude", "https://claude.com.evil.example/cai/oauth/authorize"], ["claude", "https://evilclaude.com/cai/oauth/authorize"], ["claude", "https://x@claude.ai/oauth/authorize"],
    ["claude", "http://xclaude.ai/oauth/authorize"], ["claude", "https://evil.example\\@claude.ai/oauth/authorize"], ["claude", "https://claude.ai\\@evil.example/oauth/authorize"],
    ["claude", "HTTPS://claude.ai/oauth/authorize"], ["claude", "https://CLAUDE.ai/oauth/authorize"], ["claude", "https://claude.ai/oauth/authorize/../../x"],
    ["claude", "https://claude.ai/oauth/%61uthorize"], ["claude", "https://claude.ai/settings/usage"], ["claude", "https://github.com/login/device"],
    ["codex", "https://auth.openai.com/cb?access_token=x"], ["codex", "https://auth.openai.com/codex/device#refresh_token=x"], ["codex", "https://auth.openai.com/codex/device#x"],
    ["codex", "https://auth.openai.com/oauth/authorize?%61ccess_token=x"], ["codex", "https://auth.openai.com/oauth/authorize?state=y&unknown=1"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?code_verifier=v"], ["agy", "https://accounts.google.com/o/oauth2/auth?state=a b"], ["agy", "https://accounts.google.com/o/oauth2/auth?state='x'"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?state=%zz"], ["copilot", "https://github.com/login/device?a=1;id_token=y"], ["claude", "javascript:alert(1)"],
    ["claude", "https://claude.ai/oauth/authorize?state=ä"], ["claude", "https://claude.ai/oauth/authorize?state=" + "a".repeat(4096)], ["claude", 1], ["claude", null],
    // Each page its own parameters, each with the values it takes: never an authorization code, never one twice.
    ["claude", "https://claude.ai/oauth/authorize?code=an-authorization-code"], ["claude", "https://claude.ai/oauth/authorize?code=true&code=an-authorization-code"],
    ["claude", "https://claude.ai/oauth/authorize?state=y&state=z"], ["claude", "https://claude.ai/oauth/authorize?originator=codex_cli_rs"],
    ["claude", "https://claude.ai/oauth/authorize?response_type=token"], ["claude", "https://claude.ai/oauth/authorize?code_challenge_method=plain"],
    ["claude", "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fevil.example%2Foauth%2Fcode%2Fcallback"],
    ["codex", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost.evil.example%3A1455%2Fauth%2Fcallback"],
    ["codex", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback%3Fcode%3Dx"],
    ["codex", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Fuser%40localhost%3A1455%2F"], ["codex", "https://auth.openai.com/oauth/authorize?id_token_add_organizations=yes"],
    ["codex", "https://auth.openai.com/codex/device?state=y"], ["codex", "https://auth.openai.com/codex/device?user_code=abcd-1234"],
    ["copilot", "https://github.com/login/device?client_id=x"], ["copilot", "https://github.com/login/device?user_code=WDJB-MJHT&user_code=ABCD-EFGH"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?access_type=forever"], ["agy", "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fevil.example%2Foauth-callback"],
    ["codex", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A123456%2F"],
    ["agy", "https://accounts.google.com/o/oauth2/auth?code=true"], ["agy", "https://accounts.google.com/o/oauth2/auth?state=%FF"], ["agy", "https://accounts.google.com/o/oauth2/auth?state=%C3"],
    // Claude compact OAuth query: 44..=128 base64url chars, first segment on claude.ai/oauth/authorize only.
    ["claude", `https://claude.ai/oauth/authorize?${compact45.slice(0, 43)}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact128}a`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}%20`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}#frag`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45} x`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}+`],
    ["claude", `https://claude.com/cai/oauth/authorize?${compact45}`],
    ["claude", `https://platform.claude.com/oauth/authorize?${compact45}`],
    ["codex", `https://auth.openai.com/oauth/authorize?${compact45}`],
    ["claude", `https://claude.ai/oauth/authorize?state=y&${compact45}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}&${compact45}`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}&unknown=1`],
    ["claude", `https://claude.ai/oauth/authorize?${compact45}&redirect_uri=https%3A%2F%2Fevil.example%2Foauth%2Fcode%2Fcallback`],
  ] as const) assert.equal(saidUrl(bad, runtime), null, String(bad));
  for (const code of ["ABCD-12345", "ABCD-EFGH", "WDJB-MJHT", "ABC"]) assert.equal(saidUserCode(code), code);
  for (const bad of ["", "abcd-1234", "AB", "AB CD", "A".repeat(17), "ABC-DEF-GHI-JKL-MNO", "ABC\u0000", "ABC--DEF", 5]) assert.equal(saidUserCode(bad), null, String(bad));
});

/// The accounts a pool login drives, stood in for: each sign-in's job, what was asked of them.
class FakeAccounts {
  jobs = new Map<string, LoginJob>();
  pendings = new Map<string, { created: string | null; error: string | null }>();
  profiles: any[] = [];
  submitted: { key: string; code: string }[] = [];
  dropped: string[] = [];
  cancelled: string[] = [];
  started: string[] = [];
  made = 0;
  pool = true;
  at = 1_000_000;
  listeners = new Set<() => void>();
  file?: string;
  /// The accounts telling of a change (accounts/index.ts `onChange`, a login's `changes`).
  emit() {
    for (const f of this.listeners) f();
  }
  /// What submitCode does with a code (undefined: takes it, the job verifying).
  refuse: (code: string) => string | undefined = () => undefined;
  runs = 0;
  /// Sign-ins writing what they signed in with, or making their profile: not to be dropped meanwhile.
  committing = new Set<string>();
  job(key: string, state: LoginState, more: Partial<LoginJob> = {}): LoginJob {
    const j: LoginJob = { profile: key, state, url: null, userCode: null, error: null, startedAt: this.at, expiresAt: this.at + 15 * 60_000, run: ++this.runs, ...more };
    this.jobs.set(key, j);
    return j;
  }
  deps(): PoolLoginDeps {
    return {
      ...(this.file !== undefined ? { file: this.file } : {}),
      changes: (f) => (this.listeners.add(f), () => void this.listeners.delete(f)),
      isPool: () => this.pool,
      now: () => this.at,
      profile: (id) => this.profiles.find((p) => p.id === id),
      newLogin: async (input) => {
        const key = `login-${++this.made}`;
        this.started.push(JSON.stringify(input));
        this.pendings.set(key, { created: null, error: null });
        return { id: key, job: this.job(key, "starting", { runtime: input.access === "agy-enterprise" ? "agy" : (input.runtime as any) }) };
      },
      startLogin: async (id) => {
        this.started.push(`profile:${id}`);
        return this.job(id, "starting");
      },
      dropLogin: async (key) => {
        this.dropped.push(key);
        if (this.committing.has(key)) return false;
        this.pendings.delete(key);
        const j = this.jobs.get(key);
        if (j && j.state !== "done" && j.state !== "failed") j.state = "cancelled";
        return true;
      },
      cancel: (key) => {
        this.cancelled.push(key);
        if (this.committing.has(key)) return false;
        const j = this.jobs.get(key);
        if (j) j.state = "cancelled";
        return true;
      },
      job: (key) => (this.jobs.has(key) ? { ...this.jobs.get(key)! } : null),
      pending: (key) => this.pendings.get(key) ?? null,
      submitCode: async (key, code) => {
        this.submitted.push({ key, code });
        const why = this.refuse(code);
        if (why !== undefined) throw new Error(why);
        const j = this.jobs.get(key)!;
        j.state = "verifying";
        return { ...j };
      },
    };
  }
}

test("only a pool station signs in for its console; a new account by id once, another refused while one is under way", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  a.pool = false;
  await assert.rejects(logins.start({ id: "plg_1", runtime: "claude" }), refused(409, POOL_NOT_POOL));
  await assert.rejects(logins.get("plg_1"), refused(409, POOL_NOT_POOL));
  await assert.rejects(logins.code("plg_1", "c"), refused(409, POOL_NOT_POOL));
  await assert.rejects(logins.cancel("plg_1"), refused(409, POOL_NOT_POOL));
  assert.equal(a.started.length, 0, "nothing started off a pool");
  a.pool = true;
  const first = await logins.start({ id: "plg_1", runtime: "claude" });
  assert.deepEqual(Object.keys(first), SNAPSHOT_KEYS);
  assert.deepEqual(first, { id: "plg_1", runtime: "claude", profile_id: null, state: "starting", url: null, user_code: null, error: null, started_at: a.at, expires_at: a.at + 15 * 60_000, code_seq_applied: 0, browser_available: false, browser_open: false });
  assert.deepEqual(a.started, [JSON.stringify({ runtime: "claude" })]);
  // Its link once the command printed it.
  a.jobs.get("login-1")!.state = "needs_code";
  a.jobs.get("login-1")!.url = "https://claude.com/cai/oauth/authorize?code=true&state=y";
  assert.equal((await logins.start({ id: "plg_1", runtime: "claude" })).url, "https://claude.com/cai/oauth/authorize?code=true&state=y");
  assert.equal(a.started.length, 1, "the same id again starts nothing");
  // Another while it waits: refused, saying the one under way.
  await assert.rejects(logins.start({ id: "plg_2", runtime: "codex" }), (e: unknown) => refused(409, POOL_LOGIN_BUSY)(e) && (e as PoolLoginRefused).login?.id === "plg_1");
  // Two asked at once: one starts, the other is refused.
  const b = new FakeAccounts();
  const both = new PoolLogins(b.deps());
  const got = await Promise.allSettled([both.start({ id: "plg_a", runtime: "claude" }), both.start({ id: "plg_b", runtime: "codex" })]);
  assert.deepEqual(got.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(b.started.length, 1);
  // A company's Google account: the Antigravity CLI's sign-in for one.
  const c = new FakeAccounts();
  await new PoolLogins(c.deps()).start({ id: "plg_c", runtime: "agy", enterprise: true });
  assert.deepEqual(c.started, [JSON.stringify({ access: "agy-enterprise" })]);
  // What the accounts refuse is the pool's refusal with its status; a config's is said failed, its put never failed.
  const d = new FakeAccounts();
  const deps = d.deps();
  deps.newLogin = async () => { throw Object.assign(new Error(`cannot start ${ACCESS}`), { status: 400 }); };
  const refusing = new PoolLogins(deps);
  await assert.rejects(refusing.start({ id: "plg_d", runtime: "codex" }), refused(400, POOL_LOGIN_WORDS.notStarted));
  await refusing.configured({ id: "plg_d", action: "run", runtime: "codex" });
  assert.deepEqual([refusing.said()!.state, refusing.said()!.error], ["failed", POOL_LOGIN_WORDS.notStarted]);
});

test("a code is typed in once by its sequence; one not taken counts, the sign-in still waiting", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_1", runtime: "claude" });
  // Not waiting for one yet: refused, nothing typed in.
  await assert.rejects(logins.code("plg_1", "c#y", 1), refused(409, /not waiting/));
  await assert.rejects(logins.code("plg_9", "c#y", 1), refused(404));
  assert.equal(a.submitted.length, 0);
  a.jobs.get("login-1")!.state = "needs_code";
  // One the command would not take: counted as applied, why said, the sign-in still waiting for the next.
  a.refuse = (code) => (code === "bad" ? `Invalid code ${REFRESH}` : undefined);
  await assert.rejects(logins.code("plg_1", "bad", 1), (e: unknown) => refused(400)(e) && (e as PoolLoginRefused).login?.state === "needs_code" && (e as PoolLoginRefused).login?.code_seq_applied === 1);
  const after = await logins.get("plg_1");
  assert.equal(after.state, "needs_code");
  assert.equal(after.error, POOL_LOGIN_WORDS.invalidCode, "never what the command said");
  assert.equal(after.code_seq_applied, 1);
  // The same sequence again: nothing typed in again, answered as it stands.
  assert.equal((await logins.code("plg_1", "bad", 1)).code_seq_applied, 1);
  assert.equal(a.submitted.length, 1);
  // The next: typed in, the error gone.
  const next = await logins.code("plg_1", "good#y", 2);
  assert.deepEqual([next.state, next.error, next.code_seq_applied], ["verifying", null, 2]);
  assert.deepEqual(a.submitted.map((s) => s.code), ["bad", "good#y"]);
  // Replayed, older or the same: never typed in again.
  for (const seq of [1, 2]) await logins.code("plg_1", "good#y", seq);
  assert.equal(a.submitted.length, 2);
  // A project asked after the code (needs_project) takes the next the same way; with no sequence, the next one.
  a.jobs.get("login-1")!.state = "needs_project";
  assert.equal((await logins.code("plg_1", "my-gcp-project")).code_seq_applied, 3);
  // A code given with the start applies at once.
  const b = new FakeAccounts();
  const other = new PoolLogins(b.deps());
  await other.start({ id: "plg_2", runtime: "claude" });
  b.jobs.get("login-1")!.state = "needs_code";
  assert.equal((await other.start({ id: "plg_2", runtime: "claude", code: "c#y", code_seq: 5 })).code_seq_applied, 5);
  assert.deepEqual(b.submitted, [{ key: "login-1", code: "c#y" }]);
});

test("a profile signed in again is only a subscription of this station's that the pool may lend", async () => {
  const a = new FakeAccounts();
  a.profiles = [
    { id: "lin-example-com", runtime: "claude", access: { kind: "subscription" } },
    { id: "copilot-sub", runtime: "copilot", access: { kind: "subscription" } },
    { id: "borrowed", runtime: "claude", access: { kind: "subscription" }, share: { borrowed: true, host: "h" } },
    { id: "keyed", runtime: "claude", access: { kind: "anthropic-api", key: "sk-made-up" } },
    { id: "grok-sub", runtime: "grok", access: { kind: "subscription" } },
    { id: "machine", runtime: "codex", access: { kind: "subscription" }, machine: true },
  ];
  const logins = new PoolLogins(a.deps());
  await assert.rejects(logins.start({ id: "p1", profile_id: "nobody" }), refused(404));
  await assert.rejects(logins.start({ id: "p1", profile_id: "borrowed" }), refused(409, /borrowed/));
  await assert.rejects(logins.start({ id: "p1", profile_id: "keyed" }), refused(409, /only a subscription/));
  await assert.rejects(logins.start({ id: "p1", profile_id: "grok-sub" }), refused(409, /only claude, codex, agy, copilot/));
  await assert.rejects(logins.start({ id: "p1", profile_id: "machine" }), refused(409, /machine/));
  assert.equal(a.started.length, 0, "none of them started");
  const s = await logins.start({ id: "p1", profile_id: "lin-example-com" });
  assert.deepEqual([s.runtime, s.profile_id, s.state], ["claude", "lin-example-com", "starting"]);
  assert.deepEqual(a.started, ["profile:lin-example-com"]);
  // Cancelled: the profile's sign-in stopped, its home (the profile's own) never removed.
  assert.equal((await logins.cancel("p1"))!.state, "cancelled");
  assert.deepEqual([a.cancelled, a.dropped], [["lin-example-com"], []]);
  const again = await logins.start({ id: "p2", profile_id: "copilot-sub" });
  assert.equal(again.runtime, "copilot");
});

test("a new account says verifying until its profile is made, done with it, failed where it could not be", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_1", runtime: "codex" });
  const j = a.jobs.get("login-1")!;
  Object.assign(j, { state: "needs_approval", url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345" });
  assert.deepEqual([(await logins.get("plg_1")).url, (await logins.get("plg_1")).user_code], ["https://auth.openai.com/codex/device", "ABCD-12345"]);
  j.state = "done";
  const making = await logins.get("plg_1");
  assert.deepEqual([making.state, making.profile_id, making.url, making.user_code], ["verifying", null, null, null]);
  a.pendings.get("login-1")!.created = "lin-example-com";
  const done = await logins.get("plg_1");
  assert.deepEqual([done.state, done.profile_id], ["done", "lin-example-com"]);
  // Kept as it ended though the accounts let the sign-in go.
  a.jobs.delete("login-1");
  a.pendings.delete("login-1");
  assert.deepEqual([(await logins.get("plg_1")).state, (await logins.get("plg_1")).profile_id], ["done", "lin-example-com"]);
  // A profile that could not be saved: failed, saying why.
  const b = new FakeAccounts();
  const other = new PoolLogins(b.deps());
  await other.start({ id: "plg_2", runtime: "claude" });
  b.jobs.get("login-1")!.state = "done";
  b.pendings.get("login-1")!.error = "could not save the profile";
  assert.deepEqual([(await other.get("plg_2")).state, (await other.get("plg_2")).error], ["failed", POOL_LOGIN_WORDS.saveFailed]);
  assert.deepEqual(b.dropped, ["login-1"], "its home, no profile's, removed with the sign-in");
  // A command's failure is said in fixed words alone, never what it printed (a short code, a path, a cookie): its
  // deadline as one, any other as a failure.
  const c = new FakeAccounts();
  const third = new PoolLogins(c.deps());
  await third.start({ id: "plg_3", runtime: "claude" });
  Object.assign(c.jobs.get("login-1")!, { state: "failed", error: `exit 1: code=ab12 cookie=sid HOME=/home/lin ${ACCESS}`, url: "javascript:alert(1)" });
  const failed = await third.get("plg_3");
  assert.deepEqual([failed.error, failed.url], [POOL_LOGIN_WORDS.failed, null]);
  for (const [lang, key] of [["zh", "station.login.timedOut"], ["en", "station.login.verifyTimedOut"], ["ja", "station.login.copilotExpired"]] as const) {
    const t = new FakeAccounts();
    const timed = new PoolLogins(t.deps());
    await timed.start({ id: "plg_t", runtime: "codex" });
    Object.assign(t.jobs.get("login-1")!, { state: "failed", error: tr(lang, key) });
    assert.equal((await timed.get("plg_t")).error, POOL_LOGIN_WORDS.timedOut, key);
  }
});

test("an ended sign-in is said ten minutes, then forgotten; one cancelled has its home removed, and a cancel is idempotent", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  assert.equal(await logins.cancel("plg_0"), null, "one not known: answered alike");
  await logins.start({ id: "plg_1", runtime: "claude" });
  a.jobs.get("login-1")!.state = "needs_code";
  const gone = await logins.cancel("plg_1");
  assert.equal(gone!.state, "cancelled");
  assert.deepEqual(a.dropped, ["login-1"], "the new account's sign-in dropped, its home with it");
  assert.equal((await logins.cancel("plg_1"))!.state, "cancelled");
  assert.equal(logins.said()!.state, "cancelled");
  a.at += POOL_LOGIN_KEPT_MS;
  assert.equal(logins.said()!.id, "plg_1", "said for its ten minutes");
  a.at += 1;
  assert.equal(logins.said(), null, "then forgotten");
  await assert.rejects(logins.get("plg_1"), refused(404));
  // Another may start once one ended, without waiting for it to be forgotten.
  await logins.start({ id: "plg_2", runtime: "claude" });
  a.jobs.get("login-2")!.state = "failed";
  assert.equal((await logins.start({ id: "plg_3", runtime: "codex" })).id, "plg_3");
  // One that failed before making a profile, cancelled after: its home removed (accounts' dropLogin), once more.
  a.jobs.get("login-3")!.state = "failed";
  await logins.cancel("plg_3");
  assert.ok(a.dropped.includes("login-3"));
});

test("a sign-in past its deadline gives way to another", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_1", runtime: "claude" });
  a.jobs.get("login-1")!.state = "needs_code";
  a.at += 15 * 60_000;
  const next = await logins.start({ id: "plg_2", runtime: "codex" });
  assert.equal(next.id, "plg_2");
  assert.deepEqual(a.dropped, ["login-1"]);
});

test("a config's login drives the same sign-in; a station leaving the pool's role ends the one under way", async () => {
  const a = new FakeAccounts();
  a.profiles = [{ id: "keyed", runtime: "claude", access: { kind: "anthropic-api", key: "sk-made-up" } }];
  const logins = new PoolLogins(a.deps());
  await logins.configured({ id: "plg_1", action: "run", runtime: "claude" });
  await logins.configured({ id: "plg_1", action: "run", runtime: "claude" });
  assert.equal(a.started.length, 1, "put again as it stands: started once");
  a.jobs.get("login-1")!.state = "needs_code";
  // A code put before it waits for one is kept until it does; then typed in once however often it is put.
  a.jobs.get("login-1")!.state = "starting";
  await logins.configured({ id: "plg_1", action: "run", runtime: "claude", code: "c#y", code_seq: 1 });
  assert.equal(a.submitted.length, 0);
  a.jobs.get("login-1")!.state = "needs_code";
  for (let i = 0; i < 3; i++) await logins.configured({ id: "plg_1", action: "run", runtime: "claude", code: "c#y", code_seq: 1 });
  assert.deepEqual(a.submitted, [{ key: "login-1", code: "c#y" }]);
  assert.equal(logins.said()!.code_seq_applied, 1);
  // A bad code put: counted, said, never typed in again by the next puts.
  a.jobs.get("login-1")!.state = "needs_code";
  a.refuse = () => "Invalid code";
  for (let i = 0; i < 3; i++) await logins.configured({ id: "plg_1", action: "run", runtime: "claude", code: "bad", code_seq: 2 });
  assert.equal(a.submitted.length, 2);
  assert.deepEqual([logins.said()!.state, logins.said()!.error, logins.said()!.code_seq_applied], ["needs_code", POOL_LOGIN_WORDS.invalidCode, 2]);
  // Another id while it waits: not started, the one under way said.
  await logins.configured({ id: "plg_2", action: "run", runtime: "codex" });
  assert.equal(logins.said()!.id, "plg_1");
  // A cancel put: ended.
  await logins.configured({ id: "plg_1", action: "cancel" });
  assert.equal(logins.said()!.state, "cancelled");
  // One that cannot start is said failed in POOL_LOGIN_WORDS alone, in place of the one ended.
  await logins.configured({ id: "plg_3", action: "run", profile_id: "keyed" });
  assert.deepEqual([logins.said()!.id, logins.said()!.state, logins.said()!.error], ["plg_3", "failed", POOL_LOGIN_WORDS.notStarted]);
  // Out of the pool's role: the one under way ended; a login put meanwhile said failed.
  await logins.configured({ id: "plg_4", action: "run", runtime: "claude" });
  a.jobs.get("login-2")!.state = "needs_code";
  a.pool = false;
  await logins.configured(undefined);
  assert.deepEqual([logins.said()!.id, logins.said()!.state], ["plg_4", "cancelled"]);
  assert.ok(a.dropped.includes("login-2"));
  await logins.configured({ id: "plg_5", action: "run", runtime: "claude" });
  assert.deepEqual([logins.said()!.id, logins.said()!.state, logins.said()!.error], ["plg_5", "failed", POOL_NOT_POOL]);
  assert.equal(a.started.length, 2);
});

test("an id that ended within ten minutes is answered as it ended, never started again, across a restart too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-recent-"));
  const a = new FakeAccounts();
  a.file = join(dir, "pool-logins.json");
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_a", runtime: "claude" });
  a.jobs.get("login-1")!.state = "needs_code";
  await logins.code("plg_a", "c#y", 3);
  a.jobs.get("login-1")!.state = "failed";
  assert.equal((await logins.get("plg_a")).state, "failed");
  await logins.start({ id: "plg_b", runtime: "codex" });
  a.jobs.get("login-2")!.state = "done";
  a.pendings.get("login-2")!.created = "lin-example-com";
  assert.equal((await logins.get("plg_b")).state, "done");
  // A asked again late, after B (its code with it): A as it ended, its codes kept, nothing started; a newer code for it
  // refused as not waited.
  const again = await logins.start({ id: "plg_a", runtime: "claude", code: "c#y", code_seq: 3 });
  assert.deepEqual([again.state, again.code_seq_applied, again.url, a.started.length], ["failed", 3, null, 2]);
  await logins.configured({ id: "plg_a", action: "run", runtime: "claude" });
  assert.equal(a.started.length, 2, "a config naming it starts nothing either");
  await assert.rejects(logins.code("plg_a", "c#y", 5), refused(409, /not waiting/));
  assert.equal((await logins.cancel("plg_a"))!.state, "failed", "a cancel of it answered as it ended");
  await logins.close();
  // A station started again reads them back: public fields alone, both answered.
  const kept = JSON.parse(readFileSync(a.file, "utf8"));
  assert.deepEqual(kept.recent.map((r: any) => Object.keys(r)), [0, 1].map(() => ["id", "runtime", "profile_id", "state", "error", "started_at", "expires_at", "code_seq_applied", "ended_at"]));
  const b = new FakeAccounts();
  b.file = a.file;
  b.at = a.at + 60_000;
  const restarted = new PoolLogins(b.deps());
  assert.deepEqual([(await restarted.get("plg_a")).state, (await restarted.get("plg_b")).profile_id], ["failed", "lin-example-com"]);
  await restarted.start({ id: "plg_b", runtime: "codex" });
  assert.equal(b.started.length, 0, "nothing started again after the restart");
  b.at = a.at + POOL_LOGIN_KEPT_MS + 1;
  await assert.rejects(restarted.get("plg_a"), refused(404), "forgotten after its ten minutes");
  rmSync(dir, { recursive: true, force: true });
});

test("a profile's sign-in a person started over the pool's here ends the pool's as replaced, never touched for it", async () => {
  const a = new FakeAccounts();
  a.profiles = [{ id: "lin-example-com", runtime: "claude", access: { kind: "subscription" } }];
  const logins = new PoolLogins(a.deps());
  await assert.rejects(logins.start({ id: "p1", runtime: "codex", profile_id: "lin-example-com" }), refused(409, /not a codex subscription/));
  await logins.start({ id: "p1", runtime: "claude", profile_id: "lin-example-com" });
  a.jobs.get("lin-example-com")!.state = "needs_code";
  // A person signs it in again from the app: another run of the same profile's sign-in, in the same millisecond too.
  a.job("lin-example-com", "needs_code", { url: "https://claude.com/cai/oauth/authorize?state=theirs" });
  const s = await logins.get("p1");
  assert.deepEqual([s.state, s.error, s.url], ["failed", POOL_LOGIN_WORDS.replaced, null]);
  await assert.rejects(logins.code("p1", "c#y", 1), refused(409));
  await logins.cancel("p1");
  assert.deepEqual([a.submitted.length, a.cancelled.length], [0, 0], "the person's sign-in neither typed into nor cancelled");
  assert.equal(a.jobs.get("lin-example-com")!.state, "needs_code");
});

test("an ended sign-in is said ten minutes from when it ended, read meanwhile or not", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_1", runtime: "codex" });
  const ended = a.at;
  a.jobs.get("login-1")!.state = "done";
  a.pendings.get("login-1")!.created = "lin-example-com";
  a.emit();
  // Read only nine minutes later: still said as done, and gone at ten minutes from its end, not from that read.
  a.at = ended + 9 * 60_000;
  assert.equal(logins.said()!.state, "done");
  a.at = ended + POOL_LOGIN_KEPT_MS + 1;
  assert.equal(logins.said(), null);
});

test("a sign-in started while the station left the pool's role and came back is ended, a config of the role before never taken", async () => {
  const a = new FakeAccounts();
  let gen = 0;
  const deps = { ...a.deps(), leftGen: () => gen };
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const newLogin = deps.newLogin;
  deps.newLogin = async (input) => {
    await held;
    return newLogin(input);
  };
  const logins = new PoolLogins(deps);
  const starting = logins.start({ id: "plg_1", runtime: "claude" });
  await new Promise((r) => setImmediate(r));
  // Out of the pool's role and back while the accounts were still starting it.
  a.pool = false;
  gen++;
  a.pool = true;
  release();
  await assert.rejects(starting, refused(409, POOL_NOT_POOL));
  assert.deepEqual([a.dropped, logins.said()], [["login-1"], null], "what started meanwhile dropped, nothing under way");
  // A config put before the role left is not taken after it.
  await logins.configured({ id: "plg_2", action: "run", runtime: "codex" }, gen - 1);
  assert.equal(a.started.length, 1, "nothing started of the role before");
  // One under way when a put says the role was left since (a pool again): ended.
  await logins.start({ id: "plg_3", runtime: "codex" });
  a.jobs.get("login-2")!.state = "needs_code";
  gen++;
  await logins.configured(undefined, gen);
  assert.equal(logins.said()!.state, "cancelled");
});

test("every id ended within ten minutes stays answerable, past as many none started; said again after a restart and as it is asked again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-window-"));
  const a = new FakeAccounts();
  a.file = join(dir, "pool-logins.json");
  const logins = new PoolLogins(a.deps());
  // Seventeen ended one second apart, the first asked again at the seventeenth second: answered, nothing started.
  for (let i = 1; i <= 17; i++) {
    await logins.start({ id: `plg_${i}`, runtime: "codex" });
    a.jobs.get(`login-${i}`)!.state = "failed";
    await logins.get(`plg_${i}`);
    a.at += 1000;
  }
  assert.equal(a.started.length, 17);
  assert.equal((await logins.start({ id: "plg_1", runtime: "codex" })).state, "failed");
  assert.equal(a.started.length, 17, "the first never started again");
  // Asked again with nothing under way: said again in the state as the one last ended.
  assert.equal(logins.said()!.id, "plg_1");
  await logins.close();
  // A station started again says the newest ended one at once, and answers a cancel or a run of an older one with it.
  const b = new FakeAccounts();
  b.file = a.file;
  b.at = a.at;
  const restarted = new PoolLogins(b.deps());
  await restarted.get("plg_17");
  assert.equal(restarted.said()!.id, "plg_17", "said after a restart");
  await restarted.configured({ id: "plg_5", action: "run", runtime: "codex" });
  assert.deepEqual([restarted.said()!.id, restarted.said()!.state, b.started.length], ["plg_5", "failed", 0]);
  await restarted.configured({ id: "plg_6", action: "cancel" });
  assert.equal(restarted.said()!.id, "plg_6");
  rmSync(dir, { recursive: true, force: true });
});

test("past POOL_LOGIN_RECENT_MOST ended within ten minutes a new id is refused, never one of them forgotten", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  for (let i = 0; i < 1024; i++) {
    await logins.start({ id: `p${i}`, runtime: "codex" });
    a.jobs.get(`login-${i + 1}`)!.state = "failed";
    logins.said();
  }
  await assert.rejects(logins.start({ id: "p-new", runtime: "codex" }), refused(429));
  assert.equal((await logins.get("p0")).state, "failed", "the first still answered");
  a.at += POOL_LOGIN_KEPT_MS + 1;
  assert.equal((await logins.start({ id: "p-new", runtime: "codex" })).state, "starting", "taken once they are ten minutes old");
});

/// pool-logins.json as both stations write and read it (Pion `pool_end`, host_sessions pool_logins_test.pion holds the same).
const RECENT_FILE = `{"recent":[{"id":"plg_x","runtime":"codex","profile_id":"lin-example-com","state":"done","error":null,"started_at":1000,"expires_at":901000,"code_seq_applied":2,"ended_at":5000}]}\n`;

test("the ended ones are written as the Pion station writes them and read as it reads them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-file-"));
  const a = new FakeAccounts();
  a.file = join(dir, "pool-logins.json");
  a.at = 1000;
  const logins = new PoolLogins(a.deps());
  await logins.start({ id: "plg_x", runtime: "codex" });
  a.jobs.get("login-1")!.state = "needs_code";
  await logins.code("plg_x", "c", 2);
  a.at = 5000;
  a.jobs.get("login-1")!.state = "done";
  a.pendings.get("login-1")!.created = "lin-example-com";
  await logins.get("plg_x");
  await logins.close();
  assert.equal(readFileSync(a.file, "utf8"), RECENT_FILE);
  const b = new FakeAccounts();
  b.file = join(dir, "from-pion.json");
  writeFileSync(b.file, RECENT_FILE);
  b.at = 6000;
  const read = await new PoolLogins(b.deps()).get("plg_x");
  assert.deepEqual(read, { id: "plg_x", runtime: "codex", profile_id: "lin-example-com", state: "done", url: null, user_code: null, error: null, started_at: 1000, expires_at: 901000, code_seq_applied: 2, browser_available: false, browser_open: false });
  rmSync(dir, { recursive: true, force: true });
});

// ── through a real station's accounts and status socket ──

const POOL_STATION = "a".repeat(64);
function poolCloud(): Cloud {
  return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return { station: POOL_STATION, workspace: "pool-ws", workspace_name: "Pool", origin: "https://cloud.example", peers: [{ id: POOL_STATION, name: "pool" }], revocations: [], joined: [] } as any;
    },
    membershipToken: null,
    listen() {
      return () => {};
    },
  })) as Cloud;
}

function onSocket(path: string, method: string, url: string, body?: string): Promise<{ status: number; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: path, method, path: url, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (b) => (text += b));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, json: text.startsWith("{") ? JSON.parse(text) : text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/// A stand-in `claude auth login`: prints its PKCE verifier and its link, takes the pasted code, prints a would-be token
/// where a code is wrong, and writes its credentials (made up) once the right one is in.
const fakeClaude = () => `#!/bin/sh
echo "Opening browser to sign in…"
echo "debug: code_verifier=${VERIFIER}"
echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y&code_challenge=public-challenge"
printf "Paste code here if prompted > "
while read code; do
  if [ "$code" = "good-code#y" ]; then
    dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; mkdir -p "$dir"
    printf '{"claudeAiOauth":{"accessToken":"${ACCESS}","refreshToken":"${REFRESH}","expiresAt":9999999999999}}' > "$dir/.credentials.json"
    echo "Login successful"; exit 0
  fi
  echo "OAuth error: invalid code refresh_token=${REFRESH}"; exit 1
done
exit 1
`;

test("a pool station's console signs a new account in on its status socket, and nothing it says is a credential", { skip: WINDOWS ? "a POSIX stand-in CLI" : false }, async () => {
  const dir = temp("pool-login");
  script(join(dir, "claude"), fakeClaude());
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
  mkdirSync(join(dir, "agent", "skills"), { recursive: true });
  const config = new ConfigFile(dir);
  config.check = checkConfig;
  const { Store } = await import("../src/store/store.ts");
  const store = Store.open(":memory:", null);
  const accounts = new Accounts({
    data: dir, store, config, machine: null, checkOnStart: false,
    loginCommands: { claude: exe(join(dir, "claude")), codex: "codex" },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const viewer = { sub: "monoid-machine", email: "monoid-machine@localhost", name: "Monoid Machine", role: "owner", workspace: "", device: "status.sock" };
  const sharing = new Sharing({
    data: dir, config, cloud: poolCloud(), ask: async () => { throw new Error("no peers here"); }, agentHome: () => join(dir, "agent"), env: {},
    claudeToken: async () => { throw new Error("nothing is lent here"); }, codexRenewRunning: async () => false,
    status: async () => ({ check: null, quota: null }), changed: () => {},
    poolLogins: {
      newLogin: (input) => accounts.newLogin(input, viewer, undefined, true),
      startLogin: (id) => accounts.startLogin(id, viewer, undefined, true),
      dropLogin: (key) => accounts.dropLogin(key),
      cancel: (key) => accounts.logins.cancel(key),
      job: (key) => accounts.logins.get(key),
      pending: (key) => accounts.pendingOf(key),
      submitCode: (key, code) => accounts.logins.submitCode(key, code),
      changes: (f) => {
        const a = accounts.logins.changes(f);
        const b = accounts.onChange(f);
        return () => { a(); b(); };
      },
    },
  });
  accounts.start();
  const member = { sub: "u-1", email: "lin@example.com", name: "Lin", role: "owner", workspace: "pool-ws", device: "d-1" };
  const fibers = new Fibers("pool-login-status", testClock().clock);
  const sock = join(mkdtempSync(join(tmpdir(), "pool-login-sock-")), "status.sock");
  const status = () => statusOf({ version: "0.1.9", cloud: null, reached: true, running: [], processes: new Map(), waiting: [] });
  const s = statusServer(status, () => () => {}, fibers, () => ({ state: () => sharing.poolState(), put: (c) => sharing.putPoolConfig(c), logins: sharing.poolLogins }));
  await new Promise<void>((resolve) => s.server.listen(sock, resolve));
  const said: string[] = [];
  const ask = async (method: string, url: string, body?: unknown) => {
    const r = await onSocket(sock, method, url, body === undefined ? undefined : JSON.stringify(body));
    said.push(r.text);
    return r;
  };
  const waitState = (key: string, state: LoginState) => upon((wake) => accounts.logins.changes(wake), () => accounts.logins.get(key)?.state === state, `${key} ${state}`);
  try {
    // Off a pool: every request refused alike, its body not read.
    for (const [m, u, b] of [["POST", "/v1/pool/logins", { id: "plg_1", runtime: "claude" }], ["GET", "/v1/pool/logins/plg_1"], ["POST", "/v1/pool/logins/plg_1/code", "{not json"], ["DELETE", "/v1/pool/logins/plg_1"]] as const) {
      const r = await ask(m, u, b);
      assert.deepEqual([r.status, r.json.error], [409, POOL_NOT_POOL], `${m} ${u}`);
    }
    assert.equal((await ask("GET", "/v1/pool/state")).json.login, null);
    assert.equal((await ask("PUT", "/v1/pool/config", { revision: 1, role: "pool", leases: [] })).status, 200);
    const idle = (await ask("GET", "/v1/pool/state")).json;
    assert.equal(idle.login, null);
    assert.equal(idle.browser_supported, true);
    // Asked of its shape.
    assert.equal((await ask("POST", "/v1/pool/logins", { id: "plg_1", runtime: "claude", refresh_token: REFRESH })).status, 400);
    assert.equal((await ask("POST", "/v1/pool/logins", { id: "plg_1", runtime: "grok" })).status, 400);
    const started = await ask("POST", "/v1/pool/logins", { id: "plg_1", runtime: "claude" });
    assert.equal(started.status, 200);
    assert.deepEqual(Object.keys(started.json), SNAPSHOT_KEYS);
    const key = [...accounts.loginsView()].map((l: any) => l.id).find((id: string) => accounts.hasPending(id))!;
    await waitState(key, "needs_code");
    const waiting = await ask("GET", "/v1/pool/logins/plg_1");
    assert.equal(waiting.json.state, "needs_code");
    assert.match(waiting.json.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
    assert.equal((await ask("GET", "/v1/pool/logins/plg_9")).status, 404);
    // A member of the workspace is never shown the console's sign-in (its link, its device code); the machine is.
    assert.equal(accounts.loginsView(member).length, 0);
    assert.equal(accounts.loginsView().length, 1);
    // A request too large is answered 413, read whole first so the asker hears it.
    const large = await onSocket(sock, "POST", "/v1/pool/logins/plg_1/code", JSON.stringify({ code: "x".repeat(20 << 10) }));
    assert.equal(large.status, 413);
    const busy = await ask("POST", "/v1/pool/logins", { id: "plg_2", runtime: "claude" });
    assert.deepEqual([busy.status, busy.json.error, busy.json.login.id], [409, POOL_LOGIN_BUSY, "plg_1"]);
    // A code Claude's own check refuses (no `#`): counted, said, the sign-in still waiting for the next.
    const half = await ask("POST", "/v1/pool/logins/plg_1/code", { code: "good-code", seq: 1 });
    assert.deepEqual([half.status, half.json.login.state, half.json.login.code_seq_applied], [400, "needs_code", 1]);
    assert.equal((await ask("POST", "/v1/pool/logins/plg_1/code", { code: "good-code", seq: 1 })).json.code_seq_applied, 1, "the same seq again answered as it stands");
    // The code the browser showed, through the config the console puts: the sign-in done, the profile made.
    const put = await ask("PUT", "/v1/pool/config", { revision: 2, role: "pool", leases: [], login: { id: "plg_1", action: "run", runtime: "claude", code: "good-code#y", code_seq: 2 } });
    assert.equal(put.status, 200);
    assert.equal(put.json.login.code_seq_applied, 2);
    const made = await upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[0], "the profile made");
    // (the profile is the sign-in's once its save went through: a few turns after config.json changed)
    while (accounts.pendingOf(key)?.created !== made.id) await new Promise((r) => setImmediate(r));
    // (its end said once it is written: the login's own read waits for that write)
    assert.equal((await ask("GET", "/v1/pool/logins/plg_1")).json.state, "done");
    const done = (await ask("GET", "/v1/pool/state")).json;
    assert.equal(done.login.state, "done");
    assert.deepEqual([done.login.id, done.login.profile_id, done.login.url], ["plg_1", made.id, null]);
    assert.ok(done.accounts.some((acc: any) => acc.profile_id === made.id), "the new account in the pool's accounts at once");
    assert.ok(existsSync(join(dir, made.home, ".credentials.json")) || existsSync(join(dir, made.home, ".claude", ".credentials.json")), "its credentials stay in its home");
    // Put again as it stands: nothing typed in again, nothing started.
    await ask("PUT", "/v1/pool/config", { revision: 2, role: "pool", leases: [], login: { id: "plg_1", action: "run", runtime: "claude", code: "good-code#y", code_seq: 2 } });
    assert.equal((config.raw().profiles ?? []).length, 1);
    // Signed in again, then a bad code: its error redacted; then the station out of the pool's role ends it.
    const again = await ask("POST", "/v1/pool/logins", { id: "plg_3", profile_id: made.id });
    assert.deepEqual([again.status, again.json.profile_id], [200, made.id]);
    await waitState(made.id, "needs_code");
    assert.equal(accounts.profilesView(member).find((p: any) => p.id === made.id)!.login, null, "nor its profile's sign-in for the console");
    assert.equal(accounts.profilesView().find((p: any) => p.id === made.id)!.login.state, "needs_code");
    // Through a member's own routes: never read, cancelled or given a code.
    const r = accountRoutes({ accounts, sharing, overview: () => ({}) } as any);
    const asMember = async (method: string, path: string, body?: unknown) => {
      const route = r.find((x: any) => x.method === method && x.pattern.test(path))!;
      const answer: any = await route.handle({ method, path, viewer: member, lang: "en", headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), query: [] } as any, path.match(route.pattern)!.slice(1));
      return { status: answer.status, body: JSON.parse(String(answer.body)) };
    };
    assert.deepEqual(await asMember("GET", `/profiles/${made.id}/login`), { status: 200, body: { job: null } });
    assert.deepEqual(await asMember("DELETE", `/profiles/${made.id}/login`), { status: 200, body: { job: null } });
    assert.equal(accounts.logins.get(made.id)!.state, "needs_code", "not cancelled by the member");
    assert.equal((await asMember("POST", `/profiles/${made.id}/login-code`, { code: "good-code#y" })).status, 400);
    assert.equal(accounts.logins.get(made.id)!.state, "needs_code", "no code typed in for the member");
    await ask("POST", "/v1/pool/logins/plg_3/code", { code: "wrong#y", seq: 1 });
    await waitState(made.id, "failed");
    const failed = (await ask("GET", "/v1/pool/logins/plg_3")).json;
    assert.deepEqual([failed.state, failed.error], ["failed", POOL_LOGIN_WORDS.failed], "the command's words never said");
    const third = await ask("POST", "/v1/pool/logins", { id: "plg_4", runtime: "claude" });
    const key4 = [...accounts.loginsView()].map((l: any) => l.id).find((id: string) => id !== key && accounts.hasPending(id))!;
    await waitState(key4, "needs_code");
    assert.equal((await asMember("POST", `/logins/${key4}/code`, { code: "good-code#y" })).status, 404, "a new account's either");
    assert.equal((await asMember("DELETE", `/logins/${key4}`)).status, 404);
    assert.equal(third.status, 200);
    await ask("PUT", "/v1/pool/config", { revision: 3, role: "none", leases: [] });
    assert.equal(accounts.logins.get(key4)?.state ?? "cancelled", "cancelled");
    assert.equal(accounts.hasPending(key4), false, "its sign-in dropped with its home");
    assert.equal((await ask("GET", "/v1/pool/state")).json.login.state, "cancelled");
    // Nothing said on the socket was ever a credential, a verifier or the command's output.
    const all = said.join("\n");
    for (const secret of [ACCESS, REFRESH, VERIFIER, "sk-ant", "refreshToken", "accessToken", "Paste code here"]) assert.ok(!all.includes(secret), `said ${secret}`);
  } finally {
    s.close();
    await fibers.close();
    await sharing.close();
    await accounts.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new account whose profile is not saved has its home removed", { skip: WINDOWS ? "a POSIX stand-in CLI" : false }, async () => {
  const dir = temp("pool-login-save");
  script(join(dir, "claude"), fakeClaude());
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
  const config = new ConfigFile(dir);
  // (config.json refuses a profile: the save fails)
  config.check = (raw: any, ...rest: any[]) => {
    if ((raw?.profiles ?? []).length > 0) throw new Error("profiles are refused here");
    return (checkConfig as any)(raw, ...rest);
  };
  const { Store } = await import("../src/store/store.ts");
  const store = Store.open(":memory:", null);
  const accounts = new Accounts({
    data: dir, store, config, machine: null, checkOnStart: false,
    loginCommands: { claude: exe(join(dir, "claude")), codex: "codex" },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  accounts.start();
  try {
    const { id } = await accounts.newLogin({ runtime: "claude" }, { email: "lin@example.com" } as never, "en", true);
    const home = join(dir, "homes", id);
    await upon((wake) => accounts.logins.changes(wake), () => accounts.logins.get(id)?.state === "needs_code", "needs code");
    await accounts.logins.submitCode(id, "good-code#y", "en");
    await upon((wake) => accounts.onChange(wake), () => typeof accounts.pendingOf(id)?.error === "string", "save failed");
    // (its removal a few turns after the failure is said)
    for (let i = 0; i < 1000 && existsSync(home); i++) await new Promise((r) => setImmediate(r));
    assert.equal(existsSync(home), false);
    assert.deepEqual(readdirSync(join(dir, "homes")), [], "nor where it was moved to");
    assert.equal((config.raw().profiles ?? []).length, 0);
  } finally {
    await accounts.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pool's state keeps within its budget with a sign-in said, the sign-in always kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-budget-"));
  const long = (n: number) => "x".repeat(n);
  const profiles = Array.from({ length: 512 }, (_, i) => ({ id: `claude-${i}`, name: long(200), runtime: "claude", access: { kind: "subscription" }, home: `homes/claude-${i}`, env: {} }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles }));
  mkdirSync(join(dir, "agent", "skills"), { recursive: true });
  const config = new ConfigFile(dir);
  const a = new FakeAccounts();
  const sharing = new Sharing({
    data: dir, config, cloud: poolCloud(), ask: async () => { throw new Error("no peers here"); }, agentHome: () => join(dir, "agent"), env: {},
    claudeToken: async () => { throw new Error("nothing is lent here"); }, codexRenewRunning: async () => false,
    status: async () => ({ check: null, quota: null }), changed: () => {},
    poolHealth: () => ({ check: { state: "failed", detail: long(500) }, quota: null }),
    poolLogins: a.deps(),
  });
  try {
    await sharing.putPoolConfig({ revision: 1, role: "pool", leases: [], trusted_hosts: [] });
    await sharing.poolLogins!.start({ id: "plg_1", runtime: "claude" });
    Object.assign(a.jobs.get("login-1")!, { state: "needs_code", url: `https://claude.com/cai/oauth/authorize?state=${long(4000)}`, error: null });
    const st = await sharing.poolState();
    assert.ok(Buffer.byteLength(JSON.stringify(st)) <= POOL_STATE_BUDGET, `${Buffer.byteLength(JSON.stringify(st))} bytes`);
    assert.equal(st.accounts[0].check_text, null, "over its budget before: cut down");
    assert.equal(st.accounts.length, 512, "every account kept");
    assert.equal(st.login.id, "plg_1");
    assert.equal(st.login.url.length > 4000, true, "its link whole");
  } finally {
    await sharing.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/// A gate a step waits at: `entered` once it is there, `release` lets it on.
function gate() {
  let release!: () => void;
  let entered!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (entered = r));
  return { open, reached, release, entered };
}

test("a device sign-in writing what it signed in with is never cancelled under it; a start that lost its run gets its own run cancelled", async () => {
  const dir = temp("pool-login-device");
  const logins = new LoginManager(dir);
  const device = { deviceCode: "dc", userCode: "WDJB-MJHT", url: "https://github.com/login/device", expiresInMs: 600_000, intervalMs: 0 };
  const token = { access: "made-up", refresh: "", expiresInMs: 3_600_000, org: null };
  const sign = (steps: Record<string, unknown>) => (logins as any).deviceSignIn({ id: "cp", home: join(dir, "homes", "cp"), pool: true }, "copilot", "en", steps) as Promise<LoginJob>;
  try {
    // Writing its token: a cancel refused, the job verifying, then done once written.
    const writing = gate();
    await sign({ start: async () => device, ask: async () => ({ token }), keep: async () => async () => { writing.entered(); await writing.open; } });
    await writing.reached;
    assert.equal(logins.cancel("cp"), false);
    assert.equal(logins.get("cp")!.state, "verifying");
    writing.release();
    await upon((wake) => logins.changes(wake), () => logins.get("cp")?.state === "done", "done");
    // Two starts at once: the one whose run was taken while it started answers its own run, cancelled, never the other's.
    const starting = gate();
    const first = sign({ start: async () => { starting.entered(); await starting.open; return device; }, ask: async () => ({ pending: true, slowDown: false }), keep: async () => () => {} });
    await starting.reached;
    const second = await sign({ start: async () => device, ask: async () => ({ pending: true, slowDown: false }), keep: async () => () => {} });
    starting.release();
    const lost = await first;
    assert.deepEqual([lost.state, lost.run === second.run, logins.get("cp")!.run], ["cancelled", false, second.run]);
  } finally {
    await logins.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new account's profile being made is never dropped under it: the pool's cancel and takeover wait, a member's token profile leaves it, a failed save leaves no home", { skip: WINDOWS ? "a POSIX stand-in CLI" : false }, async () => {
  const dir = temp("pool-login-commit");
  script(join(dir, "claude"), fakeClaude());
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
  const config = new ConfigFile(dir);
  let refuse = false;
  config.check = (raw: any, ...rest: any[]) => {
    if (refuse && (raw?.profiles ?? []).length > 2) throw new Error("profiles are refused here");
    return (checkConfig as any)(raw, ...rest);
  };
  const { Store } = await import("../src/store/store.ts");
  const store = Store.open(":memory:", null);
  const accounts = new Accounts({
    data: dir, store, config, machine: null, checkOnStart: false,
    loginCommands: { claude: exe(join(dir, "claude")), codex: "codex" },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  accounts.start();
  const viewer = { sub: "monoid-machine", email: "monoid-machine@localhost", name: "Monoid Machine", role: "owner", workspace: "", device: "status.sock" };
  const member = { sub: "u-1", email: "lin@example.com", name: "Lin", role: "owner", workspace: "pool-ws", device: "d-1" };
  let now = 0;
  const logins = new PoolLogins({
    isPool: () => true, now: () => now, profile: (id) => (config.raw().profiles ?? []).find((p: any) => p.id === id),
    newLogin: (input) => accounts.newLogin(input, viewer, undefined, true),
    startLogin: (id) => accounts.startLogin(id, viewer, undefined, true),
    dropLogin: (key) => accounts.dropLogin(key),
    cancel: (key) => accounts.logins.cancel(key),
    job: (key) => accounts.logins.get(key),
    pending: (key) => accounts.pendingOf(key),
    submitCode: (key, code) => accounts.logins.submitCode(key, code),
  });
  const keyOf = () => [...accounts.loginsView()].map((l: any) => l.id).find((id: string) => accounts.hasPending(id) && accounts.pendingOf(id)!.created === null && accounts.pendingOf(id)!.error === null)!;
  const save = (accounts as any).save.bind(accounts);
  const held = (g: ReturnType<typeof gate>) => async (...args: unknown[]) => {
    g.entered();
    await g.open;
    return save(...args);
  };
  try {
    await logins.start({ id: "plg_1", runtime: "claude" });
    const key = keyOf();
    await upon((wake) => accounts.logins.changes(wake), () => accounts.logins.get(key)?.state === "needs_code", "needs code");
    // A member's Claude token profile naming the console's sign-in: made, the console's sign-in left as it is.
    (accounts as any).claudeTokenGiven = async () => ACCESS;
    const byToken = await accounts.newClaudeTokenProfile({ token: "pasted", login: key }, member as never, "en");
    assert.deepEqual([accounts.hasPending(key), accounts.logins.get(key)?.state], [true, "needs_code"]);
    // Its profile being made: the pool's cancel answers it as it stands, a takeover once it is past its deadline is busy.
    const making = gate();
    (accounts as any).save = held(making);
    await logins.code("plg_1", "good-code#y", 1);
    await making.reached;
    assert.equal((await logins.cancel("plg_1"))!.state, "verifying");
    assert.equal(await accounts.dropLogin(key), false, "a member's drop refused too");
    now = (await logins.get("plg_1")).expires_at + 1;
    await assert.rejects(logins.start({ id: "plg_2", runtime: "claude" }), (e: unknown) => refused(409, POOL_LOGIN_BUSY)(e) && (e as PoolLoginRefused).login?.id === "plg_1");
    making.release();
    while (accounts.pendingOf(key)?.created === null) await new Promise((r) => setImmediate(r));
    const made = accounts.pendingOf(key)!.created!;
    assert.deepEqual([(await logins.get("plg_1")).state, (await logins.get("plg_1")).profile_id], ["done", made]);
    // A save that fails while a cancel is asked: refused, then no profile and no home of it anywhere.
    refuse = true;
    await logins.start({ id: "plg_3", runtime: "claude" });
    const key3 = keyOf();
    await upon((wake) => accounts.logins.changes(wake), () => accounts.logins.get(key3)?.state === "needs_code", "needs code");
    const failing = gate();
    (accounts as any).save = held(failing);
    await logins.code("plg_3", "good-code#y", 1);
    await failing.reached;
    assert.equal((await logins.cancel("plg_3"))!.state, "verifying");
    failing.release();
    await upon((wake) => accounts.onChange(wake), () => typeof accounts.pendingOf(key3)?.error === "string", "save failed");
    assert.deepEqual([(await logins.get("plg_3")).state, (await logins.get("plg_3")).error], ["failed", POOL_LOGIN_WORDS.saveFailed]);
    const homes = () => readdirSync(join(dir, "homes")).filter((n) => !n.startsWith("."));
    for (let i = 0; i < 1000 && homes().length > 2; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(homes().sort(), [byToken, made].sort(), "only the profiles made have homes");
    assert.equal((config.raw().profiles ?? []).length, 2);
  } finally {
    await logins.close();
    await accounts.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a config's run taken while the station was no pool never starts once it is one again", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  // (queued as no pool, acted on once the station is a pool again)
  await logins.configured({ id: "plg_1", action: "run", runtime: "claude" }, 0, false);
  assert.equal(a.started.length, 0);
  assert.deepEqual([logins.said()!.state, logins.said()!.error], ["failed", POOL_NOT_POOL]);
  assert.equal((await logins.start({ id: "plg_2", runtime: "claude" })).state, "starting", "its refusal takes no one's place");
});

test("with POOL_LOGIN_RECENT_MOST ended a refusal is said, never kept: the first ended still answered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-full-"));
  const a = new FakeAccounts();
  a.file = join(dir, POOL_LOGINS_FILE);
  const logins = new PoolLogins(a.deps());
  for (let i = 0; i < 1024; i++) {
    await logins.start({ id: `p${i}`, runtime: "codex" });
    a.jobs.get(`login-${i + 1}`)!.state = "failed";
    logins.said();
  }
  await logins.configured({ id: "p-new", action: "run", runtime: "codex" });
  assert.deepEqual([logins.said()!.id, logins.said()!.state], ["p-new", "failed"]);
  await logins.configured(undefined, 0, false);
  assert.equal((await logins.get("p0")).state, "failed", "the first still answered");
  assert.equal((await logins.get("p1023")).state, "failed");
  const kept = JSON.parse(readFileSync(a.file, "utf8")).recent.map((r: any) => r.id);
  assert.deepEqual([kept.length, kept[0], kept.includes("p-new")], [1024, "p0", false], "a refusal is not one of the kept");
  await logins.close();
  rmSync(dir, { recursive: true, force: true });
});

test("an end not written is never said: every answer is 503 until it is, then said, across a restart too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-unwritten-"));
  mkdirSync(join(dir, "agent", "skills"), { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
  const blocked = join(dir, "share", POOL_LOGINS_FILE);
  const config = new ConfigFile(dir);
  const sharingOf = (a: FakeAccounts) => new Sharing({
    data: dir, config, cloud: poolCloud(), ask: async () => { throw new Error("no peers here"); }, agentHome: () => join(dir, "agent"), env: {},
    claudeToken: async () => { throw new Error("nothing is lent here"); }, codexRenewRunning: async () => false,
    status: async () => ({ check: null, quota: null }), changed: () => {},
    poolLogins: a.deps(),
  });
  const a = new FakeAccounts();
  let sharing = sharingOf(a);
  const fibers = new Fibers("pool-login-unwritten", testClock().clock);
  const sock = join(mkdtempSync(join(tmpdir(), "pool-login-sock-")), "status.sock");
  const status = () => statusOf({ version: "0.1.9", cloud: null, reached: true, running: [], processes: new Map(), waiting: [] });
  const s = statusServer(status, () => () => {}, fibers, () => ({ state: () => sharing.poolState(), put: (c) => sharing.putPoolConfig(c), logins: sharing.poolLogins }));
  await new Promise<void>((resolve) => s.server.listen(sock, resolve));
  const ask = (method: string, url: string, body?: unknown) => onSocket(sock, method, url, body === undefined ? undefined : JSON.stringify(body));
  const unwritten = POOL_LOGIN_UNWRITTEN;
  try {
    assert.equal((await ask("PUT", "/v1/pool/config", { revision: 1, role: "pool", leases: [] })).status, 200);
    assert.equal((await ask("POST", "/v1/pool/logins", { id: "plg_1", runtime: "codex" })).status, 200);
    a.jobs.get("login-1")!.state = "needs_code";
    // (where the file goes, once it was read, a directory with something in it: every write fails until it is gone)
    mkdirSync(join(blocked, "x"), { recursive: true });
    // Its cancel not written: 503, never said cancelled, by any read.
    for (const [m, u, b] of [["DELETE", "/v1/pool/logins/plg_1"], ["GET", "/v1/pool/logins/plg_1"], ["PUT", "/v1/pool/config", { revision: 2, role: "pool", leases: [], login: { id: "plg_1", action: "cancel" } }]] as const) {
      const r = await ask(m, u, b);
      assert.deepEqual([r.status, r.json.error], [503, unwritten], `${m} ${u}`);
    }
    assert.equal((await ask("GET", "/v1/pool/state")).json.login.state, "verifying", "the state says no end not written");
    // Nothing new starts meanwhile, nor is a code typed in: 503 before anything is done.
    const started = a.started.length;
    for (const [m, u, b] of [["POST", "/v1/pool/logins", { id: "plg_2", runtime: "claude" }], ["POST", "/v1/pool/logins/plg_1/code", { code: "c#y", seq: 1 }], ["PUT", "/v1/pool/config", { revision: 3, role: "pool", leases: [], login: { id: "plg_3", action: "run", runtime: "claude" } }]] as const) {
      const r = await ask(m, u, b);
      assert.deepEqual([r.status, r.json.error], [503, unwritten], `${m} ${u}`);
    }
    assert.deepEqual([a.started.length, a.submitted.length], [started, 0], "no sign-in started, no code typed in");
    // Writable again: asked again, the end written and said.
    rmSync(blocked, { recursive: true, force: true });
    const again = await ask("DELETE", "/v1/pool/logins/plg_1");
    assert.deepEqual([again.status, again.json.login.state], [200, "cancelled"]);
    assert.equal((await ask("GET", "/v1/pool/state")).json.login.state, "cancelled");
    assert.equal(JSON.parse(readFileSync(blocked, "utf8")).recent[0].state, "cancelled");
    // A station started again reads it back and says it.
    await sharing.close();
    sharing = sharingOf(new FakeAccounts());
    const back = await ask("GET", "/v1/pool/logins/plg_1");
    assert.deepEqual([back.status, back.json.state], [200, "cancelled"]);
    assert.equal(sharing.poolLogins!.said()!.id, "plg_1");
  } finally {
    s.server.close();
    await sharing.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a profile's start whose run another start took meanwhile is refused as replaced, never followed", async () => {
  for (const how of ["replaced", "cancelled"] as const) {
    const a = new FakeAccounts();
    a.profiles = [{ id: "lin-example-com", runtime: "claude", access: { kind: "subscription" } }];
    const deps = a.deps();
    deps.startLogin = async (id) => {
      const mine = a.job(id, "starting");
      // (a person's start in its place before this one's answer came back, or this one cancelled meanwhile)
      if (how === "replaced") a.job(id, "needs_code");
      return how === "cancelled" ? { ...mine, state: "cancelled" } : mine;
    };
    const logins = new PoolLogins(deps);
    await assert.rejects(logins.start({ id: "p1", profile_id: "lin-example-com" }), refused(409, POOL_LOGIN_WORDS.replaced), how);
    assert.equal(logins.said(), null, `${how}: nothing followed`);
    assert.equal(a.cancelled.length, 0, `${how}: the other run never touched`);
  }
});

test("ended ones that cannot be read are read again, never written over, and nothing starts until they are; one not JSON is set aside", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-login-unread-"));
  const a = new FakeAccounts();
  a.file = join(dir, POOL_LOGINS_FILE);
  mkdirSync(join(a.file, "x"), { recursive: true });
  const logins = new PoolLogins(a.deps());
  await assert.rejects(logins.start({ id: "plg_1", runtime: "claude" }), refused(503, POOL_LOGIN_UNWRITTEN));
  await assert.rejects(logins.get("plg_x"), refused(503, POOL_LOGIN_UNWRITTEN));
  await assert.rejects(logins.configured({ id: "plg_2", action: "run", runtime: "claude" }), refused(503, POOL_LOGIN_UNWRITTEN));
  assert.equal(a.started.length, 0, "nothing started");
  assert.deepEqual(readdirSync(a.file), ["x"], "never written over");
  // Readable again: read, the newest said again, a new id started.
  rmSync(a.file, { recursive: true, force: true });
  writeFileSync(a.file, `{"recent":[{"id":"plg_x","runtime":"codex","profile_id":"lin-example-com","state":"done","error":null,"started_at":${a.at},"expires_at":${a.at},"code_seq_applied":0,"ended_at":${a.at}}]}\n`);
  assert.equal((await logins.get("plg_x")).profile_id, "lin-example-com");
  assert.equal(logins.said()!.id, "plg_x");
  assert.equal((await logins.start({ id: "plg_1", runtime: "claude" })).state, "starting");
  await logins.close();
  // Not JSON: set aside, taken as none.
  writeFileSync(a.file, "not json");
  const b = new FakeAccounts();
  b.file = a.file;
  const fresh = new PoolLogins(b.deps());
  assert.equal((await fresh.start({ id: "plg_9", runtime: "claude" })).state, "starting");
  assert.equal(readFileSync(`${a.file}.corrupt`, "utf8"), "not json");
  await fresh.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a device sign-in writing its token is neither replaced nor timed out under it", async () => {
  const dir = temp("pool-login-device-clock");
  const t = testClock();
  const logins = new LoginManager(dir, undefined, undefined, t.clock);
  const device = { deviceCode: "dc", userCode: "WDJB-MJHT", url: "https://github.com/login/device", expiresInMs: 60_000, intervalMs: 0 };
  const token = { access: "made-up", refresh: "", expiresInMs: 3_600_000, org: null };
  const sign = (steps: Record<string, unknown>) => (logins as any).deviceSignIn({ id: "cp", home: join(dir, "homes", "cp"), pool: true }, "copilot", "en", steps) as Promise<LoginJob>;
  try {
    const writing = gate();
    const mine = await sign({ start: async () => device, ask: async () => ({ token }), keep: async () => async () => { writing.entered(); await writing.open; } });
    await t.begun(2);
    await t.adjust(0);
    await writing.reached;
    // Its deadline passes while it writes: not failed.
    await t.adjust(60_001);
    assert.deepEqual([logins.get("cp")!.state, logins.get("cp")!.run], ["verifying", mine.run]);
    // Signed in again meanwhile: refused (409), the one writing kept.
    await assert.rejects(sign({ start: async () => device, ask: async () => ({ pending: true, slowDown: false }), keep: async () => () => {} }), (e: unknown) => e instanceof LoginCommitting && (e as LoginCommitting).status === 409);
    assert.equal(logins.get("cp")!.run, mine.run);
    writing.release();
    await upon((wake) => logins.changes(wake), () => logins.get("cp")?.state === "done", "done");
  } finally {
    await logins.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a profile whose own sign-in is writing is busy for the pool; a role left while the one past its deadline was ended starts nothing", async () => {
  const a = new FakeAccounts();
  a.profiles = [{ id: "lin-example-com", runtime: "claude", access: { kind: "subscription" } }];
  const deps = a.deps();
  deps.startLogin = async () => { throw new LoginCommitting(); };
  const logins = new PoolLogins(deps);
  await assert.rejects(logins.start({ id: "p1", profile_id: "lin-example-com" }), refused(409, POOL_LOGIN_BUSY));
  assert.equal(logins.said(), null, "nothing followed");
  // One past its deadline ended for another, the station leaving the pool's role as it is ended: nothing started.
  const b = new FakeAccounts();
  let gen = 0;
  const bd = { ...b.deps(), leftGen: () => gen };
  const cancel = bd.cancel;
  const drop = bd.dropLogin;
  bd.dropLogin = async (key) => {
    gen++;
    return drop(key);
  };
  bd.cancel = cancel;
  const bl = new PoolLogins(bd);
  await bl.start({ id: "plg_old", runtime: "codex" });
  b.jobs.get("login-1")!.state = "needs_code";
  b.at += 16 * 60_000;
  await assert.rejects(bl.start({ id: "plg_new", runtime: "codex" }), refused(409, POOL_NOT_POOL));
  assert.equal(b.started.length, 1, "nothing started after the role was left");
});

test("an id refused while POOL_LOGIN_RECENT_MOST had ended starts once there is room; a page or parameter named like an object's own never matches", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  for (let i = 0; i < 1024; i++) {
    await logins.start({ id: `p${i}`, runtime: "codex" });
    a.jobs.get(`login-${i + 1}`)!.state = "failed";
    logins.said();
  }
  await logins.configured({ id: "p-new", action: "run", runtime: "codex" });
  assert.deepEqual([logins.said()!.id, logins.said()!.state], ["p-new", "failed"]);
  await assert.rejects(logins.start({ id: "p-new", runtime: "codex" }), refused(429), "still full: refused again");
  a.at += POOL_LOGIN_KEPT_MS + 1;
  assert.equal((await logins.start({ id: "p-new", runtime: "codex" })).state, "starting", "with room: started");
  for (const u of ["https://claude.ai/oauth/authorize?toString=1", "https://claude.ai/oauth/authorize?constructor=1", "https://claude.ai/oauth/authorize?__proto__=1", "https://toString", "https://constructor?x=1", "https://__proto__"]) assert.equal(saidUrl(u, "claude"), null, u);
  for (const r of ["toString", "constructor", "__proto__"]) assert.equal(saidUrl("https://claude.ai/oauth/authorize", r as never), null, r);
  // (where an inherited key would be taken for a page or a rule, the lookup itself would throw: never)
  assert.equal(saidUrl("https://__proto__?constructor=1", "claude"), null);
  assert.equal(saidUrl("https://toString?length=1", "__proto__" as never), null);
});

/// Reads of the ended ones held back: each answered as the test says.
function heldReads() {
  const reads: { resolve(text: string): void; reject(err: unknown): void }[] = [];
  const read = (_file: string) => new Promise<string>((resolve, reject) => void reads.push({ resolve, reject }));
  const fail = (code: string) => Object.assign(new Error(code), { code });
  return { reads, read, fail };
}

const turn = () => new Promise((r) => setImmediate(r));

test("pool login requests go one at a time: two reads asked while the ended ones could not be read read them again once", async () => {
  const a = new FakeAccounts();
  a.file = join(temp("pool-login-serial-read"), POOL_LOGINS_FILE);
  const { reads, read, fail } = heldReads();
  const logins = new PoolLogins({ ...a.deps(), read });
  await turn();
  reads[0]!.reject(fail("EACCES"));
  const first = logins.get("plg_x");
  const second = logins.get("plg_x");
  await turn();
  assert.equal(reads.length, 2, "read again once: the second request waits its turn");
  reads[1]!.resolve(`{"recent":[{"id":"plg_x","runtime":"codex","profile_id":"lin-example-com","state":"done","error":null,"started_at":${a.at},"expires_at":${a.at},"code_seq_applied":0,"ended_at":${a.at}}]}\n`);
  assert.deepEqual([(await first).state, (await second).state], ["done", "done"]);
  assert.equal(reads.length, 2, "never read again once read");
});

test("a role left while a takeover's end is written: the new one refused 409, nothing started", async () => {
  const dir = temp("pool-login-takeover-left");
  const a = new FakeAccounts();
  a.file = join(dir, POOL_LOGINS_FILE);
  let gen = 0;
  let hold: PromiseWithResolvers<void> | null = null;
  const entered = Promise.withResolvers<void>();
  const written: string[] = [];
  const logins = new PoolLogins({
    ...a.deps(),
    leftGen: () => gen,
    write: async (_f, text) => {
      if (hold !== null) {
        entered.resolve();
        await hold.promise;
      }
      written.push(text);
    },
  });
  assert.equal((await logins.start({ id: "plg_1", runtime: "codex" })).state, "starting");
  a.at += 16 * 60_000;
  hold = Promise.withResolvers<void>();
  const started = a.started.length;
  const asked = logins.start({ id: "plg_2", runtime: "codex" });
  await entered.promise;
  // (left the pool's role and took it back while the end of plg_1 was being written)
  gen++;
  hold.resolve();
  await assert.rejects(asked, refused(409, POOL_NOT_POOL));
  assert.equal(a.started.length, started, "nothing started after the write");
  assert.deepEqual(a.dropped, ["login-1"], "the one before ended");
  assert.ok(written.some((t) => t.includes('"plg_1"')), "its end written");
  assert.equal(logins.said()!.id, "plg_1");
});

test("a takeover whose end of the one before cannot be written is 503, nothing new started", async () => {
  const dir = temp("pool-login-takeover-unwritten");
  const a = new FakeAccounts();
  a.file = join(dir, POOL_LOGINS_FILE);
  const logins = new PoolLogins(a.deps());
  assert.equal((await logins.start({ id: "plg_1", runtime: "codex" })).state, "starting");
  a.at += 16 * 60_000;
  // (where the file goes a directory with something in it: every write fails until it is gone)
  rmSync(a.file, { force: true });
  mkdirSync(join(a.file, "x"), { recursive: true });
  const started = a.started.length;
  await assert.rejects(logins.start({ id: "plg_2", runtime: "codex" }), refused(503, POOL_LOGIN_UNWRITTEN));
  assert.deepEqual([a.started.length, a.dropped], [started, ["login-1"]], "the one before ended, none started after it");
  await assert.rejects(logins.configured({ id: "plg_3", action: "run", runtime: "codex" }, 0, true), refused(503, POOL_LOGIN_UNWRITTEN));
  assert.equal(a.started.length, started, "nor by a config");
  assert.equal(logins.said()!.id, "plg_1", "a config's login not written is not said refused");
  rmSync(a.file, { recursive: true, force: true });
  assert.equal((await logins.start({ id: "plg_2", runtime: "codex" })).state, "starting", "written: started");
  // A config's run taking over one past its deadline, nothing unwritten before it: the end it makes cannot be written.
  a.at += 16 * 60_000;
  rmSync(a.file, { force: true });
  mkdirSync(join(a.file, "x"), { recursive: true });
  const before = a.started.length;
  await assert.rejects(logins.configured({ id: "plg_5", action: "run", runtime: "codex" }, 0, true), refused(503, POOL_LOGIN_UNWRITTEN));
  assert.equal(a.started.length, before, "not started");
  assert.equal(logins.said()!.id, "plg_2", "its run not said refused: the put answered 503 alone");
  rmSync(a.file, { recursive: true, force: true });
});

test("a role left and taken back while a request waited on the ended ones is 409: nothing started, no code typed in", async () => {
  const a = new FakeAccounts();
  a.file = join(temp("pool-login-gen-wait"), POOL_LOGINS_FILE);
  let gen = 0;
  const { reads, read, fail } = heldReads();
  const deps: PoolLoginDeps = { ...a.deps(), read, leftGen: () => gen };
  const logins = new PoolLogins(deps);
  await turn();
  reads[0]!.reject(fail("EACCES"));
  // A start waiting on the read: the role left and taken back meanwhile.
  const start = logins.start({ id: "plg_1", runtime: "codex" });
  await turn();
  gen++;
  reads[1]!.reject(fail("ENOENT"));
  await assert.rejects(start, refused(409, POOL_NOT_POOL));
  assert.equal(a.started.length, 0, "nothing started");
  // A code waiting its turn behind another: the role left and taken back meanwhile.
  const b = new FakeAccounts();
  const bd: PoolLoginDeps = { ...b.deps(), leftGen: () => gen };
  let release!: () => void;
  const typing = new Promise<void>((r) => (release = r));
  const submit = bd.submitCode;
  bd.submitCode = async (key, code) => {
    await typing;
    return submit(key, code);
  };
  const lb = new PoolLogins(bd);
  await lb.start({ id: "plg_c", runtime: "codex" });
  b.jobs.get("login-1")!.state = "needs_code";
  const one = lb.code("plg_c", "aaa", 1);
  const two = lb.code("plg_c", "bbb", 2);
  await turn();
  gen++;
  release();
  await one;
  await assert.rejects(two, refused(409, POOL_NOT_POOL));
  assert.deepEqual(b.submitted.map((s) => s.code), ["aaa"], "the code asked before the role left alone");
});

test("a config's run waiting on the ended ones while the role was left and taken back is not started", async () => {
  const a = new FakeAccounts();
  a.file = join(temp("pool-login-gen-config"), POOL_LOGINS_FILE);
  let gen = 0;
  const { reads, read, fail } = heldReads();
  const logins = new PoolLogins({ ...a.deps(), read, leftGen: () => gen });
  await turn();
  reads[0]!.reject(fail("EACCES"));
  const put = logins.configured({ id: "plg_1", action: "run", runtime: "codex" }, 0, true);
  await turn();
  gen++;
  reads[1]!.reject(fail("ENOENT"));
  await put;
  assert.equal(a.started.length, 0, "not started");
  assert.deepEqual([logins.said()!.id, logins.said()!.state, logins.said()!.error], ["plg_1", "failed", POOL_NOT_POOL]);
});

test("snapshot errors on recovery and config refusal stay strictly within POOL_LOGIN_WORDS", async () => {
  const dir = temp("pool-login-words");
  const file = join(dir, POOL_LOGINS_FILE);
  const now = 10_000;
  writeFileSync(file, JSON.stringify({
    recent: [{ id: "plg_old", runtime: "codex", profile_id: null, state: "failed", error: "arbitrary persisted text refresh_token=leak", started_at: 1000, expires_at: 2000, code_seq_applied: 0, ended_at: now }],
  }) + "\n");
  const a = new FakeAccounts();
  a.file = file;
  a.at = now + 1000;
  const logins = new PoolLogins(a.deps());
  const got = await logins.get("plg_old");
  assert.equal(got.error, POOL_LOGIN_WORDS.failed, "recovered arbitrary error normalized to fixed word");
  assert.equal(logins.said()!.error, POOL_LOGIN_WORDS.failed, "said normalized too");
  await logins.configured({ id: "plg_bad", action: "run", profile_id: "missing-secret-name" }, 0, true);
  assert.deepEqual([logins.said()!.id, logins.said()!.state, logins.said()!.error], ["plg_bad", "failed", POOL_LOGIN_WORDS.notStarted]);
});

test("a console newLogin is hidden from member loginsView and memberJob even before the login job exists", async () => {
  const dir = temp("pool-login-pending-hidden");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
  const config = new ConfigFile(dir);
  const { Store } = await import("../src/store/store.ts");
  const store = Store.open(":memory:", null);
  const accounts = new Accounts({
    data: dir, store, config, machine: null, checkOnStart: false,
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const hold = Promise.withResolvers<any>();
  const started = Promise.withResolvers<string>();
  const origStart = accounts.logins.start.bind(accounts.logins);
  (accounts.logins as any).start = async (opts: any) => {
    started.resolve(opts.id);
    return hold.promise;
  };
  const viewer = { sub: "monoid-machine", email: "monoid-machine@localhost", name: "Monoid Machine", role: "owner" as const, workspace: "", device: "status.sock" };
  const member = { sub: "u-1", email: "lin@example.com", name: "Lin", role: "owner" as const, workspace: "pool-ws", device: "d-1" };
  const opening = accounts.newLogin({ runtime: "agy" }, viewer, undefined, true);
  const id = await started.promise;
  assert.equal(accounts.logins.get(id), null, "job does not exist yet during preparation");
  assert.equal(accounts.loginsView(member).length, 0, "hidden from member loginsView before job creation");
  assert.equal(accounts.memberJob(id), null, "hidden from memberJob before job creation");
  assert.equal(accounts.loginsView().length, 1, "still visible internally");
  hold.resolve({ id, state: "starting", pool: true });
  await opening;
  (accounts.logins as any).start = origStart;
  await accounts.dropLogin(id);
  store.close();
});

test("status socket captures role generation before reading the request body: a leave while body arrives is 409", async () => {
  const a = new FakeAccounts();
  let gen = 0;
  let onArrival: (() => void) | null = null;
  const logins = new PoolLogins({
    ...a.deps(),
    leftGen: () => {
      onArrival?.();
      onArrival = null;
      return gen;
    },
  });
  const fibers = new Fibers("pool-login-body-gen", testClock().clock);
  const status = () => statusOf({ version: "0.1.9", cloud: null, reached: true, running: [], processes: new Map(), waiting: [] });
  const s = statusServer(status, () => () => {}, fibers, () => ({ state: async () => ({}), put: async () => ({}), logins }));
  await new Promise<void>((resolve) => s.server.listen(0, "127.0.0.1", resolve));
  const addr = s.server.address() as { port: number };
  const sendHeld = async (path: string, body: string) => {
    const arrived = Promise.withResolvers<void>();
    onArrival = () => arrived.resolve();
    const reply = new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: addr.port, method: "POST", path, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
        let text = "";
        res.on("data", (b) => (text += b));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
      });
      req.on("error", reject);
      req.write(body.slice(0, 1));
      void arrived.promise.then(() => {
        gen++;
        req.end(body.slice(1));
      });
    });
    return reply;
  };
  try {
    const rStart = await sendHeld("/v1/pool/logins", JSON.stringify({ id: "plg_held", runtime: "codex" }));
    assert.deepEqual([rStart.status, rStart.json.error], [409, POOL_NOT_POOL], "start whose role left while body arrived is 409");
    assert.equal(a.started.length, 0, "nothing started");
    await logins.start({ id: "plg_live", runtime: "codex" });
    a.jobs.get("login-1")!.state = "needs_code";
    const rCode = await sendHeld("/v1/pool/logins/plg_live/code", JSON.stringify({ code: "abc#y", seq: 1 }));
    assert.deepEqual([rCode.status, rCode.json.error], [409, POOL_NOT_POOL], "code whose role left while body arrived is 409");
    assert.equal(a.submitted.length, 0, "no code typed in");
  } finally {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
    await logins.close();
  }
});
