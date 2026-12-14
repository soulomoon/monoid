// Telegram Bot API client (https://core.telegram.org/bots/api): JSON over HTTPS to one fixed origin, the bot's token in
// the URL path as the API wants it. So no error, log line or message ever carries a URL: an error says the method, the
// HTTP status and Telegram's own description, and anything a failed `fetch` says is scrubbed of the token.
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";

type Json = any;

export const API_ORIGIN = "https://api.telegram.org";
/// A long poll's own wait (`getUpdates` `timeout`), seconds; the request's deadline is this and ten more.
export const POLL_SECONDS = 50;
export const POLL_DEADLINE_MS = 60_000;
export const API_DEADLINE_MS = 30_000;
/// Telegram's limits for a bot: what it downloads, and what it uploads (photos by their own, smaller one).
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/// What a token looks like: the bot's id, a colon, a secret.
export const TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{30,64}$/;
/// What a file's `file_path` looks like: it is put in a URL, so nothing that climbs out of its directory.
const FILE_PATH_RE = /^[A-Za-z0-9_./-]+$/;

export type FetchLike = typeof fetch;

export class TelegramApiError extends Error {
  readonly status: number;
  readonly description: string;
  /// Seconds Telegram asks to wait (`parameters.retry_after`), as a 429 says it.
  readonly retryAfter: number | null;
  /// The supergroup a group became (`parameters.migrate_to_chat_id`), as a 400 says it.
  readonly migrateTo: string | null;
  constructor(method: string, status: number, description: string, retryAfter: number | null = null, migrateTo: string | null = null) {
    super(`Telegram ${method}: ${status} ${description}`);
    this.name = "TelegramApiError";
    this.status = status;
    this.description = description;
    this.retryAfter = retryAfter;
    this.migrateTo = migrateTo;
  }
}

const deadline = (ms: number, external?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return external ? AbortSignal.any([external, timeout]) : timeout;
};

export type TelegramClientOptions = { token: string; fetch?: FetchLike };

export class TelegramClient {
  private readonly token: string;
  private readonly doFetch: FetchLike;

  constructor(options: TelegramClientOptions) {
    this.token = options.token.trim();
    this.doFetch = options.fetch ?? fetch;
  }

  /// Text with this client's token taken out (a failed fetch may name its URL).
  private scrub(text: string): string {
    return this.token === "" ? text : text.replaceAll(this.token, "<token>");
  }

  private async send(method: string, init: RequestInit, signal: AbortSignal): Promise<Json> {
    let res: Response;
    try {
      res = await this.doFetch(`${API_ORIGIN}/bot${this.token}/${method}`, { method: "POST", redirect: "error", ...init, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      throw new TelegramApiError(method, 0, this.scrub((e as Error).message || "network error"));
    }
    const text = await res.text();
    let body: Json;
    try {
      body = JSON.parse(text);
    } catch {
      throw new TelegramApiError(method, res.status, "invalid response");
    }
    if (body?.ok !== true) {
      const p = body?.parameters ?? {};
      throw new TelegramApiError(
        method,
        typeof body?.error_code === "number" ? body.error_code : res.status,
        typeof body?.description === "string" ? this.scrub(body.description) : "no description",
        typeof p.retry_after === "number" ? p.retry_after : null,
        typeof p.migrate_to_chat_id === "number" || typeof p.migrate_to_chat_id === "string" ? String(p.migrate_to_chat_id) : null,
      );
    }
    return body.result;
  }

  /// One Bot API method with JSON parameters.
  call<T = Json>(method: string, params: Record<string, Json> = {}, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    return this.send(method, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) }, deadline(opts.timeoutMs ?? API_DEADLINE_MS, opts.signal));
  }

  getMe() {
    return this.call("getMe");
  }

  getWebhookInfo() {
    return this.call("getWebhookInfo");
  }

  deleteWebhook(dropPending = false) {
    return this.call("deleteWebhook", { drop_pending_updates: dropPending });
  }

  /// Updates from `offset` on (all pending when null): at most 100, waiting up to `POLL_SECONDS` for one.
  getUpdates(offset: number | null, signal?: AbortSignal): Promise<Json[]> {
    return this.call("getUpdates", { ...(offset === null ? {} : { offset }), limit: 100, timeout: POLL_SECONDS, allowed_updates: ["message", "edited_message", "callback_query"] }, { signal, timeoutMs: POLL_DEADLINE_MS });
  }

  sendMessage(params: Record<string, Json>) {
    return this.call("sendMessage", params);
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text === undefined || text === "" ? {} : { text }) });
  }

  editMessageReplyMarkup(chat: number, message: number, markup: Json) {
    return this.call("editMessageReplyMarkup", { chat_id: chat, message_id: message, reply_markup: markup });
  }

  editMessageText(params: Record<string, Json>) {
    return this.call("editMessageText", params);
  }

  sendChatAction(chat: number, thread: number | null) {
    return this.call("sendChatAction", { chat_id: chat, action: "typing", ...(thread === null ? {} : { message_thread_id: thread }) });
  }

  /// A file as a photo or a document (multipart); the Bot API takes up to `MAX_UPLOAD_BYTES`.
  async sendFile(kind: "photo" | "document", chat: number, thread: number | null, file: { path: string; name: string }): Promise<Json> {
    const form = new FormData();
    form.set("chat_id", String(chat));
    if (thread !== null) form.set("message_thread_id", String(thread));
    form.set(kind, new Blob([await readFile(file.path)]), basename(file.name) || "file");
    return this.send(kind === "photo" ? "sendPhoto" : "sendDocument", { body: form }, deadline(API_DEADLINE_MS * 4));
  }

  /// A file's bytes by its `file_id` (`getFile`, then its download), read as a stream and given up on at `maxBytes`.
  async download(fileId: string, maxBytes = MAX_DOWNLOAD_BYTES, signal?: AbortSignal): Promise<Uint8Array> {
    const info = await this.call("getFile", { file_id: fileId }, { signal });
    const path = typeof info?.file_path === "string" ? info.file_path : "";
    if (!FILE_PATH_RE.test(path) || path.split("/").includes("..")) throw new TelegramApiError("getFile", 0, "no usable file path");
    const guard = deadline(API_DEADLINE_MS * 4, signal);
    let res: Response;
    try {
      res = await this.doFetch(`${API_ORIGIN}/file/bot${this.token}/${path}`, { method: "GET", redirect: "error", signal: guard });
    } catch (e) {
      if (guard.aborted) throw e;
      throw new TelegramApiError("download", 0, this.scrub((e as Error).message || "network error"));
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new TelegramApiError("download", res.status, "download refused");
    }
    const length = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new TelegramApiError("download", 413, "file exceeds size limit");
    }
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) throw new TelegramApiError("download", 413, "file exceeds size limit");
      return buf;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new TelegramApiError("download", 413, "file exceeds size limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  }
}

/// A file's size, as `stat` says; throws where it cannot be read.
export const sizeOf = async (path: string): Promise<number> => (await stat(path)).size;

/// Whether a file goes as a photo (Telegram draws those inline).
export const isPhoto = (name: string, size: number): boolean => /\.(jpe?g|png|webp)$/i.test(name) && size <= MAX_PHOTO_BYTES;
