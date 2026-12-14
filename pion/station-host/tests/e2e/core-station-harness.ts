// The real Pion client core against this host, nothing between them stood in: the core as the apps link it
// (`core_runtime_stdio`, built as pion/client-core/test/live-contract-cloud-station.test.mjs builds it) dials the station
// over real iroh through a real iroh-relay with a member credential signed as the cloud signs one; a loopback cloud of
// the test's answers the account routes alone (`/v1/me`, the workspace, the credential). What a page reads is what the
// core makes of the station's own bytes. A case may put a made-up Monoid Hub on that cloud (`Hub`): it carries the station's
// presence, never its streams, so what the core asks still comes over the mesh. Needs pionc (`PIONC`, `PION_RT_DIR`), the shell (`scripts/native.ts`
// `shell-apple` / `shell`), `iroh-relay` (`STILLFAIL_IROH_RELAY_DIR`) and the mesh runner's `STILLFAIL_*` (fault-replica-retire-harness.ts).
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binary, binOf, children, closers, fresh, given, launch, plane, readJson, stationDir, type Launched } from "./fault-replica-retire-harness.ts";

export const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BUILD = "0.1.99999";
const REPO = path.resolve(import.meta.dirname, "../../../..");
const PIONC = process.env.PIONC ?? path.join(os.homedir(), ".pion/bin/pionc");
const RT = process.env.PION_RT_DIR ?? path.join(os.homedir(), ".pion/share/pion/runtime");
const RELAY = process.env.STILLFAIL_IROH_RELAY_DIR ? path.join(process.env.STILLFAIL_IROH_RELAY_DIR, "iroh-relay") : "";

export const coreSkip: string | false =
  binary === null ? "no station host built (STILLFAIL_MB_STATION_BIN)"
    : process.platform === "win32" ? "the core's stdio driver is POSIX's"
      : !fs.existsSync(PIONC) || !fs.existsSync(path.join(RT, "pion_rt.c")) ? "no pionc to build the core with (PIONC, PION_RT_DIR)"
        : RELAY === "" || !fs.existsSync(RELAY) ? "no iroh-relay (STILLFAIL_IROH_RELAY_DIR)"
          : false;

