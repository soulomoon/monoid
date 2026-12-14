// The station's MCP endpoint: streamable HTTP, JSON responses only. Every request carries the
// session's bearer token; tools run on behalf of that session. This takes a request's method, authorization and body,
// and gives its status and body; the HTTP wiring is the server's.
import { log } from "../ops/log.ts";
import type { Traces } from "../mesh/traces.ts";
import { mountDisplayName, mountOf, parseMount } from "./mcp-mounts.ts";

/// The tools that reach out of the station, refused while it is in no workspace (`gated`): what posts or sends to
/// people (chat_post, into still.fail chats and Slack, with its files), slack_api (as the workspace's Slack bot) and
/// job_start, and the peer stations' tools (peer_forward too). The rest only read the station's own records, record the turn's state
/// (chat_state) or stop something (job_stop), and stay open.
export const OUTWARD = ["chat_post", "slack_api", "job_start", "station_list", "station_task", "station_file", "station_rescue", "peer_forward", "project_manage"];

/// What a refused outward call says.
export const UNBOUND_REFUSAL =
  "Refused: this station is not in a still.fail workspace right now (it was removed from it, or has not joined one), so it does not post to chats or Slack, call Slack, or start jobs. Nothing was sent. Stop here and do not retry: when the station is back in its workspace, the interrupted work resumes and you can post then.";

/// A tool result's parts (MCP's content): text, image, audio, embedded resource, or resource link.
export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: Record<string, unknown> }
  | { type: "resource_link"; uri: string; name?: string; description?: string; mimeType?: string };
export type ToolReply = { content: Content[]; isError?: boolean };

export type Tool = {
  name: string;
  description: string;
  inputSchema: unknown;
  /// True for dynamically registered tools (such as station-managed third-party MCP tools) that reach outside the station
  /// and must be refused while the station is unbound from its workspace.
  outward?: boolean;
  /// Effective external/session MCP server name (e.g. `"winnow"`, `"a1b2c3_winnow"`, `"cft"`) when mounted under
  /// `/mcp/x/<server>` for runtimes that isolate each external server into its own MCP server (`sf-<server>`).
  mcpServer?: string;
  /// Bare sanitized tool name within `mcpServer` (without `<server>__` prefix) exposed on `/mcp/x/<server>`.
  mcpTool?: string;
  /// The text the agent sees; a thrown error's message comes back as a tool error.
  run(session: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  /// What the agent sees when it is more than text (a screenshot, or passthrough MCP content): called instead of `run` where there is one.
  content?(session: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolReply>;
  /// Whether this call, which succeeded and answered `said`, ended the session's turn: nothing is left for its model to
  /// read, so a runtime that can stop there (`Listing.ended`) makes no further request.
  endsTurn?(session: string, args: Record<string, unknown>, said: string): boolean;
};

export type Reply = { status: number; body?: unknown };

/// A tool as tools/list declares it; `_meta` only where its session's runtime reads one (`Listing.loaded`).
export type Declared = { name: string; description: string; inputSchema: unknown; _meta?: Readonly<Record<string, unknown>> };
const declared = (t: Tool): Declared => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });
/// What a tool's declaration weighs: its bytes as JSON, as a runtime that budgets its tools measures them closely enough.
export const weight = (t: Tool) => Buffer.byteLength(JSON.stringify(declared(t)));

/// Declared first, whatever the budget: what every turn needs (posting, ending it, reading the chat) and the work
/// sent elsewhere.
export const CORE = ["chat_post", "chat_state", "chat_history", "chat_read", "job_start", "job_log", "job_list", "job_stop", "station_task", "station_file", "skill_read"];
const CORE_SET: ReadonlySet<string> = new Set(CORE);

/// Declared next when a runtime budgets its tools (`fitted`), in this order, before sorting the remaining tools by size:
/// everyday discovery (first, so `agy` can find workspace skills omitted from `.agent/skills` without an extra
/// station_tool round-trip), collaboration, and session/device tools.
export const PRIORITY = [
  "search", "chat_list", "chat_create", "session_send", "chat_configure", "chat_archive", "session_history",
  "station_list", "device_list", "device_use", "browser", "screen", "secret_list", "secret_use", "secret_run",
];
const PRIORITY_SET: ReadonlySet<string> = new Set(PRIORITY);

/// Superseded tools kept callable for sessions begun before they were retired, but omitted from tools/list and
/// station_tool so new sessions pay nothing for them (device_list/device_use replace adb_devices/phone_use; persistent
/// system cards replace secret_reask; station_move replaces station_retire).
export const HIDDEN = ["adb_devices", "phone_use", "secret_reask", "station_retire"];
const HIDDEN_SET: ReadonlySet<string> = new Set(HIDDEN);

/// What every turn calls: an agent's answer reaches people only through chat_post, and a turn ends with it or chat_state.
export const EVERY_TURN = ["chat_post", "chat_state"];
const EVERY_TURN_SET: ReadonlySet<string> = new Set(EVERY_TURN);

