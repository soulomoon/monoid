// The TypeScript that read a runtime's transcript into a timeline before the reader did (stillfail-pion), kept
// for the tests to compare the program with; where transcripts are is station/src/read/transcript.ts's, found on this
// thread as the tests' reference finds them (./transcript-paths.ts), which this gives on.
//
// A runtime's own session transcript as one readable timeline for the pages, read whole
// as a session nobody watches is: its file, or its `.zst` once put away; the agent's own posts left
// out of it and woven back in from the station's record of them.
// - claude: <home>/projects/<cwd>/<id>.jsonl, lines of {type: user|assistant, message: {content: string | blocks}}
// - codex: <home>/sessions/**/rollout-*<id>.jsonl, lines of {type: response_item, payload: message | reasoning | …}
// - dsh: <home>/dsh-sessions/<cwd>/<id>/session.v<N>.jsonl, lines of {type: user/message | assistant/message |
//   tool/result | …, time, data}
// - cursor: <home>/cursor/sessions/<id>.jsonl, the station's own (agents/cursor-bridge.mjs), lines of {time, type: user |
//   assistant | thinking | tool | usage | end, …}
// - devin: <home>/devin/sessions/<id>.jsonl, the station's own (agents/devin.ts), lines as Cursor's
// - copilot: <home>/copilot/sessions/<id>.jsonl, the station's own (agents/copilot-bridge.mjs), lines as Cursor's
//
// JSON is read with JSON.parse, so a value shows as JavaScript has it: a number written `1.0` shows `1`, a key that is
// an integer comes first, a number past 2^53 rounds (serde_json keeps each as written). Transcripts rarely have them.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isPlanTool } from "./plan.ts";
import type { Json } from "../../src/read/store.ts";
import type { RuntimeKind } from "../../src/agents/runtime.ts";
import { unpackedWhole } from "./packed.ts";
import { type TimelineEntry, storage } from "./transcript-paths.ts";

export * from "./transcript-paths.ts";

const MAX_TEXT = 4000;

// ---- Rust's char classes (Unicode White_Space, Alphabetic, Numeric) ----

const WS = /^\p{White_Space}$/u;
const isWs = (c: string | undefined) => c !== undefined && WS.test(c);
const isAlphabetic = (c: string | undefined) => c !== undefined && /^\p{Alphabetic}$/u.test(c);
const isAlphanumeric = (c: string | undefined) => c !== undefined && /^[\p{Alphabetic}\p{N}]$/u.test(c);
const trimStart = (s: string) => s.replace(/^\p{White_Space}+/u, "");
const trim = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const isStr = (v: Json): v is string => typeof v === "string";
const isObj = (v: Json) => v !== null && typeof v === "object" && !Array.isArray(v);
/// serde_json's `value.get(key)`: an object's field, else none.
const get = (v: Json, key: string): Json | undefined => (isObj(v) && Object.hasOwn(v, key) ? v[key] : undefined);
const stringOf = (v: Json | undefined): string | undefined => (isStr(v) ? v : undefined);

// ---- an entry in brief ----

/// What is whole in brief too: up to this many characters.
const SMALL = 600;
/// How much of each field that says what a call does its brief keeps, and of a thought its first line.
const BRIEF_CHARS = 300;
/// The fields of a call's input that say what it does: what an execution history names a call by before it is opened,
/// and a chat's activity says it does (client/core-ts/src/activity.ts doing, history.ts describe, hint, fileOf).
const SAYING = [
  "description",
  "toolSummary",
  "command",
  "cmd",
  "CommandLine",
  "file_path",
  "path",
  "Path",
  "target_file",
  "target_directory",
  "DirectoryPath",
  "Directory",
  "SearchDirectory",
  "SearchPath",
  "notebook_path",
  "StartLine",
  "EndLine",
  "offset",
  "limit",
  "Target",
  "Replacement",
  "Content",
  "Overwrite",
  "old_string",
  "new_string",
  "pattern",
  "Pattern",
  "url",
  "query",
  "Query",
  "prompt",
  "Prompt",
  "station",
  "action",
  "name",
  "key",
  "id",
  "to",
  "chat",
  "title",
  "file",
  "method",
  "Role",
  "Recipient",
  "Message",
  "summary",
  "message",
  "recipient",
  "subagent_type",
  "TypeName",
  "agent_id",
  "brief",
  "task",
  "text",
  "reason",
  "about",
  "Action",
  "TaskId",
  "skill",
];
/// Calls whole in brief too: what they hold is what a history shows of them (a post, a state, what went to Slack).
const WHOLE = new Set(["chat_post", "chat_state", "slack_api"]);
const BOILERPLATE_THOUGHT_LINE =
  /^(?:I'm thinking(?: through how to approach this)?\.?|I am thinking(?: through how to approach this)?\.?|Let's think(?:\s+through\s+this|\s+about\s+this)?\.?|Thinking(?:\s+process)?\.?:?|Thought\s+process:?|Process:?|Reasoning:?|(?:\d+\.\s*)?(?:\*\*)?(?:Analyze the Request|Analysis|Summary|Plan|Context|Goal|Steps|Next Steps|Approach|Findings|Observations):(?:\*\*)?|`?\d{4}-\d{2}-\d{2}T[\d:.]+Z`?[),.;:]*)$/i;
/// Each call's brief, as it was read (from its whole input, not one cut to MAX_TEXT).
const briefs = new WeakMap<TimelineEntry, string>();

