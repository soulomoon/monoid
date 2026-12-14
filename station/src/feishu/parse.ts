// What Feishu's events say, as the station takes them (「收到的内容」): someone's message in a chat or a
// topic, with its text and files, or an answer from a card's button or form.
import type { InboundFile } from "../sessions/chat.ts";

type Json = any;

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/// A message as Feishu gave it, before the station puts it in a thread.
export type FeishuMessage = {
  chat: string;
  /// The topic it is in (omt_…), or null: said in the chat itself.
  topic: string | null;
  /// The topic's first message, for replying in it.
  root: string | null;
  /// The message it replies to (quotes), or null.
  parent: string | null;
  id: string;
  user: string;
  text: string;
  /// A direct message, or one that @s the bot.
  addressed: boolean;
  /// The person asked for a new session (「新会话」, /new) with it.
  fresh: boolean;
  p2p: boolean;
  files: InboundFile[];
  /// When it was said (ms), as Feishu says.
  at: number;
  /// Sent by another bot/app (`sender_type` `"app"` from the OpenAPI, `"bot"` in live events).
  fromBot: boolean;
};

/// A card's button pressed, or its form sent.
export type CardAnswer = { chat: string; message: string; user: string; event: string; value: Json; form: Json | null };

/// A file the station fetches later: its message, its key and Feishu's kind of resource, in `url`.
export const resourceUrl = (message: string, key: string, type: "image" | "file") => `feishu:${type}:${message}:${key}`;
export function resourceOf(url: string): { message: string; key: string; type: "image" | "file" } | null {
  const m = /^feishu:(image|file):([^:]+):(.+)$/.exec(url);
  return m ? { type: m[1] as "image" | "file", message: m[2]!, key: m[3]! } : null;
}

const NEW_SESSION = /^(新会话|新对话|new session|\/new)$/i;

/// Whether a `sender_type` is a bot's: live `im.message.receive_v1` events say `"bot"`, the OpenAPI
/// (`GET /im/v1/messages`, replies) says `"app"`.
export const isBotSender = (senderType: string): boolean => senderType === "app" || senderType === "bot";

/// Formats one non-self mention so the agent sees both display name and its `<at id=…></at>` tag.
function mentionText(name: string, open: string, bot: string): string {
  if (open !== "" && open !== bot && open !== "all") {
    return name !== "" ? `@${name} (<at id=${open}></at>)` : `<at id=${open}></at>`;
  }
  return `@${name || open}`;
}

/// `@_user_1` and the like as `@name` (plus `<at id=…></at>` for other people/bots); whether the bot was among them.
function withMentions(said: string, mentions: Json[], bot: string): [string, boolean] {
  let addressed = false;
  let out = said;
  for (const m of mentions) {
    const key = text(m?.key);
    if (key === "") continue;
    const open = text(m?.id?.open_id);
    if (open !== "" && open === bot) addressed = true;
    out = out.split(key).join(mentionText(text(m?.name), open, bot));
  }
  return [out, addressed];
}

/// A rich text (`post`) as Markdown, its images and videos as files.
/// Its `at` elements carry the placeholder (`user_id: "@_user_1"`) in live events: the open_id is the outer
/// `mentions` entry of that `key`.
function postText(content: Json, message: string, bot: string, mentions: Json[]): [string, InboundFile[], boolean] {
  // Received posts are `{title, content}`; ones of other shapes keep a language level (`{zh_cn: {title, content}}`).
  const body = Array.isArray(content?.content) ? content : (Object.values(content ?? {}).find((v: Json) => Array.isArray(v?.content)) ?? {});
  const files: InboundFile[] = [];
  let addressed = false;
  const lines: string[] = [];
  const title = text(body?.title).trim();
  if (title !== "") lines.push(`**${title}**`);
  for (const paragraph of Array.isArray(body?.content) ? body.content : []) {
    let line = "";
    for (const el of Array.isArray(paragraph) ? paragraph : []) {
      const tag = text(el?.tag);
      const styles: string[] = Array.isArray(el?.style) ? el.style : [];
      if (tag === "text") {
        let t = text(el.text);
        if (styles.includes("bold")) t = `**${t}**`;
        if (styles.includes("italic")) t = `*${t}*`;
        if (styles.includes("lineThrough")) t = `~~${t}~~`;
        line += t;
      } else if (tag === "a") line += `[${text(el.text) || text(el.href)}](${text(el.href)})`;
      else if (tag === "at") {
        let id = text(el.user_id) || text(el.open_id);
        let name = text(el.user_name);
        const mention = id !== "" ? mentions.find((x: Json) => text(x?.key) === id) : undefined;
        if (mention !== undefined) {
          id = text(mention?.id?.open_id);
          if (name === "") name = text(mention?.name);
        }
        if (id !== "" && id === bot) addressed = true;
        line += mentionText(name, id, bot);
      } else if (tag === "img") {
        const key = text(el.image_key);
        if (key !== "") files.push({ id: key, name: `${key}.png`, size: 0, url: resourceUrl(message, key, "image") });
      } else if (tag === "media") {
        const key = text(el.file_key);
        const cover = text(el.image_key);
        if (key !== "") files.push({ id: key, name: text(el.file_name) || `${key}.mp4`, size: 0, url: resourceUrl(message, key, "file"), ...(cover !== "" ? { thumbUrl: resourceUrl(message, cover, "image") } : {}) });
      } else if (tag === "code_block") line += `\n\`\`\`${text(el.language).toLowerCase()}\n${text(el.text).replace(/\n$/, "")}\n\`\`\`\n`;
      else if (tag === "md") line += text(el.text);
      else if (tag === "emotion") line += `[${text(el.emoji_type)}]`;
      else if (tag === "hr") line += "\n---\n";
    }
    lines.push(line);
  }
  return [lines.join("\n").trim(), files, addressed];
}

