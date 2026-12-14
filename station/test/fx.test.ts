import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { FX_SYSTEM_PROMPT_MOST, FxDriver, fxArgs, fxContext, fxHome, fxInstructionsFile, fxOptionCatalog, fxProvider, fxSessions, fxForget, fxSessionStore, fxTurnUsage, fxVersionOk, instructionsHash } from "../src/agents/fx.ts";
import { fxProbeEnv, isVercelFx } from "../src/updates/runtimes.ts";
import { signInFiles } from "../src/share/index.ts";
import { ULTRA, ultraOf } from "../src/accounts/ultra.ts";
import { accessKinds, fxDoctor } from "../src/accounts/profiles.ts";
import type { OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";

const data = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "fx-") : "/tmp/fx-");
const drivers: FxDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  rmSync(data, { recursive: true, force: true });
});
const fake = `${fileURLToPath(new URL("./fake", import.meta.url))}${delimiter}${process.env.PATH}`;
let n = 0;
const ULTRA_ACCESS = { kind: "subscription", plan: "google-ai-ultra" } as const;
function setup(env: Record<string, string> = {}, access: Profile["access"] = ULTRA_ACCESS, instructions = "Use chat_post to answer.") {
  const id = ++n;
  const dump = join(data, `dump-${id}`);
  const options: OpenOptions = {
    key: `fx-test-${id}`,
    profile: { id: "fx", runtime: "fx", home: join(data, `home-${id}`), access, env: { PATH: fake, FAKE_DUMP: dump, ...env } },
    cwd: data, instructions, mcpToken: "test-token", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test",
  };
  const events: RuntimeEvent[] = [];
  const driver = new FxDriver({ data });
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
const lines = (path: string) => {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {}
  const nl = raw.lastIndexOf("\n");
  return nl < 0 ? [] : raw.slice(0, nl).split("\n").filter(Boolean).map((s) => JSON.parse(s));
};
const rpc = (dump: string) => lines(`${dump}.rpc`);
const started = (dump: string) => lines(dump);
const sent = (dump: string, method: string) => rpc(dump).filter((m) => m.method === method).map((m) => m.params);
const prompts = (dump: string) => sent(dump, "session/prompt").map((p) => p.prompt.map((b: { text: string }) => b.text).join(""));

// What fx 0.0.20 said of a Google session (`session/new`'s configOptions), as recorded of the real binary.
const OPTIONS = [
  { id: "provider", name: "Provider", category: "model_config", type: "select", currentValue: "google", options: [{ value: "gateway", name: "Vercel AI Gateway" }, { value: "google", name: "Google" }, { value: "codex", name: "Codex subscription" }, { value: "grok", name: "Grok subscription" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "gemini-4-hydrogen" }, { value: "gemini-4-neon", name: "gemini-4-neon" }, { value: "gemini-4-carbon", name: "gemini-4-carbon" }, { value: "gemini-3.5-flash-lite", name: "gemini-3.5-flash-lite" }] },
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "full-access", options: [{ value: "auto", name: "Auto" }, { value: "ask", name: "Ask" }, { value: "full-access", name: "Full access" }] },
  { id: "effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: "auto", options: [{ value: "auto", name: "default" }, { value: "low", name: "low" }, { value: "medium", name: "medium" }, { value: "high", name: "high" }, { value: "xhigh", name: "xhigh" }] },
];
const GEMINI = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"];
const LEVELS = ["low", "medium", "high", "xhigh"];

test("what fx says is read as measured of 0.0.20: its options by category, its usage, its version, its failures", () => {
  assert.deepEqual(fxOptionCatalog(OPTIONS), { models: GEMINI, efforts: { "gemini-4-hydrogen": LEVELS } });
  assert.equal(fxOptionCatalog([OPTIONS[0]]), null);
  // (as fx 0.0.20 said it on Vertex: its input the whole prompt, the cache's part in it; with its output, the context's `used`)
  assert.deepEqual(fxTurnUsage({ result: { stopReason: "end_turn", usage: { inputTokens: 5662, outputTokens: 519, cacheReadTokens: 3314, reasoningTokens: 491 } } }), { inputTokens: 2348, cacheReadTokens: 3314, cacheWriteTokens: 0, outputTokens: 519 });
  assert.deepEqual(fxTurnUsage({ result: { stopReason: "end_turn", usage: { inputTokens: 5192, outputTokens: 310, reasoningTokens: 305 } } }), { inputTokens: 5192, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 310 });
  // (a turn it failed says `usage: {}`: none kept)
  assert.equal(fxTurnUsage({ result: { stopReason: "refusal", usage: {} } }), null);
  assert.equal(fxVersionOk("0.0.20"), true);
  assert.equal(fxVersionOk("0.1.0"), true);
  assert.equal(fxVersionOk("0.0.19"), false);
  assert.equal(fxVersionOk(undefined), false);
  // (Vercel's fx by its `status --json` alone, whatever it says beside it or its exit code; the station asks it never
  // upgrading itself)
  assert.equal(isVercelFx(`${JSON.stringify({ kind: "status", auth: "missing", fx_home: "/x" })}\nwarning: something\n`), true);
  assert.equal(isVercelFx(`warning first\n${JSON.stringify({ kind: "status", fx_home: "/x" })}\n`), true);
  assert.equal(isVercelFx('{"a":1}\n'), false);
  assert.deepEqual(fxProbeEnv({ PATH: "/bin" }), { PATH: "/bin", FX_AUTO_UPGRADE: "0", FX_DISABLE_KEYCHAIN: "1" });
  // (its Google AI Ultra sign-in goes with an account to another station, its settings not)
  assert.deepEqual(signInFiles({ runtime: "fx", access: ULTRA_ACCESS }), ["fx/home/google-auth.json", "fx/home/account.json"]);
  assert.deepEqual(signInFiles({ runtime: "fx", access: { kind: "env" } }), []);
  assert.deepEqual(fxArgs("google"), ["acp", "--permission-mode", "full-access", "--provider", "google"]);
  assert.deepEqual(fxArgs(null), ["acp", "--permission-mode", "full-access"]);
  assert.equal(fxContext("rules", "hi"), "<stillfail-context>\nrules\n</stillfail-context>\n\nhi");
  // (fx refuses a relative FX_HOME, `FX_HOME must be an absolute path`, as config.json's homes are)
  assert.equal(isAbsolute(fxHome(join("homes", "sh-1"))), true);
});

test("its accounts: the Google AI Ultra plan named, or its own variables; the plan's provider, else the one its key is for", () => {
  assert.deepEqual(accessKinds("fx"), ["subscription", "env"]);
  assert.equal(ultraOf("fx", ULTRA_ACCESS), ULTRA.fx);
  // (fx has subscriptions of its own besides: one naming no plan is not the plan's)
  assert.equal(ultraOf("fx", { kind: "subscription" }), undefined);
  const p = (access: Profile["access"]): Profile => ({ id: "x", runtime: "fx", home: "/h", access });
  assert.equal(fxProvider(p(ULTRA_ACCESS), {}), "google");
  assert.equal(fxProvider(p({ kind: "env" }), { AI_GATEWAY_API_KEY: "k" }), "gateway");
  assert.equal(fxProvider(p({ kind: "env" }), { GEMINI_API_KEY: "k" }), "google");
  assert.equal(fxProvider(p({ kind: "env" }), { GEMINI_API_KEY: "k", FX_PROVIDER: "openrouter" }), null);
  assert.equal(fxProvider(p({ kind: "env" }), {}), null);
  // Its check: `fx status --json` says whether Google is signed in, without asking it.
  const read = ULTRA.fx!.check.read;
  assert.equal(read({ code: 0, stdout: JSON.stringify({ kind: "status", auth: "missing" }), stderr: "" }), "login");
  assert.equal(read({ code: 0, stdout: JSON.stringify({ kind: "status", auth: "Google AI Ultra plan" }), stderr: "" }), "ok");
  // (a Gemini key is not the plan)
  assert.equal(read({ code: 0, stdout: JSON.stringify({ kind: "status", auth: "Gemini API key" }), stderr: "" }), "login");
  assert.equal(read({ code: 1, stdout: "", stderr: "fx: unknown configured provider" }), "too_old");
  assert.equal(read({ code: 0, stdout: "{\"a\":1}", stderr: "" }), "failed");
  // Its sign-in reads the callback URL pasted on a pipe as well as a terminal's.
  assert.equal(ULTRA.fx!.login.terminal, false);
  assert.equal(ULTRA.fx!.login.tooOld("usage: fx login [vercel|codex|grok] [--api-key]"), true);
  assert.equal(ULTRA.fx!.login.tooOld("usage: fx login [vercel|google|codex|grok] [--api-key]"), false);
  // `fx doctor auth --json`: a key's own check.
  assert.deepEqual(fxDoctor(JSON.stringify({ kind: "doctor", auth: "AI_GATEWAY_API_KEY", checks: [{ name: "auth", status: "fail", detail: "AI Gateway refused the credential" }] })), { auth: "AI_GATEWAY_API_KEY", ok: false, detail: "AI Gateway refused the credential" });
  assert.equal(fxDoctor("not fx"), null);
});

test("a session runs in the profile's FX_HOME with full access on its plan's provider, what the station inherits of another account taken away", async (t) => {
  const saved = { AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY, FX_MODEL: process.env.FX_MODEL };
  Object.assign(process.env, { AI_GATEWAY_API_KEY: "inherited-key", FX_MODEL: "inherited/model" });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const { options, events, driver, dump } = setup({ GEMINI_API_KEY: "the-profile-s-key" });
  const session = await driver.open(options, (e) => events.push(e));
  const [first] = started(dump);
  assert.deepEqual(first.args, ["acp", "--permission-mode", "full-access", "--provider", "google"]);
  assert.deepEqual(first.env, { FX_HOME: fxHome(options.profile.home), FX_DISABLE_KEYCHAIN: "1", FX_AUTO_UPGRADE: "0", FX_PROVIDER: null, FX_NO_OPEN_BROWSER: null, AI_GATEWAY_API_KEY: null, GEMINI_API_KEY: null, FX_MODEL: null });
  // (the station's tools as an HTTP MCP server, its instructions as the system prompt)
  const [opened] = sent(dump, "session/new");
  assert.deepEqual(opened.mcpServers, [{ type: "http", name: "stillfail", url: "http://127.0.0.1:12345/mcp", headers: [{ name: "Authorization", value: "Bearer test-token" }] }]);
  assert.deepEqual(opened.systemPrompt, [{ type: "text", text: options.instructions }]);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  assert.deepEqual(prompts(dump), ["hi"]);
  // The transcript the station keeps: its opening, the message, what was said, the turn's usage, its end.
  await until(() => lines(join(fxSessions(options.profile.home), `${session.id()}.jsonl`)).some((l) => l.type === "end"));
  const kept = lines(join(fxSessions(options.profile.home), `${session.id()}.jsonl`));
  assert.deepEqual(kept.map((l) => l.type), ["session", "user", "assistant", "usage", "end"]);
  assert.deepEqual(kept[3].usage, { inputTokens: 2348, cacheReadTokens: 3314, cacheWriteTokens: 0, outputTokens: 519 });
  assert.equal(kept[3].context, 6181);
  assert.equal(kept[3].window, 1000000);
  assert.equal(kept[3].model, "gemini-4-hydrogen");
  // (the instructions it was given, noted beside it)
  assert.equal(readFileSync(fxInstructionsFile(options.profile.home, session.id()), "utf8").trim(), instructionsHash(options.instructions));
  await session.dispose();
});

test("a session kept is resumed without its history, the station's instructions given again once only where they changed", async () => {
  const { options, events, driver, dump } = setup();
  const first = await driver.open(options, (e) => events.push(e));
  const id = first.id();
  // (fx keeps a session once it was prompted)
  await first.prompt("hi");
  await until(() => ended(events).length === 1);
  await first.dispose();
  // The same instructions: nothing more said.
  const same = setup();
  same.options.profile = options.profile;
  const again = await same.driver.open({ ...options, profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: same.dump } }, resume: id }, (e) => same.events.push(e));
  assert.equal(again.id(), id);
  assert.deepEqual(sent(same.dump, "session/resume").map((p) => [p.sessionId, p.systemPrompt]), [[id, undefined]]);
  assert.equal(sent(same.dump, "session/load").length, 0);
  await again.prompt("go on");
  await until(() => ended(same.events).length === 1);
  assert.deepEqual(prompts(same.dump), ["go on"]);
  await again.dispose();
  // Changed: with the next prompt alone, and noted.
  const changed = setup();
  const later = await changed.driver.open({ ...options, instructions: "New rules.", profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: changed.dump } }, resume: id }, (e) => changed.events.push(e));
  await later.prompt("one");
  await until(() => ended(changed.events).length === 1);
  await later.prompt("two");
  await until(() => ended(changed.events).length === 2);
  assert.deepEqual(prompts(changed.dump), [fxContext("New rules.", "one"), "two"]);
  await until(() => readFileSync(fxInstructionsFile(options.profile.home, id), "utf8").trim() === instructionsHash("New rules."));
  await later.dispose();
  assert.equal(dump !== changed.dump, true);
});

