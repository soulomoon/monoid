// A station's notice as a code (client/i18n/notice-code.ts, the station's own declaration too), said in the reader's
// language: the notice a chat shows (notice.ts `noticeOf`'s), made from the code and the station's text beside it, and
// what the chat does of it (external or reportable, the software it updates), as client/i18n/notice-codes.json says of
// its key. A code that is not valid whole (its key, every value, as the declaration says) is not used: the chat says
// the station's text, read as `noticeOf` reads it, as it does for every entry from before codes.
import CLASSES from "../../i18n/notice-codes.json" with { type: "json" };
import type { NoticeArg, NoticeCode } from "../../i18n/notice-code.ts";
import { current, has, tr, type Lang } from "./i18n.ts";
import { noticeOf } from "./notice.ts";

export type { NoticeArg, NoticeCode } from "../../i18n/notice-code.ts";

/// A notice as a chat shows it (notice.ts `noticeOf`).
export type NoticeView = ReturnType<typeof noticeOf>;

/// What the chat does of a coded notice beside showing it: a failure not still.fail's to report (`external`), and the
/// runtime a failure is about, to repair or update it (`software`).
export type NoticeClass = { external: boolean; software: { runtime: string; preferRepair: boolean } | null };

type Entry = {
  external?: true | string;
  profileAction?: "auth" | "refused";
  software?: { runtime: string; preferRepair: boolean };
  pill?: string;
  short?: string;
  mark?: string;
  openedChat?: true;
};
const TABLE = CLASSES as Record<string, Entry>;

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const NAME = /\{([A-Za-z0-9_]+)\}/g;
const MAX_TEXT = 4000;
const MAX_LIST = 100;
/// How many codes may be nested in each other (the code itself the first, as the station's checker counts).
const MAX_DEPTH = 4;
/// Of the top-level code's members, those only it may have; a nested code has `key` and `args` alone.
const TOP = ["key", "args", "failed", "restAt"];
const NESTED = ["key", "args"];
/// Whether a code was valid (codes are immutable shared values: said once per object, not at each rebuild of a chat).
const VALID = new WeakMap<object, boolean>();

/// The reasons that make a notice failing for them not still.fail's (notice.ts `EXTERNAL_START_REASONS`,
/// `EXTERNAL_COMPACT_REASONS`): a provider's or an account's. Not a lost connection: the station says so of a local
/// startup timeout too.
const EXTERNAL_REASONS = ["station.failure.auth", "station.failure.refused", "station.failure.blocked", "station.failure.denied", "station.failure.rateLimit", "station.failure.overloaded", "station.failure.context"];
const RULES: Record<string, (why: NoticeArg | undefined) => boolean> = {
  startReason: (why) => isCode(why) && EXTERNAL_REASONS.includes(why.key),
  compactReason: (why) => isCode(why) && (EXTERNAL_REASONS.includes(why.key) || why.key === "station.context.tooShort"),
  codexUpdateReason: (why) => isCode(why) && why.key === "station.notice.codexDifferentPath",
};

function isCode(v: unknown): v is NoticeCode {
  return v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as { key?: unknown }).key === "string";
}

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/// The `{names}` the en words of `key` take (each form of words that change with a number), each once.
function namesOf(key: string): Set<string> {
  const out = new Set<string>();
  // (with no values given, the words come back as they are written: every `{name}` in them)
  const words = [tr("en", key), tr("en", key, { n: 1 })];
  for (const w of words) {
    NAME.lastIndex = 0;
    for (let m = NAME.exec(w); m !== null; m = NAME.exec(w)) out.add(m[1]!);
  }
  return out;
}

/// Whether `code` is a valid code (client/i18n/notice-code.ts): its key the station catalog's, its values
/// exactly the names its en words take, each valid.
export function validCode(code: unknown): code is NoticeCode {
  if (code === null || typeof code !== "object") return false;
  let ok = VALID.get(code);
  if (ok === undefined) VALID.set(code, (ok = validAt(code, 1)));
  return ok;
}

function validAt(code: unknown, depth: number): code is NoticeCode {
  if (depth > MAX_DEPTH || !isCode(code) || !KEY.test(code.key) || !has("en", code.key)) return false;
  if (Object.keys(code).some((k) => !(depth === 1 ? TOP : NESTED).includes(k))) return false;
  if (code.failed !== undefined && code.failed !== true) return false;
  const args = code.args;
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return false;
  const given = args === undefined ? [] : Object.keys(args);
  // (no values given as none: an empty `args` is no code's, as the station and the Pion station have it)
  if (args !== undefined && given.length === 0) return false;
  const names = namesOf(code.key);
  if (given.length !== names.size || given.some((n) => !names.has(n))) return false;
  return given.every((n) => validArg(args![n], depth + 1));
}