/// By which a session speaks or acts in chats as itself: it posts, ends its turn, writes to another chat's agent, opens
/// a chat, leaves one, archives or configures one. They are for the session's own agent alone (the user, 2026-11-14: 「subagent
/// 不应该能自己发消息」): one it started hands its result back to it and says nothing itself. The endpoint cannot hold
/// that: a subagent's call comes with its session's token, as its parent's does, so each runtime's driver keeps its
/// subagents from these (agents/claude.ts `SILENT_SUBAGENTS`). Not OUTWARD, which is where a call lands whoever makes
/// it: a subagent starts a job or a task as its parent would, and chat_state lands nowhere outside the station.
/// A new tool is sorted into these or out of them in test/speaks.test.ts.
export const SPEAKS = ["chat_post", "chat_state", "session_send", "chat_create", "chat_leave", "chat_archive", "chat_configure", "project_manage"];
/// The tools for still.fail's own chats that a host-isolated session (comma/cmft.ts `hostIsolated`) is neither
/// declared nor let call: posting, a chat's title, project and settings, and leaving or archiving a chat contradict the
/// contract its owner gives it (it answers only through the owner's MCP tools). It keeps chat_state (how its turns
/// end), chat_create and session_send (the owner's contract names the workspace's own chats) and the rest. Pion
/// `speaks.pion` `host_chat_tools` is the same list.
export const HOST_CHAT_TOOLS = ["chat_post", "chat_configure", "project_manage", "chat_leave", "chat_archive"];
export const HOST_CHAT_TOOL_SET: ReadonlySet<string> = new Set(HOST_CHAT_TOOLS);

/// The one that speaks only where its method writes (a post, an edit, a reaction, a direct message, as the session's
/// Slack bot): its own agent's alone as those above are, while a subagent reads Slack as its parent does, so a driver
/// keeps its subagents from the writes and lets the rest through.
export const SPEAKS_WRITING = "slack_api";
/// The Slack methods that write, each a method or the start of some: they land in a thread, so the threads rule
/// applies to them (sessions/conversations.ts `slackApi`), and they are what a subagent is kept from. One list for
/// both: what is added here for the one holds for the other.
export const SLACK_WRITES = [
  "chat.postMessage",
  "chat.postEphemeral",
  "chat.scheduleMessage",
  "chat.update",
  "chat.delete",
  "chat.meMessage",
  "reactions.add",
  "reactions.remove",
  "pins.add",
  "pins.remove",
  "files.completeUploadExternal",
  "assistant.threads.",
];
export const isSlackWrite = (method: string) => SLACK_WRITES.some((w) => method.startsWith(w));
/// What a subagent is kept from in Slack: the writes, and a streamed message, which puts words in a thread as a post
/// does. Not among the writes: the threads rule finds a write's thread by the message it names, and a stream's later
/// calls name only the stream's own message, which the station keeps no row of.
export const SLACK_SPOKEN = [...SLACK_WRITES, "chat.startStream", "chat.appendStream", "chat.stopStream"];
export const speaksInSlack = (method: string) => SLACK_SPOKEN.some((w) => method.startsWith(w));

/// What a session's runtime needs of its list of tools; nothing said, the list is every tool as it is.
export type Listing = {
  /// How many bytes of tools it declares to its model, for one that drops those beyond (`fitted`).
  budget?: number;
  /// The `_meta` by which it declares a tool to its model from the first request, for one that otherwise keeps a
  /// server's tools back until its model searches for them: put on the EVERY_TURN tools alone, so that a turn does not
  /// begin with a search for what it must call, and the rest stay as cheap as that runtime made them.
  loaded?: Readonly<Record<string, unknown>>;
  /// The `_meta` of a tool result by which it ends its turn there, for a call that `endsTurn`.
  ended?: Readonly<Record<string, unknown>>;
};

/// The tool that reaches those a budget left undeclared.
export const INDIRECT = "station_tool";

/// The tools to declare within `budget` bytes, and the rest, reached through INDIRECT. A runtime that budgets its tools
/// drops the largest beyond it and gives the model no way to call them (Antigravity CLI 1.5.6 in ACP: chat_post,
/// the largest, went first, and a session could no longer post). So the list is fitted here, deterministically: the
/// CORE tools, then PRIORITY tools in order, then the others from the lightest while they fit, and INDIRECT naming the
/// rest. HIDDEN tools are omitted from both lists. So many left over that INDIRECT naming them would not fit (a large
/// third-party MCP server's, hosted by the station: 120 tools listed 41 KB to Antigravity CLI, past what it keeps, and
/// would push chat_post out of its pool again, FB-66), the CORE tools and the PRIORITY ones that fit beside the
/// smallest INDIRECT are declared, and INDIRECT takes the fullest of its forms that fits in what is left (`room`).
/// Bytes a tool adds to `indirectTool(left)`'s `full` JSON form (excluding inter-entry separators):
/// the JSON-encoded content of `"${t.name}: ${firstSentence(t.description)}"` inside `description`
/// (without its surrounding quotes: `- 2`), plus the JSON-encoded `t.name` inside `enum`.
const indirectEntryBytes = (t: Tool): number =>
  Buffer.byteLength(JSON.stringify(`${t.name}: ${firstSentence(t.description)}`)) - 2 + Buffer.byteLength(JSON.stringify(t.name));

