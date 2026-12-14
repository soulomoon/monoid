// Words and marks the clients show, decided here once (format.rs): numbers, times and durations in words, day
// headings, a thread's name, an agent's label, a model's maker, a runtime's efforts, a connect's state. Times are the
// viewer's local ones: `offsetMin` is their UTC offset at that moment (Host).
import { current, tr, type Lang } from "./i18n.ts";
import * as model from "./shapes/model.ts";
import * as reasoning from "./shapes/reasoning.ts";
import * as plain from "./plain.ts";
import * as titles from "./titles.ts";
import { get, local, localDay, str } from "./util.ts";

import * as format from "../../format.ts";
import { clock, fixed1, round } from "../../format.ts";
export { absoluteTime, bytes, clock, fixed1, round } from "../../format.ts";
export { local, localDay };
export { dateClockSeconds } from "./error.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/// The words for `key` in the current language (Rust keeps each once a language; here it is just said).
export function said(key: string): string {
  return tr(current(), key);
}

/// A day (YYYY-MM-DD) as people read a date: 11月2日, Nov 2.
export function monthDayOf(day: string): string {
  return format.monthDay(tr.bind(null, current()), Number(day.slice(5, 7)), Number(day.slice(8, 10)));
}

/// 950, 1.2K, 3.4M, 2.4B.
export function compactNumber(n: number): string {
  const cut = (v: number, unit: string) => {
    const s = fixed1(v);
    return `${s.endsWith(".0") ? s.slice(0, -2) : s}${unit}`;
  };
  if (n >= 1_000_000_000) return cut(n / 1_000_000_000, "B");
  if (n >= 1_000_000) return cut(n / 1_000_000, "M");
  if (n >= 1000) return cut(n / 1000, "K");
  return String(round(n));
}

