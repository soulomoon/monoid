// Every runtime's turn under way handed by the real launcher between the two engines and back (cross-engine-harness.ts:
// native/launcher, SIGUSR2), Node → Pion → Pion → Node: Codex's app-server (its profile's, shared), Hermes Agent's and
// Kiro's ACP processes, Cursor's, GitHub Copilot's and Pi's own processes (their real bridges on fakes of their SDKs),
// and Claude Code's, each kept under its runner. Each turn goes on under the next process on the process that began it:
// ended once with its state, never aborted or cut off by the restart, its message given once, its answer posted, a held
// one handed over with its prompt written and nothing heard of it yet; each goes on after in the same conversation of its
// runtime's, Codex's one app-server taken up at every hop.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { MAR_WIRE } from "../../../../station/test/runtime-cases.ts";
import { Station, Twins, mcp, script, skip, until, type Made } from "./cross-engine-harness.ts";

/// What every fake shares (CommonJS: a fake SDK, an ES module, makes `require` first): its lines logged in
/// `$FAKE_OUT/<runtime>.log`, and a prompt's act (`do: <name>`): held until `$FAKE_OUT/release-<name>` is there for one
/// named `held-…`, then its answer posted in the thread it was asked in and its turn ended with its state.
const agentCommon = `
const fs = require("node:fs");
const http = require("node:http");
const out = process.env.FAKE_OUT;
const log = (name, s) => fs.appendFileSync(out + "/" + name + ".log", s + "\\n");
function call(url, token, name, args) {
  if (!url || !token) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(typeof url === "string" ? url : "http://localhost/mcp");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({ ...(url.unix_sock ? {socketPath:url.unix_sock} : {}), hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", timeout: 10000,
      headers: { "content-type": "application/json", authorization: "Bearer " + token, "content-length": Buffer.byteLength(body) } },
      (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.on("timeout", () => { req.destroy(); resolve(); });
    req.end(body);
  });
}
const named = (text) => (/do: ([a-z0-9-]+)/.exec(text) || [])[1] || "nudge";
const thread = (text) => { const m = [...String(text).matchAll(/thread=\\\\?"([^"\\\\]+)\\\\?"/g)]; return m.length ? m[m.length - 1][1] : ""; };
const released = (name) => new Promise((resolve) => {
  if (!name.startsWith("held-")) return resolve();
  const look = setInterval(() => { if (fs.existsSync(out + "/release-" + name)) { clearInterval(look); resolve(); } }, 50);
});
let lastTo = "";
async function act(runtime, url, token, text) {
  const name = named(text);
  log(runtime, "prompt " + name + " pid=" + process.pid);
  await released(name);
  const to = thread(text) || lastTo;
  lastTo = to;
  await call(url, token, "chat_post", { to, text: runtime + " " + name + " pid=" + process.pid, ...(name === "first" ? { title: "All " + runtime } : {}) });
  await call(url, token, "chat_state", { kind: "all_done", done: "the turn of " + name + " ran and its answer was posted in the thread, as the test asked" });
  log(runtime, "done " + name + " pid=" + process.pid);
}
if (process.argv.includes("--version")) { process.stdout.write("9.9.9\\n"); process.exit(0); }
`;

const tokenOf = (headers: string) => `String(${headers} || "").replace(/^Bearer\\s+/, "")`;