export function fitted(tools: readonly Tool[], budget: number): { declared: Tool[]; indirect: Tool[]; room: number } {
  const visible = tools.filter((t) => !HIDDEN_SET.has(t.name));
  const weights = new Map<Tool, number>();
  const byName = new Map<string, Tool[]>();
  for (const t of visible) {
    weights.set(t, weight(t));
    let bucket = byName.get(t.name);
    if (!bucket) {
      bucket = [];
      byName.set(t.name, bucket);
    }
    bucket.push(t);
  }
  const core = CORE.flatMap((name) => byName.get(name) ?? []);
  const priority = PRIORITY.flatMap((name) => (CORE_SET.has(name) ? [] : (byName.get(name) ?? [])));
  const rest = visible
    .filter((t) => !CORE_SET.has(t.name) && !PRIORITY_SET.has(t.name))
    .sort((a, b) => weights.get(a)! - weights.get(b)! || (a.name < b.name ? -1 : 1));
  const queue = [...priority, ...rest];
  const queueEntryBytes = queue.map(indirectEntryBytes);
  // `weight(indirectTool(left))` for non-empty `left` of length k equals:
  //   baseEmpty + sum_{t in left} indirectEntryBytes(t) + (k - 1) * 3
  // because joining k lines with `\n` adds `2 * (k - 1)` JSON-escaped bytes (`\n` -> `\\n`)
  // and joining k enum entries with `,` adds `1 * (k - 1)` bytes.
  const baseEmpty = queue.length === 0 ? 0 : weight(indirectTool([]));
  const coreWeight = core.reduce((n, t) => n + weights.get(t)!, 0);
  const out = [...core];
  let outWeight = coreWeight;
  const indirect: Tool[] = [];
  let leftCount = queue.length;
  let leftEntrySum = queueEntryBytes.reduce((n, b) => n + b, 0);
  for (let i = 0; i < queue.length; i++) {
    const t = queue[i]!;
    const tw = weights.get(t)!;
    const candLeftCount = leftCount - 1;
    const candLeftEntrySum = leftEntrySum - queueEntryBytes[i]!;
    const candIndWeight = candLeftCount === 0 ? 0 : baseEmpty + candLeftEntrySum + (candLeftCount - 1) * 3;
    if (outWeight + tw + candIndWeight <= budget) {
      out.push(t);
      outWeight += tw;
      leftCount = candLeftCount;
      leftEntrySum = candLeftEntrySum;
    } else {
      indirect.push(t);
    }
  }
  const finalIndWeight = leftCount === 0 ? 0 : baseEmpty + leftEntrySum + (leftCount - 1) * 3;
  if (outWeight + finalIndWeight <= budget) {
    const outSet = new Set(out);
    return { declared: visible.filter((t) => outSet.has(t)), indirect, room: budget - outWeight };
  }
  const least = weight(indirectTool(queue, 0));
  const kept = [...core];
  let keptWeight = coreWeight;
  const pushed: Tool[] = [];
  for (const t of priority) {
    const tw = weights.get(t)!;
    if (keptWeight + tw + least <= budget) {
      kept.push(t);
      pushed.push(t);
      keptWeight += tw;
    }
  }
  const keptSet = new Set(kept);
  let left = queue.filter((t) => !keptSet.has(t));
  // (`least` counted every tool behind INDIRECT: with fewer, its groups may name a longer ninth one, so the last kept go
  // back behind it until it fits; none, as a rule)
  while (pushed.length > 0 && left.length > 0 && keptWeight + weight(indirectTool(left, 0)) > budget) {
    const t = pushed.pop()!;
    keptSet.delete(t);
    keptWeight -= weights.get(t)!;
    left = queue.filter((x) => !keptSet.has(x));
  }
  return { declared: visible.filter((t) => keptSet.has(t)), indirect: left, room: budget - keptWeight };
}

/// The most of `groupsOf`'s groups named.
const GROUPS_NAMED = 8;

