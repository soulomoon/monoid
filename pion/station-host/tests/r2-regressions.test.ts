import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mbStationBinary } from "../../../station/test/mb-harness.ts";
import { Store } from "../../../station/src/store/store.ts";

const binary = mbStationBinary();
const skip = binary === null ? "station-host binary is not built" : process.platform === "win32" ? "Unix descriptors only" : false;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const bridgeScript = join(repoRoot, "station/assets/agents/sandbox-bridge.mjs");

const dirs: string[] = [];
const fresh = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `sf-r2-${what}-`));
  dirs.push(dir);
  return dir;
};
const children: ChildProcess[] = [];
after(async () => {
  const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
  for (const c of left) c.kill("SIGKILL");
  await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TOOLS = ["sh", "mv", "cat", "sleep", "echo", "printf", "env", "ls", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "ps", "id", "kill", "curl", "base64", "git", "ln", "touch", "chmod"];
function binOf(name: string): string {
  const found = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map((d) => join(d, name)).find((p) => existsSync(p));
  return found ?? "";
}
function toolsPath(more: Record<string, string> = {}): string {
  const dir = fresh("path");
  for (const t of TOOLS) {
    const found = binOf(t);
    if (found !== "" && !found.includes("node")) symlinkSync(found, join(dir, t));
  }
  for (const [name, script] of Object.entries(more)) {
    writeFileSync(join(dir, name), script);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

type Launched = { child: ChildProcess; said: any[]; next: (what: string, ok: (m: any) => boolean) => Promise<any>; tell: (m: unknown) => void; ended: Promise<number | null>; err: () => string };

async function launch(data: string, app: string, env: Record<string, string> = {}): Promise<Launched> {
  const listener = () => new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcp, loop] = [await listener(), await listener()];
  const fd = (s: Server) => (s as any)._handle.fd as number;
  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
    env: { HOME: fresh("home"), TMPDIR: tmpdir(), STILLFAIL_HELD_EVERY_MS: "300", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", ...env, PATH: env.PATH ?? toolsPath() },
  });
  children.push(child);
  mcp.close();
  loop.close();
  const said: any[] = [];
  const waiters: (() => void)[] = [];
  const channel = (child.stdio as readonly unknown[])[5] as import("node:net").Socket;
  createInterface({ input: channel }).on("line", (line) => {
    said.push(JSON.parse(line));
    for (const w of waiters.splice(0)) w();
  });
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const next = (what: string, ok: (m: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`never said: ${what}; said ${JSON.stringify(said)}; stderr ${err}`)), 20_000);
      const look = () => {
        const found = said.find(ok);
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(found);
        } else waiters.push(look);
      };
      look();
    });
  const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, said, next, tell: (m) => channel.write(`${JSON.stringify(m)}\n`), ended, err: () => err };
}

function ask(port: number, path: string, o: { method?: string; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

/// What comes true within `ms` (a real process's end, which nothing here can be told of).
async function within<T>(what: string, ms: number, look: () => Promise<T | null> | T | null): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const got = await look();
    if (got !== null) return got;
    if (Date.now() > until) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/// An agent's tool through the agents' door, as the session the bearer names.
async function tool(port: number, token: string, name: string, args: unknown = {}): Promise<{ text: string; error: boolean }> {
  const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  });
  assert.equal(r.status, 200, r.body);
  const said = JSON.parse(r.body);
  assert.equal(said.error, undefined, r.body);
  return { text: said.result.content[0].text, error: said.result.isError === true };
}

/// An event stream of the local admin door, its frames parsed as they come (`event`, `id`, `data`), and its head.
function eventStream(port: number, path: string, headers: Record<string, string> = {}) {
  const frames: { event: string; id: string | null; data: string }[] = [];
  let head: Record<string, string | string[] | undefined> = {};
  const waiters: (() => void)[] = [];
  let buf = "";
  const req = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
    head = res.headers;
    res.on("data", (d) => {
      buf += d.toString();
      for (let at = buf.indexOf("\n\n"); at >= 0; at = buf.indexOf("\n\n")) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let event = "message";
        let id: string | null = null;
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("data: ")) data.push(line.slice(6));
        }
        frames.push({ event, id, data: data.join("\n") });
      }
      for (const w of waiters.splice(0)) w();
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  req.end();
  const next = (what: string, ok: (f: { event: string; id: string | null; data: string }) => boolean) =>
    new Promise<{ event: string; id: string | null; data: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`never told: ${what}; told ${JSON.stringify(frames)}`)), 10_000);
      const look = () => {
        const found = frames.find(ok);
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(found);
        } else waiters.push(look);
      };
      look();
    });
  const lastId = () => [...frames].reverse().find((f) => f.id !== null)?.id ?? null;
  return { frames, next, lastId, head: () => head, close: () => req.destroy() };
}