/// Codex's app-server (`codex app-server … --listen stdio://`): one per profile, a thread a session, its MCP door told in
/// each thread's settings (`mcp_servers.stillfail.*`).
const fakeCodex = `${agentCommon}
log("codex", "start pid=" + process.pid + " cwd=" + process.cwd());
const threads = new Map();
let n = 0;
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const doorOf = (cfg) => ({ url: cfg["mcp_servers.stillfail.url"] || "", token: ${tokenOf('(cfg["mcp_servers.stillfail.http_headers"] || {}).Authorization')} });
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  log("codex", "in " + (m.method || "answer") + " pid=" + process.pid);
  if (!m.method) return;
  if (m.method === "initialize") return say({ id: m.id, result: { userAgent: "stillfail/9.9.9 (Linux) fake" } });
  if (m.method === "thread/start" || m.method === "thread/resume") {
    const id = m.params.threadId || ("thr-" + process.pid + "-" + (++n));
    threads.set(id, doorOf((m.params && m.params.config) || {}));
    return say({ id: m.id, result: { thread: { id } } });
  }
  if (m.method === "model/list") return say({ id: m.id, result: { data: [] } });
  if (m.method === "turn/start") {
    const tid = m.params.threadId;
    const turn = "tu-" + process.pid + "-" + (++n);
    say({ id: m.id, result: { turn: { id: turn } } });
    say({ method: "turn/started", params: { threadId: tid, turn: { id: turn } } });
    const door = threads.get(tid) || {};
    await act("codex", door.url, door.token, (m.params.input || []).map((i) => i.text || "").join(""));
    return say({ method: "turn/completed", params: { threadId: tid, turn: { id: turn, status: "completed" } } });
  }
  say({ id: m.id, result: {} });
});
`;

/// An ACP runtime (Hermes Agent's `hermes acp`, Kiro's `kiro-cli acp`): its MCP door told in session/new.
const fakeAcp = (runtime: string, version: string) => `${agentCommon}
log("${runtime}", "start pid=" + process.pid + " cwd=" + process.cwd());
let url = "", token = "";
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method) log("${runtime}", "in " + m.method + " pid=" + process.pid);
  if (m.method === "initialize") return say({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "${runtime}", version: "${version}" }, ${runtime === "acp" ? "agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true }, mcpCapabilities: { http: true } }" : ""} } });
  if (m.method === "session/new" || m.method === "session/load" || m.method === "session/resume") {
    const srv = (m.params && m.params.mcpServers || [])[0] || {};
    url = srv.url || url;
    token = ${tokenOf('((srv.headers || []).find((h) => h.name === "Authorization") || {}).value')} || token;
    if (m.method !== "session/new") return say({ id: m.id, result: {} });
    return say({ id: m.id, result: { sessionId: ${runtime === "acp" ? '"a:/../1"' : `"${runtime}-" + process.pid`}, models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }] } } });
  }
  if (m.method === "session/prompt") {
    const text = (m.params.prompt || []).map((b) => b.text || "").join("");
    await act("${runtime}", url, token, text);
    say({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    return say({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && m.method) say({ id: m.id, result: {} });
});
`;

/// Pi (`pi --mode rpc`): its MCP door told in STILLFAIL_PI_SETUP.
const fakePi = `${agentCommon}
log("pi", "start pid=" + process.pid + " cwd=" + process.cwd());
// (its session's file, as Pi keeps it: what a station resumes it by)
const file = process.argv[process.argv.indexOf("--session") + 1] || "";
if (file !== "" && !fs.existsSync(file)) { fs.mkdirSync(require("node:path").dirname(file), { recursive: true }); fs.writeFileSync(file, ""); }
const setup = JSON.parse(process.env.STILLFAIL_PI_SETUP || "{}");
const url = (setup.tools && setup.tools.url) || "";
const token = process.env.STILLFAIL_MCP_TOKEN || "";
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type) log("pi", "in " + m.type + " pid=" + process.pid);
  if (m.type === "get_state") return say({ id: m.id, type: "response", command: "get_state", success: true, data: {} });
  if (m.type === "prompt") {
    log("pi", "sent " + named(m.message || "") + " pid=" + process.pid);
    await released(named(m.message || ""));
    say({ id: m.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    say({ type: "agent_start" });
    await act("pi", url, token, m.message || "");
    say({ type: "agent_end", messages: [], willRetry: false });
    return say({ type: "agent_settled", aborted: false });
  }
  if (m.id !== undefined) say({ id: m.id, type: "response", command: m.type, success: true });
});
`;