test("instructions past fx's 64 KiB system prompt go with the first prompt, and the session opens", async () => {
  const big = "x".repeat(FX_SYSTEM_PROMPT_MOST + 1);
  const { options, events, driver, dump } = setup({}, ULTRA_ACCESS, big);
  const session = await driver.open(options, (e) => events.push(e));
  assert.equal(sent(dump, "session/new")[0].systemPrompt, undefined);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  await session.prompt("again");
  await until(() => ended(events).length === 2);
  assert.deepEqual(prompts(dump), [fxContext(big, "hi"), "again"]);
  await session.dispose();
  // (one at the limit is fx's to take)
  const fits = setup({}, ULTRA_ACCESS, "y".repeat(FX_SYSTEM_PROMPT_MOST));
  const s = await fits.driver.open(fits.options, () => {});
  assert.equal(sent(fits.dump, "session/new")[0].systemPrompt[0].text.length, FX_SYSTEM_PROMPT_MOST);
  await s.dispose();
});

test("its model and effort are set by their options' ids, at opening and between turns in the running process", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open({ ...options, model: "gemini-4-neon", effort: "high" }, (e) => events.push(e));
  const set = () => sent(dump, "session/set_config_option").map((p) => [p.configId, p.value]);
  assert.deepEqual(set(), [["model", "gemini-4-neon"], ["effort", "high"]]);
  assert.equal(session.model, "gemini-4-neon");
  assert.equal(session.retune!({ ...options, model: "gemini-4-carbon", effort: "low" }), true);
  // (one it does not offer: its process started again)
  assert.equal(session.retune!({ ...options, model: "not-offered" }), false);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(set().slice(2), [["model", "gemini-4-carbon"], ["effort", "low"]]);
  // (no effort asked: the model's own)
  assert.equal(session.retune!({ ...options, model: "gemini-4-carbon" }), true);
  await session.prompt("again");
  await until(() => ended(events).length === 2);
  assert.deepEqual(set().slice(4), [["effort", "auto"]]);
  assert.match(String(lines(join(fxSessions(options.profile.home), `${session.id()}.jsonl`)).find((l) => l.type === "assistant")?.text ?? ""), /^gemini-4-carbon low /);
  assert.equal(started(dump).length, 1);
  await session.dispose();
});

