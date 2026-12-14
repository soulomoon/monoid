// Station-managed third-party MCP servers on two hosts of one workspace (tools/managed-mcp.ts, managed-mcp-tool.ts,
// api/routes/mcp-servers.ts; station/test/managed-mcp.test.ts's cases on real processes): A runs a stdio server of
// config.json's, shared; its tools reach A's chats under their exported names and B's chats over the mesh
// (`mcp.list`, `mcp.call`), told apart by the station; a member who is not an owner or admin changes nothing, an
// owner's `PUT /mcp-servers` takes effect at once with its secrets masked; a server that dies is tried again and
// given up once it keeps dying (`failed`). Under scripts/native.ts run (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

// A stdio MCP server: newline-delimited JSON-RPC, `ping` and `echo`, its tools changed once `grow` is called.
const SERVER = `
let buf = "";
let grown = false;
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "t", version: "1" } } });
    else if (m.method === "tools/list") {
      const tools = [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: { word: { type: "string" } } } }, { name: "grow", description: "Adds a tool" }];
      if (grown) tools.push({ name: "later", description: "Came later" });
      // (a tool a page: every list is read across its pages)
      const at = Number(m.params?.cursor ?? 0);
      say({ jsonrpc: "2.0", id: m.id, result: { tools: tools.slice(at, at + 1), ...(at + 1 < tools.length ? { nextCursor: String(at + 1) } : {}) } });
    } else if (m.method === "tools/call") {
      if (m.params.name === "grow") { grown = true; say({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }); }
      if (m.params.name === "boom") { say({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "it broke" } }); continue; }
      say({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "pong " + (m.params.arguments.word ?? "") + " from " + process.env.WHERE }] } });
    }
  }
});
`;

