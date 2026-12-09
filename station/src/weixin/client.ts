// Tencent personal WeChat (ClawBot / iLink) HTTP JSON protocol client & AES-128-ECB CDN media transport.
// Protocol: HTTPS long-poll (`getupdates`), `sendmessage` (echoing `context_token`), `getconfig`/`sendtyping`,
// QR login (`get_bot_qrcode`, `get_qrcode_status` with redirect & PIN verify), and AES-128-ECB CDN upload/download.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const ILINK_APP_ID = "bot";
/// Decimal representation of 0x00030000 (v3.0.0).
export const ILINK_CLIENT_VERSION = "196608";
export const BOT_TYPE = "3";
export const SESSION_EXPIRED_ERRCODE = -14;
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const DEFAULT_CDN_TIMEOUT_MS = 60_000;
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
/// AES-128-ECB with PKCS#7 padding adds up to one 16-byte block (52,428,800 -> 52,428,816).
export const MAX_ENCRYPTED_MEDIA_BYTES = MAX_MEDIA_BYTES + 16;
const MAX_MEDIA_REDIRECTS = 5;

const TRUSTED_ILINK_RE = /^[a-z0-9-]*ilink[a-z0-9-]*\.weixin\.qq\.com$/;

function cleanHostname(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/// Whether `hostname` is an official Tencent WeChat iLink Bot API host.
export function isTrustedIlinkHost(hostname: string): boolean {
  const h = cleanHostname(hostname);
  if (h === "") return false;
  return (
    h === "ilinkai.weixin.qq.com" ||
    h.endsWith(".ilinkai.weixin.qq.com") ||
    h === "ilink.weixin.qq.com" ||
    h.endsWith(".ilink.weixin.qq.com") ||
    TRUSTED_ILINK_RE.test(h)
  );
}

/// Whether `hostname` is an official Tencent WeChat CDN or iLink host allowed for media upload/download.
export function isTrustedWeixinCdnHost(hostname: string): boolean {
  const h = cleanHostname(hostname);
  if (h === "") return false;
  return (
    isTrustedIlinkHost(h) ||
    h === "novac2c.cdn.weixin.qq.com" ||
    h.endsWith(".cdn.weixin.qq.com") ||
    h === "qpic.cn" ||
    h.endsWith(".qpic.cn")
  );
}

function assertTrustedHttpsUrl(raw: string, hostCheck: (host: string) => boolean, label: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new WeixinApiError(`invalid WeChat ${label} URL`, 400);
  }
  if (u.protocol !== "https:") {
    throw new WeixinApiError(`untrusted WeChat ${label} scheme`, 400);
  }
  if (u.username !== "" || u.password !== "") {
    throw new WeixinApiError(`untrusted WeChat ${label} credentials in URL`, 400);
  }
  if (u.port !== "" && u.port !== "443") {
    throw new WeixinApiError(`untrusted WeChat ${label} port`, 400);
  }
  if (!hostCheck(u.hostname)) {
    throw new WeixinApiError(`untrusted WeChat ${label} host`, 400);
  }
  return u;
}

/// Validates and normalizes an iLink API base URL against the trusted HTTPS host allowlist.
export function assertTrustedIlinkUrl(raw?: string | null, fallback = DEFAULT_BASE_URL, label = "baseUrl"): string {
  const s = normalizeBaseUrl(raw, fallback);
  assertTrustedHttpsUrl(s, isTrustedIlinkHost, label);
  return s;
}

/// Validates and normalizes a WeChat CDN URL against the trusted HTTPS CDN host allowlist.
export function assertTrustedWeixinCdnUrl(raw?: string | null, fallback = DEFAULT_CDN_BASE_URL, label = "cdnBaseUrl"): string {
  const s = normalizeBaseUrl(raw, fallback);
  assertTrustedHttpsUrl(s, isTrustedWeixinCdnHost, label);
  return s;
}

/// Validates a QR `redirect_host` and converts it to a trusted HTTPS base URL.
export function assertTrustedRedirectHost(host: string): string {
  const trimmed = host.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (trimmed === "" || trimmed.includes("/") || trimmed.includes("@") || trimmed.includes(":")) {
    throw new WeixinApiError("untrusted WeChat redirect host", 400);
  }
  return assertTrustedIlinkUrl(`https://${trimmed}`, DEFAULT_BASE_URL, "redirect_host");
}

