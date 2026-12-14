// Telegram (a bot made with @BotFather) as a ChatSurface & Connection: HTTPS long polling of `getUpdates` in an Effect
// fiber (no webhook: nothing listens), a bot token in config.json, and only the Telegram users paired to the connect
// speak to it. An update is taken only once the hub has kept it, and only then is its offset kept (state.ts), so what
// the station was killed in the middle of comes again, and the hub's `(thread, ts)` drops it. Telegram gives a bot's
// updates to one reader: another reader's request ends this one's (409), and the polling then stops until a person
// reconnects it, as it does for a refused token.
import { stat } from "node:fs/promises";
import { Clock, Duration, Effect, Exit, FiberSet, Result, Scope } from "effect";
import type { BotIdentity, Connection, SocketStatus } from "../connects/connections.ts";
import { channelKey, personKey } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { type CardEnd, endedWords } from "../connects/card-ends.ts";
import { liveClock } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import type { Attachment } from "../store/store.ts";
import type { ChatEvent, Handler, InboundFile, ThreadRef } from "../sessions/chat.ts";
import { type FetchLike, MAX_DOWNLOAD_BYTES, MAX_UPLOAD_BYTES, TelegramApiError, TelegramClient, isPhoto } from "./client.ts";
import { escapeV2, fallbackChunks, markdownChunks } from "./markdown.ts";
import type { TailHow, TelegramState } from "./state.ts";

type Json = any;

const MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 300_000;
const MAX_SEND_WAIT_S = 30;

/// A send Telegram refused for good: the bot was blocked or kicked (403), or the chat or topic is gone or closed. It is
/// worded for people as it is thrown. Nothing sent there will ever go, so a notice that fails so is no reason to keep an
/// update (`TelegramSurface.undeliverable`).
export class TelegramUndeliverable extends Error {}
const UNDELIVERABLE_RE = /chat not found|bot was kicked|TOPIC_CLOSED|message thread not found|not enough rights/i;

/// Failures in a row before the status says so (the first ones are what a connection does).
const QUIET_FAILURES = 3;
const MAX_LABEL = 64;
const MAX_ANSWERED = 500;
const MAX_MISSES = 5;
export const MAX_USERS = 20;
const FILE_SCHEME = "tg-file:";

export type TelegramUser = { id: string; name: string; by?: string; at?: number };

/// A channel (`tg_<chat id>`) and its thread (the chat itself, or one of a forum's topics: `tg_<chat id>.t<topic>`).
export const channelOf = (chat: number | string) => `tg_${chat}`;
export const threadOf = (chat: number | string, topic: number | null) => (topic === null ? channelOf(chat) : `${channelOf(chat)}.t${topic}`);

/// A channel's Telegram chat id and a thread's topic (null: none, or not a Telegram address).
export function addressOf(channel: string, threadTs: string): { chat: number; topic: number | null } | null {
  if (!/^tg_-?[0-9]{1,20}$/.test(channel)) return null;
  const chat = Number(channel.slice(3));
  if (threadTs === channel) return { chat, topic: null };
  const rest = threadTs.startsWith(`${channel}.t`) ? threadTs.slice(channel.length + 2) : "";
  return /^[0-9]{1,12}$/.test(rest) ? { chat, topic: Number(rest) } : null;
}

/// What the polling does with a failed request: stop (a person's to put right), wait as Telegram asks, or back off.
export type PollAction = { kind: "halt"; why: "badToken" | "conflict" | "webhook" } | { kind: "wait"; ms: number } | { kind: "backoff" };

export function pollAction(error: unknown): PollAction {
  if (!(error instanceof TelegramApiError)) return { kind: "backoff" };
  if (error.status === 401 || error.status === 404) return { kind: "halt", why: "badToken" };
  if (error.status === 409) return { kind: "halt", why: /webhook/i.test(error.description) ? "webhook" : "conflict" };
  if (error.status === 429) return { kind: "wait", ms: Math.min(Math.max(error.retryAfter ?? 1, 1) * 1000, MAX_RETRY_AFTER_MS) };
  return { kind: "backoff" };
}

const nameOf = (from: Json): string => {
  const full = [from?.first_name, from?.last_name].filter((s) => typeof s === "string" && s !== "").join(" ");
  return full !== "" ? full : typeof from?.username === "string" && from.username !== "" ? `@${from.username}` : String(from?.id ?? "");
};