const toolName = (tool: string) => tool.replace(/^(mcp__stillfail__|stillfail__|stillfail\.|mcp__ember__|ember__|ember\.)/, "");
const firstChars = (text: string, n: number) => Array.from(text).slice(0, n).join("");

/// A call's input in brief: of an object, only the fields that say what it does, each cut short; anything else cut short.
function briefOf(input: Json | undefined): string {
  if (isObj(input)) {
    const kept: Record<string, string | number | boolean | string[]> = {};
    for (const name of SAYING) {
      const v = get(input, name);
      if (isStr(v)) kept[name] = firstChars(v, BRIEF_CHARS);
      else if (typeof v === "number" && Number.isFinite(v)) kept[name] = v;
      else if (typeof v === "boolean") kept[name] = v;
      else if (Array.isArray(v)) kept[name] = v.filter(isStr).map((p) => firstChars(p, BRIEF_CHARS));
    }
    return JSON.stringify(kept);
  }
  return firstChars(isStr(input) ? input : JSON.stringify(input ?? null), BRIEF_CHARS);
}

/// A call entry, its brief kept beside it.
function withBrief(e: TimelineEntry, input: Json | undefined): TimelineEntry {
  briefs.set(e, briefOf(input));
  return e;
}

/// Lines' bytes as text (str::from_utf8_lossy): a byte order mark stays, so a line starting with one is no record however
/// lines are cut into what is decoded at once (here a line at a time, tail.ts a piece).
export const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/// How lines are read into entries (`timelineOf`): a change to how many entries a line gives, or which, takes this one
/// higher, so what was counted and marked of transcripts the way before is read anew (read/transcripts.ts).
export const READING = 4;

/**
 * An entry as an execution history shows it before it is opened (`brief: true` when anything was left out; the whole of
 * it is read again by its index when it is): a call by what says what it does, a result without what it gave (Slack's
 * answer kept to whether it went and its ts), a thought by its first line. What it said or was given, posts, states and
 * what went to Slack, and anything short, whole.
 */
