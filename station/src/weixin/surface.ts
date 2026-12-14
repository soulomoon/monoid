// Personal WeChat (ClawBot / iLink) as a ChatSurface & Connection:
// Uses HTTPS long-poll (`POST /ilink/bot/getupdates`) in an Effect fiber (no WebSocket),
// persists sync cursor and per-user `context_token` via `WeixinState`, downloads/uploads AES-128-ECB CDN media,
// renders answer cards as numbered text, and drives WeChat typing indicators via `getconfig` + `sendtyping`.
import { Clock, Effect, Exit, FiberSet, Result, Scope } from "effect";
import type { BotIdentity, Connection, SocketStatus } from "../connects/connections.ts";
import { personKey } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { liveClock } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { Attachment } from "../store/store.ts";
import type { ChatEvent, Handler, InboundFile, ThreadRef } from "../sessions/chat.ts";
import {
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  type FetchLike,
  ITEM_TYPE,
  MESSAGE_TYPE,
  type MessageItem,
  TYPING_STATUS,
  UPLOAD_MEDIA_TYPE,
  WeixinClient,
  type WeixinMessage,
  WeixinSessionExpiredError,
  filterWeixinMarkdown,
} from "./client.ts";
import type { WeixinState } from "./state.ts";

type Json = any;

const MAX_BACKOFF_MS = 60_000;
const SESSION_EXPIRED_PAUSE_MS = 10 * 60_000;
const TYPING_TICKET_TTL_MS = 5 * 60_000;
const MAX_TEXT_CHUNK = 3_800;
const CDN_SCHEME = "weixin-cdn://";

type CdnDescriptor = {
  fullUrl?: string;
  encryptQueryParam?: string;
  aesKeyBase64?: string;
  aesKeyHex?: string;
};

export function encodeCdnDescriptor(desc: CdnDescriptor): string {
  return CDN_SCHEME + Buffer.from(JSON.stringify(desc), "utf8").toString("base64url");
}

export function decodeCdnDescriptor(url: string): CdnDescriptor | null {
  if (!url.startsWith(CDN_SCHEME)) return null;
  try {
    const raw = Buffer.from(url.slice(CDN_SCHEME.length), "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as CdnDescriptor) : null;
  } catch {
    return null;
  }
}

/// Split a long message on paragraph/line boundaries so each bubble stays within WeChat's comfortable limit.
export function splitWeixinText(text: string, limit = MAX_TEXT_CHUNK): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.length <= limit) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.4) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.4) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "") chunks.push(rest);
  return chunks;
}

/// Render an options/text/login card as plain text for WeChat (which has no interactive bot cards).
export function formatWeixinCard(message: string, card: Json | null | undefined, lang: Lang = stationLang()): string {
  if (!card || typeof card !== "object") return message;
  const parts: string[] = [];
  if (message.trim() !== "") parts.push(message.trim());
  if (card.type === "options" && Array.isArray(card.options) && card.options.length > 0) {
    const lines = card.options.map((opt: Json, i: number) => {
      const label = typeof opt?.label === "string" ? opt.label : String(opt ?? "");
      const rec = opt?.recommended === true ? ` (${tr(lang, "station.card.recommended")})` : "";
      const detail = typeof opt?.detail === "string" && opt.detail.trim() !== "" ? ` — ${opt.detail.trim()}` : "";
      return `${i + 1}. ${label}${rec}${detail}`;
    });
    parts.push(lines.join("\n"));
    if (card.multiple === true) parts.push(tr(lang, "station.feishu.replyMultiHint"));
  } else if (card.type === "text") {
    const placeholder = typeof card.placeholder === "string" ? card.placeholder.trim() : "";
    parts.push(placeholder !== "" ? `Reply directly (e.g. ${placeholder})` : "Reply directly with your answer.");
  } else if (card.type === "login") {
    const page = card.page && typeof card.page === "object" ? card.page : null;
    const url = typeof page?.url === "string" && page.url.trim() !== ""
      ? page.url.trim()
      : typeof card.url === "string" && card.url.trim() !== ""
        ? card.url.trim()
        : "";
    const code = typeof page?.code === "string" && page.code.trim() !== ""
      ? page.code.trim()
      : typeof card.code === "string" && card.code.trim() !== ""
        ? card.code.trim()
        : "";
    const loginLines: string[] = [];
    if (url !== "") loginLines.push(`Sign in: ${url}`);
    if (code !== "") loginLines.push(`Code: ${code}`);
    if (loginLines.length === 0) loginLines.push("Complete sign-in in the still.fail app.");
    parts.push(loginLines.join("\n"));
  }
  return parts.join("\n\n");
}

