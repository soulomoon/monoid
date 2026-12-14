// The MCP endpoint, as the Rust station's mcp.rs's tests have it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGY_TOOL_BUDGET } from "../src/agents/agy.ts";
import { CLAUDE_TOOL_LOADED, CLAUDE_TURN_ENDED } from "../src/agents/claude.ts";
import { listingFor } from "../src/sessions/agents.ts";
import { CORE, EVERY_TURN, fitted, HIDDEN, INDIRECT, indirectTool, type Listing, McpEndpoint, type McpScope, OUTWARD, PRIORITY, type Tool, UNBOUND_REFUSAL, weight } from "../src/tools/mcp.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgentsDoor, parseMcpScope, peerHttpBase } from "../src/tools/http.ts";
import { isSessionServerTool } from "../src/comma/cmft.ts";
import { localToolNames, mountDisplayName } from "../src/tools/managed-mcp-config.ts";

const echo: Tool = {
  name: "echo",
  description: "echo",
  inputSchema: { type: "object" },
  run: async (key, args) => {
    if ("fail" in args) throw new Error("nope");
    return `${key}:${typeof args.text === "string" ? args.text : ""}`;
  },
};
const endpoint = () => new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), [echo]);
const rpc = (e: McpEndpoint, token: string | undefined, body: unknown) => e.handle("POST", token ? `Bearer ${token}` : undefined, JSON.stringify(body));
const tools = (names: string[]): Tool[] => names.map((name) => ({ name, description: "", inputSchema: { type: "object" }, run: async () => `${name} ran` }));

test("requests without a known token are refused", async () => {
  const e = endpoint();
  assert.equal((await rpc(e, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await rpc(e, "bad", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
});

test("initialize, list and call run on behalf of the token's session", async () => {
  const e = endpoint();
  const init: any = (await rpc(e, "good", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).body;
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "still.fail");
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const list: any = (await rpc(e, "good", { jsonrpc: "2.0", id: 2, method: "tools/list" })).body;
  assert.equal(list.result.tools[0].name, "echo");
  const call: any = (await rpc(e, "good", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } })).body;
  assert.deepEqual(call.result, { content: [{ type: "text", text: "session-1:hi" }] });
  const failed: any = (await rpc(e, "good", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { fail: true } } })).body;
  assert.deepEqual([failed.result.isError, failed.result.content[0].text], [true, "nope"]);
  assert.equal((await e.handle("GET", "Bearer good", "")).status, 405);
});

test("while the station is in no workspace, outward tools are refused and the rest run", async () => {
  const names = ["chat_post", "slack_api", "job_start", "station_list", "station_task", "station_file", "station_rescue", "peer_forward", "project_manage", "chat_state", "chat_history", "chat_list", "chat_read", "session_history", "job_list", "job_log", "job_stop"];
  let out = true;
  const e = new McpEndpoint(() => "s", tools(names), () => (out ? UNBOUND_REFUSAL : undefined));
  const call = async (name: string) => ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } })).body as any).result;
  for (const name of names) {
    const result = await call(name);
    if (OUTWARD.includes(name)) assert.deepEqual([result.isError, result.content[0].text], [true, UNBOUND_REFUSAL], name);
    else assert.deepEqual(result, { content: [{ type: "text", text: `${name} ran` }] }, name);
  }
  assert.deepEqual(OUTWARD, ["chat_post", "slack_api", "job_start", "station_list", "station_task", "station_file", "station_rescue", "peer_forward", "project_manage"]);
  // Listed all the same: an agent that read the list before keeps the same tools.
  const list: any = (await rpc(e, "t", { jsonrpc: "2.0", id: 2, method: "tools/list" })).body;
  assert.equal(list.result.tools.length, names.length);
  out = false;
  for (const name of OUTWARD) assert.equal((await call(name)).content[0].text, `${name} ran`);
});

test("a parameter newer than the session's tool list, sent as text, is read as its schema types it", async () => {
  // phone_use {done: true} from a session begun before `done` was added arrives as done: "true".
  const seen: Record<string, unknown>[] = [];
  const tool: Tool = {
    name: "phone_use",
    description: "",
    inputSchema: { type: "object", properties: { reason: { type: "string" }, done: { type: "boolean" }, seconds: { type: "integer" } } },
    run: async (_s, args) => { seen.push(args); return "ok"; },
  };
  const e = new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), [tool]);
  const call = (args: unknown) => rpc(e, "good", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "phone_use", arguments: args } });
  await call({ reason: "true", done: "true", seconds: "30" });
  await call({ done: "false" });
  await call({ done: true, seconds: "soon" });
  assert.deepEqual(seen, [{ reason: "true", done: true, seconds: 30 }, { done: false }, { done: true, seconds: "soon" }]);
});

