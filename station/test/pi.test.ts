// The Pi driver (src/agents/pi.ts) against a fake pi (test/fake/pi: Pi's RPC as Pi 1.5 speaks it) under the real runner,
// its lines read by the station's program (pion/station/packages/parse_pi): turns and their steps, what it is started with (its arguments,
// environment, the provider and the station's tools its extension is given), failures, a steer in the running turn,
// abort, an extension's dialog, the process exiting, resuming, the session kept where the station reads it, and a
// session taken up by a next driver (with a snapshot, and after a crash) with its turn's end told once.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BRIDGE, PiDriver, piHome, piSetup, sessionFile } from "../src/agents/pi.ts";
import { ULTRA, ultraEnv, ultraModel, ultraOf } from "../src/accounts/ultra.ts";
import { piRoute, profileEnv, profileRuntimes } from "../src/agents/profiles.ts";
import type { AgentSession, OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";
import { allLeft } from "../src/agents/runner.ts";
import { openOptions } from "../src/sessions/actor.ts";
import { isSessionServerTool } from "../src/comma/cmft.ts";
import { mountDisplayName, piMountName } from "../src/tools/mcp-mounts.ts";
import { learn } from "../src/accounts/catalog.ts";
import { transcriptPath } from "./reference/transcript-paths.ts";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake");
process.env.PATH = `${fake}${delimiter}${process.env.PATH}`;
// Inherited, and not to reach the agent.
process.env.PI_CODING_AGENT_DIR = "/elsewhere";
process.env.STILLFAIL_PI_KEY = "leaked";
// Short: the runners' sockets live under it (104 bytes at most on macOS).
const data = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "pi-") : "/tmp/pi-");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// Looks every 20 ms until `done` holds: what real processes do has no event here. No deadline.
async function eventually(done: () => boolean) {
  while (!done()) await sleep(20);
}
/// The fifos a `gate:<name>` turn waits at (test/fake/pi.mjs): `open(part)` lets it go on.
function gates(dump: string, name: string) {
  const at = `${dump}.${name}`;
  if (process.platform !== "win32") for (const part of ["a", "b"]) execFileSync("/usr/bin/mkfifo", [`${at}.${part}`]);
  return { open: (part: "a" | "b") => writeFile(`${at}.${part}`, "go"), said: () => existsSync(`${at}.said`) };
}
const drivers: PiDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  rmSync(data, { recursive: true, force: true });
});

function driver() {
  const d = new PiDriver({ data });
  drivers.push(d);
  return d;
}

let n = 0;
function options(extra: Partial<OpenOptions> = {}, access: Record<string, unknown> = { kind: "opencode-go", key: "k1" }): OpenOptions & { dump: string } {
  const i = ++n;
  const home = join(data, `h${i}`);
  mkdirSync(home, { recursive: true });
  const dump = join(data, `dump${i}`);
  return {
    key: `slack:T1:C${i}:1700000000.000${i}`,
    profile: { id: "p", runtime: "pi", home, access, env: { FAKE_DUMP: dump } },
    cwd: data,
    model: "m1",
    instructions: "be brief",
    mcpToken: "fake-mcp-secret-76c49f207abe",
    mcpUrl: "http://127.0.0.1:4750/mcp",
    route: `route${i}`,
    dump,
    ...extra,
  };
}

function listen() {
  const events: RuntimeEvent[] = [];
  const push = (e: RuntimeEvent) => void events.push(e);
  const until = (what: (events: RuntimeEvent[]) => boolean) => eventually(() => what(events));
  return { events, push, until };
}

const ends = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
const ended = (k: number) => (events: RuntimeEvent[]) => ends(events).length >= k;
const live = (events: RuntimeEvent[]) => events.flatMap((e) => (e.type === "live" ? [e.event] : []));
const deltas = (events: RuntimeEvent[]) => live(events).flatMap((e) => (e.kind === "delta" ? [e.text] : []));
const outcome = (events: RuntimeEvent[], k = 0) => (ends(events)[k] as Extract<RuntimeEvent, { type: "turnEnded" }>).outcome;
const stdin = (dump: string) => readFileSync(`${dump}.stdin`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const started = (dump: string, k = 0) => JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[k]!);
/// The session's file as Pi keeps it: its messages' roles and words.
const kept = (path: string) =>
  readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "message")
    .map((r) => [r.message.role, (r.message.content ?? []).flatMap((c: any) => (c.type === "text" ? [c.text] : c.type === "toolCall" ? [`call:${c.name}`] : []))]);