/// Extract text and lazy-downloadable media descriptors from an inbound WeChat iLink message.
export function parseWeixinMessage(msg: WeixinMessage): { text: string; files: InboundFile[] } {
  const items = Array.isArray(msg.item_list) ? msg.item_list : [];
  const textParts: string[] = [];
  const files: InboundFile[] = [];
  const baseId = String(msg.message_id ?? msg.seq ?? msg.create_time_ms ?? "msg");

  const addMedia = (
    idx: number,
    name: string,
    size: number,
    media: { full_url?: string; encrypt_query_param?: string; aes_key?: string } | undefined,
    extra: { hexKey?: string; width?: number; height?: number } = {},
  ) => {
    if (!media) return;
    const hasSource = (typeof media.full_url === "string" && media.full_url !== "") ||
      (typeof media.encrypt_query_param === "string" && media.encrypt_query_param !== "");
    if (!hasSource) return;
    const desc: CdnDescriptor = {
      ...(media.full_url ? { fullUrl: media.full_url } : {}),
      ...(media.encrypt_query_param ? { encryptQueryParam: media.encrypt_query_param } : {}),
      ...(media.aes_key ? { aesKeyBase64: media.aes_key } : {}),
      ...(extra.hexKey ? { aesKeyHex: extra.hexKey } : {}),
    };
    files.push({
      id: `${baseId}-${idx}`,
      name,
      size: Number.isFinite(size) && size > 0 ? size : 0,
      url: encodeCdnDescriptor(desc),
      ...(extra.width && extra.height ? { width: extra.width, height: extra.height } : {}),
    });
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === ITEM_TYPE.TEXT) {
      const body = typeof item.text_item?.text === "string" ? item.text_item.text : "";
      if (item.ref_msg) {
        const refTitle = typeof item.ref_msg.title === "string" ? item.ref_msg.title.trim() : "";
        const refBody = typeof item.ref_msg.message_item?.text_item?.text === "string"
          ? item.ref_msg.message_item.text_item.text.trim()
          : "";
        const quote = refBody || refTitle;
        if (quote !== "") {
          textParts.push(body !== "" ? `[Quote: ${quote}]\n${body}` : `[Quote: ${quote}]`);
        } else if (body !== "") {
          textParts.push(body);
        }
      } else if (body !== "") {
        textParts.push(body);
      }
      continue;
    }
    if (item.type === ITEM_TYPE.IMAGE && item.image_item) {
      const img = item.image_item;
      addMedia(
        i,
        `image-${baseId}-${i}.jpg`,
        img.hd_size ?? img.mid_size ?? 0,
        img.media ?? img.thumb_media,
        {
          hexKey: img.aeskey,
          width: img.thumb_width,
          height: img.thumb_height,
        },
      );
      continue;
    }
    if (item.type === ITEM_TYPE.VOICE && item.voice_item) {
      const voice = item.voice_item;
      if (typeof voice.text === "string" && voice.text.trim() !== "") {
        textParts.push(voice.text.trim());
      } else if (voice.media) {
        addMedia(i, `voice-${baseId}-${i}.silk`, 0, voice.media);
      }
      continue;
    }
    if (item.type === ITEM_TYPE.FILE && item.file_item) {
      const f = item.file_item;
      const len = f.len ? Number(f.len) : 0;
      addMedia(i, f.file_name?.trim() || `file-${baseId}-${i}`, len, f.media);
      continue;
    }
    if (item.type === ITEM_TYPE.VIDEO && item.video_item) {
      const v = item.video_item;
      addMedia(i, `video-${baseId}-${i}.mp4`, v.video_size ?? 0, v.media);
      continue;
    }
  }

  return { text: textParts.join("\n").trim(), files };
}

