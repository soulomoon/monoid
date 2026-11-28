import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodebuddyDriver, codebuddyCatalog, codebuddyEnv, codebuddyTranscripts } from "../src/agents/codebuddy.ts";
import type { AgentSession, OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";

const data = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "cb-") : "/tmp/cb-");
const drivers: CodebuddyDriver[] = [];
after(async () => { await Promise.all(drivers.map((d) => d.shutdown())); rmSync(data, { recursive: true, force: true }); });
let count = 0;
function setup(extraEnv: Record<string, string> = {}) {
  const i = ++count, home = join(data, `home-${i}`), dump = join(data, `dump-${i}`);
  mkdirSync(home, { recursive: true });
  const fake = fileURLToPath(new URL("./fake", import.meta.url));
  const options: OpenOptions = {
    key: `codebuddy-test-${i}`, profile: { id: `cb-${i}`, runtime: "codebuddy", home, access: { kind: "subscription" }, env: { PATH: `${fake}${delimiter}${process.env.PATH}`, FAKE_DUMP: dump, ...extraEnv } },
    cwd: data, instructions: "Use chat_post to answer.", mcpToken: "test-token", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test", model: "test-model",
  };
  const driver = new CodebuddyDriver({ data }); drivers.push(driver);
  const events: RuntimeEvent[] = [];
  return { options, events, driver, dump, home };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error("timed out"); await new Promise((resolve) => setTimeout(resolve, 20)); }
}
const ended = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
const messages = (dump: string) => readFileSync(`${dump}.rpc`, "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("ACP session starts with isolated configuration, station tools and instructions, streams and resumes", async () => {
  const { options, events, driver, dump, home } = setup();
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("world");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  const started = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
  assert.deepEqual(started.args, ["--acp", "--model", "test-model"]);
  assert.equal(started.config, join(home, "codebuddy", "config"));
  assert.equal(started.home, join(home, "codebuddy", "home"));
  const sent = messages(dump);
  assert.equal(sent[0].method, "initialize");
  const open = sent.find((m) => m.method === "session/new");
  assert.deepEqual(open.params.mcpServers, [{ type: "http", name: "stillfail", url: options.mcpUrl, headers: [{ name: "Authorization", value: "Bearer test-token" }] }]);
  assert.match(sent.find((m) => m.method === "session/prompt").params.prompt[0].text, /Use chat_post to answer\.[\s\S]*world/);
  const id = session.id();
  await session.dispose();
  const transcript = join(codebuddyTranscripts(home), `${id}.jsonl`);
  const before = readFileSync(transcript, "utf8");
  assert.match(before, /hello world/);
  events.length = 0;
  const resumed = await driver.open({ ...options, resume: id }, (e) => events.push(e));
  await resumed.prompt("again");
  await until(() => ended(events).length === 1);
  await resumed.dispose();
  assert.doesNotMatch(readFileSync(transcript, "utf8"), /old replay/);
  assert.ok(messages(dump).some((m) => m.method === "session/load"));
});

test("cancel and per-call permission do not grant persistent access", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hold");
  await until(() => events.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === "holding"));
  await session.abort();
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "aborted" } });
  await session.prompt("ask");
  await until(() => ended(events).length === 2);
  const permission = messages(dump).find((m) => m.id === "permission" && m.result);
  assert.equal(permission.result.outcome.optionId, "once");
  await session.dispose();
});

test("a signed-out ACP peer reports authentication and unsafe session ids are rejected", async () => {
  const { options, driver } = setup({ FAKE_AUTH_REQUIRED: "1" });
  await assert.rejects(driver.open(options, () => {}), /Authentication required/);
  await assert.rejects(driver.models(options.profile), /Authentication required/);
  await assert.rejects(driver.open({ ...options, resume: "../escape" }, () => {}), /invalid CodeBuddy session id/);
});

test("model discovery probes inventory without station credentials or a prompt", async () => {
  const { options, driver, dump } = setup();
  assert.deepEqual(await driver.models(options.profile), ["model-a", "model-b"]);
  const sent = messages(dump);
  assert.deepEqual(sent.find((m) => m.method === "session/new").params.mcpServers, []);
  assert.equal(sent.some((m) => m.method === "session/prompt"), false);
  assert.equal(readFileSync(`${dump}.rpc`, "utf8").includes(options.mcpToken), false);
  assert.deepEqual(codebuddyCatalog(undefined), []);
  assert.equal(codebuddyCatalog({ availableModels: Array.from({ length: 100 }, (_, i) => ({ modelId: `model-${i}` })) }).length, 50);
});

test("another account's ambient credentials are not inherited", async () => {
  const { options } = setup();
  const saved = process.env.MACHINE_CODEBUDDY_SECRET;
  process.env.MACHINE_CODEBUDDY_SECRET = "not-this-profile";
  try { assert.equal((await codebuddyEnv(options)).MACHINE_CODEBUDDY_SECRET, undefined); }
  finally { if (saved === undefined) delete process.env.MACHINE_CODEBUDDY_SECRET; else process.env.MACHINE_CODEBUDDY_SECRET = saved; }
});