/// `core_runtime_stdio`, as the live contract builds it: the core's static library and its natives, linked to the shell.
export function buildCore(): string {
  const out = fresh("core");
  const mac = process.platform === "darwin";
  const target = `${mac ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const shellDir = execFileSync(process.execPath, [path.join(REPO, "scripts/native.ts"), "path", mac ? "shell-apple" : "shell", target], { cwd: REPO, encoding: "utf8" }).trim();
  const lib = path.join(shellDir, mac ? "libstillfail_shell.a" : "libstillfail_shell.so");
  const libs = path.join(shellDir, "libstillfail_shell.libs");
  const extra = mac && fs.existsSync(libs) ? fs.readFileSync(libs, "utf8").trim().split(/\s+/).filter(Boolean) : [];
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: REPO, stdio: "pipe" });
  const staticLib = path.join(out, "libpion_core_runtime.a");
  run(PIONC, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime"]);
  const host = [`-I${path.join(REPO, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(REPO, "pion/app/native")}`];
  const strict = ["-Wall", "-Wextra", "-Werror"];
  const objs: string[] = [];
  const cc = (src: string, flags: string[]) => {
    const o = path.join(out, `${path.basename(src)}.o`);
    run("cc", ["-O2", ...flags, "-c", path.isAbsolute(src) ? src : path.join(REPO, src), "-o", o]);
    objs.push(o);
  };
  const hooks = path.join(out, "hooks.c");
  fs.writeFileSync(hooks, [
    "#include <stdint.h>",
    "#include <stdlib.h>",
    "int32_t pion_core_e2e_device_mode(void) { return 0; }",
    "int32_t pion_core_e2e_handover_auto(void) { return 0; }",
    "int32_t pion_core_e2e_handover_by_tests(void) { return 0; }",
    "int32_t pion_core_e2e_trace_requests(void) { return 0; }",
    "int32_t pion_core_e2e_use_mesh(void) { return 1; }",
    // (the Hub's timers a case shortens: STILLFAIL_E2E_HUB_{REQ,PING,GRACE}_MS, unset keeps the core's own)
    "int32_t pion_core_e2e_hub_timeout_ms(int32_t which) {",
    "  static const char *const names[] = {\"STILLFAIL_E2E_HUB_REQ_MS\", \"STILLFAIL_E2E_HUB_PING_MS\", \"STILLFAIL_E2E_HUB_GRACE_MS\"};",
    "  const char *v = which >= 0 && which <= 2 ? getenv(names[which]) : 0;",
    "  return v ? atoi(v) : 0;",
    "}",
    "void pion_core_e2e_emit_trace_line(const char *line, int64_t len) { (void)line; (void)len; }",
    "",
  ].join("\n"));
  cc("pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", [...strict, ...host]);
  cc("pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", [...strict, "-DPION_CORE_E2E_HOOKS", ...host]);
  cc(hooks, strict);
  cc("pion/client-core/packages/core_abi/native/core_pion.c", [...strict, ...host, `-I${RT}`]);
  cc("pion/base/packages/shell/native/shell_pion.c", strict);
  let secure: string[] = [];
  if (mac) {
    cc("pion/client-core/packages/core_runtime/native/core_secure_apple.m", [...strict, "-fobjc-arc", ...host]);
    secure = ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication", "-Wl,-U,_mb_perf_on", "-Wl,-U,_mb_perf_note"];
  } else {
    cc("pion/client-core/packages/core_runtime/native/core_secure_posix.c", strict);
  }
  cc(path.join(RT, "pion_rt.c"), [`-I${RT}`]);
  const bin = path.join(out, "core_runtime_stdio");
  // (a Linux shell is a shared library: found by the path the binary carries, as the live contract finds it)
  const rpath = mac ? [] : [`-Wl,-rpath,${shellDir}`];
  run("cc", ["-O2", ...objs, staticLib, lib, ...extra, ...secure, ...rpath, "-lpthread", "-lm", "-ldl", "-o", bin]);
  return bin;
}

/// The core over its stdio driver: calls answered by id, topics' values as they come.
export class Core {
  proc: ChildProcess;
  messages: any[] = [];
  #buf = "";
  #waiters: { pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void }[] = [];
  stderr = "";
  /// Why the core ended, once it did: every wait is told at once, never left to the test's deadline.
  ended: Error | null = null;
  constructor(bin: string, dataDir: string, origin: string, env: Record<string, string> = {}) {
    this.proc = spawn(bin, [dataDir, origin], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, MBUI_KEYS_IN_FILES: "1", ...env } });
    children.push(this.proc);
    // (decoded as a stream: a character split across two reads is kept whole)
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stderr!.setEncoding("utf8");
    this.proc.stderr!.on("data", (d) => (this.stderr += d));
    this.proc.stdout!.on("data", (chunk: string) => {
      this.#buf += chunk;
      let nl;
      while ((nl = this.#buf.indexOf("\n")) >= 0) {
        const line = this.#buf.slice(0, nl).trim();
        this.#buf = this.#buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        this.messages.push(msg);
        this.#waiters = this.#waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
      }
    });
    this.proc.once("exit", (code, signal) => {
      this.ended = new Error(`core_runtime_stdio ended (${code ?? signal}): ${this.stderr.slice(-2000)}`);
      for (const w of this.#waiters.splice(0)) w.reject(this.ended);
    });
  }
  send(obj: unknown) {
    this.proc.stdin!.write(`${JSON.stringify(obj)}\n`);
  }
  /// The first message `pred` takes (the test's deadline bounds the wait; a core that ended fails it at once).
  waitFor(pred: (m: any) => boolean): Promise<any> {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    if (this.ended) return Promise.reject(this.ended);
    return new Promise((resolve, reject) => this.#waiters.push({ pred, resolve, reject }));
  }
  call(id: number, call: string, params: unknown = {}) {
    this.send({ id, call, params });
    return this.waitFor((m) => m.id === id && ("ok" in m || "error" in m));
  }
  /// A subscribed topic's value now, its deltas applied.
  view(id: number): any {
    let v: any;
    for (const m of this.messages) {
      if (m.id !== id) continue;
      if ("value" in m) v = structuredClone(m.value);
      else if (Array.isArray(m.delta)) {
        for (const op of m.delta) {
          const at = op.path.slice(0, -1).reduce((o: any, k: any) => o?.[k], v);
          const last = op.path.at(-1);
          if ("set" in op) { if (op.path.length === 0) v = structuredClone(op.set); else at[last] = structuredClone(op.set); }
          else if ("append" in op && typeof op.append === "string") { if (op.path.length === 0) v += op.append; else at[last] += op.append; }
          else if ("append" in op) (op.path.length === 0 ? v : at[last]).push(...structuredClone(op.append));
          else if (op.remove) { if (Array.isArray(at)) at.splice(last, 1); else delete at[last]; }
        }
      }
    }
    return v;
  }
  /// Until the topic's value says what `pred` takes, or `ms` passed: then it fails saying what the value is.
  async until(id: number, pred: (v: any) => boolean, what: string, ms = 30_000) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.waitFor((m) => m.id === id && pred(this.view(id))),
      new Promise((resolve) => (timer = setTimeout(resolve, ms))),
    ]).finally(() => clearTimeout(timer));
    assert.ok(pred(this.view(id)), `${what}: ${JSON.stringify(this.view(id))?.slice(0, 1500)}`);
  }
}

/// A loopback cloud of the account routes alone (the station's are the station's, over the mesh).
class Cloud {
  server = http.createServer((req, res) => this.#take(req, res));
  origin = "";
  access = randomBytes(24).toString("base64url");
  refresh = randomBytes(24).toString("base64url");
  station: string;
  ips: string[];
  relay: string;
  sign: (ws: string, device: string) => string;
  hub: Hub | null;
  constructor(station: string, ips: string[], relay: string, sign: (ws: string, device: string) => string, hub: Hub | null = null) {
    this.station = station;
    this.ips = ips;
    this.relay = relay;
    this.sign = sign;
    this.hub = hub;
    this.server.on("upgrade", (req, socket) => {
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      if (this.hub && req.url === HUB_PATH) {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        this.hub.take(socket as import("node:net").Socket);
        return;
      }
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: stillfail-events\r\n\r\n`);
      socket.on("error", () => {});
      socket.on("data", () => {});
    });
  }
  listen() {
    return new Promise<this>((resolve) => this.server.listen(0, "127.0.0.1", () => {
      this.origin = `http://127.0.0.1:${(this.server.address() as any).port}`;
      resolve(this);
    }));
  }
  #json(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }
  #take(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const p = new URL(req.url!, this.origin).pathname;
      const now = Math.floor(Date.now() / 1000);
      const hub = this.hub ? { hub_url: this.hubUrl() } : {};
      if (p === "/v1/me") {
        return this.#json(res, 200, { user: { sub: "user-lin", email: "lin@example.com", name: "Lin" }, workspaces: [{ id: WS, name: "Probe", role: "owner", created_at: 1700000000, stations: 1, members: 1, ...hub }], relay_urls: [this.relay], invitations: [] });
      }
      if (p === `/v1/workspaces/${WS}`) {
        return this.#json(res, 200, { id: WS, name: "Probe", rev: 1, role: "owner", ...hub, members: [{ sub: "user-lin", email: "lin@example.com", role: "owner" }], stations: [{ id: this.station, name: "probe-station", online: true, ips: this.ips, endpoint_id: this.station, relay: this.relay }] });
      }
      if (this.hub && req.method === "POST" && p === "/v1/hub/token") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        this.hub.grants += 1;
        return this.#json(res, 200, { hub_url: this.hubUrl(), client_id: `cli-${String(body.pk_sha256 ?? "").slice(0, 16)}`, token: `hub.jwt.${this.hub.grants}`, expires_at: now + 3600, workspaces: [WS], read_only: false });
      }
      if (req.method === "POST" && p === `/v1/workspaces/${WS}/credential`) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        return this.#json(res, 200, { credential: this.sign(WS, String(body.device)), issued_at: now, expires_at: now + 3000, relay_url: this.relay });
      }
      if (p === "/v1/changelog") return this.#json(res, 200, { entries: [] });
      if (p === "/v1/auth/sessions") return this.#json(res, 200, { sessions: [] });
      return this.#json(res, 404, { error: "not_found" });
    });
  }
  hubUrl() {
    return `${this.origin.replace(/^http/, "ws")}${HUB_PATH}`;
  }
  close() {
    this.hub?.close();
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(r));
  }
}