// A tool of `all` as a list with no mark declares it.
const unmarked = (all: Tool[], name: string) => { const t = all.find((x) => x.name === name)!; return { name: t.name, description: t.description, inputSchema: t.inputSchema }; };
// A tool of about `bytes` bytes declared, as the station's are (chat_post the largest).
const sized = (name: string, bytes: number): Tool => ({ name, description: `${name}. ${"x".repeat(Math.max(0, bytes - 80))}`, inputSchema: { type: "object" }, run: async (_key, args) => `${name} ran ${JSON.stringify(args)}` });
// The station's tools as Antigravity CLI dropped them on 2026-11-12: 42, 73 KB, chat_post 8 KB the largest.
const station = (): Tool[] => [
  sized("chat_post", 8000), sized("station_task", 5000), sized("secret_save", 4800), sized("computer", 4300), sized("login", 3400),
  sized("chat_state", 2800), sized("job_start", 2750), ...Array.from({ length: 35 }, (_, i) => sized(`t${String(i).padStart(2, "0")}`, 400 + i * 30)),
];

test("a runtime that budgets its tools is declared the core ones and those that fit, and station_tool for the rest", async () => {
  const all = station();
  const total = all.reduce((n, t) => n + weight(t), 0);
  assert.ok(total > AGY_TOOL_BUDGET, `the station's tools (${total} B) are more than the budget`);
  const e = new McpEndpoint(() => "s", all, undefined, (session) => (session === "s" ? { budget: AGY_TOOL_BUDGET } : undefined));
  const list: any[] = ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools;
  const names = list.map((t) => t.name);
  const bytes = list.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0);
  assert.ok(bytes <= AGY_TOOL_BUDGET, `declared ${bytes} B`);
  for (const name of CORE.filter((n) => all.some((t) => t.name === n))) assert.ok(names.includes(name), name);
  assert.equal(names.at(-1), INDIRECT);
  // Every tool is declared or named by station_tool, once.
  const indirect: string[] = list.at(-1).inputSchema.properties.name.enum;
  assert.deepEqual([...names.slice(0, -1), ...indirect].sort(), all.map((t) => t.name).sort());
  assert.ok(indirect.includes("secret_save") && indirect.every((n) => !names.includes(n)));
  // The same every time.
  assert.deepEqual(fitted(all, AGY_TOOL_BUDGET).indirect.map((t) => t.name), indirect);
  // Without a budget, every tool as before.
  const plain = new McpEndpoint(() => "other", all, undefined, (session) => (session === "s" ? { budget: AGY_TOOL_BUDGET } : undefined));
  assert.equal(((await rpc(plain, "t", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools.length, all.length);
});

test("a runtime that keeps tools back until they are searched for is told to load the two every turn calls, and no other list changes", async () => {
  const all = station();
  // As sessions/agents.ts gives each runtime's: Claude Code's mark, Antigravity CLI's budget, nothing for the rest.
  const listings: Record<string, Listing> = { claude: { loaded: CLAUDE_TOOL_LOADED }, agy: { budget: AGY_TOOL_BUDGET } };
  const e = new McpEndpoint((token) => token, all, undefined, (session) => listings[session]);
  const list = async (token: string): Promise<any[]> => ((await rpc(e, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools;
  const claude = await list("claude");
  assert.deepEqual(claude.filter((t) => "_meta" in t).map((t) => [t.name, t._meta]), [["chat_post", { "anthropic/alwaysLoad": true }], ["chat_state", { "anthropic/alwaysLoad": true }]]);
  assert.deepEqual(EVERY_TURN, ["chat_post", "chat_state"]);
  // But for the mark, every tool as any runtime is declared it.
  const before = JSON.stringify(all.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
  assert.equal(JSON.stringify(claude.map(({ _meta, ...t }) => t)), before);
  // Another runtime's list is byte for byte what it was, no `_meta` anywhere in it.
  assert.equal(JSON.stringify(await list("codex")), before);
  // One with a budget: what `fitted` gives, as before, unmarked.
  const { declared, indirect } = fitted(all, AGY_TOOL_BUDGET);
  const agy = await list("agy");
  assert.deepEqual(agy.map((t) => t.name), [...declared.map((t) => t.name), INDIRECT]);
  assert.deepEqual(agy.at(-1).inputSchema.properties.name.enum, indirect.map((t) => t.name));
  assert.ok(agy.every((t) => !("_meta" in t)));
});

test("a budget counts the marks of the tools it declares loaded", async () => {
  const all = station();
  const list = async (listing: Listing): Promise<any[]> => ((await rpc(new McpEndpoint(() => "s", all, undefined, () => listing), "t", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools;
  const bytes = (tools: any[]) => tools.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0);
  // A budget the unmarked list fills to the byte: with the marks, the list still stays within it.
  const budget = bytes(await list({ budget: AGY_TOOL_BUDGET }));
  const marked = await list({ budget, loaded: CLAUDE_TOOL_LOADED });
  assert.deepEqual(marked.filter((t) => "_meta" in t).map((t) => t.name), EVERY_TURN);
  assert.ok(bytes(marked) <= budget, `declared ${bytes(marked)} B of ${budget}`);
  // And gives up no more than the marks' own bytes: the list is what fits in the budget less exactly those.
  const marks = EVERY_TURN.reduce((n, name) => n + Buffer.byteLength(JSON.stringify({ ...unmarked(all, name), _meta: CLAUDE_TOOL_LOADED })) - Buffer.byteLength(JSON.stringify(unmarked(all, name))), 0);
  assert.equal(marks, 2 * Buffer.byteLength(`,"_meta":${JSON.stringify(CLAUDE_TOOL_LOADED)}`));
  const { declared, indirect } = fitted(all, budget - marks);
  assert.deepEqual(marked.map((t) => t.name), [...declared.map((t) => t.name), INDIRECT]);
  assert.deepEqual(marked.at(-1).inputSchema.properties.name.enum, indirect.map((t) => t.name));
  // The whole budget would have declared more here: the marks cost a tool, and only that.
  assert.notDeepEqual(fitted(all, budget).indirect.map((t) => t.name), indirect.map((t) => t.name));
});

test("station_tool reads an undeclared tool's parameters, runs it as any call, and is refused as it is", async () => {
  let out = false;
  const all = [...station(), sized("slack_api", 3000)];
  const e = new McpEndpoint(() => "s", all, () => (out ? UNBOUND_REFUSAL : undefined), () => ({ budget: AGY_TOOL_BUDGET }));
  const call = async (args: unknown) => ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: INDIRECT, arguments: args } })).body as any).result;
  const read = await call({ name: "secret_save" });
  assert.deepEqual(JSON.parse(read.content[0].text), { name: "secret_save", description: all.find((t) => t.name === "secret_save")!.description, inputSchema: { type: "object" } });
  assert.deepEqual((await call({ name: "secret_save", arguments: { a: "1" } })).content[0].text, 'secret_save ran {"a":"1"}');
  assert.equal((await call({ name: "nothing" })).isError, true);
  assert.equal((await call({ name: "secret_save", arguments: "x" })).isError, true);
  // An outward one is refused through it as directly.
  out = true;
  assert.deepEqual([(await call({ name: "slack_api", arguments: {} })).content[0].text], [UNBOUND_REFUSAL]);
});

test("a tool refused through station_tool says its parameters with the refusal; called directly, it does not", async () => {
  const strict: Tool = {
    name: "secret_save",
    description: "Keep a secret.",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "Its name." }, description: { type: "string", description: "What it is." } }, required: ["name"] },
    run: async () => { throw new Error("name is required"); },
  };
  const e = new McpEndpoint(() => "s", [...station().filter((t) => t.name !== "secret_save"), strict, sized("slack_api", 3000)], undefined, () => ({ budget: AGY_TOOL_BUDGET }));
  const via = ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: INDIRECT, arguments: { name: "secret_save", arguments: {} } } })).body as any).result;
  assert.equal(via.isError, true);
  assert.equal(via.content[0].text, 'name is required\n\nsecret_save takes: {"type":"object","properties":{"name":{"type":"string"},"description":{"type":"string"}},"required":["name"]}');
  const direct = ((await rpc(e, "t", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "secret_save", arguments: {} } })).body as any).result;
  assert.equal(direct.content[0].text, "name is required");
});

