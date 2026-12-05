// The agents' tools for their conversations: chat_post, chat_state, chat_history,
// chat_leave, chat_list, chat_read, session_send, session_history, and chat_create (sessions/opened.ts), which came after the Rust.
// Names and parameters are the Rust station's; the descriptions say what a tool does and when, the details being the
// skills' (src/skills/), and are held under ceilings (test/tools-weight.test.ts). What they do is src/sessions/.
// chat_post still takes `options` beside `text` and kind need_decision, from before cards (sessions/args.ts), and
// declares neither: with them its schema was over what Codex keeps the parameter descriptions of.
import { NOTICE_MARK } from "../sessions/chat.ts";
import { RUNTIME_KINDS } from "../agents/runtime.ts";
import { chatHistory, chatLeave, chatPost, chatState, mayStage, nothingUnread, staged, target, unheld, NOT_POSTED } from "../sessions/conversations.ts";
import type { Hub } from "../sessions/hub.ts";
import { sessionSend } from "../sessions/messages.ts";
import { chatCreate } from "../sessions/opened.ts";
import { chatArchive } from "../sessions/chat-archive.ts";
import { chatConfigure } from "../sessions/chat-configure.ts";
import type { Args } from "../sessions/args.ts";
import { chatList, chatRead, elsewhere, linkedSession, readAfar, scopeOf, sessionHistory } from "../sessions/others.ts";
import { suggestArchive } from "../sessions/review.ts";
import { STILLFAIL_SURFACE } from "../store/store.ts";
import { sessionUsage } from "../read/usage.ts";
import type { UsageGroup } from "../store/usage.ts";
import type { Tool } from "./mcp.ts";
import { slackTools } from "./slack.ts";

export const CHAT_POST = {
  name: "chat_post",
  description:
    "Post a message to one of your conversations, in Markdown (Formatting in your instructions says what differs by platform). kind ends your turn with it; card carries what people answer by choosing or typing (skill stillfail-chats: cards, held posts). With only to and title it names the conversation, nothing posted or ended.",
  inputSchema: {
    "type": "object",
    "properties": {
      "to": {
        "type": "string",
        "description": "CHANNEL/THREAD_TS of the message you answer; or a Feishu chat_id (oc_…), open_id (ou_…) or email."
      },
      "send": {
        "type": "string",
        "description": "A held post's id (its chat_post answered it): sends it as written. Give only to, send and the turn's state."
      },
      "reply_to": {
        "type": "string",
        "description": "Feishu: a message ts to answer in its thread."
      },
      "withdraw": {
        "type": "string",
        "description": "The message ts of your own answer card to withdraw, once resolved or obsolete. With to alone: nothing sent, no turn ended."
      },
      "text": {
        "type": "string",
        "description": "The message, formatted for where it goes (posted as written). With a card: what it asks and the facts it turns on, answerable from this message alone."
      },
      "kind": {
        "type": "string",
        "enum": [
          "all_done",
          "need_human",
          "waiting"
        ],
        "description": "Omit for a progress update. all_done: nothing in the chat is left unfinished; give done. waiting: only your own work runs on and brings you back; give for, seconds, watch as in chat_state. need_human: a person has to give, do or decide something (a card you posted included); give need. A factual answer alone needs no follow-up question."
      },
      "need": {
        "type": "string",
        "description": "For need_human (required): what the person has to give, do or decide, in one sentence in their language (要 Stripe 的测试 key); to verify something, where, how and what to look at; work of yours still running, after the ask (选统计口径；CI 还在跑)."
      },
      "for": {
        "type": "string"
      },
      "seconds": {
        "type": "integer"
      },
      "watch": {
        "type": "boolean"
      },
      "about": {
        "type": "string",
        "description": "With kind: the ts of the message here the state is about (all_done: the result's; need_human: the one that asks, by default the card still waiting there, or this post's own). People's lists jump to it."
      },
      "done": {
        "type": "string",
        "description": "For all_done (required): why nothing in the chat is left, in their language: what was finished and where it landed or how it was confirmed, naming the evidence (已合进 main 82f108a5，测试版 1389 已发). Not just 做完了 or done: that is refused."
      },
      "files": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "Absolute paths of files on this machine to attach (up to 10, 50 MB each), shown below the text unless it places one by name (Formatting in your instructions)."
      },
      "title": {
        "type": "string",
        "description": "The conversation's name in still.fail lists (not Slack's): a few words on what it is about, in their language, at most 30 characters. Another only when the chat has moved to something else, not to reword it; never over a name people gave."
      },
      "card": {
        "type": "object",
        "description": "What people answer this message with, in the chat and in their 待处理: options, text (a value they type) or login (one the login tool started). It does not end your turn: end need_human. A newer card replaces the previous one. A person's next message closes it, a decision or not: ask again with a new card if still needed.",
        "properties": {
          "type": {
            "type": "string",
            "enum": [
              "options",
              "text",
              "login"
            ]
          },
          "login": {
            "type": "string",
            "description": "For a login card (required): the id the login tool's start answered."
          },
          "station": {
            "type": "string",
            "description": "For a login card on another station's login: that station's key."
          },
          "options": {
            "type": "array",
            "description": "For an options card (required): the answers (1 to 6).",
            "items": {
              "type": "object",
              "properties": {
                "label": {
                  "type": "string",
                  "description": "A short phrase that reads on its own, in their language (按今天累计, 先不改)."
                },
                "detail": {
                  "type": "string",
                  "description": "One line on what choosing it leads to."
                },
                "recommended": {
                  "type": "boolean",
                  "description": "The one you recommend (at most one); the card shows it last."
                },
                "action": {
                  "type": "string",
                  "enum": [
                    "reply",
                    "close"
                  ],
                  "description": "reply (default) sends you the chosen label. close ends this need_human with no message and without waking you (you are told the choice with what you are next handed): only where choosing it needs no further work (不需要部署)."
                }
              },
              "required": [
                "label"
              ],
              "additionalProperties": false
            }
          },
          "assignee": {
            "type": "string",
            "description": "The email of the person who must decide, from the conversation: the card is in their 待处理 alone. Always set it."
          },
          "placeholder": {
            "type": "string",
            "description": "For a text card: a hint shown in the empty field (sk_test_…)."
          }
        },
        "required": [
          "type"
        ],
        "additionalProperties": false
      }
    },
    "required": [
      "to"
    ],
    "additionalProperties": false
  },
};