export function brief(e: TimelineEntry): TimelineEntry {
  if (Array.from(e.text).length <= SMALL) return e;
  if (e.kind === "tool_call") {
    if (WHOLE.has(toolName(e.tool ?? ""))) return e;
    return { ...e, text: briefs.get(e) ?? firstChars(e.text, BRIEF_CHARS), brief: true };
  }
  if (e.kind === "tool_result") {
    let text = "";
    try {
      const v = JSON.parse(e.text);
      if (isObj(v) && typeof v.ok === "boolean") text = JSON.stringify(isStr(v.ts) ? { ok: v.ok, ts: v.ts } : { ok: v.ok });
    } catch {
      // Not Slack's answer: keep a spawned sub-agent's id if present so later SendMessage calls can name it.
    }
    if (text === "") {
      const aid = /\b(?:agentId|agent_id|conversationId)["'\s:=]+["']?([A-Za-z0-9_-]{6,})/.exec(e.text);
      if (aid?.[1]) text = `agentId: ${aid[1]}`;
    }
    return { ...e, text, brief: true };
  }
  if (e.kind === "thinking") {
    const lines = e.text.split("\n").map(trim).filter((l) => l !== "");
    const first = lines.find((l) => !BOILERPLATE_THOUGHT_LINE.test(l)) ?? lines[0] ?? "";
    return { ...e, text: firstChars(first, BRIEF_CHARS), brief: true };
  }
  return e;
}

function clip(text: string): string {
  const chars = Array.from(text);
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT).join("")}\n… (${chars.length - MAX_TEXT} more characters)` : text;
}

/// serde_json::to_string_pretty.
const pretty = (v: Json) => JSON.stringify(v, null, 2) ?? "null";

function toText(v: Json): string {
  if (isStr(v)) return v;
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        // A screenshot a tool gave (the computer tool's): named, not its base64.
        if (get(item, "type") === "image") return "[image]";
        const text = get(item, "text");
        return text !== undefined ? (isStr(text) ? text : JSON.stringify(text)) : toText(item);
      })
      .join("\n");
  }
  return pretty(v);
}

/// A post: shown whole in the history, where the agent made it (its words are what people read, not a call to cut).
export const isPosting = (tool: string) => tool === "mcp__stillfail__chat_post" || tool === "mcp__ember__chat_post";
/// A call kept whole, never cut short: a post (what it said), and a checklist's (the live view reads the list from it: stillfail-pion `read_plan`).
const keptWhole = (tool: string) => isPosting(tool) || isPlanTool(tool);

/// What reading keeps between lines: calls taken out of a script.
export type ReadState = { inner: Map<string, number> };

/// A record's timeline entries, read on from `state` (what TranscriptTail keeps between reads): for a reader that takes
/// a transcript a piece at a time as it grows (src/sessions/live.ts).
export function timelineOf(runtime: RuntimeKind, record: Json, state: ReadState, out: TimelineEntry[]): void {
  if (runtime === "claude") claudeTimeline(record, state, out);
  else if (runtime === "dsh") dshTimeline(record, out);
  else if (runtime === "grok") grokTimeline(record, out);
  else if (runtime === "cursor" || runtime === "devin" || runtime === "hermes" || runtime === "agy" || runtime === "copilot" || runtime === "kiro" || runtime === "fx" || runtime === "acp") cursorTimeline(record, out);
  else codexTimeline(record, state, out);
}

/// What a dsh content part says: its text, an image named.
const dshText = (content: Json): string =>
  (Array.isArray(content) ? content : [])
    .map((c) => (get(c, "type") === "image" ? "[image]" : (stringOf(get(c, "text")) ?? "")))
    .filter((t) => t !== "")
    .join("\n");

function dshTimeline(r: Json, out: TimelineEntry[]) {
  const kind = stringOf(get(r, "type")) ?? "";
  const time = get(r, "time");
  const at = typeof time === "number" && Number.isFinite(time) ? new Date(time).toISOString() : null;
  const data = get(r, "data");
  const message = get(data, "message") ?? data;
  if (kind === "user/message") {
    // What a person (the station) said, not the context dsh adds as a user's message.
    if (get(get(data, "source"), "kind") !== "user") return;
    const text = dshText(get(data, "content"));
    if (trim(text) !== "") out.push({ at, kind: "user", text: clip(text) });
  } else if (kind === "assistant/message") {
    for (const block of Array.isArray(get(message, "content")) ? get(message, "content") : []) {
      const type = stringOf(get(block, "type"));
      const text = stringOf(get(block, "text")) ?? "";
      if (type === "text" && trim(text) !== "") out.push({ at, kind: "assistant", text: clip(text) });
      else if (type === "reasoning" && trim(text) !== "") out.push({ at, kind: "thinking", text: clip(text) });
      else if (type === "tool-call") {
        const name = stringOf(get(block, "name")) ?? "";
        const raw = stringOf(get(block, "arguments")) ?? "";
        let input: Json = raw;
        let args = raw;
        try {
          input = JSON.parse(raw);
          args = pretty(input);
        } catch {}
        const e: TimelineEntry = { at, kind: "tool_call", text: keptWhole(name) ? args : clip(args), tool: name };
        const id = stringOf(get(block, "id"));
        if (id !== undefined) e.callId = id;
        out.push(withBrief(e, input));
      }
    }
  } else if (kind === "tool/result") {
    const e: TimelineEntry = { at, kind: "tool_result", text: clip(dshText(get(message, "content"))), ok: get(message, "isError") !== true };
    const id = stringOf(get(message, "toolCallId"));
    if (id !== undefined) e.callId = id;
    out.push(e);
  }
}

/// What a person said as Grok Build keeps it: in a <user_query> it wraps it in.
const grokQuery = (text: string): string => {
  const m = /^\s*<user_query>\n?([\s\S]*?)\n?<\/user_query>\s*$/.exec(text);
  return m ? m[1]! : text;
};

/// Grok Build's chat_history.jsonl: a line a message (system, user, reasoning, assistant with its tool calls,
/// tool_result), with no time of its own.
function grokTimeline(r: Json, out: TimelineEntry[]) {
  const kind = stringOf(get(r, "type")) ?? "";
  const content = get(r, "content");
  if (kind === "user") {
    // What the station said (a prompt), not the context Grok Build adds as a user's message.
    if (get(r, "synthetic_reason") !== undefined || get(r, "prompt_index") === undefined) return;
    const text = grokQuery(isStr(content) ? content : dshText(content));
    if (trim(text) !== "") out.push({ at: null, kind: "user", text: clip(text) });
  } else if (kind === "reasoning") {
    const text = (Array.isArray(get(r, "summary")) ? get(r, "summary") : []).map((s: Json) => stringOf(get(s, "text")) ?? "").filter((t: string) => t !== "").join("\n\n");
    if (trim(text) !== "") out.push({ at: null, kind: "thinking", text: clip(text) });
  } else if (kind === "assistant") {
    const text = isStr(content) ? content : dshText(content);
    if (trim(text) !== "") out.push({ at: null, kind: "assistant", text: clip(text) });
    for (const call of Array.isArray(get(r, "tool_calls")) ? get(r, "tool_calls") : []) {
      let name = stringOf(get(call, "name")) ?? "";
      const raw = stringOf(get(call, "arguments")) ?? "";
      let input: Json = raw;
      let args = raw;
      try {
        input = JSON.parse(raw);
        // An MCP server's tool, reached through its use_tool: named as the tool itself, as Claude Code names one
        // (mcp__server__tool; reference/live.ts acpCall).
        if (name === "use_tool" && isStr(get(input, "tool_name"))) [name, input] = [`mcp__${get(input, "tool_name")}`, get(input, "tool_input") ?? {}];
        args = pretty(input);
      } catch {}
      const e: TimelineEntry = { at: null, kind: "tool_call", text: keptWhole(name) ? args : clip(args), tool: name };
      const id = stringOf(get(call, "id"));
      if (id !== undefined) e.callId = id;
      out.push(withBrief(e, input));
    }
  } else if (kind === "tool_result") {
    const text = isStr(content) ? content : toText(content ?? null);
    const e: TimelineEntry = { at: null, kind: "tool_result", text: clip(text), ok: get(r, "is_error") !== true && !/^Failed to call [\w.-]+:/.test(text) };
    const id = stringOf(get(r, "tool_call_id"));
    if (id !== undefined) e.callId = id;
    out.push(e);
  }
}

/// Cursor's: what the station's driver kept of a session (agents/cursor-bridge.mjs), each call with what it gave back.
function cursorTimeline(r: Json, out: TimelineEntry[]) {
  const kind = stringOf(get(r, "type")) ?? "";
  const time = get(r, "time");
  const at = typeof time === "number" && Number.isFinite(time) ? new Date(time).toISOString() : null;
  if (kind === "user" || kind === "assistant" || kind === "thinking") {
    const text = stringOf(get(r, "text")) ?? "";
    if (trim(text) !== "") out.push({ at, kind, text: clip(text) });
  } else if (kind === "tool") {
    let name = stringOf(get(r, "name")) ?? "";
    let input: Json = get(r, "args") ?? {};
    // An MCP server's tool named as Claude Code names one (mcp__server__tool; reference/live.ts cursorCall / agyUpdate).
    if (name === "mcp" && isStr(get(input, "providerIdentifier")) && isStr(get(input, "toolName"))) [name, input] = [`mcp__${get(input, "providerIdentifier")}__${get(input, "toolName")}`, get(input, "args") ?? {}];
    else if (name.startsWith("MCP Tool ") && isStr(get(input, "ServerName")) && get(input, "ServerName") !== "" && isStr(get(input, "ToolName")) && get(input, "ToolName") !== "") [name, input] = [`mcp__${get(input, "ServerName")}__${get(input, "ToolName")}`, get(input, "Arguments") ?? {}];
    const args = pretty(input);
    const id = stringOf(get(r, "id"));
    const resultText = cursorResult(get(r, "result"));
    const started = get(r, "startedAt");
    const startedAt = typeof started === "number" && Number.isFinite(started) ? new Date(started).toISOString() : null;
    const agyTimes = /^Created At:\s*(\S+)\r?\nCompleted At:\s*(\S+)/.exec(resultText);
    const parseIso = (s: string | undefined): string | null => {
      if (!s) return null;
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    };
    const callAt = startedAt ?? parseIso(agyTimes?.[1]) ?? at;
    const resultAt = startedAt !== null ? at : (parseIso(agyTimes?.[2]) ?? at);
    const call: TimelineEntry = { at: callAt, kind: "tool_call", text: keptWhole(name) ? args : clip(args), tool: name };
    if (id !== undefined) call.callId = id;
    out.push(withBrief(call, input));
    const result: TimelineEntry = { at: resultAt, kind: "tool_result", text: clip(resultText), ok: get(r, "status") !== "error" };
    if (id !== undefined) result.callId = id;
    out.push(result);
  }
}

/// What a call of Cursor's gave back, as the history shows it: a command's output, an MCP tool's text, else as it is.
function cursorResult(result: Json): string {
  let r: Json = result;
  if (isStr(r)) {
    try {
      r = JSON.parse(r);
    } catch {
      return r as string;
    }
  }
  const v = get(r, "value") ?? r;
  if (isStr(get(v, "stdout")) || isStr(get(v, "stderr"))) return [stringOf(get(v, "stdout")) ?? "", stringOf(get(v, "stderr")) ?? ""].filter((t) => t !== "").join("\n");
  const content = get(v, "content");
  if (Array.isArray(content)) return content.map((c: Json) => stringOf(get(get(c, "text"), "text")) ?? stringOf(get(c, "text")) ?? "").filter((t: string) => t !== "").join("\n");
  return r === null || r === undefined ? "" : isStr(r) ? r : pretty(r);
}

function claudeTimeline(r: Json, state: ReadState, out: TimelineEntry[]) {
  const kind = stringOf(get(r, "type")) ?? "";
  const at = stringOf(get(r, "timestamp")) ?? null;
  const subagent = get(r, "isSidechain") === true;
  const entry = (kind: string, text: string): TimelineEntry => {
    const e: TimelineEntry = { at, kind, text };
    if (subagent) e.subagent = true;
    return e;
  };
  // A prompt that came while the agent worked (a message, a notice, a background task's end), given to it between two of
  // its calls: Claude Code keeps it as a queued command, not as a user's message, but it is one as much as a prompt
  // that began a turn.
  const queued = get(r, "attachment");
  if (kind === "attachment" && get(queued, "type") === "queued_command") {
    const prompt = get(queued, "prompt");
    for (const t of isStr(prompt) ? [prompt] : (Array.isArray(prompt) ? prompt : []).map((b: Json) => (get(b, "type") === "text" ? stringOf(get(b, "text")) : undefined))) {
      if (t !== undefined && trim(t) !== "") out.push(entry("user", clip(t)));
    }
    return;
  }
  if ((kind !== "user" && kind !== "assistant") || get(r, "isMeta") === true) return;
  // Fields in serde's order: at, kind, text, tool, ok, callId, subagent.
  const withFields = (e: TimelineEntry, more: Partial<TimelineEntry>): TimelineEntry => {
    const v: TimelineEntry = { at: e.at, kind: e.kind, text: e.text };
    if (more.tool !== undefined) v.tool = more.tool;
    if (more.ok !== undefined) v.ok = more.ok;
    if (more.callId !== undefined) v.callId = more.callId;
    if (e.subagent !== undefined) v.subagent = e.subagent;
    return v;
  };
  const content = get(get(r, "message"), "content");
  // A command run in Claude Code itself (`/compact`, asked by hand) and what it printed: the station says it in the chat.
  if (isStr(content) && kind === "user" && /^\s*<(command-name|local-command-stdout|local-command-caveat)>/.test(content)) return;
  if (isStr(content)) {
    out.push(entry(kind, clip(content)));
    return;
  }
  for (const block of Array.isArray(content) ? content : []) {
    const textOf = (k: string) => {
      const t = get(block, k);
      return isStr(t) && t !== "" ? t : undefined;
    };
    switch (stringOf(get(block, "type"))) {
      case "text": {
        const t = textOf("text");
        if (t !== undefined) out.push(entry(kind, clip(t)));
        break;
      }
      case "thinking": {
        const t = textOf("thinking");
        if (t !== undefined) out.push(entry("thinking", clip(t)));
        break;
      }
      case "tool_use": {
        const name = stringOf(get(block, "name")) ?? "";
        const id = stringOf(get(block, "id"));
        const input = pretty(get(block, "input") ?? null);
        out.push(withBrief(withFields(entry("tool_call", keptWhole(name) ? input : clip(input)), { tool: name, callId: id }), get(block, "input")));
        break;
      }
      case "tool_result": {
        const id = stringOf(get(block, "tool_use_id"));
        const isError = get(block, "is_error");
        const failed = typeof isError === "boolean" ? isError : false;
        out.push(withFields(entry("tool_result", clip(toText(get(block, "content") ?? null))), { ok: !failed, callId: id }));
        break;
      }
    }
  }
}

/// injected: context Codex prepends as user messages; not what anyone said.
export function injected(text: string): boolean {
  const t = trimStart(text);
  return ["environment_context", "user_instructions", "permissions", "skills_instructions", "collaboration_mode"].some((tag) => {
    if (!t.startsWith(`<${tag}`)) return false;
    const next = Array.from(t.slice(tag.length + 1))[0];
    return next === undefined || (!isAlphanumeric(next) && next !== "_");
  });
}

/// machine_sessions.rs `typed_parts`: what a person typed in a Codex user message, without the context Codex adds.
function typedParts(content: Json): string {
  if (isStr(content)) return content;
  return (Array.isArray(content) ? content : [])
    .map((b) => get(b, "text"))
    .filter(isStr)
    .map(typed)
    .filter((t): t is string => t !== null && trim(t) !== "" && !injected(t) && !wrapped(t))
    .join("\n");
}

/// machine_sessions.rs `typed`: none of the instructions Codex adds; of an editor's context before a request, the request.
function typed(text: string): string | null {
  const t = trimStart(text);
  if (t.startsWith("# AGENTS.md instructions")) return null;
  if (!t.startsWith("#")) return text;
  for (const mark of ["## My request for Codex:", "## My request:"]) {
    const at = t.lastIndexOf(mark);
    if (at >= 0) return trim(t.slice(at + mark.length));
  }
  return text;
}

/// machine_sessions.rs `wrapped`: context Codex adds as a person's message, one tag around all of it.
function wrapped(text: string): boolean {
  const t = trim(text);
  if (!t.startsWith("<")) return false;
  const close = t.indexOf(">", 1);
  if (close < 0) return false;
  const name = t.slice(1, close);
  return name !== "" && /^[A-Za-z0-9_-]+$/.test(name) && t.endsWith(`</${name}>`);
}

function codexTimeline(r: Json, state: ReadState, out: TimelineEntry[]) {
  if (get(r, "type") !== "response_item") return;
  const p = get(r, "payload") ?? null;
  const at = stringOf(get(r, "timestamp")) ?? null;
  const kind = stringOf(get(p, "type")) ?? "";
  const name = stringOf(get(p, "name")) ?? "";
  const callId = stringOf(get(p, "call_id"));
  const call = (tool: string, id: string | undefined, text: string): TimelineEntry => {
    const e: TimelineEntry = { at, kind: "tool_call", text, tool };
    if (id !== undefined) e.callId = id;
    return e;
  };
  const result = (ok: boolean, id: string | undefined, text: string): TimelineEntry => {
    const e: TimelineEntry = { at, kind: "tool_result", text, ok };
    if (id !== undefined) e.callId = id;
    return e;
  };
  switch (kind) {
    case "message": {
      const role = stringOf(get(p, "role")) ?? "";
      if (role !== "user" && role !== "assistant") return;
      const content = get(p, "content") ?? null;
      // A person's: what they typed, without the context Codex adds as parts of their own.
      const text = role === "user" ? typedParts(content) : toText(content);
      if (role === "user" && injected(text)) return;
      if (trim(text) !== "") out.push({ at, kind: role, text: clip(text) });
      return;
    }
    case "reasoning": {
      const content = get(p, "content");
      const chosen = Array.isArray(content) && content.length > 0 ? content : (get(p, "summary") ?? []);
      const text = toText(chosen);
      if (trim(text) !== "") out.push({ at, kind: "thinking", text: clip(text) });
      return;
    }
  }
  if (kind === "custom_tool_call" && name === "exec") {
    // Codex's code mode: the calls in the script are the steps; the script itself is one only when it does more than
    // call them.
    const script = stringOf(get(p, "input")) ?? "";
    const [calls, only] = scriptCalls(script);
    // The script's output answers its call when the script is nothing but that one call. Of several, which one its
    // output answers is not said: the script is a step of its own.
    const single = only && calls.length === 1;
    if (!single) out.push(withBrief(call("exec", callId, clip(script)), script));
    calls.forEach(([tool, args], i) => {
      const id = callId === undefined ? undefined : single ? callId : `${callId}#${i}`;
      out.push(withBrief(call(tool, id, isPosting(tool) ? pretty(args) : clip(pretty(args))), args));
    });
    // Calls taken out of a script: they are done when the script is.
    if (!single && callId !== undefined && calls.length > 0) state.inner.set(callId, calls.length);
    return;
  }
  if (kind === "function_call" || kind === "custom_tool_call") {
    const given = get(p, "arguments") ?? get(p, "input");
    const raw = given === undefined ? "" : isStr(given) ? given : JSON.stringify(given);
    // Not JSON (custom tools take free text): shown as is.
    let args: string;
    let input: Json = raw;
    try {
      input = JSON.parse(raw);
      args = pretty(input);
    } catch {
      args = raw;
    }
    out.push(withBrief(call(name, callId, keptWhole(name) ? args : clip(args)), input));
    return;
  }
  if (kind === "function_call_output" || kind === "custom_tool_call_output") {
    const output = get(p, "output") ?? null;
    const text = toText(output);
    const failed = codexFailed(output, text);
    out.push(result(!failed, callId, clip(text)));
    const count = callId === undefined ? 0 : (state.inner.get(callId) ?? 0);
    // Done with: what is kept between lines (and at every mark, read/transcripts.ts) is the scripts still running.
    if (callId !== undefined) state.inner.delete(callId);
    // A failure is its call's only when the script made one call (of several, which one failed is not said), and not
    // when the script printed its call's result whole, done well, and failed after it.
    const callFailed = failed && count === 1 && !printedWell(output);
    for (let i = 0; i < count; i++) out.push({ ...result(!callFailed, `${callId ?? ""}#${i}`, ""), inScript: true });
  }
}