/// A user's Telegram username as `@name`, or "" when they have none.
const handleOf = (from: Json): string => (typeof from?.username === "string" && from.username !== "" ? `@${from.username}` : "");

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// Whether a group message is for the bot: it names it (@, or a command to it), or answers one of its messages.
function addressedTo(msg: Json, text: string, bot: { id: string; username: string }): boolean {
  const at = `@${bot.username}`.toLowerCase();
  for (const e of msg.entities ?? msg.caption_entities ?? []) {
    const said = text.slice(e.offset, e.offset + e.length).toLowerCase();
    if (e.type === "mention" && said === at) return true;
    if (e.type === "text_mention" && String(e.user?.id) === bot.id) return true;
    if (e.type === "bot_command" && said.endsWith(at)) return true;
  }
  return String(msg.reply_to_message?.from?.id) === bot.id;
}

function filesOf(msg: Json): InboundFile[] {
  const id = msg.message_id;
  const file = (f: Json, name: string, extra: Partial<InboundFile> = {}): InboundFile => {
    const size = typeof f.file_size === "number" ? f.file_size : 0;
    return { id: String(f.file_unique_id ?? f.file_id), name, size, url: size > MAX_DOWNLOAD_BYTES ? null : `${FILE_SCHEME}${f.file_id}`, ...extra };
  };
  const out: InboundFile[] = [];
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const best = msg.photo.reduce((a: Json, b: Json) => ((b.width ?? 0) * (b.height ?? 0) >= (a.width ?? 0) * (a.height ?? 0) ? b : a));
    out.push(file(best, `photo-${id}.jpg`, best.width && best.height ? { width: best.width, height: best.height } : {}));
  }
  if (msg.document) out.push(file(msg.document, msg.document.file_name || `file-${id}`));
  if (msg.video) out.push(file(msg.video, msg.video.file_name || `video-${id}.mp4`));
  if (msg.audio) out.push(file(msg.audio, msg.audio.file_name || `audio-${id}.mp3`));
  if (msg.voice) out.push(file(msg.voice, `voice-${id}.ogg`));
  return out;
}

/// What one update comes to. `ignore`: nothing (it is passed over, and its offset kept as any); `pair`: a person not
/// bound trying a pairing code (`code` null: none given); `event`: for the hub; `callback`: a card's button pressed.
export type Parsed =
  | { type: "ignore" }
  | { type: "pair"; code: string | null; user: { id: string; name: string }; chat: number }
  | { type: "event"; event: ChatEvent; user: { id: string; name: string }; title: string | null }
  | { type: "callback"; id: string; user: { id: string; name: string }; admitted: boolean; chat: number; message: number; channel: string; threadTs: string; data: string; label: string | null; text: string };

export function parseUpdate(update: Json, bot: { id: string; username: string }, users: ReadonlySet<string>): Parsed {
  if (update?.callback_query) return parseCallback(update.callback_query, users);
  const edited = update?.message === undefined && update?.edited_message !== undefined;
  const msg = update?.message ?? update?.edited_message;
  const from = msg?.from;
  if (!msg || !from || from.is_bot === true || msg.chat?.type === "channel") return { type: "ignore" };
  const user = { id: String(from.id), name: nameOf(from) };
  const raw: string = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
  const bound = users.has(user.id);
  const isPrivate = msg.chat.type === "private";
  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec(raw);
  if (isPrivate && !edited && !bound) {
    // Only a pairing code is heard from a person not bound: `/start CODE` (a deep link), or the code alone.
    if (start) return { type: "pair", code: start[1]?.toUpperCase() ?? null, user, chat: msg.chat.id };
    if (/^[2-9A-HJ-NP-Za-hj-np-z]{8}$/.test(raw.trim())) return { type: "pair", code: raw.trim().toUpperCase(), user, chat: msg.chat.id };
    return { type: "ignore" };
  }
  if (!bound) return { type: "ignore" };
  if (isPrivate && start) return { type: "ignore" };
  const channel = channelOf(msg.chat.id);
  const topic = msg.is_topic_message === true && typeof msg.message_thread_id === "number" ? msg.message_thread_id : null;
  const threadTs = threadOf(msg.chat.id, topic);
  const addressed = isPrivate || addressedTo(msg, raw, bot);
  const text = raw.replace(new RegExp(`@${escapeRe(bot.username)}(?![A-Za-z0-9_])`, "gi"), "").trim();
  const title = !isPrivate && typeof msg.chat.title === "string" && msg.chat.title !== "" ? msg.chat.title : null;
  const ts = String(msg.message_id);
  if (edited) {
    if (text === "") return { type: "ignore" };
    return { type: "event", event: { type: "changed", channel, threadTs, ts, text }, user, title };
  }
  const files = filesOf(msg);
  if (text === "" && files.length === 0) return { type: "ignore" };
  const replied = msg.reply_to_message;
  const quoted = replied && String(replied.from?.id) !== bot.id && !replied.forum_topic_created && replied.message_id !== topic ? String(replied.message_id) : undefined;
  return {
    type: "event",
    event: { type: "message", message: { channel, threadTs, ts, user: user.id, text, addressed, ...(files.length > 0 ? { files } : {}), ...(quoted !== undefined ? { quoted } : {}) } },
    user,
    title,
  };
}

