// Real-binary `stillfail-pion` subprocess parity suite:
// - reader-program.test.ts: --version mode-list 1:1 parity against READER_MODES
// - cold-archive.test.ts: concurrent --builder packed workspace.pack/workspace.file isolation
// - builders-search.test.ts: POSIX FIFO MEMORY.md query + OS /proc/<pid>/fd strict zero-leak check
// - builders-front.test.ts: live --builder mesh Unix control socket listening handshake, error handling, clean exit 0 & socket cleanup
// - reader-serve.test.ts: live --data <dir> --serve <sock> Unix socket framed HTTP GET /admin/api/jobs/none & /admin/api/threads/1/entries

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { open as openAsync, type FileHandle } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { READER_MODES } from "../../../../station/test/reader-modes.ts";
import {
  SCHEMA,
  SCHEMA_VERSION,
  addArchiveColumns,
  addAutoTitleColumns,
  addCardOutcomes,
  addClientColumn,
  addConvColumn,
  addDefaultHidden,
  addDeferredFileColumns,
  addEditIndex,
  addJobRanAtColumn,
  addLedColumn,
  addLeftColumn,
  addLetterColumn,
  addLetters,
  addListState,
  addOpenerTitle,
  addPendingCards,
  addPendingSystemCards,
  addProjectColumns,
  addQueueColumns,
  addRuntimeSessionRuntime,
  addSessionTurns,
  addShareThreadColumn,
  addSizeColumn,
  addSmallJobColumn,
  addTellIndexes,
  addThreadIndexes,
  addThreadLinksColumn,
  addUsageColumns,
  addUsageCompactions,
  addUsageTotals,
  addWaitWatchColumn,
  addWatchColumn,
  addWorkspaceColumns,
} from "../../../../station/src/store/schema.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PIPE_END = 0xfffffffe;
const PIPE_FAILED = 0xfffffffd;
const PIPE_MOST = 1048576;

let templateDir = "";
let templateDbPath = "";

function hostTarget(): string {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "win32-x64";
  if (process.platform === "win32" && process.arch === "arm64") return "win32-arm64";
  return `${process.platform}-${process.arch}`;
}

function resolvePionReader(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = hostTarget();
  const ext = process.platform === "win32" ? ".exe" : "";
  const localBuild = join(REPO, "pion/station/_build", `stillfail-pion-${target}${ext}`);
  if (existsSync(localBuild)) return localBuild;
  const distBuild = join(REPO, "station/dist", `stillfail-pion${ext}`);
  if (existsSync(distBuild)) return distBuild;
  throw new Error("stillfail-pion binary not found; set STILLFAIL_PION_READER or build pion/station");
}

function initTemplateDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    db.exec(SCHEMA);
    addWorkspaceColumns(db);
    addArchiveColumns(db);
    addAutoTitleColumns(db);
    addClientColumn(db);
    addConvColumn(db);
    addDefaultHidden(db);
    addDeferredFileColumns(db);
    addEditIndex(db);
    addJobRanAtColumn(db);
    addLedColumn(db);
    addLeftColumn(db);
    addLetterColumn(db);
    addLetters(db);
    addListState(db);
    addOpenerTitle(db);
    addPendingCards(db);
    addPendingSystemCards(db);
    addProjectColumns(db);
    addQueueColumns(db);
    addRuntimeSessionRuntime(db);
    addSessionTurns(db);
    addShareThreadColumn(db);
    addSizeColumn(db);
    addSmallJobColumn(db);
    addTellIndexes(db);
    addThreadIndexes(db);
    addThreadLinksColumn(db);
    addUsageColumns(db);
    addUsageCompactions(db);
    addUsageTotals(db);
    addWaitWatchColumn(db);
    addWatchColumn(db);
    addCardOutcomes(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
  } finally {
    db.close();
  }
}

before(() => {
  templateDir = mkdtempSync(join(tmpdir(), "sf-brcp-tpl-"));
  templateDbPath = join(templateDir, "template.db");
  initTemplateDb(templateDbPath);
});

after(() => {
  if (templateDir) rmSync(templateDir, { recursive: true, force: true });
});

function copyTemplateDb(dstPath: string): DatabaseSync {
  copyFileSync(templateDbPath, dstPath);
  return new DatabaseSync(dstPath);
}

