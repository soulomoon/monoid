import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import { classifyFailure, isLegacyMacKiro, KiroDriver, kiroArgs, kiroCatalog, kiroData, kiroEffortAsked, kiroEffortOptions, kiroEffortSet, kiroLevels, kiroMacAuthHome, kiroMacSessionHome, kiroOption, kiroOptionCatalog, noteKiroAccount, outcomeOf, prepareKiroMacAuthHome, prepareKiroMacSessionHome } from "../src/agents/kiro.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { availableEfforts } from "../src/sessions/pool.ts";
import { Store } from "../src/store/store.ts";

const data = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "kiro-") : "/tmp/kiro-");
const drivers: KiroDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  rmSync(data, { recursive: true, force: true });
});
const fake = `${fileURLToPath(new URL("./fake", import.meta.url))}${delimiter}${process.env.PATH}`;
let n = 0;
function setup(env: Record<string, string> = {}) {
  const id = ++n;
  const dump = join(data, `dump-${id}`);
  const options: OpenOptions = {
    key: `kiro-test-${id}`,
    profile: { id: "kiro", runtime: "kiro", home: join(data, `home-${id}`), access: { kind: "subscription" }, env: { PATH: fake, FAKE_DUMP: dump, ...env } },
    cwd: data, instructions: "Use chat_post to answer.", mcpToken: "test-token", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test",
  };
  const events: RuntimeEvent[] = [];
  const driver = new KiroDriver({ data });
  drivers.push(driver);
  return { options, events, driver, dump };
}
async function until(f: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10_000;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const ended = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
// (only complete newline-terminated lines: until() reads them while fake/kiro-cli.mjs appends)
const lines = (path: string) => {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {}
  const nl = raw.lastIndexOf("\n");
  return nl < 0 ? [] : raw.slice(0, nl).split("\n").filter(Boolean).map((s) => JSON.parse(s));
};
const rpc = (dump: string) => lines(`${dump}.rpc`);
const started = (dump: string): string[][] => lines(dump).map((l) => l.args);
const sent = (dump: string, method: string) => rpc(dump).filter((m) => m.method === method).map((m) => m.params);

const FIVE = ["low", "medium", "high", "xhigh", "max"];
const LEVELS = {
  auto: [],
  "claude-opus-5.5": FIVE,
  "claude-sonnet-5.5": FIVE,
  "gpt-5.6-sol": ["none", ...FIVE],
  "kimi-k3": ["low", "high", "max"],
  "claude-haiku-4.5": [],
};
const MODELS = Object.keys(LEVELS);

test("what Kiro says of its models and their effort levels is read in both shapes, as measured of 2.25.0 and 3.7.1", () => {
  assert.deepEqual(kiroArgs(), ["acp", "--trust-all-tools"]);
  assert.deepEqual(kiroCatalog({ currentModelId: "auto", availableModelIds: ["auto", "claude-opus-5.5"] }), ["auto", "claude-opus-5.5"]);
  assert.deepEqual(kiroLevels(["max", "low", "odd", 3, "none"]), ["none", "low", "max"]);
  // 2.25.0's commands: the one shape of each it parses, and what it answers of the current model's levels.
  assert.deepEqual(kiroEffortAsked("sid"), { method: "_kiro.dev/commands/options", params: { sessionId: "sid", command: "effort" } });
  assert.deepEqual(kiroEffortSet("sid", "high"), { method: "_kiro.dev/commands/execute", params: { sessionId: "sid", command: { command: "effort", args: { value: "high" } } } });
  assert.deepEqual(
    kiroEffortOptions({ options: [{ value: "low", label: "low" }, { value: "medium", label: "medium" }, { value: "high", label: "high  [active]" }, { value: "xhigh", label: "xhigh" }, { value: "max", label: "max" }], hasMore: false }),
    { levels: FIVE, active: "high" },
  );
  assert.deepEqual(kiroEffortOptions({ options: [], hasMore: false }), { levels: [], active: null });
  assert.equal(kiroEffortOptions({ success: false }), null);
  // 3.7.1's `configOptions`: the options are known by their category, each model's levels by its `_meta.kiro`.
  const effort = { type: "select", id: "effortLevel", name: "Effort", category: "thought_level", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "xHigh" }, { value: "max", name: "Max" }] };
  const options = [
    { id: "mode", category: "mode", currentValue: "vibe", options: [{ value: "vibe" }, { value: "spec" }] },
    {
      id: "model", category: "model", currentValue: "claude-opus-5.5",
      options: [
        { value: "auto", _meta: { kiro: { rateMultiplier: 1, rateUnit: "Credit", hasEffort: false, thinkingToggleable: false } } },
        { value: "claude-opus-5.5", _meta: { kiro: { rateMultiplier: 2, rateUnit: "Credit", hasEffort: true, effortSchemaPath: "output_config", effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffortLevel: "medium", thinkingToggleable: false } } },
        { value: "kimi-k3", _meta: { kiro: { hasEffort: true, effortLevels: ["low", "high", "max"], defaultEffortLevel: "max" } } },
        { value: "unsaid" },
      ],
    },
    effort,
  ];
  assert.deepEqual(kiroOptionCatalog(options), {
    models: ["claude-opus-5.5", "auto", "kimi-k3", "unsaid"],
    efforts: { auto: [], "claude-opus-5.5": FIVE, "kimi-k3": ["low", "high", "max"] },
    defaults: { "claude-opus-5.5": "medium", "kimi-k3": "max" },
  });
  assert.equal(kiroOption(options, "thought_level")?.id, "effortLevel");
  assert.equal(kiroOption(options, "effortLevel"), null);
  assert.equal(kiroOptionCatalog([effort]), null);
  // What the pickers make of it (sessions/pool.ts): a model's own levels, none for one that has none or said none.
  const catalog = { kiro: kiroOptionCatalog(options)!.efforts };
  assert.deepEqual(availableEfforts("kiro", "kimi-k3", catalog), ["low", "high", "max"]);
  assert.deepEqual(availableEfforts("kiro", "auto", catalog), []);
  assert.deepEqual(availableEfforts("kiro", "unsaid", catalog), []);
});

