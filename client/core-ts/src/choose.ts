// What a chat runs on, chosen. A new chat's page (`newChat`): the station it starts on and the model,
// runtime, depth and account it runs there, as last picked on this device (records in the data center's `choice`
// table, each workspace's apart). A model control (`pick`): what a chat, a connect or a new chat runs on now, what is
// picked in its panel until saved, and what that means. Profiles a station has not checked since it started are
// checked once as its overview comes in (a sync task, not a subscription's: rule 6).
import { Effect } from "effect";
import { chosenSpeed, modelSpeed, speedFields, ultrafastModel, type ModelSpeed } from "./model-speed.ts";
import type { Data } from "./data.ts";
import { CoreError } from "./error.ts";
import * as format from "./format.ts";
import { t } from "./i18n.ts";
import { canUpdateStation } from "./views/station-updates.ts";
import * as ops from "./ops.ts";
import * as present from "./present.ts";
import type { Owner } from "./core/routing.ts";
import { topicKey, type Topic } from "./protocol.ts";
import * as model from "./shapes/model.ts";
import { computed, Marks, type Derived } from "./reactive.ts";
import { timed } from "./spent.ts";
import type { Store, Value } from "./store.ts";
import { arr as arrU, equal, get as getU, isObject, sharedValue } from "./util.ts";
import { borrowable, effortDefault, hasBorrowable, lends, overageCredits, quotaLine, servingIn, sourced, stationModels, subsetEfforts } from "./views/models.ts";
import { type SafeModeBlock, type StationSafeGuard, safeModeBlockFor } from "./views/lock.ts";
import { profileServes } from "./views/profile-scope.ts";
import { pendingKeyMade } from "./views/local.ts";
import { type PresetRecord, type Stars, RecordRefusal, isGone, mergeStars } from "./preset-records.ts";
import { cachedPick, heldOf, presetProjectsHeld, starredKeys, starsHeld } from "./presets-kept.ts";
import { work } from "./work.ts";
import { ofAddress, stationRoster } from "./workspace.ts";
import { full, weight, type Busy } from "../../../shared/station-busy.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

// The Codex catalog is per account. An empty reported list means the account offers no Ultrafast models.
function offersUltrafast(overview: unknown, modelId: unknown, accounts: J[], allowed: string[] | null = null): boolean {
  if (get(overview, "modelSpeeds") !== true || accounts.length === 0) return false;
  const accountIds = new Set<unknown>();
  for (const a of accounts) accountIds.add(a.id);
  const allowedSet = allowed !== null ? new Set<unknown>(allowed) : null;
  return arr(get(overview, "profiles")).some((p) =>
    get(get(p, "access"), "kind") === "subscription" && (allowedSet === null || allowedSet.has(p.id))
    && accountIds.has(p.id) && ultrafastModel(modelId, get(get(p, "check"), "codexUltrafastModels")));
}

const TABLE = "choice";
/// Sentinel kept in `ws:<scope>:last` when new chats are automatically load-balanced across allowlisted stations.
const AUTO_STATION = "__auto__";
const acceptsAuto = (s: J): boolean => s.acceptAutoChats === true && s.mode !== "tasks";
const chatStation = (s: J): boolean => s.mode !== "tasks" && typeof s.station === "string";

/// Where `newChat.place` put a new chat (choose-place.ts): the station's address, whether the workspace's scheduler
/// chose it, and what was picked for it on the station the page showed.
export type Placement = { station: string; policy: boolean; gen: number; carry?: J };
/// What a station said of `/scheduling/place` on its link now (choose-place.ts): its link's count (`link`, one more each
/// time it comes up again), whether it has the route (`route`; undefined: not known) and whether it was asked ahead.
export type PlaceRoute = { link: number; route?: boolean; ahead?: boolean };
/// Relative glyph advance widths for printable ASCII (32..126) measured in SF Pro 11pt, scaled to CJK = 100.
const ASCII_WIDTHS = [
  29, 32, 49, 64, 64, 94, 72, 30, 39, 39, 48, 64, 30, 48, 30, 31,
  64, 47, 61, 64, 65, 63, 65, 58, 65, 65, 30, 30, 64, 64, 64, 52,
  93, 68, 67, 73, 74, 61, 58, 76, 75, 28, 55, 67, 58, 89, 75, 78,
  64, 78, 66, 65, 64, 75, 68, 98, 69, 67, 67, 39, 31, 39, 64, 59,
  51, 56, 62, 57, 62, 58, 37, 62, 60, 25, 25, 55, 26, 88, 59, 60,
  62, 62, 39, 53, 37, 59, 55, 78, 53, 55, 55, 39, 27, 39, 64,
];

/// Proportional width estimate for comparing candidate `usualText` strings (CJK = 100, `·` = 30, ASCII per-glyph).
export function usualTextSpan(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 32 && c <= 126) w += ASCII_WIDTHS[c - 32]!;
    else if (c === 0xb7) w += 30;
    else if (c >= 0x2e80) w += 100;
    else w += 55;
  }
  return w;
}

/// How many of the combinations used most a model control's panel keeps nearest what opened it.
const NEAR = 4;
const FIELDS = ["runtime", "model", "effort", "profile", "profiles", "fast", "speed", "tui", "context"];
/// How a model runs, apart from who runs it: what is set by hand in a control's panel (`Choose`'s `#hand`).
const HOW = ["runtime", "effort", "fast", "speed", "tui", "context"];

const normProfiles = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const ids = [...new Set(v.filter((x): x is string => typeof x === "string" && x !== ""))];
  return ids.length > 0 ? ids : null;
};

function sessionPickAccounts(session: J): { profile: string | null; profiles?: string[] } {
  const ids = normProfiles(get(session, "profiles"));
  const profile = get(session, "profilePinned") === true ? text(get(session, "profile")) : ids?.length === 1 ? ids[0]! : null;
  return { profile, ...(profile === null && ids !== null && ids.length > 1 ? { profiles: ids } : {}) };
}

/// The most context picked (views/models.ts `contextSteps`), as a client says it: tokens, as a number or its digits;
/// anything else (null, "") the model's whole window.
const contextOf = (v: J): number | null => {
  const n = typeof v === "string" && /^[0-9]+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
};

/// What a pick's save does: done here, or a request to the station.
export type Saved = { done: J } | { op: ops.Request; notice?: string };

/// (`connect:<id>`: what a connect runs on; `connect-worker:<id>`: what a Comma connect's Workers run on, theirs or else
/// the connect's; `connect-tier:<id>:<tier>` and `connect-worker-tier:<id>:<tier>`: a tier of their automatic run,
/// station sessions/model-tiers.ts)
type Tier = "low" | "medium" | "high";
type Of = { kind: "new" } | { kind: "board"; id: string } | { kind: "session"; key: string } | { kind: "connect"; id: string; worker: boolean; tier?: Tier } | { kind: "connectNew"; form: string };

/// `<id>:<tier>` of a tier's pick.
function tierOf(rest: string, worker: boolean): Of | null {
  const at = rest.lastIndexOf(":");
  const [id, tier] = [rest.slice(0, at), rest.slice(at + 1)];
  return at > 0 && (tier === "low" || tier === "medium" || tier === "high") ? { kind: "connect", id, worker, tier } : null;
}

function of(o: string): Of {
  const at = o.indexOf(":");
  if (at < 0) {
    if (o === "new") return { kind: "new" };
    if (o === "connect-new") return { kind: "connectNew", form: "" };
  } else {
    const [head, rest] = [o.slice(0, at), o.slice(at + 1)];
    if (head === "connect-new" && rest !== "") return { kind: "connectNew", form: rest };
    if (head === "session" && rest !== "") return { kind: "session", key: rest };
    if (head === "board" && rest !== "") return { kind: "board", id: rest };
    if (head === "connect" && rest !== "") return { kind: "connect", id: rest, worker: false };
    if (head === "connect-worker" && rest !== "") return { kind: "connect", id: rest, worker: true };
    const tiered = head === "connect-tier" ? tierOf(rest, false) : head === "connect-worker-tier" ? tierOf(rest, true) : null;
    if (tiered !== null) return tiered;
  }
  throw CoreError.invalid(t("core-logic.choose.error.no_such", { of: o }));
}

/// Whether two values of a model control run the same: runtime, model, effort and account(s).
const sameRun = (a: J, b: J): boolean => {
  const accounts = (v: J): string => {
    const ps = normProfiles(get(v, "profiles"));
    return JSON.stringify(ps !== null && ps.length > 0 ? [...ps].sort() : text(get(v, "profile")) !== null ? [get(v, "profile")] : []);
  };
  return (get(a, "runtime") ?? null) === (get(b, "runtime") ?? null) && text(get(a, "model")) === text(get(b, "model")) &&
    text(get(a, "effort")) === text(get(b, "effort")) && accounts(a) === accounts(b);
};

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);
const address = (scope: string, id: string) => `${scope}/${id}`;
const text = (v: J): string | null => (typeof v === "string" && v !== "" ? v : null);

/// Whether a station's link says it is up, as the `stations` topic says it (views.ts `stationOnline` of `down` and
/// `linkValue`): picked of the link alone, so that its readers are told only as that changes.
const linkUp = (v: Value | undefined): boolean => {
  if (v === undefined || !("ok" in v)) return true;
  const state = get(v.ok, "state") ?? "connecting";
  if (state !== "online" && get(v.ok, "cause") === "updating") return false;
  return !(state === "offline" || (state === "connecting" && get(v.ok, "last") === "offline"));
};

const linkOldOf = (v: Value | undefined): string | null =>
  v !== undefined && "ok" in v ? text(get(v.ok, "old")) : null;

/// The fields of a station's overview that model choice (`newChat` and `pick`) reads: projected via `store.select` so
/// volatile overview ticks (`counts.running`, `interrupted`, `move`, `jobs`, `slackUsers`, `connects`, …) keep the
/// same selected reference and wake neither `pick` nor `newChat`.
const MODEL_OVERVIEW_FIELDS = [
  "profiles",
  "sharing",
  "modelMakers",
  "contextCaps",
  "accountSubsets",
  "modelSpeeds",
  "claudeTui",
  "sessionRuntimeChange",
  "connectRuntimeChange",
  "updates",
  // (the workspace's scheduling policy in force: where automatic assignment's new chat is asked with none on the
  // allowlist, choose-place.ts)
  "schedulingEnforced",
] as const;

const overviewConnects = (v: Value | undefined): J =>
  v !== undefined && "ok" in v ? arr(get(v.ok, "connects")) : [];

const modelOverviewCache = new WeakMap<object, J>();
const modelOverviewOf = (v: Value | undefined): J => {
  if (v === undefined || !("ok" in v)) return undefined;
  const o = v.ok;
  if (!isObject(o)) return o;
  const immutable = Object.isFrozen(o);
  if (immutable) {
    const cached = modelOverviewCache.get(o);
    if (cached !== undefined) return cached;
  }
  const out: Record<string, unknown> = {};
  for (const k of MODEL_OVERVIEW_FIELDS) {
    if (k in o) out[k] = (o as Record<string, unknown>)[k];
  }
  if (!immutable) return out;
  const kept = Object.freeze(out);
  modelOverviewCache.set(o, kept);
  return kept;
};

/// A station's overview as a model's choice reads another station's (views/models.ts `borrowable`, `hasBorrowable`,
/// `sourced` and `#likedFirst`), projected from its sharing flag and profiles (`stationPart` `profiles`) to ONLY the
/// fields model choice and borrowing read: volatile quota percentages (<100%), `checkedAt`, `pace`, `login`, etc. are
/// stripped so normal quota ticks on other stations keep an equal object and never wake `pick`.
function projectBorrowQuota(q: J): J {
  if (!isObject(q) || q.state !== "ok" || overageCredits(q)) return null;
  const rawWindows = arr(get(q, "windows"));
  const hasGroupScope = rawWindows.some((w) => {
    const sc = text(get(w, "scope"));
    return sc === "gemini" || sc === "3p";
  });
  const fullOf = (list: unknown): J[] => {
    const out: J[] = [];
    for (const w of arr(list)) {
      if (typeof get(w, "usedPercent") !== "number" || w.usedPercent < 100) continue;
      const scope = text(get(w, "scope"));
      const resetsAt = get(w, "resetsAt");
      out.push({
        ...(scope !== null ? { scope } : {}),
        usedPercent: 100,
        ...(typeof resetsAt === "number" ? { resetsAt } : {}),
      });
    }
    return out;
  };
  const windows = fullOf(rawWindows);
  const scoped = fullOf(get(q, "scoped"));
  if (windows.length === 0 && scoped.length === 0) return null;
  // Preserve `quotaFor`'s `hasGroupScope` flag if raw windows had a `gemini`/`3p` scope while only a non-group
  // scoped window reached 100% (otherwise `quotaFor` would treat that non-group window as applying to all models).
  if (hasGroupScope && windows.some((w) => typeof w.scope === "string") && !windows.some((w) => w.scope === "gemini" || w.scope === "3p")) {
    windows.push({ scope: "gemini", usedPercent: 0 });
  }
  return { state: "ok", windows, ...(scoped.length > 0 ? { scoped } : {}) };
}

const NOT_SHARING_BORROW_OVERVIEW: J = Object.freeze({ sharing: false, profiles: Object.freeze([]) });

function projectBorrowProfile(p: J): J {
  if (!isObject(p)) return p;
  const id = typeof get(p, "id") === "string" ? p.id : "";
  const name = typeof get(p, "name") === "string" ? p.name : present.profileName(p);
  const planText = typeof get(p, "planText") === "string" ? p.planText : present.profilePlanText(p);
  const access = get(p, "access");
  const share = get(p, "share");
  const checkEfforts = get(get(p, "check"), "modelEfforts");
  const quota = projectBorrowQuota(get(p, "quota"));
  const out: Record<string, unknown> = {
    id,
    name,
    enabled: get(p, "enabled") !== false,
    runtimes: [...arr(get(p, "runtimes"))],
    models: [...arr(get(p, "models"))],
    planText,
  };
  const named = get(p, "named");
  if (Array.isArray(named)) out.named = [...named];
  if (isObject(share)) {
    const sh: Record<string, unknown> = {};
    if (share.id !== undefined) sh.id = share.id;
    if (share.role !== undefined) sh.role = share.role;
    if (share.allow !== undefined) sh.allow = Array.isArray(share.allow) ? [...share.allow] : share.allow;
    out.share = sh;
  } else if (share !== undefined) {
    out.share = share;
  }
  if (isObject(access)) {
    const a: Record<string, unknown> = {};
    if (access.kind !== undefined) {
      a.kind = access.kind === "env" && typeof access.provider === "string" ? "api-provider" : access.kind;
    }
    if (access.login !== undefined) a.login = access.login;
    out.access = a;
  }
  if (typeof get(p, "priority") === "number") out.priority = p.priority;
  if (typeof get(p, "model") === "string") out.model = p.model;
  if (typeof get(p, "contextDefault") === "number") out.contextDefault = p.contextDefault;
  if (isObject(checkEfforts)) out.check = { modelEfforts: checkEfforts };
  if (quota !== null) out.quota = quota;
  return out;
}

export function projectBorrowOverview(sharing: boolean, profiles: J): J {
  if (!Array.isArray(profiles)) return null;
  return { sharing, profiles: profiles.map(projectBorrowProfile) };
}

/// Project an internal model option (which carries full `accounts`, `efforts`, `contexts`, `borrow`, etc.) to only
/// the `ModelOption` fields exposed by `PickView`, eliminating megabytes of stripped data from `Output.shape` & `Store.share`.
function pickOptionView(opt: J, extra?: { usual: J; usualText: string | null; usualMost: string | null; liked: boolean }): J {
  const out: Record<string, unknown> = {
    model: opt.model,
    name: opt.name,
    ids: opt.ids,
    runtimes: opt.runtimes,
  };
  if (opt.acpDefault === true) out.acpDefault = true;
  if (typeof opt.acpProfile === "string") out.acpProfile = opt.acpProfile;
  if (opt.shortName !== undefined) out.shortName = opt.shortName;
  if (opt.family !== undefined) out.family = opt.family;
  if (opt.maker !== undefined) out.maker = opt.maker;
  if (opt.spent !== undefined) out.spent = opt.spent;
  if (opt.availability !== undefined) out.availability = opt.availability;
  if (opt.fromText !== undefined) out.fromText = opt.fromText;
  if (opt.fromStation !== undefined) out.fromStation = opt.fromStation;
  if (extra !== undefined) {
    out.usual = extra.usual;
    out.usualText = extra.usualText;
    out.usualMost = extra.usualMost;
    out.liked = extra.liked;
  }
  return out;
}

/// Build a single-pass map from model id to newest history entry (with legacy tier effort filled), matching `#usual`.
function buildHistoryNewest(history: J[]): Map<string, J> {
  const out = new Map<string, J>();
  const put = (key: string, candidate: J) => {
    const prev = out.get(key);
    if (prev === undefined || (candidate.last ?? 0) > (prev.last ?? 0)) out.set(key, candidate);
  };
  for (const h of history) {
    const hm = get(h, "model");
    if (typeof hm !== "string") continue;
    put(hm, h);
    const hrt = get(h, "runtime");
    if (hrt === "agy") {
      const split = model.splitAgyTier(hm);
      if (split !== null && split.model !== hm) {
        put(split.model, text(get(h, "effort")) === null ? { ...h, effort: split.effort } : h);
      }
    } else if (hrt === "devin") {
      const fusion = model.splitDevinFusion(hm);
      if (fusion !== null && fusion.leadEffort !== null && fusion.model !== hm) {
        put(fusion.model, text(get(h, "effort")) === null ? { ...h, effort: fusion.leadEffort } : h);
      }
    }
  }
  return out;
}