export type WeixinSurfaceOptions = {
  connect: string;
  stateKey?: string;
  bindingId?: string | null;
  token: string;
  botId: string;
  userId?: string | null;
  baseUrl?: string;
  cdnBaseUrl?: string;
  routeTag?: string;
  botName?: string | null;
  state: WeixinState;
  book?: NameBook | null;
  client?: WeixinClient;
  fetch?: FetchLike;
  backoffMs?: number;
  longPollTimeoutMs?: number;
  clock?: Clock.Clock;
  onHeard?: () => void;
};

export class WeixinSurface implements Connection {
  readonly connect: string;
  readonly stateKey: string;
  readonly client: WeixinClient;
  private readonly bindingIdValue: string | null;
  private readonly botIdValue: string;
  private readonly boundUserId: string | null;
  private readonly botNameValue: string;
  private readonly state: WeixinState;
  private readonly book: NameBook | null;
  private readonly backoffMs: number;
  private readonly defaultPollTimeoutMs: number;
  private readonly clock: Clock.Clock;
  private readonly onHeard: () => void;

  private me: BotIdentity;
  private status: SocketStatus = { connected: false, lastError: null };
  private listeners = new Set<() => void>();
  private scope: Scope.Closeable;
  private run: (effect: Effect.Effect<void, never>) => Promise<void>;
  private stopped = false;
  private pollAbort: AbortController | null = null;
  private outboundAbort = new AbortController();
  private typingTickets = new Map<string, { ticket: string; at: number }>();
  /// Serializes inbound message delivery in order.
  private taking: Promise<unknown> = Promise.resolve();