const inWorkspace = (data: string) => {
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
};

test("P1-4: Claude new account login enters needs_code and POST /admin-api/logins/:id/code completes profile", { skip }, async () => {
  const data = fresh("claude-login-data");
  const app = fresh("claude-login-app");
  const path = toolsPath({
    claude: `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  printf 'Open https://claude.ai/oauth/authorize?client_id=test&state=st123\\nPaste code here if prompted > \\n'
  read -r line
  if [ "$line" != "abc999#st123" ]; then
    echo "wrong code: $line" >&2
    exit 1
  fi
  mkdir -p "$CLAUDE_CONFIG_DIR"
  printf '{"claudeAiOauth":{"accessToken":"tok-claude-ok"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
  exit 0
fi
exit 1
`,
  });
  const s = await launch(data, app, { PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const started = await ask(port, "/admin-api/logins", { body: JSON.stringify({ runtime: "claude" }) });
    assert.equal(started.status, 200, started.body);
    const { id } = JSON.parse(started.body);
    let loginEntry: any = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
      loginEntry = (ov.logins ?? []).find((l: any) => l.id === id);
      if (loginEntry?.job?.state === "needs_code") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(loginEntry?.job?.state, "needs_code", JSON.stringify(loginEntry));
    assert.equal(loginEntry?.job?.url, "https://claude.ai/oauth/authorize?client_id=test&state=st123");

    // Invalid code rejected with 400 while staying in needs_code
    const bad = await ask(port, `/admin-api/logins/${id}/code`, { body: JSON.stringify({ code: "incomplete" }) });
    assert.equal(bad.status, 400, bad.body);

    // Valid callback URL normalized to abc999#st123 and accepted
    const sub = await ask(port, `/admin-api/logins/${id}/code`, {
      body: JSON.stringify({ code: "https://console.anthropic.com/oauth/code/callback?code=abc999&state=st123" }),
    });
    assert.equal(sub.status, 200, sub.body);
    assert.equal(JSON.parse(sub.body).job.state, "verifying");

    let doneEntry: any = null;
    const doneDeadline = Date.now() + 10_000;
    while (Date.now() < doneDeadline) {
      const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
      doneEntry = (ov.logins ?? []).find((l: any) => l.id === id);
      if (doneEntry?.job?.state === "done" && doneEntry?.created) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(doneEntry?.job?.state, "done", JSON.stringify(doneEntry));
    assert.ok(doneEntry?.created, "profile created");
    const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    const made = (cfg.profiles ?? []).find((p: any) => p.id === doneEntry.created);
    assert.equal(made?.runtime, "claude", JSON.stringify(cfg.profiles));
    // (as accounts/index.ts saves a signed-in subscription: its active sessions capped, guarded while new)
    assert.equal(made.maxConcurrentSessions, 8, JSON.stringify(made));
    assert.equal(made.newAccountProtection, true, JSON.stringify(made));
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-5: sandbox_bridge forwards TCP OPEN/DATA/CLOSE to local HTTP server", { skip }, async () => {
  const srv = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("fixture-ok");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  try {
    const httpPort = (srv.address() as AddressInfo).port;
    const sandboxPort = await freePort();
    const root = fresh("sbx-port");
    const spec = {
      ssh: ["/bin/sh", "-c"],
      program: "/bin/sh",
      args: ["-c", `curl -sf http://127.0.0.1:${sandboxPort}/`],
      cwd: root,
      ports: [{ sandbox: sandboxPort, here: httpPort }],
      root: { path: root },
      dirs: [],
      sync: [],
    };
    // (spawned, not spawnSync: the fixture server answers on this process's own event loop)
    const bridge = spawn(binary!, [bridgeScript, "host", JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(bridge);
    let stdout = "";
    let stderr = "";
    bridge.stdout!.on("data", (d) => (stdout += d));
    bridge.stderr!.on("data", (d) => (stderr += d));
    const status = await new Promise<number | null>((resolve) => bridge.on("exit", (code) => resolve(code)));
    assert.equal(status, 0, `sandbox bridge failed (exit ${status}): stderr=${stderr}`);
    assert.equal(stdout, "fixture-ok");
  } finally {
    srv.close();
  }
});

test("P2-1 & P2-3: slow machine profile refresh does not block concurrent overview, and thread title caps at 80 Unicode code points", { skip }, async () => {
  const data = fresh("p2-data");
  const app = fresh("p2-app");
  const home = fresh("p2-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-slow" } }));
  const gateDir = fresh("p2-gate");
  const enteredFile = join(gateDir, "entered");
  const releaseFifo = join(gateDir, "release.fifo");
  const quote = (file: string) => `'${file.replaceAll("'", "'\\''")}'`;
  const path = toolsPath({
    claude: `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ ! -p ${quote(releaseFifo)} ]; then
    printf '{"loggedIn":false}\\n'
    exit 0
  fi
  printf 'entered\\n' > ${quote(enteredFile)}
  IFS= read -r _ < ${quote(releaseFifo)} || exit 1
  printf '{"loggedIn":true,"email":"slow@example.com","subscriptionType":"max"}\\n'
  exit 0
fi
exit 1
`,
  });
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;

    // MachineLogins probes at startup. Only the POST's fresh probe may signal entry.
    await within("initial Claude login probe", 10_000, async () => {
      const overview = JSON.parse((await ask(port, "/admin-api/overview")).body);
      return overview.machineLogins.find((l: any) => l.runtime === "claude" && l.loggedIn === false) ?? null;
    });
    const fifo = spawnSync("mkfifo", [releaseFifo], { encoding: "utf8" });
    assert.equal(fifo.status, 0, fifo.stderr);
    // P2-1: Hold the CLI probe until the overview responds.
    const releaseFd = openSync(releaseFifo, constants.O_RDWR | constants.O_NONBLOCK);
    let released = false;
    let postDone = false;
    const postPromise = ask(port, "/admin-api/profiles/machine", { body: JSON.stringify({ runtime: "claude" }) }).then((r) => {
      postDone = true;
      return r;
    });
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(enteredFile)) {
        assert.ok(Date.now() < deadline, "claude auth status did not start");
        await new Promise((r) => setTimeout(r, 10));
      }
      const ovRes = await ask(port, "/admin-api/overview");
      assert.equal(ovRes.status, 200, ovRes.body);
      assert.equal(postDone, false, "overview must finish while refresh_now is still blocked inside claude auth status");

      writeSync(releaseFd, "go\n");
      released = true;
      const postRes = await postPromise;
      assert.equal(postRes.status, 200, postRes.body);
      assert.equal(JSON.parse(postRes.body).id, "machine-claude");
    } finally {
      if (!released) writeSync(releaseFd, "go\n");
      closeSync(releaseFd);
    }

    // P2-3: PUT /admin-api/threads/:id/title with 81 Chinese chars truncates to 80
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", workspace: fresh("ws") }) });
    assert.equal(opened.status, 200, opened.body);
    const threadId = JSON.parse(opened.body).thread.id as number;
    const eightyOne = "汉".repeat(81);
    const renamed = await ask(port, `/admin-api/threads/${threadId}/title`, {
      method: "PUT",
      body: JSON.stringify({ title: eightyOne }),
    });
    assert.equal(renamed.status, 200, renamed.body);
    assert.equal(JSON.parse(renamed.body).title, "汉".repeat(80));
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-3: GET /admin-api/events?live=<session> streams real-time turn progress events", { skip }, async () => {
  const data = fresh("live-sse-data");
  const app = fresh("live-sse-app");
  const home = fresh("live-sse-home");
  const ws = fresh("live-sse-ws");
  const path = toolsPath({
    // A fake Claude Code speaking stream-json both ways: each prompt it reads answers with the marker.
    claude: `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"live-progress-marker"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\\n' '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"live-progress-marker"}]},"session_id":"'"$sid"'"}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`,
  });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    profiles: [{ id: "cc", name: "cc", runtime: "claude", access: { kind: "api", key: "k" }, home: "homes/cc", env: {} }],
  }));
  mkdirSync(join(data, "homes/cc"), { recursive: true });
  // (in a workspace: a station in none runs no turn)
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", profile: "cc", workspace: ws }) });
    assert.equal(opened.status, 200, opened.body);
    const { key, thread: { id: thread } } = JSON.parse(opened.body);

    // Following that session and one more on one stream (`live`, repeated), as the core asks it.
    const stream = eventStream(port, `/admin-api/events?live=${encodeURIComponent(key)}&live=${encodeURIComponent("chat:none")}`);
    try {
      await stream.next("the stream's start", (f) => f.id !== null);
      const msg = await ask(port, `/admin-api/threads/${thread}/messages`, { body: JSON.stringify({ text: "hello" }) });
      assert.equal(msg.status, 200, msg.body);
      const live = await stream.next("a live step of the session", (f) => f.event === "live" && f.data.includes("live-progress-marker"));
      const told = JSON.parse(live.data);
      // (events.ts `live`: the step with its session's `key` beside it, which the core's sync.ts dispatches on)
      assert.equal(told.key, key, live.data);
      assert.equal(told.type, "step", live.data);
      assert.equal(typeof told.event, "object", live.data);
      assert.equal(live.id, null, "a live step is not of the log");
      // What the log tells comes on this same stream too (a title set: the thread changed).
      const titled = await ask(port, `/admin-api/threads/${thread}/title`, { method: "PUT", body: JSON.stringify({ title: "renamed" }) });
      assert.equal(titled.status, 200, titled.body);
      const changed = await stream.next("the thread changed", (f) => f.event === "chat-changed");
      assert.ok(changed.id !== null, "of the log, with its id");
    } finally {
      stream.close();
    }
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("a Claude chat receives station instructions and resumes its SQLite session ID after a cold restart", { skip }, async () => {
  const data = fresh("claude-restart");
  const app = fresh("claude-app");
  const profile = join(data, "homes/cc");
  mkdirSync(profile, { recursive: true });
  mkdirSync(join(data, "agent/skills/machines"), { recursive: true });
  writeFileSync(join(data, "agent/MEMORY.md"), "Fixture workspace memory");
  writeFileSync(join(data, "agent/INSTRUCTIONS.md"), "Agent-local decoy");
  const deployedInstructions = join(data, "deployment.md");
  writeFileSync(deployedInstructions, "  Fixture deployment instructions  ");
  writeFileSync(join(data, "agent/skills/machines/here.md"), "Fixture station memory", { mode: 0o644 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    maxWarmClaude: 0,
    // Naming an untitled chat would resume Claude before the cold restart.
    askToName: false,
    profiles: [{ id: "cc", name: "cc", runtime: "claude", access: { kind: "api", key: "fixture" }, home: "homes/cc" }],
  }));
  inWorkspace(data);
  const path = toolsPath({
    claude: [
      "#!/bin/sh", "set -eu", 'sid=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    --session-id|--resume) sid="$2"; printf "%s %s\\n" "$1" "$2" >> "$CLAUDE_CONFIG_DIR/launches"; shift ;;',
      '    --append-system-prompt-file) cp "$2" "$CLAUDE_CONFIG_DIR/prompt"; shift ;;',
      '    --disallowedTools) printf "%s\\n" "$2" > "$CLAUDE_CONFIG_DIR/disallowed"; shift ;;',
      '  esac',
      '  shift',
      'done',
      'IFS= read -r prompt',
      'url=$(cat "$CLAUDE_CONFIG_DIR/mcp-url")',
      'curl -fsS -o /dev/null "$url" -H "Authorization: Bearer $STILLFAIL_MCP_TOKEN" -H "Content-Type: application/json" --data \'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"chat_state","arguments":{"kind":"all_done","done":"Fixture answered"}}}\'',
      // The first turn's ID is in its result. Some resumed streams have no init frame at all.
      'printf \'{"type":"result","subtype":"success","is_error":false,"session_id":"%s","result":"done"}\\n\' "$sid"',
    ].join("\n") + "\n",
  });
  const env = { PATH: path, STILLFAIL_RUNNER: process.env.STILLFAIL_RUNNER ?? "", STILLFAIL_SITE_INSTRUCTIONS: deployedInstructions };
  const ready = async (station: Launched) => {
    await station.next("ready", (m) => m.ready === true);
    const port = (await station.next("mcp", (m) => m.serving === "mcp")).port as number;
    writeFileSync(join(profile, "mcp-url"), "http://127.0.0.1:" + port + "/mcp");
    return port;
  };
  const completed = (key: string, count: number) => within("Claude turn completed with all_done", 10_000, () => {
    using db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const n = db.prepare("SELECT count(*) AS n FROM turns WHERE session_key=? AND outcome='completed' AND declared='all_done'").get(key)?.n;
    const row = db.prepare("SELECT running, runtime_session_id FROM sessions WHERE key=?").get(key);
    return n === count && row?.running === 0 ? row : null;
  });
  let station = await launch(data, app, env);
  try {
    const port = await ready(station);
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", profile: "cc" }) });
    assert.equal(opened.status, 200, opened.body);
    const { key, thread: { id: thread } } = JSON.parse(opened.body);
    {
      using db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      const workspace = db.prepare("SELECT workspace FROM sessions WHERE key=?").get(key)?.workspace;
      assert.equal(typeof workspace, "string");
      writeFileSync(join(String(workspace), ".stillfail-preset.json"), JSON.stringify({
        id: "example", name: "Fixture preset", instructions: "Fixture preset instructions",
        dirs: [{ path: "/project", skills: ["fixture-skill"], guides: [{ file: "AGENTS.md", text: "Fixture folder guide", whole: false }] }],
      }));
    }
    const send = async (port: number, text: string) => {
      const sent = await ask(port, "/admin-api/threads/" + thread + "/messages", { body: JSON.stringify({ text }) });
      assert.equal(sent.status, 200, sent.body);
    };
    await send(port, "First turn");
    const saved = (await completed(key, 1)).runtime_session_id;
    assert.equal(typeof saved, "string");
    assert.match(String(saved), /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.equal(readFileSync(join(profile, "launches"), "utf8").trim(), "--session-id " + saved);
    const instructions = readFileSync(join(profile, "prompt"), "utf8");
    for (const expected of [
      "You work on this machine", "Fixture workspace memory", "Fixture station memory", "chat_state",
      "Fixture deployment instructions", 'the preset "Fixture preset"', ".agents/skills): fixture-skill;",
      '<folder-instructions path="/project/AGENTS.md">\nFixture folder guide\n(only its start: read the rest there)',
      "<preset-instructions>\nFixture preset instructions\n</preset-instructions>",
    ]) {
      assert.ok(instructions.includes(expected), expected);
    }
    assert.ok(!instructions.includes("Agent-local decoy"));
    assert.ok(instructions.indexOf("Fixture workspace memory") < instructions.indexOf("Fixture preset instructions"));
    const disallowed = readFileSync(join(profile, "disallowed"), "utf8").trim().split(",");
    for (const name of ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList"]) assert.ok(disallowed.includes(name), name);
    station.tell({ op: "stop" });
    await station.ended;
    station = await launch(data, app, env);
    await send(await ready(station), "After restart");
    assert.equal((await completed(key, 2)).runtime_session_id, saved);
    using db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const turns = db.prepare("SELECT kind FROM turns WHERE session_key=? ORDER BY rowid").all(key);
    assert.deepEqual(turns.map((turn) => turn.kind), ["message", "message"]);
    assert.deepEqual(readFileSync(join(profile, "launches"), "utf8").trim().split("\n"), ["--session-id " + saved, "--resume " + saved]);
  } finally {
    if (station.child.exitCode === null && station.child.signalCode === null) station.tell({ op: "stop" });
    await station.ended;
  }
});

test("P1-2: a stream away while a sign-in came to need approval, back from its last id, is told the overview as it is now", { skip }, async () => {
  const data = fresh("resume-data");
  const app = fresh("resume-app");
  const path = toolsPath({
    codex: `#!/bin/sh
if [ "$1" = "login" ]; then
  printf 'Follow these steps to sign in:\\n1. Open this link in your browser\\n   https://auth.openai.com/codex/device\\n2. Enter this one-time code\\n   ABCD-12345\\n'
  sleep 30
fi
exit 1
`,
  });
  const s = await launch(data, app, { PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const first = eventStream(port, "/admin-api/events");
    await first.next("the overview", (f) => f.event === "overview");
    const cursor = first.lastId();
    assert.ok(cursor !== null, JSON.stringify(first.frames));
    first.close();
    // Away: a sign-in begun, and come to wait on its approval.
    const started = await ask(port, "/admin-api/logins", { body: JSON.stringify({ runtime: "codex" }) });
    assert.equal(started.status, 200, started.body);
    const { id } = JSON.parse(started.body);
    await within("the sign-in waits on its approval", 10_000, async () => {
      const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
      return (ov.logins ?? []).some((l: any) => l.id === id && l.job?.state === "needs_approval") ? true : null;
    });
    // Back from where it was: resumed, and told the overview it missed.
    const back = eventStream(port, "/admin-api/events", { "last-event-id": cursor! });
    try {
      const ov = await back.next("the overview it missed", (f) => f.event === "overview" && f.data.includes("needs_approval"));
      assert.equal(back.head()["stillfail-resumed"], "1");
      const login = JSON.parse(ov.data).logins.find((l: any) => l.id === id);
      assert.equal(login.job.state, "needs_approval", ov.data);
      assert.ok(ov.id !== null && ov.id !== cursor, "under an id past where it was");
    } finally {
      back.close();
      await ask(port, `/admin-api/logins/${id}`, { method: "DELETE" });
    }
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-3: a task in a synced directory outside Git brings back a file changed and a link pointed elsewhere as one patch", { skip }, async () => {
  const data = fresh("dirsync-data");
  const app = fresh("dirsync-app");
  const work = fresh("dirsync-work");
  inWorkspace(data);
  const s = await launch(data, app);
  await s.next("ready", (m) => m.ready === true);
  const door = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const src = join(work, "src");
    mkdirSync(src);
    writeFileSync(join(src, "a.txt"), "before\n");
    writeFileSync(join(src, "b.txt"), "the other\n");
    symlinkSync("a.txt", join(src, "ln"));
    const task = { station: "self", key: "p13" };
    const prep = await tool(door, "t1", "station_task", { ...task, action: "prepare", name: "change", command: "printf 'after\\n' > a.txt; rm ln; ln -s b.txt ln", dir: src });
    assert.equal(prep.error, false, prep.text);
    await within("the directory synced and the task started", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_task", { ...task, action: "start" })).text);
      return r.syncing === true ? null : r;
    });
    const got = await within("the task ended", 30_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { ...task, action: "get" })).text);
      return g.job?.state === "exited" || g.job?.state === "failed" ? g : null;
    });
    assert.equal(got.job.exitCode, 0, JSON.stringify(got));
    const patch = join(work, "station-back", "p13", "changes.patch");
    await within("its changes brought back as a patch", 30_000, () => (existsSync(patch) ? true : null));
    const text = readFileSync(patch, "utf8");
    assert.match(text, /^diff --git a\/a\.txt b\/a\.txt$/m, text);
    assert.match(text, /^diff --git a\/ln b\/ln$/m, text);
    assert.match(text, /^-a\.txt$/m, text);
    assert.match(text, /^\+b\.txt$/m, text);
    // Nothing here changed: the patch applies where it came from.
    assert.equal(readFileSync(join(src, "a.txt"), "utf8"), "before\n");
    assert.equal(readlinkSync(join(src, "ln")), "a.txt");
    const check = spawnSync("git", ["apply", "--check", patch], { cwd: src, encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const applied = spawnSync("git", ["apply", patch], { cwd: src, encoding: "utf8" });
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(readFileSync(join(src, "a.txt"), "utf8"), "after\n");
    assert.equal(readlinkSync(join(src, "ln")), "b.txt");
  } finally {
    store.close();
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-5: what a sandbox's program made comes back with its executable bit and time", { skip }, async () => {
  const root = fresh("sbx-back");
  const here = join(root, "here");
  const there = join(root, "there");
  mkdirSync(here);
  mkdirSync(there);
  const spec = {
    ssh: ["/bin/sh", "-c"],
    program: "/bin/sh",
    // (its time set by Node's fs.utimesSync, not GNU touch's `-d @seconds`, which macOS's touch does not take)
    args: ["-c", `printf '#!/bin/sh\\necho hi\\n' > out.sh; chmod 755 out.sh; "${process.execPath}" -e 'require("node:fs").utimesSync("out.sh", 1700000000, 1700000000)'; printf 'plain\\n' > plain.txt`],
    cwd: there,
    ports: [],
    root: { path: root },
    dirs: [],
    sync: [{ path: here, to: there, dir: true }],
  };
  // (under the umask it is given: what it writes is 0666 less it, as Node's writeFileSync writes)
  const run = async (umask: string) => {
    const bridge = spawn("/bin/sh", ["-c", `umask ${umask}; exec "$0" "$@"`, binary!, bridgeScript, "host", JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(bridge);
    let stderr = "";
    bridge.stderr!.on("data", (d) => (stderr += d));
    const status = await new Promise<number | null>((resolve) => bridge.on("exit", (code) => resolve(code)));
    assert.equal(status, 0, stderr);
  };
  await run("022");
  const made = statSync(join(here, "out.sh"));
  assert.equal(made.mode & 0o777, 0o755, `mode ${(made.mode & 0o777).toString(8)}`);
  assert.equal(Math.round(made.mtimeMs / 1000), 1700000000);
  assert.equal(statSync(join(here, "plain.txt")).mode & 0o777, 0o644);
  assert.equal(lstatSync(join(here, "out.sh")).isFile(), true);
  // A private umask keeps them private: nothing widened past what it allows.
  rmSync(join(here, "out.sh"));
  rmSync(join(here, "plain.txt"));
  rmSync(there, { recursive: true, force: true });
  mkdirSync(there);
  await run("077");
  assert.equal(statSync(join(here, "out.sh")).mode & 0o777, 0o700);
  assert.equal(statSync(join(here, "plain.txt")).mode & 0o777, 0o600);
});

/// The turn over (the store says it no longer runs): a stream following it told to clear, and one that comes after
/// told nothing in flight (no `steps` of it, no phase).
async function afterTurn(port: number, key: string, thread: number, following: ReturnType<typeof eventStream>) {
  const cleared = await following.next("told the turn is over", (f) => f.event === "live" && JSON.parse(f.data).type === "clear");
  assert.equal(JSON.parse(cleared.data).key, key, cleared.data);
  await within("the session no longer running", 10_000, async () => {
    const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
    return ov.counts?.running === 0 ? true : null;
  });
  const after = eventStream(port, `/admin-api/events?live=${encodeURIComponent(key)}`);
  try {
    await after.next("the stream's start", (f) => f.id !== null);
    // (a thread changed after it opened: on one stream in order, so all it was told first came before it)
    assert.equal((await ask(port, `/admin-api/threads/${thread}/title`, { method: "PUT", body: JSON.stringify({ title: "after" }) })).status, 200);
    await after.next("a change told after its start", (f) => f.event === "chat-changed");
    assert.equal(after.frames.filter((f) => f.event === "live").length, 0, JSON.stringify(after.frames));
  } finally {
    after.close();
  }
}

test("R4: a turn whose CLI exits mid-step clears its followers, and one that comes after hears nothing in flight", { skip }, async () => {
  const data = fresh("die-data");
  const app = fresh("die-app");
  const home = fresh("die-home");
  const ws = fresh("die-ws");
  const gate = join(fresh("die-gate"), "go");
  const path = toolsPath({
    // A fake Claude Code that begins a step, then dies before ending it (when the test lets it).
    claude: `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  while [ ! -e "${gate}" ]; do sleep 0.05; done
  exit 3
done
`,
  });
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", name: "cc", runtime: "claude", access: { kind: "api", key: "k" }, home: "homes/cc", env: {} }] }));
  mkdirSync(join(data, "homes/cc"), { recursive: true });
  inWorkspace(data);
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", profile: "cc", workspace: ws }) });
    assert.equal(opened.status, 200, opened.body);
    const { key, thread: { id: thread } } = JSON.parse(opened.body);
    const stream = eventStream(port, `/admin-api/events?live=${encodeURIComponent(key)}`);
    try {
      await stream.next("the stream's start", (f) => f.id !== null);
      assert.equal((await ask(port, `/admin-api/threads/${thread}/messages`, { body: JSON.stringify({ text: "hello" }) })).status, 200);
      await stream.next("the step begun", (f) => f.event === "live" && JSON.parse(f.data).event?.kind === "start");
      writeFileSync(gate, "");
      await afterTurn(port, key, thread, stream);
    } finally {
      stream.close();
    }
  } finally {
    writeFileSync(gate, "");
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("R3: a stream that comes to follow a session mid-step is told the steps in flight first, never a bare end", { skip }, async () => {
  const data = fresh("late-data");
  const app = fresh("late-app");
  const home = fresh("late-home");
  const ws = fresh("late-ws");
  const gate = join(fresh("late-gate"), "go");
  const path = toolsPath({
    // A fake Claude Code whose step stays open until the test lets it end (a file it waits on).
    claude: `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"working"}}}'
  while [ ! -e "${gate}" ]; do sleep 0.05; done
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`,
  });
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", name: "cc", runtime: "claude", access: { kind: "api", key: "k" }, home: "homes/cc", env: {} }] }));
  mkdirSync(join(data, "homes/cc"), { recursive: true });
  inWorkspace(data);
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", profile: "cc", workspace: ws }) });
    assert.equal(opened.status, 200, opened.body);
    const { key, thread: { id: thread } } = JSON.parse(opened.body);
    const early = eventStream(port, `/admin-api/events?live=${encodeURIComponent(key)}`);
    await early.next("the early stream's start", (f) => f.id !== null);
    assert.equal((await ask(port, `/admin-api/threads/${thread}/messages`, { body: JSON.stringify({ text: "hello" }) })).status, 200);
    await early.next("the step begun", (f) => f.event === "live" && JSON.parse(f.data).event?.kind === "start");
    // Come to follow it mid-step.
    const late = eventStream(port, `/admin-api/events?live=${encodeURIComponent(key)}`);
    try {
      const now = await late.next("what it is doing now", (f) => f.event === "live");
      const told = JSON.parse(now.data);
      assert.equal(told.type, "steps", now.data);
      assert.equal(told.key, key, now.data);
      assert.equal(told.steps.length, 1, now.data);
      assert.equal(told.steps[0].step, "text", now.data);
      writeFileSync(gate, "");
      const ended = await late.next("the step's end", (f) => f.event === "live" && JSON.parse(f.data).event?.kind === "end");
      assert.equal(JSON.parse(ended.data).event.id, told.steps[0].id, "the end of the step it was told of");
      await afterTurn(port, key, thread, late);
    } finally {
      late.close();
      early.close();
    }
  } finally {
    writeFileSync(gate, "");
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("R3: what goes to a sandbox carries the directory's links as links and an executable bit changed alone", { skip }, async () => {
  const root = fresh("sbx-push");
  const here = join(root, "here");
  const there = join(root, "there");
  mkdirSync(here);
  mkdirSync(there);
  writeFileSync(join(here, "a.txt"), "a\n");
  writeFileSync(join(here, "run.sh"), "#!/bin/sh\necho ran\n");
  chmodSync(join(here, "run.sh"), 0o644);
  symlinkSync("a.txt", join(here, "ln"));
  const run = async (script: string) => {
    const spec = { ssh: ["/bin/sh", "-c"], program: "/bin/sh", args: ["-c", script], cwd: there, ports: [], root: { path: root }, dirs: [], sync: [{ path: here, to: there, dir: true }] };
    const bridge = spawn(binary!, [bridgeScript, "host", JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(bridge);
    let out = "";
    bridge.stdout!.on("data", (d) => (out += d));
    bridge.stderr!.on("data", (d) => (out += d));
    const status = await new Promise<number | null>((resolve) => bridge.on("exit", (code) => resolve(code)));
    return { status, out };
  };
  const first = await run("readlink ln; test -x run.sh && echo exec || echo plain");
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /^a\.txt$/m, "the link went as a link");
  assert.match(first.out, /^plain$/m, first.out);
  assert.equal(lstatSync(join(there, "ln")).isSymbolicLink(), true);
  // Its mode alone changed here (chmod keeps the time): that goes too.
  chmodSync(join(here, "run.sh"), 0o755);
  const second = await run("test -x run.sh && echo exec || echo plain");
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /^exec$/m, second.out);
});