/// Whether a Codex tool's output (`text`, its words) says it failed, by what Codex itself writes, never by words a command
/// printed: a call Codex could not make (`tool call error: `); outside code mode, a command's exit code (`Process exited
/// with code 1`); in code mode's output (`Script …` heading it), a script that failed or ran out of time (`Script failed`,
/// `Script timed out`), or a call's result the script printed whole (an item that is nothing but its JSON, `printedFailed`).
function codexFailed(output: Json, text: string): boolean {
  if (text.startsWith("tool call error: ")) return true;
  if (!text.startsWith("Script ")) {
    const said = text.indexOf("Process exited with code ");
    return said >= 0 && /^[1-9]/.test(text.slice(said + 25));
  }
  if (text.startsWith("Script failed\n") || text.startsWith("Script timed out\n")) return true;
  if (!Array.isArray(output)) return false;
  return output.slice(1).some((item) => {
    const v = printedOf(item);
    return v !== undefined && printedFailed(v);
  });
}

/// What a script's output item is when it is nothing but JSON a script printed whole (code mode's items after the first).
function printedOf(item: Json): Json | undefined {
  const printed = get(item, "text");
  if (get(item, "type") !== "input_text" || !isStr(printed) || !(printed.startsWith("{") || printed.startsWith("["))) return undefined;
  try {
    return JSON.parse(printed);
  } catch {
    return undefined;
  }
}