/// Who gives the tools `station_tool` names none of (`, including cft: 50, github: 40, ...`): each server by its
/// prefix (`<server>__<tool>`), the station's own as `station`, most first, then by name; the first `GROUPS_NAMED`.
/// A count alone told the model nothing of a server it had been given, which it then took for not mounted (Pion
/// `registry.pion` `groups_of`).
function groupsOf(rest: readonly Tool[]): string {
  const counts = new Map<string, number>();
  for (const t of rest) {
    const at = t.name.indexOf("__");
    const group = at > 0 ? t.name.slice(0, at) : "station";
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  if (counts.size === 0) return "";
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const named = sorted.slice(0, GROUPS_NAMED).map(([g, n]) => `${g}: ${n}`).join(", ");
  return `, including ${named}${sorted.length > GROUPS_NAMED ? ", ..." : ""}`;
}

/// The tool that calls one left undeclared by name: given only `name`, it answers that tool's description and
/// parameters; given `arguments` too, it runs it (the endpoint runs it as it runs any call, refusals included); given
/// no name, it lists them. Its fullest form that weighs at most `room` bytes: each named with its first sentence; each
/// named; none named, for it to list.
export function indirectTool(rest: readonly Tool[], room = Infinity): Tool {
  const run = async () => {
    throw new Error("station_tool is run by the endpoint");
  };
  const args = { type: "object", description: "The tool's arguments, as its parameters say." };
  const countOnly = (): Tool => ({
    name: INDIRECT,
    description: `Call a station tool not declared to you (${rest.length} of them${groupsOf(rest)}), by name. Call it with no name first to list them with what each does, then with only name to read one's description and parameters, then with name and arguments to run it.`,
    inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: args } },
    run,
  });
  if (room <= 0) return countOnly();
  const lines = rest.map((t) => `${t.name}: ${firstSentence(t.description)}`).join("\n");
  const full: Tool = {
    name: INDIRECT,
    description: `Call a station tool not declared to you, by name. First call it with only name to read that tool's description and parameters, then with name and arguments to run it. The tools:\n${lines}`,
    inputSchema: { type: "object", properties: { name: { type: "string", enum: rest.map((t) => t.name) }, arguments: args }, required: ["name"] },
    run,
  };
  if (room === Infinity || weight(full) <= room) return full;
  const named: Tool = {
    name: INDIRECT,
    description: `Call a station tool not declared to you, by name. Call it with no name to list them with what each does, with only name to read one's description and parameters, then with name and arguments to run it. The tools: ${rest.map((t) => t.name).join(", ")}`,
    inputSchema: { type: "object", properties: { name: { type: "string", enum: rest.map((t) => t.name) }, arguments: args } },
    run,
  };
  if (weight(named) <= room) return named;
  return countOnly();
}

/// A refusal of a tool called through INDIRECT, with the tool's parameters as its schema says them, descriptions left
/// out (Pion `mcp_server.pion` `with_parameters`).
export function withParameters(message: string, tool: Tool): string {
  return `${message}\n\n${tool.name} takes: ${JSON.stringify(undescribed(tool.inputSchema))}`;
}

/// A refusal's content (`Tool.content`'s) with the tool's parameters added to its first text, every item kept
/// (Pion `mcp_server.pion` `with_parameters`).
export function withParametersIn(content: readonly Content[], tool: Tool): Content[] {
  const at = content.findIndex((c) => c.type === "text");
  if (at < 0) return [...content, { type: "text", text: withParameters("", tool).trimStart() }];
  return content.map((c, i) => (i === at && c.type === "text" ? { ...c, text: withParameters(c.text, tool) } : c));
}

const undescribed = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(undescribed);
  if (schema === null || typeof schema !== "object") return schema;
  // (a description's text, never a parameter named description)
  return Object.fromEntries(Object.entries(schema).filter(([k, v]) => !(k === "description" && typeof v === "string")).map(([k, v]) => [k, undescribed(v)]));
};

const firstSentence = (text: string) => {
  const m = /^.*?[.:](?=\s|$)/s.exec(text);
  return (m ? m[0] : text).replace(/\s+/g, " ").slice(0, 160);
};

/// The arguments as the tool's schema types them now. A session whose tool list is older than a parameter (it is told to
/// pass new ones anyway) sends it untyped, as text: `done: "true"` (2026-11-03: phone_use {done: true} from such a
/// session was read as not given). A boolean or number parameter given as its text is read as the value it says.
export function typed(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  const properties = (schema as { properties?: Record<string, { type?: unknown }> } | null)?.properties;
  if (properties === undefined || properties === null) return args;
  let out: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    const type = properties[key]?.type;
    const t = value.trim();
    const read = type === "boolean" ? (t === "true" ? true : t === "false" ? false : undefined)
      : (type === "number" || type === "integer") && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
    if (read === undefined) continue;
    out ??= { ...args };
    out[key] = read;
  }
  return out ?? args;
}

export type McpScope = { kind: "all" } | { kind: "core" } | { kind: "server"; server: string };

const serverLocalName = (t: Tool, server: string): string => {
  if (t.mcpTool) return t.mcpTool;
  const prefix = `${server}__`;
  return t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name;
};

export type SessionToolsSnapshot = {
  tools: readonly Tool[];
  /// Server names mounted per-session (e.g. `"cft"`): any global tool prefixed `<name>__` is hidden for this session.
  shadowedServers?: ReadonlySet<string>;
  /// The station's own tools this session is neither declared nor let call (`HOST_CHAT_TOOLS` for a host-isolated one).
  withheld?: ReadonlySet<string>;
};

