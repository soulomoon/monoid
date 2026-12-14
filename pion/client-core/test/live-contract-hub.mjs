// Live contract for Monoid Hub (`streams-v1`) on the compiled native Pion `core_runtime` + real Rust
// `libstillfail_shell`: verifies strictly monotonic OPEN stream IDs under 10-station concurrency
// (enforcing the real Hub's `sid <= lastStream -> RST PROTOCOL_ERROR` rule), custom `@` Hub paths,
// immediate `hub` topic online transition when subscribed before the pool attaches, real post-wake
// HTTP+SSE traffic on the replacement Hub connection, server-observable cancellation of an
// in-flight `/v1/hub/token` HTTP POST when a link closes or wakes, and an asymmetric half-dead Hub socket (its
// upstream gone silent while its downstream still drips frames) found out and replaced within a bounded wall clock,
// with the shortened timers `HubClientPool::set_timeouts` takes from the build's `pion_core_e2e_hub_timeout_ms`.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

function sendWs(socket, opcode, payload) {
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}
const sendWsText = (socket, text) => sendWs(socket, 1, Buffer.from(text, "utf8"));
const sendWsBin = (socket, bytes) => sendWs(socket, 2, bytes);

function encodeRes(sid, flags, status, headers, bodyBuf) {
  const meta = Buffer.from(JSON.stringify({ status, headers }), "utf8");
  const out = Buffer.alloc(8 + 4 + meta.length + bodyBuf.length);
  out[0] = 1;
  out[1] = 2;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  out.writeUInt32BE(meta.length, 8);
  meta.copy(out, 12);
  bodyBuf.copy(out, 12 + meta.length);
  return out;
}

function encodeData(sid, flags, bodyBuf) {
  const out = Buffer.alloc(8 + bodyBuf.length);
  out[0] = 1;
  out[1] = 3;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  bodyBuf.copy(out, 8);
  return out;
}

function encodeRst(sid, flags, code) {
  const out = Buffer.alloc(10);
  out[0] = 1;
  out[1] = 6;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  out.writeUInt16BE(code, 8);
  return out;
}

function attachWsReader(socket, onText, onBin, onClose) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(need);
      if (opcode === 1) onText(payload.toString("utf8"));
      else if (opcode === 2) onBin(payload);
      else if (opcode === 8) onClose();
    }
  });
}

function seedHubAccount(dataDir) {
  fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([
    {
      sub: "u-hub",
      email: "lin@example.com",
      name: "Lin",
      picture: "",
      access: "hub-access-token",
      refresh: "hub-refresh-token",
      access_expires: Math.floor(Date.now() / 1000) + 3600,
      session: "s-hub",
    },
  ]));
}