class JsonLineProc {
  readonly proc: ChildProcessWithoutNullStreams;
  #buf = "";
  #lines: any[] = [];
  #waiters: Array<() => void> = [];
  #closed = false;
  stderr = "";

  constructor(bin: string, args: string[]) {
    this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.#buf += chunk.toString("utf8");
      for (;;) {
        const nl = this.#buf.indexOf("\n");
        if (nl < 0) break;
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        if (line.length > 0) this.#lines.push(JSON.parse(line));
      }
      for (const w of this.#waiters.splice(0)) w();
    });
    this.proc.stderr.on("data", (c: Buffer) => { this.stderr += c.toString("utf8"); });
    this.proc.on("exit", () => {
      this.#closed = true;
      for (const w of this.#waiters.splice(0)) w();
    });
  }

  send(obj: unknown): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async next(pred?: (m: any) => boolean): Promise<any> {
    for (;;) {
      const idx = pred ? this.#lines.findIndex(pred) : this.#lines.length > 0 ? 0 : -1;
      if (idx >= 0) return this.#lines.splice(idx, 1)[0];
      if (this.#closed) throw new Error(`process exited early (stderr=${this.stderr})`);
      await new Promise<void>((r) => this.#waiters.push(r));
    }
  }

  async close(): Promise<number | null> {
    if (this.proc.exitCode === null) {
      this.proc.stdin.end();
      const timer = setTimeout(() => { if (this.proc.exitCode === null) this.proc.kill("SIGKILL"); }, 3000);
      await once(this.proc, "exit");
      clearTimeout(timer);
    }
    return this.proc.exitCode;
  }
}

function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function encodeStreamHead(connId: number, streamIdx = 0): Buffer {
  const b = Buffer.alloc(25);
  b.writeBigUInt64BE(BigInt(connId), 0);
  b[16] = 2;
  b.writeBigUInt64BE(BigInt(streamIdx), 17);
  return b;
}

function encodeFrames(payload: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; at < payload.length; at += PIPE_MOST) {
    const k = Math.min(PIPE_MOST, payload.length - at);
    parts.push(be32(k), payload.subarray(at, at + k));
  }
  parts.push(be32(PIPE_END));
  return Buffer.concat(parts);
}

function decodeFramedResponse(raw: Buffer): { head: any; text: string } {
  const chunks: Buffer[] = [];
  let at = 0;
  let sawEnd = false;
  while (at < raw.length) {
    const n = raw.readUInt32BE(at);
    at += 4;
    if (n === PIPE_END) { sawEnd = true; break; }
    assert.notEqual(n, PIPE_FAILED);
    chunks.push(raw.subarray(at, at + n));
    at += n;
  }
  assert.ok(sawEnd, "response ended with PIPE_END");
  const all = Buffer.concat(chunks);
  const nl = all.indexOf(0x0a);
  const head = JSON.parse(all.subarray(0, nl).toString("utf8"));
  const body = all.subarray(nl + 1);
  const decoded = head.headers?.["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body;
  return { head, text: decoded.toString("utf8") };
}

test("subprocess(reader-program): --version advertises every READER_MODES entry 1:1", { timeout: 10_000 }, () => {
  const bin = resolvePionReader();
  const out = spawnSync(bin, ["--version"], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const m = out.stdout.match(/modes:([^\s]+)/);
  assert.ok(m, `missing modes: in --version output: ${out.stdout}`);
  const advertised = new Set(m[1].split(",").filter(Boolean));
  for (const mode of Object.keys(READER_MODES)) {
    assert.ok(advertised.has(mode), `stillfail-pion --version missing READER_MODES entry: ${mode}`);
  }
});

test("subprocess(cold-archive): concurrent --builder packed workspace.pack and workspace.file isolation", { timeout: 10_000 }, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-packed-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  writeFileSync(join(wsA, "alpha.txt"), "alpha-content-12345");
  writeFileSync(join(wsB, "beta.txt"), "beta-content-67890");
  const archA = join(root, "ws-a.tar.zst");
  const archB = join(root, "ws-b.tar.zst");

  const proc = new JsonLineProc(bin, ["--builder", "packed", "--shell-dir", join(root, "shell")]);
  t.after(() => proc.close());

  proc.send({ id: "p1", op: "workspace.pack", dir: wsB, out: archB });
  const r1 = await proc.next((m) => m.id === "p1");
  assert.equal(r1.error, undefined, JSON.stringify(r1));

  // Concurrent workspace.pack(wsA) + workspace.file(archB, beta.txt) on the same worker.
  const outBeta = join(root, "beta.out");
  proc.send({ id: "p2", op: "workspace.pack", dir: wsA, out: archA });
  proc.send({ id: "p3", op: "workspace.file", path: archB, wanted: ["beta.txt"], out: outBeta });
  const [r2, r3] = await Promise.all([
    proc.next((m) => m.id === "p2"),
    proc.next((m) => m.id === "p3"),
  ]);
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  assert.equal(r3.found, true, JSON.stringify(r3));
  assert.equal(readFileSync(outBeta, "utf8"), "beta-content-67890");
  assert.equal(await proc.close(), 0);
});

test("subprocess(builders-search): POSIX FIFO MEMORY.md read and OS /proc/<pid>/fd strict zero-leak check", {
  timeout: 15_000,
  skip: process.platform !== "linux" && "POSIX /proc/<pid>/fd check runs on Linux",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-search-fifo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "stillfail.db");
  copyTemplateDb(dbPath).close();
  const memDir = join(root, "agent", "workspaces", "w1");
  mkdirSync(memDir, { recursive: true });
  const memFifo = join(memDir, "MEMORY.md");
  const mk = spawnSync("mkfifo", [memFifo]);
  assert.equal(mk.status, 0, "mkfifo MEMORY.md");

  const proc = new JsonLineProc(bin, ["--builder", "search", "--db", dbPath, "--data", root, "--sep", "/"]);
  t.after(() => proc.close());
  const pid = proc.proc.pid!;
  const asker = { workspace: "w1", email: "lin@example.com", role: "owner", sub: "u1" };
  proc.send({ type: "query", id: 1, query: "warmup", asker, kinds: ["chat"], limit: 5 });
  const warm = await proc.next((m) => m.id === 1);
  assert.ok(warm && !warm.error, JSON.stringify(warm));
  const fdsBefore = readdirSync(`/proc/${pid}/fd`).length;

  proc.send({ type: "query", id: 2, query: "fifo-needle", asker, kinds: ["memory"], limit: 5 });
  const writer = spawn("sh", ["-c", `printf 'line1\\nfifo-needle-hit\\n' > "$1"`, "sh", memFifo]);
  const [res] = await Promise.all([
    proc.next((m) => m.id === 2),
    once(writer, "exit"),
  ]);
  assert.ok(res && !res.error, JSON.stringify(res));
  assert.ok(JSON.stringify(res).includes("fifo-needle-hit"), "FIFO MEMORY.md match returned");

  proc.send({ type: "query", id: 3, query: "after", asker, kinds: ["chat"], limit: 5 });
  await proc.next((m) => m.id === 3);
  const fdsAfter = readdirSync(`/proc/${pid}/fd`).length;
  assert.equal(fdsAfter, fdsBefore, `FD count must match strictly: before=${fdsBefore}, after=${fdsAfter}`);
  assert.equal(await proc.close(), 0);
});

test("subprocess(builders-search): POSIX FIFO MEMORY.md dual-FD mid-P11 cancel of >8 MiB history search with strict 0 FD leak", {
  timeout: 20_000,
  skip: process.platform !== "linux" && "POSIX /proc/<pid>/fd dual-FD barrier runs on Linux",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-search-p11-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "stillfail.db");
  const db = copyTemplateDb(dbPath);
  db.exec(
    "INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, runtime_session_id, created_at, last_active_at, ws) VALUES " +
    "('s-chat','ember','s-chat','claude','cc','/w/s-chat','tok-s',NULL,10,10,'W1')," +
    "('h-a','ember','h-a','claude','cc','/w/h-a','tok-a','ha1',100,100,'WA')," +
    "('h-b','ember','h-b','claude','cc','/w/h-b','tok-b','hb1',90,90,'WB');" +
    "INSERT INTO threads(id, surface, channel, thread_ts, title, created_by, created_at) VALUES (1,'ember','ember','s-chat','s-chat','lin@example.com',10);" +
    "INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (1,'s-chat','ember',10);" +
    "INSERT INTO runtime_sessions(session_key, id, profile, runtime, at) VALUES " +
    "('h-a','ha1','cc','claude',100),('h-b','hb1','cc','claude',90);",
  );
  db.close();

  const chunkLine = `${JSON.stringify({ type: "assistant", message: { content: "x".repeat(4000) } })}\n`;
  const bigPad = chunkLine.repeat(2200); // ~8.93 MiB -> 2 x 8 MiB chunks across P11
  const dirA = join(root, "transcripts", "claude", "-w-h-a");
  const dirB = join(root, "transcripts", "claude", "-w-h-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(
    join(dirA, "ha1.jsonl"),
    bigPad + `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T10:00:00Z", message: { content: "alphaonlytoken" } })}\n`,
  );
  writeFileSync(
    join(dirB, "hb1.jsonl"),
    `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T10:30:00Z", message: { content: "betafirstchunk" } })}\n` +
    bigPad +
    `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T11:00:00Z", message: { content: "betafirstchunk betaonlytoken overlapcheck" } })}\n`,
  );

  const wgDir = join(root, "agent", "workspaces", "WG");
  mkdirSync(wgDir, { recursive: true });
  const fifoPath = join(wgDir, "MEMORY.md");
  assert.equal(spawnSync("mkfifo", [fifoPath]).status, 0, "mkfifo WG/MEMORY.md");

  const proc = new JsonLineProc(bin, ["--builder", "search", "--db", dbPath, "--data", root, "--sep", "/"]);
  t.after(() => proc.close());
  const pid = proc.proc.pid!;
  const askerA = { workspace: "WA", home: false, scopes: [] };
  const askerB = { workspace: "WB", home: false, scopes: [] };
  const askerGate = { workspace: "WG", home: false, scopes: [] };
  // >3x kernel pipe buffer invalid-JSON padding forces stdin reader thread to enqueue cancel+fence before FIFO unblocks (0 sleeps).
  const STDIN_FLUSH_PAD = `!${" ".repeat(1536 << 10)}\n`;

  proc.send({ type: "query", id: 1, query: "warmup", asker: askerA, kinds: ["chat"], limit: 5 });
  await proc.next((m) => m.id === 1);
  const fdBase = readdirSync(`/proc/${pid}/fd`).length;

  const openFdTargets = () => {
    const out: string[] = [];
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try { out.push(readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { /* closed */ }
    }
    return out;
  };

  const qHistA = JSON.stringify({ type: "query", id: 10, query: "alphaonlytoken", asker: askerA, kinds: ["history"] });
  const qHistB = JSON.stringify({ type: "query", id: 11, query: "betafirstchunk betaonlytoken overlapcheck", asker: askerB, kinds: ["history"] });
  const qGate = JSON.stringify({ type: "query", id: 13, query: "gateunused", asker: askerGate, kinds: ["chat", "memory"] });
  const openWriter = openAsync(fifoPath, "w");
  let gateFh: FileHandle | null = null;
  try {
    proc.proc.stdin.write(`${qHistA}\n${qHistB}\n${qGate}\n`);
    gateFh = await openWriter;
    const midTargets = openFdTargets();
    assert.ok(midTargets.some((p) => p.endsWith("ha1.jsonl")), `expected ha1.jsonl open at FIFO barrier: ${JSON.stringify(midTargets)}`);
    assert.ok(midTargets.some((p) => p.endsWith("hb1.jsonl")), `expected hb1.jsonl open at FIFO barrier: ${JSON.stringify(midTargets)}`);
    const cancelLine = JSON.stringify({ type: "cancel", id: 10 });
    const fenceLine = JSON.stringify({ type: "query", id: 14, query: "", asker: askerGate, kinds: ["memory"] });
    await new Promise<void>((res, rej) => {
      proc.proc.stdin.write(`${cancelLine}\n${fenceLine}\n${STDIN_FLUSH_PAD}`, (e) => (e ? rej(e) : res()));
    });
  } finally {
    if (gateFh !== null) {
      await gateFh.close();
    } else {
      try { closeSync(openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK)); } catch { /* ignore */ }
      await openWriter.then((fh) => fh.close()).catch(() => {});
    }
  }

  const replies = new Map<number, any>();
  const order: number[] = [];
  while (replies.size < 4) {
    const m = await proc.next((x) => typeof x.id === "number");
    replies.set(m.id, m);
    order.push(m.id);
  }
  assert.equal(replies.get(13)?.error, undefined, "FIFO gate query finished cleanly");
  assert.deepEqual(replies.get(14)?.groups, [], "empty fence query finished synchronously");
  assert.ok(order.indexOf(14) < order.indexOf(10), `expected fence (14) before cancelled (10), got ${JSON.stringify(order)}`);
  assert.equal(replies.get(10)?.error, "the search took too long");
  assert.equal(replies.get(11)?.error, undefined);
  assert.equal(replies.get(11)?.groups?.length, 1);
  assert.equal(replies.get(11)?.groups[0].kind, "history");
  assert.ok(replies.get(11)?.groups[0].hits[0].text.includes("betaonlytoken"));

  const fdAfter = readdirSync(`/proc/${pid}/fd`).length;
  assert.equal(fdAfter, fdBase, `strict 0 FD leak after dual-FD P11 cancel: before=${fdBase}, after=${fdAfter}`);
  assert.equal(await proc.close(), 0);
});

