// config.rs parse_config's refusals (accounts/check.ts) and what profiles.rs says of access kinds, as their Rust tests
// have them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { needsKey, runtimesOf } from "../src/accounts/profiles.ts";
import { accessEnv, billedPerUse, codexOverrides, dshRoute, OPENCODE, piRoute, profileEnv, profileRuntimes, vertexAccount, vertexKeyFile } from "../src/agents/profiles.ts";
import { groupOf } from "../src/agents/providers.ts";
import type { Profile } from "../src/agents/runtime.ts";
import { agyCatalog } from "../src/agents/agy.ts";
import { allModelsDisabled, hubConfig, refusesModel, runs, spelling } from "../src/sessions/config.ts";
import { fingerprint, resolvedModel } from "../src/sessions/decision.ts";
import { fitsModel, pickProfile, serves } from "../src/sessions/pool.ts";
import { pickHaikuModel } from "../src/sessions/selection-intent.ts";
import { titleCompletion } from "../src/sessions/title-completion.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { temp } from "./accounts-fakes.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const err = (raw: unknown) => {
  try {
    checkConfig(raw, "/data");
  } catch (e) {
    return (e as Error).message;
  }
  return "accepted";
};

test("a config is filled in from what it says", () => {
  const raw = {
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
      { id: "og", home: "/abs/og", access: { kind: "opencode-go", key: " k " }, models: ["a", " a", "b", ""], env: { X: "1" } },
    ],
    connects: [{ id: "ds", mode: "single-session", requireMention: false, bind: { runtime: "codex", effort: "high" }, slack: { appToken: "xapp", botToken: "xoxb", team: { id: "T1", name: "Acme" }, botName: "helper" } }],
    warmMinutes: 5,
  };
  checkConfig(raw, "/data");
  const config = hubConfig(raw, "/data");
  assert.equal(config.profiles[0]!.home, join("/data", "homes", "cc"));
  assert.deepEqual(config.profiles[0]!.runtimes, ["claude"]);
  const og = config.profiles[1]!;
  assert.deepEqual([og.home, og.models], ["/abs/og", ["a", "b"]]);
  assert.deepEqual(og.runtimes, ["claude", "codex", "dsh", "pi", "mar"]);
  assert.equal(profileEnv(og, "codex").X, "1");
  assert.equal(profileEnv(og, "codex").OPENCODE_GO_KEY, "k");
  assert.equal(config.warmMs, 300_000);
});

test("a maxConcurrentTurns left in config.json is ignored", () => {
  const config = hubConfig({ maxConcurrentTurns: 1 }, "/data");
  assert.equal("maxConcurrentTurns" in config, false);
});

test("what cannot run is refused in words", () => {
  assert.equal(err({ profiles: [{ id: "A", home: "h" }] }), 'profile id "A": use lowercase letters, digits and dashes');
  assert.equal(err({ profiles: [{ id: "a", home: "h" }] }), "profile a: env needs a runtime (claude, codex or dsh)");
  assert.equal(err({ profiles: [{ id: "a", home: "" , runtime: "claude" }] }), "profile a: home is required");
  assert.equal(err({ profiles: [{ id: "a", home: "h", access: { kind: "opencode-go" } }] }), "profile a: access opencode-go needs a key");
  assert.equal(err({ profiles: [{ id: "a", home: "h", runtime: "codex", access: { kind: "anthropic-api", key: "k" } }] }), "accepted", "an Anthropic key runs Claude Code whatever runtime is named");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "claude", effort: "minimal" } }] }), "connect c: claude has no effort minimal; use low, medium, high, xhigh, max");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "codex", effort: "ultra" } }] }), "accepted", "codex's levels are its models' own");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "agy", effort: "high" } }] }), "accepted", "agy accepts thinking levels from AGY_LEVELS");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "agy", effort: "ultra" } }] }), "connect c: agy has no effort ultra; use none, minimal, low, medium, high, xhigh, max");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "cursor", effort: "high" } }] }), "connect c: cursor has no effort high");
  assert.equal(err({ connects: [{ id: "c", bind: { runtime: "claude" } }, { id: "c", bind: { runtime: "claude" } }] }), "duplicate connect id c");
  assert.equal(err({ profiles: [{ id: "a", home: "h", runtime: "claude" }, { id: "a", home: "h", runtime: "claude" }] }), "duplicate profile id a");
  assert.equal(err({ connects: [{ id: "c", kind: "teams", bind: { runtime: "claude" } }] }), "connect c: unknown kind teams");
  assert.equal(err({ connects: [{ id: "f", kind: "feishu", feishu: { appId: "cli_x", appSecret: "s" }, bind: { runtime: "claude" } }] }), "accepted", "a Feishu connect is taken");
  assert.equal(err({ profiles: [{ id: "p", home: "h", access: { kind: "api-provider", provider: "nope", key: "k" } }] }), "profile p: api-provider needs a known provider");
  assert.equal(err({ profiles: [{ id: "p", home: "h", access: { kind: "api-provider", provider: "azure-openai", key: "k" } }] }), "profile p: Azure OpenAI needs an endpoint address");
  assert.match(err({ connects: [{ id: "c", bind: { runtime: "nope" } }] }), /unknown variant `nope`/);
  assert.match(err({ automaticDecisions: { completion: { enabled: true, model: "m", extra: 1 } } }), /unknown field `extra`/);
});

