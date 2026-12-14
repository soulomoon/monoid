// Checking a profile against local providers and stand-in CLIs, and finding what it can
// decide with.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkProfile, URLS } from "../src/accounts/profiles.ts";
import { claudePlan } from "../src/accounts/machine.ts";
import { RenewRefused } from "../src/accounts/console.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { byDecisionPriority, discover, resolvedModel } from "../src/sessions/decision.ts";
import { idToken, machine, provider, sameAs, temp } from "./accounts-fakes.ts";

const base = { runtime: "claude" as const, key: "k", via: {}, home: "/nonexistent-check-test", env: {}, machine: false, lang: "zh" as const };

test("a decision-only provider is checked without asking it anything", async (t) => {
  const asked = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("asked")));
  const check = await checkProfile({ ...base, kind: "api-provider", via: { provider: "jev" } });
  assert.equal(check.state, "ok", check.detail);
  assert.equal(asked.mock.callCount(), 0);
});

test("google-vertex checkProfile refuses non-service-account JSON and accepts valid service account JSON without fetch", async (t) => {
  const asked = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("asked")));
  const badJson = await checkProfile({ ...base, runtime: "agy", kind: "api-provider", key: "not-json", via: { provider: "google-vertex" } });
  assert.equal(badJson.state, "failed");
  assert.match(badJson.detail, /服务账号 JSON/);
  const wrongType = await checkProfile({
    ...base,
    runtime: "agy",
    kind: "api-provider",
    key: JSON.stringify({ type: "authorized_user", project_id: "p", client_email: "a@b", private_key: "k" }),
    via: { provider: "google-vertex" },
  });
  assert.equal(wrongType.state, "failed");
  const valid = await checkProfile({
    ...base,
    runtime: "agy",
    kind: "api-provider",
    key: JSON.stringify({ type: "service_account", project_id: "p", client_email: "a@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----\n" }),
    via: { provider: "google-vertex" },
  });
  assert.deepEqual([valid.state, valid.models], ["unknown", null]);
  assert.equal(valid.detail, "密钥格式正确，需要 Antigravity CLI 才能确认可用");
  assert.equal(asked.mock.callCount(), 0);
});

test("a key is tried where its provider says whether it works", async () => {
  const p = await provider((asked) => {
    if (asked.headers.authorization !== "Bearer good") return { status: 401, body: { error: "no" } };
    if (asked.url === "/zen/go/v1/usage") return { status: 200, body: {} };
    return { status: 200, body: { data: [{ id: "m-b" }, { id: "m-a" }] } };
  });
  const urls = { ...URLS, opencode: `${p.base}/zen/go`, anthropic: p.base };
  const good = await checkProfile({ ...base, kind: "opencode-go", key: "good", urls });
  assert.deepEqual([good.state, good.detail, good.models], ["ok", "可用，2 个模型", ["m-a", "m-b"]]);
  const bad = await checkProfile({ ...base, kind: "opencode-go", key: "bad", urls });
  assert.deepEqual([bad.state, bad.detail], ["failed", "OpenCode Go 拒绝了这个 key（401）"]);
  const anthropic = await checkProfile({ ...base, kind: "anthropic-api", key: "bad", urls });
  assert.equal(anthropic.state, "failed");
  assert.equal(p.asked.at(-1)!.headers["x-api-key"], "bad");
  await p.close();
  // A provider at the person's own address: asked at its list, its refusal a failed key, no list only unchecked.
  const own = await provider((asked) => (asked.headers.authorization === "Bearer good" ? { status: 404, body: {} } : { status: 403, body: {} }));
  const via = { provider: "custom", endpoint: `${own.base}/v1`, protocol: "chat_completions" };
  assert.equal((await checkProfile({ ...base, kind: "api-provider", key: "good", via })).state, "unknown");
  assert.equal((await checkProfile({ ...base, kind: "api-provider", key: "bad", via })).state, "failed");
  assert.equal(own.asked[0]!.url, "/v1/models");
  assert.equal((await checkProfile({ ...base, kind: "api-provider", via: { provider: "azure-openai" } })).detail, "请填写有效的接口地址（以 http 或 https 开头）");
  await own.close();
  // A gateway's batch-only entries are not models a runtime can run.
  const gateway = await provider(() => ({ status: 200, body: { data: [{ id: "anthropic/claude-opus-5.5" }, { id: "anthropic/claude-opus-5.5:batch" }] } }));
  const listed = await checkProfile({ ...base, kind: "api-provider", key: "good", via: { provider: "custom", endpoint: `${gateway.base}/v1`, protocol: "chat_completions" } });
  assert.deepEqual(listed.models, ["anthropic/claude-opus-5.5"]);
  await gateway.close();
});