test("a tool whose content is a refusal says its parameters through station_tool, every item kept", async () => {
  const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  const managed: Tool = {
    name: "secret_save",
    description: "A managed server's tool.",
    inputSchema: { type: "object", properties: { q: { type: "string", description: "What to ask." } } },
    run: async () => "",
    content: async () => ({ content: [image, { type: "text", text: "q is required" }, { type: "text", text: "see the server's log" }], isError: true }),
  };
  const e = new McpEndpoint(() => "s", [...station().filter((t) => t.name !== "secret_save"), managed, sized("slack_api", 3000)], undefined, () => ({ budget: AGY_TOOL_BUDGET }));
  const via = ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: INDIRECT, arguments: { name: "secret_save", arguments: {} } } })).body as any).result;
  assert.equal(via.isError, true);
  assert.deepEqual(via.content, [image, { type: "text", text: 'q is required\n\nsecret_save takes: {"type":"object","properties":{"q":{"type":"string"}}}' }, { type: "text", text: "see the server's log" }]);
  const direct = ((await rpc(e, "t", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "secret_save", arguments: {} } })).body as any).result;
  assert.deepEqual(direct.content, [image, { type: "text", text: "q is required" }, { type: "text", text: "see the server's log" }]);
});

test("hidden tools are omitted from tools/list and station_tool, yet remain callable for older sessions", async () => {
  const all = [sized("chat_post", 400), sized("chat_list", 400), ...HIDDEN.map((n) => sized(n, 300))];
  const e = new McpEndpoint(() => "s", all);
  const list: any[] = ((await rpc(e, "t", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools;
  assert.deepEqual(list.map((t) => t.name), ["chat_post", "chat_list"]);
  for (const name of HIDDEN) {
    const res: any = ((await rpc(e, "t", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { ok: true } } })).body as any).result;
    assert.equal(res.content[0].text, `${name} ran {"ok":true}`);
  }
  const budgeted = fitted(all, 600);
  assert.ok(budgeted.declared.every((t) => !HIDDEN.includes(t.name)));
  assert.ok(budgeted.indirect.every((t) => !HIDDEN.includes(t.name)));
});

test("fitted prioritizes PRIORITY tools ahead of smaller non-priority tools within budget", () => {
  const small = Array.from({ length: 10 }, (_, i) => sized(`tiny_${i}`, 250));
  const prio = [sized("chat_create", 1400), sized("session_send", 1400), sized("chat_configure", 1400)];
  const all = [sized("chat_post", 2000), ...small, ...prio];
  assert.ok(prio.every((t) => PRIORITY.includes(t.name)));
  const { declared, indirect } = fitted(all, 7500);
  const names = declared.map((t) => t.name);
  for (const t of prio) assert.ok(names.includes(t.name), `${t.name} should be declared directly ahead of tiny tools`);
  assert.ok(indirect.length > 0 && indirect.every((t) => t.name.startsWith("tiny_")));
});

test("heard counts only authorized tools/list and tools/call requests", async () => {
  const e = endpoint();
  assert.equal(e.heard("session-1"), 0);
  assert.equal((await e.handle("GET", "Bearer good", "")).status, 405);
  assert.equal((await rpc(e, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await rpc(e, "bad", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await e.handle("POST", "Bearer good", "{not-json")).status, 400);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).status, 200);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", id: 2, method: "ping" })).status, 200);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", id: 3, method: "unknown/method" })).status, 200);
  assert.equal(e.heard("session-1"), 0);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", id: 4, method: "tools/list" })).status, 200);
  assert.equal(e.heard("session-1"), 1);
  assert.equal((await rpc(e, "good", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } })).status, 200);
  assert.equal(e.heard("session-1"), 2);
});

