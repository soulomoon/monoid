// A fake Comma (the socket a Comma connect dials, `station/src/comma` wire): it records what a station sends and asks
// it, answers its requests with `answer`, and asks it (`request`) as Comma does. Shared by the black-box suites.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";

type Json = any;

export function encodeWsText(text: string): Buffer {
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

export function decodeWsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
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

export function threadTsOf(task: string): string {
  const h = createHash("sha256").update(task).digest();
  return `${h.readUInt32BE(0)}.${String(h.readUInt32BE(4) % 1_000_000).padStart(6, "0")}`;
}

export async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 15_000): Promise<T> {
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

export class FakeCommaServer {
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