test("an account's models and each one's effort levels are read with no prompt given", async () => {
  const { options, driver, dump } = setup();
  assert.deepEqual(await driver.catalog(options.profile), { models: GEMINI, efforts: Object.fromEntries(GEMINI.map((m) => [m, LEVELS])) });
  assert.deepEqual(sent(dump, "session/new")[0].mcpServers, []);
  assert.equal(sent(dump, "session/new")[0].systemPrompt, undefined);
  assert.equal(sent(dump, "session/prompt").length, 0);
});

test("an fx too old, or with no credential, is refused before a session opens, saying what to do", async () => {
  const old = setup({ FAKE_FX_VERSION: "0.0.19" });
  await assert.rejects(old.driver.open(old.options, () => {}), /0\.0\.20/);
  assert.equal(sent(old.dump, "session/new").length, 0);
  const none = setup({ FAKE_FX_AUTH: "missing" }, { kind: "env" });
  await assert.rejects(none.driver.open(none.options, () => {}), /fx needs access to Vercel AI Gateway/);
});

test("a key fx's provider refused fails the turn as a sign-in's, by what fx said of it", async () => {
  const { options, events, driver } = setup({ FAKE_FX_FAIL: "1", AI_GATEWAY_API_KEY: "bad" }, { kind: "env" });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "failed", reason: "auth", message: "AI_GATEWAY_API_KEY authentication failed · HTTP 401" } });
  // (and no usage kept of it: it said none)
  await until(() => lines(join(fxSessions(options.profile.home), `${session.id()}.jsonl`)).some((l) => l.type === "end"));
  assert.equal(lines(join(fxSessions(options.profile.home), `${session.id()}.jsonl`)).some((l) => l.type === "usage"), false);
  await session.dispose();
});

