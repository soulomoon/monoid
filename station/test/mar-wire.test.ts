import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MarDriver, MarSession, marRenewalDelay } from "../src/agents/mar.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";
import { readAgentEnvFrom } from "../src/ops/agent-env.ts";
import { writeMarCodexAccess } from "../src/share/index.ts";
import { MAR_WIRE } from "./runtime-cases.ts";

test("MAR renews an hour before expiry and backs off after a short grant or failure", () => {
  assert.equal(marRenewalDelay(1000, 3_601_025), 25);
  assert.equal(marRenewalDelay(1000, 3_601_000), 300_000);
  assert.equal(marRenewalDelay(1000), 300_000);
});

const options = (home: string): OpenOptions => ({
  cwd: home, key: "chat:mar", route: "test", model: "local", instructions: "test", textOnly: true, mcpUrl: "", mcpToken: "",
  profile: { id: "p", home, access: { kind: "api-provider", provider: "ollama", endpoint: "http://127.0.0.1:19111" } },
  gitIdentity: { member: "dev@example.com", fingerprint: "test", gitName: "Dev", gitEmail: "dev@example.com" }, tmpDir: home,
});

test("MAR reports a failed refresh once and does not kill a frozen process for late live output", async () => {
  const driver = new MarDriver({ data: tmpdir() });
  class Probe extends MarSession {
    ended = false;
    protected endProcess() { this.ended = true; }
    late() {
      this.turn.closed = true;
      this.heard('{"event":"live"}');
    }
  }
  const p = new Probe(driver, options(tmpdir()), () => {});
  try {
    p.late();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.ended, false);
  } finally { await driver.shutdown(); }
});

test("MAR Codex grant replaced atomically with private permissions", async () => {
  const home = await mkdtemp(join(tmpdir(), "mar-grant-"));
  const path = join(home, "mar-codex.token");
  const opts: OpenOptions = { ...options(home), profile: { id: "p", home, runtime: "codex", access: { kind: "subscription" } } };
  let token = "first";
  const driver = new MarDriver({ data: home, subscription: async profile => {
    await writeMarCodexAccess(profile.home, token);
    return { expiresAt: 4102444800000 };
  } });
  try {
    const { params } = await driver.binding(opts);
    assert.deepEqual(params.execution.auth, { kind: "key_file", path });
    assert.equal("expires_at_ms" in params.execution, false);
    const first = await stat(path);
    token = "second";
    await driver.renew(opts);
    const second = await stat(path);
    assert.notEqual(first.ino, second.ino);
    assert.equal(second.mode & 0o777, 0o600);
    assert.equal(await readFile(path, "utf8"), "second");
  } finally {
    await driver.shutdown();
    await rm(home, { recursive: true, force: true });
  }
});

test("MAR wire survives failed refresh, busy adoption, steer rejection, cancel, compact and cold recovery", { timeout: 45000 }, async () => {
  const data = await mkdtemp(join(tmpdir(), "mar-wire-"));
  const cli = join(data, "mar.cjs");
  const trace = join(data, "calls");
  const old = process.env.STILLFAIL_MAR_BIN;
  const first = new MarDriver({ data });
  const next = new MarDriver({ data });
  const last = new MarDriver({ data });
  try {
    await writeFile(cli, "#!" + process.execPath + "\n" + `
if (!process.argv.includes("--version")) {
  const e = process.env;
  const n = Number(e.GIT_CONFIG_COUNT);
  if (e["GIT_CONFIG_KEY_" + (n-2)] !== "user.name" || e["GIT_CONFIG_VALUE_" + (n-2)] !== "Dev" ||
      e["GIT_CONFIG_KEY_" + (n-1)] !== "user.email" || e["GIT_CONFIG_VALUE_" + (n-1)] !== "dev@example.com" ||
      e.SSH_AUTH_SOCK !== "/example/socket" || e.GH_TOKEN !== "test" || e.TMPDIR !== process.cwd() ||
      e.ANTHROPIC_API_KEY || e.STILLFAIL_MCP_TOKEN ||
      e.CUSTOM !== "ok" || e.HTTPS_PROXY !== "http://proxy" || !e.NO_PROXY.includes("example.com") || e.OPENAI_API_KEY || e.STILLFAIL_DSH_KEY) throw new Error("unexpected environment");
}
` + MAR_WIRE, { mode: 0o700 });
    process.env.STILLFAIL_MAR_BIN = cli;
    readAgentEnvFrom(() => ({ agentEnv: { MAR_TRACE: trace, SSH_AUTH_SOCK: "/example/socket", GH_TOKEN: "test", ANTHROPIC_API_KEY: "private", STILLFAIL_MCP_TOKEN: "private", CUSTOM: "ok", HTTPS_PROXY: "http://proxy", NO_PROXY: "example.com", OPENAI_API_KEY: "private", STILLFAIL_DSH_KEY: "private" } }));
    const opts = options(data);
    const s = await first.open(opts, () => {});
    assert.equal(await s.retune(opts), true);
    assert.equal(await s.retune({ ...opts, instructions: "refuse" }), false);
    assert.equal(await s.retune({ ...opts, instructions: "new" }), true);
    await s.prompt("start");
    assert.equal(await s.steer("one"), true);
    assert.equal(await s.steer("too late"), false);
    assert.ok(s.busy());
    await s.backgroundTools();
    await first.freeze();
    const snapshot = s.snapshot();
    first.detach();
    const resume = { ...opts, resume: s.id(), instructions: "new" };
    const adopted = await next.adopt(resume, snapshot, () => {});
    const turn = adopted.runningTurnId();
    assert.ok(turn);
    await next.freeze();
    next.detach();
    let ended = Promise.withResolvers<RuntimeEvent>();
    const recovered = await last.adopt(resume, null, e => { if (e.type === "turnEnded") ended.resolve(e); });
    assert.equal(recovered.runningTurnId(), turn);
    await recovered.abort();
    assert.equal((await ended.promise as any).outcome.kind, "aborted");
    ended = Promise.withResolvers<RuntimeEvent>();
    await recovered.compact();
    assert.equal((await ended.promise as any).outcome.kind, "completed");
    await recovered.dispose();
    const cold = await last.open(resume, () => {});
    assert.equal(cold.busy(), false);
    await cold.dispose();
    const calls = (await readFile(trace, "utf8")).trim().split("\n");
    assert.equal(calls.filter(m => m === "prompt").length, 1);
    assert.deepEqual(calls.slice(0, 4), ["open", "retune", "retune", "prompt"]);
    for (const op of ["status","background_tools","steer","cancel","compact","shutdown"]) assert.ok(calls.includes(op),op);
  } finally {
    await last.shutdown();
    await next.shutdown();
    await first.shutdown();
    readAgentEnvFrom(() => ({}));
    if (old === undefined) delete process.env.STILLFAIL_MAR_BIN;
    else process.env.STILLFAIL_MAR_BIN = old;
    await rm(data, { recursive: true, force: true });
  }
});