export const CHAT_STATE = {
  name: "chat_state",
  description:
    "Record how this turn ends without posting another message (End every turn, in your instructions): all_done, need_human (about points to your visible question unless a card is pending: need alone is not shown in the chat) or waiting (only work you started that brings you back by itself, with nothing else left to do meanwhile; waiting on a person is need_human).",
  inputSchema: {
    "type": "object",
    "properties": {
      "kind": {
        "type": "string",
        "enum": [
          "all_done",
          "need_human",
          "waiting"
        ]
      },
      "need": {
        "type": "string",
        "description": "For need_human (required): as chat_post's need."
      },
      "about": {
        "type": "string",
        "description": "The ts of the message in your conversation the state is about (all_done: the result's; need_human: the one where you visibly ask what is still needed, required unless a card is pending; waiting: the one saying what you started)."
      },
      "done": {
        "type": "string",
        "description": "For all_done (required): as chat_post's done."
      },
      "seconds": {
        "type": "integer",
        "minimum": 10,
        "description": "For waiting: how long until the work brings you back; if nothing has by then, you are asked again (not with watch). A fallback only: something must watch the work. Where it truly cannot be watched, the shortest it could take. More than 3600 is taken as 3600."
      },
      "for": {
        "type": "string",
        "description": "For waiting (required): what you wait for, in a few words people read under your name, in their language (e.g. 安卓滑动测试在模拟器上跑完)."
      },
      "watch": {
        "type": "boolean",
        "description": "For waiting: true when all you wait on is your watch keeping on (job_start with watch): people see the chat as watching, and the clock does not ask you again. Left out when you wait on anything else, even with a watch running."
      }
    },
    "required": [
      "kind"
    ],
    "additionalProperties": false
  },
};