export function registerHubTests({ Core, viewOf, WS, BUILD }) {
  registerHalfDeadHubTest({ Core, viewOf, WS, BUILD });

  test("live contract: Hub streams-v1 keeps OPEN stream IDs strictly monotonic across 10 concurrent stations, allows @ in custom path, and carries real HTTP+SSE traffic after network wake", { timeout: 20_000 }, async (t) => {
    const stations = Array.from({ length: 10 }, (_, i) => i.toString(16).repeat(64));
    const hubPath = "/v1/team@west/ws";
    let hubUrl = "";
    let tokenFetches = 0;
    const conns = [];
    const sockets = new Set();
    let resolveConn1Ready;
    const conn1Served = new Promise((r) => { resolveConn1Ready = r; });
    let resolveConn2Served;
    const conn2Served = new Promise((r) => { resolveConn2Served = r; });

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/me") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            user: { sub: "u-hub", email: "lin@example.com", name: "Lin", picture: "" },
            workspaces: [{ id: WS, name: "Hub WS", role: "owner", created_at: 1700000000, stations: stations.length, members: 1, hub_url: hubUrl }],
            relay_urls: [],
            invitations: [],
          }));
          return;
        }
        if (req.url === `/v1/workspaces/${WS}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: WS,
            name: "Hub WS",
            rev: 1,
            role: "owner",
            created_at: 1700000000,
            locked: false,
            hub_url: hubUrl,
            stations: stations.map((id, i) => ({ id, name: `st-${i}`, online: true })),
            members: [{ sub: "u-hub", email: "lin@example.com", role: "owner" }],
          }));
          return;
        }
        if (req.url?.endsWith("/credential")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            credential: "eyJhbGciOiJFZERTQSJ9.eyJkZXZpY2UiOiJkZXYxIiwic3ViIjoidS1odWIifQ.c2ln",
            issued_at: Math.floor(Date.now() / 1000) - 10,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            relay_url: "",
          }));
          return;
        }
        if (req.url === "/v1/hub/token") {
          tokenFetches += 1;
          const parsed = JSON.parse(body || "{}");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            hub_url: hubUrl,
            client_id: "cli-" + String(parsed.pk_sha256 || "").slice(0, 16),
            token: `hub.jwt.${tokenFetches}`,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            workspaces: [WS],
            read_only: false,
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const proto = req.headers["sec-websocket-protocol"];
      const protoLine = proto ? `Sec-WebSocket-Protocol: ${proto.split(",")[0].trim()}\r\n` : "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        protoLine + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url !== hubPath) return;
      const conn = {
        no: conns.length + 1,
        opens: 0,
        outOfOrder: 0,
        protocolErrors: 0,
        lastSid: 0,
        sseStations: new Set(),
        httpStations: new Set(),
        streamPaths: new Set(),
      };
      conns.push(conn);
      sendWsText(socket, JSON.stringify({ type: "challenge", nonce: `nonce-${conn.no}` }));
      attachWsReader(socket, (text) => {
        const frame = JSON.parse(text);
        if (frame.type === "hello") {
          sendWsText(socket, JSON.stringify({ type: "welcome", caps: ["streams-v1", "connectors"] }));
        } else if (frame.type === "client.stations") {
          sendWsText(socket, JSON.stringify({
            type: "client.stations.ok",
            id: frame.id,
            workspace: frame.workspace,
            stations: stations.map((s) => ({ station: s, status: "online", mode: "resident", epoch: conn.no, at: Date.now() })),
          }));
        } else if (frame.type === "connect.list") {
          sendWsText(socket, JSON.stringify({ type: "connect.list.ok", id: frame.id, workspace: frame.workspace, connects: [] }));
        }
      }, (bin) => {
        const kind = bin[1];
        const flags = bin.readUInt16BE(2);
        const sid = bin.readUInt32BE(4);
        if (kind !== 1) return;
        conn.opens += 1;
        // Mirror production Monoid Hub (`station/test/mock-hub.ts`): strictly monotonic stream IDs.
        if (sid <= conn.lastSid) {
          conn.outOfOrder += 1;
          sendWsBin(socket, encodeRst(sid, flags & 4, 7));
          return;
        }
        assert.equal(sid, conn.lastSid + 1, `conn #${conn.no} expected sid=${conn.lastSid + 1}, got ${sid}`);
        conn.lastSid = sid;
        let at = 8;
        const wsLen = bin.readUInt16BE(at); at += 2 + wsLen;
        const stLen = bin.readUInt16BE(at); at += 2;
        const st = bin.subarray(at, at + stLen).toString("utf8"); at += stLen;
        const metaLen = bin.readUInt32BE(at); at += 4;
        const meta = JSON.parse(bin.subarray(at, at + metaLen).toString("utf8"));
        const rawRoute = String(meta.path || "").split("?", 1)[0];
        const route = rawRoute.startsWith("/admin/api/") ? rawRoute.slice(10) : rawRoute;
        const wantsSse = meta.sse === true || (flags & 4) !== 0;
        // Mirror production Node/Pion station (`hub-stream-bridge.ts:178`, `hub_member.pion:157`):
        // only GET /events may carry `sse: true` or the SSE priority flag; any other route gets RST 7.
        if (wantsSse && !(String(meta.method || "").toUpperCase() === "GET" && route === "/events")) {
          conn.protocolErrors = (conn.protocolErrors || 0) + 1;
          sendWsBin(socket, encodeRst(sid, flags & 4, 7));
          return;
        }
        if (meta.sse) {
          conn.sseStations.add(st);
          sendWsBin(socket, encodeRes(sid, 4, 200, [["content-type", "text/event-stream"], ["stillfail-build", BUILD]], Buffer.alloc(0)));
          const chatEvent = conn.no >= 2 && st === stations[0]
            ? `id: ${conn.no * 10 + 3}\nevent: chat-shared\ndata: ${JSON.stringify({
                id: "chat-post-wake-conn-2",
                session: "s-conn2",
                thread: 7,
                title: "post-wake-conn-2",
                lastActiveAt: Date.now(),
              })}\n\n`
            : "";
          const sse = Buffer.from(
            `id: ${conn.no * 10 + 1}\nevent: overview\ndata: ${JSON.stringify({
              station: st,
              accounts: [],
              profiles: [],
              models: [],
              counts: {},
            })}\n\n` +
            chatEvent +
            `id: ${conn.no * 10 + 2}\nevent: made\ndata: {}\n\n`,
            "utf8",
          );
          sendWsBin(socket, encodeData(sid, 6, zstdCompressSync(sse)));
        } else if (route === "/resources" || route === "/drive/watch") {
          conn.streamPaths.add(route);
          sendWsBin(socket, encodeRes(sid, 0, 200, [["content-type", "text/event-stream"], ["stillfail-build", BUILD]], Buffer.alloc(0)));
          if (route === "/resources") {
            const payload = {
              at: Date.now(),
              machine: { cores: 4, memory: 4294967296 },
              groups: [{ id: "station", kind: "station", name: "station", cpu: 12.5, memory: 268435456, count: 1 }],
              chats: [],
            };
            const ev = `event: resources\ndata: ${JSON.stringify(payload)}\n\n`;
            sendWsBin(socket, encodeData(sid, 2, zstdCompressSync(Buffer.from(ev, "utf8"))));
          } else {
            conn.driveWatchSid = sid;
            conn.driveWatchSocket = socket;
          }
        } else {
          conn.httpStations.add(st);
          let body;
          if (route === "/drive/list") {
            conn.driveListCount = (conn.driveListCount || 0) + 1;
            const entries = conn.driveListCount === 1
              ? [{ name: "before.txt", kind: "file", size: 12, mtime: 1000 }]
              : [
                  { name: "before.txt", kind: "file", size: 12, mtime: 1000 },
                  { name: "after.txt", kind: "file", size: 24, mtime: 2000 },
                ];
            body = { root: "", path: "", entries };
          } else {
            body = meta.path.includes("/peek")
              ? { kind: "text", name: "notes.md", path: "notes.md", text: `peek-from-conn-${conn.no}`, size: 16, total: 16, truncated: false }
              : meta.path.includes("/overview")
                ? { station: st, accounts: [], profiles: [], models: [], counts: {} }
                : { ok: true, items: [], chats: [], sessions: [], threads: [], jobs: [] };
          }
          const raw = Buffer.from(JSON.stringify(body), "utf8");
          sendWsBin(socket, encodeRes(sid, 1, 200, [["content-type", "application/json"], ["stillfail-build", BUILD]], raw));
        }
        if (conn.no === 1 && conn.sseStations.size === stations.length && conn.httpStations.size === stations.length) {
          resolveConn1Ready();
        }
        if (conn.no >= 2 && conn.sseStations.size >= 1 && conn.httpStations.size >= 1) {
          resolveConn2Served();
        }
      }, () => {});
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    hubUrl = `ws://127.0.0.1:${port}${hubPath}`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-hub-"));
    seedHubAccount(dataDir);

    const core = new Core(dataDir, origin, { STILLFAIL_E2E_USE_MESH: "1" });
    t.after(async () => {
      await core.stop();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Subscribe to `hub` BEFORE the Hub pool attaches (startup race), plus `stations`, `chats`, `stationResources`, and `drive`.
    core.send({ id: 7, call: "prefs.set", params: { workspace: WS } });
    core.send({ id: 10, subscribe: { topic: "hub", scope: WS } });
    core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
    core.send({ id: 14, subscribe: { topic: "chats", scope: WS } });
    core.send({ id: 15, subscribe: { topic: "stationResources", station: `${WS}/${stations[0]}` } });
    core.send({ id: 16, subscribe: { topic: "drive", station: `${WS}/${stations[0]}`, root: "", path: "" } });

    await core.waitFor(() => conns[0]?.driveWatchSid &&
      viewOf(core, 16)?.entries?.some((e) => e?.name === "before.txt"));
    const watched = conns[0];
    const changedEv = `event: changed\ndata: ${JSON.stringify({ path: "" })}\n\n`;
    sendWsBin(watched.driveWatchSocket, encodeData(watched.driveWatchSid, 2, zstdCompressSync(Buffer.from(changedEv, "utf8"))));

    await core.waitFor(() => {
      const hub = viewOf(core, 10);
      const resView = viewOf(core, 15);
      const driveView = viewOf(core, 16);
      const hasRes = resView != null && Array.isArray(resView.groups) && resView.groups.length > 0;
      const hasAfter = driveView != null && Array.isArray(driveView.entries) && driveView.entries.some((e) => e?.name === "after.txt");
      return hub != null && hub.online === true && hub.routedStations === stations.length &&
        conns[0]?.streamPaths.has("/resources") && conns[0]?.streamPaths.has("/drive/watch") &&
        hasRes && hasAfter;
    });
    await conn1Served;

    assert.equal(conns.length, 1);
    assert.equal(conns[0].outOfOrder, 0, "zero out-of-order OPEN frames on conn #1");
    assert.equal(conns[0].protocolErrors, 0, "zero RST 7 protocol errors for /resources and /drive/watch");
    assert.ok(conns[0].streamPaths.has("/resources"), "/resources opened without sse/priority flags");
    assert.ok(conns[0].streamPaths.has("/drive/watch"), "/drive/watch opened without sse/priority flags");
    const resView = viewOf(core, 15);
    assert.ok(Array.isArray(resView?.groups) && resView.groups.length >= 1, "stationResources topic consumed live `event: resources` payload");
    const driveView = viewOf(core, 16);
    assert.ok(Array.isArray(driveView?.entries) && driveView.entries.some((e) => e?.name === "after.txt"), "drive topic reloaded after `event: changed` on /drive/watch");
    assert.ok((conns[0].driveListCount || 0) >= 2, `expected /drive/list to reload after watch changed, got ${conns[0].driveListCount}`);
    assert.ok(conns[0].opens >= stations.length * 2, `expected >=20 OPEN streams on conn #1, got ${conns[0].opens}`);
    assert.equal(conns[0].sseStations.size, stations.length, "all 10 stations opened /events over Hub conn #1");
    assert.equal(conns[0].httpStations.size, stations.length, "all 10 stations served HTTP reads over Hub conn #1");

    // Network switch wake must close conn #1, re-establish conn #2 to online, and serve real HTTP + SSE on conn #2.
    const msgsBeforeWake = core.messages.length;
    const wakeRes = await core.call(12, "client.wake", { away: 0, network: true, retry: false });
    assert.ok(!wakeRes.error, JSON.stringify(wakeRes));
    await conn2Served;
    await core.waitFor(() => {
      const hub = viewOf(core, 10);
      const sawPostWakeHubMsg = core.messages.slice(msgsBeforeWake).some((m) => m.id === 10);
      return sawPostWakeHubMsg && hub != null && hub.online === true && hub.routedStations === stations.length;
    });
    // Verify the core actually consumed the identifiable conn #2 SSE chat event on the chats view.
    await core.waitFor(() => {
      const chats = viewOf(core, 14);
      return JSON.stringify(chats ?? "").includes("post-wake-conn-2");
    });
    // And verify an explicit HTTP request issued after wake completes over conn #2 with conn #2's response body.
    const peek = await core.call(13, "file.peek", { station: `${WS}/${stations[0]}`, key: "s-conn2", path: "notes.md" });
    assert.equal(peek.ok?.kind, "text", `expected file.peek over conn #2, got ${JSON.stringify(peek)}`);
    assert.equal(peek.ok?.text, "peek-from-conn-2", `expected conn #2 response body, got ${JSON.stringify(peek)}`);
    assert.ok(conns.length >= 2, `expected replacement Hub socket after network wake, got ${conns.length}`);
    assert.ok(tokenFetches >= 2, `expected fresh /v1/hub/token on reconnect, got ${tokenFetches}`);
    assert.equal(conns[1].outOfOrder, 0, "zero out-of-order OPEN frames on conn #2");
    assert.ok(conns[1].sseStations.size >= 1, `expected SSE OPEN on conn #2, got ${conns[1].sseStations.size}`);
    assert.ok(conns[1].httpStations.size >= 1, `expected HTTP OPEN on conn #2, got ${conns[1].httpStations.size}`);
  });

  test("live contract: Hub cancels in-flight /v1/hub/token HTTP POST on network wake so slow requests do not stack", { timeout: 20_000 }, async (t) => {
    const stations = ["0".repeat(64)];
    let hubUrl = "";
    let tokenFetches = 0;
    let resolveFirstTokenArrived;
    const firstTokenArrived = new Promise((r) => { resolveFirstTokenArrived = r; });
    let resolveFirstTokenAborted;
    const firstTokenAborted = new Promise((r) => { resolveFirstTokenAborted = r; });
    const sockets = new Set();

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/me") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            user: { sub: "u-hub", email: "lin@example.com", name: "Lin", picture: "" },
            workspaces: [{ id: WS, name: "Hub WS", role: "owner", created_at: 1700000000, stations: 1, members: 1, hub_url: hubUrl }],
            relay_urls: [],
            invitations: [],
          }));
          return;
        }
        if (req.url === `/v1/workspaces/${WS}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: WS, name: "Hub WS", rev: 1, role: "owner", created_at: 1700000000, locked: false, hub_url: hubUrl,
            stations: [{ id: stations[0], name: "st-0", online: true }],
            members: [{ sub: "u-hub", email: "lin@example.com", role: "owner" }],
          }));
          return;
        }
        if (req.url === "/v1/hub/token") {
          tokenFetches += 1;
          if (tokenFetches === 1) {
            // Hold the first token POST indefinitely until the client cancels it.
            req.socket.once("close", () => resolveFirstTokenAborted());
            res.once("close", () => { if (!res.writableEnded) resolveFirstTokenAborted(); });
            resolveFirstTokenArrived();
            return;
          }
          const parsed = JSON.parse(body || "{}");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            hub_url: hubUrl,
            client_id: "cli-" + String(parsed.pk_sha256 || "").slice(0, 16),
            token: `hub.jwt.${tokenFetches}`,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            workspaces: [WS],
            read_only: false,
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const proto = req.headers["sec-websocket-protocol"];
      const protoLine = proto ? `Sec-WebSocket-Protocol: ${proto.split(",")[0].trim()}\r\n` : "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        protoLine + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url !== "/v1/hub/ws") return;
      sendWsText(socket, JSON.stringify({ type: "challenge", nonce: "nonce-after-abort" }));
      attachWsReader(socket, (text) => {
        const frame = JSON.parse(text);
        if (frame.type === "hello") {
          sendWsText(socket, JSON.stringify({ type: "welcome", caps: ["streams-v1", "connectors"] }));
        } else if (frame.type === "client.stations") {
          sendWsText(socket, JSON.stringify({
            type: "client.stations.ok",
            id: frame.id,
            workspace: frame.workspace,
            stations: [{ station: stations[0], status: "online", mode: "resident", epoch: 1, at: Date.now() }],
          }));
        } else if (frame.type === "connect.list") {
          sendWsText(socket, JSON.stringify({ type: "connect.list.ok", id: frame.id, workspace: frame.workspace, connects: [] }));
        }
      }, () => {}, () => {});
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    hubUrl = `ws://127.0.0.1:${port}/v1/hub/ws`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-hub-cancel-"));
    seedHubAccount(dataDir);
    const core = new Core(dataDir, origin, { STILLFAIL_E2E_USE_MESH: "1" });
    t.after(async () => {
      await core.stop();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    core.send({ id: 7, call: "prefs.set", params: { workspace: WS } });
    core.send({ id: 10, subscribe: { topic: "hub", scope: WS } });

    await firstTokenArrived;
    // Trigger network wake while the first POST /v1/hub/token is still hanging.
    const wakeRes = await core.call(12, "client.wake", { away: 0, network: true, retry: false });
    assert.ok(!wakeRes.error, JSON.stringify(wakeRes));
    // Server must observe the first HTTP POST aborted/closed instead of left hanging.
    await firstTokenAborted;
    // Replacement token POST must succeed and bring the Hub online.
    await core.waitFor(() => {
      const hub = viewOf(core, 10);
      return hub != null && hub.online === true && hub.routedStations === 1;
    });
    assert.equal(tokenFetches, 2, "exactly two token fetches: first cancelled, second succeeded");
  });
}

