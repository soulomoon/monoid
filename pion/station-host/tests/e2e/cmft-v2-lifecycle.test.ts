// Real-host CMFT v2 lifecycle parity (station/test/comma-cmft-v2.test.ts:488-644):
// 1. Mid-turn steer: in-place HTTP Bearer refresh (initializeCount stays 1) + system_instructions change triggers reopen.
// 2. Session archive closes & drops per-session MCP; next cmft.dispatch cold-restores & unarchives (archived_at -> NULL).
// 3. Interrupted wake (committed cloud_channel_inbound + pending delivery) + same-id replay wakes pending delivery cleanly.
// 4. Out-of-scope connect refuses cmft.dispatch before any DB persistence.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

type Json = any;

function wsText(text: string): Buffer {
  const p = Buffer.from(text, "utf8");
  if (p.length < 126) return Buffer.concat([Buffer.from([0x81, p.length]), p]);
  const h = Buffer.alloc(p.length < 65536 ? 4 : 10);
  h[0] = 0x81;
  if (p.length < 65536) { h[1] = 126; h.writeUInt16BE(p.length, 2); } else { h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}

function wsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const op = buf[off]! & 0x0f, masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f, hl = 2;
    if (len === 126) { if (off + 4 > buf.length) break; len = buf.readUInt16BE(off + 2); hl = 4; }
    else if (len === 127) { if (off + 10 > buf.length) break; len = Number(buf.readBigUInt64BE(off + 2)); hl = 10; }
    const ml = masked ? 4 : 0;
    if (off + hl + ml + len > buf.length) break;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = masked ? buf[off + hl + 4 + i]! ^ buf[off + hl + (i % 4)]! : buf[off + hl + i]!;
    frames.push({ op, payload });
    off += hl + ml + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

class FakeCommaLifecycle {
  server: Server;
  base = "";
  socket: Socket | null = null;
  socketClosed = false;
  frames: Json[] = [];
  replies = new Map<string, Json>();
  mcp: { headers: Json; body: Json }[] = [];
  seq = 0;
  constructor() {
    this.server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/mcp") return void res.writeHead(404).end();
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        this.mcp.push({ headers: req.headers, body });
        if (body.id === undefined) return void res.writeHead(202).end();
        const result =
          body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "comma", version: "1" } }
          : body.method === "tools/list" ? { tools: [{ name: "reply_to_user", description: "Reply via CFT", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
          : body.method === "tools/call" ? { content: [{ type: "text", text: `replied: ${body.params?.arguments?.text}` }] }
          : {};
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-life-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.socket = socket;
      this.socketClosed = false;
      socket.on("error", () => {});
      socket.on("end", () => { if (this.socket === socket) this.socketClosed = true; socket.end(); });
      socket.on("close", () => { if (this.socket === socket) this.socketClosed = true; });
      let buf = Buffer.from(head);
      socket.on("data", (chunk) => {
        const d = wsFrames(Buffer.concat([buf, chunk]));
        buf = d.rest;
        for (const fr of d.frames) {
          if (fr.op !== 1) continue;
          const f = JSON.parse(fr.payload.toString());
          this.frames.push(f);
          if (f.type === "request") socket.write(wsText(JSON.stringify({ id: f.id, type: "response", result: {} })));
          if (f.type === "response" || f.type === "error") this.replies.set(String(f.id), f);
        }
      });
      socket.write(wsText(JSON.stringify({ type: "connected", connector_run_id: "run_life", device_id: "dev_life", product: "cft" })));
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async request(method: string, params: Json): Promise<Json> {
    const id = `life-${++this.seq}`;
    this.socket!.write(wsText(JSON.stringify({ id, type: "request", method, params })));
    return await waitFor(`reply ${method}`, () => this.replies.get(id));
  }
  notices(method: string): Json[] {
    return this.frames.filter((f) => f.type === "notification" && f.method === method).map((f) => f.params);
  }
}

const GATED_AGENT = (logFile: string, started1File: string, release1File: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
if (!process.argv.includes("-p")) process.exit(0);
let cfg = "", sysPrompt = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfg = process.argv[i + 1];
  if (process.argv[i] === "--system-prompt" || process.argv[i] === "--append-system-prompt") sysPrompt = process.argv[i + 1];
  if (process.argv[i] === "--append-system-prompt-file" || process.argv[i] === "--system-prompt-file") sysPrompt = fs.readFileSync(process.argv[i + 1], "utf8");
}
function waitFile(target) {
  if (fs.existsSync(target)) return Promise.resolve();
  return new Promise((resolve) => {
    const dir = path.dirname(target);
    const base = path.basename(target);
    const w = fs.watch(dir, (_ev, name) => {
      if (name === base && fs.existsSync(target)) { w.close(); resolve(); }
    });
    if (fs.existsSync(target)) { w.close(); resolve(); }
  });
}
async function rpc(srv, auth, method, params) {
  const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return await r.json();
}
async function runTurn(srv, cftSrv, auth, prompt) {
  if (prompt.includes("Turn 1 gated")) {
    fs.writeFileSync(${JSON.stringify(started1File)}, String(process.pid));
    await waitFile(${JSON.stringify(release1File)});
  }
  const coreListed = (await rpc(srv, auth, "tools/list", {})).result;
  const cftListed = cftSrv ? (await rpc(cftSrv, auth, "tools/list", {})).result : { tools: [] };
  const names = [
    ...(coreListed && coreListed.tools ? coreListed.tools.map((t) => t.name) : []),
    ...(cftListed && cftListed.tools ? cftListed.tools.map((t) => "cft__" + t.name) : []),
  ];
  const replyCall = names.includes("cft__reply_to_user")
    ? await rpc(cftSrv || srv, auth, "tools/call", { name: cftSrv ? "reply_to_user" : "cft__reply_to_user", arguments: { text: "ok" } })
    : null;
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, prompt, sysPrompt, names, replyCall }) + "\\n");
  await rpc(srv, auth, "tools/call", { name: "chat_state", arguments: { kind: "all_done", done: "done" } });
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_life_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
}
async function main() {
  const c = cfg.trim().startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8"));
  const srv = c.mcpServers.stillfail;
  const cftSrv = c.mcpServers["sf-cft"] || null;
  const auth = String(srv.headers.Authorization || srv.headers.authorization).replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  if (!process.argv.includes("--input-format")) {
    await runTurn(srv, cftSrv, auth, process.argv.slice(2).join("\\n"));
    process.exit(0);
  }
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg && msg.type === "control_request") continue;
    await runTurn(srv, cftSrv, auth, line);
  }
  process.exit(0);
}
setTimeout(() => main().catch((e) => { console.error(e); process.exit(1); }), 20);
`;

async function stopHostAndRunners(host: ChildProcess, data: string) {
  if (host.exitCode === null && host.signalCode === null) {
    host.kill("SIGTERM");
    await new Promise((r) => host.once("exit", r));
  }
  const runners = join(data, "run", "runners");
  for (const f of existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []) {
    try {
      const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
      if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
      if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
    } catch {}
  }
}

test("CMFT v2 real-host lifecycle: mid-turn steer HTTP Bearer refresh & instructions restart, archive MCP drop & cold-restore unarchive, interrupted-wake replay, and out-of-scope refusal", { timeout: 120_000 }, async () => {
  const bin = resolve(process.env.STILLFAIL_MB_STATION_BIN || process.env.STILLFAIL_HOST_BIN || "/tmp/stillfail-station-host");
  assert.ok(existsSync(bin), `no host at ${bin}`);
  const dir = mkdtempSync(join(tmpdir(), "pion-cmft-lifecycle-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "bin");
  const logFile = join(dir, "turns.jsonl");
  const started1File = join(dir, "turn1-started");
  const release1File = join(dir, "turn1-release");
  for (const d of [join(data, "mesh"), join(data, "agent"), fakeBin, join(dir, "claude-home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(fakeBin, "claude"), GATED_AGENT(logFile, started1File, release1File));
  chmodSync(join(fakeBin, "claude"), 0o755);

  const comma = new FakeCommaLifecycle();
  await comma.start();
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ workspace: "ws_1", workspace_name: "Alpha", station: "st_1", name: "box-1", peers: [] }));
  const writeConfig = (connectWorkspace?: string) => {
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [{ id: "cc", runtime: "claude", runtimes: ["claude"], home: join(dir, "claude-home"), models: ["claude-opus-5-5"], enabled: true }],
      connects: [{
        id: "cm", kind: "comma", enabled: true,
        ...(connectWorkspace ? { workspace: connectWorkspace } : {}),
        bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["cc"] },
        comma: { server: comma.base, token: "salix_conn_life" },
      }],
    }));
  };
  writeConfig();

  const readTurns = (): Json[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const host = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  host.stderr!.on("data", (d) => { stderr += String(d); });

  try {
    await waitFor("connect metadata", () => comma.frames.some((f) => f.type === "metadata"), 20_000);
    const mcpPort = await waitFor("local http port", () => {
      const p = join(data, "run", "mcp.json");
      if (!existsSync(p)) return 0;
      try { return Number(JSON.parse(readFileSync(p, "utf8"))?.port || 0); } catch { return 0; }
    }, 15_000);

    const threadKey = "cmft:worker:proj-1:agent-1";
    const chatKey = `channel:c:cm:${threadKey}`;

    // 1. Mid-turn steer: dispatch msg-1 (gated mid-turn), then steer msg-2 with refreshed HTTP Bearer token
    //    (same URL -> initialize count MUST stay 1!) and updated system_instructions (MUST reopen runner for turn 2!).
    const r1 = await comma.request("cmft.dispatch", {
      id: "msg-1", thread_key: threadKey, title: "Worker 1", sender: "lin@example.com", text: "Turn 1 gated",
      context_rev: 10, system_instructions: "WORKER_INSTR_V1",
      metadata: { project_id: "proj-1", agent_id: "agent-1", cft_session_id: "cft-1", source_message_id: "src-1" },
      session_mcp: { cft: { type: "http", url: `${comma.base}/mcp`, auth: "bearer", token: "bearer_v1" } },
    });
    assert.deepEqual(r1.result, { ok: true, chat_key: chatKey });
    await waitFor("turn 1 actively running", () => existsSync(started1File), 20_000);
    assert.equal(comma.mcp.filter((m) => m.body.method === "initialize").length, 1, "initial HTTP MCP handshake count == 1");

    // Steer mid-turn with same URL + bearer_v2 + updated system_instructions (context_rev 20).
    // Because turn 1 is actively running, msg-2 is steered into turn 1 in-flight, HTTP Bearer refreshes in-place
    // (initializeCount stays 1), and cmft_reopen invalidates the warm runner signature so the next turn restarts!
    const r2 = await comma.request("cmft.dispatch", {
      id: "msg-2", thread_key: threadKey, text: "Turn 1 steered msg",
      context_rev: 20, system_instructions: "WORKER_INSTR_V2",
      metadata: { project_id: "proj-1", agent_id: "agent-1", cft_session_id: "cft-1", source_message_id: "src-2" },
      session_mcp: { cft: { type: "http", url: `${comma.base}/mcp`, auth: "bearer", token: "bearer_v2" } },
    });
    assert.deepEqual(r2.result, { ok: true, chat_key: chatKey });
    // Release turn 1 so it calls cft__reply_to_user (observing in-place refreshed bearer_v2 + batched source_message_ids!) and completes.
    writeFileSync(release1File, "go");

    await waitFor("turn 1 steered idle draft", () => comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length >= 1, 20_000);
    const turnsAfterSteer = await waitFor("turn 1 + steered message processed", () => (readTurns().length >= 2 ? readTurns() : null), 20_000);
    assert.equal(comma.mcp.filter((m) => m.body.method === "initialize").length, 1, "in-place HTTP Bearer refresh must NOT re-handshake (connectCount stays 1)");
    const toolCalls = comma.mcp.filter((m) => m.body.method === "tools/call");
    assert.ok(toolCalls.length >= 1, `expected >=1 tools/call, got ${toolCalls.length}`);
    assert.equal(toolCalls[0].headers.authorization, "Bearer bearer_v2", "mid-turn steer refreshes HTTP Bearer token in-place");
    assert.deepEqual(toolCalls[0].body.params?._meta?.source_message_ids, ["src-1", "src-2"], "mid-turn steer batches both source_message_ids into _meta");

    // Next turn after idle MUST restart the runner (new PID + WORKER_INSTR_V2) because cmft_reopen cleared warm signature.
    const turnsBeforeRestart = readTurns().length;
    const idleBeforeRestart = comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length;
    const r2b = await comma.request("cmft.dispatch", {
      id: "msg-2b", thread_key: threadKey, text: "Turn after instructions change",
      metadata: { project_id: "proj-1", agent_id: "agent-1", cft_session_id: "cft-1", source_message_id: "src-2b" },
    });
    assert.deepEqual(r2b.result, { ok: true, chat_key: chatKey });
    const turnsRestarted = await waitFor("restarted turn after instructions change", () => (readTurns().length > turnsBeforeRestart ? readTurns() : null), 30_000);
    const restartedTurn = turnsRestarted.at(-1)!;
    assert.notEqual(restartedTurn.pid, turnsAfterSteer[0].pid, "system_instructions change mid-turn must restart runner on next turn");
    assert.match(restartedTurn.sysPrompt, /WORKER_INSTR_V2/, "restarted runner receives updated system_instructions");
    assert.equal(comma.mcp.filter((m) => m.body.method === "initialize").length, 1, "restarted runner reuses live HTTP MCP connection (still 1 initialize)");
    await waitFor("restarted turn idle draft", () => comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length > idleBeforeRestart, 15_000);

    // 2. Archiving session closes & drops per-session MCP; next cmft.dispatch unarchives & cold-restores MCP!
    const getSessionState = () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 10000 });
      try { return db.prepare("SELECT token, archived_at FROM sessions WHERE key=?").get(chatKey) as { token: string; archived_at: number | null }; }
      finally { db.close(); }
    };
    const sessToken = getSessionState().token;
    const listMcpTools = async (): Promise<string[]> => {
      const resp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const j = (await resp.json()) as Json;
      return (j.result?.tools || []).map((t: Json) => t.name);
    };
    assert.ok((await listMcpTools()).includes("cft__reply_to_user"), "cft__reply_to_user mounted before archive");

    const archRes = await fetch(`http://127.0.0.1:${mcpPort}/admin-api/sessions/${encodeURIComponent(chatKey)}/archive`, { method: "POST" });
    assert.equal(archRes.status, 200, "archive route succeeds");
    assert.ok(getSessionState().archived_at !== null, "archived_at set on archive");
    assert.ok(!(await listMcpTools()).includes("cft__reply_to_user"), "archiving session closes & removes its per-session MCP server");

    // Cold-restore dispatch (omitting session_mcp proves hydration from persisted cloud_channel_sessions + unarchive!).
    const turnsBeforeRestore = readTurns().length;
    const idleBeforeRestore = comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length;
    const r3 = await comma.request("cmft.dispatch", {
      id: "msg-3", thread_key: threadKey, text: "Wake after archive",
      metadata: { project_id: "proj-1", agent_id: "agent-1", cft_session_id: "cft-1", source_message_id: "src-3" },
    });
    assert.deepEqual(r3.result, { ok: true, chat_key: chatKey });
    assert.equal(getSessionState().archived_at, null, "cmft.dispatch cold-restore must unarchive session");
    const turns3 = await waitFor("turn after unarchive", () => (readTurns().length > turnsBeforeRestore ? readTurns() : null), 30_000);
    assert.ok(turns3.at(-1)!.names.includes("cft__reply_to_user"), "cold-restored session re-mounts persisted session MCP");
    assert.equal(comma.mcp.filter((m) => m.body.method === "initialize").length, 2, "cold-restore after archive opens a fresh MCP handshake");
    await waitFor("cold-restore turn idle draft", () => comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length > idleBeforeRestore, 15_000);

    // 3. Interrupted wake + same-id replay (`cmft_wake_replayed` / `retryPending`):
    //    Commit cloud_channel_inbound + entries + undelivered delivery (delivered_at IS NULL) atomically, then replay same id.
    {
      const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 10000 });
      try {
        db.exec("BEGIN IMMEDIATE");
        const th = db.prepare("SELECT id FROM threads WHERE home=?").get(chatKey) as { id: number };
        const maxN = (db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread=?").get(th.id) as { n: number }).n + 1;
        const now = Date.now();
        db.prepare("INSERT INTO cloud_channel_inbound(id, chat_key, thread_key, metadata_json, prompt_text, at) VALUES(?, ?, ?, '{}', ?, ?)").run(
          "msg-wake-retry", chatKey, threadKey, "Wake after interrupted commit", now,
        );
        db.prepare("INSERT INTO entries(thread, n, ts, kind, author, author_kind, text, client, at) VALUES(?, ?, ?, 'message', 'channel:lin', 'person', ?, ?, ?)").run(
          th.id, maxN, "msg-wake-retry", "Wake after interrupted commit", "msg-wake-retry", now,
        );
        db.prepare("INSERT INTO deliveries(session, thread, n) VALUES(?, ?, ?)").run(chatKey, th.id, maxN);
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch {}
        throw e;
      } finally {
        db.close();
      }
    }
    const turnsBeforeReplay = readTurns().length;
    const idleBeforeReplay = comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length;
    const replay1 = await comma.request("cmft.dispatch", {
      id: "msg-wake-retry", thread_key: threadKey, text: "Wake after interrupted commit",
    });
    assert.deepEqual(replay1.result, { ok: true, chat_key: chatKey });
    const turns4 = await waitFor("turn woken by same-id replay", () => (readTurns().length > turnsBeforeReplay ? readTurns() : null), 30_000);
    assert.match(turns4.at(-1)!.prompt, /Wake after interrupted commit/);
    await waitFor("replay turn idle draft", () => comma.notices("cmft.draft").filter((d) => d.thread_key === threadKey && d.status === "idle").length > idleBeforeReplay, 15_000);
    {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 10000 });
      const pending = db.prepare("SELECT COUNT(*) n FROM deliveries WHERE session=? AND delivered_at IS NULL").get(chatKey) as { n: number };
      const inboundCount = db.prepare("SELECT COUNT(*) n FROM cloud_channel_inbound WHERE id='msg-wake-retry'").get() as { n: number };
      db.close();
      assert.equal(pending.n, 0, "pending delivery marked delivered after replay wake");
      assert.equal(inboundCount.n, 1, "replay wake does not duplicate cloud_channel_inbound");
    }
    // Replaying the same id once delivered is a pure no-op (no extra turn).
    const countAfterReplay = readTurns().length;
    const replay2 = await comma.request("cmft.dispatch", {
      id: "msg-wake-retry", thread_key: threadKey, text: "Wake after interrupted commit",
    });
    assert.deepEqual(replay2.result, { ok: true, chat_key: chatKey });
    assert.equal(readTurns().length, countAfterReplay);

    // 4. Out-of-scope workspace & out-of-scope connect refuse `cmft.dispatch` before persisting anything:
    // 4a. Foreign workspace_id on live connect -> deterministic error reply (`workspace mismatch`).
    const wsMismatch = await comma.request("cmft.dispatch", {
      id: "msg-oos-ws", thread_key: threadKey, workspace_id: "ws_other", text: "wrong workspace",
    });
    assert.equal(wsMismatch.type, "error", JSON.stringify(wsMismatch));
    assert.equal(wsMismatch.error, "workspace mismatch", JSON.stringify(wsMismatch));

    // 4b. Station leaves `ws_1` (connect goes out of scope): either host immediately returns `type: "error"`
    //     or supervisor closes this out-of-scope WS socket (TCP FIN -> "end" on Node upgraded half-open socket);
    //     in both cases `msg-oos` is refused and never persisted.
    const oosSock = comma.socket!;
    let oosSockClosed = oosSock.destroyed || oosSock.readableEnded;
    oosSock.once("end", () => { oosSockClosed = true; });
    oosSock.once("close", () => { oosSockClosed = true; });
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ workspace: "ws_other", workspace_name: "Other", station: "st_1", name: "box-1", peers: [] }));
    const oosId = `life-${++comma.seq}`;
    try { oosSock.write(wsText(JSON.stringify({ id: oosId, type: "request", method: "cmft.dispatch", params: { id: "msg-oos", thread_key: threadKey, text: "should fail out of scope" } }))); } catch {}
    const oosOutcome = await waitFor("out-of-scope error or socket close", () => {
      const rep = comma.replies.get(oosId);
      if (rep) return { kind: "reply", rep };
      if (oosSockClosed || oosSock.readableEnded || oosSock.destroyed) return { kind: "closed" };
      return null;
    }, 10_000);
    if (oosOutcome.kind === "reply") {
      assert.equal(oosOutcome.rep.type, "error", JSON.stringify(oosOutcome.rep));
    }
    {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 10000 });
      const n = (db.prepare("SELECT COUNT(*) n FROM cloud_channel_inbound WHERE id IN ('msg-oos', 'msg-oos-ws')").get() as { n: number }).n;
      db.close();
      assert.equal(n, 0, "out-of-scope cmft.dispatch must not persist inbound rows");
    }
  } finally {
    await stopHostAndRunners(host, data);
    comma.socket?.destroy();
    comma.server.closeAllConnections();
    comma.server.close();
    rmSync(dir, { recursive: true, force: true });
    if (stderr && process.env.DEBUG_CMFT_E2E) console.error(stderr);
  }
});
