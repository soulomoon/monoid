// The Codex driver (src/agents/codex.ts) against a fake app-server (test/fake/codex: JSON-RPC as codex speaks it) under
// the real runner: turns, failures by their code, abort, steer, a turn of its own, the app-server exiting, one
// app-server per profile and its restart once a profile edit leaves it idle, what it is started with, and threads taken
// up by a next driver (with a snapshot, and after a crash) with the turn's end told once and no live event twice.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodexDriver, hostSkillsOff, type CodexDriverOptions } from "../src/agents/codex.ts";
import { LiveFromCodex, codexEvents } from "./codex-reference.ts";
import { REPO_RULES_COMMAND } from "../src/agents/repo-rules.ts";
import { ackedOffset, outFile, runnerId } from "../src/agents/process.ts";
import { allLeft, type RunnerInfo } from "../src/agents/runner.ts";
import { existingRunners } from "./runners-kept.ts";
import type { OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";
import { readAgentEnvFrom } from "../src/ops/agent-env.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { transcriptPaths } from "./reference/transcript-paths.ts";
import { tempDir } from "./temp-dir.ts";
import { settle, testClock } from "./hub-fakes.ts";

type Json = any;
const fake = join(dirname(fileURLToPath(import.meta.url)), "fake");
process.env.PATH = `${fake}${delimiter}${process.env.PATH}`;
// Inherited, and not to reach the agent.
process.env.OPENAI_API_KEY = "leaked";
process.env.CODEX_HOME = "/nowhere";
// Short: the runners' sockets live under it (104 bytes at most on macOS).
const data = tempDir(process.platform === "win32" ? join(tmpdir(), "cx-") : "/tmp/cx-");
const skills = join(data, "skills");
mkdirSync(join(skills, "mine"), { recursive: true });
writeFileSync(join(skills, "mine", "SKILL.md"), "");
const bundle = join(data, "cert.pem");
writeFileSync(bundle, "");
// These fixtures have a known skill tree and a runner that replies to attach. Only the idle-time test advances its clock.
const fixtureTime = new Fibers("test::codex", testClock().clock);
const skillWalk = { now: () => fixtureTime.now() };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// Looks every 20 ms until `done` holds: what real processes do has no event here. No deadline (it comes, however
/// slow the machine, or the test hangs).
async function eventually(done: () => boolean) {
  while (!done()) await sleep(20);
}
/// The fifos a `gate:<n>:<k>:<name>` turn waits at (test/fake/codex.mjs): `open(part)` lets it go on.
function gates(dump: string, name: string) {
  const at = `${dump}.${name}`;
  if (process.platform !== "win32") for (const part of ["a", "b"]) execFileSync("/usr/bin/mkfifo", [`${at}.${part}`]);
  return { open: (part: "a" | "b") => writeFile(`${at}.${part}`, "go"), said: () => existsSync(`${at}.said`) };
}
const drivers: CodexDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  await fixtureTime.close();
  rmSync(data, { recursive: true, force: true });
});

function driver(more: Partial<CodexDriverOptions> = {}) {
  const d = new CodexDriver({
    data, hostSkills: skills, caBundle: bundle, clock: fixtureTime.clock,
    installedVersion: async () => null, ...more,
  });
  drivers.push(d);
  return d;
}

let n = 0;
/// A profile of its own (so an app-server of its own), its starts and stdin dumped.
function profile(extra: Record<string, unknown> = {}): Profile & { dump: string } {
  const i = ++n;
  const home = join(data, `h${i}`);
  const dump = join(data, `dump${i}`);
  return { id: `cx${i}`, runtime: "codex", home, access: { kind: "opencode-go", key: "k2" }, env: { FAKE_DUMP: dump }, dump, ...extra };
}

function options(p: Profile, extra: Partial<OpenOptions> = {}): OpenOptions {
  return { key: `chat:${p.id}:${++n}`, profile: p, cwd: data, instructions: "be brief", mcpToken: "tok", mcpUrl: "http://127.0.0.1:4750/mcp", route: "r", ...extra };
}

function listen() {
  const events: RuntimeEvent[] = [];
  let next: PromiseWithResolvers<void> | undefined;
  const push = (e: RuntimeEvent) => {
    events.push(e);
    next?.resolve();
    next = undefined;
  };
  const until = async (what: (events: RuntimeEvent[]) => boolean) => {
    while (!what(events)) await (next ??= Promise.withResolvers<void>()).promise;
  };
  return { events, push, until };
}

