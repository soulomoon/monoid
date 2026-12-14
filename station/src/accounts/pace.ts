// GET /profiles/pace: each account's last PACE_HOURS hours as its Profile overview draws them (client/core-ts
// views/profiles-overview.ts): what its allowance said in each hour, and what its calls spent in each, as dollars at
// list prices by the window they count against (`scope`, as the allowance names its models' windows: Fable's, an
// Antigravity account's "gemini" and "3p"). Read of the two statistics kept at write (store/profile-hours.ts).
import { createHash } from "node:crypto";
import { HOUR_MS, PACE_HOURS, type CacheBucket, type HourWindow, type QuotaHour, type SpeedQuarter, type SpendHour } from "../store/profile-hours.ts";
import { cacheWritePrice, price } from "../read/usage.ts";
import type { QuotaWindowKind } from "./profiles.ts";

export type PaceQuota = { hour: number; at: number; windows: HourWindow[] };
export type PaceSpend = { hour: number; scope: string; weight: number };
/// What the calls of one model whose time is known took (ms) and wrote in an hour (`at` its index) or a quarter hour, of
/// the accounts shown together: Profile overview's 输出速度 (usage/speed).
export type PaceSpeed = { at: number; model: string; output: number; ms: number };
/// How well one model's main calls on one runtime read their prompts from the cache in an hour (`at` its index) or a
/// quarter hour, of the accounts shown together (store/usage-cache.ts): Profile overview's 模型缓存. `penaltyUsd`: what
/// the prefixes sent again cost past reading them from the cache, at the model's list prices (none: no price).
export type PaceCache = {
  at: number; model: string; runtime: string; totalIn: number; cacheRead: number; cont: number; drop: number; dropHot: number;
  dropTtl: number; dropSwitch: number; expTok: number; lostTok: number; penaltyUsd?: number;
};
export type PaceView = {
  nowAt: number; fromHour: number; profiles: Record<string, { quotas: PaceQuota[]; spend: PaceSpend[] }>;
  speedHours: PaceSpeed[]; speedQuarters: PaceSpeed[]; cacheHours: PaceCache[]; cacheQuarters: PaceCache[];
};

export type PaceHourWindowV2 = {
  label?: string;
  kind?: QuotaWindowKind;
  group?: string;
  scope: string | null;
  usedPercent: number;
  resetsAt: number | null;
  minutes: number | null;
};
export type PaceQuotaV2 = { hour: number; at: number; windows: PaceHourWindowV2[] };
export type PaceProfileV2 = { quotas: PaceQuotaV2[]; spend: PaceSpend[] };
export type PaceViewV2 = {
  rev: string;
  nowAt: number;
  fromHour: number;
  profiles: Record<string, PaceProfileV2>;
  speedHours: PaceSpeed[];
  speedQuarters: PaceSpeed[];
  cacheHours: PaceCache[];
  cacheQuarters: PaceCache[];
};
export type PaceUnchangedV2 = { unchanged: true; rev: string };
export type PaceDeltaV2 = {
  delta: true;
  base: string;
  rev: string;
  nowAt: number;
  fromHour: number;
  keep: string[];
  profiles: Record<string, PaceProfileV2>;
  speedHours?: PaceSpeed[];
  speedQuarters?: PaceSpeed[];
  cacheHours?: PaceCache[];
  cacheQuarters?: PaceCache[];
};
export type PaceResponseV2 = PaceViewV2 | PaceUnchangedV2 | PaceDeltaV2;

export type PaceWindowTuple = [number, number | null, number | null, string | null, ...((string | null)[])];
export type PaceQuotaTuple = [number, number, PaceWindowTuple[]];
export type PaceSpendTuple = [number, string, number];
export type PaceProfileTuple = [PaceQuotaTuple[], PaceSpendTuple[]];
export type PaceSpeedTuple = [number, string, number, number];
export type PaceCacheTuple =
  | [number, string, string, number, number, number, number, number, number, number, number, number]
  | [number, string, string, number, number, number, number, number, number, number, number, number, number];
