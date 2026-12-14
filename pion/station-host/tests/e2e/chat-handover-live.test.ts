// Live multi-station E2E parity tests over real iroh mesh + fake Claude runner for:
// - chat-handover-usage (lines 190-250): UsageSyncWorker -> move.pion handover.usage -> recount_session_usage merge & recompute
// - chat-handover-opener (lines 39-107): all 4 FB-109 topologies with live iroh session.notice & Claude runner prompt delivery
// - chat-handover-told (lines 26-580): live move page `at`, `came_from` A->B->C->A, cross-station session_send/chat_read/session_history, and 409 moved
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { type AddressInfo, createServer as netServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";

const binary = mbStationBinary();
const runner = process.env.STILLFAIL_RUNNER ?? "";
const skip =
  binary === null
    ? "the station host binary is not built here"
    : process.platform === "win32"
      ? "launcher descriptors and fake runtime are Unix-only"
      : runner === "" || !existsSync(runner)
        ? "no stillfail-runner"
        : !existsSync("/usr/bin/curl")
          ? "no /usr/bin/curl for fake runtime"
          : false;

const dirs: string[] = [];
const base = process.platform === "darwin" ? realpathSync("/tmp") : realpathSync(tmpdir());
const fresh = (what: string) => {
  const dir = mkdtempSync(join(base, `sfhl-${what}-`));
  dirs.push(dir);
  return dir;
};
const children: ChildProcess[] = [];
const closers: (() => void)[] = [];

after(async () => {
  for (const c of closers.splice(0).reverse()) {
    try { c(); } catch {}
  }
  const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
  for (const c of left) c.kill("SIGKILL");
  await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
  for (const d of dirs) {
    const runners = join(d, "run", "runners");
    if (!existsSync(runners)) continue;
    for (const f of readdirSync(runners).filter((n) => n.endsWith(".json"))) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
      } catch {}
    }
  }
  if (process.env.STATION_KEEP !== "1") {
    for (const d of dirs) {
      try { chmodSync(d, 0o755); } catch {}
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
});

async function given<T>(
  what: string,
  look: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  detail: () => string | Promise<string> = () => "",
  ms = 25_000,
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await look();
      if (v !== null && v !== undefined && v !== false) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`never came: ${what}${last ? ` (${(last as Error).message})` : ""}; ${await detail()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const readJson = (p: string) => {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
};
const linesOf = (p: string): string[] => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l !== "") : []);

const TOOLS = ["sh", "ps", "mv", "cat", "curl", "sleep", "echo", "printf", "env", "git", "ls", "find", "sort", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "lsof", "pwd", "touch", "date"];

function toolsPath(scripts: Record<string, string>): string {
  const dir = fresh("path");
  const search = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  for (const t of TOOLS) {
    const found = search.map((d) => join(d, t)).find((p) => existsSync(p));
    if (found !== undefined && !found.includes("node")) symlinkSync(found, join(dir, t));
  }
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), script);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

const fakeClaude = `#!/bin/sh
next() { n=$(( $(/bin/cat "$FAKE_OUT/$1" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/$1"; }
post() {
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $tok" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"Handover chat","text":"'"$1"'","kind":"all_done","done":"replied '"$1"'"}}}' >> "$FAKE_OUT/posts.log"
  printf '\\n' >> "$FAKE_OUT/posts.log"
}
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
project=$(pwd -P | /usr/bin/sed 's/[^A-Za-z0-9]/-/g')
transcript="$CLAUDE_CONFIG_DIR/projects/$project/$sid.jsonl"
/bin/mkdir -p "$CLAUDE_CONFIG_DIR/projects/$project"
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
tok="$STILLFAIL_MCP_TOKEN"
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  next "n-$sid"
  printf '%s %s %s\\n' "$FAKE_STATION" "$tok" "$line" >> "$FAKE_OUT/prompts.log"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  at=$(/bin/date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '{"type":"assistant","timestamp":"%s","isSidechain":false,"sessionId":"%s","message":{"id":"%s-%s-%s","role":"assistant","content":[{"type":"text","text":"%s-trace-%s"}],"model":"claude-sonnet-4-5"}}\\n' "$at" "$sid" "$FAKE_STATION" "$sid" "$n" "$FAKE_STATION" "$n" >> "$transcript"
  post "$FAKE_STATION-reply-$n"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;

function stationDir(config: object): { data: string; app: string; id: string } {
  const data = fresh("data");
  const app = fresh("app");
  writeFileSync(join(app, "BUILD"), "9400\n");
  const made = spawnSync(binary!, ["id", "--data", data], { env: { PATH: fresh("empty"), HOME: data, TMPDIR: tmpdir() }, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const id = made.stdout.trim();
  writeFileSync(join(data, "config.json"), JSON.stringify(config));
  return { data, app, id };
}

const cloudJson = (data: string, o: { origin: string; id: string; name: string; peers: unknown[] }) => {
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
    origin: o.origin, station: o.id, workspace: "w1", workspace_name: "Team", name: o.name, relay_url: "", relay_urls: [], grant_keys: null, peers: o.peers, revocations: [],
  }));
};

async function plane(stateOf: (station: string) => object) {
  const sockets: WebSocket[] = [];
  const byStation = new Map<string, WebSocket>();
  const server = httpServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const id = String(req.headers["x-stillfail-station"] ?? "");
      sockets.push(ws);
      byStation.set(id, ws);
      ws.on("close", () => { if (byStation.get(id) === ws) byStation.delete(id); });
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(id) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const s of sockets) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const connected = (id: string) => byStation.get(id)?.readyState === 1;
  const pushAll = () => {
    for (const [id, ws] of byStation) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(id) }));
    }
  };
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, connected, pushAll };
}