test("a call that ends the turn says so only where its runtime can stop, and only as it succeeded", async () => {
  let ends = true;
  const end: Tool = {
    name: "end",
    description: "",
    inputSchema: { type: "object" },
    run: async (_key, args) => {
      if ("fail" in args) throw new Error("nope");
      return "ended";
    },
    endsTurn: (_key, _args, said) => ends && said === "ended",
  };
  const call = async (listing: Listing | undefined, args: Record<string, unknown> = {}) => {
    const e = new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), [end, echo], undefined, () => listing);
    return ((await rpc(e, "good", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "end", arguments: args } })).body as any).result;
  };
  const claude: Listing = { ended: CLAUDE_TURN_ENDED };
  assert.deepEqual((await call(claude))._meta, { "claude/endTurn": true });
  assert.equal("_meta" in (await call(undefined)), false);
  const failed = await call(claude, { fail: true });
  assert.equal(failed.isError, true);
  assert.equal("_meta" in failed, false);
  ends = false;
  assert.equal("_meta" in (await call(claude)), false);
  const e = new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), [end, echo], undefined, () => claude);
  const other: any = (await rpc(e, "good", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } })).body;
  assert.equal("_meta" in other.result, false);
});

test("only a Claude session in print mode ends its turn on a tool result", () => {
  assert.deepEqual(listingFor("claude", false), { loaded: CLAUDE_TOOL_LOADED, ended: CLAUDE_TURN_ENDED });
  assert.deepEqual(listingFor("claude", true), { loaded: CLAUDE_TOOL_LOADED });
  assert.equal(listingFor("codex", false)?.ended, undefined);
  assert.equal(listingFor("agy", false)?.ended, undefined);
});