export class McpEndpoint {
  /// The tools as they are now: the agents' own and the station's parts' (parts.ts), which say theirs as they are made.
  private tools: () => readonly Tool[];
  /// A bearer token's session key.
  private resolve: (token: string) => string | undefined;
  /// Why the OUTWARD tools are refused now for a session, if they are.
  private gate?: (session: string) => string | undefined;
  /// What a session's runtime needs of its list, where it needs anything.
  private listing?: (session: string) => Listing | undefined;
  /// How many `tools/list` or `tools/call` requests each session's token made here (`heard`).
  private heardBy = new Map<string, number>();
  private traces?: () => Traces | null;
  private runtimeOf?: (session: string) => string | undefined;
  /// With `server`, those `/mcp/x/<server>` lists (each with `mcpServer` `server`).
  private dynamicTools?: (session: string, server?: string) => Promise<readonly Tool[]>;
  /// What a new Claude process mounts besides session servers (`ManagedMcp.mountsFor`); absent, the names of
  /// `dynamicTools`' servers.
  private dynamicMounts?: (session: string) => readonly string[];
  private resolveDynamicTool?: (session: string, name: string, server?: string) => Promise<Tool | undefined> | Tool | undefined;
  private sessionTools?: (session: string) => Promise<SessionToolsSnapshot> | SessionToolsSnapshot;
  /// The station's own tools a session is withheld, read at once (comma/cmft.ts `withheldFor`): `/mcp/core` needs
  /// nothing else of `sessionTools`, whose session servers' handshake it must not wait on.
  private withheldFor?: (session: string) => ReadonlySet<string> | undefined;

  constructor(
    resolve: (token: string) => string | undefined,
    tools: readonly Tool[] | (() => readonly Tool[]),
    gate?: (session: string) => string | undefined,
    listing?: (session: string) => Listing | undefined,
    options?: {
      traces?: () => Traces | null;
      runtimeOf?: (session: string) => string | undefined;
      dynamicTools?: (session: string, server?: string) => Promise<readonly Tool[]>;
      dynamicMounts?: (session: string) => readonly string[];
      resolveDynamicTool?: (session: string, name: string, server?: string) => Promise<Tool | undefined> | Tool | undefined;
      sessionTools?: (session: string) => Promise<SessionToolsSnapshot> | SessionToolsSnapshot;
      withheldFor?: (session: string) => ReadonlySet<string> | undefined;
    },
  ) {
    this.tools = typeof tools === "function" ? tools : () => tools;
    this.resolve = resolve;
    this.gate = gate;
    this.listing = listing;
    this.traces = options?.traces;
    this.runtimeOf = options?.runtimeOf;
    this.dynamicTools = options?.dynamicTools;
    this.dynamicMounts = options?.dynamicMounts;
    this.resolveDynamicTool = options?.resolveDynamicTool;
    this.sessionTools = options?.sessionTools;
    this.withheldFor = options?.withheldFor;
  }

  /// Installs or clears the per-session isolated MCP tool provider (e.g. CMFT v2 `session_mcp`) and what it withholds.
  setSessionTools(
    provider: ((session: string) => Promise<SessionToolsSnapshot> | SessionToolsSnapshot) | undefined,
    withheldFor?: (session: string) => ReadonlySet<string> | undefined,
  ): void {
    this.sessionTools = provider;
    this.withheldFor = provider === undefined ? undefined : withheldFor;
  }

  /// What `/mcp/core` reads of a session's own tools: only what it is withheld, at once where that is known apart.
  private async coreScoped(session: string): Promise<SessionToolsSnapshot> {
    if (this.withheldFor) {
      const withheld = this.withheldFor(session);
      return withheld === undefined ? { tools: [] } : { tools: [], withheld };
    }
    return { tools: [], withheld: (await this.readSessionTools(session)).withheld };
  }

  private async readSessionTools(session: string): Promise<SessionToolsSnapshot> {
    if (!this.sessionTools) return { tools: [] };
    try {
      return await this.sessionTools(session);
    } catch {
      return { tools: [] };
    }
  }

  private isShadowedGlobal(name: string, shadowed?: ReadonlySet<string>): boolean {
    if (!shadowed || shadowed.size === 0) return false;
    const sep = name.indexOf("__");
    return sep > 0 && shadowed.has(name.slice(0, sep));
  }

  private mergeTools(base: readonly Tool[], extra: readonly Tool[], scoped: SessionToolsSnapshot): Tool[] {
    const sessTools = scoped.tools;
    const shadowed = scoped.shadowedServers;
    const withheld = scoped.withheld;
    const sessNames = new Set(sessTools.map((t) => t.name));
    const keptBase = base.filter((t) => !sessNames.has(t.name) && !this.isShadowedGlobal(t.name, shadowed) && withheld?.has(t.name) !== true);
    const seen = new Set(keptBase.map((t) => t.name));
    for (const t of sessTools) seen.add(t.name);
    const keptExtra = extra.filter((t) => !seen.has(t.name) && !this.isShadowedGlobal(t.name, shadowed));
    return [...keptBase, ...sessTools, ...keptExtra];
  }

