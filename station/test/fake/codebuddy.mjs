// A deterministic ACP peer for the station driver; this is not a copy of CodeBuddy's implementation.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const dump = process.env.FAKE_DUMP;
const say = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const reply = (id, result) => say({ id, result });
let sessionId;
let held;
const update = (update) => say({ method: "session/update", params: { sessionId, update } });
if (dump) appendFileSync(dump, `${JSON.stringify({ args: process.argv.slice(2), config: process.env.CODEBUDDY_CONFIG_DIR, home: process.env.HOME, userprofile: process.env.USERPROFILE, appdata: process.env.APPDATA, localappdata: process.env.LOCALAPPDATA, machineKey: process.env.MACHINE_CODEBUDDY_SECRET ?? null })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (dump) appendFileSync(`${dump}.rpc`, `${line}\n`);
  if (!m.method) {
    if (m.id === "permission") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: m.result.outcome.optionId } });
      reply(held, { stopReason: "end_turn" });
      held = undefined;
    }
    continue;
  }
  const p = m.params;
  if (m.method === "initialize") reply(m.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } } });
  else if (m.method === "session/new") {
    if (process.env.FAKE_AUTH_REQUIRED) {
      say({ id: m.id, error: { code: -32000, message: "Authentication required", data: { category: "auth" } } });
      continue;
    }
    sessionId = randomUUID();
    writeFileSync(join(process.env.CODEBUDDY_CONFIG_DIR, sessionId), "session");
    reply(m.id, { sessionId, models: { currentModelId: "model-a", availableModels: [{ modelId: "model-a" }, { modelId: "model-b" }, { modelId: "model-a" }] } });
  } else if (m.method === "session/load") {
    sessionId = p.sessionId;
    if (!existsSync(join(process.env.CODEBUDDY_CONFIG_DIR, sessionId))) say({ id: m.id, error: { code: -32602, message: "session not found" } });
    else { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old replay" } }); reply(m.id, {}); }
  } else if (m.method === "session/cancel") {
    if (held) reply(held, { stopReason: "cancelled" });
    held = undefined;
  } else if (m.method === "session/prompt") {
    const text = p.prompt[0].text.split("</stillfail-context>\n\n").at(-1);
    held = m.id;
    if (text === "ask") { say({ id: "permission", method: "session/request_permission", params: { sessionId, options: [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "once" }] } }); continue; }
    if (text === "hold") { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "holding" } }); continue; }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    reply(m.id, { stopReason: "end_turn" });
    held = undefined;
  } else say({ id: m.id, error: { code: -32601, message: `Unsupported: ${m.method}` } });
}
