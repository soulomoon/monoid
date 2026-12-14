// Black-box HTTP member-door parity tests of station-managed MCP servers (station/test/managed-mcp.test.ts) against
// `stillfail-station-pion`: /mcp-servers validation, masking, merges, reloads and owner-only writes answered at once;
// stdio, Streamable HTTP and legacy SSE servers' tools under their exported names with their results kept or cut as
// managed-mcp-config.ts does; across two stations a shared server reached over the mesh and an unshared one refused to a
// peer; list_changed; backoff to failed; agents' proposals by card; Antigravity's tool budget; the silent-subagent rule
// Claude Code is launched with; a station in no workspace refusing outside tools.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Store } from "../../../../station/src/store/store.ts";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, promptsIn } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// The text limit of a tool's result (managed-mcp-config.ts `MAX_RESULT_BYTES`), its image limit (`MAX_IMAGE_RESULT_BYTES`).
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_IMAGE_RESULT_BYTES = 8 * 1024 * 1024;
const BIG_SHOT = "A".repeat(MAX_RESULT_BYTES + 100 * 1024);

/// A stdio MCP server (`KIND`): `jira`, one tool of illegal characters; `srv`, the tools `TOOLS` names in that order;
/// `lab`, results of every kind and size; `big`, images past their share. Each tool's description is its own name.
const LAB_MULTI = [
  { type: "text", text: "hello" },
  { type: "image", data: "AQID", mimeType: "image/png" },
  { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "body" } },
];
const LAB_SERVER = `
const kind = process.env.KIND;
const names = kind === "jira" ? ["issue.get/v2:detail"] : kind === "srv" ? process.env.TOOLS.split(",") : kind === "big" ? ["toobig"] : ["multi", "huge", "bigimg"];
const results = {
  multi: { content: ${JSON.stringify(LAB_MULTI)} },
  huge: { content: [{ type: "text", text: "x".repeat(${MAX_RESULT_BYTES} + 10000) }] },
  bigimg: { content: [{ type: "text", text: "metadata" }, { type: "image", data: "A".repeat(${MAX_RESULT_BYTES} + 128 * 1024), mimeType: "image/png" }] },
  // (4.5 MiB kept, then two of 3.6 MiB each past the 8 MiB images share: one notice; within stdio's 12 MiB line)
  toobig: { content: [{ type: "image", data: "A".repeat(4718592), mimeType: "image/png" }, { type: "image", data: "B".repeat(3774873), mimeType: "image/png" }, { type: "image", data: "C".repeat(3774873), mimeType: "image/png" }, { type: "text", text: "caption" }] },
};
let buf = "";
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: kind, version: "1" } } });
    else if (m.method === "tools/list") say({ jsonrpc: "2.0", id: m.id, result: { tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) } });
    else if (m.method === "tools/call") say({ jsonrpc: "2.0", id: m.id, result: results[m.params.name] ?? { content: [{ type: "text", text: m.params.name }] } });
  }
});
`;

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
    for (const who of [viewer, member]) {
      const refused = await ask(who, "PUT", "/mcp-servers", { servers: {} });
      assert.equal(refused.status, 403);
      // (a read-only member is refused first, as every write)
      assert.deepEqual(refused.json.errorCode, { key: who === viewer ? "station.refused.readOnly" : "station.refused.mcp.managersOnly" });
    }

    // 2. Validation: reserved names, malformed names, conflicting command+url, bad url scheme, env on http.
    for (const bad of ["stillfail", "STILLFAIL", "stillfail-extra", "stillfail_2", "chat_post", "slack_api", "station_tool", "foo__bar", "-bad", ""]) {
      const r = await ask(owner, "PUT", "/mcp-servers", { servers: { [bad]: { command: "echo", enabled: false } } });
      assert.equal(r.status, 400, `expected 400 for reserved/bad name ${bad}, got ${r.status}: ${r.text}`);
    }
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad1: { command: "echo", url: "https://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad2: { type: "http", url: "ftp://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad3: { type: "http", url: "https://x.test", env: { A: "1" }, enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad4: { type: "ws", url: "https://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad5: { command: "echo", headers: { X: "1" }, enabled: false } } })).status, 400);
    assert.equal(readJson(join(a.data, "config.json"))?.mcpServers, undefined, "nothing refused was kept");
    // Each transport accepted as written: stdio with args and env, http with headers, a disabled legacy SSE.
    const okPut = await ask(owner, "PUT", "/mcp-servers", { servers: {
      ado: { command: "npx", args: ["-y", "@azure-devops/mcp", "org"], env: { ADO_TOKEN: "secret-123456789" }, enabled: false },
      docs: { type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer tok-abcdef" }, enabled: false },
      legacy: { type: "sse", url: "http://127.0.0.1:9000/sse", enabled: false },
    } });
    assert.equal(okPut.status, 200, okPut.text);
    assert.deepEqual(Object.keys(readJson(join(a.data, "config.json"))?.mcpServers ?? {}).sort(), ["ado", "docs", "legacy"]);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { ado: null, docs: null, legacy: null } })).status, 200);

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

    // 4. Patch sending back masked values preserves raw secrets in config.json and takes the changed ones; null deletes s2.
    const putHdr = await ask(owner, "PUT", "/mcp-servers", {
      servers: { s2: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: maskedHdr }, enabled: false } },
    });
    assert.equal(putHdr.status, 200, putHdr.text);
    assert.equal(readJson(join(a.data, "config.json"))?.mcpServers?.s2?.headers?.Authorization, secretHdr, "a masked header sent back keeps the secret");
    assert.equal(readJson(join(a.data, "config.json"))?.mcpServers?.s2?.enabled, false);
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
    const heldCalls: number[] = [];
    const heldClosed: number[] = [];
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
          if (m.method === "tools/call" && m.params?.name === "hold") {
            // (never answered: told when the station lets go of the request)
            heldCalls.push(Date.now());
            res.on("close", () => { if (!res.writableEnded) heldClosed.push(Date.now()); });
            return;
          }
          if (m.method === "tools/list") {
            // (answered as a Streamable HTTP event stream, as a server may)
            res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-blackbox-close-1" });
            res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "greet", description: "HTTP greet", inputSchema: { type: "object", properties: {} } }, { name: "shot", description: "A screenshot", inputSchema: { type: "object", properties: {} } }, { name: "hold", description: "Never answers", inputSchema: { type: "object", properties: {} } }] } })}\n\n`);
            return;
          }
          const result =
            m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
            : m.method === "tools/call" && m.params?.name === "shot" ? { content: [{ type: "image", data: BIG_SHOT, mimeType: "image/png" }, { type: "text", text: "[Image: /slack/files/shot.png]" }], isError: false }
            : m.method === "tools/call" ? { content: [{ type: "text", text: `from-http:${req.headers["mcp-session-id"] ?? ""}` }] }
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
            res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } }); res.on("close", () => { if (!res.complete) reject(new Error(`/mcp answer cut after ${Buffer.byteLength(out)} of ${res.headers["content-length"] ?? "?"} bytes`)); });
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
      assert.equal(httpRes.result?.content?.[0]?.text, "from-http:sess-blackbox-close-1", "called in the session its server gave");
      // An image larger than the text limit comes back whole, as the server gave it.
      const shot = await mcpCall(40, "tools/call", { name: "liveHttp__shot", arguments: {} });
      assert.deepEqual(shot.result, { content: [{ type: "image", data: BIG_SHOT, mimeType: "image/png" }, { type: "text", text: "[Image: /slack/files/shot.png]" }] });
      // An agent that gives up on a call (its request to the station closed) ends the call's request upstream, as
      // Node's fetch is aborted by the request's signal (tools/http.ts `disconnected`), long before the call's own
      // time is out.
      const gaveUp = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` } });
      gaveUp.on("error", () => {});
      gaveUp.end(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "liveHttp__hold", arguments: {} } }));
      await given("the held call upstream", () => heldCalls.length === 1 || null, station.err);
      gaveUp.destroy();
      const closedAt = await given("the call's request upstream ended with its asker", () => heldClosed[0] ?? null, station.err, 15000);
      assert.ok(closedAt - heldCalls[0]! < 15000, `ended ${closedAt - heldCalls[0]!} ms after it began`);
      const views = (await ask(owner, "GET", "/mcp-servers")).json?.servers as any[];
      assert.equal(views.find((v) => v.name === "liveHttp")?.headers?.Authorization, "Beare…_xyz", "its header masked");
      assert.deepEqual([views.find((v) => v.name === "liveSse")?.status, views.find((v) => v.name === "liveStdio")?.status, views.find((v) => v.name === "liveStdio")?.toolCount], ["ready", "ready", 2]);
      assert.equal(views.find((v) => v.name === "liveStdio")?.env?.SECRET_ENV, "topse…t123");
      assert.ok(!JSON.stringify(views).includes("topsecret123") && !JSON.stringify(views).includes("http_secret_xyz"), "no secret shown");
      assert.ok(seenHttpAuth.includes("Bearer http_secret_xyz"), `upstream HTTP server did not receive real Authorization header: ${JSON.stringify(seenHttpAuth)}`);

      const sseRes = await mcpCall(5, "tools/call", { name: "liveSse__hello", arguments: {} });
      assert.equal(sseRes.result?.content?.[0]?.text, "from-sse");

      // Removing liveHttp sends HTTP DELETE with Mcp-Session-Id and the station client must abort/close the hanging DELETE
      // on its close timeout (before finally closes server sockets): its 2 s waited for beside what follows.
      const removed = (async () => {
        const rmHttp = await ask(owner, "PUT", "/mcp-servers", { servers: { liveHttp: null } });
        assert.equal(rmHttp.status, 200, rmHttp.text);
        await given("HTTP DELETE sent with Mcp-Session-Id on server close", () => seenHttpDeletes.includes("sess-blackbox-close-1"), station.err);
        await given("hanging HTTP DELETE aborted/closed by station client timeout", () => deleteClosedByClient, station.err, 6000);
      })();
      removed.catch(() => {});

      // 7. Exported names and results as a chat's agent gets them: illegal characters made `_`, at most 48 long, two that
      //    come out the same told apart by a hash, each name the same whatever order the server lists its tools in; text,
      //    image and resource content as given, text past its limit cut with a notice, an image past the text limit
      //    whole and images past theirs said in a notice, the text beside them kept.
      const labScript = join(fresh("lab-mcp"), "lab.js");
      writeFileSync(labScript, LAB_SERVER);
      const longA = "extremely_verbose_upstream_tool_name_version_one";
      const longB = "extremely_verbose_upstream_tool_name_version_two";
      const srvTools = ["a.b", "a_b", longA, longB, "plain"];
      const lab = (kind: string, more: object = {}) => ({ command: process.execPath, args: [labScript], env: { KIND: kind, ...more } });
      assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { jira: lab("jira"), srv: lab("srv", { TOOLS: srvTools.join(",") }), lab: lab("lab"), big: lab("big") } })).status, 200);
      const readyAll = (names: string[]) => given(`${names} ready`, async () => {
        const list = ((await ask(owner, "GET", "/mcp-servers")).json?.servers ?? []) as any[];
        return names.every((n) => list.find((x) => x.name === n)?.status === "ready") || null;
      }, station.err);
      await readyAll(["jira", "srv", "lab", "big"]);
      // (images past their share: some 12 MiB each way, asked of a server of its own at once, looked at last)
      const tooBigAsked = mcpCall(54, "tools/call", { name: "big__toobig", arguments: {} });
      const exported = async (server: string) => {
        const tools = ((await mcpCall(50, "tools/list")).result?.tools ?? []) as any[];
        // (a server's tool is described as `[server] <its upstream name>` here: the lab's descriptions are their names)
        return new Map(tools.filter((t) => String(t.description).startsWith(`[${server}] `)).map((t) => [String(t.description).slice(server.length + 3), t.name as string]));
      };
      assert.equal((await exported("jira")).get("issue.get/v2:detail"), "jira__issue_get_v2_detail");
      const forward = await exported("srv");
      assert.deepEqual([...forward.keys()].sort(), [...srvTools].sort());
      for (const name of forward.values()) assert.match(name, /^[a-zA-Z0-9_-]{1,48}$/);
      assert.notEqual(forward.get("a.b"), forward.get("a_b"));
      assert.notEqual(forward.get(longA), forward.get(longB));
      assert.equal(forward.get("plain"), "srv__plain");
      assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { srv: lab("srv", { TOOLS: [...srvTools].reverse().join(",") }) } })).status, 200);
      const reversed = await given("srv listed again, its tools reversed", async () => {
        const m = await exported("srv");
        const g = ((await ask(owner, "GET", "/mcp-servers")).json?.servers ?? []).find((x: any) => x.name === "srv");
        return g?.status === "ready" && JSON.stringify(g?.tools) === JSON.stringify([...srvTools].reverse()) && m.size === srvTools.length ? m : null;
      }, station.err);
      for (const t of srvTools) assert.equal(reversed.get(t), forward.get(t), `${t} named the same in either order`);

      const multi = await mcpCall(51, "tools/call", { name: "lab__multi", arguments: {} });
      assert.deepEqual(multi.result, { content: LAB_MULTI });
      const huge = await mcpCall(52, "tools/call", { name: "lab__huge", arguments: {} });
      assert.equal(huge.result?.content?.length, 1);
      assert.equal(huge.result.content[0].type, "text");
      assert.ok(huge.result.content[0].text.includes("[truncated:"), "cut with a notice");
      assert.ok(Buffer.byteLength(JSON.stringify(huge.result.content[0]), "utf8") <= MAX_RESULT_BYTES + 256, "within the limit");
      const bigImage = await mcpCall(53, "tools/call", { name: "lab__bigimg", arguments: {} });
      assert.deepEqual(bigImage.result, { content: [{ type: "text", text: "metadata" }, { type: "image", data: "A".repeat(MAX_RESULT_BYTES + 128 * 1024), mimeType: "image/png" }] });
      const tooBig = await tooBigAsked;
      assert.equal(tooBig.result?.content?.length, 3, JSON.stringify(tooBig.result).slice(0, 400));
      assert.deepEqual(tooBig.result.content[0], { type: "image", data: "A".repeat(4718592), mimeType: "image/png" });
      assert.equal(tooBig.result.content[1].type, "text");
      assert.ok(tooBig.result.content[1].text.includes("[truncated: image result"), tooBig.result.content[1].text);
      assert.deepEqual(tooBig.result.content[2], { type: "text", text: "caption" });
      await removed;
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

