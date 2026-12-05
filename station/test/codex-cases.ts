// What a Codex app-server says that the station reads of it, for comparing the program's reading
// (pion/station/packages/parse_codex) with the TypeScript station's (codex-reference.ts): every kind of item, a
// pretty-printed call's input, every `codexErrorInfo` branch, the station's tools out of reach, what is cut short.
// `node test/codex-cases.ts` writes what the TypeScript says of them as
// pion/station/packages/parse_codex/src/as_typescript_said_test.pion.
import { writeFileSync } from "node:fs";
import { classifyCodexError, codexEvents, LiveFromCodex } from "./codex-reference.ts";

type Json = any;

const long = (n: number) => Array.from({ length: n }, (_, i) => (i % 7 === 3 ? "😀" : String.fromCharCode(0x61 + (i % 26)))).join("");

/// One thread's notifications in order: [method, params].
export const NOTICES: [string, Json][] = [
  ["turn/started", { threadId: "t", turn: { id: "tu-1" } }],
  ["item/started", { threadId: "t", item: { type: "agentMessage", id: "m1" } }],
  ["item/agentMessage/delta", { threadId: "t", turnId: "tu-1", itemId: "m1", delta: "Hel" }],
  ["item/agentMessage/delta", { threadId: "t", itemId: "m1", delta: "" }],
  ["item/agentMessage/delta", { threadId: "t", itemId: "m1", delta: 5 }],
  ["item/reasoning/textDelta", { threadId: "t", itemId: "nobody", delta: "x" }],
  ["item/started", { threadId: "t", item: { type: "reasoning", id: "r1" } }],
  ["item/reasoning/summaryTextDelta", { threadId: "t", itemId: "r1", delta: "thinking…", summaryIndex: 0 }],
  ["item/reasoning/textDelta", { threadId: "t", itemId: "r1", delta: "more", contentIndex: 1 }],
  ["item/completed", { threadId: "t", item: { type: "reasoning", id: "r1" } }],
  ["item/completed", { threadId: "t", item: { type: "agentMessage", id: "m1", text: "Hel" } }],
  ["item/started", { threadId: "t", item: { type: "commandExecution", id: "c1", command: "ls -la \"x\"\n" } }],
  ["item/commandExecution/outputDelta", { threadId: "t", itemId: "c1", delta: "out\n é" }],
  ["item/completed", { threadId: "t", item: { type: "commandExecution", id: "c1" } }],
  ["item/started", { threadId: "t", item: { type: "commandExecution", id: "c2" } }],
  ["item/completed", { threadId: "t", item: { type: "commandExecution", id: "c2" } }],
  ["item/started", { threadId: "t", item: { type: "fileChange", id: "f1", changes: [{ path: "a.ts" }, { path: "b/c.ts" }, null, {}, { path: 3 }] } }],
  ["item/completed", { threadId: "t", item: { type: "fileChange", id: "f1" } }],
  ["item/started", { threadId: "t", item: { type: "fileChange", id: "f2", changes: "no" } }],
  ["item/completed", { threadId: "t", item: { type: "fileChange", id: "f2" } }],
  ["item/started", { threadId: "t", item: { type: "mcpToolCall", id: "x1", server: "stillfail", tool: "chat_post", arguments: { b: 1, a: { "2": true, "10": [1.5, "x", null, {}], "1": [] }, z: null, u: "é \"", n: -0, e: 1e21, f: 0.1 } } }],
  ["item/completed", { threadId: "t", item: { type: "mcpToolCall", id: "x1", server: "stillfail", status: "failed", error: { message: "error sending request: ECONNREFUSED 127.0.0.1:4750 " + long(400) } } }],
  ["item/started", { threadId: "t", item: { type: "mcpToolCall", id: "x2", server: "github", tool: "search", arguments: [] } }],
  ["item/completed", { threadId: "t", item: { type: "mcpToolCall", id: "x2", server: "github", status: "failed", error: { message: "connection refused" } } }],
  ["item/started", { threadId: "t", item: { type: "mcpToolCall", id: "x3", server: "stillfail", tool: "chat_state", arguments: null } }],
  ["item/completed", { threadId: "t", item: { type: "mcpToolCall", id: "x3", server: "stillfail", status: "failed", error: { message: "text is empty" } } }],
  ["item/started", { threadId: "t", item: { type: "mcpToolCall", id: "x4", server: "stillfail", tool: "chat_state" } }],
  ["item/completed", { threadId: "t", item: { type: "mcpToolCall", id: "x4", server: "stillfail", status: "completed" } }],
  ["item/completed", { threadId: "t", item: { type: "mcpToolCall", id: "x5", server: "stillfail", status: "failed", error: { message: "Failed to connect to MCP server stillfail" } } }],
  ["item/started", { threadId: "t", item: { type: "dynamicToolCall", id: 7, tool: "dyn", arguments: { "": "" } } }],
  ["item/completed", { threadId: "t", item: { type: "dynamicToolCall", id: 7 } }],
  ["item/started", { threadId: "t", item: { type: "dynamicToolCall", id: 7.5 } }],
  ["item/started", { threadId: "t", item: { type: "webSearch", id: "w1", query: "moonbit" } }],
  ["item/completed", { threadId: "t", item: { type: "webSearch", id: "w1" } }],
  ["item/started", { threadId: "t", item: { type: "plan", id: "p1" } }],
  ["item/plan/delta", { threadId: "t", itemId: "p1", delta: "1. a" }],
  ["item/plan/delta", { threadId: "t", itemId: "m1", delta: "1. a" }],
  ["item/started", { threadId: "t", item: { type: "agentMessage", id: "" } }],
  ["item/started", { threadId: "t", item: { type: "agentMessage", id: "m2" } }],
  ["item/started", { threadId: "t", item: { type: "agentMessage", id: "m2" } }],
  ["item/plan/delta", { threadId: "t", itemId: "m2", delta: "plan" }],
  ["item/started", { threadId: "t", item: { type: "contextCompaction", id: "cc" } }],
  ["item/completed", { threadId: "t", item: { type: "contextCompaction", id: "cc" } }],
  ["item/started", { threadId: "t" }],
  ["item/started", { threadId: "t", item: null }],
  ["item/completed", { threadId: "t", item: 3 }],
  ["turn/diff/updated", { threadId: "t", diff: "x" }],
  ["error", { threadId: "t", error: { message: "x" }, willRetry: true }],
  ["turn/completed", { threadId: "t", turn: { id: "tu-1", status: "failed", error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, message: "stream disconnected before completion" } } }],
  ["turn/started", { threadId: "t", turn: {} }],
  ["item/started", { threadId: "t", item: { type: "agentMessage", id: "m3" } }],
  ["turn/completed", { threadId: "t", turn: { status: "interrupted" } }],
  ["item/agentMessage/delta", { threadId: "t", itemId: "m3", delta: "after" }],
  ["turn/started", { threadId: "t", turn: { id: 4 } }],
  ["turn/completed", { threadId: "t", turn: { status: "completed" } }],
  ["turn/completed", { threadId: "t", turn: { status: "failed", error: { message: long(1500) } } }],
  ["turn/completed", { threadId: "t", turn: { status: "failed", error: null } }],
  ["turn/completed", { threadId: "t", turn: { status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: 3 } } }],
  ["turn/completed", { threadId: "t", turn: { status: "failed", error: { codexErrorInfo: { other: { httpStatusCode: 429 } }, message: "Too many requests" } } }],
  ["turn/completed", { threadId: "t" }],
];