  /// The tools a session is declared: all of them, or those within its runtime's budget and INDIRECT for the rest;
  /// the EVERY_TURN ones with its runtime's `loaded`, whose bytes its budget counts. A runtime that needs nothing is
  /// declared them byte for byte as before there was any of this: some validate or weigh what they are given.
  private listed(session: string, extra: readonly Tool[] = [], scoped: SessionToolsSnapshot = { tools: [] }): Declared[] {
    return this.fit(session, this.mergeTools(this.tools(), extra, scoped)).tools;
  }

  /// `merged` as a session is declared them (`tools`), and those its budget left to INDIRECT alone (`indirect`; every
  /// one where its runtime has no budget): what `station_tool` with no name lists, so the two are each other's
  /// complement.
  private fit(session: string, merged: readonly Tool[]): { tools: Declared[]; indirect: Tool[] } {
    const visible = merged.filter((t) => !HIDDEN_SET.has(t.name));
    const { budget, loaded } = this.listing?.(session) ?? {};
    const say = (t: Tool): Declared => (loaded !== undefined && EVERY_TURN_SET.has(t.name) ? { ...declared(t), _meta: loaded } : declared(t));
    if (budget === undefined) return { tools: visible.map(say), indirect: visible.filter((t) => t.name !== INDIRECT) };
    const marks = loaded === undefined ? 0 : visible.reduce((n, t) => (EVERY_TURN_SET.has(t.name) ? n + Buffer.byteLength(JSON.stringify(say(t))) - weight(t) : n), 0);
    const { declared: fit, indirect, room } = fitted(visible, budget - marks);
    return { tools: (indirect.length === 0 ? fit : [...fit, indirectTool(indirect, room)]).map(say), indirect };
  }

  /// The station's own tools a session reaches at `/mcp/core`: none of a server's, none it is withheld.
  private async coreTools(session: string, scoped: SessionToolsSnapshot): Promise<Tool[]> {
    const extra = this.dynamicTools ? (await this.dynamicTools(session).catch(() => [])).filter((t) => !t.mcpServer) : [];
    return this.mergeTools(this.tools().filter((t) => !t.mcpServer), extra, { tools: [], withheld: scoped.withheld });
  }

  /// What a Claude process of `session` mounts besides `stillfail` (each `sf-<display>` -> `/mcp/x/<mount>`; snapshot
  /// backed, zero RPCs), sorted: its session servers (`<display>=<server>`, its display `mountDisplayName`'s), then the
  /// station's (`dynamicMounts`, `ManagedMcp.mountsFor`) but those whose display a session server shows. One source,
  /// each name shortened once. Without `dynamicMounts` (tests), the names of every server the tools give.
  async externalServersFor(session: string): Promise<string[]> {
    const [extra, scoped] = await Promise.all([
      this.dynamicTools && !this.dynamicMounts ? this.dynamicTools(session).catch(() => []) : Promise.resolve([]),
      this.readSessionTools(session),
    ]);
    const sessionServers = new Set<string>(scoped.shadowedServers ?? []);
    for (const t of scoped.tools) if (t.mcpServer) sessionServers.add(t.mcpServer);
    sessionServers.delete("");
    if (this.dynamicMounts) {
      const names = new Set<string>();
      const shown = new Set<string>();
      for (const s of sessionServers) {
        const display = mountDisplayName(s);
        shown.add(display);
        names.add(mountOf(display, s));
      }
      for (const m of this.dynamicMounts(session)) if (!shown.has(parseMount(m).display)) names.add(m);
      return [...names].sort();
    }
    const names = new Set<string>(sessionServers);
    for (const t of [...this.tools(), ...extra]) {
      if (!t.mcpServer || sessionServers.has(t.mcpServer)) continue;
      names.add(t.mcpServer);
    }
    return [...names].sort();
  }

  /// The session server a mount names (`<display>=<server>`, or a bare name of a process from before), if one is.
  private sessionServerOf(scoped: SessionToolsSnapshot, mount: string): string | undefined {
    const m = parseMount(mount);
    return m.station === undefined && scoped.shadowedServers?.has(m.server) ? m.server : undefined;
  }

