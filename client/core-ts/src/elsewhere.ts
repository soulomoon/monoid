// What a chat's agents said in Slack and heard from it: what they sent there (chat_post to a Slack thread, slack_api
// chat.postMessage) and the Slack messages they were given. Read from their transcripts as the sync brings them and
// kept, as Markdown, in the account's database (`slack_said`, db/account.ts): a chat shows these among its messages, at
// the time they were said, without them being entries of the chat (shapes: ChatSentElsewhere), and without its
// transcripts being read again to find them.
import { callArgs, epochMs } from "./activity.ts";
import { parsePrompt } from "./history.ts";
import { sentHead } from "./sent-from.ts";
import * as format from "./format.ts";
import { isOwnChannel } from "./titles.ts";
import { hex, sha256, utf8 } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// Slack's mrkdwn as Markdown, outside code: links (`<url|label>`), *bold*, ~struck~, • lists, and the escaped
/// `&lt; &gt; &amp;`.
export function markdownOf(mrkdwn: string): string {
  return mrkdwn
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return part.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      return part
        .replace(/<((?:https?|mailto):[^|>\s]+)\|([^>]+)>/g, "[$2]($1)")
        .replace(/<((?:https?|mailto):[^|>\s]+)>/g, "<$1>")
        .replace(/^([ \t]*)• /gm, "$1- ")
        .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
        .replace(/(^|[^\w*])\*(?! )([^*\n]+?)\*(?![\w*])/gm, "$1**$2**")
        .replace(/(^|[^\w~])~(?! )([^~\n]+?)~(?![\w~])/gm, "$1~~$2~~")
        .replaceAll("&lt;", "\\<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    })
    .join("");
}

/// What a tool call sends to Slack, if anything: where to and its words.
export function sending(tool: string, call: string): { to: string; text: string } | null {
  const [name, a] = callArgs(tool, call);
  if (a === null) return null;
  if (name === "chat_post") {
    const to = typeof a.to === "string" ? a.to : null;
    const text = typeof a.text === "string" ? a.text : null;
    const split = to !== null ? format.splitThread(to) : null;
    if (to === null || text === null || text.trim() === "" || split === null) return null;
    if (isOwnChannel(split[0])) return null;
    return { to, text };
  }
  if (name === "slack_api" && (a.method === "chat.postMessage" || a.method === "chat.scheduleMessage")) {
    const p = a.params;
    const channel = typeof p?.channel === "string" ? p.channel : null;
    const text = typeof p?.text === "string" ? p.text : null;
    if (channel === null || text === null || text.trim() === "") return null;
    const thread = typeof p.thread_ts === "string" ? p.thread_ts : null;
    const to = thread !== null ? `${channel}/${thread}` : channel;
    return { to, text };
  }
  return null;
}

/// How a call's result went: failed (the tool's or Slack's `ok: false`), refused (the tool's own: it sent nothing, as
/// a chat_post to an address not of its session, `CHT/…` for `CHAT/…`), and the ts Slack gave a new message.
export function outcome(entry: J): { failed: boolean; refused: boolean; ts: string | null } {
  if (entry?.ok === false) return { failed: true, refused: true, ts: null };
  const text = typeof entry?.text === "string" ? entry.text : "";
  let v: J = null;
  try {
    v = JSON.parse(text);
  } catch {
    // Not Slack's answer (chat_post's own words): it went.
  }
  if (v === null || typeof v !== "object") return { failed: false, refused: false, ts: null };
  return { failed: v.ok === false, refused: false, ts: typeof v.ts === "string" ? v.ts : null };
}

/// One thing said in Slack, as kept: its transcript item (`k`: which of the item's messages), `out` when the agent sent
/// it (its call's id) or else a person's it was given (`user`, `who`: their Slack id and name), when, where (a Slack
/// thread's address, or a channel before a message's ts is known), its words as Markdown, whether it failed and whether
/// the tool refused it (`outcome`).
export type Said = {
  i: number; k: number; out: boolean; call: string | null; user: string | null; who: string | null; at: number; to: string;
  text: string; failed: boolean; refused: boolean; agentIdentity: J | null; bot: boolean;
};

/// Whether an inbound external chat message (`!out`) is from a bot/agent rather than a human user: either marked `bot`
/// by the station (`<message ... bot>`), or (for historical transcripts recorded before station `fromBot` tagging)
/// identified by a Slack bot ID (`B...`), `USLACKBOT`, a Comma `agent:` author, or a known bot user ID.
export function isExternalBot(user: string | null, bot: boolean, knownBots?: ReadonlySet<string>): boolean {
  if (bot) return true;
  if (user === null || user === "") return false;
  const id = user.startsWith("<@") && user.endsWith(">") && user.length > 3 ? user.slice(2, -1) : user;
  if (id === "USLACKBOT" || id.startsWith("agent:") || /^B[A-Z0-9]{6,}$/.test(id)) return true;
  return knownBots !== undefined && knownBots.has(id);
}

/// A file a person's Slack message came with, where the station keeps it (in the workspace of the session it was given
/// to), as the station lists it to the agent.
export type Heard = { name: string; path: string; size: number };

/// Deterministic, path-safe filename inside `<workspace>/uploads` for a deferred platform file `(id, name)`,
/// matching `station/src/store/schema.ts` `safeUploadName`.
function safeUploadName(id: string, name: string): string {
  const clean = (s: string) => Array.from(s).map((c) => (c === "\\" || c === "/" || c.codePointAt(0)! < 0x20 ? "_" : c)).join("");
  const stem = clean(id) || "file";
  const safeName = clean(name) || "attachment";
  const full = `${stem}-${safeName}`;
  if (utf8(full).length <= 200) return full;
  const dot = safeName.lastIndexOf(".");
  const ext = dot > 0 && utf8(safeName.slice(dot)).length <= 24 ? safeName.slice(dot) : "";
  const hashTag = hex(sha256(utf8(full))).slice(0, 12);
  const prefix = `${stem.slice(0, 48)}-${hashTag}`;
  const room = Math.max(0, 196 - utf8(prefix + ext).length);
  let cut = "";
  for (const ch of safeName.slice(0, dot > 0 ? dot : safeName.length)) {
    if (utf8(cut + ch).length > room) break;
    cut += ch;
  }
  return cut ? `${prefix}-${cut}${ext}` : `${prefix}${ext}`;
}

const UNFETCHED_HEAD = /^Unfetched files(?: \(call chat_history with to="[^"]+" and fetch=\["<id>"\] to download what you need\))?:$/;
const UNFETCHED_LINE = /^- id=(\S+) \((.+?)(?:, (\d+) bytes)?(?:, over 50 MB limit)?\)$/;

/// Strips a trailing `Unfetched files...:\n- id=...` block added by `station/src/agents/instructions.ts` `messageForAgent`.
function stripUnfetched(text: string): { text: string; files: Heard[] } {
  const at = text.lastIndexOf("Unfetched files");
  if (at < 0 || (at > 0 && !text.startsWith("\n\n", at - 2))) return { text, files: [] };
  const nl = text.indexOf("\n", at);
  if (nl < 0) return { text, files: [] };
  const head = text.slice(at, nl);
  if (!UNFETCHED_HEAD.test(head)) return { text, files: [] };
  const body = text.slice(nl + 1);
  if (body === "") return { text, files: [] };
  const files: Heard[] = [];
  for (const line of body.split("\n")) {
    const m = UNFETCHED_LINE.exec(line);
    if (!m) return { text, files: [] };
    const id = m[1]!;
    const name = m[2]!;
    const size = m[3] !== undefined ? Number(m[3]) : 0;
    files.push({ path: safeUploadName(id, name), name, size });
  }
  return { text: text.slice(0, Math.max(0, at - 2)), files };
}

/// Strips a trailing `Attached files:\n- /path (name, size bytes)` block added by `messageForAgent`.
function stripAttached(text: string): { text: string; files: Heard[] } {
  const at = text.lastIndexOf("Attached files:\n");
  if (at < 0 || (at > 0 && !text.startsWith("\n\n", at - 2))) return { text, files: [] };
  const files: Heard[] = [];
  for (const line of text.slice(at + "Attached files:\n".length).split("\n")) {
    const m = /^- (\/.+?) \((.+), (\d+) bytes\)$/.exec(line);
    if (!m) return { text, files: [] };
    files.push({ path: m[1]!, name: m[2]!, size: Number(m[3]) });
  }
  return { text: text.slice(0, Math.max(0, at - 2)), files };
}

/// A Slack message as given to an agent, its words and the files the station listed after them ("Attached files:" and/or
/// "Unfetched files...", station/src/agents/instructions.ts `messageForAgent`): those the chat draws as its files, not
/// as words.
export function heardFiles(text: string): { text: string; files: Heard[] } {
  const unfetched = stripUnfetched(text);
  const attached = stripAttached(unfetched.text);
  return { text: attached.text, files: [...attached.files, ...unfetched.files] };
}

/// Upper bound (exclusive) on valid epoch-millisecond timestamps kept in `slack_said.at` (year 2286; 10-digit Unix
/// seconds × 1000). Values outside `[0, MAX_SAID_AT)` came from treating an opaque large numeric message id (such as a
/// WeChat iLink 64-bit `message_id`) as Unix seconds.
export const MAX_SAID_AT = 10_000_000_000_000;

/// What a transcript item says of Slack: what the agent sends there or was given from there (`said`), or the result of
/// a call (`result`: its call's id, else none, then it is the item just before's).
export function readItem(i: number, e: J): { said: Said[] } | { result: { call: string | null; failed: boolean; refused: boolean; ts: string | null } } | null {
  if (e?.subagent === true) return null;
  const at = typeof e?.at === "string" ? (epochMs(e.at) ?? 0) : 0;
  if (e?.kind === "tool_call") {
    const s = sending(typeof e.tool === "string" ? e.tool : "", typeof e.text === "string" ? e.text : "");
    if (s === null) return null;
    const agentIdentity = e.agentIdentity !== null && typeof e.agentIdentity === "object" && !Array.isArray(e.agentIdentity) ? e.agentIdentity : null;
    return { said: [{ i, k: 0, out: true, call: typeof e.callId === "string" ? e.callId : null, user: null, who: null, at, to: s.to, text: markdownOf(s.text), failed: false, refused: false, agentIdentity, bot: false }] };
  }
  if (e?.kind === "tool_result") return { result: { call: typeof e.callId === "string" ? e.callId : null, ...outcome(e) } };
  if (e?.kind === "user" && typeof e.text === "string") {
    const said = parsePrompt(e.text)[0].flatMap((m, k): Said[] => {
      // Another chat's agent's letter (session_send) is given as if from the thread, but was never said in Slack; the
      // first message of a chat it opened (chat_create) was.
      const sent = m.agent ? sentHead(m.text) : null;
      if (!m.slack || m.text.trim() === "" || (sent !== null && !sent.opened)) return [];
      // When it was said in Slack (a Unix epoch ts in seconds, 2001–2286, not a small sequence number like group/Comma
      // or a large opaque id), else when the agent was given it: a Telegram or WeChat message's ts is its platform id,
      // no time (station instructions.ts `timeAttr`).
      const to = m.thread ?? "";
      const channel = to.split("/")[0]!;
      const ts = format.isTelegramChat(channel) || format.isWeixinChat(channel) ? NaN : Number(m.ts);
      // Preserve raw station file trailers (`Attached files:` / `Unfetched files...`) verbatim so Slack mrkdwn
      // transforms (e.g. `*` / `~` in filenames) never mangle attachment metadata.
      const split = heardFiles(m.text);
      const trailer = split.files.length > 0 ? m.text.slice(split.text.length) : "";
      const rendered = split.files.length > 0 ? `${markdownOf(split.text)}${trailer}` : markdownOf(m.text);
      return [{ i, k, out: false, call: null, user: m.user || null, who: m.name, at: Number.isFinite(ts) && ts < 10_000_000_000 && (ts >= 1_000_000_000 || (ts > 0 && at < 1_000_000_000_000)) ? Math.trunc(ts * 1000) : at, to, text: rendered, failed: false, refused: false, agentIdentity: null, bot: m.agent }];
    });
    return said.length > 0 ? { said } : null;
  }
  return null;
}