/// Cursor's SDK (@cursor/sdk), as the station's cursor-bridge.mjs drives it: an agent a session, a run a prompt.
const fakeCursorSdk = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
${agentCommon}
log("cursor", "start pid=" + process.pid + " cwd=" + process.cwd());
export class Agent {
  static async create(o) { return new Agent(o, "cur-" + process.pid + "-" + Date.now()); }
  static async resume(id, o) { return new Agent(o, id); }
  constructor(o, id) {
    this.agentId = id;
    const srv = (o.mcpServers && o.mcpServers.stillfail) || {};
    this.url = srv.url || "";
    this.token = ${tokenOf("(srv.headers || {}).Authorization")};
  }
  async send(text) {
    // (a held turn says nothing, not even that its prompt was taken, until let go: handed over with its prompt written
    // and nothing read of it)
    log("cursor", "sent " + named(text) + " pid=" + process.pid);
    await released(named(text));
    const done = act("cursor", this.url, this.token, text);
    return {
      id: "run-" + Date.now(),
      async *stream() { await done; yield { type: "assistant", message: { content: [{ type: "text", text: "done" }] } }; },
      async wait() { await done; return { status: "finished" }; },
      async cancel() {},
    };
  }
  close() {}
}
`;

/// GitHub Copilot's SDK (@microsoft/copilot-sdk), as the station's copilot-bridge.mjs drives it.
const fakeCopilotSdk = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
${agentCommon}
log("copilot", "start pid=" + process.pid + " cwd=" + process.cwd());
export const RuntimeConnection = { forSpawnedStdio: (o) => o };
class Session {
  constructor(o, id) {
    this.sessionId = id;
    this.o = o;
    const srv = (o.mcp && o.mcp.servers && o.mcp.servers.stillfail) || {};
    this.url = srv.url || "";
    this.token = ${tokenOf("(srv.headers || {}).Authorization")};
    this.rpc = { gitHubAuth: { setCredentials: async () => {} }, history: { compact: async () => ({ success: true }) } };
  }
  async send({ prompt, mode }) {
    if (mode === "immediate") return "steer";
    log("copilot", "sent " + named(prompt) + " pid=" + process.pid);
    await released(named(prompt));
    const on = this.o.events.onEvent;
    on({ type: "assistant.turn_start", data: {} });
    void act("copilot", this.url, this.token, prompt).then(() => {
      on({ type: "assistant.message", data: { messageId: "m-" + Date.now(), content: "done" } });
      on({ type: "session.idle", data: {} });
    });
    return "msg-" + Date.now();
  }
  async setModel() {}
  async abort() {}
  async disconnect() {}
}
export class CopilotClient {
  constructor() {}
  async listModels() { return [{ id: "gpt-fake" }]; }
  async createSession(o) { return new Session(o, "cop-" + process.pid + "-" + Date.now()); }
  async resumeSession(id, o) { return new Session(o, id); }
  async stop() {}
}
`;

const assets = fileURLToPath(new URL("../../../../station/assets/agents/", import.meta.url));

/// A package of a fake SDK under the station's runtimes (`<data>/runtimes/<rt>/node_modules/<name>`), where both
/// engines find it.
function sdk(data: string, rt: string, name: string, entry: string, body: string) {
  const dir = join(data, "runtimes", rt, "node_modules", name);
  mkdirSync(join(dir, entry.split("/").slice(0, -1).join("/")), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "9.9.9", type: "module", exports: { ".": { import: "./" + entry } } }));
  writeFileSync(join(dir, entry), body);
}

/// A fake's body with where it logs written in (a runtime's environment is cleaned of the test's variables).
const outIn = (s: Station, body: string) => body.replace("process.env.FAKE_OUT", JSON.stringify(s.out));

const RUNTIMES = ["codex", "hermes", "kiro", "cursor", "copilot", "pi", "acp", "mar"] as const;
type Runtime = (typeof RUNTIMES)[number];

