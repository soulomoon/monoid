// Black-box HTTP member-door parity tests: managed MCP server configuration, secret masking & reload
// (corresponds to station/test/managed-mcp.test.ts: GET/PUT /mcp-servers validates reserved/malformed
// server names, rejects command+url / invalid protocol / mismatched headers/env with 400, preserves
// masked env/headers values on patch, deletes null entries, enforces manager RBAC, and handles
// POST /mcp-servers/reload & POST /mcp-servers/:name/reload) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /mcp-servers validates names/transports, preserves masked secrets on patch, deletes null & reloads", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. RBAC: member and viewer refused 403 on PUT /mcp-servers; viewer allowed GET /mcp-servers.
    assert.equal((await ask(viewer, "GET", "/mcp-servers")).status, 200);
    assert.equal((await ask(viewer, "PUT", "/mcp-servers", { servers: {} })).status, 403);
    assert.equal((await ask(member, "PUT", "/mcp-servers", { servers: {} })).status, 403);

    // 2. Validation: reserved names, malformed names, conflicting command+url, bad url scheme, env on http.
    for (const bad of ["stillfail", "chat_post", "station_tool", "foo__bar", "-bad"]) {
      const r = await ask(owner, "PUT", "/mcp-servers", { servers: { [bad]: { command: "echo", enabled: false } } });
      assert.equal(r.status, 400, `expected 400 for reserved/bad name ${bad}, got ${r.status}: ${r.text}`);
    }
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad1: { command: "echo", url: "https://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad2: { type: "http", url: "ftp://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad3: { type: "http", url: "https://x.test", env: { A: "1" }, enabled: false } } })).status, 400);

    // 3. Save disabled stdio + http servers with secrets; verify masked in GET and raw in config.json.
    const secretEnv = "sk_live_1234567890abcdef";
    const secretHdr = "Bearer super_secret_token_999";
    const put1 = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        s1: { command: "node", args: ["a.js"], env: { API_KEY: secretEnv, MODE: "prod" }, enabled: false },
        s2: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: secretHdr }, enabled: false },
      },
    });
    assert.equal(put1.status, 200, put1.text);
    const get1 = await ask(owner, "GET", "/mcp-servers");
    assert.equal(get1.status, 200, get1.text);
    const s1View = (get1.json?.servers ?? []).find((s: any) => s.name === "s1");
    const s2View = (get1.json?.servers ?? []).find((s: any) => s.name === "s2");
    assert.ok(s1View && s2View, get1.text);
    const maskedEnv = s1View.env?.API_KEY;
    const maskedHdr = s2View.headers?.Authorization;
    assert.ok(typeof maskedEnv === "string" && maskedEnv !== secretEnv && maskedEnv.includes("…"), `expected masked env: ${JSON.stringify(s1View)}`);
    assert.ok(typeof maskedHdr === "string" && maskedHdr !== secretHdr && maskedHdr.includes("…"), `expected masked hdr: ${JSON.stringify(s2View)}`);

    // 4. Patch sending back masked values preserves raw secrets in config.json; null deletes s2.
    const put2 = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        s1: { command: "node", args: ["b.js"], env: { API_KEY: maskedEnv, MODE: "staging" }, enabled: false },
        s2: null,
      },
    });
    assert.equal(put2.status, 200, put2.text);
    const cfg = readJson(join(a.data, "config.json"));
    assert.equal(cfg?.mcpServers?.s1?.env?.API_KEY, secretEnv);
    assert.equal(cfg?.mcpServers?.s1?.env?.MODE, "staging");
    assert.equal("s2" in (cfg?.mcpServers ?? {}), false);

    // 5. Reload routes: POST /mcp-servers/reload -> 200; unknown name -> 404.
    assert.equal((await ask(owner, "POST", "/mcp-servers/reload", {})).status, 200);
    assert.equal((await ask(owner, "POST", "/mcp-servers/no-such-server/reload", {})).status, 404);

    // 6. Live stdio + Streamable HTTP (with masked auth header) + legacy SSE ("from-sse") MCP tool calls through /mcp agent door.
    const stdioScript = join(fresh("stdio-mcp"), "srv.js");
    writeFileSync(
      stdioScript,
      `
let buf = "";
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stdio", version: "1" } } });
    else if (m.method === "tools/list") say({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping.me!", description: "Ping", inputSchema: { type: "object", properties: { w: { type: "string" } } } }, { name: "fail", description: "Fails" }] } });
    else if (m.method === "tools/call") {
      if (m.params.name === "fail") say({ jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: "boom-err" }] } });
      else say({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "stdio:" + (m.params.arguments?.w ?? "") + ":" + (process.env.SECRET_ENV ?? "") }] } });
    }
  }
});
`,
    );

    const seenHttpAuth: string[] = [];
    const seenHttpDeletes: string[] = [];
    let deleteClosedByClient = false;
    const httpSrv = createServer((req, res) => {
      if (req.method === "DELETE" && req.url === "/mcp") {
        seenHttpDeletes.push(String(req.headers["mcp-session-id"] ?? ""));
        // Deliberately hang the DELETE response; record when the station client actively aborts/closes it on timeout.
        req.on("close", () => { deleteClosedByClient = true; });
        req.socket.on("close", () => { deleteClosedByClient = true; });
        return;
      }
      if (req.method === "POST" && req.url === "/mcp") {
        if (req.headers.authorization) seenHttpAuth.push(String(req.headers.authorization));
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const m = JSON.parse(Buffer.concat(chunks).toString());
          if (m.id === undefined) { res.writeHead(202).end(); return; }
          const result =
            m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
            : m.method === "tools/list" ? { tools: [{ name: "greet", description: "HTTP greet", inputSchema: { type: "object", properties: {} } }] }
            : m.method === "tools/call" ? { content: [{ type: "text", text: "from-http" }] }
            : {};
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-blackbox-close-1" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    let sseStream: ServerResponse | null = null;
    const sseSrv = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sse") {
        sseStream = res;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: endpoint\ndata: /sse/post\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/sse/post") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const m = JSON.parse(Buffer.concat(chunks).toString());
          res.writeHead(202).end();
          if (m.id === undefined || !sseStream) return;
          const result =
            m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } }
            : m.method === "tools/list" ? { tools: [{ name: "hello", description: "SSE hello", inputSchema: { type: "object", properties: {} } }] }
            : m.method === "tools/call" ? { content: [{ type: "text", text: "from-sse" }] }
            : {};
          sseStream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`);
        });
        return;
      }
      res.writeHead(404).end();
    });

    await Promise.all([
      new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => sseSrv.listen(0, "127.0.0.1", r)),
    ]);
    try {
      const httpUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}/mcp`;
      const sseUrl = `http://127.0.0.1:${(sseSrv.address() as AddressInfo).port}/sse`;
      const livePut = await ask(owner, "PUT", "/mcp-servers", {
        servers: {
          s1: null,
          liveStdio: { command: process.execPath, args: [stdioScript], env: { SECRET_ENV: "topsecret123" } },
          liveHttp: { type: "http", url: httpUrl, headers: { Authorization: "Bearer http_secret_xyz" } },
          liveSse: { type: "sse", url: sseUrl },
        },
      });
      assert.equal(livePut.status, 200, livePut.text);

      await given("stdio, http, sse servers ready", async () => {
        const g = await ask(owner, "GET", "/mcp-servers");
        const list = (g.json?.servers ?? []) as any[];
        const ok = (n: string) => list.find((s) => s.name === n)?.status === "ready";
        return ok("liveStdio") && ok("liveHttp") && ok("liveSse");
      }, station.err);

      const made = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "MCP Live" });
      assert.equal(made.status, 200, made.text);
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
      db.close();
      const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;

      const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
          const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
            let out = "";
            res.on("data", (d) => (out += d));
            res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
          });
          req.on("error", reject);
          req.end(payload);
        });

      const listed = await mcpCall(1, "tools/list");
      const toolNames = (listed.result?.tools ?? []).map((t: any) => t.name as string);
      assert.ok(toolNames.includes("liveStdio__ping_me"), `normalized stdio tool name missing in ${JSON.stringify(toolNames)}`);
      assert.ok(toolNames.includes("liveHttp__greet"), `http tool missing in ${JSON.stringify(toolNames)}`);
      assert.ok(toolNames.includes("liveSse__hello"), `legacy sse tool missing in ${JSON.stringify(toolNames)}`);

      const stdioRes = await mcpCall(2, "tools/call", { name: "liveStdio__ping_me", arguments: { w: "ok" } });
      assert.equal(stdioRes.result?.content?.[0]?.text, "stdio:ok:topsecret123");
      const errRes = await mcpCall(3, "tools/call", { name: "liveStdio__fail", arguments: {} });
      assert.equal(errRes.result?.isError, true);
      assert.equal(errRes.result?.content?.[0]?.text, "boom-err");

      const httpRes = await mcpCall(4, "tools/call", { name: "liveHttp__greet", arguments: {} });
      assert.equal(httpRes.result?.content?.[0]?.text, "from-http");
      assert.ok(seenHttpAuth.includes("Bearer http_secret_xyz"), `upstream HTTP server did not receive real Authorization header: ${JSON.stringify(seenHttpAuth)}`);

      const sseRes = await mcpCall(5, "tools/call", { name: "liveSse__hello", arguments: {} });
      assert.equal(sseRes.result?.content?.[0]?.text, "from-sse");

      // Removing liveHttp sends HTTP DELETE with Mcp-Session-Id and the station client must abort/close the hanging DELETE on its close timeout (before finally closes server sockets).
      const rmHttp = await ask(owner, "PUT", "/mcp-servers", { servers: { liveHttp: null } });
      assert.equal(rmHttp.status, 200, rmHttp.text);
      await given("HTTP DELETE sent with Mcp-Session-Id on server close", () => seenHttpDeletes.includes("sess-blackbox-close-1"), station.err);
      await given("hanging HTTP DELETE aborted/closed by station client timeout", () => deleteClosedByClient, station.err, 6000);
    } finally {
      httpSrv.closeAllConnections();
      httpSrv.close();
      sseSrv.closeAllConnections();
      sseSrv.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