/// Canonical `https://host` origin key for comparing configured URLs.
export function urlOriginKey(raw?: string | null, fallback = DEFAULT_BASE_URL): string {
  const u = new URL(normalizeBaseUrl(raw, fallback));
  return `${u.protocol}//${u.hostname.toLowerCase()}`;
}

export const MESSAGE_TYPE = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const;

export const MESSAGE_STATE = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const;

export const ITEM_TYPE = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

export const UPLOAD_MEDIA_TYPE = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
} as const;

export const TYPING_STATUS = {
  TYPING: 1,
  CANCEL: 2,
} as const;

export type BaseInfo = {
  channel_version: string;
  bot_agent: string;
};

export type CDNMedia = {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
};

export type RefMessage = {
  message_item?: MessageItem;
  title?: string;
};

export type MessageItem = {
  type?: number;
  create_time_ms?: number;
  is_completed?: boolean;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: { text?: string };
  image_item?: {
    media?: CDNMedia;
    thumb_media?: CDNMedia;
    aeskey?: string;
    url?: string;
    mid_size?: number;
    hd_size?: number;
    thumb_width?: number;
    thumb_height?: number;
  };
  voice_item?: {
    media?: CDNMedia;
    encode_type?: number;
    playtime?: number;
    text?: string;
  };
  file_item?: {
    media?: CDNMedia;
    file_name?: string;
    md5?: string;
    len?: string;
  };
  video_item?: {
    media?: CDNMedia;
    video_size?: number;
    play_length?: number;
    thumb_media?: CDNMedia;
  };
};

export type WeixinMessage = {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  session_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
};

export type GetUpdatesResp = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
};

export type QrCodeResp = {
  qrcode: string;
  qrcode_img_content: string;
};

export type QrStatusResp = {
  status: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
};

export type GetConfigResp = {
  ret?: number;
  errmsg?: string;
  typing_ticket?: string;
};

export type GetUploadUrlResp = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  upload_param?: string;
  upload_full_url?: string;
};

export type UploadedMedia = {
  downloadParam: string;
  aesKeyHex: string;
  aesKeyBase64: string;
  rawSize: number;
  cipherSize: number;
  rawMd5: string;
};

export type FetchLike = typeof fetch;

export type ClientOptions = {
  baseUrl?: string;
  cdnBaseUrl?: string;
  token?: string;
  routeTag?: string;
  fetch?: FetchLike;
};

export class WeixinSessionExpiredError extends Error {
  readonly code: number;
  constructor(message = "WeChat session expired (-14)") {
    super(message);
    this.name = "WeixinSessionExpiredError";
    this.code = SESSION_EXPIRED_ERRCODE;
  }
}

export class WeixinApiError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.name = "WeixinApiError";
    this.code = code;
  }
}

export const baseInfo = (): BaseInfo => ({
  channel_version: "3.0.0/stillfail",
  bot_agent: "still.fail",
});

export function normalizeBaseUrl(raw?: string | null, fallback = DEFAULT_BASE_URL): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (s === "") return fallback;
  return s.replace(/\/+$/, "");
}

function randomWechatUin(): string {
  const n = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), "utf8").toString("base64");
}

function commonHeaders(routeTag?: string): Record<string, string> {
  const h: Record<string, string> = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
  };
  if (routeTag && routeTag.trim() !== "") {
    h.SKRouteTag = routeTag.trim();
  }
  return h;
}

function postHeaders(token: string | undefined, routeTag?: string): Record<string, string> {
  const h: Record<string, string> = {
    ...commonHeaders(routeTag),
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
  };
  if (token && token.trim() !== "") {
    h.Authorization = `Bearer ${token.trim()}`;
  }
  return h;
}

function withQuery(url: string, params: Record<string, string | undefined>): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") u.searchParams.set(k, v);
  }
  return u.toString();
}

function combinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

// ── AES-128-ECB + PKCS#7 CDN encryption helpers ──

export function aesEcbPaddedSize(rawSize: number): number {
  return Math.ceil((rawSize + 1) / 16) * 16;
}

