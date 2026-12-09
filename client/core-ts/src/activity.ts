// What an agent at work is doing, as a chat shows it: one line, the thing it does now. From a `live`
// topic's value into `activity`: `{ now: { key, text } }`.
import { t } from "./i18n.ts";
import { cleanCommand, cleanPath, closeCut as close, isOpaqueId, summaryCommand } from "./tool-step.ts";
import { chatOfLink } from "./refLinks.ts";
import { get } from "./util.ts";

/// A tool's name without its MCP prefix or ACP "Run " prefix.
export function toolName(tool: string): string {
  const s = tool.startsWith("Run ") ? tool.slice(4) : tool;
  for (const p of ["mcp__stillfail__", "mcp_stillfail_", "stillfail__", "stillfail.", "mcp__ember__", "mcp_ember_", "ember__", "ember."]) if (s.startsWith(p)) return s.slice(p.length);
  return s;
}

/// Unwraps Antigravity CLI 1.5.26+ lazy-MCP calls (`tool: "MCP Tool <name>"` with
/// `{ ServerName, ToolName, Arguments }`) from stations that have not normalized them yet.
export function unwrapMcpCall(tool: string, raw: Record<string, J> | null): [string, Record<string, J> | null] {
  if (!tool.startsWith("MCP Tool ") || raw === null) return [tool, raw];
  const srv = typeof raw.ServerName === "string" ? raw.ServerName : "";
  const tn = typeof raw.ToolName === "string" ? raw.ToolName : "";
  const inner = raw.Arguments !== null && typeof raw.Arguments === "object" && !Array.isArray(raw.Arguments) ? raw.Arguments : null;
  if (srv !== "" && tn !== "") return [`mcp__${srv}__${tn}`, inner ?? {}];
  if (inner !== null && Object.keys(raw).length === 1) return [tool.slice(9), inner];
  return [tool, raw];
}

/// Normalizes a call's tool name and parsed input object together (including agy 1.5.26+ `MCP Tool` wrappers).
export function callArgs(tool: string, text: string): [string, Record<string, J> | null] {
  const [t, a] = unwrapMcpCall(tool, args(text));
  return [toolName(t), a];
}

/// What kind of thing a tool does, for its icon and its verb. Claude Code's names, Codex's, DeepSeek Harness's
/// (lowercase: read, bash, …), and ACP/Antigravity's ("File …", read_file, edit_file, write_file, run_command, …).
export function kindOf(tool: string, input?: string | Record<string, J> | null): string {
  const [unwrappedTool, a] = unwrapMcpCall(tool, typeof input === "string" ? args(input) : input ?? null);
  const name = toolName(unwrappedTool);
  if (name.endsWith(" on Web")) return "web";
  if (
    name.startsWith("File ") ||
    name === "read_file" ||
    name === "edit_file" ||
    name === "write_file" ||
    name === "write_to_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content" ||
    name === "search_replace" ||
    name === "delete_file"
  ) {
    if (
      name === "edit_file" ||
      name === "replace_file_content" ||
      name === "multi_replace_file_content" ||
      name === "write_file" ||
      name === "write_to_file" ||
      name === "search_replace" ||
      name === "delete_file"
    ) {
      return "edit";
    }
    if (name === "read_file") return "read";
    if (a && (a.Target !== undefined || a.Replacement !== undefined || a.Content !== undefined || a.old_string !== undefined || a.new_string !== undefined || a.content !== undefined)) return "edit";
    return "read";
  }
  switch (name) {
    case "Read":
    case "NotebookRead":
    case "view_image":
    case "read_image":
    case "read":
    case "view_file_outline":
    case "view_code_item":
    case "skill_read":
    case "skill":
      return "read";
    case "Glob":
    case "Grep":
    case "LS":
    case "ToolSearch":
    case "search_tool":
    case "mcp_list_tools":
    case "glob":
    case "grep":
    case "grep_search":
    case "find_by_name":
    case "find_file_by_name":
    case "list_dir":
    case "search":
      return "search";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "apply_patch":
    case "edit":
    case "write":
      return "edit";
    case "Bash":
    case "bash":
    case "BashOutput":
    case "KillShell":
    case "exec_command":
    case "exec":
    case "shell":
    case "local_shell":
    case "write_stdin":
    case "wait":
    case "job_output":
    case "unified_exec":
    case "run_command":
    case "run_terminal_command":
    case "command_status":
    case "send_command_input":
    case "manage_task":
    case "sleep":
    case "get_output":
      return "command";
    case "WebFetch":
    case "WebSearch":
    case "web_search":
    case "web_fetch":
    case "search_web":
    case "read_url_content":
    case "web__run":
      return "web";
    case "Task":
    case "spawn_agent":
    case "subagent":
    case "invoke_subagent":
      return "agent";
    case "Agent":
      return typeof a?.Action === "string" || typeof a?.action === "string" ? "other" : "agent";
    case "swarm":
      return a?.action === "add" ? "agent" : "other";
    case "define_subagent":
    case "manage_subagents":
    case "send_message":
    case "SendMessage":
    case "followup_task":
    case "list_agents":
    case "wait_agent":
      return "other";
    case "chat_history":
    case "chat_list":
    case "chat_read":
    case "session_history":
    case "session_send":
    case "chat_archive":
    case "chat_leave":
      return "thread";
    default:
      if (a && typeof a.CommandLine === "string") return "command";
      if (a && (a.Target !== undefined || a.Replacement !== undefined || a.Content !== undefined)) return "edit";
      if (a && (typeof a.Path === "string" || typeof a.target_file === "string")) return "read";
      if (/^(?:cd|git|pnpm|npm|node|cargo|python3?|sh|bash|zsh|rg|ls|cat|mkdir|rm|cp|mv|curl|gh)\b/.test(name)) return "command";
      return "other";
  }
}