function validArg(v: unknown, depth: number): boolean {
  if (typeof v === "string") return v.length <= MAX_TEXT;
  if (typeof v === "number") return Number.isFinite(v);
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  if (own(v, "list")) {
    const list = (v as { list: unknown }).list;
    return Object.keys(v).length === 1 && Array.isArray(list) && list.length <= MAX_LIST && list.every((s) => typeof s === "string" && s.length <= MAX_TEXT);
  }
  return validAt(v, depth);
}

/// A code's words in `lang`: its values said first (a code in its own words, a list joined as `lang` joins one), each
/// code given its pill's words where `pills` (notice-codes.json) and it has one.
function said(code: NoticeCode, lang: Lang, pills: boolean): string {
  const pill = pills ? TABLE[code.key]?.pill : undefined;
  return tr(lang, pill ?? code.key, argsOf(code, lang, pills));
}

function argsOf(code: NoticeCode, lang: Lang, pills: boolean): Record<string, string | number> | undefined {
  if (code.args === undefined) return undefined;
  const out: Record<string, string | number> = {};
  for (const [name, v] of Object.entries(code.args)) out[name] = argSaid(v, lang, pills);
  return out;
}

function argSaid(v: NoticeArg, lang: Lang, pills: boolean): string | number {
  if (typeof v === "string" || typeof v === "number") return v;
  if (isCode(v)) return said(v, lang, pills);
  return v.list.join(tr(lang, "station.list.separator"));
}

/// The pill's own words of a notice whose key has them (notice-codes.json `pill`, `short`): its values as the notice's,
/// a balance in credits said as its number where the pill says credits already (en: the station's text path,
/// notice.ts `OVERAGE_NOTICES`, does so too); one whose `why` is said by nothing (a bare update failure) its words
/// without it.
function pillSaid(pill: string, code: NoticeCode, lang: Lang): string {
  const args = argsOf(code, lang, true) ?? {};
  const credits = code.args?.credits;
  if (lang === "en" && isCode(credits) && credits.key === "station.notice.creditsBalance") {
    const balance = credits.args?.balance;
    if (typeof balance === "string" || typeof balance === "number") args.credits = balance;
  }
  if (pill === "core-views.notice.codexUpdateFailed" && (args.why === undefined || String(args.why).trim() === "")) return tr(lang, "core-views.notice.codexUpdateFailedBare");
  return tr(lang, pill, args);
}

/// What notice-codes.json says of a code as a notice; of a `station.notice.cannotStartWhy`, its `why`'s software and
/// pill where that has either (station.updates.codexMissingHostChat makes it Codex's to repair). Only a start failure
/// takes its reason's: a pill says "Couldn't start the agent", and the text path (notice.ts `softwareNoticeTarget`)
/// knows Codex's missing part only after that, so another failure with the same reason (a compact's) keeps its own.
function entryOf(code: NoticeCode): { entry: Entry; of: NoticeCode } {
  const entry = TABLE[code.key] ?? {};
  const why = code.args?.why;
  if (code.key === "station.notice.cannotStartWhy" && entry.software === undefined && entry.pill === undefined && isCode(why)) {
    const inner = TABLE[why.key];
    if (inner !== undefined && (inner.software !== undefined || inner.pill !== undefined)) return { entry: { ...entry, software: inner.software, pill: inner.pill }, of: why };
  }
  return { entry, of: code };
}

/// What a chat does of a station's coded notice beside showing it (`profiled`: the notice is about a profile); null
/// where `code` is not a valid code (the chat reads the station's text: notice.ts `isExternalFailure`,
/// `softwareNoticeTarget`).
export function noticeClassOf(code: unknown, profiled: boolean): NoticeClass | null {
  if (!validCode(code)) return null;
  const { entry } = entryOf(code);
  const rule = entry.external;
  const external = rule === true || (typeof rule === "string" && (RULES[rule]?.(code.args?.why) ?? false)) || (profiled && entry.profileAction !== undefined);
  const software = code.failed === true && !profiled && entry.software !== undefined ? { runtime: entry.software.runtime, preferRepair: entry.software.preferRepair } : null;
  return { external, software };
}

/// The code of a station's answer to a path it has no route for.
export const NO_ROUTE = "station.refused.noRoute";

/// Whether `e` says its station has no route for the request: by its code, else (a station from before codes) its text.
export function noRoute(e: { coded?: { readonly key: string }; message: string }): boolean {
  return e.coded !== undefined ? e.coded.key === NO_ROUTE : e.message.startsWith("no route ");
}

