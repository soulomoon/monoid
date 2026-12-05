// Black-box E2E parity suite for the pure-Pion Comma real-time WS Worker against
// the real `stillfail-station-host` ELF, using exact Node `station/src/comma` wire fixtures.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

function tarZstdSingle(name: string, body: Buffer): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8"); h.write("0000644\0", 100, "ascii"); h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii"); h.write(body.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii"); h.fill(0x20, 148, 156); h[156] = 0x30; h.write("ustar\0" + "00", 257, "ascii");
  let s = 0; for (let i = 0; i < 512; i++) s += h[i];
  h.write(s.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return zstdCompressSync(Buffer.concat([h, body, Buffer.alloc(((512 - (body.length % 512)) % 512) + 1024)]));
}

type Json = any;

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload]);
  if (len < 65536) {
    const hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function decodeWsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const op = buf[off]! & 0x0f, masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f, hdrLen = 2;
    if (len === 126) { if (off + 4 > buf.length) break; len = buf.readUInt16BE(off + 2); hdrLen = 4; }
    else if (len === 127) { if (off + 10 > buf.length) break; len = Number(buf.readBigUInt64BE(off + 2)); hdrLen = 10; }
    const maskLen = masked ? 4 : 0;
    if (off + hdrLen + maskLen + len > buf.length) break;
    const payload = Buffer.alloc(len);
    if (masked) {
      const mask = buf.subarray(off + hdrLen, off + hdrLen + 4);
      for (let i = 0; i < len; i++) payload[i] = buf[off + hdrLen + 4 + i]! ^ mask[i % 4]!;
    } else buf.copy(payload, 0, off + hdrLen, off + hdrLen + len);
    frames.push({ op, payload });
    off += hdrLen + maskLen + len;
  }
  return { frames, rest: buf.subarray(off) };
}

function threadTsOf(task: string): string {
  const h = createHash("sha256").update(task).digest();
  return `${h.readUInt32BE(0)}.${String(h.readUInt32BE(4) % 1_000_000).padStart(6, "0")}`;
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

class FakeCommaServer {
  readonly server: Server;
  base = "";
  socket: Socket | null = null;
  private allSockets = new Set<Socket>();
  connectCount = 0;
  requiredToken = "";
  rejected401Count = 0;
  auth = "";
  dialUrl = "";
  userAgent = "";
  frames: Json[] = [];
  asked: Json[] = [];
  connectedFrame: Json = {
    type: "connected",
    connector_run_id: "run_1",
    device_id: "dev_1",
    owner_user_id: null,
    product: "cft",
    tenant_name: "Acme Org",
    group_name: "Core Swarm",
  };
  answer: (req: Json) => Json | Promise<Json> = () => ({});
  private replies = new Map<string, Json>();
  private reqSeq = 0;

  constructor() {
    this.server = createServer((_req, res) => res.writeHead(404).end());
    this.server.on("upgrade", (req, socket, head) => {
      this.auth = String(req.headers.authorization ?? "");
      if (this.requiredToken && this.auth !== `Bearer ${this.requiredToken}`) {
        this.rejected401Count++;
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      this.dialUrl = String(req.url ?? "");
      this.userAgent = String(req.headers["user-agent"] ?? "");
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      this.connectCount++;
      this.socket = socket;
      this.allSockets.add(socket);
      let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      socket.on("end", () => {
        socket.end();
      });
      // (the station closing a socket while an answer is on its way resets it: that answer is lost as Comma's would be)
      socket.on("error", () => {});
      socket.on("close", () => {
        this.allSockets.delete(socket);
        if (this.socket === socket) this.socket = null;
      });
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const dec = decodeWsFrames(buf);
        buf = dec.rest;
        for (const fr of dec.frames) {
          if (fr.op === 8) { socket.end(); return; }
          if (fr.op !== 1) continue;
          const f = JSON.parse(fr.payload.toString("utf8"));
          this.frames.push(f);
          if (f.type === "request") {
            this.asked.push(f);
            // (the indexes held as sent, as Comma holds them: stats.ts `heldFrom`)
            const answered = f.method === "stats.index" || f.method === "task.index" ? { epoch: f.params?.epoch ?? null, through: f.params?.through ?? 0 } : this.answer(f);
            void Promise.resolve(answered).then(
              (result) => { if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify({ id: f.id, type: "response", result }))); },
              (err) => { if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify({ id: f.id, type: "error", error: (err as Error).message }))); },
            );
          } else if (f.type === "response" || f.type === "error") {
            this.replies.set(String(f.id), f);
          }
        }
      });
      socket.write(encodeWsText(JSON.stringify(this.connectedFrame)));
    });
  }

  static async start(): Promise<FakeCommaServer> {
    const fake = new FakeCommaServer();
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
    fake.base = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    return fake;
  }

  sendJson(obj: Json) {
    assert.ok(this.socket, "expected open Comma socket");
    this.socket.write(encodeWsText(JSON.stringify(obj)));
  }

  async request(method: string, params: Json): Promise<Json> {
    const id = `req-${++this.reqSeq}`;
    this.sendJson({ id, type: "request", method, params });
    return await waitFor(`reply ${method}`, () => this.replies.get(id));
  }

  posts(): Json[] {
    return this.asked.filter((f) => f.method === "task.post").map((f) => f.params);
  }

  async close() {
    for (const s of this.allSockets) s.destroy();
    this.allSockets.clear();
    this.socket?.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

async function startHost(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; adminPort: number; mcpPort: number; stderr: () => string }> {
  let errBuf = "";
  const child = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (d) => { errBuf += String(d); });
  const ports = await waitFor("ports.json + mcp.json", () => {
    const p1 = join(data, "run", "ports.json");
    const p2 = join(data, "run", "mcp.json");
    if (!existsSync(p1) || !existsSync(p2)) return null;
    const j1 = JSON.parse(readFileSync(p1, "utf8"));
    const j2 = JSON.parse(readFileSync(p2, "utf8"));
    return j1.admin && j2.port ? { adminPort: j1.admin as number, mcpPort: j2.port as number } : null;
  });
  return { child, ...ports, stderr: () => errBuf };
}