/// The station of `twins`, its profiles of every runtime beside Claude Code's and their fakes laid out, then launched.
async function station(twins: Twins): Promise<Station> {
  const s = await twins.station("node", { later: true });
  for (const [name, body] of [["codex", fakeCodex], ["hermes", fakeAcp("hermes", "0.22.0")], ["kiro-cli", fakeAcp("kiro", "1.0.0")], ["pi", fakePi], ["custom-acp", fakeAcp("acp", "1.0.0")]] as const) {
    writeFileSync(join(s.bin, name), `#!${process.execPath}\n${outIn(s, body)}`);
    chmodSync(join(s.bin, name), 0o755);
  }
  const mar = join(s.bin, "agent-runtime");
  writeFileSync(mar, "#!" + process.execPath + "\n" + outIn(s, agentCommon.slice(0, agentCommon.indexOf("if (process.argv.includes")) + MAR_WIRE), { mode: 0o755 });
  twins.env.STILLFAIL_MAR_BIN = mar;
  if (!existsSync(join(s.bin, "node"))) copyFileSync(process.execPath, join(s.bin, "node"));
  chmodSync(join(s.bin, "node"), 0o755);
  sdk(s.data, "cursor", "@cursor/sdk", "dist/esm/index.js", outIn(s, fakeCursorSdk));
  sdk(s.data, "copilot", "@microsoft/copilot-sdk", "dist/index.js", outIn(s, fakeCopilotSdk));
  // (this host's bridges are its release's, beside it, as station-bundle.sh lays them)
  for (const dir of [join(s.app, "station"), join(s.app, "station", "agents")]) {
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(assets).filter((f) => f.endsWith(".mjs"))) copyFileSync(join(assets, f), join(dir, f));
  }
  mkdirSync(join(s.data, "homes", "pcop", "copilot"), { recursive: true });
  writeFileSync(join(s.data, "homes", "pcop", "copilot", "github-token"), "gho_fakefakefakefakefakefake");
  const config = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
  config.profiles.push(
    { id: "pcx", runtime: "codex", home: "homes/pcx" },
    { id: "pher", runtime: "hermes", home: "homes/pher" },
    { id: "pkiro", runtime: "kiro", home: "homes/pkiro" },
    { id: "pcur", runtime: "cursor", home: "homes/pcur", key: "crsr_fake" },
    { id: "pcop", runtime: "copilot", home: "homes/pcop" },
    { id: "pmar", home: "homes/pmar", model: "local", access: { kind: "api-provider", provider: "ollama", endpoint: "http://127.0.0.1:19111" } },
    { id: "ppi", runtime: "pi", home: "homes/ppi" },
    { id: "pacp", runtime: "acp", home: "homes/pacp", access: { kind: "env" }, acp: { command: join(s.bin, "custom-acp"), args: [] } },
  );
  mkdirSync(join(s.data, "homes", "pacp"), { recursive: true, mode: 0o700 });
  writeFileSync(join(s.data, "config.json"), JSON.stringify(config));
  twins.stations.push(s);
  await twins.launch(s);
  return s;
}

const lines = (s: Station, name: string) => (existsSync(join(s.out, `${name}.log`)) ? readFileSync(join(s.out, `${name}.log`), "utf8").split("\n").filter((l) => l !== "") : []);