/// A decimal kept as text, as people read it: "62500.0000000000" is 62,500, "12.5000" is 12.5; at most two decimals,
/// cut rather than rounded up. Text that is not a decimal stays as it is.
export function decimal(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return text;
  const whole = m[2]!.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (m[3] ?? "").slice(0, 2).replace(/0+$/, "");
  const sign = m[1] && (whole !== "0" || fraction) ? "-" : "";
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

/// 850ms, 12 秒, 3 分 5 秒, 2 小时 4 分.
export function duration(ms: number): string {
  return durationIn(current(), ms);
}

export function durationIn(lang: Lang, ms: number): string {
  return format.durationIn(tr.bind(null, lang), ms);
}

/// 10月26日 04:12, local: a moment said whole, for what is shared of it.
export function dateClock(ms: number, offsetMin: number): string {
  const [, month, day] = local(ms, offsetMin);
  return tr(current(), "core-logic.format.date_time", { date: format.monthDay(tr.bind(null, current()), month, day), time: clock(ms, offsetMin) });
}

/// 14:05 today, 9/27 14:05 before.
export function dayClock(ms: number, now: number, offsetMin: number): string {
  const [, month, day] = local(ms, offsetMin);
  const time = clock(ms, offsetMin);
  return localDay(ms, offsetMin) === localDay(now, offsetMin) ? time : `${month}/${day} ${time}`;
}

/// 刚刚, 3 分钟前, 5 小时前, 昨天 14:05, 9月20日 14:05.
export function relativeTime(ms: number, now: number, offsetMin: number): string {
  return relativeTimeIn(current(), ms, now, offsetMin);
}

export function relativeTimeIn(lang: Lang, ms: number, now: number, offsetMin: number): string {
  return format.relativeTimeIn(tr.bind(null, lang), ms, now, offsetMin);
}

/// 1 分钟内, 40 分钟后, 3 小时后, 2 天后.
export function timeUntil(ms: number, now: number): string {
  return timeUntilIn(current(), ms, now);
}

export function timeUntilIn(lang: Lang, ms: number, now: number): string {
  return format.timeUntilIn(tr.bind(null, lang), ms, now);
}

/// A deadline's remaining time, to the minute, without a unit that is zero: 3 天 5 小时后, 3 天后, 6 小时 35 分钟后,
/// 1 小时后, 25 分钟后, 1 分钟内.
export function preciseTimeUntil(ms: number, now: number): string {
  const lang = current();
  const remaining = Math.max(ms - now, 0);
  const minutes = Math.floor(remaining / MINUTE);
  if (remaining < MINUTE) return tr(lang, "core-logic.format.until.minute");
  if (minutes < 60) return tr(lang, "core-logic.format.until.minutes", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? tr(lang, "core-logic.format.until.hours", { n: hours }) : tr(lang, "core-logic.format.until.hours_minutes", { h: hours, m: minutes % 60 });
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? tr(lang, "core-logic.format.until.days", { n: days }) : tr(lang, "core-logic.format.until.days_hours", { n: days, h: hours % 24 });
}

/// The figure on a spent quota chip. Its tip carries the exact refill in words.
export function refillShort(ms: number, now: number): string {
  const minutes = Math.max(0, round((ms - now) / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
}

/// When a quota window refills, in words.
export function refillsIn(ms: number, now: number): string {
  return refillsInLang(current(), ms, now);
}

export function refillsInLang(lang: Lang, ms: number, now: number): string {
  const minutes = round((ms - now) / MINUTE);
  if (minutes <= 0) return tr(lang, "core-logic.format.refill.now");
  if (minutes < 60) return tr(lang, "core-logic.format.refill.minutes", { n: minutes });
  const hours = Math.trunc(minutes / 60);
  if (hours < 24) {
    const m = minutes % 60;
    return m === 0 ? tr(lang, "core-logic.format.refill.hours", { n: hours }) : tr(lang, "core-logic.format.refill.hours_minutes", { h: hours, m });
  }
  const h = hours % 24;
  return h === 0 ? tr(lang, "core-logic.format.refill.days", { n: Math.trunc(hours / 24) }) : tr(lang, "core-logic.format.refill.days_hours", { n: Math.trunc(hours / 24), h });
}

/// A quota window's label in the viewer's language: the station names them in Chinese (5 小时, 每周 · Opus, 每月, 3 天, 试用, 赠送);
/// one it does not name so is shown as it is.
export function windowName(label: string, lang: Lang = current()): string {
  const m = /^([0-9]+) (小时|天)(.*)$/.exec(label);
  if (m) return tr(lang, m[2] === "小时" ? "core-logic.format.window.hours" : "core-logic.format.window.days", { n: Number(m[1]) }) + m[3];
  if (label.startsWith("每周")) return tr(lang, "core-logic.format.window.weekly") + label.slice(2);
  if (label.startsWith("每月")) return tr(lang, "core-logic.format.window.monthly") + label.slice(2);
  if (label.startsWith("试用")) return tr(lang, "core-logic.format.window.trial") + label.slice(2);
  if (label.startsWith("赠送")) return tr(lang, "core-logic.format.window.bonus") + label.slice(2);
  return label;
}

/// A quota window marked by its length (5H, W, M, 3D), and where it goes among the others. One that is a single
/// model's (每周 · Fable) is marked by the model, after the account's of its length: two chips both W told nothing apart.
export function windowMark(label: string): [string, number] {
  const of = label.indexOf(" · ");
  if (of >= 0 && label.slice(of + 3).trim() !== "") return [label.slice(of + 3).trim(), windowMark(label.slice(0, of))[1]];
  if (label.startsWith("每月") || label.startsWith("Monthly")) return ["M", 3];
  if (label.startsWith("每周") || label.startsWith("Weekly")) return ["W", 2];
  const lead = (unit: string) => {
    const at = label.indexOf(unit);
    if (at < 0) return null;
    const n = label.slice(0, at);
    return n !== "" && /^[0-9]+$/.test(n) ? n : null;
  };
  const h = lead(" 小时") ?? lead(" hour");
  if (h !== null) return [`${h}H`, 0];
  const d = lead(" 天") ?? lead(" day");
  return d !== null ? [`${d}D`, 1] : [label, 1];
}

/// When two windows share the same group suffix (5 小时 · Gemini and 每周 · Gemini), add the length mark so their chips
/// do not both read "Gemini", and keep each group's windows together in the order the groups appear. On a multi-pool
/// allowance (every window carrying a ` · ` suffix, such as Gemini, Claude / GPT and Pro's Argon week), single-window
/// model groups carry their length mark and group order the same way (`Argon W` after the pools).
export function windowMarks(labels: string[]): [string, number][] {
  const raw = labels.map(windowMark);
  const counts = new Map<string, number>();
  for (const [m] of raw) counts.set(m, (counts.get(m) ?? 0) + 1);
  const groups = new Map<string, number>();
  for (const [m] of raw) {
    if ((counts.get(m) ?? 0) > 1 && !groups.has(m)) groups.set(m, groups.size);
  }
  if (groups.size > 0 && labels.every((l) => l.includes(" · "))) {
    groups.clear();
    for (const [m] of raw) {
      if (!groups.has(m)) groups.set(m, groups.size);
    }
  }
  return labels.map((label, i) => {
    const [m, order] = raw[i]!;
    if (!groups.has(m)) return [m, order];
    const of = label.indexOf(" · ");
    if (of < 0) return [m, order];
    const [len] = windowMark(label.slice(0, of));
    return [`${m} ${len}`, (groups.get(m) ?? 0) * 10 + order];
  });
}

/// What a station says a window is (station/src/accounts/profiles.ts `QuotaWindowKind`): a few hours' or days' (its
/// length in `minutes`), a week's, a month's, a trial's, a bonus's, a plain limit, or premium requests.
export type QuotaWindowKind = "rolling" | "weekly" | "monthly" | "trial" | "bonus" | "limit" | "premium";
/// A window as a station tells it, of which a name and a mark read its Chinese `label` (all a station from before `kind`
/// says), what it is (`kind`, `minutes`) and whose (`group`: a model's or a pool's, Opus, Gemini).
export type QuotaWindowInput = {
  label?: unknown;
  kind?: unknown;
  group?: unknown;
  minutes?: unknown;
};

const WINDOW_KINDS: readonly string[] = ["rolling", "weekly", "monthly", "trial", "bonus", "limit", "premium"] satisfies QuotaWindowKind[];

const windowLabelOf = (w: QuotaWindowInput | null | undefined): string => (typeof w?.label === "string" ? w.label : "");

/// What its station says a window is, where that names it: null where it did not say (a station from before `kind`),
/// said a kind this core does not know, or a few hours' with no length. Then its label says.
function windowKindOf(w: QuotaWindowInput | null | undefined): QuotaWindowKind | null {
  const kind = typeof w?.kind === "string" && WINDOW_KINDS.includes(w.kind) ? (w.kind as QuotaWindowKind) : null;
  if (kind !== "rolling") return kind;
  const minutes = w?.minutes;
  return typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? kind : null;
}

/// A window's name and mark by what it is, whosever it is; null where its station did not say (windowKindOf).
function windowBase(w: QuotaWindowInput | null | undefined, lang: Lang): { name: string; mark: [string, number] } | null {
  switch (windowKindOf(w)) {
    case "rolling": {
      const minutes = w!.minutes as number;
      if (minutes <= 60 * 6) {
        const n = round(minutes / 60);
        return { name: tr(lang, "core-logic.format.window.hours", { n }), mark: [`${n}H`, 0] };
      }
      const n = round(minutes / 60 / 24);
      return { name: tr(lang, "core-logic.format.window.days", { n }), mark: [`${n}D`, 1] };
    }
    case "weekly":
      return { name: tr(lang, "core-logic.format.window.weekly"), mark: ["W", 2] };
    case "monthly":
      return { name: tr(lang, "core-logic.format.window.monthly"), mark: ["M", 3] };
    case "trial": {
      const t = tr(lang, "core-logic.format.window.trial");
      return { name: t, mark: [t, 1] };
    }
    case "bonus": {
      const t = tr(lang, "core-logic.format.window.bonus");
      return { name: t, mark: [t, 1] };
    }
    case "premium": {
      const t = tr(lang, "core-logic.format.window.premium");
      return { name: t, mark: [t, 1] };
    }
    case "limit": {
      const t = tr(lang, "core-logic.format.window.limit");
      return { name: t, mark: [t, 1] };
    }
    default:
      return null;
  }
}

/// Whose a window is: what its station said, else, where it did not say what the window is, what its label says after
/// ` · ` (每周 · Opus); "" the account's own.
function windowGroupOf(w: QuotaWindowInput | null | undefined): string {
  if (typeof w?.group === "string" && w.group.trim() !== "") return w.group.trim();
  if (windowKindOf(w) !== null) return "";
  const label = windowLabelOf(w);
  const of = label.indexOf(" · ");
  return of >= 0 ? label.slice(of + 3).trim() : "";
}

/// A window's mark by its length alone, whosever it is (5H, W): what tells two of one group apart.
function windowLengthMark(w: QuotaWindowInput | null | undefined, lang: Lang): [string, number] {
  const base = windowBase(w, lang);
  if (base !== null) return base.mark;
  const label = windowLabelOf(w);
  const of = label.indexOf(" · ");
  return windowMark(of >= 0 ? label.slice(0, of) : label);
}

/// A window's name in the viewer's language, of what its station says it is and whose (5 hours · Gemini, Weekly ·
/// Opus); of its label alone where it did not say (windowName).
export function windowNameFor(w: QuotaWindowInput | null | undefined, lang: Lang = current()): string {
  const base = windowBase(w, lang);
  if (base === null) return windowName(windowLabelOf(w), lang);
  const group = windowGroupOf(w);
  return group !== "" ? `${base.name} · ${group}` : base.name;
}

/// A window's mark and where it goes among the others (windowMark), of what its station says it is and whose: one of a
/// group marked by the group, after the account's of its length.
export function windowMarkFor(w: QuotaWindowInput | null | undefined, lang: Lang = current()): [string, number] {
  const base = windowBase(w, lang);
  if (base === null) return windowMark(windowLabelOf(w));
  const group = windowGroupOf(w);
  return group !== "" ? [group, base.mark[1]] : base.mark;
}

/// The marks of an allowance's windows, as windowMarks makes them of their labels: two of one group (5 hours · Gemini
/// and Weekly · Gemini) told apart by their length, and on a multi-pool allowance (every window a group's) each group's
/// windows together, in the order the groups appear.
export function windowMarksFor(windows: readonly (QuotaWindowInput | null | undefined)[], lang: Lang = current()): [string, number][] {
  const raw = windows.map((w) => windowMarkFor(w, lang));
  const counts = new Map<string, number>();
  for (const [m] of raw) counts.set(m, (counts.get(m) ?? 0) + 1);
  const groups = new Map<string, number>();
  for (const [m] of raw) {
    if ((counts.get(m) ?? 0) > 1 && !groups.has(m)) groups.set(m, groups.size);
  }
  if (groups.size > 0 && windows.every((w) => windowGroupOf(w) !== "")) {
    groups.clear();
    for (const [m] of raw) {
      if (!groups.has(m)) groups.set(m, groups.size);
    }
  }
  return windows.map((w, i) => {
    const [m, order] = raw[i]!;
    if (!groups.has(m) || windowGroupOf(w) === "") return [m, order];
    const [len] = windowLengthMark(w, lang);
    return [`${m} ${len}`, (groups.get(m) ?? 0) * 10 + order];
  });
}

/// Bytes in gigabytes, one decimal below 100.
export function gb1(bytes: number): string {
  const g = bytes / 1024 ** 3;
  return bytes >= 100 * 1024 ** 3 ? `${round(g)} GB` : `${fixed1(g)} GB`;
}

/// Bytes as whole gigabytes.
export function gb(value: number): string {
  return `${round(value / 1024 ** 3)} GB`;
}

/// A day's heading: 今天, 昨天, 星期三 (this week), 9月20日.
export function dayLabel(ms: number, now: number, offsetMin: number): string {
  return dayLabelIn(current(), ms, now, offsetMin);
}

export function dayLabelIn(lang: Lang, ms: number, now: number, offsetMin: number): string {
  return format.dayLabelIn(tr.bind(null, lang), ms, now, offsetMin);
}

/// Slack mentions and spacing out, for a title.
export function cleanText(text: string): string {
  return titles.splitWhitespace(titles.withoutMentions(text)).join(" ");
}

/// A message's text as plain words on a line, for where it is shown in brief (a chat's row, a notice): plain.ts
/// plainText, in this client's words.
export function plainText(text: string): string {
  const words = (k: string) => tr(current(), `core-views.plain.${k}`);
  return plain.plainText(text, { link: words("link"), image: words("image"), file: words("file") });
}

/// Rust's `split_whitespace`: Unicode white space.
export const splitWhitespace = titles.splitWhitespace;


/// Where a Slack, Feishu, WeChat, Telegram, Comma or group thread is, in words (titles.ts placeName); null for a still.fail chat.
export function placeName(surface: string, channel: string, channelName: string): string | null {
  return titles.placeName(surface, channel, channelName, {
    directMessage: tr(current(), "core-views.direct_message"),
    feishu: tr(current(), "core-logic.format.thread.feishu"),
    weixin: tr(current(), "core-logic.format.thread.weixin"),
    telegram: tr(current(), "core-logic.format.thread.telegram"),
  });
}

/// The platform of a thread that is not a still.fail chat, by its surface (`feishu:…`, `weixin:…`, `telegram:…`, `comma:…`, `group:…`,
/// else Slack's) or a Feishu/WeChat/Telegram chat's id: a Place's `surface`, the mark the app draws it with.
export function placeKind(surface: string, channel: string): "feishu" | "weixin" | "telegram" | "comma" | "group" | "slack" {
  if (surface.startsWith("feishu:") || isFeishuChat(channel)) return "feishu";
  if (surface.startsWith("weixin:") || isWeixinChat(channel)) return "weixin";
  if (surface.startsWith("telegram:") || isTelegramChat(channel)) return "telegram";
  if (surface.startsWith("comma:")) return "comma";
  if (surface.startsWith("group:")) return "group";
  return "slack";
}

/// What a chat is called, as its station calls it (read/views.ts titleOf): the name people gave it, else the one its
/// agent gave it; a chat of still.fail's own is a new chat until it has one, the same all along; a Slack or Feishu
/// thread the first line a person wrote in it, else its channel.
export function chatTitle(thread: unknown): string {
  const words = { untitled: tr(current(), "core-views.new_chat"), directMessage: tr(current(), "core-views.direct_message") };
  return titles.chatTitle(thread as titles.Titled, str(get(thread, "firstText")) ?? null, str(get(thread, "channelName")) ?? null, words);
}

function findThread(threads: unknown[], channel: string, ts: string): unknown {
  return threads.find((t) => str(get(t, "channel")) === channel && str(get(t, "threadTs")) === ts);
}

/// A thread named for people: where (a still.fail chat by its title, chatTitle; a Slack or Feishu thread by its place,
/// placeName) and when it began.
export function threadName(threads: unknown[], channel: string, threadTs: string, offsetMin: number): [string, string] {
  const thread = findThread(threads, channel, threadTs);
  const parsed = Number(threadTs);
  // A Feishu thread's ts is a message's id: it began when its thread was made.
  const made = get(thread, "createdAt");
  const started = Number.isFinite(parsed) && threadTs.trim() !== "" ? parsed * 1000 : typeof made === "number" ? made : 0;
  const [, month, day] = local(started, offsetMin);
  const when = tr(current(), "core-logic.format.date_time", { date: format.monthDay(tr.bind(null, current()), month, day), time: clock(started, offsetMin) });
  return [threadWhere(thread, channel), when];
}

function threadWhere(thread: unknown, channel: string): string {
  const own = titles.isOwnChannel(channel);
  // (a thread its station has not told of is a Slack one by its channel)
  return own ? chatTitle({ ...(thread as object), surface: "chat" }) : placeName(str(get(thread, "surface")) || "slack", channel, str(get(thread, "channelName")) ?? "") ?? `#${channel}`;
}

/// A Feishu chat's id (`oc_…`).
export const isFeishuChat = titles.isFeishuChat;

/// A WeChat chat's id (`…@im.wechat` or `wxid_…`).
export const isWeixinChat = titles.isWeixinChat;

/// A Telegram chat's id (`tg_<chat id>`, negative for a group).
export const isTelegramChat = titles.isTelegramChat;

/// "C0OPS/1727.0001" → its channel and thread; a Feishu chat's "oc_…/om_…", a WeChat chat's "…@im.wechat/…" or a Telegram
/// chat's "tg_<id>/tg_<id>" (a forum topic's "tg_<id>/tg_<id>.t<topic>") too.
export function splitThread(address: string): [string, string] | null {
  const slash = address.indexOf("/");
  if (slash < 0) return null;
  const channel = address.slice(0, slash);
  const ts = address.slice(slash + 1);
  if (isFeishuChat(channel)) return /^[A-Za-z0-9_-]+$/.test(ts) ? [channel, ts] : null;
  if (isTelegramChat(channel)) return ts === channel || (ts.startsWith(`${channel}.t`) && /^[0-9]{1,12}$/.test(ts.slice(channel.length + 2))) ? [channel, ts] : null;
  if (isWeixinChat(channel)) {
    if (ts === channel) return [channel, ts];
    if (ts.startsWith(`${channel}.`)) {
      const rest = ts.slice(channel.length + 1);
      return /^[A-Za-z0-9._-]+$/.test(rest) ? [channel, ts] : null;
    }
    return !isWeixinChat(ts) && /^[A-Za-z0-9._-]+$/.test(ts) ? [channel, ts] : null;
  }
  const dot = ts.indexOf(".");
  const valid = /^[A-Z0-9]+$/.test(channel) && dot > 0 && dot < ts.length - 1 && /^[0-9]+$/.test(ts.slice(0, dot)) && /^[0-9]+$/.test(ts.slice(dot + 1));
  return valid ? [channel, ts] : null;
}

/// A Slack workspace as the station's connects know it; a Feishu connect (by `feishu:<id>`): its tenant and its
/// AppLink's origin.
export type SlackWorkspace = { name: string; url: string | null };

/// Where Feishu's (or Lark's) links open its app.
export const feishuApplink = (domain: string | null | undefined) => (domain === "lark" ? "https://applink.larksuite.com" : "https://applink.feishu.cn");

/// A Feishu chat's link in Feishu, `applink`: its connect's (feishuApplink).
export const feishuChatUrl = (applink: string, channel: string) => `${applink}/client/chat/open?openChatId=${encodeURIComponent(channel)}`;

/// A Slack message's link into Slack's app (its deep link, which opens there without a browser's page first): the
/// message `ts` of channel `channel` in workspace `team`, in its thread `threadTs` when it is a reply.
export function slackAppUrl(team: string, channel: string, ts: string, threadTs: string): string {
  const e = encodeURIComponent;
  const reply = threadTs !== ts ? `&thread_ts=${e(threadTs)}` : "";
  return `slack://channel?team=${e(team)}&id=${e(channel)}&message=${e(ts)}${reply}`;
}

/// A Slack team's id (`T…`, an Enterprise Grid's `E…`), told apart from a connect's own id.
const SLACK_TEAM = /^[TE][A-Z0-9]{6,}$/;

const MAX_COMMA_LINK = 2048;
const COMMA_WEB_LINK = /^https:\/\/[A-Za-z0-9._-]+(?::\d{1,5})?(?:[/?#][^\s\u0000-\u001f]*)?$/;
const COMMA_APP_LINK = /^comma(?:-[a-z0-9-]+)?:\/\/task\/?\?[^\s#\u0000-\u001f]+$/;

/// Validates `links` of a Comma Task thread (`web`: https page, `app`: `comma*://task?…`).
export function commaLinks(raw: unknown): { url: string | null; app: string | null } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { url: null, app: null };
  const w = str(get(raw, "web"));
  const a = str(get(raw, "app"));
  const url = typeof w === "string" && w.length <= MAX_COMMA_LINK && COMMA_WEB_LINK.test(w) ? w : null;
  const app = typeof a === "string" && a.length <= MAX_COMMA_LINK && COMMA_APP_LINK.test(a) ? a : null;
  return { url, app };
}

/// A page's thread lookups stop at the first match. Keep the prefix already passed for the next
/// address, including the first string name (even "") per channel only for messages sent elsewhere.
export class ThreadPlaces {
  readonly #threads: unknown[];
  readonly #exact = new Map<string, unknown>();
  #named: Map<string, unknown> | undefined;
  #next = 0;

  constructor(threads: unknown[], withNames = false) {
    this.#threads = threads;
    if (withNames) this.#named = new Map();
  }

  #rememberName(channel: string, thread: unknown): boolean {
    if (!this.#named || typeof get(thread, "channelName") !== "string") return false;
    if (!this.#named.has(channel)) this.#named.set(channel, thread);
    return true;
  }

  find(channel: string, ts?: string): unknown {
    // Exact lookups need no names. A later channel lookup must also see the prefix they passed.
    if (ts === undefined && !this.#named) {
      this.#named = new Map();
      for (let i = 0; i < this.#next; i++) {
        const thread = this.#threads[i];
        const ch = str(get(thread, "channel"));
        if (ch !== undefined) this.#rememberName(ch, thread);
      }
    }
    const known = ts === undefined ? this.#named?.get(channel) : this.#exact.get(threadKey(channel, ts));
    if (known !== undefined) return known;
    while (this.#next < this.#threads.length) {
      const thread = this.#threads[this.#next++];
      const ch = str(get(thread, "channel"));
      if (ch === undefined) continue;
      const at = str(get(thread, "threadTs"));
      if (at !== undefined) {
        const key = threadKey(ch, at);
        if (!this.#exact.has(key)) this.#exact.set(key, thread);
      }
      const named = this.#rememberName(ch, thread);
      if (ch === channel && (ts === undefined ? named : at === ts)) return thread;
    }
    return undefined;
  }
}

// A raw row can have slashes in either field.
const threadKey = (channel: string, ts: string) => `${channel.length}:${channel}${ts}`;

/// A thread a history entry came from or went to: its name, where it is, and the way there (`app`: into Slack's app,
/// at `message` when it is one of the thread's, else at its root).
export function place(threads: unknown[] | ThreadPlaces, address: string, _offsetMin: number, workspaces: Map<string, SlackWorkspace>, message: string | null = null): unknown {
  const split = splitThread(address);
  if (!split) return null;
  const [channel, ts] = split;
  const thread = threads instanceof ThreadPlaces ? threads.find(channel, ts) : findThread(threads, channel, ts);
  const n = threadWhere(thread, channel);
  const first = (get(thread, "sessions") as unknown[] | undefined)?.[0];
  const session = str(get(first, "session")) ?? null;
  if (titles.isOwnChannel(channel)) return { name: n, surface: "chat", session };
  const surface = str(get(thread, "surface"));
  if (isFeishuChat(channel) || surface?.startsWith("feishu:")) {
    const connect = surface?.startsWith("feishu:") ? workspaces.get(surface) : undefined;
    return { name: n, surface: "feishu", session, url: feishuChatUrl(connect?.url ?? feishuApplink(null), channel) };
  }
  if (isWeixinChat(channel) || surface?.startsWith("weixin:")) {
    return { name: str(get(thread, "channelName")) || tr(current(), "core-logic.format.thread.weixin"), surface: "weixin", session };
  }
  if (isTelegramChat(channel) || surface?.startsWith("telegram:")) {
    return { name: str(get(thread, "channelName")) || tr(current(), "core-logic.format.thread.telegram"), surface: "telegram", session };
  }
  // A Comma Task is in no channel (`TASK`) and opens in no Slack: Comma by name (placeName's) and mark (originOf's rule),
  // with validated web/app links when Comma gave them.
  if (surface?.startsWith("comma:")) {
    const { url, app } = commaLinks(get(thread, "links"));
    return { name: n, surface: "comma", session, ...(url !== null ? { url } : {}), ...(app !== null ? { app } : {}) };
  }
  // A group connect's conversation: by its name, no #, Group's mark.
  if (surface?.startsWith("group:")) return { name: str(get(thread, "channelName")) || tr(current(), "core-views.group"), surface: "group", session };
  const teamId = surface?.startsWith("slack:") ? surface.slice(6) : null;
  const team = teamId !== null ? workspaces.get(teamId) : undefined;
  const teamName = team && team.name !== "" ? team.name : null;
  const named = teamName === null ? n : n.startsWith("#") ? `${teamName}${n}` : `${teamName} ${n}`;
  // (a surface names its team once the station knows it: "slack:<connect id>" before, which no workspace is known by.
  // A team this station has no connect of, as a thread of a connect lent by another station of the workspace, is still
  // reached by its id: Slack's web client by the team's id, its app by the same)
  const known = team !== undefined || (teamId !== null && SLACK_TEAM.test(teamId));
  const url = team?.url ? `${team.url.replace(/\/+$/, "")}/archives/${channel}/p${ts.replaceAll(".", "")}`
    : known ? `https://app.slack.com/client/${teamId}/${channel}/thread/${channel}-${ts}` : null;
  const app = known ? slackAppUrl(teamId!, channel, message || ts, ts) : null;
  return { name: named, surface: "slack", session, url, ...(app !== null ? { app } : {}) };
}

/// Who made a model, by its name: [id, name] for its mark; null when the marks do not know it.
export function makerOf(modelName: string): [string, string] | null {
  const lower = modelName.toLowerCase();
  const sidekick = lower.startsWith("fusion-") ? lower.indexOf("-sidekick-", 7) : -1;
  const m = sidekick > 7 ? lower.slice(7, sidekick) : lower;
  const has = (words: string[]) => words.some((w) => m.includes(w));
  const o = m.startsWith("o") && /^[0-9]/.test(m.slice(1));
  const id = has(["claude", "opus", "sonnet", "haiku", "fable"]) ? "anthropic"
    : has(["gpt", "codex", "openai"]) || o ? "openai"
    : has(["deepseek"]) ? "deepseek"
    : has(["qwen", "qwq"]) ? "qwen"
    : has(["glm", "zhipu"]) ? "zhipu"
    : has(["gemini", "gemma"]) ? "gemini"
    : has(["kimi", "moonshot"]) ? "kimi"
    : has(["minimax", "abab"]) ? "minimax"
    : has(["grok"]) ? "xai"
    : has(["composer"]) ? "cursor"
    : /^swe-/.test(m) ? "devin"
    : null;
  return id === null ? null : [id, makerName(id)!];
}

/// The marks of the labs models.dev names otherwise (its `maker`: google's is Gemini's mark).
const LAB_MARKS: Record<string, string> = { google: "gemini", moonshotai: "kimi", zhipuai: "zhipu", alibaba: "qwen", inclusionai: "ant-ling" };

/// A maker by its mark's id, as people call it; null for one not known here.
function makerName(id: string): string | null {
  switch (id) {
    case "anthropic": return "Anthropic";
    case "openai": return "OpenAI";
    case "deepseek": return "DeepSeek";
    case "qwen": return "Qwen";
    case "zhipu": return said("core-logic.format.maker.zhipu");
    case "gemini": return "Google";
    case "kimi": return "Kimi";
    case "minimax": return "MiniMax";
    case "xai": return "xAI";
    case "cursor": return "Cursor";
    case "devin": return "Cognition";
    case "ant-ling": return "Ant Ling";
    case "xiaomi": return said("core-logic.format.maker.xiaomi");
    case "meta": return "Meta";
    case "stepfun": return said("core-logic.format.maker.stepfun");
    case "tencent": return said("core-logic.format.maker.tencent");
    case "meituan": return said("core-logic.format.maker.meituan");
    case "acp": return "ACP";
    default: return null;
  }
}

/// Who made a model as the model catalog says (the station's `modelMakers`: `lab` as models.dev names it, `labName`
/// as its own API is called), [id, name] for its mark: a lab named otherwise by the marks by theirs.
export function labMaker(lab: string, labName: string | null): [string, string] {
  const id = LAB_MARKS[lab] ?? lab;
  return [id, makerName(id) ?? labName ?? lab.split("-").map((w) => (w === "" ? w : w[0]!.toUpperCase() + w.slice(1))).join(" ")];
}

/// How an agent is named: its model as people call it and its effort (GPT-6 Astra · medium).
export function agentLabel(modelId: string | null | undefined, effort: string | null | undefined): string {
  const m = modelId ? model.name(modelId) : tr(current(), "core-logic.format.default_model");
  return effort ? `${m} · ${effort}` : m;
}

/// How hard a model thinks as it is said (high: 高, High), as the model's picker says it; one the words do not know, as
/// it is spelled, its first letter up.
export function effortLabel(effort: string): string {
  const key = `web-main.model.effortLevel.${effort}`;
  const words = said(key);
  if (words !== key) return words;
  return effort === "" ? effort : effort[0]!.toUpperCase() + effort.slice(1);
}

/// How hard a runtime's models can think, lowest first.
export function efforts(runtime: string): string[] {
  return reasoning.fallback(runtime);
}

/// The runtimes a chat can run on, in the order they are offered.
export const RUNTIMES = ["claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx", "acp", "mar", "codebuddy"];

/// The runtimes by name, the same in every language.
const RUNTIME_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", dsh: "DeepSeek Harness", grok: "Grok Build", cursor: "Cursor", devin: "Devin", hermes: "Hermes Agent", agy: "Antigravity CLI", pi: "Pi", copilot: "GitHub Copilot", kiro: "Kiro", fx: "fx", acp: "ACP", mar: "Monoid Agent Runtime", codebuddy: "CodeBuddy Code" };

export function runtimeLabel(runtime: string): string {
  return RUNTIME_NAMES[runtime] ?? "Claude Code";
}

/// The runtimes by their short names (the app's accounts page's tags): said where how a model runs follows its name in
/// a model control's panel, and only there; everywhere else, its control and its menu among them, the full name, where
/// the short one is learned from (the user, 2026-11-10: 「agent runtime 可以用缩写，比如 CC，DSH」).
const RUNTIME_SHORT: Record<string, string> = { claude: "CC", codex: "Codex", dsh: "DSH", grok: "GROK", cursor: "Cursor", devin: "Devin", hermes: "Hermes", agy: "AGY", pi: "Pi", copilot: "Copilot", kiro: "Kiro", fx: "fx", acp: "ACP", mar: "MAR", codebuddy: "CodeBuddy" };

export function runtimeShort(runtime: string): string {
  return RUNTIME_SHORT[runtime] ?? "CC";
}

/// A connect's link to its platform in words, and its dot.
export function connection(state: unknown, kind?: string | null): [string, string] {
  switch (str(get(state, "state")) ?? "") {
    case "connected":
      return [said("core-logic.format.connection.connected"), "online"];
    case "reconnecting":
      return [said("core-logic.format.connection.reconnecting"), "busy"];
    case "starting":
      return [said("core-logic.format.connection.starting"), "busy"];
    case "error":
      return [said("core-logic.format.connection.error"), "error"];
    case "disabled":
      return [said("core-logic.format.connection.disabled"), "offline"];
    default:
      return [said(kind === "feishu" ? "core-logic.format.connection.no_feishu" : kind === "weixin" ? "core-logic.format.connection.no_weixin" : kind === "telegram" ? "core-logic.format.connection.no_telegram" : kind === "comma" ? "core-logic.format.connection.no_comma" : kind === "group" ? "core-logic.format.connection.no_group" : "core-logic.format.connection.no_slack"), "offline"];
  }
}

/// How a connect's conversations become sessions, in words: its line, and its short form.
export function modeText(mode: string, requireMention: boolean): [string, string] {
  if (mode === "multi-session") return [said("core-logic.format.mode.multi"), said("core-logic.format.mode.multi")];
  return requireMention
    ? [said("core-logic.format.mode.single_mention"), said("core-logic.format.mode.single")]
    : [said("core-logic.format.mode.single_all"), said("core-logic.format.mode.single")];
}

/// Why a turn failed, in words, from its `detail`.
export function failureText(detail: string): string {
  switch (detail.split(":")[0]!.trim()) {
    case "rate_limit": {
      const model = modelLimitOf(detail);
      return model !== null ? tr(current(), "core-logic.format.failure.model_limit", { model }) : said("core-logic.format.failure.rate_limit");
    }
    case "overloaded":
      return said("core-logic.format.failure.overloaded");
    case "network":
      return said("core-logic.format.failure.network");
    case "context":
      return said("core-logic.format.failure.context");
    case "auth":
      return said("core-logic.format.failure.auth");
    case "refused":
      return said("core-logic.format.failure.refused");
    case "blocked":
      return said("core-logic.format.failure.blocked");
    case "denied":
      return said("core-logic.format.failure.denied");
    case "model":
    case "model_unsupported":
      return said("core-logic.format.failure.model");
    case "exited":
      return said("core-logic.format.failure.exited");
    default:
      return said("core-logic.format.failure.other");
  }
}

/// The model whose own allowance a limit was, as the runtime named it (the station's agents/runtime.ts `modelLimitOf`):
/// "You've reached your Fable limit." is not the account's, whose quota then still shows room (#4365).
function modelLimitOf(text: string): string | null {
  const name = /\breached your ([\w.\- ]+?) limit\b/i.exec(text)?.[1]?.trim();
  return name && !/\b(?:usage|session|weekly|daily|monthly|spend|rate|\d+[- ]hour)\b/i.test(name) ? name : null;
}

/// A status in words, and its tone.
export function statusText(status: string): [string, string] {
  switch (status) {
    case "running":
      return [said("core-logic.format.status.running"), "accent"];
    case "queued":
      return [said("core-logic.format.status.queued"), "accent"];
    case "final":
      return [said("core-logic.format.status.final"), "green"];
    case "block":
      return [said("core-logic.format.status.block"), "blue"];
    case "decision":
      return [said("core-logic.format.status.decision"), "blue"];
    case "failed":
      return [said("core-logic.format.status.failed"), "red"];
    case "unexpected":
      return [said("core-logic.format.status.unexpected"), "red"];
    case "aborted":
      return [said("core-logic.format.status.aborted"), "neutral"];
    default:
      return [said("core-logic.format.status.idle"), "neutral"];
  }
}

/// A profile's last check in words, and its tone.
export function checkText(check: unknown): [string, string] {
  const state = str(get(check, "state"));
  if (state === undefined) return [said("core-logic.format.check.none"), "neutral"];
  if (state === "ok") return [said("core-logic.format.check.ok"), "green"];
  if (state === "login") return [said("core-logic.format.check.login"), "amber"];
  if (state === "failed") return [said("core-logic.format.check.failed"), "red"];
  return [said("core-logic.format.check.unknown"), "neutral"];
}

/// A process's state in words.
export function processText(process: string): string {
  if (process === "running") return said("core-logic.format.process.running");
  if (process === "warm") return said("core-logic.format.process.warm");
  return said("core-logic.format.process.released");
}
