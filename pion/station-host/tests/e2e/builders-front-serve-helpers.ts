// Shared test helpers for `builders-front-serve-parity.test.ts`.
// Provides real-binary resolution, JSON-line subprocess driver, framed wire codec,
// raw front control/streams client, and full `--serve` SQLite fixture initialization.

import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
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
  addSessionWork,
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
import { installSessionListIndex } from "../../../../station/src/store/session-list-index.ts";
import { installSessionBindingsIndex } from "../../../../station/src/store/session-bindings-index.ts";
import { installArchiveMarkIndex } from "../../../../station/src/store/archive-mark-index.ts";
import { installCcIndex } from "../../../../station/src/store/cc-thread-index.ts";
import { installSessionChatIndex } from "../../../../station/src/store/session-chat-index.ts";
import { installLatestThreadIndex } from "../../../../station/src/store/latest-thread-index.ts";
import { installSessionCounts } from "../../../../station/src/store/session-counts.ts";
import { installSaidState } from "../../../../station/src/store/said-state.ts";
import { installArchiveLast } from "../../../../station/src/store/archive-last.ts";
import { installSessionUpJobs } from "../../../../station/src/store/session-up-jobs.ts";
import { installPostBlocks } from "../../../../station/src/store/post-blocks.ts";
import { installCardPosts } from "../../../../station/src/store/card-post-index.ts";
import { installClosedCardsIndex } from "../../../../station/src/store/legacy-closed-cards.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const GOLDEN_PATH = join(REPO, "station/test/fixtures/reader-serve/golden.json");
export const PIPE_END = 0xfffffffe;
export const PIPE_FAILED = 0xfffffffd;
export const PIPE_MOST = 1048576;
export const RUNTIME_KINDS = [
  "claude",
  "codex",
  "dsh",
  "grok",
  "cursor",
  "devin",
  "hermes",
  "agy",
  "pi",
  "copilot",
  "kiro",
  "fx",
  "acp",
  "mar",
];

export function resolvePionReader(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = `${process.platform}-${process.arch}`;
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const p of [
    join(REPO, "pion/station/_build", `stillfail-pion-${target}${ext}`),
    join(REPO, "station/dist", `stillfail-pion${ext}`),
  ]) {
    if (existsSync(p)) return p;
  }
  throw new Error("stillfail-pion binary not found; set STILLFAIL_PION_READER");
}

export class JsonLineProc {
  readonly proc: ChildProcessWithoutNullStreams;
  #buf = "";
  #lines: any[] = [];
  #waiters: Array<() => void> = [];
  #closed = false;
  stderr = "";

  constructor(bin: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
    this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env });
    this.proc.stdout.on("data", (c: Buffer) => {
      this.#buf += c.toString("utf8");
      for (let nl = this.#buf.indexOf("\n"); nl >= 0; nl = this.#buf.indexOf("\n")) {
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        if (line.length > 0) this.#lines.push(JSON.parse(line));
      }
      for (const w of this.#waiters.splice(0)) w();
    });
    this.proc.stderr.on("data", (c: Buffer) => {
      this.stderr += c.toString("utf8");
    });
    this.proc.on("exit", () => {
      this.#closed = true;
      for (const w of this.#waiters.splice(0)) w();
    });
  }

  send(obj: unknown): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  drain(): any[] {
    return this.#lines.splice(0);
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
      const timer = setTimeout(() => {
        if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
      }, 3000);
      await once(this.proc, "exit");
      clearTimeout(timer);
    }
    return this.proc.exitCode;
  }
}

export function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

export function encodeStreamHead(connId: number, streamIdx = 0): Buffer {
  const b = Buffer.alloc(25);
  b.writeBigUInt64BE(BigInt(connId), 0);
  b[16] = 2;
  b.writeBigUInt64BE(BigInt(streamIdx), 17);
  return b;
}

export function encodeFrames(payload: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; at < payload.length; at += PIPE_MOST) {
    const k = Math.min(PIPE_MOST, payload.length - at);
    parts.push(be32(k), payload.subarray(at, at + k));
  }
  parts.push(be32(PIPE_END));
  return Buffer.concat(parts);
}

export type FramedResp = { head: any; headKeys: string[]; headerKeys: string[]; body: Buffer; text: string };