/// A preset's concise summary, model mark, and first folder metadata for the preset picker rows.
export function presetMeta(
  p: J,
  stationNames: ReadonlyMap<string, string>,
): { summary?: string; maker?: J; runtime?: string; dirName?: string; dirRepo?: string } {
  const parts: string[] = [];
  const pm = get(p, "model");
  const modelId = isObject(pm) ? text(get(pm, "model")) : null;
  if (modelId !== null) {
    const mParts = [model.name(modelId)];
    const effort = text(get(pm, "effort"));
    if (effort !== null) mParts.push(format.effortLabel(effort));
    const speed = modelSpeed(get(pm, "speed"));
    if (speed === "ultrafast") mParts.push("Ultrafast");
    else if (speed === "fast" || get(pm, "fast") === true) mParts.push("Fast");
    parts.push(mParts.join(" "));
  }
  const dirBasename = (path: string): string => path.split(/[/\\]/).filter((x) => x !== "").pop() ?? path;
  const dirs = arr(get(p, "dirs"));
  if (dirs.length > 0) {
    const firstTwo = dirs.slice(0, 2).map((d) => dirBasename(text(get(d, "path")) ?? "")).filter((x) => x !== "");
    if (firstTwo.length > 0) {
      parts.push(dirs.length > 2 ? `${firstTwo.join(", ")} +${dirs.length - 2}` : firstTwo.join(", "));
    }
  }
  const singleStation = text(get(p, "station"));
  const subStations = arr(get(p, "stations")).filter((x): x is string => typeof x === "string" && x !== "");
  const nameOfStation = (s: string): string => {
    const sid = stationId(s);
    const found = stationNames.get(s) || stationNames.get(sid);
    return found !== undefined && found !== "" ? found : sid;
  };
  if (get(p, "autoStation") === true) {
    parts.push(t("web-main.preset.autoStation"));
  } else if (singleStation !== null) {
    parts.push(nameOfStation(singleStation));
  } else if (subStations.length === 1) {
    parts.push(nameOfStation(subStations[0]!));
  } else if (subStations.length > 1) {
    parts.push(t("web-main.preset.stationsCount", { n: subStations.length }));
  }
  const instr = get(p, "instructions");
  if (typeof instr === "string" && instr.trim() !== "") {
    parts.push(t("web-main.preset.hasInstructions"));
  }
  const summary = parts.join(" · ");
  const maker = modelId !== null ? present.maker(modelId) : undefined;
  const runtime = modelId !== null ? (text(get(pm, "runtime")) ?? undefined) : undefined;
  const firstDir = dirs[0];
  const dirName = firstDir !== undefined ? (dirBasename(text(get(firstDir, "path")) ?? "") || undefined) : undefined;
  const dirRepo = firstDir !== undefined ? (text(get(firstDir, "repo")) ?? undefined) : undefined;
  return {
    ...(summary !== "" ? { summary } : {}),
    ...(maker != null ? { maker } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(dirName !== undefined ? { dirName } : {}),
    ...(dirRepo !== undefined ? { dirRepo } : {}),
  };
}

/// Local preset usage history (`ws:<scope>:presetUsage`), bounded to 50 entries ordered by recency.
export function recordPresetUsage(history: J[], id: string, weight: number, now: number): { id: string; count: number; last: number }[] {
  const found = history.find((v) => get(v, "id") === id);
  const count = (typeof get(found, "count") === "number" ? found.count : 0) + weight;
  const out = history
    .filter((v) => typeof get(v, "id") === "string" && v.id !== "" && v.id !== id)
    .map((v) => ({ id: v.id as string, count: typeof v.count === "number" ? v.count : 0, last: typeof v.last === "number" ? v.last : 0 }));
  out.push({ id, count, last: now });
  out.sort((a, b) => b.last - a.last);
  return out.slice(0, 50);
}

/// What preset `p` binds a new chat to (the user, 2026-11-13: what a preset names, its chats run with, and the page does
/// not change it; to run otherwise is to edit the preset or open the chat with none): the model's configuration it
/// names (null: any), and the ids of the stations its chats may start on (null: any up, `autoStation` too).
function presetBinds(p: J): { model: J | null; stations: string[] | null } {
  const pm = get(p, "model");
  const model = isObject(pm) && text(get(pm, "model")) !== null ? pm : null;
  const one = text(get(p, "station"));
  const some = arr(get(p, "stations")).filter((x): x is string => typeof x === "string" && x !== "").map(stationId);
  return { model, stations: one !== null ? [stationId(one)] : some.length > 0 ? some : null };
}

function tuiFields(value: J): { tui?: true } {
  return get(value, "tui") === true ? { tui: true } : {};
}

/// A station's choice `base` as a preset's model configuration `pm` makes it: all of it the preset's, what the
/// preset leaves out the model's own (its first runtime where the one kept does not run it, its default effort).
function boundChoice(pm: J, base: J): J {
  return {
    ...base,
    model: pm.model,
    runtime: text(get(pm, "runtime")) ?? (get(base, "model") === pm.model ? get(base, "runtime") : ""),
    effort: text(get(pm, "effort")) ?? "",
    tui: get(pm, "tui") === true ? true : undefined,
    fast: typeof get(pm, "fast") === "boolean" ? pm.fast : null,
    speed: modelSpeed(get(pm, "speed")),
    context: get(pm, "context") ?? null,
    profile: text(get(pm, "profile")) ?? "",
    profiles: get(pm, "profiles") ?? null,
  };
}

/// What a chat that chose no most context runs with on `runtime`, as a model control offers it: its profiles' default
/// where they keep one (默认 · 400K; just 默认 where they differ), else the model's whole window (完整 · 1M; just 完整
/// where its window is not known).
const wholeWindow = (option: J, runtime: string): string => {
  const d = get(get(option, "contextDefaults"), runtime);
  if (typeof d === "number") return d > 0 ? t("core-logic.choose.context.default_of", { window: format.compactNumber(d) }) : t("core-logic.choose.context.default");
  return typeof get(option, "contextWindow") === "number" ? t("core-logic.choose.context.whole_of", { window: format.compactNumber(option.contextWindow) }) : t("core-logic.choose.context.whole");
};

/// Whether `runtime` is installed on a station according to its overview's `updates` list.
/// Older stations or unloaded overviews that omit the entry are treated as installed.
function runtimeInstalled(overview: J, runtime: string | null | undefined): boolean {
  if (typeof runtime !== "string" || runtime === "") return true;
  const entry = arr(get(overview, "updates")).find((u) => get(u, "id") === runtime);
  return entry === undefined || get(entry, "installed") !== false;
}

/// Whether model option `o` runs on `runtime`.
const runsOn = (o: J, runtime: unknown): boolean => arr(get(o, "runtimes")).some((r) => equal(r, runtime));

function optionOf(options: J[], m: string | null, runtime: string | null = null, profile: string | null = null): J {
  if (m === null || m === "") {
    if (runtime === "acp") {
      if (profile !== null && profile !== "") {
        const byProfile = options.find((o) => o.acpDefault === true && o.acpProfile === profile);
        if (byProfile !== undefined) return byProfile;
      }
      return options.find((o) => o.acpDefault === true);
    }
    return undefined;
  }
  if (runtime !== null && runtime !== "") {
    const byRt =
      options.find((o) => runsOn(o, runtime) && o.model === m) ??
      options.find((o) => runsOn(o, runtime) && arr(o.ids).some((i) => i === m));
    if (byRt !== undefined) return byRt;
  }
  const direct = options.find((o) => o.model === m) ?? options.find((o) => arr(o.ids).some((i) => i === m));
  if (direct !== undefined) return direct;
  if (runtime === "acp") return undefined;
  const k = model.key(m);
  const byKey = options.find((o) => typeof o.model === "string" && model.key(o.model) === k);
  if (byKey !== undefined) return byKey;
  const fusion = model.splitDevinFusion(k);
  const sides = fusion !== null ? model.devinFusionSidesFor(fusion.lead) : null;
  if (fusion === null || sides === null || !sides.includes(fusion.side)) return undefined;
  const lead = options.find((o) => typeof o.model === "string" && model.key(o.model) === fusion.lead && arr(o.runtimes).includes("devin"));
  if (lead === undefined) return undefined;
  return {
    ...lead,
    model: k,
    name: model.name(k),
    ids: [k],
    runtimes: ["devin"],
    efforts: { devin: arr(get(lead.efforts, "devin")) },
    contexts: { devin: arr(get(lead.contexts, "devin")) },
    accounts: { devin: arr(get(lead.accounts, "devin")) },
  };
}

/// Legacy Antigravity ACP tiered model IDs (`gemini-4-carbon-high`, `claude-opus-5-5-medium`, `gpt-oss-120b-medium`)
/// and legacy Devin Fusion effort-baked IDs (`fusion-gpt-6-sol-max-sidekick-swe-2-medium`) matched against a
/// normalized station's options when the tiered ID itself is no longer listed.
function matchTiered(options: J[], m: string | null): { entry: J; effort: string; runtime: "agy" | "devin" } | null {
  if (m === null || m === "") return null;
  if (options.some((o) => o.model === m || arr(o.ids).some((i) => i === m))) return null;
  const split = model.splitAgyTier(m);
  if (split !== null) {
    const entry = optionOf(options, split.model) ?? options.find((o) => typeof o.model === "string" && model.same(o.model, split.model));
    if (entry !== undefined && arr(entry.runtimes).includes("agy")) return { entry, effort: split.effort, runtime: "agy" };
  }
  const fusion = model.splitDevinFusion(m);
  if (fusion !== null && fusion.leadEffort !== null) {
    const entry = optionOf(options, fusion.model);
    if (entry !== undefined && arr(entry.runtimes).includes("devin")) return { entry, effort: fusion.leadEffort, runtime: "devin" };
  }
  return null;
}

function normalizeTieredValue(options: J[], value: J): void {
  if ((value.runtime !== "agy" && value.runtime !== "devin") || typeof value.model !== "string") return;
  const tiered = matchTiered(options, value.model);
  if (tiered === null || tiered.runtime !== value.runtime) return;
  value.model = tiered.entry.model;
  if (value.effort === null) {
    const levels = arr(get(get(tiered.entry, "efforts"), tiered.runtime));
    if (levels.includes(tiered.effort)) value.effort = tiered.effort;
  }
}

/// The runtimes a chat can be set to Fast on (Codex on an OpenAI subscription, Claude Code on an Anthropic key: the
/// station's takesFast); the accounts that take it say so with their overview's `fast`.
const fastRuntime = (runtime: unknown): boolean => runtime === "codex" || runtime === "claude";

function choiceAccounts(choice: J): { asked: string[]; multi: boolean } {
  if (isObject(choice) && "profiles" in choice) {
    const ps = normProfiles(choice.profiles);
    if (ps !== null) return { asked: ps, multi: true };
    if (choice.profiles === null && text(get(choice, "profile")) === null) return { asked: [], multi: false };
  }
  const p = text(get(choice, "profile"));
  return { asked: p !== null ? [p] : [], multi: false };
}

function resolveAccounts(accounts: J[], asked: string[], multi: boolean): { profile: string | null; profiles: string[] | null; dropped: boolean } {
  if (asked.length === 0) return { profile: null, profiles: null, dropped: false };
  const matched = accounts.map((a) => a.id).filter((id): id is string => typeof id === "string" && asked.includes(id));
  if (matched.length === 0) return { profile: null, profiles: null, dropped: true };
  if (multi && accounts.length > 1 && matched.length === accounts.length) return { profile: null, profiles: null, dropped: false };
  if (matched.length === 1) return { profile: matched[0]!, profiles: null, dropped: false };
  return { profile: null, profiles: matched, dropped: false };
}

/// A choice as the station has it now.
export type Resolved = { entry: J; runtime: string | null; effort: string | null; fast: boolean | null; speed?: ModelSpeed; tui?: boolean; context: number | null; profile: string | null; profiles: string[] | null; efforts: J[]; contexts: number[]; accounts: J[] };

function resolveEntry(entry: J, choice: J, subsets = true, fallbackEffort: string | null = null): Resolved {
  const runtimes = entry !== undefined ? arr(entry.runtimes) : [];
  const rt = runtimes.find((r) => equal(r, get(choice, "runtime"))) ?? runtimes[0];
  const runtime = typeof rt === "string" ? rt : null;
  const at = (field: string) => (entry !== undefined && runtime !== null ? arr(get(get(entry, field), runtime)) : []);
  let efforts = at("efforts");
  const accounts = at("accounts");
  const { asked, multi } = choiceAccounts(choice);
  let { profile, profiles } = resolveAccounts(accounts, asked, multi);
  if ((!subsets || runtime === "acp") && profiles !== null) {
    profile = profiles[0] ?? null;
    profiles = null;
  }
  if (runtime === "acp" && profile === null && accounts.length > 0) {
    profile = entry?.acpDefault === true && typeof entry.acpProfile === "string" && entry.acpProfile !== ""
      ? entry.acpProfile
      : (typeof accounts[0]?.id === "string" ? accounts[0].id : null);
  }
  if (profile !== null) {
    const levels = get(accounts.find((a) => a.id === profile), "efforts");
    if (Array.isArray(levels)) efforts = levels;
  } else if (profiles !== null && runtime !== null) {
    const subset = accounts.filter((a) => profiles.includes(a.id));
    if (subset.length > 0) efforts = subsetEfforts(subset, runtime);
  }
  const e = text(get(choice, "effort")) ?? fallbackEffort;
  const effort = e !== null && efforts.some((x) => x === e) ? e : null;
  const speed = fastRuntime(runtime) ? modelSpeed(get(choice, "speed")) : null;
  const fast = speed !== null ? speed !== "standard" : typeof get(choice, "fast") === "boolean" && fastRuntime(runtime) ? choice.fast : null;
  const contexts = at("contexts").filter((n): n is number => typeof n === "number");
  const c = contextOf(get(choice, "context"));
  const context = c !== null && contexts.includes(c) ? c : null;
  return { entry: entry === undefined ? null : entry, runtime, effort, fast, ...speedFields({ speed }), ...(runtime === "claude" ? tuiFields(choice) : {}), context, profile, profiles, efforts, contexts, accounts };
}

export function resolve(options: J[], choice: J, subsets = true): Resolved {
  const rawModel = typeof get(choice, "model") === "string" ? choice.model : null;
  const rawRt = get(choice, "runtime");
  const rawProfile = text(get(choice, "profile"));
  const tiered = rawRt === "agy" || rawRt === "devin" || rawRt === undefined || rawRt === "" || rawRt === null ? matchTiered(options, rawModel) : null;
  const useTiered = tiered !== null && (rawRt === tiered.runtime || rawRt === undefined || rawRt === "" || rawRt === null);
  const entry = (useTiered ? tiered.entry : optionOf(options, rawModel, typeof rawRt === "string" ? rawRt : null, rawProfile)) ?? options[0];
  const runtimes = entry !== undefined ? arr(entry.runtimes) : [];
  const rt = runtimes.find((r) => equal(r, rawRt)) ?? runtimes[0];
  const runtime = typeof rt === "string" ? rt : null;
  return resolveEntry(entry, choice, subsets, useTiered && runtime === tiered.runtime ? tiered.effort : null);
}

function picked(r: Resolved): J {
  return {
    model: r.entry !== null ? (r.entry.acpDefault === true ? null : r.entry.model) : null,
    runtime: r.runtime ?? "claude",
    effort: r.effort,
    fast: r.fast,
    ...speedFields(r), ...tuiFields(r),
    context: r.context,
    profile: r.profile,
    ...(r.profiles !== null ? { profiles: r.profiles } : {}),
  };
}

function withAccountPlan(label: string, profile: J): string {
  const plan = text(get(profile, "planText"));
  if (plan === null) return label;
  return label === "" ? plan : `${label} · ${plan}`;
}

/// The account a control on `value` names (PickAccount; none where it names none) and what it is made of: the one it is
/// kept to (`kept`, its id, or `keptProfiles` when kept to several), its window running low (`low`). It is the one kept
/// to, as `option` (the model it runs, its accounts) has it, else the one it is on now (`current`, a chat's); `quiet`,
/// a new chat's, which names the station's pick only where it runs low, and no account's allowance.
function named(value: J, option: J, current: J, quiet: boolean): { kept: string | null; keptProfiles: string[] | null; low: J; account: J } {
  const rawProfiles = normProfiles(get(value, "profiles"));
  const kept = text(get(value, "profile")) ?? (rawProfiles !== null && rawProfiles.length === 1 ? rawProfiles[0]! : null);
  const keptProfiles = kept === null && rawProfiles !== null && rawProfiles.length > 1 ? rawProfiles : null;
  const offered = option !== undefined && option !== null ? arr(get(get(option, "accounts"), typeof value.runtime === "string" ? value.runtime : "")) : [];
  if (keptProfiles !== null) {
    const subset = offered.filter((a) => keptProfiles.includes(a.id));
    const shown = current !== null && keptProfiles.includes(current.id) ? current : null;
    const levels = subset.map((a) => get(quotaLine(get(a, "quota")), "level") ?? null);
    const low = shown !== null ? (get(quotaLine(get(shown, "quota")), "level") ?? null) : levels.length > 0 && levels.every((l) => l !== null) ? levels[0] : null;
    const txt =
      shown !== null && typeof shown.name === "string" && shown.name !== ""
        ? t("core-logic.choose.account.count_on", { n: keptProfiles.length, name: shown.name })
        : t("core-logic.choose.account.count", { n: keptProfiles.length });
    return { kept: null, keptProfiles, low, account: { text: withAccountPlan(txt, shown), auto: false, level: low, profile: quiet ? null : shown } };
  }
  let shown: J = null;
  if (kept !== null) shown = offered.find((a) => a.id === kept) ?? null;
  if (shown === null) shown = current;
  const low = shown !== null ? (get(quotaLine(get(shown, "quota")), "level") ?? null) : null;
  if (quiet && kept === null && low === null) return { kept, keptProfiles: null, low, account: null };
  const txt =
    kept !== null
      ? shown !== null
        ? typeof shown.name === "string"
          ? shown.name
          : kept
        : kept
      : shown !== null
        ? t("core-logic.choose.account.auto_on", { name: typeof shown.name === "string" ? shown.name : "" })
        : t("core-logic.choose.account.auto");
  return { kept, keptProfiles: null, low, account: { text: withAccountPlan(txt, shown), auto: kept === null, level: low, profile: quiet ? null : shown } };
}

function speedMarkText(value: J, current: J, profileById: (id: string) => unknown, accounts: J[] = []): "Fast" | "Ultrafast" | null {
  if (!fastRuntime(value.runtime)) return null;
  const speed = chosenSpeed(value);
  if (speed === "standard") return null;
  const vProfiles = normProfiles(get(value, "profiles"));
  const vCurrent = typeof get(current, "id") === "string" && (vProfiles === null || vProfiles.includes(current.id)) ? current.id : null;
  const pinned = text(get(value, "profile"));
  const mark = (profile: unknown) => {
    const fast = get(profile, "fast");
    if (typeof fast !== "boolean" || get(profile, "runtime") !== value.runtime) return null;
    if (speed === "ultrafast") {
      const model = value.model ?? get(profile, "model");
      return value.runtime === "codex" && get(get(profile, "access"), "kind") === "subscription"
        && ultrafastModel(model, get(get(profile, "check"), "codexUltrafastModels")) ? "Ultrafast" : null;
    }
    return speed === "fast" || fast ? "Fast" : null;
  };
  // An explicit speed can use any eligible account in the chosen subset. An inherited speed uses one account only.
  const only = pinned ?? (speed === null || vProfiles === null ? vCurrent ?? vProfiles?.[0] ?? null : null);
  if (only !== null) return mark(profileById(only));
  if (speed === null) return null;
  for (const id of vProfiles ?? accounts.map((account) => account.id)) {
    const shown = mark(profileById(id));
    if (shown !== null) return shown;
  }
  return null;
}

/// The saved speed shown by the composer, with the same account default as the model picker.
export function sessionSpeedMarkText(session: J, current: J, profileById: (id: string) => unknown): "Fast" | "Ultrafast" | null {
  const value = { runtime: session.runtime, model: session.model, speed: session.speed, fast: session.fast, ...sessionPickAccounts(session) };
  return speedMarkText(value, current, profileById);
}

const comboFast = (v: J): boolean | null => fastRuntime(get(v, "runtime")) && chosenSpeed(v) !== null ? chosenSpeed(v) !== "standard" : null;

/// Whether `a` and `b` are the same combination used here (`ws:<scope>:frequent`): the same model, runtime, how hard it
/// thinks, how fast and how much context (none, an entry kept before context was: its model's whole window).
export function sameCombo(a: J, b: J): boolean {
  return ["model", "runtime", "effort"].every((f) => text(get(a, f)) === text(get(b, f))) && (fastRuntime(get(a, "runtime")) ? chosenSpeed(a) : null) === (fastRuntime(get(b, "runtime")) ? chosenSpeed(b) : null) && (get(a, "tui") === true) === (get(b, "tui") === true) && contextOf(get(a, "context")) === contextOf(get(b, "context"));
}

/// A combination used here, kept by what it is (sameCombo). Usage stays bounded on the device; ties favour the most
/// recently started chat.
export function recordCombo(history: J[], choice: J, now: number): J[] {
  const same = (v: J) => sameCombo(v, choice);
  const found = history.find(same);
  const count = (typeof get(found, "count") === "number" ? found.count : 0) + 1;
  const out = history.filter((v) => !same(v));
  out.push({ model: get(choice, "model") ?? null, runtime: get(choice, "runtime") ?? null, effort: text(get(choice, "effort")), fast: comboFast(choice), ...speedFields(choice), ...tuiFields(choice), context: contextOf(get(choice, "context")), count, last: now });
  out.sort((a, b) => (typeof b.last === "number" ? b.last : 0) - (typeof a.last === "number" ? a.last : 0));
  return out.slice(0, 64);
}

/// The combinations used most here (a configuration each: model, runtime, how hard it thinks, how fast, how much
/// context; the same model run two ways is two), the most first, then the most recently used, at most `NEAR`. Only
/// still runnable ones are offered: never silently change a remembered depth, runtime or context; one only another
/// station has (borrowable) is left out. An unavailable Ultrafast is shown with the speed that will be used instead.
/// `fixed`: the runtime the control cannot leave, only its own offered and none said by it.
export function frequentCombos(history: J[], options: J[], current: Resolved, fixed: string | null = null, showRuntime = false, ultrafastAvailable: (id: string) => boolean = () => true, claudeTui = false): J[] {
  const sorted = [...history].sort(
    (a, b) => (typeof b.count === "number" ? b.count : -1) - (typeof a.count === "number" ? a.count : -1) || (typeof b.last === "number" ? b.last : 0) - (typeof a.last === "number" ? a.last : 0),
  );
  const seen = new Set<string>();
  const out: J[] = [];
  for (const v of sorted) {
    if (out.length >= NEAR) break;
    const rawModel = typeof get(v, "model") === "string" ? v.model : null;
    const runtime = get(v, "runtime");
    const tiered = runtime === "agy" || runtime === "devin" ? matchTiered(options, rawModel) : null;
    const useTiered = tiered !== null && tiered.runtime === runtime;
    const entry = useTiered ? tiered.entry : optionOf(options, rawModel);
    if (entry === undefined || entry.availability === "borrowable") continue;
    if (typeof runtime !== "string" || !arr(entry.runtimes).some((r) => r === runtime)) continue;
    if (fixed !== null && runtime !== fixed) continue;
    if (v.tui === true && (runtime !== "claude" || !claudeTui)) continue;
    const effort =
      text(get(v, "effort")) ??
      (useTiered && arr(get(get(entry, "efforts"), runtime)).includes(tiered.effort) ? tiered.effort : null);
    const fast = comboFast(v);
    const speed = modelSpeed(get(v, "speed"));
    if (speed === "ultrafast" && runtime !== "codex") continue;
    const speedUnavailable = speed === "ultrafast" && !ultrafastAvailable(entry.model);
    const context = contextOf(get(v, "context"));
    const r = resolve(options, { model: entry.model, runtime, effort, fast, ...speedFields(v), ...tuiFields(v), context, profile: current.profile, profiles: current.profiles });
    if (r.effort !== effort || r.context !== context) continue;
    const m = typeof entry.model === "string" ? entry.model : null;
    if (m === null) continue;
    const key = JSON.stringify([m, runtime, effort, chosenSpeed(v), v.tui === true, context]);
    if (seen.has(key)) continue;
    seen.add(key);
    // (the effort as the picker says it; none, the runtime's own)
    const effortText = effort === null ? t("core-logic.choose.default_effort") : format.effortLabel(effort);
    const name = typeof entry.name === "string" ? entry.name : m;
    // the runtime only where the model runs on more than one
    const runtimeText = arr(entry.runtimes).length > 1 ? format.runtimeLabel(runtime) : null;
    const speedText = speedUnavailable ? t("core-logic.choose.speed.ultrafast_fallback") : speed === "ultrafast" ? "Ultrafast" : fast === null ? null : fast ? "Fast" : t("core-logic.choose.speed.standard");
    const baseLabel = runtimeText === null ? `${name} · ${effortText}` : `${name} · ${runtimeText} · ${effortText}`;
    const label = [baseLabel, speedText, v.tui === true ? "TUI" : null].filter(Boolean).join(" · ");
    // how it runs in words, after its name: the runtime where it can be another or the station runs several (its short
    // name, format.runtimeShort), the effort, the speed, the context
    const runtimeShown = arr(entry.runtimes).length > 1 || (showRuntime && fixed === null);
    const parts = [fixed === null && runtimeShown ? format.runtimeShort(runtime) : null, effortText, speedText, v.tui === true ? "TUI" : null, context === null ? null : format.compactNumber(context)].filter((x): x is string => x !== null);
    const selected = !speedUnavailable && current.entry !== null && current.entry.model === m && current.runtime === runtime && current.effort === effort && chosenSpeed(current) === chosenSpeed(v) && (current.tui === true) === (v.tui === true) && current.context === context;
    out.push({ model: m, runtime, effort, fast, ...speedFields(v), ...tuiFields(v), context, ...(speedText === null ? {} : { speedText }), label, text: parts.join(" · "), name, ...(runtimeText === null ? {} : { runtimeText }), effortText, selected });
  }
  return out;
}

export type ChooseEnv = {
  store: Store;
  data: Data;
  now: () => number;
  /// An agent as a chat's view has it (views.ts `agent`).
  agent: (station: string, key: string) => J;
  /// Whether `station`'s overview is read and unreadable by this core (views.ts `overviewUnreadable`).
  overviewUnreadable?: (station: string) => boolean;
  /// Someone else's preset of a workspace as last read (views/presets.ts `othersFound`).
  othersFound?: (scope: string, id: string) => PresetRecord | undefined;
  /// The person starred or unstarred a model in a workspace: carried to its stations (views/presets.ts `carryAll`).
  starsChanged?: (scope: string) => void;
  /// Safe mode in a workspace (`views/lock.ts` `stationsGuard`); none where not given.
  guard?: (scope: string) => StationSafeGuard | null;
};

export class Choose implements Owner {
  readonly #env: ChooseEnv;
  /// What its pages read of what is chosen here (drafts, choices, what is being added): made again as it changes.
  readonly #chosen = new Marks();
  readonly #drafts = new Map<string, Record<string, J>>();
  /// Other stations' models are offered only after the panel asks for them. This is a panel's filter, never a saved
  /// model choice; changing how a model runs keeps it, opening the panel anew starts with this station again.
  readonly #otherStations = new Set<string>();
  /// A model borrowed from a control's panel (`pick.borrow`), by its topic's key: how it was picked there, saved as
  /// it comes to run on the station (`lentNow`), and shown as that control's model meanwhile (the user, 2026-11-16:
  /// 借用完毕后应该选中借用的模型，而不是回到老的模型). Picking another model in that control drops it.
  readonly #lent = new Map<string, { station: string; of: string; picks: J }>();
  readonly #adding = new Map<string, J>();
  /// What was set by hand in a control's panel since it opened (a `pick.save` of how it runs with no model: how hard
  /// it thinks, its runtime, how fast, how much context), by its topic's key: what a model never run here would run
  /// with picked in that panel next (`#pick`'s `usual`). One that has run here is picked as it last ran whatever was
  /// set since: a model used most is the model with how it runs (the user, 2026-11-10: 「常用模型按理说是包括思考深度
  /// 的，这样随便切会让常用模型的配置失效」, of every model picked taking what was set by hand).
  readonly #hand = new Map<string, Record<string, J>>();
  /// What `#hand` held before the last save asked of the station, put back if that fails (`unsaved`).
  readonly #handWas = new Map<string, Record<string, J> | null>();
  readonly #saving = new Map<string, number>();
  /// The pending chat in each workspace. Its key and any explicit mode last until that chat is accepted.
  readonly #next = new Map<string, { key: string; tui?: boolean }>();
  /// Most recently used station id per workspace in automatic assignment mode, used to break ties so consecutive chats spread.
  readonly #autoRecent = new Map<string, string>();
  /// The station automatic assignment last showed per workspace: kept while another is not a whole step less busy, so a
  /// CPU sample crossing a quarter (every 10 s) does not swap the station, and with it the model, under the person.
  readonly #autoShown = new Map<string, string>();
  /// Where `newChat.place` put a new chat (choose-place.ts), by the key it is to be made under: the station's address,
  /// whether the workspace's scheduler chose it (`policy`) and what was picked for it on the station shown (`carry`).
  /// Taken by `newChat.create` of that key on that station alone.
  readonly #placements = new Map<string, Placement>();
  /// What each station said of `/scheduling/place` on its link now, by its address (choose-place.ts): one a station.
  readonly placeRoutes = new Map<string, PlaceRoute>();
  /// Per-station borrow-relevant overview projections (`computed` with `equal` reference preservation, LRU-capped):
  /// shields `pick` from normal quota/pace/checkedAt ticks on other stations in the workspace.
  readonly #borrowOverviews = new Map<string, Derived<J>>();
  /// Per-station overview readability booleans (`computed`), used when `ChooseEnv.overviewUnreadable` is omitted.
  readonly #unreadable = new Map<string, Derived<boolean>>();
  /// Per-station default liked model keys (`computed` with `equal` reference preservation), used by `#likedFirst`
  /// only when `ws:<scope>:liked` has never been saved so volatile remote quota ticks never wake `pick`.
  readonly #likedKeys = new Map<string, Derived<readonly string[]>>();

  /// The preference on this device. A chat or preset with a model keeps its own choice.
  setDefaultTui(on: boolean): void {
    this.#env.data.put(TABLE, "defaultTui", on, false);
    this.#changed();
  }

  constructor(env: ChooseEnv) {
    this.#env = env;
  }

  owns(topic: Topic): boolean {
    return topic.topic === "newChat" || topic.topic === "pick";
  }

  stop(topic: Topic): void {
    this.#drafts.delete(topicKey(topic));
    this.#otherStations.delete(topicKey(topic));
    this.#hand.delete(topicKey(topic));
    this.#handWas.delete(topicKey(topic));
  }

  compute(topic: Topic): Value | undefined {
    this.#chosen.read();
    try {
      if (topic.topic === "newChat") return { ok: this.#newChat(topic.scope as string) };
      return timed("pick.make", () => this.#pick(topic, topic.station as string, topic.of as string));
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      return { err: e };
    }
  }

  #modelOverview(station: string): J {
    if (typeof this.#env.store.select === "function") return this.#env.store.select({ topic: "overview", station }, modelOverviewOf);
    const v = this.#env.store.get({ topic: "overview", station });
    return modelOverviewOf(v === undefined ? undefined : { ok: v });
  }

  /// A station's profiled overview slice (`sharing`, `profiles`, …), read from `data.overviewProfiled` so other
  /// stations in the workspace never read full overviews from SQLite just for sharing/borrowing checks.
  #profiledOverview(station: string): J {
    if (typeof this.#env.data.overviewProfiled === "function") return this.#env.data.overviewProfiled(station);
    return this.#modelOverview(station);
  }

  #changed(): void {
    this.#chosen.touch();
  }

  // ── a new chat ──

  #record(key: string): J {
    return this.#env.data.record(TABLE, key);
  }

  #choice(scope: string, id: string): J {
    const kept = this.#record(`ws:${scope}:station:${id}`) ?? this.#record(`station:${id}`) ?? {};
    const pm = this.#bound(scope)?.model;
    if (pm !== null && pm !== undefined) return boundChoice(pm, kept);
    const station = address(scope, id);
    const supported = get(this.#modelOverview(station), "claudeTui") === true;
    return { ...kept, tui: supported && (this.#next.get(scope)?.tui ?? (this.#record("defaultTui") === true)) };
  }

  /// What the preset picked for the scope's new chats binds them to (`presetBinds`), with its name; none for none. Every
  /// choice made reads this, so it reads the picked one alone (`#pickedOne`: the device's record of it by its id, else
  /// the one station's list that has it), never the scope's stations' (`topic-work`'s pick, with three times the
  /// stations).
  #bound(scope: string): { name: string; model: J | null; stations: string[] | null } | undefined {
    const p = this.#pickedOne(scope)?.p;
    return p === undefined ? undefined : { name: text(get(p, "name")) ?? "", ...presetBinds(p) };
  }

  /// Whether a new chat of `scope` may start on station `id` as the preset picked binds it.
  allows(scope: string, id: string): boolean {
    const stations = this.#bound(scope)?.stations;
    return stations === null || stations === undefined || stations.includes(id);
  }

  /// Whether station `addr` runs the model a preset binds (`pm`; and its runtime, where it names one), as the station's
  /// overview lists its models: a preset's chats run with what it names on any station they start on (the user,
  /// 2026-11-14: 「我一个 argon 的预设，切到其它 station，模型不是 argon，这他妈对吗？」), so a station that does not run
  /// it is neither offered nor started on, never one the station's own first model stands in for.
  #runsBound(addr: string, pm: J): boolean {
    const entry = optionOf(this.#stationOptions(addr), text(get(pm, "model")));
    if (entry === undefined) return false;
    const overview = this.#modelOverview(addr);
    const rt = text(get(pm, "runtime"));
    if (pm.tui === true && ((rt !== null && rt !== "claude") || !arr(entry.runtimes).includes("claude") || get(overview, "claudeTui") !== true)) return false;
    if (pm.speed === "ultrafast") {
      const allowed = normProfiles(pm.profiles) ?? (typeof pm.profile === "string" && pm.profile !== "" ? [pm.profile] : null);
      if ((rt !== null && rt !== "codex") || !offersUltrafast(overview, pm.model, arr(get(entry.accounts, "codex")), allowed)) return false;
    }
    const runtimes = arr(entry.runtimes);
    if (rt !== null) return runtimes.includes(rt) && runtimeInstalled(overview, rt);
    return runtimes.length === 0 || runtimes.some((r) => typeof r === "string" && runtimeInstalled(overview, r));
  }

  #keepChoice(scope: string, id: string, choice: J, key = `ws:${scope}:station:${id}`): void {
    const kept: J = {};
    for (const f of FIELDS) {
      if (f === "tui") {
        if (choice.tui === true) kept.tui = true;
        continue;
      }
      if (f === "speed" && modelSpeed(get(choice, f)) === null) continue;
      kept[f] =
        f === "fast"
          ? (typeof get(choice, f) === "boolean" ? choice[f] : null)
          : f === "context"
            ? contextOf(get(choice, f))
            : f === "profiles"
              ? normProfiles(get(choice, f))
              : typeof get(choice, f) === "string"
                ? choice[f]
                : "";
    }
    this.#env.data.put(TABLE, key, kept, false);
  }

  #kept(scope: string): string {
    const v = this.#record(`ws:${scope}:last`) ?? this.#record(`scope:${scope}`) ?? this.#record("last");
    return typeof v === "string" ? v : "";
  }

  /// The station the scope's new chats last started on (its id; "" for none or automatic assignment).
  keptStation(scope: string): string {
    const v = this.#kept(scope);
    return v === AUTO_STATION ? "" : v;
  }

  #keepStation(scope: string, id: string): void {
    this.#env.data.put(TABLE, `ws:${scope}:last`, id, false);
  }

  /// Online stations in `online` explicitly opted into automatic assignment (never tasks-only rigs).
  #allowlisted(online: J[]): J[] {
    return online.filter(acceptsAuto);
  }

  /// The least busy station in `pool` (shared/station-busy.ts: agents running and CPU) that runs `pm` (or any station in `pool` when `pm` is null, without reading other stations' overviews).
  #pickBest(pool: J[], scope: string, pm: J | null = null): J | undefined {
    const runs = (s: J) => pm === null || (typeof s.station === "string" && this.#runsBound(s.station, pm));
    const list = pool.filter(runs);
    if (list.length === 0) return undefined;
    const recent = this.#autoRecent.get(scope);
    const shown = this.#autoShown.get(scope);
    // Full ones last (shared/station-busy.ts), then by weight, the one shown ahead by a step and a half unless just used.
    const rank = new Map<J, [number, number]>();
    for (const s of list) {
      const b = busyOf(s);
      const f = full(b);
      rank.set(s, [f ? 1 : 0, weight(b) - (!f && s.id === shown && s.id !== recent ? 1.5 : 0)]);
    }
    const sorted = [...list].sort((a, b) => {
      const [fa, wa] = rank.get(a)!;
      const [fb, wb] = rank.get(b)!;
      if (fa !== fb) return fa - fb;
      if (wa !== wb) return wa - wb;
      if (recent !== undefined) {
        const aRecent = a.id === recent ? 1 : 0;
        const bRecent = b.id === recent ? 1 : 0;
        if (aRecent !== bRecent) return aRecent - bRecent;
      }
      return 0;
    });
    if (typeof sorted[0].id === "string") this.#autoShown.set(scope, sorted[0].id);
    return sorted[0];
  }

  /// Pick the best allowlisted station in automatic assignment mode. If the initially picked station explicitly
  /// reports the resolved runtime as not installed (`overview.updates`: `{ id, installed: false }`), prefer an
  /// allowlisted station that has that runtime installed (falling back to the initial pick if none does).
  #pickAuto(allowlisted: J[], scope: string, pm: J | null): J | undefined {
    const station = this.#pickBest(allowlisted, scope, pm);
    if (station === undefined || typeof station.station !== "string" || typeof station.id !== "string") return station;
    const addr = station.station;
    const raw: J = this.#modelOverview(addr);
    const updates = arr(get(raw, "updates"));
    if (updates.length === 0 || !updates.some((u) => get(u, "installed") === false)) return station;
    const shownProfiles = this.#profilesShown(addr);
    if (!Array.isArray(shownProfiles)) return station;
    const served = servingIn(raw, scope, station.joined === true);
    const options = stationModels(served, this.#env.now()) as J[];
    const r = resolve(options, this.#choice(scope, station.id), get(raw, "accountSubsets") === true);
    const wanted = typeof r.runtime === "string" && r.runtime !== "" ? r.runtime : null;
    if (wanted === null || runtimeInstalled(raw, wanted)) return station;
    const installedPool = allowlisted.filter((s) => {
      if (typeof s.station !== "string" || s.station === addr) return false;
      const ov = this.#modelOverview(s.station);
      return runtimeInstalled(ov, wanted);
    });
    return this.#pickBest(installedPool, scope, pm) ?? station;
  }

  /// Whether `scope`'s new chats are currently load-balanced across the workspace's allowlisted stations.
  #isAutoMode(scope: string, online: J[], picked: { p: J } | undefined, pool?: J[], last?: string): boolean {
    const binds = picked === undefined ? null : presetBinds(picked.p);
    if (binds !== null && binds.stations !== null) return false;
    const kept = last ?? this.#kept(scope);
    if (kept === AUTO_STATION) return true;
    const presetAuto = picked !== undefined && get(picked.p, "autoStation") === true;
    if (kept !== "") return false;
    // An enforcing chat station belongs to the fallback even if no station has profiles.
    const any = pool !== undefined ? pool.length > 0 : online.some(acceptsAuto) || online.some((s) => chatStation(s) && this.enforcing(s));
    return any || presetAuto;
  }

  /// The scope's stations up now, each its row (StationRow); an error (null: not known yet; a string: why it failed).
  #online(scope: string): [J[], boolean] | { error: string | null } {
    const v = this.#env.store.value({ topic: "stations", scope });
    if (v === undefined) return { error: null };
    if ("err" in v) return { error: v.err.message };
    const all = arr(v.ok);
    return [all.filter((s) => s.online === true), all.length > 0];
  }

  /// The station the scope's new chats last started on, as listed, up or not.
  #held(scope: string): J {
    const kept = this.#kept(scope);
    if (kept === "" || kept === AUTO_STATION) return undefined;
    const v = this.#env.store.value({ topic: "stations", scope });
    return v !== undefined && "ok" in v ? arr(v.ok).find((s) => s.id === kept) : undefined;
  }

  #newChat(scope: string): J {
    const rawKept = this.#kept(scope);
    const kept = rawKept === AUTO_STATION ? "" : rawKept;
    const view: J = { kept, next: this.#pending(scope).key, any: false, autoStation: rawKept === AUTO_STATION, autoPoolCount: 0, efforts: [], accounts: [], pickAccount: false, waiting: false, frequent: [] };
    const found = this.#online(scope);
    if (!Array.isArray(found)) {
      view.error = found.error;
      return view;
    }
    const [online, any] = found;
    view.any = any;
    const allowlisted = this.#allowlisted(online);
    const autoPool = this.#autoPool(online, allowlisted);
    view.autoPoolCount = autoPool.length;
    const picked = this.#pickedOne(scope);
    const binds = picked === undefined ? null : presetBinds(picked.p);
    const autoMode = this.#isAutoMode(scope, online, picked, autoPool, rawKept);
    view.autoStation = autoMode;
    let station: J;
    if (autoMode) {
      // (none on the allowlist, but the workspace's scheduling policy in force: every station up, `#autoPool`)
      station = this.#pickBest(autoPool, scope, binds?.model ?? null);
      view.down = false;
      view.stations = online;
    } else {
      // The station a person picked stays picked while it is down, others up or not: it is said to be down (`down`), what
      // was written in it and what it runs as they were; what is sent waits for it (views/calls.ts `stationBack`). Moving
      // to another station up would start the chat where they did not choose. Only one never picked, or no longer the
      // workspace's, gives way to the first up.
      const held = this.#held(scope);
      station = held ?? online[0];
      view.down = held !== undefined && held.online !== true;
      view.stations = view.down ? [...online, station] : online;
    }
    if (station === undefined) {
      if (autoMode && online.length > 0) {
        view.blocked = "auto_empty";
        view.problem = t("core-logic.choose.problem.auto_empty");
      }
      view.preset = picked === undefined ? "" : (text(get(picked.p, "id")) ?? "");
      view.presetStation = picked?.station ?? "";
      view.presetName = picked === undefined ? "" : (text(get(picked.p, "name")) ?? "");
      view.presetMarks = picked === undefined ? [] : this.#marks(picked.p, picked.station);
      view.presetModel = binds !== null && binds.model !== null;
      view.presetStations = binds !== null && binds.stations !== null;
      return view;
    }
    let id = typeof station.id === "string" ? station.id : "";
    let name = typeof station.name === "string" ? station.name : "";
    let addr = typeof station.station === "string" ? station.station : "";
    // The stations are held as a list has them (StationRow; the page is sent what it names them by, NewChatStation);
    // what it runs is worked out from the one it starts on alone: its overview's profiles as its page has them (none
    // while its overview is not read or not readable here; never its page, which its machine's every reading makes
    // again), the models it serves this workspace (not every station's, by the minute).
    let raw: J = this.#modelOverview(addr);
    let shownProfiles = this.#profilesShown(addr);
    let overview = Array.isArray(shownProfiles) ? { profiles: shownProfiles } : null;
    let served = servingIn(raw, scope, station.joined === true);
    let options = overview !== null ? stationModels(served, this.#env.now()) as J[] : [];
    let r = resolve(options, this.#choice(scope, id), raw !== undefined ? get(raw, "accountSubsets") === true : true);
    if (autoMode && typeof r.runtime === "string" && r.runtime !== "" && !runtimeInstalled(raw, r.runtime)) {
      const wanted = r.runtime;
      const installedPool = allowlisted.filter((s) => {
        if (typeof s.station !== "string" || s.station === addr) return false;
        const ov = this.#modelOverview(s.station);
        return runtimeInstalled(ov, wanted);
      });
      const alt = this.#pickBest(installedPool, scope, binds?.model ?? null);
      if (alt !== undefined) {
        station = alt;
        id = typeof station.id === "string" ? station.id : "";
        name = typeof station.name === "string" ? station.name : "";
        addr = typeof station.station === "string" ? station.station : "";
        raw = this.#modelOverview(addr);
        shownProfiles = this.#profilesShown(addr);
        overview = Array.isArray(shownProfiles) ? { profiles: shownProfiles } : null;
        served = servingIn(raw, scope, station.joined === true);
        options = overview !== null ? stationModels(served, this.#env.now()) as J[] : [];
        r = resolve(options, this.#choice(scope, id), raw !== undefined ? get(raw, "accountSubsets") === true : true);
      }
    }
    const safeModeBlock = this.#safeModeBlock(addr, station);
    if (safeModeBlock !== null) view.safeModeBlock = safeModeBlock;
    view.frequent = frequentCombos(arr(this.#record(`ws:${scope}:frequent`)), options, r, null, false,
      (id) => offersUltrafast(raw, id, arr(get(get(optionOf(options, id), "accounts"), "codex"))), get(raw, "claudeTui") === true);
    // A station this workspace joined runs its chats on the profiles open to it: with some, but
    // none open, one is turned on rather than added.
    const joined = station.joined === true;
    const all = overview !== null ? arr(overview.profiles) : [];
    const profiles = overview !== null ? arr(servingIn(overview, scope, joined).profiles) : all;
    view.waiting = overview === null;
    // No profile of its own, but another station of the workspace has models it could borrow: its model control
    // offers them (borrowed before the chat is made) rather than only adding a profile. Only whether one does: each
    // other station up's overview walked for a profile it would lend, none of their models made (lends).
    const lends = overview !== null && profiles.length === 0 && !joined && this.#lends(scope, addr);
    const disabled = all.some((p) => get(p, "enabled") === false && profileServes(p, scope, joined));
    const notInWorkspace = all.some((p) => get(p, "enabled") !== false && !profileServes(p, scope, joined));
    view.profileScopeMissing = !joined && notInWorkspace;
    view.blocked = overview !== null && profiles.length === 0 ? (lends ? null : disabled ? "disabled" : (joined && all.length > 0) || notInWorkspace ? "shared" : "profile") : overview !== null && options.length === 0 ? "models" : null;
    // This workspace's name: as it is held, else as an account's `/v1/me` lists it.
    const here = get(this.#env.data.shared({ topic: "workspace", workspace: scope }), "name")
      ?? this.#env.data.mes().flatMap(([, me]) => arr(get(me, "workspaces"))).find((w) => get(w, "id") === scope)?.name;
    const notShared = () => typeof station.home === "string" && station.home !== ""
      ? t("core-logic.choose.problem.not_shared", { name, home: station.home, workspace: typeof here === "string" ? here : "" })
      : t("core-logic.choose.problem.not_shared_elsewhere", { name, workspace: typeof here === "string" ? here : "" });
    view.problem = overview === null ? t("core-logic.choose.problem.loading", { name })
      : lends && notInWorkspace ? t("core-logic.choose.problem.scope_borrow", { name })
      : lends ? t("core-logic.choose.problem.borrow_only", { name })
      : view.blocked === "shared" && view.profileScopeMissing ? t("core-logic.choose.problem.scope", { name })
      : view.blocked === "disabled" ? t("core-logic.choose.problem.disabled_profiles", { name })
      : view.blocked === "shared" ? notShared()
      : profiles.length > 0 && options.length === 0 ? t("core-logic.choose.problem.no_models") : null;
    if (r.entry !== null && isObject(r.entry.spent)) {
      const n = typeof r.entry.name === "string" ? r.entry.name : "";
      const back = text(r.entry.spent.back);
      view.spent = back !== null ? t("core-logic.choose.spent.back", { name: n, back }) : t("core-logic.choose.spent", { name: n });
    }
    view.pickAccount = r.accounts.length > 1;
    view.model = r.entry;
    view.runtime = r.runtime;
    view.effort = r.effort;
    view.fast = r.fast;
    Object.assign(view, speedFields(r), tuiFields(r));
    view.profile = r.profile;
    view.efforts = r.efforts;
    view.accounts = r.accounts;
    // Its model control as the page draws it closed (none while its profiles are read: the page shows it in its
    // bones); its panel is the `pick` topic, asked as it opens.
    // The closed control and its panel offer the same profiles the new chat can use in this workspace.
    view.pick = overview !== null ? this.#face(addr, options) : null;
    // A model borrowed from its panel on its way here: its control shows it, not what it ran on before (`#lent`).
    const lent = this.#lentFor(addr, "new");
    if (view.pick !== null && lent !== undefined) {
      const m = String(lent.model);
      const short = model.shortIfShorter(m);
      view.pick = { value: { model: m, runtime: text(lent.runtime) ?? view.pick.value.runtime, effort: text(lent.effort), fast: lent.fast, context: lent.context, profile: null }, valueOption: { name: model.name(m), ...(short !== null ? { shortName: short } : {}), maker: present.maker(m), runtimes: [] }, efforts: [] };
    }
    // The person's own presets are available offline. Others are read on press, with the pick kept locally.
    const stationNames = new Map<string, string>();
    for (const s of this.#listed(scope)) {
      const sName = typeof s.name === "string" ? s.name : "";
      if (typeof s.station === "string" && s.station !== "") stationNames.set(s.station, sName);
      if (typeof s.id === "string" && s.id !== "") stationNames.set(s.id, sName);
    }
    const usage = this.#presetUsage(scope);
    const presetProjects = presetProjectsHeld(this.#record(`ws:${scope}:presetProjects`));
    view.presets = this.#ownPresets(scope, usage, stationNames).map(({ p, station: at, stationName }) => {
      const pid = text(get(p, "id")) ?? "";
      const used = (usage.get(pid)?.count ?? 0) > 0;
      const prefProject = presetProjects?.[pid]?.project ?? null;
      return {
        id: pid,
        name: text(get(p, "name")) ?? "",
        station: at,
        stationName,
        ...presetMeta(p, stationNames),
        ...(prefProject !== null ? { project: prefProject } : {}),
        ...(used ? { used: true } : {}),
      };
    });
    view.preset = picked === undefined ? "" : (text(get(picked.p, "id")) ?? "");
    view.presetStation = picked?.station ?? "";
    view.presetName = picked === undefined ? "" : (text(get(picked.p, "name")) ?? "");
    view.presetMarks = picked === undefined ? [] : this.#marks(picked.p, picked.station);
    // What it binds the page to: its model control shows the preset's and does not open; its stations are those it names.
    view.presetModel = binds !== null && binds.model !== null;
    view.presetStations = binds !== null && binds.stations !== null;
    if (binds !== null && binds.stations !== null) {
      const named = binds.stations;
      view.stations = arr(view.stations).filter((s) => s === station || named.includes(typeof s.id === "string" ? s.id : ""));
    }
    if (binds !== null && binds.model !== null) {
      const pm = binds.model;
      view.stations = arr(view.stations).filter((s) => s === station || (typeof s.station === "string" && this.#runsBound(s.station, pm)));
      if (overview !== null && !this.#runsBound(addr, pm)) {
        // its control shows the preset's model as it names it, never the station's own first one in its place
        const m = String(pm.model);
        // (`model` stays the station's: the page asks only whether there is one)
        const runtime = text(get(pm, "runtime")) ?? view.runtime;
        const short = model.shortIfShorter(m);
        view.pick = { value: { model: m, runtime, effort: text(get(pm, "effort")) }, valueOption: { name: model.name(m), ...(short !== null ? { shortName: short } : {}), maker: present.maker(m), runtimes: [] }, efforts: [] };
        if (view.problem === null) view.problem = t("core-logic.choose.problem.preset_model_missing", { name, preset: text(get(picked!.p, "name")) ?? "", model: model.name(m) });
      }
    }
    view.station = station;
    return view;
  }

  #onStation(addr: string): [J[], Resolved] {
    const overview = this.#modelOverview(addr);
    const options = this.#stationOptions(addr);
    const subsets = overview === undefined || get(overview, "accountSubsets") === true;
    return [options, resolve(options, this.#choice(ofAddress(addr), stationId(addr)), subsets)];
  }

  /// The models station `addr` runs for its workspace's chats (`#onStation`'s, without what is picked there), the same
  /// list while its overview and the minute are (`servingIn`, `stationModels`).
  #stationOptions(addr: string): J[] {
    const overview = this.#modelOverview(addr);
    const scope = ofAddress(addr);
    const ws = this.#env.store.value({ topic: "workspace", workspace: scope });
    const joined = ws !== undefined && "ok" in ws && stationRoster(ws.ok).get(stationId(addr)) === true;
    const unserved = arr(get(overview, "profiles")).some((p) => get(p, "enabled") !== false && !profileServes(p, scope, joined));
    const available = unserved ? servingIn(overview, scope, joined) : overview;
    return stationModels(available, this.#env.now()) as J[];
  }

  /// Where the pick of board draft `id` on station `addr` is kept: the workspace's, by the station and the draft, so a
  /// draft moved to another station starts from that station's.
  #boardKey(addr: string, id: string): string {
    return `ws:${ofAddress(addr)}:board:${stationId(addr)}:${id}`;
  }

  /// What board draft `id` is to run on at `addr` (`board:<id>`): as picked for it, else as a new chat there would
  /// run, until something is picked for it.
  #choiceOf(addr: string, oName: string): J {
    const o = oName === "new" ? ({ kind: "new" } as Of) : of(oName);
    if (o.kind !== "board") return this.#choice(ofAddress(addr), stationId(addr));
    return this.#record(this.#boardKey(addr, o.id)) ?? this.#choice(ofAddress(addr), stationId(addr));
  }

  #onStationFor(addr: string, oName: string): [J[], Resolved] {
    if (oName === "new") return this.#onStation(addr);
    const overview = this.#modelOverview(addr);
    const options = stationModels(overview, this.#env.now()) as J[];
    const subsets = overview === undefined || get(overview, "accountSubsets") === true;
    return [options, resolve(options, this.#choiceOf(addr, oName), subsets)];
  }

  /// A new chat's model control as its page draws it closed (NewChatPick), on `station` of `options` (its models as
  /// `#onStation` makes them: of profiles enabled there and available to this workspace): what it runs on now and how
  /// (the model's name, maker and runtimes; whether it says how hard it thinks, Fast; the account kept to), worked out
  /// of that station alone, as `#pick` works out the same of it (`#now`'s, `named`, `speedMarkText`). Its panel is the `pick`
  /// topic, asked as it opens: every option annotated, the workspace's other stations' models after them, made for
  /// the panel, never for the page. None while the station's overview is not read (`pick`'s none).
  #face(station: string, options: J[]): J {
    const overview = this.#modelOverview(station);
    if (overview === undefined) return null;
    const r = resolve(options, this.#choice(ofAddress(station), stationId(station)), get(overview, "accountSubsets") === true);
    const value = picked(r);
    const multiRuntime = new Set(options.flatMap((o) => arr(o.runtimes))).size > 1;
    return {
      value,
      valueOption: r.entry,
      efforts: r.efforts,
      account: named(value, r.entry, null, true).account,
      fastText: speedMarkText(value, null, (id) => arr(get(overview, "profiles")).find((p) => p.id === id), r.accounts),
      ...(multiRuntime ? { showRuntime: true } : {}),
    };
  }

  /// Whether another station of `scope` up now would lend station `here` a model (views/models.ts `lends`): a yes or no
  /// of the scope's stations' rows and the overviews of those up, as they are kept, none of their models made.
  #lends(scope: string, here: string): boolean {
    const v = this.#env.store.value({ topic: "stations", scope });
    return lends(v !== undefined && "ok" in v ? v.ok : [], here, (station) => this.#profiledOverview(station));
  }

  /// The scope's stations as listed (StationRow), up or not.
  #listed(scope: string): J[] {
    const v = this.#env.store.value({ topic: "stations", scope });
    return v !== undefined && "ok" in v ? arr(v.ok) : [];
  }

  /// Station `station`'s profiles as its page's overview has them, decorated (the `stationPart` of `profiles`, made
  /// once for both of its overview alone): an array once its overview is read and readable here, else none.
  #profilesShown(station: string): J {
    return this.#env.store.get({ topic: "stationPart", scope: ofAddress(station), station, part: "profiles" });
  }

  /// Unified safe-mode sharing block status for station `stationAddr`, or null when safe mode is off or protects it.
  #safeModeBlock(stationAddr: string, listedStation?: J): SafeModeBlock | null {
    if (stationAddr === "") return null;
    const scope = ofAddress(stationAddr);
    const id = stationId(stationAddr);
    if (this.#env.guard !== undefined) {
      const guard = this.#env.guard(scope);
      if (guard === null || guard.protects(id)) return null;
      let version = text(get(listedStation, "version"));
      if (version === null) {
        const ws = this.#env.store.value({ topic: "workspace", workspace: scope });
        const wsStation = ws !== undefined && "ok" in ws ? arr(get(ws.ok, "stations")).find((s) => get(s, "id") === id) : undefined;
        version = text(get(wsStation, "version"));
      }
      const linkOld = this.#env.store.select({ topic: "link", station: stationAddr }, linkOldOf);
      const isTooOld = guard.tooOld?.(id, version, linkOld) === true;
      const canUpdate =
        isTooOld &&
        this.#env.store.select({ topic: "link", station: stationAddr }, linkUp) &&
        arr(get(this.#modelOverview(stationAddr), "updates")).some(
          (u) => get(u, "id") === "station" && canUpdateStation(u),
        );
      return safeModeBlockFor(guard, id, version, linkOld, canUpdate);
    }
    const fromRow = listedStation !== undefined ? get(listedStation, "safeModeBlock") : undefined;
    return isObject(fromRow) ? (fromRow as SafeModeBlock) : null;
  }

  /// Whether `station`'s overview is read and unreadable by this core, using persisted `KEPT.overviewFit` without
  /// starting a `stationPart` view or decorating profiles. Wrapped in a `computed` boolean so `overviewFit` rewrites
  /// that keep the same verdict never wake `pick`.
  #isOverviewUnreadable(station: string): boolean {
    if (this.#env.overviewUnreadable !== undefined) return this.#env.overviewUnreadable(station);
    let cell = this.#unreadable.get(station);
    if (cell === undefined) {
      cell = computed(() => {
        if (typeof this.#env.data.overviewFit === "function") {
          const verdict = this.#env.data.overviewFit(station);
          if (verdict === undefined) return false;
          if (verdict !== null) return !verdict;
        }
        return this.#profilesShown(station) === null && this.#profiledOverview(station) !== undefined;
      });
      this.#unreadable.set(station, cell);
      while (this.#unreadable.size > 512) this.#unreadable.delete(this.#unreadable.keys().next().value!);
    } else {
      this.#unreadable.delete(station);
      this.#unreadable.set(station, cell);
    }
    return cell.get();
  }

  /// Memoized default liked model keys for `station` (`#likedFirst`), isolating `pick` from volatile quota ticks on
  /// other stations when `ws:<scope>:liked` has never been saved.
  #stationLikedKeysOf(station: string): readonly string[] {
    let cell = this.#likedKeys.get(station);
    if (cell === undefined) {
      let prev: readonly string[] | undefined;
      cell = computed(() => {
        const next: string[] = [];
        if (!this.#isOverviewUnreadable(station)) {
          const prof = this.#profiledOverview(station);
          const seenRaw = new Set<string>();
          const seenKey = new Set<string>();
          for (const p of present.sortOverviewProfiles(arr(get(prof, "profiles")))) {
            const named = Array.isArray(get(p, "named")) ? p.named : arr(get(p, "models"));
            for (const m of named) {
              if (typeof m !== "string" || seenRaw.has(m)) continue;
              seenRaw.add(m);
              const k = model.key(m);
              if (!seenKey.has(k)) {
                seenKey.add(k);
                next.push(k);
              }
            }
          }
        }
        if (prev !== undefined && equal(prev, next)) return prev;
        prev = Object.freeze(next);
        return prev;
      });
      this.#likedKeys.set(station, cell);
      while (this.#likedKeys.size > 512) this.#likedKeys.delete(this.#likedKeys.keys().next().value!);
    } else {
      this.#likedKeys.delete(station);
      this.#likedKeys.set(station, cell);
    }
    return cell.get();
  }

  /// Projected borrow-relevant overview of `station` read directly from `data.overviewProfiled` + readability check
  /// (never starting a `stationPart(profiles)` view or decorating full profiles), memoized via `computed` + `equal`
  /// reference preservation so volatile quota/checkedAt/pace updates on other stations keep the same frozen reference.
  #stationBorrowOverviewOf(station: string): J {
    let cell = this.#borrowOverviews.get(station);
    if (cell === undefined) {
      let prev: J = undefined;
      cell = computed(() => {
        if (this.#isOverviewUnreadable(station)) {
          prev = null;
          return null;
        }
        const prof = this.#profiledOverview(station);
        const profiles = get(prof, "profiles");
        const next = !Array.isArray(profiles)
          ? null
          : get(prof, "sharing") !== true
            ? NOT_SHARING_BORROW_OVERVIEW
            : projectBorrowOverview(true, present.sortOverviewProfiles(profiles));
        if (prev !== undefined && equal(prev, next)) return prev;
        prev = next === null ? null : Object.freeze(next);
        return prev;
      });
      this.#borrowOverviews.set(station, cell);
      while (this.#borrowOverviews.size > 512) this.#borrowOverviews.delete(this.#borrowOverviews.keys().next().value!);
    } else {
      this.#borrowOverviews.delete(station);
      this.#borrowOverviews.set(station, cell);
    }
    return cell.get();
  }

  /// Borrow-overview resolver for `station`: reuses `here`'s already-loaded overview (skipping `overviewProfiled` read)
  /// and lazily projects other stations on demand via `#stationBorrowOverviewOf`.
  #borrowOverviewFor(here: string, hereOverview: J): (st: string) => J {
    return (st: string) => (st === here ? (this.#isOverviewUnreadable(here) ? null : hereOverview) : this.#stationBorrowOverviewOf(st));
  }

  /// The scope's stations metadata without reading any station overviews (`sourced`, lazy `hasBorrowable`/`borrowable`).
  #stationMetas(scope: string): J[] {
    const ws = this.#env.store.value({ topic: "workspace", workspace: scope });
    if (ws === undefined || !("ok" in ws)) return [];
    const guard = this.#env.guard?.(scope) ?? null;
    const prefix = `${scope}/`;
    const active = new Set<string>();
    const rows = arr(get(ws.ok, "stations")).flatMap((s) => {
      const id = get(s, "id");
      if (typeof id !== "string") return [];
      const station = address(scope, id);
      active.add(station);
      const name = get(s, "name");
      return [{
        station,
        id,
        name: typeof name === "string" ? name : id,
        emoji: text(get(s, "emoji")),
        icon: text(get(s, "icon")),
        online: this.#env.store.select({ topic: "link", station }, linkUp),
        joined: get(s, "joined") === true,
        ...(guard !== null && !guard.protects(id) ? { unprotected: true } : {}),
      }];
    });
    for (const st of this.#borrowOverviews.keys()) {
      if (st.startsWith(prefix) && !active.has(st)) this.#borrowOverviews.delete(st);
    }
    for (const st of this.#unreadable.keys()) {
      if (st.startsWith(prefix) && !active.has(st)) this.#unreadable.delete(st);
    }
    for (const st of this.#likedKeys.keys()) {
      if (st.startsWith(prefix) && !active.has(st)) this.#likedKeys.delete(st);
    }
    return rows;
  }

  /// Local usage records for presets in `scope`, keyed by preset id.
  #presetUsage(scope: string): Map<string, { count: number; last: number }> {
    const map = new Map<string, { count: number; last: number }>();
    for (const entry of arr(this.#record(`ws:${scope}:presetUsage`))) {
      const id = text(get(entry, "id"));
      const count = typeof get(entry, "count") === "number" ? entry.count : 0;
      const last = typeof get(entry, "last") === "number" ? entry.last : 0;
      if (id !== null && count > 0) map.set(id, { count, last });
    }
    return map;
  }

  /// Record usage of preset `id` in `scope` with `weight`.
  #recordPresetUsage(scope: string, id: string, weight: number): void {
    const key = `ws:${scope}:presetUsage`;
    this.#env.data.put(TABLE, key, recordPresetUsage(arr(this.#record(key)), id, weight, this.#env.now()), false);
  }

  /// Live records, frequently and recently used first, otherwise in creation order.
  #ownPresets(scope: string, usage: Map<string, { count: number; last: number }>, names: Map<string, string>): { p: J; station: string; stationName: string }[] {
    const held = heldOf(this.#env.data, scope);
    const live = Object.values(held.records).filter((r): r is PresetRecord => !isGone(r));
    live.sort((a, b) => {
      const ua = usage.get(a.id);
      const ub = usage.get(b.id);
      if (ua !== undefined && ub === undefined) return -1;
      if (ua === undefined && ub !== undefined) return 1;
      if (ua !== undefined && ub !== undefined) {
        if (ub.count !== ua.count) return ub.count - ua.count;
        if (ub.last !== ua.last) return ub.last - ua.last;
      }
      return a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
    });
    return live.map((r) => ({ p: r as J, station: `${scope}/${r.home}`, stationName: names.get(`${scope}/${r.home}`) ?? "" }));
  }

  /// What preset `p` (made on station `at`) is shown by: its first folders' marks (each its name, its repository, its
  /// own picture as the station it is on found it), three at most.
  #marks(p: J, at: string): J[] {
    return arr(get(p, "dirs"))
      .slice(0, 3)
      .map((d) => {
        const path = text(get(d, "path")) ?? "";
        const repo = text(get(d, "repo"));
        const offered = arr(get(this.#env.store.get({ topic: "presets", station: text(get(d, "station")) ?? at }), "candidates"));
        const found = offered.find((o) => get(o, "path") === path || (repo !== null && get(o, "repo") === repo));
        const name = text(get(found, "name")) ?? path.split(/[/\\]/).filter((x) => x !== "").pop() ?? path;
        const icon = text(get(found, "icon"));
        return { name, repo: repo ?? "", ...(icon !== null ? { icon } : {}) };
      });
  }

  /// Prefer the device's record (including a deletion), then the saved copy of someone else's preset.
  /// A pick saved as {id, station} alone can still be resolved from that station's cached list.
  #pickedOne(scope: string): { p: J; station: string } | undefined {
    const kept = this.#record(`ws:${scope}:preset`);
    if (!isObject(kept) || typeof kept.id !== "string" || kept.id === "") return undefined;
    const id = kept.id;
    const at = typeof kept.station === "string" ? kept.station : "";
    const held = heldOf(this.#env.data, scope);
    const own = held.records[id];
    if (own !== undefined) return isGone(own) ? undefined : { p: own, station: `${scope}/${own.home}` };
    const record = get(kept, "record");
    if (isObject(record) && record.id === id && typeof record.home === "string") return { p: record, station: `${scope}/${record.home}` };
    if (at === "") return undefined;
    const p = arr(get(this.#env.store.get({ topic: "presets", station: at }), "presets")).find((x) => get(x, "id") === id);
    return p === undefined ? undefined : { p: cachedPick(p, at) ?? p, station: at };
  }

  /// The station the scope's new chat page is on: the one picked, up or not, else the first up (its id).
  #shown(scope: string): string {
    const found = this.#online(scope);
    if (!Array.isArray(found)) throw CoreError.invalid(t("core-logic.choose.error.no_stations_yet"));
    const online = found[0];
    const picked = this.#pickedOne(scope);
    const auto = this.#isAutoMode(scope, online, picked);
    const current = auto
      ? this.#pickAuto(this.#autoPool(online, this.#allowlisted(online)), scope, picked === undefined ? null : presetBinds(picked.p).model)
      : (this.#held(scope) ?? online[0]);
    if (current === undefined) throw CoreError.invalid(t(auto ? "core-logic.choose.error.auto_empty" : "core-logic.choose.error.none_online"));
    return typeof current.id === "string" ? current.id : "";
  }

  /// `newChat.pick`: the station a scope's new chat starts on, and what it runs there.
  pickNew(scope: string, params: J): void {
    const station = text(get(params, "station"));
    const autoStation = get(params, "autoStation") === true;
    // (what the preset picked binds is not changed here: the page offers no other, and one asked for is refused saying
    // how to have it)
    const bound = typeof get(params, "preset") === "string" ? undefined : this.#bound(scope);
    if (bound !== undefined && bound.model !== null && FIELDS.some((f) => get(params, f) !== undefined)) {
      throw CoreError.invalid(t("core-logic.choose.error.preset_model", { name: bound.name }));
    }
    if (bound !== undefined && bound.stations !== null && (autoStation || (station !== null && !bound.stations.includes(station)))) {
      throw CoreError.invalid(t("core-logic.choose.error.preset_station", { name: bound.name }));
    }
    if (bound !== undefined && bound.model !== null && station !== null && !this.#runsBound(address(scope, station), bound.model)) {
      throw CoreError.invalid(t("core-logic.choose.error.preset_model_station", { name: bound.name, model: model.name(String(bound.model.model)) }));
    }
    if (autoStation) this.#keepStation(scope, AUTO_STATION);
    else if (station !== null) this.#keepStation(scope, station);
    // the preset, whichever station it is of (`presetStation`, its address; "" for none)
    const preset = get(params, "preset");
    if (typeof preset === "string") {
      const prevPreset = text(get(this.#record(`ws:${scope}:preset`), "id")) ?? "";
      const presetStation = text(get(params, "presetStation")) ?? "";
      // (someone else's: kept with its content as read now, so that the page and what it binds hold with its station
      // away; read again, it is kept as read then: views/presets.ts)
      const other = preset !== "" && heldOf(this.#env.data, scope).records[preset] === undefined ? this.#env.othersFound?.(scope, preset) : undefined;
      this.#env.data.put(TABLE, `ws:${scope}:preset`, { id: preset, station: presetStation, ...(other !== undefined ? { record: other } : {}) }, false);
      if (preset !== "" && preset !== prevPreset) {
        this.#recordPresetUsage(scope, preset, 1);
      }
      if (preset !== "" && station === null && !autoStation && !FIELDS.some((f) => get(params, f) !== undefined)) {
        const found = this.#online(scope);
        const online = Array.isArray(found) ? found[0] : [];
        const picked = this.#pickedOne(scope);
        if (picked !== undefined) {
          const p = picked.p;
          const pm = presetBinds(p).model;
          const runs = (s: J) => pm === null || (typeof s.station === "string" && this.#runsBound(s.station, pm));
          let targetStationId: string | null = null;
          const singleStation = text(get(p, "station"));
          const subsetStations = Array.isArray(get(p, "stations"))
            ? get(p, "stations").filter((x: unknown): x is string => typeof x === "string" && x !== "")
            : [];
          if (singleStation !== null) {
            const match = online.find((s) => s.id === singleStation || s.station === singleStation);
            targetStationId = match !== undefined && typeof match.id === "string" ? match.id : stationId(singleStation);
          } else if (subsetStations.length > 0) {
            const pool = online.filter((s) => subsetStations.includes(s.id) || subsetStations.includes(s.station));
            const best = this.#pickBest(pool, scope, pm);
            targetStationId = best !== undefined && typeof best.id === "string" ? best.id : null;
          } else if (get(p, "autoStation") === true) {
            // Strictly use the workspace allowlist via automatic assignment mode; never fall back to non-allowlisted stations.
            targetStationId = AUTO_STATION;
          } else if (pm !== null) {
            if (this.#isAutoMode(scope, online, picked)) {
              // Keep automatic assignment mode; #newChat selects the least busy allowlisted station running pm.
              targetStationId = null;
            } else {
              // any station: the one it is on where that runs its model, else the least busy that does
              const held = this.#held(scope);
              const allowlisted = this.#allowlisted(online);
              const on = held ?? (allowlisted.length > 0 ? allowlisted[0] : online[0]);
              if (on !== undefined && !runs(on)) {
                const pool = held === undefined && allowlisted.length > 0 ? allowlisted : online;
                const best = this.#pickBest(pool, scope, pm);
                targetStationId = best !== undefined && typeof best.id === "string" ? best.id : null;
              }
            }
          }
          if (targetStationId !== null && targetStationId !== "") {
            this.#keepStation(scope, targetStationId);
          }
        }
      }
    }
    if (FIELDS.some((f) => get(params, f) !== undefined)) {
      const id = station ?? this.#shown(scope);
      const addr = address(scope, id);
      const ps = normProfiles(get(params, "profiles"));
      if (ps !== null && ps.length > 1) {
        const ov = this.#env.store.get({ topic: "overview", station: addr });
        if (ov !== undefined && get(ov, "accountSubsets") !== true) throw CoreError.invalid(t("core-logic.choose.error.station_account_subsets"));
      }
      const [options, now] = this.#onStation(addr);
      const next: J = { runtime: now.runtime, model: now.entry !== null ? now.entry.model : null, effort: now.effort, fast: now.fast, ...speedFields(now), ...tuiFields(now), context: now.context, profile: now.profile, profiles: now.profiles };
      const m = text(get(params, "model"));
      if (m !== null) {
        const runs = arr(get(optionOf(options, m), "runtimes"));
        if (get(params, "runtime") === undefined && !runs.some((r) => equal(r, next.runtime))) {
          next.runtime = runs[0] ?? null;
          next.effort = null;
        }
        next.model = m;
      }
      const rt = text(get(params, "runtime"));
      if (rt !== null) {
        if (next.runtime !== rt) next.effort = null;
        next.runtime = rt;
        if (rt !== "devin" && m === null && typeof next.model === "string") {
          const f = model.splitDevinFusion(next.model);
          if (f !== null) next.model = f.lead;
        }
      }
      if (get(params, "profiles") !== undefined && get(params, "profile") === undefined) next.profile = "";
      if (get(params, "profile") !== undefined && get(params, "profiles") === undefined) next.profiles = null;
      for (const field of ["effort", "profile", "profiles", "fast", "speed", "tui", "context"]) if (get(params, field) !== undefined) next[field] = params[field];
      if (get(params, "fast") !== undefined && get(params, "speed") === undefined) delete next.speed;
      if (next.runtime !== "claude") delete next.tui;
      if (next.speed === "ultrafast" && get(params, "speed") === undefined) {
        const overview = this.#env.store.get({ topic: "overview", station: addr });
        const accounts = arr(get(get(optionOf(options, next.model), "accounts"), "codex"));
        const allowed = normProfiles(next.profiles) ?? (next.profile ? [next.profile] : null);
        if (next.runtime !== "codex" || !offersUltrafast(overview, next.model, accounts, allowed)) delete next.speed;
      }
      if (next.runtime === "claude" && typeof params.tui === "boolean") {
        this.#pending(scope).tui = params.tui;
      }
      this.#keepChoice(scope, id, next);
    }
    this.#changed();
  }

  /// Guard `newChat.create` in automatic assignment mode: never silently swap `station` (the UI sends attachments,
  /// optimistic chat.send, and chat open to the displayed station in parallel), but refuse if `station` is no longer
  /// in the workspace's online allowlist.
  assertCreateStation(station: string, oName = "new", placed?: Placement): void {
    if (oName !== "new" || placed?.policy === true) return;
    const scope = ofAddress(station);
    const found = this.#online(scope);
    if (!Array.isArray(found)) return;
    const online = found[0];
    const picked = this.#pickedOne(scope);
    if (!this.#isAutoMode(scope, online, picked)) return;
    const sid = stationId(station);
    const ok = this.#autoPool(online, this.#allowlisted(online)).some((s) => s.station === station || s.id === sid);
    if (!ok) {
      throw CoreError.invalid(t("core-logic.choose.error.auto_empty"));
    }
  }

  /// Whether station `s` (a StationRow) says its workspace's scheduling policy is in force (its overview's
  /// `schedulingEnforced`).
  enforcing(s: J): boolean {
    return typeof s?.station === "string" && get(this.#modelOverview(s.station), "schedulingEnforced") === true;
  }

  /// The stations automatic assignment picks among: the allowlist; none on it but the workspace's scheduling policy in
  /// force (a station up says so), every station up that takes chats, those with a profile shown first, the policy
  /// placing the chat where it will (choose-place.ts); else none.
  #autoPool(online: J[], allowlisted: J[]): J[] {
    if (allowlisted.length > 0) return allowlisted;
    const full = online.filter(chatStation);
    if (!full.some((s) => this.enforcing(s))) return [];
    const runs = full.filter((s) => arr(this.#profilesShown(s.station)).length > 0);
    return runs.length > 0 ? runs : full;
  }

  /// Whether `scope`'s new chats are placed by automatic assignment now (choose-place.ts asks its scheduler then).
  autoMode(scope: string): boolean {
    const found = this.#online(scope);
    return Array.isArray(found) && this.#isAutoMode(scope, found[0], this.#pickedOne(scope));
  }

  /// The station of `scope` that is up and takes chats (never a task-only one) by its id, else the first such (`id`
  /// null; `enforcing`: of those saying the policy is in force): where the scheduler is asked, or where it put a chat.
  upIn(scope: string, id: string | null, enforcing = false): J | undefined {
    const found = this.#online(scope);
    if (!Array.isArray(found)) return undefined;
    return found[0].find((s) => s.mode !== "tasks" && typeof s.station === "string" && (id === null || s.id === id) && (!enforcing || this.enforcing(s)));
  }

  /// The station the scope's last new chat by automatic assignment started on (`prefer.stickyStation`), if any.
  autoRecent(scope: string): string | undefined {
    return this.#autoRecent.get(scope);
  }

  /// What a new chat on `station` would be asked to be made with, as picked there, changing nothing: null where that
  /// cannot be said (no model there, the station not read yet).
  preview(station: string, oName = "new"): J | null {
    try {
      return this.#askOn(station, oName);
    } catch {
      return null;
    }
  }

  /// The preset picked for `scope`'s new chats now, as `create` reads it (none: null): what a placement carries.
  pickedNow(scope: string): J {
    return this.#pickedOne(scope) ?? null;
  }

  /// Whether `station` lists profile `id` of its own (one the scheduler named may be asked for there).
  hasProfile(station: string, id: string): boolean {
    return arr(this.#profilesShown(station)).some((p) => get(p, "id") === id);
  }

  /// A new chat by key `key` placed on `placement.station` (choose-place.ts `placeNew`).
  place(key: string, placement: Placement): void {
    this.#placements.set(key, placement);
  }

  /// Where `newChat.place` put the new chat of key `key`, taken, where that is `station` under the workspace's
  /// permissions it was placed under (`gen`; undefined: never placed there, or placed under others).
  placedTaken(key: string, station: string, gen: number): Placement | undefined {
    const p = this.#placements.get(key);
    if (p === undefined) return undefined;
    this.#placements.delete(key);
    return p.station === station && p.gen === gen ? p : undefined;
  }

  /// `newChat.create`: what a new chat on `station` is asked to be made with, as picked there: in the new chat's own
  /// control (`new`), or in a board draft's (`board:<id>`, as picked for that draft).
  create(station: string, oName = "new", carry?: J): J {
    const ask = this.#askOn(station, oName, carry);
    const scope = ofAddress(station);
    const sid = stationId(station);
    const foundForKeep = this.#online(scope);
    const keepAuto = Array.isArray(foundForKeep) && this.#isAutoMode(scope, foundForKeep[0], this.#pickedOne(scope));
    if (keepAuto) this.#autoRecent.set(scope, sid);
    else this.#keepStation(scope, sid);
    this.#changed();
    return ask;
  }

  /// What `create` asks for, changing nothing. `carry`: what was picked on the station the page showed, made here
  /// where the scheduler put the chat, there or on another (runtime, model, effort, fast, speed, context; the policy's
  /// account only where this station has it, else none, this station picking by the same policy).
  #askOn(station: string, oName = "new", carry?: J): J {
    if (oName !== "new" && of(oName).kind !== "board") throw CoreError.invalid(t("core-logic.choose.error.no_such", { of: oName }));
    const scope = ofAddress(station);
    const sid = stationId(station);
    const lent = this.#lentFor(station, oName);
    if (lent !== undefined) throw CoreError.invalid(t("core-logic.choose.borrow.coming", { model: model.name(String(lent.model)) }));
    const overview = this.#env.store.get({ topic: "overview", station });
    const [options, r] = this.#onStationFor(station, oName);
    let runtime = r.runtime;
    let chosenModel: string | null = r.entry?.model ?? null;
    let effort = r.effort;
    let profile = r.profile;
    let profiles = r.profiles;
    let fast = r.fast;
    let tui = r.tui === true;
    let speed = r.speed;
    let context = r.context;
    if ((r.entry === null || runtime === null) && overview === undefined) {
      const bound = this.#bound(scope);
      const saved: J = (bound !== undefined && bound.model !== null ? bound.model : undefined)
        ?? this.#choiceOf(station, oName)
        ?? arr(this.#record(`ws:${scope}:frequent`))[0];
      runtime = text(get(saved, "runtime")) ?? "claude";
      chosenModel = text(get(saved, "model"));
      effort = text(get(saved, "effort"));
      profile = text(get(saved, "profile"));
      profiles = Array.isArray(get(saved, "profiles")) ? arr(get(saved, "profiles")).filter((x: unknown): x is string => typeof x === "string") : null;
      fast = typeof get(saved, "fast") === "boolean" ? Boolean(get(saved, "fast")) : null;
      tui = saved.tui === true;
      speed = modelSpeed(get(saved, "speed")) ?? undefined;
      context = typeof get(saved, "context") === "number" ? Number(get(saved, "context")) : null;
    } else if ((r.entry === null || runtime === null) && carry === undefined) {
      throw CoreError.invalid(t("core-logic.choose.error.enable_models"));
    }
    if (carry !== undefined) {
      runtime = text(get(carry, "runtime")) ?? runtime;
      chosenModel = text(get(carry, "model")) ?? chosenModel;
      effort = text(get(carry, "effort"));
      fast = typeof get(carry, "fast") === "boolean" ? Boolean(carry.fast) : null;
      tui = carry.tui === true;
      context = typeof get(carry, "context") === "number" ? Number(carry.context) : null;
      // (its speed as carried alone, never this station's own beside a carried `fast`)
      speed = modelSpeed(get(carry, "speed")) ?? undefined;
      profile = text(get(carry, "profile"));
      profiles = null;
    }
    if (speed === "ultrafast") {
      if (get(overview, "modelSpeeds") !== true) throw CoreError.invalid(t("core-logic.choose.error.station_model_speeds"));
      const accounts = carry !== undefined ? arr(get(get(optionOf(options, chosenModel), "accounts"), "codex")) : r.accounts;
      if (runtime !== "codex" || !offersUltrafast(overview, chosenModel, accounts, profiles ?? (profile ? [profile] : null))) {
        throw CoreError.invalid(t("core-logic.choose.error.ultrafast_unavailable"));
      }
    }
    const ask: J = { runtime, model: chosenModel, ...(get(overview, "modelSpeeds") === true ? speedFields({ speed }) : {}) };
    if (tui && runtime === "claude") {
      if (get(overview, "claudeTui") !== true) throw CoreError.invalid(t("core-logic.choose.error.station_claude_tui"));
      ask.tui = true;
    }
    if (effort !== null) ask.effort = effort;
    if (profile !== null) ask.profile = profile;
    else if (profiles !== null && profiles.length > 1) ask.profiles = profiles;
    if (fast !== null) ask.fast = fast;
    if (context !== null) ask.context = context;
    if (text(get(carry, "placedTier")) !== null) ask.placedTier = carry.placedTier;
    // Send the whole preset as picked when placement was requested, even if this station lacks it.
    const picked = carry !== undefined && "picked" in carry ? (carry.picked as { p: J; station: string } | null) ?? undefined : this.#pickedOne(scope);
    const bound = picked === undefined ? undefined : { name: text(get(picked.p, "name")) ?? "", ...presetBinds(picked.p) };
    if (bound !== undefined && bound.stations !== null && !bound.stations.includes(sid)) {
      throw CoreError.invalid(t("core-logic.choose.error.preset_station", { name: bound.name }));
    }
    if (overview !== undefined && bound !== undefined && bound.model !== null && !this.#runsBound(station, bound.model)) {
      throw CoreError.invalid(t("core-logic.choose.error.preset_model_station", { name: bound.name, model: model.name(String(bound.model.model)) }));
    }
    if (picked !== undefined) {
      const online = this.#listed(scope);
      // each folder where it is: this station's as they are, another's said to be there (by its name)
      const names = new Map(online.map((s) => [typeof s.station === "string" ? s.station : "", typeof s.name === "string" ? s.name : ""]));
      const dirs = arr(get(picked.p, "dirs")).map((d) => {
        const at = text(get(d, "station")) ?? picked.station;
        const dir: J = { path: get(d, "path"), repo: get(d, "repo") ?? null };
        if (at !== station) dir.elsewhere = text(get(d, "stationName")) ?? (names.get(at) || stationId(at));
        return dir;
      });
      ask.presetCopy = {
        id: get(picked.p, "id"),
        name: get(picked.p, "name"),
        dirs,
        instructions: get(picked.p, "instructions") ?? "",
        ...(bound?.model ? { model: bound.model } : {}),
        ...(bound?.stations ? { stations: bound.stations } : {}),
      };
    }
    return ask;
  }

  /// The key scope `scope`'s next new chat is to be made under: what its page becomes as its first words are sent,
  /// before the core has made it (`newChat.create` `key`), the same until a chat is made under it.
  #pending(scope: string): { key: string; tui?: boolean } {
    let pending = this.#next.get(scope);
    if (pending === undefined) {
      pending = { key: pendingKeyMade() };
      this.#next.set(scope, pending);
    }
    return pending;
  }

  /// A new chat accepted by the core. A retry for an older key leaves the current draft alone.
  used(station: string, choice: J, acceptedKey?: string): void {
    const scope = ofAddress(station);
    if (acceptedKey !== undefined && (acceptedKey === "" || this.#next.get(scope)?.key === acceptedKey)) this.#next.delete(scope);
    const found = this.#online(scope);
    if (Array.isArray(found) && this.#isAutoMode(scope, found[0], this.#pickedOne(scope))) {
      this.#autoRecent.set(scope, stationId(station));
    }
    const key = `ws:${scope}:frequent`;
    this.#env.data.put(TABLE, key, recordCombo(arr(this.#record(key)), choice, this.#env.now()), false);
    const activePreset = text(get(this.#pickedOne(scope)?.p, "id"));
    if (activePreset !== null) this.#recordPresetUsage(scope, activePreset, 2);
    this.#keepUsual(ofAddress(station), choice);
    this.#changed();
  }

  /// `newChat.migrate`: what a client kept before the core did, each taken only where the core keeps nothing yet.
  migrate(params: J): void {
    const choices = get(params, "choices");
    if (isObject(choices)) {
      for (const [id, choice] of Object.entries(choices)) if (isObject(choice) && this.#record(`station:${id}`) === undefined) this.#keepChoice("", id, choice, `station:${id}`);
    }
    const lastIn = get(params, "lastIn");
    if (isObject(lastIn)) {
      for (const [scope, id] of Object.entries(lastIn)) if (typeof id === "string" && this.#record(`scope:${scope}`) === undefined) this.#env.data.put(TABLE, `scope:${scope}`, id, false);
    }
    const last = text(get(params, "last"));
    if (last !== null && this.#record("last") === undefined) this.#env.data.put(TABLE, "last", last, false);
    this.#changed();
  }

  // ── a model control ──

  /// What a control runs on now: its options, its value, the account it is on, whether its runtime is fixed, whether it
  /// names its account only when asked to, and how many accounts could run it (a chat's: its runtime's with its model).
  #now(station: string, o: Of): [J[], J, J, boolean, boolean, number] | undefined {
    const overview = () => this.#modelOverview(station);
    const now = this.#env.now();
    switch (o.kind) {
      case "new": {
        const [options, r] = this.#onStation(station);
        if (overview() === undefined) return undefined;
        return [options, picked(r), null, false, true, 0];
      }
      case "board": {
        const [options, r] = this.#onStationFor(station, `board:${o.id}`);
        if (overview() === undefined) return undefined;
        return [options, picked(r), null, false, true, 0];
      }
      case "connectNew": {
        const ov = overview();
        if (ov === undefined) return undefined;
        if (o.form === "preset") {
          const [options, base] = this.#onStation(station);
          const saved = this.#adding.get(`${station}\u0001preset`);
          const r = saved !== undefined ? resolve(options, saved, get(ov, "accountSubsets") === true) : base;
          return [options, saved !== undefined ? picked(r) : { ...picked(r), model: null, tui: undefined }, null, false, true, 0];
        }
        const options = stationModels(ov, now) as J[];
        const r = resolve(options, this.#adding.get(`${station}\u0001${o.form}`) ?? {}, get(ov, "accountSubsets") === true);
        return [options, picked(r), null, false, false, 0];
      }
      case "connect": {
        const ov = overview();
        if (ov === undefined) return undefined;
        const connects = typeof this.#env.store.select === "function"
          ? this.#env.store.select({ topic: "overview", station }, overviewConnects)
          : (() => {
              const v = this.#env.store.get({ topic: "overview", station });
              return overviewConnects(v === undefined ? undefined : { ok: v });
            })();
        const connect = arr(connects).find((c) => c.id === o.id);
        if (connect === undefined) throw new CoreError("http_404", t("core-logic.choose.error.no_connect"), 404);
        const own = (o.worker ? connect.workerBind : null) ?? connect.bind;
        const bind = o.tier !== undefined ? (get(get(get(own, "auto"), "tiers"), o.tier) ?? own) : own;
        // (a station from before keeps a connect on the runtime it was made with)
        const switchable = get(ov, "connectRuntimeChange") === true;
        const options = stationModels(ov, now).filter((m) => switchable || runsOn(m, get(bind, "runtime")));
        const bProfiles = normProfiles(get(bind, "profiles"));
        const bProfile = bProfiles !== null && bProfiles.length === 1 ? bProfiles[0]! : text(get(bind, "profile"));
        const bMulti = bProfile === null && bProfiles !== null && bProfiles.length > 1 ? bProfiles : null;
        const value: J = { model: text(get(bind, "model")), runtime: get(bind, "runtime") ?? null, effort: text(get(bind, "effort")), profile: bProfile, ...(bMulti !== null ? { profiles: bMulti } : {}) };
        normalizeTieredValue(options, value);
        return [options, value, null, !switchable, false, 0];
      }
      case "session": {
        const agent = this.#env.agent(station, o.key);
        if (agent === null || agent === undefined) return undefined;
        const s = agent.session;
        const value: J = {
          model: text(get(s, "model")),
          runtime: get(s, "runtime") ?? null,
          effort: text(get(s, "effort")),
          fast: get(s, "fast") ?? null,
          ...speedFields(s), ...tuiFields(s),
          context: contextOf(get(s, "context")),
          // A chat row can name the model without saying which accounts the session allows.
          ...(["profile", "profiles", "profilePinned"].some((f) => get(s, f) !== undefined) ? sessionPickAccounts(s) : {}),
        };
        const current = isObject(agent.account) ? agent.account : null;
        const ov = overview();
        const switchable = get(ov, "sessionRuntimeChange") === true;
        const list = switchable ? this.#stationOptions(station) : arr(agent.choices);
        normalizeTieredValue(list, value);
        return [list, value, current, !switchable, false, arr(agent.profiles).length];
      }
    }
  }

  /// What a station's own options are, said where their accounts are, and the models the workspace's other stations
  /// could lend it after them (of `runtime` alone where it cannot change).
  #withWorkspace(station: string, own: J[], runtime: string | null): J[] {
    // (every station's names, lazily loading overviews only for online eligible lenders: `borrowable`)
    const stations = this.#stationMetas(ofAddress(station));
    const overview = this.#modelOverview(station);
    return [...sourced(own, overview, stations), ...borrowable(stations, station, own, runtime, this.#env.now(), this.#borrowOverviewFor(station, overview))];
  }

  /// Whether the viewer may have another station share a profile with this one (managers).
  #manages(station: string): boolean {
    const role = get(this.#env.data.shared({ topic: "workspace", workspace: ofAddress(station) }), "role");
    return role === "owner" || role === "admin";
  }

  /// What borrowing a model's account says before it is done (the second confirmation, PickBorrow).
  #borrowView(station: string, option: J): J {
    const b = option.borrow;
    const name = typeof option.name === "string" ? option.name : String(option.model);
    const vars = { station: b.stationName, account: withAccountPlan(b.profileName, b), model: name };
    const allowed = this.#manages(station);
    const sharedHere = arr(b.allow).includes(stationId(station));
    return {
      note: t(sharedHere ? "core-logic.choose.borrow.sharedHere" : "core-logic.choose.borrow.note", vars),
      title: t(sharedHere ? "core-logic.choose.borrow.retryTitle" : "core-logic.choose.borrow.title", vars),
      lines: [
        t(sharedHere ? "core-logic.choose.borrow.retryBody" : "core-logic.choose.borrow.body", vars),
        t(b.subscription ? "core-logic.choose.borrow.subscription" : "core-logic.choose.borrow.key", vars),
        t("core-logic.choose.borrow.environment"),
      ],
      action: t(sharedHere ? "core-logic.choose.borrow.retryAction" : "core-logic.choose.borrow.action"),
      confirmAction: t(sharedHere ? "core-logic.choose.borrow.retryAction" : "core-logic.choose.borrow.confirmAction"),
      allowed: allowed && b.pending !== true,
      why: b.pending === true ? t("core-logic.choose.borrow.pending", vars) : allowed ? null : t(sharedHere ? "core-logic.choose.borrow.managersShared" : "core-logic.choose.borrow.managers", vars),
    };
  }

  #pick(topic: Topic, station: string, oName: string): Value | undefined {
    const o = of(oName);
    const now = this.#now(station, o);
    if (now === undefined) return undefined;
    const [own, value, current, fixed, quiet, runnable] = now;
    const key = topicKey(topic);
    const scope = ofAddress(station);
    const fixedRt = fixed && typeof value.runtime === "string" ? value.runtime : null;
    const isPreset = o.kind === "connectNew" && o.form === "preset";
    const otherStations = this.#otherStations.has(key);
    const overview = this.#modelOverview(station);
    const stations = this.#stationMetas(scope);
    const hereOptions = sourced(own, overview, stations);
    // (a model borrowed from it on its way here: picked in it still, `#lent`)
    const lent = this.#lent.has(key) ? this.#lentFor(station, oName) : undefined;
    const draft = { ...lent, ...this.#drafts.get(key) };
    const pickedOf = (field: string) => text(field in draft ? draft[field] : get(value, field));
    const draftModelRaw = pickedOf("model");
    const presetFallbackModel = draftModelRaw === null && isPreset ? text(get(this.#onStation(station)[1].entry, "model")) : null;
    const runtime = pickedOf("runtime");
    const checkM = draftModelRaw ?? presetFallbackModel;
    const checkFusion = checkM !== null ? model.splitDevinFusion(checkM) : null;
    const checkLeadM = checkFusion !== null && runtime !== null && runtime !== "devin" ? checkFusion.lead : checkM;
    const valueModelStr = typeof value.model === "string" && value.model !== "" ? value.model : null;
    // Build full borrowable options only when the user opened "other stations", a borrowable model is
    // drafted/active/lent, or a preset has no local options to fall back on; otherwise a lazy O(1)-exit check suffices.
    const needBorrowable =
      otherStations ||
      (draftModelRaw === null && isPreset && presetFallbackModel === null && hereOptions.length === 0) ||
      (checkM !== null && optionOf(hereOptions, checkM) === undefined) ||
      (checkLeadM !== null && checkLeadM !== checkM && optionOf(hereOptions, checkLeadM) === undefined) ||
      (valueModelStr !== null && optionOf(hereOptions, valueModelStr) === undefined);
    const borrowOvOf = this.#borrowOverviewFor(station, overview);
    let options: J[];
    let hasOtherStations: boolean;
    if (needBorrowable) {
      const borrowed = borrowable(stations, station, own, fixedRt, this.#env.now(), borrowOvOf);
      options = borrowed.length > 0 ? [...hereOptions, ...borrowed] : hereOptions;
      hasOtherStations = borrowed.length > 0;
    } else {
      options = hereOptions;
      hasOtherStations = hasBorrowable(stations, station, own, fixedRt, borrowOvOf);
    }
    const rawM = draftModelRaw ?? (isPreset ? (presetFallbackModel ?? text(get(options[0], "model"))) : null);
    const rawFusion = rawM !== null ? model.splitDevinFusion(rawM) : null;
    const leadM = rawFusion !== null && runtime !== null && runtime !== "devin" ? rawFusion.lead : rawM;
    const history = arr(this.#record(`ws:${scope}:frequent`));
    const historyNewest = buildHistoryNewest(history);
    // The model a runtime picked alone runs where the one picked does not run on it: the one a new chat here last
    // started on with it, else its first (as a model picked alone takes its first runtime where it does not run on the
    // one picked). None of another station's: that is borrowed first.
    const modelOn = (rt: string): J => {
      const runs = hereOptions.filter((opt: J) => runsOn(opt, rt));
      let newest: J;
      let last: J;
      for (const h of history) {
        if (get(h, "runtime") !== rt) continue;
        const hm = text(get(h, "model"));
        const tiered = rt === "agy" || rt === "devin" ? matchTiered(runs, hm) : null;
        const ran = tiered !== null && tiered.runtime === rt ? tiered.entry : optionOf(runs, hm);
        if (ran !== undefined && (last === undefined || (h.last ?? 0) > (last.last ?? 0))) {
          newest = ran;
          last = h;
        }
      }
      return newest ?? runs[0];
    };
    const moved = !fixed && runtime !== null && "runtime" in draft && !("model" in draft) && !runsOn(optionOf(options, leadM), runtime) ? modelOn(runtime) : undefined;
    const m = moved !== undefined ? text(moved.model) : leadM;
    const nonePicked = "profiles" in draft && Array.isArray(draft.profiles) && normProfiles(draft.profiles) === null;
    const draftedAccounts = (): { asked: string[]; multi: boolean } => {
      if ("profiles" in draft) {
        const ps = normProfiles(draft.profiles);
        return ps !== null ? { asked: ps, multi: true } : { asked: [], multi: false };
      }
      if ("profile" in draft) {
        const p = text(draft.profile);
        return p !== null ? { asked: [p], multi: false } : { asked: [], multi: false };
      }
      return choiceAccounts(value);
    };
    const draftProfile = "profile" in draft ? text(draft.profile) : text(get(value, "profile"));
    const draftRt = typeof runtime === "string" ? runtime : text(value.runtime);
    const { asked, multi } = draftedAccounts();
    const option = optionOf(options, m, draftRt, draftProfile);
    const valueOption = optionOf(options, typeof value.model === "string" ? value.model : null, text(value.runtime), text(get(value, "profile")));
    const fusionSplit = m !== null ? model.splitDevinFusion(m) : null;
    const leadOption = fusionSplit !== null ? optionOf(options, fusionSplit.lead) : option;
    const runtimes = option !== undefined ? arr(option.runtimes) : [];
    const leadRuntimes = leadOption !== undefined ? arr(leadOption.runtimes) : runtimes;
    const panelOption =
      option !== undefined
        ? options.some((o) => o.model === option.model)
          ? (option.model ?? null)
          : (fusionSplit?.lead ?? option.model ?? null)
        : null;
    const on = fixed ? value.runtime : (runtimes.find((r) => r === runtime) ?? runtimes[0] ?? value.runtime);
    const onName = typeof on === "string" ? on : "";
    const rawAccounts = option !== undefined ? arr(get(get(option, "accounts"), onName)) : [];
    const accounts = rawAccounts.map((a) => {
      const isCurrent = current !== null && on === value.runtime && a.id === current.id;
      if (isCurrent) return a.current === true ? a : { ...a, current: true };
      if (a.current !== undefined) {
        const copy = { ...a };
        delete copy.current;
        return copy;
      }
      return a;
    });
    let efforts: J[] = option !== undefined ? arr(get(get(option, "efforts"), onName)) : fixed || o.kind === "session" ? format.efforts(onName) : [];
    const accountById = new Map<unknown, J>();
    for (const a of accounts) {
      if (!accountById.has(a.id)) accountById.set(a.id, a);
    }
    const account = (id: string | null) => (id === null ? undefined : accountById.get(id));
    let { profile, profiles, dropped } = resolveAccounts(accounts, asked, multi);
    if (onName === "acp") {
      if (profiles !== null) {
        profile = profiles[0] ?? null;
        profiles = null;
      }
      if (profile === null && accounts.length > 0) {
        profile = option?.acpDefault === true && typeof option.acpProfile === "string" && option.acpProfile !== ""
          ? option.acpProfile
          : (typeof accounts[0]?.id === "string" ? accounts[0].id : null);
      }
    }
    const profilesSet = profiles !== null ? new Set<string>(profiles) : null;
    if (profile !== null) {
      const levels = get(account(profile), "efforts");
      if (Array.isArray(levels)) efforts = levels;
    } else if (profilesSet !== null && onName !== "") {
      const subset = accounts.filter((a) => profilesSet.has(a.id));
      if (subset.length > 0) efforts = subsetEfforts(subset, onName);
    }
    const e = pickedOf("effort");
    const effort = e !== null && efforts.some((x) => x === e) ? e : null;
    // How much less context than its whole window it can be kept to: a new chat's and a chat's (a connect's sessions
    // are made by the station, as it is set).
    const contexts: number[] = option !== undefined && (o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset)
      ? arr(get(get(option, "contexts"), onName)).filter((n): n is number => typeof n === "number")
      : [];
    const cPicked = contextOf("context" in draft ? draft.context : get(value, "context"));
    const context = cPicked !== null && contexts.includes(cPicked) ? cPicked : null;
    const nextModel = option?.acpDefault === true
      ? null
      : option !== undefined && (valueOption === undefined || valueOption.model !== option.model)
        ? option.model
        : (value.model ?? null);
    const allowedIds: string[] | null = profiles ?? (profile !== null ? [profile] : null);
    const allowedSet: Set<string> | null = profilesSet ?? (profile !== null ? new Set([profile]) : null);
    const fastAvailable =
      fastRuntime(onName) &&
      (o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset) &&
      arr(get(overview, "profiles")).some((p) => typeof p.fast === "boolean" && (allowedSet === null || allowedSet.has(p.id)) && accountById.has(p.id));
    const offersTui = get(overview, "claudeTui") === true && (o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset);
    const claudeModeAvailable = offersTui && onName === "claude";
    const deviceTui = offersTui && this.#record("defaultTui") === true;
    const newTui = o.kind === "new" && offersTui && !this.#bound(ofAddress(station))?.model
      ? this.#next.get(ofAddress(station))?.tui ?? deviceTui : undefined;
    const tui = claudeModeAvailable && ("tui" in draft ? draft.tui : newTui ?? value.tui) === true;
    const optionByModel = new Map<string, J>();
    for (const opt of options) {
      if (typeof opt.model === "string" && !optionByModel.has(opt.model)) optionByModel.set(opt.model, opt);
    }
    const ultrafastOfferedFor = (opt: J, id: string) => {
      const candidates = arr(get(get(opt, "accounts"), "codex"));
      const selected = resolveAccounts(candidates, asked, multi);
      return offersUltrafast(overview, id, candidates, selected.profiles ?? (selected.profile !== null ? [selected.profile] : null));
    };
    const ultrafastOffered = (id: string) => ultrafastOfferedFor(optionByModel.get(id) ?? optionOf(options, id), id);
    const ultrafastAvailable = fastAvailable && onName === "codex" && offersUltrafast(overview, nextModel, accounts, allowedIds);
    // How fast it runs where none is picked: its account's own (the one drafted, else the one it is on), said as what
    // it is rather than as 跟随订阅 (2026-11-02 用户「谁知道订阅是什么，应该直接显示具体值」).
    const currentInPool = typeof get(current, "id") === "string" && (allowedSet === null || allowedSet.has(current.id)) ? current.id : null;
    const planFastOf = profile ?? currentInPool ?? (profiles !== null ? (profiles[0] ?? null) : null);
    const fastPlan = arr(get(overview, "profiles")).some((p) => planFastOf !== null && p.id === planFastOf && p.fast === true);
    const fastRaw = "fast" in draft ? draft.fast : get(value, "fast");
    const speed = fastRuntime(onName) ? modelSpeed("speed" in draft ? draft.speed : get(value, "speed")) : null;
    const fast = speed !== null ? speed !== "standard" : typeof fastRaw === "boolean" && fastRuntime(onName) ? fastRaw : null;
    const speedText = (f: boolean | null, s?: unknown) => (s === "ultrafast" ? "Ultrafast" : f === true ? "Fast" : f === false ? t("core-logic.choose.speed.standard") : t("core-logic.choose.speed.plan"));
    const next = { model: nextModel, runtime: on ?? null, effort, profile, ...(profiles !== null ? { profiles } : {}), fast, ...speedFields({ speed }), ...tuiFields({ tui }), context };
    const changed = !nonePicked && FIELDS.some((f) => !equal((next as J)[f] ?? null, value[f] ?? null));
    const { kept, keptProfiles, low, account: accountView } = named(value, valueOption, current, quiet);
    const fastText = o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset
      ? speedMarkText(value, current, (id) => arr(get(overview, "profiles")).find((p) => p.id === id), o.kind === "session" ? [] : arr(get(get(valueOption, "accounts"), value.runtime)))
      : null;
    const drafted = account(profile);
    const who = nonePicked
      ? t("core-logic.choose.account.none")
      : drafted !== undefined && typeof drafted.name === "string"
        ? withAccountPlan(drafted.name.split("@")[0]!, drafted)
        : profiles !== null
          ? t("core-logic.choose.account.count", { n: profiles.length })
          : t("core-logic.choose.account.all");
    const subsetLevels = profilesSet !== null ? accounts.filter((a) => profilesSet.has(a.id)).map((a) => get(quotaLine(get(a, "quota")), "level") ?? null) : [];
    const subsetLow = subsetLevels.length > 0 && subsetLevels.every((l) => l !== null) ? subsetLevels[0] : null;
    const whoLevel = nonePicked || dropped ? "amber" : profile === null && profiles === null && kept === null && keptProfiles === null ? low : profiles !== null ? subsetLow : null;
    const currentName = withAccountPlan(text(get(current, "name")) ?? "", current);
    const autoNote = nonePicked
      ? t("core-logic.choose.account.pick_one")
      : profiles !== null
        ? t("core-logic.choose.account.subset_note")
        : current !== null && profile === null && kept === null && keptProfiles === null && on === value.runtime
          ? t("core-logic.choose.account.now", { name: currentName })
          : t("core-logic.choose.account.auto_note");
    // A chat's account picked again now (`pick.repick`), beside 全选: when at least two checked accounts can take it.
    const repick = onName !== "acp" && !nonePicked && current !== null && profile === null && Math.max(runnable, accounts.length) > 1 && on === value.runtime ? t("core-logic.choose.account.repick") : null;
    const optionName = option !== undefined && typeof option.name === "string" ? option.name : null;
    const nameOf = (x: string | null): string | null => {
      if (x === null) return null;
      if (x === value.model) return model.name(x);
      const found = optionOf(options, x);
      return found !== undefined && typeof found.name === "string" ? found.name : x;
    };
    const accountText = (id: string | null) => {
      if (id === null) return t("core-logic.choose.account.auto");
      const profile = account(id);
      return withAccountPlan(profile?.name ?? id, profile);
    };
    const hasCurrent = current !== null && (typeof current.id === "string" ? accountById.has(current.id) : accounts.some((a) => equal(a.id, current.id)));
    const onCurrent = !nonePicked && hasCurrent && (profilesSet === null || profilesSet.has(current.id));
    const movesOff = !nonePicked && profile === null && kept === null && m !== null && current !== null && !onCurrent;
    const modelName = option?.acpDefault === true ? optionName : nameOf(m);
    const effortText = effort ?? t("core-logic.choose.default_effort");
    const chosenText = nonePicked ? t("core-logic.choose.account.none") : profile !== null ? accountText(profile) : profiles !== null ? t("core-logic.choose.account.count", { n: profiles.length }) : t("core-logic.choose.account.auto");
    const was = [
      (valueOption?.acpDefault === true ? (typeof valueOption.name === "string" ? valueOption.name : null) : nameOf(typeof value.model === "string" ? value.model : null)) ?? t("core-logic.format.default_model"),
      text(get(value, "effort")) ?? t("core-logic.choose.default_effort"),
      kept !== null
        ? currentName
        : keptProfiles !== null
          ? currentName !== ""
            ? t("core-logic.choose.account.count_on", { n: keptProfiles.length, name: currentName })
            : t("core-logic.choose.account.count", { n: keptProfiles.length })
          : t("core-logic.choose.account.auto_on", { name: currentName }),
    ];
    const becomes = [
      modelName ?? t("core-logic.format.default_model"),
      effortText,
      profile !== null
        ? chosenText
        : profiles !== null
          ? onCurrent && currentName !== ""
            ? t("core-logic.choose.account.count_on", { n: profiles.length, name: currentName })
            : chosenText
          : movesOff
            ? t("core-logic.choose.account.auto_switch")
            : onCurrent
              ? t("core-logic.choose.account.auto_on", { name: currentName })
              : t("core-logic.choose.account.auto"),
    ];
    if (fastAvailable) {
      was.push(speedText(typeof value.fast === "boolean" ? value.fast : null, value.speed));
      becomes.push(speedText(fast, speed));
    }
    const droppedAccount = asked.length > 1 ? t("core-logic.choose.account.count", { n: asked.length }) : accountText(asked[0] ?? null);
    const force = dropped
      ? t("core-logic.choose.force.dropped", { account: droppedAccount, model: modelName ?? "" })
      : movesOff
        ? t("core-logic.choose.force.moves_off", { account: currentName, model: modelName ?? "" })
        : null;
    const borrow = option !== undefined && option.availability === "borrowable" ? this.#borrowView(station, option) : null;
    // Each model as it would run picked in the panel (`usual`: what it last ran with here, the one picked as it is
    // drafted now).
    const rawLikedKeys = this.#liked(scope, station, stations);
    const optionKeys = new Set<string>();
    const agyOptionKeys = new Set<string>();
    for (const opt of options) {
      const k = model.key(String(opt.model ?? ""));
      optionKeys.add(k);
      if (arr(opt.runtimes).includes("agy")) agyOptionKeys.add(k);
    }
    const likedKeys: string[] = [];
    const likedKeySet = new Set<string>();
    for (const k of rawLikedKeys) {
      const split = !optionKeys.has(k) ? model.splitAgyTier(k) : null;
      const nk = split !== null && agyOptionKeys.has(model.key(split.model)) ? model.key(split.model) : k;
      if (!likedKeySet.has(nk)) {
        likedKeySet.add(nk);
        likedKeys.push(nk);
      }
    }
    const hand = this.#hand.get(key);
    // What a model never run here takes of what was set by hand in the panel: a runtime among those it runs on, how
    // hard it thinks among that runtime's levels, how fast and how much context where that runtime has them; none,
    // nothing of it.
    const byHand = (opt: J): J => {
      if (hand === undefined) return undefined;
      const rts = arr(opt.runtimes);
      const rt = !fixed && rts.some((r) => r === hand.runtime) ? hand.runtime : null;
      const at = fixed ? value.runtime : (rt ?? rts[0]);
      const has = (field: string) => (typeof at === "string" ? arr(get(get(opt, field), at)) : []);
      const e = text(hand.effort);
      const c = contextOf(hand.context);
      const fallbackSpeed = fastRuntime(at) && hand.speed === "ultrafast" && (at !== "codex" || !ultrafastOfferedFor(opt, opt.model));
      const took = {
        runtime: rt,
        effort: e !== null && has("efforts").some((x) => x === e) ? e : null,
        fast: fallbackSpeed ? false : typeof hand.fast === "boolean" && fastRuntime(at) ? hand.fast : null,
        ...(at === "claude" ? tuiFields(hand) : {}),
        ...speedFields(fallbackSpeed ? { speed: "standard" } : fastRuntime(at) ? hand : null),
        context: c !== null && (o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset) && has("contexts").some((n) => n === c) ? c : null,
      };
      return took.runtime === null && took.effort === null && took.fast === null && took.tui === undefined && took.speed === undefined && took.context === null ? undefined : took;
    };
    const here = hereOptions;
    const listed = otherStations ? options : here;
    const multiRuntime = !fixed && new Set(listed.flatMap((opt: J) => arr(opt.runtimes))).size > 1;
    // Every runtime a model of this station runs on, in the order they are offered: what it can be set to run on
    // whichever model is picked (the user, 2026-11-30: 「运行时按钮常驻」). One set by hand in the panel is what its models
    // are listed for, as where it cannot change, and what a model pressed in it runs on.
    const offered: string[] = fixed ? [] : [...new Set(here.flatMap((opt: J) => arr(opt.runtimes)).filter((r): r is string => typeof r === "string"))];
    const rank = (r: string) => (format.RUNTIMES.includes(r) ? format.RUNTIMES.indexOf(r) : format.RUNTIMES.length);
    offered.sort((a, b) => rank(a) - rank(b));
    const handRuntime = !fixed && typeof hand?.runtime === "string" ? hand.runtime : null;
    const narrowed = handRuntime !== null && handRuntime === on ? handRuntime : null;
    const shown = narrowed === null ? listed : listed.filter((opt: J) => runsOn(opt, narrowed));
    const canContext = o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset;
    const boundModel = Boolean(this.#bound(ofAddress(station))?.model);
    const widerUsual = (a: string | null, b: string | null): string | null => {
      if (a === null) return b;
      if (b === null) return a;
      const wa = usualTextSpan(a), wb = usualTextSpan(b);
      return wb > wa || (wb === wa && b.length > a.length) ? b : a;
    };
    const fallbackLabel = t("core-logic.choose.speed.ultrafast_fallback");
    const formatUsual = (
      opt: J,
      r: { runtime: string | null; effort: string | null; tui?: boolean; speed?: ModelSpeed | null; fast: boolean | null; context: number | null } | null,
      fallbackSpeed: boolean,
      codexUltrafast: boolean,
    ): string | null => {
      const rts = arr(opt.runtimes);
      const parts: string[] = [];
      if (r !== null) {
        if (!fixed && rts.length > 1 && r.runtime !== null) {
          const other = rts.find((x) => x !== r.runtime);
          parts.push(rts.length === 2 && typeof other === "string" ? `${format.runtimeShort(r.runtime)} / ${format.runtimeShort(other)}` : `${format.runtimeShort(r.runtime)} +${rts.length - 1}`);
        } else if (multiRuntime && r.runtime !== null) {
          parts.push(format.runtimeShort(r.runtime));
        }
        if (r.effort !== null) parts.push(format.effortLabel(r.effort));
        if (r.tui) parts.push("TUI");
        if (fallbackSpeed || (r.speed === "ultrafast" && (r.runtime !== "codex" || !codexUltrafast))) parts.push(fallbackLabel);
        else if (r.speed === "ultrafast") parts.push("Ultrafast");
        else if (r.fast === true) parts.push("Fast");
        if (r.context !== null && canContext) parts.push(format.compactNumber(r.context));
      } else if (!fixed && rts.length > 1) {
        parts.push(rts.map((rt) => format.runtimeShort(String(rt))).join(" · "));
      } else if (multiRuntime && rts.length === 1) {
        parts.push(format.runtimeShort(String(rts[0])));
      }
      return parts.length > 0 ? parts.join(" · ") : null;
    };
    // Toggles reachable while this panel stays open (including switching the drafted model's runtime chip, accounts, or leaving a Devin Fusion sidekick).
    const canSwitchRt = offered.length > 1;
    const switchRts: string[] = fixed
      ? (typeof value.runtime === "string" ? [value.runtime] : [])
      : (canSwitchRt ? offered : onName !== "" ? [onName] : []);
    // (the model drafted, and each one a runtime set here would move it to: `modelOn`)
    const sweeps: { opt: J; id: unknown }[] = [];
    for (const s of [{ opt: leadOption ?? option, id: fusionSplit?.lead ?? nextModel }, ...(canSwitchRt ? switchRts.map((rt) => modelOn(rt)).map((opt) => ({ opt, id: get(opt, "model") })) : [])]) {
      if (s.opt !== undefined && !sweeps.some((x) => x.opt === s.opt)) sweeps.push(s);
    }
    const overviewProfiles = arr(get(overview, "profiles"));
    const fastProfileIds = new Set<unknown>();
    for (const p of overviewProfiles) {
      if (typeof p.fast === "boolean") fastProfileIds.add(p.id);
    }
    const fastAvailableFor = (rt: string): boolean => {
      if (!fastRuntime(rt) || !canContext) return false;
      if (rt === onName && fastAvailable) return true;
      return sweeps.some((s) => arr(get(get(s.opt, "accounts"), rt)).some((a) => fastProfileIds.has(a.id)));
    };
    const panelEfforts = new Set<string>(efforts.filter((x): x is string => typeof x === "string"));
    for (const { opt: sweepOpt } of sweeps) {
      for (const rt of switchRts) {
        for (const eLevel of arr(get(get(sweepOpt, "efforts"), rt))) {
          if (typeof eLevel === "string") panelEfforts.add(eLevel);
        }
        // Individual accounts can expose a superset of the intersected `option.efforts[rt]`.
        for (const acct of arr(get(get(sweepOpt, "accounts"), rt))) {
          for (const eLevel of arr(get(acct, "efforts"))) {
            if (typeof eLevel === "string") panelEfforts.add(eLevel);
          }
        }
      }
    }
    if (typeof hand?.effort === "string") panelEfforts.add(hand.effort);
    const panelContexts = new Set<number>(contexts);
    if (canContext) {
      for (const { opt: sweepOpt } of sweeps) {
        for (const rt of switchRts) {
          for (const cVal of arr(get(get(sweepOpt, "contexts"), rt))) {
            if (typeof cVal === "number") panelContexts.add(cVal);
          }
        }
      }
    }
    const handCtx = contextOf(hand?.context);
    if (canContext && handCtx !== null) panelContexts.add(handCtx);
    const panelTui =
      claudeModeAvailable ||
      newTui === true ||
      (canSwitchRt && offersTui && switchRts.includes("claude")) ||
      (o.kind === "new" && offersTui && !boundModel && hand?.tui === true);
    const panelFast =
      fastAvailable ||
      switchRts.some((rt) => fastAvailableFor(rt)) ||
      hand?.fast === true ||
      hand?.speed === "fast";
    const panelUltrafast =
      ultrafastAvailable ||
      (switchRts.includes("codex") && fastAvailableFor("codex") && sweeps.some((s) => offersUltrafast(overview, s.id, arr(get(get(s.opt, "accounts"), "codex")), null))) ||
      hand?.speed === "ultrafast";
    work.annotated += shown.length;
    const annotatedByKey = new Map<string, J>();
    const annotated = shown.map((opt: J) => {
      if (opt.acpDefault === true) {
        const label = t("core-views.choose.acp_default");
        return pickOptionView(opt, {
          usual: { runtime: "acp", effort: null, fast: null, context: null },
          usualText: label,
          usualMost: label,
          liked: false,
        });
      }
      const id = typeof opt.model === "string" ? opt.model : "";
      const idKey = model.key(id);
      const currentOption = id === m || id === panelOption;
      const hist = this.#usual(scope, id, history, historyNewest);
      // (as it last ran here, but on the runtime set by hand in the panel where it runs on that one too: as set by hand)
      const handed = handRuntime !== null && hist !== undefined && hist.runtime !== handRuntime && runsOn(opt, handRuntime);
      const last = currentOption || handed ? undefined : hist;
      const ran = currentOption ? { runtime: on ?? null, effort, fast, ...speedFields({ speed }), ...tuiFields({ tui }), context } : (last ?? byHand(opt));
      const r = ran === undefined ? null : resolveEntry(opt, { model: id, runtime: fixed ? value.runtime : ran.runtime, effort: ran.effort, fast: ran.fast, ...speedFields(ran), ...(offersTui ? tuiFields(currentOption || newTui === undefined ? ran : { tui: newTui }) : {}), context: ran.context });
      const optCodexAccts = arr(get(get(opt, "accounts"), "codex"));
      const optUltrafast = optCodexAccts.length > 0 && ultrafastOfferedFor(opt, id);
      const handFallback = !currentOption && last === undefined && hand?.speed === "ultrafast" && r !== null && r.speed === "standard";
      const usualText = formatUsual(opt, r, handFallback, optUltrafast);
      const codexCanUltrafast = optUltrafast || (optCodexAccts.length > 0 && offersUltrafast(overview, id, optCodexAccts, null));
      const codexCanFallback = !optUltrafast || optCodexAccts.some((a) => !offersUltrafast(overview, id, optCodexAccts, [a.id]));
      // `usualMost` bounds what this option displays as a non-current row in the list (current row hides `usualText`
      // and only needs its non-current form if a borrowable model is drafted).
      let usualMost: string | null = currentOption ? null : usualText;
      if (hist !== undefined) {
        const hr = currentOption
          ? resolveEntry(opt, { model: id, runtime: fixed ? value.runtime : hist.runtime, effort: hist.effort, fast: hist.fast, ...speedFields(hist), ...(offersTui ? tuiFields(newTui === undefined ? hist : { tui: newTui }) : {}), context: hist.context })
          : r;
        if (hr !== null) {
          usualMost = widerUsual(usualMost, formatUsual(opt, hr, false, optUltrafast));
          if (o.kind === "new" && offersTui && !boundModel && panelTui && hr.runtime === "claude" && !hr.tui) {
            usualMost = widerUsual(usualMost, formatUsual(opt, { ...hr, tui: true }, false, optUltrafast));
          }
          if (hr.runtime === "codex" && hr.speed === "ultrafast" && switchRts.includes("codex")) {
            if (codexCanUltrafast) usualMost = widerUsual(usualMost, formatUsual(opt, hr, false, true));
            if (codexCanFallback) usualMost = widerUsual(usualMost, formatUsual(opt, hr, true, false));
          }
        }
      }
      // One never run here, as it can be set by hand; so one run here too, on another runtime of its own that can be
      // set here (`handed`).
      const rts = arr(opt.runtimes);
      if (hist === undefined || (canSwitchRt && rts.some((rt) => rt !== hist.runtime && switchRts.includes(rt)))) {
        if (hist === undefined) usualMost = widerUsual(usualMost, formatUsual(opt, null, false, optUltrafast));
        const candRts: string[] = [];
        const addRt = (rt: unknown) => {
          if (typeof rt === "string" && rt !== "" && !candRts.includes(rt) && (hist === undefined || rt !== hist.runtime)) candRts.push(rt);
        };
        if (fixed) {
          addRt(value.runtime);
        } else {
          addRt(rts[0]);
          if (canSwitchRt) {
            for (const rt of switchRts) {
              if (rts.includes(rt)) addRt(rt);
            }
          }
          if (typeof hand?.runtime === "string" && rts.includes(hand.runtime)) addRt(hand.runtime);
        }
        for (const at of candRts) {
          let bestEff: string | null = null;
          let bestEffLabel: string | null = null;
          for (const eLevel of arr(get(get(opt, "efforts"), at))) {
            if (typeof eLevel !== "string" || !panelEfforts.has(eLevel)) continue;
            const lbl = format.effortLabel(eLevel);
            if (bestEffLabel === null || widerUsual(bestEffLabel, lbl) === lbl) {
              bestEff = eLevel;
              bestEffLabel = lbl;
            }
          }
          const bestTui = at === "claude" && panelTui ? true : undefined;
          let bestCtx: number | null = null;
          let bestCtxLabel: string | null = null;
          if (canContext) {
            for (const cVal of arr(get(get(opt, "contexts"), at))) {
              if (typeof cVal !== "number" || !panelContexts.has(cVal)) continue;
              const lbl = format.compactNumber(cVal);
              if (bestCtxLabel === null || widerUsual(bestCtxLabel, lbl) === lbl) {
                bestCtx = cVal;
                bestCtxLabel = lbl;
              }
            }
          }
          const speedCands: { speed?: ModelSpeed; fast: boolean | null; fb: boolean; uf: boolean }[] = [];
          if (fastRuntime(at)) {
            if (panelUltrafast) {
              if (at === "codex") {
                if (codexCanUltrafast) speedCands.push({ speed: "ultrafast", fast: true, fb: false, uf: true });
                if (codexCanFallback) speedCands.push({ speed: "standard", fast: false, fb: true, uf: false });
              } else {
                speedCands.push({ speed: "standard", fast: false, fb: true, uf: false });
              }
            }
            if (panelFast) speedCands.push({ speed: "fast", fast: true, fb: false, uf: false });
          }
          if (speedCands.length === 0) speedCands.push({ fast: null, fb: false, uf: optUltrafast });
          const rtSwitched = canSwitchRt && switchRts.includes(at);
          for (const sc of speedCands) {
            const hasAny = rtSwitched || bestEff !== null || bestTui === true || sc.fast !== null || sc.speed !== undefined || bestCtx !== null;
            if (!hasAny) continue;
            usualMost = widerUsual(
              usualMost,
              formatUsual(opt, { runtime: at, effort: bestEff, tui: bestTui, speed: sc.speed, fast: sc.fast, context: bestCtx }, sc.fb, sc.uf),
            );
          }
        }
      }
      const usual = r === null ? null : { runtime: r.runtime, effort: r.effort, fast: r.fast, ...speedFields(r), ...tuiFields(r), context: canContext ? r.context : null };
      const shownOpt = pickOptionView(opt, { usual, usualText, usualMost, liked: likedKeySet.has(idKey) });
      if (!annotatedByKey.has(idKey)) annotatedByKey.set(idKey, shownOpt);
      return shownOpt;
    });
    // Two things, apart (the user, 2026-11-10: 「收藏跟常用不一样」「常用包括了思考深度和速度还有上下文长度」「是一种
    // 配置」): the configurations new chats here started on most (`combos`: a model with how it runs, the same model
    // run two ways two of them, starred or not), a chat's or a new chat's, of its runtime alone where that is fixed;
    // and the starred models (`liked`), in the order they were starred, every one of them, one of those used most or
    // not. Then every model, by its maker (`makers`).
    const draftNow: Resolved = { entry: value.model !== null || "model" in draft ? (option ?? null) : null, runtime: typeof on === "string" ? on : null, effort, fast, ...speedFields({ speed }), ...tuiFields({ tui }), context, profile, profiles, efforts, contexts, accounts };
    const combos = o.kind === "new" || o.kind === "board" || o.kind === "session" || isPreset
      ? frequentCombos(history, here, draftNow, fixed && typeof value.runtime === "string" ? value.runtime : narrowed, multiRuntime, ultrafastOffered, offersTui).map((c: J) => ({
          model: c.model,
          runtime: c.runtime,
          effort: c.effort,
          fast: c.fast,
          ...speedFields(c), ...tuiFields(c),
          context: c.context,
          name: c.name,
          text: c.text,
          selected: c.selected,
        }))
      : [];
    const liked = likedKeys.flatMap((k) => {
      const found = annotatedByKey.get(k);
      return found !== undefined ? [found.model] : [];
    });
    const makers = this.#makers(annotated);
    const baseLead =
      fusionSplit !== null
        ? fusionSplit.lead
        : option !== undefined && typeof option.model === "string"
          ? model.key(option.model)
          : null;
    const canDevin = onName === "devin" || (!fixed && leadRuntimes.includes("devin"));
    const availSides = canDevin && baseLead !== null ? (model.devinFusionSidesFor(baseLead) ?? []) : [];
    const leadModelId =
      leadOption !== undefined && typeof leadOption.model === "string" ? leadOption.model : (baseLead ?? "");
    const sidekicks =
      availSides.length > 0 && baseLead !== null
        ? [
            { id: "", text: t("core-logic.choose.sidekick.none"), model: leadModelId, maker: null },
            ...availSides.map((s) => {
              const mk = format.makerOf(s);
              return {
                id: s,
                text: model.sidekickName(s),
                model: `fusion-${baseLead}-sidekick-${s}`,
                maker: mk !== null ? { id: mk[0], name: mk[1] } : null,
              };
            }),
          ]
        : [];
    const sidekickNow = fusionSplit !== null && onName === "devin" ? fusionSplit.side : "";
    let saveText = changed ? t("core-logic.choose.save", { model: modelName ?? t("core-logic.format.default_model"), effort: effortText, account: chosenText }) : t("core-logic.choose.save.unchanged");
    if (changed && tui) saveText += " · TUI";
    if (changed && fastAvailable) saveText = `${saveText} · ${speedText(fast, speed)}`;
    const safeModeBlock = this.#safeModeBlock(station);
    return {
      ok: {
        fastAvailable,
        ...(claudeModeAvailable ? { claudeModeAvailable: true, ...(deviceTui ? { defaultTui: true } : {}) } : {}),
        ...(ultrafastAvailable ? { ultrafastAvailable: true } : {}),
        ...(safeModeBlock !== null ? { safeModeBlock } : {}),
        effortDefault: (() => {
          const level = effortDefault(overview, onName, option !== undefined ? (option.model ?? null) : null, allowedIds);
          return level !== null && efforts.some((x) => x === level) ? level : null;
        })(),
        fastPlan,
        fastText,
        options: annotated,
        ...(hasOtherStations ? { otherStations } : {}),
        // The borrow call needs the drafted option even after the list is filtered back to this station. Internal
        // to the core (not in PickView's shape); filtering what is listed never changes the draft or its checks.
        borrowOption: borrow !== null ? option : null,
        combos,
        liked,
        makers,
        runtimeFixed: fixed,
        ...(multiRuntime ? { showRuntime: true } : {}),
        value,
        valueOption: valueOption !== undefined ? pickOptionView(valueOption) : null,
        account: accountView,
        draft: { model: m, runtime: on ?? null, effort, profile, ...(nonePicked ? { profiles: [] } : profiles !== null ? { profiles } : {}), fast, ...speedFields({ speed }), ...tuiFields({ tui }), context },
        option: panelOption,
        runtimes: offered.length > 1 ? offered : [],
        ...(sidekicks.length > 0 ? { sidekicks, sidekickNow } : {}),
        efforts,
        // The most context it can be kept to, each said ("" its whole window, first), and the one picked.
        contexts: contexts.length === 0 ? [] : [{ id: "", text: wholeWindow(option, onName) }, ...contexts.map((n) => ({ id: String(n), text: format.compactNumber(n) }))],
        contextNow: context === null ? "" : String(context),
        accounts,
        dropped: dropped ? t("core-logic.choose.dropped", { model: optionName ?? (typeof next.model === "string" ? next.model : "") }) : null,
        who,
        whoLevel,
        autoNote,
        repick,
        changed,
        was,
        becomes,
        force,
        modelText: modelName ?? t("core-logic.choose.pick_model"),
        ...(m ? (() => { const s = model.shortIfShorter(m); return s !== null ? { modelShort: s } : {}; })() : {}),
        maker: option !== undefined ? (option.maker ?? null) : null,
        accountText: chosenText,
        accountNote: nonePicked ? t("core-logic.choose.account.pick_one") : profile !== null ? t("core-logic.choose.account.fixed") : profiles !== null ? t("core-logic.choose.account.subset_note") : t("core-logic.choose.account.auto_note"),
        accountWarn: nonePicked || dropped || movesOff,
        saveText,
        next,
        borrow,
      },
    };
  }

  /// The makers of `options` (their `maker`; none, 其他), in the order their models come (the newest of Claude's first,
  /// format.ts's order), each with how many of them it makes: what the panel lists all of them by (2026-11-02 用户
  /// 「分组应该是模型厂商，而不是供应商」).
  #makers(options: J[]): J[] {
    const out = new Map<string, J>();
    for (const o of options) {
      const id = typeof get(o.maker, "id") === "string" ? o.maker.id : "";
      const had = out.get(id);
      if (had !== undefined) had.count += 1;
      else out.set(id, { id, title: id === "" ? t("core-logic.choose.maker.other") : String(get(o.maker, "name") ?? id), count: 1 });
    }
    // (none known last)
    return [...out.values()].sort((a, b) => Number(a.id === "") - Number(b.id === ""));
  }

  /// The models starred in `scope` (`ws:<scope>:liked`, kept on this device and carried to the workspace's stations as
  /// its person's: views/presets.ts), by key, the first starred first (presets-kept.ts `starredKeys`). None ever starred
  /// here nor on any station: the defaults (`#likedFirst`), kept once one is starred or unstarred.
  #liked(scope: string, station: string | null = null, stations?: J[]): string[] {
    const kept = starsHeld(this.#record(`ws:${scope}:liked`));
    return kept !== null ? starredKeys(kept) : this.#likedFirst(scope, station, stations);
  }

  /// What a device that never starred shows starred: those the workspace's profiles name in config.json, ticked on
  /// before every model a profile's check found ran (2026-11-02 用户「以前的模型选择变成已经点过的勾」).
  #likedFirst(scope: string, station: string | null, stations?: J[]): string[] {
    const out: string[] = [];
    const seenRaw = new Set<string>();
    const seenKey = new Set<string>();
    const pushOverview = (ov: J) => {
      for (const p of arr(get(ov, "profiles"))) {
        // (a station of before `named`: what it ran was what was ticked on)
        const named = Array.isArray(get(p, "named")) ? p.named : arr(get(p, "models"));
        for (const m of named) {
          if (typeof m !== "string" || seenRaw.has(m)) continue;
          seenRaw.add(m);
          const k = model.key(m);
          if (!seenKey.has(k)) {
            seenKey.add(k);
            out.push(k);
          }
        }
      }
    };
    // (the control's own station's overview first, then the workspace's others' memoized default liked keys)
    if (station !== null) pushOverview(this.#modelOverview(station));
    const stationList = stations ?? this.#stationMetas(scope);
    for (const s of stationList) {
      const st = typeof s.station === "string" ? s.station : "";
      if (st === "" || st === station) continue;
      if (s.overview !== undefined) {
        pushOverview(s.overview);
      } else {
        for (const k of this.#stationLikedKeysOf(st)) {
          if (!seenKey.has(k)) {
            seenKey.add(k);
            out.push(k);
          }
        }
      }
    }
    return out;
  }

  /// `pick.like`: model `model` starred (`liked`) or not in the workspace of the control's station: listed in every
  /// model control's panel there, after the combinations used most.
  like(station: string, m: string, liked: boolean): void {
    if (m === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "model" }));
    const scope = ofAddress(station);
    const key = model.key(m);
    // (the defaults, where none is kept, as each starred once: kept from now on)
    const was: Stars = starsHeld(this.#record(`ws:${scope}:liked`)) ?? starsHeld(this.#likedFirst(scope, station))!;
    const next: Stars = { ...was };
    const at = this.#env.now();
    // (it and its tiers from before unstarred, one change more each; then it starred, where it is)
    for (const k of Object.keys(was)) {
      const split = model.splitAgyTier(k);
      if (k !== key && model.key(k) !== key && (split === null || model.key(split.model) !== key)) continue;
      if (k === key && liked) continue;
      if (was[k]!.on || k === key) next[k] = { on: false, rev: was[k]!.rev + 1, at };
    }
    if (liked) next[key] = { on: true, rev: (was[key]?.rev ?? 0) + 1, at };
    else if (was[key] === undefined) next[key] = { on: false, rev: 1, at };
    let merged: Stars;
    try {
      merged = mergeStars({}, next);
    } catch (e) {
      if (e instanceof RecordRefusal) throw CoreError.invalid(e.message);
      throw e;
    }
    this.#env.data.put(TABLE, `ws:${scope}:liked`, merged, false);
    this.#env.starsChanged?.(scope);
    this.#changed();
  }

  /// `pick.forget`: the combination `choice` (its model, runtime, effort, fast, context) no longer among those used most
  /// in the workspace of the control's station (the user, 2026-11-10: 「常用模型应该是一种特定配置，并且可以删掉，跟模型
  /// 没有关系」): its entry taken out, nothing else (how the model last ran, the starred, stay); a new chat on it later
  /// counts it again from one.
  forget(station: string, choice: J): void {
    if (text(get(choice, "model")) === null) throw CoreError.invalid(t("core-misc.params.missing", { field: "model" }));
    const key = `ws:${ofAddress(station)}:frequent`;
    const history = arr(this.#record(key));
    const overview = this.#modelOverview(station);
    const opts = overview !== undefined ? (stationModels(overview, this.#env.now()) as J[]) : [];
    const normEntry = (v: J): J => {
      const rt = get(v, "runtime");
      if (typeof get(v, "model") !== "string") return v;
      if (rt !== "agy" && rt !== "devin") {
        const entry = optionOf(opts, v.model);
        return entry === undefined ? v : { ...v, model: entry.model };
      }
      const tiered = matchTiered(opts, v.model);
      if (tiered === null || tiered.runtime !== rt) return v;
      const eff = text(get(v, "effort")) ?? (arr(get(get(tiered.entry, "efforts"), rt)).includes(tiered.effort) ? tiered.effort : null);
      return { ...v, model: tiered.entry.model, effort: eff };
    };
    const left = history.filter((v) => !sameCombo(v, choice) && !sameCombo(normEntry(v), choice));
    if (left.length === history.length) return;
    this.#env.data.put(TABLE, key, left, false);
    this.#changed();
  }

  /// `pick.set`: picks in a control's panel. `open`: from what it runs on now again (`open: false` drops an incomplete
  /// zero-account draft back to the saved accounts); `clear`: starts over too. `otherStations` includes models that
  /// still need borrowing in this panel's list; every newly opened panel starts with those already available here.
  set(station: string, oName: string, params: J): void {
    const o = of(oName);
    const key = topicKey({ topic: "pick", station, of: oName });
    const runtimeOnly = typeof params.runtime === "string" && get(params, "model") === undefined;
    if (get(params, "model") !== undefined || get(params, "clear") === true) this.#lent.delete(key);
    if (get(params, "clear") === true && o.kind === "connectNew") this.#adding.delete(`${station}\u0001${o.form}`);
    if (get(params, "clear") === true && o.kind === "board") this.#env.data.forgetRecord(TABLE, this.#boardKey(station, o.id));
    if (get(params, "open") === true || get(params, "clear") === true) {
      this.#drafts.delete(key);
      this.#otherStations.delete(key);
      this.#hand.delete(key);
      this.#handWas.delete(key);
    } else if (
      get(params, "open") === false ||
      ((get(params, "model") !== undefined || runtimeOnly) && get(params, "profiles") === undefined && get(params, "profile") === undefined)
    ) {
      const cur = this.#drafts.get(key);
      if (get(params, "open") === false && o.kind === "session" && (this.#saving.get(key) ?? 0) === 0 && cur !== undefined && "runtime" in cur && !("model" in cur)) {
        this.#drafts.delete(key);
        this.#hand.delete(key);
        this.#handWas.delete(key);
      } else if (cur !== undefined && Array.isArray(cur.profiles) && normProfiles(cur.profiles) === null) {
        delete cur.profiles;
        delete cur.profile;
        if (Object.keys(cur).length === 0) this.#drafts.delete(key);
      }
    }
    if (runtimeOnly) {
      const now = this.#now(station, o);
      if (now !== undefined) {
        const [own, value, , fixed] = now;
        const opts = this.#withWorkspace(station, own, fixed && typeof value.runtime === "string" ? value.runtime : null);
        const runsHere = (id: unknown): boolean => {
          const raw = text(id);
          if (raw === null) return false;
          const fusion = model.splitDevinFusion(raw);
          const target = fusion !== null && params.runtime !== "devin" ? fusion.lead : raw;
          const opt = optionOf(opts, target);
          return opt !== undefined && opt.availability !== "borrowable" && runsOn(opt, params.runtime);
        };
        const lent = this.#lentFor(station, oName);
        if (lent !== undefined && !runsHere(lent.model)) this.#lent.delete(key);
        const cur = this.#drafts.get(key);
        if (cur !== undefined && "model" in cur && !runsHere(cur.model)) delete cur.model;
      }
    }
    if (get(params, "otherStations") === true) this.#otherStations.add(key);
    else if (get(params, "otherStations") === false) this.#otherStations.delete(key);
    const fields = FIELDS.filter((f) => get(params, f) !== undefined);
    if (fields.length > 0) {
      const draft = this.#drafts.get(key) ?? {};
      if (get(params, "profiles") !== undefined && get(params, "profile") === undefined) delete draft.profile;
      if (get(params, "profile") !== undefined && get(params, "profiles") === undefined) delete draft.profiles;
      for (const f of fields) draft[f] = params[f];
      if (get(params, "fast") !== undefined && get(params, "speed") === undefined) draft.speed = null;
      if (get(params, "speed") === undefined && ((typeof params.runtime === "string" && params.runtime !== "codex") || typeof params.model === "string")) draft.speed = null;
      this.#drafts.set(key, draft);
    }
    this.#changed();
  }

  /// What model `model` last ran with here (`ws:<scope>:usual:<model>`, kept as it is saved and as a new chat starts on
  /// it), else as the newest new chat on it started; none, never used here.
  #usual(scope: string, m: string, history: J[], byModel?: Map<string, J>): J {
    const kept = this.#record(`ws:${scope}:usual:${m}`);
    if (isObject(kept)) return kept;
    let newest: J;
    if (byModel !== undefined) {
      newest = byModel.get(m);
    } else {
      for (const h of history) {
        const hm = get(h, "model");
        const hrt = get(h, "runtime");
        const agySplit = hrt === "agy" && typeof hm === "string" && hm !== m ? model.splitAgyTier(hm) : null;
        const fusionSplit = hrt === "devin" && typeof hm === "string" && hm !== m ? model.splitDevinFusion(hm) : null;
        const splitModel = agySplit !== null ? agySplit.model : fusionSplit !== null && fusionSplit.leadEffort !== null ? fusionSplit.model : null;
        const splitEffort = agySplit !== null ? agySplit.effort : (fusionSplit?.leadEffort ?? null);
        if ((hm === m || splitModel === m) && (newest === undefined || (h.last ?? 0) > (newest.last ?? 0))) {
          newest = splitEffort !== null && text(get(h, "effort")) === null ? { ...h, effort: splitEffort } : h;
        }
      }
    }
    return newest === undefined ? undefined : { runtime: newest.runtime ?? null, effort: text(newest.effort), fast: comboFast(newest), ...speedFields(newest), ...tuiFields(newest), context: null };
  }

  #keepUsual(scope: string, choice: J): void {
    const model = text(get(choice, "model"));
    if (model === null) return;
    this.#env.data.put(TABLE, `ws:${scope}:usual:${model}`, { runtime: get(choice, "runtime") ?? null, effort: text(get(choice, "effort")), fast: typeof get(choice, "fast") === "boolean" ? choice.fast : null, ...speedFields(choice), ...tuiFields(choice), context: contextOf(get(choice, "context")) }, false);
  }

  /// `pick.save`: what the panel picked, made what it runs on; with picks of its own (a frequent combination's), those
  /// picked first.
  save(station: string, oName: string, params: J = {}): Saved {
    const o = of(oName);
    const key = topicKey({ topic: "pick", station, of: oName });
    if (FIELDS.some((f) => get(params, f) !== undefined)) {
      if (get(params, "profiles") === undefined && get(params, "profile") === undefined) {
        const cur = this.#drafts.get(key);
        if (cur !== undefined && Array.isArray(cur.profiles) && normProfiles(cur.profiles) === null) {
          delete cur.profiles;
          delete cur.profile;
          if (Object.keys(cur).length === 0) this.#drafts.delete(key);
        }
      }
      this.set(station, oName, Object.fromEntries(FIELDS.filter((f) => get(params, f) !== undefined).map((f) => [f, params[f]])));
    }
    const topic: Topic = { topic: "pick", station, of: oName };
    const view = this.#pick(topic, station, oName);
    if (view === undefined) throw CoreError.invalid(t("core-logic.choose.error.no_options_yet"));
    if ("err" in view) throw view.err;
    let v = view.ok as J;
    if (Array.isArray(get(v.draft, "profiles")) && v.draft.profiles.length === 0) {
      return { done: { saved: false } };
    }
    let next = v.next;
    const overview = this.#env.store.get({ topic: "overview", station });
    if (Array.isArray(next.profiles) && next.profiles.length > 1 && overview !== undefined && get(overview, "accountSubsets") !== true) {
      this.unsaved(station, oName);
      throw CoreError.invalid(t("core-logic.choose.error.station_account_subsets"));
    }
    if (params.tui === true && !v.claudeModeAvailable) {
      this.unsaved(station, oName);
      throw CoreError.invalid(t("core-logic.choose.error.station_claude_tui"));
    }
    let speedFallback = false;
    if (next.speed === "ultrafast" && v.ultrafastAvailable !== true && typeof params.model === "string" && typeof next.model === "string") {
      const scope = ofAddress(station);
      const history = arr(this.#record(`ws:${scope}:frequent`));
      const usual = this.#usual(scope, next.model, history);
      const remembered = history.some((item) => typeof item.model === "string" && model.key(item.model) === model.key(next.model) && sameCombo({ ...item, model: next.model }, next))
        || (usual !== undefined && sameCombo({ ...usual, model: next.model }, next));
      if (remembered) {
        speedFallback = true;
        this.set(station, oName, { speed: "standard", fast: false });
        const adjusted = this.#pick(topic, station, oName);
        if (adjusted === undefined) throw CoreError.invalid(t("core-logic.choose.error.no_options_yet"));
        if ("err" in adjusted) throw adjusted.err;
        v = adjusted.ok as J;
        next = v.next;
      }
    }
    if (next.speed === "ultrafast" && v.ultrafastAvailable !== true) {
      this.unsaved(station, oName);
      throw CoreError.invalid(t(get(overview, "modelSpeeds") !== true ? "core-logic.choose.error.station_model_speeds" : "core-logic.choose.error.ultrafast_unavailable"));
    }
    // Not run here till its account is borrowed (`pick.borrow`).
    if (v.borrow !== null && v.borrow !== undefined) throw CoreError.invalid(t("core-logic.choose.borrow.first"));
    // How it runs set with no model: set by hand in the panel, kept for the model picked in it next (`#hand`); set
    // to what it already was, still set.
    const set = get(params, "model") === undefined ? HOW.filter((f) => get(params, f) !== undefined) : [];
    if (set.length > 0) {
      const was = this.#hand.get(key);
      this.#handWas.set(key, was ?? null);
      this.#hand.set(key, { ...was, ...Object.fromEntries(set.map((f) => [f, params[f]])) });
    } else {
      this.#handWas.delete(key);
    }
    // In an existing session, choosing a runtime (or tweaking options under a held runtime draft before pressing a model)
    // narrows the list and holds the draft without switching the session yet; the station is only told once a model row
    // is pressed (or an already-drafted model is explicitly saved with no fields). New chats keep committing right away.
    const holdingSessionRuntime =
      o.kind === "session" &&
      get(params, "model") === undefined &&
      next.runtime !== v.value.runtime &&
      (typeof params.runtime === "string" ||
        ((set.length > 0 || get(params, "profile") !== undefined || get(params, "profiles") !== undefined) &&
          !("model" in (this.#drafts.get(key) ?? {}))));
    if (holdingSessionRuntime) {
      this.#changed();
      return { done: { saved: false } };
    }
    // A chat can run Claude's default model. Its mode alone can change without naming a model or touching its account.
    const modeOnly = o.kind === "session" && typeof params.tui === "boolean" && set.length === 1 && get(params, "model") === undefined;
    const explicitNewMode = o.kind === "new" && v.claudeModeAvailable && this.#drafts.get(key)?.tui !== undefined;
    const inFlight = (this.#saving.get(key) ?? 0) > 0;
    if ((!inFlight && v.changed !== true && !explicitNewMode) || (v.option === null && !modeOnly)) {
      this.#drafts.delete(key);
      this.#env.store.invalidate(topic);
      return { done: { saved: false, ...(speedFallback ? { notice: t("core-logic.choose.speed.ultrafast_changed") } : {}) } };
    }
    const textOf = (field: string) => (typeof next[field] === "string" ? next[field] : "");
    if (o.kind === "new" || o.kind === "board" || o.kind === "session" || (o.kind === "connectNew" && o.form === "preset")) this.#keepUsual(ofAddress(station), next);
    let saved: Saved;
    switch (o.kind) {
      case "new": {
        const scope = ofAddress(station);
        const found = this.#online(scope);
        const keepAuto = Array.isArray(found) && this.#isAutoMode(scope, found[0], this.#pickedOne(scope));
        this.pickNew(scope, {
          ...(keepAuto ? {} : { station: stationId(station) }),
          model: next.model,
          runtime: next.runtime,
          effort: textOf("effort"),
          profile: textOf("profile"),
          profiles: next.profiles ?? null,
          fast: next.fast,
          speed: next.speed ?? null,
          ...(explicitNewMode ? { tui: next.tui === true } : {}),
          context: next.context,
        });
        saved = { done: { saved: true } };
        break;
      }
      case "connectNew":
        this.#adding.set(`${station}\u0001${o.form}`, next);
        saved = { done: { saved: true } };
        break;
      case "board":
        this.#keepChoice(ofAddress(station), stationId(station), next, this.#boardKey(station, o.id));
        saved = { done: { saved: true } };
        break;
      case "session": {
        const params: J = { station, key: o.key, model: next.model, effort: next.effort };
        // A missing selection leaves it alone. An explicit null in the draft means all accounts.
        const draft = this.#drafts.get(key) ?? {};
        if ("profile" in v.value || "profile" in draft || "profiles" in draft) {
          params.profile = next.profile;
          if (Array.isArray(next.profiles) && next.profiles.length > 1) params.profiles = next.profiles;
        }
        if (next.runtime !== v.value.runtime) params.runtime = next.runtime;
        if (v.claudeModeAvailable && (next.tui === true) !== (v.value.tui === true)) params.tui = next.tui === true;
        if (v.fastAvailable === true) params.fast = next.fast;
        if (get(overview, "modelSpeeds") === true && next.speed !== undefined) params.speed = next.speed;
        if (arr(v.contexts).length > 0) params.context = next.context;
        const op = ops.request("session.settings", modeOnly ? { station, key: o.key, tui: next.tui === true } : params);
        if (op === null) throw CoreError.invalid("session.settings");
        saved = { op };
        break;
      }
      case "connect": {
        const bind: J = { model: next.model, effort: textOf("effort"), profile: next.profile };
        if (Array.isArray(next.profiles) && next.profiles.length > 1) bind.profiles = next.profiles;
        // (Workers' own run always names its runtime: none may be kept yet; picked back to the connect's own, they
        // follow it again)
        if (o.worker || next.runtime !== v.value.runtime) bind.runtime = next.runtime;
        if (o.tier !== undefined) {
          // (a tier of its automatic run: this one alone, the station putting it on the run as it is then, so two pages
          // changing two tiers both stand; `medium`'s put above by the station)
          bind.runtime = next.runtime;
          const connect = arr(get(overview, "connects")).find((c) => get(c, "id") === o.id);
          const own = (o.worker ? get(connect, "workerBind") : null) ?? get(connect, "bind");
          const auto = get(own, "auto");
          if (!isObject(auto)) throw CoreError.invalid("connect.put");
          const run = { decisionModel: get(auto, "decisionModel"), tiers: { [o.tier]: bind } };
          const op = ops.request("connect.put", { station, id: o.id, input: o.worker ? { workerBind: { auto: run } } : { bind: { auto: run } } });
          if (op === null) throw CoreError.invalid("connect.put");
          saved = { op };
          break;
        }
        const follows = o.worker ? this.#now(station, { kind: "connect", id: o.id, worker: false }) : undefined;
        const input = !o.worker ? { bind } : follows !== undefined && sameRun(next, follows[1]) ? { workerBind: null } : { workerBind: bind };
        const op = ops.request("connect.put", { station, id: o.id, input });
        if (op === null) throw CoreError.invalid("connect.put");
        saved = { op };
        break;
      }
    }
    // (one asked of the station: what was picked shown until it is answered, the panel open as it is; dropped if it
    // fails, `unsaved`)
    if ("done" in saved) this.#drafts.delete(key);
    else this.#saving.set(key, (this.#saving.get(key) ?? 0) + 1);
    this.#changed();
    if (speedFallback) {
      const notice = t("core-logic.choose.speed.ultrafast_changed");
      if ("done" in saved) saved.done = { ...saved.done, notice };
      else saved.notice = notice;
    }
    return saved;
  }

  /// A pick asked of the station that failed: the panel back to what it runs on.
  unsaved(station: string, oName: string): void {
    const key = topicKey({ topic: "pick", station, of: oName });
    if ((this.#saving.get(key) ?? 0) > 1) return;
    this.#drafts.delete(key);
    // (what was set by hand as it was before what failed)
    const was = this.#handWas.get(key);
    if (was !== undefined) {
      if (was === null) this.#hand.delete(key);
      else this.#hand.set(key, was);
      this.#handWas.delete(key);
    }
    this.#changed();
  }

  settled(station: string, oName: string): void {
    const key = topicKey({ topic: "pick", station, of: oName });
    const n = (this.#saving.get(key) ?? 0) - 1;
    if (n > 0) this.#saving.set(key, n);
    else this.#saving.delete(key);
  }

  /// `pick.repick`: a chat's account given back to the station and picked again now, as a new chat's would be (the
  /// account drafted in its panel gives way; its other picks stay drafted). The request, and what its answer says: the
  /// account picked, the one it was on or another.
  repick(station: string, oName: string): [ops.Request, (answer: J) => J] {
    const o = of(oName);
    const topic: Topic = { topic: "pick", station, of: oName };
    const view = this.#pick(topic, station, oName);
    if (view === undefined) throw CoreError.invalid(t("core-logic.choose.error.no_options_yet"));
    if ("err" in view) throw view.err;
    const v = view.ok as J;
    if (o.kind !== "session" || v.repick === null) throw CoreError.invalid(t("core-logic.choose.repick.none"));
    const subset = normProfiles(get(v.draft, "profiles"));
    const overview = this.#env.store.get({ topic: "overview", station });
    if (subset !== null && subset.length > 1 && overview !== undefined && get(overview, "accountSubsets") !== true) {
      throw CoreError.invalid(t("core-logic.choose.error.station_account_subsets"));
    }
    const repickParams: J =
      subset !== null && subset.length > 1
        ? { station, key: o.key, profiles: subset, repick: true }
        : { station, key: o.key, profile: null, repick: true };
    const op = ops.request("session.settings", repickParams);
    if (op === null) throw CoreError.invalid("session.settings");
    const agent = this.#env.agent(station, o.key);
    const was = get(get(agent, "account"), "id");
    const names = new Map(
      [...arr(get(agent, "profiles")), ...arr(v.accounts)].map((p) => [p.id, typeof p.name === "string" ? p.name : p.id]),
    );
    const draft = this.#drafts.get(topicKey(topic));
    if (draft !== undefined && subset === null) {
      if (v.value.profile === null && get(v.value, "profiles") === undefined) {
        delete draft.profile;
        delete draft.profiles;
      } else {
        draft.profile = null;
        draft.profiles = null;
      }
      this.#changed();
    }
    const said = (answer: J): J => {
      const id = text(get(answer, "profile"));
      // A station from before picking again: given back to it, nothing said.
      if (id === null) return { profile: null, said: null };
      return { profile: id, said: t(id === was ? "core-logic.choose.repick.same" : "core-logic.choose.repick.moved", { name: names.get(id) ?? id }) };
    };
    return [op, said];
  }

  /// `pick.borrow`: the station that has the picked model's account shares its profile with this one (its allow list
  /// with this station added), asked of that station; the copy comes here as any share does, and the model with it.
  /// What it answers besides: how the model was picked in the panel (`lent` keeps it once the share is taken).
  borrow(station: string, oName: string): { op: ops.Request; picks: J } {
    const view = this.#pick({ topic: "pick", station, of: oName }, station, oName);
    if (view === undefined) throw CoreError.invalid(t("core-logic.choose.error.no_options_yet"));
    if ("err" in view) throw view.err;
    const v = view.ok as J;
    const option = v.borrowOption;
    const b = get(option, "borrow");
    if (!isObject(b) || v.borrow === null) throw CoreError.invalid(t("core-logic.choose.borrow.nothing"));
    if (v.borrow.allowed !== true) throw CoreError.invalid(v.borrow.why ?? t("core-logic.choose.borrow.managers"));
    const allow = [...new Set([...arr(b.allow), stationId(station)])];
    // The overview only names stations visible in this workspace. When the profile is already shared, ask the host to
    // change this station alone so it retains the allowances hidden from this workspace. For a new share, send the
    // explicit allow list: `among` on an unshared profile could otherwise turn on sharing for every station.
    const sourceStation = text(b.station);
    if (sourceStation === null) throw CoreError.invalid(t("core-logic.choose.borrow.nothing"));
    const source = arr(get(this.#profiledOverview(sourceStation), "profiles")).find((p) => get(p, "id") === b.profile);
    const shared = typeof get(get(source, "share"), "id") === "string";
    const op = ops.request("profile.share", { station: b.station, id: b.profile, on: true, allow, ...(shared ? { among: [stationId(station)] } : {}) });
    if (op === null) throw CoreError.invalid("profile.share");
    // (its account not named: the copy that comes here is its own profile, run by what the model runs on here)
    const d = v.draft;
    const picks: J = { model: option.model, runtime: get(d, "runtime") ?? null, effort: get(d, "effort") ?? null, fast: get(d, "fast") ?? null, context: get(d, "context") ?? null };
    return { op, picks };
  }

  /// A borrowing asked from control `oName`'s panel taken by the station that lends it: the model picked there is that
  /// control's from now (`#lent`), saved as it comes to run here.
  lent(station: string, oName: string, picks: J): void {
    this.#lent.set(topicKey({ topic: "pick", station, of: oName }), { station, of: oName, picks });
    this.#changed();
  }

  /// Whether a model borrowed for a control of `station` waits to be saved (`#lent`).
  lentOn(station: string): boolean {
    for (const l of this.#lent.values()) if (l.station === station) return true;
    return false;
  }

  /// The model borrowed for a control of `station` (`#lent`) where it runs there now (its copy come): each saved as
  /// it was picked (`save`), what a save asks of the station given back to be run. One that cannot be saved any more
  /// (its control gone) is let go of.
  lentNow(station: string): { of: string; op: ops.Request }[] {
    const out: { of: string; op: ops.Request }[] = [];
    for (const [key, l] of [...this.#lent]) {
      if (l.station !== station || this.#lentWaits(station, l.of, l.picks.model)) continue;
      this.#lent.delete(key);
      try {
        const saved = this.save(station, l.of, l.picks);
        if ("op" in saved) out.push({ of: l.of, op: saved.op });
      } catch {
        // (its control gone, or the model no longer offered: what it runs on stays as it was)
      }
      this.#changed();
    }
    return out;
  }

  /// Whether model `m` borrowed for control `oName` of `station` is still on its way there: offered, only by another
  /// station. One the control no longer offers at all waits no more.
  #lentWaits(station: string, oName: string, m: J): boolean {
    const now = this.#now(station, of(oName));
    if (now === undefined) return true;
    const [own, value, , fixed] = now;
    const option = optionOf(this.#withWorkspace(station, own, fixed && typeof value.runtime === "string" ? value.runtime : null), text(m));
    return option !== undefined && option.availability === "borrowable";
  }

  /// The model borrowed for control `oName` of `station` while it is on its way there (`#lent`); none otherwise.
  #lentFor(station: string, oName: string): J {
    const l = this.#lent.get(topicKey({ topic: "pick", station, of: oName }));
    return l !== undefined && this.#lentWaits(station, oName, l.picks.model) ? l.picks : undefined;
  }

  /// What a connect being added will run on.
  adding(station: string, form: string): J {
    return this.#adding.get(`${station}\u0001${form}`);
  }
}

export { Effect };

/// How busy a station row is (shared/station-busy.ts): its agents running and its CPU meter (present.ts `host`: CPU busy,
/// or its load per core where an older station tells no busy), as its row shows them.
function busyOf(s: J): Busy {
  const running = get(get(get(s, "overview"), "counts"), "running");
  const cpu = arr(get(get(s, "host"), "meters")).find((m: J) => get(m, "short") === "CPU");
  const percent = get(cpu, "percent");
  return { agents: typeof running === "number" ? running : 0, cpu: typeof percent === "number" ? percent / 100 : null };
}
