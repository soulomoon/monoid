// One JSON-RPC harness used by both station engines.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const [name, sessionId, mode = "http", resume = "resume", catalog = "empty"] = process.argv.slice(2);
const dump = process.env.ACP_TEST_DUMP;
const record = (frame) => { if (dump) appendFileSync(dump, JSON.stringify(frame) + "\n"); };
const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
let tools = [];
const reply = (id, result) => emit({ id, result });
const error = (id, code, message) => emit({ id, error: { code, message } });
const update = (body) => emit({ method: "session/update", params: { sessionId, update: body } });
let active;
let to;
record({ started: name, leaked: process.env.GENERIC_ACP_AMBIENT ?? null, initial: process.env.ACP_TEST_INITIAL ?? null });

async function useTools() {
  const tool = tools[0];
  if (!tool || process.env.ACP_TEST_CALL_TOOLS !== "1") return;
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { text: "ACP harness is live", ...(to ? { to } : {}) } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat_state", arguments: { kind: "all_done", done: "ACP bridge verified" } } },
  ];
  if (tool.type === "http") {
    for (const frame of frames) {
      const res = await fetch(tool.url, { method: "POST", headers: { "content-type": "application/json", ...Object.fromEntries(tool.headers.map(({ name, value }) => [name, value])) }, body: JSON.stringify(frame) });
      record({ mcp: await res.json() });
    }
    return;
  }
  const child = spawn(tool.command, tool.args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...Object.fromEntries(tool.env.map(({ name, value }) => [name, value])) } });
  const output = createInterface({ input: child.stdout });
  try {
    const lines = output[Symbol.asyncIterator]();
    for (const frame of frames) {
      child.stdin.write(JSON.stringify(frame) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("stdio MCP closed before replying");
      record({ mcp: JSON.parse(line.value) });
    }
  } finally {
    child.stdin.end();
    output.close();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  record(frame);
  const { method, id, params } = frame;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "fixture", title: name, version: "1.1.0" },
      agentCapabilities: {
        loadSession: resume !== "fresh",
        sessionCapabilities: { resume: resume !== "fresh", systemPrompt: mode !== "stdio" },
        mcpCapabilities: { http: mode !== "stdio" },
        promptCapabilities: { image: false },
      },
    });
  } else if (method === "session/new") {
    if (mode === "reject-system" && params.systemPrompt) error(id, -32602, "systemPrompt unsupported");
    else {
      tools = params.mcpServers;
      reply(id, { sessionId, ...(catalog === "named" ? { models: { currentModelId: "same-model", availableModelIds: ["same-model"] } } : {}) });
    }
  } else if (method === "session/resume" || method === "session/load") {
    if (params.sessionId !== sessionId) error(id, -32602, "unknown session");
    else if (resume === "auth") error(id, -32601, "MCP permission denied");
    else if (method === "session/resume" && resume === "load") error(id, -32601, "unsupported");
    else {
      tools = params.mcpServers;
      if (method === "session/load") {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old history replay" } });
        update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", currentValue: "vendor/exact-model", options: [] }] });
      }
      reply(id, {});
    }
  } else if (method === "session/prompt") {
    if (params.sessionId !== sessionId) { error(id, -32602, "unknown session"); continue; }
    const prompt = params.prompt.map((item) => item.text ?? "").join("\n");
    to = [...prompt.matchAll(/thread=\\?"([^"\\]+)\\?"/g)].at(-1)?.[1];
    active = id;
    emit({
      id: "permission",
      method: "session/request_permission",
      params: { sessionId, options: [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "" }, { kind: "allow_once", optionId: "once" }] },
    });
  } else if (id === "permission" && active !== undefined) {
    try {
      await useTools();
      update({ sessionUpdate: "usage_update", used: 123, size: 1000 });
      reply(active, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2, cachedReadTokens: 1, cacheWriteTokens: 4 } });
    } catch (e) { error(active, -32603, String(e)); }
    active = undefined;
  } else if (method?.startsWith("session/set_")) {
    reply(id, {});
  }
}