/// Steps worth retaining briefly in the chat's activity even if they finish quickly. A shell command or an unknown
/// tool can do many different things, so its importance is not guessed from its words. Routine reads, searches and
/// remote task status checks can instead be coalesced when the agent moves on at once.
export function importantCall(tool: string, input: string): boolean {
  const [name, a] = callArgs(tool, input);
  const kind = kindOf(tool, input);
  if (kind === "edit" || kind === "agent") return true;
  if (name === "station_task") return a?.action === "start";
  return ["request_user_input", "request_user_input_async", "chat_create", "session_send", "job_start"].includes(name);
}

function verb(kind: string): string {
  return ["read", "search", "edit", "command", "web", "agent", "thread"].includes(kind) ? t(`core-logic.activity.verb.${kind}`) : t("core-logic.activity.verb.other");
}

// deno-lint-ignore no-explicit-any
type J = any;

function parseObject(text: string): Record<string, J> | null {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/// A call's input as an object: whole, kept to its first characters (a transcript's `… (n more characters)`), or cut
/// short anywhere (an older station's live step carried its first 300 characters).
export function args(text: string): Record<string, J> | null {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    // Not whole: read below.
  }
  // A long call is kept to its first characters, then `… (n more characters)`: read what is there.
  const at = text.lastIndexOf("\n… (");
  if (at >= 0 && text.endsWith(" more characters)")) return cutShort(text.slice(0, at));
  return text.trimStart().startsWith("{") ? cutShort(text) : null;
}

/// JSON cut short, read as far as it goes: closed where it stops, or (cut in a key, `{"a":"x","descr`) at the field before.
function cutShort(json: string): Record<string, J> | null {
  const whole = parseObject(close(json));
  if (whole) return whole;
  let quoted = false;
  let escaped = false;
  let comma = -1;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (escaped) escaped = false;
    else if (quoted) {
      if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") comma = i;
  }
  return comma < 0 ? null : parseObject(close(json.slice(0, comma)));
}