test("the commands shape: an account's models are walked for their effort levels, each set and asked, no prompt given", async () => {
  const { options, driver, dump } = setup();
  assert.deepEqual(await driver.catalog(options.profile), { models: MODELS, efforts: LEVELS, defaults: {} });
  assert.deepEqual(started(dump), [["acp", "--trust-all-tools"]]);
  // (the model it opened on is asked as it is)
  assert.deepEqual(sent(dump, "session/set_model").map((p) => p.modelId), MODELS.slice(1));
  assert.equal(sent(dump, "_kiro.dev/commands/options").length, MODELS.length);
  assert.deepEqual(sent(dump, "session/new")[0].mcpServers, []);
  assert.equal(rpc(dump).some((m) => m.method === "session/prompt" || m.method === "session/set_config_option" || m.method === "_kiro.dev/commands/execute"), false);
  // (models alone are read from session/new: nothing set or asked)
  const plain = setup();
  assert.deepEqual(await plain.driver.models(plain.options.profile), MODELS);
  assert.equal(rpc(plain.dump).some((m) => m.method === "session/set_model" || m.method === "_kiro.dev/commands/options"), false);
});

test("the commands shape: a CLI without the commands says no levels, the walk ends early, and a session's effort is left as it is", async () => {
  const { options, events, driver, dump } = setup({ FAKE_KIRO_NO_COMMANDS: "1" });
  assert.deepEqual(await driver.catalog(options.profile), { models: MODELS, efforts: {}, defaults: {} });
  assert.deepEqual(sent(dump, "session/set_model").map((p) => p.modelId), MODELS.slice(1, 2));
  const session = await driver.open({ ...options, model: "claude-opus-5.5", effort: "high" }, (e) => events.push(e));
  assert.deepEqual(session.thoughtLevels, []);
  assert.equal(session.retune!({ ...options, model: "claude-opus-5.5", effort: "low" }), true);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  assert.equal(rpc(dump).some((m) => m.method === "_kiro.dev/commands/execute"), false);
  await session.dispose();
});