/// Whether a script's output says its call went well: a result printed whole that did (`resultWell`), as is, as
/// `Promise.allSettled` gives it, or among an array of nothing but such settled results, and none that did not.
function printedWell(output: Json): boolean {
  if (!Array.isArray(output)) return false;
  let well = false;
  for (const item of output.slice(1)) {
    const v = printedOf(item);
    if (v === undefined) continue;
    if (printedFailed(v)) return false;
    if (Array.isArray(v)) {
      if (v.length > 0 && v.every(settled) && v.some((e) => get(e, "status") === "fulfilled" && resultWell(get(e, "value")))) well = true;
      continue;
    }
    if (resultWell(get(v, "status") === "fulfilled" ? get(v, "value") : v)) well = true;
  }
  return well;
}

/// A command's result that exited 0, or an MCP tool's answer: `isError` false, or none said and its `content` nothing but
/// typed items.
function resultWell(value: Json | undefined): boolean {
  if (value === undefined) return false;
  if (isStr(get(value, "chunk_id")) && get(value, "exit_code") === 0) return true;
  const content = get(value, "content");
  if (!Array.isArray(content)) return false;
  if (get(value, "isError") === false) return true;
  return get(value, "isError") === undefined && content.length > 0 && content.every((c) => isStr(get(c, "type")));
}

