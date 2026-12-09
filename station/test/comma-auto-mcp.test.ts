import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommaConnectedMcp } from "../src/comma/surface.ts";
import { ManagedMcp } from "../src/tools/managed-mcp.ts";
import type { McpClient, McpClientEvents, UpstreamTool } from "../src/tools/managed-mcp-client.ts";
import type { ManagedMcpServerConfig } from "../src/tools/managed-mcp-config.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";

class FakeMcpClient implements McpClient {
  readonly tools: UpstreamTool[];
  closed = false;
  calls: { name: string; args: Record<string, unknown> }[] = [];
  constructor(tools: UpstreamTool[]) {
    this.tools = tools;
  }
  async connect(): Promise<UpstreamTool[]> {
    return this.tools;
  }
  async listTools(): Promise<UpstreamTool[]> {
    return this.tools;
  }
  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    return { content: [{ type: "text" as const, text: `ok:${name}` }] };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

test("parseCommaConnectedMcp validates same-origin, resolves relative /mcp, injects connect Bearer, and rejects SSRF", () => {
  const rel = parseCommaConnectedMcp(
    { name: "open-loop", type: "http", url: "/mcp", shared: true },
    "https://loop.example.com",
    "ol_conn_tok_123",
  );
  assert.ok(rel);
  assert.equal(rel.name, "open-loop");
  assert.equal(rel.cfg.type, "http");
  assert.equal(rel.cfg.url, "https://loop.example.com/mcp");
  assert.equal(rel.cfg.shared, true);
  assert.equal(rel.cfg.headers?.Authorization, "Bearer ol_conn_tok_123");

  // Explicit Authorization header is preserved (not overwritten)
  const custom = parseCommaConnectedMcp(
    { name: "open-loop", type: "http", url: "https://loop.example.com/mcp", headers: { Authorization: "Bearer custom" } },
    "https://loop.example.com",
    "ol_conn_tok_123",
  );
  assert.ok(custom);
  assert.equal(custom.cfg.headers?.Authorization, "Bearer custom");
  assert.equal(custom.cfg.shared, false);

  // Cross-origin, protocol-relative, embedded creds, stdio, reserved name all rejected
  assert.equal(parseCommaConnectedMcp({ name: "open-loop", type: "http", url: "https://evil.example.com/mcp" }, "https://loop.example.com", "tok"), null);
  assert.equal(parseCommaConnectedMcp({ name: "open-loop", type: "http", url: "//evil.example.com/mcp" }, "https://loop.example.com", "tok"), null);
  assert.equal(parseCommaConnectedMcp({ name: "open-loop", type: "http", url: "https://user:pass@loop.example.com/mcp" }, "https://loop.example.com", "tok"), null);
  assert.equal(parseCommaConnectedMcp({ name: "open-loop", type: "stdio", url: "/mcp" }, "https://loop.example.com", "tok"), null);
  assert.equal(parseCommaConnectedMcp({ name: "stillfail", type: "http", url: "/mcp" }, "https://loop.example.com", "tok"), null);
});

test("ManagedMcp dynamic servers respect workspace isolation, explicit config precedence, peer sharing, and teardown", async () => {
  const rawConfig: Record<string, unknown> = { mcpServers: {} };
  const clients = new Map<string, FakeMcpClient>();
  const mgr = new ManagedMcp({
    config: { raw: () => rawConfig },
    makeClient: (name: string, _cfg: ManagedMcpServerConfig, _events: McpClientEvents) => {
      const c = new FakeMcpClient([{ name: "loop_list", description: "List loops", inputSchema: { type: "object", properties: {} } }]);
      clients.set(name, c);
      return c;
    },
  });
  await mgr.start();

  const spec = parseCommaConnectedMcp(
    { name: "open-loop", type: "http", url: "/mcp", shared: true },
    "https://loop.example.com",
    "ol_conn_ws1",
  )!;
  await mgr.setDynamicServer("comma:c1", { name: spec.name, workspace: "ws1", cfg: spec.cfg });

  // Dynamic server never leaks into view() (config.json UI) or station-wide exposed()
  assert.deepEqual(mgr.view(), []);
  assert.deepEqual(mgr.exposed(), []);

  // Visible in ws1 via exposedFor and peer handlePeer, strictly hidden from ws2
  const ws1Tools = await mgr.exposedFor("ws1");
  assert.equal(ws1Tools.length, 1);
  assert.equal(ws1Tools[0]!.name, "open-loop__loop_list");
  const ws2Tools = await mgr.exposedFor("ws2");
  assert.equal(ws2Tools.length, 0);

  const peerWs1 = (await mgr.handlePeer("peer-a", { method: "mcp.list", workspace: "ws1" }, "ws1")) as { servers: Array<{ name: string }> };
  assert.deepEqual(peerWs1.servers.map((s) => s.name), ["open-loop"]);
  const peerWs2 = (await mgr.handlePeer("peer-a", { method: "mcp.list", workspace: "ws2" }, "ws2")) as { servers: Array<{ name: string }> };
  assert.deepEqual(peerWs2.servers, []);
  const peerCallWs2 = (await mgr.handlePeer("peer-a", { method: "mcp.call", workspace: "ws2", server: "open-loop", tool: "loop_list", arguments: {} }, "ws2")) as { isError?: boolean };
  assert.equal(peerCallWs2.isError, true);

  // Spoofed body workspace="ws1" from a ws2-authenticated peer or without authWorkspace must be rejected
  const spoofList = (await mgr.handlePeer("peer-evil", { method: "mcp.list", workspace: "ws1" }, "ws2")) as { servers: Array<{ name: string }> };
  assert.deepEqual(spoofList.servers, []);
  const spoofCall = (await mgr.handlePeer("peer-evil", { method: "mcp.call", workspace: "ws1", server: "open-loop", tool: "loop_list", arguments: {} }, "ws2")) as { isError?: boolean; content?: Array<{ text: string }> };
  assert.equal(spoofCall.isError, true);
  assert.match(spoofCall.content?.[0]?.text ?? "", /mismatch/i);
  const unauthedList = (await mgr.handlePeer("peer-unauthed", { method: "mcp.list", workspace: "ws1" })) as { servers: Array<{ name: string }> };
  assert.deepEqual(unauthedList.servers, []);
  const unauthedCall = (await mgr.handlePeer("peer-unauthed", { method: "mcp.call", workspace: "ws1", server: "open-loop", tool: "loop_list", arguments: {} })) as { isError?: boolean };
  assert.equal(unauthedCall.isError, true);

  // Direct McpEndpoint tools/call reaches dynamic workspace-scoped tool in ws1, denied in ws2
  const endpoint = new McpEndpoint(
    (tok) => (tok === "t1" ? "s1" : tok === "t2" ? "s2" : undefined),
    () => mgr.exposed(),
    undefined,
    undefined,
    { dynamicTools: (sess) => mgr.exposedFor(sess === "s1" ? "ws1" : "ws2") },
  );
  const okCall = await endpoint.handle("POST", "Bearer t1", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open-loop__loop_list", arguments: {} } }));
  assert.equal((okCall.body as any).result?.content?.[0]?.text, "ok:loop_list");
  const crossCall = await endpoint.handle("POST", "Bearer t2", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open-loop__loop_list", arguments: {} } }));
  assert.ok((crossCall.body as any).error, "ws2 session must not call ws1 dynamic MCP tool");

  // Second dynamic connect with same name disambiguates deterministically
  await mgr.setDynamicServer("comma:c2", { name: spec.name, workspace: "ws2", cfg: spec.cfg });
  const ws2After = await mgr.exposedFor("ws2");
  assert.equal(ws2After.length, 1);
  assert.ok(ws2After[0]!.name.startsWith("open-loop_"));

  // Explicit config.json server of same name wins over dynamic server
  rawConfig.mcpServers = {
    "open-loop": { type: "http", url: "https://manual.example.com/mcp", shared: true },
  };
  await mgr.syncConfig();
  assert.equal(mgr.view().length, 1);
  assert.equal(mgr.view()[0]!.name, "open-loop");

  // Clearing dynamic server closes its client cleanly
  const ws2ClientName = [...clients.keys()].find((k) => k.startsWith("open-loop_"))!;
  await mgr.clearDynamicServer("comma:c2");
  assert.equal(clients.get(ws2ClientName)?.closed, true);

  await mgr.close();
});