test("subprocess(builders-front): live --builder mesh Unix control socket listening handshake, error refusal, clean exit 0 & socket cleanup", {
  timeout: 10_000,
  skip: process.platform === "win32" && "Unix domain socket test",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-front-mesh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sock = join(root, "front.sock");
  const proc = new JsonLineProc(bin, ["--builder", "mesh", "--socket", sock, "--shell-dir", join(root, "shell")]);
  t.after(() => proc.close());

  const ready = await proc.next((m) => m.listening === sock);
  assert.equal(ready.listening, sock, "mesh front emitted deterministic listening line");
  assert.ok(existsSync(sock), "mesh front created Unix control socket");

  const reply = await new Promise<string>((resolveReply, reject) => {
    const client = createConnection(sock);
    let data = "";
    client.on("data", (c: Buffer) => {
      data += c.toString("utf8");
      if (data.includes("\n")) {
        client.end();
        resolveReply(data.trim());
      }
    });
    client.on("error", reject);
    client.on("connect", () => {
      client.write(`${JSON.stringify({ id: 1, op: "bogus.unknown.op" })}\n`);
    });
  });
  const parsed = JSON.parse(reply);
  assert.equal(parsed.id, 1);
  assert.ok(typeof parsed.error === "string" && parsed.error.length > 0, `unknown op refused cleanly: ${reply}`);

  // Live --builder mesh control-socket parity: bind + ALPN in-place update, lone-surrogate close drop,
  // wrong-key refusal, dscp 10 rebind + dscp 10.0 reuse, and 1e20 numeric id serialization.
  const openMeshCtl = async () => {
    const c = createConnection(sock);
    await new Promise<void>((res, rej) => c.once("connect", res).once("error", rej));
    const lines: string[] = [];
    const waiters: Array<() => void> = [];
    let buf = "";
    c.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        if (!line.startsWith('{"event":')) lines.push(line);
      }
      while (waiters.length > 0) waiters.shift()!();
    });
    const waitN = async (n: number) => {
      while (lines.length < n) await new Promise<void>((r) => waiters.push(r));
      return lines.slice(0, n);
    };
    return { c, lines, waitN };
  };

  const keyA = "11".repeat(32);
  const keyForeign = "22".repeat(32);
  const alpnMain = Buffer.from("stillfail/1").toString("hex");
  const alpnExtra = Buffer.from("stillfail/extra").toString("hex");
  const baseBind = (key: string, alpns: string[], extra: Record<string, unknown> = {}) => ({
    streams: join(root, "streams.sock"),
    key,
    options: { alpns, relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0", ...extra },
  });

  const ctl1 = await openMeshCtl();
  try {
    // 1. Bind + ALPN update in-place keeps same endpoint id & sockets
    ctl1.c.write(`${JSON.stringify({ id: 10, op: "bind", ...baseBind(keyA, [alpnMain]) })}\n`);
    const [b1Line] = await ctl1.waitN(1);
    const b1 = JSON.parse(b1Line!);
    assert.equal(b1.id, 10, `expected id=10, got ${b1Line}`);
    assert.ok(typeof b1.ok?.id === "string" && Array.isArray(b1.ok?.sockets), `bind ok: ${b1Line}`);

    ctl1.c.write(`${JSON.stringify({ id: 11, op: "bind", ...baseBind(keyA, [alpnMain, alpnExtra]) })}\n`);
    const [, b2Line] = await ctl1.waitN(2);
    const b2 = JSON.parse(b2Line!);
    assert.equal(b2.ok.id, b1.ok.id);
    assert.deepEqual(b2.ok.sockets, b1.ok.sockets, "ALPN update keeps same endpoint");

    // 2. Lone-surrogate `close` line is dropped (next `route` replies first) + wrong-key refusal
    ctl1.c.write(`{"id":999,"op":"close","bad":"\\uD800"}\n{"id":12,"op":"route","front":[],"routes":[],"alpn":null}\n`);
    const [, , r12Line] = await ctl1.waitN(3);
    const r12 = JSON.parse(r12Line!);
    assert.equal(r12.id, 12, `lone-surrogate close must be dropped; got ${r12Line}`);
    assert.equal(r12.ok, null);

    ctl1.c.write(`${JSON.stringify({ id: 13, op: "bind", ...baseBind(keyForeign, [alpnMain]) })}\n`);
    const [, , , wkLine] = await ctl1.waitN(4);
    const wk = JSON.parse(wkLine!);
    assert.equal(wk.id, 13);
    assert.match(String(wk.error), /another station's key/);

    // 3. Same-key dscp: 10 rebinds (same id, new sockets); numeric dscp: 10.0 reuses without rebinding
    ctl1.c.write(`${JSON.stringify({ id: 14, op: "bind", ...baseBind(keyA, [alpnMain], { dscp: 10 }) })}\n`);
    const [, , , , d10Line] = await ctl1.waitN(5);
    const d10 = JSON.parse(d10Line!);
    assert.equal(d10.ok.id, b1.ok.id);
    assert.notEqual(d10.ok.sockets.join(), b1.ok.sockets.join(), "dscp change binds a new endpoint");

    ctl1.c.write(
      `{"id":15,"op":"bind","streams":${JSON.stringify(join(root, "streams.sock"))},"key":${JSON.stringify(keyA)},"options":{"alpns":[${JSON.stringify(alpnMain)}],"relayUrls":[],"discovery":false,"bindAddr":"127.0.0.1:0","dscp":10.0}}\n`,
    );
    const [, , , , , d10fLine] = await ctl1.waitN(6);
    const d10f = JSON.parse(d10fLine!);
    assert.deepEqual(d10f.ok.sockets, d10.ok.sockets, "dscp: 10.0 reuses dscp: 10 endpoint");

    // 4. Non-safe-integer JS number parity: 1e20 -> 100000000000000000000
    ctl1.c.write(`{"id":1e20,"op":"route","front":[],"routes":[],"alpn":null}\n`);
    const [, , , , , , bigLine] = await ctl1.waitN(7);
    assert.ok(bigLine!.includes("100000000000000000000"), `1e20 serialized verbatim: ${bigLine}`);
  } finally {
    ctl1.c.destroy();
  }

  const code = await proc.close();
  assert.equal(code, 0, "mesh front exits cleanly with status 0 on stdin EOF");
  const afterCloseErr = await new Promise<NodeJS.ErrnoException>((resolveErr, rejectErr) => {
    const probe = createConnection(sock);
    probe.on("connect", () => {
      probe.destroy();
      rejectErr(new Error("mesh front socket still accepting connections after clean exit"));
    });
    probe.on("error", (err: NodeJS.ErrnoException) => resolveErr(err));
  });
  assert.ok(
    afterCloseErr.code === "ECONNREFUSED" || afterCloseErr.code === "ENOENT",
    `expected ECONNREFUSED/ENOENT after clean exit, got ${afterCloseErr.code}`,
  );
});