test("a Command Code key is tried at its chat completions, its model list answering any key", async () => {
  let probeStatus = 400;
  const cc = await provider((asked) => {
    if (asked.url === "/provider/v1/models") return { status: 200, body: { data: [{ id: "gpt-6" }, { id: "claude-opus-5-5" }] } };
    if (asked.url === "/provider/v1/chat/completions") {
      if (asked.headers.authorization !== "Bearer good") return { status: 401, body: { error: "no" } };
      return { status: probeStatus, body: { error: "messages required" } };
    }
    return { status: 404, body: {} };
  });
  const urls = { ...URLS, commandCode: `${cc.base}/provider/v1` };
  const via = { provider: "command-code" };
  const bad = await checkProfile({ ...base, kind: "api-provider", key: "bad", via, urls });
  assert.deepEqual([bad.state, bad.detail], ["failed", "Command Code 拒绝了这个 key（401）"]);
  assert.ok(!cc.asked.some((a) => a.url === "/provider/v1/models"), "the list not read for a refused key");
  const probe = cc.asked.at(-1)!;
  assert.deepEqual([probe.method, probe.headers["content-type"], probe.body], ["POST", "application/json", {}]);
  const good = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.deepEqual([good.state, good.models], ["ok", ["claude-opus-5-5", "gpt-6"]]);
  probeStatus = 500;
  const down = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.deepEqual([down.state, down.models], ["unknown", null]);
  await cc.close();
});

test("an OpenRouter key is read at /key, its model list answering any key", async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: { headers?: Record<string, string> }) => {
    asked.push(url);
    if (url === "https://openrouter.ai/api/v1/models") return new Response(JSON.stringify({ data: [{ id: "google/gemini-4-neon" }] }), { status: 200 });
    if (url === "https://openrouter.ai/api/v1/key") {
      if (init.headers?.authorization === "Bearer down") return new Response("{}", { status: 502 });
      return init.headers?.authorization === "Bearer good"
        ? new Response(JSON.stringify({ data: { label: "k" } }), { status: 200 })
        : new Response(JSON.stringify({ error: { message: "User not found.", code: 401 } }), { status: 401 });
    }
    return new Response("{}", { status: 404 });
  });
  const via = { provider: "openrouter" };
  const bad = await checkProfile({ ...base, kind: "api-provider", key: "revoked", via });
  assert.deepEqual([bad.state, bad.detail], ["failed", "OpenRouter 拒绝了这个 key（401）"]);
  assert.ok(!asked.includes("https://openrouter.ai/api/v1/models"), "the list not read for a refused key");
  const good = await checkProfile({ ...base, kind: "api-provider", key: "good", via });
  assert.deepEqual([good.state, good.models], ["ok", ["google/gemini-4-neon"]]);
  const down = await checkProfile({ ...base, kind: "api-provider", key: "down", via });
  assert.deepEqual([down.state, down.models], ["unknown", null], "a /key that does not answer is unchecked, never ok by the public list");
});