test("linear fitted() and indirectTool() match brute-force byte accounting across edge cases and large MCP sets", () => {
  const naiveFitted = (allTools: readonly Tool[], budget: number): { declared: Tool[]; indirect: Tool[]; room: number } => {
    const visible = allTools.filter((t) => !HIDDEN.includes(t.name));
    const core = CORE.flatMap((name) => visible.filter((t) => t.name === name));
    const priority = PRIORITY.flatMap((name) => visible.filter((t) => t.name === name && !CORE.includes(t.name)));
    const rest = visible.filter((t) => !CORE.includes(t.name) && !PRIORITY.includes(t.name)).sort((a, b) => weight(a) - weight(b) || (a.name < b.name ? -1 : 1));
    const queue = [...priority, ...rest];
    const fits = (list: readonly Tool[], left: readonly Tool[]) => list.reduce((n, t) => n + weight(t), 0) + (left.length === 0 ? 0 : weight(indirectTool(left)));
    const out = [...core];
    const indirect: Tool[] = [];
    for (let i = 0; i < queue.length; i++) {
      const t = queue[i]!;
      if (fits([...out, t], [...indirect, ...queue.slice(i + 1)]) <= budget) out.push(t);
      else indirect.push(t);
    }
    const sum = (list: readonly Tool[]) => list.reduce((n, t) => n + weight(t), 0);
    if (fits(out, indirect) <= budget) return { declared: visible.filter((t) => out.includes(t)), indirect, room: budget - sum(out) };
    const least = weight(indirectTool(queue, 0));
    const kept = [...core];
    for (const t of priority) if (sum([...kept, t]) + least <= budget) kept.push(t);
    const left = queue.filter((t) => !kept.includes(t));
    return { declared: visible.filter((t) => kept.includes(t)), indirect: left, room: budget - sum(kept) };
  };

  const makeTricky = (name: string, description: string, extraProp?: string): Tool => ({
    name,
    description,
    inputSchema: extraProp ? { type: "object", properties: { [extraProp]: { type: "string" } } } : { type: "object" },
    run: async () => "",
  });

  // Tricky JSON escaping: quotes, backslashes, newlines, tabs, control chars, CJK, emoji, surrogate-boundary 160-char slice, tie weights.
  const tricky: Tool[] = [
    ...station(),
    sized("search", 900),
    sized("chat_create", 1100),
    sized("session_send", 1100),
    makeTricky("mcp_srv__quotes", 'Run "quoted" \\path\\to\\file\nwith\tcontrol\u0001char. Second sentence.'),
    makeTricky("mcp_srv__cjk", "处理多字节字符：测试 JSON 字节计数与截断。后续说明。"),
    makeTricky("mcp_srv__emoji_cut", `${"a".repeat(159)}🚀 trailing words without period`),
    makeTricky("mcp_srv__tie_b", "Equal weight tie-break B."),
    makeTricky("mcp_srv__tie_a", "Equal weight tie-break A."),
    ...HIDDEN.map((name) => sized(name, 300)),
    ...Array.from({ length: 80 }, (_, i) =>
      makeTricky(
        `third_party__op_${String(i).padStart(3, "0")}`,
        `Operation #${i} ("arg\\${i}"):\n${"desc ".repeat(10 + (i % 7))}`,
        `p_${i}`,
      ),
    ),
  ];

  // Probe exact single-byte boundaries around the full-fit and fallback thresholds.
  const baseAgy = fitted(tricky, AGY_TOOL_BUDGET);
  const fullWeight =
    baseAgy.declared.reduce((n, t) => n + weight(t), 0) + (baseAgy.indirect.length === 0 ? 0 : weight(indirectTool(baseAgy.indirect)));
  const budgets = [
    -100,
    0,
    5_000,
    18_000,
    25_000,
    fullWeight - 1,
    fullWeight,
    fullWeight + 1,
    AGY_TOOL_BUDGET,
    AGY_TOOL_BUDGET + 5_000,
    500_000,
  ];
  for (const b of budgets) {
    const got = fitted(tricky, b);
    const want = naiveFitted(tricky, b);
    assert.deepEqual(got.declared.map((t) => t.name), want.declared.map((t) => t.name), `declared mismatch at budget=${b}`);
    assert.deepEqual(got.indirect.map((t) => t.name), want.indirect.map((t) => t.name), `indirect mismatch at budget=${b}`);
    assert.equal(got.room, want.room, `room mismatch at budget=${b}`);
  }

  // Empty, all-hidden, and single-tool edge cases.
  for (const subset of [[], HIDDEN.map((name) => sized(name, 300)), [sized("only_one", 400)], [sized("chat_post", 400)]]) {
    for (const b of [-1, 0, 200, 10_000]) {
      const got = fitted(subset, b);
      const want = naiveFitted(subset, b);
      assert.deepEqual(got.declared.map((t) => t.name), want.declared.map((t) => t.name));
      assert.deepEqual(got.indirect.map((t) => t.name), want.indirect.map((t) => t.name));
      assert.equal(got.room, want.room);
    }
  }

  // indirectTool room fast-paths (room <= 0, Infinity, exact full/named boundaries).
  const sample = tricky.slice(0, 20);
  const full = indirectTool(sample, Infinity);
  const fullW = weight(full);
  const countZero = indirectTool(sample, 0);
  const countNeg = indirectTool(sample, -50);
  assert.equal(countZero.description, countNeg.description);
  assert.ok(countZero.description.includes(`(${sample.length} of them`));
  assert.equal(indirectTool(sample, fullW).description, full.description);
  assert.notEqual(indirectTool(sample, fullW - 1).description, full.description);
});