export const CHAT_LEAVE = {
  name: "chat_leave",
  description:
    "Stop following a Slack, Feishu or group thread you are in, when people there ask (stop watching, 别跟了): its messages stop reaching you until someone mentions you there again, which brings you back. Tell them so in the thread first. You can still read it with chat_history and post there.",
  inputSchema: {
    "type": "object",
    "properties": {
      "to": {
        "type": "string",
        "description": "CHANNEL/THREAD_TS: the thread to leave."
      }
    },
    "required": [
      "to"
    ],
    "additionalProperties": false
  },
};

export const CHAT_HISTORY = {
  name: "chat_history",
  description:
    "Read earlier messages of your conversation, oldest first, or download unfetched files.",
  inputSchema: {
    "type": "object",
    "properties": {
      "to": {
        "type": "string",
        "description": "CHANNEL/THREAD_TS of the conversation."
      },
      "before": {
        "type": "string",
        "description": "Only messages older than this ts."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 200,
        "description": "Default 30."
      },
      "fetch": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "Unfetched file ids to download locally."
      }
    },
    "required": [
      "to"
    ],
    "additionalProperties": false
  },
};

export const CHAT_LIST = {
  name: "chat_list",
  description:
    "List chats on this or another/all stations, latest first, with title, agents, project, last message and link. Filter by query/model/created_by/archived/project; paginate with offset; compact for bulk scans.",
  inputSchema: {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "Match title, last message or agents."
      },
      "model": {
        "type": "string",
        "description": "Match agent model."
      },
      "created_by": {
        "type": "string",
        "description": "Starter email or \"me\"."
      },
      "archived": {
        "type": "boolean",
        "description": "false: active; true: archived; omit: both."
      },
      "project": {
        "type": "string",
        "description": "Project name, or \"\" for unclassified."
      },
      "station": {
        "type": "string",
        "description": "Station name/id, \"all\", or omit for here."
      },
      "offset": {
        "type": "integer",
        "minimum": 0,
        "description": "Skip N chats (default 0)."
      },
      "compact": {
        "type": "boolean",
        "description": "One-line summary (limit up to 500)."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 500,
        "description": "Default 20 (max 100, or 500 if compact)."
      }
    },
    "additionalProperties": false
  },
};

export const CHAT_READ = {
  name: "chat_read",
  description:
    "Read the messages of any conversation, not only your own, oldest first: one on this station or, by its link, on another station of the workspace or one another workspace shares with this one.",
  inputSchema: {
    "type": "object",
    "properties": {
      "chat": {
        "type": "string",
        "description": "The chat: its link as people give it (…/chats/<key>, …/o/<workspace>/<station>/<key>), a thread address CHANNEL/THREAD_TS, or a session key (reads that session's chat)."
      },
      "before": {
        "type": "string",
        "description": "Only messages older than this message ts."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 200,
        "description": "Default 30."
      },
      "fetch": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "A chat on another station: its attachments to fetch here although large, by the paths listed there. Those up to 16 MB come by themselves, their paths replaced with where they are here."
      }
    },
    "required": [
      "chat"
    ],
    "additionalProperties": false
  },
};

export const SESSION_SEND = {
  name: "session_send",
  description:
    "Send a message to another session's agent: a chat on this station, on another station of the workspace, or one another workspace shares with this one to write to. Its agent takes it like any message, headed with a link to your chat, and it stays out of that chat's conversation. It answers you the same way, so to wait for the answer end your turn waiting. Use chat_post for your own conversations.",
  inputSchema: {
    "type": "object",
    "properties": {
      "to": {
        "type": "string",
        "description": "The other chat: its link (…/chats/<key>, …/o/<workspace>/<station>/<key>, the link a message from it is headed with), its session key, or a thread address CHANNEL/THREAD_TS on this station."
      },
      "text": {
        "type": "string",
        "description": "The message, standing on its own: what you need or found, with what the other agent needs to act on it. Markdown."
      },
      "files": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "Absolute local paths of files to attach (at most 10, each up to 50 MB): copied to that chat, and its agent gets their paths there."
      }
    },
    "required": [
      "to",
      "text"
    ],
    "additionalProperties": false
  },
};