test("a subscription is checked by its runtime's own status command, in the profile's home", async () => {
  const m = machine({
    claude: `${sameAs("CLAUDE_CONFIG_DIR", "profile")} || exit 3; echo '{"loggedIn":true,"email":"a@x.com","subscriptionType":"max"}'`,
    codex: `${sameAs("CODEX_HOME", "cx")} || exit 3; echo "Not logged in"; exit 1`,
  });
  const home = join(m.home, "profile");
  mkdirSync(home);
  // Its login in the file (so no keychain is looked in), with a token Anthropic lists models for.
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: Date.now() + 3_600_000 } }));
  const p = await provider((asked) => (asked.headers.authorization === "Bearer tok" ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: 401, body: {} }));
  const urls = { ...URLS, anthropic: p.base };
  const claude = await checkProfile({ ...base, kind: "subscription", home, env: m.env, urls });
  assert.deepEqual([claude.state, claude.detail, claude.models], ["ok", "已登录，a@x.com，max", ["claude-opus-5-5"]]);
  assert.equal(claude.plan, "max");
  const codex = await checkProfile({ ...base, runtime: "codex", kind: "subscription", home: join(m.home, "cx"), env: m.env, urls });
  assert.deepEqual([codex.state, codex.detail], ["login", "未登录"]);
  // A machine profile is handed the machine's token, and never looks in its home's file.
  const machineCheck = await checkProfile({ ...base, kind: "subscription", home: join(m.home, "elsewhere"), env: { ...m.env }, machine: true, machineToken: async () => ({ token: "tok" }), urls });
  assert.equal(machineCheck.state, "failed", "its home is not the one the stand-in answers for");
  await p.close();
  const env = await checkProfile({ ...base, kind: "env" });
  assert.equal(env.state, "unknown");
});

test("a signed-in Codex profile reports the tier in its own login, and no tier for an absent or invalid claim", async () => {
  const m = machine({ codex: `echo 'Logged in using ChatGPT'` });
  const home = join(m.home, "cx");
  mkdirSync(home);
  const auth = (claims: unknown) => writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { id_token: idToken(claims) } }));
  const check = () => checkProfile({ ...base, runtime: "codex", kind: "subscription", home, env: m.env });
  auth({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } });
  assert.equal((await check()).plan, "pro");
  auth({ "https://api.openai.com/auth": { chatgpt_plan_type: "ultra" } });
  assert.equal((await check()).plan, "ultra");
  auth({ "https://api.openai.com/auth": { chatgpt_plan_type: 42 } });
  assert.equal((await check()).plan, undefined);
  writeFileSync(join(home, "auth.json"), "invalid");
  assert.equal((await check()).plan, undefined);
});

test("Claude's former Max 20x is Ultra only when its login identifies that tier", async () => {
  const m = machine({ claude: `echo '{"loggedIn":true,"subscriptionType":"max"}'` });
  const home = join(m.home, "profile");
  mkdirSync(home);
  const credentials = (tier?: string) => writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: Date.now() + 3_600_000, subscriptionType: "max", rateLimitTier: tier } }));
  const p = await provider(() => ({ status: 200, body: { data: [] } }));
  const check = () => checkProfile({ ...base, kind: "subscription", home, env: m.env, urls: { ...URLS, anthropic: p.base } });
  credentials("default_claude_max_20x");
  const ultra = await check();
  assert.deepEqual([ultra.plan, ultra.detail], ["ultra", "已登录，ultra"]);
  credentials("default_claude_max_5x");
  assert.equal((await check()).plan, "max");
  credentials();
  assert.equal((await check()).plan, "max");
  assert.equal(claudePlan("ultra", undefined), "ultra");
  assert.equal(claudePlan("max_20x", undefined), "ultra");
  assert.equal(claudePlan("pro", "default_claude_max_20x"), "pro");
  assert.equal(claudePlan(undefined, "default_claude_max_20x"), null);
  await p.close();
});