/// The Hub's timers as this case scales them down (production: ping 25 s, probe grace 5 s, `hub_wire.pion`). The request
/// deadline stays the production 30 s: scaled down, it starts before the read's OPEN is written (`route_k`'s budget,
/// `exchange_k`'s head deadline), so a slow core gives the read up before its OPEN goes up the socket, and the
/// swallowed OPENs of other reads put the socket under suspicion, where no new read is handed to it. The head deadline's
/// path (`suspect_on_timeout`) is held on a virtual clock by `timeout_budget_chain_test.pion`.
const HALF_DEAD = { ping: 400, grace: 400 };
/// The most wall clock from the socket's upstream dying to the core closing it, and to the read asked meanwhile settling
/// on the P2P link: a probe unanswered for a whole ping, a second one and its grace (at most about 1.2 s) with room
/// for a loaded runner; measured 0.9-1.3 s. A socket found only after several probes, or a read left on its 30 s
/// deadline, goes past it.
const HALF_DEAD_FOUND_MS = 2500;
/// The most wall clock from the upstream dying to a read served end to end on a replacement socket: found, a fresh
/// grant, a new socket's handshake and /events, and the read; measured 2.8-3.0 s.
const HALF_DEAD_RECOVERED_MS = 5000;

function registerHalfDeadHubTest({ Core, viewOf, WS, BUILD }) {
  test("live contract: with the Hub's timers scaled down (ping 400 ms, probe grace 400 ms), an asymmetric half-dead Hub socket (upstream silent, downstream still dripping) is closed by the real shell's core when its probe goes unanswered, the read asked meanwhile handed to the P2P link as it closes (never a hub_timeout), and the socket replaced, binary and never duplex", { timeout: 20_000 }, async (t) => {
    const station = "a".repeat(64);
    let hubUrl = "";
    let tokenFetches = 0;
    const conns = [];
    const sockets = new Set();
    let settleRead;
    const readSettled = new Promise((resolve) => { settleRead = resolve; });
    const waiters = [];
    const changed = () => { for (const w of waiters.splice(0)) w(); };
    // One drip down a socket: a station's life and a byte of its open /events stream.
    let n = 0;
    const dripOnce = (c) => {
      n += 1;
      c.drips += 1;
      if (c.halfDead) c.deadDrips += 1;
      sendWsText(c.socket, JSON.stringify({ type: "client.life", workspace: WS, station, status: "online", mode: "resident", at: Date.now() }));
      sendWsBin(c.socket, encodeData(c.eventsSid, 6, zstdCompressSync(Buffer.from(`: drip ${n}\n\n`, "utf8"))));
    };
    const state = () => JSON.stringify(conns.map((c) => ({ no: c.no, swallowing: c.swallowing, halfDead: c.halfDead, closed: c.closed, opens: c.opens, swallowed: c.swallowed, pings: c.pings, deadPings: c.deadPings, drips: c.drips, deadDrips: c.deadDrips, peeks: c.peeks })));
    const until = (pred, what, ms = 8000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}: ${state()}`)), ms);
      const check = () => { if (pred()) { clearTimeout(timer); resolve(); } else waiters.push(check); };
      check();
    });

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const json = (v) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
        if (req.url === "/v1/me") {
          return json({ user: { sub: "u-hub", email: "lin@example.com", name: "Lin", picture: "" }, workspaces: [{ id: WS, name: "Hub WS", role: "owner", created_at: 1700000000, stations: 1, members: 1, hub_url: hubUrl }], relay_urls: [], invitations: [] });
        }
        if (req.url === `/v1/workspaces/${WS}`) {
          return json({ id: WS, name: "Hub WS", rev: 1, role: "owner", created_at: 1700000000, locked: false, hub_url: hubUrl, stations: [{ id: station, name: "st-0", online: true }], members: [{ sub: "u-hub", email: "lin@example.com", role: "owner" }] });
        }
        if (req.url?.endsWith("/credential")) {
          return json({ credential: "eyJhbGciOiJFZERTQSJ9.eyJkZXZpY2UiOiJkZXYxIiwic3ViIjoidS1odWIifQ.c2ln", issued_at: Math.floor(Date.now() / 1000) - 10, expires_at: Math.floor(Date.now() / 1000) + 3600, relay_url: "" });
        }
        if (req.url === "/v1/hub/token") {
          tokenFetches += 1;
          const parsed = JSON.parse(body || "{}");
          return json({ hub_url: hubUrl, client_id: "cli-" + String(parsed.pk_sha256 || "").slice(0, 16), token: `hub.jwt.${tokenFetches}`, expires_at: Math.floor(Date.now() / 1000) + 3600, workspaces: [WS], read_only: false });
        }
        json({});
      });
    });

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const proto = req.headers["sec-websocket-protocol"];
      const protoLine = proto ? `Sec-WebSocket-Protocol: ${proto.split(",")[0].trim()}\r\n` : "";
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" + protoLine + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
      if (req.url !== "/v1/hub/ws") return;
      const conn = { no: conns.length + 1, socket, swallowing: false, halfDead: false, deadAt: 0, closed: false, closedAt: 0, opens: 0, swallowed: 0, pings: 0, deadPings: 0, drips: 0, deadDrips: 0, eventsSid: 0, peeks: 0, lastSid: 0 };
      conns.push(conn);
      socket.on("close", () => { sockets.delete(socket); conn.closed = true; conn.closedAt = Date.now(); changed(); });
      // (a replacement socket is let in only once the read asked while half-dead settled: a read fallen back to the P2P
      // link races its dial against the Hub coming back, `hub_race_k`, and the Hub back first asks it again there, so
      // the P2P path this case holds is taken only with the Hub kept out till then; the Hub first is
      // `hub_wire_fallback_test.pion`'s)
      const challenge = () => {
        if (!conn.closed && !socket.destroyed && socket.writable) {
          sendWsText(socket, JSON.stringify({ type: "challenge", nonce: `nonce-${conn.no}` }));
        }
      };
      if (conn.no === 1) challenge();
      else readSettled.then(challenge);
      attachWsReader(socket, (text) => {
        const frame = JSON.parse(text);
        if (frame.type === "ping") conn.pings += 1;
        // (half-dead: whatever the client sends up never arrives, so nothing is answered; while it only swallows OPENs,
        // its probes are still answered)
        if (conn.halfDead) {
          // (a probe that goes unanswered is followed at once by a drip, so a drip always comes after it)
          if (frame.type === "ping") {
            conn.deadPings += 1;
            dripOnce(conn);
          }
          changed();
          return;
        }
        if (frame.type === "hello") sendWsText(socket, JSON.stringify({ type: "welcome", caps: ["streams-v1", "connectors"] }));
        else if (frame.type === "ping") sendWsText(socket, JSON.stringify({ type: "pong", id: frame.id }));
        else if (frame.type === "client.stations") {
          sendWsText(socket, JSON.stringify({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [{ station, status: "online", mode: "resident", epoch: conn.no, at: Date.now() }] }));
        } else if (frame.type === "connect.list") {
          sendWsText(socket, JSON.stringify({ type: "connect.list.ok", id: frame.id, workspace: frame.workspace, connects: [] }));
        }
        changed();
      }, (bin) => {
        const kind = bin[1];
        const flags = bin.readUInt16BE(2);
        const sid = bin.readUInt32BE(4);
        if (kind !== 1) return;
        conn.opens += 1;
        let at = 8;
        const wsLen = bin.readUInt16BE(at); at += 2 + wsLen;
        const stLen = bin.readUInt16BE(at); at += 2 + stLen;
        const metaLen = bin.readUInt32BE(at); at += 4;
        const meta = JSON.parse(bin.subarray(at, at + metaLen).toString("utf8"));
        if (conn.swallowing) {
          // (an OPEN swallowed: never answered. The read's own, by its path, is the moment the socket's upstream dies
          // for its probes too: from then on nothing the client sends is answered)
          conn.swallowed += 1;
          if (!conn.halfDead && String(meta.path || "").includes("/peek")) {
            conn.halfDead = true;
            conn.deadAt = Date.now();
          }
          changed();
          return;
        }
        assert.equal(sid, conn.lastSid + 1, `conn #${conn.no}: OPEN sid ${sid} after ${conn.lastSid}`);
        conn.lastSid = sid;
        if (meta.sse) {
          conn.eventsSid = sid;
          sendWsBin(socket, encodeRes(sid, 4, 200, [["content-type", "text/event-stream"], ["stillfail-build", BUILD]], Buffer.alloc(0)));
          const sse = `id: ${conn.no * 10 + 1}\nevent: overview\ndata: ${JSON.stringify({ station, accounts: [], profiles: [], models: [], counts: {} })}\n\nid: ${conn.no * 10 + 2}\nevent: made\ndata: {}\n\n`;
          sendWsBin(socket, encodeData(sid, 6, zstdCompressSync(Buffer.from(sse, "utf8"))));
        } else {
          const isPeek = String(meta.path || "").includes("/peek");
          if (isPeek) conn.peeks += 1;
          const reply = isPeek
            ? { kind: "text", name: "notes.md", path: "notes.md", text: `peek-from-conn-${conn.no}`, size: 16, total: 16, truncated: false }
            : { ok: true, items: [], chats: [], sessions: [], threads: [], jobs: [] };
          sendWsBin(socket, encodeRes(sid, 1, 200, [["content-type", "application/json"], ["stillfail-build", BUILD]], Buffer.from(JSON.stringify(reply), "utf8")));
        }
        changed();
      }, () => {});
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    hubUrl = `ws://127.0.0.1:${port}/v1/hub/ws`;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-hub-half-dead-"));
    const opsLog = path.join(dataDir, "shell-ops.log");
    seedHubAccount(dataDir);
    const core = new Core(dataDir, origin, {
      STILLFAIL_E2E_USE_MESH: "1",
      STILLFAIL_E2E_HUB_PING_MS: String(HALF_DEAD.ping),
      STILLFAIL_E2E_HUB_GRACE_MS: String(HALF_DEAD.grace),
      LIVE_CONTRACT_SHELL_OPS: opsLog,
    });
    let drip = null;
    t.after(async () => {
      if (drip) clearInterval(drip);
      await core.stop();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    core.send({ id: 7, call: "prefs.set", params: { workspace: WS } });
    core.send({ id: 10, subscribe: { topic: "hub", scope: WS } });
    core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
    await until(() => conns[0]?.eventsSid > 0, "conn #1's /events stream opened");
    await core.waitFor(() => viewOf(core, 10)?.online === true);
    // (healthy first: the keepalive's probes answered on conn #1 before its upstream dies)
    await until(() => conns[0].pings >= 1, "a probe answered on conn #1");

    // Upstream dies in two steps, each waited on only once it must come. First the Hub swallows every OPEN while still
    // answering probes, so the core holds the socket healthy and the read asked next must go up it however slowly the
    // core runs; the Hub keeps dripping frames down the socket (a station's life and its open /events stream's bytes)
    // every 100 ms from here on, and at once after each probe it does not answer. Then, as the read's own OPEN arrives
    // (`deadAt`), nothing the client sends is answered any more, its probes included: the socket is half-dead from that
    // moment, its read already gone up into nothing.
    // (Dying at once instead races the read's OPEN against the keepalive closing the socket: a core a little slow sends
    // it up the replacement socket, and the read's OPEN on this one never comes.)
    const bad = conns[0];
    bad.swallowing = true;
    drip = setInterval(() => {
      if (!bad.closed) dripOnce(bad);
    }, 100);

    // A read asked while the socket swallows OPENs: its OPEN goes up into nothing, and the socket dies with it. Its time
    // is taken as it settles, not after the socket closed.
    const asked = Date.now();
    let settledAt = 0;
    const peek = core.call(13, "file.peek", { station: `${WS}/${station}`, key: "s-half", path: "notes.md" }).then((m) => { settledAt = Date.now(); settleRead(); changed(); return m; });
    // (told at once, never waited out, where the read's OPEN can no longer come up conn #1: conn #1 closed first, or
    // the read settled first. Only what was seen is told: the cause may be this process stalling, or the core routing the
    // read elsewhere)
    await until(() => bad.halfDead || bad.closed || settledAt > 0, "the read's OPEN sent up the socket while its probes were still answered");
    assert.ok(bad.halfDead, `the read's OPEN had not come up conn #1 when ${bad.closed ? "conn #1 closed" : "the read settled"}: ${state()}`);

    // 1. The drips never stood in for an answer: the probes went on unanswered and the core closed the socket.
    await until(() => bad.closed, "the half-dead socket closed by the core", HALF_DEAD_FOUND_MS);
    const found = bad.closedAt - bad.deadAt;
    // (at least one drip came after a probe that went unanswered, and the socket was still closed within the bound below:
    // the drips did not stand in for an answer. Counted as caused, never by how often a timer fired: drips before
    // `deadAt` came while probes were still answered)
    assert.ok(bad.deadDrips >= 1, `the Hub kept dripping down the socket while it was half-dead (${bad.deadDrips} drips)`);
    assert.ok(bad.deadPings >= 1, `probes went up unanswered (${bad.deadPings}) and the drips did not clear them`);
    // 2. Found out by its probe and grace (scaled down here), within the bound.
    assert.ok(found <= HALF_DEAD_FOUND_MS, `the half-dead socket was closed ${found} ms after its upstream died (bound ${HALF_DEAD_FOUND_MS} ms)`);
    // 3. The read asked meanwhile settles as the socket is closed, not at its own 30 s request deadline: it is handed to
    // the P2P link at once (`hub_can_fallback`), which this made-up station has none of, so it is refused there, never
    // with `hub_timeout`; on a real station that link answers it (pion/station-host/tests/e2e/core-station.test.ts).
    const answered = await peek;
    const took = settledAt - asked;
    assert.ok(took <= HALF_DEAD_FOUND_MS, `the read asked while half-dead settled in ${took} ms (bound ${HALF_DEAD_FOUND_MS} ms): ${JSON.stringify(answered)}`);
    assert.ok(answered.error && answered.error.code !== "hub_timeout", `the read went on past the Hub, not timed out on it: ${JSON.stringify(answered)}`);
    // 4. A replacement socket comes up on a fresh grant and carries the next read end to end, within its own bound.
    await until(() => conns.length >= 2 && conns[1].eventsSid > 0, "a replacement socket with its /events stream", HALF_DEAD_RECOVERED_MS);
    await core.waitFor(() => viewOf(core, 10)?.online === true);
    const again = await core.call(14, "file.peek", { station: `${WS}/${station}`, key: "s-half", path: "notes.md" });
    const recovered = Date.now() - bad.deadAt;
    t.diagnostic(`half-dead: found ${found} ms, read settled ${took} ms, recovered ${recovered} ms`);
    assert.equal(again.ok?.text, "peek-from-conn-2", `the next read served on the replacement socket: ${JSON.stringify(again)}`);
    assert.ok(recovered <= HALF_DEAD_RECOVERED_MS, `served end to end ${recovered} ms after the upstream died (bound ${HALF_DEAD_RECOVERED_MS} ms)`);
    assert.ok(tokenFetches >= 2, `the replacement socket took a fresh grant (${tokenFetches})`);

    // 5. Every Hub socket the core opened was binary and never duplex: the shell was handed exactly that.
    const opened = fs.readFileSync(opsLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l.split("\t")[1])).filter((a) => a.url === hubUrl);
    assert.ok(opened.length >= 2, `both Hub sockets' ws.open seen at the shell (${opened.length})`);
    for (const a of opened) {
      assert.equal(a.binary, true, `a Hub socket opened binary: ${JSON.stringify(a)}`);
      assert.equal(a.duplex, false, `a Hub socket never opened duplex: ${JSON.stringify(a)}`);
    }
  });
}