/// A call's result a script printed whole that says it failed: a command's (an `exit_code` beside its `chunk_id`) that did
/// not exit 0, or an MCP tool's (`isError` beside its `content`); each as is or as `Promise.allSettled` gives it
/// (`{"status":"fulfilled","value":…}`), one rejected (`{"status":"rejected","reason":…}`), or an array of nothing but such
/// settled results with one of them failed.
function printedFailed(v: Json): boolean {
  if (Array.isArray(v)) return v.length > 0 && v.every(settled) && v.some((e) => get(e, "status") === "rejected" || resultFailed(get(e, "value")));
  if (get(v, "status") === "rejected" && get(v, "reason") !== undefined) return true;
  return resultFailed(get(v, "status") === "fulfilled" ? get(v, "value") : v);
}

/// One of what `Promise.allSettled` gives.
const settled = (v: Json) =>
  (get(v, "status") === "fulfilled" && get(v, "value") !== undefined) || (get(v, "status") === "rejected" && get(v, "reason") !== undefined);

/// A command's result that did not exit 0, or an MCP tool's error.
function resultFailed(value: Json | undefined): boolean {
  if (value === undefined) return false;
  const code = get(value, "exit_code");
  if (isStr(get(value, "chunk_id")) && typeof code === "number" && code !== 0) return true;
  return get(value, "isError") === true && Array.isArray(get(value, "content"));
}

// ---- code mode's scripts ----

