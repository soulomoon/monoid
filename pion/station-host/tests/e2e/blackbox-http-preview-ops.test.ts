// Black-box HTTP member-door parity tests (Batch 2A): preview-route (member door), built-at,
// host-info, disabled-runtimes, and network-settings against the compiled `stillfail-station-pion` binary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect as netConnect, createServer as netServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { RUNTIME_KINDS } from "../../../../station/src/agents/runtime.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

const WS_FRAME_TEXT = 1;
const WS_FRAME_BINARY = 2;
const WS_FRAME_CLOSE = 8;
function encodeWsFrame(kind: number, payload: Buffer): Buffer {
  const out = Buffer.alloc(5 + payload.length);
  out[0] = kind;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}
async function readWsFrame(lr: LineReader, state: { buf: Buffer }): Promise<[number, Buffer] | null> {
  while (state.buf.length < 5) {
    const chunk = await lr.chunk();
    if (chunk === null) {
      if (state.buf.length === 0) return null;
      throw new Error("truncated frame header");
    }
    state.buf = Buffer.concat([state.buf, chunk]);
  }
  const kind = state.buf[0]!;
  const len = state.buf.readUInt32BE(1);
  while (state.buf.length < 5 + len) {
    const chunk = await lr.chunk();
    if (chunk === null) throw new Error("truncated frame body");
    state.buf = Buffer.concat([state.buf, chunk]);
  }
  const payload = Buffer.from(state.buf.subarray(5, 5 + len));
  state.buf = state.buf.subarray(5 + len);
  return [kind, payload];
}

setupRetireHarness();

/// A service on `[::1]` alone, at a port whose `127.0.0.1` side refuses for as long as the test holds it: the preview
/// dials `127.0.0.1` first and falls back to `::1` only when refused there. A port the kernel gave a `::1` listener is
/// not reserved on `127.0.0.1`, where a concurrent suite's `bind(0)` may take it and accept (the dial then succeeds and
/// is closed: `connection closed`, 502). A connected socket of ours bound to `127.0.0.1:<port>` holds it (no `bind(0)`
/// is given a port in use at the same address) without listening, so a connection there is refused. Null without IPv6.
async function v6OnlyService(handler: Parameters<typeof createServer>[1]): Promise<{ v6: ReturnType<typeof createServer>; port: number; close: () => void } | null> {
  const sink: NetServer = netServer((sock) => sock.on("error", () => {}));
  await new Promise<void>((r) => sink.listen(0, "127.0.0.1", () => r()));
  const sinkPort = (sink.address() as AddressInfo).port;
  for (let attempt = 0; attempt < 20; attempt++) {
    const v6 = createServer(handler);
    try {
      await new Promise<void>((resolve, reject) => {
        v6.once("error", reject);
        v6.listen(0, "::1", () => resolve());
      });
    } catch {
      sink.close();
      return null;
    }
    const port = (v6.address() as AddressInfo).port;
    const held: Socket | null = await new Promise((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port: sinkPort, localAddress: "127.0.0.1", localPort: port });
      sock.once("connect", () => resolve(sock));
      sock.once("error", () => resolve(null));
    });
    if (held !== null) {
      held.on("error", () => {});
      const close = () => {
        held.destroy();
        v6.closeAllConnections?.();
        v6.close();
        sink.close();
      };
      return { v6, port, close };
    }
    // `127.0.0.1:<port>` is someone else's already: take another port.
    await new Promise<void>((r) => v6.close(() => r()));
  }
  sink.close();
  throw new Error("no ::1 port whose 127.0.0.1 side could be held in 20 tries");
}