/// An `im.message.receive_v1` event as a message (a person, or another app's bot), or null where it is none of the
/// station's (this bot's own messages). `bot`: this bot's open_id; `appId`: this app's cli_… id.
export function messageOf(event: Json, bot: string, appId = ""): FeishuMessage | null {
  const sender = event?.sender ?? null;
  const m = event?.message ?? null;
  const senderType = text(sender?.sender_type);
  const fromBot = isBotSender(senderType);
  if (senderType !== "user" && !fromBot) return null;
  const openId = text(sender?.sender_id?.open_id);
  const senderAppId = text(sender?.sender_id?.app_id);
  if (fromBot) {
    if ((bot !== "" && openId === bot) || (appId !== "" && (senderAppId === appId || openId === appId))) return null;
    // Fail closed unless the sender's id can be told from this bot's: a live event names a bot by open_id alone, so
    // with this bot's open_id not yet known its own echo would pass as a peer's (and the reverse for an app_id).
    const canCheckOpen = bot !== "" && openId !== "";
    const canCheckApp = appId !== "" && senderAppId !== "";
    if (!canCheckOpen && !canCheckApp) return null;
  }
  const user = fromBot ? (openId || senderAppId) : openId;
  const id = text(m?.message_id);
  const chat = text(m?.chat_id);
  if (user === "" || id === "" || chat === "") return null;
  let content: Json = {};
  try {
    content = JSON.parse(text(m?.content) || "{}");
  } catch {}
  const kind = text(m?.message_type);
  const mentions: Json[] = Array.isArray(m?.mentions) ? m.mentions : [];
  const files: InboundFile[] = [];
  let said = "";
  let addressed = false;
  if (kind === "text") [said, addressed] = withMentions(text(content?.text), mentions, bot);
  else if (kind === "post") {
    const [t, f, a] = postText(content, id, bot, mentions);
    said = t;
    files.push(...f);
    addressed = a || mentions.some((x) => text(x?.id?.open_id) === bot);
  } else if (kind === "image") {
    const key = text(content?.image_key);
    if (key !== "") files.push({ id: key, name: `${key}.png`, size: 0, url: resourceUrl(id, key, "image") });
  } else if (kind === "file" || kind === "audio" || kind === "media") {
    const key = text(content?.file_key);
    const cover = kind === "media" ? text(content?.image_key) : "";
    const fallback = kind === "audio" ? `${key}.opus` : kind === "media" ? `${key}.mp4` : key;
    if (key !== "") files.push({ id: key, name: text(content?.file_name) || fallback, size: 0, url: resourceUrl(id, key, "file"), ...(cover !== "" ? { thumbUrl: resourceUrl(id, cover, "image") } : {}) });
  } else said = `[${kind || "message"}]`;
  if (kind !== "text" && kind !== "post") addressed = mentions.some((x) => text(x?.id?.open_id) === bot);
  const p2p = text(m?.chat_type) === "p2p";
  // What it says besides its mentions (a bot's name may have spaces: its placeholder is what is taken out).
  const raw = kind === "text" ? text(content?.text) : said;
  const bare = mentions
    .reduce((t: string, x: Json) => t.split(text(x?.key) || "\u0000").join(""), raw)
    .replace(/\(<at id=[^>]+><\/at>\)/g, "")
    .replace(/<at id=[^>]+><\/at>/g, "")
    .replace(/@\S+/g, "")
    .trim();
  const fresh = !fromBot && (addressed || p2p) && NEW_SESSION.test(bare);
  const topic = text(m?.thread_id);
  return {
    chat,
    topic: topic === "" ? null : topic,
    root: text(m?.root_id) || null,
    parent: text(m?.parent_id) || null,
    id,
    user,
    text: said,
    addressed: addressed || p2p,
    fresh,
    p2p,
    files,
    at: Number(text(m?.create_time)) || 0,
    fromBot,
  };
}

/// A message as the OpenAPI lists it (`GET /im/v1/messages`) in the shape its event has: what `messageOf` reads.
export function listedAsEvent(item: Json): Json {
  const sender = item?.sender ?? {};
  const senderType = text(sender.sender_type);
  const isApp = isBotSender(senderType);
  const sid = text(sender.id);
  const idType = text(sender.id_type);
  const senderId = isApp && (idType === "app_id" || sid.startsWith("cli_")) ? { app_id: sid } : { open_id: sid };
  return {
    sender: { sender_type: isApp ? senderType : "user", sender_id: senderId },
    message: {
      ...item,
      content: item?.body?.content,
      message_type: item?.msg_type,
      mentions: (Array.isArray(item?.mentions) ? item.mentions : []).map((x: Json) => ({ key: x?.key, name: x?.name, id: typeof x?.id === "string" ? { open_id: x.id } : x?.id })),
    },
  };
}

/// A `card.action.trigger` event: who answered which card.
export function cardAnswerOf(event: Json, eventId: string): CardAnswer | null {
  const user = text(event?.operator?.open_id);
  const chat = text(event?.context?.open_chat_id);
  const message = text(event?.context?.open_message_id);
  if (user === "" || chat === "") return null;
  const value = event?.action?.value ?? null;
  const form = event?.action?.form_value ?? null;
  return { chat, message, user, event: eventId, value, form };
}