test("a Claude login kept but no longer renewable is one to sign in again; one not renewed for now is tried as it is", async () => {
  const m = machine({ claude: `echo '{"loggedIn":true,"email":"a@x.com","subscriptionType":"max"}'` });
  const home = join(m.home, "profile");
  mkdirSync(home);
  const login = (oauth: object) => writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", ...oauth } }));
  let renewal = 400;
  const p = await provider((asked) => {
    if (asked.method === "POST") return { status: renewal, body: { error: "invalid_grant" } };
    return asked.headers.authorization === "Bearer tok" ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: 401, body: {} };
  });
  const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
  const checked = async () => {
    const c = await checkProfile({ ...base, kind: "subscription", home, env: m.env, urls });
    return [c.state, c.detail, c.models];
  };
  // `auth status` says it is signed in: run out with nothing to renew it with, or its refresh token refused, it is not.
  login({ expiresAt: 1 });
  assert.deepEqual(await checked(), ["login", "Claude 登录已过期且无法续期，请重新登录", null]);
  login({ expiresAt: 1, refreshToken: "spent" });
  assert.deepEqual(await checked(), ["login", "Claude 登录续期被拒绝（400），请重新登录", null]);
  // The provider unable to renew it now says nothing of the login: the token kept is tried.
  renewal = 503;
  assert.equal((await checked())[0], "ok");
  // The machine's login, the same.
  const machineCheck = await checkProfile({ ...base, kind: "subscription", home, env: m.env, machine: true, machineToken: () => Promise.reject(new RenewRefused(401, undefined, undefined, "over")), urls });
  assert.deepEqual([machineCheck.state, machineCheck.detail], ["login", "over"]);
  await p.close();
});

test("a Claude subscription check fails when renewal fails and the old token is rejected, and retries renewal once on 401", async () => {
  const m = machine({ claude: `echo '{"loggedIn":true,"email":"a@x.com","subscriptionType":"max"}'` });
  const home = join(m.home, "profile");
  mkdirSync(home);
  const login = (oauth: object) => writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", refreshToken: "ref", ...oauth } }));
  let renewal: { status: number; body: any } = { status: 503, body: { error: "unavailable" } };
  let modelsFor = (auth: string | undefined) => (auth === "Bearer new" ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: 401, body: {} });
  const p = await provider((asked) => (asked.method === "POST" ? renewal : modelsFor(asked.headers.authorization)));
  const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
  const run = () => checkProfile({ ...base, kind: "subscription", home, env: m.env, urls });
  try {
    // 1. Expired token + renewal 503 + /v1/models 401 -> failed with renewal detail.
    login({ expiresAt: 1 });
    const expiredFail = await run();
    assert.equal(expiredFail.state, "failed");
    assert.ok(expiredFail.detail.includes("503"), expiredFail.detail);

    // 2. Non-expired token rejected by /v1/models 401 -> retries renewal once with rejected token:
    // 2a. Renewal succeeds and /v1/models returns 200 -> ok.
    login({ expiresAt: Date.now() + 3_600_000 });
    renewal = { status: 200, body: { access_token: "new", refresh_token: "ref2", expires_in: 3600 } };
    const recovered = await run();
    assert.deepEqual([recovered.state, recovered.models], ["ok", ["claude-opus-5-5"]]);

    // 2b. Renewal fails (503) -> failed.
    login({ expiresAt: Date.now() + 3_600_000 });
    renewal = { status: 503, body: { error: "unavailable" } };
    const retryFail = await run();
    assert.equal(retryFail.state, "failed");
    assert.ok(retryFail.detail.includes("503"), retryFail.detail);

    // 2c. Renewal refused (400 invalid_grant) -> login.
    login({ expiresAt: Date.now() + 3_600_000 });
    renewal = { status: 400, body: { error: "invalid_grant" } };
    const retryRefused = await run();
    assert.equal(retryRefused.state, "login");

    // 2d. Renewal succeeds but /v1/models is still 401 -> login.
    login({ expiresAt: Date.now() + 3_600_000 });
    renewal = { status: 200, body: { access_token: "still-bad", refresh_token: "ref3", expires_in: 3600 } };
    modelsFor = () => ({ status: 401, body: {} });
    const still401 = await run();
    assert.deepEqual([still401.state, still401.detail], ["login", "登录已过期或失效"]);
  } finally {
    await p.close();
  }
});