test("the cloudflare access setting of before, and what the station does not know, pass", () => {
  assert.equal(err({ admin: { access: { teamDomain: "afk", aud: "a" } }, connects: [], future: { x: 1 } }), "accepted");
  assert.equal(err({}), "accepted");
});

test("a config from before providers loads as it was", () => {
  const raw = {
    profiles: [
      { id: "go", home: "homes/go", access: { kind: "opencode-go", key: "k" } },
      { id: "an", home: "homes/an", access: { kind: "anthropic-api", key: "k" } },
      { id: "e", home: "homes/e", runtime: "codex", access: { kind: "env" } },
      { id: "p", home: "homes/p", access: { kind: "api-provider", provider: "deepseek", key: "k" } },
    ],
  };
  checkConfig(raw, "/x");
  // MAR follows the existing targets for each compatible key.
  assert.deepEqual(hubConfig(raw, "/x").profiles.map((p) => p.runtimes), [["claude", "codex", "dsh", "pi", "mar"], ["claude", "dsh", "pi", "mar"], ["codex"], ["dsh", "pi", "mar"]]);
});

test("a key runs every runtime it can and a subscription its own", () => {
  assert.deepEqual(runtimesOf("opencode-go", undefined), ["claude", "codex", "dsh", "pi", "mar"]);
  assert.deepEqual(runtimesOf("anthropic-api", "codex"), ["claude", "dsh", "pi", "mar"]);
  assert.deepEqual(runtimesOf("subscription", "codex"), ["codex", "mar"]);
  assert.deepEqual(runtimesOf("subscription", "dsh"), [], "DeepSeek Harness has no subscription here");
  assert.deepEqual(runtimesOf("subscription", "pi"), ["pi"], "Pi's: the Google AI Ultra plan");
  assert.deepEqual(runtimesOf("env", "dsh"), ["dsh"]);
  assert.deepEqual(runtimesOf("env", undefined), []);
});

test("a provider is set up for each runtime from where it speaks", () => {
  const router = accessEnv("claude", "api-provider", "k", "small", { provider: "openrouter" });
  assert.deepEqual([router.ANTHROPIC_BASE_URL, router.ANTHROPIC_AUTH_TOKEN, router.ANTHROPIC_API_KEY], ["https://openrouter.ai/api", "k", ""]);
  assert.equal(router.ANTHROPIC_SMALL_FAST_MODEL, "small");
  assert.deepEqual(accessEnv("codex", "api-provider", "k", undefined, { provider: "openrouter" }), {}, "no Responses endpoint");
  const openai = Object.fromEntries(codexOverrides("api-provider", "gpt-x", { provider: "openai" }));
  assert.equal(openai["model_providers.api.base_url"], '"https://api.openai.com/v1"');
  assert.deepEqual([openai.model_provider, openai["model_providers.api.wire_api"], openai.model], ['"api"', '"responses"', '"gpt-x"']);
  assert.equal(openai["model_providers.api.env_http_headers"], undefined);
  assert.equal(accessEnv("codex", "api-provider", "k", undefined, { provider: "openai" }).STILLFAIL_API_KEY, "k");
  const zen = Object.fromEntries(codexOverrides("api-provider", undefined, { provider: "opencode" }));
  assert.equal(zen["model_providers.api.env_http_headers"], '{"x-opencode-session"="OPENCODE_SESSION"}');
  const azure = Object.fromEntries(codexOverrides("api-provider", undefined, { provider: "azure-openai", endpoint: "https://r.openai.azure.com/openai/v1/" }));
  assert.equal(azure["model_providers.api.base_url"], '"https://r.openai.azure.com/openai/v1"');
  assert.deepEqual(accessEnv("claude", "api-provider", "k", undefined, { provider: "groq" }), {});
  assert.equal(codexOverrides("api-provider", undefined, { provider: "groq" }).length, 2);
  assert.equal(accessEnv("codex", "api-provider", "", undefined, { provider: "custom", endpoint: "http://localhost:4000/v1", protocol: "responses" }).STILLFAIL_API_KEY, "none");
  assert.ok(!needsKey("api-provider", "custom") && needsKey("api-provider", "groq") && needsKey("opencode-go", undefined));
});

