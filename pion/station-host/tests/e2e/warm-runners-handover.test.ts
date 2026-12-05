// Antigravity CLI's and DeepSeek Harness's processes handed over by the real launcher between the two engines and back
// (cross-engine-harness.ts: native/launcher, SIGUSR2), Node → Pion → Pion → Node: each is kept under its runner, warm,
// and the next process takes it up where the one before left it. An idle Antigravity CLI process answers the next turn
// with no process started again, set to a thinking level asked since; one whose turn a second message took over
// (steer) ends that turn on the prompt that owns it; a DeepSeek Harness turn under way goes on under the next process
// to its end, ended once, its message given once, with one process of it alive throughout; one still opening its
// session is never taken up open, its message given once to the next.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Station, Twins, alive, settled, skip, until, type Made } from "./cross-engine-harness.ts";

/// A fake agent of the station's own runtimes, on Node (the test's), its lines logged in `$FAKE_OUT/<name>.log`. Each
/// prompt names what it does (`do: <name>`): it posts in the thread it was asked in and ends its turn, once
/// `$FAKE_OUT/release-<name>` is there for one named `held-…`.
const agentCommon = `
const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");
const out = process.env.FAKE_OUT;
const log = (name, s) => fs.appendFileSync(out + "/" + name + ".log", s + "\\n");
function call(url, token, name, args) {
  if (!url || !token) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", timeout: 10000,
      headers: { "content-type": "application/json", authorization: "Bearer " + token, "content-length": Buffer.byteLength(body) } },
      (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.on("timeout", () => { req.destroy(); resolve(); });
    req.end(body);
  });
}
const named = (text) => (/do: ([a-z0-9-]+)/.exec(text) || [])[1] || "nudge";
const thread = (text) => { const m = [...String(text).matchAll(/thread="([^"]+)"/g)]; return m.length ? m[m.length - 1][1] : ""; };
// (a held turn goes on once the test lets it: polled, this being the test's agent)
const released = (name) => new Promise((resolve) => {
  if (!name.startsWith("held-")) return resolve();
  const look = setInterval(() => { if (fs.existsSync(out + "/release-" + name)) { clearInterval(look); resolve(); } }, 50);
});
let lastTo = "";
// (\`live\`: whether the prompt still owns its turn once let go; one another took over says nothing)
async function act(runtime, url, token, text, live = () => true) {
  const name = named(text);
  log(runtime, "prompt " + name + " pid=" + process.pid);
  await released(name);
  if (!live()) return false;
  const to = thread(text) || lastTo;
  lastTo = to;
  // (the chat named by its first post, so no turn of the station's asks for a title)
  await call(url, token, "chat_post", { to, text: runtime + " " + name + " pid=" + process.pid, ...(name === "first" ? { title: "Warm " + runtime } : {}) });
  await call(url, token, "chat_state", { kind: "all_done", done: "the turn of " + name + " ran and its answer was posted in the thread, as the test asked" });
  log(runtime, "done " + name + " pid=" + process.pid);
  return true;
}
`;