/// script_calls: the tool calls in a code-mode script, `tools.<name>({…})` with a literal argument (read as data,
/// never run), and whether the script is nothing else.
export function scriptCalls(script: string): [[string, Json][], boolean] {
  const chars = Array.from(script);
  const calls: [string, Json][] = [];
  let rest = script;
  let i = 0;
  for (let found = findFrom(chars, i, "tools."); found !== null; found = findFrom(chars, i, "tools.")) {
    let j = found + 6;
    const nameStart = j;
    while (j < chars.length && (isAlphanumeric(chars[j]) || chars[j] === "_" || chars[j] === "$")) j++;
    const name = chars.slice(nameStart, j).join("");
    const first = chars[nameStart];
    const firstOk = first !== undefined && (isAlphabetic(first) || first === "_" || first === "$");
    while (j < chars.length && isWs(chars[j])) j++;
    i = found + 6;
    if (!firstOk || chars[j] !== "(") continue;
    const literal = readLiteral(chars, j + 1);
    if (literal === null) continue;
    let k = literal[1];
    while (k < chars.length && isWs(chars[k])) k++;
    if (chars[k] !== ")") continue;
    calls.push([name, literal[0]]);
    const whole = chars.slice(found, k + 1).join("");
    const at = rest.indexOf(whole);
    if (at >= 0) rest = rest.slice(0, at) + rest.slice(at + whole.length);
    i = k + 1;
  }
  // What is left once the calls are out: nothing but their wrapping.
  const stripped = stripWrapping(rest);
  const only = calls.length > 0 && Array.from(stripped).every((c) => isWs(c) || c === ";");
  return [calls, only];
}

function findFrom(chars: string[], from: number, needle: string): number | null {
  const n = Array.from(needle);
  for (let i = from; i < Math.max(0, chars.length - (n.length - 1)); i++) {
    if (n.every((c, k) => chars[i + k] === c)) return i;
  }
  return null;
}

const bytes = (s: string) => Buffer.byteLength(s);

/// The spaces at `from` in `s`: where they end (in UTF-16 units) and how many bytes they are.
function spacesAt(s: string, from: number): [number, number] {
  SPACES.lastIndex = from;
  const end = SPACES.test(s) ? SPACES.lastIndex : from;
  return [end, bytes(s.slice(from, end))];
}
const SPACES = /\p{White_Space}+/uy;

/// strip_wrapping: `text(await )`, `await` and `text()` taken out (spaces inside allowed), until none is left. As the
/// Rust does, what spaces it skips it counts in bytes over characters.
/// Looked at in place from each character: the rest joined again at each was 18 s for a page of a history whose scripts
/// were tens of KB (2026-11-05).
function stripWrapping(rest: string): string {
  let s = rest;
  for (;;) {
    const before = s;
    let out = "";
    const chars = Array.from(s);
    // Where each character starts in `s`.
    const at: number[] = [];
    let unit = 0;
    for (const c of chars) {
      at.push(unit);
      unit += c.length;
    }
    let i = 0;
    while (i < chars.length) {
      const here = at[i]!;
      if (s.startsWith("text(", here)) {
        const [trimmed, skipped] = spacesAt(s, here + 5);
        if (s.startsWith("await", trimmed)) {
          const [t2, skipped2] = spacesAt(s, trimmed + 5);
          if (s.startsWith(")", t2)) {
            i += 5 + skipped + 5 + skipped2 + 1;
            continue;
          }
        } else if (s.startsWith(")", trimmed)) {
          i += 5 + skipped + 1;
          continue;
        }
      }
      if (s.startsWith("await", here)) {
        i += 5;
        continue;
      }
      out += chars[i];
      i += 1;
    }
    s = out;
    if (s === before) return s;
  }
}

/// read_literal: a JavaScript literal (object, array, string, number, true/false/null) at `at`, as data, and its end;
/// null when it is anything else.
function readLiteral(src: string[], at: number): [Json, number] | null {
  let i = at;
  const space = () => {
    while (i < src.length && isWs(src[i])) i++;
  };
  const string = (): string | null => {
    const quote = src[i];
    i++;
    let out = "";
    while (i < src.length && src[i] !== quote) {
      if (quote === "`" && src[i] === "$" && src[i + 1] === "{") return null;
      if (src[i] === "\\") {
        const next = src[i + 1];
        if (next === undefined) return null;
        if (next === "u") {
          if (i + 6 > src.length) return null;
          const hex = src.slice(i + 2, i + 6).join("");
          // u32::from_str_radix takes a leading +; char::from_u32 no surrogate.
          if (!/^\+?[0-9a-fA-F]+$/.test(hex)) return null;
          const code = parseInt(hex, 16);
          if (code >= 0xd800 && code <= 0xdfff) return null;
          out += String.fromCodePoint(code);
          i += 6;
          continue;
        }
        const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
        out += escapes[next] ?? next;
        i += 2;
        continue;
      }
      out += src[i];
      i++;
    }
    if (src[i] !== quote) return null;
    i++;
    return out;
  };
  const value = (): Json | undefined => {
    space();
    const c = src[i];
    if (c === undefined) return undefined;
    if (c === "{") {
      i++;
      const obj: Json = {};
      for (;;) {
        space();
        if (src[i] === "}") {
          i++;
          return obj;
        }
        let key: string;
        if (src[i] === '"' || src[i] === "'") {
          const k = string();
          if (k === null) return undefined;
          key = k;
        } else {
          const start = i;
          const first = src[i];
          if (first === undefined || !(isAlphabetic(first) || first === "_" || first === "$")) return undefined;
          while (i < src.length && (isAlphanumeric(src[i]) || src[i] === "_" || src[i] === "$")) i++;
          key = src.slice(start, i).join("");
        }
        space();
        if (src[i] !== ":") return undefined;
        i++;
        const v = value();
        if (v === undefined) return undefined;
        obj[key] = v;
        space();
        if (src[i] === ",") i++;
        else if (src[i] === "}") {
          i++;
          return obj;
        } else return undefined;
      }
    }
    if (c === "[") {
      i++;
      const list: Json[] = [];
      for (;;) {
        space();
        if (src[i] === "]") {
          i++;
          return list;
        }
        const v = value();
        if (v === undefined) return undefined;
        list.push(v);
        space();
        if (src[i] === ",") i++;
        else if (src[i] === "]") {
          i++;
          return list;
        } else return undefined;
      }
    }
    if (c === '"' || c === "'" || c === "`") return string() ?? undefined;
    const rest = src.slice(i, i + 64).join("");
    for (const word of ["true", "false", "null"]) {
      if (rest.startsWith(word)) {
        i += word.length;
        return JSON.parse(word);
      }
    }
    const len = numberLen(rest);
    if (len === null) return undefined;
    i += len;
    try {
      return JSON.parse(rest.slice(0, len));
    } catch {
      return undefined;
    }
  };
  const v = value();
  return v === undefined ? null : [v, i];
}