test("scoped MCP endpoints (/mcp, /mcp/core, /mcp/x/<server>) isolate core tools from external & session servers", async () => {
  assert.deepEqual(parseMcpScope("/mcp"), { kind: "all" });
  assert.deepEqual(parseMcpScope("/mcp/core"), { kind: "core" });
  assert.deepEqual(parseMcpScope("/mcp/x/winnow"), { kind: "server", server: "winnow" });
  assert.deepEqual(parseMcpScope("/mcp/x/open-loop%20v2"), { kind: "server", server: "open-loop v2" });
  assert.deepEqual(parseMcpScope("/mcp/x/aaaa11_winnow%3Dwinnow%40aaaa1111"), { kind: "server", server: "aaaa11_winnow=winnow@aaaa1111" });
  assert.equal(parseMcpScope("/mcp/x/"), null);
  assert.equal(parseMcpScope("/mcp/x/a/b"), null);
  assert.equal(peerHttpBase("http://127.0.0.1:4750/mcp"), "http://127.0.0.1:4750/peer");
  assert.equal(peerHttpBase("http://127.0.0.1:4750/mcp/core"), "http://127.0.0.1:4750/peer");

  assert.equal(isSessionServerTool("mcp__sf-cft__reply_to_user", ["cft"]), true);
  assert.equal(isSessionServerTool("mcp__stillfail__cft__reply_to_user", ["cft"]), true);
  assert.equal(isSessionServerTool("mcp__sf-other__reply_to_user", ["cft"]), false);

  const calls: string[] = [];
  const extTool: Tool = {
    name: "winnow__query",
    description: "[winnow] Query logs",
    inputSchema: { type: "object" },
    mcpServer: "winnow",
    mcpTool: "query",
    run: async () => {
      calls.push("winnow:query");
      return "winnow-ok";
    },
  };
  const globalCft: Tool = {
    name: "cft__legacy",
    description: "[cft] Global legacy",
    inputSchema: { type: "object" },
    mcpServer: "cft",
    mcpTool: "legacy",
    run: async () => {
      calls.push("global-cft:legacy");
      return "global-cft";
    },
  };
  const sessionCft: Tool = {
    name: "cft__reply",
    description: "[cft] Session reply",
    inputSchema: { type: "object" },
    mcpServer: "cft",
    mcpTool: "reply",
    run: async () => {
      calls.push("session-cft:reply");
      return "session-cft";
    },
  };

  const e = new McpEndpoint(
    (token) => (token === "good" ? "session-1" : undefined),
    [echo],
    undefined,
    undefined,
    {
      dynamicTools: async () => [extTool, globalCft],
      sessionTools: () => ({ tools: [sessionCft], shadowedServers: new Set(["cft"]) }),
    },
  );
  const callScope = (scope: McpScope, body: unknown) => e.handle("POST", "Bearer good", JSON.stringify(body), undefined, scope);

  assert.deepEqual(await e.externalServersFor("session-1"), ["cft", "winnow"]);

  // /mcp merged view keeps native + external + session (with global cft shadowed).
  const allList: any = (await callScope({ kind: "all" }, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body;
  assert.deepEqual(allList.result.tools.map((t: any) => t.name).sort(), ["cft__reply", "echo", "winnow__query"]);

  // /mcp/core exposes ONLY native tools (no winnow, no cft).
  const coreList: any = (await callScope({ kind: "core" }, { jsonrpc: "2.0", id: 2, method: "tools/list" })).body;
  assert.deepEqual(coreList.result.tools.map((t: any) => t.name), ["echo"]);
  const coreExtCall: any = (await callScope({ kind: "core" }, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "winnow__query", arguments: {} } })).body;
  assert.equal(coreExtCall.error?.code, -32602);

  // /mcp/x/winnow exposes bare tool name `query` and routes calls cleanly.
  const wInit: any = (await callScope({ kind: "server", server: "winnow" }, { jsonrpc: "2.0", id: 4, method: "initialize", params: {} })).body;
  assert.equal(wInit.result.serverInfo.name, "sf-winnow");
  const wList: any = (await callScope({ kind: "server", server: "winnow" }, { jsonrpc: "2.0", id: 5, method: "tools/list" })).body;
  assert.deepEqual(wList.result.tools.map((t: any) => t.name), ["query"]);
  const wCall: any = (await callScope({ kind: "server", server: "winnow" }, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "query", arguments: {} } })).body;
  assert.equal(wCall.result.content[0].text, "winnow-ok");

  // /mcp/x/cft respects CMFT session shadowing (lists bare `reply`, blocks global `legacy`).
  const cList: any = (await callScope({ kind: "server", server: "cft" }, { jsonrpc: "2.0", id: 7, method: "tools/list" })).body;
  assert.deepEqual(cList.result.tools.map((t: any) => t.name), ["reply"]);
  const cLegacy: any = (await callScope({ kind: "server", server: "cft" }, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "legacy", arguments: {} } })).body;
  assert.equal(cLegacy.error?.code, -32602);
  const cReply: any = (await callScope({ kind: "server", server: "cft" }, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "reply", arguments: {} } })).body;
  assert.equal(cReply.result.content[0].text, "session-cft");
  assert.deepEqual(calls, ["winnow:query", "session-cft:reply"]);
});

test("/mcp/core reads only what a session is withheld, never waiting on its session servers' handshake", async () => {
  let asked = 0;
  const e = new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), tools(["chat_post", "chat_state", "job_start"]), undefined, undefined, {
    sessionTools: () => {
      asked++;
      return new Promise(() => {}); // (a session server's handshake that never ends)
    },
    withheldFor: (session) => (session === "session-1" ? new Set(["chat_post"]) : undefined),
  });
  const list = await e.handle("POST", "Bearer good", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), undefined, { kind: "core" });
  assert.deepEqual((list.body as any).result.tools.map((t: any) => t.name).sort(), ["chat_state", "job_start"]);
  const call = await e.handle("POST", "Bearer good", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "job_start", arguments: {} } }), undefined, { kind: "core" });
  assert.equal((call.body as any).result.content[0].text, "job_start ran");
  const refused = await e.handle("POST", "Bearer good", JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_post", arguments: {} } }), undefined, { kind: "core" });
  assert.match((refused.body as any).error.message, /unknown tool chat_post/);
  assert.equal(asked, 0, "the session servers were never asked");
});