export type PaceCompactLogical = {
  fromHour: number;
  profiles: Record<string, PaceProfileTuple>;
  speedHours: PaceSpeedTuple[];
  speedQuarters: PaceSpeedTuple[];
  cacheHours: PaceCacheTuple[];
  cacheQuarters: PaceCacheTuple[];
};
export type PaceCompactFull = {
  compact: 1;
  rev: string;
  nowAt: number;
} & PaceCompactLogical;
export type PaceCompactTail = {
  compact: 1;
  tail: true;
  rev: string;
  nowAt: number;
  fromHour: number;
  sinceHour: number;
  sinceQuarter: number;
  prefix: string;
  profiles: Record<string, PaceProfileTuple>;
  speedHours: PaceSpeedTuple[];
  speedQuarters: PaceSpeedTuple[];
  cacheHours: PaceCacheTuple[];
  cacheQuarters: PaceCacheTuple[];
};

const cmpCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const QUARTER_MS = 900_000;
const HEX16_RE = /^[0-9a-f]{16}$/;

export function encodePaceWindowTuple(w: PaceHourWindowV2): PaceWindowTuple {
  const base: PaceWindowTuple = [w.usedPercent, w.resetsAt, w.minutes, w.scope];
  if (w.group !== undefined) {
    base.push(w.label ?? null, w.kind ?? null, w.group);
  } else if (w.kind !== undefined) {
    base.push(w.label ?? null, w.kind);
  } else if (w.label !== undefined) {
    base.push(w.label);
  }
  return base;
}

export function encodePaceCompact(v2: PaceViewV2): PaceCompactLogical {
  const profiles: Record<string, PaceProfileTuple> = {};
  const ids = Object.keys(v2.profiles).sort(cmpCodeUnit);
  for (const id of ids) {
    const p = v2.profiles[id]!;
    if (p.quotas.length === 0 && p.spend.length === 0) continue;
    const quotas = [...p.quotas]
      .sort((a, b) => a.hour - b.hour)
      .map((q): PaceQuotaTuple => [q.hour, q.at, q.windows.map(encodePaceWindowTuple)]);
    const spend = [...p.spend]
      .sort((a, b) => a.hour - b.hour || cmpCodeUnit(a.scope, b.scope))
      .map((s): PaceSpendTuple => [s.hour, s.scope, round6(s.weight)]);
    profiles[id] = [quotas, spend];
  }
  const speedHours = [...v2.speedHours]
    .sort((a, b) => a.at - b.at || cmpCodeUnit(a.model, b.model))
    .map((s): PaceSpeedTuple => [s.at, s.model, s.output, s.ms]);
  const speedQuarters = [...v2.speedQuarters]
    .sort((a, b) => a.at - b.at || cmpCodeUnit(a.model, b.model))
    .map((s): PaceSpeedTuple => [s.at, s.model, s.output, s.ms]);
  const encodeCache = (rows: readonly PaceCache[]): PaceCacheTuple[] =>
    [...rows]
      .sort((a, b) => a.at - b.at || cmpCodeUnit(a.runtime, b.runtime) || cmpCodeUnit(a.model, b.model))
      .map((c): PaceCacheTuple =>
        c.penaltyUsd !== undefined
          ? [c.at, c.model, c.runtime, c.totalIn, c.cacheRead, c.cont, c.drop, c.dropHot, c.dropTtl, c.dropSwitch, c.expTok, c.lostTok, round6(c.penaltyUsd)]
          : [c.at, c.model, c.runtime, c.totalIn, c.cacheRead, c.cont, c.drop, c.dropHot, c.dropTtl, c.dropSwitch, c.expTok, c.lostTok],
      );
  return {
    fromHour: v2.fromHour,
    profiles,
    speedHours,
    speedQuarters,
    cacheHours: encodeCache(v2.cacheHours),
    cacheQuarters: encodeCache(v2.cacheQuarters),
  };
}

export function paceLogicalCompactJson(compact: PaceCompactLogical): string {
  return JSON.stringify(compact);
}

