// Wave 3 · Track W3-A2 (G3 gate, target <= 15s):
// Real-process closed-loop E2E for `stillfail-station-pion` with DEFAULT startup (no STILLFAIL_PION_SESSIONS_HOST env):
// 1. Spawns real `stillfail-station-pion` with default env and verifies
//    the in-process `reader_sessions::SessionsApp` host starts automatically and reaches `workerReady=true`.
// 2. Targeted single-owner routing: creates 2 sessions on separate threads, posts to thread 1,
//    verifies session 1 is kicked and unrelated session 2 is NOT woken.
// 3. `/mcp` real wiring: `chat_list`, `chat_state` (ActorsHost Invariant 6), `#jobs` `job_start`
//    (verifying stdout written to log & returned by `job_log`, `job_list` listing it running,
//    and `job_stop`).
// 4. `#remote` security boundaries:
//    - Unauthorized peer rejected BEFORE landing/RemoteHost;
//    - Authorized peer `sync.put` with malicious `landed: "/etc/passwd"` + non-Colab sandbox rejected;
//    - Authorized peer `sync.put` landing dir remains clean (`0` leftover `.zst` files).
// 5. Real async hot handover (`handover` control op -> real sessions snapshot in `<data>/run/handover.json`
//    -> S1 closes its in-process sessions host before exiting -> S2 takes over, unlinks `handover.json`,
//    keeps live job PID alive and visible in S2's `job_list`).
// 6. Fail-fast opt-out: `STILLFAIL_PION_SESSIONS_HOST=0` exits non-zero immediately.
//
// Zero PII: uses strictly fictional identities (`lin@example.com`, `ws-sessions-e2e`).
// Safe PID hygiene: confirmed-exited PIDs are removed from cleanup sets before `after()`.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection, type Endpoint, type Stream } from "../src/mesh/endpoint.ts";
import { childProcesses, psField } from "../test/child-processes.ts";

const PEER_BYTES_ALPN = Buffer.from("stillfail/station/2");
const ADMIN_ALPN = Buffer.from("stillfail/admin/1");

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
const liveChildren = new Set<ChildProcess>();
const endpoints: Endpoint[] = [];
const liveExtraPids = new Set<number>();

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-sessions-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcCmdline(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return null;
    }
  }
  const out = psField(pid, "args");
  return out.length > 0 ? out : null;
}

function collectOwnedRunnerTargets(dataDir: string, ownedDirs: readonly string[]): Array<{ pid: number; killGroup: boolean }> {
  const runnersDir = join(dataDir, "run", "runners");
  if (!existsSync(runnersDir)) return [];
  const needles: string[] = [];
  for (const d of ownedDirs) {
    needles.push(d);
    try {
      const rp = realpathSync(d);
      if (rp !== d) needles.push(rp);
    } catch {}
  }
  const targets: Array<{ pid: number; killGroup: boolean }> = [];
  for (const name of readdirSync(runnersDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const info = JSON.parse(readFileSync(join(runnersDir, name), "utf8")) as {
        runner?: unknown;
        pid?: unknown;
        pgid?: unknown;
      };
      const entries: Array<{ v: unknown; killGroup: boolean }> = [
        { v: info.runner, killGroup: false },
        { v: info.pid, killGroup: false },
        { v: info.pgid, killGroup: true },
      ];
      for (const { v, killGroup } of entries) {
        if (typeof v !== "number" || !Number.isInteger(v) || v <= 1) continue;
        if (v === process.pid || v === process.ppid) continue;
        // Verify process identity via command line containing one of this test's unique temp dirs
        // so a stale runner.json whose PID wrapped and was reused by another process is never killed.
        const cmd = readProcCmdline(v);
        if (cmd && needles.some((d) => cmd.includes(d))) {
          targets.push({ pid: v, killGroup });
        }
      }
    } catch {}
  }
  return targets;
}

function findSessionsWorkerChildPid(parentPid: number): number | null {
  if (process.platform === "linux") {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen < 0) continue;
          const fields = stat.slice(closeParen + 2).split(" ");
          const ppid = Number(fields[1]);
          if (ppid !== parentPid) continue;
          const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
          if (cmd.includes("stillfail-pion") && cmd.includes("--sessions")) {
            return pid;
          }
        } catch {}
      }
    } catch {}
    return null;
  }
  for (const row of childProcesses(parentPid)) {
    if (row.command.includes("stillfail-pion") && row.command.includes("--sessions")) return row.pid;
  }
  return null;
}

