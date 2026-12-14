// A model id's shape, free of any import: the station reads ids through here (station/src/read/usage.ts), so nothing
// of the catalog or the core's words is pulled into its bundle. Worded model names stay in model.ts.

export const isDigits = (s: string): boolean => s.length > 0 && /^[0-9]+$/.test(s);
const isAlpha = (s: string) => s.length > 0 && /^[A-Za-z]+$/.test(s);

const KEY_CACHE_MOST = 2048;
const keyCache = new Map<string, string>();

/// The two spellings of a Claude version, without changing any other part of the ID.
export const claudeVersionKey = (id: string): string =>
  id.startsWith("claude-") ? id.replace(/(\d)\.(?=\d)/g, "$1-") : id;

/// What a model is, however it is spelled: lower case, without its provider's prefix, region, version stamp or date.
export function key(id: string): string {
  const cached = keyCache.get(id);
  if (cached !== undefined) return cached;
  const lower = id.trim().toLowerCase();
  const at = lower.indexOf("[");
  const [base, context] = at >= 0 ? [lower.slice(0, at), lower.slice(at)] : [lower, ""];
  let m = base.split("/").pop() ?? base;
  m = m.split("@")[0]!;
  for (;;) {
    const dot = m.indexOf(".");
    if (dot < 0) break;
    const head = m.slice(0, dot);
    const rest = m.slice(dot + 1);
    if (!isAlpha(head) || rest === "") break;
    m = rest;
  }
  // Claude's version said with a dot (OpenRouter's anthropic/claude-opus-5.5) is Anthropic's claude-opus-5-5: apart,
  // a session's model was found on no gateway account, and none took it on once its subscriptions ran out.
  m = claudeVersionKey(m);
  const v = m.lastIndexOf("-v");
  if (v >= 0 && stamp(m.slice(v + 2))) m = m.slice(0, v);
  const parts = m.split("-");
  const n = parts.length;
  const digits = (s: string, k: number) => s.length === k && isDigits(s);
  if (n > 1 && digits(parts[n - 1]!, 8)) m = parts.slice(0, n - 1).join("-");
  else if (n > 3 && digits(parts[n - 3]!, 4) && digits(parts[n - 2]!, 2) && digits(parts[n - 1]!, 2)) m = parts.slice(0, n - 3).join("-");
  if (m.startsWith("fusion-") && m.includes("-sidekick-")) {
    const split = splitDevinFusion(m);
    if (split !== null) m = split.model;
  }
  const out = m + context;
  if (keyCache.size >= KEY_CACHE_MOST) keyCache.clear();
  keyCache.set(id, out);
  return out;
}

function stamp(s: string): boolean {
  const colon = s.indexOf(":");
  if (colon < 0) return false;
  return isDigits(s.slice(0, colon)) && isDigits(s.slice(colon + 1));
}

/// Whether two spellings are one model.
export function same(a: string, b: string): boolean {
  return a === b || key(a) === key(b);
}

const AGY_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEVIN_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/// An Antigravity ACP tiered `modelId` (`gemini-4-carbon-high`, `claude-opus-5-5-medium`, `gpt-oss-120b-medium`) split
/// into its base model and thinking level; null when `id` carries no trailing level.
export function splitAgyTier(id: string): { model: string; effort: string } | null {
  const trimmed = id.trim();
  const effort = AGY_LEVELS.find((l) => trimmed.endsWith(`-${l}`) && trimmed.length > l.length + 1);
  return effort === undefined ? null : { model: trimmed.slice(0, -effort.length - 1), effort };
}

/// A Devin Fusion model (`fusion-<lead>-sidekick-<side>` or legacy `fusion-<lead>-<effort>-sidekick-<side>`) split
/// into its normalized `model` (`fusion-<lead>-sidekick-<side>`), `lead`, `side` and optional legacy `leadEffort`.
export function splitDevinFusion(id: string): { model: string; lead: string; side: string; leadEffort: string | null } | null {
  const trimmed = id.trim();
  if (!trimmed.startsWith("fusion-")) return null;
  const mark = "-sidekick-";
  const at = trimmed.indexOf(mark, 7);
  if (at <= 7 || at + mark.length >= trimmed.length) return null;
  const rawLead = trimmed.slice(7, at);
  const side = trimmed.slice(at + mark.length);
  const leadEffort = DEVIN_LEVELS.find((l) => rawLead.endsWith(`-${l}`) && rawLead.length > l.length + 1) ?? null;
  const lead = leadEffort === null ? rawLead : rawLead.slice(0, -leadEffort.length - 1);
  return { model: `fusion-${lead}-sidekick-${side}`, lead, side, leadEffort };
}

/// A Devin Fusion lead id normalized by stripping any trailing thinking level (`gpt-6-sol-max` -> `gpt-6-sol`).
export function devinFusionLead(lead: string): string {
  const trimmed = lead.trim();
  const eff = DEVIN_LEVELS.find((l) => trimmed.endsWith(`-${l}`) && trimmed.length > l.length + 1);
  return eff === undefined ? trimmed : trimmed.slice(0, -eff.length - 1);
}