/// number_len: the length of a JSON-like number at the start (-?\d+(\.\d+)?([eE][+-]?\d+)?), if one is there.
function numberLen(s: string): number | null {
  const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s);
  return m ? m[0].length : null;
}

// ---- times ----

/// Rust's `str::parse::<i64>` of a few bytes: digits with a sign at most.
function num(b: Buffer, from: number, len: number): number | null {
  if (from + len > b.length) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(from, from + len));
  } catch {
    return null;
  }
  return /^[+-]?\d+$/.test(text) ? Number(text) : null;
}

const divEuclid = (a: number, b: number) => Math.floor(a / b);

/// parse_iso: milliseconds of an ISO timestamp as transcripts write them, if it is one.
export function parseIso(at: string): number | null {
  const b = Buffer.from(at);
  const parts = [num(b, 0, 4), num(b, 5, 2), num(b, 8, 2), num(b, 11, 2), num(b, 14, 2), num(b, 17, 2)];
  if (parts.some((p) => p === null)) return null;
  const [y, mo, d, h, mi, s] = parts as number[];
  let ms = 0;
  if (b[19] === 0x2e) {
    const frac = /^[0-9]*/.exec(b.subarray(20).toString("utf8"))![0];
    ms = Number(frac.slice(0, 3).padEnd(3, "0"));
  }
  // Days from the civil date (Howard Hinnant's algorithm).
  const [yy, mm] = mo <= 2 ? [y - 1, mo + 9] : [y, mo - 3];
  const era = divEuclid(yy, 400);
  const yoe = yy - era * 400;
  const doy = Math.trunc((153 * mm + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const days = era * 146_097 + doe - 719_468;
  return (days * 86_400 + h * 3600 + mi * 60 + s) * 1000 + ms;
}

// ---- reading ----

/// The bytes of a transcript: its file, or its `.zst` decompressed (archive.rs `reader`); null when neither reads.
function transcriptBytes(path: string): { file: number; size: number } | { bytes: Buffer } | null {
  const disk = storage(path);
  try {
    if (disk === path) {
      const file = openSync(path, "r");
      return { file, size: statSync(path).size };
    }
    return { bytes: unpackedWhole(disk) };
  } catch {
    return null;
  }
}

/// TranscriptTail::read from the start: the timeline entries of every whole line (one still being written waits). Read
/// a piece at a time, so a long transcript is never one string.
export function readTimeline(runtime: RuntimeKind, path: string): TimelineEntry[] {
  const source = transcriptBytes(path);
  if (source === null) return [];
  const out: TimelineEntry[] = [];
  const state: ReadState = { inner: new Map() };
  const line = (bytes: Buffer) => {
    // str::lines: a line's \r before its \n goes; from_utf8_lossy.
    const text = utf8.decode(bytes.at(-1) === 0x0d ? bytes.subarray(0, -1) : bytes);
    if (text === "") return;
    let record: Json;
    try {
      record = JSON.parse(text);
    } catch {
      return;
    }
    timelineOf(runtime, record, state, out);
  };
  const lines = (chunk: Buffer, carry: Buffer): Buffer => {
    let data: Buffer = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    for (let nl = data.indexOf(0x0a); nl >= 0; nl = data.indexOf(0x0a)) {
      line(data.subarray(0, nl));
      data = data.subarray(nl + 1);
    }
    return Buffer.from(data);
  };
  if ("bytes" in source) {
    lines(source.bytes, Buffer.alloc(0));
    return out;
  }
  try {
    const piece = Buffer.alloc(4 << 20);
    let carry: Buffer = Buffer.alloc(0);
    for (let at = 0; at < source.size; ) {
      const n = readSync(source.file, piece, 0, Math.min(piece.length, source.size - at), at);
      if (n === 0) break;
      at += n;
      carry = lines(piece.subarray(0, n), carry);
    }
  } catch {
    // As the Rust's read failing: nothing.
    return [];
  } finally {
    closeSync(source.file);
  }
  return out;
}