test("the commands shape: the model is set with session/set_model and the effort with _kiro.dev/commands/execute, in the running process", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open({ ...options, model: "claude-opus-5.5", effort: "high" }, (e) => events.push(e));
  assert.equal(session.optioned(), false);
  assert.deepEqual(session.spawned(), ["acp", "--trust-all-tools"]);
  assert.deepEqual(started(dump), [["acp", "--trust-all-tools"]]);
  assert.equal(session.currentModelId, "claude-opus-5.5");
  assert.deepEqual(session.thoughtLevels, FIVE);
  const set = () => sent(dump, "_kiro.dev/commands/execute").map((p) => p.command);
  assert.deepEqual(sent(dump, "session/set_model").map((p) => p.modelId), ["claude-opus-5.5"]);
  assert.deepEqual(set(), [{ command: "effort", args: { value: "high" } }]);
  // Another effort, between turns: set in the running process before the turn's prompt is given.
  assert.equal(session.retune!({ ...options, model: "claude-opus-5.5", effort: "low" }), true);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(set().slice(1), [{ command: "effort", args: { value: "low" } }]);
  assert.deepEqual(rpc(dump).map((m) => m.method).slice(-3), ["_kiro.dev/commands/options", "_kiro.dev/commands/execute", "session/prompt"]);
  assert.deepEqual(started(dump), [["acp", "--trust-all-tools"]]);
  // The effort it is at already is not set again; one the model lacks is not sent; a model with no levels gets none;
  // none chosen leaves it as it is.
  assert.equal(session.retune!({ ...options, model: "claude-opus-5.5", effort: "low" }), true);
  assert.equal(session.retune!({ ...options, model: "kimi-k3", effort: "medium" }), true);
  assert.equal(session.retune!({ ...options, model: "claude-haiku-4.5", effort: "high" }), true);
  assert.equal(session.retune!({ ...options, model: "gpt-5.6-sol" }), true);
  assert.equal(session.retune!({ ...options, model: "gpt-5.6-sol", effort: "none" }), true);
  assert.equal(session.retune!({ ...options, model: "not-offered", effort: "high" }), false);
  await session.prompt("again");
  await until(() => ended(events).length === 2);
  assert.deepEqual(sent(dump, "session/set_model").map((p) => p.modelId), ["claude-opus-5.5", "kimi-k3", "claude-haiku-4.5", "gpt-5.6-sol"]);
  assert.deepEqual(set().slice(2), [{ command: "effort", args: { value: "none" } }]);
  assert.deepEqual(session.thoughtLevels, ["none", ...FIVE]);
  assert.equal(session.model, "gpt-5.6-sol");
  await session.dispose();
  assert.equal(rpc(dump).some((m) => m.method === "session/set_config_option"), false);
  assert.equal(readFileSync(`${dump}.rpc`, "utf8").includes("thought_level"), false);
});

test("the config-options shape: the model and the effort are set with session/set_config_option by the ids of their options", async () => {
  const { options, events, driver, dump } = setup({ FAKE_KIRO_SHAPE: "options" });
  assert.deepEqual(await driver.catalog(options.profile), {
    models: MODELS,
    efforts: LEVELS,
    defaults: { "claude-opus-5.5": "medium", "claude-sonnet-5.5": "high", "gpt-5.6-sol": "high", "kimi-k3": "max" },
  });
  // (all of it said by session/new: nothing set)
  assert.equal(rpc(dump).some((m) => m.method === "session/set_model" || m.method === "session/set_config_option" || m.method === "session/prompt"), false);

  const session = await driver.open({ ...options, model: "claude-opus-5.5", effort: "high" }, (e) => events.push(e));
  assert.equal(session.optioned(), true);
  assert.equal(session.model, "claude-opus-5.5");
  assert.equal(session.currentModelId, "claude-opus-5.5");
  assert.deepEqual(session.thoughtLevels, FIVE);
  const set = () => sent(dump, "session/set_config_option").map((p) => [p.configId, p.value]);
  assert.deepEqual(set(), [["model", "claude-opus-5.5"], ["effortLevel", "high"]]);
  // Another effort, between turns: set before the turn's prompt is given.
  assert.equal(session.retune!({ ...options, model: "claude-opus-5.5", effort: "low" }), true);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(set().slice(2), [["effortLevel", "low"]]);
  const order = rpc(dump).map((m) => (m.method === "session/set_config_option" ? `${m.params.configId}=${m.params.value}` : m.method));
  assert.deepEqual(order.slice(-2), ["effortLevel=low", "session/prompt"]);
  // A model with other levels: an effort it lacks is not sent; one with none has no effort option at all.
  assert.equal(session.retune!({ ...options, model: "kimi-k3", effort: "medium" }), true);
  assert.equal(session.retune!({ ...options, model: "claude-haiku-4.5", effort: "high" }), true);
  // No effort chosen: the model's own level, which it is at already.
  assert.equal(session.retune!({ ...options, model: "claude-sonnet-5.5" }), true);
  assert.equal(session.retune!({ ...options, model: "not-offered" }), false);
  await session.prompt("again");
  await until(() => ended(events).length === 2);
  assert.deepEqual(set().slice(3), [["model", "kimi-k3"], ["model", "claude-haiku-4.5"], ["model", "claude-sonnet-5.5"]]);
  assert.deepEqual(session.thoughtLevels, FIVE);
  assert.equal(rpc(dump).some((m) => m.method === "session/set_model" || String(m.method).startsWith("_kiro.dev/")), false);
  assert.equal(set().some(([id]) => id === "thought_level"), false);
  await session.dispose();
});