const HUB_PATH = "/v1/hub/ws";

function hubFrame(socket: import("node:net").Socket, opcode: number, payload: Buffer) {
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  socket.write(Buffer.concat([head, payload]));
}

/// The path an OPEN asks (`[version, kind, flags, sid, ws, station, meta]`, its meta's `path`).
function openPath(payload: Buffer): string {
  let at = 8;
  at += 2 + payload.readUInt16BE(at);
  at += 2 + payload.readUInt16BE(at);
  const len = payload.readUInt32BE(at);
  return String(JSON.parse(payload.subarray(at + 4, at + 4 + len).toString("utf8")).path ?? "");
}

/// One socket of the made-up Monoid Hub, as the core sees it.
export type HubConn = { no: number; socket: import("node:net").Socket; swallowing: boolean; halfDead: boolean; deadAt: number; closed: boolean; closedAt: number; pings: number; deadPings: number; opens: number; swallowed: number; drips: number; deadDrips: number };

/// A made-up Monoid Hub (`streams-v1`) on the loopback cloud, carrying the station's presence but none of its streams:
/// every OPEN it hears is reset `unsupported` (RST 6), which the core carries on the P2P link at once
/// (`hub_can_fallback`), so what a page reads is the station's own over the mesh. `halfDead(conn, path)` turns a socket's
/// upstream silent (nothing the core sends arrives: no pong, no reset) while its downstream keeps dripping the station's
/// life every 100 ms and after each probe it does not answer, as a socket whose sending half died does. It dies in two
/// steps: at once it swallows every OPEN (no reset) but still answers probes, so the core keeps the socket and sends the
/// read asked next up it however slowly it runs; as the OPEN of a path containing `path` arrives (`deadAt`), its probes
/// go unanswered too.
export class Hub {
  conns: HubConn[] = [];
  grants = 0;
  #drips: NodeJS.Timeout[] = [];
  #deadOn = "";
  #waiters: (() => void)[] = [];
  /// The station it says is online (set as the station is made).
  station = "";
  /// Wakes whatever waits in `until`, for a change of the test's own its predicate reads.
  changed() {
    for (const w of this.#waiters.splice(0)) w();
  }
  /// Until `pred` holds of the Hub's sockets, or `ms` passed: then it fails saying what they are.
  until(pred: () => boolean, what: string, ms = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${what}: ${JSON.stringify(this.conns.map(({ socket, ...c }) => c))}`)), ms);
      const check = () => { if (pred()) { clearTimeout(timer); resolve(); } else this.#waiters.push(check); };
      check();
    });
  }
  take(socket: import("node:net").Socket) {
    const conn: HubConn = { no: this.conns.length + 1, socket, swallowing: false, halfDead: false, deadAt: 0, closed: false, closedAt: 0, pings: 0, deadPings: 0, opens: 0, swallowed: 0, drips: 0, deadDrips: 0 };
    this.conns.push(conn);
    socket.on("error", () => {});
    socket.on("close", () => { conn.closed = true; conn.closedAt = Date.now(); this.changed(); });
    const text = (v: unknown) => hubFrame(socket, 1, Buffer.from(JSON.stringify(v)));
    text({ type: "challenge", nonce: `nonce-${conn.no}` });
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const masked = (buf[1] & 0x80) !== 0;
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        const payload = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= buf[off + (i & 3)];
        const opcode = buf[0] & 0x0f;
        buf = buf.subarray(need);
        this.#heard(conn, opcode, payload, text);
      }
    });
  }
  #heard(conn: HubConn, opcode: number, payload: Buffer, text: (v: unknown) => void) {
    if (opcode === 1) {
      const frame = JSON.parse(payload.toString("utf8"));
      if (frame.type === "ping") conn.pings += 1;
      // (a probe that goes unanswered is followed at once by a drip, so a drip always comes after it)
      if (conn.halfDead) { if (frame.type === "ping") { conn.deadPings += 1; this.#drip(conn); } }
      else if (frame.type === "hello") text({ type: "welcome", caps: ["streams-v1", "connectors"] });
      else if (frame.type === "ping") text({ type: "pong", id: frame.id });
      else if (frame.type === "client.stations") text({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [{ station: this.station, status: "online", mode: "resident", epoch: conn.no, at: Date.now() }] });
      else if (frame.type === "connect.list") text({ type: "connect.list.ok", id: frame.id, workspace: frame.workspace, connects: [] });
    } else if (opcode === 2 && payload[1] === 1) {
      conn.opens += 1;
      if (conn.swallowing) {
        conn.swallowed += 1;
        if (!conn.halfDead && this.#deadOn !== "" && openPath(payload).includes(this.#deadOn)) {
          conn.halfDead = true;
          conn.deadAt = Date.now();
        }
      } else {
        // (RST unsupported: `[version, kind, flags, sid, code]`)
        const rst = Buffer.alloc(10);
        rst[0] = 1; rst[1] = 6; rst.writeUInt16BE(payload.readUInt16BE(2) & 4, 2); rst.writeUInt32BE(payload.readUInt32BE(4), 4); rst.writeUInt16BE(6, 8);
        hubFrame(conn.socket, 2, rst);
      }
    }
    this.changed();
  }
  /// The socket's upstream dies from now, its probes too once the OPEN of a path containing `path` came up it: its
  /// downstream drips the station's life every 100 ms from now, and at once after each probe it does not answer.
  halfDead(conn: HubConn, path: string) {
    conn.swallowing = true;
    this.#deadOn = path;
    this.#drips.push(setInterval(() => {
      if (!conn.closed) this.#drip(conn);
    }, 100));
  }
  #drip(conn: HubConn) {
    conn.drips += 1;
    if (conn.halfDead) conn.deadDrips += 1;
    hubFrame(conn.socket, 1, Buffer.from(JSON.stringify({ type: "client.life", workspace: WS, station: this.station, status: "online", mode: "resident", at: Date.now() })));
  }
  close() {
    for (const d of this.#drips) clearInterval(d);
    for (const c of this.conns) c.socket.destroy();
  }
}

async function relayUp(): Promise<string> {
  const dir = fresh("relay");
  fs.writeFileSync(path.join(dir, "relay.toml"), `enable_relay = true\nhttp_bind_addr = "127.0.0.1:0"\nenable_metrics = false\nenable_quic_addr_discovery = false\n`);
  const child = spawn(RELAY, ["--dev", "--config-path", path.join(dir, "relay.toml")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RUST_LOG: "info" } });
  children.push(child);
  let log = "";
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  const address = await given("the relay serving", () => /relay: serving on (127\.0\.0\.1:[1-9]\d*)/.exec(log)?.[1], () => log.slice(-2000));
  return `http://${address}`;
}

export type World = { station: Launched; data: string; id: string; door: Connection; core: Core; cloud: Cloud; st: string };

/// A station of workspace WS with one Claude account and the core of an owner signed in, linked to it over the mesh.
/// `claude`: what the station's Claude Code is instead of the fake that answers (fault-replica-retire-harness.ts `binOf`).
/// `hub`: a made-up Monoid Hub the cloud names for the workspace, and the core's env (its Hub timers shortened).
export async function coreAndStation(coreBin: string, claude?: string, hub?: { hub: Hub; env: Record<string, string> }): Promise<World> {
  const relay = await relayUp();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const s = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: WS, workspace_name: "Probe", name: "probe-station", peers: [{ id: s.id, name: "probe-station", ips: [] }], grant_keys: grantKeys };
  const p = await plane(() => ({ ...membership, workspaces: [], relay_url: relay, relay_urls: [relay] }));
  fs.mkdirSync(path.join(s.data, "mesh"), { recursive: true });
  fs.writeFileSync(path.join(s.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: s.id, origin: p.origin, relay_url: relay, relay_urls: [relay], revocations: [] }));
  const tools = binOf("r-reply");
  if (claude !== undefined) {
    fs.writeFileSync(path.join(tools, "claude"), claude);
    fs.chmodSync(path.join(tools, "claude"), 0o755);
  }
  const station = await launch(s.data, s.app, { PATH: tools, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(path.join(s.data, "run", "presence.json"))?.online === true, station.err);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const door = (await openAdminConn(ep, s.id, `127.0.0.1:${port}`, signMemberJwt(WS, ep.id()))).conn;
  if (hub) hub.hub.station = s.id;
  const cloud = await new Cloud(s.id, [`127.0.0.1:${port}`], relay, signMemberJwt, hub?.hub ?? null).listen();
  closers.push(() => { void cloud.close(); void ep.close(); });
  const dataDir = fresh("core-data");
  fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([{ sub: "user-lin", email: "lin@example.com", name: "Lin", picture: "", access: cloud.access, refresh: cloud.refresh, access_expires: 1900000000, session: WS }]));
  const core = new Core(coreBin, dataDir, cloud.origin, hub?.env ?? {});
  await core.waitFor((m) => m.id === 0 && m.auth);
  const device = await core.call(9001, "client.device", { app: "desktop", build: BUILD });
  assert.ok(!device.error, JSON.stringify(device));
  return { station, data: s.data, id: s.id, door, core, cloud, st: `${WS}/${s.id}` };
}

/// A request of the test's own on the member door (to set the station up or read what it says, never in the core's place).
export async function ask(door: Connection, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const stream = await door.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + p, headers: bytes ? { "content-type": "application/json", ...headers } : headers });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: head.status as number, text, json };
}