/// A stdio MCP server of the second case (`KIND`): `pub`/`priv`, `ping` and `grow` (which adds `later` and says
/// `notifications/tools/list_changed`); `gated`, noting each start in `$COUNT` and answering `initialize` only once
/// `$GATE` is there; `flaky`, noting each start in `$ATTEMPTS` and dying at once until `$OK` is there; `wide`, one tool
/// whose description outweighs Antigravity's tool budget.
const SECOND_SERVER = `
const fs = require("fs");
const kind = process.env.KIND;
if (kind === "flaky") { fs.appendFileSync(process.env.ATTEMPTS, Date.now() + "\\n"); if (!fs.existsSync(process.env.OK)) process.exit(1); }
if (kind === "gated") fs.appendFileSync(process.env.COUNT, "1\\n");
let grown = false;
const tools = () => kind === "wide" ? [{ name: "search", description: "Searches the docs. " + "x".repeat(30000), inputSchema: { type: "object", properties: { q: { type: "string" } } } }]
  : kind === "flaky" ? [{ name: "ok", description: "ok", inputSchema: { type: "object", properties: {} } }]
  : [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }, { name: "grow", description: "Adds a tool", inputSchema: { type: "object", properties: {} } }, ...(grown ? [{ name: "later", description: "Came later", inputSchema: { type: "object", properties: {} } }] : [])];
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const answer = (m) => {
  if (m.method === "initialize") say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: kind, version: "1" } } });
  else if (m.method === "tools/list") say({ jsonrpc: "2.0", id: m.id, result: { tools: tools() } });
  else if (m.method === "tools/call") {
    if (m.params.name === "grow") { grown = true; say({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }); }
    const a = m.params.arguments ?? {};
    say({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: kind === "wide" ? "found:" + a.q : kind + ":" + m.params.name + ":" + (a.msg ?? "") } ] } });
  }
};
let buf = "";
const pending = [];
const gateOpen = () => kind !== "gated" || fs.existsSync(process.env.GATE);
const drain = () => { while (pending.length && (gateOpen() || pending[0].method !== "initialize")) answer(pending.shift()); if (pending.length) setTimeout(drain, 20); };
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line.trim()) pending.push(JSON.parse(line));
  }
  drain();
});
`;