const ends = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
const ended = (k: number) => (events: RuntimeEvent[]) => ends(events).length >= k;
const deltas = (events: RuntimeEvent[]) => events.flatMap((e) => (e.type === "live" && e.event.kind === "delta" ? [e.event.text] : []));
/// What the deltas said, joined: read by the reader, an item's that come together are told as one.
const said = (events: RuntimeEvent[]) => deltas(events).join("");
const outcome = (events: RuntimeEvent[], k = 0) => (ends(events)[k] as Extract<RuntimeEvent, { type: "turnEnded" }>).outcome;
const starts = (dump: string) => readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stdin = (dump: string) => readFileSync(`${dump}.stdin`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("Codex closes unfinished reasoning on steer, replacement and tool start", () => {
  let live = new LiveFromCodex();
  const ended: string[] = [];
  const start = (type: string, id: string) => {
    for (const event of live.feed("item/started", { item: { type, id } })) {
      if (event.kind === "end") ended.push(event.id);
    }
  };
  for (let i = 0; i < 8; i++) {
    start("reasoning", "rs_" + i);
    live = new LiveFromCodex(live.state());
    if (i % 2 === 0) start("userMessage", "steer_" + i);
  }
  start("commandExecution", "cmd");
  live.feed("item/completed", { item: { type: "commandExecution", id: "cmd" } });
  assert.deepEqual(live.state(), { open: [], phase: "requesting" });
  assert.deepEqual(ended, Array.from({ length: 8 }, (_, i) => "rs_" + i));
  const legacy = { open: ["pending"], phase: null };
  assert.deepEqual(new LiveFromCodex(legacy).state(), legacy);
});

// Each test has its own driver, profile and runners: they run side by side.
describe("the Codex driver", { concurrency: true }, () => {
  test("the software page only updates the installation this profile actually runs", { skip: process.platform === "win32" }, async () => {
    const p = profile();
    const stationBin = join(data, `station-bin-${p.id}`), otherBin = join(data, `profile-bin-${p.id}`);
    mkdirSync(stationBin);
    mkdirSync(otherBin);
    for (const bin of [stationBin, otherBin]) writeFileSync(join(bin, "codex"), "#!/bin/sh\necho codex-cli\n", { mode: 0o755 });
    const d = driver({ env: { PATH: stationBin } });
    assert.equal(await d.updateMatchesStation({ ...p, env: { PATH: stationBin } }), true);
    assert.equal(await d.updateMatchesStation({ ...p, env: { PATH: otherBin } }), false);
  });

  for (const resumed of [false, true]) test(`a ${resumed ? "resumed" : "new"} thread uses the transcript path Codex gave, before and after the file appears`, async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_ROLLOUT: "1" };
    const other = join(data, `unrelated-${p.id}`, "transcripts", "codex");
    for (let i = 0; i < 100; i++) mkdirSync(join(other, String(i)), { recursive: true });
    const session = await d.open(options(p, resumed ? { resume: "th-existing" } : {}), listen().push);
    const path = join(p.home, "sessions", "2026", "11", "03", `rollout-${session.id()}.jsonl`);
    const listed: string[] = [];
    const real = fs.readdirSync;
    fs.readdirSync = ((dir: fs.PathLike, ...args: unknown[]) => (listed.push(String(dir)), (real as (...xs: unknown[]) => unknown)(dir, ...args))) as typeof real;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(transcriptPaths("codex", join(data, `unrelated-${p.id}`), [p.home], [session.id()], [], { anywhere: false }), { paths: [], current: false });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      assert.deepEqual(transcriptPaths("codex", join(data, `unrelated-${p.id}`), [p.home], [session.id()], [], { anywhere: false }), { paths: [path], current: true });
      assert.deepEqual(listed, [], "unrelated rollout directories are not read");
    } finally {
      fs.readdirSync = real;
      syncBuiltinESMExports();
      await session.dispose();
    }
  });

  test("a thread taken up from an older station learns its transcript path", async () => {
    const first = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_ROLLOUT_ON_READ: "1" };
    const dataDir = join(data, `old-station-${p.id}`);
    const other = join(dataDir, "transcripts", "codex");
    for (let i = 0; i < 100; i++) mkdirSync(join(other, String(i)), { recursive: true });
    const one = await first.open(options(p), () => {});
    const path = join(p.home, "sessions", "2026", "11", "03", `rollout-${one.id()}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    const snapshot = JSON.parse(JSON.stringify(one.snapshot()));
    assert.equal(snapshot.transcriptPath, undefined);
    first.detach();
    await allLeft();
    const next = driver();
    const events = listen();
    const taken = await next.adopt(options(p, { resume: one.id() }), snapshot, events.push);
    await taken.prompt("say:after");
    await events.until(ended(1));
    // (where its transcript is, asked of the app-server as it was taken up, kept)
    await (taken as any).transcriptKnown;
    const listed: string[] = [];
    const real = fs.readdirSync;
    fs.readdirSync = ((dir: fs.PathLike, ...args: unknown[]) => (listed.push(String(dir)), (real as (...xs: unknown[]) => unknown)(dir, ...args))) as typeof real;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(transcriptPaths("codex", dataDir, [p.home], [one.id()], [], { anywhere: false }), { paths: [path], current: true });
      assert.deepEqual(listed, [], "taking up an existing thread does not scan unrelated rollouts");
    } finally {
      fs.readdirSync = real;
      syncBuiltinESMExports();
      await taken.dispose();
    }
  });

  test("a text-only request has no shell, MCP server or writable environment", async () => {
    const d = driver();
    const p = profile();
    const session = await d.open(options(p, { textOnly: true }), listen().push);
    const start = stdin(p.dump).find((m) => m.method === "thread/start");
    assert.equal(start.params.sandbox, "read-only");
    assert.equal(start.params.ephemeral, true);
    assert.deepEqual(start.params.environments, []);
    assert.equal(start.params.config["features.shell_tool"], false);
    assert.equal(start.params.config["features.unified_exec"], false);
    assert.equal(start.params.config["features.view_image"], false);
    assert.equal(start.params.config["features.goals"], false);
    assert.deepEqual(start.params.config.mcp_servers, {});
    assert.equal(start.params.config.hooks, undefined, "no tools, no rules to tell");
    assert.ok(stdin(p.dump).some((m) => m.method === "mcpServerStatus/list"));
    assert.ok(!stdin(p.dump).some((m) => m.method === "config/read"), "MCP credentials are not read into the runner log");
    await session.dispose();
  });

  test("a text-only request refuses a server that still exposes MCP tools", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_MCP_UNAVOIDABLE: "1" };
    await assert.rejects(d.open(options(p, { textOnly: true }), listen().push), /cannot open a text-only Codex session/);
    assert.ok(!stdin(p.dump).some((m) => m.method === "turn/start"));
  });

  test("a text-only request disables configured MCP servers for its own thread", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_MCP_CONFIGURED: "1" };
    const session = await d.open(options(p, { textOnly: true }), listen().push);
    const start = stdin(p.dump).find((m) => m.method === "thread/start");
    assert.deepEqual(start.params.config.mcp_servers, { configured: { enabled: false } });
    await session.dispose();
  });

  test("a text-only request disables plugins without configuring their MCP servers", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_MCP_PLUGIN: "1", FAKE_MCP_CONFIGURED: "1" };
    const session = await d.open(options(p, { textOnly: true }), listen().push);
    const start = stdin(p.dump).find((m) => m.method === "thread/start");
    assert.equal(start.params.config["features.plugins"], false);
    assert.deepEqual(start.params.config.mcp_servers, { configured: { enabled: false } });
    await session.dispose();
  });

  for (const apps of ["synthetic", "configured"]) {
    test(`a text-only request disables tools with a ${apps} codex_apps server`, async () => {
      const d = driver();
      const p = profile();
      p.env = { ...(p.env as Record<string, string>), FAKE_CODEX_APPS: apps, FAKE_MCP_CONFIGURED: "1" };
      const session = await d.open(options(p, { textOnly: true }), listen().push);
      const start = stdin(p.dump).find((m) => m.method === "thread/start");
      assert.equal(start.params.config["features.apps"], false);
      const disabled = { enabled: false };
      assert.deepEqual(start.params.config.mcp_servers, apps === "synthetic"
        ? { configured: disabled }
        : { configured: disabled, codex_apps: disabled });
      await session.dispose();
    });
  }

  test("a text-only request disables servers added by the working directory before sending any text", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_MCP_PROJECT: "1" };
    const session = await d.open(options(p, { textOnly: true }), listen().push);
    const requests = stdin(p.dump);
    const starts = requests.filter((m) => m.method === "thread/start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1].params.config.mcp_servers, { configured: { enabled: false } });
    assert.ok(requests.some((m) => m.method === "thread/unsubscribe"));
    assert.ok(!requests.some((m) => m.method === "turn/start" || m.method === "config/read"));
    await session.dispose();
  });

  test("an incomplete Codex is reported before it starts a turn and its status is refreshed", async () => {
    let refreshed = 0;
    const d = driver({
      missingHost: async () => ({ binary: "/codex", helper: "/codex-code-mode-host" }),
      incompleteInstallation: () => { refreshed++; },
    });
    const p = profile();
    await assert.rejects(d.open(options(p), () => {}), /Codex.*缺少执行组件/);
    assert.equal(refreshed, 1);
    assert.equal(existsSync(p.dump), false, "the broken app-server is not started");
  });

  test("a text-only request does not need the code-mode host", async () => {
    let probed = false;
    const d = driver({ missingHost: async () => { probed = true; return { binary: "/codex", helper: "/codex-code-mode-host" }; } });
    const session = await d.open(options(profile(), { textOnly: true }), listen().push);
    assert.equal(probed, false);
    await session.dispose();
  });

  // An app-server once up never ended: three left idle went on 35 to 49 hours, some 107 MB (2026-11-15).
  test("an app-server idle warmMs ends, its idle threads closed with no turn ended; the next opens it again, resuming", async () => {
    const time = testClock();
    const d = driver({ clock: time.clock, warmMs: 60_000 });
    const p = profile();
    const a = listen();
    const session = await d.open(options(p), a.push);
    await session.prompt("say:hi");
    await a.until(ended(1));
    const runner = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
    assert.ok(runner, "its app-server runs");
    await time.begun(1);
    await time.adjust(59_000);
    await settle();
    assert.ok(!a.events.some((e) => e.type === "closed"), "idle less than warmMs");
    await time.adjust(1_000);
    await a.until((e) => e.some((x) => x.type === "closed"));
    assert.equal(ends(a.events).length, 1, "no turn ended by it");
    await eventually(() => !existingRunners(data).some((r) => r.id === runner.id && r.runner === runner.runner));
    const b = listen();
    const again = await d.open(options(p, { resume: session.id() }), b.push);
    await again.prompt("say:back");
    await b.until(ended(1));
    assert.equal(outcome(b.events).kind, "completed");
    assert.equal(again.id(), session.id(), "the same thread");
    assert.equal(starts(p.dump).length, 2, "on a new app-server");
    await again.dispose();
  });

  test("the machine short of memory ends the app-servers no turn runs on at once; one with a turn running goes on", async () => {
    const d = driver();
    const idle = profile();
    const busy = profile();
    const a = listen();
    const b = listen();
    const one = await d.open(options(idle), a.push);
    const other = await d.open(options(busy), b.push);
    await other.prompt("hold:1");
    await b.until((e) => deltas(e).length > 0);
    assert.equal(await d.evictIdle(), 1);
    assert.ok(a.events.some((e) => e.type === "closed"), "the idle one's thread closed");
    assert.equal(ends(a.events).length, 0);
    assert.ok(!b.events.some((e) => e.type === "closed"));
    assert.equal(await other.steer("finish"), true, "its turn goes on");
    await b.until(ended(1));
    assert.equal(outcome(b.events).kind, "completed");
    const c = listen();
    const again = await d.open(options(idle, { resume: one.id() }), c.push);
    await again.prompt("say:back");
    await c.until(ended(1));
    assert.equal(outcome(c.events).kind, "completed");
    await Promise.all([again.dispose(), other.dispose()]);
  });

  // A profile's app-server is shared by its chats: waiting for its turn held every new chat of the profile back as long
  // as another chat's turn ran (an hour, 2026-11-15).
  test("a new sign-in leaves the running turn on the old app-server and starts new requests on a new one at once", async () => {
    const d = driver();
    const p = profile();
    const { events, push, until } = listen();
    const b = listen();
    const session = await d.open(options(p), push);
    const idle = await d.open(options(p), b.push);
    await session.prompt("hold:1");
    await until((e) => deltas(e).length > 0);
    await d.loginChanged(p.id);
    assert.equal(starts(p.dump).length, 1, "a turn runs on it: it is not restarted under it");
    assert.deepEqual(await d.rateLimits(p), { rateLimits: { primary: { usedPercent: 5 } } }, "answered while the old turn runs");
    assert.equal(starts(p.dump).length, 2, "by a new process");
    // The other chat on it, with no turn, is let go of: opened again on the new one with its next turn.
    await b.until((e) => e.some((x) => x.type === "closed"));
    const c = listen();
    const fresh = await d.open(options(p), c.push);
    await fresh.prompt("say:back");
    await c.until(ended(1));
    assert.equal(outcome(c.events).kind, "completed");
    assert.equal(await session.steer("finish"), true, "the old turn still runs on the old process");
    await until(ended(1));
    assert.equal(outcome(events).kind, "completed");
    await until((e) => e.some((x) => x.type === "closed"));
    assert.equal(starts(p.dump).length, 2);
    await Promise.all([session.dispose(), idle.dispose(), fresh.dispose()]);
  });

  test("a borrowed login about to run out is lent again under the running app-server, not by starting another", async () => {
    let until = Date.now() + 3600_000;
    const writes: number[] = [];
    const d = driver({ lent: { borrowed: () => true, write: async () => (writes.push(until), until) } });
    const p = profile();
    const { events, push, until: wait } = listen();
    const session = await d.open(options(p), push);
    assert.equal(writes.length, 1, "lent as it starts");
    await session.prompt("cmd");
    await wait(ended(1));
    assert.equal(writes.length, 2, "lent again before a turn, as it runs out within hours");
    until = Date.now() + 48 * 3600_000;
    const other = await d.open(options(p), () => {});
    assert.equal(writes.length, 3, "and as another session opens on it");
    await session.prompt("cmd");
    await wait(ended(2));
    assert.equal(writes.length, 3, "lasting long enough, it is not lent again");
    assert.equal(starts(p.dump).length, 1, "one app-server all along");
    await Promise.all([session.dispose(), other.dispose()]);
  });

  test("a turn completes, on an app-server started with the flags and environment of codex.rs", async () => {
    const d = driver({ installedVersion: undefined });
    const p = profile();
    const { events, push, until } = listen();
    const session = await d.open(options(p, { model: "gpt-x", effort: "high" }), push);
    assert.match(session.id(), /^th-/);
    await session.prompt("cmd");
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "completed" });
    assert.ok(!events.some((e) => e.type === "turnStarted"));
    const live = events.flatMap((e) => (e.type === "live" ? [e.event] : []));
    const steps = live.filter((e) => e.kind !== "phase");
    const command = (steps[0] as { id: string }).id;
    assert.deepEqual(steps.slice(0, 3), [
      { kind: "start", id: command, step: "tool", tool: "shell", input: "ls" },
      { kind: "delta", id: command, field: "output", text: "a\n" },
      { kind: "end", id: command },
    ]);
    assert.deepEqual(steps.slice(3).map((e) => e.kind), ["start", "delta", "end"]);
    assert.deepEqual(live.filter((e) => e.kind === "phase").map((e) => (e as { phase: string }).phase), ["requesting", "working", "requesting", "responding"]);

    const [started] = starts(p.dump);
    assert.deepEqual(started.argv, [
      "app-server",
      "-c", "features.apps=false",
      "-c", "features.recommended_plugins=false",
      "-c", 'model_provider="opencode-go"',
      "-c", 'model_providers.opencode-go.base_url="https://opencode.ai/zen/go/v1"',
      "-c", 'model_providers.opencode-go.env_http_headers={"x-opencode-session"="OPENCODE_SESSION"}',
      "-c", 'model_providers.opencode-go.env_key="OPENCODE_GO_KEY"',
      "-c", 'model_providers.opencode-go.name="OpenCode Go"',
      "-c", 'model_providers.opencode-go.wire_api="responses"',
      "--listen", "stdio://",
    ]);
    assert.equal(started.env.CODEX_HOME, p.home);
    assert.equal(started.env.OPENAI_API_KEY, undefined);
    assert.equal(started.env.SSL_CERT_FILE, bundle);
    assert.equal(started.env.OPENCODE_GO_KEY, "k2");
    assert.equal(started.env.OPENCODE_SESSION, `stillfail-${p.id}`, "a codex route is its profile");

    const sent = stdin(p.dump);
    assert.deepEqual(sent[0], { id: 1, method: "initialize", params: { clientInfo: { name: "stillfail", version: "0" }, capabilities: { experimentalApi: true } } });
    assert.deepEqual(sent[1], { method: "initialized", params: {} });
    assert.deepEqual(sent[2], {
      id: 2,
      method: "thread/start",
      params: {
        cwd: data,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        developerInstructions: "be brief",
        config: {
          "mcp_servers.stillfail.url": "http://127.0.0.1:4750/mcp",
          "mcp_servers.stillfail.http_headers": { Authorization: "Bearer tok" },
          // A repository's rules told as its tools first touch it (test/repo-rules-hook.test.ts), trusted as given.
          hooks: {
            PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: REPO_RULES_COMMAND }] }],
            PostCompact: [{ hooks: [{ type: "command", command: REPO_RULES_COMMAND }] }],
          },
          bypass_hook_trust: true,
          model_reasoning_effort: "high",
          "skills.config": [{ path: join(skills, "mine", "SKILL.md"), enabled: false }],
        },
        model: "gpt-x",
      },
    });
    // Its connection to the station's tools asked after first.
    assert.deepEqual(sent[3], { id: 3, method: "mcpServerStatus/list", params: { threadId: session.id(), serverName: "stillfail", detail: "toolsAndAuthOnly" } });
    // Not a subscription: no service tier.
    assert.deepEqual(sent[4], { id: 4, method: "turn/start", params: { threadId: session.id(), input: [{ type: "text", text: "cmd" }] } });
    await session.dispose();
    assert.equal(stdin(p.dump).at(-1).method, "thread/unsubscribe");
  });

  test("a session kept to less context starts its thread compacting at it", async () => {
    const d = driver();
    const p = profile();
    const session = await d.open(options(p, { model: "gpt-x", context: 300_000 }), listen().push);
    const start = stdin(p.dump).find((m) => m.method === "thread/start");
    assert.equal(start.params.config.model_auto_compact_token_limit, 300_000);
    await session.dispose();
  });

  test("another model and effort go with the next turn/start; back to a default takes a new start", async () => {
    const d = driver();
    const p = profile();
    const { push, until } = listen();
    const session = await d.open(options(p, { model: "gpt-x", effort: "high" }), push);
    assert.ok(session.retune!(options(p, { model: "gpt-x", effort: "high" })), "as it runs: nothing to do");
    await session.prompt("cmd");
    await until(ended(1));
    assert.ok(session.retune!(options(p, { model: "gpt-y", effort: "low" })));
    await session.prompt("cmd");
    await until(ended(2));
    const turns = stdin(p.dump).filter((m) => m.method === "turn/start").map((m) => [m.params.model, m.params.effort]);
    assert.deepEqual(turns, [[undefined, undefined], ["gpt-y", "low"]]);
    assert.ok(!session.retune!(options(p, { model: "gpt-y" })), "no effort named: the thread's would stay");
    await session.dispose();
  });

  test("a failed turn is told apart by its codexErrorInfo", async () => {
    const d = driver();
    const { events, push, until } = listen();
    const session = await d.open(options(profile()), push);
    for (const [i, prompt] of ["fail:auth", "fail:rate", "fail:model"].entries()) {
      await session.prompt(prompt);
      await until(ended(i + 1));
    }
    assert.deepEqual(outcome(events, 0), { kind: "failed", reason: "auth", message: "unauthorized: token expired" });
    assert.deepEqual(outcome(events, 1), { kind: "failed", reason: "rate_limit", message: "usage limit reached" });
    assert.deepEqual(outcome(events, 2), { kind: "failed", reason: "model_unsupported", message: "model not supported" });
    // (each `codexErrorInfo`'s reason as the TypeScript station told it: stillfail-pion its tests, from codex-cases.ts)
  });

  // The program reads each thread's notifications (stillfail-pion): what a session is told is what the TypeScript station
  // made of the same lines of the app-server's output (codex-reference.ts), but for its words told together.
  test("a session is told what the TypeScript station made of its thread's notifications", async () => {
    const d = driver();
    const p = profile();
    const { events, push, until } = listen();
    const session = await d.open(options(p), push);
    const other = await d.open(options(p), () => {});
    const prompts = ["cmd", "say:hello", "fail:auth", "fail:rate", "fail:model", "slow:4", "mcp", "again"];
    for (const [i, prompt] of prompts.entries()) {
      await session.prompt(prompt);
      await other.prompt("say:not this one");
      await until(ended(i + 1));
    }
    await until(ended(prompts.length + 1));
    const live = new LiveFromCodex();
    const want: Json[] = [];
    for (const line of readFileSync(outFile(data, runnerId("codex", p.id)), "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      const msg = JSON.parse(line);
      if (typeof msg.method === "string" && msg.id === undefined && msg.params?.threadId === session.id()) want.push(...codexEvents(live, msg.method, msg.params));
    }
    // (a turn's start told once, where none was asked for: the one after "again")
    const told = (all: Json[]) => {
      const out: Json[] = [];
      for (const e of all.filter((e) => e.type !== "turnStarted")) {
        const last = out.at(-1);
        if (e.type === "live" && e.event.kind === "delta" && last?.type === "live" && last.event.kind === "delta" && last.event.id === e.event.id && last.event.field === e.event.field) {
          out[out.length - 1] = { type: "live", event: { ...last.event, text: last.event.text + e.event.text } };
        } else out.push(e);
      }
      return out;
    };
    assert.deepEqual(told(events), told(want));
    assert.equal(events.filter((e) => e.type === "turnStarted").length, 1, "the turn it began itself");
    assert.ok(ends(events).length === prompts.length + 1 && said(events).includes("hello"));
  });

  test("abort interrupts the running turn by its id; steer adds to it, and is refused with nothing running", async () => {
    const d = driver();
    const p = profile();
    const { events, push, until } = listen();
    const session = await d.open(options(p), push);
    assert.equal(await session.steer("early"), false);
    await session.prompt("hold:1");
    await until((e) => deltas(e).length >= 1);
    assert.equal(await session.steer("more"), true);
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "completed" });
    assert.ok(said(events).includes("steer:more"));
    const steer = stdin(p.dump).find((m) => m.method === "turn/steer");
    assert.deepEqual(steer.params, { threadId: session.id(), input: [{ type: "text", text: "more" }], expectedTurnId: steer.params.expectedTurnId });
    assert.match(steer.params.expectedTurnId, /^tu-/);

    assert.equal(said(events), "d0 steer:more");
    await session.prompt("hold:3");
    await until((e) => said(e).includes("d2 "));
    await session.abort();
    await until(ended(2));
    assert.deepEqual(outcome(events, 1), { kind: "aborted" });
    assert.equal(said(events), "d0 steer:mored0 d1 d2 ");
    const interrupt = stdin(p.dump).find((m) => m.method === "turn/interrupt");
    assert.equal(interrupt.params.threadId, session.id());
    assert.match(interrupt.params.turnId, /^tu-/);
    await session.backgroundTools(); // nothing for codex
  });

  test("an interrupt rejected by the app-server is reported and can be retried", async () => {
    const d = driver();
    const p = profile({ env: { FAKE_INTERRUPT_FAIL_ONCE: "1" } });
    const { events, push, until } = listen();
    const session = await d.open(options(p), push);
    await session.prompt("hold:1");
    await until((e) => deltas(e).length >= 1);
    await assert.rejects(session.abort(), /interrupt failed/);
    assert.equal(session.busy(), true);
    await session.abort();
    await until(ended(1));
    assert.deepEqual(outcome(events), { kind: "aborted" });
  });

  test("a turn that starts without a prompt of ours is told as turnStarted; codex's own questions are refused", async () => {
    const d = driver();
    const p = profile();
    const { events, push, until } = listen();
    const session = await d.open(options(p), push);
    await session.prompt("again");
    await until(ended(2));
    assert.deepEqual(events.filter((e) => e.type !== "live").map((e) => e.type), ["turnEnded", "turnStarted", "turnEnded"]);
    await session.prompt("ask");
    await until(ended(3));
    assert.ok(stdin(p.dump).some((m) => m.id === "srv-1" && m.error?.code === -32601));
  });

  test("a thread resumed while loaded with its station tools failed is loaded again, with them", async () => {
    const d = driver();
    const p = profile();
    // Loaded while the station's door was closed: its MCP connection failed, and it stays loaded.
    const first = options(p, { mcpUrl: "http://127.0.0.1:1/mcp" });
    const before = await d.open(first, () => {});
    const { events, push, until } = listen();
    const session = await d.open(options(p, { key: first.key, resume: before.id() }), push);
    assert.equal(session.id(), before.id());
    await session.prompt("mcp");
    await until(ended(1));
    assert.equal(said(events), "connected");
    // Both times without the thread's history, which the reply would otherwise carry whole.
    assert.deepEqual(stdin(p.dump).filter((m) => m.method === "thread/resume").map((m) => m.params.excludeTurns), [true, true]);
  });

  test("a thread whose station tools failed starts no turn: opened again, resuming, it has them", async () => {
    const d = driver();
    const p = profile();
    // Opened while the station's door was closed: its MCP connection failed, so its turns would have no station tools.
    const first = options(p, { mcpUrl: "http://127.0.0.1:1/mcp" });
    const { events, push, until } = listen();
    const failed = await d.open(first, push);
    await assert.rejects(failed.prompt("mcp"), /station's tools failed/);
    assert.equal(failed.busy(), false);
    await failed.dispose();
    const session = await d.open(options(p, { key: first.key, resume: failed.id() }), push);
    await session.prompt("mcp");
    await until(ended(1));
    assert.equal(said(events), "connected");
    // The door's address changed, not the app-server: the same one serves it.
    assert.equal(starts(p.dump).length, 1);
  });

  test("an app-server that could not reach the station's tools at an address is replaced for the next thread opened with it", async () => {
    const d = driver();
    // Its first app-server reaches no MCP url (its environment went wrong), though the door is open.
    const base = profile();
    const p = { ...base, env: { ...(base.env as object), FAKE_MCP_BROKEN_ONCE: "1" } };
    const first = options(p);
    const { events, push, until } = listen();
    const failed = await d.open(first, push);
    await assert.rejects(failed.prompt("mcp"), /station's tools failed/);
    await failed.dispose();
    // Opened again with the same address, as the session does after such a failure: on a new app-server, which reaches it.
    const session = await d.open(options(p, { key: first.key, resume: failed.id() }), push);
    assert.equal(session.mcpUrl?.(), first.mcpUrl);
    await session.prompt("mcp");
    await until(ended(1));
    assert.equal(said(events), "connected");
    assert.equal(starts(p.dump).length, 2, "a second app-server");
  });

  test("an in-flight request lets go when its runner socket closes with the runner pid still alive", async () => {
    const d = driver();
    const p = profile();
    const info: RunnerInfo = {
      id: "codex-taken-over",
      runner: process.pid,
      pid: process.pid,
      pgid: process.pid,
      startedAt: 0,
      program: "codex",
      args: [],
      socket: join(data, "no-such.sock"),
    };
    const host = (d as unknown as { holdLeft: (p: Profile, i: RunnerInfo, k: string) => { request: (m: string, x: Json) => Promise<Json>; stopOrphans: () => void } }).holdLeft(p, info, p.id);
    try {
      await assert.rejects(host.request("thread/unsubscribe", { threadId: "t" }), /handed over/);
    } finally {
      host.stopOrphans();
    }
  });

  test("the app-server exiting fails the thread's turn as exited and closes every thread on it", async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const one = await d.open(options(p), a.push);
    const two = await d.open(options(p), b.push);
    assert.equal(starts(p.dump).length, 1, "one app-server for the profile's threads");
    await one.prompt("exit");
    await a.until((e) => e.some((x) => x.type === "closed"));
    await b.until((e) => e.some((x) => x.type === "closed"));
    assert.deepEqual(a.events.filter((e) => e.type !== "live"), [
      { type: "turnEnded", outcome: { kind: "failed", reason: "exited", message: "codex app-server exited (4)" } },
      { type: "closed", why: "codex app-server exited (4)" },
    ]);
    assert.deepEqual(b.events, [{ type: "closed", why: "codex app-server exited (4)" }]);
    await assert.rejects(two.prompt("x"), /closed/);
    // The next session starts it again.
    const c = listen();
    const three = await d.open(options(p), c.push);
    await three.prompt("say:back");
    await c.until(ended(1));
    assert.equal(starts(p.dump).length, 2);
  });

  test("a profile edit restarts its app-server once no turn runs on it, its other threads opened again", async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const one = await d.open(options(p), a.push);
    await one.prompt("hold:1");
    await a.until((e) => deltas(e).length >= 1);
    const edited = { ...p, env: { ...(p.env as object), EXTRA: "1" } };
    const two = await d.open(options(edited), () => {});
    assert.equal(starts(p.dump).length, 1, "a turn runs on it: it keeps serving");
    await one.abort();
    await a.until(ended(1));
    // A thread opened on it meanwhile does not keep it: its next turn is refused, to be opened again on a new one.
    await assert.rejects(two.prompt("say:x"), /profile changed/);
    await two.dispose();
    const { push, until } = listen();
    const three = await d.open(options(edited), push);
    assert.equal(starts(p.dump).length, 2);
    assert.equal(starts(p.dump)[1].env.EXTRA, "1");
    await a.until((e) => e.some((x) => x.type === "closed"));
    await three.prompt("say:x");
    await until(ended(1));
  });

  test("codex updated under its app-server: replaced once no turn runs on it, its sessions opened again", async () => {
    let installed = "1.0.0";
    const d = driver({ installedVersion: async () => installed });
    const p = profile();
    writeFileSync(`${p.dump}.version`, "1.0.0");
    const a = listen();
    const b = listen();
    const one = await d.open(options(p), a.push);
    const two = await d.open(options(p), b.push);
    await one.prompt("hold:1");
    await a.until((e) => deltas(e).length >= 1);
    // Updated: the files of the one running are gone (its version is not the one installed now).
    installed = "2.0.0";
    writeFileSync(`${p.dump}.version`, "2.0.0");
    await d.runtimeChanged(false, true);
    assert.equal(starts(p.dump).length, 1, "a turn runs on it: it keeps serving");
    const c = listen();
    const three = await d.open(options(p), c.push);
    assert.equal(starts(p.dump).length, 2, "new threads use the updated host while the old turn finishes");
    await three.prompt("say:back");
    await c.until(ended(1));
    await one.abort();
    await a.until(ended(1));
    // The turn over, it is replaced: its threads closed, to be opened again with their next turn.
    await a.until((e) => e.some((x) => x.type === "closed"));
    await b.until((e) => e.some((x) => x.type === "closed"));
    assert.equal(starts(p.dump).length, 2);
  });

  test("a same-version replacement leaves its turn running and starts new sessions on a new app-server", async () => {
    const d = driver({ installedVersion: async () => "1.0.0" });
    const p = profile();
    writeFileSync(`${p.dump}.version`, "1.0.0");
    const a = listen();
    const one = await d.open(options(p), a.push);
    await one.prompt("hold:1");
    await a.until((e) => deltas(e).length >= 1);

    // A repaired installation can have the same version while its executable and helpers have changed.
    await d.runtimeChanged(true);
    assert.equal(starts(p.dump).length, 1, "the running turn is not interrupted");
    const b = listen();
    const two = await d.open(options(p), b.push);
    assert.equal(starts(p.dump).length, 2, "a new session does not wait for it");
    await two.prompt("say:back");
    await b.until(ended(1));
    assert.equal(outcome(b.events).kind, "completed");
    assert.equal(await one.steer("finish"), true);
    await a.until(ended(1));
    assert.equal(outcome(a.events).kind, "completed");
    await a.until((e) => e.some((x) => x.type === "closed"));
    assert.equal(starts(p.dump).length, 2);
  });


  test("an app-server whose output has grown long is replaced once its turn ends, its sessions opened again", async () => {
    // Every app-server has written more than this by its first turn's end.
    const d = driver({ outputLimit: 1 });
    const p = profile();
    const a = listen();
    const one = await d.open(options(p), a.push);
    await one.prompt("say:x");
    await a.until(ended(1));
    await a.until((e) => e.some((x) => x.type === "closed"));
    const b = listen();
    const two = await d.open(options(p), b.push);
    assert.equal(starts(p.dump).length, 2);
    await two.prompt("say:back");
    await b.until(ended(1));
  });

  test("an app-server this driver ended, its runner slow to go, is not taken up again as left by a station before", async () => {
    const d = driver({ outputLimit: 1 });
    const p = profile();
    const a = listen();
    const one = await d.open(options(p), a.push);
    // Its runner still there once it is ended (as under load, past the wait for it to go): ending it is held here.
    const proc = (one as unknown as { host: { proc: { info: RunnerInfo; kill: (graceMs: number) => Promise<void> } } }).host.proc;
    const kill = proc.kill.bind(proc);
    let ended_ = false;
    proc.kill = async () => {
      ended_ = true;
    };
    await one.prompt("say:x");
    await a.until(ended(1));
    await eventually(() => ended_);
    const b = listen();
    const two = await d.open(options(p), b.push);
    assert.notEqual((two as unknown as { host: { proc: { info: RunnerInfo } } }).host.proc.info.runner, proc.info.runner, "not the one ended");
    assert.equal(starts(p.dump).length, 2);
    await two.prompt("say:back");
    await b.until(ended(1));
    await kill(5000);
  });

  test("an outgrown app-server keeps a turn started while the driver checked its size", { skip: process.platform === "win32" ? "fifos" : false }, async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const one = await d.open(options(p), a.push);
    const gate = gates(p.dump, "size");
    const checking = Promise.withResolvers<void>();
    const size = Promise.withResolvers<number>();
    const instance = d as unknown as { outgrown(host: unknown): Promise<number | null> };
    const outgrown = instance.outgrown;
    instance.outgrown = () => {
      instance.outgrown = outgrown;
      checking.resolve();
      return size.promise;
    };
    const opening = d.open(options(p), listen().push);
    await checking.promise;
    await one.prompt("gate:2:1:size");
    await a.until((events) => deltas(events).length >= 1);
    size.resolve(1);
    await opening;
    assert.equal(starts(p.dump).length, 1, "the running turn kept its app-server");
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until(ended(1));
    assert.deepEqual(outcome(a.events), { kind: "completed" });
  });

  test("an app-server a thread is being opened on is not ended under it, outgrown as another session opens", async () => {
    const d = driver();
    const p = profile();
    // The first thread's open held where it looks at its station tools (a resumed thread's, its lease still had).
    const mcp = gates(p.dump, "mcp");
    const a = listen();
    const opening = d.open(options(p, { resume: "th-held" }), a.push);
    // (read as text: the fake may be writing a line of it)
    await eventually(() => existsSync(`${p.dump}.stdin`) && readFileSync(`${p.dump}.stdin`, "utf8").includes(`"method":"mcpServerStatus/list"`));
    // Outgrown now: another session opened meanwhile does not end it under the first.
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    const two = await d.open(options(p), listen().push);
    assert.equal(starts(p.dump).length, 1, "the same app-server");
    await mcp.open("a");
    // (gone, so that the next app-server's look at its tools is not held too)
    rmSync(`${p.dump}.mcp.a`);
    const one = await opening;
    // Its turn over, idle: replaced, both opened again on a new one with their next turn.
    await one.prompt("say:x");
    await a.until(ended(1));
    await a.until((e) => e.some((x) => x.type === "closed"));
    await two.dispose();
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = undefined;
    const c = listen();
    const three = await d.open(options(p), c.push);
    assert.equal(starts(p.dump).length, 2);
    await three.prompt("say:y");
    await c.until(ended(1));
  });

  test("a turn asked of an app-server Codex was updated under is refused, so it is opened again on a new one", async () => {
    // Codex updated from outside the station, while the app-server started: it runs the old one.
    const d = driver({ installedVersion: async () => "2.0.0" });
    const p = profile();
    writeFileSync(`${p.dump}.version`, "1.0.0");
    const one = await d.open(options(p), () => {});
    writeFileSync(`${p.dump}.version`, "2.0.0");
    await assert.rejects(one.prompt("say:x"), /updated/);
    await one.dispose();
    const { push, until } = listen();
    const two = await d.open(options(p), push);
    assert.equal(starts(p.dump).length, 2);
    await two.prompt("say:x");
    await until(ended(1));
  });

  test("a subscription's turns say their service tier; models and rate limits come from the app-server", async () => {
    let fast: boolean | undefined = true;
    let speed: "standard" | "fast" | "ultrafast" | null = null;
    const d = driver({ fast: () => fast, speed: () => speed });
    const p = profile({ access: { kind: "subscription" } });
    const { push, until } = listen();
    const session = await d.open(options(p), push);
    await session.prompt("say:a");
    await until(ended(1));
    fast = undefined;
    await session.prompt("say:b");
    await until(ended(2));
    const tiers = stdin(p.dump).filter((m) => m.method === "turn/start").map((m) => m.params.serviceTier);
    assert.deepEqual(tiers, ["fast", null], "an explicit null clears a tier chosen before");
    fast = true;
    for (const [i, next] of (["ultrafast", "standard", "fast", null] as const).entries()) {
      speed = next;
      await session.prompt(`say:speed-${i}`);
      await until(ended(i + 3));
    }
    assert.deepEqual(stdin(p.dump).filter((m) => m.method === "turn/start").map((m) => m.params.serviceTier), ["fast", null, "ultrafast", null, "fast", "fast"], "Standard clears Ultrafast even with Fast as the account default");
    const started = starts(p.dump)[0];
    assert.deepEqual(started.argv, ["app-server", "-c", "features.apps=false", "-c", "features.recommended_plugins=false", "--listen", "stdio://"]);
    const catalog = await d.models(p);
    assert.deepEqual(catalog.models, ["gpt-a", "legacy"]);
    assert.deepEqual(catalog.efforts.get("gpt-a"), ["low", "high"]);
    assert.deepEqual(await d.rateLimits(p), { rateLimits: { primary: { usedPercent: 5 } } });
    // Its login renewed by the app-server that runs on it (it holds the refresh token); none on another profile.
    assert.equal(await d.renewLogin(p.id), true);
    assert.deepEqual(stdin(p.dump).filter((m) => m.method === "account/read").map((m) => m.params), [{ refreshToken: true }]);
    assert.equal(await d.renewLogin("none-runs-on-it"), false);
  });

  for (const crashed of [false, true]) {
    test(`a next driver takes the threads up ${crashed ? "after a crash (no snapshot)" : "from their snapshots"}: each turn ends once, no live event twice`, async () => {
      const first = driver();
      const p = profile();
      p.env = { ...(p.env as Record<string, string>), FAKE_ROLLOUT: "1" };
      const a = listen();
      const a2 = listen();
      const one = await first.open(options(p), a.push);
      const two = await first.open(options(p), a2.push);
      const [gateOne, gateTwo] = [gates(p.dump, "one"), gates(p.dump, "two")];
      await one.prompt("gate:12:4:one");
      await two.prompt("gate:14:4:two");
      await a.until((e) => said(e).includes("d3 "));
      await a2.until((e) => said(e).includes("d3 "));
      // A request in flight as it lets go: its reply goes to the next driver, which drops it.
      const steering = one.steer("late");
      let snapshots: unknown[] = [null, null];
      if (!crashed) {
        snapshots = JSON.parse(JSON.stringify([one.snapshot(), two.snapshot()]));
        assert.equal((snapshots[0] as { transcriptPath: string }).transcriptPath, join(p.home, "sessions", "2026", "11", "03", `rollout-${one.id()}.jsonl`));
      }
      first.detach();
      // (the station let go before the next takes up, as the hub waits: every line handled acknowledged)
      await allLeft();
      assert.equal(await steering, false, "its reply is the next station's");
      // The app-server has the steer; the first turn says the rest of its reply with nobody reading.
      await eventually(() => stdin(p.dump).some((m) => m.method === "turn/steer"));
      await gateOne.open("a");
      await eventually(gateOne.said);
      const next = driver();
      const b = listen();
      const b2 = listen();
      const takenOne = await next.adopt(options(p, { resume: one.id() }), snapshots[0], b.push);
      // The second is taken up later: what came for it meanwhile (the rest of its reply) waits for it.
      await gateTwo.open("a");
      await eventually(gateTwo.said);
      const takenTwo = await next.adopt(options(p, { resume: two.id() }), snapshots[1], b2.push);
      assert.equal(takenOne.id(), one.id());
      await Promise.all([gateOne.open("b"), gateTwo.open("b")]);
      await b.until(ended(1));
      await b2.until(ended(1));
      for (const [before, now, count] of [[a, b, 12], [a2, b2, 14]] as const) {
        const all = [...before.events, ...now.events];
        assert.equal(ends(all).length, 1, "the turn's end, once");
        assert.deepEqual(outcome(now.events), { kind: "completed" });
        const words = said(all).replaceAll("steer:late", "");
        assert.equal(words, Array.from({ length: count }, (_, i) => `d${i} `).join(""), "every delta once, in order");
        assert.equal(all.filter((e) => e.type === "live" && e.event.kind === "start").length, 1);
        assert.equal(all.filter((e) => e.type === "live" && e.event.kind === "end").length, 1);
        assert.equal(now.events.filter((e) => e.type === "turnStarted").length, crashed ? 1 : 0);
      }
      assert.ok(said([...a.events, ...b.events]).includes("steer:late"), "the steer itself reached the turn");
      assert.equal(starts(p.dump).length, 1, "the same app-server");
      // It goes on: new requests on the app-server taken up.
      await takenOne.prompt("say:after");
      await b.until(ended(2));
      assert.deepEqual(outcome(b.events, 1), { kind: "completed" });
      assert.ok(!a.events.some((e) => e.type === "closed"));
    });
  }

  // On ccvm (2026-11-04) a profile's app-server, shared by its chats, went 19 hours without a moment no turn ran on it:
  // replaced only once idle, it never was, its output 4.9 GB.
  for (const after of ["", "handed over", "a crash"] as const) {
    test(`an app-server outgrown with a turn running all the while is replaced: new turns go to a new one, its own ends there${after ? `, ${after} meanwhile` : ""}`, async () => {
      const d = driver();
      const p = profile();
      const a = listen();
      const b = listen();
      const long = await d.open(options(p), a.push);
      const idle = await d.open(options(p), b.push);
      const gate = gates(p.dump, `drain${after.length}`);
      await long.prompt(`gate:6:3:drain${after.length}`);
      await a.until((e) => said(e).includes("d2 "));
      // Its output past the limit from now on (every app-server has written more than this by now).
      (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
      // Another's turn ends while that one runs: the app-server is replaced now, the one with no turn let go of.
      await idle.prompt("say:x");
      await b.until((e) => e.some((x) => x.type === "closed"));
      const old = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
      const c = listen();
      const fresh = await d.open(options(p), c.push);
      assert.equal(starts(p.dump).length, 2, "a new app-server for new turns");
      const now = existingRunners(data).find((r) => r.id.startsWith(`${old.id}.`));
      assert.ok(now, "under a runner of its own, the one being replaced keeping its");
      let x = a;
      let ending = long;
      if (after !== "") {
        const snapshots = after === "handed over" ? JSON.parse(JSON.stringify([long.snapshot(), fresh.snapshot()])) : [null, null];
        d.detach();
        await allLeft();
        const next = driver({ outputLimit: 1 });
        x = listen();
        ending = await next.adopt(options(p, { resume: long.id() }), snapshots[0], x.push);
        await next.adopt(options(p, { resume: fresh.id() }), snapshots[1], () => {});
      }
      await gate.open("a");
      await eventually(gate.said);
      await gate.open("b");
      await x.until(ended(1));
      assert.equal(said([...a.events, ...(x === a ? [] : x.events)]), Array.from({ length: 6 }, (_, i) => `d${i} `).join(""), "its turn to the end, once, on the one being replaced");
      assert.deepEqual(outcome(x.events), { kind: "completed" });
      // Its last turn over: it is let go of, and ends with its runner (its output gone with it).
      await x.until((e) => e.some((y) => y.type === "closed"));
      await eventually(() => !existingRunners(data).some((r) => r.id === old.id));
      assert.equal(starts(p.dump).length, 2, "none started for its turn");
      void ending;
      if (after === "") {
        await fresh.prompt("say:y");
        await c.until(ended(1));
      }
    });
  }

  // The last batch can both end a turn and make its thread eligible for cleanup.
  test("an app-server being replaced delivers the turn end before dropping the thread", async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const order: string[] = [];
    const long = await d.open(options(p), (e) => {
      if (e.type === "turnEnded" || e.type === "closed") order.push(e.type);
      a.push(e);
    });
    const idle = await d.open(options(p), b.push);
    // Its events given an actor in the program (the station's own: `mb-actor.ts` `#route`), each batch said taken.
    const program = (d as unknown as { agents: { program(): unknown } }).agents.program();
    (long as unknown as { route(r: unknown): void }).route({ program, took: () => (order.push("took"), true) });
    const gate = gates(p.dump, "taken");
    await long.prompt("gate:6:3:taken");
    await a.until((e) => said(e).includes("d2 "));
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    // Another's turn ends while that one runs: the app-server is being replaced from now on.
    await idle.prompt("say:x");
    await b.until((e) => e.some((x) => x.type === "closed"));
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until((e) => e.some((x) => x.type === "closed"));
    assert.deepEqual(order.slice(-3), ["turnEnded", "took", "closed"], `its end said taken before its thread let go: ${order.join(" ")}`);
  });

  test("an app-server being replaced keeps the next thread while the first ends during adoption", { skip: process.platform === "win32" ? "fifos" : false }, async () => {
    const first = driver();
    const p = profile();
    const a = listen(), b = listen(), c = listen();
    const one = await first.open(options(p), a.push);
    const two = await first.open(options(p), b.push);
    const three = await first.open(options(p), c.push);
    const gate = gates(p.dump, "ending");
    await one.prompt("gate:6:3:ending");
    await two.prompt("hold:2");
    await a.until((e) => said(e).includes("d2 "));
    await b.until((e) => said(e).includes("d1 "));
    (first as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    await three.prompt("say:x");
    await c.until((e) => e.some((x) => x.type === "closed"));
    const pid = starts(p.dump)[0].pid;
    const [snapA, snapB] = [one.snapshot(), two.snapshot()];
    first.detach();
    await allLeft();

    const taken = Promise.withResolvers<void>();
    const next = driver({ takenUp: taken.promise });
    const left = listen(), right = listen();
    const read = gates(p.dump, "read");
    const reads = () => stdin(p.dump).filter((m) => m.method === "thread/read").length;
    const before = reads();
    const taking = next.adopt(options(p), snapA, left.push);
    await eventually(() => reads() > before);
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await left.until((e) => e.some((x) => x.type === "closed"));
    await read.open("a");
    await taking;
    const kept = await next.adopt(options(p), snapB, right.push);
    taken.resolve();
    assert.equal(kept.busy(), true);
    assert.ok(existingRunners(data).some((r) => r.pid === pid));
    assert.equal(await kept.steer("still here"), true);
    await right.until(ended(1));
    assert.equal(said(right.events), "steer:still here");
    assert.deepEqual(outcome(right.events), { kind: "completed" });
    assert.equal(starts(p.dump).length, 1);
  });

  test("a Codex installation check that finishes after handover cannot request a repair", async () => {
    const missing = Promise.withResolvers<{ binary: string; helper: string }>();
    let reported = false;
    const first = driver({ missingHost: () => missing.promise, incompleteInstallation: () => { reported = true; } });
    const opening = first.open(options(profile()), listen().push);
    first.detach();
    missing.resolve({ binary: "/codex", helper: "/codex-code-mode-host" });
    await assert.rejects(opening, /agents were let go/);
    assert.equal(reported, false);
  });

  test("a Codex open that crosses handover cannot take the runner back", async () => {
    const probing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<null>();
    // Adopt the first thread so this driver's first version check is the one we hold.
    const seed = driver();
    const p = profile();
    const a = listen();
    const one = await seed.open(options(p), a.push);
    await one.prompt("hold:1");
    await a.until((e) => said(e).includes("d0 "));
    await seed.freeze();
    const initial = one.snapshot();
    seed.detach();
    await allLeft();

    const first = driver({ installedVersion: () => {
      probing.resolve();
      return release.promise;
    } });
    const resume = options(p, { resume: one.id() });
    const running = await first.adopt(resume, initial, listen().push);
    const opening = first.open(options(p), listen().push);
    await probing.promise;
    await first.freeze();
    const snapshot = running.snapshot();
    first.detach();
    await allLeft();

    const next = driver();
    const b = listen();
    const taken = await next.adopt(resume, snapshot, b.push);
    release.resolve(null);
    await assert.rejects(opening, /agents were let go/);
    await assert.rejects(first.open(options(p), listen().push), /agents were let go/);
    await assert.rejects(first.adopt(resume, snapshot, listen().push), /agents were let go/);
    assert.equal(first.ownedRunners().size, 0);
    assert.equal(await taken.steer("finish"), true);
    await b.until(ended(1));
    assert.deepEqual(outcome(b.events), { kind: "completed" });
    assert.equal(b.events.some((e) => e.type === "closed"), false);
    assert.equal(starts(p.dump).length, 1);
  });

  test("a driver detached during Codex replay leaves the runner for the next driver", async () => {
    const first = driver();
    const p = profile();
    const a = listen();
    const one = await first.open(options(p), a.push);
    await one.prompt("hold:1");
    await a.until((e) => said(e).includes("d0 "));
    first.detach();
    await allLeft();

    const resume = options(p, { resume: one.id() });
    const middle = driver({ takeUpBytes: 1, taking: () => middle.detach() });
    await assert.rejects(middle.adopt(resume, null, listen().push), /agents were let go/);
    assert.equal(middle.ownedRunners().size, 0);
    const b = listen();
    const taken = await driver().adopt(resume, null, b.push);
    assert.equal(await taken.steer("finish"), true);
    await b.until(ended(1));
    assert.deepEqual(outcome(b.events), { kind: "completed" });
    assert.equal(starts(p.dump).length, 1);
  });

  test("a Pion switch never adopts a different runner of the same profile", async () => {
    const first = driver();
    const p = profile();
    const a = listen();
    const one = await first.open(options(p), a.push);
    await one.prompt("hold:1");
    await a.until((events) => said(events).includes("d0 "));
    first.detach();
    await allLeft();
    const next = driver();
    const id = runnerId("codex", p.id);
    await assert.rejects(next.adopt(options(p, { resume: one.id(), codexRunner: id + ".gone" }), null, listen().push), /runner is gone/);
    const b = listen();
    const kept = await next.adopt(options(p, { resume: one.id(), codexRunner: id }), null, b.push);
    assert.equal(await kept.steer("finish"), true);
    await b.until(ended(1));
    assert.deepEqual(outcome(b.events), { kind: "completed" });
    assert.equal(starts(p.dump).length, 1);
  });

  test("a thread opened again after a handover ignores old events", { skip: process.platform === "win32" ? "fifos" : false }, async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const switched = await d.open(options(p), a.push);
    const kept = await d.open(options(p), b.push);
    const gate = gates(p.dump, "left");
    await switched.prompt("gate:6:3:left");
    await a.until((e) => said(e).includes("d2 "));
    // Only the sibling hands over its thread. The detached turn keeps running.
    const snapshot = JSON.parse(JSON.stringify(kept.snapshot()));
    switched.detach();
    d.detach();
    await allLeft();
    const next = driver();
    const b2 = listen();
    const keptThere = await next.adopt(options(p, { resume: kept.id() }), snapshot, b2.push);
    // Its turn on the station before goes on to its end, unread by anyone.
    const out = outFile(data, runnerId("codex", p.id));
    const completions = () => readFileSync(out, "utf8").split("turn/completed").length;
    const before = completions();
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await eventually(() => completions() > before);
    // (read there by now: what the other asks after it comes after it in the app-server's output)
    await keptThere.prompt("say:after");
    await b2.until(ended(1));
    const a2 = listen();
    const again = await next.open(options(p, { resume: switched.id() }), a2.push);
    await again.prompt("say:fresh");
    await a2.until(ended(1));
    assert.equal(ends(a2.events).length, 1, "only its own turn's end");
    assert.equal(said(a2.events), "fresh", `nothing of the turn before: ${said(a2.events)}`);
    assert.deepEqual(outcome(a2.events), { kind: "completed" });
    assert.ok(!a2.events.some((e) => e.type === "turnStarted"), "no turn of before said started");
  });

  // The next station inherits the thread while the interrupt is still in flight.
  test("a switch across handover reuses the thread after the old turn ends", { skip: process.platform === "win32" ? "fifos" : false }, async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const switched = await d.open(options(p), a.push);
    const kept = await d.open(options(p), b.push);
    const gate = gates(p.dump, "left");
    await switched.prompt("gate:6:3:left");
    await a.until((e) => said(e).includes("d2 "));
    await switched.abort();
    const snapshots = JSON.parse(JSON.stringify([kept.snapshot(), switched.snapshot()]));
    d.detach();
    await allLeft();
    const next = driver();
    const a2 = listen();
    const b2 = listen();
    const keptThere = await next.adopt(options(p, { resume: kept.id() }), snapshots[0], b2.push);
    const switchedThere = await next.adopt(options(p, { resume: switched.id() }), snapshots[1], a2.push);
    // Both taken up, the other goes on while that turn has not ended.
    await keptThere.prompt("say:after");
    await b2.until(ended(1));
    assert.deepEqual(outcome(b2.events), { kind: "completed" });
    assert.equal(ends(a2.events).length, 0, "the stopping turn not ended yet");
    // (interrupted: it ends once let go on, `gate`)
    await gate.open("a");
    await a2.until(ended(1));
    assert.equal(outcome(a2.events).kind, "aborted", JSON.stringify(outcome(a2.events)));
    const interrupts = stdin(p.dump).filter((m) => m.method === "turn/interrupt");
    assert.equal(interrupts.length, 1, "its stop asked once, before the handover");
    // The new run's turn, once, on the same thread and app-server.
    assert.equal(switchedThere.retune!({ ...options(p), model: "gpt-new", effort: "low" }), true);
    await switchedThere.prompt("say:fresh");
    await a2.until(ended(2));
    assert.deepEqual(outcome(a2.events, 1), { kind: "completed" });
    assert.ok(said(a2.events).endsWith("fresh"), said(a2.events));
    const started = stdin(p.dump).filter((m) => m.method === "turn/start" && m.params.threadId === switched.id());
    assert.equal(started.length, 2, "its turn before, and the new run's once");
    assert.equal(started[1].params.model, "gpt-new");
    assert.equal(starts(p.dump).length, 1, "the same app-server");
  });

  for (const after of ["", "handed over", "a crash"] as const) {
    test(`a thread let go of by an app-server being replaced takes its next turn on the new one, once that one let go of it${after ? `, ${after} meanwhile` : ""}`, async () => {
      const d = driver();
      const p = profile();
      const a = listen();
      const b = listen();
      const long = await d.open(options(p), a.push);
      const idle = await d.open(options(p), b.push);
      const gate = gates(p.dump, `held${after.length}`);
      const unsub = gates(p.dump, "unsub");
      await long.prompt(`gate:6:3:held${after.length}`);
      await a.until((e) => said(e).includes("d2 "));
      (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
      await idle.prompt("say:x");
      await b.until((e) => e.some((x) => x.type === "closed"));
      // Its unsubscribe held: a turn asked of it now is refused (as the session does, it is opened again)...
      await assert.rejects(idle.prompt("say:again"), /closed|being replaced/);
      let now = d;
      let x = a;
      if (after !== "") {
        const snapshot = after === "handed over" ? JSON.parse(JSON.stringify(long.snapshot())) : null;
        d.detach();
        await allLeft();
        now = driver();
        x = listen();
        await now.adopt(options(p, { resume: long.id() }), snapshot, x.push);
      }
      let opened = false;
      const c = listen();
      const reopening = now.open(options(p, { resume: idle.id() }), c.push).then((s) => ((opened = true), s));
      // After a crash nothing says it was being replaced: taken up as the key's app-server, the thread resumes on it
      // (the same process: nothing to let go of), and it is replaced at its next turn's end.
      if (after !== "a crash") {
        await sleep(300);
        assert.equal(opened, false, "resumed elsewhere only once the one being replaced let go of it");
      }
      await unsub.open("a");
      const again = await reopening;
      await again.prompt("say:again");
      await c.until(ended(1));
      assert.deepEqual(outcome(c.events), { kind: "completed" });
      if (after !== "a crash") assert.ok((again as unknown as { host: { proc: { info: { id: string } } } }).host.proc.info.id.includes("."), "on the new app-server");
      // ...and the turn running all the while ends there, uninterrupted.
      await gate.open("a");
      await eventually(gate.said);
      await gate.open("b");
      await x.until(ended(1));
      assert.deepEqual(outcome(x.events), { kind: "completed" });
      assert.equal(said([...a.events, ...(x === a ? [] : x.events)]), Array.from({ length: 6 }, (_, i) => `d${i} `).join(""));
    });
  }

  test("handed over with no session on the app-server being replaced, its threads still being let go of: one is resumed elsewhere only once it is", async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const long = await d.open(options(p), a.push);
    const idle = await d.open(options(p), b.push);
    const gate = gates(p.dump, "none");
    const unsub = gates(p.dump, "unsub");
    await long.prompt("gate:4:2:none");
    await a.until((e) => said(e).includes("d1 "));
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    await idle.prompt("say:x");
    await b.until((e) => e.some((x) => x.type === "closed"));
    const fresh = await d.open(options(p), () => {});
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until((e) => e.some((x) => x.type === "closed"));
    // Every session off it, its unsubscribes held: handed over, only the new one's session says where it runs.
    const old = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
    const snapshot = JSON.parse(JSON.stringify(fresh.snapshot()));
    d.detach();
    await allLeft();
    // Its output not to be read again (held only: none of its turns runs on): it cannot be opened now, its runner
    // writing on through the descriptor it holds.
    const out = join(data, "run", "runners", `${old.id}.out`);
    fs.chmodSync(out, 0);
    const next = driver();
    await next.adopt(options(p, { resume: fresh.id() }), snapshot, () => {});
    let opened = false;
    const c = listen();
    const reopening = next.open(options(p, { resume: idle.id() }), c.push).then((s) => ((opened = true), s));
    await sleep(300);
    assert.equal(opened, false, "the one left being replaced found and asked first");
    await unsub.open("a");
    const again = await reopening;
    fs.chmodSync(out, 0o600);
    await again.prompt("say:again");
    await c.until(ended(1));
    assert.deepEqual(outcome(c.events), { kind: "completed" });
  });

  test("a thread the app-server being replaced will not let go of is not resumed elsewhere", async () => {
    const d = driver();
    const p = profile();
    const a = listen();
    const b = listen();
    const long = await d.open(options(p), a.push);
    const idle = await d.open(options(p), b.push);
    const gate = gates(p.dump, "refuse");
    await long.prompt("gate:4:2:refuse");
    await a.until((e) => said(e).includes("d1 "));
    writeFileSync(`${p.dump}.unsub.fail`, "");
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    await idle.prompt("say:x");
    await b.until((e) => e.some((x) => x.type === "closed"));
    await assert.rejects(d.open(options(p, { resume: idle.id() }), () => {}), /did not let go of its thread/);
    rmSync(`${p.dump}.unsub.fail`);
    const c = listen();
    const again = await d.open(options(p, { resume: idle.id() }), c.push);
    await again.prompt("say:again");
    await c.until(ended(1));
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until(ended(1));
  });

  test("an app-server being replaced, slow to go once its last turn ends, is not taken up again by a host asked for meanwhile", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_TERM_MS: "1500" };
    const a = listen();
    const b = listen();
    const long = await d.open(options(p), a.push);
    const idle = await d.open(options(p), b.push);
    const gate = gates(p.dump, "slow");
    await long.prompt("gate:4:2:slow");
    await a.until((e) => said(e).includes("d1 "));
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    await idle.prompt("say:x");
    await b.until((e) => e.some((x) => x.type === "closed"));
    // Being replaced now; the new one within the limit (else it too is replaced, once idle).
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = undefined;
    const old = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until(ended(1));
    // Its last turn over, it is going (slowly): a session opened now goes to an app-server of its own.
    const c = listen();
    const fresh = await d.open(options(p), c.push);
    assert.notEqual((fresh as unknown as { host: { proc: { info: RunnerInfo } } }).host.proc.info.runner, old.runner, "not the one going");
    await fresh.prompt("say:y");
    await c.until(ended(1));
    assert.deepEqual(outcome(c.events), { kind: "completed" });
    // (the new one may have its runner id now that the old one is gone: told apart by the runner's pid)
    await eventually(() => !existingRunners(data).some((r) => r.runner === old.runner));
    assert.ok(!c.events.some((e) => e.type === "closed"), "not killed under it");
  });

  test("a turn asked as an idle app-server is being replaced does not begin on it: opened again elsewhere", async () => {
    const d = driver();
    const p = profile();
    p.env = { ...(p.env as Record<string, string>), FAKE_TERM_MS: "1500" };
    const a = listen();
    const b = listen();
    const one = await d.open(options(p), a.push);
    const two = await d.open(options(p), b.push);
    const gate = gates(p.dump, "last");
    await one.prompt("gate:2:1:last");
    await a.until((e) => deltas(e).length >= 1);
    // The other's turn asked, held where it looks at its thread's tools (its last await)...
    const mcp = gates(p.dump, "mcp");
    const asked = two.prompt("say:b").then(() => "began", (e: Error) => e.message);
    await sleep(200);
    // ...while the last turn ends, the app-server outgrown: idle, it is replaced (slow to go).
    (d as unknown as { options: CodexDriverOptions }).options.outputLimit = 1;
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until(ended(1));
    await sleep(200);
    await mcp.open("a");
    assert.match(await asked, /being replaced|closed/, "refused, to be opened again on a new one");
    assert.ok(!b.events.some((e) => e.type === "turnEnded"), "no turn begun there to be cut short");
  });

  // On ccvm (2026-11-04) a station that crashed left two app-servers; the next read each one's output again from its
  // start (157 MB, the station's thread held 10 s; the other's was 4.9 GB), though only the turns running said anything
  // that still stood.
  test("after a crash an app-server's output is read again from where the earliest turn running began, not from its start", async () => {
    const first = driver();
    const p = profile();
    const a = listen();
    const a2 = listen();
    const one = await first.open(options(p), a.push);
    const two = await first.open(options(p), a2.push);
    await one.prompt("say:before");
    await a.until(ended(1));
    const info = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
    // Where the last turn of a thread began in the output as it is now.
    const began = (thread: string) => {
      const out = readFileSync(join(data, "run", "runners", `${info.id}.out`));
      let at = 0;
      let found = -1;
      for (let i = out.indexOf(10); i >= 0; at = i + 1, i = out.indexOf(10, at)) {
        if (out[at] !== 0x7b || out.subarray(at, i).indexOf("turn/started") < 0) continue;
        const msg = JSON.parse(out.toString("utf8", at, i));
        if (msg?.params?.threadId === thread) found = at;
      }
      return found;
    };
    const gate = gates(p.dump, "kept");
    await two.prompt("gate:6:3:kept");
    await a2.until((e) => said(e).includes("d2 "));
    // Another turn ends while that one runs, saying more than the runner gives back at once (32 MiB, native/runner
    // `punch`): reading again still begins where that one began, and the runner keeps it.
    await one.prompt(`say:${"x".repeat(34 * 1024 * 1024)}`);
    await a.until(ended(2));
    assert.ok(began(two.id()) > 0);
    assert.equal(info.keeps, true, "the runner says it keeps what the station keeps");
    first.detach();
    await allLeft();
    // The runner says what was acknowledged and kept, both from the last ack: from where the turn running began.
    const out = join(data, "run", "runners", `${info.id}.out`);
    assert.equal((await ackedOffset(info, out, fixtureTime)).keep, began(two.id()), "from where the turn running began");
    await gate.open("a");
    await eventually(gate.said);
    const next = driver();
    const b = listen();
    const b2 = listen();
    await next.adopt(options(p, { resume: one.id() }), null, b.push);
    const takenTwo = await next.adopt(options(p, { resume: two.id() }), null, b2.push);
    await gate.open("b");
    await b2.until(ended(1));
    const all = [...a2.events, ...b2.events];
    assert.equal(ends(all).length, 1, "its end, once");
    assert.equal(said(all), Array.from({ length: 6 }, (_, i) => `d${i} `).join(""), "every delta once, in order");
    assert.equal(b2.events.filter((e) => e.type === "turnStarted").length, 1, "read again as running");
    assert.equal(b.events.filter((e) => e.type === "turnStarted").length, 0, "the one whose turns had ended, idle");
    // None running now: reading again begins past it.
    const twoBegan = began(two.id());
    await takenTwo.prompt("say:after");
    await b2.until(ended(2));
    next.detach();
    await allLeft();
    const now = await ackedOffset(info, out, fixtureTime);
    assert.ok(now.keep !== null && now.keep > twoBegan && now.keep <= now.at, `${twoBegan} < ${now.keep} <= ${now.at}`);
    // Taken up once more, so the driver's shutdown ends it.
    await driver().adopt(options(p, { resume: two.id() }), null, () => {});
  });

  // On a VM (2026-11-15) one app-server's output reached 747 MB: a thread closed while its turn ran was never told that
  // turn's end, and where it began held what the runner keeps from then on.
  test("a thread closed while its turn runs no longer holds what its app-server's runner keeps", async () => {
    const first = driver();
    const p = profile();
    const a = listen();
    const a2 = listen();
    const one = await first.open(options(p), a.push);
    const two = await first.open(options(p), a2.push);
    const info = existingRunners(data).find((r) => r.id === runnerId("codex", p.id))!;
    const out = join(data, "run", "runners", `${info.id}.out`);
    const gate = gates(p.dump, "closed");
    await two.prompt("gate:4:2:closed");
    await a2.until((e) => said(e).includes("d1 "));
    const twoBegan = readFileSync(out).indexOf("turn/started");
    // Closed with its turn running: its end will not be read here.
    await two.dispose();
    await one.prompt("say:after");
    await a.until(ended(1));
    first.detach();
    await allLeft();
    const now = await ackedOffset(info, out, fixtureTime);
    assert.ok(now.keep !== null && now.keep > twoBegan, `kept from ${now.keep}, past where the closed thread's turn began (${twoBegan})`);
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    // Taken up once more, so the driver's shutdown ends it.
    await driver().adopt(options(p, { resume: one.id() }), null, () => {});
  });

  // On a station (2026-11-02) a next station asked a profile's quota as it started: it took the app-server up as after a
  // crash, from the station still handing over, which let go of the turn running on it.
  test("a next driver takes no app-server up before the station before it is taken up: that one hears its turn to the end", { timeout: 60_000 }, async () => {
    const first = driver();
    const p = profile();
    const a = listen();
    const one = await first.open(options(p), a.push);
    const gate = gates(p.dump, "early");
    await one.prompt("gate:6:3:early");
    await a.until((e) => said(e).includes("d2 "));
    // The next station asks the profile's quota as it starts, before what the one before left is taken up: it does not
    // so much as look for an app-server yet.
    const taken = Promise.withResolvers<void>();
    let looked = false;
    const next = driver({ takenUp: taken.promise, installedVersion: async () => ((looked = true), null) });
    const quota = next.rateLimits(p);
    await new Promise((r) => setImmediate(r));
    assert.equal(looked, false, "no app-server looked for before the station before is taken up");
    await gate.open("a");
    await eventually(gate.said);
    await gate.open("b");
    await a.until(ended(1));
    assert.equal(said(a.events), Array.from({ length: 6 }, (_, i) => `d${i} `).join(""), "all of its turn, to the station before");
    // That one hands over: its snapshot, its runner let go; the next takes the session up from it, then the rest.
    const snapshot = JSON.parse(JSON.stringify(one.snapshot()));
    first.detach();
    await allLeft();
    const b = listen();
    const again = await next.adopt(options(p, { resume: one.id() }), snapshot, b.push);
    taken.resolve();
    assert.deepEqual(await quota, { rateLimits: { primary: { usedPercent: 5 } } });
    await again.prompt("say:after");
    await b.until(ended(1));
    assert.deepEqual(outcome(b.events), { kind: "completed" });
    assert.equal(starts(p.dump).length, 1, "the same app-server");
  });

  test("an app-server's output read again after a crash lets the main thread go and says it gets on with it", async () => {
    const said: number[] = [];
    let turns = 0;
    const d = driver({ taking: () => { said.push(turns); setImmediate(() => turns++); } });
    const p = profile();
    const id = "codex-reread";
    mkdirSync(dirname(outFile(data, id)), { recursive: true });
    writeFileSync(outFile(data, id), '{"method":"item/started","params":{"threadId":"t"}}\n'.repeat(10_000));
    try {
      // No runner behind it: all the file is read, then taking it up goes no further, which is not this test's.
      await (d as any).takeUp(p, { id, socket: join(data, "no-such.sock"), args: [] }).catch(() => {});
    } finally {
      await d.shutdown();
    }
    assert.deepEqual(said, [0, 1], "once per 4096 lines, the main thread let go after each");
  });

  test("an app-server's output of long lines read again after a crash says it gets on with it by the bytes gone by", async () => {
    let said = 0;
    const d = driver({ taking: () => void said++, takeUpBytes: 2 << 20 });
    const p = profile();
    const id = "codex-reread-long";
    mkdirSync(dirname(outFile(data, id)), { recursive: true });
    // Four lines of 2 MB each, what a station passes over: far fewer than 4096 lines, four times the step.
    const line = `{"method":"turn/diff/updated","params":{"threadId":"t","diff":"${"x".repeat((2 << 20) - 64)}"}}\n`;
    writeFileSync(outFile(data, id), line.repeat(4));
    try {
      await (d as any).takeUp(p, { id, socket: join(data, "no-such.sock"), args: [] }).catch(() => {});
    } finally {
      await d.shutdown();
    }
    assert.ok(said >= 2, `told ${said} times over ${line.length * 4} bytes`);
  });

  test("shutdown ends the app-servers and their runners", async () => {
    const d = new CodexDriver({ data, hostSkills: skills, caBundle: bundle });
    const p = profile();
    await d.open(options(p), () => {});
    const pid = starts(p.dump)[0].pid;
    await d.shutdown();
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await eventually(() => !alive() && !existingRunners(data).some((r) => r.pid === pid));
    assert.throws(() => process.kill(pid, 0));
    assert.ok(!existingRunners(data).some((r) => r.pid === pid));
  });
});