export function encryptAesEcb(plaintext: Uint8Array, key: Uint8Array): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Uint8Array, key: Uint8Array): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/// Parses a WeChat CDN AES key:
/// - `hexKey` (e.g. `image_item.aeskey`): 32-char hex string -> 16 raw bytes.
/// - `base64Key` (e.g. `media.aes_key`): base64 decoding to either 16 raw bytes OR 32 ASCII hex bytes.
export function parseAesKey(base64Key?: string | null, hexKey?: string | null): Buffer | null {
  if (typeof hexKey === "string" && /^[0-9a-fA-F]{32}$/.test(hexKey.trim())) {
    return Buffer.from(hexKey.trim(), "hex");
  }
  if (typeof base64Key !== "string" || base64Key.trim() === "") return null;
  const decoded = Buffer.from(base64Key.trim(), "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`invalid WeChat CDN AES key length: ${decoded.length}`);
}

export function cdnDownloadUrl(cdnBaseUrl: string, encryptQueryParam: string): string {
  const base = normalizeBaseUrl(cdnBaseUrl, DEFAULT_CDN_BASE_URL);
  return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
}

export function cdnUploadUrl(cdnBaseUrl: string, uploadParam: string, filekey: string): string {
  const base = normalizeBaseUrl(cdnBaseUrl, DEFAULT_CDN_BASE_URL);
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

/// Filters Markdown syntax that renders poorly as plain text in WeChat while preserving code, lists, links, and prose.
export function filterWeixinMarkdown(text: string): string {
  if (text === "") return "";
  const lines = text.split("\n");
  let inFence = false;
  const out: string[] = [];
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      out.push(raw);
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    let line = raw;
    // Strip H5/H6 prefixes (`##### ` / `###### `) which look noisy in WeChat bubbles.
    line = line.replace(/^(\s*)#{5,6}\s+/, "$1");
    // Strip inline markdown image syntax (`![alt](url)` -> `alt` or empty).
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    // Unwrap triple/single italic markers around CJK text that WeChat doesn't format.
    line = line.replace(/\*\*\*([^*]+)\*\*\*/g, "$1");
    // non-ui: markdown-to-plain CJK italic regex
    line = line.replace(/(?<!\*)\*([^\s*][^*]*?[\u4e00-\u9fff][^*]*?)\*(?!\*)/g, "$1");
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function mediaTypeForFile(filename: string): 1 | 2 | 3 {
  const ext = extname(filename).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) return UPLOAD_MEDIA_TYPE.IMAGE;
  if ([".mp4", ".mov", ".m4v", ".webm"].includes(ext)) return UPLOAD_MEDIA_TYPE.VIDEO;
  return UPLOAD_MEDIA_TYPE.FILE;
}

export class WeixinClient {
  readonly baseUrl: string;
  readonly cdnBaseUrl: string;
  readonly token: string;
  readonly routeTag: string | undefined;
  private readonly doFetch: FetchLike;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = assertTrustedIlinkUrl(options.baseUrl, DEFAULT_BASE_URL, "baseUrl");
    this.cdnBaseUrl = assertTrustedWeixinCdnUrl(options.cdnBaseUrl, DEFAULT_CDN_BASE_URL, "cdnBaseUrl");
    this.token = (options.token ?? "").trim();
    this.routeTag = options.routeTag?.trim() || undefined;
    this.doFetch = options.fetch ?? fetch;
  }

  private async postJson<T>(
    endpoint: string,
    body: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal; baseUrl?: string; auth?: boolean } = {},
  ): Promise<T> {
    const base = assertTrustedIlinkUrl(opts.baseUrl, this.baseUrl, "baseUrl");
    const url = withQuery(`${base}/${endpoint.replace(/^\/+/, "")}`, {
      _cradle_hostname: this.routeTag ? `g${this.routeTag}` : undefined,
    });
    const payload = JSON.stringify(body);
    const headers = postHeaders(opts.auth === false ? undefined : this.token, this.routeTag);
    const res = await this.doFetch(url, {
      method: "POST",
      headers,
      body: payload,
      redirect: "error",
      signal: combinedSignal(opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS, opts.signal),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new WeixinApiError(`WeChat API ${endpoint} HTTP ${res.status}`, res.status);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new WeixinApiError(`WeChat API ${endpoint} returned invalid JSON`, -1);
    }
  }

  /// Request a fresh QR code for bot binding.
  async fetchQrCode(opts: { baseUrl?: string; localTokenList?: string[]; signal?: AbortSignal } = {}): Promise<QrCodeResp> {
    const base = assertTrustedIlinkUrl(opts.baseUrl, this.baseUrl, "baseUrl");
    const url = withQuery(`${base}/ilink/bot/get_bot_qrcode`, {
      bot_type: BOT_TYPE,
      _cradle_hostname: this.routeTag ? `g${this.routeTag}` : undefined,
    });
    const res = await this.doFetch(url, {
      method: "POST",
      headers: {
        ...commonHeaders(this.routeTag),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ local_token_list: opts.localTokenList ?? [] }),
      redirect: "error",
      signal: combinedSignal(DEFAULT_API_TIMEOUT_MS, opts.signal),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new WeixinApiError(`WeChat API get_bot_qrcode HTTP ${res.status}`, res.status);
    }
    let parsed: Partial<QrCodeResp>;
    try {
      parsed = JSON.parse(text) as Partial<QrCodeResp>;
    } catch {
      throw new WeixinApiError("WeChat API get_bot_qrcode returned invalid JSON", -1);
    }
    if (typeof parsed.qrcode !== "string" || parsed.qrcode === "" || typeof parsed.qrcode_img_content !== "string" || parsed.qrcode_img_content === "") {
      throw new WeixinApiError("WeChat API get_bot_qrcode returned incomplete payload", -1);
    }
    return { qrcode: parsed.qrcode, qrcode_img_content: parsed.qrcode_img_content };
  }

  /// Long-poll QR scan status (supports `redirect_host` and `verify_code`).
  async pollQrStatus(
    qrcode: string,
    opts: { baseUrl?: string; verifyCode?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<QrStatusResp> {
    const base = assertTrustedIlinkUrl(opts.baseUrl, this.baseUrl, "baseUrl");
    const url = withQuery(`${base}/ilink/bot/get_qrcode_status`, {
      qrcode,
      verify_code: opts.verifyCode,
      _cradle_hostname: this.routeTag ? `g${this.routeTag}` : undefined,
    });
    try {
      const res = await this.doFetch(url, {
        method: "GET",
        headers: commonHeaders(this.routeTag),
        redirect: "error",
        signal: combinedSignal(opts.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS, opts.signal),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new WeixinApiError(`WeChat API get_qrcode_status HTTP ${res.status}`, res.status);
      }
      let parsed: Partial<QrStatusResp>;
      try {
        parsed = JSON.parse(text) as Partial<QrStatusResp>;
      } catch {
        throw new WeixinApiError("WeChat API get_qrcode_status returned invalid JSON", -1);
      }
      return {
        status: typeof parsed.status === "string" ? parsed.status : "wait",
        bot_token: parsed.bot_token,
        ilink_bot_id: parsed.ilink_bot_id,
        baseurl: parsed.baseurl,
        ilink_user_id: parsed.ilink_user_id,
        redirect_host: parsed.redirect_host,
      };
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        return { status: "wait" };
      }
      throw error;
    }
  }

  /// Best-effort bot lifecycle notification on start.
  async notifyStart(): Promise<void> {
    await this.postJson("/ilink/bot/msg/notifystart", { base_info: baseInfo() }, { timeoutMs: 8_000 }).catch(() => {});
  }

  /// Best-effort bot lifecycle notification on stop.
  async notifyStop(): Promise<void> {
    await this.postJson("/ilink/bot/msg/notifystop", { base_info: baseInfo() }, { timeoutMs: 5_000 }).catch(() => {});
  }

  /// Long-poll inbound messages. Throws `WeixinSessionExpiredError` on `-14`.
  async getUpdates(cursor: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<GetUpdatesResp> {
    try {
      const resp = await this.postJson<GetUpdatesResp>(
        "/ilink/bot/getupdates",
        { get_updates_buf: cursor, base_info: baseInfo() },
        { timeoutMs: opts.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS, signal: opts.signal },
      );
      if (resp.ret === SESSION_EXPIRED_ERRCODE || resp.errcode === SESSION_EXPIRED_ERRCODE) {
        throw new WeixinSessionExpiredError("WeChat session expired (-14)");
      }
      if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
        const code = resp.errcode ?? resp.ret ?? -1;
        throw new WeixinApiError(`WeChat API getupdates failed (code ${code})`, code);
      }
      return resp;
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        return { ret: 0, msgs: [], get_updates_buf: cursor };
      }
      throw error;
    }
  }

  /// Send a single-item message to a WeChat user, echoing `contextToken`.
  async sendMessage(params: {
    toUserId: string;
    contextToken?: string;
    item: MessageItem;
    clientId?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const clientId = params.clientId ?? `sf-${randomUUID()}`;
    const msg: Record<string, unknown> = {
      from_user_id: "",
      to_user_id: params.toUserId,
      client_id: clientId,
      message_type: MESSAGE_TYPE.BOT,
      message_state: MESSAGE_STATE.FINISH,
      item_list: [params.item],
    };
    if (params.contextToken && params.contextToken !== "") {
      msg.context_token = params.contextToken;
    }
    const resp = await this.postJson<{ ret?: number; errcode?: number; errmsg?: string }>(
      "/ilink/bot/sendmessage",
      { msg, base_info: baseInfo() },
      { signal: params.signal },
    );
    if (resp.ret === SESSION_EXPIRED_ERRCODE || resp.errcode === SESSION_EXPIRED_ERRCODE) {
      throw new WeixinSessionExpiredError("WeChat session expired (-14)");
    }
    if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
      const code = resp.errcode ?? resp.ret ?? -1;
      throw new WeixinApiError(`WeChat API sendmessage failed (code ${code})`, code);
    }
    return clientId;
  }

  /// Fetch per-user config including `typing_ticket`.
  async getConfig(ilinkUserId: string, contextToken?: string): Promise<GetConfigResp> {
    return this.postJson<GetConfigResp>("/ilink/bot/getconfig", {
      ilink_user_id: ilinkUserId,
      ...(contextToken ? { context_token: contextToken } : {}),
      base_info: baseInfo(),
    }, { timeoutMs: 10_000 });
  }

  /// Send or cancel typing indicator.
  async sendTyping(ilinkUserId: string, typingTicket: string, status: 1 | 2): Promise<void> {
    await this.postJson("/ilink/bot/sendtyping", {
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
      base_info: baseInfo(),
    }, { timeoutMs: 10_000 });
  }

  /// Request a CDN upload URL / encrypted param.
  async getUploadUrl(req: {
    filekey: string;
    mediaType: 1 | 2 | 3 | 4;
    toUserId: string;
    rawSize: number;
    rawMd5: string;
    cipherSize: number;
    aesKeyHex: string;
    signal?: AbortSignal;
  }): Promise<GetUploadUrlResp> {
    const resp = await this.postJson<GetUploadUrlResp>("/ilink/bot/getuploadurl", {
      filekey: req.filekey,
      media_type: req.mediaType,
      to_user_id: req.toUserId,
      rawsize: req.rawSize,
      rawfilemd5: req.rawMd5,
      filesize: req.cipherSize,
      no_need_thumb: true,
      aeskey: req.aesKeyHex,
      base_info: baseInfo(),
    }, { signal: req.signal });
    if (resp.ret === SESSION_EXPIRED_ERRCODE || resp.errcode === SESSION_EXPIRED_ERRCODE) {
      throw new WeixinSessionExpiredError("WeChat session expired (-14)");
    }
    if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
      const code = resp.errcode ?? resp.ret ?? -1;
      throw new WeixinApiError(`WeChat API getuploadurl failed (code ${code})`, code);
    }
    return resp;
  }

  /// Encrypt and upload a local file to the WeChat CDN, returning the CDN media reference.
  async uploadFile(
    toUserId: string,
    filePath: string,
    filename?: string,
    signal?: AbortSignal,
  ): Promise<{ mediaType: 1 | 2 | 3; uploaded: UploadedMedia; name: string }> {
    const name = filename ?? basename(filePath);
    const mediaType = mediaTypeForFile(name);
    const plaintext = await readFile(filePath);
    const rawSize = plaintext.length;
    if (rawSize > MAX_MEDIA_BYTES) {
      throw new WeixinApiError("WeChat media file exceeds 50 MiB size limit", 413);
    }
    const rawMd5 = createHash("md5").update(plaintext).digest("hex");
    const cipherSize = aesEcbPaddedSize(rawSize);
    const filekey = randomBytes(16).toString("hex");
    const aesKey = randomBytes(16);
    const aesKeyHex = aesKey.toString("hex");
    const aesKeyBase64 = Buffer.from(aesKeyHex, "ascii").toString("base64");

    const uploadMeta = await this.getUploadUrl({
      filekey,
      mediaType,
      toUserId,
      rawSize,
      rawMd5,
      cipherSize,
      aesKeyHex,
      signal,
    });
    const rawTargetUrl =
      typeof uploadMeta.upload_full_url === "string" && uploadMeta.upload_full_url !== ""
        ? uploadMeta.upload_full_url
        : typeof uploadMeta.upload_param === "string" && uploadMeta.upload_param !== ""
          ? cdnUploadUrl(this.cdnBaseUrl, uploadMeta.upload_param, filekey)
          : "";
    if (rawTargetUrl === "") {
      throw new WeixinApiError("WeChat getuploadurl returned no upload URL", -1);
    }
    const targetUrl = assertTrustedWeixinCdnUrl(rawTargetUrl, this.cdnBaseUrl, "upload_full_url");
    const encrypted = encryptAesEcb(plaintext, aesKey);
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("WeChat upload aborted");
      }
      try {
        const res = await this.doFetch(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array(encrypted),
          redirect: "error",
          signal: combinedSignal(DEFAULT_CDN_TIMEOUT_MS, signal),
        });
        if (res.status >= 400 && res.status < 500) {
          throw new WeixinApiError(`WeChat CDN upload HTTP ${res.status}`, res.status);
        }
        if (!res.ok) {
          lastError = new WeixinApiError(`WeChat CDN upload HTTP ${res.status}`, res.status);
          continue;
        }
        const downloadParam = res.headers.get("x-encrypted-param") ?? "";
        if (downloadParam === "") {
          lastError = new WeixinApiError("WeChat CDN upload missing x-encrypted-param header", -1);
          continue;
        }
        return {
          mediaType,
          name,
          uploaded: { downloadParam, aesKeyHex, aesKeyBase64, rawSize, cipherSize, rawMd5 },
        };
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : (error as Error);
        }
        if (error instanceof WeixinApiError && error.code >= 400 && error.code < 500) throw error;
        lastError = error as Error;
      }
    }
    throw lastError ?? new Error("WeChat CDN upload failed");
  }

  /// Download and optionally AES-128-ECB decrypt media bytes from the WeChat CDN, validating every
  /// HTTPS origin hop and enforcing `maxBytes` while streaming before buffering.
  async downloadMedia(
    desc: {
      fullUrl?: string | null;
      encryptQueryParam?: string | null;
      aesKeyBase64?: string | null;
      aesKeyHex?: string | null;
    },
    opts: { maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<Uint8Array> {
    const rawUrl =
      typeof desc.fullUrl === "string" && desc.fullUrl !== ""
        ? desc.fullUrl
        : typeof desc.encryptQueryParam === "string" && desc.encryptQueryParam !== ""
          ? cdnDownloadUrl(this.cdnBaseUrl, desc.encryptQueryParam)
          : "";
    if (rawUrl === "") throw new Error("WeChat media has no download URL");
    const key = parseAesKey(desc.aesKeyBase64, desc.aesKeyHex);
    const maxPlainBytes = opts.maxBytes ?? MAX_MEDIA_BYTES;
    const maxWireBytes = key !== null ? aesEcbPaddedSize(maxPlainBytes) : maxPlainBytes;
    const signal = combinedSignal(DEFAULT_CDN_TIMEOUT_MS, opts.signal);

    let currentUrl = assertTrustedWeixinCdnUrl(rawUrl, this.cdnBaseUrl, "media");
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      const next = await this.doFetch(currentUrl, { method: "GET", redirect: "manual", signal });
      if (next.status === 301 || next.status === 302 || next.status === 303 || next.status === 307 || next.status === 308) {
        await next.body?.cancel().catch(() => {});
        const loc = next.headers.get("location");
        if (!loc || hop === MAX_MEDIA_REDIRECTS) {
          throw new WeixinApiError("WeChat CDN download redirect rejected", next.status);
        }
        const resolved = new URL(loc, currentUrl).toString();
        currentUrl = assertTrustedWeixinCdnUrl(resolved, this.cdnBaseUrl, "media redirect");
        continue;
      }
      res = next;
      break;
    }
    if (!res) throw new WeixinApiError("WeChat CDN download failed", -1);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new WeixinApiError(`WeChat CDN download HTTP ${res.status}`, res.status);
    }
    const contentLength = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > maxWireBytes) {
      await res.body?.cancel().catch(() => {});
      throw new WeixinApiError("WeChat CDN download exceeds size limit", 413);
    }
    let raw: Buffer;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxWireBytes) {
            await reader.cancel().catch(() => {});
            throw new WeixinApiError("WeChat CDN download exceeds size limit", 413);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      raw = Buffer.concat(chunks, total);
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxWireBytes) {
        throw new WeixinApiError("WeChat CDN download exceeds size limit", 413);
      }
      raw = buf;
    }
    if (key === null) return new Uint8Array(raw);
    const plain = decryptAesEcb(raw, key);
    if (plain.byteLength > maxPlainBytes) {
      throw new WeixinApiError("WeChat CDN media exceeds size limit after decryption", 413);
    }
    return new Uint8Array(plain);
  }
}