test("Claude subscription check refreshes plan from live /api/oauth/profile over stale local credentials and falls back on error", async () => {
  const m = machine({ claude: `echo '{"loggedIn":true,"email":"lin@example.com","subscriptionType":"max"}'` });
  const home = join(m.home, "profile");
  mkdirSync(home);
  const credentials = (tier?: string) => writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: Date.now() + 3_600_000, subscriptionType: "max", rateLimitTier: tier } }));
  let profileReply: { status: number; body: any } = {
    status: 200,
    body: {
      account: { has_claude_max: true, has_claude_pro: false },
      organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x", plan_display_name: "Ultra" },
    },
  };
  const p = await provider((asked) => {
    if (asked.url === "/api/oauth/profile") return profileReply;
    return { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } };
  });
  const check = () => checkProfile({ ...base, kind: "subscription", home, env: m.env, urls: { ...URLS, anthropic: p.base } });
  try {
    // Upgraded from Max 5x -> Ultra server-side while local .credentials.json still says 5x.
    credentials("default_claude_max_5x");
    const upgraded = await check();
    assert.deepEqual([upgraded.state, upgraded.plan, upgraded.detail], ["ok", "ultra", "已登录，lin@example.com，ultra"]);

    // Downgraded from Ultra -> Max 5x server-side while local .credentials.json still says 20x.
    credentials("default_claude_max_20x");
    profileReply = {
      status: 200,
      body: {
        account: { has_claude_max: true, has_claude_pro: false },
        organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x", plan_display_name: null },
      },
    };
    const downgradedMax = await check();
    assert.deepEqual([downgradedMax.state, downgradedMax.plan], ["ok", "max"]);

    // Downgraded from Max -> Pro server-side.
    profileReply = {
      status: 200,
      body: {
        account: { has_claude_max: false, has_claude_pro: true },
        organization: { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai", plan_display_name: null },
      },
    };
    const downgradedPro = await check();
    assert.deepEqual([downgradedPro.state, downgradedPro.plan], ["ok", "pro"]);

    // Token without user:profile scope (e.g. setup-token) gets 403 -> falls back to local credentials without failing.
    profileReply = { status: 403, body: { error: "forbidden" } };
    const fallback = await check();
    assert.deepEqual([fallback.state, fallback.plan], ["ok", "ultra"]);
  } finally {
    await p.close();
  }
});

