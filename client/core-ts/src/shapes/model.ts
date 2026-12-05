// Models by what they are rather than how a provider spells them. What the station reads of them (a model id's shape)
// is model-key.ts, which imports nothing: this file says worded names, so it carries the catalog with it.
import { current, t } from "../i18n.ts";
import { isDigits, key, splitDevinFusion } from "./model-key.ts";

export * from "./model-key.ts";

/// What a model's id says, worked out once per id: lists sort and name their models on every change they make (a
/// station's card, its profiles' series), each comparison reading both ids again, much of what the core did on a phone
/// (2026-10-19). Kept for as many ids as a workspace has, then started over.
/// Names and series say words of the viewer's language, so what is kept is started over when it changes.
function remembered<T>(of: (id: string) => T): (id: string) => T {
  const kept = new Map<string, T>();
  let lang = current();
  return (id) => {
    if (lang !== current()) {
      kept.clear();
      lang = current();
    }
    let v = kept.get(id);
    if (v === undefined && !kept.has(id)) {
      if (kept.size >= 2048) kept.clear();
      v = of(id);
      kept.set(id, v);
    }
    return v as T;
  };
}

export const DEVIN_FUSION_LEADS: readonly string[] = [
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "gemini-4-carbon",
  "gemini-4.1-carbon",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.1-terra",
];

export const DEVIN_FUSION_SIDES: readonly string[] = [
  "swe-2-medium",
  "swe-2-high",
  "swe-2-flash-xhigh",
  "claude-sonnet-5-5-medium",
  "claude-haiku-5-5-medium",
  "gpt-6-luna-high",
  "gpt-6.1-terra-high",
  "gpt-5-6-sol-high",
  "gpt-5-6-luna-high",
  "glm-5-2",
];

/// Sidekick models Devin offers for `lead` (null when `lead` is not a Fusion lead model).
export function devinFusionSidesFor(lead: string): readonly string[] | null {
  const k = key(lead);
  if (!DEVIN_FUSION_LEADS.includes(k)) return null;
  if (k === "gpt-6-luna") return DEVIN_FUSION_SIDES.filter((s) => s !== "gpt-6-luna-high");
  if (k === "gpt-6.1-terra") return DEVIN_FUSION_SIDES.filter((s) => s !== "gpt-6.1-terra-high");
  return DEVIN_FUSION_SIDES;
}

const SIDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const sideEffortName = (eff: string) => t(`core-views.model.side_effort.${eff}`);

/// A Devin sidekick (`swe-2-medium`, `swe-2-flash-xhigh`, `glm-5-2`) formatted for a sidekick picker: `SWE-2 · 中`.
export function sidekickName(side: string): string {
  const k = key(side);
  const eff = SIDE_EFFORTS.find((l) => k.endsWith(`-${l}`) && k.length > l.length + 1);
  const core = eff === undefined ? k : k.slice(0, -eff.length - 1);
  const coreName = namedOf(core) ?? side;
  return eff === undefined ? coreName : `${coreName} · ${sideEffortName(eff)}`;
}

/// A model as people call it: Opus 5.5, GPT-6 Astra, o4 Mini; one whose family is not known here reads as spelled.
export const name = remembered(nameOf);
function nameOf(id: string): string {
  const k = key(id);
  const at = k.indexOf("[");
  const base = at >= 0 ? k.slice(0, at) : k;
  const context = at >= 0 ? k.slice(at + 1).replace(/\]+$/, "").toUpperCase() : "";
  const named = namedOf(base);
  if (named === null) return id.trim();
  return context === "" ? named : `${named} ${context}`;
}

const GEMINI_GENERIC = new Set(["pro", "flash", "ultra", "nano", "lite", "mini", "thinking", "exp", "preview", "latest"]);
const GPT_CODENAMES = new Set(["sol", "astra", "luna", "terra"]);
const VERSION_TOKEN = /^[0-9]+(?:\.[0-9]+)*$/;

