// Whether this browser can draw the app, and what to do where it cannot. mbui's web host draws with WebGL 2 alone
// (libs/ui/web/host.js setupGL): with a browser's graphics acceleration off, `getContext("webgl2")` is null, the host
// threw on it and the page stayed white after fetching megabytes of the app for nothing. So the page asks first
// (start.ts), on a canvas of its own, never the app's `#c`: the context a canvas first gives is the only one it ever
// gives, and the host asks `#c` for its own attributes (alpha, premultiplied, no antialias). Where there is none, the
// app is not fetched and the page says how to turn acceleration on in the browser it is in (gpu-page.ts).
// Its words, those of the load under the mark (boot.ts) and those of the handoff page (handoff-page.ts), are the catalog's web-boot part in each language: the
// app's words are not there yet, and the page loads no web/src/i18n.ts.
// Kept free of the DOM's globals so test/mbui-gpu.test.ts runs it in Node.
import { STILLFAIL } from "../../../client/i18n/brand.ts";
import type { HandoffTarget } from "./link-handoff.ts";
import zhBoot from "../../../client/i18n/catalog/zh/web-boot.json" with { type: "json" };
import zhTwBoot from "../../../client/i18n/catalog/zh-TW/web-boot.json" with { type: "json" };
import enBoot from "../../../client/i18n/catalog/en/web-boot.json" with { type: "json" };
import jaBoot from "../../../client/i18n/catalog/ja/web-boot.json" with { type: "json" };
import koBoot from "../../../client/i18n/catalog/ko/web-boot.json" with { type: "json" };

/** A canvas's one call the probe makes, and the extension that gives back what it took. */
interface Probed {
  getContext(kind: "webgl2"): { getExtension(name: string): { loseContext(): void } | null } | null;
}

/** Whether a WebGL 2 context can be had, asked of a canvas `make` gives (a new one, never the app's): its context let go
 *  at once, so the probe holds none of the few a browser allows while the app runs. */
export function hasWebgl2(make: () => Probed): boolean {
  let gl: ReturnType<Probed["getContext"]> = null;
  try {
    gl = make().getContext("webgl2");
  } catch {
    return false;
  }
  if (!gl) return false;
  try {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    // (kept till the canvas is collected: the probe's answer stands)
  }
  return true;
}

/** Whether this browser supports WebAssembly JSPI (required by the Pion Wasm core worker). */
export function hasWasmJspi(
  wasm: { Suspending?: unknown; promising?: unknown } | null = typeof WebAssembly === "object"
    ? (WebAssembly as { Suspending?: unknown; promising?: unknown })
    : null,
): boolean {
  return typeof wasm?.Suspending === "function" && typeof wasm?.promising === "function";
}

/** The browser as far as its steps differ: Chromium's ones by the scheme their settings pages are on. */
export type Browser =
  | { kind: "chromium"; name: string; scheme: "chrome" | "edge" | "brave" | "opera" }
  | { kind: "firefox" }
  | { kind: "safari" }
  | { kind: "other" };

/** Which browser `ua` is (`brave`: navigator.brave is there, Brave saying Chrome in its agent). A phone's Chromium has
 *  no system settings page: it is told the general steps. */