async function bootStation(opts: {
  extraConfig?: Record<string, unknown>;
  extraEnv?: Record<string, string>;
  builtAt?: string;
  cloudExtra?: Record<string, unknown>;
  noLauncher?: boolean;
} = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    unrelated: true,
    network: { other: 1 },
    profiles: [
      { id: "p", name: "Claude", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" }, models: ["gpt-6-sol"] },
    ],
    ...(opts.extraConfig ?? {}),
  });
  writeFileSync(join(a.app, "BUILD"), "1300");
  writeFileSync(join(a.app, "CHANNEL"), "beta");
  if (opts.builtAt !== undefined) writeFileSync(join(a.app, "BUILT_AT"), opts.builtAt);
  symlinkSync(a.app, join(a.data, "app"));
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({
    ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [],
    ...(opts.cloudExtra ?? {}),
  }));
  const env: Record<string, string> = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    ...(opts.extraEnv ?? {}),
  };
  const station = await launch(a.data, a.app, env);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  if (!opts.cloudExtra?.origin) {
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  }
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "user-ana", email: "ana@example.com" }));
  const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  const joined = opts.cloudExtra?.provider === "comma"
    ? null
    : await openAdminConn(eps[4]!, a.id, at, signMemberJwt("w2", eps[4]!.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
  assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && (joined === null || joined.helloReply.ok));

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      {
        "content-type": "application/json",
        "stillfail-lang": "en",
        "stillfail-runtimes": RUNTIME_KINDS.join(","),
        "stillfail-profile-services": "1",
        ...extraHeaders,
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, station, owner, admin, member, viewer, joined, ask, config, close };
}