export function decodeFramedResponse(raw: Buffer): FramedResp | null {
  if (raw.length === 0) return null;
  const chunks: Buffer[] = [];
  let at = 0;
  let sawEnd = false;
  while (at < raw.length) {
    assert.ok(at + 4 <= raw.length, `truncated frame header: rem=${raw.length - at}`);
    const n = raw.readUInt32BE(at);
    at += 4;
    if (n === PIPE_END) {
      sawEnd = true;
      break;
    }
    assert.notEqual(n, PIPE_FAILED, "unexpected PIPE_FAILED frame");
    assert.ok(n <= PIPE_MOST, `frame exceeds PIPE_MOST: ${n}`);
    assert.ok(at + n <= raw.length, `truncated frame: n=${n}`);
    chunks.push(raw.subarray(at, at + n));
    at += n;
  }
  assert.ok(sawEnd, "response stream missing PIPE_END terminator");
  assert.equal(at, raw.length, `unexpected ${raw.length - at} trailing byte(s)`);
  const all = Buffer.concat(chunks);
  const nl = all.indexOf(0x0a);
  assert.ok(nl >= 0, "response missing newline");
  const head = JSON.parse(all.subarray(0, nl).toString("utf8"));
  const body = all.subarray(nl + 1);
  const decoded = head.headers?.["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body;
  return {
    head,
    headKeys: Object.keys(head),
    headerKeys: head.headers && typeof head.headers === "object" ? Object.keys(head.headers) : [],
    body,
    text: decoded.toString("utf8"),
  };
}

export class RawFrontClient {
  readonly ctl: Socket;
  readonly streamsPath: string;
  readonly streamsServer: Server;
  #nextId = 1;
  #buf = "";
  #pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  #handStreams = new Map<string, Socket>();
  #handWaiters = new Map<string, (s: Socket) => void>();
  #incoming = new Map<string, Array<{ idx: number; kind: number; sock: Socket | null; initial: Buffer }>>();
  #inWaiters = new Map<string, Array<() => void>>();

  private constructor(ctl: Socket, streamsPath: string, streamsServer: Server) {
    this.ctl = ctl;
    this.streamsPath = streamsPath;
    this.streamsServer = streamsServer;
    ctl.on("data", (chunk: Buffer) => {
      this.#buf += chunk.toString("utf8");
      for (let at = this.#buf.indexOf("\n"); at >= 0; at = this.#buf.indexOf("\n")) {
        const line = this.#buf.slice(0, at);
        this.#buf = this.#buf.slice(at + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === "number") {
          const p = this.#pending.get(msg.id);
          if (p) {
            this.#pending.delete(msg.id);
            if (msg.error !== undefined) p.reject(new Error(String(msg.error)));
            else p.resolve(msg.ok);
          }
        }
      }
    });
    streamsServer.on("connection", (sock: Socket) => {
      let headBuf = Buffer.alloc(0);
      const onData = (c: Buffer) => {
        headBuf = Buffer.concat([headBuf, c]);
        if (headBuf.length < 17) return;
        const kind = headBuf[16];
        const need = kind === 1 ? 17 : 25;
        if (headBuf.length < need) return;
        sock.off("data", onData);
        const connId = headBuf.readBigUInt64BE(0).toString();
        const streamId = headBuf.readBigUInt64BE(8).toString();
        const rest = headBuf.subarray(need);
        if (kind === 1) {
          const key = `${connId}:${streamId}`;
          const w = this.#handWaiters.get(key);
          if (w) {
            this.#handWaiters.delete(key);
            w(sock);
          } else {
            this.#handStreams.set(key, sock);
          }
        } else {
          const idx = Number(headBuf.readBigUInt64BE(17));
          const list = this.#incoming.get(connId) ?? [];
          list.push({ idx, kind, sock: kind === 3 ? null : sock, initial: rest });
          this.#incoming.set(connId, list);
          if (kind === 3) sock.destroy();
          const ws = this.#inWaiters.get(connId);
          if (ws) for (const w of ws.splice(0)) w();
        }
      };
      sock.on("data", onData);
    });
  }

  static async open(frontSock: string, streamsPath: string): Promise<RawFrontClient> {
    const server = createServer();
    await new Promise<void>((res, rej) => server.once("error", rej).listen(streamsPath, res));
    const ctl = createConnection(frontSock);
    await new Promise<void>((res, rej) => ctl.once("connect", res).once("error", rej));
    return new RawFrontClient(ctl, streamsPath, server);
  }

  ask(op: string, fields: Record<string, unknown> = {}, onId?: (id: number) => void): Promise<any> {
    const id = this.#nextId++;
    if (onId) onId(id);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.ctl.write(`${JSON.stringify({ id, op, ...fields })}\n`);
    });
  }

  waitHand(connId: number, streamId: number): Promise<Socket> {
    const key = `${connId}:${streamId}`;
    const ready = this.#handStreams.get(key);
    if (ready) {
      this.#handStreams.delete(key);
      return Promise.resolve(ready);
    }
    return new Promise((resolve) => this.#handWaiters.set(key, resolve));
  }

  async nextIncoming(connId: number, wantIdx: number): Promise<{ kind: number; sock: Socket | null; initial: Buffer }> {
    const key = String(connId);
    for (;;) {
      const list = this.#incoming.get(key);
      if (list) {
        const at = list.findIndex((x) => x.idx === wantIdx);
        if (at >= 0) {
          const [item] = list.splice(at, 1);
          return { kind: item.kind, sock: item.sock, initial: item.initial };
        }
      }
      await new Promise<void>((r) => {
        const ws = this.#inWaiters.get(key) ?? [];
        ws.push(r);
        this.#inWaiters.set(key, ws);
      });
    }
  }

  async close(): Promise<void> {
    this.ctl.destroy();
    await new Promise<void>((r) => this.streamsServer.close(() => r()));
  }
}

export function readFramedStream(sock: Socket, initial: Buffer = Buffer.alloc(0)): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let raw: Buffer = Buffer.from(initial);
    const step = (): boolean => {
      while (raw.length >= 4) {
        const n = raw.readUInt32BE(0);
        if (n === PIPE_END) {
          sock.destroy();
          resolve(Buffer.concat(chunks));
          return true;
        }
        if (n === PIPE_FAILED) {
          sock.destroy();
          reject(new Error("PIPE_FAILED"));
          return true;
        }
        if (raw.length < 4 + n) break;
        chunks.push(raw.subarray(4, 4 + n));
        raw = raw.subarray(4 + n);
      }
      return false;
    };
    if (step()) return;
    sock.on("data", (c: Buffer) => {
      raw = Buffer.concat([raw, c]);
      step();
    });
    sock.on("error", reject);
  });
}

export function initFullServeDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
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
  addSessionWork(db, 1750000000000);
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
  installSessionListIndex(db);
  installSessionBindingsIndex(db);
  installArchiveMarkIndex(db);
  installCcIndex(db);
  installSessionChatIndex(db);
  installLatestThreadIndex(db);
  installSessionCounts(db);
  installSaidState(db);
  installArchiveLast(db);
  installSessionUpJobs(db);
  installPostBlocks(db);
  installCardPosts(db);
  installClosedCardsIndex(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}