// Alone: the station's variables are the whole process's, and every app-server above would be out of date under them.
// The user's own skills turned off by file, found off the station's thread: linked folders followed, each real folder
// once (a link back to its parent ends there), six levels down at most, in the order comparePaths gives.
test("the host's skills are found off the station's thread", async () => {
  const root = tempDir(join(tmpdir(), "cx-skills-"));
  const deep = join(root, "a", "b", "c", "d", "e", "f");
  mkdirSync(join(deep, "g"), { recursive: true });
  writeFileSync(join(deep, "SKILL.md"), "");
  writeFileSync(join(deep, "g", "SKILL.md"), "");
  mkdirSync(join(root, "Mine"));
  writeFileSync(join(root, "Mine", "SKILL.md"), "");
  writeFileSync(join(root, "Mine", "notes.md"), "");
  const linked = tempDir(join(tmpdir(), "cx-linked-"));
  writeFileSync(join(linked, "SKILL.md"), "");
  symlinkSync(linked, join(root, "linked"), "junction");
  symlinkSync(root, join(root, "Mine", "back"), "junction");
  symlinkSync(join(root, "nowhere"), join(root, "broken"), "junction");
  const off = await hostSkillsOff(root, skillWalk);
  assert.ok(off.every((s) => s.enabled === false));
  assert.deepEqual(off.map((s) => s.path), [join(root, "Mine", "SKILL.md"), join(deep, "SKILL.md"), join(root, "linked", "SKILL.md")]);
  assert.deepEqual(await hostSkillsOff(join(root, "nowhere"), skillWalk), []);
});