async function until<T>(
  what: string,
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  ms = 8_000,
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ""}`);
}

function resolveStationPionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const candidate = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  assert.ok(existsSync(candidate), `stillfail-station-pion not found at ${candidate}; set STILLFAIL_STATION_PION or build it first`);
  return candidate;
}

function resolvePionReaderBinary(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const buildPath = join(root, "pion/station/_build", `stillfail-pion-${target}`);
  if (existsSync(buildPath)) return buildPath;
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion");
  assert.ok(existsSync(candidate), `stillfail-pion not found at ${candidate}`);
  return candidate;
}

function resolveMeshAddon() {
  let path = process.env.STILLFAIL_MESH_NATIVE;
  if (!path || !existsSync(path)) {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "mesh", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    path = join(dir, "mesh.node");
  }
  assert.ok(existsSync(path), `mesh.node not found at ${path}`);
  return loadAddon([path]);
}

class LineReader {
  private stream: Stream;
  private buf = Buffer.alloc(0);
  constructor(stream: Stream) {
    this.stream = stream;
  }
  async line(): Promise<any> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const raw = this.buf.subarray(0, nl).toString("utf8").trim();
        this.buf = this.buf.subarray(nl + 1);
        return JSON.parse(raw);
      }
      const chunk = await this.stream.read();
      if (chunk === null) throw new Error("unexpected EOF waiting for JSON line");
      this.buf = Buffer.concat([this.buf, chunk]);
    }
  }
  async rest(): Promise<Buffer> {
    const parts: Buffer[] = this.buf.length > 0 ? [this.buf] : [];
    this.buf = Buffer.alloc(0);
    for (;;) {
      const chunk = await this.stream.read();
      if (chunk === null) break;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }
}

async function writeLine(stream: Stream, obj: unknown): Promise<void> {
  await stream.write(Buffer.from(JSON.stringify(obj) + "\n", "utf8"));
}

function makeGrantKeysAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signMemberJwt = (ws: string, device: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws,
        device,
        sub: "user-lin",
        email: "lin@example.com",
        name: "Lin",
        role: "owner",
        iat: nowSec - 10,
        exp: nowSec + 3600,
        sid: "sid-sessions-e2e",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signMemberJwt };
}

function httpCall(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

interface DaemonHandle {
  child: ChildProcess;
  ctrl: Duplex;
  messages: Record<string, unknown>[];
  stderr: () => string;
  meshAddr: () => string | null;
  mcpPort: () => number | null;
  sendCtrl: (obj: Record<string, unknown>) => void;
  waitExit: (ms?: number) => Promise<number | null>;
}

function startStation(
  bin: string,
  data: string,
  pionReaderBin: string,
  extraEnv: Record<string, string> = {},
): DaemonHandle {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_NO_DISCOVERY: "1",
    STILLFAIL_NO_DHT: "1",
    STILLFAIL_PION_READER: pionReaderBin,
  };
  delete env.STILLFAIL_PION_SESSIONS_HOST;
  Object.assign(env, extraEnv);
  const child = spawn(
    bin,
    ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5"],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env,
    },
  );
  liveChildren.add(child);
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
    child.once("exit", (code) => {
      liveChildren.delete(child);
      resolve(code);
    });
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
    mcpPort: () => {
      for (const m of messages) {
        if (m.serving === "mcp" && typeof m.port === "number" && m.port > 0) return m.port;
      }
      return null;
    },
    sendCtrl: (obj) => { ctrl.write(JSON.stringify(obj) + "\n"); },
    waitExit: (ms = 8_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        exitPromise.finally(() => { if (timer !== undefined) clearTimeout(timer); }),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`station did not exit in ${ms}ms; stderr:\n${errText}`)), ms);
          timer.unref();
        }),
      ]);
    },
  };
}

async function openAdminConn(ep: Endpoint, stationId: string, addr: string, credential: string) {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, ADMIN_ALPN);
  const ctrl = await conn.openBi();
  await writeLine(ctrl, { credential });
  const ctrlReader = new LineReader(ctrl);
  const helloReply = await ctrlReader.line();
  return { conn, ctrl, ctrlReader, helloReply };
}

async function adminCall(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<{ status: number; body: string }> {
  const stream = await conn.openBi();
  await writeLine(stream, { method, path, headers });
  if (body && body.length > 0) await stream.write(body);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.ok(head && typeof head.status === "number", `expected admin head, got ${JSON.stringify(head)}`);
  const respBody = await reader.rest();
  return { status: head.status, body: respBody.toString("utf8") };
}

async function peerRpcRaw(
  ep: Endpoint,
  stationId: string,
  addr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail?: Buffer,
): Promise<Record<string, unknown>> {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, PEER_BYTES_ALPN);
  try {
    const stream = await conn.openBi();
    const env: Record<string, unknown> = { workspace, request };
    if (binaryTail) env.bytes = true;
    await stream.write(Buffer.from(JSON.stringify(env) + "\n"));
    if (binaryTail && binaryTail.length > 0) await stream.write(binaryTail);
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
    return JSON.parse(headerStr);
  } finally {
    await conn.close(0, "done");
  }
}

after(async () => {
  // Collect live extra PIDs (workers, background jobs) AND any identity-verified detached
  // `stillfail-runner` + child processes recorded under this test's own `<data>/run/runners/*.json` files.
  const targets = new Map<number, boolean>();
  for (const p of liveExtraPids) {
    if (p > 1 && p !== process.pid && p !== process.ppid) targets.set(p, true);
  }
  liveExtraPids.clear();
  for (const d of dirs) {
    for (const t of collectOwnedRunnerTargets(d, dirs)) {
      targets.set(t.pid, (targets.get(t.pid) ?? false) || t.killGroup);
    }
  }
  const killedPids: Array<{ pid: number; killGroup: boolean }> = [];
  for (const [p, killGroup] of targets) {
    if (isAlive(p) || (killGroup && isGroupAlive(p))) {
      killedPids.push({ pid: p, killGroup });
      if (killGroup) {
        try { process.kill(-p, "SIGKILL"); } catch {}
      }
      try { process.kill(p, "SIGKILL"); } catch {}
    }
  }
  const childExits: Promise<void>[] = [];
  for (const c of Array.from(liveChildren)) {
    liveChildren.delete(c);
    if (c.exitCode === null && c.signalCode === null) {
      childExits.push(new Promise<void>((resolve) => c.once("exit", () => resolve())));
      try { if (c.pid) process.kill(-c.pid, "SIGKILL"); } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  // Wait for every killed process/group to finish exiting before `after()` returns so `setup-env.mjs`'s
  // `process.on("exit")` orphan detector never races with asynchronous kernel teardown.
  if (killedPids.length > 0) {
    await until(
      "cleanup pids exited",
      () => killedPids.every(({ pid, killGroup }) => !isAlive(pid) && (!killGroup || !isGroupAlive(pid))),
      3_000,
    ).catch(() => {});
  }
  if (childExits.length > 0) {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(childExits),
        new Promise<void>((r) => { t = setTimeout(r, 3_000); t.unref?.(); }),
      ]);
    } finally {
      if (t !== undefined) clearTimeout(t);
    }
  }
  const toClose = endpoints.splice(0);
  if (toClose.length > 0) {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(toClose.map((ep) => ep.close())),
        new Promise<void>((r) => { t = setTimeout(r, 2000); t.unref?.(); }),
      ]);
    } finally {
      if (t !== undefined) clearTimeout(t);
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  }
});

function resolveRunnerBinary(): string | null {
  const fromEnv = process.env.STILLFAIL_RUNNER?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const local = join(root, "station/native/runner/target/release/stillfail-runner");
  if (existsSync(local)) return local;
  const home = process.env.HOME ?? "";
  if (home) {
    const cacheDir = join(home, ".cache/stillfail-native/runner");
    if (existsSync(cacheDir)) {
      for (const entry of readdirSync(cacheDir)) {
        const cand = join(cacheDir, entry, "stillfail-runner");
        if (existsSync(cand)) return cand;
      }
    }
  }
  return null;
}

test("W3-A2 G3: default stillfail-station-pion (no env flag) in-process sessions host closed loop and hot handover", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const ws = "ws-sessions-e2e";
  const data = freshDir("data");
  const driveRoot = join(data, "drive");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });

  const stationSeed = randomBytes(32);
  const peerSeed = randomBytes(32);
  const rogueSeed = randomBytes(32);
  const memberSeed = randomBytes(32);

  const tmpStationEp = await addon.bind({ secretKey: stationSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = tmpStationEp.id();
  await tmpStationEp.close();

  const peerEp = await addon.bind({ secretKey: peerSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const rogueEp = await addon.bind({ secretKey: rogueSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const memberEp = await addon.bind({ secretKey: memberSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(peerEp, rogueEp, memberEp);

  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Sessions Host E2E",
      name: "pion-sessions-e2e",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [{ id: peerEp.id(), name: "peer-e2e" }],
      revocations: [],
    }),
    { mode: 0o600 },
  );
  const runnerBin = resolveRunnerBinary();
  assert.ok(runnerBin, "stillfail-runner binary is required (never silently skip real runner turn E2E)");
  const mockBinDir = freshDir("mock-bin");
  const mockClaudePath = join(mockBinDir, "claude");
  // Deterministic mock Claude CLI wrapped by real `stillfail-runner`:
  // reads the `encode_runtime_prompt` JSON line on stdin, extracts `thread="..."` from the
  // `node.pendingAndFormat` `<message>` envelope, posts reply via `/mcp` `chat_post`, emits
  // standard Claude stream-json `assistant` + `result`, and exits cleanly!
  writeFileSync(
    mockClaudePath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const http = require("node:http");
const dbg = ${JSON.stringify(join(data, "mock-claude.log"))};
const log = (s) => { try { fs.appendFileSync(dbg, s + "\\n"); } catch {} };
log("start argv=" + JSON.stringify(process.argv));
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = process.env.STILLFAIL_MCP_URL || "";
const mcpIdx = process.argv.indexOf("--mcp-config");
if (!mcpUrl && mcpIdx >= 0 && process.argv[mcpIdx + 1]) {
  try {
    const cfg = JSON.parse(process.argv[mcpIdx + 1]);
    mcpUrl = cfg?.mcpServers?.stillfail?.url || "";
  } catch (e) { log("mcp parse err=" + e.message); }
}
const mcpToken = process.env.STILLFAIL_MCP_TOKEN || "";
log("mcpUrl=" + mcpUrl + " hasTok=" + (mcpToken.length > 0));
function postMcp(name, args) {
  if (!mcpUrl || !mcpToken) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(mcpUrl);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({
      hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + mcpToken, host: u.host, "content-length": Buffer.byteLength(body) },
    }, (res) => {
      let resp = "";
      res.on("data", (c) => resp += c);
      res.on("end", () => { log("mcp " + name + " status=" + res.statusCode + " body=" + resp); resolve(resp); });
    });
    req.on("error", (e) => { log("mcp err=" + e.message); resolve(""); });
    req.end(body);
  });
}
let waitingSteerTo = "";
rl.on("line", async (line) => {
  log("stdin=" + line);
  try {
    const msg = JSON.parse(line);
    const text = String(msg?.message?.content?.[0]?.text || msg?.message?.content || "");
    if (waitingSteerTo) {
      log("received_steer=" + text);
      // As the real CLI does, its next request (the one that reads the steered message) is said before what it writes;
      // a post the station held because it had not seen that yet is sent as written by its id (conversations.ts
      // \`held\`), each send one round trip after the station read the status.
      process.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: "requesting" }) + "\\n");
      let said = await postMcp("chat_post", { to: waitingSteerTo, text: "steered-ok: " + text });
      for (let i = 0, held; i < 50 && (held = /Held as (held-\\d+)/.exec(String(said))); i++) {
        said = await postMcp("chat_post", { to: waitingSteerTo, send: held[1], kind: "all_done", done: "handled steer" });
      }
      await postMcp("chat_state", { kind: "all_done", done: "handled steer" });
      waitingSteerTo = "";
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "steered" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "steered", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    const m = /thread="([^"]+)"/.exec(text);
    const to = m ? m[1] : "";
    log("parsed to=" + to);
    if (text.includes("STEER_WAIT_TURN") && to) {
      waitingSteerTo = to;
      log("waiting_for_steer");
      return;
    }
    if (text.includes("NO_STATE_TURN") && to) {
      // Intentionally omit kind/chat_state so worker exercises node.cardAsks on turn end!
      await postMcp("chat_post", { to, text: "no-state-reply" });
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "no-state-done" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "no-state-done", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    if (!to) {
      // Nudge follow-up (after NO_STATE_TURN): record state cleanly and finish turn!
      await postMcp("chat_state", { kind: "all_done", done: "nudged turn closed cleanly" });
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "nudged-done" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "nudged-done", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    await postMcp("chat_post", { to, text: "hello from real runner turn" });
    await postMcp("chat_state", { kind: "all_done", done: "replied in mock claude turn" });
    process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "mock-rt-sid" }) + "\\n");
  } catch (e) { log("line err=" + e.message); }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockClaudePath, 0o755);

  const profileHome = join(data, "profiles", "p-e2e-claude");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      driveRoots: [driveRoot],
      profiles: [
        { id: "p-e2e-claude", runtime: "claude", enabled: true, home: profileHome },
      ],
      // (a sandbox as sandbox.ts takes one: an l4es front door, of this station alone)
      sandboxes: [{ name: "local-docker", target: "{name}.ws-sessions-e2e@127.0.0.1" }],
    }) + "\n",
  );

  // 1. Start station #1 with default env (no STILLFAIL_PION_SESSIONS_HOST; pure async startup, zero nested pump_one!).
  const runnerEnv: Record<string, string> = {
    PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
    ...(runnerBin ? { STILLFAIL_RUNNER: runnerBin } : {}),
  };
  const s1 = startStation(stationBin, data, pionReaderBin, runnerEnv);
  let step = "s1_startup";
  let s2: DaemonHandle | undefined;
  try {
    await until("s1 ready", () => s1.messages.some((m) => m.ready === true));
    const addr1 = await until("s1 mesh addr", () => s1.meshAddr());
    const mcpPort1 = await until("s1 mcp port", () => s1.mcpPort());
    assert.ok(s1.child.pid && s1.child.pid > 1);

    assert.equal(
      findSessionsWorkerChildPid(s1.child.pid!),
      null,
      "in-process sessions host must NOT spawn a stillfail-pion --sessions child process",
    );
    // 2. Targeted single-owner routing: 2 sessions on separate threads; posting to thread 1 wakes ONLY session 1!
    step = "openAdminConn1";
    const memberJwt = signMemberJwt(ws, memberEp.id());
    const { conn: adminConn1, helloReply } = await openAdminConn(memberEp, stationId, addr1, memberJwt);
    assert.ok(helloReply && !helloReply.error && helloReply.ok !== false, `admin hello failed: ${JSON.stringify(helloReply)}`);

    step = "status1";
    const status1 = await adminCall(adminConn1, "GET", "/status");
    assert.equal(status1.status, 200, status1.body);
    const statusJson1 = JSON.parse(status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.enabled, true, status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.phase, "ready", status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.workerReady, true, status1.body);

    step = "createSessions";
    const create1 = await adminCall(adminConn1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Sessions Host E2E Chat 1", runtime: "claude" })));
    const create2 = await adminCall(adminConn1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Sessions Host E2E Chat 2", runtime: "claude" })));
    assert.ok(create1.status === 200 || create1.status === 201, create1.body);
    assert.ok(create2.status === 200 || create2.status === 201, create2.body);
    const s1Obj = JSON.parse(create1.body);
    const s2Obj = JSON.parse(create2.body);
    const sessionKey1: string = s1Obj.key;
    const sessionKey2: string = s2Obj.key;
    const threadId1: number = s1Obj.thread.id;

    const beforeMsgStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    const k1Before = beforeMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey1] ?? 0;
    const k2Before = beforeMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0;

    step = "postMessageToThread1Only";
    const msgResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello thread 1 only" })));
    assert.ok(msgResp.status === 200 || msgResp.status === 201, msgResp.body);

    const afterMsgStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    const k1After = afterMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey1] ?? 0;
    const k2After = afterMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0;
    assert.equal(k1After, k1Before + 1, `expected session 1 kicked once (${k1Before} -> ${k1After})`);
    assert.equal(k2After, k2Before, `unrelated session 2 MUST NOT be woken (${k2Before} -> ${k2After})`);

    // Mandatory REAL agent turn closed loop (no conditional skip!):
    // `--sessions` -> `node.pendingAndFormat` -> `store.markDelivered` -> `node.open` -> real `stillfail-runner`
    // -> mock `claude` -> `/mcp` `chat_post` -> assistant reply persisted in `entries` + `turns` row recorded!
    step = "realRunnerTurnClosedLoop";
    await until("real runner turn posted assistant reply into entries", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const row = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%hello from real runner turn%' LIMIT 1").get(threadId1) as { text: string } | undefined;
        return !!row;
      } finally {
        dbTurn.close();
      }
    }, 6_000);
    const turn1Row = await until("real runner turn ended with ended_at IS NOT NULL and outcome=completed", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const trow = dbTurn.prepare("SELECT id, ended_at, outcome, declared FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1").get(sessionKey1) as { id: string; ended_at: number | null; outcome: string | null; declared: string | null } | undefined;
        return trow && trow.id && trow.ended_at !== null && trow.outcome === "completed" ? trow : null;
      } finally {
        dbTurn.close();
      }
    }, 4_000);
    assert.equal(turn1Row.declared, "all_done", `turn1 ${turn1Row.id} expected declared=all_done`);

    // Adversarial E2E 1 (Opus R4 P0 regression guard): mock agent calls `chat_post` WITHOUT `kind`/`chat_state`
    // and exits -> verifies `node.cardAsks` completes turn cleanly and records `turns.ended_at IS NOT NULL`!
    step = "noStateTurnCardAsks";
    const noStateResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "NO_STATE_TURN" })));
    assert.ok(noStateResp.status === 200 || noStateResp.status === 201, noStateResp.body);
    await until("no-state turn replied and ended_at recorded via node.cardAsks (+ nudge settled)", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const msg = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%no-state-reply%' LIMIT 1").get(threadId1);
        const rows = dbTurn.prepare("SELECT id, kind, ended_at, outcome FROM turns WHERE session_key = ? AND id != ? ORDER BY started_at ASC").all(sessionKey1, turn1Row.id) as Array<{ id: string; kind: string; ended_at: number | null; outcome: string | null }>;
        return !!msg && rows.length >= 2 && rows.every((r) => r.ended_at !== null && r.outcome === "completed");
      } finally {
        dbTurn.close();
      }
    }, 6_000);

    // Adversarial E2E 2 (Opus R4 P0 regression guard): send a second message (`steer`) while a turn is in progress
    // -> verifies `node.timed` succeeds and steer delivers the EXACT payload text to the running mock agent!
    step = "inFlightSteerNodeTimed";
    const steerStartResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "STEER_WAIT_TURN" })));
    assert.ok(steerStartResp.status === 200 || steerStartResp.status === 201, steerStartResp.body);
    await until("mock agent entered waiting_for_steer", () => {
      const p = join(data, "mock-claude.log");
      return existsSync(p) && readFileSync(p, "utf8").includes("waiting_for_steer");
    }, 5_000);
    const steerMsgResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "steer-followup-payload" })));
    assert.ok(steerMsgResp.status === 200 || steerMsgResp.status === 201, steerMsgResp.body);
    await until("in-flight steer delivered exact payload via node.timed and replied", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const msg = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%steered-ok:%steer-followup-payload%' LIMIT 1").get(threadId1);
        return !!msg;
      } finally {
        dbTurn.close();
      }
    }, 6_000);

    const afterTurnStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    assert.equal(afterTurnStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0, k2Before, "unrelated session 2 must still never be woken");
    // Regression guard: `node.open` must return `"profile"` so Turn 1 -> NO_STATE_TURN -> nudge -> STEER_WAIT_TURN
    // all reuse the SAME warm runner without spurious stale-profile disposes!
    assert.equal(
      s1.stderr().includes("ending the process from before the session was changed"),
      false,
      `warm runner must not be spuriously disposed between turns; stderr:\n${s1.stderr()}`,
    );
    const mockClaudeLog = readFileSync(join(data, "mock-claude.log"), "utf8");
    // (a turn's process is `claude -p`; the machine's own login asked as the station starts, `claude auth status`
    // (accounts/machine.ts), is none)
    const mockStarts = mockClaudeLog.split("\n").filter((ln) => ln.startsWith("start argv=") && ln.includes('"-p"')).length;
    assert.equal(mockStarts, 1, `expected single warm mock-claude process across all turns, got ${mockStarts}; log:\n${mockClaudeLog}`);

    // 3. `/mcp` real wiring: `chat_list`, `chat_state` (refuses when no active turn!), `#jobs` start/log/list/stop,
    //    and cross-workspace `job_log`/`job_stop` authorization denial!
    step = "mcpTools";
    const db1 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const tokRow = db1.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey1) as { token: string } | undefined;
    const tokRow2 = db1.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey2) as { token: string } | undefined;
    db1.close();
    assert.ok(tokRow?.token, "expected Bearer token for created session 1");
    assert.ok(tokRow2?.token, "expected Bearer token for created session 2");

    const mcpCallWithToken = async (port: number, token: string, name: string, args: Record<string, unknown>) =>
      httpCall(
        port,
        "POST",
        "/mcp",
        {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          host: `127.0.0.1:${port}`,
        },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      );
    const mcpCall = (port: number, name: string, args: Record<string, unknown>) =>
      mcpCallWithToken(port, tokRow!.token, name, args);

    const mcpList = await mcpCall(mcpPort1, "chat_list", {});
    assert.equal(mcpList.status, 200, mcpList.body);
    assert.ok(mcpList.body.includes("Sessions Host E2E Chat 1"), mcpList.body);

    // `/mcp` `chat_state` on idle session (no active turn) MUST return error — never fabricate turn or fake Recorded state!
    const idleState = await mcpCallWithToken(mcpPort1, tokRow2!.token, "chat_state", { kind: "waiting", for: "idle test", seconds: 60 });
    assert.equal(idleState.status, 200, idleState.body);
    assert.ok(idleState.body.includes('"isError":true'), `expected chat_state without active turn to fail, got: ${idleState.body}`);

    // Bypass host pre-check with an explicit non-matching turn ID -> MUST hit worker `Ok(Bool(false))` and return distinct worker message!
    const falseState = await mcpCallWithToken(mcpPort1, tokRow2!.token, "chat_state", { turn: "nonexistent-turn-id", kind: "waiting", for: "worker false test", seconds: 60 });
    assert.equal(falseState.status, 200, falseState.body);
    assert.ok(falseState.body.includes('"isError":true') && /no active turn/i.test(falseState.body), `expected a refusal naming no active turn, got: ${falseState.body}`);

    const survivorRunLog = join(data, "survivor-runs.log");
    // Runs until the test makes `survivor-stop` (at most 30 s), then writes a last line and exits 5.
    const survivorStop = join(data, "survivor-stop");
    const survivorCmd = `echo run >> ${JSON.stringify(survivorRunLog)} && echo hello-from-sessions-jobs && i=0; while [ ! -e ${JSON.stringify(survivorStop)} ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; echo survivor-done; exit 5`;
    const jobStart1 = await mcpCall(mcpPort1, "job_start", { command: survivorCmd, name: "e2e-survivor" });
    assert.equal(jobStart1.status, 200, jobStart1.body);
    assert.ok(!jobStart1.body.includes('"isError":true'), `jobStart1 error: ${jobStart1.body}`);
    const jobStart2 = await mcpCall(mcpPort1, "job_start", { command: "sleep 30", name: "e2e-stop-me" });
    assert.equal(jobStart2.status, 200, jobStart2.body);
    assert.ok(!jobStart2.body.includes('"isError":true'), `jobStart2 error: ${jobStart2.body}`);

    const dbJobs = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const survivorRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-survivor") as { id: string; pgid: number } | undefined;
    const stopRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-stop-me") as { id: string; pgid: number } | undefined;
    dbJobs.close();
    assert.ok(survivorRow && survivorRow.pgid > 1, "expected live survivor job pgid");
    assert.ok(stopRow && stopRow.pgid > 1, "expected live stop-me job pgid");
    liveExtraPids.add(survivorRow!.pgid);
    liveExtraPids.add(stopRow!.pgid);

    // Cross-workspace authorization: move session 2 to `ws-other`, verify session 2 CANNOT `job_log` or `job_stop` session 1's job!
    step = "crossWorkspaceJobAuth";
    const dbWs = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
    dbWs.prepare("UPDATE sessions SET ws = 'ws-other' WHERE key = ?").run(sessionKey2);
    dbWs.close();
    const xwsLog = await mcpCallWithToken(mcpPort1, tokRow2!.token, "job_log", { id: survivorRow!.id, lines: 10 });
    assert.equal(xwsLog.status, 200, xwsLog.body);
    // (Node's tools/jobs.ts says the job is another session's; the full Pion station says another workspace's)
    const otherOwner = /another session's|another workspace/;
    assert.ok(xwsLog.body.includes('"isError":true') && otherOwner.test(xwsLog.body), `expected cross-ws job_log refusal: ${xwsLog.body}`);
    const xwsStop = await mcpCallWithToken(mcpPort1, tokRow2!.token, "job_stop", { id: survivorRow!.id });
    assert.equal(xwsStop.status, 200, xwsStop.body);
    assert.ok(xwsStop.body.includes('"isError":true') && otherOwner.test(xwsStop.body), `expected cross-ws job_stop refusal: ${xwsStop.body}`);
    assert.equal(isAlive(survivorRow!.pgid), true, "cross-ws job_stop must not have killed survivor job");

    // Wait for `#jobs` stdout to flush to the job log file and verify via `/mcp` `job_log`!
    step = "jobLogAndStop";
    await until("job_log contains stdout line", async () => {
      const logRes = await mcpCall(mcpPort1, "job_log", { id: survivorRow!.id, lines: 20 });
      return logRes.status === 200 && logRes.body.includes("hello-from-sessions-jobs");
    });

    const jobListRes = await mcpCall(mcpPort1, "job_list", {});
    assert.equal(jobListRes.status, 200, jobListRes.body);
    assert.ok(jobListRes.body.includes(survivorRow!.id) && jobListRes.body.includes('\\"state\\":\\"running\\"'), jobListRes.body);

    const stopRes = await mcpCall(mcpPort1, "job_stop", { id: stopRow!.id });
    assert.equal(stopRes.status, 200, stopRes.body);
    await until("stop-me job exited", () => !isAlive(stopRow!.pgid));
    liveExtraPids.delete(stopRow!.pgid);

    // 4. `#remote` security boundaries: unauthorized rogue peer rejected BEFORE RemoteHost;
    //    authorized peer malicious `landed` + non-Colab sandbox rejected; zero leftover landing files.
    step = "remoteSecurity";
    const rogueResp = await peerRpcRaw(rogueEp, stationId, addr1, ws, { method: "sync.put", session: sessionKey1, mirror: "m1" }, Buffer.from("rogue"));
    assert.ok(typeof rogueResp.error === "string" && rogueResp.error.length > 0, `expected rogue peer refusal, got: ${JSON.stringify(rogueResp)}`);

    const nonColabResp = await peerRpcRaw(
      peerEp,
      stationId,
      addr1,
      ws,
      { method: "sync.put", sandbox: "local-docker", landed: "/etc/passwd", session: sessionKey1, mirror: "m1" },
      Buffer.from("fake-zst"),
    );
    assert.ok(typeof nonColabResp.error === "string" && nonColabResp.error.includes("cannot be called from another station"), `expected non-Colab sandbox refusal, got: ${JSON.stringify(nonColabResp)}`);

    const landingRootDir = join(data, "run", "landing");
    assert.equal(existsSync(landingRootDir), true, "expected <data>/run/landing to exist");
    assert.equal(statSync(landingRootDir).mode & 0o777, 0o700, "expected <data>/run/landing mode 0700");
    const landingPidDir = join(landingRootDir, String(s1.child.pid));
    if (existsSync(landingPidDir)) {
      assert.equal(readdirSync(landingPidDir).length, 0, "landing dir must have zero leftover files");
    }

    await adminConn1.close(0, "handover");

    // 5. Real async hot handover: S1 writes sessions snapshot -> closes in-process sessions host -> exits 0 -> S2 takes over.
    step = "asyncHandover";
    const handoverPath = join(data, "run", "handover.json");
    s1.sendCtrl({ op: "handover" });
    await until("unified handover.json written", () => existsSync(handoverPath));
    const hoRaw = readFileSync(handoverPath, "utf8");
    const hoParsed = JSON.parse(hoRaw);
    assert.ok(Array.isArray(hoParsed.sessions), `handover.json missing sessions array: ${hoRaw}`);
    const snap1 = hoParsed.sessions.find((s: any) => s && s.key === sessionKey1);
    assert.ok(snap1 && typeof snap1 === "object", `handover.json missing real snapshot for ${sessionKey1}: ${hoRaw}`);

    // S1 exits cleanly on its own once `finish_async_handover` runs after closing the in-process sessions host.
    const s1Exit = await s1.waitExit();
    assert.equal(s1Exit, 0, `s1 should exit 0 after async handover, got ${s1Exit}; stderr:\n${s1.stderr()}`);
    assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must survive S1 handover exit");

    // Start S2 on the same data dir; verify S2 adopts snapshots, unlinks handover.json, and sees survivor job!
    step = "s2Takeover";
    const s2Handle = startStation(stationBin, data, pionReaderBin);
    s2 = s2Handle;
    await until("s2 ready", () => s2Handle.messages.some((m) => m.ready === true));
    const addr2 = await until("s2 mesh addr", () => s2Handle.meshAddr());
    const mcpPort2 = await until("s2 mcp port", () => s2Handle.mcpPort());
    assert.ok(s2Handle.child.pid && s2Handle.child.pid > 1);
    assert.equal(findSessionsWorkerChildPid(s2Handle.child.pid!), null, "s2 must run sessions in-process");
    await until("handover.json unlinked after s2 takeover", () => !existsSync(handoverPath));
    assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must remain alive after S2 takeover");

    const s2JobList = await mcpCall(mcpPort2, "job_list", {});
    assert.equal(s2JobList.status, 200, s2JobList.body);
    const s2JobsParsed = JSON.parse(JSON.parse(s2JobList.body).result.content[0].text) as Array<{ name: string; state: string }>;
    const survivorView = s2JobsParsed.find((j) => j.name === "e2e-survivor");
    assert.ok(survivorView && survivorView.state === "running", `S2 job_list missing survivor: ${s2JobList.body}`);
    // Regression guard (#9427 + W3-A2): S2 MUST adopt the surviving job PGID via `node.recordedGroups`
    // + `node.follow` with restarts === 0, NEVER re-spawning the user command a second time!
    const dbAfterTakeover = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const adoptedSurvivor = dbAfterTakeover.prepare("SELECT pgid, restarts FROM jobs WHERE id = ?").get(survivorRow!.id) as { pgid: number; restarts: number } | undefined;
    dbAfterTakeover.close();
    assert.equal(adoptedSurvivor?.pgid, survivorRow!.pgid, "S2 must follow surviving job pgid without double-spawning");
    assert.equal(adoptedSurvivor?.restarts, 0, "S2 must adopt live survivor job with restarts=0");
    const runLines = readFileSync(survivorRunLog, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(runLines.length, 1, `survivor job command MUST have run exactly once across handover, got ${runLines.length}`);

    // The survivor's end after the takeover: S2 follows it (`node.follow`), reads the code its shell wrote to the
    // exit file and ends it in `#jobs`; the output it wrote after S1 left is in its log (no pipe to S1 broke).
    step = "followedSurvivorEnds";
    writeFileSync(survivorStop, "");
    const survivorEnded = await until("S2 ends the followed survivor job", () => {
      const dbEnd = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const row = dbEnd.prepare("SELECT state, exit_code FROM jobs WHERE id = ?").get(survivorRow!.id) as { state: string; exit_code: number | null } | undefined;
        return row && row.state !== "running" ? row : null;
      } finally {
        dbEnd.close();
      }
    }, 10_000);
    assert.equal(survivorEnded.state, "exited", JSON.stringify(survivorEnded));
    assert.equal(survivorEnded.exit_code, 5, JSON.stringify(survivorEnded));
    const survivorLog = await mcpCall(mcpPort2, "job_log", { id: survivorRow!.id, lines: 20 });
    assert.ok(survivorLog.status === 200 && survivorLog.body.includes("survivor-done"), survivorLog.body);
    liveExtraPids.delete(survivorRow!.pgid);

    const { conn: adminConn2 } = await openAdminConn(memberEp, stationId, addr2, memberJwt);
    const status2 = await adminCall(adminConn2, "GET", "/status");
    assert.equal(status2.status, 200, status2.body);
    assert.equal(JSON.parse(status2.body).edge?.sessionsHost?.workerReady, true, status2.body);
    await adminConn2.close(0, "fail-stop-test");

    // 6. Clean stop of S2 with in-process sessions host.
    step = "cleanStop";
    s2.sendCtrl({ op: "stop" });
    const s2Exit = await s2.waitExit();
    assert.equal(s2Exit, 0, `expected clean exit code 0 on S2 stop, got ${s2Exit}; stderr:\n${s2.stderr()}`);

    const elapsedMs = Date.now() - t0;
    console.log(`[W3-A1 G3 E2E] passed in ${elapsedMs} ms (in-process sessions host, survivorJob=${survivorRow!.pgid})`);
  } catch (err) {
    const mockLogPath = join(data, "mock-claude.log");
    const mockLog = existsSync(mockLogPath) ? readFileSync(mockLogPath, "utf8") : "(no mock-claude.log)";
    let turnsDump = "(no db)";
    try {
      const dbDbg = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      turnsDump = JSON.stringify(dbDbg.prepare("SELECT id, session_key, kind, started_at, ended_at, outcome, declared FROM turns").all());
      dbDbg.close();
    } catch {}
    console.error(`[W3-A2 G3 E2E] failed at step=${step}; turns=${turnsDump}\nmockLog:\n${mockLog}\ns1.stderr:\n${s1.stderr()}\ns2.messages=${JSON.stringify(s2?.messages ?? [])}\ns2.stderr:\n${s2?.stderr() ?? "(no s2)"}`);
    throw err;
  }
});

test("W3-A2 fail-fast: STILLFAIL_PION_SESSIONS_HOST=0 exits non-zero immediately with zero --sessions worker", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const data = freshDir("optout");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion" }) + "\n");

  const s = startStation(stationBin, data, pionReaderBin, { STILLFAIL_PION_SESSIONS_HOST: "0" });
  const exitCode = await s.waitExit(5_000);
  assert.equal(exitCode, 1, `expected fail-fast exit code 1 for STILLFAIL_PION_SESSIONS_HOST=0, got ${exitCode}; stderr:\n${s.stderr()}`);
  assert.ok(s.stderr().includes("no longer supported"), `expected clear fail-fast message, got stderr:\n${s.stderr()}`);
  if (s.child.pid) {
    assert.equal(findSessionsWorkerChildPid(s.child.pid), null, "fail-fast opt-out must not spawn --sessions worker");
  }
  console.log(`[W3-A2 fail-fast] passed in ${Date.now() - t0} ms`);
});

test("Wave 4 P0: all 6 hosting classes (acp/agy, codex, dsh, cursor, copilot->cursor, pi) + legacy Node workspace preservation & warm ACP handover", { skip: process.platform === "win32", timeout: 60_000 }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const runnerBin = resolveRunnerBinary();
  assert.ok(runnerBin, "stillfail-runner binary is required");
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const ws = "ws-wave4-e2e";
  // Keep data dir path short so `<data>/run/runners/<runtime>-<hash>.sock` stays under Linux's 108-byte sun_path limit.
  const data = mkdtempSync(join(tmpdir(), "w4-"));
  dirs.push(data);
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "drive"), { recursive: true });
  mkdirSync(join(data, "runtimes", "cursor", "node_modules", "@cursor", "sdk"), { recursive: true });
  writeFileSync(join(data, "runtimes", "cursor", "node_modules", "@cursor", "sdk", "package.json"), "{}\n");
  mkdirSync(join(data, "runtimes", "copilot", "node_modules", "@microsoft", "copilot-sdk"), { recursive: true });
  writeFileSync(join(data, "runtimes", "copilot", "node_modules", "@microsoft", "copilot-sdk", "package.json"), "{}\n");

  const stationSeed = randomBytes(32);
  const memberSeed = randomBytes(32);
  const tmpEp = await addon.bind({ secretKey: stationSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = tmpEp.id();
  await tmpEp.close();
  const memberEp = await addon.bind({ secretKey: memberSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(memberEp);

  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Wave 4 All-Hosting E2E",
      name: "pion-wave4-e2e",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [],
      revocations: [],
    }),
    { mode: 0o600 },
  );

  const mockBinDir = freshDir("wave4-mock-bin");
  const mcpHelperSnippet = `
const fs = require("node:fs");
const readline = require("node:readline");
const http = require("node:http");
function postMcp(url, token, name, args) {
  if (!url || !token) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({
      hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token, host: u.host, "content-length": Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", () => resolve());
    req.end(body);
  });
}
// (the thread a prompt names, else the one its session last named, kept in its folder: a station's own prompt, a
// nudge's or TOOLS_LOST's, names none, as an agent remembers where it was)
function extractThread(text) {
  const matches = [...String(text || "").matchAll(/thread="([^"]+)"/g)];
  const kept = process.cwd() + "/.mock-thread";
  if (matches.length > 0) {
    const to = matches[matches.length - 1][1];
    try { fs.writeFileSync(kept, to); } catch {}
    return to;
  }
  try { return fs.readFileSync(kept, "utf8"); } catch { return ""; }
}
// (held while the test's flag is there: a turn under way as the station is handed over)
async function heldWhile(flag) {
  while (fs.existsSync(flag)) await new Promise((r) => setTimeout(r, 50));
}
`;

  // 1. Mock `agy` (ACP JSON-RPC: initialize -> session/new | session/load -> session/set_model -> session/prompt -> session/request_permission -> update -> end_turn + usage)
  const agyLog = join(data, "mock-agy.log");
  const agyEmptyCatalogFlag = join(data, "agy-empty-catalog.flag");
  const mockAgyPath = join(mockBinDir, "agy");
  writeFileSync(
    mockAgyPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const log = (s) => { try { fs.appendFileSync(${JSON.stringify(agyLog)}, s + "\\n"); } catch {} };
log("start pid=" + process.pid + " cwd=" + process.cwd());
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpToken = "";
let setModelSeen = "";
let pendingPrompt = null;
let sidSeq = 0;
rl.on("line", async (line) => {
  log("in=" + line);
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/load") {
    log("session_load_rejected=" + (msg.params?.sessionId || ""));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session not found" } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params?.mcpServers?.[0];
    mcpUrl = srv?.url || "";
    const auth = srv?.headers?.find((h) => h.name === "Authorization")?.value || "";
    mcpToken = auth.replace(/^Bearer\\s+/, "");
    sidSeq++;
    const sid = "agy-sid-" + sidSeq;
    log("session_new sid=" + sid + " cwd=" + (msg.params?.cwd || "") + " hasMcp=" + Boolean(mcpUrl && mcpToken));
    // (its conversation kept in its CLI's store, as the real CLI keeps it: a station taking the process up looks there)
    if (process.env.ANTIGRAVITY_GEMINI_DIR) {
      const store = process.env.ANTIGRAVITY_GEMINI_DIR + "/antigravity-cli/conversations";
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(store + "/" + sid + ".db", "");
    }
    if (fs.existsSync(${JSON.stringify(agyEmptyCatalogFlag)})) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        models: {
          currentModelId: "gemini-4-neon-medium",
          availableModels: [
            { modelId: "gemini-4-neon-low" },
            { modelId: "gemini-4-neon-medium" },
            { modelId: "gemini-4-neon-high" },
          ],
        },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_model") {
    setModelSeen = msg.params?.modelId || "";
    log("set_model=" + setModelSeen);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const txt = msg.params?.prompt?.[0]?.text || "";
    const to = extractThread(txt);
    pendingPrompt = { id: msg.id, to, txt, sid: msg.params?.sessionId || "agy-sid-1" };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: 99, method: "session/request_permission",
      params: { options: [{ kind: "reject_once", optionId: "opt-no" }, { kind: "allow_once", optionId: "opt-allow" }] },
    }) + "\\n");
    return;
  }
  if (msg.id === 99 && msg.result && pendingPrompt) {
    const chosen = msg.result?.outcome?.optionId || "";
    log("perm_reply=" + chosen);
    const p = pendingPrompt;
    pendingPrompt = null;
    await heldWhile(${JSON.stringify(join(data, "hold-agy"))});
    await postMcp(mcpUrl, mcpToken, "chat_post", { to: p.to, text: "agy-ok perm=" + chosen + " model=" + setModelSeen + " pid=" + p.id + " cwd=" + process.cwd() });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "agy turn ok" });
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: p.sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy-done" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: p.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 111, cachedReadTokens: 22, cachedWriteTokens: 0, outputTokens: 33 } },
    }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockAgyPath, 0o755);

  // 1b. Mock `devin` (authenticate + .devin/rules/stillfail.md + mode=bypass + usage_update)
  const devinLog = join(data, "mock-devin.log");
  const mockDevinPath = join(mockBinDir, "devin");
  writeFileSync(
    mockDevinPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const log = (s) => { try { fs.appendFileSync(${JSON.stringify(devinLog)}, s + "\\n"); } catch {} };
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpToken = "";
let authedKey = "";
let modeBypass = false;
let rulesOk = false;
rl.on("line", async (line) => {
  log("in=" + line);
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "authenticate") {
    authedKey = msg.params?._meta?.api_key || "";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params?.mcpServers?.[0];
    mcpUrl = srv?.url || "";
    const auth = srv?.headers?.find((h) => h.name === "Authorization")?.value || "";
    mcpToken = auth.replace(/^Bearer\\s+/, "");
    const addDir = msg.params?.additionalDirectories?.[0] || "";
    const ruleFile = addDir ? addDir + "/.devin/rules/stillfail.md" : "";
    rulesOk = Boolean(ruleFile && fs.existsSync(ruleFile) && fs.readFileSync(ruleFile, "utf8").includes("mcp__stillfail__chat_post"));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "devin-sid-1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "mode" && msg.params?.value === "bypass") modeBypass = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const txt = msg.params?.prompt?.[0]?.text || "";
    const to = extractThread(txt);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: {
        sessionId: "devin-sid-1",
        update: {
          sessionUpdate: "usage_update",
          used: 500, size: 128000,
          _meta: { "cognition.ai/inputTokens": 500, "cognition.ai/cachedReadTokens": 100, "cognition.ai/outputTokens": 75 },
        },
      },
    }) + "\\n");
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "devin-ok auth=" + authedKey + " bypass=" + modeBypass + " rules=" + rulesOk });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "devin turn ok" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockDevinPath, 0o755);

  // 1c. Mock `hermes` (version check >= 0.21.7 + <stillfail-context> prompt wrapping + hermesHome header)
  const hermesOldVerFlag = join(data, "hermes-old-version.flag");
  const mockHermesPath = join(mockBinDir, "hermes");
  writeFileSync(
    mockHermesPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpToken = "";
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    const ver = fs.existsSync(${JSON.stringify(hermesOldVerFlag)}) ? "0.21.6" : "0.22.0";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: ver } } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params?.mcpServers?.[0];
    mcpUrl = srv?.url || "";
    const auth = srv?.headers?.find((h) => h.name === "Authorization")?.value || "";
    mcpToken = auth.replace(/^Bearer\\s+/, "");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "hermes-sid-1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/set_model") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const txt = msg.params?.prompt?.[0]?.text || "";
    const to = extractThread(txt);
    const hasCtx = txt.includes("<stillfail-context>");
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "hermes-ok ctx=" + hasCtx });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "hermes turn ok" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockHermesPath, 0o755);

  // 1d. Mock `kiro-cli` (thought_level configOptions + steering/stillfail.md)
  const mockKiroPath = join(mockBinDir, "kiro-cli");
  writeFileSync(
    mockKiroPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpToken = "";
let thoughtSeen = "";
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params?.mcpServers?.[0];
    mcpUrl = srv?.url || "";
    const auth = srv?.headers?.find((h) => h.name === "Authorization")?.value || "";
    mcpToken = auth.replace(/^Bearer\\s+/, "");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: {
        sessionId: "kiro-sid-1",
        configOptions: [{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] }],
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "thought_level") thoughtSeen = msg.params?.value || "";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const txt = msg.params?.prompt?.[0]?.text || "";
    const to = extractThread(txt);
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "kiro-ok thought=" + thoughtSeen });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "kiro turn ok" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockKiroPath, 0o755);

  // 2. Mock `codex` (app-server JSON-RPC)
  const mockCodexPath = join(mockBinDir, "codex");
  writeFileSync(
    mockCodexPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpToken = "";
for (let i = 0; i < process.argv.length; i++) {
  const a = process.argv[i];
  const m = /mcp_servers\\.stillfail\\.url="([^"]+)"/.exec(a);
  if (m) mcpUrl = m[1];
  const tm = /Bearer\\s+([^"\\s\\\\]+)/.exec(a);
  if (tm) mcpToken = tm[1];
}
let turnSeq = 0;
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    const raw = JSON.stringify(msg.params || {});
    const um = /"(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp)"/.exec(raw);
    if (um) mcpUrl = um[1];
    const tm = /Bearer\\s+([a-f0-9]+)/i.exec(raw);
    if (tm) mcpToken = tm[1];
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "cx-thread-1" } } }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    turnSeq++;
    const tid = "cx-turn-" + turnSeq;
    const txt = msg.params?.input?.[0]?.text || "";
    const to = extractThread(txt);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "cx-thread-1", turn: { id: tid } } }) + "\\n");
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "codex-ok" });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "codex turn ok" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "cx-thread-1", turn: { id: tid, status: "completed" } } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockCodexPath, 0o755);

  // 3. Mock `dsh` (verifies --patch file was pre-written, handles open + prompt)
  const mockDshPath = join(mockBinDir, "dsh");
  writeFileSync(
    mockDshPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const patchIdx = process.argv.indexOf("--patch");
const patchFile = patchIdx >= 0 ? process.argv[patchIdx + 1] : "";
const patchOk = Boolean(patchFile && fs.existsSync(patchFile));
let mcpUrl = "";
if (patchOk) {
  const m = /"url":"(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp)"/.exec(fs.readFileSync(patchFile, "utf8"));
  if (m) mcpUrl = m[1];
}
const mcpToken = process.env.STILLFAIL_MCP_TOKEN || "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.op === "open") {
    process.stdout.write(JSON.stringify({ id: msg.id, session: "dsh-sid-1" }) + "\\n");
    return;
  }
  if (msg.op === "prompt") {
    const to = extractThread(msg.text || "");
    fs.appendFileSync(${JSON.stringify(join(data, "mock-dsh.log"))}, "prompt pid=" + process.pid + " " + String(msg.text || "").replace(/\\s+/g, " ") + "\\n");
    process.stdout.write(JSON.stringify({ ev: "event", type: "turn/start" }) + "\\n");
    await heldWhile(${JSON.stringify(join(data, "hold-dsh"))});
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "dsh-ok patch=" + patchOk });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "dsh turn ok" });
    process.stdout.write(JSON.stringify({ ev: "event", type: "turn/end", data: { reason: "stop" } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockDshPath, 0o755);

  // 4. Mock `node` bridge for `cursor` and `copilot` (both speak Cursor bridge NDJSON -> kind="cursor")
  const mockBridgeNodePath = join(mockBinDir, "mock-bridge-node");
  writeFileSync(
    mockBridgeNodePath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
const script = process.argv[2] || "";
const tag = script.includes("copilot") ? "copilot" : "cursor";
const mcpToken = process.env.STILLFAIL_MCP_TOKEN || "";
let mcpUrl = "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.op === "open") {
    mcpUrl = msg.mcpUrl || "";
    process.stdout.write(JSON.stringify({ id: msg.id, session: tag + "-sid-1" }) + "\\n");
    return;
  }
  if (msg.op === "prompt") {
    const to = extractThread(msg.text || "");
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: tag + "-ok" });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: tag + " turn ok" });
    process.stdout.write(JSON.stringify({ ev: "end", status: "finished" }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockBridgeNodePath, 0o755);

  // 5. Mock `pi` (get_state handshake + prompt + agent_settled)
  const mockPiPath = join(mockBinDir, "pi");
  writeFileSync(
    mockPiPath,
    `#!/usr/bin/env node
${mcpHelperSnippet}
let mcpUrl = "";
try { mcpUrl = JSON.parse(process.env.STILLFAIL_PI_SETUP || "{}").tools?.url || ""; } catch {}
const mcpToken = process.env.STILLFAIL_MCP_TOKEN || "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
    return;
  }
  if (msg.type === "prompt") {
    const to = extractThread(msg.message || "");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    await postMcp(mcpUrl, mcpToken, "chat_post", { to, text: "pi-ok" });
    await postMcp(mcpUrl, mcpToken, "chat_state", { kind: "all_done", done: "pi turn ok" });
    process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockPiPath, 0o755);

  const mkProfile = (id: string, runtime: string, extra: Record<string, unknown> = {}) => {
    const home = join(data, "homes", id);
    mkdirSync(home, { recursive: true });
    return { id, runtime, enabled: true, home, ...extra };
  };
  const agyProfHome = join(data, "homes", "p-agy");
  const devinProfHome = join(data, "homes", "p-devin");
  const hermesProfHome = join(data, "homes", "p-hermes");
  const kiroProfHome = join(data, "homes", "p-kiro");
  const cursorProfHome = join(data, "homes", "p-cursor");
  mkdirSync(join(devinProfHome, "devin", "data", "devin"), { recursive: true });
  writeFileSync(join(devinProfHome, "devin", "data", "devin", "credentials.toml"), 'windsurf_api_key = "wk-mock-devin-key"\n');
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      driveRoots: [join(data, "drive")],
      // (every runtime but Codex keeps its process warm, each idle one counted against this cap as hub.ts `evictIdle`
      // counts them: room for all eight here, so the legacy agy process is still warm for the handover below)
      maxWarmClaude: 16,
      profiles: [
        mkProfile("p-agy", "agy", { models: ["gemini-4-neon"] }),
        mkProfile("p-devin", "devin"),
        mkProfile("p-hermes", "hermes"),
        mkProfile("p-kiro", "kiro"),
        mkProfile("p-codex", "codex"),
        mkProfile("p-dsh", "dsh"),
        mkProfile("p-cursor", "cursor"),
        mkProfile("p-copilot", "copilot", { env: { COPILOT_GITHUB_TOKEN: "ghu_mock_copilot_token" } }),
        mkProfile("p-pi", "pi"),
      ],
    }) + "\n",
  );

  // Pre-create a legacy Node chat workspace directory `<data>/sessions/chat/c-legacy-agy/workspace`!
  const legacyAgyWs = join(data, "sessions", "chat", "c-legacy-agy", "workspace");
  mkdirSync(legacyAgyWs, { recursive: true });

  const envExtra: Record<string, string> = {
    PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
    STILLFAIL_RUNNER: runnerBin,
    STILLFAIL_NODE: mockBridgeNodePath,
    STILLFAIL_TEST_AGY_RETRY_MS: "1,1,1",
  };
  const s1 = startStation(stationBin, data, pionReaderBin, envExtra);
  let s2: DaemonHandle | undefined;
  let s3: DaemonHandle | undefined;
  let step = "start_s1";
  try {
    await until("s1 ready", () => s1.messages.some((m) => m.ready === true));
    const addr1 = await until("s1 mesh addr", () => s1.meshAddr());
    const memberJwt = signMemberJwt(ws, memberEp.id());
    const { conn: admin1 } = await openAdminConn(memberEp, stationId, addr1, memberJwt);

    const runOne = async (
      runtime: string,
      expectedText: string,
      opts?: { overrideLegacyWs?: string; model?: string; effort?: string; staleResumeSid?: string },
    ) => {
      step = `create_${runtime}`;
      const bodyObj: Record<string, unknown> = { title: `Wave4 ${runtime}`, runtime };
      if (opts?.model) bodyObj.model = opts.model;
      if (opts?.effort) bodyObj.effort = opts.effort;
      const cr = await adminCall(admin1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify(bodyObj)));
      assert.ok(cr.status === 200 || cr.status === 201, `${runtime} create failed: ${cr.body}`);
      const obj = JSON.parse(cr.body);
      const skey: string = obj.key;
      const tid: number = obj.thread.id;
      if (opts?.overrideLegacyWs || opts?.staleResumeSid || opts?.effort) {
        const dbPatch = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
        if (opts.overrideLegacyWs) {
          dbPatch.prepare("UPDATE sessions SET workspace = ?, cwd = NULL WHERE key = ?").run(opts.overrideLegacyWs, skey);
        }
        if (opts.staleResumeSid) {
          dbPatch.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(opts.staleResumeSid, skey);
        }
        if (opts.effort) {
          dbPatch.prepare("UPDATE sessions SET effort = ? WHERE key = ?").run(opts.effort, skey);
        }
        dbPatch.close();
      }
      step = `msg_${runtime}`;
      const mr = await adminCall(admin1, "POST", `/threads/${tid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: `hello ${runtime}` })));
      assert.ok(mr.status === 200 || mr.status === 201, `${runtime} msg failed: ${mr.body}`);
      step = `wait_${runtime}`;
      await until(`${runtime} assistant reply`, () => {
        const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
        try {
          const r = db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' ORDER BY rowid DESC LIMIT 1").get(tid) as { text: string } | undefined;
          return r && r.text.includes(expectedText) ? r : null;
        } finally {
          db.close();
        }
      }, 10_000);
      await until(`${runtime} turn completed`, () => {
        const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
        try {
          const t = db.prepare("SELECT ended_at, outcome, declared FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1").get(skey) as { ended_at: number | null; outcome: string | null; declared: string | null } | undefined;
          return t && t.ended_at !== null && t.outcome === "completed" && t.declared === "all_done" ? t : null;
        } finally {
          db.close();
        }
      }, 6_000);
      return { skey, tid };
    };

    // 1) ACP (`agy`) with legacy Node workspace preservation + agy_variant (`gemini-4-neon` + `high` -> `gemini-4-neon-high`)
    //    + permission auto-grant + UUID prompt id + KeptTranscript usage
    const agyRes = await runOne(
      "agy",
      `agy-ok perm=opt-allow model=gemini-4-neon-high`,
      { overrideLegacyWs: legacyAgyWs, model: "gemini-4-neon", effort: "high" },
    );
    const keptTranscript = join(agyProfHome, "agy", "sessions", "agy-sid-1.jsonl");
    assert.equal(existsSync(keptTranscript), true, `expected agy KeptTranscript at ${keptTranscript}`);
    const agyKeptText = readFileSync(keptTranscript, "utf8");
    assert.ok(agyKeptText.includes('"type":"usage"') && agyKeptText.includes('"inputTokens":111'), `expected agy usage in KeptTranscript: ${agyKeptText}`);
    const agyReplyRow = (() => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        return db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' ORDER BY rowid DESC LIMIT 1").get(agyRes.tid) as { text: string };
      } finally { db.close(); }
    })();
    assert.ok(agyReplyRow.text.includes(`cwd=${realpathSync(legacyAgyWs)}`), `expected legacy cwd in agy reply: ${agyReplyRow.text}`);
    assert.match(agyReplyRow.text, /pid=prompt:[0-9a-f-]{36}/, `expected UUID prompt id in agy reply: ${agyReplyRow.text}`);

    // 1b) ACP `session/load` failure -> fallback to `session/new` (P0-2 real-binary regression!)
    step = "agy_session_load_fallback";
    mkdirSync(join(agyProfHome, "agy", "sessions"), { recursive: true });
    writeFileSync(join(agyProfHome, "agy", "sessions", "stale-agy-sid.jsonl"), '{"type":"session","id":"stale-agy-sid"}\n');
    // (and its CLI still lists the conversation, as agy.ts `ensureConversation` asks before a load: the CLI refuses it)
    mkdirSync(join(agyProfHome, "agy", ".gemini", "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(join(agyProfHome, "agy", ".gemini", "antigravity-cli", "conversations", "stale-agy-sid.db"), "");
    const agyFallbackRes = await runOne("agy", "agy-ok perm=opt-allow", { staleResumeSid: "stale-agy-sid" });
    const agyLogAfterFallback = readFileSync(agyLog, "utf8");
    assert.ok(agyLogAfterFallback.includes("session_load_rejected=stale-agy-sid"), `expected session/load attempt before fallback:\n${agyLogAfterFallback}`);
    const dbFb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const fbRow = dbFb.prepare("SELECT runtime_session_id FROM sessions WHERE key = ?").get(agyFallbackRes.skey) as { runtime_session_id: string };
    dbFb.close();
    assert.ok(fbRow.runtime_session_id && fbRow.runtime_session_id !== "stale-agy-sid", `expected fresh runtime_session_id after session/load fallback, got: ${fbRow.runtime_session_id}`);

    // 1c) Agy empty model catalog -> AgyNoCatalog rejection (P1-4 real-binary regression!)
    step = "agy_no_catalog";
    const stderrBeforeNoCat = s1.stderr().length;
    writeFileSync(agyEmptyCatalogFlag, "1");
    const crNoCat = await adminCall(admin1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Wave4 agy-nocat", runtime: "agy", model: "gemini-4-neon" })));
    const noCatObj = JSON.parse(crNoCat.body);
    const noCatTid: number = noCatObj.thread.id;
    await adminCall(admin1, "POST", `/threads/${noCatTid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello nocat" })));
    const noCatRetryRe = /agy: Antigravity CLI could not load its model catalog: connection failed; retrying after 1 ms/g;
    await until("AgyNoCatalog error recorded and session task settled", () => {
      const recentErr = s1.stderr().slice(stderrBeforeNoCat);
      if ((recentErr.match(noCatRetryRe) ?? []).length < 3) return false;
      if (recentErr.includes("session task failed") && recentErr.includes(noCatObj.key)) {
        return true;
      }
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const r = db.prepare("SELECT text FROM entries WHERE thread = ? ORDER BY rowid DESC LIMIT 3").all(noCatTid) as Array<{ text: string }>;
        if (r.some((x) => x.text.includes("could not load its model catalog") || x.text.includes("connection failed"))) return true;
        // (the network's words before its prompt went: its start made again after a while, a few times, its message held:
        // sessions_actors transient_step, host_sessions net_retry.pion)
        const t = db.prepare("SELECT outcome, detail FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(noCatObj.key) as { outcome: string | null; detail: string | null } | undefined;
        return t?.outcome === "failed" && (t.detail ?? "").startsWith("network:");
      } finally { db.close(); }
    }, 8_000);
    const noCatRetries = s1.stderr().slice(stderrBeforeNoCat).match(noCatRetryRe) ?? [];
    assert.equal(noCatRetries.length, 3, `expected 3 AgyNoCatalog retries before failure, got ${noCatRetries.length}:\n${s1.stderr().slice(stderrBeforeNoCat)}`);
    const dbNoCat = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const noCatRow = dbNoCat.prepare("SELECT runtime_session_id FROM sessions WHERE key = ?").get(noCatObj.key) as { runtime_session_id: string | null };
    dbNoCat.close();
    assert.equal(noCatRow.runtime_session_id, null, `expected AgyNoCatalog rejection not to persist runtime_session_id, got: ${noCatRow.runtime_session_id}`);
    rmSync(agyEmptyCatalogFlag, { force: true });

    // 1d) Devin: authenticate + .devin/rules/stillfail.md + mode=bypass + usage_update KeptTranscript
    await runOne("devin", "devin-ok auth=wk-mock-devin-key bypass=true rules=true");
    const devinKept = join(devinProfHome, "devin", "sessions", "devin-sid-1.jsonl");
    assert.equal(existsSync(devinKept), true, `expected devin KeptTranscript at ${devinKept}`);
    const devinKeptTxt = readFileSync(devinKept, "utf8");
    assert.ok(devinKeptTxt.includes('"type":"usage"') && devinKeptTxt.includes('"inputTokens":400'), `expected devin usage in KeptTranscript: ${devinKeptTxt}`);

    // 1e) Hermes: version < 0.21.7 rejected, >= 0.21.7 succeeds with <stillfail-context> + hermesHome header
    step = "hermes_old_version";
    writeFileSync(hermesOldVerFlag, "1");
    const crOldH = await adminCall(admin1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Wave4 hermes-old", runtime: "hermes" })));
    const oldHObj = JSON.parse(crOldH.body);
    const oldHTid: number = oldHObj.thread.id;
    await adminCall(admin1, "POST", `/threads/${oldHTid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello old hermes" })));
    await until("Hermes < 0.21.7 rejected", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const r = db.prepare("SELECT text FROM entries WHERE thread = ? ORDER BY rowid DESC LIMIT 3").all(oldHTid) as Array<{ text: string }>;
        return r.some((x) => x.text.includes("0.21.7"));
      } finally { db.close(); }
    }, 8_000);
    rmSync(hermesOldVerFlag, { force: true });
    await runOne("hermes", "hermes-ok ctx=true");
    const hermesKept = join(hermesProfHome, "hermes", "sessions", "hermes-sid-1.jsonl");
    assert.equal(existsSync(hermesKept), true, `expected hermes KeptTranscript at ${hermesKept}`);
    assert.ok(readFileSync(hermesKept, "utf8").includes('"hermesHome"'), "expected hermesHome in Hermes KeptTranscript header");

    // 1f) Kiro: thought_level config option awaited in WaitReady
    await runOne("kiro", "kiro-ok thought=high", { effort: "high" });
    assert.equal(existsSync(join(kiroProfHome, "kiro", "sessions", "kiro-sid-1.jsonl")), true, "expected kiro KeptTranscript");

    // 2) Codex
    await runOne("codex", "codex-ok");
    // 3) DSH (pre-spawn patch.yml + open handshake)
    const dshRes = await runOne("dsh", "dsh-ok patch=true");
    // 4) Cursor (open handshake + cursor hosting + .cursor/rules/stillfail.mdc)
    await runOne("cursor", "cursor-ok");
    const cursorStationDir = join(cursorProfHome, "cursor", "station");
    assert.equal(existsSync(cursorStationDir), true, `expected cursor rules station dir at ${cursorStationDir}`);
    // 5) Copilot (open handshake + cursor hosting!)
    await runOne("copilot", "copilot-ok");
    // 6) Pi (get_state handshake + pi hosting)
    await runOne("pi", "pi-ok");

    await admin1.close(0, "handover");

    // 7) Hot handover S1 -> S2: verify S2 adopts warm `agy` runner on legacy workspace with ZERO respawn!
    step = "handover_agy";
    const legacyAgyRealCwd = realpathSync(legacyAgyWs);
    const countLegacyAgyStarts = (logText: string): number =>
      logText.split("\n").filter((ln) => ln.startsWith("start pid=") && ln.includes(`cwd=${legacyAgyRealCwd}`)).length;
    const agyStartsBeforeHandover = countLegacyAgyStarts(readFileSync(agyLog, "utf8"));
    assert.equal(agyStartsBeforeHandover, 1, `expected exactly 1 legacy agy start before handover, got ${agyStartsBeforeHandover}`);
    const handoverPath = join(data, "run", "handover.json");
    s1.sendCtrl({ op: "handover" });
    await until("handover.json written", () => existsSync(handoverPath));
    assert.equal(await s1.waitExit(), 0);

    s2 = startStation(stationBin, data, pionReaderBin, envExtra);
    await until("s2 ready", () => s2!.messages.some((m) => m.ready === true));
    const addr2 = await until("s2 mesh addr", () => s2!.meshAddr());
    await until("handover.json consumed", () => !existsSync(handoverPath));

    const { conn: admin2 } = await openAdminConn(memberEp, stationId, addr2, memberJwt);
    const mr2 = await adminCall(admin2, "POST", `/threads/${agyRes.tid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello agy after handover" })));
    assert.ok(mr2.status === 200 || mr2.status === 201, mr2.body);
    await until("agy turn 2 completed after handover", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const cnt = db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL AND outcome = 'completed'").get(agyRes.skey) as { n: number };
        return cnt && cnt.n >= 2;
      } finally {
        db.close();
      }
    }, 10_000);
    const agyLogText = readFileSync(agyLog, "utf8");
    const agyStartsAfterHandover = countLegacyAgyStarts(agyLogText);
    assert.equal(agyStartsAfterHandover, agyStartsBeforeHandover, `expected warm agy runner adopted across handover without respawn (${agyStartsBeforeHandover} -> ${agyStartsAfterHandover}):\n${agyLogText}`);
    // Its second turn spoke to the next station (the agents' door moved to another port): its own post there, and both
    // turns ended all_done. Held of the station host (pion/station-host), which opens a warm process's session again
    // where the door moved, when the run says it is that host (STILLFAIL_STATION_HOST=1); the full Pion station
    // (pion/station-main) does not yet.
    const movesTools = process.env.STILLFAIL_STATION_HOST === "1";
    const lastTurns = (key: string, tid: number) => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        return {
          posts: (db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' ORDER BY rowid").all(tid) as { text: string }[]).map((r) => r.text),
          declared: (db.prepare("SELECT declared FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY started_at").all(key) as { declared: string | null }[]).map((r) => r.declared),
        };
      } finally {
        db.close();
      }
    };
    const agyAfter = lastTurns(agyRes.skey, agyRes.tid);
    if (movesTools) assert.ok(agyAfter.posts.length >= 2 && agyAfter.posts.at(-1)!.startsWith("agy-ok") && agyAfter.posts.at(-1) !== agyAfter.posts.at(-2), `expected agy's second post on the next station: ${JSON.stringify(agyAfter)}`);
    if (movesTools) assert.ok(agyAfter.declared.filter((d) => d === "all_done").length >= 2, `expected both agy turns all_done: ${JSON.stringify(agyAfter)}`);

    // 8) DeepSeek Harness, told the station's tools at the port before: its next turn speaks to the next station too.
    step = "handover_dsh";
    if (movesTools) {
    const mr3 = await adminCall(admin2, "POST", `/threads/${dshRes.tid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello dsh after handover" })));
    assert.ok(mr3.status === 200 || mr3.status === 201, mr3.body);
    await until("dsh turn 2 completed after handover with its post", () => {
      const now = lastTurns(dshRes.skey, dshRes.tid);
      return now.posts.length >= 2 && now.declared.filter((d) => d === "all_done").length >= 2 ? now : null;
    }, 10_000);

    // 9) A turn under way on each as the station is handed over again (the door moving once more): the next station
    // follows it to its end, what it said reaching nobody, and goes on in a process told its door with TOOLS_LOST
    // (sessions_actors `continue_undeclared_end_k`): a post of each there, the message given once.
    step = "handover_inflight";
    const holds = [join(data, "hold-agy"), join(data, "hold-dsh")];
    for (const f of holds) writeFileSync(f, "");
    const postsBefore = [lastTurns(agyRes.skey, agyRes.tid).posts.length, lastTurns(dshRes.skey, dshRes.tid).posts.length];
    for (const [tid, name] of [[agyRes.tid, "agy"], [dshRes.tid, "dsh"]] as const) {
      const r = await adminCall(admin2, "POST", `/threads/${tid}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: `held ${name} at the move` })));
      assert.ok(r.status === 200 || r.status === 201, r.body);
    }
    const given = (log: string, mark: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.includes(mark) && (l.includes("session/prompt") || l.startsWith("prompt "))).length : 0);
    await until("both turns under way", () => given(agyLog, "held agy at the move") === 1 && given(join(data, "mock-dsh.log"), "held dsh at the move") === 1, 10_000);
    await admin2.close(0, "handover");
    s2.sendCtrl({ op: "handover" });
    await until("handover.json written again", () => existsSync(handoverPath));
    assert.equal(await s2.waitExit(), 0);
    s3 = startStation(stationBin, data, pionReaderBin, envExtra);
    await until("s3 ready", () => s3!.messages.some((m) => m.ready === true));
    await until("handover.json consumed again", () => !existsSync(handoverPath));
    for (const f of holds) rmSync(f, { force: true });
    for (const [res, before] of [[agyRes, postsBefore[0]!], [dshRes, postsBefore[1]!]] as const) {
      await until(`${res.skey}: answered on the next station`, () => {
        const now = lastTurns(res.skey, res.tid);
        const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
        try {
          const last = db.prepare("SELECT kind, declared, ended_at FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(res.skey) as { kind: string; declared: string | null; ended_at: number | null };
          const resumed = (db.prepare("SELECT count(*) AS n FROM turns WHERE session_key = ? AND kind = 'resume'").get(res.skey) as { n: number }).n;
          return now.posts.length > before && last.ended_at !== null && last.declared === "all_done" && resumed >= 1 ? now : null;
        } finally {
          db.close();
        }
      }, 20_000);
    }
    assert.equal(given(agyLog, "held agy at the move"), 1, "agy given its message once");
    assert.equal(given(join(data, "mock-dsh.log"), "held dsh at the move"), 1, "dsh given its message once");
    }
    if (!movesTools) await admin2.close(0, "done");
    const last = s3 ?? s2;
    last.sendCtrl({ op: "stop" });
    await last.waitExit();
    console.log(`[Wave 4 P0 All-Hosting E2E] passed in ${Date.now() - t0} ms`);
  } catch (err) {
    const agyLogText = existsSync(agyLog) ? readFileSync(agyLog, "utf8") : "(no agy log)";
    console.error(`[Wave 4 P0 E2E] failed at step=${step}\nagyLog:\n${agyLogText}\ns1.stderr:\n${s1.stderr()}\ns2.stderr:\n${s2?.stderr() ?? "(no s2)"}\ns3.stderr:\n${s3?.stderr() ?? "(no s3)"}`);
    throw err;
  }
});