async function hop(twins: Twins, s: Station, to: "node" | "pion", name: string) {
  const seen = s.takenOver().length;
  const seenMesh = s.meshPorts().length;
  const seenServing = s.memberDoorServing();
  Twins.layOut(s.app, to);
  s.child.kill("SIGUSR2");
  await until(`${name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
  await until(`${name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
  if (to === "pion") await until(`${name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
  await twins.connect(s);
}

const turnsOf = (s: Station, key: string) => {
  const db = s.db();
  try {
    return db.prepare("SELECT id, kind, outcome, declared, detail, ended_at FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(key) as { id: string; kind: string; outcome: string | null; declared: string | null; detail: string | null; ended_at: number | null }[];
  } finally {
    db.close();
  }
};

const runtimeSession = (s: Station, key: string) => {
  const db = s.db();
  try {
    return (db.prepare("SELECT runtime_session_id FROM sessions WHERE key = ?").get(key) as { runtime_session_id: string | null }).runtime_session_id;
  } finally {
    db.close();
  }
};

// (the store's own tables, made as it opened: a query that fails fails the test, never reads as no notice; a restart's
// notice by its code, which both engines keep, in whichever language the station says it)
const cutOff = (s: Station, key: string) => {
  const db = s.db();
  try {
    return db.prepare("SELECT e.text FROM entries e JOIN thread_sessions ts ON ts.thread = e.thread WHERE ts.session = ? AND e.notice LIKE '%\"station.notice.cutOffRestart\"%'").all(key);
  } finally {
    db.close();
  }
};

test("every runtime's turn under way handed Node → Pion → Pion → Node goes on on the process that began it: ended once with its state, never aborted, its message given once", { skip, timeout: 420_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await station(twins);
    const made = new Map<Runtime | "claude", Made>();
    for (const rt of [...RUNTIMES, "claude" as const]) {
      const profile = rt === "claude" ? "cc" : { codex: "pcx", hermes: "pher", kiro: "pkiro", cursor: "pcur", copilot: "pcop", pi: "ppi", acp: "pacp", mar: "pmar" }[rt];
      const said = await s.ask("POST", "/sessions", { runtime: rt, profile });
      assert.equal(said.status, 200, `${rt}: ${said.text}`);
      made.set(rt, { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id });
    }
    const settledAll = (rt: Runtime | "claude") => {
      const t = turnsOf(s, made.get(rt)!.key);
      return t.length > 0 && t.every((x) => x.ended_at !== null && x.declared !== null);
    };
    // (Claude Code's fake runs a script a prompt names: it posts and ends with its state, held until let go)
    const claudeHeld = (name: string) => {
      const release = join(s.out, `release-${name}`);
      writeFileSync(join(twins.scripts, `${name}.sh`), `while [ ! -f "${release}" ]; do /bin/sleep 0.1; done\n` + script([["post", mcp(1, "chat_post", { to: "$TO", text: name, kind: "all_done", done: `${name} done` })]]));
    };
    at = "the first turns";
    claudeHeld("first");
    writeFileSync(join(s.out, "release-first"), "");
    for (const [rt, m] of made) {
      const sent = await s.ask("POST", `/threads/${m.thread}/messages`, { text: "do: first" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${rt}: ${sent.text}`);
    }
    for (const rt of made.keys()) await until(`${rt}: the first turn ended with its state`, () => settledAll(rt), s.tail, 60_000, s.exited);
    const sessionIds = new Map([...made].map(([rt, m]) => [rt, runtimeSession(s, m.key)]));
    const hops: { to: "node" | "pion"; name: string }[] = [
      { to: "pion", name: "Node → Pion" },
      { to: "pion", name: "Pion → Pion" },
      { to: "node", name: "Pion → Node" },
    ];
    for (const [i, h] of hops.entries()) {
      const name = `held-${i}`;
      claudeHeld(name);
      at = `${h.name}: the turns under way`;
      const held = new Map<string, string>();
      for (const [rt, m] of made) {
        const sent = await s.ask("POST", `/threads/${m.thread}/messages`, { text: `do: ${name}` });
        assert.ok(sent.status >= 200 && sent.status < 300, `${rt}: ${sent.text}`);
      }
      for (const [rt, m] of made) {
        if (rt !== "claude") await until(`${h.name}: ${rt} holding its turn`, () => lines(s, rt).some((l) => l.startsWith(`prompt ${name} `) || l.startsWith(`sent ${name} `)), s.tail, 60_000, s.exited);
        await until(`${h.name}: ${rt}'s turn under way`, () => turnsOf(s, m.key).some((t) => t.ended_at === null), s.tail, 30_000, s.exited);
        held.set(rt, turnsOf(s, m.key).find((t) => t.ended_at === null)!.id);
      }
      at = `${h.name}: handover`;
      await hop(twins, s, h.to, h.name);
      const cut = [...made].map(([rt, m]) => ({ rt, t: turnsOf(s, m.key).find((x) => x.id === held.get(rt))! })).filter(({ t }) => t.ended_at !== null);
      assert.deepEqual(cut, [], `${h.name}: every turn still under way under the next process`);
      at = `${h.name}: the turns' ends`;
      writeFileSync(join(s.out, `release-${name}`), "");
      for (const rt of made.keys()) await until(`${h.name}: ${rt}'s turn ended with its state`, () => settledAll(rt), s.tail, 60_000, s.exited);
      for (const [rt, m] of made) {
        const turns = turnsOf(s, m.key);
        const t = turns.find((x) => x.id === held.get(rt))!;
        assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, `${h.name}: ${rt}: ${JSON.stringify(t)}`);
        assert.deepEqual(turns.filter((x) => x.outcome === "aborted" || /cut off by restart/.test(x.detail ?? "")), [], `${h.name}: ${rt}: no turn aborted or cut off`);
        assert.deepEqual(turns.slice(turns.findIndex((x) => x.id === held.get(rt)) + 1), [], `${h.name}: ${rt}: no turn after it (no message given again, no nudge)`);
        assert.deepEqual(cutOff(s, m.key), [], `${h.name}: ${rt}: no restart notice`);
        if (rt === "claude") continue;
        const prompts = lines(s, rt).filter((l) => l.startsWith(`prompt ${name} `));
        const dones = lines(s, rt).filter((l) => l.startsWith(`done ${name} `));
        assert.equal(prompts.length, 1, `${h.name}: ${rt}: its message given once:\n${lines(s, rt).join("\n")}`);
        assert.equal(dones.length, 1, `${h.name}: ${rt}: answered once`);
        assert.equal(/pid=(\d+)/.exec(dones[0]!)![1], /pid=(\d+)/.exec(prompts[0]!)![1], `${h.name}: ${rt}: ended by the process that began it`);
      }
      if (i === 0) {
        at = "Pion ACP stdio profile and tools";
        const trace = join(s.out, "acp-stdio.rpc");
        const registered = await s.ask("POST", "/profiles", {
          runtime: "acp", access: { kind: "env" },
          acp: { command: process.execPath, args: [fileURLToPath(new URL("../../../../station/test/fake/generic-acp.mjs", import.meta.url)), "Fixture stdio", "a:/../1", "stdio"] },
          env: { ACP_TEST_DUMP: trace, ACP_TEST_CALL_TOOLS: "1", ACP_TEST_INITIAL: "initial probe env" },
        });
        assert.equal(registered.status, 200, registered.text);
        const probe = JSON.parse(readFileSync(trace, "utf8").split("\n")[0]!);
        assert.equal(probe.initial, "initial probe env");
        const overview = await s.ask("GET", "/overview", undefined, { "stillfail-runtimes": "claude,codex,acp" });
        assert.equal(overview.status, 200, overview.text);
        const kept = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8")).profiles;
        const profile = overview.json.profiles.find((p: { id: string }) => p.id === registered.json.id);
        assert.equal(profile?.name, "Fixture stdio", JSON.stringify({
          replyId: registered.json.id,
          shown: overview.json.profiles.map(({ id, name }: { id: string; name: string }) => [id, name]),
          kept: kept.map(({ id, name }: { id: string; name: string }) => [id, name]),
        }));
        assert.equal((await s.ask("POST", "/sessions", { runtime: "acp" })).status, 400, "require a profile when two are available");
        assert.equal((await s.ask("POST", "/sessions", { runtime: "acp", profile: profile.id, profiles: ["pacp"] })).status, 400);
        const started = await s.ask("POST", "/sessions", { runtime: "acp", profile: profile.id, title: "ACP stdio" });
        assert.equal(started.status, 200, started.text);
        const key = started.json.key;
        const thread = started.json.thread?.id ?? started.json.thread?.thread?.id;
        const posted = await s.ask("POST", `/threads/${thread}/messages`, { text: "Call the station tools." });
        assert.ok(posted.status >= 200 && posted.status < 300, posted.text);
        await until("Pion ACP stdio declared its turn", () => turnsOf(s, key).find((turn) => turn.declared === "all_done"), s.tail, 30_000, s.exited);
        const frames = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        const bridged = frames.findLast((frame) => frame.method === "session/new");
        assert.equal(bridged.params.mcpServers[0].args[0], "mcp-stdio");
        const answers = frames.filter((frame) => frame.mcp).map((frame) => frame.mcp);
        assert.equal(answers.length, 2);
        assert.ok(answers.every((answer) => answer.error === undefined && answer.result?.isError !== true), JSON.stringify(answers));
        const bId = runtimeSession(s, key);
        assert.notEqual(bId, sessionIds.get("acp"), "another profile's identical raw ID stays separate");
        const transcript = (id: string) => join(s.data, "transcripts", "acp", id.split(":")[1] + ".jsonl");
        const aPath = transcript(sessionIds.get("acp")!);
        const bPath = transcript(bId!);
        assert.ok(existsSync(aPath) && existsSync(bPath));
        const moved = await s.ask("POST", `/profiles/${profile.id}/move`, { station: "another" });
        assert.equal(moved.status, 400, moved.text);
        assert.equal(moved.json.errorCode?.key, "station.share.acpLocalOnly");
        const switched = await s.ask("POST", `/sessions/${encodeURIComponent(key)}/settings`, { profile: "pacp" });
        assert.equal(switched.status, 200, switched.text);
        const db = s.db();
        try {
          const row = db.prepare("SELECT profile, profile_pinned, profiles, runtime_session_id, context_before FROM sessions WHERE key = ?").get(key);
          assert.deepEqual({ ...row }, { profile: "pacp", profile_pinned: 1, profiles: '["pacp"]', runtime_session_id: null, context_before: null });
          assert.equal(db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get(key, bId!)?.profile, profile.id);
        } finally { db.close(); }
        assert.ok(existsSync(bPath));
        const gone = await s.ask("DELETE", `/sessions/${encodeURIComponent(key)}`);
        assert.equal(gone.status, 200, gone.text);
        assert.ok(existsSync(aPath) && !existsSync(bPath), "the other profile keeps its transcript when this chat is deleted");
      }
    }
    // (each goes on on Node after the hops: the same conversation of its runtime's, Codex's one app-server throughout)
    at = "after the hops";
    claudeHeld("after");
    writeFileSync(join(s.out, "release-after"), "");
    const before = new Map([...made].map(([rt, m]) => [rt, turnsOf(s, m.key).length]));
    for (const [rt, m] of made) {
      const sent = await s.ask("POST", `/threads/${m.thread}/messages`, { text: "do: after" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${rt}: ${sent.text}`);
    }
    for (const [rt, m] of made) {
      await until(`after: ${rt}'s turn ended with its state`, () => turnsOf(s, m.key).length > before.get(rt)! && settledAll(rt), s.tail, 60_000, s.exited);
      const last = turnsOf(s, m.key).at(-1)!;
      assert.deepEqual({ outcome: last.outcome, declared: last.declared }, { outcome: "completed", declared: "all_done" }, `after: ${rt}: ${JSON.stringify(last)}`);
      if (rt === "cursor" || rt === "copilot" || rt === "pi" || rt === "codex" || rt === "acp" || rt === "mar") assert.equal(runtimeSession(s, m.key), sessionIds.get(rt), `after: ${rt}: its runtime's conversation kept through the hops`);
    }
    assert.match(sessionIds.get("acp") ?? "", /^acp1:[^:]+:pacp:b64:YTovLi4vMQ$/);
    // (an app-server is what is asked `initialize`: a station's probe of the CLI is not one)
    const served = new Set(lines(s, "codex").filter((l) => /^in (initialize|turn\/start) /.test(l)).map((l) => /pid=(\d+)/.exec(l)![1]));
    assert.equal(lines(s, "codex").filter((l) => l.startsWith("in initialize ")).length, 1, `Codex's app-server started once:\n${lines(s, "codex").join("\n")}`);
    assert.equal(served.size, 1, `every turn on the one app-server, taken up at every hop:\n${lines(s, "codex").join("\n")}`);
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-6000)}` + RUNTIMES.map((rt) => `\n--- ${rt} ---\n${lines(x, rt).slice(-30).join("\n")}`).join("")).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