export function browserOf(ua: string, brave = false): Browser {
  const phone = /Android|iPhone|iPad|iPod|Mobile/.test(ua);
  if (/Firefox\/|FxiOS\//.test(ua)) return { kind: "firefox" };
  if (!phone && /Edg\//.test(ua)) return { kind: "chromium", name: "Edge", scheme: "edge" };
  if (!phone && /OPR\//.test(ua)) return { kind: "chromium", name: "Opera", scheme: "opera" };
  if (!phone && /Chrome\//.test(ua)) return brave ? { kind: "chromium", name: "Brave", scheme: "brave" } : { kind: "chromium", name: "Chrome", scheme: "chrome" };
  if (/Safari\//.test(ua) && !/Chrome\/|CriOS\/|EdgiOS\//.test(ua)) return { kind: "safari" };
  return { kind: "other" };
}

/** The languages the page speaks (the catalog's, client/i18n/catalog/<lang>). */
export type Lang = "zh" | "zh-TW" | "en" | "ja" | "ko";

const WORDS: Record<Lang, Record<string, string>> = { zh: zhBoot, "zh-TW": zhTwBoot, en: enBoot, ja: jaBoot, ko: koBoot };

/** The language a tag names (`zh-Hant`, `zh-HK`, `ja-JP`, `en-GB`), as web/ui's langOf reads it but for an empty one,
 *  which is English here as it always was. */
function langOfTag(tag: string): Lang {
  const l = tag.trim().toLowerCase().replaceAll("_", "-");
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(l)) return "zh-TW";
  if (/^zh(-|$)/.test(l)) return "zh";
  if (/^ja(-|$)/.test(l)) return "ja";
  if (/^ko(-|$)/.test(l)) return "ko";
  return "en";
}

/** The language the page speaks: the one the app was set to on this device where the web's pages kept it (src/prefs.ts'
 *  copy, `stillfail.prefs`), else the browser's. */
export function langFor(navigatorLanguage: string, kept: string | null): Lang {
  try {
    const prefs = kept ? (JSON.parse(kept) as { language?: unknown; lang?: unknown }) : null;
    const said = prefs?.language ?? prefs?.lang;
    // (`system`, or none: the browser's)
    if (typeof said === "string" && /^(zh|en|ja|ko)([-_]|$)/i.test(said.trim())) return langOfTag(said);
  } catch {
    // unreadable: the browser's
  }
  return langOfTag(navigatorLanguage);
}

/** Whether the page speaks Chinese, either script (langFor). */
export function chineseFor(navigatorLanguage: string, kept: string | null): boolean {
  const lang = langFor(navigatorLanguage, kept);
  return lang === "zh" || lang === "zh-TW";
}

/** Han and kana: no space between two of them (Hangul is spaced as words are). */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** The catalog's text for `key` in `lang` (English's where it has none), its `{names}` filled from `args`. The space the
 *  text puts between a name and CJK words goes where what is put in is CJK too: "Chrome 现在", "这个浏览器现在". */
export function bootText(lang: Lang, key: string, args: Record<string, string> = {}): string {
  const text = WORDS[lang][key] ?? WORDS.en[key] ?? key;
  return text.replace(/( ?)\{(\w+)\}( ?)/g, (whole: string, before: string, name: string, after: string, at: number) => {
    const value = args[name];
    if (value === undefined) return whole;
    const lead = before !== "" && UNSPACED.test(text[at - 1] ?? "") && UNSPACED.test(value[0] ?? "") ? "" : before;
    const trail = after !== "" && UNSPACED.test(value.at(-1) ?? "") && UNSPACED.test(text[at + whole.length] ?? "") ? "" : after;
    return lead + value + trail;
  });
}

/** A part of a step's words: plain, or the name of a setting or a button (drawn stronger). */
export type Words = string | { b: string };

/** `text` in its parts, what the catalog puts in `[[…]]` drawn stronger: each language puts it where its words have it. */
export function splitBold(text: string): Words[] {
  const out: Words[] = [];
  let at = 0;
  for (const m of text.matchAll(/\[\[(.+?)\]\]/g)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ b: m[1]! });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** A step: its words, and an address to open (with a button that copies it) where it has one. */
export interface Step { words: Words[]; address?: string }
export interface Guide { title: string; lead: string; steps: Step[]; note: Words[]; retry: string; copy: string; copied: string; copyBy: string }

/** What the page says, for `b`, in `lang` (`true` Chinese, `false` English), naming `product` (the host's, brand.ts). */
export function guideFor(b: Browser, lang: Lang | boolean, product: string = STILLFAIL.name): Guide {
  const l: Lang = lang === true ? "zh" : lang === false ? "en" : lang;
  const say = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.gpu.${key}`, args);
  const parts = (key: string, args?: Record<string, string>) => splitBold(say(key, args));
  const browser = b.kind === "chromium" ? b.name : b.kind === "firefox" ? "Firefox" : b.kind === "safari" ? "Safari" : say("thisBrowser");
  const base = {
    title: say("title"),
    lead: say("lead", { product, browser }),
    retry: say("retry"),
    copy: say("copy"),
    copied: say("copied"),
    copyBy: say("copyBy"),
  };
  if (b.kind === "chromium") {
    const setting = say(`setting.${b.scheme === "edge" || b.scheme === "opera" ? b.scheme : "default"}`);
    return {
      ...base,
      steps: [
        { words: parts("open"), address: `${b.scheme}://settings/system` },
        { words: parts("chromium.turnOn", { setting }) },
        { words: parts("chromium.relaunch") },
      ],
      note: parts("chromium.note", { address: `${b.scheme}://gpu` }),
    };
  }
  if (b.kind === "firefox") {
    return {
      ...base,
      steps: [
        { words: parts("open"), address: "about:preferences#general" },
        { words: parts("firefox.settings") },
        { words: parts("firefox.restart") },
      ],
      note: parts("firefox.note"),
    };
  }
  // (Safari, and a browser of no known steps: the same three, in their own words)
  return {
    ...base,
    steps: [{ words: parts(`${b.kind}.update`) }, { words: parts(`${b.kind}.settings`) }, { words: parts(`${b.kind}.restart`) }],
    note: parts(`${b.kind}.note`),
  };
}