/// A phrase whose trailing detail may be absent (`{id}` empty): said without the space left behind.
const phrase = (key: string, args: Record<string, string | number>) => t(key, args).trim();
const firstLine = (s: string) => (s.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim();

/// What a call's words need beyond its input: the workspace's stations' names by id, what the tasks prepared on
/// them earlier in the transcript run, by `<station>/<key>` (tasksOf), the sub-agents or chats named earlier in the
/// transcript or workspace, by id (agentsOf), and the title of a chat a link names, as the device's lists have it.
export type Known = {
  stations?: ReadonlyMap<string, string>;
  tasks?: ReadonlyMap<string, string>;
  agents?: ReadonlyMap<string, string>;
  chatTitle?: (link: string) => string | undefined;
};

/// The line of a command that says what it does: not `exec 2>&1`, `set -e`, a comment or a shebang.
function commandLine(command: string): string {
  const lines = command.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !/^(#|set\s+-|exec\s+\d*[<>])/.test(l));
  return summaryCommand(lines.join("\n"));
}

/// A chat a call names (its link, `@`-marked or not, its key or its address) as its title; "" where none is known: a
/// link or a key is never shown in its place.
function shortChatRef(raw: string, known: Known): string {
  const s = raw.trim().replace(/^@/, "").replace(/^<(.*)>$/, "$1");
  if (!s) return "";
  const agents = known.agents;
  const linked = /^https?:\/\//.test(s) ? chatOfLink(s) : null;
  if (linked !== null) {
    const id = linked.id.replace(/^chat:/, "");
    return agents?.get(linked.id) ?? agents?.get(id) ?? known.chatTitle?.(s) ?? (isOpaqueId(id) ? "" : id);
  }
  const urlPart = s.includes("/chats/") ? (s.split("/chats/").pop() ?? s) : s;
  let decoded = urlPart;
  try {
    decoded = decodeURIComponent(urlPart).replace(/^chat:/, "");
  } catch {
    decoded = urlPart;
  }
  const named = agents?.get(s) ?? agents?.get(urlPart) ?? agents?.get(decoded) ?? (s.includes("/chats/") ? known.chatTitle?.(s) : undefined);
  if (named) return named;
  if (isOpaqueId(decoded) || isOpaqueId(s) || /^https?:\/\//.test(decoded)) return "";
  return decoded.length > 28 ? `${decoded.slice(0, 24)}…` : decoded;
}

/// What a station task runs, in a few words: the name it was given, else its command.
function taskOf(a: Record<string, J>): string {
  const name = typeof a.name === "string" ? firstLine(a.name) : "";
  return name || (typeof a.command === "string" ? commandLine(a.command) : "");
}

const taskCallKept = new WeakMap<object, { text: string; entry: [string, string] | null }>();
const agentCallKept = new WeakMap<object, { text: string; callId: string; label: string | null; ids: string[] }>();
const agentResultKept = new WeakMap<object, { text: string; aid: string | null; chatKey: string | null }>();
const agentNotifKept = new WeakMap<object, { text: string; pairs: [string, string][] }>();

/// The tasks a transcript prepares on other stations (station_task prepare), by `<station>/<key>`: what each runs.
export function tasksOf(timeline: J[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of timeline) {
    if (e?.kind !== "tool_call" || typeof e.tool !== "string" || typeof e.text !== "string") continue;
    if (toolName(e.tool) !== "station_task" && !e.tool.startsWith("MCP Tool ")) continue;
    let kept = taskCallKept.get(e);
    if (kept === undefined || kept.text !== e.text) {
      const [name, a] = callArgs(e.tool, e.text);
      let entry: [string, string] | null = null;
      if (name === "station_task" && a?.action === "prepare" && typeof a.station === "string" && typeof a.key === "string") {
        const what = taskOf(a);
        if (what) entry = [`${a.station}/${a.key}`, what];
      }
      kept = { text: e.text, entry };
      taskCallKept.set(e, kept);
    }
    if (kept.entry !== null) out.set(kept.entry[0], kept.entry[1]);
  }
  return out;
}

/// The sub-agents and chats a transcript or workspace knows by id (`agentId`, `conversationId`, `c-...` session key):
/// mapped to the human-readable name/description given when they were spawned or opened.
export function agentsOf(timeline: J[], threads?: J[]): Map<string, string> {
  const out = new Map<string, string>();
  if (Array.isArray(threads)) {
    for (const th of threads) {
      const title = typeof th?.title === "string" ? firstLine(th.title) : typeof th?.name === "string" ? firstLine(th.name) : "";
      if (!title || isOpaqueId(title)) continue;
      for (const k of [th?.key, th?.session, th?.id, th?.address]) {
        if (typeof k === "string" && k.trim() !== "") {
          out.set(k.trim(), title);
          out.set(k.trim().replace(/^chat:/, ""), title);
        }
      }
    }
  }
  const byCallId = new Map<string, string>();
  let lastLabel = "";
  for (const e of timeline) {
    if (e?.kind === "tool_call" && typeof e.tool === "string" && typeof e.text === "string") {
      const quickName = toolName(e.tool);
      const isAgentTool = (n: string) => ["Agent", "Task", "spawn_agent", "subagent", "invoke_subagent", "chat_create", "swarm"].includes(n);
      if (!isAgentTool(quickName) && !e.tool.startsWith("MCP Tool ")) continue;
      const cid = typeof e.callId === "string" ? e.callId : "";
      let kept = agentCallKept.get(e);
      if (kept === undefined || kept.text !== e.text || kept.callId !== cid) {
        const [name, a] = callArgs(e.tool, e.text);
        let label: string | null = null;
        const ids: string[] = [];
        if (isAgentTool(name) && a) {
          const cand = [a.name, a.Role, a.role, a.title, a.description, a.subagent_type, a.TypeName, a.task_name].find(
            (v) => typeof v === "string" && v.trim() !== "" && !isOpaqueId(v.trim()),
          );
          if (typeof cand === "string") {
            label = firstLine(cand);
            for (const idField of [a.agent_id, a.id, a.chat]) {
              if (typeof idField === "string" && idField.trim() !== "") ids.push(idField.trim());
            }
          }
        }
        kept = { text: e.text, callId: cid, label, ids };
        agentCallKept.set(e, kept);
      }
      if (kept.label !== null) {
        lastLabel = kept.label;
        if (kept.callId) byCallId.set(kept.callId, kept.label);
        for (const id of kept.ids) out.set(id, kept.label);
      }
    } else if (e?.kind === "tool_result" && typeof e.text === "string") {
      const label = (typeof e.callId === "string" ? byCallId.get(e.callId) : undefined) ?? lastLabel;
      if (!label) continue;
      let kept = agentResultKept.get(e);
      if (kept === undefined || kept.text !== e.text) {
        const aid = /\b(?:agentId|agent_id|conversationId|Conversation ID|task_id)["'\s:=]+["']?([A-Za-z0-9_-]{6,})/i.exec(e.text)?.[1] ?? null;
        const chatKey = /\/chats\/(c-[A-Za-z0-9_-]+)/.exec(e.text)?.[1] ?? null;
        kept = { text: e.text, aid, chatKey };
        agentResultKept.set(e, kept);
      }
      if (kept.aid !== null) out.set(kept.aid, label);
      if (kept.chatKey !== null) out.set(kept.chatKey, label);
    } else if (e?.kind === "user" && typeof e.text === "string" && e.text.includes("<task-notification>")) {
      let kept = agentNotifKept.get(e);
      if (kept === undefined || kept.text !== e.text) {
        const pairs: [string, string][] = [];
        const re = /<task-notification>([\s\S]*?)<\/task-notification>/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(e.text)) !== null) {
          const block = m[1] ?? "";
          const tid = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim();
          const sum = /<summary>([\s\S]*?)<\/summary>/.exec(block)?.[1]?.trim() ?? "";
          const said = /^Agent "([\s\S]*)" (?:completed|failed|finished|was stopped)/.exec(sum)?.[1]?.trim();
          if (tid && said && !isOpaqueId(said)) {
            pairs.push([tid, firstLine(said)]);
          }
        }
        kept = { text: e.text, pairs };
        agentNotifKept.set(e, kept);
      }
      for (const [tid, label] of kept.pairs) out.set(tid, label);
    }
  }
  return out;
}

/// A call of still.fail's own tools said in words rather than by its name: what it does on which station (station_task,
/// station_file), the tools it loads (ToolSearch's `select:`), and still.fail's workspace/chat/job/skill tools; null for any other.
export function told(tool: string, input: string, known: Known = {}): string | null {
  const [name, a] = callArgs(tool, input);
  if (name.endsWith(" on Web")) {
    const q = typeof a?.query === "string" && a.query ? firstLine(a.query) : firstLine(name.slice(0, -7).replace(/^["']|["']$/g, ""));
    return q ? t("core-logic.activity.web.searchFor", { query: q }) : t("core-logic.activity.web.search");
  }
  if (!a) return null;
  if (name === "station_task" || name === "station_file") {
    const id = typeof a.station === "string" ? a.station : "";
    // An id not among the workspace's (or not read yet) is not shown as its 64 hex digits.
    const station = known.stations?.get(id) ?? (id === "" || /^[0-9a-f]{16,}$/.test(id) ? t("core-logic.activity.remote.another") : id);
    const key = typeof a.key === "string" ? a.key : "";
    if (name === "station_file") {
      const path = typeof a.path === "string" ? (a.path.split(/[/\\]/).filter(Boolean).pop() ?? a.path) : "";
      return t(`core-logic.activity.remote.${a.direction === "download" ? "download" : "upload"}`, { station, what: path || key });
    }
    if (a.action === "list") return t("core-logic.activity.remote.list", { station });
    if (a.action === "mirrors") return t("core-logic.activity.remote.mirrors", { station });
    if (a.action === "clean") return t("core-logic.activity.remote.clean", { station, what: typeof a.mirror === "string" && a.mirror ? a.mirror : t("core-logic.activity.remote.mirror") });
    if (a.action === "release") return t("core-logic.activity.remote.release", { station, what: key || t("core-logic.activity.remote.mirror") });
    if (!["prepare", "start", "get", "log", "stop"].includes(a.action)) return null;
    const what = (a.action === "prepare" ? taskOf(a) : "") || known.tasks?.get(`${id}/${key}`) || key;
    return t(`core-logic.activity.remote.${a.action}`, { station, what });
  }
  if (name === "station_list") {
    return typeof a.station === "string" && a.station ? t("core-logic.activity.station.one", { name: a.station }) : t("core-logic.activity.station.list");
  }
  if (name === "skill_read") {
    const skill = typeof a.name === "string" ? a.name : "";
    const file = typeof a.file === "string" && a.file ? ` (${a.file})` : "";
    return phrase("core-logic.activity.skill.read", { skill: skill ? `${skill}${file}` : "" });
  }
  if (name === "chat_post") {
    if (typeof a.title === "string" && a.title && typeof a.text !== "string") return t("core-logic.activity.chat.title", { title: a.title });
    if (typeof a.withdraw === "string" && a.withdraw) return t("core-logic.activity.chat.withdraw");
    if (typeof a.send === "string" && a.send) return t("core-logic.activity.chat.sendStaged");
    return null;
  }
  if (name === "chat_read" || name === "chat_history" || name === "session_history" || name === "session_send" || name === "chat_archive" || name === "chat_leave") {
    const ref = shortChatRef(typeof a.chat === "string" ? a.chat : typeof a.to === "string" ? a.to : "", known);
    if (name === "chat_history") return phrase("core-logic.activity.chat.history", { ref });
    if (name === "chat_read") return phrase("core-logic.activity.chat.read", { ref });
    if (name === "session_history") return phrase("core-logic.activity.chat.execHistory", { ref });
    if (name === "session_send") return ref ? t("core-logic.activity.chat.sendTo", { ref }) : t("core-logic.activity.chat.sendOther");
    if (name === "chat_archive") return phrase("core-logic.activity.chat.archive", { ref });
    return ref ? t("core-logic.activity.chat.leaveOf", { ref }) : t("core-logic.activity.chat.leave");
  }
  if (name === "chat_list") {
    return typeof a.query === "string" && a.query ? t("core-logic.activity.chat.find", { query: firstLine(a.query) }) : t("core-logic.activity.chat.list");
  }
  if (name === "search") {
    return typeof a.query === "string" && a.query ? t("core-logic.activity.search.workspaceFor", { query: firstLine(a.query) }) : t("core-logic.activity.search.workspace");
  }
  if (name === "job_start") {
    const jname = typeof a.name === "string" && a.name ? firstLine(a.name) : typeof a.command === "string" ? commandLine(a.command) : "";
    if (a.watch === true) return phrase("core-logic.activity.job.watch", { name: jname });
    if (typeof a.port === "number") return jname ? t("core-logic.activity.job.service", { name: jname, port: a.port }) : t("core-logic.activity.job.servicePort", { port: a.port });
    return phrase("core-logic.activity.job.start", { name: jname });
  }
  if (name === "job_list") return t("core-logic.activity.job.list");
  if (name === "job_log") return phrase("core-logic.activity.job.log", { id: typeof a.id === "string" ? a.id : "" });
  if (name === "job_stop") return phrase("core-logic.activity.job.stop", { id: typeof a.id === "string" ? a.id : "" });
  if (name === "screen") {
    if (a.action === "take_control") return t("core-logic.activity.screen.takeControl");
    return typeof a.id === "string" && a.id ? t("core-logic.activity.screen.view", { id: a.id }) : t("core-logic.activity.screen.list");
  }
  if (name === "browser") {
    return typeof a.action === "string" && a.action !== "endpoint" ? t("core-logic.activity.browser.action", { action: a.action }) : t("core-logic.activity.browser.start");
  }
  if (name === "secret_list") return t("core-logic.activity.secret.list");
  if (name === "secret_describe") return phrase("core-logic.activity.secret.describe", { item: typeof a.item === "string" ? a.item : "" });
  if (name === "secret_reask") return t("core-logic.activity.secret.reask");
  if (name === "secret_delete") return phrase("core-logic.activity.secret.delete", { item: typeof a.item === "string" ? a.item : "" });
  if (name === "secret_cancel") return t("core-logic.activity.secret.cancel");
  if (name === "phone_use") return t(a.done === true ? "core-logic.activity.phone.return" : "core-logic.activity.phone.request");
  if (name === "phone_send") return phrase("core-logic.activity.phone.send", { file: typeof a.path === "string" && a.path ? (a.path.split(/[/\\]/).filter(Boolean).pop() ?? a.path) : "" });
  if (name === "adb_devices") return t("core-logic.activity.adb.devices");
  if (name === "device_list") return t("core-logic.activity.device.list");
  if (name === "permissions") return typeof a.request === "string" && a.request ? t("core-logic.activity.permissions.request", { request: a.request }) : t("core-logic.activity.permissions.view");
  if (name === "relays") {
    if (a.action === "add" || a.action === "remove") return phrase(`core-logic.activity.relays.${a.action}`, { url: typeof a.url === "string" ? a.url : "" });
    return t("core-logic.activity.relays.list");
  }
  if (name === "workspace_limit") return typeof a.limit_gib === "number" ? t("core-logic.activity.limit.set", { gib: a.limit_gib }) : t("core-logic.activity.limit.view");
  if (name === "feishu_api") return typeof a.method === "string" && a.method ? t("core-logic.activity.feishu.api", { method: a.method }) : t("core-logic.activity.feishu.call");
  if (name === "station_tool") {
    const sub = typeof a.name === "string" ? a.name : "";
    return phrase(a.arguments ? "core-logic.activity.tool.call" : "core-logic.activity.tool.describe", { name: sub });
  }
  if (name === "ToolSearch" || name === "search_tool") {
    if (typeof a.query === "string" && a.query.startsWith("select:")) {
      const names = a.query.slice("select:".length).split(",").map((n) => toolName(n.trim())).filter((n) => n !== "");
      if (names.length > 0) return t("core-logic.activity.tools", { names: names.join(t("core-logic.history.did.sep")) });
    }
    if (name === "search_tool") {
      return typeof a.query === "string" && a.query ? t("core-logic.activity.tool.find", { query: firstLine(a.query) }) : t("core-logic.activity.tool.findAny");
    }
    return null;
  }
  if (name === "mcp_list_tools") return t("core-logic.activity.mcp.list");
  if (name === "manage_task") {
    const act = typeof a.Action === "string" ? a.Action : typeof a.action === "string" ? a.action : "";
    const id = typeof a.TaskId === "string" ? (a.TaskId.split("/").pop() ?? a.TaskId) : "";
    if (act === "list") return t("core-logic.activity.task.list");
    if (act === "status") return phrase("core-logic.activity.task.status", { id });
    if (act === "kill") return phrase("core-logic.activity.task.kill", { id });
    if (act === "send_input") return phrase("core-logic.activity.task.input", { id });
  }
  if (name === "sleep") return typeof a.seconds === "number" ? t("core-logic.activity.sleep.seconds", { n: a.seconds }) : t("core-logic.activity.sleep.any");
  if (name === "get_output") return phrase("core-logic.activity.output.task", { id: typeof a.job_id === "string" ? a.job_id : "" });
  if (name === "job_output") return phrase("core-logic.activity.output.command", { id: typeof a.job_id === "string" ? a.job_id : "" });
  if (name === "wait") {
    return phrase("core-logic.activity.cmd.wait", { id: typeof a.cell_id === "string" && a.cell_id ? `#${a.cell_id}` : "" });
  }
  if (name === "write_stdin") {
    const id = a.session_id !== undefined ? `#${a.session_id}` : "";
    const chars = typeof a.chars === "string" ? firstLine(a.chars) : "";
    if (!chars) return phrase("core-logic.activity.cmd.wait", { id });
    return id ? t("core-logic.activity.cmd.inputOf", { id, chars }) : t("core-logic.activity.cmd.input", { chars });
  }
  if (name === "skill") {
    const skill = typeof a.name === "string" && a.name ? a.name : typeof a.skill === "string" && a.skill ? a.skill : "";
    return phrase("core-logic.activity.skill.read", { skill });
  }
  if (name === "web__run") {
    if (Array.isArray(a.search_query) && a.search_query.length > 0) {
      if (a.search_query.length > 1) return t("core-logic.activity.web.searchMany", { n: a.search_query.length });
      const q = typeof a.search_query[0]?.q === "string" ? firstLine(a.search_query[0].q) : "";
      return q ? t("core-logic.activity.web.searchFor", { query: q }) : t("core-logic.activity.web.search");
    }
    if (Array.isArray(a.open) && a.open.length > 0) {
      if (a.open.length > 1) return t("core-logic.activity.web.openMany", { n: a.open.length });
      const u = typeof a.open[0]?.ref_id === "string" ? firstLine(a.open[0].ref_id) : "";
      // A ref_id can be a web tool's opaque reference (e.g. turn8search2), not a page title or URL.
      return /^https?:\/\//i.test(u) ? t("core-logic.activity.web.openUrl", { url: u }) : t("core-logic.activity.web.open");
    }
    return t("core-logic.activity.web.operation");
  }
  if (name === "clock__curr_time") return t("core-logic.activity.clock.now");
  if (name === "list_agents") return t("core-logic.activity.agent.list");
  if (name === "wait_agent") return t("core-logic.activity.agent.wait");
  if (name === "send_message" || name === "SendMessage") {
    if (typeof a.summary === "string" && a.summary.trim() !== "") return firstLine(a.summary);
    const to = typeof a.Recipient === "string" && a.Recipient
      ? a.Recipient
      : typeof a.recipient === "string" && a.recipient
      ? a.recipient
      : typeof a.to === "string" && a.to
      ? a.to
      : typeof a.task_name === "string" && a.task_name
      ? a.task_name
      : "";
    const msg = typeof a.Message === "string" && !a.Message.startsWith("gAAAAAB")
      ? firstLine(a.Message)
      : typeof a.message === "string" && !a.message.startsWith("gAAAAAB")
      ? firstLine(a.message)
      : typeof a.content === "string"
      ? firstLine(a.content)
      : "";
    const snippet = msg ? t("core-logic.activity.snippet", { msg: msg.length > 36 ? `${msg.slice(0, 36)}…` : msg }) : "";
    if (!to || to === "main") return t("core-logic.activity.agent.sendMain", { snippet });
    const namedTo = known.agents?.get(to) ?? (isOpaqueId(to) ? "" : to);
    return namedTo ? t("core-logic.activity.agent.sendNamed", { name: namedTo, snippet }) : t("core-logic.activity.agent.send", { snippet });
  }
  if (name === "followup_task") {
    return phrase("core-logic.activity.agent.followup", { name: typeof a.task_name === "string" ? a.task_name : "" });
  }
  if (name === "manage_subagents" || name === "swarm" || name === "Agent" || name === "Task" || name === "spawn_agent" || name === "subagent" || name === "invoke_subagent" || name === "define_subagent") {
    if (typeof a.Action === "string") {
      if (a.Action === "list") return t("core-logic.activity.agent.list");
      if (a.Action === "kill") return t("core-logic.activity.agent.stop");
      if (a.Action === "kill_all") return t("core-logic.activity.agent.stopAll");
    }
    if (typeof a.action === "string") {
      if (a.action === "status") return t("core-logic.activity.team.status");
      if (a.action === "models") return t("core-logic.activity.team.models");
      if (a.action === "add") return phrase("core-logic.activity.team.add", { name: typeof a.name === "string" ? a.name : "" });
      if (a.action === "kill") return phrase("core-logic.activity.team.kill", { name: typeof a.name === "string" ? a.name : "" });
      if (a.action === "model") return typeof a.name === "string" && a.name ? t("core-logic.activity.team.model", { name: a.name }) : t("core-logic.activity.team.modelAny");
      if (a.action === "title") return typeof a.title === "string" && a.title ? t("core-logic.activity.team.title", { title: firstLine(a.title) }) : t("core-logic.activity.team.titleAny");
    }
    if (typeof a.Role === "string" && a.Role) return t("core-logic.activity.agent.dispatch", { task: firstLine(a.Role) });
    if (typeof a.task_name === "string" && a.task_name) return t("core-logic.activity.agent.dispatch", { task: firstLine(a.task_name) });
    if (typeof a.Name === "string" && a.Name && name === "define_subagent") return t("core-logic.activity.agent.define", { name: firstLine(a.Name) });
  }
  return null;
}

/// What a call does, in a few words: what still.fail's own tools say of it (told), else its own description, else its
/// verb and what it works on. The chat's activity says a running call so, and an execution history names a group of
/// calls by its latest the same way.
export function doing(tool: string, input: string, known: Known = {}): string {
  const own = told(tool, input, known);
  if (own) return own;
  const [unwrappedTool, rawA] = unwrapMcpCall(tool, args(input));
  const a = rawA ?? {};
  const desc = typeof a.description === "string"
    ? a.description
    : typeof a.toolSummary === "string"
    ? a.toolSummary
    : typeof a.summary === "string"
    ? a.summary
    : "";
  const said = firstLine(desc);
  if (said) return said;
  const kind = kindOf(unwrappedTool, a);
  const keys =
    kind === "search"
      ? ["pattern", "Pattern", "query", "Query", "queries", "path", "Path", "target_directory", "DirectoryPath", "SearchDirectory", "SearchPath", "file_path", "url"]
      : ["command", "cmd", "CommandLine", "file_path", "target_file", "path", "Path", "target_directory", "DirectoryPath", "pattern", "Pattern", "url", "query", "Query", "queries", "prompt", "Prompt", "message", "Message", "text", "reason", "title", "Role", "to", "Recipient", "recipient"];
  let target = "";
  for (const name of keys) {
    const v = a[name];
    const s = typeof v === "string" ? v : Array.isArray(v) ? v.filter((p): p is string => typeof p === "string").join(" ") : null;
    if (s === null) continue;
    const isCmd = name === "command" || name === "cmd" || name === "CommandLine";
    const isPath = name === "file_path" || name === "target_file" || name === "path" || name === "Path" || name === "target_directory" || name === "DirectoryPath" || name === "SearchDirectory" || name === "SearchPath";
    const raw = isCmd ? summaryCommand(s) : isPath ? cleanPath(s) : s;
    const line = firstLine(raw);
    target = kind === "read" || kind === "edit" ? (line.split(/[/\\]/).filter(Boolean).pop() ?? line) : line;
    break;
  }
  const tname = toolName(unwrappedTool);
  if (!target && unwrappedTool.startsWith("File ")) {
    const p = cleanPath(unwrappedTool.slice(5).trim());
    target = p.split(/[/\\]/).filter(Boolean).pop() ?? p;
  } else if (!target && kind === "command" && !["Bash", "bash", "run_command", "run_terminal_command", "exec", "exec_command", "shell", "local_shell"].includes(tname)) {
    target = firstLine(summaryCommand(tname));
  }
  return `${kind === "other" ? tname : verb(kind)} ${target}`.trim();
}

/// Milliseconds since the epoch of an RFC 3339 time; null for anything else.
export function epochMs(at: string): number | null {
  if (at.length < 19 || at[4] !== "-" || at[10] !== "T") return null;
  const num = (a: number, b: number) => {
    const s = at.slice(a, b);
    return /^[+-]?\d+$/.test(s) ? Number(s) : null;
  };
  const [y0, m, d, hh, mm, ss] = [num(0, 4), num(5, 7), num(8, 10), num(11, 13), num(14, 16), num(17, 19)];
  if ([y0, m, d, hh, mm, ss].some((v) => v === null)) return null;
  const fracMatch = at.slice(19).startsWith(".") ? /^\d*/.exec(at.slice(20))![0] : "";
  const ms = fracMatch === "" ? 0 : Number(`0.${fracMatch}`) * 1000;
  const y = m! <= 2 ? y0! - 1 : y0!;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.trunc((153 * (m! > 2 ? m! - 3 : m! + 9) + 2) / 5) + d! - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return (((days * 24 + hh!) * 60 + mm!) * 60 + ss!) * 1000 + ms;
}