export function paceCompactFull(compact: PaceCompactLogical, rev: string, nowAt: number): PaceCompactFull {
  return {
    compact: 1,
    rev,
    nowAt,
    fromHour: compact.fromHour,
    profiles: compact.profiles,
    speedHours: compact.speedHours,
    speedQuarters: compact.speedQuarters,
    cacheHours: compact.cacheHours,
    cacheQuarters: compact.cacheQuarters,
  };
}

export function pacePrefixSha(compact: PaceCompactLogical, fromHour: number, sinceHour: number, sinceQuarter: number): string {
  const currentFromQuarter = (fromHour + 184) * 4;
  const ids = Object.keys(compact.profiles);
  const profiles: Record<string, PaceProfileTuple> = {};
  for (const id of ids) {
    const [quotas, spend] = compact.profiles[id]!;
    const qIn = quotas.filter((q) => q[0] >= fromHour && q[0] < sinceHour);
    const sIn = spend.filter((s) => s[0] >= fromHour && s[0] < sinceHour);
    if (qIn.length > 0 || sIn.length > 0) profiles[id] = [qIn, sIn];
  }
  const speedHours = compact.speedHours.filter((r) => r[0] >= fromHour && r[0] < sinceHour);
  const speedQuarters = compact.speedQuarters.filter((r) => r[0] >= currentFromQuarter && r[0] < sinceQuarter);
  const cacheHours = compact.cacheHours.filter((r) => r[0] >= fromHour && r[0] < sinceHour);
  const cacheQuarters = compact.cacheQuarters.filter((r) => r[0] >= currentFromQuarter && r[0] < sinceQuarter);
  return createHash("sha256")
    .update(JSON.stringify({ fromHour, sinceHour, sinceQuarter, ids, profiles, speedHours, speedQuarters, cacheHours, cacheQuarters }))
    .digest("hex")
    .slice(0, 16);
}

export function slicePaceTail(
  compact: PaceCompactLogical,
  rev: string,
  nowAt: number,
  reqFromHour: number,
  sinceHour: number,
  sinceQuarter: number,
  prefix: string,
): PaceCompactTail | null {
  if (reqFromHour !== compact.fromHour) return null;
  if (!HEX16_RE.test(prefix)) return null;
  const nowHour = Math.floor(nowAt / HOUR_MS);
  const nowQuarter = Math.floor(nowAt / QUARTER_MS);
  const currentFromQuarter = (compact.fromHour + 184) * 4;
  if (sinceHour < compact.fromHour || sinceHour > nowHour) return null;
  if (sinceQuarter < currentFromQuarter || sinceQuarter > nowQuarter) return null;
  if (pacePrefixSha(compact, compact.fromHour, sinceHour, sinceQuarter) !== prefix) return null;
  const profiles: Record<string, PaceProfileTuple> = {};
  for (const [id, [quotas, spend]] of Object.entries(compact.profiles)) {
    const qGe = quotas.filter((q) => q[0] >= sinceHour);
    const sGe = spend.filter((s) => s[0] >= sinceHour);
    if (qGe.length > 0 || sGe.length > 0) profiles[id] = [qGe, sGe];
  }
  return {
    compact: 1,
    tail: true,
    rev,
    nowAt,
    fromHour: compact.fromHour,
    sinceHour,
    sinceQuarter,
    prefix,
    profiles,
    speedHours: compact.speedHours.filter((r) => r[0] >= sinceHour),
    speedQuarters: compact.speedQuarters.filter((r) => r[0] >= sinceQuarter),
    cacheHours: compact.cacheHours.filter((r) => r[0] >= sinceHour),
    cacheQuarters: compact.cacheQuarters.filter((r) => r[0] >= sinceQuarter),
  };
}