  private async toolsForServer(session: string, server: string, scoped: SessionToolsSnapshot): Promise<Tool[]> {
    const own = this.sessionServerOf(scoped, server);
    if (own !== undefined) return scoped.tools.filter((t) => t.mcpServer === own);
    const extra = this.dynamicTools ? await this.dynamicTools(session, server).catch(() => []) : [];
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const t of [...scoped.tools, ...this.tools(), ...extra]) {
      if (t.mcpServer !== server || seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }

  /// How many `tools/list` or `tools/call` requests session `session`'s token made of the endpoint since the station
  /// started: a process opened while it stays the same never reached the station's tools (mb-actor.ts `toolsUnheard`).
  heard(session: string): number {
    return this.heardBy.get(session) ?? 0;
  }

  async handle(
    method: string,
    authorization: string | undefined,
    body: Buffer | string,
    signal?: AbortSignal,
    scope: McpScope = { kind: "all" },
  ): Promise<Reply> {
    if (method !== "POST") return { status: 405 };
    const token = (authorization ?? "").replace(/^(Bearer |bearer )/, "").trim();
    const session = token ? this.resolve(token) : undefined;
    if (!session) return { status: 401, body: { error: "unknown session token" } };
    let message: any;
    try {
      message = JSON.parse(body.toString());
    } catch {
      return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } } };
    }
    if (message === null || typeof message !== "object" || !("id" in message)) return { status: 202 }; // a notification
    const params = message.params ?? null;
    const reply = (rest: Record<string, unknown>): Reply => ({ status: 200, body: { jsonrpc: "2.0", id: message.id, ...rest } });
    switch (typeof message.method === "string" ? message.method : "") {
      case "initialize":
        return reply({
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: scope.kind === "server" ? `sf-${scope.server}` : "still.fail", version: "0.0.0" },
          },
        });
      case "ping":
        return reply({ result: {} });
      case "tools/list": {
        this.heardBy.set(session, this.heard(session) + 1);
        if (scope.kind === "core") {
          // (within its runtime's budget as `/mcp` is: Antigravity mounts it apart too, and some of its CLIs share one
          // pool of tools among every server)
          return reply({ result: { tools: this.fit(session, await this.coreTools(session, await this.coreScoped(session))).tools } });
        }
        if (scope.kind === "server") {
          const scoped = await this.readSessionTools(session);
          const serverTools = await this.toolsForServer(session, scope.server, scoped);
          const out: Declared[] = serverTools.map((t) => ({
            name: serverLocalName(t, scope.server),
            description: t.description,
            inputSchema: t.inputSchema,
          }));
          return reply({ result: { tools: out } });
        }
        const [extra, scoped] = await Promise.all([
          this.dynamicTools ? this.dynamicTools(session).catch(() => []) : Promise.resolve([]),
          this.readSessionTools(session),
        ]);
        return reply({ result: { tools: this.listed(session, extra, scoped) } });
      }
      case "tools/call": {
        this.heardBy.set(session, this.heard(session) + 1);
        let name = typeof params?.name === "string" ? params.name : "";
        let given = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
        const scoped = scope.kind === "core" ? await this.coreScoped(session) : await this.readSessionTools(session);
        // One left undeclared, called through INDIRECT: its description and parameters, or its run as any call's; no
        // name, the list of them (its declaration may name none, `indirectTool`).
        let reached: Tool | undefined;
        let tool: Tool | undefined;
        if (scope.kind === "server") {
          const full = `${scope.server}__${name}`;
          const own = this.sessionServerOf(scoped, scope.server);
          if (own !== undefined) {
            const sessServerTools = scoped.tools.filter((t) => t.mcpServer === own);
            tool = sessServerTools.find((t) => serverLocalName(t, own) === name || t.name === `${own}__${name}` || t.name === name);
          } else {
            const direct = [...scoped.tools, ...this.tools()].filter((t) => t.mcpServer === scope.server);
            tool = direct.find((t) => serverLocalName(t, scope.server) === name || t.name === full || t.name === name);
            if (!tool && this.resolveDynamicTool) {
              tool = await Promise.resolve(this.resolveDynamicTool(session, name, scope.server)).catch(() => undefined);
            }
            if (!tool && !this.resolveDynamicTool && this.dynamicTools) {
              const serverTools = await this.toolsForServer(session, scope.server, scoped);
              tool = serverTools.find((t) => serverLocalName(t, scope.server) === name || t.name === full || t.name === name);
            }
          }
          if (tool) name = tool.name;
        } else if (scope.kind === "core") {
          const extra = this.dynamicTools ? (await this.dynamicTools(session).catch(() => [])).filter((t) => !t.mcpServer) : [];
          const coreBase = this.tools().filter((t) => !t.mcpServer);
          if (name === INDIRECT && !coreBase.some((t) => t.name === INDIRECT)) {
            const merged = this.mergeTools(coreBase, extra, { tools: [], withheld: scoped.withheld });
            const all = merged.filter((t) => t.name !== INDIRECT);
            if (given.name === undefined || given.name === null || given.name === "") {
              // (those `tools/list` left undeclared alone: the station's own, never a server's)
              const lines = this.fit(session, merged).indirect.map((t) => `${t.name}: ${firstSentence(t.description)}`);
              return reply({ result: { content: [{ type: "text", text: lines.join("\n") }] } });
            }
            const named = typeof given.name === "string" ? all.find((t) => t.name === given.name) : undefined;
            if (!named) return reply({ result: { content: [{ type: "text", text: `No station tool ${JSON.stringify(given.name)}: call station_tool with no name to list them.` }], isError: true } });
            const args = given.arguments;
            if (args === undefined || args === null) return reply({ result: { content: [{ type: "text", text: JSON.stringify(declared(named)) }] } });
            if (typeof args !== "object" || Array.isArray(args)) return reply({ result: { content: [{ type: "text", text: "arguments must be an object." }], isError: true } });
            name = named.name;
            given = args;
            reached = named;
          }
          tool =
            reached ??
            (scoped.withheld?.has(name) === true ? undefined : coreBase.find((t) => t.name === name) ?? extra.find((t) => t.name === name));
        } else {
          if (name === INDIRECT && !this.tools().some((t) => t.name === INDIRECT)) {
            // (those a third-party MCP server of another station gives are listed and reached as the station's own)
            const extra = this.dynamicTools ? await this.dynamicTools(session).catch(() => []) : [];
            const all = this.mergeTools(this.tools(), extra, scoped).filter((t) => t.name !== INDIRECT);
            if (given.name === undefined || given.name === null || given.name === "") {
              const lines = all.filter((t) => !HIDDEN.includes(t.name)).map((t) => `${t.name}: ${firstSentence(t.description)}`);
              return reply({ result: { content: [{ type: "text", text: lines.join("\n") }] } });
            }
            let named = typeof given.name === "string" ? all.find((t) => t.name === given.name) : undefined;
            if (
              !named &&
              typeof given.name === "string" &&
              this.resolveDynamicTool &&
              given.name.includes("__") &&
              !this.isShadowedGlobal(given.name, scoped.shadowedServers) &&
              scoped.withheld?.has(given.name) !== true
            ) {
              named = await Promise.resolve(this.resolveDynamicTool(session, given.name)).catch(() => undefined);
            }
            if (!named) return reply({ result: { content: [{ type: "text", text: `No station tool ${JSON.stringify(given.name)}: call station_tool with no name to list them.` }], isError: true } });
            const args = given.arguments;
            if (args === undefined || args === null) return reply({ result: { content: [{ type: "text", text: JSON.stringify(declared(named)) }] } });
            if (typeof args !== "object" || Array.isArray(args)) return reply({ result: { content: [{ type: "text", text: "arguments must be an object." }], isError: true } });
            name = named.name;
            given = args;
            reached = named;
          }
          tool =
            reached ??
            scoped.tools.find((t) => t.name === name) ??
            (this.isShadowedGlobal(name, scoped.shadowedServers) || scoped.withheld?.has(name) === true ? undefined : this.tools().find((t) => t.name === name));
          if (!tool && name.includes("__") && !this.isShadowedGlobal(name, scoped.shadowedServers) && scoped.withheld?.has(name) !== true) {
            if (this.resolveDynamicTool) {
              tool = await Promise.resolve(this.resolveDynamicTool(session, name)).catch(() => undefined);
            } else if (this.dynamicTools) {
              const extra = await this.dynamicTools(session).catch(() => []);
              tool = extra.find((t) => t.name === name);
            }
          }
        }
        if (!tool) return reply({ error: { code: -32602, message: `unknown tool ${name}` } });
        if (OUTWARD.includes(name) || tool.outward === true) {
          const why = this.gate?.(session);
          if (why !== undefined) {
            log.warn("mcp", "outward tool refused: the station is in no workspace", { session, tool: name });
            return reply({ result: { content: [{ type: "text", text: why }], isError: true } });
          }
        }
        const args = typed(given, tool.inputSchema);
        const traces = this.traces?.() ?? null;
        const span = traces?.startRoot() ?? null;
        const toolAttrs = (errType?: string): [string, unknown][] => {
          const a: [string, unknown][] = [["stillfail.tool", name]];
          const rt = this.runtimeOf?.(session);
          if (rt) a.push(["stillfail.runtime", rt]);
          if (errType) a.push(["error.type", errType]);
          return a;
        };
        try {
          if (tool.content) {
            const { content, isError } = await tool.content(session, args, signal);
            if (span && traces) traces.endInternal(span, "mcp.tool", toolAttrs(isError ? "tool_error" : undefined), isError === true, { alwaysKeep: false, slowMs: 500 });
            const said = isError === true && reached !== undefined ? withParametersIn(content, reached) : content;
            return reply({ result: { content: said, ...(isError ? { isError: true } : {}) } });
          }
          const said = await tool.run(session, args, signal);
          if (span && traces) traces.endInternal(span, "mcp.tool", toolAttrs(), false, { alwaysKeep: false, slowMs: 500 });
          const ended = this.listing?.(session)?.ended;
          const stops = ended !== undefined && tool.endsTurn?.(session, args, said) === true;
          return reply({ result: { content: [{ type: "text", text: said }], ...(stops ? { _meta: ended } : {}) } });
        } catch (error) {
          if (span && traces) traces.endInternal(span, "mcp.tool", toolAttrs(signal?.aborted ? "aborted" : "error"), true, { alwaysKeep: false, slowMs: 500 });
          if (!signal?.aborted) log.warn("mcp", "tool call failed", { session, tool: name, error: (error as Error).message });
          // Reached through INDIRECT, its parameters were never declared: said with the refusal, so the next try is not
          // a guess (agents guessed 6 to 12 times).
          const said = reached !== undefined && !signal?.aborted ? withParameters((error as Error).message, reached) : (error as Error).message;
          return reply({ result: { content: [{ type: "text", text: said }], isError: true } });
        }
      }
      default:
        return reply({ error: { code: -32601, message: `method not found: ${message.method}` } });
    }
  }
}