test("subprocess(reader-serve): live --data <dir> --serve <sock> Unix socket framed HTTP requests", {
  timeout: 15_000,
  skip: process.platform === "win32" && "Unix domain socket test",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-serve-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "stillfail.db");
  const db = copyTemplateDb(dbPath);
  db.exec(
    "INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('s1','chat','s1','claude','p1','/w/s1','tok-1',100,200,'w1');" +
    "INSERT INTO threads(id, surface, channel, thread_ts, title, created_by, created_at) VALUES (1,'ember','CHAT','1.0','Serve Test','lin@example.com',100);" +
    "INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (1,'s1','chat',100);" +
    "INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at) VALUES (1,1,'message','1.0','person','lin@example.com','hello-serve-parity',100);",
  );
  db.close();

  const sock = join(root, "serve.sock");
  const proc = new JsonLineProc(bin, ["--data", root, "--sep", "/", "--serve", sock]);
  t.after(() => proc.close());

  const listening = await proc.next((m) => typeof m.listening === "string");
  assert.equal(listening.listening, sock);

  const viewer = { email: "lin@example.com", name: "Lin", workspace: "w1", role: "owner", home: true };
  proc.send({
    set: {
      lastKnown: "SELECT MAX(n) AS n FROM entries WHERE thread = ?1",
      words: {
        en: {
          updateApp: "Please update", badN: "bad n", postOnlyStillfail: "stillfail only",
          emptyMessage: "empty message", renameOnlyStillfail: "rename stillfail only",
          nothingWaiting: "nothing waiting", updateClientForOption: "update client", movedThere: "moved there",
        },
        zh: {
          updateApp: "请更新", badN: "无效 n", postOnlyStillfail: "仅限站内对话",
          emptyMessage: "空消息", renameOnlyStillfail: "仅限站内改名",
          nothingWaiting: "无等待项", updateClientForOption: "请更新客户端", movedThere: "已迁走",
        },
      },
      oldestCore: 5000,
      countedFrom: 1000,
      movedFromBuild: 9000,
      build: "0.1.9500",
      runtimes: ["claude", "codex"],
      pending: [],
    },
    wall: 1750000000000,
  });
  proc.send({ viewer: { conn: 7, viewer, moved: false, floor: null }, wall: 1750000001000 });

  const askRaw = async (conn: number, method: string, path: string, body = "") => {
    const payload = Buffer.from(
      `${JSON.stringify({ method, path, headers: { "stillfail-build": "0.1.9500", "stillfail-runtimes": "claude,codex", "accept-encoding": "zstd", "stillfail-lang": "en" } })}\n${body}`,
      "utf8",
    );
    const wire = Buffer.concat([encodeStreamHead(conn), encodeFrames(payload)]);
    const raw = await new Promise<Buffer>((res, rej) => {
      const s = createConnection(sock);
      const chunks: Buffer[] = [];
      s.on("data", (c: Buffer) => chunks.push(c));
      s.on("end", () => res(Buffer.concat(chunks)));
      s.on("error", rej);
      s.on("connect", () => s.write(wire));
    });
    return decodeFramedResponse(raw);
  };
  const ask = (path: string) => askRaw(7, "GET", path);

  const missingJob = await ask("/admin/api/jobs/none");
  assert.equal(missingJob.head.status, 404, `expected 404 for unknown job, got ${JSON.stringify(missingJob.head)}`);

  const entriesRes = await ask("/admin/api/threads/1/entries");
  assert.equal(entriesRes.head.status, 200, `expected 200 for /admin/api/threads/1/entries, got ${JSON.stringify(entriesRes.head)} body=${entriesRes.text}`);
  assert.ok(entriesRes.text.includes("hello-serve-parity"), `expected seeded entry in body: ${entriesRes.text}`);

  // POST /admin/api/changed/sessions exact refusal parity (413 tooLarge & 400 badRequest)
  const tooLarge = await askRaw(7, "POST", "/admin/api/changed/sessions", " ".repeat(1_000_001));
  assert.equal(tooLarge.head.status, 413);
  assert.equal(JSON.parse(tooLarge.text).errorCode?.key, "station.refused.tooLarge");
  const badHeld = await askRaw(7, "POST", "/admin/api/changed/sessions", "{}");
  assert.equal(badHeld.head.status, 400);
  assert.equal(JSON.parse(badHeld.text).errorCode?.key, "station.refused.badRequest");

  // POST /admin/api/batch framed HTTP request
  const batchRes = await askRaw(7, "POST", "/admin/api/batch", JSON.stringify({ gets: ["/threads/1/entries"] }));
  assert.equal(batchRes.head.status, 200, `batch status: ${JSON.stringify(batchRes.head)} ${batchRes.text}`);
  assert.ok(batchRes.text.includes("hello-serve-parity"), `batch body: ${batchRes.text}`);

  // Foreign-workspace viewer conn (w2) cannot see w1 thread -> 404 unseen
  proc.send({
    viewer: { conn: 8, viewer: { email: "other@example.com", name: "Other", workspace: "w2", role: "member", home: false }, moved: false, floor: null },
    wall: 1750000002000,
  });
  const foreignRes = await askRaw(8, "GET", "/admin/api/threads/1/entries");
  assert.equal(foreignRes.head.status, 404, `foreign workspace viewer must get 404: ${JSON.stringify(foreignRes.head)}`);

  assert.equal(await proc.close(), 0);
});