test("blackbox HTTP: preview-route member door (POST/GET /preview/:port/..., query, body, multi Set-Cookie, Location rewrite, framing strip, 502, RBAC)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/redirect") {
        const p = (service.address() as AddressInfo).port;
        res.writeHead(302, {
          location: `http://127.0.0.1:${p}/done?ok=1`,
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'",
        }).end();
        return;
      }
      res.writeHead(201, {
        "set-cookie": ["a=1", "b=2"],
        "x-seen": `${req.method} ${req.url} ${body}`,
        "x-frame-options": "SAMEORIGIN",
      }).end("hello");
    });
  }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => service.once("listening", r));
  const svcPort = (service.address() as AddressInfo).port;
  try {
    const r = await s.ask(s.member, "POST", `/preview/${svcPort}/api/x?q=1`, "hi", { "content-type": "text/plain" });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.headers["x-seen"], "POST /api/x?q=1 hi");
    assert.equal(r.headers["set-cookie"], "a=1, b=2");
    assert.equal(r.headers["x-frame-options"], undefined, "framing headers stripped");
    assert.equal(r.text, "hello");

    const redir = await s.ask(s.viewer, "GET", `/preview/${svcPort}/redirect`);
    assert.equal(redir.status, 302, redir.text);
    assert.equal(redir.headers["location"], "/done?ok=1");
    assert.equal(redir.headers["x-frame-options"], undefined);
    assert.equal(redir.headers["content-security-policy"], undefined);

    // Read-only viewer cannot POST to preview.
    assert.equal((await s.ask(s.viewer, "POST", `/preview/${svcPort}/api/x`, "hi")).status, 403);
    // Invalid port falls through to 404.
    assert.equal((await s.ask(s.member, "GET", "/preview/0/x")).status, 404);
    assert.equal((await s.ask(s.member, "GET", "/preview/abc/x")).status, 404);
    // Closed port returns 502.
    service.close();
    const dead = await s.ask(s.member, "GET", `/preview/${svcPort}/api/x`);
    assert.equal(dead.status, 502, dead.text);

    // Live WebSocket upgrade/framing proxy over member door (`socket: true`, station/test/preview.test.ts:87-249).
    const upstreamCloses: number[] = [];
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      handleProtocols: (protocols) => [...protocols][0] ?? false,
    });
    await new Promise<void>((r) => wss.once("listening", r));
    wss.on("connection", (ws, request) => {
      const h = (n: string) => (request.headers[n] as string | undefined) ?? "-";
      const seen = `${request.url} ${h("origin")} ${h("sec-websocket-protocol")} ${h("x-stillfail-mesh")}`;
      ws.on("close", (code) => upstreamCloses.push(code));
      ws.on("message", (data, isBinary) => {
        if (isBinary) return ws.send(data, { binary: true });
        const t = data.toString();
        if (t === "bye") return ws.close(4001, "done");
        ws.send(`${seen} | ${t}`);
      });
    });
    const wsPort = (wss.address() as AddressInfo).port;
    const openPreviewWs = async (c: typeof s.member, path: string, headers: Record<string, string> = {}) => {
      const stream = await c.conn.openBi();
      await writeLine(stream, { method: "GET", path, socket: true, headers });
      const lr = new LineReader(stream);
      const reply = (await lr.line()) as { status: number; headers?: Record<string, string> };
      return { stream, lr, reply };
    };
    try {
      // 1) Bidirectional text + binary + sub-protocol + Origin + strip x-stillfail-mesh + server close (4001, "done").
      const c1 = await openPreviewWs(s.member, `/admin/api/preview/${wsPort}/hmr?token=1`, {
        "sec-websocket-protocol": "vite-hmr",
        "x-stillfail-mesh": "secret",
      });
      assert.equal(c1.reply.status, 101);
      assert.equal(c1.reply.headers?.["sec-websocket-protocol"], "vite-hmr");
      const st1 = { buf: Buffer.alloc(0) };
      await c1.stream.write(encodeWsFrame(WS_FRAME_TEXT, Buffer.from("hi")));
      await c1.stream.write(encodeWsFrame(WS_FRAME_BINARY, Buffer.from([0, 1, 2])));
      const got1 = (await readWsFrame(c1.lr, st1))!;
      assert.deepEqual([got1[0], got1[1].toString()], [WS_FRAME_TEXT, `/hmr?token=1 http://localhost:${wsPort} vite-hmr - | hi`]);
      assert.deepEqual(await readWsFrame(c1.lr, st1), [WS_FRAME_BINARY, Buffer.from([0, 1, 2])]);
      await c1.stream.write(encodeWsFrame(WS_FRAME_TEXT, Buffer.from("bye")));
      const cls1 = (await readWsFrame(c1.lr, st1))!;
      assert.deepEqual([cls1[0], cls1[1].readUInt16BE(0), cls1[1].subarray(2).toString()], [WS_FRAME_CLOSE, 4001, "done"]);
      assert.equal(await readWsFrame(c1.lr, st1), null);
      await c1.stream.finish();
      await given("upstream close 4001 after server close", () => upstreamCloses.length === 1, s.station.err);
      assert.equal(upstreamCloses[0], 4001);

      // 2) Client close (4002, "leaving") answered by service's own close 4002.
      const c2 = await openPreviewWs(s.member, `/admin/api/preview/${wsPort}/`);
      assert.equal(c2.reply.status, 101);
      const st2 = { buf: Buffer.alloc(0) };
      await c2.stream.write(encodeWsFrame(WS_FRAME_CLOSE, Buffer.concat([Buffer.from([0x0f, 0xa2]), Buffer.from("leaving")])));
      const cls2 = (await readWsFrame(c2.lr, st2))!;
      assert.deepEqual([cls2[0], cls2[1].readUInt16BE(0)], [WS_FRAME_CLOSE, 4002]);
      await c2.stream.finish();
      await given("upstream close 4002 after client close", () => upstreamCloses.length === 2, s.station.err);
      assert.equal(upstreamCloses[1], 4002);

      // 3) Client EOF propagates close (1001) to upstream service.
      const closesBefore = upstreamCloses.length;
      const c3 = await openPreviewWs(s.member, `/admin/api/preview/${wsPort}/`);
      assert.equal(c3.reply.status, 101);
      await c3.stream.finish();
      await given("upstream close 1001 after client EOF", () => upstreamCloses.length > closesBefore, s.station.err);
      assert.equal(upstreamCloses[upstreamCloses.length - 1], 1001);

      // 4) RBAC (viewer -> 403), non-preview path (-> 404), and closed port (-> 502).
      const roWs = await openPreviewWs(s.viewer, `/admin/api/preview/${wsPort}/`);
      assert.equal(roWs.reply.status, 403);
      await roWs.stream.finish();
      const nonPreview = await openPreviewWs(s.member, "/admin/api/other");
      assert.equal(nonPreview.reply.status, 404);
      await nonPreview.stream.finish();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      const deadWs = await openPreviewWs(s.member, `/admin/api/preview/${wsPort}/`, { "stillfail-lang": "zh" });
      assert.equal(deadWs.reply.status, 502);
      const deadBody = (await deadWs.lr.rest()).toString("utf8");
      assert.ok(deadBody.includes(`localhost:${wsPort}`), deadBody);
      await deadWs.stream.finish();
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  } finally {
    service.close();
    await s.close();
  }
});