type Launched = { child: ChildProcess; door: number; stop: () => Promise<void>; err: () => string; meshPort: () => number | null };

async function launch(data: string, app: string, env: Record<string, string>): Promise<Launched> {
  const listener = () => new Promise<Server>((resolve) => {
    const s = netServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcp, loop] = [await listener(), await listener()];
  const fd = (s: Server) => (s as any)._handle.fd as number;
  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
    env: {
      HOME: fresh("home"), TMPDIR: tmpdir(),
      STILLFAIL_RUNNER: runner, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_AGENT_NICE: "0", STILLFAIL_HELD_EVERY_MS: "200",
      ...env,
    },
  });
  children.push(child);
  mcp.close();
  loop.close();
  const said: any[] = [];
  const channel = (child.stdio as readonly unknown[])[5] as Socket;
  createInterface({ input: channel }).on("line", (line) => { try { said.push(JSON.parse(line)); } catch {} });
  let err = "";
  child.stdout!.on("data", (d) => (err += d));
  child.stderr!.on("data", (d) => (err += d));
  const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const tail = () => err.slice(-4000);
  const meshPort = (): number | null => {
    let port: number | null = null;
    for (const m of err.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)) port = Number(m[1]);
    return port;
  };
  await given("station ready", () => said.some((m) => m.ready === true), () => `said=${JSON.stringify(said)}; ${tail()}`);
  const door = (await given("agents door", () => said.find((m) => m.serving === "mcp"), tail)).port as number;
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    channel.write(`${JSON.stringify({ op: "stop" })}\n`);
    assert.equal(await ended, 0, tail());
  };
  return { child, door, stop, err: tail, meshPort };
}

type Answer = { status: number; text: string; json: any };

function http(port: number, path: string, o: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = text === "" ? null : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode!, text, json });
      });
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

async function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const r = await http(port, "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.error, undefined, r.text);
  return { text: r.json.result.content.map((c: any) => c.text ?? "").join("\n"), error: r.json.result.isError === true };
}

function readDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout = 5000;"); return f(db); } finally { db.close(); }
}

function writeDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"));
  try { db.exec("PRAGMA busy_timeout = 5000;"); return f(db); } finally { db.close(); }
}

const idle = (data: string, key: string) =>
  given(`${key} idle`, () => readDb(data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL").get(key) as { n: number }).n === 0));

const tokenOf = (data: string, key: string) =>
  readDb(data, (db) => (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token);

const homeThreadOf = (data: string, key: string) =>
  readDb(data, (db) => (db.prepare("SELECT id FROM threads WHERE home = ?").get(key) as { id: number } | undefined)?.id ?? null);

const CC = { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-handover-live" }, models: ["claude-opus-5-5"] };

async function startCluster(names: string[]) {
  const dirsList = names.map(() => stationDir({ language: "en", updateChannel: "beta", profiles: [CC], maxNudges: 0 }));
  let peers: { id: string; name: string; ips: string[] }[] = [];
  const nameById = new Map(dirsList.map((d, i) => [d.id, names[i]!]));
  const p = await plane((id) => ({ workspace: "w1", workspace_name: "Team", name: nameById.get(id) ?? id, peers }));
  for (let i = 0; i < names.length; i++) cloudJson(dirsList[i]!.data, { origin: p.origin, id: dirsList[i]!.id, name: names[i]!, peers });
  const out = fresh("out");
  const path = toolsPath({ claude: fakeClaude });
  const launched: Launched[] = [];
  for (let i = 0; i < names.length; i++) {
    launched.push(await launch(dirsList[i]!.data, dirsList[i]!.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: names[i]!, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" }));
  }
  const logs = () => launched.map((l, i) => `${names[i]}: ${l.err()}`).join("\n");
  const ports = await Promise.all(launched.map((l, i) => given(`${names[i]} mesh port`, () => l.meshPort(), logs)));
  peers = dirsList.map((d, i) => ({ id: d.id, name: names[i]!, ips: [`127.0.0.1:${ports[i]}`] }));
  for (const d of dirsList) await given("online", () => readJson(join(d.data, "run", "presence.json"))?.online === true && p.connected(d.id), logs);
  p.pushAll();
  const expected = new Map(peers.map((x) => [x.id, x.ips[0]!]));
  for (const d of dirsList) {
    await given("peers updated", () => {
      const ps = readJson(join(d.data, "mesh", "cloud.json"))?.peers;
      return Array.isArray(ps) && ps.length === names.length && ps.every((x: any) => Array.isArray(x.ips) && x.ips[0] === expected.get(x.id));
    }, logs);
  }
  const moveChat = async (fromIdx: number, toIdx: number, key: string) => {
    const from = launched[fromIdx]!;
    const toId = dirsList[toIdx]!.id;
    const page = async () => (await http(from.door, `/admin-api/move?to=${toId}`)).json;
    const item = (pg: any) => pg?.modules?.find((m: any) => m.id === "chats")?.items?.find((x: any) => x.id === key);
    await given(`movable ${key}`, async () => item(await page())?.state === "here", logs, 30_000);
    const was = (await page())?.last?.at ?? null;
    const r = await http(from.door, "/admin-api/move", { body: { to: toId, module: "chats", item: key, withNeeds: true } });
    assert.equal(r.status, 202, r.text);
    const last = await given(`moved ${key}`, async () => {
      const pg = await page();
      return pg?.moving === null && pg?.last != null && pg.last.at !== was ? pg.last : null;
    }, logs, 60_000);
    assert.equal(last.failed, null, JSON.stringify(last));
    return last;
  };
  const chatOn = async (idx: number, prompt = "hello") => {
    const st = launched[idx]!;
    const data = dirsList[idx]!.data;
    const made = await http(st.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "cc" } });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = (made.json.thread?.id ?? made.json.thread?.thread?.id) as number;
    const sent = await http(st.door, `/admin-api/threads/${thread}/messages`, { body: { text: prompt } });
    assert.ok(sent.status < 300, sent.text);
    await given(`reply on ${names[idx]}`, async () => {
      const r = await http(st.door, `/admin-api/threads/${thread}/entries`);
      return (r.json?.entries ?? []).some((e: any) => e.kind === "message" && String(e.text ?? "").includes(`${names[idx]}-reply-`));
    }, logs);
    await idle(data, key);
    return { key, thread, token: tokenOf(data, key) };
  };
  return { dirs: dirsList, launched, out, path, plane: p, peers, logs, moveChat, chatOn };
}

test("chat-handover-usage (190-250): live UsageSyncWorker + move.pion handover.usage + recount_session_usage merges destination calls and recomputes deleted session_usage", { skip, timeout: 180_000 }, async () => {
  const c = await startCluster(["alpha", "beta"]);
  const [a, b] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0]];
  const chat = await c.chatOn(0, "seed");
  await c.moveChat(0, 1, chat.key);
  const tidB = await given("chat on beta", () => homeThreadOf(b.data, chat.key), c.logs);

  // Simulate legacy handover without inline usage: remove out/*.json usage:true on A, seed a-1..a-3 on A and b-1..b-2 on B.
  const outDir = join(a.data, "replica", "handover", "out");
  if (existsSync(outDir)) for (const f of readdirSync(outDir)) rmSync(join(outDir, f), { force: true });
  rmSync(join(a.data, "replica", "handover", "usage-synced.json"), { force: true });
  const t0 = Date.now();
  writeDb(a.data, (db) => {
    db.prepare("DELETE FROM usage WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM usage_files WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key);
    const ins = db.prepare("INSERT INTO usage(id,session,thread,runtime,profile,model,input,output,cache_read,cache_write,cache_write_long,calls,context,at) VALUES(?,?,?,'claude','cc','claude-sonnet-4-5',?,?,0,0,0,1,?,?)");
    ins.run("a-1", chat.key, chat.thread, 100, 10, 1000, t0 + 1000);
    ins.run("a-2", chat.key, chat.thread, 200, 20, 2000, t0 + 2000);
    ins.run("a-3", chat.key, null, 300, 30, 3000, t0 + 3000);
    db.prepare("INSERT INTO usage_files(path,session,offset) VALUES(?,?,900)").run(join(a.data, "transcripts", "claude", "one.jsonl"), chat.key);
  });
  writeDb(b.data, (db) => {
    db.prepare("DELETE FROM usage WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM usage_files WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key);
    // Reset compact usage scope on B so it matches a clean legacy handover where no calls arrived inline.
    try { db.prepare("DELETE FROM usage_totals WHERE session = ?").run(chat.key); } catch {}
    try { db.prepare("DELETE FROM usage_minute_scope WHERE session = ?").run(chat.key); } catch {}
    const ins = db.prepare("INSERT INTO usage(id,session,thread,runtime,profile,model,input,output,cache_read,cache_write,cache_write_long,calls,context,at) VALUES(?,?,?,'claude','cc','claude-sonnet-4-5',?,?,0,0,0,1,?,?)");
    ins.run("b-1", chat.key, tidB, 1000, 100, 4000, t0 + 10000);
    ins.run("b-2", chat.key, tidB, 2000, 200, 5000, t0 + 11000);
    db.prepare("INSERT INTO usage_files(path,session,offset) VALUES(?,?,400)").run(join(b.data, "transcripts", "claude", "two.jsonl"), chat.key);
  });

  // Restart alpha so UsageSyncWorker runs on start and pushes handover.usage over real iroh to beta's move.pion handler.
  await c.launched[0]!.stop();
  c.launched[0] = await launch(a.data, a.app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const portA2 = await given("alpha2 mesh port", () => c.launched[0]!.meshPort(), c.logs);
  c.peers[0]!.ips = [`127.0.0.1:${portA2}`];
  await given("alpha2 online", () => readJson(join(a.data, "run", "presence.json"))?.online === true && c.plane.connected(a.id), c.logs);
  c.plane.pushAll();

  const keptOnB = () => readDb(b.data, (db) => {
    const r = db.prepare("SELECT usage FROM session_usage WHERE session = ?").get(chat.key) as { usage: string } | undefined;
    return r ? JSON.parse(r.usage) : null;
  });
  const merged = await given("recount_session_usage merged 5 calls on B", () => {
    const k = keptOnB();
    return k && k.modelCalls === 5 ? k : null;
  }, c.logs, 30_000);
  assert.equal(merged.modelCalls, 5, JSON.stringify(merged));
  assert.equal(merged.inputTokens, 3600, JSON.stringify(merged));
  assert.equal(merged.outputTokens, 360, JSON.stringify(merged));
  assert.equal(merged.contextTokens, 5000, JSON.stringify(merged));
  const idsB = readDb(b.data, (db) => (db.prepare("SELECT id FROM usage WHERE session = ? ORDER BY id").all(chat.key) as { id: string }[]).map((r) => r.id));
  assert.deepEqual(idsB, ["a-1", "a-2", "a-3", "b-1", "b-2"]);

  // Lose usage-synced.json on A and delete session_usage on B: restart A recomputes session_usage without doubling calls.
  await c.launched[0]!.stop();
  rmSync(join(a.data, "replica", "handover", "usage-synced.json"), { force: true });
  writeDb(b.data, (db) => db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key));
  assert.equal(keptOnB(), null);
  c.launched[0] = await launch(a.data, a.app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const portA3 = await given("alpha3 mesh port", () => c.launched[0]!.meshPort(), c.logs);
  c.peers[0]!.ips = [`127.0.0.1:${portA3}`];
  await given("alpha3 online", () => readJson(join(a.data, "run", "presence.json"))?.online === true && c.plane.connected(a.id), c.logs);
  c.plane.pushAll();

  const recomputed = await given("session_usage recomputed on B", () => keptOnB(), c.logs, 30_000);
  assert.equal(recomputed.modelCalls, 5, JSON.stringify(recomputed));
  assert.equal(recomputed.inputTokens, 3600, JSON.stringify(recomputed));
  assert.equal(recomputed.outputTokens, 360, JSON.stringify(recomputed));
  assert.equal(recomputed.contextTokens, 5000, JSON.stringify(recomputed));
  const idsB2 = readDb(b.data, (db) => (db.prepare("SELECT id FROM usage WHERE session = ? ORDER BY id").all(chat.key) as { id: string }[]).map((r) => r.id));
  assert.deepEqual(idsB2, ["a-1", "a-2", "a-3", "b-1", "b-2"], "no calls doubled on resync");
  for (const l of c.launched) await l.stop();
});

test("chat-handover-opener (39-107): all 4 FB-109 topologies deliver live session.notice to moved leader's Claude runner", { skip, timeout: 180_000 }, async () => {
  const c = await startCluster(["alpha", "beta", "gamma"]);
  const [a, b, g] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0], typeof c.dirs[0]];
  const promptsFor = (station: string, token: string) =>
    linesOf(join(c.out, "prompts.log")).filter((l) => l.startsWith(`${station} ${token} `)).join("\n");
  const linkLed = (fromData: string, fromId: string, parent: string, atData: string, atId: string, child: string) => {
    writeDb(atData, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,?,?,'drill','Drill',NULL,1,100)").run(child, fromId, parent));
    writeDb(fromData, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES(?,?,'',?,'drill','Drill',NULL,1,100)").run(atId, child, parent));
  };
  const runChildTurn = async (idx: number, child: { key: string; thread: number }, msg: string) => {
    const r = await http(c.launched[idx]!.door, `/admin-api/threads/${child.thread}/messages`, { body: { text: msg } });
    assert.ok(r.status < 300, r.text);
    await given("child turn done", () => readDb(c.dirs[idx]!.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text = ?").get(child.thread, msg) as { n: number }).n > 0), c.logs);
    await idle(c.dirs[idx]!.data, child.key);
  };
  const noStationNotice = (data: string, thread: number) => {
    const notes = readDb(data, (db) => (db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'station'").all(thread) as { text: string }[]).map((r) => r.text));
    assert.deepEqual(notes, [], `unexpected station notices: ${JSON.stringify(notes)}`);
  };

  // Topology 1 & 2: leader on A leads child on B; leader moves A -> B; child ends turn (and again with stale parent_station=A).
  const p1 = await c.chatOn(0, "p1 init");
  const c1 = await c.chatOn(1, "c1 init");
  linkLed(a.data, a.id, p1.key, b.data, b.id, c1.key);
  await c.moveChat(0, 1, p1.key);
  await runChildTurn(1, c1, "drill-1");
  await given("p1 told on beta (topology 1)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("beta", p1.token)), c.logs);
  await idle(b.data, p1.key);
  noStationNotice(b.data, c1.thread);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { parent_station: string }).parent_station), "");
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { state: string }).state), "all_done");

  // Topology 2: pre-FB-109 stale parent_station = A on B -> A redirects B -> delivered locally on B.
  const toldCount = (station: string, token: string) =>
    linesOf(join(c.out, "prompts.log")).filter((l) => l.startsWith(`${station} ${token} `) && /The chat you lead, .+?ended its turn all_done/s.test(l)).length;
  assert.equal(toldCount("beta", p1.token), 1, "topology 1 delivered exactly once before topology 2");
  writeDb(b.data, (db) => db.prepare("UPDATE opened_chats SET parent_station = ? WHERE child_station = '' AND child = ?").run(a.id, c1.key));
  await runChildTurn(1, c1, "drill-2");
  await given("p1 told a second time on beta (topology 2)", () => toldCount("beta", p1.token) >= 2, c.logs);
  await given("c1 parent_station healed to '' (topology 2)", () => readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { parent_station: string }).parent_station === ""), c.logs);
  await idle(b.data, p1.key);
  noStationNotice(b.data, c1.thread);

  // Topology 3: parent & child both on A -> parent moves A -> B -> child on A tells parent on B over iroh mesh.
  const p3 = await c.chatOn(0, "p3 init");
  const c3 = await c.chatOn(0, "c3 init");
  writeDb(a.data, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,'',?,'drill','Drill',NULL,1,100)").run(c3.key, p3.key));
  await c.moveChat(0, 1, p3.key);
  await runChildTurn(0, c3, "drill-3");
  await given("p3 told on beta (topology 3)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("beta", p3.token)), c.logs);
  await idle(b.data, p3.key);
  noStationNotice(a.data, c3.thread);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c3.key) as { parent_station: string }).parent_station), b.id);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = ? AND child = ?").get(a.id, c3.key) as { state: string }).state), "all_done");

  // Topology 4: parent on A leads child on B -> parent moves A -> C -> A redirects B -> C, parent on C receives toldTo.
  const p4 = await c.chatOn(0, "p4 init");
  const c4 = await c.chatOn(1, "c4 init");
  linkLed(a.data, a.id, p4.key, b.data, b.id, c4.key);
  await c.moveChat(0, 2, p4.key);
  await runChildTurn(1, c4, "drill-4");
  await given("p4 told on gamma (topology 4)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("gamma", p4.token)), c.logs);
  await idle(g.data, p4.key);
  noStationNotice(b.data, c4.thread);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c4.key) as { parent_station: string }).parent_station), g.id);
  assert.equal(readDb(g.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = ? AND child = ?").get(b.id, c4.key) as { state: string }).state), "all_done");

  for (const l of c.launched) await l.stop();
});