test("a Claude process's mounts come from one source, each name shortened once; a long session server's tools fit its display", async () => {
  const long = "customer-feedback-triage-and-routing-service-v2";
  const display = mountDisplayName(long);
  assert.ok(display.length <= 38 && display !== long);
  const upstream = "summarize_all_open_customer_feedback_threads";
  const named = localToolNames(display, [upstream]).get(upstream)!;
  const sessionTool: Tool = { name: `${long}__x`, mcpServer: long, mcpTool: named, description: "", inputSchema: { type: "object" }, run: async () => "session ran" };
  const managed: Tool = { name: "winnow__q", mcpServer: "winnow", mcpTool: "q", description: "", inputSchema: { type: "object" }, run: async () => "managed ran" };
  const e = new McpEndpoint((token) => (token === "good" ? "session-1" : undefined), [managed], undefined, undefined, {
    dynamicTools: async () => [],
    dynamicMounts: () => ["winnow=winnow", "cft=cft"],
    sessionTools: () => ({ tools: [sessionTool], shadowedServers: new Set([long, "cft"]) }),
  });
  // (the global `winnow` once, as its mount; the session's `cft` shadowing the station's)
  assert.deepEqual(await e.externalServersFor("session-1"), [`${display}=${long}`, "cft=cft", "winnow=winnow"].sort());
  const scope = { kind: "server" as const, server: `${display}=${long}` };
  const list = await e.handle("POST", "Bearer good", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), undefined, scope);
  const listed = (list.body as any).result.tools.map((t: any) => t.name);
  assert.deepEqual(listed, [named]);
  assert.ok(`mcp__sf-${display}__${named}`.length <= 64);
  const call = await e.handle("POST", "Bearer good", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: named, arguments: {} } }), undefined, scope);
  assert.equal((call.body as any).result.content[0].text, "session ran");
  // (Cue's contract still knows the session server's tool under its shortened mount)
  assert.equal(isSessionServerTool(`mcp__sf-${display}__${named}`, [long]), true);
});

test("X-Stillfail-Mcp-Scope names a mount on /mcp; one missing keeps the whole list, one wrong or against the path is refused", () => {
  assert.deepEqual(parseMcpScope("/mcp", "core"), { kind: "core" });
  assert.deepEqual(parseMcpScope("/mcp", "x:cft%3Dcft"), { kind: "server", server: "cft=cft" });
  assert.deepEqual(parseMcpScope("/mcp", "x:open%20loop%40st1"), { kind: "server", server: "open loop@st1" });
  assert.deepEqual(parseMcpScope("/mcp", undefined), { kind: "all" });
  for (const bad of ["", "all", "CORE", "plugins", "x:", "x:%E0%A4%A", "x:%FF", "x:a%2Fb", "x:a/b", "core, core", "x:cft, x:github"]) assert.equal(parseMcpScope("/mcp", bad), "bad", bad);
  assert.equal(parseMcpScope("/mcp", ["core", "core"]), "bad");
  // A scoped path agrees with its header or is refused.
  assert.deepEqual(parseMcpScope("/mcp/core", "core"), { kind: "core" });
  assert.equal(parseMcpScope("/mcp/core", "x:cft"), "bad");
  assert.deepEqual(parseMcpScope("/mcp/x/cft", "x:cft"), { kind: "server", server: "cft" });
  assert.equal(parseMcpScope("/mcp/x/cft", "x:github"), "bad");
  assert.equal(parseMcpScope("/mcp/x/cft", "core"), "bad");
  // (not an MCP path: none)
  assert.equal(parseMcpScope("/other", "core"), null);
});