const fakeAgy = `${agentCommon}
log("agy", "start pid=" + process.pid + " cwd=" + process.cwd());
let url = "", token = "";
// (the prompt that owns the turn under way: a prompt given meanwhile takes it over, the one before answered cancelled
// at once, as agy does)
let owner = null;
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  log("agy", "in " + (m.method || "answer") + " pid=" + process.pid);
  if (m.method === "initialize") return say({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/load") return say({ id: m.id, error: { code: -32000, message: "no such conversation" } });
  if (m.method === "session/new") {
    const srv = (m.params && m.params.mcpServers || [])[0] || {};
    url = srv.url || "";
    token = ((srv.headers || []).find((h) => h.name === "Authorization") || {}).value || "";
    token = token.replace(/^Bearer\\s+/, "");
    // (its conversation kept in the CLI's store, as the real one keeps it: a station taking the process up looks there)
    const store = (process.env.ANTIGRAVITY_GEMINI_DIR || "") + "/antigravity-cli/conversations";
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(store + "/agy-" + process.pid + ".db", "");
    return say({ id: m.id, result: { sessionId: "agy-" + process.pid, models: { currentModelId: "gemini-4-neon-medium", availableModels: ["low", "medium", "high"].map((l) => ({ modelId: "gemini-4-neon-" + l })) } } });
  }
  if (m.method === "session/set_model") {
    log("agy", "set_model " + m.params.modelId + " pid=" + process.pid);
    return say({ id: m.id, result: {} });
  }
  if (m.method === "session/set_mode") return say({ id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const text = (m.params.prompt || []).map((b) => b.text || "").join("");
    if (owner !== null) say({ id: owner, result: { stopReason: "cancelled" } });
    owner = m.id;
    log("agy", "prompt-id " + m.id + " pid=" + process.pid);
    if (!(await act("agy", url, token, text, () => owner === m.id))) return;
    owner = null;
    say({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    return say({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && m.method) say({ id: m.id, error: { code: -32601, message: "not here" } });
});
`;

const fakeDsh = `${agentCommon}
log("dsh", "start pid=" + process.pid + " cwd=" + process.cwd());
const patch = process.argv[process.argv.indexOf("--patch") + 1] || "";
const url = (/"url":\\s*"(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp)"/.exec(fs.existsSync(patch) ? fs.readFileSync(patch, "utf8") : "") || [])[1] || "";
const token = process.env.STILLFAIL_MCP_TOKEN || "";
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.op === "open") {
    log("dsh", "open pid=" + process.pid + " model=" + (m.model || "") + " effort=" + (m.effort || ""));
    // (answered once the test lets it, where it holds openings)
    while (fs.existsSync(out + "/hold-open")) await new Promise((r) => setTimeout(r, 50));
    return say({ id: m.id, session: "dsh-" + process.pid });
  }
  if (m.op === "prompt") {
    say({ id: m.id });
    say({ ev: "event", type: "turn/start", data: {} });
    await act("dsh", url, token, m.text || "");
    return say({ ev: "event", type: "turn/end", data: { reason: "stop" } });
  }
  if (m.op) say({ id: m.id });
});
`;