describe("the Pi driver", { concurrency: true }, () => {
  test("a Google AI Ultra plan's session runs Pi's own provider: no route, no provider of the station's, no key", async () => {
    const d = driver();
    const o = options({ model: undefined, effort: "high" }, { kind: "subscription" });
    const session = await d.open(o, () => {});
    const run = started(o.dump);
    assert.deepEqual(run.argv.slice(run.argv.indexOf("--model")), ["--model", "google-ai-ultra/gemini-4-hydrogen", "--thinking", "high"], "the plan's first model where none is named");
    assert.deepEqual(JSON.parse(run.env.STILLFAIL_PI_SETUP), { tools: { url: `${o.mcpUrl}/core` } });
    assert.equal(run.env.STILLFAIL_PI_KEY, undefined);
    assert.equal(run.env.PI_CODING_AGENT_DIR, piHome(o.profile.home), "where its sign-in is");
    await session.dispose();
  });

  test("a turn completes, from a process started with its arguments, environment, provider and the station's tools", async () => {
    const d = driver();
    const o = options({ effort: "high", skills: join(data, "skills-of-the-workspace") });
    const { events, push, until } = listen();
    const session = await d.open(o, push);
    assert.match(session.id(), /^[0-9a-f-]{36}$/, "named by the station");
    await session.prompt("say:hello");
    assert.equal(session.busy(), true);
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "completed" });
    assert.equal(session.busy(), false);
    assert.ok(!events.some((e) => e.type === "turnStarted"), "our own prompt's turn is not one started without us");
    assert.deepEqual(live(events).filter((e) => e.kind !== "phase").map((e) => e.kind), ["start", "delta", "end", "start", "delta", "end"]);
    assert.deepEqual(live(events).filter((e) => e.kind === "start").map((e) => (e as { step: string }).step), ["thinking", "text"]);
    assert.deepEqual(deltas(events), ["thinking it over", "hello"]);

    const run = started(o.dump);
    const file = sessionFile(o.profile.home, session.id());
    const instructions = run.argv[run.argv.indexOf("--append-system-prompt") + 1];
    assert.deepEqual(run.argv, [
      "--mode", "rpc", "--offline", "--no-extensions", "-e", "builtin:mcp", "-e", "builtin:tool-search", "-e", BRIDGE, "--no-approve", "--no-skills", "--session", file,
      "--skill", o.skills, "--append-system-prompt", instructions, "--model", "stillfail/m1", "--thinking", "high",
    ]);
    assert.equal(readFileSync(instructions, "utf8"), "be brief", "after Pi's own, from a file of the session's");
    assert.ok(existsSync(BRIDGE));
    const env = run.env;
    assert.equal(env.PI_CODING_AGENT_DIR, piHome(o.profile.home), "the profile's own, not the person's");
    assert.equal(env.PI_TELEMETRY, "0");
    assert.equal(env.PI_SKIP_VERSION_CHECK, "1");
    assert.equal(env.STILLFAIL_PI_KEY, "k1", "the profile's key, not the station's own");
    assert.equal(env.STILLFAIL_MCP_TOKEN, o.mcpToken);
    // What the station's extension registers: OpenCode Go on pi-ai's chat completions, the session's route its header,
    // the effort taken; the station's own tools at their address. No secret: the key is read from the environment.
    assert.deepEqual(JSON.parse(env.STILLFAIL_PI_SETUP), {
      tools: { url: `${o.mcpUrl}/core` },
      provider: {
        name: "OpenCode Go", baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-completions", apiKey: "$STILLFAIL_PI_KEY",
        models: [{ id: "m1", name: "m1", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        headers: { "x-opencode-session": `stillfail-${o.route}` }, compat: { supportsDeveloperRole: false },
      },
    });
    assert.ok(!env.STILLFAIL_PI_SETUP.includes("k1") && !run.argv.join(" ").includes(o.mcpToken));

    // Opened once it answered.
    const sent = stdin(o.dump);
    assert.deepEqual(sent[0], { id: "open", type: "get_state" });
    assert.equal(sent[1].type, "prompt");
    assert.equal(sent[1].message, "say:hello");
    await assert.rejects(session.prompt("x").then(() => session.prompt("y")), /a turn is already running/);
    await until(ended(2));
    assert.equal(await session.steer("more"), false, "nothing running to steer");

    // Kept where the station reads its transcripts.
    assert.equal(transcriptPath("pi", o.profile.home, session.id()), file);
    assert.deepEqual(kept(file), [["user", ["say:hello"]], ["assistant", ["hello"]], ["user", ["x"]], ["assistant", ["x"]]]);
    await session.dispose();
    await until((e) => e.some((x) => x.type === "closed"));
  });

  test("a tool call is a step with its input and output", async () => {
    const d = driver();
    const { events, push, until } = listen();
    const session = await d.open(options(), push);
    await session.prompt("cmd");
    await until(ended(1));
    const tool = live(events).find((e) => e.kind === "start" && e.step === "tool");
    assert.deepEqual(tool, { kind: "start", id: "call_1", step: "tool", tool: "bash", input: "" });
    // Its input as it streams, its output with its result, and its end only then.
    const of = live(events).filter((e) => "id" in e && e.id === "call_1").map((e) => (e.kind === "delta" ? `${e.field}:${e.text}` : e.kind));
    assert.deepEqual(of, ["start", 'input:{"command":"ls"}', "output:a\n", "end"]);
    const phases = live(events).flatMap((e) => (e.kind === "phase" ? [e.phase] : []));
    assert.deepEqual(phases.slice(0, 4), ["requesting", "responding", "working", "requesting"]);
    assert.deepEqual(outcome(events), { kind: "completed" });
    await session.dispose();
  });

  test("a failed answer fails the turn as what Pi said; a prompt it refuses ends at once", async () => {
    const d = driver();
    const { events, push, until } = listen();
    const session = await d.open(options(), push);
    await session.prompt("fail:auth");
    await until(ended(1));
    const failed = outcome(events);
    assert.equal(failed.kind, "failed");
    assert.equal((failed as { reason: string }).reason, "auth");
    assert.match((failed as { message: string }).message, /Incorrect API key/);
    await session.prompt("refuse");
    await until(ended(2));
    assert.equal(outcome(events, 1).kind, "failed");
    assert.equal(session.busy(), false);
    await session.prompt("say:fine");
    await until(ended(3));
    assert.deepEqual(outcome(events, 2), { kind: "completed" });
    await session.dispose();
  });

  test("abort stops the turn; its end comes as aborted, and the session goes on", async () => {
    const d = driver();
    const o = options();
    const { events, push, until } = listen();
    const session = await d.open(o, push);
    await session.prompt("hold");
    await until((e) => deltas(e).includes("holding"));
    await session.abort();
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "aborted" });
    assert.ok(stdin(o.dump).some((m) => m.type === "abort"));
    await session.prompt("say:again");
    await until(ended(2));
    assert.deepEqual(outcome(events, 1), { kind: "completed" });
    await session.dispose();
  });

  test("a steer goes into the running turn, which reads it and goes on", async () => {
    const d = driver();
    const o = options();
    const { events, push, until } = listen();
    const session = await d.open(o, push);
    await session.prompt("hold");
    await until((e) => deltas(e).includes("holding"));
    assert.equal(await session.steer("more"), true);
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "completed" });
    assert.ok(deltas(events).includes("steer:more"), "read in the same turn");
    assert.equal(ends(events).length, 1);
    assert.ok(!events.some((e) => e.type === "turnStarted"));
    assert.ok(stdin(o.dump).some((m) => m.type === "steer" && m.message === "more"));
    await session.dispose();
  });

  test("a call to the station's tools failing as unreachable is told as toolsLost; an extension's dialog is cancelled", async () => {
    const d = driver();
    const o = options();
    const { events, push, until } = listen();
    const session = await d.open(o, push);
    await session.prompt("tools");
    await until(ended(1));
    assert.ok(events.some((e) => e.type === "toolsLost" && /ECONNREFUSED/.test(e.why)));
    await session.prompt("ask");
    await until(ended(2));
    await eventually(() => stdin(o.dump).some((m) => m.type === "extension_ui_response"));
    assert.deepEqual(stdin(o.dump).find((m) => m.type === "extension_ui_response"), { type: "extension_ui_response", id: "ui-1", cancelled: true });
    await session.dispose();
  });

  test("the process exiting during a turn fails it as exited, then closes the session", async () => {
    const d = driver();
    const { events, push, until } = listen();
    const session = await d.open(options(), push);
    await session.prompt("exit");
    await until((e) => e.some((x) => x.type === "closed"));
    const o = outcome(events);
    assert.equal(o.kind, "failed");
    assert.equal((o as { reason: string }).reason, "exited");
    await assert.rejects(session.prompt("x"), /closed/);
  });

  test("a session is resumed by its id in a new process; one Pi does not have is refused before it starts", async () => {
    const d = driver();
    const o = options();
    const a = listen();
    const first = await d.open(o, a.push);
    await first.prompt("say:one");
    await a.until(ended(1));
    const id = first.id();
    await first.dispose();
    const b = listen();
    const again = await d.open({ ...o, resume: id }, b.push);
    assert.equal(again.id(), id);
    await again.prompt("say:two");
    await b.until(ended(1));
    assert.equal(started(o.dump, 1).argv[started(o.dump, 1).argv.indexOf("--session") + 1], sessionFile(o.profile.home, id));
    assert.deepEqual(kept(sessionFile(o.profile.home, id)).filter(([role]) => role === "assistant").map(([, words]) => words), [["one"], ["two"]]);
    await again.dispose();
    await assert.rejects(d.open({ ...o, resume: "11111111-1111-4111-8111-111111111111" }, () => {}), /no Pi session/);
  });

  for (const crashed of [false, true]) {
    test(`a next driver takes the session up ${crashed ? "after a crash (no snapshot)" : "from its snapshot"}: the turn ends once, no live event twice`, async () => {
      const first = driver();
      const o = options();
      const a = listen();
      const session = await first.open(o, a.push);
      const gate = gates(o.dump, "g");
      await session.prompt("gate:g");
      await a.until((e) => deltas(e).includes("first "));
      let snapshot: unknown = null;
      // (its lines held as the hub holds them before a snapshot: hub.ts `handOver`)
      if (!crashed) await first.freeze();
      if (!crashed) snapshot = JSON.parse(JSON.stringify(session.snapshot()));
      // Stops: the process goes on under its runner, saying the rest with nobody reading.
      first.detach();
      // (the station let go before the next takes up, as the hub waits: every line handled acknowledged)
      await allLeft();
      await gate.open("a");
      await eventually(gate.said);
      const next = driver();
      const b = listen();
      // (after a crash, taken up before the station's door opened: no address of its tools known)
      const taken: AgentSession = await next.adopt({ ...o, resume: session.id(), ...(crashed ? { mcpUrl: "" } : {}) }, snapshot, b.push);
      assert.equal(taken.mcpUrl?.(), crashed ? null : o.mcpUrl);
      assert.equal(taken.id(), session.id());
      assert.equal(taken.busy(), true);
      await gate.open("b");
      await b.until(ended(1));
      const all = [...a.events, ...b.events];
      assert.equal(ends(all).length, 1, "the turn's end, once");
      assert.deepEqual(outcome(b.events), { kind: "completed" });
      assert.deepEqual(deltas(all), ["first ", "second"], "every delta once, in order");
      const starts = live(all).filter((e) => e.kind === "start").length;
      assert.equal(starts, 1);
      assert.equal(live(all).filter((e) => e.kind === "end").length, starts, "every step started ends");
      assert.equal(b.events.filter((e) => e.type === "turnStarted").length, crashed ? 1 : 0);
      await taken.prompt("say:after");
      await b.until(ended(2));
      assert.deepEqual(outcome(b.events, 1), { kind: "completed" });
      await taken.dispose();
      await b.until((e) => e.some((x) => x.type === "closed"));
      assert.ok(!a.events.some((e) => e.type === "closed"), "the first driver hears nothing after letting go");
    });
  }
});

