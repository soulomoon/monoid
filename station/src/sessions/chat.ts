// What the station needs from a chat platform (the Rust station's chat/mod.rs): Slack is one, the station's own chat
// (./internal.ts) another. The hub routes what a surface says to sessions, and posts what agents write through it.
import type { CardEnd } from "../connects/card-ends.ts";
import type { BotIdentity } from "../connects/connections.ts";
import type { Attachment } from "../store/store.ts";
import { tr, stationLang } from "../ops/i18n.ts";

export type Json = any;

/// A multi-session connect's session for one thread.
export const sessionKey = (connect: string, channel: string, threadTs: string) => `${connect}:${channel}:${threadTs}`;

/// `replyTo`: a message of the conversation the post answers under, in its thread (Feishu: the agent's `reply_to`);
/// a surface that has no such threads posts where the conversation is.
export type ThreadRef = { channel: string; threadTs: string; replyTo?: string };

/// What a station's own words in a thread (sessions/actor.ts `notice`, the hub's and the connects' ⚠️ words, its link
/// to a new session, what it says of a relay, a chat opened or a copy that failed) end with as they are
/// posted, and nothing an agent posts does (tools/chat.ts strips it): an invisible separator (U+2063). A station that
/// sees one come back through another bot's connect, from a bot of the workspace's stations, takes it as no person's
/// message (hub.ts `stationNotice`): it wakes nothing and brings no chat back. What it cannot tell: a notice edited by
/// hand, or a platform that drops the character.
export const NOTICE_MARK = "\u2063";
export const markNotice = (text: string) => (text.endsWith(NOTICE_MARK) ? text : `${text}${NOTICE_MARK}`);
export const isNotice = (text: string) => text.trimEnd().endsWith(NOTICE_MARK);

/// Checks whether a message text carries the stable proposal ID marker embedded by `renderProposalText`
/// (either `#proposal=<encoded-id>` on a still.fail link or `[#<id>]` in plain-text fallback).
export function hasProposalMarker(text: string, proposalId: string): boolean {
  if (proposalId === "") return false;
  return text.includes(`#proposal=${encodeURIComponent(proposalId)}`) || text.includes(`[#${proposalId}]`);
}