/** What the page says when WebAssembly JSPI is unavailable, in `lang`, naming `product`. */
export function jspiGuideFor(b: Browser, lang: Lang | boolean, product: string = STILLFAIL.name): Guide {
  const l: Lang = lang === true ? "zh" : lang === false ? "en" : lang;
  const gpuSay = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.gpu.${key}`, args);
  const say = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.jspi.${key}`, args);
  const parts = (key: string, args?: Record<string, string>) => splitBold(say(key, args));
  const lead =
    b.kind === "other"
      ? say("leadOther", { product })
      : say("lead", { product, browser: b.kind === "chromium" ? b.name : b.kind === "firefox" ? "Firefox" : "Safari" });
  return {
    title: say("title"),
    lead,
    retry: gpuSay("retry"),
    copy: gpuSay("copy"),
    copied: gpuSay("copied"),
    copyBy: gpuSay("copyBy"),
    steps: [
      { words: parts("step.update") },
      { words: parts("step.relaunch") },
      { words: parts("step.desktop", { product }) },
    ],
    note: parts("note", { product }),
  };
}

/** How the handoff page stands (handoff-page.ts): the link handed to the desktop app, or offered there. */
export type HandoffState =
  /** `signedOut`: nobody is signed in here, known already (going on in the browser is signing in). */
  | { readonly kind: "opened"; readonly signedOut: boolean; readonly target?: HandoffTarget }
  | { readonly kind: "offer"; readonly target?: HandoffTarget };

/** The words of a state, in `lang`, naming `product`: what the page and its buttons say (test/web-boot-gate.test.ts
 *  holds every language to them). */
export function handoffWords(state: HandoffState, lang: Lang, product: string) {
  const say = (key: string) => bootText(lang, `web-boot.handoff.${key}`, { product });
  const target = state.target ?? "link";
  const suffix = target === "link" ? "" : `.${target}`;
  if (state.kind === "offer") {
    return { title: say(`offer.title${suffix}`), lead: say("offer.lead"), primary: say("open"), secondary: say("signIn"), quiet: null };
  }
  return {
    title: say(`opened.title${suffix}`),
    lead: say("opened.lead"),
    primary: say("openAgain"),
    secondary: say(state.signedOut ? "signIn" : "continue"),
    quiet: say("stay"),
  };
}
