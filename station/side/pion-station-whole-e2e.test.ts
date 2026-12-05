// Wave 16B/17A Real-Machine End-to-End Suite for `stillfail-station-pion` Whole Daemon (`whole_daemon.pion`):
// 1. `--version` advertises `roles:rig,whole` (W17A cutover) + `--smoke-js-lower` full Unicode parity.
// 2. SQLite handover barrier + >= 3 queued RPCs strict FIFO replay + direct iroh `stillfail/http/1` interop
//    (using production `station/src/mesh/wire.ts` `writeLine` / `Reader`, half-open SSE without client FIN,
//    `ownPorts` refusal, and `tcp: true` / `probe: true`).
// 3. REAL Rust Launcher + MB Front (`front.sock`):
//    - Cryptographically signed Ed25519 JWT member auth on `stillfail/admin/1` (`ALPN`) stream 1 +
//      streams 2..N (`/status`, `/sessions`, `/threads/:id/messages`, `/chats`, `/search` Unicode,
//      half-open `/events` SSE with `running=1`, `OLDEST_CORE` 426 gate, truncated body 400);
//    - Anti-privilege-escalation: roster station calling `POST /sessions` over `PEER_BYTES_ALPN` returns `403`;
//    - Production `stillfail/http/1` (`PEER_HTTP_ALPN`) over `front.sock` using `writeLine`/`Reader` to real
//      local loopback HTTP + SSE + TCP echo servers + `ownPorts` refusal;
//    - Backpressured large Drive upload/download (4 MiB) with slow reader verifying bounded RSS;
//    - 60 sequential requests over real launcher + `front.sock` verifying `/proc/<pid>/fd` zero growth;
//    - Inherited `mcpFd` + MCP lifecycle (`chat_create`, `chat_list`, `search`, `job_start`, `job_list`, archive -> 401);
//    - Real `SIGUSR2` `Pion Whole -> Pion Whole` hot handover preserving live `sleep 30` job PID + visible in
//      new daemon's `job_list`, plus sessions/messages/tokens intact and zero orphans.
// 4. `BecameRig` mode switch: live presence frame marking station rig-only triggers handover stop cleanly.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { createSocket as createUdpSocket } from "node:dgram";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer as createNetServer, type Server as NetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { WebSocketServer } from "ws";
import { type Entry, apply as lockApply, endpointBytes, entryHash, genesis as lockGenesis, signedBytes } from "../../shared/lock.ts";
import { loadMesh, type Connection, type Endpoint } from "../src/mesh/native.ts";
import { PEER_ALPN, PEER_BYTES_ALPN } from "../src/mesh/peer.ts";
import { PEER_HTTP_ALPN } from "../src/mesh/peer-http.ts";
import { ALPN as ADMIN_ALPN } from "../src/mesh/serve.ts";
import { Reader, writeLine } from "../src/mesh/wire.ts";
import { sfb1Seal } from "../src/replica/crypto.ts";
import { grantContext, seal as vaultSeal, TAG as VAULT_TAG } from "../src/vault/crypto.ts";
import { makeCa as makeTestCa, makeLeaf as makeTestLeaf, pem as pemCert } from "../src/secret-run/x509.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const endpoints: Endpoint[] = [];
const servers: (HttpServer | NetServer | WebSocketServer)[] = [];
const extraPids: number[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-whole-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function openFdCount(pid: number): number {
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return -1;
  }
}

function rssBytesOf(pid: number): number {
  try {
    const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/);
    return Number(statm[1] ?? 0) * 4096;
  } catch {
    return 0;
  }
}

after(async () => {
  for (const s of servers.splice(0)) {
    try {
      if ("closeAllConnections" in s && typeof s.closeAllConnections === "function") s.closeAllConnections();
      s.close();
    } catch {}
  }
  for (const p of extraPids.splice(0)) {
    try { process.kill(-p, "SIGKILL"); } catch {}
    try { process.kill(p, "SIGKILL"); } catch {}
  }
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        if (c.pid) process.kill(-c.pid, "SIGKILL");
      } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  const toClose = endpoints.splice(0);
  if (toClose.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(toClose.map((ep) => ep.close())),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  for (const d of dirs) {
    for (const data of [d, join(d, "data")]) {
      for (const f of ["run/station.json", "run/front.pid", "run/hub.json"]) {
        try {
          const text = readFileSync(join(data, f), "utf8");
          const pid = Number(f.endsWith(".pid") ? text.trim() : JSON.parse(text).pid);
          if (pid > 1 && pid !== process.pid) {
            try { process.kill(pid, "SIGKILL"); } catch {}
          }
        } catch {}
      }
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function resolvePionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const out = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  if (!existsSync(out)) {
    execFileSync("bash", [join(root, "pion/station-host/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function resolveLauncherBinary(): string {
  if (process.env.STILLFAIL_LAUNCHER && existsSync(process.env.STILLFAIL_LAUNCHER)) {
    return process.env.STILLFAIL_LAUNCHER;
  }
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "launcher", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-station.exe" : "stillfail-station");
  assert.ok(existsSync(candidate), `launcher binary not found at ${candidate}`);
  return candidate;
}

function readProcCmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    if (process.platform === "darwin") {
      const r = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
      if (r.status === 0) return r.stdout.trim();
    }
    return "";
  }
}

/// The launcher's front (only ever `stillfail-pion --builder mesh` now), its pid.
async function assertPionFront(data: string): Promise<number> {
  const pid = await until("pion front pid", () => {
    try {
      const p = Number(readFileSync(join(data, "run/front.pid"), "utf8").trim());
      return Number.isInteger(p) && p > 0 && isAlive(p) ? p : null;
    } catch {
      return null;
    }
  }, 15_000);
  const cmd = readProcCmdline(pid);
  assert.ok(
    cmd.includes("stillfail-pion") && cmd.includes("--builder") && cmd.includes("mesh"),
    `expected the Pion front (stillfail-pion --builder mesh), got pid=${pid} cmdline=${cmd}`,
  );
  return pid;
}

function resolvePionFrontBinary(): string {
  if (process.env.STILLFAIL_PION_READER && existsSync(process.env.STILLFAIL_PION_READER)) {
    return process.env.STILLFAIL_PION_READER;
  }
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion");
  assert.ok(existsSync(candidate), `pion front binary not found at ${candidate}`);
  return candidate;
}

function resolveRunnerBinary(): string {
  if (process.env.STILLFAIL_RUNNER && existsSync(process.env.STILLFAIL_RUNNER)) {
    return process.env.STILLFAIL_RUNNER;
  }
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "runner", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-runner.exe" : "stillfail-runner");
  assert.ok(existsSync(candidate), `runner binary not found at ${candidate}`);
  return candidate;
}

function resolveMeshAddon() {
  if (!process.env.STILLFAIL_MESH_NATIVE) {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "mesh", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const candidate = join(dir, "mesh.node");
    if (existsSync(candidate)) process.env.STILLFAIL_MESH_NATIVE = candidate;
  }
  return loadMesh();
}

async function pickFreeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createUdpSocket("udp4");
    s.once("error", reject);
    s.bind(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function until<T>(
  what: string,
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  ms = 15_000,
): Promise<T> {
  const end = Date.now() + ms;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ""}`);
}

function httpCall(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeGrantKeysAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signMemberJwt = (claims: {
    ws: string;
    device: string;
    sub: string;
    email: string;
    name: string;
    role: string;
    exp?: number;
    iat?: number;
    sid?: string;
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws: claims.ws,
        device: claims.device,
        sub: claims.sub,
        email: claims.email,
        name: claims.name,
        role: claims.role,
        iat: claims.iat ?? nowSec - 10,
        exp: claims.exp ?? nowSec + 3600,
        sid: claims.sid ?? "sid-1",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signMemberJwt };
}

function seedWholeDataDir(
  data: string,
  stationSeed: Buffer,
  stationId: string,
  peerId: string,
  driveRoot: string,
  ws = "ws-whole-e2e",
  grantKeys: Record<string, unknown> = {},
  origin = "",
  peerIps: string[] = [],
) {
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });
  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  const cloudObj = {
    origin,
    station: stationId,
    workspace: ws,
    workspace_name: "Whole E2E WS",
    name: "pion-whole-e2e",
    relay_url: "",
    relay_urls: [],
    grant_keys: grantKeys,
    peers: [{ id: peerId, name: "peer-station", ...(peerIps.length > 0 ? { ips: peerIps } : {}) }],
    revocations: [],
  };
  writeFileSync(join(data, "mesh/cloud.json"), JSON.stringify(cloudObj), { mode: 0o600 });
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({ engine: "pion", driveRoots: [driveRoot] }) + "\n",
  );
}

function startWholeInboundTellCollector(
  ep: Endpoint,
  replyFor?: (msg: { workspace: string; request: any }) => Record<string, unknown>,
): Array<{ workspace: string; request: any }> {
  const received: Array<{ workspace: string; request: any }> = [];
  (async () => {
    for (;;) {
      let accepted: any;
      try {
        accepted = await ep.accept();
      } catch {
        break;
      }
      if (!accepted) break;
      const conn = accepted.conn ?? accepted;
      (async () => {
        try {
          for (let stream = await conn.acceptBi(); stream; stream = await conn.acceptBi()) {
            const s = stream;
            (async () => {
              try {
                const chunks: Buffer[] = [];
                for (;;) {
                  const c = await s.read();
                  if (c === null) break;
                  chunks.push(c);
                }
                const line = Buffer.concat(chunks).toString("utf8").trim();
                let replyObj: Record<string, unknown> = { result: { ok: true } };
                if (line) {
                  try {
                    const parsed = JSON.parse(line);
                    received.push(parsed);
                    if (replyFor) replyObj = replyFor(parsed);
                  } catch {}
                }
                await s.write(Buffer.from(JSON.stringify(replyObj) + "\n"));
                await s.finish();
              } catch {}
            })();
          }
        } catch {}
      })();
    }
  })();
  return received;
}

interface WholeHandle {
  child: ChildProcess;
  ctrl: Duplex;
  messages: Record<string, unknown>[];
  stderr: () => string;
  meshAddr: () => string | null;
  sendCtrl: (obj: Record<string, unknown>) => void;
  waitExit: (ms?: number) => Promise<number | null>;
}

function startWholeDaemon(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
): WholeHandle {
  const child = spawn(
    bin,
    ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5", ...extraArgs],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_NO_DHT: "1",
        ...extraEnv,
      },
    },
  );
  children.push(child);
  const ctrl = (child.stdio as unknown[])[5] as Duplex;
  const messages: Record<string, unknown>[] = [];
  let ctrlBuf = "";
  ctrl.on("data", (chunk: Buffer) => {
    ctrlBuf += chunk.toString("utf8");
    let nl = ctrlBuf.indexOf("\n");
    while (nl >= 0) {
      const line = ctrlBuf.slice(0, nl).trim();
      ctrlBuf = ctrlBuf.slice(nl + 1);
      if (line) {
        try { messages.push(JSON.parse(line)); } catch {}
      }
      nl = ctrlBuf.indexOf("\n");
    }
  });
  let errText = "";
  child.stderr?.on("data", (c: Buffer) => { errText += c.toString("utf8"); });
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  return {
    child,
    ctrl,
    messages,
    stderr: () => errText,
    meshAddr: () => {
      const m = /sockets=\["(127\.0\.0\.1:\d+)"/.exec(errText);
      return m ? m[1]! : null;
    },
    sendCtrl: (obj) => { ctrl.write(JSON.stringify(obj) + "\n"); },
    waitExit: (ms = 10_000) => Promise.race([
      exitPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`whole_daemon did not exit in ${ms}ms; stderr:\n${errText}`)), ms)),
    ]),
  };
}

async function peerRpc(
  ep: Endpoint,
  stationId: string,
  addr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail?: Buffer,
  timeoutMs = 8_000,
): Promise<{ result: any; binary: Buffer | null }> {
  const run = async () => {
    const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, PEER_BYTES_ALPN);
    try {
      const stream = await conn.openBi();
      const env: Record<string, unknown> = { workspace, request };
      if (binaryTail) env.bytes = true;
      await stream.write(Buffer.from(JSON.stringify(env) + "\n"));
      if (binaryTail && binaryTail.length > 0) {
        await stream.write(binaryTail);
      }
      await stream.finish();
      const chunks: Buffer[] = [];
      for (;;) {
        const c = await stream.read();
        if (c === null) break;
        chunks.push(c);
      }
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(10);
      const headerStr = (nl >= 0 ? all.subarray(0, nl) : all).toString("utf8").trim();
      const tail = nl >= 0 && nl + 1 < all.length ? all.subarray(nl + 1) : null;
      const parsed = JSON.parse(headerStr);
      if ("error" in parsed) throw new Error(String(parsed.error));
      return { result: parsed.result, binary: parsed.bytes ? (tail ?? Buffer.alloc(0)) : null };
    } finally {
      await conn.close(0, "done");
    }
  };
  return Promise.race([
    run(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`peerRpc(${String(request.method)}) timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

async function openAdminConn(
  ep: Endpoint,
  stationId: string,
  addr: string,
  credential: string,
  lock?: Record<string, unknown>,
): Promise<{ conn: Connection; ctrl: Awaited<ReturnType<Connection["openBi"]>>; ctrlReader: Reader; helloReply: any }> {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, ADMIN_ALPN);
  const ctrl = await conn.openBi();
  const payload: Record<string, unknown> = { credential };
  if (lock) payload.lock = lock;
  await writeLine(ctrl, payload);
  const ctrlReader = new Reader(ctrl);
  const helloReply = await ctrlReader.line();
  return { conn, ctrl, ctrlReader, helloReply };
}

async function adminCall(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
  timeoutMs = 15_000,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const run = async () => {
    const stream = await conn.openBi();
    await writeLine(stream, { method, path, headers });
    if (body && body.length > 0) {
      await stream.write(body);
    }
    await stream.finish();
    const reader = new Reader(stream);
    const head = await reader.line();
    assert.ok(head && typeof head.status === "number", `expected admin head json, got: ${JSON.stringify(head)}`);
    const respBody = await reader.rest();
    return { status: head.status, headers: head.headers ?? {}, body: respBody };
  };
  return Promise.race([
    run(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`adminCall(${method} ${path}) timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

async function startLocalTestServices(): Promise<{ httpPort: number; tcpPort: number; pushSse: (msg: string) => void }> {
  const sseRes: import("node:http").ServerResponse[] = [];
  const httpSrv = createHttpServer((req, res) => {
    if (req.url === "/hello") {
      res.writeHead(200, { "content-type": "application/json", "x-upstream": "local-ok" });
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }));
      return;
    }
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: ready\ndata: initial-chunk\n\n");
      sseRes.push(res);
      req.on("close", () => {
        const idx = sseRes.indexOf(res);
        if (idx >= 0) sseRes.splice(idx, 1);
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  servers.push(httpSrv);
  await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", () => r()));
  const httpAddr = httpSrv.address();
  const httpPort = typeof httpAddr === "object" && httpAddr ? httpAddr.port : 0;

  const tcpSrv = createNetServer((sock) => {
    sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("ECHO:"), d])));
  });
  servers.push(tcpSrv);
  await new Promise<void>((r) => tcpSrv.listen(0, "127.0.0.1", () => r()));
  const tcpAddr = tcpSrv.address();
  const tcpPort = typeof tcpAddr === "object" && tcpAddr ? tcpAddr.port : 0;

  return {
    httpPort,
    tcpPort,
    pushSse: (msg: string) => {
      for (const r of sseRes) {
        r.write(`event: tick\ndata: ${msg}\n\n`);
      }
    },
  };
}

const bin = resolvePionBinary();

test("W16B.1: --version advertises roles:rig,whole and --smoke-js-lower passes full 0x0001..=0x1E950 + Final_Sigma + NULL + >4096B parity", { skip: "obsolete pion/station-main private --smoke-js-lower CLI flag (--version covered by cli-e2e and rig-e2e)" }, () => {
  const ver = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(
    ver.stdout.trim(),
    "stillfail-station-pion 0.1.0 roles:rig,whole commands:id,status,lock,channel,enroll,update,heap,admin,worktree",
  );

  const jsl = spawnSync(bin, ["--smoke-js-lower"], { encoding: "utf8", timeout: 15_000 });
  assert.equal(jsl.status, 0, jsl.stderr);
  const out = JSON.parse(jsl.stdout.trim());
  assert.equal(out.ok, true);
  assert.ok(out.codepoints >= 120_000, `expected >= 120000 codepoints checked, got ${out.codepoints}`);
  assert.equal(out.final_sigma, true);
  assert.equal(out.null, true);
  assert.ok(out.long_bytes > 4096, `expected long_bytes > 4096, got ${out.long_bytes}`);
});

test("W16B.2: SQLite handover barrier + >= 3 queued RPCs strict FIFO replay + direct iroh stillfail/http/1 (wire.ts)", { skip: "obsolete pion/station-main pre-lock mesh barrier (station-host acquires hub.json lock before binding mesh, matching Node)" }, async () => {
  const addon = resolveMeshAddon();
  const data = freshDir("barrier-data");
  const drive = freshDir("barrier-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_HTTP_ALPN, ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerEp);
  const ws = "ws-barrier";
  seedWholeDataDir(data, stSeed, stationId, peerEp.id(), drive, ws);

  const prev = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(prev);
  assert.ok(prev.pid && prev.pid > 1);
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "run/hub.json"), JSON.stringify({ pid: prev.pid }) + "\n");

  const wd = startWholeDaemon(bin, data);
  await until("ready while predecessor alive", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("whole_daemon mesh bound", () => wd.meshAddr());

  // While predecessor is STILL ALIVE:
  // `serving("mcp")` MUST NOT be emitted before `on_predecessor_gone` opens the primary store and
  // marks the role ready; otherwise the Rust launcher immediately commits `has taken over` when
  // the predecessor exits (letting the updater delete `app.old`) before primary store open succeeds.
  assert.equal(
    wd.messages.find((m) => m.serving === "mcp"),
    undefined,
    "serving mcp must not be emitted while predecessor is alive",
  );
  assert.equal(existsSync(join(data, "run/mcp.json")), false, "mcp.json must not be written before predecessor exits");
  assert.equal(existsSync(join(data, "stillfail.db")), false, "SQLite DB must not be opened before predecessor exits");

  // Queue >= 3 sequential RPCs on ONE connection BEFORE predecessor exits -> must wait until
  // predecessor exits, then replay FIFO and all complete cleanly!
  const fifoConn = await peerEp.connect({ id: stationId, relays: [], ips: [meshAddr] }, PEER_BYTES_ALPN);
  let completedCount = 0;
  const queuedStreams: Promise<any>[] = [];
  for (let idx = 1; idx <= 3; idx++) {
    const s = await fifoConn.openBi();
    await writeLine(s, { workspace: ws, request: { method: "describe", seq: idx } });
    await s.finish();
    await new Promise((r) => setTimeout(r, 25));
    queuedStreams.push(
      (async () => {
        const rd = new Reader(s);
        const ans = await rd.line();
        completedCount++;
        return ans;
      })(),
    );
  }
  // Also queue `task.prepare` + `task.start` while predecessor is still alive: replay must NOT run
  // until `mcp_srv` is listening and `jobs.notify_url` has the real non-zero MCP port.
  const notifySess = "s-ho-notify";
  const notifyKey = "k-ho-notify";
  {
    const sp = await fifoConn.openBi();
    await writeLine(sp, {
      workspace: ws,
      request: {
        method: "task.prepare",
        session: notifySess,
        key: notifyKey,
        spec: {
          name: "check-notify-port",
          command: 'printf "NOTIFY=%s\\n" "$STILLFAIL_JOB_NOTIFY"',
        },
      },
    });
    await sp.finish();
    await new Promise((r) => setTimeout(r, 25));
    queuedStreams.push(
      (async () => {
        const rd = new Reader(sp);
        const ans = await rd.line();
        completedCount++;
        return ans;
      })(),
    );
    const ss = await fifoConn.openBi();
    await writeLine(ss, {
      workspace: ws,
      request: { method: "task.start", session: notifySess, key: notifyKey, small: true },
    });
    await ss.finish();
    await new Promise((r) => setTimeout(r, 25));
    queuedStreams.push(
      (async () => {
        const rd = new Reader(ss);
        const ans = await rd.line();
        completedCount++;
        return ans;
      })(),
    );
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(completedCount, 0, "no queued RPC may complete while predecessor is alive");
  assert.equal(existsSync(join(data, "stillfail.db")), false, "SQLite DB still unopened while 5 RPCs queued");

  // End predecessor -> atomic takeover -> all 5 queued RPCs replay FIFO after MCP listens!
  prev.kill("SIGKILL");
  await new Promise<void>((r) => prev.once("exit", () => r()));

  const fifoAnswers = await Promise.all(queuedStreams);
  await fifoConn.close(0, "done");
  assert.equal(fifoAnswers.length, 5);
  for (let i = 0; i < 3; i++) {
    assert.equal(fifoAnswers[i].result.mode, "full");
    assert.equal(fifoAnswers[i].result.primaryOpen, true);
  }
  assert.equal(fifoAnswers[3].result.prepared, true);
  assert.equal(fifoAnswers[4].result.key, notifyKey);
  assert.equal(JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8")).pid, wd.child.pid);
  assert.equal(existsSync(join(data, "stillfail.db")), true, "SQLite DB opened after predecessor exited");

  const mcpMsg = await until("serving mcp after handover completes", () => wd.messages.find((m) => m.serving === "mcp"));
  const mcpPort = Number(mcpMsg.port);
  assert.ok(mcpPort > 0);
  // Confirm the queued `task.start` received the real non-zero `STILLFAIL_JOB_NOTIFY` URL (never `:0/`).
  const notifyDone = await until("queued notify task exited", async () => {
    const g = (await peerRpc(peerEp, stationId, meshAddr, ws, { method: "task.get", session: notifySess, key: notifyKey })).result;
    return g?.job?.state === "exited" ? g : null;
  }, 10_000);
  assert.equal(notifyDone.job.exitCode, 0, JSON.stringify(notifyDone));
  const notifyLog = (await peerRpc(peerEp, stationId, meshAddr, ws, { method: "task.log", session: notifySess, key: notifyKey, lines: 20 })).result;
  assert.ok(
    String(notifyLog.log ?? "").includes(`NOTIFY=http://127.0.0.1:${mcpPort}/job-notify`),
    `queued task.start must receive real MCP notify port ${mcpPort}, got: ${JSON.stringify(notifyLog)}`,
  );
  const postMcp = await httpCall(mcpPort, "POST", "/mcp", { "content-type": "application/json" }, "{}");
  assert.equal(postMcp.status, 401, `expected 401 (ready, no bearer) after handover, got ${postMcp.status}`);

  // Direct iroh `stillfail/http/1` interop using production `wire.ts` `writeLine` / `Reader` (HTTP + half-open SSE + TCP + ownPorts)!
  const svc = await startLocalTestServices();
  const httpConn = await peerEp.connect({ id: stationId, relays: [], ips: [meshAddr] }, PEER_HTTP_ALPN);
  try {
    // 1. Normal HTTP proxy
    const s1 = await httpConn.openBi();
    await writeLine(s1, { workspace: ws, port: svc.httpPort, method: "GET", path: "/hello", headers: [] });
    await s1.finish();
    const r1 = new Reader(s1);
    const h1 = await r1.line();
    assert.equal(h1.status, 200);
    const b1 = JSON.parse((await r1.rest()).toString("utf8"));
    assert.equal(b1.ok, true);
    assert.equal(b1.path, "/hello");

    // 2. Half-open SSE over direct iroh `stillfail/http/1` WITHOUT calling `finish()`!
    const s2 = await httpConn.openBi();
    await writeLine(s2, { workspace: ws, port: svc.httpPort, method: "GET", path: "/sse", headers: [] });
    const r2 = new Reader(s2);
    const h2 = await r2.line();
    assert.equal(h2.status, 200);
    let sseBuf = r2.carry.toString("utf8");
    while (!sseBuf.includes("initial-chunk")) {
      const c = await s2.read();
      assert.notEqual(c, null);
      sseBuf += c!.toString("utf8");
    }
    svc.pushSse("direct-live-1");
    while (!sseBuf.includes("direct-live-1")) {
      const c = await s2.read();
      assert.notEqual(c, null);
      sseBuf += c!.toString("utf8");
    }
    await s2.finish();

    // 3. `ownPorts` refusal (mcpPort)
    const s3 = await httpConn.openBi();
    await writeLine(s3, { workspace: ws, port: mcpPort, method: "GET", path: "/healthz", headers: [] });
    await s3.finish();
    const r3 = new Reader(s3);
    const h3 = await r3.line();
    assert.equal(h3.status, 403, `ownPort mcpPort must be refused with 403, got ${JSON.stringify(h3)}`);

    // 4. `tcp: true` probe + raw tunnel
    const s4 = await httpConn.openBi();
    await writeLine(s4, { workspace: ws, port: svc.tcpPort, tcp: true, probe: true });
    await s4.finish();
    const r4 = new Reader(s4);
    assert.equal((await r4.line()).status, 200);

    const s5 = await httpConn.openBi();
    await writeLine(s5, { workspace: ws, port: svc.tcpPort, tcp: true });
    const r5 = new Reader(s5);
    assert.equal((await r5.line()).status, 200);
    await s5.write(Buffer.from("ping-tcp"));
    let echoBuf = r5.carry.toString("utf8");
    while (!echoBuf.includes("ECHO:ping-tcp")) {
      const c = await s5.read();
      assert.notEqual(c, null);
      echoBuf += c!.toString("utf8");
    }
    await s5.finish();
  } finally {
    await httpConn.close(0, "done");
  }

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.2b: Queued stillfail/http/1 targeting inherited mcpFd port during handover is refused 403 by ownPorts on replay", { skip: "obsolete pion/station-main pre-lock mesh barrier (station-host acquires hub.json lock before binding mesh)" }, async () => {
  const addon = resolveMeshAddon();
  const data = freshDir("whole-fd-ownports-data");
  const drive = freshDir("whole-fd-ownports-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_HTTP_ALPN, ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerEp);
  const ws = "ws-fd-ownports";
  seedWholeDataDir(data, stSeed, stationId, peerEp.id(), drive, ws);

  const prev = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(prev);
  assert.ok(prev.pid && prev.pid > 1);
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "run/hub.json"), JSON.stringify({ pid: prev.pid }) + "\n");

  const mcpSrv: NetServer = createNetServer();
  const lbSrv: NetServer = createNetServer();
  await new Promise<void>((r) => mcpSrv.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => lbSrv.listen(0, "127.0.0.1", () => r()));
  const knownMcpPort = (mcpSrv.address() as { port: number }).port;
  const mcpFd = (mcpSrv as unknown as { _handle: { fd: number } })._handle.fd;
  const lbFd = (lbSrv as unknown as { _handle: { fd: number } })._handle.fd;
  assert.ok(knownMcpPort > 0 && mcpFd >= 0 && lbFd >= 0);

  let child: ChildProcess | null = null;
  let parentClosed = false;
  const closeParents = async () => {
    if (parentClosed) return;
    parentClosed = true;
    await new Promise<void>((r) => mcpSrv.close(() => r()));
    await new Promise<void>((r) => lbSrv.close(() => r()));
  };
  try {
    child = spawn(
      bin,
      ["run", "--whole-daemon", "--data", data, "--launcher-fds", "3,4,5"],
      {
        stdio: ["ignore", "pipe", "pipe", mcpFd, lbFd, "pipe"],
        env: {
          ...process.env,
          STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
          STILLFAIL_NO_DISCOVERY: "1",
          STILLFAIL_NO_DHT: "1",
        },
      },
    );
    children.push(child);
    // Child owns duplicated fds 3 and 4; close parent's handles so parent never accepts on them.
    await closeParents();
    const ctrl = (child.stdio as unknown[])[5] as Duplex;
    const messages: Record<string, unknown>[] = [];
    let ctrlBuf = "";
    ctrl.on("data", (chunk: Buffer) => {
      ctrlBuf += chunk.toString("utf8");
      let nl = ctrlBuf.indexOf("\n");
      while (nl >= 0) {
        const line = ctrlBuf.slice(0, nl).trim();
        ctrlBuf = ctrlBuf.slice(nl + 1);
        if (line) {
          try { messages.push(JSON.parse(line)); } catch {}
        }
        nl = ctrlBuf.indexOf("\n");
      }
    });
    let errText = "";
    child.stderr?.on("data", (c: Buffer) => { errText += c.toString("utf8"); });
    const exitPromise = new Promise<number | null>((resolve) => { child!.once("exit", (code) => resolve(code)); });

    await until("ready while predecessor alive", () => messages.find((m) => m.ready === true));
    assert.equal(messages.find((m) => m.serving === "mcp"), undefined, "serving mcp must not be emitted before handover");
    const meshAddr = await until("mesh bound", () => {
      const m = /sockets=\["(127\.0\.0\.1:\d+)"/.exec(errText);
      return m ? m[1] : null;
    });

    // Queue a `stillfail/http/1` request targeting the inherited `knownMcpPort` BEFORE predecessor exits!
    // No `--launcher-ports` is set, so `ownPorts` relies solely on `st.mcp_srv.port()` being populated
    // before `mark_role_ready()` flushes `pending_peer_http_streams`.
    const httpConn = await peerEp.connect({ id: stationId, relays: [], ips: [meshAddr] }, PEER_HTTP_ALPN);
    const s = await httpConn.openBi();
    await writeLine(s, { workspace: ws, port: knownMcpPort, method: "GET", path: "/healthz", headers: [] });
    await s.finish();
    let replied = false;
    const replyPromise = (async () => {
      const r = new Reader(s);
      const head = await r.line();
      replied = true;
      return head;
    })();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(replied, false, "queued stillfail/http/1 stream must wait while predecessor is alive");

    prev.kill("SIGKILL");
    await new Promise<void>((r) => prev.once("exit", () => r()));

    const head = await Promise.race([
      replyPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout waiting for replayed stillfail/http/1 ownPorts 403")), 10_000)),
    ]);
    await httpConn.close(0, "done");
    assert.equal(head.status, 403, `replayed stillfail/http/1 to inherited mcpFd port ${knownMcpPort} must be refused 403, got ${JSON.stringify(head)}`);

    const mcpMsg = await until("serving mcp on inherited fd port", () => messages.find((m) => m.serving === "mcp"));
    assert.equal(Number(mcpMsg.port), knownMcpPort);

    ctrl.write(JSON.stringify({ op: "stop" }) + "\n");
    assert.equal(await exitPromise, 0, errText);
  } finally {
    await closeParents();
  }
});

test("W16B.3-6: REAL Rust Launcher + Pion Front: admin/1 JWT auth, anti-escalation 403, http/1 wire.ts, backpressured 4MiB Drive, 60-req zero-fd-leak, MCP + SIGUSR2 handover preserving live job", { skip: "obsolete pion/station-main describe.mode/primaryOpen contract (covered by pion/station-host/tests/e2e/drive-members.test.ts and cross-engine-handover.test.ts)" }, async () => {
  const launcher = resolveLauncherBinary();
  const pionFrontBin = resolvePionFrontBinary();
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const app = freshDir("whole-launcher-app");
  const data = freshDir("whole-launcher-data");
  const drive = freshDir("whole-launcher-drive");
  mkdirSync(join(app, "station"), { recursive: true });
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(pionFrontBin, installedPionFront);
  chmodSync(installedPionFront, 0o755);
  writeFileSync(join(app, "station", "main.js"), "process.exit(99);\n");
  writeFileSync(join(app, "BUILD"), "9916\n");

  const installedPion = join(app, "station", "stillfail-station-pion");
  copyFileSync(bin, installedPion);
  chmodSync(installedPion, 0o755);

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const peerStation = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_HTTP_ALPN, ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerStation);

  const memberEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(memberEp);

  const roguePeer = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_HTTP_ALPN, ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(roguePeer);

  const frontPort = await pickFreeUdpPort();
  const frontAddr = `127.0.0.1:${frontPort}`;
  const ws = "ws-whole-live";
  seedWholeDataDir(data, stSeed, stationId, peerStation.id(), drive, ws, grantKeys);

  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      // Keep standard POSIX utilities (`sh`, `sleep` for Part G `job_start`) while preventing
      // `POST /threads/:id/messages` from spawning a real `stillfail-runner` or host `claude`.
      PATH: "/usr/bin:/bin",
      STILLFAIL_RUNNER: join(app, "no-such-stillfail-runner"),
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: installedPion,
      STILLFAIL_STATION_ENGINE: "pion",
      STILLFAIL_STATION_ENGINE_STRICT: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: frontAddr,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });
  const lcExit = new Promise<number | null>((resolve) => lc.once("exit", (code) => resolve(code)));

  const readHubPid = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch { return null; }
  };
  const readMcpPort = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/mcp.json"), "utf8"));
      return typeof j.port === "number" && j.port > 0 ? j.port : null;
    } catch { return null; }
  };
  const readAdminPort = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/ports.json"), "utf8"));
      return typeof j.admin === "number" && j.admin > 0 ? j.admin : null;
    } catch { return null; }
  };

  let pid1: number;
  try {
    pid1 = await until("whole_daemon hub.json pid", () => readHubPid(), 15_000);
  } catch (e) {
    throw new Error(`${(e as Error).message}\nlauncher logs:\n${logs}`);
  }
  const adminPort = await until("admin port", () => readAdminPort(), 10_000);
  const mcpPort = await until("mcp.json port", () => readMcpPort(), 10_000);
  await until("/healthz 200", async () => (await httpCall(adminPort, "GET", "/healthz")).status === 200, 10_000);
  await assertPionFront(data);
  await until("front.sock bound & describe ready", async () => {
    try {
      const r = await peerRpc(peerStation, stationId, frontAddr, ws, { method: "describe" }, undefined, 3_000);
      return r.result?.mode === "full" && r.result?.primaryOpen === true ? r : null;
    } catch { return null; }
  }, 15_000);

  // ── Part A: Fail-closed rogue peer rejection + Anti-privilege-escalation (roster station POST /sessions -> 403) ──
  await assert.rejects(
    () => peerRpc(roguePeer, stationId, frontAddr, ws, { method: "describe" }, undefined, 4_000),
    /not another station|outside|refused|closed|error/i,
    "rogue peer RPC must be fail-closed rejected",
  );
  // Roster station attempting to forge owner headers and call POST /sessions MUST get 403!
  const escRes = await peerRpc(peerStation, stationId, frontAddr, ws, {
    method: "http",
    httpMethod: "POST",
    path: "/sessions",
    headers: [
      ["x-stillfail-email", "evil@example.com"],
      ["x-stillfail-role", "owner"],
      ["content-type", "application/json"],
    ],
    body: JSON.stringify({ key: "forged-session", title: "Should Fail" }),
  });
  assert.equal(escRes.result.status, 403, `roster station POST /sessions MUST return 403, got: ${JSON.stringify(escRes.result)}`);

  // Forged JWT on `stillfail/admin/1` MUST be refused on stream 1!
  const wrongDeviceJwt = signMemberJwt({
    ws,
    device: peerStation.id(), // wrong device id for roguePeer
    sub: "u-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "owner",
  });
  const badAdmin = await openAdminConn(roguePeer, stationId, frontAddr, wrongDeviceJwt);
  assert.ok(badAdmin.helloReply?.error, `expected refusal on wrong-device JWT, got: ${JSON.stringify(badAdmin.helloReply)}`);
  await badAdmin.conn.close(0, "done");

  // ── Part B: `stillfail/admin/1` Cryptographic Member Auth + AdminApi + Unicode Search + OLDEST_CORE + Truncated Body ──
  const memberJwt = signMemberJwt({
    ws,
    device: memberEp.id(),
    sub: "u-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "owner",
  });
  const { conn: adminConn, helloReply } = await openAdminConn(memberEp, stationId, frontAddr, memberJwt);
  assert.equal(helloReply?.ok, true, `admin hello failed: ${JSON.stringify(helloReply)}`);
  assert.equal(helloReply?.role, "owner");

  try {
    // OLDEST_CORE floor check on `/status` (`COUNTED_FROM=1000 <= 1001 < OLDEST_CORE=7917`)
    const oldCoreResp = await adminCall(adminConn, "GET", "/status", { "stillfail-build": "1001" });
    assert.equal(oldCoreResp.status, 426, `expected 426 for old core build, got ${oldCoreResp.status}`);

    // Truncated fixed Content-Length body MUST return 400 (never dispatched!)
    const truncResp = await adminCall(
      adminConn,
      "POST",
      "/sessions",
      { "content-type": "application/json", "content-length": "500" },
      Buffer.from('{"key":"trunc"}'),
    );
    assert.equal(truncResp.status, 400, `truncated body must return 400, got ${truncResp.status}`);

    const statusResp = await adminCall(adminConn, "GET", "/status");
    assert.equal(statusResp.status, 200, statusResp.body.toString("utf8"));
    const statusJson = JSON.parse(statusResp.body.toString("utf8"));
    assert.equal(statusJson.station, stationId);
    assert.equal(statusJson.workspace, ws);

    const sessCreate = await adminCall(
      adminConn,
      "POST",
      "/sessions",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ key: "sess-unicode-1", title: "Greek & Turkish" })),
    );
    assert.equal(sessCreate.status, 200, sessCreate.body.toString("utf8"));
    const createdSess = JSON.parse(sessCreate.body.toString("utf8"));
    const threadId = Number(createdSess.thread);
    assert.ok(threadId > 0);

    const post1 = await adminCall(
      adminConn,
      "POST",
      `/threads/${threadId}/messages`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ text: "Άννα İZMİR 300K" })),
    );
    assert.equal(post1.status, 200);

    const post2 = await adminCall(
      adminConn,
      "POST",
      `/threads/${threadId}/messages`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ text: "only mİx here" })),
    );
    assert.equal(post2.status, 200);

    const chatsResp = await adminCall(adminConn, "GET", "/chats");
    assert.equal(chatsResp.status, 200);
    const chatsList = JSON.parse(chatsResp.body.toString("utf8"));
    assert.ok(Array.isArray(chatsList) && chatsList.length >= 1, `expected non-empty chats array, got: ${chatsResp.body.toString("utf8")}`);

    // A read made right after a write sees it, also when it is answered by a read worker on its own connection.
    const entriesResp = await adminCall(adminConn, "GET", `/threads/${threadId}/entries`);
    assert.equal(entriesResp.status, 200, entriesResp.body.toString("utf8"));
    const entriesText = entriesResp.body.toString("utf8");
    assert.ok(entriesText.includes("only mİx here"), `entries read after the post: ${entriesText.slice(0, 400)}`);
    if (process.env.STILLFAIL_READ_THREADS !== "0") {
      assert.ok(logs.includes("read workers took their first read"), `reads go to the read workers; logs:\n${logs.slice(-2000)}`);
    }

    const searchHit = await adminCall(adminConn, "GET", `/search?q=${encodeURIComponent("άννα 300k")}`);
    assert.equal(searchHit.status, 200);
    const msgGroup = (JSON.parse(searchHit.body.toString("utf8")).groups ?? []).find((g: any) => g.kind === "message");
    assert.ok(msgGroup && msgGroup.hits.length >= 1, "expected Unicode search hit");

    const searchNoMix = await adminCall(adminConn, "GET", "/search?q=mix");
    assert.equal(searchNoMix.status, 200);
    const noMixMsg = (JSON.parse(searchNoMix.body.toString("utf8")).groups ?? []).find((g: any) => g.kind === "message");
    assert.equal(noMixMsg?.hits?.length ?? 0, 0, "mix MUST NOT falsely match mİx");

    // ── Part C: Half-open `/events?running=1` SSE over `stillfail/admin/1` (NO client FIN, single subscription!) ──
    const sseStream = await adminConn.openBi();
    await writeLine(sseStream, { method: "GET", path: "/events?running=1", headers: {} });
    const sseReader = new Reader(sseStream);
    const sseHead = await sseReader.line();
    assert.equal(sseHead.status, 200);
    assert.equal(sseHead.headers["stillfail-follows"], "running", `expected stillfail-follows=running, got ${JSON.stringify(sseHead.headers)}`);
    let sseText = sseReader.carry.toString("utf8");
    const readSseUntil = async (needle: string, timeoutMs = 6_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!sseText.includes(needle) && Date.now() < deadline) {
        const c = await Promise.race([
          sseStream.read(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout waiting for SSE '${needle}'; got:\n${sseText}`)), Math.max(100, deadline - Date.now()))),
        ]);
        assert.notEqual(c, null, `SSE stream ended before '${needle}'`);
        sseText += c!.toString("utf8");
      }
      assert.ok(sseText.includes(needle));
    };
    await readSseUntil("event: made");
    const postLive = await adminCall(
      adminConn,
      "POST",
      `/threads/${threadId}/messages`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ text: "live-sse-ping" })),
    );
    assert.equal(postLive.status, 200);
    await readSseUntil("live-sse-ping");
    await sseStream.finish();

    // ── Part D: Backpressured 4 MiB Drive Upload + Slow-Reader Download + OLDEST_CORE on Drive ──
    mkdirSync(join(drive, "nested"), { recursive: true });
    const oldDriveRead = await adminCall(
      adminConn,
      "GET",
      `/drive/read?root=${encodeURIComponent(drive)}&path=nested/blob.bin&offset=0&length=1048576`,
      { "stillfail-build": "1001" },
    );
    assert.equal(oldDriveRead.status, 426, "OLDEST_CORE must gate Drive download fast path");

    const bigPayload = randomBytes(4 * 1024 * 1024);
    const upResp = await adminCall(
      adminConn,
      "PUT",
      `/drive/upload?root=${encodeURIComponent(drive)}&path=nested/big.bin&id=up-big&offset=0&total=${bigPayload.length}&replace=1`,
      { "content-type": "application/octet-stream", "content-length": String(bigPayload.length) },
      bigPayload,
      30_000,
    );
    assert.equal(upResp.status, 200, upResp.body.toString("utf8"));
    assert.equal(JSON.parse(upResp.body.toString("utf8")).have, bigPayload.length);

    // Slow-reader download of 4 MiB file: pause briefly every 256 KiB and check daemon RSS stays bounded!
    const rssBefore = rssBytesOf(pid1);
    const dlStream = await adminConn.openBi();
    await writeLine(dlStream, {
      method: "GET",
      path: `/drive/read?root=${encodeURIComponent(drive)}&path=nested/big.bin&offset=0&length=${bigPayload.length}`,
      headers: {},
    });
    await dlStream.finish();
    const dlReader = new Reader(dlStream);
    const dlHead = await dlReader.line();
    assert.equal(dlHead.status, 200);
    assert.equal(dlHead.headers["stillfail-total"], String(bigPayload.length));
    const dlParts: Buffer[] = dlReader.carry.length > 0 ? [dlReader.carry] : [];
    let gotBytes = dlReader.carry.length;
    let nextPause = 256 * 1024;
    for (;;) {
      const c = await dlStream.read();
      if (c === null) break;
      dlParts.push(c);
      gotBytes += c.length;
      if (gotBytes >= nextPause) {
        nextPause += 256 * 1024;
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const dlBuf = Buffer.concat(dlParts);
    assert.equal(Buffer.compare(dlBuf, bigPayload), 0, "4 MiB backpressured Drive download must match 1:1");
    const rssAfter = rssBytesOf(pid1);
    if (rssBefore > 0 && rssAfter > 0) {
      const rssGrowthMb = (rssAfter - rssBefore) / (1024 * 1024);
      assert.ok(rssGrowthMb < 32, `expected bounded RSS during slow 4MiB download, grew by ${rssGrowthMb.toFixed(1)} MiB`);
    }

    // ── Part E: `stillfail/http/1` over `front.sock` using production `wire.ts` `writeLine`/`Reader` ──
    const svc = await startLocalTestServices();
    const frontHttpConn = await peerStation.connect({ id: stationId, relays: [], ips: [frontAddr] }, PEER_HTTP_ALPN);
    try {
      const hs1 = await frontHttpConn.openBi();
      await writeLine(hs1, { workspace: ws, port: svc.httpPort, method: "GET", path: "/hello", headers: [] });
      await hs1.finish();
      const hr1 = new Reader(hs1);
      const hh1 = await hr1.line();
      assert.equal(hh1.status, 200);
      assert.equal(JSON.parse((await hr1.rest()).toString("utf8")).ok, true);

      // Half-open SSE over `front.sock` `stillfail/http/1` WITHOUT client FIN
      const hs2 = await frontHttpConn.openBi();
      await writeLine(hs2, { workspace: ws, port: svc.httpPort, method: "GET", path: "/sse", headers: [] });
      const hr2 = new Reader(hs2);
      const hh2 = await hr2.line();
      assert.equal(hh2.status, 200);
      let fsse = hr2.carry.toString("utf8");
      while (!fsse.includes("initial-chunk")) {
        const c = await hs2.read();
        assert.notEqual(c, null);
        fsse += c!.toString("utf8");
      }
      svc.pushSse("front-live-1");
      while (!fsse.includes("front-live-1")) {
        const c = await hs2.read();
        assert.notEqual(c, null);
        fsse += c!.toString("utf8");
      }
      await hs2.finish();

      // `ownPorts` refusal over `front.sock`
      const hs3 = await frontHttpConn.openBi();
      await writeLine(hs3, { workspace: ws, port: adminPort, method: "GET", path: "/healthz", headers: [] });
      await hs3.finish();
      const hr3 = new Reader(hs3);
      assert.equal((await hr3.line()).status, 403);

      // `socket: true` WebSocket forwarding over `front.sock` (`preview.ts` 5-byte `[kind: u8][len: u32be][payload]` framing)
      // with `Origin: http://localhost:<port>` + `Authorization` passthrough, `sec-websocket-protocol: r3.echo`,
      // 8 x 4 MiB downlink backpressure, AND 24 x 1 MiB slow-upstream uplink backpressure!
      const wsUpstreamHttp = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
      const wsUpstream = new WebSocketServer({
        noServer: true,
        maxPayload: 32 * 1024 * 1024,
        handleProtocols: (protos) => (protos.has("r3.echo") ? "r3.echo" : false),
      });
      servers.push(wsUpstreamHttp, wsUpstream);
      await new Promise<void>((r) => wsUpstreamHttp.listen(0, "127.0.0.1", () => r()));
      const wsUpPort = (wsUpstreamHttp.address() as { port: number }).port;

      wsUpstreamHttp.on("upgrade", (req, socket, head) => {
        if (req.url === "/ws") {
          // R5 Item 4: enforce `Origin: http://localhost:<port>` AND `Authorization: Bearer r5-secret`!
          if (req.headers.origin !== `http://localhost:${wsUpPort}` || req.headers.authorization !== "Bearer r5-secret") {
            socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
          }
        }
        wsUpstream.handleUpgrade(req, socket, head, (wsConn) => {
          wsUpstream.emit("connection", wsConn, req);
        });
      });

      let uplinkGotMsgs = 0;
      let uplinkGotBytes = 0;
      const uplinkSha = createHash("sha256");
      let uplinkDoneResolve: (() => void) | null = null;
      const uplinkDone = new Promise<void>((r) => { uplinkDoneResolve = r; });

      wsUpstream.on("connection", (sock, req) => {
        if (req.url === "/bulk32") {
          // R5 Item 2a: 8 x 4 MiB binary WS messages (33,554,432 bytes)
          const fourMb = Buffer.alloc(4 * 1024 * 1024, 0x5a);
          let idx = 0;
          const sendNext = () => {
            if (idx >= 8) {
              sock.close(1000, "bulk32-done");
              return;
            }
            const frame = Buffer.from(fourMb);
            frame[0] = idx & 0xff;
            idx++;
            sock.send(frame, { binary: true }, (err) => {
              if (!err) setImmediate(sendNext);
            });
          };
          sendNext();
          return;
        }
        if (req.url === "/slow-uplink") {
          // R5 Item 2b: Pause reading underlying TCP socket for 2s to force true uplink backpressure!
          const rawSock = (sock as any)._socket as import("node:net").Socket | undefined;
          if (rawSock) {
            rawSock.pause();
            setTimeout(() => rawSock.resume(), 2000);
          }
          sock.on("message", (data) => {
            const b = Buffer.from(data as Buffer);
            uplinkSha.update(b);
            uplinkGotMsgs++;
            uplinkGotBytes += b.length;
            if (uplinkGotMsgs === 24 && uplinkDoneResolve) {
              uplinkDoneResolve();
              uplinkDoneResolve = null;
            }
          });
          return;
        }
        sock.on("message", (data, isBinary) => {
          if (isBinary) {
            sock.send(Buffer.concat([Buffer.from([0xaa]), Buffer.from(data as Buffer)]), { binary: true });
          } else {
            sock.send(`WS-ECHO:${data.toString("utf8")}`);
          }
        });
      });

      const wsStream = await frontHttpConn.openBi();
      await writeLine(wsStream, {
        workspace: ws,
        port: wsUpPort,
        path: "/ws",
        headers: [
          ["sec-websocket-protocol", "r3.echo"],
          ["authorization", "Bearer r5-secret"],
        ],
        socket: true,
      });
      const wsReader = new Reader(wsStream);
      const wsHead = await wsReader.line();
      assert.equal(wsHead.status, 101, `expected 101 for socket:true WS proxy with localhost origin + auth, got ${JSON.stringify(wsHead)}`);
      const wsProtoHdr = (wsHead.headers as [string, string][]).find(([k]) => k.toLowerCase() === "sec-websocket-protocol");
      assert.equal(wsProtoHdr?.[1], "r3.echo", `expected sec-websocket-protocol=r3.echo, got ${JSON.stringify(wsHead.headers)}`);
      const encodeWsFrame = (kind: number, payload: Buffer) => {
        const hdr = Buffer.allocUnsafe(5);
        hdr[0] = kind;
        hdr.writeUInt32BE(payload.length, 1);
        return Buffer.concat([hdr, payload]);
      };
      await wsStream.write(encodeWsFrame(1, Buffer.from("hello-ws-r5", "utf8")));
      await wsStream.write(encodeWsFrame(2, Buffer.from([1, 2, 3, 4])));
      let wsRaw = wsReader.carry;
      const readWsFrameFrom = async (s: typeof wsStream, state: { buf: Buffer }): Promise<{ kind: number; payload: Buffer } | null> => {
        while (state.buf.length < 5) {
          const c = await s.read();
          if (c === null) return null;
          state.buf = Buffer.concat([state.buf, c]);
        }
        const kind = state.buf[0]!;
        const len = state.buf.readUInt32BE(1);
        while (state.buf.length < 5 + len) {
          const c = await s.read();
          if (c === null) return null;
          state.buf = Buffer.concat([state.buf, c]);
        }
        const payload = state.buf.subarray(5, 5 + len);
        state.buf = state.buf.subarray(5 + len);
        return { kind, payload };
      };
      const wsState = { buf: wsRaw };
      const f1 = await readWsFrameFrom(wsStream, wsState);
      assert.ok(f1);
      assert.equal(f1!.kind, 1);
      assert.equal(f1!.payload.toString("utf8"), "WS-ECHO:hello-ws-r5");
      const f2 = await readWsFrameFrom(wsStream, wsState);
      assert.ok(f2);
      assert.equal(f2!.kind, 2);
      assert.deepEqual(f2!.payload, Buffer.from([0xaa, 1, 2, 3, 4]));
      const closePayload = Buffer.allocUnsafe(2);
      closePayload.writeUInt16BE(1000, 0);
      await wsStream.write(encodeWsFrame(8, closePayload));
      await wsStream.finish();

      // R5 Item 2a: 8 x 4 MiB (> 2 MiB hard cap!) WS binary frames + 2s client read pause -> 100% SHA-256 intact, 0 reset!
      const expWsSha = createHash("sha256");
      const base4Mb = Buffer.alloc(4 * 1024 * 1024, 0x5a);
      for (let i = 0; i < 8; i++) {
        const f = Buffer.from(base4Mb);
        f[0] = i & 0xff;
        expWsSha.update(f);
      }
      const expWsDigest = expWsSha.digest("hex");
      const wsBulkStream = await frontHttpConn.openBi();
      await writeLine(wsBulkStream, { workspace: ws, port: wsUpPort, path: "/bulk32", headers: [], socket: true });
      const wsBulkReader = new Reader(wsBulkStream);
      const wsBulkHead = await wsBulkReader.line();
      assert.equal(wsBulkHead.status, 101);
      // Pause reading for 2 seconds to force 64 KiB chunked downlink WS backpressure!
      await new Promise((r) => setTimeout(r, 2000));
      const bulkState = { buf: wsBulkReader.carry };
      const actWsSha = createHash("sha256");
      let wsMsgs = 0;
      let wsBytes = 0;
      for (;;) {
        const fr = await readWsFrameFrom(wsBulkStream, bulkState);
        if (!fr) break;
        if (fr.kind === 2) {
          actWsSha.update(fr.payload);
          wsMsgs++;
          wsBytes += fr.payload.length;
        } else if (fr.kind === 8) {
          break;
        }
      }
      assert.equal(wsMsgs, 8, `expected all 8 x 4MiB WS messages without reset, got ${wsMsgs}`);
      assert.equal(wsBytes, 8 * 4 * 1024 * 1024);
      assert.equal(actWsSha.digest("hex"), expWsDigest, "8x4 MiB backpressured WS SHA-256 mismatch");
      await wsBulkStream.finish();

      // R5 Item 2b: True uplink backpressure — local WS pauses reading 2s while client pushes 24 x 1 MiB frames -> 100% received, 0 reset!
      const expUpSha = createHash("sha256");
      const base1Mb = Buffer.alloc(1024 * 1024, 0x3c);
      const wsUpStream = await frontHttpConn.openBi();
      await writeLine(wsUpStream, { workspace: ws, port: wsUpPort, path: "/slow-uplink", headers: [], socket: true });
      const wsUpReader = new Reader(wsUpStream);
      const wsUpHead = await wsUpReader.line();
      assert.equal(wsUpHead.status, 101);
      for (let i = 0; i < 24; i++) {
        const f = Buffer.from(base1Mb);
        f[0] = i & 0xff;
        expUpSha.update(f);
        await wsUpStream.write(encodeWsFrame(2, f));
      }
      await Promise.race([
        uplinkDone,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`uplink backpressure timeout: got ${uplinkGotMsgs}/24 (${uplinkGotBytes}B)`)), 20_000)),
      ]);
      assert.equal(uplinkGotMsgs, 24);
      assert.equal(uplinkGotBytes, 24 * 1024 * 1024);
      assert.equal(uplinkSha.digest("hex"), expUpSha.digest("hex"), "24x1 MiB uplink backpressured WS SHA-256 mismatch");
      await wsUpStream.finish();

      // 16 MiB `tcp: true` backpressure test over `front.sock`: client pauses reading for 2.5s ->
      // MUST receive 100% of 16 MiB bytes with matching SHA-256 and zero stream reset!
      const bigTcpSize = 16 * 1024 * 1024;
      const bigTcpChunk = randomBytes(64 * 1024);
      const expectedSha = createHash("sha256");
      for (let off = 0; off < bigTcpSize; off += bigTcpChunk.length) {
        expectedSha.update(bigTcpChunk);
      }
      const expectedDigest = expectedSha.digest("hex");
      const bulkTcpSrv = createNetServer((sock) => {
        let sent = 0;
        const pump = () => {
          while (sent < bigTcpSize) {
            const ok = sock.write(bigTcpChunk);
            sent += bigTcpChunk.length;
            if (!ok) {
              sock.once("drain", pump);
              return;
            }
          }
          sock.end();
        };
        pump();
      });
      servers.push(bulkTcpSrv);
      await new Promise<void>((r) => bulkTcpSrv.listen(0, "127.0.0.1", () => r()));
      const bulkTcpPort = (bulkTcpSrv.address() as { port: number }).port;

      const bpStream = await frontHttpConn.openBi();
      await writeLine(bpStream, { workspace: ws, port: bulkTcpPort, tcp: true });
      const bpReader = new Reader(bpStream);
      const bpHead = await bpReader.line();
      assert.equal(bpHead.status, 200);
      const actualSha = createHash("sha256");
      let totalGot = 0;
      if (bpReader.carry.length > 0) {
        actualSha.update(bpReader.carry);
        totalGot += bpReader.carry.length;
      }
      // Pause reading for 2.5s to force backpressure on upstream TCP socket!
      await new Promise((r) => setTimeout(r, 2500));
      for (;;) {
        const c = await bpStream.read();
        if (c === null) break;
        actualSha.update(c);
        totalGot += c.length;
      }
      assert.equal(totalGot, bigTcpSize, `expected all 16 MiB (${bigTcpSize}B) without truncation/reset, got ${totalGot}B`);
      assert.equal(actualSha.digest("hex"), expectedDigest, "16 MiB backpressured tcp tunnel SHA-256 mismatch");
    } finally {
      await frontHttpConn.close(0, "done");
    }

    // ── Part F: 60 Sequential Requests over `front.sock` -> `/proc/<pid>/fd` ZERO Growth! ──
    // Warm up 2 requests first, then measure fd baseline.
    await adminCall(adminConn, "GET", "/status");
    await new Promise((r) => setTimeout(r, 100));
    const fdsBefore = openFdCount(pid1);
    for (let i = 0; i < 60; i++) {
      const r = await adminCall(adminConn, "GET", "/status");
      assert.equal(r.status, 200);
    }
    await new Promise((r) => setTimeout(r, 150));
    const fdsAfter = openFdCount(pid1);
    if (fdsBefore > 0 && fdsAfter > 0) {
      assert.ok(
        fdsAfter - fdsBefore <= 2,
        `front.sock fd leak detected! fdsBefore=${fdsBefore} fdsAfter=${fdsAfter} (+${fdsAfter - fdsBefore} over 60 requests)`,
      );
    }
  } finally {
    await adminConn.close(0, "done");
  }

  // ── Part G: Inherited `mcpFd` + MCP Lifecycle + Start Live `sleep 30` Job Before Handover ──
  const dbCheck = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokRow = dbCheck.prepare("SELECT token FROM sessions WHERE key = ?").get("sess-unicode-1") as { token: string } | undefined;
  dbCheck.close();
  assert.ok(tokRow && /^[0-9a-f]{64}$/.test(tokRow.token), `expected 64-hex (32B) CSPRNG token, got: ${tokRow?.token}`);
  const bearerToken = tokRow!.token;

  const mcpCall = async (token: string, toolName: string, args: Record<string, unknown>) => {
    const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } };
    return httpCall(
      mcpPort,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        host: `127.0.0.1:${mcpPort}`,
      },
      JSON.stringify(rpc),
    );
  };

  const mcpCreate = await mcpCall(bearerToken, "chat_create", {
    key: "sess-from-mcp",
    for: "person",
    title: "Created via MCP",
    text: "mcp-sentinel-phrase",
  });
  assert.equal(mcpCreate.status, 200, mcpCreate.body);
  assert.notEqual(JSON.parse(mcpCreate.body).result?.isError, true, `chat_create failed: ${mcpCreate.body}`);

  const mcpList = await mcpCall(bearerToken, "chat_list", {});
  assert.equal(mcpList.status, 200, mcpList.body);
  assert.ok(mcpList.body.includes("Created via MCP"), `chat_list missing MCP chat: ${mcpList.body}`);

  const mcpSearch = await mcpCall(bearerToken, "search", { query: "mcp-sentinel-phrase" });
  assert.equal(mcpSearch.status, 200, mcpSearch.body);
  assert.ok(mcpSearch.body.includes("mcp-sentinel-phrase"), `MCP search missing hit: ${mcpSearch.body}`);

  // Start a long-running job (`sleep 30`) via MCP BEFORE `SIGUSR2` handover!
  const jobStartResp = await mcpCall(bearerToken, "job_start", {
    command: "sleep 30",
    name: "handover-survivor",
  });
  assert.equal(jobStartResp.status, 200, jobStartResp.body);
  const jobListBefore = await mcpCall(bearerToken, "job_list", {});
  assert.equal(jobListBefore.status, 200, jobListBefore.body);
  assert.ok(jobListBefore.body.includes("handover-survivor"), `job_list missing started job: ${jobListBefore.body}`);

  const dbJobs = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const jobRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("handover-survivor") as { id: string; pgid: number } | undefined;
  dbJobs.close();
  assert.ok(jobRow && jobRow.pgid > 1, `expected persisted running job PGID in SQLite, got: ${JSON.stringify(jobRow)}`);
  const liveJobId = jobRow!.id;
  const liveJobPid = jobRow!.pgid;
  extraPids.push(liveJobPid);
  assert.equal(isAlive(liveJobPid), true, `job pid ${liveJobPid} should be alive before SIGUSR2`);

  // R5 Item 1 (migrated to unified `--sessions` worker handover): Seed ONE unclaimed bystander runner
  // (`claude-bystander-unclaimed`, owned by NO session) before `SIGUSR2` handover and assert it is NEVER attached.
  const bystanderProc = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(bystanderProc);
  assert.ok(bystanderProc.pid && bystanderProc.pid > 1);
  mkdirSync(join(data, "run", "runners"), { recursive: true });
  const bystanderSockPath = join(data, "run", "runners", "claude-bystander-unclaimed.sock");
  let bystanderAttached = false;
  const bystanderSrv = createNetServer((sock) => {
    bystanderAttached = true;
    sock.destroy();
  });
  servers.push(bystanderSrv);
  await new Promise<void>((r) => bystanderSrv.listen(bystanderSockPath, () => r()));
  writeFileSync(
    join(data, "run", "runners", "claude-bystander-unclaimed.json"),
    JSON.stringify({
      id: "claude-bystander-unclaimed",
      runner: bystanderProc.pid,
      pid: bystanderProc.pid,
      pgid: bystanderProc.pid,
      startedAt: Date.now(),
      socket: bystanderSockPath,
    }) + "\n",
  );

  // ── Part H: Real Rust Launcher `SIGUSR2` Hot Handover (`Pion Whole -> Pion Whole`) ──
  // Live `sleep 30` job MUST SURVIVE handover and remain visible in the new daemon's `job_list`!
  process.kill(lc.pid!, "SIGUSR2");
  const pid2 = await until("new whole_daemon pid after SIGUSR2", () => {
    const p = readHubPid();
    return p && p !== pid1 ? p : null;
  }, 20_000);
  await until("old whole_daemon pid1 exited cleanly", () => !isAlive(pid1), 15_000);
  assert.notEqual(pid2, pid1);

  // CRITICAL: job started before `SIGUSR2` MUST STILL BE ALIVE, bystander MUST NOT be attached,
  // and unified `<data>/run/handover.json` must be unlinked after takeover!
  assert.equal(isAlive(liveJobPid), true, `running job pid ${liveJobPid} was killed during SIGUSR2 handover!`);
  assert.equal(bystanderAttached, false, "unclaimed bystander runner MUST NOT be attached");
  await until("unified handover.json unlinked after takeover", () => !existsSync(join(data, "run", "handover.json")), 10_000);
  bystanderProc.kill("SIGKILL");

  await until("new whole_daemon MCP ready after handover", async () => {
    const r = await mcpCall(bearerToken, "job_list", {});
    return r.status === 200 && r.body.includes("handover-survivor") ? r : null;
  }, 15_000);

  // Cleanly stop the surviving job via MCP `job_stop`
  const jobStopResp = await mcpCall(bearerToken, "job_stop", { id: liveJobId });
  assert.equal(jobStopResp.status, 200, jobStopResp.body);

  // Verify old token & messages survived handover, then archive -> immediate 401!
  const postHandoverSearch = await mcpCall(bearerToken, "search", { query: "άννα 300k" });
  assert.equal(postHandoverSearch.status, 200, postHandoverSearch.body);
  assert.ok(postHandoverSearch.body.includes("Άννα") || postHandoverSearch.body.includes("sess-unicode-1"));

  const { conn: adminConn2, helloReply: hello2 } = await openAdminConn(memberEp, stationId, frontAddr, memberJwt);
  assert.equal(hello2?.ok, true);
  // Verify session metadata survived handover via `GET /sessions/sess-unicode-1`!
  const sessAfter = await adminCall(adminConn2, "GET", "/sessions/sess-unicode-1");
  assert.equal(sessAfter.status, 200, sessAfter.body.toString("utf8"));
  const sessAfterJson = JSON.parse(sessAfter.body.toString("utf8"));
  assert.equal(sessAfterJson.session?.key, "sess-unicode-1", `expected sess-unicode-1 after handover, got: ${JSON.stringify(sessAfterJson)}`);
  const archResp = await adminCall(adminConn2, "POST", "/sessions/sess-unicode-1/archive");
  assert.equal(archResp.status, 200, archResp.body.toString("utf8"));
  await adminConn2.close(0, "done");

  const revokedMcp = await mcpCall(bearerToken, "chat_list", {});
  assert.equal(revokedMcp.status, 401, `archived session token must immediately return 401, got ${revokedMcp.status}`);

  // Clean launcher shutdown -> zero orphans
  lc.kill("SIGTERM");
  assert.equal(await Promise.race([lcExit, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]), 0, logs);
  await until("whole_daemon pid2 exited cleanly", () => !isAlive(pid2), 10_000);
});