/// Matches a station notice body against `findNoticeInHistory` options (supports both V2 `proposalId` dual-marker
/// matching and V1 `marker` — extracting the proposal ID from `#proposal=<id>` or `[#<id>]` to match both encodings).
export function matchesProposalNotice(body: string, opts: { proposalId?: string; marker?: string }): boolean {
  if (typeof opts.proposalId === "string" && opts.proposalId !== "" && hasProposalMarker(body, opts.proposalId)) return true;
  if (typeof opts.marker === "string" && opts.marker !== "") {
    const linkMatch = /^#proposal=(.+)$/.exec(opts.marker);
    if (linkMatch) {
      try {
        const extracted = decodeURIComponent(linkMatch[1]!);
        if (extracted !== "" && hasProposalMarker(body, extracted)) return true;
      } catch {
        // Fall through to raw substring match.
      }
    }
    const plainMatch = /^\[#([^\]]+)\]$/.exec(opts.marker);
    if (plainMatch && plainMatch[1] !== "" && hasProposalMarker(body, plainMatch[1]!)) return true;
    if (body.includes(opts.marker)) return true;
  }
  return false;
}

export type InboundMessage = {
  channel: string;
  threadTs: string;
  ts: string;
  user: string;
  text: string;
  /// Mentions the bot or is a direct message: may start a session. Other thread replies only continue one.
  addressed: boolean;
  /// Files shared with it, fetched (`download`) into the uploads of a session of its thread when it is recorded.
  files?: InboundFile[];
  /// The model it was sent to (Slack's `/sf`): a session it starts runs it instead of its connect's.
  model?: ModelChoice;
  /// The message it replies to by quoting it (Feishu's 回复), by its platform id: brought in with it (`quoted`) where
  /// the conversation does not have it.
  quoted?: string;
  /// True when the sender is a bot/app on the external platform (e.g. a third-party Slack bot or another workspace's
  /// still.fail connected bot).
  fromBot?: boolean;
};

/// A model a person picks for a new chat on a platform: its runtime, and its model (null: the runtime's default).
export type ModelChoice = { runtime: string; model: string | null };

/// A file shared with a message, as the platform holds it. `url`: where its bytes are; null where the platform keeps
/// them back (a file over a free workspace's limit, a deleted one). `thumbUrl`: platform-hosted thumbnail or video
/// poster URL (when the platform provides one separately from the original file); `width`/`height`: intrinsic pixels.
export type InboundFile = {
  id: string;
  name: string;
  size: number;
  url: string | null;
  thumbUrl?: string | null;
  width?: number | null;
  height?: number | null;
};

/// What a platform tells the station: a new message, an edit, or a request to stop a bot's current turn (deletes are not
/// taken: the station keeps what was said).
export type ChatEvent =
  | { type: "message"; message: InboundMessage }
  /// This connect's own bot station notice (`NOTICE_MARK`), used solely for in-flight proposal echo reconciliation
  /// without entering `heard()`, `knownPerson()`, or agent delivery.
  | { type: "ownNotice"; message: InboundMessage }
  | { type: "changed"; channel: string; threadTs: string; ts: string; text: string }
  | { type: "stop"; channel: string; threadTs: string; ts: string; localAt?: number | null }
  /// A login card's field answered (Slack): what its page gave (a code), for the login the card at `ts` is of. Never a
  /// message of the thread: the code goes to the login's command alone. Throws what refused it, said to that person.
  | { type: "loginCode"; channel: string; threadTs: string; ts: string; user: string; code: string };

/// A channel or group a bot is in. `kind`: a Slack channel (a new thread in it); a Feishu topic group (a new topic); a
/// Feishu group (the group's conversation, taken over:「会话怎么分」); a group connect's space (a new topic of its own).
export type Place = { id: string; name: string; kind: "channel" | "topics" | "group" | "space"; private?: boolean };

/// A person in a place, as they are mentioned there (`id`, as `mention` takes it): the name people know them by, the
/// other one they go by where it differs (`aka`: Slack's full name beside the display name), their picture.
export type Member = { id: string; name: string; aka?: string; picture?: string };

export type ChatMessage ={ ts: string; user: string; text: string; fromBot: boolean; files?: InboundFile[] };

/// `picture`: their profile picture's address, where the platform gives one; "" when it gives none, absent when looked up
/// before pictures were kept. `bot`: true when the platform marks this user as a bot/app account.
export type Person = { name: string; email: string; picture?: string; bot?: boolean };

/// A platform's event; it must finish keeping it before it resolves: the platform is acknowledged only after.
export type Handler = (event: ChatEvent) => Promise<void>;

export interface ChatSurface {
  /// The bot's own user id, once started.
  botUserId(): string;
  /// The bot's own app/bot id (e.g. Slack's `B…` bot_id), once started; empty where it has none.
  botId?(): string;
  /// The bot's name on the platform (what people there call the agent), once started; empty where it has none.
  botName?(): string;
  /// Who its bot is and where (connects/connections.ts), once started: absent where it has none (the station's chats).
  identity?(): BotIdentity | null;
  /// Its platform as people know it: "slack", "feishu", or "lark" (Feishu on larksuite.com).
  platform?(): string;
  /// How someone is mentioned there; absent: Slack's `<@ID>`.
  mention?(user: string): string;
  /// The platform workspace (Slack team id) once started; threads are named by it.
  workspace(): string | null;
  /// Starts receiving.
  start?(handler: Handler): Promise<void>;
  /// Posts a message into the thread as written (Markdown, which Slack and Feishu draw too) and gives
  /// the posted message's ts. `files` are attachments already copied into the session's uploads; surfaces that cannot
  /// carry files refuse them. `card`: the question it asks (an options or text card, chat_post's), where `cards` says
  /// the platform shows them.
  post(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<string>;
  /// Whether a failed `post` is one the platform can never take (a chat that is gone, a bot kicked): the hub passes an
  /// update whose notice fails so, where it keeps one that may go later. Absent: no post fails so.
  undeliverable?(error: unknown): boolean;
  /// The answer cards it shows (options and text; Slack's and Feishu's buttons and fields): absent, none but the
  /// station's chats.
  cards?: boolean;
  /// Whether it shows a login card whose page gives a code with a field for that code (Slack), answered as a
  /// `loginCode` event; absent, none but the station's chats.
  loginCards?: boolean;
  /// A card it showed stopped waiting other than by a press of its own button (connects/card-ends.ts): its message
  /// (`ts` the post's, as `post` gave it, and its words) changed to say so, with nothing left to press. Best effort.
  cardEnded?(thread: ThreadRef, ts: string, text: string, card: Json, end: CardEnd): Promise<void>;
  /// How a new session's link is said as it starts (null: it is not said: Feishu's status card has it); absent: Slack's
  /// `<url|label>`.
  sessionLink?(url: string, label: string): string | null;
  /// Comma-managed memory for a Comma Task thread on this surface, or null when not managed by Comma.
  taskMemory?(threadTs: string): { mode: "comma"; content: string } | null;
  /// A shared file's bytes, as the bot may read them; throws where it may not (a Slack app without files:read).
  download?(file: InboundFile): Promise<Uint8Array>;
  /// The files of an `api` answer.
  answerFiles?(answer: Json): InboundFile[];
  /// A person's display name, or null if unknown.
  userName?(user: string): Promise<string | null>;
  /// How a person is told apart in their name's parentheses instead of their id (Telegram's `@username`), or null.
  userHandle?(user: string): Promise<string | null>;
  /// Says in the thread what the agent working for it is doing ("" when it is done), best effort, never waited on.
  /// `messageTs`: the message that started the work; `page`: the session's page in still.fail, where there is one.
  working?(thread: ThreadRef, messageTs: string | null, status: string, page?: string | null): void;
  /// Says in the thread where it stands as the agent's turn ended (`kind` done or need, with the turn's words, or left:
  /// the agent no longer follows it, chat_leave), under its last message, as still.fail's chat says it at its end; null
  /// takes back what was said (the turn ended otherwise). It goes by itself as the agent works again. Best effort,
  /// never waited on.
  standsAt?(thread: ThreadRef, stands: { kind: "done" | "need" | "left"; words: string | null } | null): void;
  /// Calls the platform's API as the bot (Slack's Web API): what the agent reaches through slack_api.
  api?(method: string, params: Record<string, Json>): Promise<Json>;
  /// A person's email, where the platform shares it.
  userEmail?(user: string): Promise<string | null>;
  /// The person there with this email (their id, as `mention` takes it), where the platform says; null when none is or
  /// it may not be asked.
  userOf?(email: string): Promise<string | null>;
  /// What is already known of a person, without waiting (unknown ones are fetched in the background).
  knownPerson?(user: string): Person | null;
  knownChannel?(channel: string): string | null;
  /// A channel's name without the #, where the platform says; null for direct messages.
  channelName?(channel: string): Promise<string | null>;
  /// Where the bot can start a conversation (a chat relayed there, sessions/relay.ts): the channels and groups it is in.
  places?(): Promise<Place[]>;
  /// Whether its bot may join a public channel itself (Slack's channels:join), as last said; read after `places`.
  joins?(): boolean;
  /// The public channels of its workspace its bot is not in, at most a couple of thousand.
  openPlaces?(): Promise<Place[]>;
  /// Its bot joins a public channel of its workspace.
  join?(channel: string): Promise<void>;
  /// The people in one of its places (bots left out), at most a couple of thousand: who a note relaying a chat there
  /// can mention.
  peopleIn?(channel: string): Promise<Member[]>;
  /// Starts a conversation in one of its places with `message`, as the station: the thread it is from now on. `title`:
  /// what the conversation is called where the platform names one (a group space's topic). `files` and `card`: as a
  /// post's, where the platform takes them in a conversation's first message (Feishu's: an agent's chat_post to a chat).
  begin?(channel: string, message: string, title?: string, files?: Attachment[], card?: Json | null): Promise<{ thread: ThreadRef; ts: string; joined?: boolean }>;
  /// Changes a message the bot posted to `message`, when it fits in one message; false, with nothing changed, when it
  /// does not.
  edit?(thread: ThreadRef, ts: string, message: string): Promise<boolean>;
  /// The thread a link to one of its messages names (a message's own, or the thread a reply is in); null for a link of
  /// another workspace, or none of its.
  threadOf?(link: string): ThreadRef | null;
  /// Where a thread opens in the platform's app, for people; null where it cannot say.
  permalink?(thread: ThreadRef): string | null;
  /// Messages in the thread strictly before `before`, oldest first, at most `limit`: what was said before the station
  /// joined a thread. Undefined where the platform cannot say (the station cannot join late there).
  history?(thread: ThreadRef, before: string, limit: number): Promise<ChatMessage[]> | undefined;
  /// Scans thread history natively (e.g. Slack `conversations.replies`, Feishu `im/v1/messages`, group `eventsAfter`)
  /// for a station notice matching `opts.proposalId` / `opts.marker`, scanning at most `opts.maxPages` pages per call.
  findNoticeInHistory?(
    thread: ThreadRef,
    opts: { proposalId?: string; marker?: string; sinceSec: number; cursor: string | null; maxPages: number },
  ): Promise<{ ts: string | null; cursor: string | null; done: boolean }>;
  /// Remote capability flag: true when a remote connect's `findNoticeInHistory` supports V2 `proposalId` dual-marker matching.
  supportsFindNoticeV2?(): boolean;
  /// The message a reply quotes (`InboundMessage.quoted`), its words and files; null where it cannot be read or is a
  /// bot's (the agent's own answers are in its context already). Never throws.
  quoted?(thread: ThreadRef, ts: string): Promise<ChatMessage | null>;
  stop?(): Promise<void>;
}

/// `api` as a surface without one answers (chat/mod.rs's default).
export async function callApi(chat: ChatSurface, method: string, params: Record<string, Json>): Promise<Json> {
  if (!chat.api) throw new Error(`${method}: this conversation has no API`);
  return chat.api(method, params);
}

/// Splits text for Slack's message size, preferring paragraph, then line boundaries. Slack messages go out as the
/// agent wrote them: no converting, only splitting what is too long for one message.
/// Lengths are in characters (code points), as the Rust's.
export function splitForSlack(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = Array.from(text);
  while (rest.length > limit) {
    const window = rest.slice(0, Math.min(limit, rest.length - 1) + 1);
    const last = (needle: string): number | null => {
      for (let i = window.length - needle.length; i >= 0; i--) {
        if (window.slice(i, i + needle.length).join("") === needle) return i;
      }
      return null;
    };
    let cut = last("\n\n") ?? 0;
    if (cut < limit / 2) cut = last("\n") ?? 0;
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).join(""));
    let next = cut;
    while (rest[next] === "\n") next++;
    rest = rest.slice(next);
  }
  if (rest.length > 0 || chunks.length === 0) chunks.push(rest.join(""));
  return chunks;
}