  constructor(options: WeixinSurfaceOptions) {
    if (options.token.trim() === "" || options.botId.trim() === "") {
      throw new Error("weixin.token and weixin.botId are required");
    }
    this.connect = options.connect;
    this.stateKey = options.stateKey?.trim() || options.connect;
    this.bindingIdValue = options.bindingId?.trim() || null;
    this.botIdValue = options.botId.trim();
    this.boundUserId = options.userId?.trim() || null;
    this.botNameValue = options.botName?.trim() || this.botIdValue;
    this.state = options.state;
    this.book = options.book ?? null;
    this.backoffMs = options.backoffMs ?? 1_000;
    this.defaultPollTimeoutMs = options.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
    this.clock = options.clock ?? liveClock;
    this.onHeard = options.onHeard ?? (() => {});
    this.client = options.client ?? new WeixinClient({
      baseUrl: options.baseUrl,
      cdnBaseUrl: options.cdnBaseUrl,
      token: options.token,
      routeTag: options.routeTag,
      fetch: options.fetch,
    });
    this.me = {
      team: "",
      teamId: "",
      url: this.client.baseUrl,
      botUserId: this.botIdValue,
      botName: this.botNameValue,
      botImage: null,
      botId: this.botIdValue,
    };
    this.scope = Effect.runSync(Scope.make());
    const runtime = Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope);
    this.run = Effect.runSync(runtime.pipe(Effect.provideService(Clock.Clock, this.clock)));
  }

  platform(): string {
    return "weixin";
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
        log.warn("weixin", "weixin listener failed", { connect: this.connect, error: (e as Error).message });
      }
    }
  }

  private setStatus(connected: boolean, lastError: string | null) {
    if (this.status.connected === connected && this.status.lastError === lastError) return;
    this.status = { connected, lastError };
    this.changed();
  }

  async refreshIdentity(): Promise<void> {
    this.changed();
  }

  /// Plain link format for WeChat (WeChat auto-links URLs rather than Slack's `<url|label>`).
  sessionLink(url: string, label: string): string | null {
    return `${label}: ${url}`;
  }

  mention(user: string): string {
    return `@${user}`;
  }

  async start(handler: Handler): Promise<void> {
    this.stopped = false;
    this.outboundAbort = new AbortController();
    void this.client.notifyStart();
    void this.run(this.pollLoop(handler)).catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollAbort?.abort();
    this.pollAbort = null;
    this.outboundAbort.abort(new Error("WeChat connect binding was replaced; cannot send to old thread"));
    this.setStatus(false, null);
    await this.client.notifyStop();
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
  }

  private pollLoop(handler: Handler): Effect.Effect<void, never> {
    const self = this;
    return Effect.gen(function* () {
      let waitMs = self.backoffMs;
      let timeoutMs = self.defaultPollTimeoutMs;
      while (!self.stopped) {
        const ac = new AbortController();
        self.pollAbort = ac;
        const cursor = self.state.cursor(self.stateKey);
        const res = yield* Effect.result(
          Effect.tryPromise({
            try: () => self.client.getUpdates(cursor, { timeoutMs, signal: ac.signal }),
            catch: (e) => e as Error,
          }),
        );
        if (self.pollAbort === ac) self.pollAbort = null;
        if (self.stopped) return;
        if (Result.isFailure(res)) {
          const err = res.failure;
          if (err instanceof WeixinSessionExpiredError) {
            log.warn("weixin", "session expired (-14); re-scan required", { connect: self.connect, error: err.message });
            self.setStatus(false, err.message);
            yield* Effect.sleep(SESSION_EXPIRED_PAUSE_MS);
            continue;
          }
          log.warn("weixin", "getupdates failed; retrying", { connect: self.connect, error: err.message, waitMs });
          self.setStatus(false, err.message);
          yield* Effect.sleep(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        const data = res.success;
        self.setStatus(true, null);
        self.onHeard();
        if (typeof data.longpolling_timeout_ms === "number" && data.longpolling_timeout_ms > 0) {
          timeoutMs = data.longpolling_timeout_ms;
        }
        const msgs = Array.isArray(data.msgs) ? data.msgs : [];
        let batchFailed = false;
        for (const m of msgs) {
          if (self.stopped) return;
          const delivered = yield* Effect.result(
            Effect.tryPromise({
              try: () => self.handleInbound(m, handler),
              catch: (e) => e as Error,
            }),
          );
          if (Result.isFailure(delivered)) {
            log.warn("weixin", "inbound delivery failed; keeping cursor for retry", {
              connect: self.connect,
              error: delivered.failure.message,
              waitMs,
            });
            batchFailed = true;
            break;
          }
        }
        if (batchFailed) {
          yield* Effect.sleep(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        waitMs = self.backoffMs;
        if (typeof data.get_updates_buf === "string" && data.get_updates_buf !== "") {
          self.state.setCursor(self.stateKey, data.get_updates_buf);
        }
      }
    });
  }

  private handleInbound(msg: WeixinMessage, handler: Handler): Promise<void> {
    const task = this.taking.then(async () => {
      // Only process user messages (skip bot echoes and non-user frames).
      if (msg.message_type !== undefined && msg.message_type !== MESSAGE_TYPE.USER) return;
      const from = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
      if (from === "" || from === this.botIdValue) return;
      // Admit only the verified bound WeChat user (fail closed when bound user is missing) and this bot.
      if (this.boundUserId === null || from !== this.boundUserId) {
        log.warn("weixin", "dropping message from non-bound sender", { connect: this.connect });
        return;
      }
      const to = typeof msg.to_user_id === "string" ? msg.to_user_id.trim() : "";
      if (to !== "" && to !== this.botIdValue) return;
      const msgKey = String(msg.message_id ?? msg.seq ?? msg.client_id ?? "");
      if (msgKey !== "" && this.state.hasSeen(this.stateKey, msgKey)) return;

      if (typeof msg.context_token === "string" && msg.context_token !== "") {
        this.state.setContextToken(this.stateKey, from, msg.context_token);
      }
      this.book?.person(personKey(this.connect, from), async () => ({ name: from, email: "" }));

      const { text, files } = parseWeixinMessage(msg);
      if (text === "" && files.length === 0) return;

      const ts = msg.message_id !== undefined
        ? String(msg.message_id)
        : msg.seq !== undefined
          ? String(msg.seq)
          : String(msg.create_time_ms ?? this.clock.currentTimeMillisUnsafe());
      const defaultThreadTs = this.bindingIdValue ? `${from}.${this.bindingIdValue}` : from;
      const threadTs = this.state.threadOf(this.stateKey, from, defaultThreadTs);

      const event: ChatEvent = {
        type: "message",
        message: {
          channel: from,
          threadTs,
          ts,
          user: from,
          text,
          addressed: true,
          ...(files.length > 0 ? { files } : {}),
        },
      };
      await handler(event);
      if (msgKey !== "") {
        this.state.markSeen(this.stateKey, msgKey);
      }
    });
    this.taking = task.catch(() => {});
    return task;
  }

  private assertThreadBinding(thread: ThreadRef): void {
    const prefix = `${thread.channel}.`;
    const threadBinding = thread.threadTs.startsWith(prefix) ? thread.threadTs.slice(prefix.length) : null;
    if (this.bindingIdValue !== null && threadBinding !== this.bindingIdValue) {
      throw new Error("WeChat connect binding was replaced; cannot send to old thread");
    }
    if (this.bindingIdValue === null && threadBinding !== null) {
      throw new Error("WeChat connect binding was replaced; cannot send to old thread");
    }
  }

  private assertActiveBinding(thread: ThreadRef): void {
    if (this.stopped || this.outboundAbort.signal.aborted) {
      throw new Error("WeChat connect binding was replaced; cannot send to old thread");
    }
    this.assertThreadBinding(thread);
  }

  async post(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<string> {
    this.assertActiveBinding(thread);
    const signal = this.outboundAbort.signal;
    const toUserId = thread.channel;
    const contextToken = this.state.contextToken(this.stateKey, toUserId);
    const rendered = filterWeixinMarkdown(formatWeixinCard(message, card));
    const chunks = splitWeixinText(rendered);
    let lastId = "";
    for (const chunk of chunks) {
      this.assertActiveBinding(thread);
      lastId = await this.client.sendMessage({
        toUserId,
        contextToken,
        item: { type: ITEM_TYPE.TEXT, text_item: { text: chunk } },
        signal,
      });
    }
    for (const file of files) {
      this.assertActiveBinding(thread);
      const { mediaType, name, uploaded } = await this.client.uploadFile(toUserId, file.path, file.name, signal);
      this.assertActiveBinding(thread);
      const media = {
        encrypt_query_param: uploaded.downloadParam,
        aes_key: uploaded.aesKeyBase64,
        encrypt_type: 1,
      };
      let item: MessageItem;
      if (mediaType === UPLOAD_MEDIA_TYPE.IMAGE) {
        item = { type: ITEM_TYPE.IMAGE, image_item: { media, mid_size: uploaded.cipherSize } };
      } else if (mediaType === UPLOAD_MEDIA_TYPE.VIDEO) {
        item = { type: ITEM_TYPE.VIDEO, video_item: { media, video_size: uploaded.cipherSize } };
      } else {
        item = {
          type: ITEM_TYPE.FILE,
          file_item: { media, file_name: name, md5: uploaded.rawMd5, len: String(uploaded.rawSize) },
        };
      }
      lastId = await this.client.sendMessage({ toUserId, contextToken, item, signal });
    }
    if (lastId === "") {
      this.assertActiveBinding(thread);
      lastId = await this.client.sendMessage({
        toUserId,
        contextToken,
        item: { type: ITEM_TYPE.TEXT, text_item: { text: " " } },
        signal,
      });
    }
    return lastId;
  }

  async download(file: InboundFile): Promise<Uint8Array> {
    if (!file.url) throw new Error("WeChat file has no download URL");
    const desc = decodeCdnDescriptor(file.url);
    if (desc === null) {
      return this.client.downloadMedia({ fullUrl: file.url });
    }
    return this.client.downloadMedia(desc);
  }

  working(thread: ThreadRef, _messageTs: string | null, status: string): void {
    try {
      this.assertThreadBinding(thread);
    } catch {
      return;
    }
    const userId = thread.channel;
    if (userId === "") return;
    const typingStatus = status.trim() !== "" ? TYPING_STATUS.TYPING : TYPING_STATUS.CANCEL;
    void this.sendTypingBestEffort(userId, typingStatus);
  }

  private async sendTypingBestEffort(userId: string, status: 1 | 2): Promise<void> {
    try {
      const now = this.clock.currentTimeMillisUnsafe();
      let cached = this.typingTickets.get(userId);
      if (!cached || now - cached.at > TYPING_TICKET_TTL_MS) {
        const contextToken = this.state.contextToken(this.stateKey, userId);
        const cfg = await this.client.getConfig(userId, contextToken);
        if (typeof cfg.typing_ticket === "string" && cfg.typing_ticket !== "") {
          cached = { ticket: cfg.typing_ticket, at: now };
          this.typingTickets.set(userId, cached);
        }
      }
      if (cached) {
        await this.client.sendTyping(userId, cached.ticket, status);
      }
    } catch {
      // Typing indicator is best-effort.
    }
  }
}