function parseCallback(q: Json, users: ReadonlySet<string>): Parsed {
  const msg = q.message;
  const user = { id: String(q.from?.id), name: nameOf(q.from) };
  const data = typeof q.data === "string" ? q.data : "";
  if (!msg?.chat || typeof msg.message_id !== "number" || msg.date === 0) return { type: "ignore" };
  const topic = msg.is_topic_message === true && typeof msg.message_thread_id === "number" ? msg.message_thread_id : null;
  // The button's words are read from the card as it stands in the chat, so a card from before a restart answers too.
  const m = /^sf:(\d+)$/.exec(data);
  let label: string | null = null;
  for (const row of msg.reply_markup?.inline_keyboard ?? []) for (const b of row) if (b?.callback_data === data && typeof b.text === "string") label = b.text;
  if (label !== null && m && Array.from(label).length >= MAX_LABEL && label.endsWith("…")) {
    // (a long label is cut on its button, and whole on its numbered line)
    const line = String(msg.text ?? "").split("\n").map((l) => new RegExp(`^${Number(m[1]) + 1}\\. (.*?)(?: — .*)?$`).exec(l)?.[1]).find((l) => l !== undefined);
    if (line !== undefined && line.startsWith(label.slice(0, -1))) label = line;
  }
  return {
    type: "callback",
    id: String(q.id),
    user,
    admitted: users.has(user.id),
    chat: msg.chat.id,
    message: msg.message_id,
    channel: channelOf(msg.chat.id),
    threadTs: threadOf(msg.chat.id, topic),
    data,
    label: m ? label : null,
    text: typeof msg.text === "string" ? msg.text : "",
  };
}

const clip = (label: string) => {
  const chars = Array.from(label);
  return chars.length <= MAX_LABEL ? label : `${chars.slice(0, MAX_LABEL - 1).join("")}…`;
};

const optionsOf = (card: Json): Json[] => (Array.isArray(card?.options) ? card.options : []);

/// A card as the message and the keyboard it goes as. An options card: its words, a button for each option (the
/// recommended one last, as everywhere), `sf:<i>` its answer, and a numbered line for an option with a detail or a label
/// the button cuts. A text card: its words and what to do (a reply answers it). A login card: its page and code.
export function formatCard(message: string, card: Json | null | undefined, lang: Lang): { text: string; keyboard: Json | null } {
  const body = message.trim();
  const join = (...parts: string[]) => parts.filter((p) => p !== "").join("\n\n");
  if (card?.type === "options" && optionsOf(card).length > 0) {
    if (card.multiple === true) {
      const recTag = tr(lang, "station.card.recommended");
      const lines = optionsOf(card)
        .map((o, i) => {
          const label = String(o?.label ?? "");
          const rec = o?.recommended === true ? ` (${recTag})` : "";
          const detail = typeof o?.detail === "string" ? o.detail.trim() : "";
          return `${i + 1}. ${label}${rec}${detail !== "" ? ` — ${detail}` : ""}`;
        })
        .join("\n");
      return { text: join(body, lines, tr(lang, "station.telegram.replyMultiHint")), keyboard: null };
    }
    const options = optionsOf(card).map((o, i) => ({ i, label: String(o?.label ?? ""), detail: typeof o?.detail === "string" ? o.detail.trim() : "", recommended: o?.recommended === true }));
    const lines = printedLines(card);
    const ordered = [...options.filter((o) => !o.recommended), ...options.filter((o) => o.recommended)];
    return { text: join(body, lines), keyboard: { inline_keyboard: ordered.map((o) => [{ text: clip(o.label), callback_data: `sf:${o.i}` }]) } };
  }
  if (card?.type === "text") {
    const placeholder = typeof card.placeholder === "string" ? card.placeholder.trim() : "";
    return { text: join(body, `${tr(lang, "station.telegram.replyHint")}${placeholder !== "" ? ` · ${placeholder}` : ""}`), keyboard: null };
  }
  if (card?.type === "login") {
    const page = card.page && typeof card.page === "object" ? card.page : null;
    const pick = (a: unknown, b: unknown) => (typeof a === "string" && a.trim() !== "" ? a.trim() : typeof b === "string" ? b.trim() : "");
    const url = pick(page?.url, card.url);
    const code = pick(page?.code, card.code);
    const lines = [...(url !== "" ? [`Sign in: ${url}`] : []), ...(code !== "" ? [`Code: ${code}`] : [])];
    return { text: join(body, lines.length > 0 ? lines.join("\n") : "Complete sign-in in the still.fail app."), keyboard: null };
  }
  return { text: body, keyboard: null };
}