test("a turn asked to stop is cancelled and ends stopped", async () => {
  const { options, events, driver, dump } = setup({ FAKE_FX_HANG: "1" });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("work");
  await until(() => sent(dump, "session/prompt").length === 1);
  await session.abort();
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "aborted" } });
  assert.equal(sent(dump, "session/cancel").length, 1);
  await session.dispose();
});

test("a turn fx failed is classified by its last message alone: the model's text before it never makes it a sign-in's", async () => {
  const { options, events, driver } = setup({ FAKE_FX_FAIL: "Monthly Google AI Ultra plan allowance used up; resets in 1 d. All Gemini models share it. Use a Gemini API key: fx login google --api-key.", FAKE_FX_SAID: "The 401 in auth.ts comes from its rate limit check." });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "failed", reason: "rate_limit", message: "Monthly Google AI Ultra plan allowance used up; resets in 1 d. All Gemini models share it. Use a Gemini API key: fx login google --api-key." } });
  await session.dispose();
});

test("a refusal is always a failed turn: one the failure words do not know (its content filter's) the model's, in fx's own words", async () => {
  const { options, events, driver } = setup({ FAKE_FX_FAIL: "Blocked by the content filter. Change your request and send it again.", FAKE_FX_SAID: "Got HTTP 401 and 429 earlier." });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "failed", reason: "model", message: "Blocked by the content filter. Change your request and send it again." } });
  await session.dispose();
});