test("an account's check keeps its models' effort levels in both shapes, a subscription's models listed by its CLI too", async (t) => {
  const dir = join(data, "accounts");
  mkdirSync(dir, { recursive: true });
  const saved = { PATH: process.env.PATH, FAKE_DUMP: process.env.FAKE_DUMP, FAKE_KIRO_SHAPE: process.env.FAKE_KIRO_SHAPE };
  Object.assign(process.env, { PATH: fake, FAKE_DUMP: join(dir, "dump") });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "k", name: "Kiro Pro", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k", env: {} }] }));
  const driver = new KiroDriver({ data: dir });
  drivers.push(driver);
  let listed: string[] | null = ["auto", "claude-opus-5.5"];
  let fails = false;
  const accounts = new Accounts({
    data: dir,
    store: Store.open(":memory:", null),
    config: new ConfigFile(dir),
    machine: null,
    checkOnStart: false,
    // (profiles.ts: its CLI's `chat --list-models` lists the models, no levels with them)
    check: async () => ({ state: "ok", detail: "", models: listed, checkedAt: 1 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
    kiro: () => ({
      models: (p) => driver.models(p),
      catalog: async (p) => {
        if (fails) throw new Error("kiro-cli did not start");
        return driver.catalog(p);
      },
    }),
  });
  accounts.start();
  try {
    const walked = await accounts.check("k", "en", true);
    assert.deepEqual(walked.models, ["auto", "claude-opus-5.5"]);
    assert.deepEqual(walked.modelEfforts, { kiro: LEVELS });
    assert.equal(walked.modelEffortDefaults, undefined);
    // Its session not opened this time: the levels found before stay.
    fails = true;
    assert.deepEqual((await accounts.check("k", "en", true)).modelEfforts, { kiro: LEVELS });
    fails = false;
    process.env.FAKE_KIRO_SHAPE = "options";
    listed = null;
    const optioned = await accounts.check("k", "en", true);
    assert.deepEqual(optioned.models, MODELS);
    assert.deepEqual(optioned.modelEfforts, { kiro: LEVELS });
    assert.deepEqual(optioned.modelEffortDefaults, { kiro: { "claude-opus-5.5": "medium", "claude-sonnet-5.5": "high", "gpt-5.6-sol": "high", "kimi-k3": "max" } });
  } finally {
    await accounts.close();
  }
});

test("macOS Kiro auth home and session home isolate kiro-cli data per profile, survive rename, and mirror real home safely", { skip: process.platform === "win32" }, async () => {
  const root = join(data, "mac-iso");
  const pendingHome = join(root, "pending-1");
  const movedHome = join(root, "homes", "p1");
  const p2Home = join(root, "homes", "p2");
  const realHome = join(root, "real-home");
  mkdirSync(join(realHome, ".ssh"), { recursive: true });
  writeFileSync(join(realHome, ".gitconfig"), "[user]\nname = Test\n");
  mkdirSync(join(realHome, ".kiro"), { recursive: true });
  writeFileSync(join(realHome, ".kiro", "global.txt"), "do not leak");
  mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
  mkdirSync(join(realHome, "Library", "Application Support", "OtherApp"), { recursive: true });
  mkdirSync(join(realHome, "Library", "Application Support", "kiro-cli"), { recursive: true });
  writeFileSync(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "global-account");

  // 1. Auth home uses a relative symlink strictly inside profile.home, so it survives madeOfLogin's rename.
  const authHome = await prepareKiroMacAuthHome(pendingHome);
  assert.equal(authHome, kiroMacAuthHome(pendingHome));
  const authLink = join(authHome, "Library", "Application Support", "kiro-cli");
  assert.equal(readlinkSync(authLink), "../../../data/kiro-cli");
  writeFileSync(join(authLink, "data.sqlite3"), "profile-1-db");
  assert.equal(readFileSync(join(kiroData(pendingHome), "kiro-cli", "data.sqlite3"), "utf8"), "profile-1-db");

  mkdirSync(join(root, "homes"), { recursive: true });
  renameSync(pendingHome, movedHome);
  const movedAuthLink = join(kiroMacAuthHome(movedHome), "Library", "Application Support", "kiro-cli");
  assert.equal(readlinkSync(movedAuthLink), "../../../data/kiro-cli");
  assert.equal(readFileSync(join(movedAuthLink, "data.sqlite3"), "utf8"), "profile-1-db");

  // 2. Session home mirrors realHome entries except Library/.kiro/kiro-cli, isolates two profiles, keeps real files, and prunes stale symlinks.
  const shim1 = await prepareKiroMacSessionHome(root, movedHome, realHome);
  const shim2 = await prepareKiroMacSessionHome(root, p2Home, realHome);
  assert.equal(shim1, kiroMacSessionHome(root, movedHome));
  assert.notEqual(shim1, shim2);
  assert.equal(readlinkSync(join(shim1, "Library", "Application Support", "kiro-cli")), resolve(kiroData(movedHome), "kiro-cli"));
  assert.equal(readlinkSync(join(shim2, "Library", "Application Support", "kiro-cli")), resolve(kiroData(p2Home), "kiro-cli"));
  assert.equal(readFileSync(join(shim1, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "utf8"), "profile-1-db");
  assert.equal(existsSync(join(shim2, "Library", "Application Support", "kiro-cli", "data.sqlite3")), false);
  assert.equal(readlinkSync(join(shim1, ".gitconfig")), join(realHome, ".gitconfig"));
  assert.equal(readlinkSync(join(shim1, ".ssh")), join(realHome, ".ssh"));
  assert.equal(readlinkSync(join(shim1, "Library", "Keychains")), join(realHome, "Library", "Keychains"));
  assert.equal(readlinkSync(join(shim1, "Library", "Application Support", "OtherApp")), join(realHome, "Library", "Application Support", "OtherApp"));
  assert.equal(existsSync(join(shim1, ".kiro")), false);

  // Real file inside shim survives re-preparation; stale symlink whose source vanished is pruned.
  writeFileSync(join(shim1, ".shim-owned"), "keep me");
  unlinkSync(join(realHome, ".gitconfig"));
  await prepareKiroMacSessionHome(root, movedHome, realHome);
  assert.equal(readFileSync(join(shim1, ".shim-owned"), "utf8"), "keep me");
  assert.equal(lstatSync(join(shim1, ".shim-owned")).isSymbolicLink(), false);
  assert.equal(existsSync(join(shim1, ".gitconfig")), false);

  // 3. When `<data>` sits inside `$HOME` (e.g. `~/.stillfail`), mirroring skips `.stillfail` so no symlink cycle forms.
  const nestedData = join(realHome, ".stillfail");
  mkdirSync(nestedData, { recursive: true });
  const nestedHome = join(nestedData, "homes", "k-nested");
  const nestedShim = await prepareKiroMacSessionHome(nestedData, nestedHome, realHome);
  assert.equal(existsSync(join(nestedShim, ".stillfail")), false);
  assert.equal(readlinkSync(join(nestedShim, ".ssh")), join(realHome, ".ssh"));
  assert.equal(kiroMacSessionHome(nestedData, `${nestedHome}/`), nestedShim);

  // 4. Manual `loginCommand` run before linking wrote a real `mac-home/Library/Application Support/kiro-cli/data.sqlite3`:
  //    `prepareKiroMacAuthHome` rescues it into `<home>/kiro/data/kiro-cli` before replacing the directory with the symlink.
  const manualHome = join(root, "homes", "manual-login");
  const manualSlot = join(kiroMacAuthHome(manualHome), "Library", "Application Support", "kiro-cli");
  mkdirSync(manualSlot, { recursive: true });
  writeFileSync(join(manualSlot, "data.sqlite3"), "manual-db");
  writeFileSync(join(manualSlot, "data.sqlite3-wal"), "manual-wal");
  await prepareKiroMacAuthHome(manualHome);
  assert.equal(readlinkSync(manualSlot), "../../../data/kiro-cli");
  assert.equal(readFileSync(join(kiroData(manualHome), "kiro-cli", "data.sqlite3"), "utf8"), "manual-db");
  assert.equal(readFileSync(join(kiroData(manualHome), "kiro-cli", "data.sqlite3-wal"), "utf8"), "manual-wal");
});

test("KiroDriver on macOS sets isolated HOME for probe and live sessions, and honors explicit profile HOME", { skip: process.platform === "win32" }, async () => {
  const id = ++n;
  const dump = join(data, `dump-mac-${id}`);
  const home = join(data, `home-mac-${id}`);
  const customHome = join(data, `custom-home-${id}`);
  mkdirSync(customHome, { recursive: true });
  const driver = new KiroDriver({ data, os: "macos" });
  drivers.push(driver);

  const profile = { id: "kiro-mac", runtime: "kiro" as const, home, access: { kind: "subscription" as const }, env: { PATH: fake, FAKE_DUMP: dump } };
  await driver.models(profile);
  const probeLine = lines(dump).at(-1);
  assert.equal(probeLine.home, kiroMacAuthHome(home));

  const session = await driver.open({ key: `kiro-mac-live-${id}`, profile, cwd: data, instructions: "hi", mcpToken: "tok", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test" }, () => {});
  await session.dispose();
  const liveLine = lines(dump).at(-1);
  assert.equal(liveLine.home, kiroMacSessionHome(data, home));

  const overrideSession = await driver.open(
    { key: `kiro-mac-override-${id}`, profile: { ...profile, env: { ...profile.env, HOME: customHome } }, cwd: data, instructions: "hi", mcpToken: "tok", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test" },
    () => {},
  );
  await overrideSession.dispose();
  assert.equal(lines(dump).at(-1).home, customHome);

  // Legacy pre-isolation macOS profile (has account.json, empty data/kiro-cli, no mac-home, shared realHome DB exists)
  // keeps real HOME on upgrade without dropping its session or duplicating Kiro's rotating refresh token.
  const legacyHome = join(data, `home-mac-legacy-${id}`);
  const fakeRealHome = join(data, `real-mac-home-${id}`);
  mkdirSync(join(fakeRealHome, "Library", "Application Support", "kiro-cli"), { recursive: true });
  writeFileSync(join(fakeRealHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "shared-db");
  await noteKiroAccount(legacyHome, { email: "legacy@gmail.com", method: "google" });
  assert.equal(await isLegacyMacKiro(legacyHome, fakeRealHome), true);
  assert.equal(await isLegacyMacKiro(join(data, `never-used-${id}`), fakeRealHome), false);

  const savedHome = process.env.HOME;
  process.env.HOME = fakeRealHome;
  try {
    const legacyProfile = { ...profile, id: "kiro-legacy", home: legacyHome };
    await driver.models(legacyProfile);
    assert.equal(lines(dump).at(-1).home, fakeRealHome);
    const legacySession = await driver.open({ key: `kiro-mac-legacy-${id}`, profile: legacyProfile, cwd: data, instructions: "hi", mcpToken: "tok", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test" }, () => {});
    await legacySession.dispose();
    assert.equal(lines(dump).at(-1).home, fakeRealHome);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }

  // Once re-signed in (mac-home created), it permanently switches to isolated mode.
  await prepareKiroMacAuthHome(legacyHome);
  assert.equal(await isLegacyMacKiro(legacyHome, fakeRealHome), false);
});

test("Kiro invalid bearer token and expired token responses classify as auth failures", () => {
  const detail = "Encountered an error in the response stream: The bearer token included in the request is invalid. (request_id: req-1)";
  const invalidBearer = `Internal error: ${detail}`;
  assert.equal(classifyFailure(invalidBearer), "auth");
  assert.deepEqual(
    outcomeOf({ jsonrpc: "2.0", id: "prompt:1", error: { code: -32603, message: invalidBearer } }),
    { kind: "failed", reason: "auth", message: detail },
  );
  assert.equal(classifyFailure("ExpiredTokenException: The security token included in the request is expired"), "auth");
});