export function compactWindow(w: HourWindow): PaceHourWindowV2 {
  const omitLabel =
    w.minutes !== null &&
    ((typeof w.scope === "string" && w.scope.trim() !== "") ||
      (typeof w.label === "string" && !w.label.includes(" · ")));
  // (what it is and whose, only where its hour kept them: a window of an hour from before stays as it was)
  const told = { ...(w.kind !== undefined ? { kind: w.kind } : {}), ...(w.group !== undefined ? { group: w.group } : {}) };
  return omitLabel
    ? { ...told, scope: w.scope, usedPercent: w.usedPercent, resetsAt: w.resetsAt, minutes: w.minutes }
    : { label: w.label, ...told, scope: w.scope, usedPercent: w.usedPercent, resetsAt: w.resetsAt, minutes: w.minutes };
}

export function paceViewV2(v1: PaceView, rev: string): PaceViewV2 {
  const profiles: Record<string, PaceProfileV2> = {};
  for (const [id, p] of Object.entries(v1.profiles)) {
    profiles[id] = {
      quotas: p.quotas.map((q) => ({ hour: q.hour, at: q.at, windows: q.windows.map(compactWindow) })),
      spend: p.spend,
    };
  }
  return {
    rev,
    nowAt: v1.nowAt,
    fromHour: v1.fromHour,
    profiles,
    speedHours: v1.speedHours,
    speedQuarters: v1.speedQuarters,
    cacheHours: v1.cacheHours,
    cacheQuarters: v1.cacheQuarters,
  };
}

function sha16(v: unknown): string {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
}

export type PaceHashes = {
  profileHashes: Map<string, string>; speedHoursHash: string; speedQuartersHash: string; cacheHoursHash: string; cacheQuartersHash: string;
};

export function hashPaceV2(v2: PaceViewV2): PaceHashes {
  const profileHashes = new Map<string, string>();
  for (const [id, p] of Object.entries(v2.profiles)) {
    profileHashes.set(id, sha16(p));
  }
  return {
    profileHashes,
    speedHoursHash: sha16(v2.speedHours),
    speedQuartersHash: sha16(v2.speedQuarters),
    cacheHoursHash: sha16(v2.cacheHours),
    cacheQuartersHash: sha16(v2.cacheQuarters),
  };
}

export function sameQuotaHours(a: readonly QuotaHour[], b: readonly QuotaHour[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.profile !== y.profile || x.hour !== y.hour || x.at !== y.at || x.windows.length !== y.windows.length) return false;
    for (let j = 0; j < x.windows.length; j++) {
      const wx = x.windows[j]!;
      const wy = y.windows[j]!;
      if (
        wx.label !== wy.label || wx.kind !== wy.kind || wx.group !== wy.group || wx.scope !== wy.scope ||
        wx.usedPercent !== wy.usedPercent || wx.resetsAt !== wy.resetsAt || wx.minutes !== wy.minutes
      ) return false;
    }
  }
  return true;
}

export function sameSpendHours(a: readonly SpendHour[], b: readonly SpendHour[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.hour !== y.hour ||
      x.profile !== y.profile ||
      x.runtime !== y.runtime ||
      x.model !== y.model ||
      x.fast !== y.fast ||
      x.calls !== y.calls ||
      x.input !== y.input ||
      x.cacheRead !== y.cacheRead ||
      x.cacheWrite !== y.cacheWrite ||
      x.cacheWriteLong !== y.cacheWriteLong ||
      x.output !== y.output ||
      (x.genMs ?? 0) !== (y.genMs ?? 0) ||
      (x.genOutput ?? 0) !== (y.genOutput ?? 0)
    ) return false;
  }
  return true;
}

export function sameSpeedQuarters(a: readonly SpeedQuarter[], b: readonly SpeedQuarter[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.quarter !== y.quarter || x.profile !== y.profile || x.model !== y.model || x.genMs !== y.genMs || x.genOutput !== y.genOutput) return false;
  }
  return true;
}