function mcpCall(port: number, token: string, id: number, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

test("managed MCP servers: a shared stdio server's tools reach both stations' chats, managed by owners alone", { skip, timeout: 90_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const dir = fresh("mcp");
  const script = join(dir, "server.js");
  writeFileSync(script, SERVER);
  const server = (where: string, more: object = {}) => ({ command: process.execPath, args: [script], env: { WHERE: where, TOKEN: "supersecretvalue" }, ...more });
  const a = stationDir({ language: "en", profiles: [profile], connects: [], mcpServers: { tools: server("A", { shared: true }), mine: server("A") } });
  const b = stationDir({ language: "en", profiles: [profile], connects: [], mcpServers: { tools: server("B") } });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
  }
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [ea, eb] = [env("a"), env("b")];
  const [sa, sb] = [await launch(a.data, a.app, ea), await launch(b.data, b.app, eb)];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const owner = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const member = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) {
      await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
      await given("its peer's address", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    }
    const ownerA = (await openAdminConn(owner, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", owner.id()))).conn;
    const ownerB = (await openAdminConn(owner, b.id, `127.0.0.1:${pb}`, signMemberJwt("w1", owner.id()))).conn;
    const memberA = await openAdminConn(member, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", member.id(), "member", { sub: "u_m", email: "m@example.com" }));
    assert.ok(memberA.helloReply.ok, JSON.stringify(memberA.helloReply));

    const servers = async (conn: Connection) => {
      const r = await adminCall(conn, "GET", "/mcp-servers");
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body).servers as any[];
    };
    const ready = (list: any[], name: string) => list.find((s) => s.name === name)?.status === "ready";
    let lastServersA: any[] = [];
    let lastServersB: any[] = [];
    const viewA = await given(
      "A's servers ready",
      async () => {
        const l = await servers(ownerA);
        lastServersA = l;
        return ready(l, "tools") && ready(l, "mine") ? l : null;
      },
      () => `${detail()}\nlast A servers: ${JSON.stringify(lastServersA)}`,
    );
    const shown = viewA.find((s) => s.name === "tools");
    assert.deepEqual([shown.transport, shown.shared, shown.tools, shown.toolCount, shown.error], ["stdio", true, ["ping", "grow"], 2, null]);
    assert.ok(!JSON.stringify(viewA).includes("supersecretvalue"), "its secrets masked");
    await given(
      "B's server ready and A's ping in B's catalog",
      async () => {
        const l = await servers(ownerB);
        lastServersB = l;
        // A reports ready before it sends its tools to B.
        const tools = readJson(join(b.data, "mcp-catalog.json"))?.peers?.w1?.[a.id]?.servers?.tools?.tools;
        return ready(l, "tools") && Array.isArray(tools) && tools.some((tool) => tool.name === "ping");
      },
      () => `${detail()}\nlast B servers: ${JSON.stringify(lastServersB)}`,
    );

    // (a member who is not an owner or admin reads, and changes nothing)
    const refused = await adminCall(memberA.conn, "PUT", "/mcp-servers", { "content-type": "application/json" }, json({ servers: { x: null } }));
    assert.equal(refused.status, 403, refused.body);
    assert.equal((await adminCall(memberA.conn, "POST", "/mcp-servers/reload")).status, 403);

    // A chat on each station.
    const sessionOf = async (conn: Connection, data: string) => {
      const made = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, json({ runtime: "claude", profile: "p", title: "MCP" }));
      assert.equal(made.status, 200, made.body);
      const key = JSON.parse(made.body).key as string;
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
      db.close();
      const port = await given("mcp port", () => readJson(join(data, "run", "mcp.json"))?.port ?? readJson(join(data, "run", "ports.json"))?.mcp ?? null, detail);
      return { token, port: port as number };
    };
    const [chatA, chatB] = [await sessionOf(ownerA, a.data), await sessionOf(ownerB, b.data)];

    // A's chat: its own servers' tools; `mcp_servers` offered.
    const listedA = await mcpCall(chatA.port, chatA.token, 1, "tools/list");
    const namesA = (listedA.result.tools as any[]).map((t) => t.name);
    for (const n of ["tools__ping", "tools__grow", "mine__ping", "mcp_servers"]) assert.ok(namesA.includes(n), `${n} in ${namesA}`);
    assert.equal((listedA.result.tools as any[]).find((t) => t.name === "tools__ping").description, "[tools] Answers pong");
    const pingA = await mcpCall(chatA.port, chatA.token, 2, "tools/call", { name: "tools__ping", arguments: { word: "hi" } });
    assert.deepEqual(pingA.result, { content: [{ type: "text", text: "pong hi from A" }] });

    // B's chat: its own `tools` first, A's shared one told apart by A's id; mine is A's alone, not shared.
    const listedB = await mcpCall(chatB.port, chatB.token, 3, "tools/list");
    const toolsB = listedB.result.tools as any[];
    const tag = a.id.slice(0, 6);
    const remote = toolsB.find((t) => t.name === `${tag}_tools__ping`);
    assert.ok(remote, `A's shared tool in ${toolsB.map((t) => t.name)}`);
    assert.equal(remote.description, "[tools @ a] Answers pong");
    assert.ok(toolsB.some((t) => t.name === "tools__ping"), "B's own");
    assert.ok(!toolsB.some((t) => t.name.includes("mine__")), "an unshared server stays on its station");
    const viaMesh = await mcpCall(chatB.port, chatB.token, 4, "tools/call", { name: `${tag}_tools__ping`, arguments: { word: "far" } });
    assert.deepEqual(viaMesh.result, { content: [{ type: "text", text: "pong far from A" }] });
    const own = await mcpCall(chatB.port, chatB.token, 5, "tools/call", { name: "tools__ping", arguments: { word: "near" } });
    assert.deepEqual(own.result, { content: [{ type: "text", text: "pong near from B" }] });

    // The server's tools changed (`notifications/tools/list_changed`): listed again across all its pages, no session
    // restarted, however many calls went before (request ids go on with each).
    for (let i = 0; i < 20; i++) assert.equal((await mcpCall(chatA.port, chatA.token, 100 + i, "tools/call", { name: "tools__ping", arguments: { word: "again" } })).result.content[0].text, "pong again from A");
    await mcpCall(chatA.port, chatA.token, 6, "tools/call", { name: "tools__grow", arguments: {} });
    await given("its new tool listed", async () => (await servers(ownerA)).find((s) => s.name === "tools")?.tools.includes("later"), detail);

    // An agent proposes a server (`mcp_servers`): nothing changes until an owner or admin confirms its card.
    const asked = await mcpCall(chatA.port, chatA.token, 7, "tools/call", { name: "mcp_servers", arguments: { action: "upsert", args: { name: "extra", command: process.execPath, args: [script], env: { WHERE: "X" }, reason: "more tools" } } });
    assert.equal(asked.result.isError, undefined, JSON.stringify(asked));
    assert.match(asked.result.content[0].text, /"card":"posted"/);
    assert.ok(!(await servers(ownerA)).some((s) => s.name === "extra"), "not before it is confirmed");
    const cardOf = () => {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const row = db.prepare("SELECT thread, n, card FROM entries WHERE card LIKE '%mcpServer%' ORDER BY n DESC LIMIT 1").get() as { thread: number; n: number; card: string };
      db.close();
      return row;
    };
    const card = cardOf();
    const confirm = JSON.parse(card.card).options[0].label as string;
    const byMember = await adminCall(memberA.conn, "PUT", `/threads/${card.thread}/closed-card`, { "content-type": "application/json" }, json({ n: card.n, option: confirm }));
    assert.equal(byMember.status, 403, byMember.body);
    const byOwner = await adminCall(ownerA, "PUT", `/threads/${card.thread}/closed-card`, { "content-type": "application/json" }, json({ n: card.n, option: confirm }));
    assert.equal(byOwner.status, 200, byOwner.body);
    await given("the proposed server runs", async () => ready(await servers(ownerA), "extra"), detail);
    // Its agent told as a station notice (managed-mcp-tool.ts `#d.notify`: hub.notify), in its next prompt, never an
    // entry of its chat.
    const said = 'lin@example.com approved MCP server change (upsert \\"extra\\"): applied.';
    const told = () => readdirSync(ea.FAKE_OUT).filter((f) => f.startsWith("prompt-")).map((f) => readFileSync(join(ea.FAKE_OUT, f), "utf8")).find((p) => p.includes(said) && p.includes("via=\\\"station\\\"")) ?? null;
    assert.ok(await given("its agent told", told, detail));
    const kept = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    assert.equal((kept.prepare("SELECT COUNT(*) AS n FROM entries WHERE author_kind = 'station' AND text LIKE '%approved MCP server change%'").get() as { n: number }).n, 0, "nothing in its chat");
    kept.close();

    // A real legacy HTTP+SSE MCP server on loopback for end-to-end verification alongside unreachable SSE & dead stdio.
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
    await new Promise<void>((r) => sseSrv.listen(0, "127.0.0.1", r));
    const sseUrl = `http://127.0.0.1:${(sseSrv.address() as AddressInfo).port}/sse`;
    try {
      // An owner adds a server whose command dies at once, a live legacy SSE server, and an unreachable SSE server.
      const put = await adminCall(ownerA, "PUT", "/mcp-servers", { "content-type": "application/json" }, json({ servers: { dead: { command: "/bin/false" }, liveSse: { type: "sse", url: sseUrl }, old: { type: "sse", url: "http://127.0.0.1:9/sse" }, mine: null } }));
      assert.equal(put.status, 200, put.body);
      const after = JSON.parse(put.body).servers as any[];
      assert.deepEqual(after.map((s) => s.name), ["dead", "extra", "liveSse", "old", "tools"]);
      await given("live legacy SSE server ready", async () => ready(await servers(ownerA), "liveSse"), detail);
      const sseReply = await mcpCall(chatA.port, chatA.token, 8, "tools/call", { name: "liveSse__hello", arguments: {} });
      assert.deepEqual(sseReply.result, { content: [{ type: "text", text: "from-sse" }] });
      assert.ok(JSON.parse(readJsonText(a.data)).mcpServers.tools.env.TOKEN === "supersecretvalue", "config.json keeps the secret the masked view hid");
      // Both unreachable legacy SSE (`old`) and crashing stdio (`dead`) retry with backoff and are given up as `failed`.
      const old = await given("unreachable SSE server failed", async () => (await servers(ownerA)).find((s) => s.name === "old" && s.status === "failed"), detail, 60_000);
      assert.ok(old.error && !/not served/i.test(old.error), `expected real connection error, got: ${old.error}`);
      const dead = await given("given up", async () => (await servers(ownerA)).find((s) => s.name === "dead" && s.status === "failed"), detail, 60_000);
      assert.match(dead.error, /exited with code 1/);
      // Reloaded by an owner: tried again from the start.
      const reload = await adminCall(ownerA, "POST", "/mcp-servers/dead/reload");
      assert.equal(reload.status, 200, reload.body);
      assert.equal(JSON.parse(reload.body).servers.find((s: any) => s.name === "dead").status, "connecting");
      assert.equal((await adminCall(ownerA, "POST", "/mcp-servers/nope/reload")).status, 404);
    } finally {
      sseSrv.closeAllConnections();
      sseSrv.close();
    }
  } finally {
    await owner.close();
    await member.close();
    await sa.stop();
    await sb.stop();
  }
});

function readJsonText(data: string): string {
  return readFileSync(join(data, "config.json"), "utf8");
}