test("chat-handover-told (live HTTP + mesh): move page `at`, `came_from` A->B->C->A, and cross-station session_send/chat_read/session_history", { skip, timeout: 180_000 }, async () => {
  const c = await startCluster(["alpha", "beta", "gamma"]);
  const [a, b, g] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0], typeof c.dirs[0]];
  const stay = await c.chatOn(0, "stay");
  const mover = await c.chatOn(0, "mover");
  const atC = await c.chatOn(0, "at-c");

  // Move atC to gamma: GET /move?to=beta shows at="gamma"; GET /move?to=gamma has no `at`; GET /move (no to) works.
  await c.moveChat(0, 2, atC.key);
  const pgB = (await http(c.launched[0]!.door, `/admin-api/move?to=${b.id}`)).json;
  const rowAtCOnB = pgB.modules.find((m: any) => m.id === "chats").items.find((x: any) => x.id === atC.key);
  assert.equal(rowAtCOnB.at, "gamma", JSON.stringify(rowAtCOnB));
  const pgG = (await http(c.launched[0]!.door, `/admin-api/move?to=${g.id}`)).json;
  const rowAtCOnG = pgG.modules.find((m: any) => m.id === "chats").items.find((x: any) => x.id === atC.key);
  assert.equal("at" in rowAtCOnG, false, JSON.stringify(rowAtCOnG));
  assert.equal((await http(c.launched[0]!.door, "/admin-api/move")).status, 200);

  // Move mover A -> B and verify came_from + 409 moved on stale A.
  const firstSend = await http(c.launched[0]!.door, `/admin-api/threads/${mover.thread}/messages`, {
    body: { text: "only once" },
  });
  assert.equal(firstSend.status, 200, firstSend.text);
  await idle(a.data, mover.key);

  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), null);
  await c.moveChat(0, 1, mover.key);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), a.id);

  const there = await given("mover thread on B", () => homeThreadOf(b.data, mover.key), c.logs);
  const onceCount = readDb(b.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text = 'only once'").get(there) as { n: number }).n);
  assert.equal(onceCount, 1);

  const staleA = await http(c.launched[0]!.door, `/admin-api/threads/${mover.thread}/messages`, {
    body: { text: "stale on A" },
  });
  assert.equal(staleA.status, 409, staleA.text);
  assert.equal(staleA.json?.moved?.station, b.id);

  // Cross-station session_send, chat_read, session_history from `stay` on A to `mover` on B.
  const sent = await tool(c.launched[0]!.door, stay.token, "session_send", { to: mover.key, text: "where are you now?" });
  assert.equal(sent.error, false, sent.text);
  await given("session_send delivered to mover on B", () =>
    linesOf(join(c.out, "prompts.log")).some((l) => l.startsWith(`beta ${mover.token} `) && l.includes("where are you now?")), c.logs);
  await idle(b.data, mover.key);

  const rd = await tool(c.launched[0]!.door, stay.token, "chat_read", { chat: mover.key });
  assert.equal(rd.error, false, rd.text);
  assert.ok(rd.text.includes("beta-reply-"), rd.text);

  const hist = await tool(c.launched[0]!.door, stay.token, "session_history", { chat: mover.key });
  assert.equal(hist.error, false, hist.text);
  assert.ok(hist.text.includes("beta-trace-"), hist.text);

  // Continue chain B -> C -> A and verify came_from + handed_over cleared + live message delivery back on A.
  await c.moveChat(1, 2, mover.key);
  assert.equal(readDb(g.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), b.id);
  await c.moveChat(2, 0, mover.key);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), null);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM handed_over WHERE session = ?").get(mover.key) as { n: number }).n), 0);
  const backThread = await given("mover thread back on A", () => homeThreadOf(a.data, mover.key), c.logs);
  const alphaBefore = readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text LIKE 'alpha-reply-%'").get(backThread) as { n: number }).n);
  const backSend = await http(c.launched[0]!.door, `/admin-api/threads/${backThread}/messages`, {
    body: { text: "back on A" },
  });
  assert.ok(backSend.status < 300, backSend.text);
  await given("alpha replied after triangular return", () =>
    readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text LIKE 'alpha-reply-%'").get(backThread) as { n: number }).n > alphaBefore), c.logs);
  await idle(a.data, mover.key);

  for (const l of c.launched) await l.stop();
});