test("an account's catalog read again and again leaves no session in its FX_HOME; one prompted is kept there, and let go with fxForget", async () => {
  const { options, events, driver } = setup();
  for (let i = 0; i < 3; i++) assert.deepEqual((await driver.catalog(options.profile)).models, GEMINI);
  assert.equal(existsSync(join(fxHome(options.profile.home), "sessions")), false);
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.equal(existsSync(join(fxSessionStore(options.profile.home, session.id()), "log.jsonl")), true);
  await session.dispose();
  await fxForget(options.profile.home, session.id());
  assert.equal(existsSync(fxSessionStore(options.profile.home, session.id())), false);
  // (never anything but a session id of fx's)
  await fxForget(options.profile.home, "../..");
  assert.equal(existsSync(fxHome(options.profile.home)), true);
});

test("its effort alone set anew between turns on an account naming no model keeps its process", async () => {
  const { options, events, driver, dump } = setup({}, { kind: "env" });
  const session = await driver.open(options, (e) => events.push(e));
  assert.equal(session.retune({ ...options, effort: "high" }), true);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(sent(dump, "session/set_config_option").map((p) => [p.configId, p.value]).at(-1), ["effort", "high"]);
  assert.equal(started(dump).filter((l) => l.args[0] === "acp").length, 1);
  await session.dispose();
});