export const CHAT_CREATE = {
  name: "chat_create",
  description:
    "Open a still.fail chat here or on another workspace station. For a specific model, pass runtime and model. for: me means you lead it (await with waiting); person gives it to your person. text starts it; session_send writes to it. Retry with the same key. See skills stillfail-chats and stillfail-leading.",
  inputSchema: {
    "type": "object",
    "properties": {
      "for": {
        "type": "string",
        "enum": ["me", "person"],
        "description": "me: you lead it; person: your person's."
      },
      "key": {
        "type": "string",
        "description": "Your name for it: the same key again gives the same chat."
      },
      "text": {
        "type": "string",
        "description": "The first message, standing on its own: what its agent is to do and what it needs to do it (it does not see your chat). Markdown."
      },
      "title": {
        "type": "string",
        "description": "The chat's name, in their language (up to 120 characters). Its agent names it when left out."
      },
      "station": {
        "type": "string",
        "description": "Another station of the workspace to open it on, by its name or id. Left out: this station."
      },
      "runtime": {
        "type": "string",
        "enum": RUNTIME_KINDS,
        "description": "Its agent's runtime (dsh: DeepSeek Harness, grok: Grok Build, cursor: Cursor, devin: Devin, hermes: Hermes Agent, agy: Antigravity CLI, pi: Pi, copilot: GitHub Copilot, kiro: Kiro, codebuddy: CodeBuddy). With a model and no runtime: the opener's runtime."
      },
      "model": {
        "type": "string",
        "description": "Full model ID (e.g. gpt-6.2-astra). If omitted, the station picks the person's clearly most-used model, limited to runtime if given."
      },
      "effort": {
        "type": "string",
        "description": "Its agent's reasoning effort. Default: the one that person has opened most chats with on that runtime and model there lately, else its model's."
      },
      "speed": {
        "type": "string",
        "enum": ["standard", "fast", "ultrafast"],
        "description": "Overrides fast. Ultrafast needs a supported Codex model and eligible ChatGPT plan."
      },
      "fast": {
        "type": "boolean",
        "description": "Fast mode."
      },
      "context": {
        "type": "integer",
        "description": "The most context it runs with, in tokens."
      },
      "preset": {
        "type": "string",
        "description": "One of this station's presets, by name or id, taken as it is (skill stillfail-chats). Left out: none."
      },
      "files": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "Absolute local paths of files to attach to the first message (at most 10, each up to 50 MB): copied to that chat, and its agent gets their paths there."
      }
    },
    "required": [
      "for",
      "key",
      "text"
    ],
    "additionalProperties": false
  },
};

export const CHAT_ARCHIVE = {
  name: "chat_archive",
  description: "Archive another still.fail chat on this station or another station of your workspace. As when a person archives it in the app, its own session goes with it: its running turn can finish, and its jobs and services stop. The chat and its messages remain, but its workspace files may later be cleaned up. Calling again on an already manually archived chat leaves it as it was.",
  inputSchema: {
    type: "object",
    properties: {
      chat: { type: "string", description: "Another chat's link, or its thread address or session key on this station; chat_list finds them." },
    },
    required: ["chat"],
    additionalProperties: false,
  },
};

export const CHAT_CONFIGURE = {
  name: "chat_configure",
  description:
    "Read or change a session's runtime, model, effort, speed, context, preset, ownership (for), or project/tags, on this station or another workspace station. Omit change fields to inspect; omit chat (or \"self\") for your own. Model/for changes apply next turn and post a notice; project/tags are silent. Skill stillfail-chats says more.",
  inputSchema: {
    type: "object",
    properties: {
      chat: { type: "string", description: "Target chat: its link (…/chats/<key>, …/o/…/<key>), session key, or local thread address CHANNEL/THREAD_TS. Omit or \"self\" for this session." },
      runtime: { type: "string", enum: RUNTIME_KINDS, description: "New runtime. Default: current, or inferred from model." },
      model: { type: "string", description: "New model id (e.g. gemini-4-neon, claude-opus-5-5), or empty string for the runtime's default." },
      effort: { type: "string", description: "New reasoning effort, or empty string for the model's default." },
      speed: { type: "string", enum: ["standard", "fast", "ultrafast"], description: "Generation speed." },
      fast: { type: "boolean", description: "Fast mode." },
      context: { type: "integer", minimum: 0, description: "Max context tokens (0 resets to the model's full window)." },
      preset: { type: "string", description: "Apply a preset's model config from this station by name or id (cannot combine with runtime/model/effort/speed/fast/context)." },
      repick: { type: "boolean", description: "Hand account selection back to the station and repick now." },
      for: { type: "string", enum: ["me", "person"], description: "Change ownership: \"me\" to lead this chat as your sub-chat, \"person\" to hand it back to people." },
      project: { type: "string", description: "Set chat project name (\"\" for unclassified). Silent; cannot combine with model/for changes." },
      tags: { type: "array", items: { type: "string" }, description: "Replace chat tags (max 3)." },
      tags_add: { type: "array", items: { type: "string" }, description: "Add tags (max 3 total)." },
      tags_remove: { type: "array", items: { type: "string" }, description: "Remove tags." },
    },
    additionalProperties: false,
  },
};

