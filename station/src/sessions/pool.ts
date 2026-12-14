// The account pool: which of a station's profiles a session runs on. Only profiles with the
// chosen model (one they run) qualify; of those, one whose check says it cannot sign in or was rejected, or whose allowance is
// used up, is passed over. Accounts paid for already (subscriptions, memberships) go first: one billed per use (an API
// key, a gateway) runs a session only when none of them can, and its sessions move back before the next turn as soon as
// one can again. Of the rest: one whose short window (5 hours) is nearly full goes last. The others share the
// sessions by weight, each new one going where (sessions + 1) ÷ weight is least: the weight is how fast a profile has
// to spend not to lose any of its long window (a week; left × window length ÷ time to refill), times what is left of
// its short one. So what would be lost is spent first without all sessions crowding onto one account and running its
// five hours out together (2026-10-19: a dozen sessions moved from one account to the next, emptying each in turn).
// Even, the one picked least recently. A session keeps its profile while it is usable (on another it starts afresh and
// reads back what it needs: afresh.ts); a nearly full one alone never moves it (sessions bounced between accounts each
// time one filled and another cleared), one at its session cap waits (sessions/accounts.ts `runOn`).
// Also the reasoning levels a model offers, which the pool's accounts decide.
import { agyBaseModel } from "../agents/agy.ts";
import { splitDevinFusion } from "../agents/devin.ts";
import { type Profile, refusesModel, runs, sameModel } from "./config.ts";
import { billedPerUse, servedBy } from "../agents/profiles.ts";
import { COMPACTED_FROM } from "../store/rows.ts";

type Json = any;

/// How a profile is doing: its last check and allowance (camelCase JSON), the
/// account whose allowance it uses when known, and whether a turn ran into that allowance since it was last read.
export type ProfileHealth = { check?: Json | null; quota?: Json | null; account?: string | null; spent?: boolean; hostUnreachable?: boolean };