/// Shortened model name for tight spaces (Neon for Gemini 4 Neon, Opus for Opus 5.5, V4.1 Flash for DeepSeek V4.1 Flash).
export const shortName = remembered(shortNameOf);
function shortNameOf(id: string): string {
  const k = key(id);
  const at = k.indexOf("[");
  const base = at >= 0 ? k.slice(0, at) : k;
  if (base.startsWith("fusion-")) {
    const split = splitDevinFusion(base);
    if (split !== null) {
      const sideEff = SIDE_EFFORTS.find((l) => split.side.endsWith(`-${l}`) && split.side.length > l.length + 1);
      const sideCore = sideEff === undefined ? split.side : split.side.slice(0, -sideEff.length - 1);
      return `${shortNameOf(split.lead)} + ${shortNameOf(sideCore)}`;
    }
  }
  const words = base.split("-").filter((w) => w !== "");
  const first = words[0];
  if (first === undefined) return nameOf(id);
  if (first === "claude" || CLAUDE.includes(first)) {
    const fam = words.find((w) => CLAUDE.includes(w));
    if (fam !== undefined) return word(fam);
  }
  const parts = joined(words);
  if (first === "gemini") {
    let i = 1;
    while (i < parts.length && VERSION_TOKEN.test(parts[i]!)) i++;
    const rest = parts.slice(i);
    if (rest.length > 0 && !GEMINI_GENERIC.has(rest[0]!)) return rest.map(word).join(" ");
    if (parts.length >= 2 && parts.slice(1).some((p) => !VERSION_TOKEN.test(p))) return parts.slice(1).map(word).join(" ");
    return nameOf(id);
  }
  if (first === "gpt") {
    const codename = parts.slice(2).map((w) => w.split(":")[0]!).find((w) => GPT_CODENAMES.has(w));
    if (codename !== undefined) return word(codename);
    const codexAt = parts.indexOf("codex");
    if (codexAt >= 1) return parts.slice(codexAt).map(word).join(" ");
    if (parts.length >= 3) return parts.slice(1).map(word).join(" ");
    return nameOf(id);
  }
  if (first === "deepseek") {
    let rest = parts.slice(1);
    if (rest.length >= 2 && rest[rest.length - 1]!.length === 4 && isDigits(rest[rest.length - 1]!)) rest = rest.slice(0, -1);
    if (rest.length > 0) return rest.map(word).join(" ");
    return nameOf(id);
  }
  if (first === "kimi") {
    if (parts[1] !== undefined && /^k[0-9]/.test(parts[1])) return parts.slice(1).map(word).join(" ");
    if (parts[1] === "for") return "Kimi";
    return nameOf(id);
  }
  if (first.startsWith("qwen")) {
    const rest = parts.slice(1);
    if (rest.length > 0 && rest.some((p) => !VERSION_TOKEN.test(p))) return rest.map(word).join(" ");
    return nameOf(id);
  }
  if (first === "minimax" && parts.length >= 2) return parts.slice(1).map(word).join(" ");
  return nameOf(id);
}

/// Shortened model name when it actually saves text over `name(id)`, else null.
export function shortIfShorter(id: string): string | null {
  const s = shortName(id);
  return s !== name(id) ? s : null;
}

const CLAUDE = ["fable", "opus", "sonnet", "haiku"];

function oSeries(first: string): boolean {
  return first.length > 1 && first.startsWith("o") && isDigits(first.slice(1));
}

/// The series a model is of (Opus, Sol, GPT, o 系列, DeepSeek…); null when its family is not known here.
export function family(id: string): string | null {
  const f = seriesOf(id);
  return f === O_SERIES ? t("core-views.present.models_o_series") : f;
}
/// The series as family() says it, with o-series kept apart from its words so models sort the same in every language.
const O_SERIES = "o series";
const seriesOf = remembered(familyOf);
function familyOf(id: string): string | null {
  const k = key(id);
  const rawBase = k.split("[")[0]!;
  if (namedOf(rawBase) === null) return null;
  const split = splitDevinFusion(rawBase);
  const base = split !== null ? split.lead : rawBase;
  const words = base.split("-").filter((w) => w !== "");
  const first = words[0];
  if (first === undefined) return null;
  if (first === "claude" || CLAUDE.includes(first)) {
    const w = words.find((w) => CLAUDE.includes(w));
    return w === undefined ? null : word(w);
  }
  if (first === "gpt") {
    const f = words.slice(2).find((w) => ["sol", "astra", "luna"].includes(w.split(":")[0]!));
    if (f !== undefined) return word(f.split(":")[0]!);
  }
  if (oSeries(first)) return O_SERIES;
  return word(first.replace(/[0-9.]+$/, ""));
}

/// How models are listed: by series (Claude's biggest first, the rest by name), then newest first.
export function compareOrder(a: string, b: string): number {
  const ka = orderKey(a);
  const kb = orderKey(b);
  if (ka.rank !== kb.rank) return ka.rank - kb.rank;
  if (ka.family !== kb.family) return ka.family < kb.family ? -1 : 1;
  // Reverse(version): the bigger version first.
  for (let i = 0; i < Math.max(ka.version.length, kb.version.length); i++) {
    const x = ka.version[i];
    const y = kb.version[i];
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    if (x !== y) return y - x;
  }
  return ka.key < kb.key ? -1 : ka.key > kb.key ? 1 : 0;
}