/// What `classifyCodexError` is given: its `codexErrorInfo` and message.
export const ERRORS: [Json, string][] = [
  [null, ""],
  [{ serverOverloaded: null }, ""],
  [{ usageLimitExceeded: null }, ""],
  [null, "auth error: 401, auth error code: token_revoked"],
  [null, "model not supported"],
  [{ responseStreamConnectionFailed: { httpStatusCode: 403 } }, "unexpected status 403 Forbidden: Unknown error"],
  ["other", "unexpected status 403 Forbidden: "],
  [{ responseStreamConnectionFailed: { httpStatusCode: 403 } }, "unexpected status 403 Forbidden: <!DOCTYPE html><title>Just a moment...</title>"],
  [{ responseStreamConnectionFailed: { httpStatusCode: 401 } }, "unexpected status 401 Unauthorized: "],
  [{ responseStreamDisconnected: { httpStatusCode: null } }, "stream disconnected before completion"],
  [null, "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)"],
  ["contextWindowExceeded", "Codex ran out of room in the model's context window"],
  ["unauthorized", ""],
  ["rateLimitExceeded", ""],
  [{ rateLimitExceeded: { httpStatusCode: 200 } }, ""],
  [{ httpConnectionFailed: { httpStatusCode: 502 } }, "bad gateway"],
  [{ httpConnectionFailed: { httpStatusCode: 404 } }, "not found"],
  [{ httpConnectionFailed: { httpStatusCode: 500 } }, ""],
  [{ httpConnectionFailed: { httpStatusCode: "500" } }, ""],
  [{ httpConnectionFailed: [] }, ""],
  [{ httpConnectionFailed: null }, "quota exceeded"],
  [{ "1": { httpStatusCode: 429 }, unauthorized: null }, "slow down"],
  [{ other: { httpStatusCode: 429 } }, "Too many"],
  [{ other: { httpStatusCode: 529 } }, ""],
  [{ other: { httpStatusCode: 403 } }, "region is not supported"],
  [{ other: { httpStatusCode: 403 } }, "missing scope"],
  [{}, "Unauthorized!"],
  [[], "token_revoked"],
  [5, "TOKEN_REVOKED."],
  [true, "token_revokedx"],
  [null, "a_401 b"],
  [null, "x-401"],
  [null, "错误401"],
  [null, "Your Invalidated OAuth Token here"],
  [null, "your API key is wrong"],
  [null, "request not allowed"],
  [null, "Forbidden"],
  [null, "Quota exceeded"],
  [null, "context_length exceeded"],
  [null, "read ECONNRESET"],
  [null, "Connection Failed"],
  [null, "The model is OVERLOADED"],
  [null, "ok"],
  [null, "HTTP 429_x"],
  [null, "HTTP 529"],
  [null, "İ 401"],
  [null, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."],
  [{ badRequest: null }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."],
  [{ other: { httpStatusCode: 400 } }, "The model `gpt-6.2-astra` does not exist or you do not have access to it."],
  [{ other: { httpStatusCode: 404 } }, "error code: model_not_found"],
  [{ other: { httpStatusCode: 400 } }, "Unsupported model: gpt-6.2-astra"],
  [{ other: { httpStatusCode: 403 } }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."],
  [null, "The requested model is not available on your plan"],
  [null, "The model 'gpt-6.2-astra' was not found"],
  [null, "The model tried to call tool x: not found"],
  [null, "Parameter 'temperature' is not supported by this model"],
  [null, '{"detail":"Unsupported parameter"}'],
  [null, "This model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."],
  [{ rateLimitExceeded: { httpStatusCode: 429 } }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."],
  [{ responseStreamDisconnected: { httpStatusCode: null } }, "stream disconnected before completion: model not supported"],
];

if (import.meta.main) {
  const json = (v: unknown) => JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const live = new LiveFromCodex();
  const noticesOut: [string, string, string, string][] = [];
  for (const [method, params] of NOTICES) {
    const events = codexEvents(live, method, params);
    noticesOut.push([method, json(params), json(events), json(live.state())]);
  }
  const errorsOut: [string, string, string][] = ERRORS.map(([info, message]) => [json(info), json(message), classifyCodexError(info, message)]);

  const pstr = (s: string) => JSON.stringify(s);
  const pionLines: string[] = ["// What the TypeScript station made of a Codex thread's notifications and errors (station/test/codex-reference.ts),", "// written by station/test/codex-cases.ts. Do not edit: run `node test/codex-cases.ts` in station/.", ""];
  const CHUNK = 40;
  const nChunks = Math.ceil(noticesOut.length / CHUNK);
  for (let c = 0; c < nChunks; c++) {
    pionLines.push(`fn notices_said_chunk_${c}(out : Array[(String, String, String, String)]) -> Unit {`);
    for (const [m, p, e, st] of noticesOut.slice(c * CHUNK, (c + 1) * CHUNK)) {
      pionLines.push(`  out.push((${pstr(m)}, ${pstr(p)}, ${pstr(e)}, ${pstr(st)}))`);
    }
    pionLines.push("}", "");
  }
  pionLines.push("fn notices_said() -> Array[(String, String, String, String)] {");
  pionLines.push("  let out : Array[(String, String, String, String)] = []");
  for (let c = 0; c < nChunks; c++) pionLines.push(`  notices_said_chunk_${c}(out)`);
  pionLines.push("  out", "}", "");
  const eChunks = Math.ceil(errorsOut.length / CHUNK);
  for (let c = 0; c < eChunks; c++) {
    pionLines.push(`fn errors_said_chunk_${c}(out : Array[(String, String, String)]) -> Unit {`);
    for (const [info, msg, reason] of errorsOut.slice(c * CHUNK, (c + 1) * CHUNK)) {
      pionLines.push(`  out.push((${pstr(info)}, ${pstr(msg)}, ${pstr(reason)}))`);
    }
    pionLines.push("}", "");
  }
  pionLines.push("fn errors_said() -> Array[(String, String, String)] {");
  pionLines.push("  let out : Array[(String, String, String)] = []");
  for (let c = 0; c < eChunks; c++) pionLines.push(`  errors_said_chunk_${c}(out)`);
  pionLines.push("  out", "}");
  writeFileSync(new URL("../../pion/station/packages/parse_codex/src/as_typescript_said_test.pion", import.meta.url), pionLines.join("\n") + "\n");
}