async function stopHost(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((r) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 5000);
    child.once("exit", () => { clearTimeout(t); r(); });
  });
}

async function mcpCall(mcpPort: number, token: string, name: string, args: Json): Promise<Json> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return await res.json();
}

test("Comma WS Worker full Node parity on real Pion ELF (handshake, cursors, memory/links, files, leave/reinvite, router, declared, workspace exit/switch, stale reconnect)", async () => {
  const bin = resolve(
    process.env.STILLFAIL_MB_STATION_BIN ||
      process.env.STILLFAIL_HOST_BIN ||
      "/tmp/stillfail-station-host-comma-test",
  );
  assert.ok(existsSync(bin), `STILLFAIL_MB_STATION_BIN / STILLFAIL_HOST_BIN not found at ${bin}`);

  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pion-comma-e2e-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "fakebin");
  const claudeHome = join(dir, "claude-home");
  const codexHome = join(dir, "codex-home");
  const capturedArgsFile = join(dir, "captured-claude-args.json");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "agent", "skills", "machines"), { recursive: true });
  mkdirSync(join(data, "agent", "skills", "people"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  // Host memory & machine memory (must stay visible read-only); person memory (must be skipped in Comma Task).
  writeFileSync(join(data, "agent", "MEMORY.md"), "# host\n- HOST_SAFETY_RULE\n");
  writeFileSync(join(data, "agent", "skills", "machines", "box-1.md"), "HOST_MACHINE_MEM\n");
  writeFileSync(join(data, "agent", "skills", "people", "ada@example.test.md"), "HOST_PERSON_MEM\n");

  // Scripted fake `claude` CLI: captures argv (including --append-system-prompt), posts a done reply via MCP, and exits 0.
  const fakeClaude = join(fakeBin, "claude");
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
// (a turn's argv alone: the station's own probes, \`claude auth status\`, run it too)
if (process.argv.includes("-p")) fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)));
// Read one line from stdin and emit a minimal Claude stream-json result after calling chat_state all_done if MCP config exists.
let cfgPath = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfgPath = process.argv[i + 1];
}
async function main() {
  if (cfgPath) {
    const cfg = cfgPath.trim().startsWith("{") ? JSON.parse(cfgPath) : (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null);
    const srv = cfg && cfg.mcpServers && cfg.mcpServers.stillfail;
    let authHdr = srv && srv.headers && (srv.headers.Authorization || srv.headers.authorization);
    if (typeof authHdr === "string") {
      authHdr = authHdr.replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
    }
    if (srv && srv.url && authHdr) {
      await fetch(srv.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHdr },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 99, method: "tools/call",
          params: { name: "chat_state", arguments: { kind: "all_done", done: "Turn finished cleanly" } },
        }),
      }).catch(() => {});
    }
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
  process.exit(0);
}
setTimeout(main, 120);
`,
  );
  chmodSync(fakeClaude, 0o755);

  const fake = await FakeCommaServer.start();
  let seq = 10;
  let forceMissingSeq = false;
  let fetchedPostedFile = "";
  const inboundFileBytes = Buffer.from("hello-comma", "utf8");
  const fileRequests: Json[] = [];

  fake.answer = async (req) => {
    if (req.method === "task.post") {
      if (forceMissingSeq) return {};
      if (Array.isArray(req.params?.files) && req.params.files.length > 0) {
        const pf = await fake.request("task.posted_file", {
          task: req.params.task,
          key: req.params.key,
          index: 0,
          offset: 0,
        });
        fetchedPostedFile = Buffer.from(String(pf.result?.data ?? ""), "base64").toString("utf8");
      }
      return { seq: ++seq };
    }
    if (req.method === "task.file") {
      fileRequests.push(req.params);
      const off = Number(req.params?.offset ?? 0);
      const chunk = inboundFileBytes.subarray(off, off + 5);
      return {
        name: "spec.txt",
        size: inboundFileBytes.length,
        offset: off,
        data: chunk.toString("base64"),
      };
    }
    return {};
  };

  // Seed cloud.json with home workspace ws_1 + joined workspace ws_2
  const writeCloud = (obj: Json) => writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify(obj));
  writeCloud({
    workspace: "ws_1",
    workspace_name: "Alpha",
    workspace_emoji: "🚀",
    station: "st_1",
    name: "box-1",
    peers: [{ id: "st_2", name: "peer-2" }],
    joined: [{ workspace: "ws_2", workspace_name: "Beta", name: "box-1", peers: [] }],
  });

  // Seed config.json: connect server has a subpath (/subpath/) to verify P2-2 root /v1/connect stripping,
  // and bind.runtime = "codex" to verify P1-8 omitted-runtime fallback.
  const writeConfig = (connectWs?: string) =>
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        profiles: [
          { id: "cc", runtime: "claude", home: claudeHome, models: ["claude-sonnet-4-5"], enabled: true },
          { id: "cx", runtime: "codex", home: codexHome, models: ["gpt-6-astra"], enabled: true },
        ],
        connects: [
          {
            id: "cm",
            kind: "comma",
            enabled: true,
            ...(connectWs ? { workspace: connectWs } : {}),
            bind: { runtime: "codex", profile: "cx" },
            comma: { server: `${fake.base}/subpath/ignored/`, token: "salix_conn_test123" },
            createdBy: { id: "  Ada@Example.Test ", name: "Ada" },
          },
        ],
      }),
    );
  writeConfig();

  // Seed Node-format comma-tasks.json with unknown extraField to test P1-3 preservation across restarts.
  const preTask = "cnv_pre";
  const preTs = threadTsOf(preTask);
  writeFileSync(
    join(data, "comma-tasks.json"),
    JSON.stringify({
      cm: {
        [preTask]: {
          task: preTask,
          threadTs: preTs,
          start: {
            requester: "u_pre",
            title: "Pre Task",
            runtime: "claude",
            model: "claude-sonnet-4-5",
            memory: { mode: "comma", content: "Pre Node Memory" },
            extraStart: "keep_start",
          },
          fetched: 7,
          answered: 5,
          links: { web: "https://app.comma.surf/#/t/pre", app: "comma://task?t=pre" },
          extraField: "keep_me",
        },
      },
    }),
  );

  let host = await startHost(bin, data, {
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    STILLFAIL_VERSION: "1.2.3-test",
  });

  try {
    // 1. Handshake, real host info, stripped URL subpath, CFT identity persistence, and capabilities.stillfail_workspace object (P1-7, P2-2)
    await waitFor("task.hello", () => fake.asked.some((f) => f.method === "task.hello"));
    assert.equal(fake.auth, "Bearer salix_conn_test123");
    assert.ok(fake.dialUrl.startsWith("/v1/connect?"), `expected root /v1/connect, got ${fake.dialUrl}`);
    assert.equal(fake.userAgent, "stillfail-station/1.2.3-test");
    const dialParams = new URL(`http://x${fake.dialUrl}`).searchParams;
    assert.equal(dialParams.get("stillfail_workspace"), "ws_1");
    assert.equal(dialParams.get("os"), platform());
    assert.equal(dialParams.get("arch"), arch());

    const meta = fake.frames.find((f) => f.type === "metadata");
    assert.equal(meta.capabilities.tasks, 2);
    assert.equal(meta.capabilities.comma_memory, 2);
    assert.equal(meta.capabilities.task_say_cas, 1);
    assert.equal(meta.capabilities.task_read_file, 1);
    assert.equal(meta.capabilities.stillfail_owner_email, "ada@example.test");
    assert.deepEqual(meta.capabilities.stillfail_workspace, {
      id: "ws_1",
      name: "Alpha",
      station: "box-1",
      emoji: "🚀",
      stations: [
        { id: "st_2", name: "peer-2" },
        { id: "st_1", name: "box-1" },
      ],
    });
    assert.equal(meta.system_info.os, platform());
    assert.equal(meta.system_info.arch, arch());

    // P0: Legacy unscoped Node task without a verified SQLite session MUST NOT wildcard-announce in task.hello
    const hello = fake.asked.find((f) => f.method === "task.hello");
    assert.deepEqual(hello.params.tasks, []);

    // Verify CFT identity persisted to config.json and exposed in /admin-api/overview
    await waitFor("CFT persisted in config.json", () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      return cfg.connects[0].comma.product === "cft";
    });
    const ov = await (await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`)).json();
    const cmOv = ov.connects.find((c: Json) => c.id === "cm");
    assert.equal(cmOv.name, "Comma for Teams");
    assert.equal(cmOv.team, "Acme Org / Core Swarm");
    assert.equal(cmOv.comma.product, "cft");
    assert.equal(cmOv.comma.token, "••••t123");

    // Heartbeat echoed
    fake.sendJson({ type: "heartbeat" });
    await waitFor("heartbeat echo", () => fake.frames.some((f) => f.type === "heartbeat"));

    // Owner activity pushes updated metadata on the same open socket without reconnecting (P1-7)
    const sockCountBeforeActivity = fake.connectCount;
    await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/chats`);
    await waitFor("owner_active_at metadata push", () =>
      fake.frames.filter((f) => f.type === "metadata").some((f) => typeof f.capabilities?.stillfail_owner_active_at === "number"),
    );
    assert.equal(fake.connectCount, sockCountBeforeActivity, "metadata push stayed on same socket");

    // 2. task.invite: explicit runtime, unconfigured runtime refusal, replace refusal, active duplicate preservation, omitted-runtime bind fallback (P1-8)
    const inv1 = await fake.request("task.invite", {
      task: "cnv_1",
      start: { requester: "u_ada", title: "Login Bug", runtime: "claude", model: "claude-sonnet-4-5", memory: { mode: "comma", content: "Comma fact A" } },
      links: { web: "https://app.comma.surf/#/t/1", app: "comma://task?t=1" },
    });
    const ts1 = threadTsOf("cnv_1");
    const key1 = `cm:TASK:${ts1}`;
    assert.deepEqual(inv1.result, { session: key1, thread: `TASK/${ts1}` });

    const invBadRt = await fake.request("task.invite", { task: "cnv_bad", start: { requester: "u_ada", runtime: "dsh" } });
    assert.equal(invBadRt.type, "error");
    assert.match(invBadRt.error, /dsh/);

    const invReplace = await fake.request("task.invite", { task: "cnv_1", replace: true, start: { requester: "u_ada" } });
    assert.equal(invReplace.type, "error");

    // Duplicate invite on active task preserves original start (runtime=claude)
    await fake.request("task.invite", {
      task: "cnv_1",
      answered: 99,
      start: { requester: "u_other", title: "Hijack", runtime: "codex" },
    });
    const persistedAfterDup = JSON.parse(readFileSync(join(data, "comma-tasks.json"), "utf8"));
    assert.equal(persistedAfterDup.cm.cnv_1.start.runtime, "claude");
    assert.equal(persistedAfterDup.cm.cnv_1.answered, 0);
    assert.equal(persistedAfterDup.cm[preTask].extraField, "keep_me", "unknown field preserved on unrelated task");

    // Invite without runtime uses connect bind.runtime ("codex")
    const invBind = await fake.request("task.invite", { task: "cnv_bind", start: { requester: "u_ada", title: "Bind Test" } });
    const tsBind = threadTsOf("cnv_bind");
    const keyBind = `cm:TASK:${tsBind}`;
    assert.deepEqual(invBind.result, { session: keyBind, thread: `TASK/${tsBind}` });
    await fake.request("task.put", {
      task: "cnv_bind",
      through: 1,
      messages: [{ seq: 1, author: { kind: "person", id: "u_ada" }, text: "hi codex" }],
    });

    // 3. task.put cursor semantics (P1-2) + inbound message + real runner turn (P1-3 memory overlay + P2-3 declared)
    const put1 = await fake.request("task.put", {
      task: "cnv_1",
      through: 2,
      messages: [
        { seq: 1, author: { kind: "agent", id: "router", name: "Router" }, text: "请看下登录页" },
        { seq: 2, author: { kind: "person", id: "u_ada", name: "Ada" }, text: "顺便截个图", id: "msg_f1", files: [{ index: 0, name: "spec.txt", size: inboundFileBytes.length }] },
      ],
    });
    assert.deepEqual(put1.result, { through: 2 });

    // Empty page with through=42 advances fetched to 42; page without through keeps 42 and returns through=null
    const putEmpty = await fake.request("task.put", { task: "cnv_1", through: 42, messages: [] });
    assert.deepEqual(putEmpty.result, { through: 42 });
    const putNoThrough = await fake.request("task.put", {
      task: "cnv_1",
      messages: [{ seq: 50, author: { kind: "person", id: "u_ada" }, text: "no through" }],
    });
    assert.deepEqual(putNoThrough.result, { through: null });
    const tasksAfterPut = JSON.parse(readFileSync(join(data, "comma-tasks.json"), "utf8"));
    assert.equal(tasksAfterPut.cm.cnv_1.fetched, 42);

    // Wait for fake claude runner to run, verify P1-3 read-only Comma memory overlay AND P2-3 real turn end `declared: "all_done"`!
    await waitFor("fake claude captured args", () => existsSync(capturedArgsFile));
    const claudeArgv = JSON.parse(readFileSync(capturedArgsFile, "utf8")) as string[];
    const promptFileIdx = claudeArgv.indexOf("--append-system-prompt-file");
    const promptInlineIdx = claudeArgv.indexOf("--append-system-prompt");
    assert.ok(promptFileIdx >= 0 || promptInlineIdx >= 0, `expected --append-system-prompt(-file) in ${JSON.stringify(claudeArgv)}`);
    const instr = promptFileIdx >= 0 ? readFileSync(claudeArgv[promptFileIdx + 1]!, "utf8") : (claudeArgv[promptInlineIdx + 1] ?? "");
    assert.ok(instr.includes("HOST_SAFETY_RULE"), "host MEMORY.md present");
    assert.ok(instr.includes("HOST_MACHINE_MEM"), "<station-memory> present");
    assert.ok(!instr.includes("HOST_PERSON_MEM"), "<person-memory> skipped in Comma Task");
    assert.ok(instr.includes("<comma-memory>\nComma fact A\n</comma-memory>"), "<comma-memory> injected");
    assert.ok(instr.includes("strictly read-only in a Comma Task"), "read-only Comma rule present");
    assert.ok(!instr.includes("Route memory into four layers"), "four-layer write rules omitted");

    await waitFor("declared all_done from real turn end", () =>
      fake.posts().some((p) => p.task === "cnv_1" && p.declared === "all_done"),
      4000,
    ).catch((e) => {
      const dbgDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      let tsRows;
      try { tsRows = dbgDb.prepare("SELECT * FROM turns").all(); } finally { dbgDb.close(); }
      throw new Error(`${e.message}\nposts=${JSON.stringify(fake.posts())}\nturns=${JSON.stringify(tsRows)}\nstderr=${host.stderr()}`);
    });

    // Verify SQLite state: codex bind respected, links saved on threads, session token fetched
    const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
    const bindRow = db.prepare("SELECT runtime, profile FROM sessions WHERE key=?").get(keyBind) as any;
    assert.equal(bindRow.runtime, "codex");
    assert.equal(bindRow.profile, "cx");

    const sessRow = db.prepare("SELECT token, workspace FROM sessions WHERE key=?").get(key1) as any;
    const thRow = db.prepare("SELECT id, links FROM threads WHERE surface='comma:cm' AND channel='TASK' AND thread_ts=?").get(ts1) as any;
    assert.deepEqual(JSON.parse(thRow.links), { web: "https://app.comma.surf/#/t/1", app: "comma://task?t=1" });

    // 4. Outbound chat_post: question card + attachment upload (task.posted_file) + missing seq rejection (P2-1)
    const uploadPath = join(dir, "report.txt");
    writeFileSync(uploadPath, "upload-body-123");
    const postResp = await mcpCall(host.mcpPort, sessRow.token, "chat_post", {
      to: `TASK/${ts1}`,
      text: "用哪个分支？",
      files: [uploadPath],
      card: { type: "options", options: [{ label: "main" }, { label: "dev", recommended: true }] },
    });
    assert.notEqual(postResp.result.isError, true, JSON.stringify(postResp));
    assert.equal(fetchedPostedFile, "upload-body-123");
    const cardPost = fake.posts().find((p) => p.task === "cnv_1" && p.text === "用哪个分支？" && p.question);
    assert.ok(cardPost, "expected question card post");
    assert.deepEqual(cardPost.question.choices.map((c: Json) => c.label), ["main", "dev"]);

    forceMissingSeq = true;
    const badSeqResp = await mcpCall(host.mcpPort, sessRow.token, "chat_post", { to: `TASK/${ts1}`, text: "missing seq" });
    forceMissingSeq = false;
    assert.equal(badSeqResp.result.isError, true);
    assert.match(badSeqResp.result.content[0].text, /without the Message's seq/);

    // 5. Inbound attachment download end-to-end via chat_history { fetch } -> task.file (P1-5)
    const fetchResp = await mcpCall(host.mcpPort, sessRow.token, "chat_history", {
      to: `TASK/${ts1}`,
      fetch: ["cnv_1:2-0"],
    });
    assert.notEqual(fetchResp.result.isError, true, JSON.stringify(fetchResp));
    assert.ok(fileRequests.length >= 2, `expected multi-chunk task.file requests, got ${fileRequests.length}`);
    assert.equal(fileRequests[0].task, "cnv_1");
    assert.equal(fileRequests[0].session, key1);
    assert.equal(fileRequests[0].seq, 2);
    assert.equal(fileRequests[0].id, "msg_f1");
    assert.equal(fileRequests[0].index, 0);
    const savedLine = String(fetchResp.result.content[0].text).split("\n")[1]!.trim();
    assert.equal(readFileSync(savedLine, "utf8"), "hello-comma");

    // 6. Router task.read (P0-2 redaction), task.say idempotency/namespace/participants (P1-2),
    //    card CAS & silent close on real closed_cards (P1-1), and multi-member cross-ws rejection (P0-3)
    const secretCard = JSON.stringify({ type: "login", login: "lg_secret_999", assignee: "ada@example.test" });
    const secretAtt = JSON.stringify([{ id: "a1", name: "doc.pdf", size: 42, path: "/secret/local/doc.pdf", url: "file:///secret" }]);
    const secretN = (db.prepare("SELECT COALESCE(MAX(n),0)+1 AS n FROM entries WHERE thread=?").get(thRow.id) as any).n;
    db.prepare(
      "INSERT INTO entries(thread,n,kind,author_kind,author,text,card,attachments,at) VALUES(?,?,'message','agent',?,'sign in',?,?,100)",
    ).run(thRow.id, secretN, key1, secretCard, secretAtt);
    const closeCardJson = JSON.stringify({
      type: "options",
      options: [{ label: "Proceed", action: "reply" }, { label: "Skip", action: "close" }],
    });
    const optCardN = secretN + 1;
    db.prepare(
      "INSERT INTO entries(thread,n,kind,author_kind,author,text,card,at) VALUES(?,?,'message','agent',?,'pick one',?,101)",
    ).run(thRow.id, optCardN, key1, closeCardJson);

    const rRead = await fake.request("task.read", { task: String(thRow.id), after: 0, limit: 50 });
    assert.equal(rRead.type, "response");
    const secretMsg = rRead.result.messages.find((m: Json) => m.seq === secretN);
    assert.deepEqual(secretMsg.card, { type: "login" }, "P0-2: login card internal id must be stripped");
    assert.deepEqual(secretMsg.files, [{ name: "doc.pdf", size: 42 }], "P0-2: attachment path/url must be stripped");

    // P1-1: stale expected_card_seq rejected; matching expected_card_seq + silent close writes closed_cards/card_choices without new entry
    const staleCas = await fake.request("task.say", {
      task: String(thRow.id), text: "Skip", key: "rk-stale", requester_name: "Router", close_card: true, expected_card_seq: optCardN + 99,
    });
    assert.equal(staleCas.type, "error");
    assert.match(staleCas.error, /stale_card/);
    const entriesBeforeClose = (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread=?").get(thRow.id) as any).n;
    const silentClose = await fake.request("task.say", {
      task: String(thRow.id), text: "Skip", key: "rk-close", requester_name: "Router", close_card: true, expected_card_seq: optCardN,
    });
    assert.equal(silentClose.type, "response", JSON.stringify(silentClose));
    assert.equal(silentClose.result.seq, optCardN);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread=?").get(thRow.id) as any).n, entriesBeforeClose, "silent close must not insert entry");
    assert.ok(db.prepare("SELECT 1 FROM closed_cards WHERE thread=? AND n=?").get(thRow.id, optCardN), "closed_cards row written");
    assert.equal((db.prepare("SELECT option FROM card_choices WHERE thread=? AND n=?").get(thRow.id, optCardN) as any)?.option, "Skip");
    // P1-1: same key retries silent close idempotently returning original seq; new key gets stale_card
    const retrySameKeyClose = await fake.request("task.say", { task: String(thRow.id), text: "Skip", key: "rk-close", requester_name: "Router", close_card: true, expected_card_seq: optCardN });
    assert.equal(retrySameKeyClose.type, "response", JSON.stringify(retrySameKeyClose));
    assert.equal(retrySameKeyClose.result.seq, optCardN, "same-key retry of silent close must return original seq");
    const repeatClose = await fake.request("task.say", { task: String(thRow.id), text: "Skip", key: "rk-close-2", requester_name: "Router", close_card: true, expected_card_seq: optCardN });
    assert.equal(repeatClose.type, "error", "new key on already-closed card must reject CAS");
    assert.match(repeatClose.error, /stale_card/);
    // P1-3: quotes-only entry (text == "") must project quoted text + comment in task.read
    const qN = (db.prepare("SELECT COALESCE(MAX(n),0)+1 AS n FROM entries WHERE thread=?").get(thRow.id) as any).n;
    db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,quotes,at) VALUES(?,?,'message','person','u_ada','',?,101)").run(
      thRow.id, qN, JSON.stringify([{ author: "agent", text: "release pending", comment: "please review" }]),
    );
    const rReadClosed = await fake.request("task.read", { task: String(thRow.id), after: optCardN - 1, limit: 10 });
    const closedCardMsg = rReadClosed.result.messages.find((m: Json) => m.seq === optCardN);
    assert.equal(closedCardMsg.card.closed, true); assert.equal(closedCardMsg.card.choice, "Skip");
    assert.equal(rReadClosed.result.messages.find((m: Json) => m.seq === qN)?.text, "> release pending\n\nplease review", "P1-3: quotes projection");

    // P0-2, P1-1, P1-2 (archive.lock + in-process tar.file): task.read_file hot, symlink, locked archive, corrupt, external
    const rfUploads = join(sessRow.workspace, "uploads"); mkdirSync(rfUploads, { recursive: true });
    const rfPath = join(rfUploads, "rf.txt"), symEscape = join(rfUploads, "escape.txt"), outsideSecret = join(dir, "outside-secret.txt");
    writeFileSync(rfPath, "012345router-file-ok"); writeFileSync(outsideSecret, "TOP_SECRET"); symlinkSync(outsideSecret, symEscape);
    const rfN = (db.prepare("SELECT COALESCE(MAX(n),0)+1 AS n FROM entries WHERE thread=?").get(thRow.id) as any).n;
    db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,attachments,at) VALUES(?,?,'message','agent',?,'attached',?,102)").run(
      thRow.id, rfN, key1, JSON.stringify([{ id: "rf1", name: "rf.txt", size: 20, path: rfPath }, { id: "rf2", name: "escape.txt", size: 10, path: symEscape }, { id: "rf3", name: "nope.txt", size: 4, path: join(rfUploads, "nope.txt") }]),
    );
    assert.equal(Buffer.from((await fake.request("task.read_file", { task: String(thRow.id), seq: rfN, file: "rf.txt", offset: 6 })).result.data, "base64").toString("utf8"), "router-file-ok");
    assert.equal((await fake.request("task.read_file", { task: String(thRow.id), seq: rfN, file: "escape.txt", offset: 0 })).result.missing, "no such file");
    const sessArchive = join(dirname(sessRow.workspace), "workspace.tar.zst");
    writeFileSync(sessArchive, tarZstdSingle("uploads/rf.txt", Buffer.from("012345router-file-ok")));
    rmSync(rfUploads, { recursive: true, force: true });
    // P1-2: hold exclusive OS flock on <room>/archive.lock -> task.read_file waits without blocking sessions actor, succeeds on unlock
    const lockProc = spawn("python3", ["-c", "import fcntl,sys; f=open(sys.argv[1],'a+'); fcntl.flock(f,fcntl.LOCK_EX); print('L',flush=True); sys.stdin.read()", join(dirname(sessRow.workspace), "archive.lock")], { stdio: ["pipe", "pipe", "ignore"] });
    let rfArch: Json; try {
      await new Promise<void>((res) => lockProc.stdout!.once("data", () => res()));
      let rfArchDone = false;
      const rfArchP = fake.request("task.read_file", { task: String(thRow.id), seq: rfN, file: "rf.txt", offset: 6 }).then((r) => { rfArchDone = true; return r; });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(rfArchDone, false, "P1-2: task.read_file must wait while archive.lock is exclusively held");
      // P1-1: while task.read_file waits on archive.lock, SAME WS connection must echo heartbeat & answer task.status immediately
      const hbBefore = fake.frames.filter((f) => f.type === "heartbeat").length;
      fake.sendJson({ type: "heartbeat" });
      await waitFor("P1-1: heartbeat echoed while task.read_file waits", () => fake.frames.filter((f) => f.type === "heartbeat").length > hbBefore);
      assert.equal((await fake.request("task.status", { task: "cnv_1" })).type, "response", "P1-1: task.status answered on same WS while task.read_file waits");
      assert.equal(rfArchDone, false, "P1-2: task.read_file still waiting until archive.lock released");
      lockProc.stdin!.end(); rfArch = await rfArchP;
    } finally { lockProc.kill(); }
    assert.equal(Buffer.from(rfArch.result.data, "base64").toString("utf8"), "router-file-ok", "P1-2: archived read succeeds after archive.lock released");
    assert.equal((await fake.request("task.read_file", { task: String(thRow.id), seq: rfN, file: "nope.txt", offset: 0 })).result.missing, "no longer on its station");
    writeFileSync(sessArchive, Buffer.from("corrupt-not-zstd"));
    assert.equal((await fake.request("task.read_file", { task: String(thRow.id), seq: rfN, file: "rf.txt", offset: 0 })).type, "error", "P1-2: corrupt archive must return error, not missing");
    // P1-1 negative: external /tmp/.../workspace with adjacent workspace.tar.zst must NEVER be read as a session archive
    const extWs = join(dir, "ext", "workspace"); mkdirSync(extWs, { recursive: true });
    writeFileSync(join(dir, "ext", "workspace.tar.zst"), tarZstdSingle("uploads/ext.txt", Buffer.from("EXT_SECRET")));
    const extTh = db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_by,created_at,home) VALUES('chat','CHAT','777.000001','Ext','u',1,'ext_s') RETURNING id").get() as any;
    db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('ext_s','chat','ext_s','Ext','u','claude','cc',?,'tok_ext',1,1,'ws_1')").run(extWs);
    db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'ext_s','chat',1)").run(extTh.id);
    db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,attachments,at) VALUES(?,1,'message','agent','ext_s','ext',?,103)").run(extTh.id, JSON.stringify([{ id: "e1", name: "ext.txt", size: 10, path: join(extWs, "uploads", "ext.txt") }]));
    assert.equal((await fake.request("task.read_file", { task: String(extTh.id), seq: 1, file: "ext.txt", offset: 0 })).result.missing, "no longer on its station", "P1-1: external /workspace archive must be ignored");

    // P1-1: pre-seed 8-day-old Node comma-stats.db `said` entry (must survive 31-day pruning after normal task.say)
    const statsDb = new DatabaseSync(join(data, "comma-stats.db"), { timeout: 5000 });
    try {
      statsDb.exec("CREATE TABLE IF NOT EXISTS said (key TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL)");
      statsDb.prepare("INSERT OR REPLACE INTO said(key,n,at) VALUES('cm:rk-node-said',77,?)").run(Date.now() - 8 * 86400_000);
    } finally {
      statsDb.close();
    }

    // P1-2 & P1-3: namespaced key, requester_email in comma_task_participants, station/connect scope key
    const rSay1 = await fake.request("task.say", { task: String(thRow.id), text: "Router hello", key: "rk-idem-1", requester_name: "Router", requester_email: "Bob@Example.Test" });
    assert.equal(rSay1.type, "response", JSON.stringify(rSay1));
    const rSay2 = await fake.request("task.say", { task: String(thRow.id), text: "Router hello", key: "rk-idem-1", requester_name: "Router", requester_email: "Bob@Example.Test" });
    assert.equal(rSay2.result.seq, rSay1.result.seq, "idempotent key must return same seq");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread=? AND text='Router hello'").get(thRow.id) as any).n, 1);
    assert.equal((db.prepare("SELECT pending FROM comma_router_once WHERE key='cm:rk-idem-1'").get() as any)?.pending, 0);
    assert.equal((db.prepare("SELECT connect FROM comma_router_connects WHERE thread=?").get(thRow.id) as any)?.connect, "st_1/cm");
    assert.equal((db.prepare("SELECT connect FROM comma_task_participants WHERE thread=? AND email='bob@example.test'").get(thRow.id) as any)?.connect, "st_1/cm");
    const nodeSaidRes = await fake.request("task.say", { task: String(thRow.id), text: "Skip", key: "rk-node-said", requester_name: "Router", close_card: true });
    assert.equal(nodeSaidRes.result.seq, 77, "P1-1: 8-day-old Node said entry must survive 31-day pruning");

    // P0-3: multi-member thread with one ws_2 member must be rejected by ws_1 task.say
    const crossTh = db.prepare(
      "INSERT INTO threads(surface,channel,thread_ts,title,created_by,created_at,home) VALUES('chat','CHAT','888.000001','Cross','u',1,?) RETURNING id",
    ).get(key1) as any;
    db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('ws2_sess','chat','ws2_sess','B','u','claude','cc',?,'tok2',1,1,'ws_2')").run(dir);
    db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,?,1)").run(crossTh.id, key1, "chat");
    db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,?,2)").run(crossTh.id, "ws2_sess", "chat");
    const crossSay = await fake.request("task.say", { task: String(crossTh.id), text: "cross ws", key: "rk-cross", requester_name: "Router" });
    assert.equal(crossSay.type, "error"); assert.match(crossSay.error, /no such chat of the workspace/);

    // 7. Leave scoped ONLY to current thread + Re-invite clears left_at and delivers new messages (P1-4)
    const otherTh = db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_by,created_at,home) VALUES('chat','CHAT','999.000001','Other','u',1,?) RETURNING id").get(key1) as any;
    db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,?,1)").run(otherTh.id, key1, "chat");

    await fake.request("task.leave", { task: "cnv_1" });
    const leftComma = db.prepare("SELECT left_at FROM thread_sessions WHERE thread=? AND session=?").get(thRow.id, key1) as any;
    const leftOther = db.prepare("SELECT left_at FROM thread_sessions WHERE thread=? AND session=?").get(otherTh.id, key1) as any;
    assert.ok(leftComma.left_at !== null, "Comma task thread marked left");
    assert.equal(leftOther.left_at, null, "Other thread of same session MUST NOT be marked left");
    assert.equal((await fake.request("task.status", { task: "cnv_1" })).result.state, "gone");
    assert.deepEqual((await fake.request("task.put", { task: "cnv_1", messages: [] })).result, { gone: true });

    // Re-invite cnv_1 and send a new message -> left_at cleared and message delivered!
    await fake.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude" } });
    await fake.request("task.put", { task: "cnv_1", through: 60, messages: [{ seq: 60, author: { kind: "person", id: "u_ada" }, text: "after reinvite" }] });
    assert.equal((db.prepare("SELECT left_at FROM thread_sessions WHERE thread=? AND session=?").get(thRow.id, key1) as any).left_at, null, "re-invite must clear left_at");
    assert.equal((db.prepare("SELECT text FROM entries WHERE thread=? AND ts='60.000000'").get(thRow.id) as any)?.text, "after reinvite");

    // Unknown method refused
    const unknownRes = await fake.request("exec", { cmd: "ls" });
    assert.equal(unknownRes.type, "error"); assert.match(unknownRes.error, /not something a still\.fail station does/);
    db.close();

    // 8. P0-1: Workspace A -> B switch disconnects old socket, reconnects with ws_2,
    //    excludes ws_1 tasks from ws_2's task.hello, and treats ws_1 tasks as unknown/gone on ws_2
    const countBeforeSwitch = fake.connectCount;
    const hellosBeforeSwitch = fake.asked.filter((f) => f.method === "task.hello").length;
    writeConfig("ws_2");
    await waitFor("reconnect on workspace A->B switch", () =>
      fake.connectCount > countBeforeSwitch && fake.dialUrl.includes("stillfail_workspace=ws_2") && fake.asked.filter((f) => f.method === "task.hello").length > hellosBeforeSwitch,
    );
    const helloWs2 = fake.asked.filter((f) => f.method === "task.hello").at(-1);
    assert.ok(!helloWs2.params.tasks.some((t: Json) => t.task === preTask || t.task === "cnv_1" || t.task === "cnv_bind"), `P0: ws_2 task.hello leak ${JSON.stringify(helloWs2.params.tasks)}`);
    assert.deepEqual((await fake.request("task.put", { task: "cnv_1", messages: [] })).result, { unknown: true, gone: true }, "P0: ws_1 task must be unknown/gone on ws_2");
    assert.equal((await fake.request("task.status", { task: preTask })).result.state, "gone", "P0: legacy preTask status must be gone on ws_2");
    assert.equal((await fake.request("task.invite", { task: preTask, start: { requester: "u_b", runtime: "claude" } })).type, "error", "P0-1: invite on unverified legacy preTask must fail");
    await fake.request("task.leave", { task: preTask });
    assert.notEqual(JSON.parse(readFileSync(join(data, "comma-tasks.json"), "utf8")).cm[preTask].left, true, "P0: ws_2 leave must not mark legacy preTask left");

    // 8b. P1-1, P2-1 & P2-2: blank token/server preserves creds+org; 401 stops without spin; token replace clears org; fast disable->enable retries
    fake.requiredToken = "salix_new_tok";
    const putCm = (body: Json) => fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/cm`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await putCm({ name: "Renamed", comma: { token: "", server: "" } })).status, 200);
    const afterBlank = JSON.parse(readFileSync(join(data, "config.json"), "utf8")).connects[0];
    assert.equal(afterBlank.comma.token, "salix_conn_test123", "P1-1: blank token must keep existing token");
    assert.equal(afterBlank.comma.product, "cft", "P1-1: blank token must preserve org identity");
    assert.equal((await putCm({ comma: { token: "salix_bad_tok", product: "cft", tenantName: "Acme Org" } })).status, 200);
    assert.equal(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).connects[0].comma.product, undefined, "P2-1/P2-2: token change clears org identity and ignores submitted product");
    await waitFor("401 auth failure stops worker", () => fake.rejected401Count >= 1 && fake.socket === null);
    const rejAfterStop = fake.rejected401Count;
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(fake.rejected401Count, rejAfterStop, "P1-1: must not spin-reconnect after 401 with unchanged config");
    assert.equal((await putCm({ enabled: false })).status, 200); assert.equal((await putCm({ enabled: true })).status, 200);
    await waitFor("P2-1: fast disable->enable clears auth_failed latch and retries", () => fake.rejected401Count > rejAfterStop);
    const countBeforeFixTok = fake.connectCount;
    assert.equal((await putCm({ comma: { token: "salix_new_tok" } })).status, 200);
    await waitFor("worker respawned after PutConnect token fix", () => fake.connectCount > countBeforeFixTok && fake.auth === "Bearer salix_new_tok");
    fake.requiredToken = "";

    // 9. P0: Workspace exit (removed_at set in cloud.json) immediately disconnects and refuses reconnection
    writeCloud({ workspace: "ws_1", removed_at: Date.now() });
    await waitFor("socket closed on workspace exit", () => fake.socket === null);
    const countAfterExit = fake.connectCount;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(fake.connectCount, countAfterExit, "must not reconnect while out of workspace");

    // 10. P1-6: Stale half-open socket detection (STILLFAIL_COMMA_STALE_MS=500) reconnects when silent
    await stopHost(host.child);
    writeCloud({ workspace: "ws_1", workspace_name: "Alpha", station: "st_1", name: "box-1", peers: [] }); writeConfig();
    const countBeforeStale = fake.connectCount;
    host = await startHost(bin, data, { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, STILLFAIL_COMMA_STALE_MS: "500" });
    await waitFor("first stale-test connect", () => fake.connectCount >= countBeforeStale + 1);
    await waitFor("stale half-open socket auto-reconnect", () => fake.connectCount >= countBeforeStale + 2, 5000);
  } finally {
    await stopHost(host.child); await fake.close();
    // (a stopping host leaves its agents' runners for the next to take up: what it left ended by what their files say)
    const runners = join(data, "run", "runners");
    if (existsSync(runners)) {
      for (const f of readdirSync(runners).filter((n) => n.endsWith(".json"))) {
        try {
          const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
          if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
          if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
        } catch {}
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