test("a kept session fx no longer has goes on in a new one, its turn not failed, the instructions given and noted; deleted, fx's own copy goes with it", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, reply, settle } = await import("./hub-fakes.ts");
  const { hubConfig } = await import("../src/sessions/config.ts");
  const { Store } = await import("../src/store/store.ts");
  const { deleteSession } = await import("../src/sessions/lifecycle.ts");
  const hubDir = mkdtempSync(join(data, "hub-fx-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "fx");
  const raw = { askToName: false, maxNudges: 0, profiles: [{ id: "fx", runtime: "fx", home, access: { kind: "env" }, env: { PATH: fake, FAKE_DUMP: dump, AI_GATEWAY_API_KEY: "k" } }], connects: [{ id: "cl", bind: { runtime: "fx" } }] };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const driver = new FxDriver({ data: hubDir });
  drivers.push(driver);
  const hub = new Hub({ config: () => cfg, store, chats: (c) => (c === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    const m1 = message({ text: "first ask" });
    await hub.accept("cl", m1);
    await until(() => store.listSessions().length === 1 && !store.listSessions()[0]!.running && store.listSessions()[0]!.runtimeSessionId !== null && rpc(dump).some((m) => m.method === "session/prompt"));
    await settle();
    const key = store.listSessions()[0]!.key;
    const id1 = store.getSession(key)!.runtimeSessionId!;
    await until(() => existsSync(fxInstructionsFile(home, id1)));
    // fx's own copy of it gone (another account's FX_HOME, one cleared), its process ended: the next turn resumes it.
    rmSync(fxSessionStore(home, id1), { recursive: true, force: true });
    await hub.evict(key);
    await hub.accept("cl", reply(m1, "2000.2", "<@UBOT> go on", { addressed: true }));
    await until(() => {
      const s = store.getSession(key)!;
      return !s.running && s.runtimeSessionId !== null && s.runtimeSessionId !== id1 && prompts(dump).some((p) => p.includes("go on"));
    });
    await settle();
    const id2 = store.getSession(key)!.runtimeSessionId!;
    // (resumed and refused, then a new session given the instructions in its system prompt, its turn not failed)
    assert.deepEqual(sent(dump, "session/resume").map((p) => p.sessionId), [id1]);
    const opened = sent(dump, "session/new");
    assert.equal(opened.length, 2);
    assert.equal(typeof opened[1].systemPrompt?.[0]?.text, "string");
    assert.match(prompts(dump).at(-1)!, /could not be restored: this is a new one\..*go on/s);
    assert.equal(chat.texts().some((t) => /Session not found/.test(t)), false, chat.texts().join("\n"));
    await until(() => existsSync(fxInstructionsFile(home, id2)));
    // Deleted: its transcripts, the notes of what each was given (one packed too) and fx's own copy go.
    const kept = join(fxSessions(home), `${id2}.jsonl`);
    await until(() => existsSync(join(fxSessionStore(home, id2), "log.jsonl")));
    await hub.evict(key);
    if (existsSync(kept)) await import("node:fs/promises").then(({ rename }) => rename(kept, `${kept}.zst`));
    await deleteSession(hub, key);
    assert.equal(existsSync(fxInstructionsFile(home, id2)), false);
    assert.equal(existsSync(fxSessionStore(home, id2)), false);
    assert.equal(existsSync(`${kept}.zst`), false);
  } finally {
    await hub.shutdown();
    store.close();
  }
});