export const SESSION_HISTORY = {
  name: "session_history",
  description:
    "Read a session's execution history, as the pages show it: what its agent thought, the tools it called and what they returned, numbered #0 onwards. The latest entries unless before is given. A session on another station of the workspace is read by its chat's link.",
  inputSchema: {
    "type": "object",
    "properties": {
      "chat": {
        "type": "string",
        "description": "Whose: a session key, a chat's link (…/chats/<key>, …/o/…/<key>, or an execution history link with ?history=<key>&entry=<n>, which shows the entries around n), or a thread address CHANNEL/THREAD_TS with one agent."
      },
      "before": {
        "type": "integer",
        "minimum": 0,
        "description": "Only entries before #before (the reply says where older ones start)."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 200,
        "description": "Default 40."
      },
      "max_chars": {
        "type": "integer",
        "minimum": 100,
        "maximum": 4000,
        "description": "Each entry cut to this many characters. Default 1500."
      }
    },
    "required": [
      "chat"
    ],
    "additionalProperties": false
  },
};

/// A chat on another station, by its link: read there, in the session's workspace (others.ts `readAfar`); null to read it
/// here.
function afar(hub: Hub, key: string, tool: "chat_read" | "session_history", args: Args): Promise<string> | null {
  const station = typeof args.chat === "string" ? elsewhere(hub, key, args.chat) : null;
  if (station !== null) return readAfar(hub, key, station, tool, args);
  // (a chat handed from here to another station is read where it is now: replica/handover.ts)
  const ref = typeof args.chat === "string" ? (linkedSession(args.chat)?.[0] ?? args.chat.trim()) : "";
  const moved = ref === "" ? null : hub.store.handedTo(ref);
  return moved === null ? null : readAfar(hub, key, moved.station, tool, { ...args, chat: ref });
}

/// Arguments agents often name otherwise, read as the declared name where that is left out (never declared, so the tool
/// lists keep their weight): session_send's `chat` for `to` and `message` for `text`, session_history's `session` for
/// `chat` (Pion `whole_agents.pion` `aliased_tool_args`).
export function aliased(args: Args, pairs: readonly (readonly [string, string])[]): Args {
  let out: Args | null = null;
  for (const [name, alias] of pairs) {
    if (args[name] !== undefined || typeof args[alias] !== "string") continue;
    out ??= { ...args };
    out[name] = args[alias];
  }
  return out ?? args;
}
const SEND_ALIASES = [["to", "chat"], ["text", "message"]] as const;
const HISTORY_ALIASES = [["chat", "session"]] as const;

/// `run` with `args`' files (and with `links` its text's local links) in folders macOS protects copied first
/// (conversations.ts `staged`), the copies removed after.
function withStaged(hub: Hub, key: string, args: Args, links: boolean, run: (args: Args) => Promise<string>): Promise<string> {
  return stagedRun(hub, key, args, links, run);
}

function stagedRun(hub: Hub, key: string, args: Args, links: boolean, run: (args: Args) => Promise<string>): Promise<string> {
  // Nothing that could be in such a folder: as it was, not a moment later.
  if (!mayStage(hub, args, links)) return run(args);
  return (async () => {
    const { args: given, done } = await staged(hub, key, args, links);
    try {
      return await run(given);
    } finally {
      await done();
    }
  })();
}

