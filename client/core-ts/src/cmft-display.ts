// Human-readable display formatting for Comma for Teams (CMFT) inbound messages:
// shared by the client core (`entries.ts`, `chat-row.ts`) and station (`cmft.ts`, `read/views.ts`)
// so both newly ingested messages and legacy `<cmft-event>` rows show the real sender and clean body
// instead of `channel:user` and raw protocol envelopes.

export const CMFT_CHANNEL_PREFIX = "channel:";

const KNOWN_PROVIDER_PREFIXES = new Set([
  "Slack",
  "Feishu",
  "Lark",
  "Telegram",
  "WeChat",
  "QQ",
  "WeCom",
  "WhatsApp",
  "LINE",
  "Signal",
  "Discord",
  "iMessage",
]);

export function isGenericCmftSender(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === "" || lower === "user" || lower === "unknown" || lower === "a user";
}

export function isGenericChannelAuthor(author: string): boolean {
  if (!author.startsWith(CMFT_CHANNEL_PREFIX)) return false;
  return isGenericCmftSender(author.slice(CMFT_CHANNEL_PREFIX.length));
}

export function sanitizeCmftSenderLabel(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
}

export function channelDisplayName(channel: string): string | null {
  switch (channel.trim().toLowerCase()) {
    case "slack":
      return "Slack";
    case "feishu":
      return "Feishu";
    case "lark":
      return "Lark";
    case "qq":
      return "QQ";
    case "telegram":
      return "Telegram";
    case "wechat":
      return "WeChat";
    case "wecom":
      return "WeCom";
    case "whatsapp":
      return "WhatsApp";
    case "line":
      return "LINE";
    case "signal":
      return "Signal";
    case "discord":
      return "Discord";
    case "imessage":
      return "iMessage";
    case "cft":
    case "comma":
      return "Comma";
    default:
      return null;
  }
}

/// Strips the internal `channel:` namespace prefix from a CMFT message author; falls back to
/// `"Comma"` when the stored sender was the generic placeholder `"user"` / `"unknown"`.
export function cmftChannelAuthorName(author: string): string {
  const rest = author.startsWith(CMFT_CHANNEL_PREFIX)
    ? author.slice(CMFT_CHANNEL_PREFIX.length).trim()
    : author.trim();
  return isGenericCmftSender(rest) ? "Comma" : rest;
}

/// Strips leading `<system-reminder>...</system-reminder>` blocks prepended by Cue's delivery
/// pipeline while leaving any later mention inside user content untouched.
export function stripLeadingSystemReminders(raw: string): string {
  let s = raw.trimStart();
  const openTag = "<system-reminder>";
  const closeTag = "</system-reminder>";
  while (s.startsWith(openTag)) {
    const close = s.indexOf(closeTag);
    if (close < 0) break;
    s = s.slice(close + closeTag.length).trimStart();
  }
  return s.trim();
}

/// Parses Cue's `<Provider> message from <Name>[ in <where>]:\n<body>` framing line when present.
export function parseProviderMessageHeader(text: string): { sender: string | null; body: string } | null {
  const nl = text.indexOf("\n");
  if (nl <= 0) return null;
  const header = text.slice(0, nl).trimEnd();
  if (!header.endsWith(":")) return null;
  const marker = " message from ";
  const mIdx = header.indexOf(marker);
  if (mIdx <= 0) return null;
  const providerPrefix = header.slice(0, mIdx);
  if (!KNOWN_PROVIDER_PREFIXES.has(providerPrefix)) return null;
  const body = text.slice(nl + 1).trim();
  if (body === "") return null;
  const afterFrom = header.slice(mIdx + marker.length, header.length - 1);
  const inIdx = afterFrom.indexOf(" in ");
  const who = (inIdx >= 0 ? afterFrom.slice(0, inIdx) : afterFrom).trim();
  return { sender: isGenericCmftSender(who) ? null : who, body };
}