test("blackbox HTTP: managed MCP across stations: shared tools over the mesh, list_changed, writes at once while a handshake waits, backoff to failed, agents' proposals by card, budgets and the unbound gate", { skip, timeout: 85000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const dir = fresh("mcp2");
  const script = join(dir, "server.js");
  writeFileSync(script, SECOND_SERVER);
  const [gate, count, attempts, ok] = ["gate", "count", "attempts", "ok"].map((n) => join(dir, n));
  const srv = (kind: string, more: object = {}) => ({ command: process.execPath, args: [script], env: { KIND: kind, ATTEMPTS: attempts, OK: ok, COUNT: count, GATE: gate }, ...more });
  const profile = { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };
  const agyProfile = { id: "ag", name: "AGY", runtime: "agy", home: "homes/ag", access: { kind: "subscription" }, models: ["gemini-4-neon"] };
  const a = stationDir({ language: "en", profiles: [profile, agyProfile], mcpServers: { pub: srv("pub", { shared: true, env: { KIND: "pub", SECRET: "only-on-station-A" } }), priv: srv("priv", { shared: false }), flaky: srv("flaky"), wide: srv("wide") } });
  const b = stationDir({ language: "en", profiles: [profile] });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = (alpns: Buffer[] = []) => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns, discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  // A station of the workspace the test speaks as, to ask A over the mesh as a peer would (`mcp.call`).
  const peerEp = await bind([Buffer.from("stillfail/station/2")]);
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }, { id: peerEp.id(), name: "x", ips: [peerEp.sockets()[0]!] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const st of [a, b]) {
    mkdirSync(join(st.data, "mesh"), { recursive: true });
    writeFileSync(join(st.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: st.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(st.id) }));
  }
  const bin = binOf("mm-reply");
  writeFileSync(join(bin, "agy"), `#!/bin/sh\ncase " $* " in *" --version "*) echo 0.1.0 ;; esac\nexit 0\n`);
  (await import("node:fs")).chmodSync(join(bin, "agy"), 0o755);
  // (Claude Code as binOf's, its arguments kept first: what the station launches it with)
  writeFileSync(join(bin, "claude-reply"), readFileSync(join(bin, "claude")));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf '%s\\0' "$@" > "$FAKE_OUT/claude-args-$$"\nexec /bin/sh "$(dirname "$0")/claude-reply" "$@"\n`);
  const outA = fresh("out");
  const env = (name: string) => ({ PATH: bin, FAKE_OUT: name === "a" ? outA : fresh("out"), FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const began = Date.now();
  const [sa, sb] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  const [ownerEp, memberEp] = [await bind(), await bind()];
  try {
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const st of [a, b]) {
      await given("online", () => readJson(join(st.data, "run", "presence.json"))?.online === true, detail);
      await given("its peers' addresses", () => readJson(join(st.data, "mesh", "cloud.json"))?.peers?.filter((x: any) => x.id !== peerEp.id()).every((x: any) => x.ips.length === 1), detail);
    }
    const ownerA = (await openAdminConn(ownerEp, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", ownerEp.id(), "owner", { sub: "u-o", email: "o@example.com" }))).conn;
    const ownerB = (await openAdminConn(ownerEp, b.id, `127.0.0.1:${pb}`, signMemberJwt("w1", ownerEp.id(), "owner", { sub: "u-o", email: "o@example.com" }))).conn;
    const memberA = (await openAdminConn(memberEp, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", memberEp.id(), "member", { sub: "u-m", email: "m@example.com" }))).conn;
    const ask = async (c: Connection, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const servers = async (c: Connection = ownerA) => ((await ask(c, "GET", "/mcp-servers")).json?.servers ?? []) as any[];
    const statusOf = async (name: string, c: Connection = ownerA) => (await servers(c)).find((x) => x.name === name)?.status;
    const chatOn = async (c: Connection, data: string, body: object = { runtime: "claude", profile: "cc" }) => {
      const made = await ask(c, "POST", "/sessions", { title: "MCP", ...body });
      assert.equal(made.status, 200, made.text);
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
      db.close();
      const port = await given("mcp port", () => readJson(join(data, "run", "mcp.json"))?.port ?? readJson(join(data, "run", "ports.json"))?.mcp ?? null, detail) as number;
      let id = 0;
      const call = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
        const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
          let out = "";
          res.on("data", (d) => (out += d));
          res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } }); res.on("close", () => { if (!res.complete) reject(new Error(`/mcp answer cut after ${Buffer.byteLength(out)} of ${res.headers["content-length"] ?? "?"} bytes`)); });
        });
        req.on("error", reject);
        req.end(payload);
      });
      const names = async () => ((await call("tools/list")).result?.tools ?? []).map((t: any) => t.name as string) as string[];
      return { key: made.json.key as string, thread: made.json.thread.id as number, call, names };
    };

    // 1. Shared and not, as each says; a member changes nothing, reloads nothing.
    await given("A's servers ready", async () => ((await statusOf("pub")) === "ready" && (await statusOf("priv")) === "ready") || null, detail);
    const view = await servers();
    assert.deepEqual([view.find((x) => x.name === "pub")?.shared, view.find((x) => x.name === "priv")?.shared], [true, false]);
    assert.ok(!JSON.stringify(view).includes("only-on-station-A"));
    for (const refused of [await ask(memberA, "PUT", "/mcp-servers", { servers: { x: { command: "echo" } } }), await ask(memberA, "POST", "/mcp-servers/reload", {})]) {
      assert.equal(refused.status, 403);
      assert.deepEqual(refused.json.errorCode, { key: "station.refused.mcp.managersOnly" });
    }

    // 2. B's chat finds A's shared server's tool alone, said as A's, and calls it over the mesh; a peer asking A to call
    //    its unshared one is refused there.
    const chatA = await chatOn(ownerA, a.data);
    const chatB = await chatOn(ownerB, b.data);
    const remote = await given("A's shared tool on B", async () => {
      const tools = ((await chatB.call("tools/list")).result?.tools ?? []) as any[];
      return tools.find((t) => t.name.endsWith("pub__ping")) ?? null;
    }, detail);
    const toolsB = await chatB.names();
    assert.ok(!toolsB.some((n) => n.includes("priv__")), `an unshared server stays on A: ${toolsB}`);
    assert.ok(String(remote.description).includes("a"), remote.description);
    assert.match(String(remote.description), /@ a\]/, "said as station a's");
    const viaMesh = await chatB.call("tools/call", { name: remote.name, arguments: { msg: "hello" } });
    assert.deepEqual(viaMesh.result, { content: [{ type: "text", text: "pub:ping:hello" }] });
    const conn = await peerEp.connect({ id: a.id, ips: [`127.0.0.1:${pa}`], relays: [] }, Buffer.from("stillfail/station/2"));
    const peerAsk = async (request: object) => {
      const st = await conn.openBi();
      await writeLine(st, { workspace: "w1", request });
      await st.finish();
      return await new LineReader(st).line();
    };
    const refusedPriv = await peerAsk({ method: "mcp.call", server: "priv", tool: "ping", arguments: {} });
    assert.equal(refusedPriv?.result?.isError, true, JSON.stringify(refusedPriv));
    const allowedPub = await peerAsk({ method: "mcp.call", server: "pub", tool: "ping", arguments: { msg: "peer" } });
    assert.deepEqual(allowedPub?.result?.content, [{ type: "text", text: "pub:ping:peer" }], JSON.stringify(allowedPub));

    // 3. Upstream list_changed: the new tool exposed in place; turned off, its tools gone, its entry kept.
    await chatA.call("tools/call", { name: "pub__grow", arguments: {} });
    await given("its new tool exposed", async () => (await chatA.names()).includes("pub__later") || null, detail);
    assert.equal((await ask(ownerA, "PUT", "/mcp-servers", { servers: { pub: srv("pub", { shared: true, enabled: false }) } })).status, 200);
    await given("turned off: its tools gone", async () => (!(await chatA.names()).some((n) => n.startsWith("pub__")) && (await statusOf("pub")) === "disabled") || null, detail);
    assert.ok("pub" in (readJson(join(a.data, "config.json"))?.mcpServers ?? {}));

    // 4. An owner's write answers at once, its handshake still waiting ("connecting", its secret masked); one start
    //    for it; a reload answers at once too, started once more.
    const put = await ask(ownerA, "PUT", "/mcp-servers", { servers: { gated: srv("gated", { env: { KIND: "gated", COUNT: count, GATE: gate, KEY: "secret_api_key_987654321" } }) } });
    assert.equal(put.status, 200, put.text);
    const gatedView = put.json.servers.find((x: any) => x.name === "gated");
    assert.deepEqual([gatedView.status, gatedView.env.KEY], ["connecting", "secre…4321"]);
    writeFileSync(gate, "");
    await given("gated ready", async () => ((await statusOf("gated")) === "ready") || null, detail);
    assert.equal(readFileSync(count, "utf8").trim().split("\n").length, 1);
    rmSync(gate);
    const rel = await ask(ownerA, "POST", "/mcp-servers/gated/reload", {});
    assert.equal(rel.status, 200, rel.text);
    assert.equal(rel.json.servers.find((x: any) => x.name === "gated").status, "connecting");
    writeFileSync(gate, "");
    await given("gated ready again", async () => ((await statusOf("gated")) === "ready") || null, detail);
    assert.equal(readFileSync(count, "utf8").trim().split("\n").length, 2);

    // 5. Antigravity's chats list tools within its budget: a tool too heavy is reached through station_tool.
    const agyChat = await chatOn(ownerA, a.data, { runtime: "agy", profile: "ag" });
    const agyNames = await agyChat.names();
    assert.ok(agyNames.includes("station_tool") && !agyNames.includes("wide__search"), `budgeted: ${agyNames}`);
    assert.ok((await chatA.names()).includes("wide__search"), "a Claude chat lists it");
    const indirect = await agyChat.call("tools/call", { name: "station_tool", arguments: { name: "wide__search", arguments: { q: "mcp" } } });
    assert.equal(indirect.result?.content?.[0]?.text, "found:mcp", JSON.stringify(indirect));

    // 6. An agent's proposal (mcp_servers): listed at once; refused before any card when invalid; a card otherwise,
    //    its secret masked, nothing changed until an owner confirms; a member cannot; declined, nothing changes; the
    //    option's id decides over its words.
    const listedNow = await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "list" } });
    assert.ok(Array.isArray(JSON.parse(listedNow.result.content[0].text).servers), JSON.stringify(listedNow));
    const cards = () => {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return db.prepare("SELECT thread, n, text, card FROM entries WHERE card LIKE '%mcpServer%' ORDER BY n").all() as { thread: number; n: number; text: string; card: string }[]; } finally { db.close(); }
    };
    const invalid = await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "upsert", name: "stillfail", command: "echo" } });
    assert.equal(invalid.result?.isError, true, JSON.stringify(invalid));
    assert.equal(cards().length, 0, "no card for an invalid proposal");
    const proposed = await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "upsert", name: "docs", type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer super-secret-token-1234" }, shared: true, enabled: false, reason: "Add docs MCP for team search" } });
    assert.match(proposed.result.content[0].text, /"card":"posted"/, JSON.stringify(proposed));
    const c1 = await given("its card", () => cards()[0] ?? null, detail);
    assert.ok(!c1.text.includes("super-secret-token-1234") && !c1.card.includes("super-secret-token-1234"), "its secret masked in the card");
    assert.ok(c1.text.includes("跨 Station 共享：是") || c1.text.includes("Shared across stations: yes"), c1.text);
    assert.equal(readJson(join(a.data, "config.json"))?.mcpServers?.docs, undefined, "nothing before it is confirmed");
    const options = JSON.parse(c1.card).options as { id: string; label: string }[];
    assert.deepEqual(options.map((o) => o.id), ["confirm", "decline"]);
    const decide = (c: Connection, card: { thread: number; n: number }, option: string, id?: string) => ask(c, "PUT", `/threads/${card.thread}/closed-card`, { n: card.n, option, ...(id ? { optionId: id } : {}) });
    const notApproved = await decide(memberA, c1, options[0]!.label);
    assert.equal(notApproved.status, 403, "a member cannot approve");
    assert.deepEqual(notApproved.json.errorCode, { key: "station.refused.mcp.approveManagersOnly" });
    assert.equal((await decide(ownerA, c1, options[0]!.label)).status, 200);
    await given("approved: written", () => readJson(join(a.data, "config.json"))?.mcpServers?.docs ?? null, detail);
    const docs = readJson(join(a.data, "config.json")).mcpServers.docs;
    assert.deepEqual([docs.shared, docs.headers.Authorization], [true, "Bearer super-secret-token-1234"]);
    // (its agent told as a station notice, managed-mcp-tool.ts `#d.notify`: hub.notify; never an entry of its chat)
    const said = () => promptsIn(outA).flatMap((p) => [...p.matchAll(/<message via="station"[^>]*>\n([\s\S]*?)\n<\/message>/g)].map((m) => m[1]!)).filter((t) => t.includes("MCP server"));
    const inChat = () => {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE author_kind = 'station' AND thread = ? AND text LIKE '%MCP server%'").get(chatA.thread) as { n: number }).n; } finally { db.close(); }
    };
    await given("its agent told it was approved", () => said().some((t) => t.includes("approved")) || null, detail);
    assert.equal(inChat(), 0, "nothing in its chat");
    // Nested args, a stdio argv.
    await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "upsert", args: { name: "stdio_nested", command: "node", args: ["-e", "console.log(1)"], shared: true, enabled: false, reason: "Add stdio server via nested args" } } });
    const c2 = await given("its card", () => cards()[1] ?? null, detail);
    assert.equal((await decide(ownerA, c2, JSON.parse(c2.card).options[0].label)).status, 200);
    const nested = await given("nested written", () => readJson(join(a.data, "config.json"))?.mcpServers?.stdio_nested ?? null, detail);
    assert.deepEqual([nested.command, nested.args, nested.shared], ["node", ["-e", "console.log(1)"], true]);
    // Declined: nothing changes, the chat told.
    await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "remove", args: { name: "docs", reason: "test decline" } } });
    const c3 = await given("its card", () => cards()[2] ?? null, detail);
    assert.equal((await decide(ownerA, c3, JSON.parse(c3.card).options[1].label)).status, 200);
    await given("told declined", () => said().some((t) => t.includes("declined")) || null, detail);
    assert.ok(readJson(join(a.data, "config.json"))?.mcpServers?.docs, "declined: kept");
    // The id decides over the words: "decline" with the confirm label, then "confirm" with English words.
    await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "remove", args: { name: "docs", reason: "declined by id" } } });
    const c4 = await given("its card", () => cards()[3] ?? null, detail);
    assert.equal((await decide(ownerA, c4, JSON.parse(c4.card).options[0].label, "decline")).status, 200);
    await given("told declined again", () => said().filter((t) => t.includes("declined")).length >= 2 || null, detail);
    assert.ok(readJson(join(a.data, "config.json"))?.mcpServers?.docs, "declined by id: kept");
    await chatA.call("tools/call", { name: "mcp_servers", arguments: { action: "remove", args: { name: "docs", reason: "approved by id in English" } } });
    const c5 = await given("its card", () => cards()[4] ?? null, detail);
    assert.equal((await decide(ownerA, c5, "Approve and apply", " confirm ")).status, 200);
    await given("removed by id", () => readJson(join(a.data, "config.json"))?.mcpServers?.docs === undefined || null, detail);

    // 8. A chat's Claude Code is launched with the silent-subagent rule: its matcher takes the station's speaking tools,
    //    never an outside server's (even one named chat_post); its hook denies a subagent's chat_post.
    assert.ok((await ask(ownerA, "POST", `/threads/${chatA.thread}/messages`, { text: "hello" })).status < 300);
    const launched = await given("its Claude Code launched", () => {
      const all = (existsSync(outA) ? readdirSync(outA) : []).filter((n: string) => n.startsWith("claude-args-")).map((f) => readFileSync(join(outA, f), "utf8").split("\0"));
      return all.find((args) => args.includes("--settings") && args.includes("--session-id")) ?? null;
    }, detail);
    const settings = JSON.parse(launched[launched.indexOf("--settings") + 1]!);
    const rule = settings.hooks.PreToolUse[0];
    const matcher = new RegExp(`^(?:${rule.matcher})$`);
    assert.deepEqual(["mcp__stillfail__chat_post", "mcp__stillfail__slack_api", "mcp__stillfail__ext__chat_post", "mcp__stillfail__ext__echo"].map((n) => matcher.test(n)), [true, true, false, false]);
    const command = rule.hooks[0].command as string;
    const hookFile = /^'[^']*' '([^']*)'/.exec(command)![1]!;
    if (!existsSync(hookFile)) { mkdirSync(dirname(hookFile), { recursive: true }); writeFileSync(hookFile, readFileSync(new URL("../../../../station/assets/agents/subagent-hook.mjs", import.meta.url))); }
    const hookOut = spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ agent_id: "sub-1", tool_name: "mcp__stillfail__chat_post", tool_input: {} }), encoding: "utf8", env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` } });
    assert.equal(JSON.parse(hookOut.stdout).hookSpecificOutput.permissionDecision, "deny", hookOut.stdout + hookOut.stderr);

    // 7. A server that keeps dying is tried again after 1, 2, 4 and 8 s, then given up (`failed`) and left; reloaded by
    //    an owner once it can start, it is ready, its tools exposed.
    await given("flaky given up", async () => ((await statusOf("flaky")) === "failed") || null, detail, 40000);
    const times = () => readFileSync(attempts, "utf8").trim().split("\n").map(Number);
    const tried = times();
    assert.equal(tried.length, 5, `tried ${tried.length} times`);
    for (const [i, wait] of [1000, 2000, 4000, 8000].entries()) assert.ok(tried[i + 1]! - tried[i]! >= wait * 0.9, `wait ${i}: ${tried[i + 1]! - tried[i]!} ms`);
    writeFileSync(ok, "");
    const reloaded = await ask(ownerA, "POST", "/mcp-servers/flaky/reload", {});
    assert.equal(reloaded.status, 200, reloaded.text);
    await given("flaky ready", async () => ((await statusOf("flaky")) === "ready") || null, detail);
    assert.equal(times().length, 6, "once more, by the reload alone");
    assert.ok((await chatA.names()).includes("flaky__ok"));
    void began;
  } finally {
    await Promise.all([ownerEp.close(), memberEp.close(), peerEp.close()]);
    await sa.stop();
    await sb.stop();
  }
});

test("blackbox HTTP: a station in no workspace refuses its chats' calls of outside MCP tools, still listing them", { skip, timeout: 60000 }, async () => {
  const dir = fresh("mcp3");
  const script = join(dir, "server.js");
  writeFileSync(script, SECOND_SERVER);
  const u = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }], mcpServers: { pub: { command: process.execPath, args: [script], env: { KIND: "pub" } } } });
  // (a chat of its own from before, its token known: a station in no workspace has no member door to make one)
  Store.open(join(u.data, "stillfail.db"), join(u.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never).close();
  const db = new DatabaseSync(join(u.data, "stillfail.db"));
  db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES('chat:c-unbound','ember','thread','claude','cc',?,'tok-unbound',?,?)").run(join(u.data, "sessions", "unbound"), Date.now(), Date.now());
  db.close();
  const station = await launch(u.data, u.app, { PATH: binOf("u-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "u" });
  try {
    const port = await given("mcp port", () => readJson(join(u.data, "run", "mcp.json"))?.port ?? readJson(join(u.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
    let id = 0;
    const call = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
      const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tok-unbound", "content-length": Buffer.byteLength(payload) } }, (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } }); res.on("close", () => { if (!res.complete) reject(new Error(`/mcp answer cut after ${Buffer.byteLength(out)} of ${res.headers["content-length"] ?? "?"} bytes`)); });
      });
      req.on("error", reject);
      req.end(payload);
    });
    await given("its outside tool listed", async () => ((await call("tools/list")).result?.tools ?? []).some((t: any) => t.name === "pub__ping") || null, station.err);
    const refused = await call("tools/call", { name: "pub__ping", arguments: { msg: "x" } });
    assert.equal(refused.result?.isError, true, JSON.stringify(refused));
    assert.equal(refused.result?.content?.[0]?.text, UNBOUND_REFUSAL);
    // Reached through station_tool, as by name (mcp.ts: `reached` falls to the same outward check): refused alike,
    // never sent to the server (its answer would be "pub:ping:x").
    const viaTool = await call("tools/call", { name: "station_tool", arguments: { name: "pub__ping", arguments: { msg: "x" } } });
    assert.equal(viaTool.result?.isError, true, JSON.stringify(viaTool));
    assert.equal(viaTool.result?.content?.[0]?.text, UNBOUND_REFUSAL);
  } finally {
    await station.stop();
  }
});

/// What a refused outward call says (station/src/tools/mcp.ts `UNBOUND_REFUSAL`).
const UNBOUND_REFUSAL =
  "Refused: this station is not in a still.fail workspace right now (it was removed from it, or has not joined one), so it does not post to chats or Slack, call Slack, or start jobs. Nothing was sent. Stop here and do not retry: when the station is back in its workspace, the interrupted work resumes and you can post then.";
