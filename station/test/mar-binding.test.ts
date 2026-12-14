import assert from "node:assert/strict";
import test from "node:test";
import { marBinding } from "../src/agents/mar-execution.ts";
import { profileRuntimes } from "../src/agents/profiles.ts";
import { marEnv } from "../src/agents/mar-bin.ts";
import type { OpenOptions } from "../src/agents/runtime.ts";

const opts: OpenOptions = {
  key: "chat:mar", cwd: "/example", route: "r", model: "unknown-local-model", instructions: "", textOnly: true, mcpUrl: "", mcpToken: "",
  profile: { id: "local", home: "/example", access: { kind: "api-provider", provider: "ollama", endpoint: "http://127.0.0.1:19111" } },
};

test("MAR keeps benign session variables and excludes provider credentials", () => {
  const keep = { CUSTOM: "value", SSH_AUTH_SOCK: "/example/socket", GH_TOKEN: "test", API_KEY_FILE: "example", TMPDIR: "/example", NO_PROXY: "local", HTTPS_PROXY: "http://proxy", GIT_AUTHOR_NAME: "Dev" };
  assert.deepEqual(marEnv({
    ...keep,
    OPENAI_API_KEY: "private",
    ANTHROPIC_BASE_URL: "private",
    STILLFAIL_DSH_KEY: "private",
    ANTHROPIC_API_KEY: "private",
    STILLFAIL_MCP_TOKEN: "private",
    MOONSHOT_API_KEY: "private",
    KIMI_API_KEY: "private",
    OPENROUTER_API_KEY: "private",
    OPENCODE_GO_API_KEY: "private",
    OPENCODE_API_KEY: "private",
  }), keep);
});

test("MAR local models do not need a catalog entry", async () => {
  const { params } = await marBinding("/example", opts);
  assert.deepEqual(params.execution.limits, { context_window: 128000, max_output_tokens: 8192 });
  assert.ok((await marBinding("/example", { ...opts, context: 4096 })).params.execution.limits.max_output_tokens < 4096);
});

test("MAR excludes Claude subscriptions and uses only the Codex execution file", async () => {
  const base = { id: "test", home: "/example", access: { kind: "subscription" } };
  const claude = { ...base, runtime: "claude" as const };
  const codex = { ...base, runtime: "codex" as const };
  assert.deepEqual(profileRuntimes(claude), ["claude"]);
  assert.deepEqual(profileRuntimes(codex), ["codex", "mar"]);
  const grant = async () => ({ token: "private", account: "a", expiresAt: 4102444800000 });
  await assert.rejects(marBinding("/example", { ...opts, profile: claude }, grant), /subscription/);
  const { params, lease, grantExpiresAt } = await marBinding("/example", { ...opts, profile: codex }, grant);
  assert.equal(grantExpiresAt, 4102444800000);
  assert.equal(lease.kind, "hot_reloadable");
  assert.equal(lease.expiresAtMs, null);
  assert.equal("expires_at_ms" in params.execution, false);
  assert.doesNotMatch(JSON.stringify(params), /4102444800000/);
  for (const expiresAt of [1, 4102444800000.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    await assert.rejects(marBinding("/example", { ...opts, profile: codex }, async () => ({ expiresAt })), /expired/);
  }
  assert.deepEqual(params.execution.auth, { kind: "key_file", path: "/example/mar-codex.token" });
  assert.doesNotMatch(JSON.stringify(params), /private/);
});