test("W16B.7: BecameRig mode switch triggers handover stop when live presence transitions station to rig-only", async () => {
  const addon = resolveMeshAddon();
  const data = freshDir("became-rig-data");
  const drive = freshDir("became-rig-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  // Local mock cloud presence WS server: on connect, sends a `state` frame promoting the already-rig
  // joined workspace `ws-rig-only` to home (removing the full workspace) -> `whole_daemon` detects
  // `is_rig_only` (`BecameRig`) and triggers clean handover stop!
  const wsHttp = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: wsHttp });
  servers.push(wsHttp, wss);
  wss.on("connection", (wsSock) => {
    wsSock.send(
      JSON.stringify({
        type: "state",
        workspace: "ws-rig-only",
        workspace_name: "Rig Only WS",
        name: "pion-became-rig",
        peers: [],
        workspaces: [],
        revocations: [],
      }),
    );
  });
  await new Promise<void>((r) => wsHttp.listen(0, "127.0.0.1", () => r()));
  const wsAddr = wsHttp.address();
  const wsPort = typeof wsAddr === "object" && wsAddr ? wsAddr.port : 0;

  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(drive, { recursive: true });
  writeFileSync(join(data, "mesh/secret.key"), stSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: `http://127.0.0.1:${wsPort}`,
      station: stationId,
      workspace: "ws-home-full",
      workspace_name: "Home Full WS",
      name: "pion-became-rig",
      relay_url: "",
      relay_urls: [],
      grant_keys: {},
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: "ws-rig-only",
          workspace_name: "Rig Only WS",
          name: "pion-became-rig",
          peers: [],
          revocations: [],
          rig: {
            owner: "u-owner",
            owner_email: "owner@example.com",
            owner_name: "Owner",
            person: "a".repeat(64),
            at: Math.floor(Date.now() / 1000),
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion", driveRoots: [drive] }) + "\n");
  const wd = startWholeDaemon(bin, data);
  const exitCode = await wd.waitExit(12_000);
  assert.equal(exitCode, 0, `expected clean BecameRig stop exit 0, got ${exitCode}; stderr:\n${wd.stderr()}`);
  assert.ok(
    wd.stderr().includes("station became rig-only: triggering handover to rig process"),
    `expected BecameRig log message, got:\n${wd.stderr()}`,
  );
});

test("W16B.8: Control stream 1 idle exemption + live revocation kicks active stillfail/admin/1 connection immediately", { skip: "obsolete pion/station-main STILLFAIL_PION_STREAM_IDLE_MS env knob (station-host uses standard mesh_door hello timeout)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("rev-idle-data");
  const drive = freshDir("rev-idle-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const memberEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(memberEp);

  const ws = "ws-rev-idle";
  let liveWsSock: import("ws").WebSocket | null = null;
  const wsHttp = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server: wsHttp });
  servers.push(wsHttp, wss);
  wss.on("connection", (sock) => {
    liveWsSock = sock;
  });
  await new Promise<void>((r) => wsHttp.listen(0, "127.0.0.1", () => r()));
  const wsPort = (wsHttp.address() as { port: number }).port;

  seedWholeDataDir(data, stSeed, stationId, memberEp.id(), drive, ws, grantKeys, `http://127.0.0.1:${wsPort}`);

  // Set generic peer-http idle sweep to 1000ms so any non-exempt stream idle > 1s is closed.
  const wd = startWholeDaemon(bin, data, { STILLFAIL_PEER_HTTP_IDLE_MS: "1000" });
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("presence WS connected", () => liveWsSock !== null, 10_000);

  const nowSec = Math.floor(Date.now() / 1000);
  const jwt1 = signMemberJwt({
    ws,
    device: memberEp.id(),
    sub: "u-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "owner",
    iat: nowSec - 10,
    exp: nowSec + 3600,
    sid: "sid-live-1",
  });
  const { conn: adminConn, ctrl, ctrlReader, helloReply } = await openAdminConn(memberEp, stationId, meshAddr, jwt1);
  assert.equal(helloReply?.ok, true, `admin hello failed: ${JSON.stringify(helloReply)}`);

  const st1 = await adminCall(adminConn, "GET", "/status");
  assert.equal(st1.status, 200);

  // R4 Item 6: Unauthenticated stream 1 (incomplete/no valid `hello`) MUST be closed by the 1000ms idle sweep,
  // while authenticated stream 1 is exempt and survives 1600ms idle + renewal!
  const unauthConn = await memberEp.connect({ id: stationId, relays: [], ips: [meshAddr] }, ADMIN_ALPN);
  const unauthCtrl = await unauthConn.openBi();
  // Write 1 partial byte so QUIC transmits the stream open frame to the server without completing hello.
  await unauthCtrl.write(Buffer.from("{"));

  // Sleep 1600ms (> 1000ms idle sweep) with BOTH streams idle:
  await new Promise((r) => setTimeout(r, 1600));

  // Unauthenticated stream 1 MUST have been closed/reset by idle sweep!
  let unauthClosed = false;
  try {
    const c = await Promise.race([
      unauthCtrl.read(),
      new Promise<string>((r) => setTimeout(() => r("timeout"), 1500)),
    ]);
    unauthClosed = c === null;
  } catch {
    unauthClosed = true;
  }
  assert.equal(unauthClosed, true, "unauthenticated stream 1 must be reaped by idle sweep");
  try { await unauthConn.close(0, "done"); } catch {}

  const jwt2 = signMemberJwt({
    ws,
    device: memberEp.id(),
    sub: "u-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "owner",
    iat: nowSec - 5,
    exp: nowSec + 7200,
    sid: "sid-live-1",
  });
  await writeLine(ctrl, { credential: jwt2 });
  const renewReply = await ctrlReader.line();
  assert.equal(renewReply?.ok, true, `control stream 1 renewal after idle failed: ${JSON.stringify(renewReply)}`);
  const st2 = await adminCall(adminConn, "GET", "/status");
  assert.equal(st2.status, 200);

  // R3 Item 1a: Push live revocation via cloud presence `state` frame -> active connection
  // MUST be kicked immediately (`credential_revoked`), so subsequent GET /status fails!
  liveWsSock!.send(
    JSON.stringify({
      type: "state",
      workspace: ws,
      workspace_name: "Whole E2E WS",
      name: "pion-whole-e2e",
      peers: [{ id: memberEp.id(), name: "peer-station" }],
      revocations: [{ kind: "sub", id: "u-alice", at: nowSec + 60 }],
    }),
  );

  await until("active admin connection kicked after live revocation", async () => {
    try {
      await adminCall(adminConn, "GET", "/status", {}, undefined, 1500);
      return false;
    } catch {
      return true;
    }
  }, 8_000);

  try { await adminConn.close(0, "done"); } catch {}
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.9: Real personal lock (onPersonalLock) rejects app device removed from personal lock while admitting active device", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("person-lock-data");
  const drive = freshDir("person-lock-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epGood = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epRemoved = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epGood, epRemoved);

  const ws = "ws-person-lock";
  const edKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return { hex, id: `ed25519:${hex}`, sign: (b: Buffer) => cryptoSign(null, b, privateKey).toString("hex") };
  };
  const signEntry = (e: Omit<Entry, "sig">, k: ReturnType<typeof edKey>): Entry =>
    ({ ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

  const firstDev = { signer: edKey(), base: edKey(), pkey: edKey() };
  const removedDev = { signer: edKey(), base: edKey(), pkey: edKey() };

  // Build personal lock chain for u-alice: genesis(firstDev) -> add(removedDev) -> device.remove(removedDev)
  const personalChain: Entry[] = [];
  const pushP = (arr: Entry[], kind: string, body: unknown, by: ReturnType<typeof edKey>) => {
    const last = arr[arr.length - 1];
    arr.push(
      signEntry({ v: 1, ws: "person:u-alice", seq: arr.length, prev: last ? entryHash(last) : null, at: 1000, kind, body }, by),
    );
  };
  pushP(personalChain, "genesis", { sub: "u-alice", device: { key: firstDev.pkey.id, id: firstDev.base.hex, label: "first" } }, firstDev.pkey);
  pushP(personalChain, "device", { key: removedDev.pkey.id, id: removedDev.base.hex, label: "removed" }, firstDev.pkey);
  // R4 Item 1a: Fork BEFORE `device.remove` with 5 entries (longer than the 3-entry kept chain!) signed by removedDev:
  // `lock::person_chain` removal rule MUST beat the longer pre-removal fork!
  const longerFork: Entry[] = [...personalChain];
  for (let fi = 0; fi < 3; fi++) {
    const dummy = edKey();
    pushP(longerFork, "device", { key: dummy.id, id: edKey().hex, label: `fork-${fi}` }, removedDev.pkey);
  }
  assert.equal(longerFork.length, 5);
  pushP(personalChain, "device.remove", { key: removedDev.pkey.id }, firstDev.pkey);
  assert.equal(personalChain.length, 3);
  const personGenesis = entryHash(personalChain[0]!);

  // Build workspace lock chain with BOTH firstDev and removedDev in workspace lock, AND bind u-alice -> personGenesis
  const wsGen = signEntry(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1000,
      kind: "genesis",
      body: {
        owner: "u-alice",
        origins: ["https://app.still.fail"],
        rp_id: "app.still.fail",
        cloud_keys: grantKeys,
        members: [{ sub: "u-alice", email: "alice@example.com", role: "owner" }],
        devices: [
          { id: firstDev.base.hex, sub: "u-alice", kind: "app", label: "first", sign_key: firstDev.signer.id },
          { id: removedDev.base.hex, sub: "u-alice", kind: "app", label: "removed", sign_key: removedDev.signer.id },
        ],
        passkeys: [],
        stations: [{ key: stationId, name: "pion-whole-e2e" }],
        gateways: [],
      },
    },
    firstDev.signer,
  );
  const wsState0 = lockGenesis(wsGen);
  const wsBind = signEntry(
    { v: 1, ws, seq: 1, prev: wsState0.head, at: 1001, kind: "person", body: { sub: "u-alice", person: personGenesis } },
    firstDev.signer,
  );
  // Sanity-check our signed entries fold cleanly in shared/lock.ts
  const wsState1 = lockApply(wsState0, wsBind, 2000);
  assert.equal(wsState1.persons.get("u-alice"), personGenesis);

  seedWholeDataDir(data, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  writeFileSync(join(data, "mesh/person-chains.json"), JSON.stringify({ chains: { [personGenesis]: personalChain } }), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());

  // 1a. removedDev brings a LONGER 5-entry pre-removal fork -> MUST BE REFUSED at hello (`lock::person_chain`)!
  const jwtRemoved = signMemberJwt({ ws, device: epRemoved.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const badForkRes = await openAdminConn(epRemoved, stationId, meshAddr, jwtRemoved, {
    device: removedDev.base.hex,
    proof: removedDev.base.sign(endpointBytes(ws, epRemoved.id())),
    person: longerFork,
  });
  assert.ok(badForkRes.helloReply?.error, `removed device with longer 5-entry fork MUST be refused at hello, got: ${JSON.stringify(badForkRes.helloReply)}`);
  await badForkRes.conn.close(0, "done");

  // 1b. firstDev is on BOTH workspace lock AND personal lock -> MUST BE ADMITTED!
  const jwtGood = signMemberJwt({ ws, device: epGood.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const goodRes = await openAdminConn(epGood, stationId, meshAddr, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
  });
  assert.equal(goodRes.helloReply?.ok, true, `device on personal lock should be admitted, got: ${JSON.stringify(goodRes.helloReply)}`);
  const st = await adminCall(goodRes.conn, "GET", "/status");
  assert.equal(st.status, 200);
  await goodRes.conn.close(0, "done");

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  // R4 Item 1b: Fresh station with NO cached `person-chains.json` yet!
  // Valid app device brings signed `hello.lock.person` -> hello `ok: true`, immediate `GET /status -> 200`,
  // AND chain is persisted to `<data>/mesh/person-chains.json`!
  const data2 = freshDir("person-lock-uncached");
  seedWholeDataDir(data2, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data2, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  assert.equal(existsSync(join(data2, "mesh/person-chains.json")), false);

  const wd2 = startWholeDaemon(bin, data2);
  await until("ready uncached", () => wd2.messages.find((m) => m.ready === true));
  const meshAddr2 = await until("mesh bound uncached", () => wd2.meshAddr());

  const firstBring = await openAdminConn(epGood, stationId, meshAddr2, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
    person: personalChain,
  });
  assert.equal(firstBring.helloReply?.ok, true, `uncached personal lock hello failed: ${JSON.stringify(firstBring.helloReply)}`);
  const stUncached = await adminCall(firstBring.conn, "GET", "/status");
  assert.equal(stUncached.status, 200, "immediate GET /status after bringing uncached personal lock must return 200");
  assert.equal(existsSync(join(data2, "mesh/person-chains.json")), true, "personal lock chain must be persisted to person-chains.json");
  await firstBring.conn.close(0, "done");

  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());

  // R5 Item 3: Transactional persistence of personal lock chain — block `mesh/person-chains.json`
  // as a directory so `save_person_chains()` fails -> `hello` MUST be refused (`ok !== true`) and dir stays empty!
  const data3 = freshDir("person-lock-persist-fail");
  seedWholeDataDir(data3, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data3, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  mkdirSync(join(data3, "mesh/person-chains.json"), { recursive: true });

  const wd3 = startWholeDaemon(bin, data3);
  await until("ready persist-fail", () => wd3.messages.find((m) => m.ready === true));
  const meshAddr3 = await until("mesh bound persist-fail", () => wd3.meshAddr());
  const failPersistRes = await openAdminConn(epGood, stationId, meshAddr3, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
    person: personalChain,
  });
  assert.notEqual(failPersistRes.helloReply?.ok, true, `hello MUST fail when person-chains.json cannot persist, got: ${JSON.stringify(failPersistRes.helloReply)}`);
  assert.equal(readdirSync(join(data3, "mesh/person-chains.json")).length, 0);
  await failPersistRes.conn.close(0, "done");
  wd3.sendCtrl({ op: "stop" });
  assert.equal(await wd3.waitExit(), 0, wd3.stderr());
});

test("W16B.10a: Per-workspace Drive isolation (joined workspace own root 200, unpinned/invalid roots 404, missing root 400)", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("drive-iso-data");
  const homeDrive = freshDir("drive-iso-home");
  const joinedOwnDrive = freshDir("drive-iso-joined-own");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epHome = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoinedEmpty = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoinedOwn = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epHome, epJoinedEmpty, epJoinedOwn);

  const wsHome = "ws-home-drive";
  const wsJoinedEmpty = "ws-joined-empty";
  const wsJoinedOwn = "ws-joined-own";
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "run"), { recursive: true });
  mkdirSync(homeDrive, { recursive: true });
  mkdirSync(joinedOwnDrive, { recursive: true });
  writeFileSync(join(homeDrive, "secret.txt"), "HOME-SECRET-ONLY");
  writeFileSync(join(homeDrive, "existing.bin"), "ORIGINAL-DATA-MUST-STAY");
  writeFileSync(join(joinedOwnDrive, "own.txt"), "JOINED8!");

  writeFileSync(join(data, "mesh/secret.key"), stSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: wsHome,
      workspace_name: "Home WS",
      name: "pion-drive-iso",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: wsJoinedEmpty,
          workspace_name: "Joined Empty Drive WS",
          name: "pion-drive-iso",
          grant_keys: grantKeys,
          peers: [],
          revocations: [],
        },
        {
          workspace: wsJoinedOwn,
          workspace_name: "Joined Own Drive WS",
          name: "pion-drive-iso",
          grant_keys: grantKeys,
          peers: [],
          revocations: [],
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      drive: {
        roots: [homeDrive, "relative/ignored-root"],
        workspaces: {
          [wsJoinedEmpty]: [],
          [wsJoinedOwn]: [joinedOwnDrive, "relative/joined-ignored", "\\win-slash", "C:\\win-drive"],
        },
      },
    }) + "\n",
  );

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("DB open", () => existsSync(join(data, "stillfail.db")), 10_000);

  // 1a. Joined workspace `wsJoinedOwn` with its OWN root (NOT in home `drive.roots`) MUST read its 8-byte file with 200!
  const jwtJoinedOwn = signMemberJwt({ ws: wsJoinedOwn, device: epJoinedOwn.id(), sub: "u-carol", email: "carol@example.com", name: "Carol", role: "owner" });
  const jOwnConn = await openAdminConn(epJoinedOwn, stationId, meshAddr, jwtJoinedOwn);
  assert.equal(jOwnConn.helloReply?.ok, true, JSON.stringify(jOwnConn.helloReply));
  const rOwnOk = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent(joinedOwnDrive)}&path=own.txt&offset=0&length=64`);
  assert.equal(rOwnOk.status, 200, `joined ws own root must return 200, got ${rOwnOk.status}: ${rOwnOk.body.toString("utf8")}`);
  assert.equal(rOwnOk.body.toString("utf8"), "JOINED8!");
  const rOwnRel = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("relative/joined-ignored")}&path=own.txt&offset=0&length=64`);
  assert.equal(rOwnRel.status, 404, `relative drive root must be rejected with 404, got ${rOwnRel.status}`);
  const rWinSlash = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("\\win-slash")}&path=own.txt&offset=0&length=64`);
  assert.equal(rWinSlash.status, 404, `Unix host must reject backslash root with 404, got ${rWinSlash.status}`);
  const rWinDrive = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("C:\\win-drive")}&path=own.txt&offset=0&length=64`);
  assert.equal(rWinDrive.status, 404, `Unix host must reject Windows drive-letter root with 404, got ${rWinDrive.status}`);
  await jOwnConn.conn.close(0, "done");

  // 1b. Joined workspace with empty drive.workspaces[wsJoinedEmpty] = [] MUST get 404 for homeDrive/$HOME and 400 for missing root!
  const jwtJoined = signMemberJwt({ ws: wsJoinedEmpty, device: epJoinedEmpty.id(), sub: "u-bob", email: "bob@example.com", name: "Bob", role: "owner" });
  const jConn = await openAdminConn(epJoinedEmpty, stationId, meshAddr, jwtJoined);
  assert.equal(jConn.helloReply?.ok, true, JSON.stringify(jConn.helloReply));
  const rHomeRoot = await adminCall(jConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homeDrive)}&path=secret.txt&offset=0&length=64`);
  assert.equal(rHomeRoot.status, 404, `joined ws must NOT read home drive root, got ${rHomeRoot.status}`);
  const rOsHome = await adminCall(jConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homedir())}&path=.profile&offset=0&length=64`);
  assert.equal(rOsHome.status, 404, `joined ws must NOT fallback to OS $HOME, got ${rOsHome.status}`);
  const rEmptyRoot = await adminCall(jConn.conn, "GET", `/drive/read?path=secret.txt&offset=0&length=64`);
  assert.equal(rEmptyRoot.status, 400, `joined ws with missing root param must return 400, got ${rEmptyRoot.status}`);
  await jConn.conn.close(0, "done");

  // 2. Home workspace member CAN read homeDrive, and both fixed-CL AND no-CL overflow uploads return 400 WITHOUT overwriting existing.bin!
  const jwtHome = signMemberJwt({ ws: wsHome, device: epHome.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const hConn = await openAdminConn(epHome, stationId, meshAddr, jwtHome);
  assert.equal(hConn.helloReply?.ok, true, JSON.stringify(hConn.helloReply));

  const rOk = await adminCall(hConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homeDrive)}&path=secret.txt&offset=0&length=64`);
  assert.equal(rOk.status, 200);
  assert.equal(rOk.body.toString("utf8"), "HOME-SECRET-ONLY");
  await hConn.conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.10b: Drive upload atomic protection rejects over-length/under-length uploads with 400", async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("drive-up-data");
  const homeDrive = freshDir("drive-up-home");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epHome = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epHome);

  const wsHome = "ws-home-drive-up";
  mkdirSync(homeDrive, { recursive: true });
  writeFileSync(join(homeDrive, "existing.bin"), "ORIGINAL-DATA-MUST-STAY");
  seedWholeDataDir(data, stSeed, stationId, epHome.id(), homeDrive, wsHome, grantKeys);

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("DB open", () => existsSync(join(data, "stillfail.db")), 10_000);

  const jwtHome = signMemberJwt({ ws: wsHome, device: epHome.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const hConn = await openAdminConn(epHome, stationId, meshAddr, jwtHome);
  assert.equal(hConn.helloReply?.ok, true, JSON.stringify(hConn.helloReply));

  // Over-length body (Content-Length: 10, sends 12 bytes) -> 400, existing.bin untouched!
  const upOver = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-over&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "10" },
    Buffer.from("0123456789XX"),
  );
  assert.equal(upOver.status, 400, `over-length upload must return 400, got ${upOver.status}: ${upOver.body.toString("utf8")}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // Under-length body (Content-Length: 10, sends 8 bytes) -> 400, existing.bin untouched!
  const upUnder = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-under&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "10" },
    Buffer.from("01234567"),
  );
  assert.equal(upUnder.status, 400, `under-length upload must return 400, got ${upUnder.status}: ${upUnder.body.toString("utf8")}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // Out-of-bounds offset + Content-Length > total (6 + 8 > 10) -> 400, existing.bin untouched!
  const upOob = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-oob&offset=6&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "8" },
    Buffer.from("01234567"),
  );
  assert.equal(upOob.status, 400, `offset+content-length>total must return 400, got ${upOob.status}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // R4 Item 8: NO `Content-Length` upload sending `total + 2` (12 bytes for total=10) -> 400, existing.bin untouched!
  const upNoClOver = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-nocl-over&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream" },
    Buffer.from("0123456789XX"),
  );
  assert.equal(upNoClOver.status, 400, `no-CL upload sending total+2 bytes must return 400, got ${upNoClOver.status}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  await hConn.conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.11: Corrupt snapshot fails takeover while preserved on disk + real launcher snapshot write failure produces handoff-failed", { skip: "obsolete pion/station-main corrupt-handover refusal (station-host sets aside corrupt handover.json and takes over, matching Node)" }, async () => {
  const launcher = resolveLauncherBinary();
  const addon = resolveMeshAddon();
  const { grantKeys } = makeGrantKeysAndSigner();

  // Part A1: Cold start (no predecessor) with corrupt unified `run/handover.json` -> daemon quarantines
  // to `run/handover.json.corrupt` and enters ready cleanly (avoids permanent cold-start crash loop).
  const dataCorruptCold = freshDir("ho-corrupt-cold-data");
  const driveCorruptCold = freshDir("ho-corrupt-cold-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  seedWholeDataDir(dataCorruptCold, stSeed, stationId, stationId, driveCorruptCold, "ws-corrupt-cold", grantKeys);
  mkdirSync(join(dataCorruptCold, "run"), { recursive: true });
  writeFileSync(join(dataCorruptCold, "run/handover.json"), "{corrupt-handover-json");

  const wdCorruptCold = startWholeDaemon(bin, dataCorruptCold);
  await until("cold-start daemon quarantined corrupt handover.json and became ready", () =>
    wdCorruptCold.messages.some((m) => m.ready === true) && existsSync(join(dataCorruptCold, "run/handover.json.corrupt")), 10_000);
  assert.equal(existsSync(join(dataCorruptCold, "run/handover.json")), false, "cold start must move corrupt handover.json aside");
  wdCorruptCold.sendCtrl({ op: "stop" });
  assert.equal(await wdCorruptCold.waitExit(10_000), 0, wdCorruptCold.stderr());

  // Part A2: Hot handover (with live predecessor in `run/hub.json`) reading corrupt `run/handover.json`
  // -> after predecessor exits, daemon emits `failed`, exits non-zero, never opens MCP (`run/mcp.json` absent),
  // and preserves corrupt `run/handover.json` on disk!
  const dataCorrupt = freshDir("ho-corrupt-data");
  const driveCorrupt = freshDir("ho-corrupt-drive");
  seedWholeDataDir(dataCorrupt, stSeed, stationId, stationId, driveCorrupt, "ws-corrupt", grantKeys);
  mkdirSync(join(dataCorrupt, "run"), { recursive: true });
  writeFileSync(join(dataCorrupt, "run/handover.json"), "{corrupt-handover-json");
  const dummyPred = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  children.push(dummyPred);
  writeFileSync(
    join(dataCorrupt, "run/hub.json"),
    JSON.stringify({ pid: dummyPred.pid, startedAt: Date.now() }) + "\n",
  );

  const wdCorrupt = startWholeDaemon(bin, dataCorrupt);
  await until("hot-handover daemon emitted ready while waiting on predecessor", () =>
    wdCorrupt.messages.some((m) => m.ready === true), 10_000);
  dummyPred.kill("SIGKILL");
  await until("failed message emitted for hot-handover corrupt snapshot", () => wdCorrupt.messages.find((m) => typeof m.failed === "string"), 10_000);
  const corruptExit = await wdCorrupt.waitExit(10_000);
  assert.notEqual(corruptExit, 0, "hot-handover corrupt snapshot must exit non-zero");
  assert.equal(existsSync(join(dataCorrupt, "run/mcp.json")), false, "corrupt hot-handover must never open/announce MCP");
  assert.equal(existsSync(join(dataCorrupt, "run/handover.json")), true, "hot-handover corrupt handover.json must be preserved on disk");

  // Part B: Real Rust Launcher `SIGUSR2` handover where `run/handover.json` is blocked (pre-created directory)
  // -> predecessor fails handover write -> launcher writes `handoff-failed` without successor taking over!
  const app = freshDir("ho-fail-app");
  const data = freshDir("ho-fail-data");
  const drive = freshDir("ho-fail-drive");
  mkdirSync(join(app, "station"), { recursive: true });
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(resolvePionFrontBinary(), installedPionFront);
  chmodSync(installedPionFront, 0o755);
  writeFileSync(join(app, "station", "main.js"), "process.exit(99);\n");
  writeFileSync(join(app, "BUILD"), "9916\n");
  const installedPion = join(app, "station", "stillfail-station-pion");
  copyFileSync(bin, installedPion);
  chmodSync(installedPion, 0o755);

  const frontPort = await pickFreeUdpPort();
  seedWholeDataDir(data, stSeed, stationId, stationId, drive, "ws-ho-fail", grantKeys);
  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: installedPion,
      STILLFAIL_STATION_ENGINE: "pion",
      STILLFAIL_STATION_ENGINE_STRICT: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: `127.0.0.1:${frontPort}`,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });

  const readHubPid = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch { return null; }
  };
  const pid1 = await until("pid1 ready", () => readHubPid(), 15_000);
  await assertPionFront(data);
  await until("DB open before blocking handover path", () => existsSync(join(data, "stillfail.db")), 10_000);
  // R5 Item 6: Wait until launcher logs confirm `pid1` has taken over before triggering `SIGUSR2`!
  await until(`launcher confirms Node ${pid1} has taken over`, () => logs.includes(`Node ${pid1} has taken over`), 15_000);

  // Block unified `run/handover.json` by creating a directory at that exact path so atomic handover write fails!
  mkdirSync(join(data, "run/handover.json"), { recursive: true });
  process.kill(lc.pid!, "SIGUSR2");

  try {
    await until("launcher writes run/handoff-failed", () => existsSync(join(data, "run/handoff-failed")), 15_000);
  } catch (err) {
    throw new Error(`${String(err)}\n--- launcher logs ---\n${logs}`);
  }
  const pid2Match = /handover: Pion (\d+) started beside/.exec(logs);
  assert.ok(pid2Match, `expected successor pid2 in launcher logs; logs:\n${logs}`);
  const pid2Num = Number(pid2Match![1]);
  assert.notEqual(pid2Num, pid1);
  assert.ok(logs.includes(`Node ${pid1} has taken over`), `expected pid1 taken over; logs:\n${logs}`);
  assert.ok(logs.includes(`Node ${pid2Num} did not take over`), `expected successor Node ${pid2Num} did not take over; logs:\n${logs}`);
  assert.equal(logs.includes(`Node ${pid2Num} has taken over`), false, `successor Node ${pid2Num} MUST NOT take over; logs:\n${logs}`);

  lc.kill("SIGTERM");
  await new Promise((r) => lc.once("exit", () => r(undefined)));
  await until("pid1 exited", () => !isAlive(pid1), 10_000);
});

test("W16B.11c: Real launcher SIGUSR2 handover where successor reads corrupt handover.json writes handoff-failed without taking over or serving MCP", { skip: "obsolete pion/station-main corrupt-handover refusal (station-host sets aside corrupt handover.json and takes over, matching Node)" }, async () => {
  const launcher = resolveLauncherBinary();
  const addon = resolveMeshAddon();
  const { grantKeys } = makeGrantKeysAndSigner();

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const app = freshDir("ho-read-corrupt-app");
  const data = freshDir("ho-read-corrupt-data");
  const drive = freshDir("ho-read-corrupt-drive");
  mkdirSync(join(app, "station"), { recursive: true });
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(resolvePionFrontBinary(), installedPionFront);
  chmodSync(installedPionFront, 0o755);
  // Predecessor Node stub: speaks the real `--launcher-fds mcp,loopback,ctrl` control channel,
  // announces ready + taken, then on `{"op":"handover"}` writes a corrupt `run/handover.json`
  // and exits 0 so the real Pion successor reads it under the real Rust launcher!
  writeFileSync(
    join(app, "station", "main.js"),
    `import { writeFileSync, mkdirSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
const args = process.argv.slice(2);
const dataIdx = args.indexOf("--data");
const dataDir = dataIdx >= 0 ? args[dataIdx + 1] : process.cwd();
const fdsIdx = args.indexOf("--launcher-fds");
const fds = fdsIdx >= 0 ? args[fdsIdx + 1].split(",").map(Number) : [];
const ctrl = fds.length >= 3 ? new Socket({ fd: fds[2], readable: true, writable: true }) : null;
const say = (o) => { if (ctrl) ctrl.write(JSON.stringify(o) + "\\n"); };
mkdirSync(join(dataDir, "run"), { recursive: true });
writeFileSync(join(dataDir, "run/hub.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\\n");
say({ ready: true, version: "0.1.0" });
say({ serving: "admin", port: 1 });
say({ serving: "mcp", port: 2 });
if (ctrl) {
  let buf = "";
  ctrl.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\\n");
    buf = lines.pop() ?? "";
    for (const ln of lines) {
      if (!ln.trim()) continue;
      let msg;
      try { msg = JSON.parse(ln); } catch { continue; }
      if (msg.op === "handover") {
        writeFileSync(join(dataDir, "run/handover.json"), "{corrupt-handover-from-predecessor");
        setTimeout(() => process.exit(0), 20);
      } else if (msg.op === "stop") {
        process.exit(0);
      }
    }
  });
  ctrl.on("end", () => process.exit(0));
}
process.on("SIGTERM", () => process.exit(0));
`,
  );
  writeFileSync(join(app, "BUILD"), "9918\n");
  const installedPion = join(app, "station", "stillfail-station-pion");
  copyFileSync(bin, installedPion);
  chmodSync(installedPion, 0o755);

  const frontPort = await pickFreeUdpPort();
  seedWholeDataDir(data, stSeed, stationId, stationId, drive, "ws-ho-read-corrupt", grantKeys);
  // Start with Node predecessor first, then flip config to Pion for SIGUSR2 handover!
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "node" }) + "\n");

  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: installedPion,
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: `127.0.0.1:${frontPort}`,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });

  const readHubPid = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch { return null; }
  };
  const pid1 = await until("corrupt-read pred pid1 ready", () => readHubPid(), 15_000);
  await until(`launcher confirms pred Node ${pid1} has taken over`, () => logs.includes(`Node ${pid1} has taken over`), 15_000);

  // Switch engine to Pion and trigger SIGUSR2 handover; predecessor writes corrupt handover.json and exits.
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion" }) + "\n");
  process.kill(lc.pid!, "SIGUSR2");

  try {
    await until("launcher writes run/handoff-failed on corrupt handover.json read", () => existsSync(join(data, "run/handoff-failed")), 15_000);
  } catch (err) {
    throw new Error(`${String(err)}\n--- launcher logs ---\n${logs}`);
  }
  const pid2Match = /handover: Pion (\d+) started beside/.exec(logs);
  assert.ok(pid2Match, `expected Pion successor pid2 in launcher logs; logs:\n${logs}`);
  const pid2Num = Number(pid2Match![1]);
  assert.notEqual(pid2Num, pid1);
  assert.ok(logs.includes(`Node ${pid2Num} did not take over`), `expected successor Node ${pid2Num} did not take over; logs:\n${logs}`);
  assert.equal(logs.includes(`Node ${pid2Num} has taken over`), false, `successor Node ${pid2Num} MUST NOT take over; logs:\n${logs}`);
  assert.equal(existsSync(join(data, "run/handover.json")), true, "corrupt handover.json must be preserved on disk");
  // Verify failed successor is NOT serving MCP on the launcher's remembered MCP port:
  if (existsSync(join(data, "run/mcp.json"))) {
    const mcpPort = JSON.parse(readFileSync(join(data, "run/mcp.json"), "utf8")).port;
    const mcpServed = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(500),
    }).then((r) => r.status === 200, () => false);
    assert.equal(mcpServed, false, "failed corrupt-read successor must NOT serve MCP");
  }

  lc.kill("SIGTERM");
  await new Promise((r) => lc.once("exit", () => r(undefined)));
});

test("W16B.11b: Real launcher SIGUSR2 handover where primary DB open fails AFTER predecessor exit writes handoff-failed without taking over", { skip: "obsolete pion/station-main handoff-failed contract (launcher G6 circuit breaker handles startup crash)" }, async () => {
  const launcher = resolveLauncherBinary();
  const addon = resolveMeshAddon();
  const { grantKeys } = makeGrantKeysAndSigner();

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const app = freshDir("ho-db-fail-app");
  const data = freshDir("ho-db-fail-data");
  const drive = freshDir("ho-db-fail-drive");
  mkdirSync(join(app, "station"), { recursive: true });
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(resolvePionFrontBinary(), installedPionFront);
  chmodSync(installedPionFront, 0o755);
  writeFileSync(join(app, "station", "main.js"), "process.exit(99);\n");
  writeFileSync(join(app, "BUILD"), "9917\n");
  const installedPion = join(app, "station", "stillfail-station-pion");
  copyFileSync(bin, installedPion);
  chmodSync(installedPion, 0o755);

  const frontPort = await pickFreeUdpPort();
  seedWholeDataDir(data, stSeed, stationId, stationId, drive, "ws-ho-db-fail", grantKeys);
  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: installedPion,
      STILLFAIL_STATION_ENGINE: "pion",
      STILLFAIL_STATION_ENGINE_STRICT: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: `127.0.0.1:${frontPort}`,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });

  const readHubPid = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch { return null; }
  };
  const pid1 = await until("pid1 ready", () => readHubPid(), 15_000);
  await assertPionFront(data);
  await until("DB open before corrupting path", () => existsSync(join(data, "stillfail.db")), 10_000);
  await until(`launcher confirms Node ${pid1} has taken over`, () => logs.includes(`Node ${pid1} has taken over`), 15_000);
  await until("station.json written for pid1", () => existsSync(join(data, "run/station.json")), 10_000);
  const startedAt1 = JSON.parse(readFileSync(join(data, "run/station.json"), "utf8")).startedAt;

  // Replace the `stillfail.db` directory entry with a directory while `pid1` still holds its open
  // inode so `pid1` hands over and exits 0 cleanly, while `pid2` fails to open the primary SQLite store
  // AFTER `pid1` exits (mirroring a broken schema migration or unopenable DB on handover).
  rmSync(join(data, "stillfail.db"), { force: true });
  mkdirSync(join(data, "stillfail.db"), { recursive: true });
  process.kill(lc.pid!, "SIGUSR2");

  try {
    await until("launcher writes run/handoff-failed", () => existsSync(join(data, "run/handoff-failed")), 15_000);
    await until("launcher logs clean pid1 handover exit", () => logs.includes(`Node ${pid1} handed over and exited with 0`), 5_000);
    await until("launcher logs successor did not take over", () => /Node \d+ did not take over/.test(logs), 5_000);
  } catch (err) {
    throw new Error(`${String(err)}\n--- launcher logs ---\n${logs}`);
  }
  const pid2Match = /handover: Pion (\d+) started beside/.exec(logs);
  assert.ok(pid2Match, `expected successor pid2 in launcher logs; logs:\n${logs}`);
  const pid2Num = Number(pid2Match![1]);
  assert.notEqual(pid2Num, pid1);
  assert.ok(logs.includes(`Node ${pid1} handed over and exited with 0`), `expected clean pid1 exit; logs:\n${logs}`);
  assert.ok(logs.includes(`Node ${pid2Num} did not take over`), `expected successor Node ${pid2Num} did not take over; logs:\n${logs}`);
  assert.equal(logs.includes(`Node ${pid2Num} serves mcp`), false, `successor Node ${pid2Num} MUST NOT announce serving mcp before DB open; logs:\n${logs}`);
  assert.equal(logs.includes(`Node ${pid2Num} has taken over`), false, `successor Node ${pid2Num} MUST NOT take over; logs:\n${logs}`);
  assert.equal(
    JSON.parse(readFileSync(join(data, "run/station.json"), "utf8")).startedAt,
    startedAt1,
    "station.json startedAt must remain at pid1 so the updater rolls back app.old",
  );

  lc.kill("SIGTERM");
  await new Promise((r) => lc.once("exit", () => r(undefined)));
  await until("pid1 exited", () => !isAlive(pid1), 10_000);
  await until("pid2 exited", () => !isAlive(pid2Num), 10_000);
});

test("W16B.12: Live connection role downgrade via signed workspace lock takes effect immediately (POST -> 403, GET -> 200)", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("role-down-data");
  const drive = freshDir("role-down-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epBob = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epBob);

  const ws = "ws-role-down";
  const edKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return { hex, id: `ed25519:${hex}`, sign: (b: Buffer) => cryptoSign(null, b, privateKey).toString("hex") };
  };
  const signEntry = (e: Omit<Entry, "sig">, k: ReturnType<typeof edKey>): Entry =>
    ({ ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

  const alice = { signer: edKey(), base: edKey() };
  const bob = { signer: edKey(), base: edKey() };

  const wsGen = signEntry(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1000,
      kind: "genesis",
      body: {
        owner: "u-alice",
        origins: ["https://app.still.fail"],
        rp_id: "app.still.fail",
        cloud_keys: grantKeys,
        members: [
          { sub: "u-alice", email: "alice@example.com", role: "owner" },
          { sub: "u-bob", email: "bob@example.com", role: "admin" },
        ],
        devices: [
          { id: alice.base.hex, sub: "u-alice", kind: "app", label: "alice", sign_key: alice.signer.id },
          { id: bob.base.hex, sub: "u-bob", kind: "app", label: "bob", sign_key: bob.signer.id },
        ],
        passkeys: [],
        stations: [{ key: stationId, name: "pion-role-down" }],
        gateways: [],
      },
    },
    alice.signer,
  );
  const wsState0 = lockGenesis(wsGen);
  const wsDowngrade = signEntry(
    {
      v: 1,
      ws,
      seq: 1,
      prev: wsState0.head,
      at: 1001,
      kind: "member",
      body: { sub: "u-bob", email: "bob@example.com", role: "viewer" },
    },
    alice.signer,
  );
  const wsState1 = lockApply(wsState0, wsDowngrade, 2000);
  assert.equal(wsState1.members.get("u-bob")?.role, "viewer");

  let liveWsSock: import("ws").WebSocket | null = null;
  const wsHttp = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server: wsHttp });
  servers.push(wsHttp, wss);
  wss.on("connection", (sock) => { liveWsSock = sock; });
  await new Promise<void>((r) => wsHttp.listen(0, "127.0.0.1", () => r()));
  const wsPort = (wsHttp.address() as { port: number }).port;

  seedWholeDataDir(data, stSeed, stationId, epBob.id(), drive, ws, grantKeys, `http://127.0.0.1:${wsPort}`);
  {
    const cfgPath = join(data, "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.profiles = [{ id: "p1", name: "Bob Claude", runtime: "claude", home: "homes/p1", access: { kind: "anthropic-api", key: "sk-ant-fixture" } }];
    writeFileSync(cfgPath, JSON.stringify(cfg));
  }
  writeFileSync(join(data, "mesh/lock.json"), JSON.stringify({ entries: [wsGen] }), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("presence WS connected", () => liveWsSock !== null, 10_000);

  // Bob connects as `admin` and creates a session -> 200!
  const jwtBob = signMemberJwt({ ws, device: epBob.id(), sub: "u-bob", email: "bob@example.com", name: "Bob", role: "admin" });
  const { conn: bobConn, helloReply } = await openAdminConn(epBob, stationId, meshAddr, jwtBob, {
    device: bob.base.hex,
    proof: bob.base.sign(endpointBytes(ws, epBob.id())),
  });
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const writeBefore = await adminCall(
    bobConn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ key: "before-downgrade", title: "Allowed" })),
  );
  assert.equal(writeBefore.status, 200, `admin write before downgrade must succeed, got ${writeBefore.status}`);

  // Push signed lock update downgrading Bob -> `viewer` via live presence WS!
  liveWsSock!.send(JSON.stringify({ type: "lock", entries: [wsGen, wsDowngrade] }));

  // Immediately on the SAME live connection: POST /sessions MUST return 403 while GET /status returns 200!
  await until("live connection downgraded to viewer (POST /sessions -> 403)", async () => {
    const r = await adminCall(
      bobConn,
      "POST",
      "/sessions",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ key: "after-downgrade", title: "Denied" })),
      2_000,
    );
    return r.status === 403;
  }, 8_000).catch((e) => {
    throw new Error(`${(e as Error).message}\nstderr:\n${wd.stderr()}`);
  });

  const readAfter = await adminCall(bobConn, "GET", "/status");
  assert.equal(readAfter.status, 200, `viewer GET /status must still return 200, got ${readAfter.status}`);

  await bobConn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.13: Unified handover.json & --sessions worker — two consecutive SIGUSR2 handovers preserving live runner + multi-byte UTF-8 + zero adopted-runners.db", { skip: "obsolete pion/station-main --sessions worker test (covered by pion-station-sessions-host-e2e.test.ts and pion/station-host/tests/e2e/warm-runners-handover.test.ts)" }, async () => {
  const launcher = resolveLauncherBinary();
  const runnerBin = resolveRunnerBinary();
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const app = freshDir("r7-runner-app");
  const data = freshDir("r7-runner-data");
  const drive = freshDir("r7-runner-drive");
  const mockBinDir = freshDir("r7-mock-bin");
  mkdirSync(join(app, "station"), { recursive: true });
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(resolvePionFrontBinary(), installedPionFront);
  chmodSync(installedPionFront, 0o755);
  writeFileSync(join(app, "station", "main.js"), "process.exit(99);\n");
  writeFileSync(join(app, "BUILD"), "9916\n");

  const installedPion = join(app, "station", "stillfail-station-pion");
  copyFileSync(bin, installedPion);
  chmodSync(installedPion, 0o755);

  const releaseFlag = join(data, "release-r7-turn1.flag");
  const mockClaude = join(mockBinDir, "claude");
  writeFileSync(
    mockClaude,
    `#!${process.execPath}
const readline = require("node:readline");
const http = require("node:http");
const fs = require("node:fs");
function argAfter(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}
let mcpUrl = "";
let mcpAuth = "";
try {
  const cfg = JSON.parse(argAfter("--mcp-config"));
  const srv = cfg.mcpServers && cfg.mcpServers.stillfail;
  if (srv) {
    mcpUrl = srv.url || "";
    mcpAuth = ((srv.headers && srv.headers.Authorization) || "").replace(/\\$\\{STILLFAIL_MCP_TOKEN\\}/g, process.env.STILLFAIL_MCP_TOKEN || "");
  }
} catch {}
function mcpCall(name, args) {
  return new Promise((resolve, reject) => {
    const u = new URL(mcpUrl);
    const payload = JSON.stringify({ jsonrpc: "2.0", id: "r7-" + Date.now() + "-" + Math.random(), method: "tools/call", params: { name, arguments: args } });
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", headers: { "Content-Type": "application/json", Authorization: mcpAuth, "Content-Length": Buffer.byteLength(payload) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}
const flagPath = ${JSON.stringify(releaseFlag)};
let turn = 0;
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "r7-mock-sid" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "user") {
    turn++;
    if (turn === 1) {
      fs.writeFileSync(flagPath + ".started", "1");
      while (!fs.existsSync(flagPath)) await new Promise((r) => setTimeout(r, 50));
      await mcpCall("chat_post", { text: "r7-turn1-after-2-handovers:中文OK" });
      await mcpCall("chat_state", { kind: "all_done", done: "turn1 completed after 2 SIGUSR2 handovers" });
    } else {
      await mcpCall("chat_post", { text: "r7-turn2-reused-pid=" + process.pid });
      await mcpCall("chat_state", { kind: "all_done", done: "turn2 completed on reused runner" });
    }
    process.stdout.write(JSON.stringify({ type: "result", is_error: false, session_id: "r7-mock-sid", usage: { input_tokens: 5, output_tokens: 5 } }) + "\\n");
  }
});
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
  chmodSync(mockClaude, 0o755);

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const memberEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(memberEp);

  const ws = "ws-r7-runner";
  const frontPort = await pickFreeUdpPort();
  seedWholeDataDir(data, stSeed, stationId, memberEp.id(), drive, ws, grantKeys);

  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
      STILLFAIL_RUNNER: runnerBin,
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: installedPion,
      STILLFAIL_STATION_ENGINE: "pion",
      STILLFAIL_STATION_ENGINE_STRICT: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: `127.0.0.1:${frontPort}`,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });
  const lcExit = new Promise<number | null>((resolve) => lc.once("exit", (code) => resolve(code)));

  const readHubPid = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch { return null; }
  };
  const pid1 = await until("r7 pid1 ready", () => readHubPid(), 15_000);
  await assertPionFront(data);
  await until(`launcher confirms Node ${pid1} has taken over`, () => logs.includes(`Node ${pid1} has taken over`), 15_000);

  const frontAddr = `127.0.0.1:${frontPort}`;
  const memberJwt = signMemberJwt({ ws, device: memberEp.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });

  const { conn: adminConn1, helloReply: hello1 } = await openAdminConn(memberEp, stationId, frontAddr, memberJwt);
  assert.equal(hello1?.ok, true, JSON.stringify(hello1));
  const createResp = await adminCall(
    adminConn1,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ key: "sess-r7-real", title: "R7 Real Runner", runtime: "claude" })),
  );
  assert.equal(createResp.status, 200, createResp.body.toString("utf8"));
  const created = JSON.parse(createResp.body.toString("utf8"));
  const tid = Number(created.thread);
  const msg1 = await adminCall(
    adminConn1,
    "POST",
    `/threads/${tid}/messages`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "hold across 2 handovers" })),
  );
  assert.equal(msg1.status, 200, msg1.body.toString("utf8"));
  await adminConn1.close(0, "done");

  await until("r7 turn1 started in live runner", () => existsSync(releaseFlag + ".started"), 15_000);
  const runnersDir = join(data, "run", "runners");
  const rInfo = await until("r7 live runner json", () => {
    if (!existsSync(runnersDir)) return null;
    for (const f of readdirSync(runnersDir).filter((x) => x.endsWith(".json"))) {
      try {
        const j = JSON.parse(readFileSync(join(runnersDir, f), "utf8"));
        if (j.runner > 0 && isAlive(j.runner)) return j;
      } catch {}
    }
    return null;
  }, 10_000);
  const liveRunnerPid = Number(rInfo.runner);
  const liveChildPid = Number(rInfo.pid);
  assert.ok(liveChildPid > 1, `expected live child pid in runner metadata: ${JSON.stringify(rInfo)}`);
  extraPids.push(liveRunnerPid, Number(rInfo.pgid));

  // 1st SIGUSR2 handover: pid1 -> pid2
  process.kill(lc.pid!, "SIGUSR2");
  const pid2 = await until("r7 pid2 after 1st SIGUSR2", () => {
    const p = readHubPid();
    return p && p !== pid1 ? p : null;
  }, 20_000);
  await until("r7 pid1 exited", () => !isAlive(pid1), 15_000);
  await until(`launcher confirms Node ${pid2} has taken over`, () => logs.includes(`Node ${pid2} has taken over`), 15_000);
  assert.equal(isAlive(liveRunnerPid), true, "live runner must survive 1st SIGUSR2 handover");
  await until("handover.json unlinked after 1st takeover", () => !existsSync(join(data, "run", "handover.json")), 10_000);

  // 2nd SIGUSR2 handover: pid2 -> pid3
  process.kill(lc.pid!, "SIGUSR2");
  const pid3 = await until("r7 pid3 after 2nd SIGUSR2", () => {
    const p = readHubPid();
    return p && p !== pid2 ? p : null;
  }, 20_000);
  await until("r7 pid2 exited", () => !isAlive(pid2), 15_000);
  await until(`launcher confirms Node ${pid3} has taken over`, () => logs.includes(`Node ${pid3} has taken over`), 15_000);
  assert.equal(isAlive(liveRunnerPid), true, "live runner must survive 2nd SIGUSR2 handover");
  await until("handover.json unlinked after 2nd takeover", () => !existsSync(join(data, "run", "handover.json")), 10_000);

  // Release Turn 1 on pid3 -> completes via /mcp with UTF-8 intact!
  writeFileSync(releaseFlag, "go\n");
  await until("r7 turn1 completed on pid3", () => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try {
      const e = db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text = 'r7-turn1-after-2-handovers:中文OK'").get(tid);
      const t = db.prepare("SELECT outcome, declared FROM turns WHERE session_key = 'sess-r7-real' ORDER BY started_at DESC LIMIT 1").get() as { outcome: string | null; declared: string | null } | undefined;
      return e && t?.outcome === "completed" && t?.declared === "all_done";
    } finally {
      db.close();
    }
  }, 15_000);

  // Verify deleted legacy `adopted-runners.db` is NEVER created and `stillfail.db` has no runner tables.
  assert.equal(existsSync(join(data, "run", "adopted-runners.db")), false, "adopted-runners.db must never be created under unified --sessions host");
  const mainDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const mainTables = (mainDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  mainDb.close();
  assert.equal(mainTables.includes("runner_instances"), false, "stillfail.db must NOT contain runner_instances");
  assert.equal(mainTables.includes("runner_output"), false, "stillfail.db must NOT contain runner_output");

  // Send Turn 2 on pid3 -> reuses the EXACT SAME live runner!
  const { conn: adminConn3, helloReply: hello3 } = await openAdminConn(memberEp, stationId, frontAddr, memberJwt);
  assert.equal(hello3?.ok, true, JSON.stringify(hello3));
  const msg2 = await adminCall(
    adminConn3,
    "POST",
    `/threads/${tid}/messages`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "turn2 after 2 handovers" })),
  );
  assert.equal(msg2.status, 200, msg2.body.toString("utf8"));
  await adminConn3.close(0, "done");

  const turn2Entry = await until("r7 turn2 completed on reused runner", () => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try {
      const e = db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE 'r7-turn2-reused-pid=%'").get(tid) as { text: string } | undefined;
      const t = db.prepare("SELECT outcome, declared FROM turns WHERE session_key = 'sess-r7-real' ORDER BY started_at DESC LIMIT 1").get() as { outcome: string | null; declared: string | null } | undefined;
      return e && t?.outcome === "completed" && t?.declared === "all_done" ? e : null;
    } finally {
      db.close();
    }
  }, 15_000);
  assert.equal(turn2Entry.text, `r7-turn2-reused-pid=${liveChildPid}`, "turn2 MUST reuse the exact same child PID across 2 SIGUSR2 handovers");
  const countDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    const c1 = countDb.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND author_kind = 'agent' AND text = 'r7-turn1-after-2-handovers:中文OK'").get(tid) as { c: number };
    const c2 = countDb.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND author_kind = 'agent' AND text = ?").get(tid, `r7-turn2-reused-pid=${liveChildPid}`) as { c: number };
    assert.equal(c1.c, 1, `turn1 output must appear exactly once (no replay), got ${c1.c}`);
    assert.equal(c2.c, 1, `turn2 output must appear exactly once (no replay), got ${c2.c}`);
  } finally {
    countDb.close();
  }
  assert.equal(isAlive(liveRunnerPid), true, "live runner PID must remain alive after turn2 reuse");

  lc.kill("SIGTERM");
  assert.equal(await Promise.race([lcExit, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]), 0, logs);
  await until("r7 pid3 exited cleanly", () => !isAlive(pid3), 10_000);
  await until("r7 zero orphan runner after SIGTERM", () => !isAlive(liveRunnerPid), 10_000);
});

test("W17C2.14: live Admin/1 Vault HTTP routes, unified ConfigFile settings (mcpServers/updates), and workspaces", { skip: "obsolete pion/station-main personal-lock-only vault bypass (station-host matches Node 409 vault_needs_lock)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = mkdtempSync(join(tmpdir(), "stillfail-w17c2-e2e-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  const ws = "ws-w17c2";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  const wd = startWholeDaemon(bin, data);
  await until("w17c2 daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17c2 mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // 1. Vault HTTP routes wired live over personal vault lock outside security mode
  for (const path of ["/vault/vaults", "/vault/discover", "/vault/asks", "/vault/joins", "/vault/items", "/vault/boxes"]) {
    const r = await adminCall(conn, "GET", path);
    assert.equal(r.status, 200, `GET ${path} expected 200 over personal vault lock, got ${r.status}: ${r.body.toString()}`);
  }
  const unknownVaultItems = await adminCall(conn, "GET", "/vault/items?vault=nonexistent");
  assert.equal(unknownVaultItems.status, 404, `GET /vault/items?vault=nonexistent expected 404, got ${unknownVaultItems.status}: ${unknownVaultItems.body.toString()}`);

  // 1b. Routes implemented in W17C-3A (#9161), W17C-3B (#9162), and W17D-2 R4 return 200
  for (const [m, p, body] of [
    ["GET", "/vault/uses", undefined],
    ["GET", "/vault/plain", undefined],
    ["GET", "/stars", undefined],
    ["GET", "/resources", undefined],
    ["GET", "/memory", undefined],
    ["GET", "/mcp-servers", undefined],
    ["PUT", "/mcp-servers", JSON.stringify({ servers: {} })],
  ] as const) {
    const hdrs: Record<string, string> = { "content-type": "application/json" };
    if (p.endsWith("/reset-quota")) hdrs["idempotency-key"] = "test-idem-1";
    const resp = await adminCall(conn, m, p, hdrs, body !== undefined ? Buffer.from(body) : undefined);
    assert.equal(resp.status, 200, `${m} ${p} expected 200, got ${resp.status}: ${resp.body.toString()}`);
  }

  // `POST /updates/check` when unenrolled (no cloud url configured) returns 404 (aligned with Node updates.ts)
  const checkUnenrolled = await adminCall(conn, "POST", "/updates/check", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(checkUnenrolled.status, 404, `POST /updates/check unenrolled expected 404, got ${checkUnenrolled.status}: ${checkUnenrolled.body.toString()}`);

  // `POST /updates` when unenrolled or without `--app` installer returns 400/404; `POST /updates/wait` persists live (200)
  const updUnenrolled = await adminCall(conn, "POST", "/updates", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ id: "station" })));
  assert.ok(updUnenrolled.status === 400 || updUnenrolled.status === 404, `POST /updates without installer/feed expected 400/404, got ${updUnenrolled.status}: ${updUnenrolled.body.toString()}`);
  const waitSet = await adminCall(conn, "POST", "/updates/wait", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ wait: ["pr:9145"] })));
  assert.equal(waitSet.status, 200, `POST /updates/wait expected 200, got ${waitSet.status}: ${waitSet.body.toString()}`);
  const waitClear = await adminCall(conn, "POST", "/updates/wait", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ wait: null })));
  assert.equal(waitClear.status, 200, `POST /updates/wait clear expected 200, got ${waitClear.status}: ${waitClear.body.toString()}`);

  // Non-blocking concurrency check: a slow external `POST /copies/s3/test` (default path-style!) MUST actually hit
  // the 1200ms slow S3 server AND MUST NOT block concurrent `GET /status`!
  let slowS3Hit = false;
  const slowS3 = createHttpServer((req, res) => {
    if (req.url?.startsWith("/test-bkt")) slowS3Hit = true;
    setTimeout(() => {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>AKIA_LEAK_GUARD</Message></Error>");
    }, 1200);
  });
  await new Promise<void>((resolve) => slowS3.listen(0, "127.0.0.1", () => resolve()));
  const slowS3Port = (slowS3.address() as { port: number }).port;
  try {
    const t0 = Date.now();
    const slowPromise = adminCall(
      conn,
      "POST",
      "/copies/s3/test",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({
        endpoint: `http://127.0.0.1:${slowS3Port}`,
        bucket: "test-bkt",
        accessKeyId: "AKIA_TEST_1",
        secretAccessKey: "SECRET_TEST_1",
      })),
    );
    await new Promise((r) => setTimeout(r, 100));
    const concurrentStatus = await adminCall(conn, "GET", "/status");
    const elapsedStatus = Date.now() - t0;
    assert.equal(concurrentStatus.status, 200, `concurrent GET /status failed: ${concurrentStatus.body.toString()}`);
    assert.ok(elapsedStatus < 900, `GET /status was blocked by slow copies.s3.test! elapsed=${elapsedStatus}ms`);
    const slowResp = await slowPromise;
    const elapsedTotal = Date.now() - t0;
    assert.equal(slowS3Hit, true, "copies.s3.test with default forcePathStyle=true MUST hit /test-bkt on slowS3");
    assert.ok(elapsedTotal >= 1000, `copies.s3.test returned too early (${elapsedTotal}ms) instead of awaiting 1200ms S3 response`);
    assert.equal(slowResp.status, 200, `POST /copies/s3/test expected 200 ok:false, got ${slowResp.status}: ${slowResp.body.toString()}`);
    const slowJson = JSON.parse(slowResp.body.toString("utf8"));
    assert.equal(slowJson.ok, false);
    assert.ok(!slowResp.body.toString("utf8").includes("AKIA_LEAK_GUARD"), "copies.s3.test must not echo raw upstream XML");
    assert.ok(!slowResp.body.toString("utf8").includes("SECRET_TEST_1"), "copies.s3.test must not leak secretAccessKey");
  } finally {
    await new Promise<void>((resolve) => slowS3.close(() => resolve()));
  }

  // Wave 17E-4A: `mcpServers.reloadAll` returns 200 and `mcpServers.reloadOne` returns 404 for unknown server
  const reloadAllResp = await adminCall(conn, "POST", "/mcp-servers/reload", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(reloadAllResp.status, 200, `POST /mcp-servers/reload expected 200, got ${reloadAllResp.status}: ${reloadAllResp.body.toString()}`);
  const reloadMissResp = await adminCall(conn, "POST", "/mcp-servers/s1/reload", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(reloadMissResp.status, 404, `POST /mcp-servers/s1/reload unknown expected 404, got ${reloadMissResp.status}: ${reloadMissResp.body.toString()}`);

  // Unimplemented / deferred Wave 17E ops return honest 501 (ZERO fake 200 stubs!)
  for (const [m, p, body] of [
    ["POST", "/profiles/p1/login-browser", "{}"],
  ] as const) {
    const hdrs: Record<string, string> = { "content-type": "application/json" };
    const resp = await adminCall(conn, m, p, hdrs, body !== undefined ? Buffer.from(body) : undefined);
    assert.equal(resp.status, 501, `${m} ${p} expected honest 501, got ${resp.status}: ${resp.body.toString()}`);
  }

  // 2. Unified ConfigFile settings mutations with redaction (`agentEnv`, `updates.channel`, `drive.roots`)
  const putEnv = await adminCall(
    conn,
    "PUT",
    "/agent-env",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "PLAIN_VAR=hello\nMY_API_TOKEN=tok_secret_888" })),
  );
  assert.equal(putEnv.status, 200, `PUT /agent-env failed: ${putEnv.body.toString()}`);
  assert.ok(!putEnv.body.toString().includes("tok_secret_888"), "PUT /agent-env must redact secret tokens");

  const putCh = await adminCall(
    conn,
    "POST",
    "/updates/channel",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ channel: "beta" })),
  );
  assert.equal(putCh.status, 200, `POST /updates/channel failed: ${putCh.body.toString()}`);
  const cfgDisk = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
  assert.equal(cfgDisk.updateChannel, "beta");
  assert.equal(cfgDisk.agentEnv?.MY_API_TOKEN, "tok_secret_888");

  // 3. `GET /status` WaitingTracker runs real SQLite turns join with zero SQL errors + `/workspaces`
  const statusResp = await adminCall(conn, "GET", "/status");
  assert.equal(statusResp.status, 200, `GET /status WaitingTracker failed: ${statusResp.body.toString()}`);

  const wsResp = await adminCall(conn, "GET", "/workspaces");
  assert.equal(wsResp.status, 200, `GET /workspaces failed: ${wsResp.body.toString()}`);
  assert.ok(wsResp.body.toString().includes(ws), `GET /workspaces missing ${ws}: ${wsResp.body.toString()}`);

  // 4. Wave 17D-3 + 17E-2B: Live Admin/1 `screens.browser.open` (503 noBrowser / 400 bad scheme & control chars),
  // `signins.fill` (honest 501 before touching plaintext while async CDP driver is unwired),
  // `signins.deny` (409 signin_refused on unknown ask), `links.preview` + `feedback.report`,
  // plus honest 501 for remaining deferred ops.
  const brwBad = await adminCall(conn, "POST", "/screens/browser", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ url: "file:///etc/passwd" })));
  assert.equal(brwBad.status, 400, `POST /screens/browser dangerous scheme must return 400, got ${brwBad.status}`);
  const brwCtrl = await adminCall(conn, "POST", "/screens/browser", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ url: "https://example.com\n" })));
  assert.equal(brwCtrl.status, 400, `POST /screens/browser control char must return 400, got ${brwCtrl.status}`);
  const brwOpen = await adminCall(conn, "POST", "/screens/browser", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ url: "https://example.com/w17d3" })));
  assert.equal(brwOpen.status, 503, `POST /screens/browser without browser must return 503 noBrowser, got ${brwOpen.status}`);

  const siFill = await adminCall(conn, "POST", "/browser/sign-ins/nonexistent/fill", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ code: "123456" })));
  assert.equal(siFill.status, 501, `signins.fill without async CDP driver must return honest 501 before touching plaintext, got ${siFill.status}`);
  const siFillBadJson = await adminCall(conn, "POST", "/browser/sign-ins/nonexistent/fill", { "content-type": "application/json" }, Buffer.from("{not-json"));
  assert.equal(siFillBadJson.status, 501, `signins.fill preflight must return 501 BEFORE json_input parses body, got ${siFillBadJson.status}`);
  const siDeny = await adminCall(conn, "POST", "/browser/sign-ins/nonexistent/deny", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(siDeny.status, 409, `signins.deny unknown ask must return 409 signin_refused, got ${siDeny.status}`);

  const lpSsrf = await adminCall(conn, "GET", "/link-preview?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F");
  assert.equal(lpSsrf.status, 200, `links.preview SSRF must return 200 kind:none, got ${lpSsrf.status}`);
  assert.equal(JSON.parse(lpSsrf.body.toString()).kind, "none");
  const lpBad = await adminCall(conn, "GET", "/link-preview?url=file%3A%2F%2F%2Fetc%2Fpasswd");
  assert.equal(lpBad.status, 400, `links.preview file:// must return 400, got ${lpBad.status}`);

  const fbMiss = await adminCall(conn, "POST", "/threads/99999/report", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ n: 1 })));
  assert.equal(fbMiss.status, 404, `feedback.report unknown thread must return 404 (not 501), got ${fbMiss.status}`);
  const fbWrap = await adminCall(conn, "POST", "/threads/18446744073709551617/report", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ n: 1 })));
  assert.equal(fbWrap.status, 400, `feedback.report 64-bit wraparound thread id must return 400, got ${fbWrap.status}`);

  const projRen = await adminCall(conn, "POST", "/projects/rename", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ from: "OldW17D3", to: "NewW17D3" })));
  assert.equal(projRen.status, 404, `POST /projects/rename unknown project must return 404, got ${projRen.status}`);

  // Wave 17E-3A: `hub.session.retry` & `hub.session.compact` are now live on `whole_daemon` (unknown session -> 404, not 501)
  const retryMiss = await adminCall(conn, "POST", "/sessions/no-such-sess/retry", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: 1, seq: 1 })));
  assert.equal(retryMiss.status, 404, `hub.session.retry unknown session must return 404 (live Wave 17E-3A), got ${retryMiss.status}`);
  const compactMiss = await adminCall(conn, "POST", "/sessions/no-such-sess/compact", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(compactMiss.status, 404, `hub.session.compact unknown session must return 404 (live Wave 17E-3A), got ${compactMiss.status}`);

  // 5. Wave 17E-2B R2 real-SQLite production verification:
  //    (a) `devices(id, ws, body)` insert -> MCP `device_list` sees it -> SQLite delete -> `device_list` removes it
  //    (b) `POST /sessions/<key>/archive` closes OPEN `signin_asks` to `ended` while preserving unknown JSON fields
  const createSess = await adminCall(
    conn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ key: "sess-w17e2b-r2", title: "W17E2B R2", text: "init" })),
  );
  assert.ok(createSess.status === 200 || createSess.status === 201, `POST /sessions failed: ${createSess.status} ${createSess.body.toString()}`);

  const mcpJsonPath = join(data, "run/mcp.json");
  const mcpInfo = JSON.parse(readFileSync(mcpJsonPath, "utf8")) as { port?: number };
  const mcpPort = Number(mcpInfo.port);
  assert.ok(Number.isFinite(mcpPort) && mcpPort > 0, `expected valid mcp port in ${mcpJsonPath}: ${JSON.stringify(mcpInfo)}`);
  const dbRw = new DatabaseSync(join(data, "stillfail.db"));
  try {
    const tokRow = dbRw.prepare("SELECT token FROM sessions WHERE key = ?").get("sess-w17e2b-r2") as { token: string } | undefined;
    assert.ok(tokRow?.token, "expected bearer token for sess-w17e2b-r2");
    dbRw.exec(`CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, ws TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS devices_by_ws ON devices (ws);`);
    const devBody = JSON.stringify({
      id: "aabb112233445566",
      ws,
      name: "Lab Bench Box",
      kind: "tcp",
      target: "10.9.8.7:2222",
      owner: "u-owner",
      owner_email: "owner@example.com",
      owner_name: "Owner",
      at: Math.floor(Date.now() / 1000),
    });
    dbRw.prepare("INSERT INTO devices (id, ws, body) VALUES (?, ?, ?)").run("aabb112233445566", ws, devBody);

    const callMcp = (toolName: string, args: Record<string, unknown>) =>
      httpCall(
        mcpPort,
        "POST",
        "/mcp",
        {
          "content-type": "application/json",
          authorization: `Bearer ${tokRow!.token}`,
          host: `127.0.0.1:${mcpPort}`,
        },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      );

    const list1 = await callMcp("device_list", {});
    assert.equal(list1.status, 200, list1.body);
    assert.ok(list1.body.includes("Lab Bench Box"), `device_list must read real devices(id,ws,body): ${list1.body}`);

    dbRw.prepare("DELETE FROM devices WHERE id = ? AND ws = ?").run("aabb112233445566", ws);
    const list2 = await callMcp("device_list", {});
    assert.equal(list2.status, 200, list2.body);
    assert.ok(!list2.body.includes("Lab Bench Box"), `device_list must diff-delete removed device immediately: ${list2.body}`);

    // Verify MCP tools/list ONLY advertises live-backed production tools (`device_list`, `screen`)
    const toolsList = await httpCall(
      mcpPort,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        authorization: `Bearer ${tokRow!.token}`,
        host: `127.0.0.1:${mcpPort}`,
      },
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    );
    assert.equal(toolsList.status, 200, toolsList.body);
    const advertisedNames = (JSON.parse(toolsList.body).result.tools as Array<{ name: string }>).map((t) => t.name);
    assert.ok(advertisedNames.includes("device_list") && advertisedNames.includes("screen"), `expected device_list and screen in tools/list: ${advertisedNames.join(",")}`);
    for (const unwired of ["device_control", "adb_devices", "sign_in", "computer", "permissions", "browser", "device_use", "phone_use", "phone_send"]) {
      assert.ok(!advertisedNames.includes(unwired), `unwired tool ${unwired} must NOT be advertised in production tools/list`);
    }

    // Seed a real card entry on sess-w17e2b-r2's thread + an OPEN signin_asks referencing its thread & cardTs
    const thRow = dbRw.prepare("SELECT thread AS id FROM thread_sessions WHERE session = ? LIMIT 1").get("sess-w17e2b-r2") as { id: number } | undefined;
    assert.ok(thRow && thRow.id > 0, "expected real thread for sess-w17e2b-r2");
    const maxNRow = dbRw.prepare("SELECT COALESCE(MAX(n), 0) AS mn FROM entries WHERE thread = ?").get(thRow!.id) as { mn: number };
    const cardN = maxNRow.mn + 1;
    const cardTs = "1700000000.001";
    const cardJson = JSON.stringify({ type: "options", assignee: "owner@example.com", options: [{ label: "在画面中登录" }], signin: { id: "g_r2_arch1", site: "github.com" } });
    dbRw
      .prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, card, at) VALUES (?, ?, 'message', ?, 'agent', ?, 'sign in card', ?, ?)")
      .run(thRow!.id, cardN, cardTs, "sess-w17e2b-r2", cardJson, Date.now());
    const askBody = JSON.stringify({
      id: "g_r2_arch1",
      session: "sess-w17e2b-r2",
      owner: "owner@example.com",
      site: "github.com",
      tab: "tab-1",
      at: Math.floor(Date.now() / 1000),
      status: "pending",
      thread: thRow!.id,
      cardTs,
      customSurvive: "keep-r2-field",
    });
    dbRw.prepare("INSERT INTO signin_asks (id, session, owner, status, body) VALUES (?, ?, ?, ?, ?)").run("g_r2_arch1", "sess-w17e2b-r2", "owner@example.com", "pending", askBody);
  } finally {
    dbRw.close();
  }

  const archR2 = await adminCall(conn, "POST", "/sessions/sess-w17e2b-r2/archive");
  assert.equal(archR2.status, 200, `POST /sessions/sess-w17e2b-r2/archive failed: ${archR2.status} ${archR2.body.toString()}`);

  const dbCheckR2 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    const row = dbCheckR2.prepare("SELECT status, body FROM signin_asks WHERE id = ?").get("g_r2_arch1") as { status: string; body: string } | undefined;
    assert.ok(row, "expected g_r2_arch1 in signin_asks");
    assert.equal(row!.status, "ended", `archive_session must close open signin_asks to 'ended', got ${row!.status}`);
    assert.ok(row!.body.includes("keep-r2-field"), `archive_session must preserve unknown JSON fields in signin_asks.body: ${row!.body}`);
    const parsedAsk = JSON.parse(row!.body) as { thread: number };
    const closedRow = dbCheckR2.prepare("SELECT n FROM closed_cards WHERE thread = ? LIMIT 1").get(parsedAsk.thread) as { n: number } | undefined;
    assert.ok(closedRow, "archive_session must close the signin card in closed_cards via card_outbox drain");
    const editRow = dbCheckR2.prepare("SELECT kind, card FROM entries WHERE thread = ? AND kind = 'edit' LIMIT 1").get(parsedAsk.thread) as { kind: string; card: string } | undefined;
    assert.ok(editRow, "archive_session must append a card edit entry via card_outbox drain");
  } finally {
    dbCheckR2.close();
  }

  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("Wave 17E-1: Vault MCP 8 tools + real proxy/file/env secret_run + non-blocking GET /status", { skip: "obsolete pion/station-main fixture (vault MCP covered by pion/station-host/tests/e2e/)" }, async () => {
  const bin = resolvePionBinary();
  assert.ok(existsSync(bin), `missing built binary: ${bin}`);

  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = mkdtempSync(join(tmpdir(), "stillfail-w17e1-e2e-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  // Create test CA + leaf certs for `localhost` (allowlisted) and `127.0.0.1` (non-allowlisted).
  const nowMs = Date.now();
  const testCa = makeTestCa(nowMs, "w17e1-test-ca");
  const testCaPem = pemCert(testCa.cert);
  const testCaPath = join(base, "test-ca.pem");
  writeFileSync(testCaPath, testCaPem, "utf8");

  const leafAllowed = makeTestLeaf(testCa, "w17e1-test-ca", "localhost", nowMs);
  const leafBlocked = makeTestLeaf(testCa, "w17e1-test-ca", "127.0.0.1", nowMs);

  let allowedAuthHeader = "";
  const allowedSrv = createHttpsServer(
    {
      key: leafAllowed.key.export({ format: "pem", type: "pkcs8" }),
      cert: pemCert(leafAllowed.cert) + testCaPem,
    },
    (req, res) => {
      allowedAuthHeader = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("allowed-ok");
    },
  );
  servers.push(allowedSrv);
  await new Promise<void>((resolve) => allowedSrv.listen(0, "127.0.0.1", () => resolve()));
  const allowedPort = (allowedSrv.address() as { port: number }).port;

  let blockedAuthHeader = "";
  const blockedSrv = createHttpsServer(
    {
      key: leafBlocked.key.export({ format: "pem", type: "pkcs8" }),
      cert: pemCert(leafBlocked.cert) + testCaPem,
    },
    (req, res) => {
      blockedAuthHeader = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("blocked-ok");
    },
  );
  servers.push(blockedSrv);
  await new Promise<void>((resolve) => blockedSrv.listen(0, "127.0.0.1", () => resolve()));
  const blockedPort = (blockedSrv.address() as { port: number }).port;

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  const ws = "ws-w17e1";
  // Create a real workspace lock with owner Ed25519 key so encrypted vault grants verify cryptographically.
  const ownerKp = generateKeyPairSync("ed25519");
  const ownerPubRaw = ownerKp.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const ownerKeyId = `ed25519:${ownerPubRaw.toString("hex")}`;
  const ownerDevId = epOwner.id();

  const signVaultObj = (obj: Record<string, unknown>) => {
    const canonical = (v: unknown): string => {
      if (v === null || typeof v !== "object") return JSON.stringify(v);
      if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
      const keys = Object.keys(v as Record<string, unknown>).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
    };
    const tag = String(obj.__tag);
    const body: Record<string, unknown> = { ...obj };
    delete body.__tag;
    const digest = createHash("sha256").update(canonical(body), "utf8").digest();
    const msg = Buffer.concat([Buffer.from(`${tag}\0`, "utf8"), digest]);
    const sigHex = cryptoSign(null, msg, ownerKp.privateKey).toString("hex");
    return { ...body, sig: { key: ownerKeyId, alg: "Ed25519", sig: sigHex } };
  };

  // Seed a minimal workspace lock chain (genesis) on disk before daemon startup.
  const signLockEntry = (e: Record<string, unknown>): Entry => {
    const raw = { ...e } as unknown as Entry;
    const sigHex = cryptoSign(null, signedBytes(entryHash(raw)), ownerKp.privateKey).toString("hex");
    return { ...raw, sig: { key: ownerKeyId, alg: "Ed25519", sig: sigHex } } as unknown as Entry;
  };
  const wsGen = signLockEntry({
    v: 1,
    ws,
    seq: 0,
    prev: null,
    at: Math.floor(nowMs / 1000) - 10,
    kind: "genesis",
    body: {
      owner: "u-owner",
      origins: ["https://app.still.fail"],
      rp_id: "app.still.fail",
      cloud_keys: grantKeys,
      members: [{ sub: "u-owner", email: "owner@example.com", role: "owner" }],
      devices: [
        { id: ownerDevId, sub: "u-owner", kind: "app", label: "Owner App", sign_key: ownerKeyId },
      ],
      passkeys: [],
      stations: [{ key: stationId, name: "pion-w17e1" }],
      gateways: [],
    },
  });
  assert.ok(lockGenesis(wsGen), "genesis lock must be valid");

  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);
  writeFileSync(join(data, "mesh/lock.json"), JSON.stringify({ entries: [wsGen] }), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data, { STILLFAIL_VAULT_PROXY_CA: testCaPath });
  await until("w17e1 daemon ready", () => wd.messages.find((m) => m.ready === true));
  const mcpMsg = await until("w17e1 mcp port", () => wd.messages.find((m) => m.serving === "mcp" && Number(m.port) > 0));
  const mcpPort = Number(mcpMsg.port);
  const meshAddr = await until("w17e1 mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // Create a chat session via Admin API and read its bearer token from SQLite.
  const sessResp = await adminCall(
    conn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ title: "W17E1 Vault E2E", runtime: "claude" })),
  );
  assert.equal(sessResp.status, 200, `POST /sessions failed: ${sessResp.body.toString()}`);
  const sessJson = JSON.parse(sessResp.body.toString());
  const sessionKey = String(sessJson.key ?? sessJson.session ?? "");
  assert.ok(sessionKey.length > 0, `missing session key: ${sessResp.body.toString()}`);

  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokenRow = db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string } | undefined;
  db.close();
  assert.ok(tokenRow?.token, "missing session MCP token");
  const mcpToken = tokenRow.token;

  const mcpCall = async (toolName: string, args: Record<string, unknown>, id = 1) => {
    const res = await httpCall(
      mcpPort,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: args } }),
    );
    assert.equal(res.status, 200, `MCP ${toolName} HTTP ${res.status}: ${res.body.toString()}`);
    const parsed = JSON.parse(res.body.toString());
    return {
      isError: parsed.result?.isError === true,
      text: String(parsed.result?.content?.[0]?.text ?? ""),
    };
  };

  // Seed encrypted vault + 3 items (proxy, file, env) via Admin API.
  const nowSec = Math.floor(Date.now() / 1000);
  const ownerBoxKp = generateKeyPairSync("x25519");
  const ownerBoxPubRaw = ownerBoxKp.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const ownerBoxPub = `x25519:${ownerBoxPubRaw.toString("hex")}`;
  const boxCert = signVaultObj({
    __tag: VAULT_TAG.box,
    v: 1,
    ws,
    device: ownerDevId,
    box: ownerBoxPub,
    at: nowSec,
  });
  const putBox = await adminCall(
    conn,
    "PUT",
    "/vault/boxes",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify(boxCert)),
  );
  assert.equal(putBox.status, 200, `PUT /vault/boxes failed: ${putBox.body.toString()}`);

  const vId = "v_01J99999999999999999999991";
  const putVault = await adminCall(
    conn,
    "PUT",
    "/vault/vaults",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify(signVaultObj({
      __tag: VAULT_TAG.vault,
      v: 1,
      ws,
      id: vId,
      seq: 0,
      epoch: 1,
      name: "Owner Personal",
      owner: "u-owner",
      members: ["u-owner"],
      keys: [{ cert: boxCert, wrapped: Buffer.alloc(64, 7).toString("base64url") }],
      at: nowSec,
    }))),
  );
  assert.equal(putVault.status, 200, `PUT /vault/vaults failed: ${putVault.body.toString()}`);

  const seedItem = async (id: string, listing: Record<string, unknown>) => {
    const r = await adminCall(
      conn,
      "PUT",
      "/vault/items",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify(signVaultObj({
        __tag: VAULT_TAG.item,
        v: 1,
        ws,
        vault: vId,
        id,
        version: 0,
        epoch: 1,
        ct: Buffer.alloc(48, 9).toString("base64url"),
        listing,
        at: nowSec,
      }))),
    );
    assert.equal(r.status, 200, `PUT /vault/items ${id} failed: ${r.body.toString()}`);
  };

  const proxyItemId = "i_01J9999999999999999999999A";
  const fileItemId = "i_01J9999999999999999999999B";
  const envItemId = "i_01J9999999999999999999999C";
  await seedItem(proxyItemId, { name: "ProxyAPI", kind: "token", modes: ["proxy"], hosts: ["localhost"], env: "PROXY_TOK" });
  await seedItem(fileItemId, { name: "KubeFile", kind: "file", modes: ["file"], hosts: [], env: "KUBE_FILE" });
  await seedItem(envItemId, { name: "EnvSecret", kind: "token", modes: ["env"], hosts: [], env: "MY_ENV_TOK" });

  // Helper to request via `secret_use` and approve via real `POST /vault/grants`.
  const grantSecret = async (itemName: string, mode: string, hosts: string[], secretObj: Record<string, unknown>) => {
    const ask = await mcpCall("secret_use", { item: itemName, reason: "w17e1 e2e", mode, ...(hosts.length ? { hosts } : {}) });
    assert.equal(ask.isError, false, `secret_use ${itemName} failed: ${ask.text}`);
    const m = /request (r_[0-9A-Z]{26})/.exec(ask.text);
    assert.ok(m, `missing request id in: ${ask.text}`);
    const reqId = m[1]!;

    const reqsResp = await adminCall(conn, "GET", "/vault/requests");
    assert.equal(reqsResp.status, 200);
    const reqsJson = JSON.parse(reqsResp.body.toString());
    const reqObj = (reqsJson.requests as { id: string; item: string; box: string }[]).find((r) => r.id === reqId);
    assert.ok(reqObj?.box, `missing box on pending request ${reqId}`);

    const sealed = vaultSeal(reqObj.box, Buffer.from(JSON.stringify(secretObj), "utf8"), grantContext(ws, reqId));
    const grantBody = signVaultObj({
      __tag: VAULT_TAG.grant,
      v: 1,
      ws,
      request: reqId,
      vault: vId,
      item: reqObj.item,
      mode,
      hosts,
      scope: "hour",
      exp: nowSec + 3600,
      timeout: { kind: "idle", seconds: 3600 },
      secret: sealed,
      at: nowSec,
    });
    const gResp = await adminCall(conn, "POST", "/vault/grants", { "content-type": "application/json" }, Buffer.from(JSON.stringify(grantBody)));
    assert.equal(gResp.status, 200, `POST /vault/grants failed: ${gResp.body.toString()}`);
    return reqId;
  };

  // 1. Real `proxy` mode: secret NEVER in child env; allowlisted host gets real secret; non-allowlisted host gets placeholder only!
  const proxySecret = "sk_proxy_real_w17e1_987654";
  const proxyGrantId = await grantSecret("ProxyAPI", "proxy", ["localhost"], {
    kind: "token",
    name: "ProxyAPI",
    fields: { value: proxySecret },
  });
  const proxyCmd = `node -e '
    const https = require("node:https");
    const http = require("node:http");
    const proxyUrl = new URL(process.env.HTTPS_PROXY);
    const auth = "Basic " + Buffer.from(decodeURIComponent(proxyUrl.username) + ":" + decodeURIComponent(proxyUrl.password)).toString("base64");
    const envHasReal = Object.values(process.env).some((v) => String(v).includes("${proxySecret}"));
    console.log("ENV_HAS_REAL=" + envHasReal);
    console.log("PLACEHOLDER_OK=" + String(process.env.STILLFAIL_SECRET || "").startsWith("stillfail-secret:"));
    function viaProxy(host, port) {
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          method: "CONNECT",
          path: host + ":" + port,
          headers: { "Proxy-Authorization": auth },
        });
        req.on("connect", (res, socket) => {
          if (res.statusCode !== 200) return reject(new Error("CONNECT " + res.statusCode));
          const tlsReq = https.request({
            host,
            port,
            ...(host === "127.0.0.1" ? { checkServerIdentity: () => undefined } : { servername: host }),
            socket,
            agent: false,
            path: "/check",
            headers: { Authorization: "Bearer " + process.env.STILLFAIL_SECRET },
          }, (r) => {
            let body = "";
            r.on("data", (d) => body += d);
            r.on("end", () => resolve(r.statusCode + ":" + body));
          });
          tlsReq.on("error", reject);
          tlsReq.end();
        });
        req.on("error", reject);
        req.end();
      });
    }
    Promise.all([viaProxy("localhost", ${allowedPort}), viaProxy("127.0.0.1", ${blockedPort})])
      .then(([a, b]) => console.log("ALLOWED=" + a + " BLOCKED=" + b))
      .catch((e) => { console.error(e); process.exit(1); });
  '`;
  const proxyRun = await mcpCall("secret_run", { grant: proxyGrantId, command: proxyCmd, timeout_seconds: 30 }, 10);
  assert.equal(proxyRun.isError, false, `proxy secret_run failed: ${proxyRun.text}`);
  assert.ok(proxyRun.text.includes("ENV_HAS_REAL=false"), `real secret leaked into child env: ${proxyRun.text}`);
  assert.ok(proxyRun.text.includes("PLACEHOLDER_OK=true"), `missing placeholder in child env: ${proxyRun.text}`);
  assert.ok(proxyRun.text.includes("ALLOWED=200:allowed-ok"), `allowlisted proxy request failed: ${proxyRun.text}`);
  assert.ok(proxyRun.text.includes("BLOCKED=200:blocked-ok"), `non-allowlisted tunnel request failed: ${proxyRun.text}`);
  assert.equal(allowedAuthHeader, `Bearer ${proxySecret}`, "allowlisted host must receive replaced secret");
  assert.equal(blockedAuthHeader, `Bearer stillfail-secret:${proxyGrantId}`, "non-allowlisted host MUST receive placeholder only, NEVER real secret");

  // 2. Real `file` mode: 0600 permissions + temp file deleted after exit!
  const fileContent = "apiVersion: v1\nsecret: file_tok_w17e1_4455\n";
  const fileGrantId = await grantSecret("KubeFile", "file", [], {
    kind: "file",
    name: "KubeFile",
    fields: { content: Buffer.from(fileContent, "utf8").toString("base64"), filename: "kube.yaml" },
  });
  const fileRun = await mcpCall(
    "secret_run",
    {
      grant: fileGrantId,
      command: `node -e 'const fs=require("node:fs"); const p=process.env.STILLFAIL_SECRET; const st=fs.statSync(p); console.log("MODE=" + (st.mode & 0o777).toString(8)); console.log("PATH=" + p); console.log("LEN=" + fs.readFileSync(p, "utf8").length);'`,
      timeout_seconds: 15,
    },
    11,
  );
  assert.equal(fileRun.isError, false, `file secret_run failed: ${fileRun.text}`);
  assert.ok(fileRun.text.includes("MODE=600"), `expected 0600 temp file mode: ${fileRun.text}`);
  assert.ok(fileRun.text.includes(`LEN=${fileContent.length}`), `file content length mismatch: ${fileRun.text}`);
  const pathMatch = /PATH=([^\n]+)/.exec(fileRun.text);
  assert.ok(pathMatch, `missing PATH in file output: ${fileRun.text}`);
  assert.equal(existsSync(pathMatch[1]!.trim()), false, `temp secret file was NOT cleaned up: ${pathMatch[1]}`);

  // 3. Real `env` mode + output scrubbing + concurrent non-blocking `GET /status`!
  const envSecret = "sk_env_real_w17e1_112233";
  const envGrantId = await grantSecret("EnvSecret", "env", [], {
    kind: "token",
    name: "EnvSecret",
    fields: { value: envSecret },
  });
  const slowPromise = mcpCall(
    "secret_run",
    {
      grant: envGrantId,
      command: `sleep 1.2 && printf 'LEAK=%s\\n' "$MY_ENV_TOK"`,
      timeout_seconds: 15,
    },
    12,
  );
  // While `secret_run` is sleeping for 1.2s, `GET /status` MUST return 200 immediately (< 600 ms)!
  await new Promise((r) => setTimeout(r, 150));
  const t0 = Date.now();
  const statusDuringRun = await adminCall(conn, "GET", "/status");
  const statusMs = Date.now() - t0;
  assert.equal(statusDuringRun.status, 200, `GET /status during slow secret_run failed: ${statusDuringRun.body.toString()}`);
  assert.ok(statusMs < 600, `GET /status blocked by secret_run (${statusMs}ms >= 600ms)!`);

  const slowRes = await slowPromise;
  assert.equal(slowRes.isError, false, `env secret_run failed: ${slowRes.text}`);
  assert.ok(!slowRes.text.includes(envSecret), `env secret was NOT scrubbed from output: ${slowRes.text}`);
  assert.ok(slowRes.text.includes("[已隐藏]"), `expected [已隐藏] redaction marker: ${slowRes.text}`);

  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17E4C.15: live Accounts quota/resetQuota non-blocking HTTP, pace persistence & SSE, interactive login CLI lifecycle & zero-orphan cleanup", { skip: "obsolete pion/station-main OAuth quota/half-open SSE contract (covered by pion/station-host/tests/e2e/live-accounts-handover.test.ts and station/side/claude-token-e2e.ts)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = freshDir("w17e4c");
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epViewer = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner, epViewer);

  const ws = "ws-w17e4c";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  // Seed profiles in config.json + Claude OAuth credentials in homes/p-claude/.credentials.json
  const claudeHome = join(data, "homes", "p-claude");
  const cancelHome = join(data, "homes", "p-cancel");
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(cancelHome, { recursive: true });
  writeFileSync(
    join(claudeHome, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "oauth-test-token-w17e4c" } }),
    { mode: 0o600 },
  );
  const cfgPath = join(data, "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.profiles = [
    { id: "p-claude", name: "Test Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-claude", env: {} },
    { id: "p-cancel", name: "Cancel Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-cancel", env: {} },
    { id: "p-borrowed", name: "Borrowed Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-borrowed", env: {}, share: { borrowed: true, host: "other-st", workspaces: [ws] } },
    { id: "p-borrowed-other", name: "Borrowed Other WS", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-borrowed-other", env: {}, share: { borrowed: true, host: "other-st", workspaces: ["ws-other"] } },
  ];
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  // Mock slow Anthropic quota & reset server (700ms delay on first usage read to prove non-blocking event loop)
  let quotaPercent = 82;
  let usageHits = 0;
  let resetHits = 0;
  const mockQuotaServer = createHttpServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== "Bearer oauth-test-token-w17e4c") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/api/oauth/usage")) {
      usageHits += 1;
      const delay = usageHits === 1 ? 750 : 20;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          five_hour: { utilization: quotaPercent, resets_at: "2026-11-28T20:00:00Z" },
          seven_day: { utilization: 24, resets_at: "2026-12-05T00:00:00Z" },
          juniper_tide: { eligible: true, arm: "reset", available: quotaPercent > 0 },
        }));
      }, delay);
      return;
    }
    if (req.method === "GET" && req.url === "/api/oauth/profile") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ organization: { uuid: "org-w17e4c-1" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/organizations/org-w17e4c-1/reset_rate_limits") {
      resetHits += 1;
      quotaPercent = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: "reset" }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => mockQuotaServer.listen(0, "127.0.0.1", () => resolve()));
  servers.push(mockQuotaServer);
  const quotaPort = (mockQuotaServer.address() as { port: number }).port;

  // Mock interactive Claude login CLI script (records PID + handles code submission or spawns sleeper for cancel test)
  const mockCliPath = join(base, "mock-claude-login.sh");
  writeFileSync(
    mockCliPath,
    `#!/bin/sh
echo "$$" > "$CLAUDE_CONFIG_DIR/login.pid"
if [ "$(basename "$CLAUDE_CONFIG_DIR")" = "p-cancel" ]; then
  sleep 60 &
  echo "$!" > "$CLAUDE_CONFIG_DIR/child.pid"
  printf 'Open https://claude.ai/oauth/authorize?client_id=test&state=cancelState1\\nPaste code here:\\n'
  wait
  exit 0
fi
printf 'Open https://claude.ai/oauth/authorize?client_id=test&state=e2eState1\\nPaste code here:\\n'
IFS= read -r line
if [ "$line" = "CODE123#e2eState1" ]; then
  printf '{"claudeAiOauth":{"accessToken":"tok-fresh-e2e","expiresAt":1899999999000}}\n' > "$CLAUDE_CONFIG_DIR/.credentials.json"
  echo "ok" > "$CLAUDE_CONFIG_DIR/login.done"
  exit 0
fi
echo "invalid code: $line" >&2
exit 1
`,
    { mode: 0o755 },
  );
  chmodSync(mockCliPath, 0o755);

  const wd = startWholeDaemon(bin, data, {
    STILLFAIL_ANTHROPIC_API: `http://127.0.0.1:${quotaPort}`,
    STILLFAIL_CLAUDE_VERSION: "2.1.321",
    STILLFAIL_LOGIN_CLAUDE_CMD: mockCliPath,
  });
  await until("w17e4c daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e4c mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const jwtViewer = signMemberJwt({ ws, device: epViewer.id(), sub: "u-viewer", email: "viewer@example.com", name: "Viewer", role: "viewer" });
  const { conn: ownerConn, helloReply: hOwner } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(hOwner?.ok, true, JSON.stringify(hOwner));
  const { conn: viewerConn, helloReply: hViewer } = await openAdminConn(epViewer, stationId, meshAddr, jwtViewer);
  assert.equal(hViewer?.ok, true, JSON.stringify(hViewer));

  // Open SSE stream for owner to verify overview updates fire on quota/reset/login changes
  const sseStream = await ownerConn.openBi();
  const sseReader = new Reader(sseStream);
  await writeLine(sseStream, { method: "GET", path: "/events", headers: {} });
  const sseHeadLine = (await sseReader.line()) as { status?: number } | null;
  assert.equal(sseHeadLine?.status, 200);
  let sseBuf = sseReader.carry.toString("utf8");
  const sseReadLoop = (async () => {
    try {
      while (true) {
        const chunk = await sseStream.read();
        if (chunk === null) break;
        sseBuf += chunk.toString("utf8");
      }
    } catch {}
  })();

  // 1. Non-blocking slow `POST /profiles/p-claude/quota` + concurrent `GET /status`
  const t0 = Date.now();
  const quotaPromise = adminCall(ownerConn, "POST", "/profiles/p-claude/quota", { "content-type": "application/json" }, Buffer.from("{}"));
  await new Promise((r) => setTimeout(r, 80));
  const statusDuringQuota = await adminCall(ownerConn, "GET", "/status");
  const statusElapsed = Date.now() - t0;
  assert.equal(statusDuringQuota.status, 200, `concurrent GET /status failed: ${statusDuringQuota.body.toString()}`);
  assert.ok(statusElapsed < 550, `GET /status was blocked by slow quota fetch! elapsed=${statusElapsed}ms`);

  const quotaResp = await quotaPromise;
  assert.equal(quotaResp.status, 200, `POST /profiles/p-claude/quota failed: ${quotaResp.body.toString()}`);
  const quotaJson = JSON.parse(quotaResp.body.toString("utf8"));
  assert.equal(quotaJson.state, "ok");
  assert.equal(quotaJson.windows[0].usedPercent, 82);
  assert.equal(quotaJson.resetCount, 1);

  // 2. Real SQLite `usage` -> `usage_15m` trigger exact-1 rollup (insert w/o rollup_counted, replace, delete) -> `GET /profiles/pace`!
  {
    const db = new DatabaseSync(join(data, "stillfail.db"));
    const nowMs = Date.now();
    // Insert WITHOUT rollup_counted (defaults to 0): must count EXACTLY ONCE (not twice!).
    db.prepare(
      "INSERT INTO usage (id, session, runtime, model, input, output, cache_read, cache_write, cache_write_long, fast, calls, at, profile, gen_ms, gen_output) VALUES ('u-pace-e2e-1', ?, 'claude', ?, ?, ?, 0, 0, 0, 0, 1, ?, ?, ?, ?)",
    ).run("s-pace-e2e", "claude-opus-5-5", 500_000, 0, nowMs, "p-claude", 1000, 200);
    const r1 = db.prepare("SELECT records, calls, input, output FROM usage_15m WHERE profile = 'p-claude'").get() as { records: number; calls: number; input: number; output: number };
    assert.deepEqual({ ...r1 }, { records: 1, calls: 1, input: 500_000, output: 0 }, `insert without rollup_counted must count once: ${JSON.stringify(r1)}`);
    const t1 = db.prepare("SELECT calls, tokens FROM usage_scope_totals WHERE scope = ''").get() as { calls: number; tokens: number };
    assert.deepEqual({ ...t1 }, { calls: 1, tokens: 500_000 }, `scope_totals after insert: ${JSON.stringify(t1)}`);
    // INSERT OR REPLACE same id: staged old row subtracted, new row counted once (1M input -> weight=4).
    db.prepare(
      "INSERT OR REPLACE INTO usage (id, session, runtime, model, input, output, cache_read, cache_write, cache_write_long, fast, calls, at, profile, gen_ms, gen_output) VALUES ('u-pace-e2e-1', ?, 'claude', ?, ?, ?, 0, 0, 0, 0, 1, ?, ?, ?, ?)",
    ).run("s-pace-e2e", "claude-opus-5-5", 1_000_000, 0, nowMs, "p-claude", 2000, 400);
    const r2 = db.prepare("SELECT records, calls, input, output FROM usage_15m WHERE profile = 'p-claude'").get() as { records: number; calls: number; input: number; output: number };
    assert.deepEqual({ ...r2 }, { records: 1, calls: 1, input: 1_000_000, output: 0 }, `replace must count once: ${JSON.stringify(r2)}`);
    // Insert + DELETE temp row: must return to exact 1 / 1_000_000.
    db.prepare(
      "INSERT INTO usage (id, session, runtime, model, input, output, cache_read, cache_write, cache_write_long, fast, calls, at, profile, gen_ms, gen_output) VALUES ('u-pace-e2e-tmp', ?, 'claude', ?, 250000, 0, 0, 0, 0, 0, 1, ?, ?, 500, 100)",
    ).run("s-pace-e2e", "claude-opus-5-5", nowMs, "p-claude");
    db.prepare("DELETE FROM usage WHERE id = 'u-pace-e2e-tmp'").run();
    const r3 = db.prepare("SELECT records, calls, input, output FROM usage_15m WHERE profile = 'p-claude'").get() as { records: number; calls: number; input: number; output: number };
    assert.deepEqual({ ...r3 }, { records: 1, calls: 1, input: 1_000_000, output: 0 }, `delete must restore exact count: ${JSON.stringify(r3)}`);
    const t3 = db.prepare("SELECT calls, tokens FROM usage_scope_totals WHERE scope = ''").get() as { calls: number; tokens: number };
    assert.deepEqual({ ...t3 }, { calls: 1, tokens: 1_000_000 }, `scope_totals after delete: ${JSON.stringify(t3)}`);
    // Seed Node-shaped `profile_status.check_json` with probed `models` to verify `/overview` hot-cutover parity!
    db.prepare(
      "INSERT INTO profile_status (profile, check_json, checked_at) VALUES (?, ?, ?) ON CONFLICT(profile) DO UPDATE SET check_json = excluded.check_json, checked_at = excluded.checked_at",
    ).run("p-claude", JSON.stringify({ ok: true, models: ["claude-opus-5-5", "claude-sonnet-4-6"] }), Date.now());
    db.close();
  }
  // 2b. Verify `/overview` `profiles[*]` matches Node `profilesView` client schema (`name`, `runtimes`, `access`, `models`, `enabled`)!
  const ovResp = await adminCall(ownerConn, "GET", "/overview");
  assert.equal(ovResp.status, 200, `GET /overview failed: ${ovResp.body.toString()}`);
  const ovJson = JSON.parse(ovResp.body.toString("utf8")) as { profiles?: Array<Record<string, unknown>> };
  assert.ok(Array.isArray(ovJson.profiles) && ovJson.profiles.length >= 1, `overview missing profiles: ${ovResp.body.toString()}`);
  for (const prof of ovJson.profiles!) {
    assert.equal(typeof prof.name, "string", `profile missing string name: ${JSON.stringify(prof)}`);
    assert.ok((prof.name as string).length > 0, `profile has empty name: ${JSON.stringify(prof)}`);
    assert.ok(Array.isArray(prof.runtimes) && (prof.runtimes as unknown[]).length > 0, `profile missing runtimes: ${JSON.stringify(prof)}`);
    assert.ok(Array.isArray(prof.models), `profile missing models array: ${JSON.stringify(prof)}`);
    if (prof.id === "p-claude") {
      assert.deepEqual(prof.models, ["claude-opus-5-5", "claude-sonnet-4-6"], `p-claude models should read profile_status.check_json: ${JSON.stringify(prof)}`);
    }
    assert.equal(typeof prof.access, "object", `profile missing access: ${JSON.stringify(prof)}`);
    assert.equal(typeof prof.enabled, "boolean", `profile missing enabled: ${JSON.stringify(prof)}`);
  }
  const paceV1 = await adminCall(ownerConn, "GET", "/profiles/pace");
  assert.equal(paceV1.status, 200, `GET /profiles/pace failed: ${paceV1.body.toString()}`);
  const paceV1Json = JSON.parse(paceV1.body.toString("utf8"));
  assert.ok(paceV1Json.profiles["p-claude"]?.quotas?.length >= 1, `pace v1 missing p-claude quota: ${paceV1.body.toString()}`);
  assert.ok(paceV1Json.profiles["p-claude"]?.spend?.length >= 1 && paceV1Json.profiles["p-claude"].spend[0].weight === 4, `pace v1 missing real usage_15m spend=4: ${paceV1.body.toString()}`);
  assert.ok(paceV1Json.speedHours?.length >= 1 && paceV1Json.speedQuarters?.length >= 1, `pace v1 missing speedHours/speedQuarters: ${paceV1.body.toString()}`);

  const paceV2 = await adminCall(ownerConn, "GET", "/profiles/pace?v=2");
  assert.equal(paceV2.status, 200);
  const paceV2Json = JSON.parse(paceV2.body.toString("utf8"));
  assert.ok(typeof paceV2Json.rev === "string" && paceV2Json.rev.length > 0);
  const paceUnchanged = await adminCall(ownerConn, "GET", `/profiles/pace?v=2&sinceRev=${encodeURIComponent(paceV2Json.rev)}`);
  assert.equal(paceUnchanged.status, 200);
  assert.equal(JSON.parse(paceUnchanged.body.toString("utf8")).unchanged, true);

  // 3. Non-blocking `POST /profiles/p-claude/reset-quota` + idempotency replay + pace v2 delta + SSE
  const resetResp = await adminCall(
    ownerConn,
    "POST",
    "/profiles/p-claude/reset-quota",
    { "content-type": "application/json", "idempotency-key": "w17e4c-reset-1" },
    Buffer.from(JSON.stringify({ reset: "session" })),
  );
  assert.equal(resetResp.status, 200, `reset-quota failed: ${resetResp.body.toString()}`);
  assert.equal(JSON.parse(resetResp.body.toString("utf8")).outcome, "reset");
  assert.equal(resetHits, 1);

  // Replay with same Idempotency-Key returns cached 200 without hitting upstream again
  const resetReplay = await adminCall(
    ownerConn,
    "POST",
    "/profiles/p-claude/reset-quota",
    { "content-type": "application/json", "idempotency-key": "w17e4c-reset-1" },
    Buffer.from(JSON.stringify({ reset: "session" })),
  );
  assert.equal(resetReplay.status, 200);
  assert.equal(resetHits, 1, "idempotent replay must not re-execute reset");

  const paceDelta = await adminCall(ownerConn, "GET", `/profiles/pace?v=2&sinceRev=${encodeURIComponent(paceV2Json.rev)}`);
  assert.equal(paceDelta.status, 200);
  const paceDeltaJson = JSON.parse(paceDelta.body.toString("utf8"));
  assert.equal(paceDeltaJson.delta, true, `expected delta response, got: ${paceDelta.body.toString()}`);
  assert.equal(paceDeltaJson.profiles["p-claude"].quotas[0].windows[0].usedPercent, 0);

  // SSE stream must have received overview updates
  await until("SSE overview event", () => sseBuf.includes("event: overview"), 5_000);

  // Borrowed profile outside `share.workspaces` MUST return 404 (not visible); inside `share.workspaces` returns 409 on reset-quota & login
  const borOtherQuota = await adminCall(ownerConn, "POST", "/profiles/p-borrowed-other/quota", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(borOtherQuota.status, 404);
  const borReset = await adminCall(
    ownerConn,
    "POST",
    "/profiles/p-borrowed/reset-quota",
    { "content-type": "application/json", "idempotency-key": "w17e4c-bor-1" },
    Buffer.from("{}"),
  );
  assert.equal(borReset.status, 409);
  const borLogin = await adminCall(ownerConn, "POST", "/profiles/p-borrowed/login", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(borLogin.status, 409);
  const roLogin = await adminCall(viewerConn, "POST", "/profiles/p-claude/login", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(roLogin.status, 403);

  // 4. Interactive login full lifecycle: login -> login.get (role redaction!) -> login-code -> done
  const startLogin = await adminCall(ownerConn, "POST", "/profiles/p-claude/login", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(startLogin.status, 200, `POST /profiles/p-claude/login failed: ${startLogin.body.toString()}`);

  const needsCodeJob = await until("login reaches needs_code", async () => {
    const r = await adminCall(ownerConn, "GET", "/profiles/p-claude/login");
    if (r.status !== 200) return null;
    const j = JSON.parse(r.body.toString("utf8")).job;
    return j?.state === "needs_code" ? j : null;
  }, 10_000);
  assert.ok(needsCodeJob.url?.includes("state=e2eState1"), JSON.stringify(needsCodeJob));

  // Read-only viewer GET /profiles/p-claude/login MUST redact url & userCode!
  const roLoginGet = await adminCall(viewerConn, "GET", "/profiles/p-claude/login");
  assert.equal(roLoginGet.status, 200);
  const roJob = JSON.parse(roLoginGet.body.toString("utf8")).job;
  assert.equal(roJob.state, "needs_code");
  assert.equal(roJob.url, null, `read-only viewer saw login URL: ${roLoginGet.body.toString()}`);
  assert.equal(roJob.userCode, null);

  // Submit code -> verifying -> done
  const submitResp = await adminCall(
    ownerConn,
    "POST",
    "/profiles/p-claude/login-code",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ code: "CODE123#e2eState1" })),
  );
  assert.equal(submitResp.status, 200, `POST /profiles/p-claude/login-code failed: ${submitResp.body.toString()}`);
  await until("login reaches done", async () => {
    const r = await adminCall(ownerConn, "GET", "/profiles/p-claude/login");
    const j = JSON.parse(r.body.toString("utf8")).job;
    return j?.state === "done" ? j : null;
  }, 10_000);
  assert.ok(existsSync(join(claudeHome, "login.done")), "mock CLI should have received CODE123#e2eState1");

  // 5. Cancel login -> kills entire process group, zero orphan processes!
  const startCancel = await adminCall(ownerConn, "POST", "/profiles/p-cancel/login", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(startCancel.status, 200);
  const cancelChildPid = await until("cancel mock CLI wrote child.pid", () => {
    const p = join(cancelHome, "child.pid");
    if (!existsSync(p)) return null;
    const n = Number(readFileSync(p, "utf8").trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  }, 10_000);
  const cancelParentPid = Number(readFileSync(join(cancelHome, "login.pid"), "utf8").trim());
  assert.ok(isAlive(cancelParentPid), "mock CLI parent should be alive before cancel");
  assert.ok(isAlive(cancelChildPid), "mock CLI child sleeper should be alive before cancel");

  const delResp = await adminCall(ownerConn, "DELETE", "/profiles/p-cancel/login");
  assert.equal(delResp.status, 200, `DELETE /profiles/p-cancel/login failed: ${delResp.body.toString()}`);
  assert.equal(JSON.parse(delResp.body.toString("utf8")).job.state, "cancelled");
  await until("cancel process group exited with zero orphans", () => !isAlive(cancelParentPid) && !isAlive(cancelChildPid), 5_000);

  try { await sseStream.finish(); } catch {}
  await ownerConn.close(0, "done");
  await viewerConn.close(0, "done");
  await sseReadLoop;
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17E-3A: real SQLite about.{thread,seq,ts}, retry (2 failures + ordinary notice + cutOffByRestart + cap_paused message/letter + auth 409) & compact gates", async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  // Keep temp prefix short so `<data>/run/runners/<runnerId>.sock` stays well below macOS SUN_LEN (104 bytes)
  // even under `setup-env.mjs`'s `/tmp/sft-XXXXXX` TMPDIR.
  const base = mkdtempSync(join(tmpdir(), "w17e3a-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  const ws = "ws-w17e3a";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  const runnerBin = resolveRunnerBinary();
  // Isolate Steps 1-7 from any host `claude` binary on PATH so macOS/developer hosts
  // never spawn a real Claude process or leak orphans during failure-path retry tests.
  const emptyBinDir = join(base, "empty-bin");
  mkdirSync(emptyBinDir, { recursive: true });

  // Step 4 exercises the real `stillfail-runner` spawn-failure path (`claude` missing from PATH ->
  // `ProcStdoutEof` -> `live_runner_finish_turn` -> `insert_retry_about_notice_in_tx`).
  const wd = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: runnerBin,
    PATH: emptyBinDir,
  });
  await until("w17e3a daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e3a mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const db = new DatabaseSync(join(data, "stillfail.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  const now = Date.now();
  const sessKey = "chat:w17e3a-retry-1";
  const threadId = 701;

  // Seed a real session, thread, thread_sessions, 2 consecutive failed turns + ordinary station notice
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-1', ?, ?, ?, 0, ?)`)
    .run(sessKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', ?, 'W17E3A Test', ?)`)
    .run(threadId, `${threadId}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(threadId, sessKey, now);
  // Entry 1: old failure notice, Entry 2: latest failure notice (atomically bound), Entry 3: ordinary station notice
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 1, 'message', 'station', 'station', 'old failure', ?, '1795857000.000001')`).run(threadId, now - 3000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 2, 'message', 'station', 'station', 'latest failure', ?, '1795857000.000002')`).run(threadId, now - 2000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 3, 'message', 'station', 'station', 'ordinary notice', ?, '1795857000.000003')`).run(threadId, now - 1000);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-fail-1', ?, 'turn', ?, ?, 'failed', 'model: 500', 'default', ?, ?, 1, '1795857000.000001')`)
    .run(sessKey, now - 3100, now - 3000, threadId, threadId);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-fail-2', ?, 'turn', ?, ?, 'failed', 'model: 502', 'default', ?, ?, 2, '1795857000.000002')`)
    .run(sessKey, now - 2100, now - 2000, threadId, threadId);

  // 1. Verify GET /chats sees our seeded thread
  const chatsResp = await adminCall(conn, "GET", "/chats");
  assert.equal(chatsResp.status, 200, chatsResp.body.toString());
  const chatsJson = JSON.parse(chatsResp.body.toString("utf8"));
  assert.ok(Array.isArray(chatsJson), `expected production chats array, got: ${chatsResp.body.toString()}`);
  const foundChat = chatsJson.find((c: any) => c.thread === threadId || c.session === sessKey);
  assert.ok(foundChat, `expected seeded chat ${threadId} in GET /chats: ${chatsResp.body.toString()}`);

  // 2. Stale failure (seq=1) and ordinary notice (seq=3) MUST return 409
  const staleRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 1 })));
  assert.equal(staleRetry.status, 409, `stale failure seq=1 must be 409, got ${staleRetry.status}: ${staleRetry.body.toString()}`);
  const ordRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 3 })));
  assert.equal(ordRetry.status, 409, `ordinary notice seq=3 must be 409, got ${ordRetry.status}: ${ordRetry.body.toString()}`);

  // 3. Non-retryable `auth:` / `quota:` / `refused:` MUST return 409 even on exact seq=2
  db.prepare(`UPDATE turns SET detail = 'auth: token expired' WHERE id = 't-fail-2'`).run();
  const authRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 2 })));
  assert.equal(authRetry.status, 409, `auth: failure must be 409, got ${authRetry.status}`);

  // 4. Exact bound `cutOffByRestart` (`outcome='aborted', detail='other: cut off by restart'`) MUST succeed (200)
  //    AND when `--sessions` `sessions_actors` fails to open `stillfail-runner` (no `claude` in `emptyBinDir`),
  //    `node.notice` writes a real `author_kind='station', author='station'` failure notice entry in `entries`!
  db.prepare(`UPDATE turns SET outcome = 'aborted', detail = 'other: cut off by restart' WHERE id = 't-fail-2'`).run();
  const cutRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 2 })));
  assert.equal(cutRetry.status, 200, `cutOffByRestart seq=2 must be 200, got ${cutRetry.status}: ${cutRetry.body.toString()}`);
  const noticeEntry = await until("sessions_actors wrote station failure notice after retry open failure", () => {
    const r = db.prepare(`SELECT n, kind, author, author_kind, ts, text FROM entries WHERE thread = ? AND n > 3 AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(threadId) as any;
    return r ?? null;
  }, 8_000);
  assert.equal(noticeEntry.kind, "message");
  assert.equal(noticeEntry.author, "station");
  assert.equal(noticeEntry.author_kind, "station");
  assert.ok(typeof noticeEntry.ts === "string" && noticeEntry.ts.includes("."), `notice ts must be real station ts, got ${noticeEntry.ts}`);

  // 5. cap_paused (`other: session_cap`) manual retry resumes queued pending delivery (200)
  const capKey = "chat:w17e3a-cap-1";
  const capThread = 702;
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-cap', ?, ?, ?, 0, ?)`)
    .run(capKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', ?, 'W17E3A Cap', ?)`)
    .run(capThread, `${capThread}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(capThread, capKey, now);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 1, 'message', 'station', 'station', 'cap paused', ?, '1795857001.000001')`).run(capThread, now - 2000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 2, 'message', 'owner@example.com', 'person', 'pending human msg', ?, '1795857001.000002')`).run(capThread, now - 1000);
  db.prepare(`INSERT INTO deliveries (thread, n, session, delivered_at) VALUES (?, 2, ?, NULL)`).run(capThread, capKey);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-cap-1', ?, 'turn', ?, ?, 'failed', 'other: session_cap', 'default', ?, ?, 1, '1795857001.000001')`)
    .run(capKey, now - 2100, now - 2000, capThread, capThread);

  const capMsgRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(capKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: capThread, seq: 1 })));
  assert.equal(capMsgRetry.status, 200, `other: session_cap manual retry must succeed (200), got ${capMsgRetry.status}: ${capMsgRetry.body.toString()}`);
  const capNotice = await until("cap_paused retry attempted pending delivery and wrote station failure notice", () => {
    const r = db.prepare(`SELECT n, author_kind FROM entries WHERE thread = ? AND n > 2 AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(capThread) as any;
    return r ?? null;
  }, 8_000);
  assert.equal(capNotice.author_kind, "station");

  // 6. Compact gates: Claude empty runtime_session_id -> 409 `station.context.empty` (localized default zh "暂无上下文"); cold Codex -> 409
  const compactEmpty = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/compact`, { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(compactEmpty.status, 409, `Claude empty runtime_session_id must be 409, got ${compactEmpty.status}: ${compactEmpty.body.toString()}`);
  assert.ok(
    compactEmpty.body.toString().includes("暂无上下文") || compactEmpty.body.toString().includes("No context yet"),
    `expected localized station.context.empty, got ${compactEmpty.body.toString()}`,
  );

  const codexKey = "chat:w17e3a-codex-cold";
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, runtime_session_id, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'codex', 'default', ?, 'tok-cx', ?, 'th-cold-1', ?, ?, 0, ?)`)
    .run(codexKey, drive, drive, now, now, ws);
  const compactCodexCold = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(codexKey)}/compact`, { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(compactCodexCold.status, 409, `cold Codex compact must be 409, got ${compactCodexCold.status}: ${compactCodexCold.body.toString()}`);

  // 7. R4 Items 3 & 4: Real daemon restart with:
  //    (a) un-adoptable open `declared='waiting'` turn -> `endCutOff` clears `waiting` & `wait_seconds`, posts bound notice, retryable (200);
  //    (b) SURVIVING live mock runner on disk with `sessions.running=1` and NO open turn (daemon-only crash mid-compaction) ->
  //        new daemon isolates/stops the orphan runner in draining, resets `running=0, context_before=NULL`, and never mounts it as `Running`!
  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  const orphanKey = "chat:w17e3a-orphan-restart";
  const orphanThread = 704;
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-orph', ?, ?, ?, 1, ?)`)
    .run(orphanKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', ?, 'W17E3A Orphan Restart', ?)`)
    .run(orphanThread, `${orphanThread}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(orphanThread, orphanKey, now);
  // Seed an open turn with `declared = 'waiting'` and `wait_seconds = 60` to verify 1:1 `endCutOff`!
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, declared, wait_seconds, profile, thread) VALUES ('t-orphan-1', ?, 'turn', ?, 'waiting', 60, 'default', ?)`)
    .run(orphanKey, now - 5000, orphanThread);

  // Seed a session with `running=1`, `context_before=12345`, NO open turn, AND a LIVE surviving mock runner socket!
  const orphanCompactKey = "w17e3a-orphan-compact";
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, context_before, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-oc', ?, ?, ?, 1, 12345, ?)`)
    .run(orphanCompactKey, drive, drive, now, now, ws);
  const orphanRunnerProc = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(orphanRunnerProc);
  assert.ok(orphanRunnerProc.pid && orphanRunnerProc.pid > 1);
  const runnersDir = join(data, "run", "runners");
  mkdirSync(runnersDir, { recursive: true });
  const mockRid = `claude-${orphanCompactKey}`;
  const mockSock = join(runnersDir, `${mockRid}.sock`);
  let mockGotSignal = false;
  const mockRunnerSrv = createNetServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const ln of lines) {
        if (ln.includes("\"attach\"")) {
          sock.write(JSON.stringify({ type: "hello", id: mockRid, pid: orphanRunnerProc.pid, alive: true, outSize: 0, errSize: 0 }) + "\n");
        }
        if (ln.includes("\"signal\"") || ln.includes("TERM") || ln.includes("\"done\"")) {
          mockGotSignal = true;
          sock.end();
        }
      }
    });
  });
  servers.push(mockRunnerSrv);
  await new Promise<void>((r) => mockRunnerSrv.listen(mockSock, () => r()));
  writeFileSync(
    join(runnersDir, `${mockRid}.json`),
    JSON.stringify({ id: mockRid, runner: orphanRunnerProc.pid, pid: orphanRunnerProc.pid, pgid: orphanRunnerProc.pid, startedAt: Date.now(), socket: mockSock, cwd: drive }) + "\n",
  );

  // Step 7 exercises `fail_before_spawn` (nonexistent STILLFAIL_RUNNER + empty PATH) so retrying
  // `orphanKey` settles deterministically without spawning any runner or host `claude`.
  const wd2 = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: join(base, "nonexistent-stillfail-runner"),
    PATH: emptyBinDir,
  });
  await until("w17e3a daemon 2 ready after restart", () => wd2.messages.find((m) => m.ready === true));
  const meshAddr2 = await until("w17e3a daemon 2 mesh bound", () => wd2.meshAddr());
  const { conn: conn2, helloReply: hello2 } = await openAdminConn(epOwner, stationId, meshAddr2, jwtOwner);
  assert.equal(hello2?.ok, true, JSON.stringify(hello2));

  // Verify 1:1 `endCutOff` cleared `declared='waiting'` & `wait_seconds`, set `other: cut off by restart` + bound notice!
  const recoveredTurn = await until("endCutOff recovered t-orphan-1 with bound about notice", () => {
    const r = db.prepare(`SELECT outcome, detail, declared, wait_seconds, about_thread, about_n, about_ts FROM turns WHERE id = 't-orphan-1'`).get() as any;
    return r && r.outcome === "aborted" && r.about_n != null ? r : null;
  }, 8_000);
  assert.equal(recoveredTurn.outcome, "aborted");
  assert.equal(recoveredTurn.detail, "other: cut off by restart");
  assert.equal(recoveredTurn.declared, null, "endCutOff must clear declared='waiting' to NULL");
  assert.equal(recoveredTurn.wait_seconds, null, "endCutOff must clear wait_seconds to NULL");
  assert.equal(recoveredTurn.about_thread, orphanThread);
  assert.ok(recoveredTurn.about_n != null && typeof recoveredTurn.about_ts === "string" && recoveredTurn.about_ts.includes("."), `expected bound about notice: ${JSON.stringify(recoveredTurn)}`);
  const orphanSess = db.prepare(`SELECT running FROM sessions WHERE key = ?`).get(orphanKey) as any;
  assert.equal(orphanSess.running, 0, "recovered orphan session must reset running=0");
  // Verify retrying the real startup-recovered turn succeeds with 200 and posts a station failure notice!
  const retryRecovered = await adminCall(conn2, "POST", `/sessions/${encodeURIComponent(orphanKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: orphanThread, seq: recoveredTurn.about_n })));
  assert.equal(retryRecovered.status, 200, `retry on startup-recovered cutOffByRestart must be 200, got ${retryRecovered.status}: ${retryRecovered.body.toString()}`);
  const retryNotice = await until("sessions_actors wrote station failure notice for orphanKey retry", () => {
    const r = db.prepare(`SELECT n, ts, text FROM entries WHERE thread = ? AND n > ? AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(orphanThread, recoveredTurn.about_n) as { n: number; ts: string; text: string } | undefined;
    return r ?? null;
  }, 8_000);
  assert.ok(retryNotice.text.length > 0, "retry fail_before_spawn must post non-empty station failure notice");
  // Unconditional fail-before-spawn persistence assertion (zero `if` escape hatches!):
  // Failing in `node.open` before any runner spawns must NOT fabricate a turn row.
  const extraOrphanTurns = db.prepare(`SELECT id FROM turns WHERE session_key = ? AND id != 't-orphan-1'`).all(orphanKey) as any[];
  assert.equal(extraOrphanTurns.length, 0, `fail-before-spawn must not create an unstarted turn row, got ${JSON.stringify(extraOrphanTurns)}`);

  // Verify surviving orphan-compaction session resets `running=0, context_before=NULL` on startup!
  const orphanCompactSess = db.prepare(`SELECT running, context_before FROM sessions WHERE key = ?`).get(orphanCompactKey) as any;
  assert.equal(orphanCompactSess.running, 0, "orphaned compacting session with live runner must reset running=0 on startup");
  assert.equal(orphanCompactSess.context_before, null, "orphaned compacting session must clear context_before on startup");

  // Clean up Step 5's seeded `capKey` pending delivery so Step 8's `wd3` only drives `flowKey`.
  db.prepare(`UPDATE deliveries SET delivered_at = ? WHERE session = ? AND delivered_at IS NULL`).run(now, capKey);
  db.close();
  await conn2.close(0, "done");
  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());
  // Clean up Step 7's synthetic mock runner process & metadata before starting daemon 3 for Step 8.
  try { orphanRunnerProc.kill("SIGKILL"); } catch {}
  try { mockRunnerSrv.close(); } catch {}
  try { rmSync(join(runnersDir, `${mockRid}.json`), { force: true }); } catch {}
  try { rmSync(mockSock, { force: true }); } catch {}

  // 8. R5 P1-2: FULL real human-message -> deliveries settled -> runner fails -> POST /sessions/:key/retry returns 200!
  const mockBinDir = join(base, "mock-bin");
  mkdirSync(mockBinDir, { recursive: true });
  const mockClaudeLog = join(base, "mock-claude.log");
  const mockClaudePath = join(mockBinDir, "claude");
  writeFileSync(
    mockClaudePath,
    `#!/usr/bin/env bash
set -euo pipefail
COUNT_FILE="${join(base, "mock-claude.count")}"
while IFS= read -r LINE; do
  [ -z "$LINE" ] && continue
  N=0
  if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi
  N=$((N + 1))
  echo "$N" > "$COUNT_FILE"
  echo "call=$N line=$LINE" >> "${mockClaudeLog}"
  if [ "$N" -eq 1 ]; then
    echo '{"type":"result","is_error":true,"result":"model: synthetic transient 502"}'
  else
    echo '{"type":"result","is_error":true,"result":"model: synthetic retry 503"}'
  fi
done
`,
    { mode: 0o755 },
  );
  chmodSync(mockClaudePath, 0o755);

  const wd3 = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: runnerBin,
    PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
  });
  await until("w17e3a daemon 3 ready for real deliveries->retry flow", () => wd3.messages.find((m) => m.ready === true));
  const meshAddr3 = await until("w17e3a daemon 3 mesh bound", () => wd3.meshAddr());
  const { conn: conn3, helloReply: hello3 } = await openAdminConn(epOwner, stationId, meshAddr3, jwtOwner);
  assert.equal(hello3?.ok, true, JSON.stringify(hello3));

  const db3 = new DatabaseSync(join(data, "stillfail.db"));
  db3.exec("PRAGMA busy_timeout = 5000");
  const flowKey = "chat:w17e3a-real-flow";
  const flowThread = 705;
  const now3 = Date.now();
  db3.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-flow', ?, ?, ?, 0, ?)`)
    .run(flowKey, drive, drive, now3, now3, ws);
  db3.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', ?, 'W17E3A Real Flow', ?)`)
    .run(flowThread, `${flowThread}.000000`, now3);
  db3.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(flowThread, flowKey, now3);

  // Send a REAL human message via Admin/1 `POST /threads/:id/messages` (writes `deliveries` with `delivered_at = NULL`)!
  const sendMsg = await adminCall(
    conn3,
    "POST",
    `/threads/${flowThread}/messages`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "hello real flow" })),
  );
  assert.equal(sendMsg.status, 200, `POST /threads/${flowThread}/messages failed: ${sendMsg.status} ${sendMsg.body.toString()}`);

  // Wait for mock claude call 1 to receive the prompt, fail with `model: synthetic transient 502`, and settle `deliveries`!
  const failedTurn = await until("real human turn failed with bound about notice", () => {
    const r = db3.prepare(`SELECT id, outcome, detail, about_thread, about_n, about_ts FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get(flowKey) as any;
    return r && r.about_n != null ? r : null;
  }, 10_000);
  assert.equal(failedTurn.outcome, "failed", JSON.stringify(failedTurn));
  assert.ok(String(failedTurn.detail ?? "").includes("synthetic transient 502"), JSON.stringify(failedTurn));
  const failNotice1 = db3.prepare(`SELECT n, ts FROM entries WHERE thread = ? AND n = ? AND author_kind = 'station'`).get(flowThread, failedTurn.about_n) as any;
  assert.ok(failNotice1, `expected bound station notice for failedTurn: ${JSON.stringify(failedTurn)}`);
  assert.equal(failedTurn.about_thread, flowThread);
  assert.equal(failedTurn.about_n, failNotice1.n);
  assert.equal(failedTurn.about_ts, failNotice1.ts);
  const pendingAfterFail = db3.prepare(`SELECT COUNT(*) AS c FROM deliveries WHERE session = ? AND delivered_at IS NULL`).get(flowKey) as any;
  assert.equal(pendingAfterFail.c, 0, "R5 P1-2: deliveries up to turn watermark MUST be marked delivered once prompt is written to runner");

  // Now click retry (`POST /sessions/:key/retry`) -> MUST return 200 (NOT 409!), launch mock claude call 2,
  // create a real `kind='resume'` turn that fails with 503, and bind all 3 `about_*` fields unconditionally!
  const retryFlow = await adminCall(
    conn3,
    "POST",
    `/sessions/${encodeURIComponent(flowKey)}/retry`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ thread: failedTurn.about_thread, seq: failedTurn.about_n })),
  );
  assert.equal(retryFlow.status, 200, `retry after real human message failure must be 200, got ${retryFlow.status}: ${retryFlow.body.toString()}`);
  await until("mock claude received retry call 2", () => {
    try {
      return readFileSync(mockClaudeLog, "utf8").includes("call=2");
    } catch { return false; }
  }, 10_000);
  const failedResumeTurn = await until("retry created failed resume turn with bound about_*", () => {
    const r = db3.prepare(`SELECT id, kind, outcome, detail, about_thread, about_n, about_ts FROM turns WHERE session_key = ? AND id != ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get(flowKey, failedTurn.id) as any;
    return r && r.outcome === "failed" && r.about_n != null ? r : null;
  }, 10_000);
  const retryNotice2 = db3.prepare(`SELECT n, ts FROM entries WHERE thread = ? AND n = ? AND author_kind = 'station'`).get(flowThread, failedResumeTurn.about_n) as any;
  assert.ok(retryNotice2, `expected bound station notice for failedResumeTurn: ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.kind, "resume", `expected kind='resume', got ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.outcome, "failed", `expected outcome='failed', got ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.about_thread, flowThread);
  assert.equal(failedResumeTurn.about_n, retryNotice2.n);
  assert.equal(failedResumeTurn.about_ts, retryNotice2.ts);

  db3.close();
  await conn3.close(0, "done");
  wd3.sendCtrl({ op: "stop" });
  assert.equal(await wd3.waitExit(), 0, wd3.stderr());
});

test("W17F-1 real binary: inbound full-station Peer RPC describe (real version+load), task lifecycle, file.put/get, session.size/close & devices.list", { skip: "obsolete pion/station-main describe/arch contract (peer RPCs covered by pion/station-host/tests/e2e/ and pion-station-rig-e2e.test.ts)" }, async () => {
  const bin = resolvePionBinary();
  const mesh = resolveMeshAddon();
  const base = freshDir("w17f1");
  const data = join(base, "data");
  const drive = join(base, "drive");
  const appDir = join(base, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "12040\n");

  const stationSeed = randomBytes(32);
  const peerSeed = randomBytes(32);
  const epPeer = await mesh.bind({ secretKey: peerSeed, alpns: [PEER_ALPN, PEER_BYTES_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epPeer);
  const peerSockets = epPeer.sockets().filter((s: string) => s.startsWith("127.0.0.1:"));
  assert.ok(peerSockets.length > 0, "epPeer must have a loopback socket");
  const tellsPeer = startWholeInboundTellCollector(epPeer);
  const epTmp = await mesh.bind({ secretKey: stationSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = epTmp.id();
  await epTmp.close();

  const ws = "ws-w17f1-e2e";
  seedWholeDataDir(data, stationSeed, stationId, epPeer.id(), drive, ws, {}, "", peerSockets);

  const wd = startWholeDaemon(bin, data, {}, ["--app", appDir]);
  await until("w17f1 daemon ready", () => wd.messages.find((m) => m.ready === true));
  const addr = await until("w17f1 mesh bound", () => wd.meshAddr());

  // 1. `describe`: must return real version `"0.1.12040"` from `<app>/BUILD` and real non-empty `load`!
  const desc = (await peerRpc(epPeer, stationId, addr, ws, { method: "describe" })).result;
  assert.equal(desc.protocol, 1, JSON.stringify(desc));
  assert.equal(desc.version, "0.1.12040", `expected real version 0.1.12040, got ${JSON.stringify(desc)}`);
  assert.equal(desc.os, process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux");
  assert.ok(desc.arch === "x86_64" || desc.arch === "aarch64", `unexpected arch: ${desc.arch}`);
  assert.equal(desc.tasks, true);
  assert.ok(desc.load && typeof desc.load === "object", "describe must include load object");
  assert.ok(typeof desc.load.cpus === "number" && desc.load.cpus > 0, `expected load.cpus > 0: ${JSON.stringify(desc.load)}`);
  assert.ok(desc.load.memory?.totalBytes > 0, `expected load.memory.totalBytes > 0: ${JSON.stringify(desc.load)}`);
  assert.ok(desc.load.disk?.totalBytes > 0, `expected load.disk.totalBytes > 0: ${JSON.stringify(desc.load)}`);
  assert.ok(desc.load.running && typeof desc.load.running.remoteTasks === "number", JSON.stringify(desc.load));

  // 2. `devices.list`: seed SQLite `devices` table and verify workspace-scoped listing
  const db = new DatabaseSync(join(data, "stillfail.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, ws TEXT NOT NULL, body TEXT NOT NULL)`);
  db.prepare(`INSERT OR REPLACE INTO devices (id, ws, body) VALUES (?, ?, ?)`)
    .run("dev-w17f1-1", ws, JSON.stringify({ id: "dev-w17f1-1", name: "Office Board", kind: "tcp", target: "10.0.0.5:8080", ws, owner: "u1", owner_email: "u1@example.com", owner_name: "U1", at: 1 }));
  db.prepare(`INSERT OR REPLACE INTO devices (id, ws, body) VALUES (?, ?, ?)`)
    .run("dev-other-ws", "ws-other", JSON.stringify({ id: "dev-other-ws", name: "Other Board", kind: "tcp", target: "10.0.0.6:8080", ws: "ws-other", owner: "u2", owner_email: "u2@example.com", owner_name: "U2", at: 1 }));
  db.close();

  const devList = (await peerRpc(epPeer, stationId, addr, ws, { method: "devices.list" })).result;
  assert.ok(Array.isArray(devList.devices), JSON.stringify(devList));
  assert.equal(devList.devices.length, 1, JSON.stringify(devList));
  assert.equal(devList.devices[0].id, "dev-w17f1-1");
  assert.equal(devList.devices[0].name, "Office Board");

  // 3. Full remote task lifecycle: `task.prepare` -> `file.put` -> `task.start` -> `task.get` -> `task.log` -> `task.list` -> `task.gets` -> `task.files` -> `file.get` -> `task.collected` -> `session.size` -> `session.close`
  const sess = "sess-w17f1-e2e";
  const key = "task-w17f1-1";
  const prep = (await peerRpc(epPeer, stationId, addr, ws, {
    method: "task.prepare",
    session: sess,
    key,
    spec: {
      name: "w17f1-smoke",
      command: "cat input.txt > out.txt && echo w17f1-hello-log",
      back: ["out.txt"],
    },
  })).result;
  assert.equal(prep.prepared, true);
  assert.equal(prep.key, key);

  const inputPayload = Buffer.from("w17f1-artifact-body-42\n", "utf8");
  const putRes = (await peerRpc(
    epPeer,
    stationId,
    addr,
    ws,
    { method: "file.put", session: sess, key, path: "input.txt", offset: 0, size: inputPayload.length },
    inputPayload,
  )).result;
  assert.equal(putRes.bytes, inputPayload.length);

  const pushRef = "a".repeat(64);
  const started = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.start", session: sess, key, push: pushRef })).result;
  assert.equal(started.key, key);
  assert.equal(started.push, true, JSON.stringify(started));
  assert.ok(started.job && typeof started.job.id === "string", JSON.stringify(started));

  const doneGet = await until("w17f1 remote task exited", async () => {
    const g = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.get", session: sess, key })).result;
    return g?.job?.state === "exited" ? g : null;
  }, 10_000);
  assert.equal(doneGet.job.exitCode, 0, JSON.stringify(doneGet));
  assert.equal(doneGet.push, true, JSON.stringify(doneGet));

  // Verify the Pion station actively pushed `task.changed` back to `epPeer` via `#remote` `node.ask`
  // with full `{ method: "task.changed", workspace, ref }` payload (never `{}`).
  const pushedChange = await until("w17f1 outbound task.changed push to initiator peer", () =>
    tellsPeer.find((t) => t.request?.method === "task.changed" && t.request?.ref === pushRef),
    10_000,
  );
  assert.equal(pushedChange.workspace, ws, JSON.stringify(pushedChange));
  assert.equal(pushedChange.request.method, "task.changed", JSON.stringify(pushedChange));
  assert.equal(pushedChange.request.ref, pushRef, JSON.stringify(pushedChange));
  assert.equal(pushedChange.request.workspace, ws, JSON.stringify(pushedChange));

  const logRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.log", session: sess, key, lines: 20 })).result;
  assert.ok(String(logRes.log ?? "").includes("w17f1-hello-log"), `unexpected log: ${JSON.stringify(logRes)}`);

  // The job's own shell appends its output to the log and writes its exit file (`lasting_job_args`): output on both
  // streams, written across a pause before a non-zero exit, is all in the log once the task reads as ended.
  const exitKey = "task-w17f1-exit3";
  const exitPrep = (await peerRpc(epPeer, stationId, addr, ws, {
    method: "task.prepare",
    session: sess,
    key: exitKey,
    spec: { name: "w17f1-exit3", command: "echo g5-out-a; sleep 0.1; echo g5-err-b >&2; exit 3" },
  })).result;
  assert.equal(exitPrep.prepared, true, JSON.stringify(exitPrep));
  await peerRpc(epPeer, stationId, addr, ws, { method: "task.start", session: sess, key: exitKey });
  const exitDone = await until("w17f1 exit-3 task ended", async () => {
    const g = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.get", session: sess, key: exitKey })).result;
    return g?.job?.state === "exited" ? g : null;
  }, 10_000);
  assert.equal(exitDone.job.exitCode, 3, JSON.stringify(exitDone));
  const exitLog = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.log", session: sess, key: exitKey, lines: 20 })).result;
  assert.equal(exitLog.log, "g5-out-a\ng5-err-b\n", JSON.stringify(exitLog));
  assert.equal(readFileSync(join(data, "jobs/exit", exitDone.job.id), "utf8"), "3");

  const listRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.list", session: sess })).result;
  assert.ok(Array.isArray(listRes.tasks) && listRes.tasks.some((t: any) => t.key === key), JSON.stringify(listRes));

  const getsRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.gets", tasks: [{ session: sess, key }] })).result;
  assert.equal(getsRes.tasks?.length, 1, JSON.stringify(getsRes));
  assert.equal(getsRes.tasks[0]?.result?.key, key);
  assert.equal(getsRes.tasks[0]?.result?.push, true, JSON.stringify(getsRes));

  const filesRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.files", session: sess, key, paths: ["out.txt"] })).result;
  assert.equal(filesRes.files?.length, 1, JSON.stringify(filesRes));
  assert.equal(filesRes.files[0][0], "out.txt");

  const getFile = await peerRpc(epPeer, stationId, addr, ws, { method: "file.get", session: sess, key, path: "out.txt", offset: 0, whole: true });
  assert.equal(getFile.result.size, inputPayload.length, JSON.stringify(getFile.result));
  assert.equal(getFile.binary?.toString("utf8"), inputPayload.toString("utf8"));

  const collRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.collected", session: sess, key })).result;
  assert.equal(collRes.collected, true);

  // R2 B3: `describe.sandboxes` is empty and `task.prepare` rejects `sandbox`
  assert.deepEqual(desc.sandboxes, []);
  await assert.rejects(
    () => peerRpc(epPeer, stationId, addr, ws, {
      method: "task.prepare",
      session: sess,
      key: "sb-reject",
      sandbox: "l4es-1",
      spec: { name: "sb", command: "id" },
    }),
    /sandboxes are not supported/i,
  );

  // R2 B1 + B2: Mirrored task `task.files` -> `file.get("${base}/${p}")` (no double mirror prefix!) + `refuse_mirror_busy` + `task.clean`
  const mKey = "task-w17f1-mirror-1";
  const mPrep = (await peerRpc(epPeer, stationId, addr, ws, {
    method: "task.prepare",
    session: sess,
    key: mKey,
    spec: {
      name: "mirror-smoke",
      command: "mkdir -p out && echo mirror-ok-r2 > out/res.txt",
      dir: "repo-r2",
      back: ["out/res.txt"],
    },
  })).result;
  assert.equal(mPrep.prepared, true);
  const mBegin = (await peerRpc(epPeer, stationId, addr, ws, { method: "sync.begin", session: sess, key: mKey })).result;
  assert.ok(mBegin.id, JSON.stringify(mBegin));
  const mCommit = (await peerRpc(epPeer, stationId, addr, ws, {
    method: "sync.commit",
    session: sess,
    key: mKey,
    id: mBegin.id,
    set: [],
    remove: [],
    final: true,
  })).result;
  assert.equal(mCommit.synced, true);
  await peerRpc(epPeer, stationId, addr, ws, { method: "task.start", session: sess, key: mKey });
  await until("w17f1 mirror task exited", async () => {
    const g = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.get", session: sess, key: mKey })).result;
    return g?.job?.state === "exited" ? g : null;
  }, 10_000);
  const mFiles = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.files", session: sess, key: mKey, paths: ["out/res.txt"] })).result;
  assert.ok(typeof mFiles.base === "string" && mFiles.base.length > 0, JSON.stringify(mFiles));
  assert.equal(mFiles.files?.length, 1, JSON.stringify(mFiles));
  const mGet = await peerRpc(epPeer, stationId, addr, ws, {
    method: "file.get",
    session: sess,
    key: mKey,
    path: `${mFiles.base}/out/res.txt`,
    offset: 0,
    whole: true,
  });
  assert.equal(mGet.binary?.toString("utf8").trim(), "mirror-ok-r2");
  // B2: `task.clean` refused while uncollected, then succeeds after `task.collected`
  await assert.rejects(
    () => peerRpc(epPeer, stationId, addr, ws, { method: "task.clean", session: sess, mirror: mFiles.base }),
    /still bringing back|PendingRelease|cannot clean/i,
  );
  await peerRpc(epPeer, stationId, addr, ws, { method: "task.collected", session: sess, key: mKey });
  const mClean = (await peerRpc(epPeer, stationId, addr, ws, { method: "task.clean", session: sess, mirror: mFiles.base })).result;
  assert.equal(mClean.mirror, mFiles.base);
  assert.equal(mClean.removed, true);

  const sizeBefore = (await peerRpc(epPeer, stationId, addr, ws, { method: "session.size", session: sess })).result;
  assert.equal(sizeBefore.present, true, JSON.stringify(sizeBefore));
  assert.equal(sizeBefore.pending, false);
  assert.ok(sizeBefore.bytes >= inputPayload.length, JSON.stringify(sizeBefore));
  assert.equal(sizeBefore.complete, true);

  const closeRes = (await peerRpc(epPeer, stationId, addr, ws, { method: "session.close", session: sess })).result;
  assert.equal(closeRes.closed, true, JSON.stringify(closeRes));

  const sizeAfter = (await peerRpc(epPeer, stationId, addr, ws, { method: "session.size", session: sess })).result;
  assert.equal(sizeAfter.present, false, JSON.stringify(sizeAfter));

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17F-1b real binary: Pion station as initiator calls /mcp station_task via #remote -> epPeer", { skip: "obsolete pion/station-main fixture (covered by pion/station-host/tests/e2e/live-p5-3.test.ts)" }, async () => {
  const bin = resolvePionBinary();
  const mesh = resolveMeshAddon();
  const base = freshDir("w17f1b");
  const data = join(base, "data");
  const drive = join(base, "drive");
  const stationSeed = randomBytes(32);
  const peerSeed = randomBytes(32);
  const memberSeed = randomBytes(32);

  const epPeer = await mesh.bind({ secretKey: peerSeed, alpns: [PEER_ALPN, PEER_BYTES_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epMember = await mesh.bind({ secretKey: memberSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epPeer, epMember);
  const peerSockets = epPeer.sockets().filter((s: string) => s.startsWith("127.0.0.1:"));
  assert.ok(peerSockets.length > 0, "epPeer must have a loopback socket");

  const peerReceived = startWholeInboundTellCollector(epPeer, (msg) => {
    if (msg.request?.method === "task.prepare") {
      return { result: { prepared: true, key: msg.request.key } };
    }
    return { result: { ok: true } };
  });

  const epTmp = await mesh.bind({ secretKey: stationSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = epTmp.id();
  await epTmp.close();

  const ws = "ws-w17f1b-e2e";
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  seedWholeDataDir(data, stationSeed, stationId, epPeer.id(), drive, ws, grantKeys, "", peerSockets);

  const wd = startWholeDaemon(bin, data);
  await until("w17f1b daemon ready", () => wd.messages.find((m) => m.ready === true));
  const mcpMsg = await until("w17f1b mcp port", () => wd.messages.find((m) => m.serving === "mcp" && Number(m.port) > 0));
  const mcpPort = Number(mcpMsg.port);
  const meshAddr = await until("w17f1b mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epMember.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epMember, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const sessResp = await adminCall(
    conn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ title: "W17F1B Initiator E2E", runtime: "claude" })),
  );
  assert.equal(sessResp.status, 200, `POST /sessions failed: ${sessResp.body.toString()}`);
  const sessJson = JSON.parse(sessResp.body.toString());
  const sessionKey = String(sessJson.key ?? sessJson.session ?? "");
  assert.ok(sessionKey.length > 0, `missing session key: ${sessResp.body.toString()}`);

  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokenRow = db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string } | undefined;
  db.close();
  assert.ok(tokenRow?.token, "missing session MCP token");

  // Call `/mcp` `station_task` naming `peer-station` by display name: exercises
  // `handle_deferred_mcp_tool` -> `b.remote.tool(tool, sess_key, args)` -> `store.getSession`
  // -> `node.cloudState` -> `node.ask("", { method: "peers" })` -> `node.ask(epPeer.id(), { method: "task.prepare", ... })`.
  const mcpRes = await httpCall(
    mcpPort,
    "POST",
    "/mcp",
    {
      "content-type": "application/json",
      authorization: `Bearer ${tokenRow.token}`,
    },
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "station_task",
        arguments: {
          station: "peer-station",
          action: "prepare",
          key: "init-task-1",
          name: "init-smoke",
          command: "echo init-ok",
        },
      },
    }),
  );
  assert.equal(mcpRes.status, 200, `MCP station_task HTTP ${mcpRes.status}: ${mcpRes.body.toString()}`);
  const mcpParsed = JSON.parse(mcpRes.body.toString());
  assert.notEqual(mcpParsed.result?.isError, true, `MCP station_task returned error: ${mcpRes.body.toString()}`);
  const toolOut = JSON.parse(String(mcpParsed.result?.content?.[0]?.text ?? "{}"));
  assert.equal(toolOut.prepared, true, JSON.stringify(toolOut));
  assert.equal(toolOut.key, "init-task-1", JSON.stringify(toolOut));

  const sentPrepare = peerReceived.find((m) => m.request?.method === "task.prepare" && m.request?.key === "init-task-1");
  assert.ok(sentPrepare, `epPeer must receive outbound task.prepare; got: ${JSON.stringify(peerReceived)}`);
  assert.equal(sentPrepare.workspace, ws, JSON.stringify(sentPrepare));
  assert.equal(sentPrepare.request.session, sessionKey, JSON.stringify(sentPrepare));
  assert.equal(sentPrepare.request.spec?.command, "echo init-ok", JSON.stringify(sentPrepare));

  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17F-2: real-binary inbound peer RPCs (session.*, search.query, skill.read, memory.*, vault.*, connect.*, comma.*, login.*)", { skip: "obsolete pion/station-main peer RPC error contract (covered by pion/station-host/tests/e2e/)" }, async () => {
  const addon = resolveMeshAddon();
  const data = freshDir("w17f2-data");
  const drive = freshDir("w17f2-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_HTTP_ALPN, ADMIN_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerEp);
  const ws = "ws-w17f2";
  seedWholeDataDir(data, stSeed, stationId, peerEp.id(), drive, ws);

  // Seed agent memory & skill files on disk before boot
  const skillDir = join(data, "agent", "skills", "e2e-skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "# E2E Skill\nNeedle w17f2_e2e_needle\n", { mode: 0o644 });
  writeFileSync(join(skillDir, "ref.md"), "# Reference\nExtra ref content\n", { mode: 0o644 });
  writeFileSync(join(skillDir, "private.key"), "secret-do-not-sync\n", { mode: 0o600 });
  const outsideSecret = join(data, "outside-secret.md");
  writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_SKILL\n", { mode: 0o644 });
  symlinkSync(outsideSecret, join(skillDir, "escape.md"));
  writeFileSync(join(data, "agent", "MEMORY.md"), "- E2E memory rule w17f2_e2e_needle\n", { mode: 0o644 });

  const wd = startWholeDaemon(bin, data);
  await until("w17f2 daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17f2 daemon mesh bound", () => wd.meshAddr());

  // 1. `session.create` (idempotent by key) + explicit rejection of unported `session.create.preset`
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "session.create.preset", session: "leader-sess-1", key: "w17f2-preset", preset: "coder" }),
    /preset|not supported/i,
  );
  const created = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.create",
    session: "leader-sess-1",
    key: "w17f2-k1",
    runtime: "claude",
    model: "claude-opus-5-5",
    title: "W17F2 Peer Chat",
    prompt: "Initial prompt w17f2_e2e_needle",
    led: true,
  });
  const childKey = String(created.result?.session ?? "");
  const createdThread = String(created.result?.thread ?? "");
  assert.match(childKey, /^chat:c-[0-9a-f]{10}$/, `expected chat:c-<10hex> session, got ${JSON.stringify(created.result)}`);
  assert.match(createdThread, /^CHAT\/\d+\.\d{6}$/, `expected CHAT/<sec>.<usec> thread, got ${JSON.stringify(created.result)}`);
  assert.equal(created.result?.said, true);

  // 2. `session.list`
  const listed = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.list",
    args: { query: "W17F2" },
  });
  assert.equal(listed.result?.filtered, true);
  assert.ok(String(listed.result?.text ?? "").includes("W17F2 Peer Chat"), JSON.stringify(listed.result));

  // 3. `session.message`:
  //    - spoofed `opened: true` from a non-parent session degrades cleanly to an ordinary letter
  //      in `letters` + `letter_deliveries` and NEVER writes into `entries` (1:1 with TS `messages.ts:179`)
  //    - non-opened letter writes atomically into `letters` + `letter_deliveries` (NOT `entries`)
  //    - genuine `opened: true` from `leader-sess-1` (verified via `opened_chats`) writes into `entries`
  const spoofedRes = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.message",
    to: childKey,
    session: "impostor-sess",
    text: "Spoofed opened message",
    opened: true,
  });
  assert.equal(spoofedRes.result?.thread, createdThread);
  const sentLetter = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.message",
    to: childKey,
    session: "peer-colleague-1",
    text: "Peer letter via letters table",
    from: { title: "Colleague Chat" },
  });
  assert.equal(sentLetter.result?.thread, createdThread);
  const sentOpened = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.message",
    to: childKey,
    session: "leader-sess-1",
    text: "Follow-up message from leader",
    opened: true,
    from: { title: "Leader Chat" },
  });
  assert.equal(sentOpened.result?.thread, createdThread);
  // Verify `sessions.profile` is NOT hardcoded to "default", `opened_chats` records `(parent_station, parent, led=1)`,
  // and `letters` + `letter_deliveries` received both the degraded spoofed `opened: true` and the non-opened letter
  const dbCheck = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true });
  const createdSessionRow = dbCheck.prepare("SELECT profile FROM sessions WHERE key = ?").get(childKey) as { profile?: string } | undefined;
  assert.notEqual(createdSessionRow?.profile, "default", `session.create must never hardcode profile='default', got ${JSON.stringify(createdSessionRow)}`);
  const openedRow = dbCheck.prepare("SELECT child_station, child, parent_station, parent, key, led FROM opened_chats WHERE child_station = '' AND child = ?").get(childKey) as
    | { child_station?: string; child?: string; parent_station?: string; parent?: string; key?: string; led?: number | null }
    | undefined;
  assert.equal(openedRow?.child, childKey, `opened_chats row missing: ${JSON.stringify(openedRow)}`);
  assert.equal(openedRow?.parent_station, peerEp.id());
  assert.equal(openedRow?.parent, "leader-sess-1");
  assert.equal(openedRow?.key, "w17f2-k1");
  assert.equal(openedRow?.led, 1);
  const spoofedLetterRow = dbCheck.prepare("SELECT thread, n, text FROM letters WHERE text LIKE ?").get("%Spoofed opened message%") as { thread?: number; n?: number; text?: string } | undefined;
  const spoofedDeliveryRow = spoofedLetterRow ? dbCheck.prepare("SELECT session FROM letter_deliveries WHERE thread = ? AND n = ?").get(spoofedLetterRow.thread!, spoofedLetterRow.n!) as { session?: string } | undefined : undefined;
  const spoofedEntryRow = dbCheck.prepare("SELECT text FROM entries WHERE text LIKE ?").get("%Spoofed opened message%") as { text?: string } | undefined;
  const letterRow = dbCheck.prepare("SELECT thread, n, ts, text FROM letters WHERE text LIKE ?").get("%Peer letter via letters table%") as { thread?: number; n?: number; ts?: string; text?: string } | undefined;
  const deliveryRow = letterRow ? dbCheck.prepare("SELECT session FROM letter_deliveries WHERE thread = ? AND n = ?").get(letterRow.thread!, letterRow.n!) as { session?: string } | undefined : undefined;
  const wrongEntryRow = dbCheck.prepare("SELECT text FROM entries WHERE text LIKE ?").get("%Peer letter via letters table%") as { text?: string } | undefined;
  const genuineOpenedRow = dbCheck.prepare("SELECT text FROM entries WHERE text LIKE ?").get("%Follow-up message from leader%") as { text?: string } | undefined;
  dbCheck.close();
  assert.ok(spoofedLetterRow?.text?.includes("Spoofed opened message"), "spoofed opened:true must degrade into letters table");
  assert.match(String(spoofedLetterRow?.text ?? ""), /^From impostor-sess:/, `spoofed opened:true must degrade to ordinary letter header: ${spoofedLetterRow?.text}`);
  assert.equal(spoofedDeliveryRow?.session, childKey, "spoofed opened:true degraded letter must insert into letter_deliveries");
  assert.equal(spoofedEntryRow, undefined, "spoofed opened:true must NEVER insert into entries table");
  assert.ok(letterRow?.text?.includes("Peer letter via letters table"), "non-opened session.message must insert into letters table");
  assert.ok(/^\d+\.\d{6}$/.test(String(letterRow?.ts ?? "")), `letters.ts must be 6-digit zero-padded: ${letterRow?.ts}`);
  assert.equal(deliveryRow?.session, childKey, "non-opened session.message must insert into letter_deliveries");
  assert.equal(wrongEntryRow, undefined, "non-opened session.message must NOT insert into entries table");
  assert.ok(genuineOpenedRow?.text?.includes("Follow-up message from leader"), "genuine opener opened:true must insert into entries table");
  assert.match(String(genuineOpenedRow?.text ?? ""), /^Led by Leader Chat:/, `genuine opener opened:true must carry Led by header: ${genuineOpenedRow?.text}`);

  // 4. `session.read` (`chat_read`)
  const readRes = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.read",
    tool: "chat_read",
    args: { chat: childKey },
  });
  const readText = String(readRes.result?.text ?? "");
  assert.ok(readText.includes("Initial prompt w17f2_e2e_needle"), readText);
  assert.ok(readText.includes("Follow-up message from leader"), readText);

  // 5. `session.configure`
  const cfgRes = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "session.configure",
    chat: childKey,
    change: { model: "gemini-4-neon", effort: "high", speed: "fast" },
    project: "Monoid",
  });
  assert.ok(String(cfgRes.result?.text ?? "").includes("gemini-4-neon"), JSON.stringify(cfgRes.result));

  // 6. `search.query`
  const searchRes = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "search.query",
    query: "w17f2_e2e_needle",
    limit: 5,
  });
  const searchJson = JSON.stringify(searchRes.result);
  assert.ok(searchJson.includes('"kind":"message"'), searchJson);
  assert.ok(searchJson.includes('"kind":"skill"'), searchJson);
  assert.ok(searchJson.includes('"kind":"memory"'), searchJson);

  // 7. `skill.read` + path traversal & symlink escape rejection
  const skRes = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "skill.read",
    name: "e2e-skill",
    file: "ref.md",
  });
  assert.ok(String(skRes.result?.text ?? "").includes("Extra ref content"), JSON.stringify(skRes.result));
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "skill.read", name: "e2e-skill", file: "../MEMORY.md" }),
    /Markdown|invalid/i,
  );
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "skill.read", name: "e2e-skill", file: "escape.md" }),
    /No skill|not found|no such|symlink|refused/i,
  );

  // 8. `memory.get` (excludes 0600 private.key, and stores blobs in Node-compatible `share/memory/blobs/<hash>`)
  const memRes = await peerRpc(peerEp, stationId, meshAddr, ws, { method: "memory.get" });
  const memJson = JSON.stringify(memRes.result);
  assert.ok(memJson.includes("MEMORY.md"), memJson);
  assert.ok(memJson.includes("skills/e2e-skill/SKILL.md"), memJson);
  assert.equal(memJson.includes("private.key"), false, "0600 file must not sync");
  const memHash = (memRes.result?.files as Record<string, { hash?: string }> | undefined)?.["MEMORY.md"]?.hash ?? "";
  assert.ok(memHash.length === 64 && existsSync(join(data, "share", "memory", "blobs", memHash)), `expected Node-compatible share/memory/blobs/${memHash}`);

  // 9. `vault.*`, `connect.*`, `outflow.read` (`readops_usage`), `login.call` (zero fake success checks)
  const vCap = await peerRpc(peerEp, stationId, meshAddr, ws, { method: "vault.capabilities" });
  assert.equal(vCap.result?.timeouts, true);
  // Unsupported vault.run delivery mode (`file`) must error explicitly
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, {
      method: "vault.run",
      id: "x_01ABCDEFGHJKLMNPQRSTVWXYZ0",
      session: "leader-sess-1",
      command: "echo hi",
      mode: "file",
      grant: "g-1",
      secret: { kind: "token", name: "s", fields: { value: "secret123" } },
    }),
    /not supported/i,
  );
  const cHolds = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "connect.holds",
    connect: { id: "c-none", origin: stationId },
  });
  assert.equal(cHolds.result?.holds, false);
  const cBots = await peerRpc(peerEp, stationId, meshAddr, ws, { method: "connect.bots", bots: ["U12345"] });
  assert.equal(cBots.result?.ok, true);
  // `connect.take` must explicitly error (never fake `{ok: true}`)
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, {
      method: "connect.take",
      connect: { id: "slack-1", origin: stationId },
      entry: { kind: "slack", workspace: ws },
    }),
    /not supported/i,
  );
  // `outflow.read` delegates to real `readops_usage` (`outflowMessages` returns real messages; `outflowChats` returns real index-pending error)
  const dbTid = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true });
  const threadRow = dbTid.prepare("SELECT id FROM threads WHERE home = ?").get(childKey) as { id?: number } | undefined;
  dbTid.close();
  assert.ok(typeof threadRow?.id === "number" && threadRow.id > 0, "created chat thread id");
  const outMsgs = await peerRpc(peerEp, stationId, meshAddr, ws, {
    method: "outflow.read",
    op: "outflowMessages",
    args: { thread: threadRow!.id, after: 0, limit: 20 },
  });
  const outMsgsText = outMsgs.binary ? outMsgs.binary.toString("utf8") : JSON.stringify(outMsgs.result ?? {});
  assert.ok(outMsgsText.includes("Follow-up message from leader"), `outflowMessages must return real thread messages: ${outMsgsText}`);
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "outflow.read", op: "outflowChats", args: { limit: 10 } }),
    /outflow chat order is still being prepared/i,
  );
  // `login.call` without `command` or `id` must error (zero fake "Active logins: N")
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "login.call", session: "leader-sess-1", args: { action: "status" } }),
    /command/i,
  );
  // `login.told` without a matching remote login for `(peer, ws, session)` MUST be rejected (no arbitrary session injection!)
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "login.told", session: childKey, login: "fake-login-id", text: "injected" }),
    /no matching remote login/i,
  );

  // 10. `session.archive` + verify archived chat refuses new messages
  const archRes = await peerRpc(peerEp, stationId, meshAddr, ws, { method: "session.archive", chat: childKey });
  assert.ok(String(archRes.result?.text ?? "").includes("Archived"), JSON.stringify(archRes.result));
  await assert.rejects(
    () => peerRpc(peerEp, stationId, meshAddr, ws, { method: "session.message", to: childKey, session: "leader-sess-1", text: "after archive" }),
    /archived/i,
  );

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("Wave 17E-4D: real binary E2E for detached updates.install/wait/rollback, non-blocking copies.restore + real restart DB import, and member xshare.hosts.put (0600)", { skip: "obsolete pion/station-main /updates/install route contract (covered by pion/station-host/tests/e2e/)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = mkdtempSync(join(tmpdir(), "sf-w17e4d-e2e-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  const appDir = join(base, "app");
  mkdirSync(drive, { recursive: true });
  mkdirSync(join(appDir, "bin"), { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "50000\n");
  writeFileSync(join(appDir, "CHANNEL"), "beta\n");

  const installRecord = join(base, "installer-invocations.jsonl");
  // Non-executable (0644) bundled installer script to prove `/bin/sh` runs the copied `<data>/run/install.sh`!
  const installScript = `#!/bin/sh
echo "HOME=\${HOME:-}|ARCHIVE=\${STILLFAIL_ARCHIVE:-}|SHA=\${STILLFAIL_RELEASE_SHA256:-}|CH=\${STILLFAIL_CHANNEL:-}|CUSTOM=\${W17E4D_INHERITED:-}" >> "${installRecord}"
exit 0
`;
  writeFileSync(join(appDir, "bin", "install.en.sh"), installScript, { mode: 0o644 });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);
  const epMember = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epMember);

  const ws = "ws-w17e4d";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  // Prepare Ed25519 release signing key + signed feed with forward (99999) + earlier rollback (49999)
  const relKey = generateKeyPairSync("ed25519");
  const relPubDer = relKey.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const relPubRaw = relPubDer.subarray(relPubDer.length - 32);
  const relPubB64 = relPubRaw.toString("base64");
  const relKeyId = createHash("sha256").update(relPubRaw).digest("hex").slice(0, 16);

  const archivePayload = Buffer.from("STILLFAIL-W17E4D-ROLLBACK-ARCHIVE-PAYLOAD-1234567890");
  const archiveSha = createHash("sha256").update(archivePayload).digest("hex");
  const nodeSha = "0".repeat(64);
  const plat = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const signRelease = (ver: string, build: number) => {
    const obj = {
      kind: "stillfail-station-release",
      version: ver,
      build,
      commit: "abcdef1234567",
      node: "22.0.0",
      builds: { [plat]: { sha256: archiveSha, size: archivePayload.length, nodeSha256: nodeSha } },
    };
    const words = Buffer.from(JSON.stringify(obj), "utf8");
    const sig = cryptoSign(null, words, relKey.privateKey);
    return { release: words.toString("base64"), signature: sig.toString("base64"), key: relKeyId };
  };
  const signedFeed = JSON.stringify({
    ...signRelease("0.1.99999", 99999),
    earlier: [signRelease("0.1.49999", 49999)],
  });

  // Prepare SFB1-encrypted S3 backup fixture with a valid replica batch that `builders_replica::take_back` imports!
  const encKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const encKey = Buffer.from(encKeyHex, "hex");
  const lostOrigin = "a".repeat(64);
  const gen = "m1a2b3c4-1234abcd";
  const batchName = "0000000001-0000000001-deadbeef.ndjson.zst";
  const wt = createHmac("sha256", encKey).update(`ws:${ws}`).digest("hex").slice(0, 32);
  const ot = createHmac("sha256", encKey).update(`origin:${lostOrigin}`).digest("hex").slice(0, 32);
  const batchLine = JSON.stringify({ v: 1 }) + "\n" + JSON.stringify({
    r: "threads",
    row: {
      id: 77,
      surface: "stillfail",
      channel: "CHAT",
      thread_ts: "1700000000.000077",
      title: "Restored W17E4D Thread",
      created_at: 1700000000000,
    },
  }) + "\n";
  const batchBytes = zstdCompressSync(Buffer.from(batchLine, "utf8"));
  const fileBytes = Buffer.from("restored-attachment-bytes", "utf8");
  const fileHash = createHash("sha256").update(fileBytes).digest("hex");
  const ft = createHmac("sha256", encKey).update(`file:${fileHash}`).digest("hex");
  const headObj = {
    v: 1,
    origin: lostOrigin,
    workspace: ws,
    gen,
    name: "LostBox",
    dataDir: data,
    made: 1700000000000,
    to: 1,
    batches: [batchName],
    files: { [fileHash]: fileBytes.length },
    partial: false,
    chats: 1,
    messages: 0,
    bytes: fileBytes.length,
    runs: [],
  };
  const headEnc = sfb1Seal(encKey, { ws, origin: ot, logicalPath: `head/${gen}` }, Buffer.from(JSON.stringify(headObj), "utf8"));
  const batchEnc = sfb1Seal(encKey, { ws, origin: lostOrigin, logicalPath: `log/${gen}/${batchName}` }, batchBytes);
  const fileEnc = sfb1Seal(encKey, { ws, origin: lostOrigin, logicalPath: `files/${fileHash}` }, fileBytes);

  const s3Objects = new Map<string, Buffer>([
    [`/bkt/${wt}/${ot}/head/${gen}.enc`, Buffer.from(headEnc)],
    [`/bkt/${wt}/${ot}/log/${gen}/${batchName}.enc`, Buffer.from(batchEnc)],
    [`/bkt/${wt}/${ot}/files/${ft}.enc`, Buffer.from(fileEnc)],
  ]);

  let feedHits = 0;
  let archiveHits = 0;
  let s3HeadHits = 0;
  const mockSrv = createHttpServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/releases/station-beta.json" || u === "/releases/station.json") {
      feedHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(signedFeed);
      return;
    }
    if (u.startsWith("/releases/") && (u.endsWith(".tar.gz") || u.endsWith(".zip"))) {
      archiveHits++;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(archivePayload.length) });
      res.end(archivePayload);
      return;
    }
    const obj = s3Objects.get(u);
    if (obj !== undefined) {
      if (u.includes("/head/")) {
        s3HeadHits++;
        // Deliberate 600ms delay to verify `POST /copies/restore` returns 202 immediately & never blocks `GET /status`
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(obj.length) });
          res.end(obj);
        }, 600);
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(obj.length) });
      res.end(obj);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => mockSrv.listen(0, "127.0.0.1", () => resolve()));
  servers.push(mockSrv);
  const mockPort = (mockSrv.address() as { port: number }).port;
  const mockOrigin = `http://127.0.0.1:${mockPort}`;

  const cfgPath = join(data, "config.json");
  const cfgRaw = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
  cfgRaw.updateChannel = "beta";
  cfgRaw.autoUpdate = true;
  cfgRaw.backup = {
    s3: [
      {
        id: "r2",
        name: "Mock R2",
        endpoint: mockOrigin,
        region: "auto",
        bucket: "bkt",
        prefix: "",
        forcePathStyle: true,
        accessKeyId: "AKIA_W17E4D",
        secretAccessKey: "SECRET_W17E4D",
        encryptionKey: encKeyHex,
      },
    ],
  };
  writeFileSync(cfgPath, JSON.stringify(cfgRaw, null, 2));

  const wd = startWholeDaemon(
    bin,
    data,
    {
      STILLFAIL_RELEASE_URL: mockOrigin,
      STILLFAIL_RELEASE_KEYS: relPubB64,
      W17E4D_INHERITED: "yes-42",
    },
    ["--app", appDir],
  );
  await until("w17e4d daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e4d mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // 1. Missing localized installer (`zh` when only `install.en.sh` exists) refused 400 BEFORE any feed download
  const noInst = await adminCall(
    conn,
    "POST",
    "/updates",
    { "content-type": "application/json", "accept-language": "zh" },
    Buffer.from(JSON.stringify({ id: "station" })),
  );
  assert.equal(noInst.status, 400, `missing installer expected 400, got ${noInst.status}`);
  assert.equal(feedHits, 0, "missing installer MUST refuse before fetching release feed");

  // 2. Forward `updates.install` copies `<app>/bin/install.en.sh` -> `<data>/run/install.sh` and runs detached with full env
  const fwdResp = await adminCall(
    conn,
    "POST",
    "/updates",
    { "content-type": "application/json", "idempotency-key": "w17e4d-fwd-1" },
    Buffer.from(JSON.stringify({ id: "station" })),
  );
  assert.equal(fwdResp.status, 200, `forward POST /updates failed: ${fwdResp.body.toString()}`);
  await until("detached installer wrote record and update.exit", () => existsSync(installRecord) && existsSync(join(data, "run", "update.exit")));
  assert.equal(existsSync(join(data, "run", "install.sh")), true, "installer must be copied to run/install.sh");
  assert.equal(readFileSync(join(data, "run", "update.exit"), "utf8").trim(), "0");
  const fwdLine = readFileSync(installRecord, "utf8").trim();
  assert.ok(fwdLine.includes("CUSTOM=yes-42"), `installer must inherit full env: ${fwdLine}`);
  assert.ok(fwdLine.includes(`SHA=${archiveSha}`), `installer missing release sha: ${fwdLine}`);
  assert.ok(fwdLine.includes("ARCHIVE=|"), `forward update should not pass stale STILLFAIL_ARCHIVE: ${fwdLine}`);
  // Wait for `on_tick` to observe `update.exit` and clear `updating`
  await until("update.started cleared after exit", () => !existsSync(join(data, "run", "update.started")));

  // 3. Rollback `updates.install` (`to: "0.1.49999"`) persists `holdAuto`, downloads to `*/stillfail-handed.*/stillfail.tar.gz`
  const rbResp = await adminCall(
    conn,
    "POST",
    "/updates",
    { "content-type": "application/json", "idempotency-key": "w17e4d-rb-1" },
    Buffer.from(JSON.stringify({ id: "station", to: "0.1.49999" })),
  );
  assert.equal(rbResp.status, 200, `rollback POST /updates failed: ${rbResp.body.toString()}`);
  await until("rollback installer invoked", () => readFileSync(installRecord, "utf8").trim().split("\n").length >= 2);
  const rbLines = readFileSync(installRecord, "utf8").trim().split("\n");
  const rbLine = rbLines[rbLines.length - 1]!;
  assert.ok(/ARCHIVE=.*\/stillfail-handed\.[^/|]+\/stillfail\.tar\.gz\|/.test(rbLine), `rollback STILLFAIL_ARCHIVE must match stillfail-handed contract: ${rbLine}`);
  assert.ok(archiveHits >= 1, "rollback must download archive");
  const cfgAfterRb = JSON.parse(readFileSync(cfgPath, "utf8"));
  assert.equal(cfgAfterRb.autoUpdate, false, "rollback must disable autoUpdate (holdAuto)");
  assert.equal(cfgAfterRb.autoUpdateAfter, "0.1.50000", "rollback must persist autoUpdateAfter");
  await until("rollback update.started cleared", () => !existsSync(join(data, "run", "update.started")));

  // 3b. `POST /updates/auto` with `{ enabled: false }` clears `autoUpdateAfter` (1:1 Node `updates.ts:865`)
  const autoOff = await adminCall(
    conn,
    "POST",
    "/updates/auto",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ enabled: false })),
  );
  assert.equal(autoOff.status, 200, `POST /updates/auto failed: ${autoOff.body.toString()}`);
  const cfgAfterAutoOff = JSON.parse(readFileSync(cfgPath, "utf8"));
  assert.equal(cfgAfterAutoOff.autoUpdateAfter, undefined, "updates.auto(false) must clear autoUpdateAfter");

  // 4. `updates.wait` roundtrip
  const waitSet = await adminCall(
    conn,
    "POST",
    "/updates/wait",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ wait: ["#9200", "FB-42"] })),
  );
  assert.equal(waitSet.status, 200, `POST /updates/wait failed: ${waitSet.body.toString()}`);
  assert.ok(waitSet.body.toString().includes("#9200"), `updates.wait view missing #9200: ${waitSet.body.toString()}`);

  // 4b. Remote peer keeper `copies.restore` (`from.station != self`) MUST synchronously return honest 501 (never 202 + fake offline)
  const peerRest = await adminCall(
    conn,
    "POST",
    "/copies/restore",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ station: lostOrigin, gen, from: { station: "b".repeat(64) } })),
  );
  assert.equal(peerRest.status, 501, `remote peer keeper restore must return synchronous 501, got ${peerRest.status}: ${peerRest.body.toString()}`);

  // 5. `copies.restore`: immediate 202 + non-blocking concurrent GET /status 200 + `GET /overview` projects `copies.restoring` + atomic `0600` `ready.json`
  const t0 = Date.now();
  const restResp = await adminCall(
    conn,
    "POST",
    "/copies/restore",
    { "content-type": "application/json", "idempotency-key": "w17e4d-rest-1" },
    Buffer.from(JSON.stringify({ station: lostOrigin, gen, from: { s3: "r2" } })),
  );
  const restElapsed = Date.now() - t0;
  assert.equal(restResp.status, 202, `POST /copies/restore expected 202, got ${restResp.status}: ${restResp.body.toString()}`);
  assert.equal(JSON.parse(restResp.body.toString("utf8")).restoring, true);
  assert.ok(restElapsed < 400, `POST /copies/restore blocked on 600ms S3 head! elapsed=${restElapsed}ms`);

  const tStatus = Date.now();
  const stResp = await adminCall(conn, "GET", "/status");
  assert.equal(stResp.status, 200, `concurrent GET /status failed: ${stResp.body.toString()}`);
  assert.ok(Date.now() - tStatus < 400, "concurrent GET /status was blocked by copies.restore!");

  const ovDuring = await adminCall(conn, "GET", "/overview");
  assert.equal(ovDuring.status, 200);
  const ovDuringJson = JSON.parse(ovDuring.body.toString("utf8"));
  assert.equal(ovDuringJson.copies?.restoring?.origin, lostOrigin, `overview must project copies.restoring: ${ovDuring.body.toString()}`);

  const readyPath = join(data, "restore", "ready.json");
  await until("restore/ready.json written", () => existsSync(readyPath));
  const readyJson = JSON.parse(readFileSync(readyPath, "utf8"));
  assert.equal(readyJson.origin, lostOrigin);
  assert.equal(readyJson.workspace, ws);
  assert.equal(readyJson.gen, gen);
  assert.equal(readyJson.from, "s3:r2");
  assert.equal(statSync(readyPath).mode & 0o777, 0o600);
  assert.ok(s3HeadHits >= 1, "S3 head was not fetched");

  // 6. `xshare.hosts.put` allowed for ordinary workspace MEMBER (1:1 Node), atomic 0600, fail-closed on corrupt state.json
  const jwtMember = signMemberJwt({ ws, device: epMember.id(), sub: "u-member", email: "member@example.com", name: "Member", role: "member" });
  const { conn: memConn, helloReply: memHello } = await openAdminConn(epMember, stationId, meshAddr, jwtMember);
  assert.equal(memHello?.ok, true, JSON.stringify(memHello));

  const xBad = await adminCall(
    memConn,
    "PUT",
    "/xshare/hosts",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ workspace: ws, name: "Self", station: "st-x" })),
  );
  assert.equal(xBad.status, 400, `self-workspace PUT /xshare/hosts expected 400, got ${xBad.status}`);

  const xOk = await adminCall(
    memConn,
    "PUT",
    "/xshare/hosts",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ workspace: "ws-partner", name: "Partner WS", station: "st-partner", stationName: "Partner Box" })),
  );
  assert.equal(xOk.status, 200, `member PUT /xshare/hosts failed: ${xOk.body.toString()}`);
  assert.equal(JSON.parse(xOk.body.toString("utf8")).ok, true);
  const xStatePath = join(data, "xshare", "state.json");
  assert.equal(statSync(xStatePath).mode & 0o777, 0o600);
  const xState = JSON.parse(readFileSync(xStatePath, "utf8"));
  assert.equal(xState.hosts?.[`${ws}/st-partner`]?.workspace, "ws-partner");

  await memConn.close(0, "done");
  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  // 7. Restart a fresh `stillfail-station-pion` on the same `<data>` dir to verify `before_store`
  //    actually consumes `<data>/restore/ready.json` and imports the restored copy into `stillfail.db`!
  const wd2 = startWholeDaemon(bin, data, {}, ["--app", appDir]);
  await until("w17e4d restarted daemon ready", () => wd2.messages.find((m) => m.ready === true));
  assert.equal(existsSync(readyPath), false, "before_store must consume restore/ready.json on restart");
  assert.equal(existsSync(join(data, "replica", "restored.json")), true, "before_store must write replica/restored.json");
  const restoredJson = JSON.parse(readFileSync(join(data, "replica", "restored.json"), "utf8"));
  assert.equal(restoredJson.error, null, `replica/restored.json reported error: ${JSON.stringify(restoredJson)}`);
  const dbCheck = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const row = dbCheck.prepare("SELECT id, title FROM threads WHERE id = 77").get() as { id: number; title: string } | undefined;
  dbCheck.close();
  assert.equal(row?.id, 77, "restored thread 77 must be imported into stillfail.db after restart");
  assert.equal(row?.title, "Restored W17E4D Thread");
  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());
});