/// The numbered lines of the options a card's text prints beside its keyboard (the ones with a detail or a label too long
/// for its button), and of all of them, for where Telegram refuses the keyboard.
const optionLine = (card: Json, i: number): string => {
  const o = optionsOf(card)[i];
  const detail = typeof o?.detail === "string" ? o.detail.trim() : "";
  return `${i + 1}. ${String(o?.label ?? "")}${detail !== "" ? ` — ${detail}` : ""}`;
};
const isPrinted = (o: Json): boolean => (typeof o?.detail === "string" && o.detail.trim() !== "") || Array.from(String(o?.label ?? "")).length > MAX_LABEL;
const printedLines = (card: Json): string =>
  optionsOf(card)
    .map((o, i) => (isPrinted(o) ? optionLine(card, i) : ""))
    .filter((l) => l !== "")
    .join("\n");
const numberedOptions = (card: Json): { line: string; printed: boolean }[] => optionsOf(card).map((o, i) => ({ line: optionLine(card, i), printed: isPrinted(o) }));

export type TelegramSurfaceOptions = {
  connect: string;
  stateKey: string;
  token: string;
  botId: string;
  username: string;
  botName?: string | null;
  state: TelegramState;
  /// The Telegram users the connect admits, read afresh for each message (config.json's); none when it cannot be read.
  users: () => ReadonlySet<string>;
  /// A pairing code tried by `user`: whether it paired them. `live`: whether the connect has a code that is not expired.
  pairing?: { live(): boolean; redeem(code: string, user: { id: string; name: string }): Promise<boolean> };
  /// The station's name, as a pairing tells it.
  station?: () => string;
  book?: NameBook | null;
  client?: TelegramClient;
  fetch?: FetchLike;
  backoffMs?: number;
  clock?: Clock.Clock;
};

export class TelegramSurface implements Connection {
  readonly connect: string;
  readonly stateKey: string;
  readonly client: TelegramClient;
  private readonly botIdValue: string;
  private username: string;
  private botNameValue: string;
  private readonly state: TelegramState;
  private readonly users: () => ReadonlySet<string>;
  private readonly pairing: TelegramSurfaceOptions["pairing"];
  private readonly station: () => string;
  private readonly book: NameBook | null;
  private readonly backoffMs: number;
  private readonly clock: Clock.Clock;

  private me: BotIdentity;
  private status: SocketStatus = { connected: false, lastError: null };
  private listeners = new Set<() => void>();
  private scope: Scope.Closeable;
  private run: (effect: Effect.Effect<void, never>) => Promise<void>;
  private stopped = false;
  private polling = false;
  private handler: Handler | null = null;
  private pollAbort: AbortController | null = null;
  private outboundAbort = new AbortController();
  /// Cards answered (`<chat>:<message>`), the oldest let go once there are many.
  private answered = new Set<string>();
  /// Wrong pairing codes by Telegram user, while the connect has a code to guess.
  private misses = new Map<string, number>();
  /// What each person is called, as they last wrote, kept for the connection's lifetime (connects/surface.ts `names`):
  /// a message's sender is named to its agent before the names book has it written.
  private names = new Map<string, string>();
  /// Each person's `@username` as they last wrote it; a person who has none is dropped, so a removed username goes too.
  private handles = new Map<string, string>();

