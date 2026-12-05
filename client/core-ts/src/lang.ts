// The words people read, in their language: `t("key", { name })`. The base says its own words by it (the mesh's, an
// error's, a moment's), and those are its own: the two files beside this one (lang.zh.json, lang.en.json), which name
// no program and nothing of one (the peer a link is to is "the server", what runs it "the app"), so the base says them
// with nothing else loaded (scripts/base.ts `WORDS` holds this file to them, every key a base file says to being in
// them, and them to each other). A program built on the base gives its own words (`words`) as its module is first run,
// so before anything of it asks for one: more keys, and any of the base's said its way, in the base's place (the
// still.fail core's: i18n.ts, the whole of client/i18n/catalog, where every key of the base's is written as still.fail
// says it), and may say how every word is said (`saidBy`: the still.fail core's product's name).
// A key a language lacks is said in Chinese; one neither has is shown as the key. `{name}` takes the value given as
// `name`; words that change with a number (`{"one", "other"}`) are chosen by `n`.
import en from "./lang.en.json" with { type: "json" };
import ja from "./lang.ja.json" with { type: "json" };
import ko from "./lang.ko.json" with { type: "json" };
import zh from "./lang.zh.json" with { type: "json" };
import zhTw from "./lang.zh-TW.json" with { type: "json" };

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
export type Words = Record<string, string | { one?: string; other?: string }>;

const CATALOG: Record<Lang, Words> = {
  zh: { ...zh },
  "zh-TW": { ...zhTw },
  en: { ...en },
  ja: { ...ja },
  ko: { ...ko },
};

export function isLang(v: unknown): v is Lang {
  return typeof v === "string" && (LANGS as readonly string[]).includes(v);
}

/// A program's own words, each language's, given as its module is first run: its own keys, and a key of the base's
/// (or one given before) said as it is given here from then on, in each language that gives it.
export function words(more: Partial<Record<Lang, Words>>): void {
  for (const lang of LANGS) {
    const part = more[lang];
    if (part) Object.assign(CATALOG[lang], part);
  }
}

/// How every word is said, before its `{names}` are filled; none given: as it is written.
let SAID: (text: string) => string = (text) => text;

/// The program's way of saying every word (the still.fail core's: its product's name where the catalog says
/// still.fail's, i18n.ts).
export function saidBy(by: (text: string) => string): void {
  SAID = by;
}

/// From a setting or a locale (`zh`, `zh-CN`, `zh-TW`, `ja`, `ko`, `en-US`, …): Traditional Chinese for `zh-Hant` /
/// TW / HK / MO, Simplified Chinese for other Chinese or empty, Japanese for `ja`, Korean for `ko`, English for any
/// other.
export function fromLocale(locale: string): Lang {
  const l = locale.trim().toLowerCase().replaceAll("_", "-");
  if (l === "") return "zh";
  if (l.startsWith("zh-hans")) return "zh";
  if (l.startsWith("zh-hant") || l === "zh-tw" || l === "zh-hk" || l === "zh-mo" || l.startsWith("zh-tw-") || l.startsWith("zh-hk-") || l.startsWith("zh-mo-")) return "zh-TW";
  if (l.startsWith("zh")) return "zh";
  if (l === "ja" || l.startsWith("ja-")) return "ja";
  if (l === "ko" || l.startsWith("ko-")) return "ko";
  return "en";
}

let CURRENT: Lang = "zh";
/// Whether the prefs may change the language (tests run side by side in one process and expect Chinese, as the Rust
/// core's tests do: `cfg!(test)`).
let FOLLOW = true;

/// The language words are said in where no one is asked (the core: its person's, as their prefs say).
export function current(): Lang {
  return CURRENT;
}

export function setCurrent(lang: Lang): void {
  CURRENT = lang;
}

export function follows(): boolean {
  return FOLLOW;
}

/// Tests: the language stays Chinese whatever the prefs say.
export function holdLanguage(): void {
  FOLLOW = false;
  CURRENT = "zh";
}

/// Whether a language has the key itself.
export function has(lang: Lang, key: string): boolean {
  return key in CATALOG[lang];
}

export type Args = Record<string, unknown>;

/// Rust's Display of an argument: whole floats without `.0`.
function shown(v: unknown): string {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : v > 0 ? "inf" : v < 0 ? "-inf" : "NaN";
  return String(v);
}

/// The words for `key` in `lang`, with `args` put in.
export function tr(lang: Lang, key: string, args?: Args): string {
  const fallback = lang === "ja" || lang === "ko" ? (CATALOG.en[key] ?? CATALOG.zh[key]) : CATALOG.zh[key];
  const found = CATALOG[lang][key] ?? fallback;
  let text: string;
  if (typeof found === "string") text = found;
  else if (found && typeof found === "object") {
    const one = args !== undefined && "n" in args && shown(args.n).trim() === "1";
    text = (one ? found.one : found.other) ?? found.other ?? key;
  } else text = key;
  return fill(SAID(text), args);
}

/// `t!("key", name = value)`: the words in the current language.
export function t(key: string, args?: Args): string {
  return tr(CURRENT, key, args);
}

function fill(text: string, args?: Args): string {
  if (!args || Object.keys(args).length === 0 || !text.includes("{")) return text;
  let out = "";
  let rest = text;
  for (;;) {
    const open = rest.indexOf("{");
    if (open < 0) break;
    out += rest.slice(0, open);
    const after = rest.slice(open + 1);
    const close = after.indexOf("}");
    if (close >= 0 && /^[A-Za-z0-9_]*$/.test(after.slice(0, close))) {
      const name = after.slice(0, close);
      if (Object.prototype.hasOwnProperty.call(args, name)) out += shown(args[name]);
      else out += rest.slice(open, open + close + 2);
      rest = after.slice(close + 1);
    } else {
      out += "{";
      rest = after;
    }
  }
  return out + rest;
}