test("W17E-4B: durable projects.rename/merge (with restart recovery), non-blocking workspaces.join on slow cloud, and tools.access roundtrip", { skip: "obsolete pion/station-main /tools/access read_ops contract (covered by pion/station-host/tests/e2e/)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = mkdtempSync(join(tmpdir(), "stillfail-w17e4b-e2e-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  // Slow mock cloud server for POST /v1/stations/join (900ms delay)
  let joinHits = 0;
  const joinCapture: { body: Record<string, unknown> | null } = { body: null };
  const mockCloud = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/stations/join") {
        joinHits++;
        try {
          joinCapture.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            workspace: "ws-joined-e2e",
            workspace_name: "Joined E2E",
            name: "E2E Box",
          }));
        }, 900);
        return;
      }
      // Return 503 (transient unavailable) instead of 404 for unstubbed routes (such as the
      // presence WebSocket upgrade), because `PresenceClient::on_http_error` treats 404 as
      // permanent station removal from the workspace.
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    });
  });
  servers.push(mockCloud);
  await new Promise<void>((resolve) => mockCloud.listen(0, "127.0.0.1", () => resolve()));
  const cloudPort = (mockCloud.address() as { port: number }).port;

  const ws = "ws-w17e4b";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, `http://127.0.0.1:${cloudPort}`);
  // Clear dummy unreachable peer for single-station rename/merge phase (multi-station peer without `online` is tested separately below).
  const seededCloud = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  seededCloud.peers = [];
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify(seededCloud), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  await until("w17e4b daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e4b mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // 1. tools.access.put + tools.access.get roundtrip
  const taGet0 = await adminCall(conn, "GET", "/tools/access");
  assert.equal(taGet0.status, 200, `GET /tools/access failed: ${taGet0.body.toString()}`);
  const taJson0 = JSON.parse(taGet0.body.toString("utf8"));
  assert.equal(taJson0.access, "off");
  assert.ok(Array.isArray(taJson0.read_ops) && taJson0.read_ops.includes("fs.read"), `missing read_ops: ${taGet0.body.toString()}`);

  const taPut = await adminCall(
    conn,
    "PUT",
    "/tools/access",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ access: "read" })),
  );
  assert.equal(taPut.status, 200, `PUT /tools/access failed: ${taPut.body.toString()}`);
  assert.equal(JSON.parse(taPut.body.toString("utf8")).access, "read");

  const taGet1 = await adminCall(conn, "GET", "/tools/access");
  assert.equal(taGet1.status, 200);
  assert.equal(JSON.parse(taGet1.body.toString("utf8")).access, "read");
  const cfgAfterTools = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
  assert.equal(cfgAfterTools.tools?.access, "read");

  // 2. Non-blocking workspaces.join on slow mock cloud server + concurrent GET /status 200
  const t0 = Date.now();
  const joinPromise = adminCall(
    conn,
    "POST",
    "/workspaces/join",
    { "content-type": "application/json", "idempotency-key": "w17e4b-join-1" },
    Buffer.from(JSON.stringify({ token: "tok-e2e-join-1" })),
  );
  await new Promise((r) => setTimeout(r, 100));
  const statusConcurrent = await adminCall(conn, "GET", "/status");
  const statusElapsed = Date.now() - t0;
  assert.equal(statusConcurrent.status, 200, `concurrent GET /status failed: ${statusConcurrent.body.toString()}`);
  assert.ok(statusElapsed < 700, `GET /status was blocked by slow workspaces.join! elapsed=${statusElapsed}ms`);

  const joinResp = await joinPromise;
  const joinTotal = Date.now() - t0;
  assert.ok(joinTotal >= 750, `workspaces.join returned too early (${joinTotal}ms)`);
  assert.equal(joinResp.status, 200, `POST /workspaces/join failed: ${joinResp.body.toString()}`);
  const joinJson = JSON.parse(joinResp.body.toString("utf8"));
  assert.equal(joinJson.joined?.workspace, "ws-joined-e2e");
  assert.equal(joinHits, 1);
  assert.equal(joinCapture.body?.locks, true, "workspaces.join MUST send locks:true");
  assert.equal(joinCapture.body?.token, "tok-e2e-join-1");

  // Verify mesh/cloud.json updated atomically with 0600 mode and original home workspace preserved
  const cloudJsonPath = join(data, "mesh", "cloud.json");
  assert.equal(statSync(cloudJsonPath).mode & 0o077, 0, "cloud.json MUST remain 0600 private");
  const cloudDisk = JSON.parse(readFileSync(cloudJsonPath, "utf8"));
  assert.equal(cloudDisk.workspace, ws, "original home workspace must be preserved");
  assert.ok(cloudDisk.joined?.some((j: { workspace: string }) => j.workspace === "ws-joined-e2e"), "ws-joined-e2e missing in cloud.json");

  // Idempotency replay returns cached 200 without hitting cloud again
  const joinReplay = await adminCall(
    conn,
    "POST",
    "/workspaces/join",
    { "content-type": "application/json", "idempotency-key": "w17e4b-join-1" },
    Buffer.from(JSON.stringify({ token: "tok-e2e-join-1" })),
  );
  assert.equal(joinReplay.status, 200);
  assert.equal(joinHits, 1, "idempotency replay must not hit cloud server twice");

  // GET /workspaces reflects newly joined workspace with full fields (workspaceName, name, mode) without restart
  const wsListAfter = await adminCall(conn, "GET", "/workspaces");
  assert.equal(wsListAfter.status, 200);
  const wsListJson = JSON.parse(wsListAfter.body.toString("utf8")) as {
    workspaces: { workspace: string; workspaceName?: string; name?: string; home: boolean; mode?: string }[];
    canJoin: boolean;
  };
  assert.equal(wsListJson.canJoin, true);
  const joinedEntry = wsListJson.workspaces.find((w) => w.workspace === "ws-joined-e2e");
  assert.ok(joinedEntry !== undefined, `GET /workspaces missing joined ws: ${wsListAfter.body.toString()}`);
  assert.equal(joinedEntry.workspaceName, "Joined E2E");
  assert.equal(joinedEntry.name, "E2E Box");
  assert.equal(joinedEntry.mode, "full");

  // 3. Durable projects.rename + projects.merge on real SQLite sessions/threads + preset_projects + PROJECTS.jsonl
  // Also verify non-admin member CAN rename/merge while read-only member is rejected with 403.
  const epMember = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epMember);
  const jwtReadOnly = signMemberJwt({ ws, device: epMember.id(), sub: "u-ro", email: "ro@example.com", name: "RO", role: "viewer" });
  const { conn: connRo } = await openAdminConn(epMember, stationId, meshAddr, jwtReadOnly);
  const roRen = await adminCall(
    connRo,
    "POST",
    "/projects/rename",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ from: "ProjAlpha", to: "ProjBeta" })),
  );
  assert.equal(roRen.status, 403, `read-only member must be rejected with 403, got ${roRen.status}`);
  await connRo.close(0, "done");

  const create1 = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ prompt: "hello alpha" })));
  assert.equal(create1.status, 200, `POST /sessions 1 failed: ${create1.body.toString()}`);
  const tid1 = JSON.parse(create1.body.toString("utf8")).thread.id as number;

  const create2 = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ prompt: "hello target" })));
  assert.equal(create2.status, 200, `POST /sessions 2 failed: ${create2.body.toString()}`);
  const tid2 = JSON.parse(create2.body.toString("utf8")).thread.id as number;

  const cls1 = await adminCall(conn, "PUT", `/threads/${tid1}/classification`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ project: "ProjAlpha" })));
  assert.equal(cls1.status, 200, `PUT classification 1 failed: ${cls1.body.toString()}`);
  const cls2 = await adminCall(conn, "PUT", `/threads/${tid2}/classification`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ project: "ProjTarget" })));
  assert.equal(cls2.status, 200, `PUT classification 2 failed: ${cls2.body.toString()}`);

  // Seed a preset_projects preference pointing to ProjAlpha (older than rename) and verify same-tx migration preserves rev/at!
  const ppPut = await adminCall(
    conn,
    "PUT",
    "/preset-projects",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ presetProjects: { p_default: { project: "ProjAlpha", rev: 3, at: 1000 } } })),
  );
  assert.equal(ppPut.status, 200, `PUT /preset-projects failed: ${ppPut.body.toString()}`);

  const info1 = await adminCall(conn, "PUT", "/projects/info", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ name: "ProjAlpha", note: "Alpha note" })));
  assert.equal(info1.status, 200);
  const info2 = await adminCall(conn, "PUT", "/projects/info", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ name: "ProjTarget", note: "Target note" })));
  assert.equal(info2.status, 200);

  // Regular (non-admin) member renames ProjAlpha -> ProjBeta (aligned with Node routes/projects.ts:361-398)
  const jwtMember = signMemberJwt({ ws, device: epMember.id(), sub: "u-mem", email: "mem@example.com", name: "Member", role: "member" });
  const { conn: connMem } = await openAdminConn(epMember, stationId, meshAddr, jwtMember);
  const renResp = await adminCall(
    connMem,
    "POST",
    "/projects/rename",
    { "content-type": "application/json", "idempotency-key": "ren-1" },
    Buffer.from(JSON.stringify({ from: "ProjAlpha", to: "ProjBeta" })),
  );
  await connMem.close(0, "done");
  assert.equal(renResp.status, 200, `POST /projects/rename by regular member failed: ${renResp.body.toString()}`);
  const renJson = JSON.parse(renResp.body.toString("utf8"));
  assert.equal(renJson.action, "rename");
  assert.equal(renJson.from, "ProjAlpha");
  assert.equal(renJson.to, "ProjBeta");
  assert.equal(renJson.local.updated, 1);

  // Verify preset_projects migrated ProjAlpha -> ProjBeta while preserving rev=3 and at=1000
  const ppAfterRen = await adminCall(conn, "GET", "/preset-projects");
  assert.equal(ppAfterRen.status, 200);
  const ppJson = JSON.parse(ppAfterRen.body.toString("utf8")) as {
    presetProjects: Record<string, { project: string | null; rev: number; at: number; ren?: number }>;
  };
  assert.equal(ppJson.presetProjects.p_default?.project, "ProjBeta");
  assert.equal(ppJson.presetProjects.p_default?.rev, 3, "preset_projects migration must preserve user rev");
  assert.equal(ppJson.presetProjects.p_default?.at, 1000, "preset_projects migration must preserve user at");
  assert.ok(typeof ppJson.presetProjects.p_default?.ren === "number" && ppJson.presetProjects.p_default.ren > 0, "preset_projects migration must set ren");

  // Merge ProjBeta -> ProjTarget
  const mergeResp = await adminCall(
    conn,
    "POST",
    "/projects/merge",
    { "content-type": "application/json", "idempotency-key": "merge-1" },
    Buffer.from(JSON.stringify({ from: "ProjBeta", to: "ProjTarget" })),
  );
  assert.equal(mergeResp.status, 200, `POST /projects/merge failed: ${mergeResp.body.toString()}`);
  const mergeJson = JSON.parse(mergeResp.body.toString("utf8"));
  assert.equal(mergeJson.action, "merge");
  assert.equal(mergeJson.local.updated, 1);

  const infoAfterMerge = await adminCall(conn, "GET", "/projects/info");
  assert.equal(infoAfterMerge.status, 200);
  const infoAfterJson = JSON.parse(infoAfterMerge.body.toString("utf8")) as {
    projects: { name: string; count: number; note?: string }[];
  };
  assert.equal(infoAfterJson.projects.find((p) => p.name === "ProjAlpha"), undefined);
  assert.equal(infoAfterJson.projects.find((p) => p.name === "ProjBeta"), undefined);
  const targetEntry = infoAfterJson.projects.find((p) => p.name === "ProjTarget");
  assert.ok(targetEntry !== undefined, `ProjTarget missing: ${infoAfterMerge.body.toString()}`);
  assert.equal(targetEntry.count, 2);
  assert.ok(String(targetEntry.note ?? "").includes("Alpha note"), `merged note missing Alpha note: ${infoAfterMerge.body.toString()}`);
  assert.ok(String(targetEntry.note ?? "").includes("Target note"), `merged note missing Target note: ${infoAfterMerge.body.toString()}`);

  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  // 4. Restart continuation recovery: verify CSPRNG UUID v4 op_id in SQLite + simulate crash with pending_info=1
  const dbPath = join(data, "stillfail.db");
  const db = new DatabaseSync(dbPath);
  const opRows = db.prepare("SELECT op_id FROM project_rename_events WHERE workspace = ? AND op_id IS NOT NULL").all(ws) as { op_id: string }[];
  assert.ok(opRows.length >= 2, `expected >= 2 rename/merge op_ids, got ${opRows.length}`);
  for (const r of opRows) {
    assert.match(r.op_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, `op_id must be CSPRNG UUID v4, got ${r.op_id}`);
  }
  assert.notEqual(opRows[0]!.op_id, opRows[1]!.op_id, "CSPRNG op_ids must be distinct");

  // Simulate crash right after SQLite commit before PROJECTS.jsonl update (`pending_info = 1`)
  const crashOpId = "11111111-2222-4333-8444-555555555555";
  db.prepare(
    "INSERT INTO project_rename_events (workspace, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_id, pending_peers, pending_roster, pending_info, local_updated) VALUES (?, 'rename', 'ProjTarget', 'ProjRecovered', ?, ?, 99, ?, '[]', 0, 1, 2)",
  ).run(ws, Date.now() + 1000, Date.now() + 1000, crashOpId);
  db.close();

  // Restart daemon -> durable continuation runner MUST converge PROJECTS.jsonl & clear pending_info=0!
  const wd2 = startWholeDaemon(bin, data);
  await until("w17e4b restarted daemon ready", () => wd2.messages.find((m) => m.ready === true));
  const meshAddr2 = await until("w17e4b restarted mesh bound", () => wd2.meshAddr());
  const { conn: conn2, helloReply: hello2 } = await openAdminConn(epOwner, stationId, meshAddr2, jwtOwner);
  assert.equal(hello2?.ok, true, JSON.stringify(hello2));

  const infoRecovered = await adminCall(conn2, "GET", "/projects/info");
  assert.equal(infoRecovered.status, 200);
  const recJson = JSON.parse(infoRecovered.body.toString("utf8")) as {
    projects: { name: string; count: number; note?: string }[];
  };
  const recEntry = recJson.projects.find((p) => p.name === "ProjRecovered");
  assert.ok(recEntry !== undefined, `ProjRecovered missing after restart recovery: ${infoRecovered.body.toString()}`);
  assert.ok(String(recEntry.note ?? "").includes("Alpha note"), `recovered note missing Alpha note: ${infoRecovered.body.toString()}`);
  const jsonlAfterRecovery = readFileSync(join(data, "agent", "PROJECTS.jsonl"), "utf8");
  assert.ok(jsonlAfterRecovery.includes("\"ProjRecovered\""), `PROJECTS.jsonl missing ProjRecovered: ${jsonlAfterRecovery}`);
  assert.ok(jsonlAfterRecovery.includes("\"deleted\":true"), `PROJECTS.jsonl missing tombstone for ProjTarget: ${jsonlAfterRecovery}`);

  await conn2.close(0, "done");
  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());

  // 5. P0 regression check: peer in cloud.json WITHOUT `online` field MUST NOT be treated as offline;
  //    rename MUST actively invoke cross-station `projects.names` preflight RPC (503 uncertain when unreachable, never 200!).
  const cloudForPeerCheck = JSON.parse(readFileSync(cloudJsonPath, "utf8"));
  cloudForPeerCheck.peers = [{ id: epMember.id(), name: "PeerNoOnline", version: "0.1.0" }];
  writeFileSync(cloudJsonPath, JSON.stringify(cloudForPeerCheck), { mode: 0o600 });

  const wd3 = startWholeDaemon(bin, data);
  await until("w17e4b peer-check daemon ready", () => wd3.messages.find((m) => m.ready === true));
  const meshAddr3 = await until("w17e4b peer-check mesh bound", () => wd3.meshAddr());
  const { conn: conn3, helloReply: hello3 } = await openAdminConn(epOwner, stationId, meshAddr3, jwtOwner);
  assert.equal(hello3?.ok, true, JSON.stringify(hello3));
  const peerPreflightPromise = adminCall(
    conn3,
    "POST",
    "/projects/rename",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ from: "ProjRecovered", to: "ProjPeerCheck" })),
  );
  // P1-3: Concurrent second rename on the SAME workspace while first is in async preflight MUST be rejected with 409!
  await new Promise((r) => setTimeout(r, 150));
  const concurrentRen = await adminCall(
    conn3,
    "POST",
    "/projects/rename",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ from: "ProjRecovered", to: "ProjPeerCheck2" })),
  );
  assert.equal(
    concurrentRen.status,
    409,
    `concurrent rename in same workspace during preflight must return 409, got ${concurrentRen.status}: ${concurrentRen.body.toString()}`,
  );
  const peerPreflightRen = await peerPreflightPromise;
  assert.equal(
    peerPreflightRen.status,
    503,
    `peer without online field must trigger active peer RPC preflight (503 uncertain when unreachable), got ${peerPreflightRen.status}: ${peerPreflightRen.body.toString()}`,
  );
  assert.ok(
    peerPreflightRen.body.toString("utf8").includes("cannot verify whether project"),
    `expected peer preflight uncertain error, got: ${peerPreflightRen.body.toString()}`,
  );
  await conn3.close(0, "done");
  wd3.sendCtrl({ op: "stop" });
  assert.equal(await wd3.waitExit(), 0, wd3.stderr());

  const dbAfter = new DatabaseSync(dbPath);
  const pendingRow = dbAfter.prepare("SELECT pending_info FROM project_rename_events WHERE op_id = ?").get(crashOpId) as { pending_info: number } | undefined;
  dbAfter.close();
  assert.equal(pendingRow?.pending_info, 0, `continuation runner must clear pending_info=0, got ${pendingRow?.pending_info}`);
});

