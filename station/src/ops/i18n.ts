// The words people read, in their language: client/i18n/catalog (its README says how it is read), its
// station part (everything the station says is under `station.`; the rest is the clients'). `{name}` takes the value
// given as `name`; `{"one", "other"}` is chosen by `n` (1: one). A key a language lacks falls back to English (for
// ja/ko) or Chinese; one none has is the key.
import zhStation from "../../../client/i18n/catalog/zh/station.json" with { type: "json" };
import zhTwStation from "../../../client/i18n/catalog/zh-TW/station.json" with { type: "json" };
import enStation from "../../../client/i18n/catalog/en/station.json" with { type: "json" };
import jaStation from "../../../client/i18n/catalog/ja/station.json" with { type: "json" };
import koStation from "../../../client/i18n/catalog/ko/station.json" with { type: "json" };
import zhRefused from "../../../client/i18n/catalog/zh/station.refused.json" with { type: "json" };
import zhTwRefused from "../../../client/i18n/catalog/zh-TW/station.refused.json" with { type: "json" };
import enRefused from "../../../client/i18n/catalog/en/station.refused.json" with { type: "json" };
import jaRefused from "../../../client/i18n/catalog/ja/station.refused.json" with { type: "json" };
import koRefused from "../../../client/i18n/catalog/ko/station.refused.json" with { type: "json" };
import { branded, productOf, STILLFAIL, type Product } from "../../../client/i18n/brand.ts";
import { type NoticeCode, render } from "./notice-code.ts";

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
type Words = Record<string, string | { one?: string; other: string }>;

const CATALOG: Record<Lang, Words> = {
  zh: { ...zhStation, ...zhRefused },
  "zh-TW": { ...zhTwStation, ...zhTwRefused },
  en: { ...enStation, ...enRefused },
  ja: { ...jaStation, ...jaRefused },
  ko: { ...koStation, ...koRefused },
};

export function isLang(v: unknown): v is Lang {
  return typeof v === "string" && (LANGS as readonly string[]).includes(v);
}

/// Which bundled installer (`install.zh.*` or `install.en.*`) speaks closest to `lang`.
export function installerLang(lang: Lang): "zh" | "en" {
  return lang === "zh" || lang === "zh-TW" ? "zh" : "en";
}

/// Traditional Chinese for `zh-Hant` / TW / HK / MO, Simplified Chinese for other Chinese or empty, Japanese for `ja`,
/// Korean for `ko`, English for any other.
export function langOf(locale: string | null | undefined): Lang {
  const l = (locale ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (!l) return "zh";
  if (l.startsWith("zh-hans")) return "zh";
  if (l.startsWith("zh-hant") || l === "zh-tw" || l === "zh-hk" || l === "zh-mo" || l.startsWith("zh-tw-") || l.startsWith("zh-hk-") || l.startsWith("zh-mo-")) return "zh-TW";
  if (l.startsWith("zh")) return "zh";
  if (l === "ja" || l.startsWith("ja-")) return "ja";
  if (l === "ko" || l.startsWith("ko-")) return "ko";
  return "en";
}

let station: Lang = "zh";
/// The station's own language (config.json `language`), for what it says on this machine.
export const setStationLang = (language: string | null | undefined) => (station = langOf(language));
export const stationLang = () => station;

let product: Product = STILLFAIL;
/// The cloud the station is enrolled in (cloud.json `origin`): its product's name in what the station says
/// (client/i18n/brand.ts; monoid's station says monoid).
export const setStationCloud = (origin: string | null | undefined) => (product = origin ? productOf(origin) : STILLFAIL);

export function tr(lang: Lang, key: string, args: Record<string, unknown> = {}): string {
  const fallback = lang === "ja" || lang === "ko" ? (CATALOG.en[key] ?? CATALOG.zh[key]) : CATALOG.zh[key];
  const found = CATALOG[lang][key] ?? fallback;
  let text: string;
  if (typeof found === "string") text = found;
  else if (found) text = ("n" in args && String(args.n).trim() === "1" ? found.one : found.other) ?? found.other ?? key;
  else text = key;
  return fill(branded(text, product), args);
}

/// `{name}` filled; one not given, and a `{` that opens no name, left as they are.
function fill(text: string, args: Record<string, unknown>): string {
  if (Object.keys(args).length === 0 || !text.includes("{")) return text;
  return text.replace(/\{([A-Za-z0-9_]*)\}/g, (all, name) => (name in args ? String(args[name]) : all));
}

/// A failure whose message is for people, in their language (made with `tr`): said to them as it is. What any other
/// error says (a process, the network, the OS) is for the logs and reports, and people are told what it means instead.
/// Made of its code (ops/notice-code.ts), its message that code's words in `lang`: a client says it in its reader's
/// language from the code, and a reason with no code is not the station's own. `words`: what it says where that is not
/// its code's words, as it said them before codes (the text every core reads stays the same); with no code (null) only
/// one said before codes, by a program from before them (sessions/mb-actor.ts `errorBack`).
export class Said extends Error {
  readonly code: NoticeCode | null;
  constructor(code: NoticeCode, lang?: Lang, words?: string);
  constructor(code: null, lang: Lang | undefined, words: string);
  constructor(code: NoticeCode | null, lang: Lang = stationLang(), words?: string) {
    super(words ?? render(code!, lang));
    this.code = code;
  }
}