/// A tool call in words for the status line, by the tool's name (Claude Code's or Codex's) (chat/status.rs
/// `tool_status`). Said in Slack by the station: in its own language.
export function toolStatus(tool: string): string {
  const lower = tool.toLowerCase();
  let name = lower;
  if (lower.startsWith("mcp__")) {
    const rest = lower.slice(5);
    const at = rest.indexOf("__");
    name = at >= 0 ? rest.slice(at + 2) : lower;
  }
  const starts = (prefixes: string[]) => prefixes.some((p) => name.startsWith(p));
  let key: string;
  if (starts(["read", "grep", "glob", "ls", "list", "view", "search_files", "stat"])) key = "station.status.readingFiles";
  else if (starts(["edit", "multiedit", "write", "apply_patch", "notebookedit", "delete", "copy"])) key = "station.status.editingFiles";
  else if (starts(["bash", "shell", "exec", "exec_command", "local_shell", "unified_exec", "run"])) key = "station.status.runningCommand";
  else if (starts(["websearch", "web_search", "search_query", "image_query"])) key = "station.status.searchingWeb";
  else if (starts(["webfetch", "fetch", "browse"])) key = "station.status.readingWeb";
  else if (starts(["task", "agent", "spawn"])) key = "station.status.delegating";
  else if (starts(["slack"])) key = "station.status.readingSlack";
  else if (starts(["chat_", "feishu"])) key = "station.status.readingChat";
  else if (starts(["todowrite", "update_plan", "plan"])) key = "station.status.planning";
  else key = "station.status.working";
  return tr(stationLang(), key);
}