/// The hub's tools, in the Rust station's order (slack_api, second, is slack.ts's).
export const SESSION_USAGE = {
  name: "session_usage",
  description:
    "This session's own model usage so far: tokens, calls and estimated cost in all and by the person each turn worked for. Read-only; costs are API list-price estimates, not a bill. How usage is attributed: skill stillfail-chats.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

/// What `session_usage` says of the calls behind it: estimated at the models' API list prices, never what was paid.
export const USAGE_ESTIMATE =
  "cost: estimated at the models' API list prices (a Fast call twice its model's), not a bill; a subscription account pays none of it per call. unpricedCalls: calls of a model with no list price, counted in tokens only. person \"system:auto\": automated / unattended turns no person's message started (a job ending, a watch or notice waking the chat, another agent's letter), never put on whoever spoke last.";

/// Session `key`'s usage (`session_usage`): its calls in all and by whom each turn worked for (`person`; null: no one's
/// turn, a background one before any person wrote), as the usage page counts them. Only this session's.
export function sessionUsageOf(hub: Hub, key: string): string {
  const byPerson = new Map<string | null, UsageGroup[]>();
  for (const g of hub.store.usageOfSessionByPerson(key)) byPerson.set(g.person, [...(byPerson.get(g.person) ?? []), g]);
  const people = [...byPerson].map(([person, groups]) => ({ person, ...sessionUsage(groups) })).sort((a, b) => b.cost - a.cost || b.modelCalls - a.modelCalls);
  return JSON.stringify({ session: key, total: sessionUsage(hub.store.usageOfSession(key)), byPerson: people, note: USAGE_ESTIMATE });
}

export function chatTools(hub: Hub): Tool[] {
  return [
    {
      ...CHAT_POST,
      run: async (key, given) => {
        // (what an agent says never ends as a station's notice does: chat.ts NOTICE_MARK)
        const args = typeof given.text === "string" && given.text.includes(NOTICE_MARK) ? { ...given, text: given.text.replaceAll(NOTICE_MARK, "") } : given;
        // Its files and local links in a folder macOS protects copied first, never touched on the station's thread
        // (conversations.ts `staged`); links only where they become attachments (still.fail chats).
        let stillfail = false;
        try {
          stillfail = target(hub, key, args.to).thread.surface === STILLFAIL_SURFACE;
        } catch {}
        // A held post sent by its id is staged again, as it was written.
        const held = unheld(hub, key, args);
        const said = await withStaged(hub, key, held.args, stillfail, (a) => chatPost(hub, key, a, held));
        // A turn ended all_done (or final from before): whether the chat is finished is asked in the background.
        if ((args.kind === "all_done" || args.kind === "final") && !said.startsWith(NOT_POSTED)) suggestArchive(hub, key);
        return said;
      },
      endsTurn: (key, args, said) => typeof args.kind === "string" && !said.startsWith(NOT_POSTED) && nothingUnread(hub, key),
    },
    ...slackTools(hub),
    { ...CHAT_STATE, run: (key, args) => chatState(hub, key, args), endsTurn: (key) => nothingUnread(hub, key) },
    { ...CHAT_LEAVE, run: async (key, args) => chatLeave(hub, key, args) },
    { ...CHAT_HISTORY, run: (key, args) => chatHistory(hub, key, args) },
    { ...CHAT_LIST, run: async (key, args, signal) => chatList(hub, key, args, signal) },
    { ...CHAT_READ, run: (key, args) => afar(hub, key, "chat_read", args) ?? chatRead(hub, key, args, undefined, scopeOf(hub, key)) },
    { ...SESSION_SEND, run: (key, args) => withStaged(hub, key, aliased(args, SEND_ALIASES), false, (a) => sessionSend(hub, key, a)) },
    { ...CHAT_CREATE, run: (key, args) => withStaged(hub, key, args, false, (a) => chatCreate(hub, key, a)) },
    { ...CHAT_ARCHIVE, run: (key, args) => chatArchive(hub, key, args) },
    { ...CHAT_CONFIGURE, run: (key, args) => chatConfigure(hub, key, args) },
    { ...SESSION_HISTORY, run: async (key, given) => {
      const args = aliased(given, HISTORY_ALIASES);
      return afar(hub, key, "session_history", args) ?? sessionHistory(hub, args, scopeOf(hub, key));
    } },
    { ...SESSION_USAGE, run: async (key) => sessionUsageOf(hub, key) },
  ];
}