test("W17E4A: live Managed MCP runtime (stdio + HTTP discovery, reloadAll/reloadOne, non-blocking /mcp tools/call vs GET /status, zero stdio orphans)", { skip: "obsolete pion/station-main fixture (covered by pion/station-host/tests/e2e/)" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const base = mkdtempSync(join(tmpdir(), "stillfail-w17e4a-e2e-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  // 1. Mock stdio MCP server script (writes its PID to file so we verify zero orphans after daemon stop)
  const stdioPidFile = join(base, "mock-stdio.pid");
  const stdioScript = join(base, "mock-stdio-mcp.mjs");
  writeFileSync(
    stdioScript,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(stdioPidFile)}, String(process.pid));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "stdio_echo", description: "Echo via stdio", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "stdio_slow", description: "Slow stdio op", inputSchema: { type: "object", properties: { tag: { type: "string" } } } }
    ] } });
  } else if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "stdio_slow") {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio-slow:" + String(args.tag ?? "") }] } });
      }, 900);
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio-echo:" + String(args.text ?? "") }] } });
    }
  }
});
`,
  );

  // 2. Mock Streamable HTTP MCP server (strictly requires `notifications/initialized` BEFORE `tools/list`, like Python MCP SDK!)
  let httpDeleteCalled = false;
  let httpInitialized = false;
  const httpMcp = createHttpServer((req, res) => {
    if (req.method === "DELETE") {
      httpDeleteCalled = true;
      httpInitialized = false;
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.headers["x-api-key"] !== "secret-http-key-999") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing api key" }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let msg: any = {};
      try { msg = JSON.parse(raw); } catch {}
      if (msg.method === "notifications/initialized") {
        httpInitialized = true;
        res.writeHead(202, { "mcp-session-id": "mock-http-sess-1" });
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        httpInitialized = false;
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-http-sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-http", version: "1.0.0" } } }));
        return;
      }
      if (msg.method === "tools/list") {
        if (!httpInitialized) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Received request before initialization was complete" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-http-sess-1" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "http_echo", description: "Echo via HTTP", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
              { name: "http_slow", description: "Slow HTTP op", inputSchema: { type: "object", properties: { tag: { type: "string" } } } },
            ],
          },
        }));
        return;
      }
      if (msg.method === "tools/call") {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        if (name === "http_slow") {
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-http-sess-1" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "http-slow:" + String(args.tag ?? "") }] } }));
          }, 900);
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-http-sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "http-echo:" + String(args.text ?? "") }] } }));
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  servers.push(httpMcp);
  await new Promise<void>((resolve) => httpMcp.listen(0, "127.0.0.1", () => resolve()));
  const httpMcpPort = (httpMcp.address() as { port: number }).port;

  // 3. Boot real Pion Whole daemon
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  const ws = "ws-w17e4a";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  const wd = startWholeDaemon(bin, data);
  await until("w17e4a daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e4a mesh bound", () => wd.meshAddr());
  const mcpMsg = await until("w17e4a mcp port announced", () => wd.messages.find((m) => m.serving === "mcp" && typeof m.port === "number" && m.port > 0));
  const mcpPort = Number(mcpMsg.port);

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // Create a session to obtain a valid /mcp Bearer token
  const sessRes = await adminCall(
    conn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ key: "sess-w17e4a-1", runtime: "claude", title: "W17E4A Test" })),
  );
  assert.equal(sessRes.status, 200, `POST /sessions failed: ${sessRes.body.toString()}`);
  const dbCheck = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokRow = dbCheck.prepare("SELECT token FROM sessions WHERE key = ?").get("sess-w17e4a-1") as { token: string } | undefined;
  dbCheck.close();
  assert.ok(tokRow && /^[0-9a-f]{64}$/.test(tokRow.token), "missing session MCP token");
  const bearerToken = tokRow!.token;

  // 4. Register mock stdio + mock HTTP MCP servers via PUT /mcp-servers
  const putResp = await adminCall(
    conn,
    "PUT",
    "/mcp-servers",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({
      servers: {
        "mock-stdio": {
          command: process.execPath,
          args: [stdioScript],
          env: { STDIO_SECRET: "stdio_secret_value_9999" },
        },
        "mock-http": {
          type: "http",
          url: `http://alice:superpass_url_secret@127.0.0.1:${httpMcpPort}/mcp`,
          headers: { "x-api-key": "secret-http-key-999" },
        },
      },
    })),
  );
  assert.equal(putResp.status, 200, `PUT /mcp-servers failed: ${putResp.body.toString()}`);
  const putStr = putResp.body.toString("utf8");
  assert.ok(!putStr.includes("stdio_secret_value_9999"), "PUT /mcp-servers leaked env secret");
  assert.ok(!putStr.includes("superpass_url_secret"), "PUT /mcp-servers leaked URL userinfo");
  assert.ok(!putStr.includes("secret-http-key-999"), "PUT /mcp-servers leaked header secret");

  // Trigger explicit reloadAll + reloadOne
  const rAll = await adminCall(conn, "POST", "/mcp-servers/reload", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(rAll.status, 200, `POST /mcp-servers/reload failed: ${rAll.body.toString()}`);
  const rOne = await adminCall(conn, "POST", "/mcp-servers/mock-http/reload", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(rOne.status, 200, `POST /mcp-servers/mock-http/reload failed: ${rOne.body.toString()}`);

  // Wait until both servers reach `ready` with their discovered tools
  await until("both mock-stdio and mock-http ready", async () => {
    const g = await adminCall(conn, "GET", "/mcp-servers");
    if (g.status !== 200) return false;
    const body = JSON.parse(g.body.toString("utf8"));
    const sStdio = body.servers?.find((s: any) => s.name === "mock-stdio");
    const sHttp = body.servers?.find((s: any) => s.name === "mock-http");
    return sStdio?.status === "ready" && sHttp?.status === "ready" && sStdio.toolCount === 2 && sHttp.toolCount === 2;
  }, 15_000);

  const stdioPid = Number(readFileSync(stdioPidFile, "utf8").trim());
  assert.ok(stdioPid > 0 && isAlive(stdioPid), `mock stdio process ${stdioPid} should be alive`);
  extraPids.push(stdioPid);

  // 5. Verify tools appear in real `/mcp` `tools/list`
  const mcpPost = (payload: Record<string, unknown>) =>
    httpCall(
      mcpPort,
      "POST",
      "/mcp",
      { "content-type": "application/json", authorization: `Bearer ${bearerToken}`, host: `127.0.0.1:${mcpPort}` },
      JSON.stringify(payload),
    );

  const listResp = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(listResp.status, 200, listResp.body);
  const listedNames: string[] = (JSON.parse(listResp.body).result?.tools ?? []).map((t: any) => t.name);
  for (const want of ["mcp_servers", "mock-stdio__stdio_echo", "mock-stdio__stdio_slow", "mock-http__http_echo", "mock-http__http_slow"]) {
    assert.ok(listedNames.includes(want), `tools/list missing ${want}; got ${JSON.stringify(listedNames)}`);
  }

  // 6. Concurrent non-blocking check: slow stdio + slow HTTP tools/call vs concurrent GET /status
  const t0 = Date.now();
  const slowStdioP = mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mock-stdio__stdio_slow", arguments: { tag: "s1" } } });
  const slowHttpP = mcpPost({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mock-http__http_slow", arguments: { tag: "h1" } } });
  await new Promise((r) => setTimeout(r, 100));
  const statusWhileBusy = await adminCall(conn, "GET", "/status");
  const statusElapsed = Date.now() - t0;
  assert.equal(statusWhileBusy.status, 200, `concurrent GET /status failed: ${statusWhileBusy.body.toString()}`);
  assert.ok(statusElapsed < 600, `GET /status was blocked by slow MCP tools/call! elapsed=${statusElapsed}ms`);

  const [stdioCallRes, httpCallRes] = await Promise.all([slowStdioP, slowHttpP]);
  assert.equal(stdioCallRes.status, 200, stdioCallRes.body);
  assert.equal(httpCallRes.status, 200, httpCallRes.body);
  assert.ok(stdioCallRes.body.includes("stdio-slow:s1"), `unexpected stdio_slow reply: ${stdioCallRes.body}`);
  assert.ok(httpCallRes.body.includes("http-slow:h1"), `unexpected http_slow reply: ${httpCallRes.body}`);

  // 7. Verify `mcp_servers` tool `list` returns redacted view
  const mcpToolList = await mcpPost({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "mcp_servers", arguments: { action: "list" } } });
  assert.equal(mcpToolList.status, 200, mcpToolList.body);
  assert.ok(mcpToolList.body.includes("mock-stdio") && mcpToolList.body.includes("mock-http"), mcpToolList.body);
  assert.ok(!mcpToolList.body.includes("superpass_url_secret") && !mcpToolList.body.includes("secret-http-key-999"), "mcp_servers list leaked secret");

  // 8. Clean shutdown must terminate mock stdio child process group (zero orphans)
  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
  await until("mock stdio child process exited on shutdown", () => !isAlive(stdioPid), 5_000);
  assert.equal(isAlive(stdioPid), false, `mock stdio child PID ${stdioPid} survived daemon shutdown!`);
  void httpDeleteCalled;
});

test("Wave 17G-1: stillfail/admin/1 0-RTT early stream replay, out-of-order control detection, hello/renew fields, and real BUILD version", { skip: "obsolete pion/station-main out-of-order control stream & half-open /events contract (station-host matches Node door.ts)" }, async () => {
  const bin = resolvePionBinary();
  const addon = resolveMeshAddon();
  const base = freshDir("w17g1");
  const data = join(base, "data");
  const drive = join(base, "drive");
  const appDir = join(base, "app");
  mkdirSync(drive, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "13999\n");

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const ep = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(ep);
  const ws = "ws_w17g1_0rtt";
  seedWholeDataDir(data, stSeed, stationId, ep.id(), drive, ws, grantKeys, "https://cloud.test");
  const cloudJsonPath = join(data, "mesh", "cloud.json");
  const seededCloud = JSON.parse(readFileSync(cloudJsonPath, "utf8"));
  seededCloud.name = "W17G1-Station";
  seededCloud.peers = [];
  writeFileSync(cloudJsonPath, JSON.stringify(seededCloud), { mode: 0o600 });

  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + 3600;
  const jwt = signMemberJwt({
    ws,
    device: ep.id(),
    sub: "u-w17g1",
    email: "w17g1@example.com",
    name: "W17G1 Tester",
    role: "owner",
    iat: nowSec - 10,
    exp: expSec,
    sid: "sid-w17g1",
  });

  const wd = startWholeDaemon(bin, data, {}, ["--app", appDir]);
  const readyMsg = await until("w17g1 daemon ready", () => wd.messages.find((m) => m.ready === true));
  assert.equal(readyMsg.version, "0.1.13999", `launcher ready must report real BUILD version, got: ${JSON.stringify(readyMsg)}`);
  const meshAddr = await until("w17g1 mesh bound", () => wd.meshAddr());

  // 1. 0-RTT pipelining: send hello on control stream and immediately open /status + half-open /events WITHOUT awaiting hello reply!
  const conn1 = await ep.connect({ id: stationId, relays: [], ips: [meshAddr] }, ADMIN_ALPN);
  const ctrl1 = await conn1.openBi();
  const sStatus = await conn1.openBi();
  const sEvents = await conn1.openBi();
  await Promise.all([
    writeLine(ctrl1, { credential: jwt }),
    (async () => {
      await writeLine(sStatus, { method: "GET", path: "/status", headers: {} });
      await sStatus.finish();
    })(),
    writeLine(sEvents, { method: "GET", path: "/events", headers: {} }),
  ]);

  const ctrl1Reader = new Reader(ctrl1);
  const hello1 = await ctrl1Reader.line();
  assert.equal(hello1?.ok, true, `0-RTT hello failed: ${JSON.stringify(hello1)}`);
  assert.equal(hello1?.station, "W17G1-Station", `expected station name in hello: ${JSON.stringify(hello1)}`);
  assert.equal(hello1?.expires_at, expSec, `expected expires_at in hello: ${JSON.stringify(hello1)}`);

  const statusReader = new Reader(sStatus);
  const statusHead = await statusReader.line();
  assert.equal(statusHead?.status, 200, `0-RTT /status must succeed with 200, got: ${JSON.stringify(statusHead)}`);
  const hdrs = (statusHead?.headers ?? {}) as Record<string, string>;
  const buildHeader = hdrs["stillfail-build"] ?? hdrs["Stillfail-Build"] ?? hdrs["x-stillfail-build"];
  assert.equal(buildHeader, "0.1.13999", `stillfail-build header must report real BUILD version, got headers: ${JSON.stringify(hdrs)}`);

  const eventsReader = new Reader(sEvents);
  const eventsHead = await eventsReader.line();
  assert.equal(eventsHead?.status, 200, `0-RTT /events SSE must succeed with 200 (not reset), got: ${JSON.stringify(eventsHead)}`);

  // Renew on control stream must include { ok: true, expires_at } (matching station/src/mesh/serve.ts:909)
  await writeLine(ctrl1, { credential: jwt });
  const renew1 = await ctrl1Reader.line();
  assert.equal(renew1?.ok, true, `renew failed: ${JSON.stringify(renew1)}`);
  assert.equal(renew1?.expires_at, expSec, `renew missing expires_at: ${JSON.stringify(renew1)}`);

  await conn1.close(0, "done");

  // 2. Out-of-order stream arrival: request stream opens & sends head+EOF BEFORE control stream even opens!
  const conn2 = await ep.connect({ id: stationId, relays: [], ips: [meshAddr] }, ADMIN_ALPN);
  const earlyReq = await conn2.openBi();
  await writeLine(earlyReq, { method: "GET", path: "/status", headers: {} });
  await earlyReq.finish();
  await new Promise((r) => setTimeout(r, 60));
  const ctrl2 = await conn2.openBi();
  await writeLine(ctrl2, { credential: jwt });
  const ctrl2Reader = new Reader(ctrl2);
  const hello2 = await ctrl2Reader.line();
  assert.equal(hello2?.ok, true, `out-of-order hello failed: ${JSON.stringify(hello2)}`);
  const earlyReader = new Reader(earlyReq);
  const earlyHead = await earlyReader.line();
  assert.equal(earlyHead?.status, 200, `out-of-order early /status must replay with 200, got: ${JSON.stringify(earlyHead)}`);
  await conn2.close(0, "done");

  // 3. 0-RTT auth refusal: early request stream must be reset/closed cleanly without hanging
  const conn3 = await ep.connect({ id: stationId, relays: [], ips: [meshAddr] }, ADMIN_ALPN);
  const earlyBad = await conn3.openBi();
  await writeLine(earlyBad, { method: "GET", path: "/status", headers: {} });
  await earlyBad.finish();
  const ctrl3 = await conn3.openBi();
  await writeLine(ctrl3, { credential: "not.a.valid.jwt" });
  const ctrl3Reader = new Reader(ctrl3);
  const badReply = await ctrl3Reader.line();
  assert.ok(typeof badReply?.error === "string" && badReply.error.length > 0, `expected refusal error: ${JSON.stringify(badReply)}`);
  let earlyBadClosed = false;
  try {
    const r = new Reader(earlyBad);
    const line = await r.line();
    if (line === null) earlyBadClosed = true;
  } catch {
    earlyBadClosed = true;
  }
  assert.equal(earlyBadClosed, true, "early request stream must be reset/closed on hello refusal");
  await conn3.close(0, "done");

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17G-2: /admin/api path normalization and production readops_* parity (entries, letters, chats, changed/*, sessions, threads, openJobs)", { skip: "obsolete pion/station-main direct-daemon POST /admin/api/changed/shared route (served by stillfail-pion front; member reads covered by pion/station-host/tests/e2e/member-reads.test.ts)" }, async (t) => {
  const { digest } = await import("../../client/core-ts/src/digest.ts");
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const root = mkdtempSync(join(tmpdir(), "sf-w17g2-e2e-"));
  dirs.push(root);
  const data = join(root, "data");
  const drive = join(root, "drive");
  mkdirSync(drive, { recursive: true });
  const ws = "ws-w17g2";
  const otherWs = "ws-w17g2-other";

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  seedWholeDataDir(data, stSeed, stId, epOwner.id(), drive, ws, grantKeys, "http://127.0.0.1:1");
  const seededCloud = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  seededCloud.peers = [];
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify(seededCloud), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  t.after(async () => {
    try { wd.sendCtrl({ op: "stop" }); } catch {}
    await wd.waitExit(5_000);
  });
  await until("w17g2 daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17g2 mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "sub-owner", email: "owner@w17g2.test", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stId, meshAddr, jwtOwner);
  t.after(async () => { try { await conn.close(0, "done"); } catch {} });
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // 1. Verify /admin/api/status routes cleanly
  const stResp = await adminCall(conn, "GET", "/admin/api/status");
  assert.equal(stResp.status, 200, `GET /admin/api/status failed: ${stResp.body.toString()}`);

  // 2. Seed SQLite with sessions, threads, entries (messages + edit), letters, reads, turns, jobs, and a cross-workspace thread
  const dbPath = join(data, "stillfail.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const now = Date.now();
  const sessKey = "c-w17g2-main";
  const otherSessKey = "c-w17g2-other";
  db.prepare(`INSERT INTO sessions (key, connect, scope, title, runtime, profile, model, workspace, token, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'Main Session', 'claude', 'default', 'claude-sonnet-4-5', ?, 'tok-w17g2-main', ?, ?, 0, ?)`)
    .run(sessKey, join(data, "sessions", sessKey), now - 5000, now - 1000, ws);
  db.prepare(`INSERT INTO sessions (key, connect, scope, title, runtime, profile, model, workspace, token, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'Other WS Session', 'claude', 'default', 'claude-sonnet-4-5', ?, 'tok-w17g2-other', ?, ?, 0, ?)`)
    .run(otherSessKey, join(data, "sessions", otherSessKey), now - 5000, now - 1000, otherWs);

  const tid = Number(
    db.prepare(`INSERT INTO threads (surface, channel, thread_ts, title, created_by, created_at, home) VALUES ('chat', 'CHAT', '1795870000.000001', 'Alpha Chat', 'owner@w17g2.test', ?, ?)`)
      .run(now - 4000, sessKey).lastInsertRowid,
  );
  const otherTid = Number(
    db.prepare(`INSERT INTO threads (surface, channel, thread_ts, title, created_by, created_at, home) VALUES ('chat', 'CHAT', '1795870000.000099', 'Secret Other WS', 'other@w17g2.test', ?, ?)`)
      .run(now - 4000, otherSessKey).lastInsertRowid,
  );
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`).run(tid, sessKey, now - 4000);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`).run(otherTid, otherSessKey, now - 4000);

  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 1, 'message', 'owner@w17g2.test', 'person', 'hello world 1', ?, '1795870001.000001')`).run(tid, now - 3000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 2, 'message', ?, 'agent', 'agent reply 2', ?, '1795870002.000002')`).run(tid, sessKey, now - 2000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 3, 'message', 'owner@w17g2.test', 'person', 'follow up 3', ?, '1795870003.000003')`).run(tid, now - 1000);
  db.prepare(`INSERT INTO letters (thread, n, ts, author_kind, author, text, at, letter) VALUES (?, 1, '1795870004.000001', 'agent', ?, 'peer letter 1', ?, '{"from":"peer-1"}')`).run(tid, sessKey, now - 900);
  db.prepare(`INSERT INTO reads (thread, viewer, n, at) VALUES (?, 'owner@w17g2.test', 2, ?)`).run(tid, now - 800);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, declared, profile, thread) VALUES ('turn-w17g2-1', ?, 'turn', ?, ?, 'done', 'all_done', 'default', ?)`)
    .run(sessKey, now - 2500, now - 2000, tid);
  db.prepare(`INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, started_at, log) VALUES ('job-w17g2-1', ?, 'build-check', 'echo ok', ?, 'jtok-w17g2-1', 'running', 12345, ?, ?)`)
    .run(sessKey, data, now - 1500, join(data, "job.log"));
  db.close();

  // 3. GET /admin/api/threads/:id/entries -> must include kind === "message", pagination, and 404 cross-ws
  const entriesResp = await adminCall(conn, "GET", `/admin/api/threads/${tid}/entries`);
  assert.equal(entriesResp.status, 200, `GET /admin/api/threads/${tid}/entries failed: ${entriesResp.body.toString()}`);
  const entriesJson = JSON.parse(entriesResp.body.toString("utf8"));
  assert.equal(entriesJson.last, 3);
  assert.equal(entriesJson.entries.length, 3);
  for (const e of entriesJson.entries) {
    assert.equal(e.kind, "message", `entry must have kind === "message": ${JSON.stringify(e)}`);
    assert.equal(typeof e.n, "number");
    assert.equal(typeof e.ts, "string");
    assert.equal(typeof e.authorKind, "string");
    assert.equal(typeof e.author, "string");
    assert.equal(typeof e.text, "string");
    assert.equal(typeof e.at, "number");
  }
  // P2-1: authorName is populated (note: whole_daemon.pion:4080 currently sets viewer.name = sess.email; ask.names propagates viewer.name)
  assert.ok(typeof entriesJson.entries[0].authorName === "string" && entriesJson.entries[0].authorName.length > 0, `expected non-empty authorName: ${JSON.stringify(entriesJson.entries[0])}`);
  const pagedBefore = JSON.parse((await adminCall(conn, "GET", `/admin/api/threads/${tid}/entries?before=3&limit=1`)).body.toString("utf8"));
  assert.equal(pagedBefore.entries.length, 1);
  assert.equal(pagedBefore.entries[0].n, 2);
  const pagedAfter = JSON.parse((await adminCall(conn, "GET", `/admin/api/threads/${tid}/entries?after=1&limit=1`)).body.toString("utf8"));
  assert.equal(pagedAfter.entries.length, 1);
  assert.equal(pagedAfter.entries[0].n, 2);
  const crossWsEntries = await adminCall(conn, "GET", `/admin/api/threads/${otherTid}/entries`);
  assert.equal(crossWsEntries.status, 404, `cross-ws entries must be 404, got ${crossWsEntries.status}`);

  // 4. GET /admin/api/threads/:id/letters
  const lettersResp = await adminCall(conn, "GET", `/admin/api/threads/${tid}/letters`);
  assert.equal(lettersResp.status, 200, lettersResp.body.toString());
  const lettersJson = JSON.parse(lettersResp.body.toString("utf8"));
  assert.equal(lettersJson.last, 1);
  assert.equal(lettersJson.letters.length, 1);
  assert.equal(lettersJson.letters[0].kind, "message");
  assert.equal(lettersJson.letters[0].text, "peer letter 1");

  // 5. GET /admin/api/chats?shared=1, ?marks=1&own=1, and default
  const sharedResp = await adminCall(conn, "GET", "/admin/api/chats?shared=1");
  assert.equal(sharedResp.status, 200, sharedResp.body.toString());
  const sharedRows = JSON.parse(sharedResp.body.toString("utf8"));
  assert.ok(Array.isArray(sharedRows) && sharedRows.length === 1, `expected 1 shared row, got: ${sharedResp.body.toString()}`);
  assert.equal(sharedRows[0].thread, tid);
  assert.ok(typeof sharedRows[0].id === "string" && sharedRows[0].id.length > 0);

  const marksResp = await adminCall(conn, "GET", "/admin/api/chats?marks=1&own=1");
  assert.equal(marksResp.status, 200, marksResp.body.toString());
  const marksJson = JSON.parse(marksResp.body.toString("utf8"));
  assert.equal(marksJson.reads?.[String(tid)], 2, `expected read mark 2 for thread ${tid}: ${marksResp.body.toString()}`);

  const chatsDefault = JSON.parse((await adminCall(conn, "GET", "/admin/api/chats")).body.toString("utf8"));
  assert.ok(Array.isArray(chatsDefault) && chatsDefault.length === 1 && chatsDefault[0].thread === tid);

  // 6. POST /admin/api/changed/shared: digest baseline hit (empty rows), mutation (1 row), invalid body (400)
  const badChanged = await adminCall(conn, "POST", "/admin/api/changed/shared", { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(badChanged.status, 400);
  const sharedId = sharedRows[0].id as string;
  const sharedDigest = digest(sharedRows[0]);
  const hitChanged = await adminCall(
    conn,
    "POST",
    "/admin/api/changed/shared",
    { "content-type": "application/json", "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot" },
    Buffer.from(JSON.stringify({ held: { [sharedId]: sharedDigest } })),
  );
  assert.equal(hitChanged.status, 200, hitChanged.body.toString());
  const hitJson = JSON.parse(hitChanged.body.toString("utf8"));
  assert.deepEqual(hitJson.order, [sharedId]);
  assert.deepEqual(hitJson.rows, [], `matching digest baseline must yield empty rows, got: ${hitChanged.body.toString()}`);

  // Mutate thread title in SQLite -> POST /admin/api/changed/shared must return the changed row!
  const dbMut = new DatabaseSync(dbPath);
  dbMut.exec("PRAGMA busy_timeout = 5000;");
  dbMut.prepare(`UPDATE threads SET title = 'Alpha Chat Renamed' WHERE id = ?`).run(tid);
  dbMut.close();
  const mutChanged = JSON.parse(
    (
      await adminCall(
        conn,
        "POST",
        "/admin/api/changed/shared",
        { "content-type": "application/json", "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot" },
        Buffer.from(JSON.stringify({ held: { [sharedId]: sharedDigest } })),
      )
    ).body.toString("utf8"),
  );
  assert.deepEqual(mutChanged.order, [sharedId]);
  assert.equal(mutChanged.rows.length, 1, `mutated chat must appear in changed rows: ${JSON.stringify(mutChanged)}`);

  // 7. GET /admin/api/sessions & GET /admin/api/sessions/:key
  const sessionsResp = await adminCall(conn, "GET", "/admin/api/sessions");
  assert.equal(sessionsResp.status, 200, sessionsResp.body.toString());
  const sessionsList = JSON.parse(sessionsResp.body.toString("utf8"));
  assert.ok(Array.isArray(sessionsList) && sessionsList.length === 1, `expected 1 session, got: ${sessionsResp.body.toString()}`);
  assert.equal(sessionsList[0].key, sessKey);
  assert.equal(sessionsList[0].profile, "default");
  assert.equal(sessionsList[0].model, "claude-sonnet-4-5");
  assert.equal(sessionsList[0].connect, "chat");
  assert.ok(sessionsList[0].lastTurn && sessionsList[0].lastTurn.outcome === "done", `missing lastTurn: ${JSON.stringify(sessionsList[0])}`);

  const sessPageResp = await adminCall(conn, "GET", `/admin/api/sessions/${encodeURIComponent(sessKey)}`);
  assert.equal(sessPageResp.status, 200, sessPageResp.body.toString());
  const sessPage = JSON.parse(sessPageResp.body.toString("utf8"));
  assert.equal(sessPage.session?.key, sessKey);
  assert.ok(Array.isArray(sessPage.threads) && sessPage.threads.length === 1);
  assert.ok(Array.isArray(sessPage.turns) && sessPage.turns.length === 1);
  assert.ok(Array.isArray(sessPage.jobs) && sessPage.jobs.length === 1);
  assert.ok(Array.isArray(sessPage.adoptedOutput));

  // 8. GET /admin/api/threads, GET /admin/api/threads/:id, GET /admin/api/jobs
  const threadsList = JSON.parse((await adminCall(conn, "GET", "/admin/api/threads")).body.toString("utf8"));
  assert.ok(Array.isArray(threadsList) && threadsList.length === 1 && threadsList[0].id === tid);
  const threadOne = JSON.parse((await adminCall(conn, "GET", `/admin/api/threads/${tid}`)).body.toString("utf8"));
  assert.equal(threadOne.id, tid);
  assert.equal(threadOne.last, 3);
  assert.equal(threadOne.read, 2);
  const openJobs = JSON.parse((await adminCall(conn, "GET", "/admin/api/jobs")).body.toString("utf8"));
  assert.ok(Array.isArray(openJobs) && openJobs.length === 1 && openJobs[0].id === "job-w17g2-1");

  // 9. P1-1: verify 1:1 installSaidState triggers & markers in SQLite
  const dbCheck = new DatabaseSync(dbPath);
  const trRows = dbCheck.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('thread_state_add','said_state_before_insert','said_state_before_delete','said_state_before_update')",
  ).all() as Array<{ name: string; sql: string }>;
  dbCheck.close();
  const trMap = new Map(trRows.map((r) => [r.name, r.sql]));
  assert.equal(trMap.size, 4, `expected all 4 said-state triggers, got: ${[...trMap.keys()].join(",")}`);
  assert.ok((trMap.get("thread_state_add") ?? "").includes("said_after_insert_v2") && (trMap.get("thread_state_add") ?? "").includes("entries_said"));
  assert.ok((trMap.get("said_state_before_insert") ?? "").includes("said_after_insert_v2") && (trMap.get("said_state_before_insert") ?? "").includes("entries_said"));
  assert.ok((trMap.get("said_state_before_update") ?? "").includes("said_rowid_v2"));

  // 10. P1-2 (words: {}, no baked "Untitled"/"未命名") + P2-1 (ask.clientKeys)
  const unnamedCreate = await adminCall(
    conn,
    "POST",
    "/admin/api/threads",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ runtime: "claude", clientKey: "ck-w17g2-unnamed" })),
  );
  assert.equal(unnamedCreate.status, 200, `POST /admin/api/threads failed: ${unnamedCreate.body.toString()}`);
  const unnamedCreated = JSON.parse(unnamedCreate.body.toString("utf8")) as { id: number; key: string };
  const chatsAfterUnnamed = JSON.parse((await adminCall(conn, "GET", "/admin/api/chats")).body.toString("utf8")) as Array<Record<string, unknown>>;
  const unnamedRow = chatsAfterUnnamed.find((r) => r.thread === unnamedCreated.id);
  assert.ok(unnamedRow, `unnamed chat ${unnamedCreated.id} missing from GET /admin/api/chats`);
  assert.ok(unnamedRow.named && typeof unnamedRow.named === "object", `words:{} must preserve named object on unnamed chat: ${JSON.stringify(unnamedRow)}`);
  assert.notEqual(unnamedRow.title, "Untitled", `must not bake English UI word into title: ${JSON.stringify(unnamedRow)}`);
  assert.notEqual(unnamedRow.title, "未命名", `must not bake Chinese UI word into title: ${JSON.stringify(unnamedRow)}`);
  const sharedAfterUnnamed = JSON.parse((await adminCall(conn, "GET", "/admin/api/chats?shared=1")).body.toString("utf8")) as Array<Record<string, unknown>>;
  const unnamedShared = sharedAfterUnnamed.find((r) => r.thread === unnamedCreated.id);
  assert.equal(unnamedShared?.clientKey, "ck-w17g2-unnamed", `ask.clientKeys must propagate clientKey on shared chat row: ${JSON.stringify(unnamedShared)}`);
});

test("Admin zstd: answers go compressed to a device that asks (whole JSON, small ones plain, /events flushed event by event)", async (t) => {
  const { createZstdDecompress, zstdDecompressSync } = await import("node:zlib");
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const dir = freshDir("zstd");
  const data = join(dir, "data");
  const drive = join(dir, "drive");
  const ws = "ws-zstd";
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stId = probe.id();
  await probe.close();
  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);
  seedWholeDataDir(data, stSeed, stId, epOwner.id(), drive, ws, grantKeys, "http://127.0.0.1:1");
  const emptyBinDir = join(dir, "empty-bin");
  mkdirSync(emptyBinDir, { recursive: true });
  const wd = startWholeDaemon(bin, data, { STILLFAIL_RUNNER: join(dir, "no-runner"), PATH: emptyBinDir });
  t.after(async () => {
    try { wd.sendCtrl({ op: "stop" }); } catch {}
    await wd.waitExit(5_000);
  });
  await until("zstd daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("zstd mesh bound", () => wd.meshAddr());
  const jwt = signMemberJwt({ ws, device: epOwner.id(), sub: "sub-owner", email: "lin@example.com", name: "Lin", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stId, meshAddr, jwt);
  t.after(async () => { try { await conn.close(0, "done"); } catch {} });
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // A whole JSON answer: compressed, no length said, the same JSON once taken apart; asked for nothing, as it was.
  const plain = await adminCall(conn, "GET", "/status");
  assert.equal(plain.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.ok(plain.body.length >= 512, `GET /status must be big enough to compress: ${plain.body.length} B`);
  const packed = await adminCall(conn, "GET", "/status", { "Accept-Encoding": "gzip, zstd" });
  assert.equal(packed.status, 200);
  assert.equal(packed.headers["content-encoding"], "zstd", JSON.stringify(packed.headers));
  assert.equal(packed.headers["content-length"], undefined);
  assert.ok(packed.body.length < plain.body.length, `${packed.body.length} B compressed vs ${plain.body.length} B`);
  const unpacked = JSON.parse(zstdDecompressSync(packed.body).toString("utf8"));
  assert.equal(unpacked.station, stId);
  assert.equal(unpacked.workspace, ws);

  // A small answer goes as it is.
  const small = await adminCall(conn, "GET", "/threads/987654/entries", { "accept-encoding": "zstd" });
  assert.ok(small.body.length < 512, `small answer: ${small.body.length} B`);
  assert.equal(small.headers["content-encoding"], undefined);
  JSON.parse(small.body.toString("utf8"));

  const sessCreate = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ key: "sess-zstd-1", title: "zstd" })));
  assert.equal(sessCreate.status, 200, sessCreate.body.toString("utf8"));
  const created = JSON.parse(sessCreate.body.toString("utf8"));
  const threadId = Number(typeof created.thread === "object" ? created.thread?.id : created.thread);
  assert.ok(threadId > 0, sessCreate.body.toString("utf8"));

  // The event stream: compressed from its first byte, every event out whole as it comes (the stream stays open).
  const sse = await conn.openBi();
  await writeLine(sse, { method: "GET", path: "/events", headers: { "accept-encoding": "zstd" } });
  await sse.finish();
  const sseReader = new Reader(sse);
  const sseHead = await sseReader.line();
  assert.equal(sseHead.status, 200);
  assert.equal(sseHead.headers["content-encoding"], "zstd", JSON.stringify(sseHead.headers));
  assert.equal(sseHead.headers["content-length"], undefined);
  const z = createZstdDecompress();
  let text = "";
  z.on("data", (b: Buffer) => { text += b.toString("utf8"); });
  if (sseReader.carry.length > 0) {
    await new Promise<void>((resolve) => z.write(sseReader.carry, () => resolve()));
    await new Promise((r) => setImmediate(r));
  }
  const readUntil = async (needle: string, timeoutMs = 8_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle) && Date.now() < deadline) {
      const c = await Promise.race([
        sse.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout waiting for '${needle}'; got:\n${text}`)), Math.max(100, deadline - Date.now()))),
      ]);
      assert.notEqual(c, null, `event stream ended before '${needle}'`);
      await new Promise<void>((resolve) => z.write(c!, () => resolve()));
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(text.includes(needle), `missing '${needle}' in:\n${text}`);
  };
  await readUntil("event: ");
  const post = await adminCall(conn, "POST", `/threads/${threadId}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "live-zstd-ping" })));
  assert.equal(post.status, 200, post.body.toString("utf8"));
  await readUntil("event: thread");
  await readUntil("live-zstd-ping");
  try { await sse.finish(); } catch {}
  z.destroy();
});