test("blackbox HTTP: preview-route hardening (CR/LF smuggling rejected, IPv6 ::1 fallback, SSE streaming, >16 MiB & binary intact, dedicated pool isolation)", { skip, timeout: 90000 }, async () => {
  const s = await bootStation();
  const seen: string[] = [];
  const held: Array<() => void> = [];
  const big = 17 * 1024 * 1024;
  const binExpected = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a]);
  const service = createServer((req, res) => {
    if (req.url === "/slow") {
      held.push(() => res.writeHead(200).end("slow-ok"));
      return;
    }
    if (req.url === "/fast") {
      res.writeHead(200).end("fast-ok");
      return;
    }
    if (req.url === "/bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(binExpected);
      return;
    }
    if (req.url === "/big") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(big) }).end(Buffer.alloc(big, 0x61));
      return;
    }
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: 1\n\n");
      const timer = setInterval(() => res.write(": ping\n\n"), 500);
      res.on("close", () => clearInterval(timer));
      return;
    }
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200).end("ok");
  }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => service.once("listening", r));
  const svcPort = (service.address() as AddressInfo).port;

  // Separate IPv6 ::1-only listener, its port refused on 127.0.0.1.
  const v6 = await v6OnlyService((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).end("v6-ok");
  });
  const v6Port = v6?.port ?? 0;

  try {
    // 1. CR/LF smuggling via path and via header value must be rejected before dialing upstream.
    const pathInject = await s.ask(
      s.viewer,
      "GET",
      `/preview/${svcPort}/x HTTP/1.1\r\nhost: 127.0.0.1:${svcPort}\r\n\r\nPOST /evil HTTP/1.1\r\nhost: 127.0.0.1:${svcPort}\r\nx-pad: `,
    );
    assert.equal(pathInject.status, 502, `path smuggling must fail 502, got ${pathInject.status}`);
    const hdrInject = await s.ask(s.viewer, "GET", `/preview/${svcPort}/ok`, undefined, {
      "x-test": `a\r\n\r\nPOST /evil-hdr HTTP/1.1\r\nhost: 127.0.0.1:${svcPort}\r\n\r\n`,
    });
    assert.equal(hdrInject.status, 502, `header smuggling must fail 502, got ${hdrInject.status}`);
    assert.deepEqual(seen, [], "upstream must never receive smuggled requests");

    // 2. IPv6 ::1 fallback when nothing listens on 127.0.0.1.
    if (v6Port > 0) {
      const r6 = await s.ask(s.member, "GET", `/preview/${v6Port}/hello`);
      assert.equal(r6.status, 200, r6.text);
      assert.equal(r6.text, "v6-ok");
    }

    // 3. Dedicated preview pool: 12 hanging previews must not starve fast preview or shared WaitPool routes.
    const slows = Array.from({ length: 12 }, () => s.ask(s.member, "GET", `/preview/${svcPort}/slow`));
    const deadline = Date.now() + 5000;
    while (held.length < 12 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(held.length, 12, `expected 12 held previews, got ${held.length}`);
    const tFast = Date.now();
    const [fastPrev, hostRes] = await Promise.all([
      s.ask(s.member, "GET", `/preview/${svcPort}/fast`),
      s.ask(s.owner, "GET", "/host"),
    ]);
    assert.equal(fastPrev.status, 200, fastPrev.text);
    assert.equal(fastPrev.text, "fast-ok");
    assert.equal(hostRes.status, 200, hostRes.text);
    assert.ok(Date.now() - tFast < 3000, `fast preview + /host took ${Date.now() - tFast} ms`);
    for (const release of held) release();
    const slowResults = await Promise.all(slows);
    for (const r of slowResults) assert.equal(r.status, 200, r.text);

    // 4. Binary bytes & >16 MiB body stream through intact without truncation.
    const binRes = await s.ask(s.member, "GET", `/preview/${svcPort}/bin`);
    assert.equal(binRes.status, 200);
    assert.equal(binRes.raw.toString("hex"), binExpected.toString("hex"));

    const bigRes = await s.ask(s.member, "GET", `/preview/${svcPort}/big`);
    assert.equal(bigRes.status, 200);
    assert.equal(bigRes.raw.length, big);

    // 5. SSE response head and first event arrive immediately without waiting for stream end.
    const tSse = Date.now();
    const sseStream = await s.member.conn.openBi();
    await writeLine(sseStream, { method: "GET", path: `/admin/api/preview/${svcPort}/sse`, headers: { "stillfail-lang": "en" } });
    await sseStream.finish();
    const reader = new LineReader(sseStream);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    assert.equal(head.headers["content-type"], "text/event-stream");
    let got = "";
    while (!got.includes("data: 1\n\n") && Date.now() - tSse < 3000) {
      const chunk = await reader.chunk();
      if (chunk === null) break;
      got += chunk.toString("utf8");
    }
    assert.ok(got.includes("data: 1\n\n"), `expected SSE first event, got ${JSON.stringify(got)}`);
    assert.ok(Date.now() - tSse < 3000, `SSE head+first event took ${Date.now() - tSse} ms`);
    sseStream.stop?.(0);
  } finally {
    service.closeAllConnections?.();
    service.close();
    v6?.close();
    await s.close();
  }
});