/// A refusal's code (`errorCode`: a station's answer, an outbox entry's) in `lang`'s words; null where it is not a valid
/// code, or is a no-route one (that keeps its `no route ` text: apps match it, so no code is kept or said for it; the
/// caller says the station's text).
export function codeWords(code: unknown, lang: Lang = current()): string | null {
  return validCode(code) && code.key !== NO_ROUTE ? said(code, lang, false) : null;
}

/// The code of a failure to keep with an outbox entry (to say it again in the language of the moment): none for a
/// no-route one, whose text stays as it is (as Pion's `station_error_code`).
export const keptCode = (e: { coded?: { readonly key: string; readonly args?: object } }): { readonly key: string; readonly args?: object } | undefined => (e.coded?.key === NO_ROUTE ? undefined : e.coded);

/// An outbox message whose failure was kept as the station's code (`errorCode`, views/local.ts `outboxState`), said in the
/// language now in place of the words it was kept with (the station's, or the language at that time); one kept before
/// codes, or whose code is not valid, as it is. The code is not part of what is shown.
export function errorSaid<T extends Record<string, unknown>>(o: T): Omit<T, "errorCode"> {
  if (o.errorCode === undefined) return o;
  const { errorCode, ...rest } = o;
  const words = codeWords(errorCode);
  return words === null ? rest : { ...rest, error: words };
}

/// Whether `at` is between the two halves of a surrogate pair (then not a place a text can be cut at).
const splits = (text: string, at: number): boolean => {
  const [before, after] = [text.charCodeAt(at - 1), text.charCodeAt(at)];
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
};

/// still.fail's notice as a chat shows it (notice.ts `noticeOf`), from the station's code of it, in the reader's
/// language (`lang`); null where `code` is not a valid code (the chat reads `text` with `noticeOf`). `text` is what the
/// station wrote with it: the words it quotes after its own (from `restAt`) and what failed said under it (`detail`)
/// come from there as they are.
export function noticeFromCode(code: unknown, text: string, profiled: boolean, profileName?: string | null, lang: Lang = current()): NoticeView | null {
  if (!validCode(code)) return null;
  const mark = /^⚠️\s*/u.exec(text);
  const start = mark ? mark[0].length : 0;
  const all = text.slice(start);
  const block = /\n\n```\n([\s\S]*?)\n?```\s*$/u.exec(all);
  const end = start + (block ? block.index : all.length);
  // The words the station quotes as they are after its own, with what came between (a blank line).
  let rest = "";
  const at = code.restAt;
  if (typeof at === "number" && Number.isInteger(at) && at > 0 && at <= text.length && at >= start && at <= end && !splits(text, at)) {
    const gap = /\s*$/u.exec(text.slice(start, at))![0];
    rest = gap + text.slice(at, end);
  }
  const { entry, of } = entryOf(code);
  // non-ui: a closing full stop left out, as noticeOf does
  const plain = ((entry.mark ?? "") + said(code, lang, false) + rest).replace(/。\s*$/u, "");
  const out: NoticeView = { failed: code.failed === true, words: plain };
  // (an overage notice is the station's, said so only while not failed: notice.ts `noticeOf`)
  if (!out.failed && TABLE[code.key]?.short !== undefined && entry.pill !== undefined) {
    out.words = pillSaid(entry.pill, code, lang);
    out.short = pillSaid(entry.short!, code, lang);
    out.lines = [plain];
  } else if (profiled && entry.profileAction !== undefined) {
    const auth = entry.profileAction === "auth";
    out.words = auth ? (profileName ? tr(lang, "core-views.notice.authNamed", { name: profileName }) : tr(lang, "core-views.notice.authFailed")) : tr(lang, "core-views.notice.regionRefused");
    out.profileAction = tr(lang, auth ? "core-views.notice.signInAgain" : "core-views.notice.setProxy");
  } else if (profiled) {
    const zh = plain.indexOf("："); // non-ui: where a profile notice's cause begins, as noticeOf finds it
    const en = zh >= 0 ? -1 : plain.indexOf(": ");
    if (zh >= 0) out.linkAt = zh + 1;
    else if (en >= 0) out.linkAt = en + 2;
  } else if (out.failed && entry.software !== undefined && entry.pill !== undefined) {
    out.words = of === code ? pillSaid(entry.pill, code, lang) : said(of, lang, true);
  }
  if (block && block[1]!.trim() !== "") out.detail = block[1]!.trim();
  if (!out.failed && entry.openedChat === true) out.openedChat = true;
  return out;
}

/// still.fail's notice as a chat shows it: from the station's code of it where that is valid, else from its text.
export function noticeShown(text: string, code: unknown, profiled: boolean, profileName?: string | null): NoticeView {
  return (code !== undefined && code !== null ? noticeFromCode(code, text, profiled, profileName) : null) ?? noticeOf(text, profiled, profileName);
}
