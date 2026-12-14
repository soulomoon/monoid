// Full Comma control-plane E2E on the real Pion station-host ELF (parity with station/test/comma-e2e.test.ts):
// real CLI `enroll --provider comma`, live presence socket with `gateway_keys`, `comma-member+jwt` vs
// `stillfail-member+jwt` admission isolation on `stillfail/admin/1`, viewer read-only 403 across admin/screens/drive/
// preview-socket, `comma/tools/1` gateway ALPN E2E (off/read/full, 5 MiB fs.write, exec, secret.key protection,
// cross-workspace refusal, presence-socket tool_call/tool_result, session.start/status/say, intruder rejection, and
// live gateway revocation).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection, type Stream } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, writeLine } from "./member-door.ts";

const ADMIN_ALPN = Buffer.from("stillfail/admin/1");
const TOOLS_ALPN = Buffer.from("comma/tools/1");

function wsText(text: string): Buffer {
  const p = Buffer.from(text, "utf8");
  if (p.length < 126) return Buffer.concat([Buffer.from([0x81, p.length]), p]);
  const h = Buffer.alloc(p.length < 65536 ? 4 : 10);
  h[0] = 0x81;
  if (p.length < 65536) { h[1] = 126; h.writeUInt16BE(p.length, 2); }
  else { h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}

function wsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const op = buf[off]! & 0x0f;
    const masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f;
    let hl = 2;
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

function checkEd25519(stationHex: string, message: string, sigHex: string): boolean {
  try {
    const pk = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(stationHex, "hex").toString("base64url") }, format: "jwk" });
    return verify(null, Buffer.from(message), pk, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}

class FakeCommaPlane {
  readonly server: Server;
  readonly sockets: Socket[] = [];
  readonly heard: any[] = [];
  readonly grantPriv: KeyObject;
  readonly grantJwk: { kty: string; crv: string; x: string; kid: string };
  gateways: string[];
  origin = "";
  private waits: { what: () => boolean; resolve: () => void }[] = [];