/// The station of `twins`, laid out with Antigravity CLI's and DeepSeek Harness's profiles and fakes beside Claude
/// Code's, then launched.
async function warmStation(twins: Twins): Promise<Station> {
  const s = await twins.station("node", { later: true });
  for (const [name, body] of [["agy", fakeAgy], ["dsh", fakeDsh]] as const) {
    writeFileSync(join(s.bin, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(s.bin, name), 0o755);
  }
  const config = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
  config.profiles.push({ id: "pa", runtime: "agy", home: "homes/pa", models: ["gemini-4-neon"] }, { id: "pd", runtime: "dsh", home: "homes/pd" });
  writeFileSync(join(s.data, "config.json"), JSON.stringify(config));
  twins.stations.push(s);
  await twins.launch(s);
  return s;
}

const lines = (s: Station, name: string) => (existsSync(join(s.out, `${name}.log`)) ? readFileSync(join(s.out, `${name}.log`), "utf8").split("\n").filter((l) => l !== "") : []);
/// The processes started for a session (not a station's probe of the runtime, which starts in no session's folder).
const starts = (s: Station, name: string) => lines(s, name).filter((l) => l.startsWith("start ") && l.includes("/sessions/"));
/// The fakes of `runtime` alive now, by the lines they logged as they started.
const living = (s: Station, runtime: string) => starts(s, runtime).map((l) => Number(/pid=(\d+)/.exec(l)![1])).filter(alive);

async function hop(twins: Twins, s: Station, to: "node" | "pion", name: string) {
  const before = s.takenOver().at(-1)!;
  const seen = s.takenOver().length;
  const seenMesh = s.meshPorts().length;
  const seenServing = s.memberDoorServing();
  Twins.layOut(s.app, to);
  s.child.kill("SIGUSR2");
  await until(`${name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
  await until(`${name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
  await until(`${name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
  if (to === "pion") await until(`${name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
  await twins.connect(s);
}

async function opened(s: Station, runtime: string, profile: string, more: Record<string, string> = {}): Promise<Made> {
  const said = await s.ask("POST", "/sessions", { runtime, profile, ...more });
  assert.equal(said.status, 200, said.text);
  return { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
}

function lastTurn(s: Station, key: string) {
  const db = s.db();
  try {
    return db.prepare("SELECT id, outcome, declared, ended_at FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(key) as { id: string; outcome: string | null; declared: string | null; ended_at: number | null };
  } finally {
    db.close();
  }
}

/// A message to `made`, its turn ended with its state (`all_done`, as the fake says it).
async function asked(s: Station, made: Made, runtime: string, name: string) {
  const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
  assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
  await until(`${runtime}: ${name} done`, () => lines(s, runtime).some((l) => l.startsWith(`done ${name} `)), s.tail, 30_000, s.exited);
  await until(`${runtime}: ${name}'s turn ended with its state`, () => settled(s, made.key), s.tail, 30_000, s.exited);
  const t = lastTurn(s, made.key);
  assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, `${name}: ${JSON.stringify(t)}`);
}

const hops: { to: "node" | "pion"; name: string }[] = [
  { to: "pion", name: "Node → Pion" },
  { to: "pion", name: "Pion → Pion" },
  { to: "node", name: "Pion → Node" },
];

/// What the session's process (`pid`) said between the prompts named `from` and `to` (its own lines alone: a station's
/// probe of the runtime is another process).
function between(s: Station, runtime: string, pid: number, from: string, to: string): string[] {
  const own = lines(s, runtime).filter((l) => l.endsWith(` pid=${pid}`));
  const start = own.findIndex((l) => l.startsWith(`prompt ${from} `));
  const end = own.findIndex((l) => l.startsWith(`prompt ${to} `));
  assert.ok(start >= 0 && end > start, `${from} then ${to} on ${pid}:\n${own.join("\n")}`);
  return own.slice(start + 1, end);
}

function setEffort(s: Station, key: string, effort: string) {
  const db = s.db(false);
  try { db.prepare("UPDATE sessions SET effort = ? WHERE key = ?").run(effort, key); } finally { db.close(); }
}

test("an idle Antigravity CLI process handed Node → Pion → Pion → Node answers each next turn with no process started again, on the thinking level asked since", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "agy", "pa", { model: "gemini-4-neon" });
    at = "the first turn";
    await asked(s, made, "agy", "first");
    assert.equal(starts(s, "agy").length, 1, `one process: ${lines(s, "agy").join("\n")}`);
    const pid = living(s, "agy")[0]!;
    const levels = ["high", "low"];
    for (const [i, h] of hops.entries()) {
      at = h.name;
      await hop(twins, s, h.to, h.name);
      // (another thinking level asked of a process this host took up: set in it before the prompt, agy.ts `retune`)
      const level = h.to === "pion" ? levels[i] : undefined;
      if (level !== undefined) setEffort(s, made.key, level);
      await asked(s, made, "agy", `after-${i}`);
      assert.equal(starts(s, "agy").length, 1, `${h.name}: no process started again:\n${lines(s, "agy").join("\n")}`);
      const said = between(s, "agy", pid, i === 0 ? "first" : `after-${i - 1}`, `after-${i}`);
      // (no conversation opened again on it either: only its prompt came, with the model set where another was asked)
      assert.deepEqual(said.filter((l) => /^in (initialize|session\/new|session\/load)/.test(l)), [], `${h.name}: prompted on the session open on it:\n${said.join("\n")}`);
      if (level !== undefined) assert.ok(said.some((l) => l.startsWith(`set_model gemini-4-neon-${level} `)), `${h.name}: its model set to ${level}:\n${said.join("\n")}`);
      assert.deepEqual(living(s, "agy"), [pid], `${h.name}: one process alive`);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- agy ---\n${lines(x, "agy").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("an Antigravity CLI turn Node handed over after a message took it over (steer) ends here on the prompt that owns it, its first prompt's answer ending nothing", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "agy", "pa");
    at = "the first turn";
    await asked(s, made, "agy", "first");
    at = "a turn taken over";
    for (const name of ["held-a", "held-b"]) {
      const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
      assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
      await until(`${name} given`, () => lines(s, "agy").some((l) => l.startsWith(`prompt ${name} `)), s.tail, 30_000, s.exited);
    }
    const held = lastTurn(s, made.key);
    assert.equal(held.ended_at, null, `under way: ${JSON.stringify(held)}`);
    at = "Node → Pion";
    await hop(twins, s, "pion", "Node → Pion");
    assert.equal(lastTurn(s, made.key).ended_at, null, "still under way under this host");
    writeFileSync(join(s.out, "release-held-a"), "");
    writeFileSync(join(s.out, "release-held-b"), "");
    await until("the turn ended with its state", () => settled(s, made.key), s.tail, 60_000, s.exited);
    const t = lastTurn(s, made.key);
    assert.equal(t.id, held.id, "the turn handed over, no other after it");
    assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, JSON.stringify(t));
    assert.ok(lines(s, "agy").some((l) => l.startsWith("done held-b ")) && !lines(s, "agy").some((l) => l.startsWith("done held-a ")), `the prompt that took it over answered it:\n${lines(s, "agy").join("\n")}`);
    assert.equal(starts(s, "agy").length, 1, "one process throughout");
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- agy ---\n${lines(x, "agy").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a DeepSeek Harness turn under way handed Node → Pion → Pion → Node goes on on its runner: ended once, its message given once, Node's process started again once for its next turn", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "dsh", "pd");
    at = "the first turn";
    await asked(s, made, "dsh", "first");
    for (const [i, h] of hops.entries()) {
      const name = `held-${i}`;
      at = `${h.name}: the turn under way`;
      const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
      assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
      await until(`${h.name}: the agent holding its turn`, () => lines(s, "dsh").some((l) => l.startsWith(`prompt ${name} `)), s.tail, 30_000, s.exited);
      const held = lastTurn(s, made.key);
      assert.equal(held.ended_at, null, `${h.name}: under way: ${JSON.stringify(held)}`);
      at = `${h.name}: handover`;
      await hop(twins, s, h.to, h.name);
      assert.equal(lastTurn(s, made.key).ended_at, null, `${h.name}: still under way under the next process`);
      at = `${h.name}: its end`;
      writeFileSync(join(s.out, `release-${name}`), "");
      await until(`${h.name}: the turn ended with its state`, () => settled(s, made.key), s.tail, 60_000, s.exited);
      const db = s.db();
      try {
        const t = db.prepare("SELECT outcome, declared FROM turns WHERE id = ?").get(held.id) as { outcome: string | null; declared: string | null };
        assert.deepEqual({ ...t }, { outcome: "completed", declared: "all_done" }, `${h.name}: ${JSON.stringify(t)}`);
        const after = db.prepare("SELECT id, kind FROM turns WHERE session_key = ? AND started_at > (SELECT started_at FROM turns WHERE id = ?)").all(made.key, held.id);
        assert.deepEqual(after, [], `${h.name}: no turn after it (no message given again, no nudge)`);
      } finally {
        db.close();
      }
      assert.equal(lines(s, "dsh").filter((l) => l.startsWith(`prompt ${name} `)).length, 1, `${h.name}: its message given once`);
      // (Node's process goes on to its turn's end, then, its settings told in its open and said nowhere Pion can check,
      // is started again for the next turn: from then on one process, kept by its digest, runner_identity.pion `runs_as`)
      assert.equal(starts(s, "dsh").length, i === 0 ? 1 : 2, `${h.name}: no process started again but Node's, once:\n${lines(s, "dsh").join("\n")}`);
      assert.equal(living(s, "dsh").length, 1, `${h.name}: one process alive`);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- dsh ---\n${lines(x, "dsh").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a DeepSeek Harness process still opening its session as Pion hands over to Pion is ended, never taken up open: its message given once to the next", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    at = "Node → Pion";
    await hop(twins, s, "pion", "Node → Pion");
    const made = await opened(s, "dsh", "pd");
    at = "its opening held";
    writeFileSync(join(s.out, "hold-open"), "");
    const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: "do: opened-late" });
    assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
    await until("its open asked", () => lines(s, "dsh").some((l) => l.startsWith("open ")), s.tail, 30_000, s.exited);
    const first = Number(/pid=(\d+)/.exec(lines(s, "dsh").find((l) => l.startsWith("open "))!)![1]);
    at = "Pion → Pion";
    await hop(twins, s, "pion", "Pion → Pion");
    rmSync(join(s.out, "hold-open"), { force: true });
    await until("the message answered by the next", () => lines(s, "dsh").some((l) => l.startsWith("done opened-late ")), s.tail, 60_000, s.exited);
    await until("its turns over with a state", () => settled(s, made.key), s.tail, 60_000, s.exited);
    const t = lastTurn(s, made.key);
    assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, JSON.stringify(t));
    assert.equal(lines(s, "dsh").filter((l) => l.startsWith("prompt opened-late ")).length, 1, `given once:\n${lines(s, "dsh").join("\n")}`);
    assert.equal(alive(first), false, "the process left opening ended with the station that started it");
    assert.equal(living(s, "dsh").length, 1, "one process alive");
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- dsh ---\n${lines(x, "dsh").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a DeepSeek Harness process's settings changed: a new process for its next turn, with a handover between or none", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "dsh", "pd");
    at = "the first turn, on Node";
    await asked(s, made, "dsh", "first");
    const settle = async (settings: { model?: string; effort?: string }) => {
      const said = await s.ask("POST", `/sessions/${made.key}/settings`, settings);
      assert.equal(said.status, 200, said.text);
    };
    const opens = () => lines(s, "dsh").filter((l) => l.startsWith("open "));
    // (Node's idle process, its model told in its open and said nowhere Pion can check: started again on the one asked)
    at = "Node → Pion, then changed";
    await hop(twins, s, "pion", "Node → Pion");
    await settle({ model: "deepseek-v4-pro" });
    await asked(s, made, "dsh", "node-left");
    assert.equal(starts(s, "dsh").length, 2, `a new process for Node's:\n${lines(s, "dsh").join("\n")}`);
    assert.match(opens().at(-1)!, / model=deepseek-v4-pro /, `opened on the model asked:\n${opens().join("\n")}`);
    // (no handover: the same station starts it again for the settings asked now)
    at = "settings changed here";
    await settle({ effort: "high" });
    await asked(s, made, "dsh", "here");
    assert.equal(starts(s, "dsh").length, 3, `a new process here:\n${lines(s, "dsh").join("\n")}`);
    // (a handover between, nothing changed: the same process)
    at = "Pion → Pion, unchanged";
    await hop(twins, s, "pion", "Pion → Pion");
    await asked(s, made, "dsh", "kept");
    assert.equal(starts(s, "dsh").length, 3, `the same process after the handover:\n${lines(s, "dsh").join("\n")}`);
    // (a handover between, then the settings changed: a new process, as with none)
    at = "Pion → Pion, then changed";
    await hop(twins, s, "pion", "Pion → Pion again");
    await settle({ model: "deepseek-v4-flash", effort: "low" });
    await asked(s, made, "dsh", "there");
    assert.equal(starts(s, "dsh").length, 4, `a new process after the handover too:\n${lines(s, "dsh").join("\n")}`);
    // (the level goes in its open with a DeepSeek route alone, dsh.ts; this profile has none, so the model alone is said)
    assert.match(opens().at(-1)!, / model=deepseek-v4-flash /, `opened on the model asked:\n${opens().join("\n")}`);
    assert.equal(living(s, "dsh").length, 1, "the one before ended");
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- dsh ---\n${lines(x, "dsh").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
