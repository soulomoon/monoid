// What an npm install of a runtime downloads that the station measures (src/updates/npm-builds.ts): the package and
// its build for this machine, as the registry names them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSpecs, npmBuildsOf, registryAsk, registryIn } from "../src/updates/npm-builds.ts";

const buildSpec = (pkg: string, optional: unknown, platform: string, musl: boolean) => {
  const specs = buildSpecs(pkg, optional, platform, musl).filter((s) => !s.anyLibc);
  return specs.length === 0 ? null : { name: specs[0]!.name, version: specs[0]!.version };
};

test("a package's build for this machine, as its optional dependencies name it", () => {
  const grok = { "@xai-official/grok-linux-x64": "1.0.106", "@xai-official/grok-darwin-arm64": "1.0.106" };
  assert.deepEqual(buildSpec("@xai-official/grok", grok, "linux-x64", false), { name: "@xai-official/grok-linux-x64", version: "1.0.106" });
  assert.equal(buildSpec("@xai-official/grok", grok, "win32-arm64", false), null);
  // Codex's: its own package, at a version for each platform.
  const codex = { "@openai/codex-linux-x64": "npm:@openai/codex@0.177.3-linux-x64" };
  assert.deepEqual(buildSpec("@openai/codex", codex, "linux-x64", false), { name: "@openai/codex", version: "0.177.3-linux-x64" });
  // musl: a build for it, by either name, else none (npm picks).
  const claude = { "@anthropic-ai/claude-code-linux-x64": "2.1.0", "@anthropic-ai/claude-code-linux-x64-musl": "2.1.0" };
  assert.deepEqual(buildSpec("@anthropic-ai/claude-code", claude, "linux-x64", true), { name: "@anthropic-ai/claude-code-linux-x64-musl", version: "2.1.0" });
  const copilot = { "@microsoft/copilot-sdk-linux-x64": "2.0.12", "@microsoft/copilot-sdk-linuxmusl-x64": "2.0.12" };
  assert.deepEqual(buildSpec("@microsoft/copilot-sdk", copilot, "linux-x64", true), { name: "@microsoft/copilot-sdk-linuxmusl-x64", version: "2.0.12" });
  // On musl, one named for the platform alone is tried last, taken where it keeps to no other libc (npmBuildsOf).
  assert.deepEqual(buildSpecs("@xai-official/grok", grok, "linux-x64", true), [{ name: "@xai-official/grok-linux-x64", version: "1.0.106", anyLibc: true }]);
  assert.deepEqual(buildSpecs("@anthropic-ai/claude-code", claude, "linux-x64", true).map((s) => s.name), ["@anthropic-ai/claude-code-linux-x64-musl", "@anthropic-ai/claude-code-linux-x64"]);
  // A range is not asked of the registry.
  assert.equal(buildSpec("x", { "x-linux-x64": "^1.0.0" }, "linux-x64", false), null);
  assert.equal(buildSpec("x", undefined, "linux-x64", false), null);
});

test("the package's tarball and its build's, read from the registry", async () => {
  const docs: Record<string, unknown> = {
    "r/@cursor/sdk/latest": { version: "1.6.0", dist: { tarball: "t/sdk.tgz" }, optionalDependencies: { "@cursor/sdk-linux-x64": "1.6.0" } },
    "r/@cursor/sdk-linux-x64/1.6.0": { dist: { tarball: "t/sdk-linux-x64.tgz" } },
    "r/pi/latest": { version: "1.10.0", dist: { tarball: "t/pi.tgz" } },
    "r/gone/latest": { name: "gone" },
    "r/codex/latest": { version: "0.1.0", dist: { tarball: "t/codex.tgz" }, optionalDependencies: { "codex-linux-x64": "npm:codex@0.1.0-linux-x64" } },
    "r/codex/0.1.0-linux-x64": { os: ["linux"], cpu: ["x64"], dist: { tarball: "t/codex-linux-x64.tgz" } },
    "r/glibc/latest": { version: "1.0.0", dist: { tarball: "t/glibc.tgz" }, optionalDependencies: { "glibc-linux-x64": "1.0.0" } },
    "r/glibc-linux-x64/1.0.0": { libc: ["glibc"], dist: { tarball: "t/glibc-linux-x64.tgz" } },
  };
  const fetchJson = async (url: string) => {
    if (!(url in docs)) throw new Error(`${url}: 404`);
    return docs[url];
  };
  assert.deepEqual(await npmBuildsOf("r", "@cursor/sdk", "linux-x64", false, fetchJson), { version: "1.6.0", tarballs: ["t/sdk.tgz", "t/sdk-linux-x64.tgz"] });
  // No build for this machine: the package alone.
  assert.deepEqual(await npmBuildsOf("r", "@cursor/sdk", "win32-arm64", false, fetchJson), { version: "1.6.0", tarballs: ["t/sdk.tgz"] });
  assert.deepEqual(await npmBuildsOf("r", "pi", "linux-x64", false, fetchJson), { version: "1.10.0", tarballs: ["t/pi.tgz"] });
  assert.equal(await npmBuildsOf("r", "gone", "linux-x64", false, fetchJson), null);
  // musl: Codex's build for Linux keeps to no libc, so it is this machine's; a glibc one is not.
  assert.deepEqual(await npmBuildsOf("r", "codex", "linux-x64", true, fetchJson), { version: "0.1.0", tarballs: ["t/codex.tgz", "t/codex-linux-x64.tgz"] });
  assert.deepEqual(await npmBuildsOf("r", "glibc", "linux-x64", true, fetchJson), { version: "1.0.0", tarballs: ["t/glibc.tgz"] });
});

test("the registry npm installs a package from, as its config says it", () => {
  assert.deepEqual(registryAsk("@openai/codex"), ["config", "get", "--global", "registry", "@openai:registry"]);
  assert.deepEqual(registryAsk("pi"), ["config", "get", "--global", "registry"]);
  assert.equal(registryIn("registry=https://registry.npmjs.org/\n@openai:registry=undefined\n", "@openai/codex"), "https://registry.npmjs.org");
  assert.equal(registryIn("registry=https://registry.npmjs.org/\n@openai:registry=https://mirror.example.com/npm/\n", "@openai/codex"), "https://mirror.example.com/npm");
  assert.equal(registryIn("npm warn something\nhttps://registry.npmmirror.com/\n", "pi"), "https://registry.npmmirror.com");
  assert.equal(registryIn("", "pi"), null);
});