test("blackbox HTTP: built-at (BUILT_AT positive -> overview.builtAt; missing/0/invalid -> omitted)", { skip, timeout: 60000 }, async () => {
  // 1. Positive BUILT_AT exposed on member GET /overview.
  const s1 = await bootStation({ builtAt: "1795000000000\n" });
  try {
    const ov = await s1.ask(s1.owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.equal(ov.json.builtAt, 1795000000000);
  } finally {
    await s1.close();
  }
  // 2. Missing, zero, and invalid BUILT_AT omitted.
  for (const val of [undefined, "0\n", "not-a-number\n"]) {
    const s2 = await bootStation({ builtAt: val });
    try {
      const ov = await s2.ask(s2.owner, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      assert.equal("builtAt" in ov.json, false, `builtAt should be omitted for ${JSON.stringify(val)}`);
    } finally {
      await s2.close();
    }
  }
});

test("blackbox HTTP: host-info (GET /host live metrics & STILLFAIL_TEST_HOST=1 fictional sample)", { skip, timeout: 60000 }, async () => {
  const sLive = await bootStation();
  try {
    const h = await sLive.ask(sLive.owner, "GET", "/host");
    assert.equal(h.status, 200, h.text);
    assert.equal(typeof h.json.stationRssBytes, "number");
    assert.ok(h.json.stationRssBytes > 0, h.text);
    assert.equal(h.json.emberRssBytes, h.json.stationRssBytes);
    assert.equal(typeof h.json.hostname, "string");
    assert.ok(h.json.disk.totalBytes > 0);
    assert.ok(h.json.cpuBusy === null || (h.json.cpuBusy >= 0 && h.json.cpuBusy <= 1));
  } finally {
    await sLive.close();
  }

  const sFake = await bootStation({ extraEnv: { STILLFAIL_TEST_HOST: "1" } });
  try {
    const h = await sFake.ask(sFake.owner, "GET", "/host");
    assert.equal(h.status, 200, h.text);
    assert.equal(h.json.hostname, "test-station");
    assert.equal(h.json.cpuModel, "Test CPU");
    assert.equal(h.json.disk.path, "/test-station/data");
    assert.equal(h.json.cpuBusy, 0.25);
    assert.deepEqual(h.json.gpus, [{ name: "Test GPU", cores: 4, busy: 0.25 }]);
  } finally {
    await sFake.close();
  }
});

test("blackbox HTTP: disabled-runtimes (canonical overview order, localized en/zh rejection, re-enable switching)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation({ extraConfig: { disabledRuntimes: ["pi", "dsh", "invalid", "pi"] } });
  try {
    const ov = await s.ask(s.owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.deepEqual(ov.json.disabledRuntimes, ["dsh", "pi"]);
    // Legacy client omitting stillfail-runtimes receives pre-Hermes LEGACY projection (omits "pi").
    const legacyOv = await adminRaw(s.owner.conn, "GET", "/overview", { "content-type": "application/json", "stillfail-lang": "en" });
    assert.equal(legacyOv.status, 200);
    assert.deepEqual(JSON.parse(legacyOv.body.toString("utf8")).disabledRuntimes, ["dsh"]);

    // Disable codex via PUT /runtimes and open a claude session.
    assert.equal((await s.ask(s.owner, "PUT", "/runtimes", { runtime: "codex", enabled: false })).status, 200);
    const created = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "RT test" });
    assert.equal(created.status, 200, created.text);
    const key = encodeURIComponent(created.json.key as string);

    // Switching to disabled codex is refused in en and zh.
    const enRef = await s.ask(s.owner, "POST", `/sessions/${key}/settings`, { runtime: "codex" }, { "stillfail-lang": "en" });
    assert.equal(enRef.status, 400, enRef.text);
    assert.match(enRef.text, /codex/i);
    const zhRef = await s.ask(s.owner, "POST", `/sessions/${key}/settings`, { runtime: "codex" }, { "stillfail-lang": "zh" });
    assert.equal(zhRef.status, 400, zhRef.text);
    assert.match(zhRef.text, /codex/i);

    // Re-enabling codex allows switching.
    assert.equal((await s.ask(s.owner, "PUT", "/runtimes", { runtime: "codex", enabled: true })).status, 200);
    const ok = await s.ask(s.owner, "POST", `/sessions/${key}/settings`, { runtime: "codex" });
    assert.equal(ok.status, 200, ok.text);
    const after = await s.ask(s.owner, "GET", `/sessions/${key}`);
    assert.equal(after.status, 200, after.text);
    const sess = after.json.session ?? after.json;
    assert.equal(sess.runtime, "codex", after.text);
    assert.equal(sess.profile, "cx", after.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: network-settings cloud-origin switch (RBAC, validation, 409 guards, idempotent switch)", { skip, timeout: 60000 }, async () => {
  // Keep presence offline without dialing public cloud endpoints: a malformed cloudEntry in
  // config.json makes `presence.pion` fail closed before `prepare_connect()` (keeps presence from dialing the public cloud).
  const blockPublicCloud = { cloudEntry: { origin: "https://app.still.fail", host: "", port: 1 } };

  // 1. Legacy origin switches cleanly, persists, and is idempotent.
  const s = await bootStation({ cloudExtra: { origin: "https://app.still.fail" }, extraConfig: blockPublicCloud });
  try {
    assert.equal((await s.ask(s.member, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    assert.equal((await s.ask(s.joined!, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    for (const bad of ["{not-json", {}, { origin: "https://evil.example" }, { origin: "https://app.still.fail" }]) {
      assert.equal((await s.ask(s.owner, "POST", "/station/cloud-origin", bad)).status, 400, `bad=${JSON.stringify(bad)}`);
    }
    const ok = await s.ask(s.admin, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.json, { origin: "https://app.monoid.build" });
    assert.equal(readJson(join(s.a.data, "mesh", "cloud.json")).origin, "https://app.monoid.build");
    // Idempotent second call.
    const again = await s.ask(s.owner, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json, { origin: "https://app.monoid.build" });
  } finally {
    await s.close();
  }

  // 2. Custom origin refused with 409.
  const sCustom = await bootStation({ cloudExtra: { origin: "https://custom.example.com" }, extraConfig: blockPublicCloud });
  try {
    assert.equal((await sCustom.ask(sCustom.owner, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 409);
  } finally {
    await sCustom.close();
  }
});