test("Command Code and Open Design are gateways reached with a bearer key on all three protocols", () => {
  for (const [id, name, root] of [
    ["command-code", "Command Code", "https://api.commandcode.ai/provider"],
    ["open-design", "Open Design", "https://amr-link.open-design.ai"],
  ] as const) {
    assert.equal(groupOf(id), "gateways");
    const via = { provider: id };
    const claude = accessEnv("claude", "api-provider", "k", undefined, via);
    assert.deepEqual([claude.ANTHROPIC_BASE_URL, claude.ANTHROPIC_AUTH_TOKEN, claude.ANTHROPIC_API_KEY, claude.ANTHROPIC_CUSTOM_HEADERS], [root, "k", "", undefined]);
    assert.deepEqual(accessEnv("codex", "api-provider", "k", undefined, via), { STILLFAIL_API_KEY: "k" });
    assert.deepEqual(accessEnv("dsh", "api-provider", "k", undefined, via), { STILLFAIL_DSH_KEY: "k" });
    assert.deepEqual(accessEnv("pi", "api-provider", "k", undefined, via), { STILLFAIL_PI_KEY: "k" });
    const codex = Object.fromEntries(codexOverrides("api-provider", "m", via));
    assert.deepEqual(
      [codex.model_provider, codex.model, codex["model_providers.api.name"], codex["model_providers.api.base_url"], codex["model_providers.api.wire_api"], codex["model_providers.api.env_http_headers"]],
      ['"api"', '"m"', JSON.stringify(name), JSON.stringify(`${root}/v1`), '"responses"', undefined],
    );
    const profile: Profile = { id, runtime: "claude", home: `homes/${id}`, access: { kind: "api-provider", provider: id, key: "k" } };
    assert.deepEqual(dshRoute(profile), { kind: "pi", name, api: "openai-completions", baseURL: `${root}/v1` });
    assert.deepEqual(piRoute(profile), { name, api: "openai-completions", baseURL: `${root}/v1` });
    assert.deepEqual(profileRuntimes(profile), ["claude", "codex", "dsh", "pi", "mar"]);
  }
});

test("opencode go sets up each runtime its own way", () => {
  const claude = accessEnv("claude", "opencode-go", "k", undefined, {});
  assert.equal(claude.ANTHROPIC_BASE_URL, OPENCODE);
  assert.equal(claude.ANTHROPIC_SMALL_FAST_MODEL, "claude-haiku-5-5");
  assert.equal(accessEnv("codex", "opencode-go", "k", undefined, {}).OPENCODE_SESSION, "stillfail-{route}");
  assert.equal(Object.fromEntries(codexOverrides("opencode-go", "m", {})).model, '"m"');
  assert.equal(codexOverrides("subscription", undefined, {}).length, 2);
});

test("an edit the check refuses is not written", () => {
  const data = temp("config");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }] }));
  const file = new ConfigFile(data);
  file.check = checkConfig;
  const before = readFileSync(file.path, "utf8");
  assert.throws(() => file.update((raw) => raw.profiles.push({ id: "Bad", home: "h" })), /profile id "Bad"/);
  assert.equal(readFileSync(file.path, "utf8"), before);
  file.update((raw) => raw.profiles.push({ id: "ok", runtime: "codex", home: "homes/ok" }));
  assert.equal(file.raw().profiles.length, 2);
});

test("a profile on the machine's login loses the 「本机」 it was named with; another keeps its name as written", () => {
  const sub = { runtime: "codex", home: "homes/m", access: { kind: "subscription" } };
  const raw = { profiles: [
    { ...sub, id: "machine-codex", machine: true, name: "b@x.com（本机）" },
    { ...sub, id: "machine-claude", machine: true, name: "Local Claude Code" },
    { ...sub, id: "other", name: "a@x.com（本机）" },
  ] };
  assert.deepEqual(hubConfig(raw, "/x").profiles.map((p) => p.name), ["b@x.com", "Claude Code", "a@x.com（本机）"]);
});