export type PoolSignals = {
  health(id: string): ProfileHealth;
  /// New chats only. An alternative must be able to take this model and runtime now.
  preferSpare?(profile: Profile, first: Profile): boolean;
  /// Sessions with a live process on this profile (running + warm).
  load(id: string): number;
  /// Sessions actively running a turn on this profile (processState === "running"); falls back to `load` when omitted.
  active?(id: string): number;
  /// When the pool last chose this profile (0 if never).
  lastPicked(id: string): number;
  /// Now, in milliseconds (allowances refill at times in milliseconds).
  now(): number;
  /// Configured concurrency cap for this profile's underlying account; absent/null: unlimited.
  maxSessions?(id: string): number | null | undefined;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/// Maximum pace weight for a subscription profile with a configured session concurrency cap.
export const CAPPED_ACCOUNT_MAX_PACE = 1;
/// A short window this full puts its profile last for new sessions and for sessions coming back from an API key (one
/// sent there would soon run into it); sessions already on it stay.
const CROWDED_PERCENT = 80;
/// Usage at or above this percent leaves too little headroom (< 5%) to clear a post-rate-limit cooldown on a quota
/// poll or to pull a session back off a billed-per-use fallback onto a nearly spent subscription.
export const NEAR_EXHAUSTED_PERCENT = 96;
/// What a session moved off its account must find left of another's tightest window, shared with the sessions already
/// there (it among them): less, and moving there loses its context for a few turns before both run into that limit
/// together, so it stays and waits for its own refill instead (2026-12-11: a chat moved onto an account with 5% left
/// that another chat was running on).
export const MOVE_LEAST_LEFT_PERCENT = 5;
/// The least weight: a profile with nothing to lose still takes a session when every other is busier.
const MIN_WEIGHT = 0.01;

/// Priority rank of an API key profile (smaller integer = higher priority; unset ranks after prioritized keys).
export function apiKeyPriority(profile: Profile): number {
  return typeof profile.priority === "number" && Number.isInteger(profile.priority) && profile.priority >= 0
    ? profile.priority
    : Number.POSITIVE_INFINITY;
}

/// Whether a subscription profile has a configured concurrency cap and has reached it.
export function isSessionCapped(profile: Profile, cap: number | null | undefined, activeCount: number): boolean {
  if (billedPerUse(profile)) return false;
  return typeof cap === "number" && Number.isInteger(cap) && cap > 0 && activeCount >= cap;
}

export const windowsOf = (quota: Json | null | undefined): Json[] => (quota && quota.state === "ok" && Array.isArray(quota.windows) ? quota.windows : []);

/// A profile's windows, with `now` one whose refill is due (an allowance read before it) as empty.
const freshWindows = (quota: Json | null | undefined, now?: number): Json[] =>
  windowsOf(quota).map((w) => (now !== undefined && typeof w.resetsAt === "number" && w.resetsAt <= now ? { ...w, usedPercent: 0 } : w));

/// How much of its tightest window a profile has used, 0–100; unknown counts as half. With `now`, a window whose
/// refill is due (an allowance read before it) counts as empty.
function used(quota: Json | null | undefined, now?: number): number {
  const windows = freshWindows(quota, now);
  if (windows.length > 0) return windows.reduce((max: number, w: Json) => Math.max(max, Number(w.usedPercent)), -Number.MAX_VALUE);
  return 50;
}

/// How a profile's allowance ranks: whether its short windows are nearly full; how fast it has to be spent not to lose
/// any (1: evenly over the window; a window of unknown length or refill counts as what it has left, evenly); and its
/// share of the sessions (`weight`: the pace, times what its short windows have left when it has a long one).
export type Urgency = { crowded: boolean; pace: number; weight: number };

/// The long windows (over a day) are what can be lost: the short ones refill again and again inside them, and only
/// keep a profile from taking more now. A profile with no long window is weighed by the ones it has. Of several, the
/// slowest counts: the others cannot be spent faster than it lets. A long window refilling within a day counts as a
/// day away: what is left of it can only be spent five hours at a time, so a few minutes to go does not make it take
/// every session. A window whose refill is due counts as refilled (2026-11-16: a five hours full before its refill kept
/// its account crowded until its allowance was read again).
export function urgency(quota: Json | null | undefined, now: number): Urgency {
  const windows = freshWindows(quota, now).filter((w) => typeof w.minutes === "number" && w.minutes > 0);
  const long = windows.filter((w) => w.minutes * 60_000 > DAY_MS);
  const short = windows.filter((w) => w.minutes * 60_000 <= DAY_MS);
  const crowded = long.length > 0 && short.some((w) => Number(w.usedPercent) >= CROWDED_PERCENT);
  // What the short windows leave of it now (with no long window they are what the pace is of).
  const room = long.length > 0 ? short.reduce((min, w) => Math.min(min, Math.max(0, 100 - Number(w.usedPercent)) / 100), 1) : 1;
  const weighted = (u: Omit<Urgency, "weight">): Urgency => ({ ...u, weight: Math.max(u.pace * room, MIN_WEIGHT) });
  const weighed = (long.length > 0 ? long : short).filter((w) => typeof w.resetsAt === "number");
  if (weighed.length === 0) return weighted({ crowded, pace: (100 - used(quota, now)) / 100 });
  const paces = weighed.map((w) => {
    const left = Math.max(0, 100 - Number(w.usedPercent)) / 100;
    const length = w.minutes * 60_000;
    // A refill already due (an allowance read before it): the whole window is ahead.
    const remaining = Math.min(length, Math.max(w.resetsAt - now, 0) || length);
    return (left * length) / (length > DAY_MS ? Math.max(remaining, DAY_MS) : remaining);
  });
  return weighted({ crowded, pace: Math.min(...paces) });
}

/// A context falling under half of what the call before sent (at least this much), on the same account and model, was
/// compacted (store/rows.ts, where the database keeps where it was: schema.ts USAGE_COMPACTIONS).
export { COMPACTED_FROM };
/// How near a session's context is to where its model is compacted (compactionPoints) to be about to be.
const NEAR_COMPACTION = 0.75;

type ContextCall = { turn: string | null; profile: string | null; model: string | null; context: number | null };

/// Whether a session loses little by going on afresh on another account, by its last main-thread calls (oldest first)
/// and where each model is compacted on this station: its runtime compacted its context in its last two turns (what
/// it carries on with is a summary already), or its context is three quarters of the way to that (it is about to be).
export function cheapToLeave(calls: ContextCall[], points: Map<string, number>): boolean {
  const last = calls.at(-1);
  if (!last) return false;
  const point = last.model === null ? undefined : points.get(last.model);
  if (point !== undefined && last.context !== null && last.context >= point * NEAR_COMPACTION) return true;
  const turns = [...new Set(calls.map((c) => c.turn))].slice(-2);
  return calls.some((c, i) => {
    const before = calls[i - 1];
    if (before === undefined || before.context === null || c.context === null) return false;
    return turns.includes(c.turn) && before.context >= COMPACTED_FROM && c.context * 2 < before.context && c.profile === before.profile && c.model === before.model;
  });
}

/// Whether a profile signs in: its login is not over, its key was not rejected, and the provider has not blocked it.
export function signsIn(health: ProfileHealth): boolean {
  const state = health.check?.state;
  return state !== "login" && state !== "failed" && health.quota?.state !== "blocked";
}

/// Whether a profile's last allowance check could not read its quota.
export function quotaUnavailable(health?: ProfileHealth): boolean {
  return health?.quota?.state === "unavailable";
}

/// Whether none of a profile's included windows is used up (counting windows past their refill time as empty).
export function withinWindows(quota: Json | null | undefined, now?: number): boolean {
  return used(quota, now) < 100;
}

/// Whether a profile's quota has meaningful headroom below the near-exhausted cliff (counting windows past their
/// refill time as empty; unknown / windowless quota counts as 50% and has headroom).
export function hasHeadroom(quota: Json | null | undefined, now?: number): boolean {
  return used(quota, now) < NEAR_EXHAUSTED_PERCENT;
}

/// Whether a subscription's quota is healthy enough to pull a session back off a billed-per-use fallback:
/// either it has meaningful headroom below NEAR_EXHAUSTED_PERCENT, or it has usable overage credits.
export function canReturnToPaid(quota: Json | null | undefined, now?: number): boolean {
  return hasHeadroom(quota, now) || overageCredits(quota);
}

/// Whether a subscription quota reports usable overage credits beyond its included windows (e.g. ChatGPT / Codex credits,
/// or a Copilot account's additional budget, but not Copilot's `remaining / entitlement` included-request counter).
export function overageCredits(quota: Json | null | undefined): boolean {
  if (quota?.state !== "ok") return false;
  const c = quota?.credits;
  if (c === null || typeof c !== "object" || c.hasCredits !== true) return false;
  if (c.unlimited === true || c.overage === true) return true;
  if (typeof c.balance !== "string" || c.balance.includes("/")) return false;
  const cleaned = c.balance.trim().replace(/^\$/, "");
  if (cleaned === "") return false;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0;
}

/// Whether a session moved off its account has room on one whose allowance reads `quota`, `load` other sessions running
/// there: what is left of its tightest window over them and it is at least MOVE_LEAST_LEFT_PERCENT. One with usable
/// overage credits, or no window known (an API key, an allowance not read), has.
export function roomToMove(quota: Json | null | undefined, load: number, now: number): boolean {
  if (overageCredits(quota) || freshWindows(quota, now).length === 0) return true;
  return (100 - used(quota, now)) / (Math.max(0, load) + 1) >= MOVE_LEAST_LEFT_PERCENT;
}

/// Whether a profile can run now: it signs in, its key was not rejected, either none of its windows is used up or it has
/// usable overage credits, and no turn ran into its allowance since. `now`: a used-up window whose refill is due by then
/// no longer counts (the allowance is read every few minutes: a session woken at the refill would find its account still full).
export function usable(health: ProfileHealth, now?: number): boolean {
  return !health.spent && signsIn(health) && (withinWindows(health.quota, now) || overageCredits(health.quota));
}

/// A chosen model needs the profile to run it; no model means the profile's own default (unless every model on the
/// profile is disabled).
export const serves = (profile: Profile, model: string | null | undefined): boolean =>
  model === null || model === undefined || model === "" ? !refusesModel(profile, null) && !namesNoModel(profile) : runs(profile, model);

/// A profile on a model server the station starts itself (Portato) that names no model: it has no default to run a
/// chat that names none on (the server answers only for a model it is asked by name).
const namesNoModel = (profile: Profile): boolean => servedBy(profile) !== undefined && (typeof profile.model !== "string" || profile.model === "");

/// Whether `profile` can serve `model` among `candidates`, including the `strict = false` fallback (a connect bound
/// before models were enabled). A profile that explicitly disabled `model` (or disabled every model when none was
/// chosen) never takes that fallback.
export const fitsModel = (candidates: readonly Profile[], profile: Profile, model: string | null | undefined): boolean =>
  profile.modelPolicy === "allowlist" ? serves(profile, model)
    : !refusesModel(profile, model) && (serves(profile, model) || !candidates.some((p) => serves(p, model)));

function shortRoom(quota: Json | null | undefined, now: number): number {
  const windows = freshWindows(quota, now).filter((w) => typeof w.minutes === "number" && w.minutes > 0);
  const long = windows.filter((w) => w.minutes * 60_000 > DAY_MS);
  if (long.length === 0) return 1;
  const short = windows.filter((w) => w.minutes * 60_000 <= DAY_MS);
  return short.reduce((min, w) => Math.min(min, Math.max(0, 100 - Number(w.usedPercent)) / 100), 1);
}

/// `strict` (a chat started by hand): a profile must run the model. Otherwise (a connect's binding, set up
/// before models were enabled) profiles with it enabled are preferred, and without any the bound ones still serve.
export const NO_MODEL_ENABLED = "no profile has any model enabled; enable a model on a profile first";

export function pickProfile(candidates: Profile[], model: string | null | undefined, signals: PoolSignals, strict: boolean): Profile {
  if (candidates.length === 0) throw new Error("no profile to run on");
  const rank = candidates.map((p) => [p, signals.health(p.id)] as const);
  let serving = rank.map((_, i) => i).filter((i) => serves(rank[i]![0], model));
  if (serving.length === 0) {
    const missing = () =>
      model !== null && model !== undefined && model !== ""
        ? `no profile has ${model} enabled; enable it on a profile first`
        : NO_MODEL_ENABLED;
    if (strict) throw new Error(missing());
    serving = rank.map((_, i) => i).filter((i) => rank[i]![0].modelPolicy !== "allowlist" && !refusesModel(rank[i]![0], model));
    if (serving.length === 0) throw new Error(missing());
  }
  const now = signals.now();
  const capOf = (p: Profile) => (signals.maxSessions ? signals.maxSessions(p.id) : p.maxConcurrentSessions);
  const activeOf = (id: string) => (signals.active ? signals.active(id) : signals.load(id));
  const fit = serving.filter((i) => usable(rank[i]![1], now));
  // What is paid for already is spent first, however full: one billed per use only when none of those can run now.
  const paid = fit.filter((i) => !billedPerUse(rank[i]![0]));
  // None can run now: prefer one that at least signs in, as Accounts.runOn does. Otherwise repick can choose an
  // unreachable profile for its stale headroom, only for runOn to move straight back to the spent account.
  const signedIn = serving.filter((i) => signsIn(rank[i]![1]));
  const reachable = (list: number[]) => list.filter((i) => rank[i]![1].hostUnreachable !== true);
  const healthy = (list: number[]) => list.filter((i) => !quotaUnavailable(rank[i]![1]) && rank[i]![1].hostUnreachable !== true);
  const uncapped = (list: number[]) => list.filter((i) => !isSessionCapped(rank[i]![0], capOf(rank[i]![0]), activeOf(rank[i]![0].id)));
  const paidHealthy = healthy(paid);
  const paidHealthyUncapped = uncapped(paidHealthy);
  const paidReachable = reachable(paid);
  const paidReachableUncapped = uncapped(paidReachable);
  const paidUncapped = uncapped(paid);
  const fitHealthy = healthy(fit);
  const fitReachable = reachable(fit);
  const signedInHealthy = healthy(signedIn);
  const signedInReachable = reachable(signedIn);
  // None signs in either: still one that runs its model, so the failure shows in the session. Within each tier, prefer
  // profiles whose host is reachable and whose quota read succeeded over degraded ones before falling back to a lower
  // tier, and prefer uncapped subscriptions (all legacy accounts + capped accounts below their active-session limit)
  // over capped ones.
  const pool =
    paidHealthyUncapped.length > 0 ? paidHealthyUncapped
    : paidReachableUncapped.length > 0 ? paidReachableUncapped
    : paidUncapped.length > 0 ? paidUncapped
    : paidHealthy.length > 0 ? paidHealthy
    : paidReachable.length > 0 ? paidReachable
    : paid.length > 0 ? paid
    : fitHealthy.length > 0 ? fitHealthy
    : fitReachable.length > 0 ? fitReachable
    : fit.length > 0 ? fit
    : signedInHealthy.length > 0 ? signedInHealthy
    : signedInReachable.length > 0 ? signedInReachable
    : signedIn.length > 0 ? signedIn
    : serving;
  const urgencies = new Map(
    pool.map((i) => {
      const p = rank[i]![0];
      const quota = rank[i]![1].quota;
      const u = urgency(quota, now);
      const cap = capOf(p);
      if (!billedPerUse(p) && typeof cap === "number" && Number.isInteger(cap) && cap > 0) {
        const pace = Math.min(u.pace, CAPPED_ACCOUNT_MAX_PACE);
        const room = shortRoom(quota, now);
        return [i, { ...u, pace, weight: Math.max(pace * room, MIN_WEIGHT) }] as const;
      }
      return [i, u] as const;
    }),
  );
  // Each profile's sessions over its weight, with the new one: the least is where it adds the least crowding.
  const share = (i: number) => (signals.load(rank[i]![0].id) + 1) / urgencies.get(i)!.weight;
  // A stable sort, as Rust's sort_by.
  // Among billed-per-use (API key) profiles, respect user-configured priority strictly before load/recency.
  pool.sort((a, b) => {
    const [pa, pb] = [rank[a]![0], rank[b]![0]];
    const [billedA, billedB] = [billedPerUse(pa), billedPerUse(pb)];
    if (billedA !== billedB) return Number(billedA) - Number(billedB);
    if (billedA && billedB) {
      const prioA = apiKeyPriority(pa);
      const prioB = apiKeyPriority(pb);
      if (prioA !== prioB) return prioA < prioB ? -1 : 1;
    }
    const [ua, ub] = [urgencies.get(a)!, urgencies.get(b)!];
    const [overA, overB] = [!withinWindows(rank[a]![1].quota, now), !withinWindows(rank[b]![1].quota, now)];
    return Number(overA) - Number(overB) || Number(ua.crowded) - Number(ub.crowded) || share(a) - share(b) || signals.lastPicked(pa.id) - signals.lastPicked(pb.id);
  });
  const first = rank[pool[0]!]![0];
  // Keep the last seat for returning chats only when the ordinary ranking has a healthy alternative. An
  // idle one-seat account must still take new work. Never change the ordering within either group.
  if (signals.preferSpare && pool === paidHealthyUncapped && lastSeat(capOf(first), activeOf(first.id))) {
    for (const i of pool) {
      const [p, health] = rank[i]!;
      if (!lastSeat(capOf(p), activeOf(p.id)) && !urgencies.get(i)!.crowded && serves(p, model ?? first.model) && signals.preferSpare(p, first) &&
          hasHeadroom(health.quota, now) && roomToMove(health.quota, signals.load(p.id), now)) return p;
    }
  }
  return first;
}

export function lastSeat(cap: number | null | undefined, active: number): boolean {
  return active > 0 && cap === active + 1;
}

// ── reasoning levels (client/core-ts/src/shapes/reasoning.ts) ──

/// Runtime-reported model capabilities: runtime → model → levels.
export type Catalog = Record<string, Record<string, string[]>>;

export function fallbackEfforts(runtime: string): string[] {
  if (runtime === "codex") return ["minimal", "low", "medium", "high", "xhigh"];
  // DeepSeek Harness's, as dsh.ts gives each route them.
  if (runtime === "dsh") return ["low", "medium", "high", "max"];
  // Grok Build's models offer these (grok.ts); a model's own list comes with it.
  if (runtime === "grok") return ["low", "medium", "high", "xhigh"];
  if (runtime === "codebuddy") return ["minimal", "low", "medium", "high", "xhigh", "max"];
  // Cursor's models say their effort in the model's own name (id[reasoning=…], agents/cursor.ts): none apart.
  if (runtime === "cursor" || runtime === "hermes" || runtime === "agy" || runtime === "kiro" || runtime === "fx" || runtime === "acp" || runtime === "mar") return [];
  // Devin's are its models' thinking levels (agents/devin.ts); a model's own list comes with it.
  if (runtime === "devin") return ["low", "medium", "high", "xhigh", "max"];
  // Pi's thinking levels (agents/pi.ts): it clamps one to what the model offers.
  return ["low", "medium", "high", "xhigh", "max"];
}

/// The levels a model's runtime reported (an empty list: none), null where it has reported none.
export function reportedEfforts(runtime: string, model: string | null | undefined, catalog: Catalog | null | undefined): string[] | null {
  const models = catalog?.[runtime];
  if (model === null || model === undefined || !models) return null;
  const base =
    runtime === "agy"
      ? agyBaseModel(model).model
      : runtime === "devin"
        ? (splitDevinFusion(model)?.lead ?? model)
        : model;
  const levels =
    models[model] ??
    models[base] ??
    Object.entries(models).find(([id]) => sameModel(id, model) || (base !== model && sameModel(id, base)))?.[1];
  return levels ? [...levels] : null;
}

/// The levels a model offers: as its runtime reported them, else the runtime's usual ones.
export function availableEfforts(runtime: string, model: string | null | undefined, catalog: Catalog | null | undefined): string[] {
  return reportedEfforts(runtime, model, catalog) ?? fallbackEfforts(runtime);
}

/// The levels every one of these offers.
export function commonEfforts(profiles: string[][], runtime: string): string[] {
  const [first, ...others] = profiles;
  if (!first) return availableEfforts(runtime, null, null);
  return first.filter((level) => others.every((o) => o.includes(level)));
}