// A walk of a tree the station does not own (station/AGENTS.md, walkBounded): links into one another end at the first
// real folder, a clone's or an environment's insides are not gone into, and a tree too big is cut at its bound.
test("the host's skills are walked bounded: links round in a ring end, node_modules is left out, too many entries cut it", async () => {
  const root = tempDir(join(tmpdir(), "cx-skills-bounded-"));
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  writeFileSync(join(root, "a", "SKILL.md"), "");
  writeFileSync(join(root, "b", "SKILL.md"), "");
  // a → b → a: followed without a ring's end it would go round to its depth, each folder again under a longer path.
  symlinkSync(join(root, "b"), join(root, "a", "to-b"), "junction");
  symlinkSync(join(root, "a"), join(root, "b", "to-a"), "junction");
  for (const left of ["node_modules", ".git", ".venv"]) {
    mkdirSync(join(root, "a", left, "pkg"), { recursive: true });
    writeFileSync(join(root, "a", left, "pkg", "SKILL.md"), "");
  }
  // A link to a file named SKILL.md is a skill as the file it names.
  const elsewhere = tempDir(join(tmpdir(), "cx-skill-file-"));
  writeFileSync(join(elsewhere, "SKILL.md"), "");
  mkdirSync(join(root, "c"));
  symlinkSync(join(elsewhere, "SKILL.md"), join(root, "c", "SKILL.md"), "file");
  const off = (await hostSkillsOff(root, skillWalk)).map((s) => s.path);
  assert.deepEqual(off, [join(root, "a", "SKILL.md"), join(root, "b", "SKILL.md"), join(root, "c", "SKILL.md")]);

  const many = tempDir(join(tmpdir(), "cx-skills-many-"));
  for (let i = 0; i < 40; i++) {
    mkdirSync(join(many, `s${String(i).padStart(2, "0")}`));
    writeFileSync(join(many, `s${String(i).padStart(2, "0")}`, "SKILL.md"), "");
  }
  // The root, its 40 folders, then 9 of their SKILL.md: what was found before the bound is what is turned off.
  const cut = await hostSkillsOff(many, { ...skillWalk, maxEntries: 50 });
  assert.equal(cut.length, 9);
  assert.equal((await hostSkillsOff(many, skillWalk)).length, 40);
});