test("profiles do not inherit each other's HOME or Windows account directories", async () => {
  const a = setup(), b = setup();
  const p = { ...a.options.profile, env: { ...a.options.profile.env as Record<string, string>, userprofile: "/foreign", appdata: "/foreign", localappdata: "/foreign", homedrive: "C:", homepath: "/foreign" } };
  const first = await codebuddyEnv({ ...a.options, profile: p });
  const second = await codebuddyEnv(b.options);
  assert.equal(first.HOME, join(a.home, "codebuddy", "home"));
  assert.equal(second.HOME, join(b.home, "codebuddy", "home"));
  assert.notEqual(first.HOME, second.HOME);
  assert.equal(first.USERPROFILE, first.HOME);
  assert.equal(first.APPDATA, join(first.HOME!, "AppData", "Roaming"));
  assert.equal(first.LOCALAPPDATA, join(first.HOME!, "AppData", "Local"));
  for (const key of ["userprofile", "appdata", "localappdata", "homedrive", "homepath"]) assert.equal(first[key], undefined);
});

test("Windows profile environment overrides inherited names without regard to case", { skip: process.platform !== "win32" }, async () => {
  const { options, home } = setup();
  const path = join(home, "profile-bin"), userHome = join(home, "profile-home"), config = join(home, "profile-config");
  const vars: Record<string, string> = { ...options.profile.env as Record<string, string>, path, home: userHome, codebuddy_config_dir: config, http_proxy: "http://proxy.example", no_proxy: "example.com" };
  delete vars.PATH;
  const env = await codebuddyEnv({ ...options, profile: { ...options.profile, env: vars } });
  assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase() === "PATH"), ["PATH"]);
  assert.equal(env.PATH, path);
  assert.equal(env.HOME, userHome);
  assert.equal(env.CODEBUDDY_CONFIG_DIR, config);
  assert.equal(env.NO_PROXY, "example.com,localhost,127.0.0.1,::1");
  assert.equal(Object.keys(env).length, new Set(Object.keys(env).map((key) => key.toUpperCase())).size);
});

test("a profile can launch a Node CLI entrypoint without a HOME-dependent wrapper or PATH", async () => {
  const entrypoint = fileURLToPath(new URL("./fake/codebuddy.mjs", import.meta.url));
  const { options, driver, events, dump, home } = setup({ STILLFAIL_CODEBUDDY_ENTRYPOINT: entrypoint, PATH: join(data, "empty-path") });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("direct");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  await session.dispose();
  const started = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
  assert.equal(started.home, join(home, "codebuddy", "home"));
  assert.equal(started.config, join(home, "codebuddy", "config"));
  for (const bad of ["relative.js", ""]) {
    const profile = { ...options.profile, env: { ...options.profile.env as Record<string, string>, STILLFAIL_CODEBUDDY_ENTRYPOINT: bad } };
    await assert.rejects(driver.open({ ...options, profile }, () => {}), /STILLFAIL_CODEBUDDY_ENTRYPOINT must be an absolute path/);
  }
});

test("an explicit CLI account is used, and a resumed session stays in its original account", async () => {
  const { options, driver, events, dump, home } = setup();
  const first = join(home, "existing-account"), second = join(home, "other-account");
  const firstHome = join(home, "existing-user"), secondHome = join(home, "other-user");
  const profile = { ...options.profile, env: { ...options.profile.env as Record<string, string>, CODEBUDDY_CONFIG_DIR: first, HOME: firstHome } };
  const session = await driver.open({ ...options, profile }, (e) => events.push(e));
  await session.prompt("first");
  await until(() => ended(events).length === 1);
  const id = session.id();
  await session.dispose();
  const changed = { ...profile, env: { ...profile.env, CODEBUDDY_CONFIG_DIR: second, HOME: secondHome } };
  const resumed = await driver.open({ ...options, profile: changed, resume: id }, (e) => events.push(e));
  await resumed.dispose();
  const launches = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(launches.map((launch) => launch.config), [first, first]);
  assert.deepEqual(launches.map((launch) => launch.home), [firstHome, firstHome]);
  assert.deepEqual(launches.map((launch) => launch.userprofile), [firstHome, firstHome]);
  const bad = { ...profile, env: { ...profile.env, CODEBUDDY_CONFIG_DIR: "relative" } };
  await assert.rejects(driver.open({ ...options, profile: bad }, () => {}), /must be an absolute path/);
  const badHome = { ...profile, env: { ...profile.env, HOME: "relative" } };
  await assert.rejects(driver.open({ ...options, profile: badHome }, () => {}), /HOME must be an absolute path/);
});

test("reasoning effort is passed to the CLI and applied on reopening a session", async () => {
  const { options, driver, events, dump } = setup();
  const session = await driver.open({ ...options, effort: "high" }, (e) => events.push(e));
  assert.equal((session as AgentSession).retune, undefined, "a change needs a new process");
  await session.prompt("first");
  await until(() => ended(events).length === 1);
  const id = session.id();
  await session.dispose();
  const resumed = await driver.open({ ...options, resume: id, effort: "medium" }, (e) => events.push(e));
  await resumed.dispose();
  const launches = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(launches.map((launch) => launch.args), [
    ["--acp", "--model", "test-model", "--effort", "high"],
    ["--acp", "--model", "test-model", "--effort", "medium"],
  ]);
  await assert.rejects(driver.open({ ...options, effort: "not-a-level" }, () => {}), /unsupported CodeBuddy reasoning effort/);
});
