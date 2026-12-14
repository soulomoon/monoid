// Black-box `stillfail/http/1` web requests and WebSockets of another station (station/src/mesh/peer-http.ts
// `answer`, what a Node station's `/peer/<station>/<port>/<path>` sends) against `stillfail-station-pion`: the head's
// refusals, a service's answer as it comes (its headers as [name, value] pairs, its chunks undone, a body streamed both
// ways), and a WebSocket's messages framed both ways as a preview's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon, type Connection, type Stream } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

const PEER_HTTP_ALPN = Buffer.from("stillfail/http/1");
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;

/// jobs/preview.ts `frame`: a WebSocket message on a stream.
function frame(kind: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/// The frames a stream brings, after what its head left.
class Frames {
  private buf = Buffer.alloc(0);
  private reader: LineReader;
  constructor(reader: LineReader) {
    this.reader = reader;
  }
  async next(): Promise<[number, Buffer] | null> {
    for (;;) {
      if (this.buf.length >= 5) {
        const n = this.buf.readUInt32BE(1);
        if (this.buf.length >= 5 + n) {
          const got: [number, Buffer] = [this.buf[0]!, this.buf.subarray(5, 5 + n)];
          this.buf = this.buf.subarray(5 + n);
          return got;
        }
      }
      const more = await this.reader.chunk();
      if (more === null) return null;
      this.buf = Buffer.concat([this.buf, more]);
    }
  }
}

type Answer = { head: { status: number; headers: [string, string][] }; body: Buffer };

/// One request on its own stream: its head (and what is given with it), then each of `parts` as its own write.
async function ask(conn: Connection, head: object, parts: Buffer[] = [], withHead?: Buffer): Promise<Answer> {
  const stream = await conn.openBi();
  await stream.write(Buffer.concat([Buffer.from(JSON.stringify(head) + "\n"), withHead ?? Buffer.alloc(0)]));
  for (const p of parts) await stream.write(p);
  await stream.finish();
  const reader = new LineReader(stream);
  const line = await reader.line();
  return { head: line, body: await reader.rest() };
}

function header(a: Answer, name: string): string[] {
  return a.head.headers.filter(([k]) => k === name).map(([, v]) => v);
}

test("blackbox HTTP: another station's /peer web requests and WebSockets are served as peer-http.ts answers them", { skip, timeout: 60000 }, async () => {
  // The service on this machine.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const service = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url === "/hello") {
        res.setHeader("x-multi", ["1", "2"]);
        res.writeHead(200, { "content-type": "text/plain", "content-length": "2" }).end(req.method === "HEAD" ? undefined : "hi");
      } else if (req.url?.startsWith("/echo")) {
        const said = JSON.stringify({
          method: req.method, url: req.url, body: body.toString("utf8"), auth: req.headers.authorization ?? null,
          length: req.headers["content-length"] ?? null, chunked: req.headers["transfer-encoding"] ?? null,
          host: req.headers.host, stillfail: req.headers["x-stillfail-viewer"] ?? null, encoding: req.headers["accept-encoding"] ?? null,
        });
        res.writeHead(201, { "content-type": "application/json" }).end(said);
      } else if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        void held.then(() => res.end("data: two\n\n"));
      } else if (req.url === "/away") {
        res.writeHead(302, { location: `http://localhost:${port}/there?x=1` }).end();
      } else {
        res.writeHead(404).end("nothing here");
      }
    });
  });
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  const port = (service.address() as AddressInfo).port;
  // A WebSocket service choosing `chat` among what it is offered, echoing each message, answering a close.
  const sockets = createServer();
  const wss = new WebSocketServer({ server: sockets, handleProtocols: (offered) => (offered.has("chat") ? "chat" : false) });
  wss.on("connection", (ws, req) => {
    ws.send(`hello ${req.url}`);
    ws.on("message", (data, binary) => ws.send(data, { binary }));
  });
  await new Promise<void>((r) => sockets.listen(0, "127.0.0.1", r));
  const wsPort = (sockets.address() as AddressInfo).port;
  // A port nothing listens on.
  const gone = createServer();
  await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
  const deadPort = (gone.address() as AddressInfo).port;
  await new Promise<void>((r) => gone.close(() => r()));

  const a = stationDir({ language: "en" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const peerEp = await bound();
  const otherEp = await bound();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: peerEp.id(), name: "b", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: null,
    joined: [{ workspace: "w2", workspace_name: "Other", name: "a", peers: [{ id: a.id, name: "a", ips: [] }, { id: otherEp.id(), name: "c", ips: [] }], revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  try {
    const mesh = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${mesh}`;
    const conn = await peerEp.connect({ id: a.id, relays: [], ips: [at] }, PEER_HTTP_ALPN);

    // 1. The head's refusals, each a plain answer, the connection kept for the next request.
    const refused = async (head: object, status: number, words: RegExp) => {
      const got = await ask(conn, head);
      assert.equal(got.head.status, status, `${JSON.stringify(head)}: ${got.body.toString()}`);
      assert.deepEqual(got.head.headers, [["content-type", "text/plain; charset=utf-8"]]);
      assert.match(got.body.toString("utf8"), words);
    };
    await refused({ workspace: "w1", port: 0, method: "GET", path: "/", headers: [], body: false }, 400, /^port: 1 to 65535$/);
    await refused({ workspace: "w1", port: 70000, method: "GET", path: "/", headers: [], body: false }, 400, /^port: 1 to 65535$/);
    await refused({ workspace: "w1", port: 8080.5, method: "GET", path: "/", headers: [], body: false }, 400, /^port: 1 to 65535$/);
    await refused({ workspace: "w1", port, method: "GET", path: "hello", headers: [], body: false }, 400, /^path: from \/$/);
    await refused({ workspace: "w2", port, method: "GET", path: "/hello", headers: [], body: false }, 403, /not admitted/);
    await refused({ workspace: "w1", port: deadPort, method: "GET", path: "/", headers: [], body: false }, 502, new RegExp(`localhost:${deadPort}`));
    await refused({ workspace: "w1", port, method: "GE T", path: "/", headers: [], body: false }, 400, /GE T/);

    // 2. An answer's head as [name, value] pairs, repeats kept, its body whole; HEAD has none.
    const hello = await ask(conn, { workspace: "w1", port, method: "GET", path: "/hello", headers: [["accept", "*/*"]], body: false });
    assert.equal(hello.head.status, 200);
    assert.deepEqual(header(hello, "x-multi"), ["1", "2"]);
    assert.deepEqual(header(hello, "content-type"), ["text/plain"]);
    assert.ok(hello.head.headers.every(([k]) => k === k.toLowerCase() && k !== "connection" && k !== "transfer-encoding"), JSON.stringify(hello.head));
    assert.equal(hello.body.toString(), "hi");
    const headOnly = await ask(conn, { workspace: "w1", port, method: "HEAD", path: "/hello", headers: [], body: false });
    assert.equal(headOnly.head.status, 200);
    assert.equal(headOnly.body.length, 0);

    // 3. A body with its length, in pieces, its first with the head; the asker's own authorization goes to the service, the
    // station's own headers do not, and its encodings are the asker's.
    const sized = await ask(
      conn,
      { workspace: "w1", port, method: "POST", path: "/echo?a=1", headers: [["content-type", "text/plain"], ["content-length", "11"], ["Authorization", "Bearer t"], ["x-stillfail-viewer", "lin@example.com"], ["accept-encoding", "gzip"]], body: true },
      [Buffer.from(" world")],
      Buffer.from("hello"),
    );
    assert.equal(sized.head.status, 201, sized.body.toString());
    assert.deepEqual(JSON.parse(sized.body.toString()), {
      method: "POST", url: "/echo?a=1", body: "hello world", auth: "Bearer t", length: "11", chunked: null, host: `localhost:${port}`, stillfail: null, encoding: "gzip",
    });
    // A body of no said length goes in chunks.
    const big = randomBytes(200_000).toString("hex");
    const chunked = await ask(conn, { workspace: "w1", port, method: "PUT", path: "/echo", headers: [], body: true }, [Buffer.from(big.slice(0, 150_000)), Buffer.from(big.slice(150_000))]);
    const echoed = JSON.parse(chunked.body.toString());
    assert.equal(echoed.chunked, "chunked");
    assert.equal(echoed.body, big);
    assert.equal(echoed.method, "PUT");

    // 4. An event stream's events come as they are said, not with its end.
    const events = await conn.openBi();
    await writeLine(events, { workspace: "w1", port, method: "GET", path: "/stream", headers: [], body: false });
    await events.finish();
    const er = new LineReader(events);
    const eh = await er.line();
    assert.equal(eh.status, 200);
    assert.deepEqual(eh.headers.filter(([k]: [string]) => k === "content-type"), [["content-type", "text/event-stream"]]);
    let seen = "";
    while (!seen.includes("data: one\n\n")) {
      const c = await er.chunk();
      assert.ok(c !== null, `the first event came before the end: ${seen}`);
      seen += c.toString();
    }
    release();
    seen += (await er.rest()).toString();
    assert.equal(seen, "data: one\n\ndata: two\n\n");

    // 5. A redirect to the service itself stays on its path.
    const away = await ask(conn, { workspace: "w1", port, method: "GET", path: "/away", headers: [], body: false });
    assert.equal(away.head.status, 302);
    assert.deepEqual(header(away, "location"), ["/there?x=1"]);

    // 6. A WebSocket: answered 101 with the sub-protocol the service chose, a message sent with the head taken, its
    // messages framed both ways, a close answered.
    const s: Stream = await conn.openBi();
    await s.write(Buffer.concat([
      Buffer.from(JSON.stringify({ workspace: "w1", port: wsPort, path: "/live?t=1", headers: [["sec-websocket-protocol", "other, chat"]], socket: true }) + "\n"),
      frame(TEXT, Buffer.from("first")),
    ]));
    const sr = new LineReader(s);
    const sh = await sr.line();
    assert.deepEqual(sh, { status: 101, headers: [["sec-websocket-protocol", "chat"]] });
    const frames = new Frames(sr);
    const said: string[] = [];
    for (let i = 0; i < 2; i++) {
      const f = await frames.next();
      assert.ok(f !== null && f[0] === TEXT);
      said.push(f[1].toString());
    }
    assert.deepEqual(said.sort(), ["first", "hello /live?t=1"]);
    const bin = randomBytes(70_000);
    await s.write(frame(BINARY, bin));
    const back = await frames.next();
    assert.ok(back !== null && back[0] === BINARY && Buffer.compare(back[1], bin) === 0, "binary echoed whole");
    const bye = Buffer.alloc(2 + 3);
    bye.writeUInt16BE(4001, 0);
    bye.write("bye", 2);
    await s.write(frame(CLOSE, bye));
    const closed = await frames.next();
    assert.ok(closed !== null && closed[0] === CLOSE && closed[1].readUInt16BE(0) === 4001 && closed[1].subarray(2).toString() === "bye", "close answered");
    // A WebSocket nothing serves: 502.
    const deadWs = await ask(conn, { workspace: "w1", port: deadPort, path: "/", headers: [], socket: true });
    assert.equal(deadWs.head.status, 502);
    assert.match(deadWs.body.toString(), new RegExp(`localhost:${deadPort}`));

    // 7. The asking station gone from its workspace: its connection is cut.
    const cut = new Promise<void>((resolve) => void conn.closed().then(() => resolve(), () => resolve()));
    membership.peers.splice(1, 1);
    p.push();
    await given("connection cut", async () => (await Promise.race([cut.then(() => true), new Promise<boolean>((r) => setImmediate(() => r(false)))])), station.err);
  } finally {
    await Promise.all([peerEp.close(), otherEp.close()]);
    await station.stop();
    service.closeAllConnections();
    service.close();
    wss.close();
    sockets.close();
  }
});