function readXmlAttr(tag: string, name: string): string {
  const needle = ` ${name}="`;
  const start = tag.indexOf(needle);
  if (start < 0) return "";
  const valStart = start + needle.length;
  const end = tag.indexOf('"', valStart);
  if (end < 0) return "";
  return tag.slice(valStart, end);
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function strOf(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

/// Extracts clean display text and a fallback sender name from legacy `entries.text` rows written
/// before `<cmft-event>` was split out into `cloud_channel_inbound.prompt_text`.
export function extractLegacyCmftDisplay(raw: string): { text: string; sender: string } | null {
  if (!raw.startsWith("<cmft-event ")) return null;
  const openEnd = raw.indexOf(">");
  if (openEnd < 0) return null;
  const head = raw.slice(0, openEnd + 1);
  const bid = readXmlAttr(head, "id");
  const channel = readXmlAttr(head, "channel");
  const eventKind = readXmlAttr(head, "event_kind");
  const closeMarker = bid !== "" ? `</cmft-event id="${bid}">` : "</cmft-event>";
  let closeIdx = raw.indexOf(closeMarker, openEnd + 1);
  let closeLen = closeMarker.length;
  if (closeIdx < 0) {
    const alt = "</cmft-event>";
    closeIdx = raw.indexOf(alt, openEnd + 1);
    closeLen = alt.length;
  }
  if (closeIdx < 0) return null;

  const envBody = raw.slice(openEnd + 1, closeIdx);
  let origin: Record<string, unknown> | null = null;
  for (const line of envBody.split("\n")) {
    if (line.startsWith("trusted_origin: ")) {
      try {
        origin = asObj(JSON.parse(line.slice("trusted_origin: ".length)));
      } catch {}
      break;
    }
  }

  const after = raw.slice(closeIdx + closeLen).trimStart();
  let rawBody = after;
  let trailing = "";
  if (bid !== "") {
    const bodyOpen = `--- cmft-body-${bid} ---\n`;
    const bodyClose = `\n--- /cmft-body-${bid} ---`;
    if (after.startsWith(bodyOpen)) {
      const rest = after.slice(bodyOpen.length);
      const endBody = rest.indexOf(bodyClose);
      if (endBody >= 0) {
        rawBody = rest.slice(0, endBody);
        trailing = rest.slice(endBody + bodyClose.length).trim();
      } else {
        rawBody = rest;
      }
    }
  }

  const stripped = stripLeadingSystemReminders(rawBody);
  const parsedHeader = parseProviderMessageHeader(stripped);
  let body = parsedHeader !== null ? parsedHeader.body : stripped;
  if (body === "" && origin !== null) {
    const srcText = strOf(origin, "source_text").trim();
    if (srcText !== "") body = srcText;
  }
  const parts: string[] = [];
  if (body !== "") parts.push(body);
  if (trailing !== "") parts.push(trailing);
  const text = parts.length > 0 ? parts.join("\n") : eventKind !== "" ? `[${eventKind}]` : "";

  let sender: string | null = null;
  const pctx = origin !== null ? asObj(origin.provider_context) : null;
  if (pctx !== null) {
    for (const key of ["sender_name", "from_username", "api_key_name"]) {
      const v = strOf(pctx, key);
      if (!isGenericCmftSender(v)) {
        sender = sanitizeCmftSenderLabel(v);
        break;
      }
    }
  }
  if (sender === null && parsedHeader?.sender && !isGenericCmftSender(parsedHeader.sender)) {
    sender = sanitizeCmftSenderLabel(parsedHeader.sender);
  }
  if (sender === null && origin !== null && strOf(origin, "source_actor_type").trim() === "agent") {
    sender = "Router";
  }
  if (sender === null && eventKind !== "" && eventKind !== "user_message") {
    sender = "Comma";
  }
  if (sender === null) {
    sender = channelDisplayName(channel || (origin !== null ? strOf(origin, "provider") : "")) ?? "Comma";
  }
  return { text, sender };
}

/// Preview-safe fallback for older stations that already truncated a legacy `<cmft-event>` `last.text`
/// to `LAST_CHARS` before `</cmft-event>` appeared.
export function extractLegacyCmftPreview(raw: string): { text: string; sender: string } | null {
  const full = extractLegacyCmftDisplay(raw);
  if (full !== null) return full;
  if (!raw.startsWith("<cmft-event ")) return null;
  const openEnd = raw.indexOf(">");
  const head = openEnd >= 0 ? raw.slice(0, openEnd + 1) : raw;
  const channel = readXmlAttr(head, "channel");
  const eventKind = readXmlAttr(head, "event_kind");
  let origin: Record<string, unknown> | null = null;
  if (openEnd >= 0) {
    for (const line of raw.slice(openEnd + 1).split("\n")) {
      if (line.startsWith("trusted_origin: ")) {
        try {
          origin = asObj(JSON.parse(line.slice("trusted_origin: ".length)));
        } catch {}
        break;
      }
    }
  }
  let sender: string | null = null;
  const pctx = origin !== null ? asObj(origin.provider_context) : null;
  if (pctx !== null) {
    for (const key of ["sender_name", "from_username", "api_key_name"]) {
      const v = strOf(pctx, key);
      if (!isGenericCmftSender(v)) {
        sender = sanitizeCmftSenderLabel(v);
        break;
      }
    }
  }
  if (sender === null && origin !== null && strOf(origin, "source_actor_type").trim() === "agent") {
    sender = "Router";
  }
  if (sender === null && eventKind !== "" && eventKind !== "user_message") {
    sender = "Comma";
  }
  const providerLabel = channelDisplayName(channel || (origin !== null ? strOf(origin, "provider") : "")) ?? "Comma";
  if (sender === null) sender = providerLabel;
  const srcText = origin !== null ? strOf(origin, "source_text").trim() : "";
  const text =
    srcText !== ""
      ? srcText
      : eventKind !== "" && eventKind !== "user_message"
        ? `[${eventKind}]`
        : `[${providerLabel}]`;
  return { text, sender };
}