/// The calls' times of the profiles `shown` keeps, added up by `at` and model, in their order.
function speedOf(rows: { at: number; profile: string; model: string | null; genMs: number; genOutput: number }[], shown: (profile: string) => boolean): PaceSpeed[] {
  const by = new Map<string, PaceSpeed>();
  for (const r of rows) {
    if (!shown(r.profile) || r.model === null || r.model === "" || !(r.genMs > 0)) continue;
    const key = `${r.at}\u0000${r.model}`;
    const was = by.get(key);
    if (was !== undefined) { was.output += r.genOutput; was.ms += r.genMs; }
    else by.set(key, { at: r.at, model: r.model, output: r.genOutput, ms: r.genMs });
  }
  return [...by.values()].sort((a, b) => a.at - b.at || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

export function sameCacheBuckets(a: readonly CacheBucket[], b: readonly CacheBucket[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    for (const k of Object.keys(x) as (keyof CacheBucket)[]) if (x[k] !== y[k]) return false;
  }
  return true;
}

/// What a prefix sent again cost past reading it from the cache, dollars: at what the call wrote it as (an hour's
/// write 2× input, five minutes' the model's cache write, else input) less a cache read; fast mode doubles it. None for a
/// model with no list price.
export function cachePenalty(model: string, b: { lost1h: number; lost5m: number; lostIn: number; fast: boolean }): number | null {
  const p = price(model);
  if (p === null) return null;
  const over = (paid: number) => Math.max(0, paid - p.cacheRead);
  const dollars = (b.lost1h * over(p.input * 2.0) + b.lost5m * over(cacheWritePrice(p)) + b.lostIn * over(p.input)) / 1e6;
  return dollars * (b.fast ? 2 : 1);
}

/// The workspaces whose calls a viewer's cache statistic takes (usage-15m.ts UsageViewer: their workspace's, and the
/// home one's, '', where it is theirs); every one for the station itself.
export function cacheSees(viewer: { workspace: string; home?: boolean } | undefined): (scope: string) => boolean {
  if (viewer === undefined) return () => true;
  return viewer.home !== false ? (scope) => scope === viewer.workspace || scope === "" : (scope) => scope === viewer.workspace;
}

/// The cache statistic of the profiles `shown` keeps, of the workspaces `sees` takes (an account shared between
/// workspaces says to each only its own calls), added up by `at`, runtime and model, in that order.
function cacheOf(rows: readonly CacheBucket[], shown: (profile: string) => boolean, sees: (scope: string) => boolean): PaceCache[] {
  const by = new Map<string, PaceCache & { priced: boolean }>();
  for (const r of rows) {
    if (!shown(r.profile) || !sees(r.scope) || r.model === "") continue;
    const key = `${r.at}\u0000${r.runtime}\u0000${r.model}`;
    let c = by.get(key);
    if (c === undefined) {
      by.set(key, c = { at: r.at, model: r.model, runtime: r.runtime, totalIn: 0, cacheRead: 0, cont: 0, drop: 0, dropHot: 0, dropTtl: 0,
        dropSwitch: 0, expTok: 0, lostTok: 0, penaltyUsd: 0, priced: true });
    }
    c.totalIn += r.totalIn; c.cacheRead += r.cacheRead; c.cont += r.cont; c.drop += r.drop; c.dropHot += r.dropHot;
    c.dropTtl += r.dropTtl; c.dropSwitch += r.dropSwitch; c.expTok += r.expTok; c.lostTok += r.lostTok;
    const pen = cachePenalty(r.model, r);
    if (pen === null) c.priced = false;
    else c.penaltyUsd! += pen;
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...by.values()].sort((a, b) => a.at - b.at || cmp(a.runtime, b.runtime) || cmp(a.model, b.model)).map(({ priced, penaltyUsd, ...c }) =>
    (priced ? { ...c, penaltyUsd: Math.round(penaltyUsd! * 1e6) / 1e6 } : c));
}

/// What an hour of one model's calls weighs: what they would cost at its list price, or for a model with none, what
/// they would at a middling one (input $1, cache read 0.1×, a cache write 1.25×, output $5 a million).
export function spendWeight(s: SpendHour): number {
  const p = (s.model === null ? null : price(s.model)) ?? { input: 1, output: 5, cacheRead: 0.1 };
  const dollars = (s.input * p.input + s.cacheWrite * cacheWritePrice(p) + s.cacheWriteLong * p.input * 2.0 + s.cacheRead * p.cacheRead + s.output * p.output) / 1e6;
  return Math.max(0, dollars * (s.fast ? 2 : 1));
}

/// The windows an hour of a runtime's model counts against ("" the account's own), by the `scope` the allowance gives
/// them (accounts/agy-quota.ts `groupMeta`): a Fable (Mythos) model's against its own week and the account's; on an
/// Antigravity account a Gemini (or Gemma) model's against "gemini", Argon's its own week too, and every other model
/// (Claude, GPT) against "3p": agy-quota.ts `agyScopeForModel`'s rule, written again here so that this stays free of
/// what that file imports (test/profile-quota-hours.test.ts holds the two to one answer).
export function spendScopes(runtime: string, model: string | null): string[] {
  const raw = (model ?? "").trim().toLowerCase();
  // (the model's bare name: no provider path, no variant in brackets, no version after "@", no vendor prefix)
  const bare = (raw.split("[")[0]?.split("/").pop() ?? "").split("@")[0]!.replace(/^(?:[a-z]+\.)+/, "");
  if (runtime === "claude" && (bare.includes("fable") || bare.includes("mythos"))) return ["Fable", ""];
  if (runtime === "agy") {
    if (bare === "" || bare.startsWith("gemini") || bare.startsWith("gemma")) {
      return bare.includes("argon") ? ["gemini", "Argon"] : ["gemini"];
    }
    return ["3p"];
  }
  return [""];
}

/// The view of what the store read, for the profiles `shown` keeps (the viewer's workspace's).
export function paceView(nowAt: number, read: { quotas: { profile: string; hour: number; at: number; windows: HourWindow[] }[]; spend: SpendHour[]; speed?: SpeedQuarter[];
  cacheHours?: CacheBucket[]; cacheQuarters?: CacheBucket[] },
  shown: (profile: string) => boolean, sees: (scope: string) => boolean = () => true): PaceView {
  const nowHour = Math.floor(nowAt / HOUR_MS);
  const profiles: PaceView["profiles"] = {};
  const of = (p: string) => (profiles[p] ??= { quotas: [], spend: [] });
  for (const q of read.quotas) if (shown(q.profile)) of(q.profile).quotas.push({ hour: q.hour, at: q.at, windows: q.windows });
  const spent = new Map<string, Map<string, number>>();
  for (const s of read.spend) {
    if (!shown(s.profile)) continue;
    const w = spendWeight(s);
    if (w <= 0) continue;
    const byKey = spent.get(s.profile) ?? new Map<string, number>();
    spent.set(s.profile, byKey);
    for (const scope of spendScopes(s.runtime, s.model)) {
      const key = `${s.hour}\u0000${scope}`;
      byKey.set(key, (byKey.get(key) ?? 0) + w);
    }
  }
  for (const [profile, byKey] of spent) {
    const list = of(profile).spend;
    for (const [key, weight] of byKey) {
      const [hour, scope] = key.split("\u0000") as [string, string];
      list.push({ hour: Number(hour), scope, weight: Math.round(weight * 1e6) / 1e6 });
    }
    list.sort((a, b) => a.hour - b.hour || (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0));
  }
  const speedHours = speedOf(read.spend.map((s) => ({ at: s.hour, profile: s.profile, model: s.model, genMs: s.genMs ?? 0, genOutput: s.genOutput ?? 0 })), shown);
  const speedQuarters = speedOf((read.speed ?? []).map((s) => ({ at: s.quarter, profile: s.profile, model: s.model, genMs: s.genMs, genOutput: s.genOutput })), shown);
  return { nowAt, fromHour: nowHour - PACE_HOURS, profiles, speedHours, speedQuarters,
    cacheHours: cacheOf(read.cacheHours ?? [], shown, sees), cacheQuarters: cacheOf(read.cacheQuarters ?? [], shown, sees) };
}