describe("the Codex driver under the station's variables", () => {
  test("the station's variables for its agents: an app-server starts with them, again once idle when they change; a profile's own win", async (t) => {
    t.after(() => readAgentEnvFrom(() => null));
    let raw: any = {};
    readAgentEnvFrom(() => raw);
    const d = driver();
    const p = profile({ env: { FAKE_DUMP: "", MINE: "profile's" } });
    (p.env as Record<string, string>).FAKE_DUMP = p.dump;
    const one = await d.open(options(p), () => {});
    await one.dispose();
    assert.equal(starts(p.dump)[0].env.HTTPS_PROXY, undefined);
    raw = { agentEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", MINE: "station's" } };
    const { push, until } = listen();
    const two = await d.open(options(p), push);
    assert.equal(starts(p.dump).length, 2);
    const env = starts(p.dump)[1].env;
    assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.match(env.NO_PROXY, /(^|,)127\.0\.0\.1(,|$)/);
    assert.equal(env.MINE, "profile's");
    await two.prompt("say:x");
    await until(ended(1));
  });
});

// Shut down for good as a session is being opened (a turn's nudge as hub-e2e.test.ts's station shut down, 2026-11-16,
// CI of #6583: the app-server it then started was left running, and the program reading it held the test file's
// process): none is started after, and the open fails saying so. (The shutdown's step comes first: the open reaches
// `serial` only after what it reads before it.)
test("shut down as a session opens: no app-server started after, the open refused", async () => {
  const d = driver();
  const p = profile();
  const opening = d.open(options(p), () => {});
  await d.shutdown();
  await assert.rejects(opening, /not started: the station's agents were let go/);
  assert.deepEqual(existsSync(p.dump) ? starts(p.dump).filter((s) => s.argv[0] === "app-server") : [], [], "no app-server started");
  assert.deepEqual(existingRunners(data).map((r) => r.id).filter((id) => id.includes(p.id)), []);
});

test("retireProfile kills an idle codex app-server immediately instead of waiting WARM_MS, and drains a busy one to exit on turn end", async () => {
  const d = driver();
  // 1) Idle app-server: killed immediately on retireProfile.
  const pIdle = profile();
  const sIdle = await d.open(options(pIdle), () => {});
  await sIdle.dispose();
  assert.equal(d.ownedRunners().size, 1, "idle app-server normally stays warm");
  await d.retireProfile(pIdle.id);
  assert.equal(d.ownedRunners().size, 0, "retireProfile kills idle app-server immediately");

  // 2) Busy app-server: marked draining (no new turn joins), killed as soon as residual turn ends.
  const pBusy = profile();
  const { push, until } = listen();
  const sBusy = await d.open(options(pBusy), push);
  await sBusy.prompt("hold:3");
  await d.retireProfile(pBusy.id);
  assert.equal(d.ownedRunners().size, 1, "residual turn not killed mid-flight");
  await sBusy.abort();
  await until(ended(1));
  await sBusy.dispose();
  // Wait briefly for drain's end(host) to finish.
  for (let i = 0; i < 40 && d.ownedRunners().size > 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(d.ownedRunners().size, 0, "draining app-server exits immediately after residual turn finishes");
});