test("google-vertex profile passes checkConfig with a key, runs agy only, is billedPerUse, and builds ADC env with custom overrides", () => {
  const sa = JSON.stringify({
    type: "service_account",
    project_id: "demo-project",
    client_email: "bot@demo-project.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n",
  });
  assert.equal(err({ profiles: [{ id: "vx", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: sa } }] }), "accepted");
  assert.equal(err({ profiles: [{ id: "vx", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex" } }] }), "profile vx: access api-provider needs a key");
  assert.deepEqual(vertexAccount(sa), { project: "demo-project" });
  assert.equal(vertexAccount("{}"), null);
  assert.equal(vertexAccount("not json"), null);

  const profile = hubConfig(
    { profiles: [{ id: "vx", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: sa } }] },
    "/data",
  ).profiles[0]!;
  assert.deepEqual(profileRuntimes(profile), ["agy"]);
  assert.deepEqual(profile.runtimes, ["agy"]);
  assert.equal(profile.runtime, "agy");
  assert.equal(billedPerUse(profile), true);

  const env = profileEnv(profile, "agy");
  assert.deepEqual(env, {
    AGY_ADC_AUTH: "1",
    GOOGLE_CLOUD_PROJECT: "demo-project",
    GOOGLE_CLOUD_LOCATION: "global",
    GOOGLE_APPLICATION_CREDENTIALS: vertexKeyFile(profile.home),
  });
  assert.equal("GEMINI_API_KEY" in env, false);
  assert.deepEqual(profileEnv(profile, "claude"), {});

  const overridden = profileEnv({ ...profile, env: { GOOGLE_CLOUD_LOCATION: "us-central1", GOOGLE_CLOUD_PROJECT: "other-proj" } }, "agy");
  assert.equal(overridden.GOOGLE_CLOUD_LOCATION, "us-central1");
  assert.equal(overridden.GOOGLE_CLOUD_PROJECT, "other-proj");
  assert.equal(overridden.AGY_ADC_AUTH, "1");
  assert.equal(overridden.GOOGLE_APPLICATION_CREDENTIALS, vertexKeyFile(profile.home));
  assert.equal(overridden.GEMINI_API_KEY, undefined);
});

test("a subscription runs only what its tier's check lists of the models it names; a key, a gateway or no list yet keeps them all", () => {
  const raw = {
    profiles: [
      { id: "free-codex", runtime: "codex", home: "homes/fc", access: { kind: "subscription" }, model: "gpt-6.2-astra", models: ["gpt-6.1-terra", "gpt-6.2-astra"] },
      { id: "pro-codex", runtime: "codex", home: "homes/pc", access: { kind: "subscription" }, model: "gpt-6.2-astra", models: ["gpt-6.2-astra"] },
      { id: "claude-1m", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-opus-5-5[1m]", "claude-fable-5-2"] },
      { id: "unchecked-sub", runtime: "codex", home: "homes/us", access: { kind: "subscription" }, models: ["gpt-6.2-astra"] },
      { id: "empty-sub", runtime: "codex", home: "homes/es", access: { kind: "subscription" }, models: ["gpt-6.2-astra"] },
      { id: "api-key", home: "homes/ak", access: { kind: "api-provider", provider: "openai", key: "k" }, model: "custom-preview-model", models: ["custom-preview-model"] },
      { id: "gateway", runtime: "codex", home: "homes/gw", access: { kind: "api-provider", provider: "custom", endpoint: "https://gateway.example.com/v1", key: "k" }, models: ["gpt-6.2-astra"] },
    ],
  };
  const found: Record<string, string[] | null> = {
    "free-codex": ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-6-luna"],
    "pro-codex": ["gpt-6.1-terra", "gpt-6.2-astra"],
    "claude-1m": ["claude-opus-5-5", "claude-sonnet-5-5"],
    "unchecked-sub": null,
    "empty-sub": [],
    "api-key": ["gpt-6.2-sol"],
    gateway: ["gpt-6.2-sol"],
  };
  const cfg = hubConfig(raw, "/data", (id) => found[id] ?? null);
  const byId = Object.fromEntries(cfg.profiles.map((p) => [p.id, p]));
  assert.deepEqual(byId["free-codex"]!.models, ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-6-luna"]);
  assert.deepEqual(byId["free-codex"]!.named, []);
  assert.equal(byId["free-codex"]!.model, undefined);
  assert.deepEqual(byId["pro-codex"]!.models, ["gpt-6.2-astra", "gpt-6.1-terra"]);
  assert.equal(byId["pro-codex"]!.model, "gpt-6.2-astra");
  assert.deepEqual(byId["claude-1m"]!.models, ["claude-opus-5-5[1m]", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(byId["claude-1m"]!.named, ["claude-opus-5-5[1m]"]);
  assert.deepEqual(byId["unchecked-sub"]!.models, ["gpt-6.2-astra"]);
  assert.deepEqual(byId["empty-sub"]!.models, ["gpt-6.2-astra"]);
  assert.deepEqual(byId["api-key"]!.models, ["custom-preview-model", "gpt-6.2-sol"]);
  assert.deepEqual(byId["api-key"]!.named, ["custom-preview-model"]);
  assert.equal(byId["api-key"]!.model, "custom-preview-model");
  assert.deepEqual(byId["gateway"]!.models, ["gpt-6.2-astra", "gpt-6.2-sol"]);

  // Devin Fusion combinations the check offers to tick (`allowed`) stay when named, and are not run unless named.
  const devin = hubConfig(
    { profiles: [{ id: "dv", runtime: "devin", home: "homes/dv", access: { kind: "subscription" }, models: ["fusion-gpt-6-sol-sidekick-swe-2-medium", "fusion-removed-combo"] }] },
    "/data",
    () => ["gpt-6-sol"],
    () => ["gpt-6-sol", "fusion-gpt-6-sol-sidekick-swe-2-medium", "fusion-other-unticked"],
  );
  assert.deepEqual(devin.profiles[0]!.named, ["fusion-gpt-6-sol-sidekick-swe-2-medium"]);
  assert.deepEqual(devin.profiles[0]!.models, ["fusion-gpt-6-sol-sidekick-swe-2-medium", "gpt-6-sol"]);

  // Closed-catalog agy-only API providers (google-vertex) also drop stale config.json models omitted by live check.models,
  // while keeping configured models when unchecked.
  const sa = JSON.stringify({ type: "service_account", project_id: "p", client_email: "b@p.iam.gserviceaccount.com", private_key: "k" });
  const vertexChecked = hubConfig(
    {
      profiles: [
        { id: "vx", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: sa }, model: "claude-opus-5-5", models: ["claude-opus-5-5", "gemini-4-neon"] },
        { id: "vx-unchecked", home: "homes/vx2", access: { kind: "api-provider", provider: "google-vertex", key: sa }, models: ["claude-opus-5-5", "gemini-4-neon"] },
      ],
    },
    "/data",
    (id) => (id === "vx" ? ["gemini-4-neon", "gemini-4-hydrogen"] : null),
  );
  const vxById = Object.fromEntries(vertexChecked.profiles.map((p) => [p.id, p]));
  assert.deepEqual(vxById.vx!.named, ["gemini-4-neon"]);
  assert.deepEqual(vxById.vx!.models, ["gemini-4-neon", "gemini-4-hydrogen"]);
  assert.equal(vxById.vx!.model, undefined);
  assert.deepEqual(vxById["vx-unchecked"]!.models, ["claude-opus-5-5", "gemini-4-neon"]);

  // Valid agy thinking-tier spellings (e.g. gemini-4-neon-high) stay in named and model when agyCatalog folds
  // gemini-4-neon-low/high into base gemini-4-neon.
  const folded = agyCatalog(["gemini-4-neon-low", "gemini-4-neon-high"]).models;
  assert.deepEqual(folded, ["gemini-4-neon"]);
  const vertexTiered = hubConfig(
    {
      profiles: [
        { id: "vx-tier", home: "homes/vx-tier", access: { kind: "api-provider", provider: "google-vertex", key: sa }, model: "gemini-4-neon-high", models: ["claude-opus-5-5", "gemini-4-neon-high"] },
      ],
    },
    "/data",
    () => folded,
  );
  assert.deepEqual(vertexTiered.profiles[0]!.named, ["gemini-4-neon-high"]);
  assert.equal(vertexTiered.profiles[0]!.model, "gemini-4-neon-high");
  assert.equal(vertexTiered.profiles[0]!.models.includes("claude-opus-5-5"), false);
  assert.equal(vertexTiered.profiles[0]!.models.includes("gemini-4-neon-high"), true);
});

test("allowlist policy separates providers, dates and explicit runtime variants", () => {
  const own = "openai/gpt-oss-120b";
  const other = "groq/gpt-oss-120b";
  const dated = "openai/gpt-oss-120b-20261210";
  const profile = { id: "router", runtime: "claude", models: [own, other, dated], modelPolicy: "allowlist", allowedModels: [own] };
  const found = () => [own, other, dated, "openai/new-model"];
  const p = hubConfig({ profiles: [profile] }, "/data", found).profiles[0]!;
  assert.deepEqual(p.models, [own]);
  assert.deepEqual(p.excludedModels, [other, dated, "openai/new-model"]);
  assert.equal(p.model, own);
  assert.equal(spelling(p, "gpt-oss-120b"), own);
  assert.equal(refusesModel(p, "gpt-oss-120b"), true);
  assert.equal(refusesModel(p, " OPENAI/GPT-OSS-120B[1M] "), false);
  assert.equal(spelling(p, other), null);
  assert.equal(spelling(p, dated), null);
  assert.equal(spelling(p, "gpt-oss-120b-20261210"), null);
  const empty = hubConfig({ profiles: [{ ...profile, allowedModels: [] }] }, "/data", found).profiles[0]!;
  assert.equal(allModelsDisabled(empty), true);
  assert.equal(refusesModel(empty, null), true);
  assert.equal(empty.model, undefined);
});

test("allowlist failover accepts only a unique approved Claude version alias", () => {
  const own = "anthropic/claude-opus-5.5";
  const other = "other/claude-opus-5-5";
  const base = { id: "router", runtime: "claude", models: [own, other], modelPolicy: "allowlist" };
  const one = hubConfig({ profiles: [{ ...base, allowedModels: [own] }] }, "/data").profiles[0]!;
  assert.equal(spelling(one, "claude-opus-5-5"), own);
  assert.equal(spelling(one, other), null);
  assert.equal(spelling(one, "claude-opus-5-5-20261210"), null);
  const two = hubConfig({ profiles: [{ ...base, allowedModels: [own, other] }] }, "/data").profiles[0]!;
  assert.equal(spelling(two, "claude-opus-5-5"), null);
});

test("disabledModels filters enabled models per profile without affecting sibling profiles", () => {
  const raw = {
    profiles: [
      { id: "p1", runtime: "claude", home: "homes/p1", access: { kind: "subscription" }, model: "claude-sonnet-5", disabledModels: ["claude-sonnet-5", "anthropic/claude-haiku-4-5", "removed-model"] },
      { id: "p2", runtime: "claude", home: "homes/p2", access: { kind: "subscription" }, model: "claude-sonnet-5" },
      { id: "unchecked", home: "homes/u", access: { kind: "api-provider", provider: "openai", key: "k" }, model: "gpt-6", disabledModels: ["gpt-6"] },
    ],
  };
  const found: Record<string, string[] | null> = {
    p1: ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5"],
    p2: ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5"],
    unchecked: null,
  };
  const cfg = hubConfig(raw, "/data", (id) => found[id] ?? null);
  const byId = Object.fromEntries(cfg.profiles.map((p) => [p.id, p]));
  assert.deepEqual(byId.p1!.models, ["claude-opus-5-5"]);
  assert.deepEqual(byId.p1!.disabledModels, ["claude-sonnet-5", "claude-haiku-4-5"]);
  assert.equal(byId.p1!.model, undefined);
  assert.deepEqual(byId.p2!.models, ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5"]);
  assert.equal(byId.p2!.disabledModels, undefined);
  assert.equal(byId.p2!.model, "claude-sonnet-5");
  assert.deepEqual(byId.unchecked!.models, []);
  assert.deepEqual(byId.unchecked!.disabledModels, ["gpt-6"]);
  assert.equal(byId.unchecked!.model, undefined);

  // When every disabledModels entry is filtered out (provider dropped it), raw disabledModels must not leak through.
  const stale = hubConfig(
    { profiles: [{ id: "stale", runtime: "claude", home: "homes/s", access: { kind: "subscription" }, disabledModels: ["dropped-model"] }] },
    "/data",
    () => ["claude-opus-5-5"],
  ).profiles[0]!;
  assert.deepEqual(stale.models, ["claude-opus-5-5"]);
  assert.equal(stale.disabledModels, undefined);
  assert.equal("disabledModels" in stale, false);
});

test("disabledModels gate blocks all-disabled default, unstrict fallback, Fusion/agy variants, decision, and title/intent fallbacks", () => {
  const signals = {
    health: () => ({ check: { state: "ok" }, quota: { state: "ok", windows: [] } }),
    load: () => 0,
    lastPicked: () => 0,
    now: () => 1_000,
  };

  // All models disabled: serves(p, null) is false; pickProfile skips it and throws if no other profile remains.
  const allOffCfg = hubConfig(
    {
      profiles: [
        { id: "off", runtime: "claude", home: "homes/off", access: { kind: "subscription" }, disabledModels: ["claude-opus-5-5", "claude-sonnet-5"] },
        { id: "on", runtime: "claude", home: "homes/on", access: { kind: "subscription" }, disabledModels: ["claude-sonnet-5"] },
      ],
    },
    "/data",
    () => ["claude-opus-5-5", "claude-sonnet-5"],
  );
  const off = allOffCfg.profiles[0]!;
  const on = allOffCfg.profiles[1]!;
  assert.equal(serves(off, null), false);
  assert.equal(serves(on, null), true);
  assert.equal(pickProfile([off, on], null, signals, true).id, "on");
  assert.equal(pickProfile([off, on], null, signals, false).id, "on");
  assert.throws(() => pickProfile([off], null, signals, true), /no profile has any model enabled/);
  assert.throws(() => pickProfile([off], null, signals, false), /no profile has any model enabled/);

  // Explicit disabledModels must not take the strict=false "bound before models were enabled" fallback.
  assert.throws(() => pickProfile([off, on], "claude-sonnet-5", signals, false), /no profile has claude-sonnet-5 enabled/);
  assert.equal(fitsModel([off, on], off, "claude-sonnet-5"), false);
  assert.equal(fitsModel([off, on], on, "claude-sonnet-5"), false);

  // An unchecked profile without disabledModels still takes the strict=false fallback while a disabled profile is skipped.
  const unchecked = hubConfig(
    { profiles: [{ id: "u", runtime: "claude", home: "homes/u", access: { kind: "subscription" } }] },
    "/data",
    () => null,
  ).profiles[0]!;
  assert.equal(pickProfile([on, unchecked], "claude-sonnet-5", signals, false).id, "u");
  assert.equal(fitsModel([on, unchecked], on, "claude-sonnet-5"), false);
  assert.equal(fitsModel([on, unchecked], unchecked, "claude-sonnet-5"), true);

  // Devin Fusion and agy variants through hubConfig without hand-listing the disabled entry in `models` or `check.models`.
  const devin = hubConfig(
    {
      profiles: [{
        id: "dv",
        runtime: "devin",
        home: "homes/dv",
        access: { kind: "subscription" },
        disabledModels: ["fusion-gpt-6-sol-sidekick-swe-2-medium"],
      }],
    },
    "/data",
    () => ["gpt-6-sol"],
    () => ["gpt-6-sol", "fusion-gpt-6-sol-sidekick-swe-2-medium"],
  ).profiles[0]!;
  assert.deepEqual(devin.disabledModels, ["fusion-gpt-6-sol-sidekick-swe-2-medium"]);
  assert.equal(runs(devin, "gpt-6-sol"), true);
  assert.equal(spelling(devin, "fusion-gpt-6-sol-sidekick-swe-2-medium"), null);
  assert.equal(runs(devin, "fusion-gpt-6-sol-max-sidekick-swe-2-medium"), false);

  const agy = hubConfig(
    {
      profiles: [{
        id: "ag",
        runtime: "agy",
        home: "homes/ag",
        access: { kind: "subscription" },
        disabledModels: ["gemini-4-pro-high"],
      }],
    },
    "/data",
    () => ["gemini-4-pro-low"],
  ).profiles[0]!;
  assert.deepEqual(agy.disabledModels, ["gemini-4-pro-high"]);
  assert.equal(runs(agy, "gemini-4-pro-low"), true);
  assert.equal(spelling(agy, "gemini-4-pro-high"), null);
  assert.equal(runs(agy, "gemini-4-pro-high"), false);

  // Shared Node/Pion modelDisabled parity table: context suffixes, modelKey spellings, Devin Fusion, and agy tiers.
  const parityCases: Array<{ rt: "claude" | "agy" | "devin"; disabled: string[]; query: string; blocked: boolean }> = [
    { rt: "claude", disabled: ["claude-opus-5-5"], query: "claude-opus-5-5", blocked: true },
    { rt: "claude", disabled: ["claude-opus-5-5"], query: "claude-opus-5-5[1m]", blocked: true },
    { rt: "claude", disabled: ["claude-opus-5-5[1m]"], query: "claude-opus-5-5[1m]", blocked: true },
    { rt: "claude", disabled: ["claude-opus-5-5[1m]"], query: "claude-opus-5-5", blocked: false },
    { rt: "claude", disabled: ["claude-sonnet-4-5"], query: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", blocked: true },
    { rt: "claude", disabled: ["claude-sonnet-4.5@20250929"], query: "claude-sonnet-4-5", blocked: true },
    { rt: "claude", disabled: ["claude-sonnet-4-5"], query: "claude-sonnet-4.5@20250929[1m]", blocked: true },
    { rt: "agy", disabled: ["gemini-4-pro-high"], query: "gemini-4-pro-high", blocked: true },
    { rt: "agy", disabled: ["gemini-4-pro-high"], query: "gemini-4-pro-low", blocked: false },
    { rt: "agy", disabled: ["gemini-4-pro"], query: "gemini-4-pro-high", blocked: true },
    { rt: "devin", disabled: ["fusion-gpt-6-sol-sidekick-swe-2-medium"], query: "fusion-gpt-6-sol-sidekick-swe-2-medium", blocked: true },
    { rt: "devin", disabled: ["fusion-gpt-6-sol-sidekick-swe-2-medium"], query: "fusion-gpt-6-sol-high-sidekick-swe-2-medium", blocked: true },
    { rt: "devin", disabled: ["fusion-gpt-6-sol-sidekick-swe-2-medium"], query: "gpt-6-sol", blocked: false },
  ];
  for (const tc of parityCases) {
    const p = hubConfig(
      { profiles: [{ id: "t", runtime: tc.rt, home: "homes/t", disabledModels: tc.disabled }] },
      "/data",
      () => null,
    ).profiles[0]!;
    assert.equal(refusesModel(p, tc.query), tc.blocked, `parity ${tc.rt} disabled=${tc.disabled.join(",")} query=${tc.query}`);
  }

  // Decision fingerprint and resolvedModel refuse a disabled model immediately.
  const decBefore = hubConfig(
    { profiles: [{ id: "ds", home: "homes/ds", access: { kind: "api-provider", provider: "deepseek", key: "k" }, models: ["deepseek-v4-flash"] }] },
    "/data",
    () => ["deepseek-v4-flash", "deepseek-v4"],
  ).profiles[0]!;
  const decAfter = hubConfig(
    { profiles: [{ id: "ds", home: "homes/ds", access: { kind: "api-provider", provider: "deepseek", key: "k" }, models: ["deepseek-v4-flash"], disabledModels: ["deepseek-v4-flash"] }] },
    "/data",
    () => ["deepseek-v4-flash", "deepseek-v4"],
  ).profiles[0]!;
  const cap = { state: "ready", detail: "ok", reason: "found", model: "deepseek-v4-flash", provider: "chat_logprobs" as const, models: ["deepseek-v4-flash"], fingerprint: fingerprint(decBefore) };
  assert.ok(resolvedModel(decBefore, cap, "deepseek-v4-flash"));
  assert.notEqual(fingerprint(decBefore), fingerprint(decAfter));
  assert.equal(resolvedModel(decAfter, cap, "deepseek-v4-flash"), undefined);
  assert.equal(resolvedModel(decAfter, { ...cap, fingerprint: fingerprint(decAfter) }, "deepseek-v4-flash"), undefined);

  // Title completion and selection-intent fallbacks refuse disabled models.
  const dsRunOn = { ...decAfter, spelling: (m: string) => spelling(decAfter, m) };
  assert.equal(titleCompletion(dsRunOn, null, "s1"), null);
  assert.equal(titleCompletion(dsRunOn, "deepseek-v4-flash", "s1"), null);
  assert.equal(titleCompletion(dsRunOn, "deepseek-v4", "s1")?.model, "deepseek-v4");

  const haikuOff = hubConfig(
    { profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" }, disabledModels: ["claude-haiku-5"] }] },
    "/data",
    () => ["claude-opus-5-5", "claude-haiku-5"],
  ).profiles[0]!;
  assert.equal(pickHaikuModel({ ...haikuOff, spelling: (m: string) => spelling(haikuOff, m) }), undefined);
  assert.equal(pickHaikuModel({ ...off, spelling: (m: string) => spelling(off, m) }), undefined);
});