  constructor(gateways: string[]) {
    this.gateways = gateways;
    const kp = generateKeyPairSync("ed25519");
    this.grantPriv = kp.privateKey;
    this.grantJwk = { ...(kp.publicKey.export({ format: "jwk" }) as any), kid: "k1" };

    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/comma/stations/enroll") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const ok = checkEd25519(body.station, `comma-station-enroll-v1:${this.origin}:${body.token}:${body.station}`, body.signature);
          if (!ok) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_signature" }));
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            workspace: "ws1",
            workspace_name: "Team",
            name: "studio",
            relay_urls: [],
            grant_keys: { keys: [this.grantJwk] },
            gateway_keys: this.gateways,
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    this.server.on("upgrade", (req, socket, head) => {
      const station = String(req.headers["x-stillfail-station"] ?? "");
      const ts = String(req.headers["x-stillfail-ts"] ?? "");
      const sig = String(req.headers["x-stillfail-signature"] ?? "");
      if (req.url !== "/v1/comma/stations/connect" || !checkEd25519(station, `comma-station-connect-v1:${this.origin}:${station}:${ts}`, sig)) {
        socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return;
      }
      const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.sockets.push(socket);
      socket.on("error", () => {});
      let buf = Buffer.from(head);
      socket.on("data", (chunk) => {
        const d = wsFrames(Buffer.concat([buf, chunk]));
        buf = d.rest;
        for (const fr of d.frames) {
          if (fr.op !== 1) continue;
          const text = fr.payload.toString("utf8");
          if (text === "ping") socket.write(wsText("pong"));
          else {
            try { this.heard.push(JSON.parse(text)); } catch {}
          }
          this.notify();
        }
      });
      socket.on("close", () => this.notify());
      socket.write(wsText(JSON.stringify(this.stateFrame(station))));
      this.notify();
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.origin;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  credential(header: Record<string, unknown>, claims: Record<string, unknown>): string {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const head = `${b64({ alg: "EdDSA", kid: "k1", ...header })}.${b64(claims)}`;
    return `${head}.${sign(null, Buffer.from(head), this.grantPriv).toString("base64url")}`;
  }

  stateFrame(station: string) {
    return {
      type: "state",
      peers: [{ id: station, name: "studio", version: "1" }],
      workspace: "ws1",
      workspace_name: "Team",
      name: "studio",
      origin: this.origin,
      relay_urls: [],
      grant_keys: { keys: [this.grantJwk] },
      revocations: [],
      gateway_keys: this.gateways,
    };
  }

  push(station: string) {
    const msg = wsText(JSON.stringify(this.stateFrame(station)));
    for (const s of this.sockets) if (!s.destroyed) s.write(msg);
  }

  tool(id: string, request: unknown) {
    const msg = wsText(JSON.stringify({ id, request, type: "tool" }));
    for (const s of this.sockets) if (!s.destroyed) s.write(msg);
  }

  when(what: () => boolean, ms = 15_000): Promise<void> {
    if (what()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for FakeCommaPlane condition")), ms);
      const entry = {
        what,
        resolve: () => { clearTimeout(t); resolve(); },
      };
      this.waits.push(entry);
    });
  }

  private notify() {
    for (const w of [...this.waits]) {
      if (w.what()) {
        const idx = this.waits.indexOf(w);
        if (idx >= 0) this.waits.splice(idx, 1);
        w.resolve();
      }
    }
  }
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function memberHello(conn: Connection, credential: string) {
  const first = await conn.openBi();
  await writeLine(first, { credential, protocol: 2 });
  return await new LineReader(first).line();
}

async function ask(conn: Connection, method: string, path: string, body?: unknown): Promise<[number, any]> {
  const stream = await conn.openBi();
  await writeLine(stream, { method, path, headers: { "content-type": "application/json" } });
  if (body !== undefined) await stream.write(Buffer.from(JSON.stringify(body)));
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const raw = (await reader.rest()).toString("utf8");
  let parsed: any = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
  return [head.status, parsed];
}

async function toolCall(conn: Connection, op: string, args: Record<string, unknown>, workspace = "ws1") {
  const stream: Stream = await conn.openBi();
  await writeLine(stream, {
    op,
    id: randomBytes(4).toString("hex"),
    context: { workspace, user_email: "lin@example.com", agent: "salix" },
    args,
  });
  await stream.finish();
  return await new LineReader(stream).line();
}

const FAKE_CLAUDE = (promptLog: string, releaseFile: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
if (!process.argv.includes("-p")) process.exit(0);
let cfg = "";
for (let i = 0; i < process.argv.length - 1; i++) if (process.argv[i] === "--mcp-config") cfg = process.argv[i + 1];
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
async function runTurn(srv, auth, line) {
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ prompt: line }) + "\\n");
  await waitFile(${JSON.stringify(releaseFile)});
  await fetch(srv.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_state", arguments: { kind: "all_done", done: "looked at build" } } }),
  });
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_comma_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
}
async function main() {
  const c = cfg.trim().startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8"));
  const srv = c.mcpServers.stillfail;
  const auth = String(srv.headers.Authorization || srv.headers.authorization).replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  if (!process.argv.includes("--input-format")) {
    await runTurn(srv, auth, process.argv.slice(2).join("\\n"));
    process.exit(0);
  }
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg && msg.type === "control_request") continue;
    await runTurn(srv, auth, line);
  }
  process.exit(0);
}
setTimeout(() => main().catch((e) => { console.error(e); process.exit(1); }), 20);
`;

test("Comma control-plane E2E: enroll --provider comma, comma-member+jwt isolation, viewer 403, and comma/tools/1 gateway ALPN", { timeout: 120_000 }, async () => {
  const bin = resolve(process.env.STILLFAIL_MB_STATION_BIN || process.env.STILLFAIL_HOST_BIN || "/tmp/stillfail-station-host");
  assert.ok(existsSync(bin), `no host at ${bin}`);
  const meshNative = process.env.STILLFAIL_MESH_NATIVE || "";
  assert.ok(meshNative && existsSync(meshNative), `no mesh addon at ${meshNative}`);

  const addon = loadAddon([meshNative]);
  const bindClient = () => addon.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [gateway, stranger, client, viewerDevice] = await Promise.all([bindClient(), bindClient(), bindClient(), bindClient()]);

  const comma = new FakeCommaPlane([gateway.id()]);
  const origin = await comma.start();

  const root = realpathSync(mkdtempSync(join(tmpdir(), "pion-comma-e2e-")));
  const work = join(root, "work");
  const data = join(root, "data");
  const shared = join(root, "drive-shared");
  const fakeBin = join(root, "bin");
  const promptLog = join(root, "prompts.jsonl");
  const releaseFile = join(root, "release-turn");
  for (const d of [work, data, shared, fakeBin, join(root, "claude-home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(shared, "a.txt"), "hi");
  writeFileSync(join(fakeBin, "claude"), FAKE_CLAUDE(promptLog, releaseFile));
  chmodSync(join(fakeBin, "claude"), 0o755);

  let host: ChildProcess | null = null;
  let stderr = "";
  let ended = "";
  try {
    // 1. Real CLI `enroll --provider comma` against FakeCommaPlane (async spawn so event loop serves HTTP).
    const enrolled = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const p = spawn(bin, ["enroll", origin, "tok", "--provider", "comma", "--data", data], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout!.on("data", (d) => { out += String(d); });
      p.stderr!.on("data", (d) => { out += String(d); });
      p.on("exit", (code) => resolve({ status: code, out }));
    });
    assert.equal(enrolled.status, 0, `enroll failed: ${enrolled.out}`);
    const cloudJson = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
    assert.equal(cloudJson.provider, "comma");
    assert.equal(cloudJson.workspace, "ws1");
    assert.deepEqual(cloudJson.gateway_keys, [gateway.id()]);
    const stationId: string = cloudJson.station;

    writeFileSync(join(data, "config.json"), JSON.stringify({
      language: "en",
      drive: { roots: [shared] },
      profiles: [{ id: "cc", runtime: "claude", runtimes: ["claude"], home: join(root, "claude-home"), models: ["claude-opus-5-5"], enabled: true }],
    }));

    host = spawn(bin, ["run", "--data", data], {
      env: {
        ...process.env,
        HOME: work,
        PATH: `${fakeBin}:${process.env.PATH}`,
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        STILLFAIL_NO_BROWSER: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    host.stderr!.on("data", (d) => { stderr += String(d); });
    await comma.when(() => comma.sockets.length > 0);
    const meshPort = await waitFor("mesh listening port in stderr", () => {
      let port = 0;
      for (const m of stderr.matchAll(/mesh listening\b[^\n]*?\bsockets=[^\n]*?"127\.0\.0\.1:(\d+)"/g)) {
        port = Number(m[1]);
      }
      return port;
    }, 20_000);
    await waitFor("presence online", () => {
      const p = join(data, "run", "presence.json");
      if (!existsSync(p)) return false;
      try { return JSON.parse(readFileSync(p, "utf8"))?.online === true; } catch { return false; }
    }, 20_000);

    const addr = { id: stationId, relays: [], ips: [`127.0.0.1:${meshPort}`] };
    const now = Math.floor(Date.now() / 1000);
    const commaCred = (device: string, role: string) =>
      comma.credential(
        { typ: "comma-member+jwt" },
        { iss: "comma", sub: `usr_${role}`, email: `${role}@example.com`, name: role, ws: "ws1", role, device, sid: `s_${role}`, iat: now - 10, exp: now + 3600 },
      );

    // 2. Owner admitted with `comma-member+jwt`; `stillfail-member+jwt` rejected!
    const owner = await client.connect(addr, ADMIN_ALPN);
    const ownerHello = await memberHello(owner, commaCred(client.id(), "owner"));
    assert.equal(ownerHello.ok, true, JSON.stringify(ownerHello));
    assert.equal(ownerHello.station, "studio");
    assert.equal(ownerHello.expires_at, now + 3600);

    const [accStatus, accBody] = await ask(owner, "GET", "/admin/api/tools/access");
    assert.deepEqual([accStatus, accBody], [200, {
      access: "off",
      levels: ["off", "read", "full"],
      read_ops: ["fs.read", "fs.list", "fs.stat", "runtime.probe", "process.list", "process.tail", "session.status"],
      about: {
        off: "The control plane's agents cannot use this machine.",
        read: "Agents can read every file this machine's user can read, except the station's own data, and see processes, runtimes and chat states.",
        full: "Agents can also run commands, write files, manage processes and start chats as this machine's user.",
      },
    }]);

    const other = await stranger.connect(addr, ADMIN_ALPN);
    const refused = await memberHello(
      other,
      comma.credential({ typ: "stillfail-member+jwt" }, { iss: "stillfail-cloud", ws: "ws1", device: stranger.id(), exp: now + 3600 }),
    );
    assert.equal(refused.error, "not a member's credential");

    // 3. Viewer is read-only: reads succeed, all writes (sessions, tools/access, screens, drive, preview socket) return 403.
    const viewer = await viewerDevice.connect(addr, ADMIN_ALPN);
    assert.equal((await memberHello(viewer, commaCred(viewerDevice.id(), "viewer"))).ok, true);
    assert.equal((await ask(viewer, "GET", "/admin/api/tools/access"))[0], 200);
    const assertReadOnly403 = (res: [number, any], label: string) => {
      assert.deepEqual(res, [403, { error: "read-only members cannot change this station", errorCode: { key: "station.refused.readOnly" } }], label);
    };
    assertReadOnly403(await ask(viewer, "POST", "/admin/api/sessions", { runtime: "claude" }), "POST /sessions");
    assertReadOnly403(await ask(viewer, "PUT", "/admin/api/tools/access", { access: "full" }), "PUT /tools/access");
    for (const p of ["views/end", "views/v1/end", "views/v1/watch"]) {
      assertReadOnly403(await ask(viewer, "POST", `/admin/api/screens/desktop/${p}`, {}), p);
    }

    const [listStatus, listBody] = await ask(viewer, "GET", `/admin/api/drive/list?root=${encodeURIComponent(shared)}&path=`);
    assert.equal(listStatus, 200, JSON.stringify(listBody));
    assert.deepEqual(listBody.entries.map((e: any) => e.name), ["a.txt"]);
    for (const [p, body] of [
      ["/admin/api/drive/mkdir", { root: shared, path: "made" }],
      ["/admin/api/drive/remove", { root: shared, path: "a.txt" }],
      ["/admin/api/drive/rename", { root: shared, from: "a.txt", to: "b.txt" }],
    ] as const) {
      assertReadOnly403(await ask(viewer, "POST", p, body), p);
    }
    assertReadOnly403(await ask(viewer, "PUT", "/admin/api/drive/roots", { roots: [] }), "PUT /drive/roots");
    assert.equal(readFileSync(join(shared, "a.txt"), "utf8"), "hi");
    assert.equal((await ask(owner, "POST", "/admin/api/drive/mkdir", { root: shared, path: "made" }))[0], 200);

    // Preview WS socket refused 403 for viewer.
    const ws = await viewer.openBi();
    await writeLine(ws, { method: "GET", path: "/admin/api/preview/5180/ws", headers: {}, socket: true });
    const wsHead = await new LineReader(ws).line();
    assert.equal(wsHead.status, 403);

    // 4. Gateway `comma/tools/1` ALPN: off -> read -> full, secret.key protection, cross-workspace refusal, 5 MiB write, exec.
    const tools = await gateway.connect(addr, TOOLS_ALPN);
    assert.deepEqual(await toolCall(tools, "fs.stat", { path: work }), { ok: false, error: { code: "forbidden", message: "device tools are turned off on this station" } });
    assert.equal((await ask(owner, "PUT", "/admin/api/tools/access", { access: "read" }))[0], 200);
    const stat = await toolCall(tools, "fs.stat", { path: work });
    assert.equal(stat.ok, true, JSON.stringify(stat));
    assert.equal(stat.result.type, "dir");
    assert.deepEqual(await toolCall(tools, "exec", { command: "echo hi" }), { ok: false, error: { code: "forbidden", message: "exec needs full access; this station allows read" } });
    assert.equal((await toolCall(tools, "fs.read", { path: join(data, "mesh", "secret.key") })).error.code, "forbidden");
    assert.deepEqual(await toolCall(tools, "fs.stat", { path: work }, "ws2"), { ok: false, error: { code: "forbidden", message: "the request is for another workspace than this station's" } });

    assert.equal((await ask(owner, "PUT", "/admin/api/tools/access", { access: "full" }))[0], 200);
    const big = Buffer.alloc(5 * 1024 * 1024, 7);
    assert.deepEqual(
      await toolCall(tools, "fs.write", { path: join(work, "big.bin"), content_base64: big.toString("base64") }),
      { ok: true, result: { size: big.length } },
    );
    assert.ok(readFileSync(join(work, "big.bin")).equals(big));
    assert.deepEqual(await toolCall(tools, "exec", { command: "echo hi" }), { ok: true, result: { exit_code: 0, stdout: "hi\n", stderr: "", truncated: false } });

    // 5. Same tools over presence socket: Comma pushes tool_call, station answers tool_result.
    comma.tool("p1", { op: "exec", id: "p1", context: { workspace: "ws1", user_email: "lin@example.com", agent: "salix" }, args: { command: "echo presence" } });
    await comma.when(() => comma.heard.some((m) => m.id === "p1"));
    assert.deepEqual(comma.heard.find((m) => m.id === "p1"), {
      type: "tool_result",
      id: "p1",
      response: { ok: true, result: { exit_code: 0, stdout: "presence\n", stderr: "", truncated: false } },
    });
    comma.tool("p2", { op: "fs.read", id: "p2", context: { workspace: "ws1" }, args: { path: join(data, "mesh", "secret.key") } });
    await comma.when(() => comma.heard.some((m) => m.id === "p2"));
    assert.equal(comma.heard.find((m) => m.id === "p2").response.error.code, "forbidden");

    // 6. `session.start`, `session.status`, `session.say` via `comma/tools/1`.
    const started = await toolCall(tools, "session.start", { prompt: "look at the build", title: "build", requester_email: "lin@example.com" });
    assert.equal(started.ok, true, JSON.stringify(started));
    const threadId = Number(started.result.thread);
    const prompts = await waitFor("claude prompt received", () => {
      if (!existsSync(promptLog)) return null;
      const lines = readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean);
      return lines.length > 0 ? lines.map((l) => JSON.parse(l)) : null;
    }, 20_000);
    assert.match(prompts[0].prompt, /look at the build/);
    const statusRes = await toolCall(tools, "session.status", { thread: String(threadId) });
    assert.equal(statusRes.ok, true, JSON.stringify(statusRes));
    assert.equal(statusRes.result.state, "running", JSON.stringify(statusRes));
    writeFileSync(releaseFile, "go");

    const saidRes = await toolCall(tools, "session.say", { thread: String(threadId), text: "and the tests", requester_email: "lin@example.com" });
    assert.deepEqual(saidRes, { ok: true, result: {} });
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 10000 });
    try {
      const th = db.prepare("SELECT created_by FROM threads WHERE id=?").get(threadId) as { created_by: string };
      assert.equal(th.created_by, "lin@example.com");
      const ts = db.prepare("SELECT session FROM thread_sessions WHERE thread=?").get(threadId) as { session: string };
      assert.equal(ts.session, started.result.session);
      const msgs = db.prepare("SELECT text FROM entries WHERE thread=? AND kind='message' ORDER BY n ASC").all(threadId) as { text: string }[];
      assert.ok(msgs.some((m) => m.text === "and the tests"), JSON.stringify(msgs));
    } finally {
      db.close();
    }

    // 7. Stranger iroh id is turned away on `comma/tools/1`.
    const intruder = await stranger.connect(addr, TOOLS_ALPN);
    await assert.rejects(toolCall(intruder, "fs.stat", { path: work }));

    // 8. Live gateway revocation over presence socket: next request on existing connection is refused.
    comma.gateways = [];
    comma.push(stationId);
    const revoked = await waitFor("revoked gateway refusal", async () => {
      const r = await toolCall(tools, "fs.stat", { path: work });
      return r.ok === false ? r : null;
    }, 10_000);
    assert.deepEqual(revoked, { ok: false, error: { code: "forbidden", message: "not a gateway of this station's control plane" } });
  } finally {
    if (host && host.exitCode === null && host.signalCode === null) {
      host.kill("SIGTERM");
      await new Promise((r) => host!.once("exit", r));
    }
    // (a station that ended otherwise than by its stop said why on stderr, the one place it is kept)
    if (host && (host.exitCode !== 0 || host.signalCode !== null)) {
      ended = `the station ended ${host.signalCode ?? `with ${host.exitCode}`}, not by its stop; its stderr's end:\n${stderr.slice(-6000)}`;
    }
    const runners = join(data, "run", "runners");
    for (const f of existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
      } catch {}
    }
    await Promise.all([gateway, stranger, client, viewerDevice].map((e) => e.close()));
    await comma.close();
    rmSync(root, { recursive: true, force: true });
    if (stderr && process.env.DEBUG_COMMA_E2E) console.error(stderr);
  }
  assert.equal(ended, "");
});