describe("what a profile runs Pi on", () => {
  const profile = (access: Record<string, unknown>, extra: Partial<Profile> = {}): Profile => ({ id: "p", runtime: "pi", home: "/h", access, ...extra });

  test("Pi runs wherever DeepSeek Harness does: a provider's key on the protocol it speaks, OpenCode Go and Anthropic keys", () => {
    assert.ok(profileRuntimes(profile({ kind: "api-provider", provider: "openrouter", key: "k" })).includes("pi"));
    assert.ok(profileRuntimes(profile({ kind: "opencode-go", key: "k" })).includes("pi"));
    assert.ok(profileRuntimes(profile({ kind: "anthropic-api", key: "k" })).includes("pi"));
    assert.deepEqual(profileRuntimes(profile({ kind: "env" })), ["pi"]);
    assert.deepEqual(profileRuntimes(profile({ kind: "subscription" })), ["pi"], "its Google AI Ultra plan sign-in");
    // DeepSeek's own API on its chat completions (dsh has a route of its own there).
    assert.deepEqual(piRoute(profile({ kind: "api-provider", provider: "deepseek", key: "k" })), { name: "DeepSeek", api: "openai-completions", baseURL: "https://api.deepseek.com" });
    assert.deepEqual(piRoute(profile({ kind: "anthropic-api", key: "k" })), { name: "Anthropic", api: "anthropic-messages", baseURL: "https://api.anthropic.com" });
    assert.equal(piRoute(profile({ kind: "env" })), null);
    assert.deepEqual(profileEnv(profile({ kind: "api-provider", provider: "openrouter", key: "k" }), "pi"), { STILLFAIL_PI_KEY: "k" });
  });

  test("a model is needed on a provider's route; custom variables keep Pi's own configuration", () => {
    const o = options();
    const route = piRoute(profile({ kind: "opencode-go", key: "k" }));
    assert.throws(() => piSetup(route, undefined, o, "/f.jsonl", null), /names no model/);
    const own = piSetup(null, "anthropic/claude-opus-5-5", o, "/f.jsonl", null);
    assert.equal(own.setup.provider, undefined);
    assert.deepEqual(own.args.slice(own.args.indexOf("--model"), own.args.indexOf("--model") + 2), ["--model", "anthropic/claude-opus-5-5"]);
    assert.ok(!piSetup(null, undefined, o, "/f.jsonl", null).args.includes("--model"), "none named: Pi's own default");
  });

  test("a Google AI Ultra plan runs Pi's provider for it, the session's model or the profile's, else the plan's first", () => {
    assert.equal(piRoute(profile({ kind: "subscription" })), null);
    assert.deepEqual(profileEnv(profile({ kind: "subscription" }), "pi"), {}, "no key: its sign-in is in Pi's directory");
    const pi = ULTRA.pi!;
    assert.equal(ultraModel(pi, undefined), "google-ai-ultra/gemini-4-hydrogen");
    assert.equal(ultraModel(pi, "gemini-4-neon"), "google-ai-ultra/gemini-4-neon");
    assert.equal(ultraOf("pi", { kind: "opencode-go", key: "k" }), undefined, "any other's model as named");
    assert.equal(ultraOf("pi", { kind: "subscription" }), pi, "a subscription naming no plan is the plan's");
    assert.equal(ultraOf("pi", { kind: "subscription", plan: "google-ai-ultra" }), pi);
    assert.equal(ultraOf("pi", { kind: "subscription", plan: "chatgpt" }), undefined, "another plan is not");
    assert.deepEqual(pi.models, ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]);
    const { args, setup } = piSetup(null, ultraModel(pi, "gemini-4-carbon"), options({ effort: "low" }), "/f.jsonl", null);
    assert.equal(setup.provider, undefined, "nothing registered by the bridge");
    assert.deepEqual(args.slice(args.indexOf("--model")), ["--model", "google-ai-ultra/gemini-4-carbon", "--thinking", "low"]);
    assert.ok(args.includes("--offline") && args.includes("--no-extensions"));
  });

  test("the station's extension declares its own tools to the model and defers each third-party server's", async () => {
    const saved = { setup: process.env.STILLFAIL_PI_SETUP, token: process.env.STILLFAIL_MCP_TOKEN };
    const tools = { url: "http://127.0.0.1:4750/mcp/core", servers: [{ name: "sf_Vellum", url: "http://127.0.0.1:4750/mcp/x/Vellum" }, { name: "sf_gh", url: "http://127.0.0.1:4750/mcp/x/gh%3Dgithub%40st2" }] };
    process.env.STILLFAIL_PI_SETUP = JSON.stringify({ tools });
    process.env.STILLFAIL_MCP_TOKEN = "tok-1";
    try {
      const { default: stillfail } = (await import(pathToFileURL(BRIDGE).href)) as { default: (pi: unknown) => void };
      const servers: [string, Record<string, unknown>][] = [];
      stillfail({ registerProvider: () => assert.fail("no provider in this setup"), registerMcpServer: (name: string, config: Record<string, unknown>) => servers.push([name, config]) });
      const headers = { Authorization: "Bearer tok-1" };
      assert.deepEqual(servers.map(([name, { url, headers, exposure }]) => [name, { url, headers, exposure }]), [
        ["stillfail", { url: tools.url, headers, exposure: "direct" }],
        ["sf_Vellum", { url: tools.servers[0]!.url, headers, exposure: "deferred" }],
        ["sf_gh", { url: tools.servers[1]!.url, headers, exposure: "deferred" }],
      ], "the station's own from the first prompt, each hosted server's through tool_search");
      assert.ok(servers.every(([, config]) => !("toolExposure" in config)));
      process.env.STILLFAIL_PI_SETUP = JSON.stringify({ tools: { url: tools.url } });
      servers.length = 0;
      stillfail({ registerProvider: () => {}, registerMcpServer: (name: string, config: Record<string, unknown>) => servers.push([name, config]) });
      assert.deepEqual(servers.map(([name]) => name), ["stillfail"], "no hosted server: nothing deferred");
    } finally {
      if (saved.setup === undefined) delete process.env.STILLFAIL_PI_SETUP;
      else process.env.STILLFAIL_PI_SETUP = saved.setup;
      if (saved.token === undefined) delete process.env.STILLFAIL_MCP_TOKEN;
      else process.env.STILLFAIL_MCP_TOKEN = saved.token;
    }
  });

  test("the station's own tools are at /mcp/core and each hosted server on a mount of its own, named as Pi keeps it", () => {
    const mcpServers = ["Vellum", "gh=github@st2", "gh=other", "stillfail", "", "very-long-server-name-that-is-forty-chars-long-x", "Vellum@st3"];
    const { setup } = piSetup(null, undefined, options({ mcpServers }), "/f.jsonl", null);
    assert.deepEqual(setup.tools, {
      url: "http://127.0.0.1:4750/mcp/core",
      servers: [
        { name: "sf_Vellum", url: "http://127.0.0.1:4750/mcp/x/Vellum" },
        { name: "sf_gh", url: "http://127.0.0.1:4750/mcp/x/gh%3Dgithub%40st2" },
        { name: "sfx_very_long_server_name_that_is_forty_91a8457d", url: "http://127.0.0.1:4750/mcp/x/very-long-server-name-that-is-forty-chars-long-x" },
      ],
    }, "each display once, the first; none named stillfail or empty");
    assert.deepEqual(piSetup(null, undefined, options({ mcpUrl: "http://127.0.0.1:4750/mcp/core" }), "/f.jsonl", null).setup.tools, { url: "http://127.0.0.1:4750/mcp/core" }, "a split address is taken as it is");
    assert.deepEqual(piSetup(null, undefined, options({ mcpServers, noLocalTools: true }), "/f.jsonl", null).setup.tools, { url: "http://127.0.0.1:4750/mcp/core" }, "no local tools: no hosted server");
    assert.deepEqual(piSetup(null, undefined, options({ mcpServers, mcpUrl: "" }), "/f.jsonl", null).setup, {}, "no address: no tools");
    assert.throws(() => piSetup(null, undefined, options({ mcpServers, textOnly: true }), "/f.jsonl", null), /pi: textOnly is not supported/);
  });

  test("Pi's mount names: sf_<display> where Pi keeps the display as it is, sfx_<head>_<hash8> else, never alike", () => {
    // (the same bytes as station_tools pi_mount_name: managed_mcp_schema_parity_test.pion)
    const vectors: [string, string][] = [
      ["Vellum", "sf_Vellum"],
      ["cft", "sf_cft"],
      ["dev_tools", "sf_dev_tools"],
      ["dev-tools", "sfx_dev_tools_3219ce06"],
      ["plugins", "sfx_plugins_92cd10e6"],
      ["sf_plugins", "sf_sf_plugins"],
      ["my-cft", "sfx_my_cft_2a244787"],
      ["a--b", "sfx_a_b_90827a2e"],
      ["--", "sfx_d8156bae"],
      ["", "sfx_e3b0c442"],
      ["x".repeat(45), "sf_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"],
      ["x".repeat(46), "sfx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_404e0d6b"],
      ["customer-feedback-triage-and-routing-service-v2", "sfx_customer_feedback_triage_and_routin_a76964df"],
      ["customer-feedback-triage-and-ro_a76964", "sfx_customer_feedback_triage_and_ro_a76_4aaf3fbb"],
      ["数据-工具", "sfx_6e26a618"],
      ["__a__b__", "sfx_a_b_b7fa08f0"],
      ["a_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-c", "sfx_a_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_b82f0ba3"],
      ["abcdefghijklmnopqrstuvwxyz0123456_-z", "sfx_abcdefghijklmnopqrstuvwxyz0123456_z_ffcc322b"],
      ["a_", "sfx_a_571fb0e3"],
      ["_a", "sfx_a_34fb7160"],
    ];
    for (const [display, name] of vectors) {
      assert.equal(piMountName(display), name, display);
      assert.ok(/^[A-Za-z0-9_]+$/.test(name) && !name.includes("__") && name.length <= 48, name);
    }
    assert.equal(new Set(vectors.map(([, name]) => name)).size, vectors.length, "no two alike");
    assert.notEqual(piMountName("plugins"), "sf_plugins", "a server plugins is never the workspace's plugins");
  });

  test("dev-tools and dev_tools keep their own Pi mounts in either order, beside a server named plugins", () => {
    const name = (servers: string[]) => (piSetup(null, undefined, options({ mcpServers: servers }), "/f.jsonl", null).setup.tools.servers as { name: string; url: string }[]);
    const forward = name(["dev-tools", "dev_tools", "plugins"]);
    const backward = name(["plugins", "dev_tools", "dev-tools"]);
    assert.deepEqual(forward.map((s) => [s.name, s.url]), [
      ["sfx_dev_tools_3219ce06", "http://127.0.0.1:4750/mcp/x/dev-tools"],
      ["sf_dev_tools", "http://127.0.0.1:4750/mcp/x/dev_tools"],
      ["sfx_plugins_92cd10e6", "http://127.0.0.1:4750/mcp/x/plugins"],
    ]);
    assert.deepEqual(new Map(backward.map((s) => [s.name, s.url])), new Map(forward.map((s) => [s.name, s.url])), "each name the same server whatever the order");
  });

  test("a CMFT session's own server's tools are known under Pi's mount names too", () => {
    const long = "customer-feedback-triage-and-routing-service-v2";
    assert.ok(isSessionServerTool("mcp__sf_cft__reply", ["cft"]));
    assert.ok(isSessionServerTool("mcp__sfx_my_cft_2a244787__reply", ["my-cft"]));
    assert.ok(isSessionServerTool(`mcp__${piMountName(mountDisplayName(long))}__summarize`, [long]));
    assert.ok(isSessionServerTool(`mcp__${piMountName(long)}__summarize`, [long]));
    // (a tool name Pi cut to 64: its mount's name kept whole)
    assert.ok(isSessionServerTool(`mcp__${piMountName(mountDisplayName(long))}__${"x".repeat(8)}_0123abcd`, [long]));
    assert.ok(!isSessionServerTool("mcp__sf_plugins__echo", ["plugins"]), "the workspace's plugins are no session server's");
    assert.ok(!isSessionServerTool("mcp__sf_other__reply", ["cft"]));
    assert.ok(isSessionServerTool("mcp__sf-cft__reply", ["cft"]), "Claude's as before");
    assert.ok(isSessionServerTool("mcp__stillfail__sf_cft__reply", ["sf_cft"]), "merged as before");
    // (a Pi mount's segment alone: a server named sf_cft or sf_plugins is not another's mount)
    assert.equal(isSessionServerTool("mcp__sf_cft__reply", ["sf_cft"]), false);
    assert.equal(isSessionServerTool("mcp__sf_sf_cft__reply", ["sf_cft"]), true);
    assert.equal(isSessionServerTool("mcp__sf_plugins__echo", ["sf_plugins"]), false);
    assert.equal(isSessionServerTool("mcp__sf_cft", ["cft"]), false, "no tool after the mount");
  });

  test("a Pi session is given its hosted servers as Claude Code's is, no other runtime", async () => {
    const asked: string[] = [];
    const deps = {
      mcpUrl: () => "http://127.0.0.1:4750/mcp",
      mcpServersFor: (key: string) => (asked.push(key), ["Vellum", "gh=github@st2"]),
      reposDir: () => "/data/repos",
      memoryPath: () => join(data, "agent", "MEMORY.md"),
    };
    const profile = { id: "p", runtime: "pi", home: "/h" } as never;
    const row = (runtime: string) => ({ key: `ember:CHAT:${runtime}`, runtime, workspace: data, token: "t", cwd: data });
    assert.deepEqual((await openOptions(row("pi"), profile, deps, "")).mcpServers, ["Vellum", "gh=github@st2"]);
    assert.deepEqual((await openOptions(row("claude"), profile, deps, "")).mcpServers, ["Vellum", "gh=github@st2"]);
    assert.equal((await openOptions(row("codex"), profile, deps, "")).mcpServers, undefined);
    assert.deepEqual(asked, ["ember:CHAT:pi", "ember:CHAT:claude"]);
  });

  test("Pi is given its built-in MCP and tool search before the station's extension, and no other", () => {
    const { args } = piSetup(null, undefined, options(), "/f.jsonl", null, "/b.mjs");
    const at = args.indexOf("--no-extensions");
    assert.deepEqual(args.slice(at, at + 7), ["--no-extensions", "-e", "builtin:mcp", "-e", "builtin:tool-search", "-e", "/b.mjs"]);
    assert.equal(args.filter((a) => a === "-e").length, 3);
  });

  test("Pi's sign-in commands run in the profile's Pi directory, with no other directory or key", () => {
    const env = ultraEnv(ULTRA.pi!, "/h", { PATH: "/bin", PI_CODING_AGENT_DIR: "/mine", PI_CODING_AGENT_SESSION_DIR: "/s", GEMINI_API_KEY: "g", GOOGLE_API_KEY: "k" });
    assert.deepEqual(env, { PATH: "/bin", PI_CODING_AGENT_DIR: piHome("/h"), PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" });
  });

  test("the model it registers takes its window, output and images from the model catalog", () => {
    learn({ "pi-test-model": { context: 400_000, output: 64_000, input: ["text", "image"] } });
    let setup;
    try {
      setup = piSetup(piRoute(profile({ kind: "anthropic-api", key: "k" })), "pi-test-model", options({ effort: undefined }), "/f.jsonl", null).setup;
    } finally {
      learn(null);
    }
    assert.deepEqual(setup.provider.models, [{ id: "pi-test-model", name: "pi-test-model", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400_000, maxTokens: 64_000 }]);
    assert.equal(setup.provider.compat, undefined, "Anthropic's protocol has its system prompt apart");
  });
});