test("the agents' door and its Unix socket answer a mount by its header, and refuse a wrong one with 400", { skip: process.platform === "win32" ? "no Unix sockets" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-scope-"));
  const sock = join(dir, "mcp.sock");
  const ext: Tool = { name: "cft__reply", description: "[cft] Reply", inputSchema: { type: "object" }, mcpServer: "cft", mcpTool: "reply", run: async () => "ok" };
  const e = new McpEndpoint((t) => (t === "good" ? "s" : undefined), [echo], undefined, undefined, { dynamicTools: async (_s, server) => (server === undefined || server === "cft" ? [ext] : []) });
  const door = await openAgentsDoor({ port: 0 }, e, () => ({ status: 404, body: null }), () => null, () => [], undefined, sock);
  try {
    const ask = (headers: Record<string, string> | string[], unix: boolean) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
        const req = httpRequest(
          { ...(unix ? { socketPath: sock } : { host: "127.0.0.1", port: door.port }), path: "/mcp", method: "POST", headers: Array.isArray(headers) ? ["authorization", "Bearer good", "content-type", "application/json", ...headers] : { authorization: "Bearer good", "content-type": "application/json", ...headers } },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    for (const unix of [true, false]) {
      const names = (r: { body: any }) => r.body.result.tools.map((t: any) => t.name);
      assert.deepEqual(names(await ask({}, unix)), ["echo", "cft__reply"]);
      assert.deepEqual(names(await ask({ "X-Stillfail-Mcp-Scope": "core" }, unix)), ["echo"]);
      assert.deepEqual(names(await ask({ "X-Stillfail-Mcp-Scope": "x:cft" }, unix)), ["reply"]);
      assert.equal((await ask({ "X-Stillfail-Mcp-Scope": "nope" }, unix)).status, 400);
      assert.equal((await ask({ "X-Stillfail-Mcp-Scope": "x:%E0" }, unix)).status, 400);
      // (said twice, which Node would join as `x:cft, x:github`)
      assert.equal((await ask(["X-Stillfail-Mcp-Scope", "x:cft", "X-Stillfail-Mcp-Scope", "x:github"], unix)).status, 400);
      assert.equal((await ask(["X-Stillfail-Mcp-Scope", "core", "x-stillfail-mcp-scope", "core"], unix)).status, 400);
    }
  } finally {
    await door.close(0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/mcp/core keeps a budgeted runtime within its budget, and station_tool there lists and runs only what it left undeclared of the station's own", async () => {
  const all = station();
  const ext: Tool = { name: "cft__reply", description: "[cft] Reply", inputSchema: { type: "object" }, mcpServer: "cft", mcpTool: "reply", run: async () => "cft ran" };
  const e = new McpEndpoint(() => "s", [...all, ext], undefined, () => ({ budget: AGY_TOOL_BUDGET }));
  const core = (body: unknown) => e.handle("POST", "Bearer t", JSON.stringify(body), undefined, { kind: "core" });
  const list: any[] = ((await core({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any).result.tools;
  const bytes = list.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0);
  assert.ok(bytes <= AGY_TOOL_BUDGET, `declared ${bytes} B`);
  assert.equal(list.at(-1).name, INDIRECT);
  const declaredNames = list.slice(0, -1).map((t) => t.name);
  assert.ok(!declaredNames.includes("cft__reply"));
  const listed: string = ((await core({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: INDIRECT, arguments: {} } })).body as any).result.content[0].text;
  const undeclared = listed.split("\n").map((l) => l.split(":")[0]);
  // Each other's complement over the station's own tools, never a server's.
  assert.deepEqual([...declaredNames, ...undeclared].sort(), all.map((t) => t.name).sort());
  assert.deepEqual(undeclared, fitted(all, AGY_TOOL_BUDGET).indirect.map((t) => t.name));
  const ran: any = (await core({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: INDIRECT, arguments: { name: "secret_save", arguments: { a: 1 } } } })).body;
  assert.equal(ran.result.content[0].text, 'secret_save ran {"a":1}');
  const serverTool: any = (await core({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: INDIRECT, arguments: { name: "cft__reply", arguments: {} } } })).body;
  assert.equal(serverTool.result.isError, true);
  // A runtime with no budget is declared every one of them, as before.
  const plain = new McpEndpoint(() => "s", [...all, ext]);
  const plainList: any[] = ((await plain.handle("POST", "Bearer t", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), undefined, { kind: "core" })).body as any).result.tools;
  assert.deepEqual(plainList.map((t) => t.name), all.map((t) => t.name));
});

test("station_tool with room for no names says how many each server gives, most first, the first eight", () => {
  const named = (n: string) => ({ name: n, description: "", inputSchema: { type: "object" }, run: async () => "" }) as Tool;
  const rest = [
    ...Array.from({ length: 50 }, (_, i) => named(`cft__t${i}`)),
    ...Array.from({ length: 40 }, (_, i) => named(`github__t${i}`)),
    ...Array.from({ length: 3 }, (_, i) => named(`station_${i}`)),
    ...Array.from({ length: 3 }, (_, i) => named(`b__t${i}`)),
  ];
  assert.equal(
    indirectTool(rest, 0).description,
    "Call a station tool not declared to you (96 of them, including cft: 50, github: 40, b: 3, station: 3), by name. Call it with no name first to list them with what each does, then with only name to read one's description and parameters, then with name and arguments to run it.",
  );
  const many = Array.from({ length: 10 }, (_, i) => named(`s${i}__x`));
  assert.match(indirectTool(many, 0).description, /\(10 of them, including s0: 1, s1: 1, s2: 1, s3: 1, s4: 1, s5: 1, s6: 1, s7: 1, \.\.\.\)/);
  assert.match(indirectTool([], 0).description, /\(0 of them\), by name/);
});

test("fitted keeps within its budget when fewer tools behind station_tool name a longer ninth server", () => {
  const t = (name: string, bytes = 120) => ({ name, description: "x".repeat(bytes), inputSchema: { type: "object" }, run: async () => "" }) as Tool;
  const tools = [
    t("chat_post"),
    ...["search", "chat_list", "chat_create"].map((n) => t(n, 300)),
    ...Array.from({ length: 7 }, (_, i) => [t(`s${i}__a`, 4000), t(`s${i}__b`, 4000)]).flat(),
    t(`${"z".repeat(60)}__a`, 4000),
  ];
  let checked = 0;
  for (let budget = 200; budget < 3000; budget++) {
    const { declared, indirect, room } = fitted(tools, budget);
    const core = declared.filter((d) => CORE.includes(d.name)).reduce((n, d) => n + weight(d), 0);
    if (core + weight(indirectTool(tools.filter((x) => !CORE.includes(x.name)), 0)) > budget) continue;
    checked++;
    const total = declared.reduce((n, d) => n + weight(d), 0) + (indirect.length ? weight(indirectTool(indirect, room)) : 0);
    assert.ok(total <= budget, `budget ${budget}: ${total} B declared`);
  }
  assert.ok(checked > 100, `checked ${checked}`);
});