const orderKey = remembered(orderKeyOf);
function orderKeyOf(id: string): Readonly<{ rank: number; family: string; version: readonly number[]; key: string }> {
  const f = seriesOf(id);
  const rank = f === null ? CLAUDE.length + 1 : (() => {
    const i = CLAUDE.indexOf(f.toLowerCase());
    return i >= 0 ? i : CLAUDE.length;
  })();
  const k = key(id);
  const base = k.split("[")[0]!;
  const split = splitDevinFusion(base);
  const versionBase = split !== null ? split.lead : base;
  const version = versionBase.split(/[^0-9]/).filter((n) => n !== "").map((n) => Number(n)).filter((n) => n <= 0xffffffff);
  return { rank, family: f ?? "", version, key: split !== null ? `${split.lead}~${split.side}` : k };
}

function namedOf(base: string): string | null {
  if (base.startsWith("fusion-")) {
    const split = splitDevinFusion(base);
    if (split !== null) {
      const leadName = namedOf(split.lead) ?? split.lead;
      const sideEff = SIDE_EFFORTS.find((l) => split.side.endsWith(`-${l}`) && split.side.length > l.length + 1);
      const sideCore = sideEff === undefined ? split.side : split.side.slice(0, -sideEff.length - 1);
      const sideName = namedOf(sideCore) ?? sideCore;
      const sideDisplay = sideEff === undefined ? sideName : `${sideName} (${sideEffortName(sideEff)})`;
      return `${leadName} + ${sideDisplay}`;
    }
  }
  const words = base.split("-").filter((w) => w !== "");
  const first = words[0];
  if (first === undefined) return null;
  if (first === "claude" || CLAUDE.includes(first)) {
    const fam = words.find((w) => CLAUDE.includes(w));
    if (fam === undefined) return null;
    const version = words.filter((w) => isDigits(w));
    const rest = words.filter((w) => w !== "claude" && w !== fam && !isDigits(w)).map(word);
    const out = [word(fam)];
    if (version.length > 0) out.push(version.join("."));
    out.push(...rest);
    return out.join(" ");
  }
  const parts = joined(words);
  const dashed = ["gpt", "glm", "swe"].includes(first) ? word(first) : null;
  if (dashed !== null && parts[1] !== undefined) {
    const second = parts[1] in BRANDS ? BRANDS[parts[1]]! : parts[1];
    return [`${dashed}-${second}`, ...parts.slice(2).map(word)].join(" ");
  }
  const o = oSeries(first);
  const known = ["gpt", "glm", "codex", "deepseek", "qwen", "qwq", "gemini", "gemma", "kimi", "moonshot", "minimax", "grok", "mistral", "devstral", "codestral", "llama", "doubao", "hunyuan", "ernie", "nemotron", "muse", "adaptive"];
  const fam = first.replace(/[0-9.]+$/, "");
  if (!o && !known.includes(fam)) return null;
  return parts.map((w, i) => (i === 0 && o ? w : word(w))).join(" ");
}

/// A version spelled in parts joined again (gpt-5-6 is GPT-5.6, kimi-k2-6 Kimi K2.6): a part of one or two digits after
/// one that ends in a digit, not a longer one (deepseek-r1-0528 is a date).
function joined(words: string[]): string[] {
  const out: string[] = [];
  for (const w of words) {
    const last = out[out.length - 1];
    if (last !== undefined && /[0-9]$/.test(last) && /^[0-9]{1,2}$/.test(w)) out[out.length - 1] = `${last}.${w}`;
    else out.push(w);
  }
  return out;
}

const BRANDS: Record<string, string> = {
  deepseek: "DeepSeek", minimax: "MiniMax", qwq: "QwQ", glm: "GLM", gpt: "GPT", swe: "SWE", oss: "OSS", moonshot: "Moonshot", devstral: "Devstral",
  codestral: "Codestral", llama: "Llama", ernie: "ERNIE", vl: "VL", r1: "R1", it: "IT",
};

function word(w: string): string {
  if (w in BRANDS) return BRANDS[w]!;
  if (/^[0-9]+(?:\.[0-9]+)?[bmk]$/.test(w)) return w.toUpperCase();
  const chars = [...w];
  if (chars.length === 0) return "";
  return chars[0]!.toUpperCase() + chars.slice(1).join("");
}