test("Claude subscription check forwards claudeVersion User-Agent to token refresh, /v1/models, and /api/oauth/profile", async () => {
  const ua = "claude-cli/2.1.100 (external, cli)";
  const m = machine({ claude: `echo '{"loggedIn":true,"email":"a@x.com","subscriptionType":"max"}'` });
  const home = join(m.home, "profile");
  mkdirSync(home);
  const login = (oauth: object) => writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", refreshToken: "ref", ...oauth } }));
  const p = await provider((asked) => {
    if (asked.method === "POST") return { status: 200, body: { access_token: "new", refresh_token: "ref2", expires_in: 3600 } };
    if (asked.url === "/api/oauth/profile") {
      return asked.headers.authorization === "Bearer new"
        ? { status: 200, body: { organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x", plan_display_name: "Ultra" } } }
        : { status: 401, body: {} };
    }
    return asked.headers.authorization === "Bearer new" ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: 401, body: {} };
  });
  const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
  try {
    // With claudeVersion: initial GET /v1/models, POST refresh, retry GET /v1/models, GET /api/oauth/profile all carry claude-cli UA and renewed token.
    login({ expiresAt: Date.now() + 3_600_000 });
    const withVersion = await checkProfile({ ...base, kind: "subscription", home, env: m.env, urls, claudeVersion: "2.1.100" });
    assert.deepEqual([withVersion.state, withVersion.models, withVersion.plan], ["ok", ["claude-opus-5-5"], "ultra"]);
    assert.deepEqual(p.asked.map((r) => [r.method, r.url, r.headers["user-agent"]]), [
      ["GET", "/v1/models?limit=100", ua],
      ["POST", "/", ua],
      ["GET", "/v1/models?limit=100", ua],
      ["GET", "/api/oauth/profile", ua],
    ]);

    // Without claudeVersion: does not fabricate claude-cli UA.
    p.asked.length = 0;
    login({ expiresAt: 1 });
    const withoutVersion = await checkProfile({ ...base, kind: "subscription", home, env: m.env, urls });
    assert.equal(withoutVersion.state, "ok");
    assert.equal(p.asked.length, 3);
    for (const req of p.asked) {
      assert.ok(!String(req.headers["user-agent"] ?? "").startsWith("claude-cli/"));
    }
  } finally {
    await p.close();
  }
});

// ── what a profile can decide with ──

const logprobs = (best: string) => ({
  choices: [{ logprobs: { content: [{ top_logprobs: ["A", "B", "C", "D"].map((token) => ({ token, logprob: Math.log(token === best ? 0.97 : 0.01) })) }] } }],
});

test("decision discovery uses the profile's credentials and requires real logprobs", async () => {
  let valid = false;
  const p = await provider((asked) => {
    assert.equal(asked.url, "/chat/completions");
    assert.equal(asked.headers.authorization, "Bearer private-profile-key");
    assert.equal(asked.body.model, "gpt-6-luna");
    assert.equal(asked.body.reasoning_effort, "none");
    assert.equal(asked.body.max_completion_tokens, 1);
    return { status: 200, body: valid ? logprobs("B") : { choices: [{ message: { content: "B" } }] } };
  });
  const raw = { profiles: [{ id: "existing", home: "homes/existing", runtime: "codex", access: { kind: "env" }, env: { OPENAI_API_KEY: "private-profile-key", OPENAI_BASE_URL: p.base }, models: ["gpt-6-luna"] }] };
  const profile = hubConfig(raw, "/nonexistent-decision-test").profiles[0]!;
  const check = { state: "unknown", models: null };
  assert.notEqual((await discover(profile, check)).state, "ready", "a model name and a generated answer are not logprobs");
  valid = true;
  const capability = await discover(profile, check);
  assert.equal(capability.state, "ready");
  assert.equal(resolvedModel(profile, capability, capability.model)!.apiKey, "private-profile-key");
  assert.ok(!JSON.stringify(capability).includes("private-profile-key"));
  const moved = { ...profile, env: { ...(profile.env as any), OPENAI_BASE_URL: "https://another.example/v1" } };
  assert.equal(resolvedModel(moved, capability, capability.model), undefined, "changing the destination invalidates the capability");
  await p.close();
});

test("a provider profile is probed at its chat endpoint with its own key, small models first", async () => {
  const p = await provider(() => ({ status: 200, body: logprobs("B") }));
  const raw = { profiles: [{ id: "api", home: "homes/api", access: { kind: "api-provider", provider: "custom", endpoint: `${p.base}/v1`, key: "provider-key" } }] };
  const profile = hubConfig(raw, "/nonexistent-decision-test").profiles[0]!;
  const capability = await discover(profile, { state: "unknown", models: ["big-model", "qwen3.8-flash"] });
  assert.equal(capability.state, "ready");
  assert.equal(capability.model, "qwen3.8-flash", "the small model that does not think is asked first");
  assert.equal(p.asked[0]!.url, "/v1/chat/completions");
  assert.equal(p.asked[0]!.headers.authorization, "Bearer provider-key");
  assert.equal(p.asked[0]!.headers["x-opencode-session"], undefined);
  await p.close();
  // A subscription's model names are not API access.
  const sub = hubConfig({ profiles: [{ id: "s", home: "homes/s", runtime: "claude", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
  assert.equal((await discover(sub, { state: "ok", models: ["claude-opus-5-5"] })).state, "unsupported");
});

test("small models that do not think come first", () => {
  const models = ["glm-5.1", "deepseek-v4-pro", "gpt-6-luna", "deepseek-flash", "qwen3.7-max", "qwen3.8-flash", "deepseek-v4.1-flash", "kimi-k2.7-thinking"];
  assert.deepEqual(models.sort(byDecisionPriority), ["qwen3.8-flash", "deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-pro", "gpt-6-luna", "qwen3.7-max", "glm-5.1", "kimi-k2.7-thinking"]);
});

void temp;