  constructor(options: TelegramSurfaceOptions) {
    if (options.token.trim() === "" || options.botId.trim() === "") throw new Error("telegram.botToken and telegram.botId are required");
    this.connect = options.connect;
    this.stateKey = options.stateKey;
    this.botIdValue = options.botId.trim();
    this.username = options.username.trim();
    this.botNameValue = options.botName?.trim() || `@${this.username}`;
    this.state = options.state;
    this.users = options.users;
    this.pairing = options.pairing;
    this.station = options.station ?? (() => "");
    this.book = options.book ?? null;
    this.backoffMs = options.backoffMs ?? 1_000;
    this.clock = options.clock ?? liveClock;
    this.client = options.client ?? new TelegramClient({ token: options.token, fetch: options.fetch });
    this.me = this.identityOf();
    this.scope = Effect.runSync(Scope.make());
    const runtime = Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope);
    this.run = Effect.runSync(runtime.pipe(Effect.provideService(Clock.Clock, this.clock)));
  }

  readonly cards = true;

  private identityOf(): BotIdentity {
    return { team: "", teamId: "", url: `https://t.me/${this.username}`, botUserId: this.botIdValue, botName: this.botNameValue, botImage: null, botId: this.botIdValue };
  }

  platform(): string {
    return "telegram";
  }

  botUserId(): string {
    return this.botIdValue;
  }

  botId(): string {
    return this.botIdValue;
  }

  botName(): string {
    return this.botNameValue;
  }

  workspace(): string | null {
    return this.botIdValue;
  }

  identity(): BotIdentity | null {
    return this.me;
  }

  socket(): SocketStatus {
    return { ...this.status };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        log.warn("telegram", "telegram listener failed", { connect: this.connect, error: (e as Error).message });
      }
    }
  }

  private setStatus(connected: boolean, lastError: string | null, halted = false) {
    if (this.status.connected === connected && this.status.lastError === lastError && (this.status.halted ?? false) === halted) return;
    this.status = { connected, lastError, ...(halted ? { halted } : {}) };
    this.changed();
  }

  /// Reads again who the bot is; polling stopped for a conflict or a token is started again if the bot answers now.
  async refreshIdentity(): Promise<void> {
    let me: Json;
    try {
      me = await this.client.getMe();
    } catch (e) {
      if (e instanceof TelegramApiError && (e.status === 401 || e.status === 404)) this.halt("badToken");
      throw e;
    }
    if (typeof me?.username === "string" && me.username !== "") this.username = me.username;
    if (typeof me?.first_name === "string" && me.first_name !== "") this.botNameValue = me.first_name;
    this.me = this.identityOf();
    if (this.status.halted === true && !this.stopped) {
      this.setStatus(false, null);
      this.poll();
    }
    this.changed();
  }

  sessionLink(url: string, label: string): string | null {
    return `[${label}](${url})`;
  }

  mention(user: string): string {
    const name = (this.knownPerson(user)?.name ?? user).replace(/([\\[\]])/g, "\\$1");
    return `[${name}](tg://user?id=${user})`;
  }

  knownPerson(user: string) {
    return this.book?.cachedPerson(personKey(this.connect, user)) ?? null;
  }

  /// Their display name, or null if unknown (connects/surface.ts `userName`): as they last wrote, else as the names book
  /// keeps it. What names a person to their agent (`from="<name> (<id>)"`) and so in the chat a member reads.
  async userName(user: string): Promise<string | null> {
    return this.names.get(user) || this.knownPerson(user)?.name || null;
  }

  /// Their `@username` as they last wrote, or null if they have none or none was seen yet (the numeric id then names them).
  async userHandle(user: string): Promise<string | null> {
    return this.handles.get(user) ?? null;
  }

  private noteHandle(id: string, from: Json) {
    const handle = handleOf(from);
    if (handle !== "") this.handles.set(id, handle);
    else this.handles.delete(id);
  }

  knownChannel(channel: string): string | null {
    return this.book?.cachedChannel(channelKey(this.connect, channel)) ?? null;
  }

  async start(handler: Handler): Promise<void> {
    this.stopped = false;
    this.handler = handler;
    this.outboundAbort = new AbortController();
    this.poll();
  }

  private poll() {
    if (this.polling || this.handler === null) return;
    this.polling = true;
    void this.run(this.pollLoop(this.handler)).catch(() => {}).finally(() => (this.polling = false));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollAbort?.abort();
    this.pollAbort = null;
    this.outboundAbort.abort(new Error("Telegram connect stopped"));
    this.setStatus(false, null);
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
  }

  private halt(why: "badToken" | "conflict" | "webhook", url = "") {
    const text = tr(stationLang(), `station.telegram.${why === "webhook" ? "webhookSet" : why}`, { url });
    log.warn("telegram", "polling stopped", { connect: this.connect, why });
    this.setStatus(false, text, true);
  }

  private pollLoop(handler: Handler): Effect.Effect<void, never> {
    const self = this;
    // Telegram has no push to an outbound client: the long poll is the request/answer of an external system without push.
    return Effect.gen(function* () {
      let waitMs = self.backoffMs;
      let failures = 0;
      let batchFailures = 0;
      while (!self.stopped) {
        const ac = new AbortController();
        self.pollAbort = ac;
        const res = yield* Effect.result(Effect.tryPromise({ try: () => self.client.getUpdates(self.state.offset(self.stateKey), ac.signal), catch: (e) => e }));
        if (self.pollAbort === ac) self.pollAbort = null;
        // (an answer that comes after `stop` is nothing: a 409 for the reader that took over included)
        if (self.stopped) return;
        if (Result.isFailure(res)) {
          const err = res.failure;
          const action = pollAction(err);
          if (action.kind === "halt") {
            let url = "";
            if (action.why === "webhook") url = (yield* Effect.promise(() => self.client.getWebhookInfo().then((i) => String(i?.url ?? ""), () => "")));
            if (self.stopped) return;
            self.halt(action.why, url);
            return;
          }
          if (action.kind === "wait") {
            self.setStatus(false, tr(stationLang(), "station.telegram.rateLimited", { seconds: Math.ceil(action.ms / 1000) }));
            // timer: wait as Telegram's retry_after says; its Bot API has no push to an outbound client
            yield* Effect.sleep(action.ms);
            continue;
          }
          failures++;
          const message = err instanceof Error ? err.message : String(err);
          log.warn("telegram", "getUpdates failed; retrying", { connect: self.connect, error: message, waitMs });
          self.setStatus(false, failures >= QUIET_FAILURES ? message : null);
          // timer: retry after a failure; Telegram's Bot API has no push to an outbound client
          yield* Effect.sleep(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        failures = 0;
        if (batchFailures < QUIET_FAILURES && !self.state.unwritable()) self.setStatus(true, null);
        let batchFailed = false;
        for (const update of res.success) {
          if (self.stopped) return;
          const delivered = yield* Effect.result(Effect.tryPromise({ try: () => self.handleUpdate(update, handler), catch: (e) => e as Error }));
          if (Result.isFailure(delivered)) {
            log.warn("telegram", "update not delivered; keeping its offset for retry", { connect: self.connect, error: (delivered.failure as Error).message, waitMs });
            batchFailed = true;
            break;
          }
          self.state.setOffset(self.stateKey, Number(update.update_id) + 1);
        }
        if (batchFailed) {
          // (the station cannot take its messages: said once it keeps failing, and until a batch is taken)
          batchFailures++;
          if (batchFailures >= QUIET_FAILURES) self.setStatus(false, tr(stationLang(), "station.telegram.notKept"));
          // timer: retry after a failure; Telegram's Bot API has no push to an outbound client
          yield* Effect.sleep(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        batchFailures = 0;
        // (a state file that cannot be kept is said as the connect's error until a write is kept again)
        yield* Effect.promise(() => self.state.written());
        if (self.stopped) return;
        if (self.state.unwritable()) self.setStatus(false, tr(stationLang(), "station.telegram.stateUnwritable"));
        else self.setStatus(true, null);
        waitMs = self.backoffMs;
      }
    });
  }

  private async handleUpdate(update: Json, handler: Handler): Promise<void> {
    const parsed = parseUpdate(update, { id: this.botIdValue, username: this.username }, this.users());
    if (parsed.type === "ignore") return;
    if (parsed.type === "pair") return this.paired(parsed);
    if (parsed.type === "callback") {
      if (parsed.admitted) this.noteHandle(parsed.user.id, update.callback_query.from);
      return this.pressed(parsed, handler);
    }
    const { user, title, event } = parsed;
    if (user.name !== "") this.names.set(user.id, user.name);
    this.noteHandle(user.id, update?.message?.from ?? update?.edited_message?.from);
    this.book?.person(personKey(this.connect, user.id), async () => ({ name: user.name, email: "" }), (known) => known.name !== user.name);
    if (title !== null && event.type === "message") this.book?.channel(channelKey(this.connect, event.message.channel), async () => title);
    await handler(event);
  }

  /// A person not bound tries a code: told when it is wrong only while the connect has a code to guess, and not at all
  /// after too many wrong ones.
  private async paired(p: Extract<Parsed, { type: "pair" }>): Promise<void> {
    if (this.pairing === undefined || !this.pairing.live()) {
      this.misses.clear();
      return;
    }
    if ((this.misses.get(p.user.id) ?? 0) >= MAX_MISSES) return;
    const ok = p.code !== null && (await this.pairing.redeem(p.code, p.user));
    const lang = stationLang();
    if (ok) this.misses.delete(p.user.id);
    else this.misses.set(p.user.id, (this.misses.get(p.user.id) ?? 0) + 1);
    const text = ok ? tr(lang, "station.telegram.paired", { station: this.station() }) : tr(lang, "station.telegram.pairInvalid");
    await this.client.sendMessage({ chat_id: p.chat, text }).catch((e) => log.warn("telegram", "pairing answer not sent", { connect: this.connect, error: (e as Error).message }));
  }

  /// A card's button: said in its thread as the person's message, and the card shows the answer.
  private async pressed(p: Extract<Parsed, { type: "callback" }>, handler: Handler): Promise<void> {
    const lang = stationLang();
    const answer = (text?: string) => this.client.answerCallbackQuery(p.id, text).catch(() => {});
    if (!p.admitted || p.label === null) return answer();
    const key = `${p.chat}:${p.message}`;
    if (this.answered.has(key)) return answer(tr(lang, "station.telegram.answeredBefore"));
    if (p.user.name !== "") this.names.set(p.user.id, p.user.name);
    await handler({ type: "message", message: { channel: p.channel, threadTs: p.threadTs, ts: `cb-${p.id}`, user: p.user.id, text: p.label, addressed: true } });
    this.wasAnswered(key);
    this.book?.person(personKey(this.connect, p.user.id), async () => ({ name: p.user.name, email: "" }));
    await answer(tr(lang, "station.telegram.sent"));
    const who = this.knownPerson(p.user.id)?.name || p.user.name;
    await this.client.editMessageReplyMarkup(p.chat, p.message, { inline_keyboard: [] }).catch(() => {});
    await this.client.editMessageText({ chat_id: p.chat, message_id: p.message, text: `${p.text}\n\n${tr(lang, "station.telegram.answeredBy", { name: who, answer: p.label })}` }).catch(() => {});
  }

  private wasAnswered(key: string) {
    this.answered.add(key);
    if (this.answered.size > MAX_ANSWERED) this.answered.delete(this.answered.keys().next().value!);
  }

  private assertActive() {
    if (this.stopped || this.outboundAbort.signal.aborted) throw new Error("Telegram connect stopped; cannot send");
  }

  /// A send, as people are told of its refusals: a blocked bot, a limit that asks too long a wait; a short wait Telegram
  /// asks is waited once.
  private async sending<T>(f: () => Promise<T>, waited = false): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof TelegramApiError)) throw e;
      if (!waited && e.status === 429 && e.retryAfter !== null && e.retryAfter <= MAX_SEND_WAIT_S) {
        // timer: Telegram's retry_after
        await Effect.runPromise(this.clock.sleep(Duration.seconds(e.retryAfter)));
        this.assertActive();
        return this.sending(f, true);
      }
      throw this.refused(e);
    }
  }

  /// Whether a failed post is one Telegram can never take (a 403, or a 400 that says the chat or topic is gone): the hub
  /// then passes the update its notice was for, so a dead chat never holds the bot's other chats back.
  undeliverable(e: unknown): boolean {
    if (e instanceof TelegramUndeliverable) return true;
    return e instanceof TelegramApiError && e.status === 400 && UNDELIVERABLE_RE.test(e.description);
  }

  private refused(e: TelegramApiError): Error {
    const lang = stationLang();
    if (e.status === 403) return new TelegramUndeliverable(tr(lang, "station.telegram.blocked", { error: e.description }));
    if (e.status === 429) return new Error(tr(lang, "station.telegram.rateLimited", { seconds: e.retryAfter ?? 0 }));
    return e;
  }

  /// One text: as MarkdownV2, as plain words when Telegram cannot read its markup, as numbered words when it refuses its
  /// keyboard; to the supergroup a group became when Telegram says so. It answers under `replyTo` only where that is a
  /// message id: a button's answer is kept as `cb-<id>`, which Telegram refuses, and is posted plainly in the thread.
  private async sendText(address: { chat: number; topic: number | null }, chunk: { md: string; v2: string }, keyboard: Json | null, fallback: { md: string; v2: string }[] | null, replyTo?: string): Promise<{ id: string; chat: number; how: TailHow | null }> {
    const base: Json = { chat_id: address.chat, ...(address.topic !== null ? { message_thread_id: address.topic } : {}), ...(replyTo !== undefined && /^[1-9][0-9]*$/.test(replyTo) ? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } } : {}) };
    // (`words` are the ones `params.text` says, as markup and as plain: what a failed parse falls back to)
    // (how the message that went was sent, for a card that ends on it later: as plain words, as numbered words, or both)
    let numbered = false;
    const attempt = async (params: Json, words: { md: string; v2: string }): Promise<{ id: string; chat: number; how: TailHow | null }> => {
      try {
        const sent = await this.sending(() => this.client.sendMessage(params));
        const plain = params.parse_mode === undefined;
        return { id: String(sent.message_id), chat: params.chat_id, how: numbered ? (plain ? "fallback-plain" : "fallback") : plain ? "plain" : null };
      } catch (e) {
        if (!(e instanceof TelegramApiError)) throw e;
        if (e.status === 400 && /can't parse entities/i.test(e.description) && params.parse_mode !== undefined) {
          const { parse_mode: _, ...plain } = params;
          return attempt({ ...plain, text: words.md }, words);
        }
        if (e.status === 400 && keyboard !== null && fallback !== null && fallback.length > 0 && params.reply_markup !== undefined && /button|reply markup|keyboard/i.test(e.description)) {
          // the numbered words, every message of them in order (the options are at their end), the last one's id
          const { reply_markup: _, ...bare } = params;
          numbered = true;
          let sent: { id: string; chat: number; how: TailHow | null } = { id: "", chat: params.chat_id as number, how: null };
          for (const part of fallback) sent = await attempt({ ...bare, chat_id: sent.chat, text: params.parse_mode !== undefined ? part.v2 : part.md }, part);
          return sent;
        }
        if (e.migrateTo !== null && String(params.chat_id) !== e.migrateTo) {
          log.warn("telegram", "a group became a supergroup; sent there once", { connect: this.connect, to: e.migrateTo });
          return attempt({ ...params, chat_id: Number(e.migrateTo) }, words);
        }
        throw e;
      }
    };
    return attempt({ ...base, text: chunk.v2, parse_mode: "MarkdownV2", ...(keyboard !== null ? { reply_markup: keyboard } : {}) }, chunk);
  }

  /// The agent's words (a question's with its keyboard), then each file as a message of its own. Files are checked
  /// before anything is sent, so one that cannot go leaves no words posted alone. A question gives the id of the message
  /// that has its buttons (where it is changed when it ends), anything else its first message's.
  async post(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<string> {
    this.assertActive();
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null) throw new Error(`not a Telegram thread: ${thread.channel}/${thread.threadTs}`);
    const lang = stationLang();
    const sizes: number[] = [];
    for (const f of files) {
      const size = (await stat(f.path)).size;
      if (size > MAX_UPLOAD_BYTES) throw new Error(tr(lang, "station.telegram.fileTooBig", { name: f.name, size: `${(size / 1048576).toFixed(1)} MB` }));
      sizes.push(size);
    }
    const { text, keyboard } = formatCard(message, card, lang);
    const chunks = markdownChunks(text);
    if (chunks.length === 0 && files.length === 0) throw new Error("nothing to post");
    const fallback = keyboard !== null ? fallbackChunks(chunks, numberedOptions(card)) : null;
    let first: string | null = null;
    let asked: string | null = null;
    let chat = address.chat;
    for (const [i, chunk] of chunks.entries()) {
      this.assertActive();
      const last = i === chunks.length - 1;
      const sent = await this.sendText({ ...address, chat }, chunk, last ? keyboard : null, last ? fallback : null, thread.replyTo);
      chat = sent.chat;
      first ??= sent.id;
      // (a text card has no keyboard, and is ended on this message too: its last)
      if (last && (keyboard !== null || card?.type === "text" || card?.type === "options")) {
        asked = sent.id;
        if (sent.how !== null) this.state.addTail(this.connect, `${sent.chat}:${sent.id}`, sent.how);
      }
    }
    for (const [i, f] of files.entries()) {
      this.assertActive();
      const sent = await this.sending(() => this.client.sendFile(isPhoto(f.name, sizes[i]!) ? "photo" : "document", chat, address.topic, f));
      first ??= String(sent.message_id);
    }
    return asked ?? first!;
  }

  async download(file: InboundFile): Promise<Uint8Array> {
    if (file.url === null || !file.url.startsWith(FILE_SCHEME)) throw new Error(tr(stationLang(), "station.telegram.fileTooBigIn", { name: file.name }));
    return this.client.download(file.url.slice(FILE_SCHEME.length), MAX_DOWNLOAD_BYTES, this.outboundAbort.signal);
  }

  /// "typing" once, as the agent starts working; nothing more (best effort).
  working(thread: ThreadRef, _messageTs: string | null, status: string): void {
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null || status.trim() === "") return;
    this.client.sendChatAction(address.chat, address.topic).catch(() => {});
  }

  /// A question that stopped waiting other than by its buttons: its buttons taken away, and why said under its words.
  async cardEnded(thread: ThreadRef, ts: string, text: string, card: Json, end: CardEnd): Promise<void> {
    if (card?.type !== "options" && card?.type !== "text") return;
    if (end.why === "message" && end.byTs.startsWith("cb-")) return;
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null) return;
    const message = Number(ts);
    if (this.answered.has(`${address.chat}:${message}`)) return;
    this.wasAnswered(`${address.chat}:${message}`);
    const lang = stationLang();
    const who = end.why === "message" ? this.knownPerson(end.by)?.name || null : null;
    // How its message was sent, which only the station knows (Telegram gives no message's text): as plain words where the
    // markup could not be read, as numbered words where the keyboard was refused (none is there to take off then).
    const how = this.state.tail(this.connect, `${address.chat}:${message}`);
    const plain = how === "plain" || how === "fallback-plain";
    const numbered = how === "fallback" || how === "fallback-plain";
    // (only an options card has a keyboard: Telegram refuses to change what has none, "message is not modified")
    if (card.type === "options" && !numbered) await this.client.editMessageReplyMarkup(address.chat, message, { inline_keyboard: [] }).catch(() => {});
    const chunks = markdownChunks(formatCard(text, card, lang).text);
    const shown = (numbered && card.type === "options" ? fallbackChunks(chunks, numberedOptions(card)) : chunks).at(-1);
    if (shown === undefined) return;
    const ended = endedWords(card, end, who, lang);
    await this.client
      .editMessageText(plain ? { chat_id: address.chat, message_id: message, text: `${shown.md}\n\n${ended}` } : { chat_id: address.chat, message_id: message, text: `${shown.v2}\n\n_${escapeV2(ended)}_`, parse_mode: "MarkdownV2" })
      .catch(() => {});
  }
}
