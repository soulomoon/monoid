import { ultrafastModel, type ModelSpeed } from "../../../client/core-ts/src/model-speed.ts";
// Which account a session runs on (spend, pick, health_of, model_efforts, configure): the
// pool's choice among the station's profiles, kept while usable, moved off one whose allowance ran out, and changed by
// hand (profile, model, effort, fast). How profiles are doing comes from outside (the accounts module's checks and
// allowances: `setHealth`); which ran into their allowance lately is kept here.
import type { Clock } from "effect";
import { log } from "../ops/log.ts";
import { tr, type Lang, stationLang } from "../ops/i18n.ts";
import { code, type NoticeCode, render } from "../ops/notice-code.ts";
import { CONTEXT_RUNTIMES, checkContext } from "./context-cap.ts";
import type { Store } from "../store/store.ts";
import type { SessionRow } from "../store/rows.ts";
import { type HubConfig, noProfileHere, type Profile, refusesModel, runs, runtimeNamed, runtimeTitle, sameModel, spelling } from "./config.ts";
import { modelKey } from "../read/usage.ts";
import { apiKeyPriority, availableEfforts, canReturnToPaid, cheapToLeave, commonEfforts, fitsModel, hasHeadroom, isSessionCapped, overageCredits, type ProfileHealth, pickProfile, quotaUnavailable, reportedEfforts, serves, signsIn, urgency, usable, windowsOf, withinWindows } from "./pool.ts";
import { agyScopeForModel } from "../accounts/agy-quota.ts";
import { accountRestricted, isCreditFailure, type RuntimeKind } from "../agents/runtime.ts";
import { accessKind, billedPerUse, FAST_RUNTIMES } from "../agents/profiles.ts";

/// How long a profile a turn ran into the allowance of is passed over when its allowance is not read again.
const SPENT_FOR_MS = 60 * 60 * 1000;
/// How long a `(profile, model)` pair that reported `model_unsupported` is passed over while background model-list
/// refresh converges (cleared immediately once a newer check completes or a turn on it succeeds).
export const MODEL_UNSUPPORTED_FOR_MS = 10 * 60 * 1000;
/// Hard upper bound on distinct profiles tried for `model_unsupported` within a single turn.
export const MODEL_UNSUPPORTED_TRIED_MOST = 16;
/// Grace retry delays (seconds) before failing over an API key on HTTP 402 / insufficient credits, so transient
/// provider glitches or in-progress credit top-ups (e.g. OpenRouter auto-recharge) recover without switching keys.
export const CREDIT_RETRY_DELAYS_S = [15, 30] as const;
/// Minimum spacing between distinct credit-failure strikes so concurrent sessions hitting one brief blip do not
/// immediately exhaust the retry budget.
export const CREDIT_STRIKE_MIN_GAP_MS = 10_000;
/// Window within which consecutive credit-failure strikes accumulate; older strikes expire cleanly.
export const CREDIT_STRIKE_WINDOW_MS = 5 * 60 * 1000;
/// How long an API key confirmed out of credits is cooled down before being tried again automatically.
export const CREDIT_COOLDOWN_MS = 15 * 60 * 1000;
/// How long a profile is passed over for a runtime whose processes on it kept missing the station's tools (FB-66), unless
/// a turn there reaches them first (`toolsReached`).
export const TOOLS_OUT_FOR_MS = 60 * 60 * 1000;
/// How many of a runtime's profiles missing the station's tools in that while pass the runtime itself over: the cause is
/// then the runtime on this station (its CLI, what it is given to load), not one profile's home.
const TOOLS_OUT_RUNTIME = 2;
/// Where models are compacted is learnt from the calls of this long, and learnt again this often.
const COMPACTIONS_OVER_MS = 7 * 24 * 60 * 60 * 1000;
const COMPACTIONS_EVERY_MS = 60 * 60 * 1000;
/// How many of a session's last calls say whether it compacted lately.
const CALLS_LOOKED_AT = 200;

/// How a session runs from its next turn on. A field left out: unchanged; null: back to the default. `profiles`: the set
/// of profiles it may run on (one keeps it to that one; null: all of them). `repick`: its account picked again now, as a
/// new session's would be (`Accounts.repick`).
export type SessionChange = { runtime?: string; profile?: string | null; profiles?: string[] | null; model?: string | null; effort?: string | null; fast?: boolean | null; speed?: ModelSpeed | null; tui?: boolean; context?: number | null; repick?: boolean; afresh?: boolean | null };

/// A profile as a session's runtime starts on it, with its spelling of the session's model.
export type RunOn = Profile & { spelling(model: string): string | null };

/// Thrown when every available subscription account is at its configured active-session concurrency cap.
export class AccountCapError extends Error {
  readonly sessionCap = true;
  readonly profile: string;
  readonly profileId: string;
  readonly active: number;
  readonly cap: number;
  readonly protection: boolean;

  constructor(profile: string, profileId: string, active: number, cap: number, protection = false) {
    super(`account ${profile} reached concurrency cap (${active}/${cap})`);
    this.name = "AccountCapError";
    this.profile = profile;
    this.profileId = profileId;
    this.active = active;
    this.cap = cap;
    this.protection = protection;
  }
}

/// Returned by `spend` when failover only has subscription accounts at their concurrency cap.
export type SpendPaused = { paused: "session_cap"; profile: string; profileId: string; active: number; cap: number; protection: boolean };
/// Returned by `spend` when a billed-per-use API key hit a 402/credits error that may be transient (retry same key first).
export type SpendRetry = { retry: number; credit: true };

/// Active overage-credit state of a session's current subscription profile, for posting a one-time notice per overage window.
export type OverageNoticeInfo = {
  profileId: string;
  profileName: string;
  accountKey: string;
  sameAccountIds: string[];
  epochKey: string;
  sinceMs: number;
  credits: { unlimited: boolean; balance: string | null; overage?: boolean };
};

export function formatCreditsDecimal(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return text.trim();
  const whole = m[2]!.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (m[3] ?? "").slice(0, 2).replace(/0+$/, "");
  const sign = m[1] && (whole !== "0" || fraction) ? "-" : "";
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

export function formatOverageCreditsNotice(lang: Lang, profileName: string, credits: { unlimited: boolean; balance: string | null; overage?: boolean }): string {
  return render(overageCreditsCode(profileName, credits), lang);
}

/// `formatOverageCreditsNotice` as a code (ops/notice-code.ts): a balance in CU as it is, any other the station's words.
export function overageCreditsCode(profileName: string, credits: { unlimited: boolean; balance: string | null; overage?: boolean }): NoticeCode {
  if (credits.unlimited) return code("station.notice.overageCreditsUnlimited", { profile: profileName });
  // An additional budget (Copilot's `overage_permitted`) bills per request past the included ones: there is no balance to tell.
  if (credits.overage === true) return code("station.notice.overageBudget", { profile: profileName });
  const raw = credits.balance?.trim() ?? "0";
  const cuMatch = /^(-?\d+(?:\.\d+)?)\s*CU$/i.exec(raw);
  const creditsArg = cuMatch ? `${formatCreditsDecimal(cuMatch[1]!)} CU` : code("station.notice.creditsBalance", { balance: formatCreditsDecimal(raw) });
  return code("station.notice.overageCredits", { profile: profileName, credits: creditsArg });
}

const withSpelling = (p: Profile): RunOn => ({ ...p, spelling: (model: string) => spelling(p, model) });

export type AccountsDeps = {
  config(): HubConfig;
  store: Store;
  /// The profiles of sessions with a process now (running + warm, their load), `except`'s left out.
  running(except?: string): string[];
  /// The profiles of sessions actively running a turn now (`processState() === "running"`), `except`'s left out.
  /// Falls back to `running(except)` when omitted.
  active?(except?: string): string[];
  /// Active sessions on other stations sharing `id`'s underlying account (cross-station concurrency).
  remoteActive?(id: string): number;
  /// Host-reported effective concurrency cap for a borrowed profile `id` (when known and stricter than local config).
  remoteCap?(id: string): number | undefined;
  /// Its time.
  clock: Clock.Clock;
  /// Whether session `key` may run on a profile: one allowed in its workspace; absent: any.
  allows?(key: string, profile: Profile): boolean;
  /// Session `key`, left to the station, was moved to another profile by it (`runOn`, `spend`): `was` how it ran before.
  moved?(key: string, was: SessionRow): void;
  /// Session `key` automatically fell back from a subscription profile to a billed-per-use profile.
  billedFallback?(info: { session: string; workspace: string | null; runtime: RuntimeKind; profile: Profile }): void;
};

export class Accounts {
  private deps: AccountsDeps;
  private health: (id: string) => ProfileHealth = () => ({});
  private checkAgain: (id: string, force?: boolean, reason?: string) => Promise<unknown> = async () => {};
  private refreshModelsFn: (id: string) => unknown = () => {};
  private quotaAgain: (id: string) => Promise<unknown> = async () => {};
  private rechecking = new Map<string, Promise<void>>();
  private picked = new Map<string, number>();
  /// Accounts a turn ran into the allowance of, and when: passed over until their allowance is read again, or for
  /// SPENT_FOR_MS when it is not.
  private spent = new Map<string, number>();
  /// Consecutive 402 / insufficient-credit strikes on a billed-per-use API key before confirming failover.
  private creditStrikes = new Map<string, { count: number; lastAt: number }>();
  /// Billed-per-use API keys confirmed out of credits, cooled down for CREDIT_COOLDOWN_MS (or until refreshed/succeeded).
  private creditSpent = new Map<string, number>();
  /// Models that ran into their own limit on an account (Claude Code's "You've reached your Fable limit."), by account:
  /// the model as the runtime named it, as the session ran it (null: its profile's default) and when. That model alone
  /// is passed over there, for SPENT_FOR_MS (the runtime says no refill time); the account's others run on (#4643).
  private modelSpent = new Map<string, { named: string; ran: string | null; at: number }[]>();
  /// Models rejected with `model_unsupported` on an account, by `accountKey`, while its background model-list refresh
  /// converges: passed over for that model alone until a newer check stops listing the model (W1-A1 `serves` takes
  /// over), a turn on it succeeds, or MODEL_UNSUPPORTED_FOR_MS passes (fail-open).
  private unsupportedModels = new Map<string, { model: string | null; at: number }[]>();
  /// Model groups of an account whose windows are split by them (Antigravity's Gemini vs Claude / GPT) that a turn ran
  /// into the allowance of, by `${account}\0${group}`, and when: its runtime's words name no model ("Individual quota
  /// reached"), so the group the turn's model is of is passed over, as `spent` the whole account would be; the other
  /// group runs on there (2026-11-16: a Claude limit marked the account spent, and its Gemini sessions, its Gemini week
  /// at 16%, moved off it again and again).
  private scopeSpent = new Map<string, number>();
  /// Profiles whose processes of a runtime kept missing the station's tools, by `${profile}\0${runtime}`, and when
  /// (`toolsUnreachable`, FB-66: an Antigravity CLI that could not connect to the station's MCP server was given every
  /// session the pool sent it, 16 hours, each turn given up on).
  private toolsOut = new Map<string, number>();
  /// Where each model's context is compacted on this station, and when that was learnt.
  private compactions: [number, Map<string, number>] | null = null;

  constructor(deps: AccountsDeps) {
    this.deps = deps;
  }

  /// Lets the pool see profiles' checks and allowances.
  setHealth(health: (id: string) => ProfileHealth) {
    this.health = health;
  }

  /// Lets the pool have a profile checked again after a runtime on it was refused (accounts/index.ts `recheckProfile`).
  setRecheck(recheck: (id: string, force?: boolean, reason?: string) => Promise<unknown>) {
    this.checkAgain = recheck;
  }

  /// Lets the pool trigger a non-revoking background model-list refresh after `model_unsupported` (accounts/index.ts `refreshModels`).
  setRefreshModels(refresh: (id: string) => unknown) {
    this.refreshModelsFn = refresh;
  }

  /// Lets the pool have a profile's allowance asked again (accounts/index.ts `readQuota`).
  setQuotaAgain(read: (id: string) => Promise<unknown>) {
    this.quotaAgain = read;
  }

  /// What a turn on profile `id` running `model` ran into, its failure's words naming no limit: its allowance asked
  /// again says it (the runtime's words for a limit change, as Claude Code's for Fable's did on 2026-11-14: "You've hit
  /// your Fable limit", read as the model failing, so the session stayed on the account and failed again and again).
  /// The name of the model whose own week is used up there, null when a window of the account's is, else undefined.
  async limitAfter(id: string, model: string | null): Promise<string | null | undefined> {
    try {
      await this.quotaAgain(id);
    } catch {
      return undefined;
    }
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const quota = this.healthOf(id).quota;
    const full = (w: any) => Number(w?.usedPercent) >= 100 && !(typeof w?.resetsAt === "number" && w.resetsAt <= now);
    if (windowsOf(this.quotaForModel(id, quota, model)).some(full)) return null;
    const runs = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    if (runs === null || quota?.state !== "ok" || !Array.isArray(quota.scoped)) return undefined;
    const own = quota.scoped.find((w: any) => full(w) && ownedBy(w, runs));
    return own ? (own.scope as string) : undefined;
  }

  /// Profile `id` checked again, a runtime on it having failed to sign in (once at a time): one whose login is over is
  /// passed over from then on, and a session left to the station goes on on another (`runOn`). `force`: refused again
  /// on it after it was checked and tried again in the same turn, so its login is taken as over whatever a check says.
  /// `reason`: the failure message, so an explicit account restriction (FB-68) blocks the profile immediately.
  recheck(id: string, force = false, reason?: string): Promise<void> {
    const busy = this.rechecking.get(id);
    const urgent = force || (typeof reason === "string" && accountRestricted(reason));
    if (busy && !urgent) return busy;
    const run: Promise<void> = (busy ?? Promise.resolve())
      .then(() => this.checkAgain(id, force, reason))
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.rechecking.get(id) === run) this.rechecking.delete(id);
      });
    this.rechecking.set(id, run);
    return run;
  }

  /// Read-only check whether a turn that failed with `auth` on `failedProfile` should automatically reopen and retry.
  /// `tried`: the profiles this turn was already refused on before (the session's chain of retries, FB-44: several
  /// revoked logins in one pool). Allowed once more on `failedProfile` itself while `recheck` did not mark it unusable
  /// (`signsIn`: neither `"login"`, `"failed"`, nor `quota.state === "blocked"`) and it was not tried already; else
  /// when a profile not tried yet can run it; false when none is left.
  canAuthRetry(key: string, failedProfile: string, tried: readonly string[] = []): boolean {
    const alreadyTried = tried.includes(failedProfile);
    const excluded = new Set([...tried, failedProfile]);
    if (signsIn(this.healthOf(failedProfile)) && !alreadyTried) return true;
    const row = this.deps.store.getSession(key);
    if (!row) return false;
    if (row.profile !== failedProfile && !excluded.has(row.profile) && this.can(row.profile, row.model)) return true;
    if (row.profilePinned) return false;
    const fallbacks = [...this.others(row), ...this.acrossOthers(row)];
    return fallbacks.some((p) => !excluded.has(p.id) && this.can(p.id, row.model));
  }

  /// Several profiles can spend the same account's allowance. An unknown account keeps its own profile's identity.
  private accountKey(id: string, health = this.health(id)): string {
    return typeof health.account === "string" && health.account !== "" ? `account:${health.account}` : `profile:${id}`;
  }

  /// Canonical account key for `id` (shared by cross-station concurrency coordination).
  accountKeyOf(id: string): string {
    return this.accountKey(id);
  }

  /// Profiles can be different logins to the same account, whose allowance they share.
  sameAccount(a: string, b: string): boolean {
    return this.accountKey(a) === this.accountKey(b);
  }

  /// An explicit reset supersedes the failure which made this account unavailable to the pool.
  resetAllowance(id: string): void {
    const key = this.accountKey(id);
    this.spent.delete(key);
    this.creditStrikes.delete(key);
    this.creditSpent.delete(key);
    this.modelSpent.delete(key);
    this.unsupportedModels.delete(key);
    for (const scope of ["gemini", "3p"]) this.scopeSpent.delete(`${key}\0${scope}`);
  }

  /// Clears credit-exhaustion strikes and cooldown for `id` (on successful turn, key update, or positive balance refresh).
  clearCreditCooldown(id: string): void {
    const key = this.accountKey(id);
    this.creditStrikes.delete(key);
    this.creditSpent.delete(key);
  }

  /// A turn completed on session `sessionKey`: clear any transient credit-failure strikes and model-unsupported marks on its profile.
  noteTurnSucceeded(sessionKey: string): void {
    if (this.creditStrikes.size === 0 && this.creditSpent.size === 0 && this.unsupportedModels.size === 0) return;
    const row = this.deps.store.getSession(sessionKey);
    if (!row || !row.profile) return;
    this.clearCreditCooldown(row.profile);
    this.clearUnsupportedModel(row.profile, row.model);
  }

  private clearUnsupportedModel(id: string, model: string | null | undefined): void {
    const key = this.accountKey(id);
    const list = this.unsupportedModels.get(key);
    if (!list) return;
    const ran = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    const kept = list.filter((e) => !(ran === null ? e.model === null : e.model !== null && sameModel(ran, e.model)));
    if (kept.length > 0) this.unsupportedModels.set(key, kept);
    else this.unsupportedModels.delete(key);
  }

  /// Whether `model` (null: profile `id`'s default) was recently rejected with `model_unsupported` on `id`'s account.
  /// Entries expire after `MODEL_UNSUPPORTED_FOR_MS`, or earlier once a newer profile check stops listing that model
  /// (so W1-A1's `serves` excludes it directly). A newer check that *still* lists the rejected model does NOT clear
  /// the negative cache, preventing new sessions from re-hitting a stale upstream model list 2 seconds later.
  isModelUnsupported(id: string, model: string | null | undefined, health = this.healthOf(id)): boolean {
    const key = this.accountKey(id, health);
    const list = this.unsupportedModels.get(key);
    if (!list || list.length === 0) return false;
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const checkedAt = health.check?.checkedAt;
    const listedModels = Array.isArray(health.check?.models) && health.check.models.length > 0 ? (health.check.models as string[]) : null;
    const converged = (e: { model: string | null; at: number }) =>
      typeof checkedAt === "number" &&
      checkedAt > e.at &&
      e.model !== null &&
      listedModels !== null &&
      !listedModels.some((m) => sameModel(m, e.model!));
    const kept = list.filter((e) => now - e.at <= MODEL_UNSUPPORTED_FOR_MS && !converged(e));
    if (kept.length > 0) this.unsupportedModels.set(key, kept);
    else this.unsupportedModels.delete(key);
    const ran = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    return kept.some((e) => (ran === null ? e.model === null : e.model !== null && sameModel(ran, e.model)));
  }

  /// Whether profile `id`'s windows are split by model group (Antigravity's), so a limit its runtime names no model of
  /// is its turn's model's group's alone.
  private hasAgyScopes(id: string, quota: any): boolean {
    return this.deps.config().profiles.find((p) => p.id === id)?.runtimes.includes("agy") === true || windowsOf(quota).some((w) => w?.scope === "gemini" || w?.scope === "3p");
  }

  healthOf(id: string): ProfileHealth {
    const health: ProfileHealth = { ...this.health(id) };
    const key = this.accountKey(id, health);
    // Another profile of the same account may have read its allowance more recently. A failed read does not replace a
    // successful one; sign-in checks remain specific to each profile.
    if (key.startsWith("account:") && health.quota?.state !== "blocked") {
      for (const other of this.deps.config().profiles) {
        if (other.id === id) continue;
        const candidate = this.health(other.id);
        if (this.accountKey(other.id, candidate) !== key || candidate.quota?.state !== "ok") continue;
        if (health.quota?.state !== "ok" || Number(candidate.quota.checkedAt ?? 0) > Number(health.quota.checkedAt ?? 0)) health.quota = candidate.quota;
      }
    }
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const at = this.spent.get(key);
    if (at !== undefined) {
      // Read again since: clear early only when a newer ok reading shows real headroom (not a 96–99% near-full window
      // that still hits provider rate limits, or an overage-credit account whose base windows remain full); otherwise
      // stay spent until an explicit reset or SPENT_FOR_MS.
      const checked = health.quota?.state === "ok" ? health.quota.checkedAt : undefined;
      if ((typeof checked === "number" && checked > at && hasHeadroom(health.quota, now)) || now - at > SPENT_FOR_MS) this.spent.delete(key);
      else health.spent = true;
    }
    const creditAt = this.creditSpent.get(key);
    if (creditAt !== undefined) {
      if (now - creditAt > CREDIT_COOLDOWN_MS) this.creditSpent.delete(key);
      else health.spent = true;
    }
    return health;
  }

  /// How profile `id` is doing for running `model` (null: its own default): spent as well while that model is passed
  /// over on its account, having run into its own limit there; where windows are split by model group (Antigravity's
  /// Gemini vs Claude / GPT), only that group's windows weigh on `model`.
  healthFor(id: string, model: string | null | undefined): ProfileHealth {
    const health = this.healthOf(id);
    const quota = this.modelQuota(id, health.quota, model);
    const scoped = quota !== health.quota ? { ...health, quota } : health;
    return this.scopeSpentAt(id, model, health) !== undefined || this.modelSpentAt(id, model, health) !== undefined || this.isModelUnsupported(id, model, health) ? { ...scoped, spent: true } : scoped;
  }

  private quotaForModel(id: string, quota: any, model: string | null | undefined): any {
    const wins = windowsOf(quota);
    if (wins.length === 0 || !wins.some((w) => w?.scope === "gemini" || w?.scope === "3p")) return quota;
    const chosen = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    const want = agyScopeForModel(chosen);
    const filtered = wins.filter((w) => w?.scope === undefined || w.scope === want);
    return filtered.length > 0 && filtered.length !== wins.length ? { ...quota, windows: filtered } : quota;
  }

  /// What weighs on `model` running on profile `id`: `quotaForModel`, and the model's own week under a Claude
  /// subscription's (`scoped`, Fable's) as one of its windows. Left out, an account whose Fable week was used up looked
  /// free to a Fable session, which moved there, failed at once and moved again (2026-11-14).
  private modelQuota(id: string, quota: any, model: string | null | undefined): any {
    const q = this.quotaForModel(id, quota, model);
    const runs = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    if (runs === null || quota?.state !== "ok" || !Array.isArray(quota.scoped)) return q;
    const own = quota.scoped.filter((w: any) => ownedBy(w, runs));
    return own.length > 0 ? { ...q, windows: [...windowsOf(q), ...own] } : q;
  }

  /// Whether profile `id` can run `model` now (pool.ts `usable`).
  canRun(id: string, model: string | null | undefined): boolean {
    return this.can(id, model);
  }

  /// Whether profile `id` can run `model` now (pool.ts `usable`).
  private can(id: string, model: string | null | undefined): boolean {
    return usable(this.healthFor(id, model), this.deps.clock.currentTimeMillisUnsafe());
  }

  supportsUltrafast(profile: Profile, model?: string | null): boolean {
    return accessKind(profile) === "subscription" && ultrafastModel(model ?? profile.model, this.health(profile.id).check?.codexUltrafastModels);
  }

  /// Which of `candidates` session `row` may use: its chosen subset while at least one of them is still configured and
  /// allowed here, else all of `candidates`.
  private poolFor(row: SessionRow, candidates: Profile[]): [Profile[], string[] | null] {
    const kept = new Set(row.profiles ?? []);
    const subset = candidates.filter((p) => kept.has(p.id));
    // Its set, where one of it can take its model as `runOn` judges it (`fitsModel`: none here running it, any not
    // refusing it); else the others, the set kept for when one of it can again (`keptPool`).
    const own = subset.some((p) => fitsModel(candidates, p, row.model));
    const allowed = own ? subset : candidates;
    const pool = row.speed === "ultrafast" ? allowed.filter((p) => this.supportsUltrafast(p, row.model)) : allowed;
    return [pool, own ? row.profiles ?? null : null];
  }

  /// The set a session moved to `poolFor`'s pick keeps: `poolFor`'s, else, borrowing outside it while none of it runs,
  /// the one it was kept to, so it goes back onto it once one does (Pion `resolve_authorized_profile`).
  private keptPool(row: SessionRow, kept: string[] | null): string[] | null {
    return kept ?? (!row.profilePinned && row.profiles && row.profiles.length > 0 ? row.profiles : null);
  }

  /// Closed-catalog runtimes (Antigravity ACP) strictly resolve models against each account's live availableModels;
  /// skipping accounts whose last ok check already omits the model avoids routing sessions into doomed opens (e.g.
  /// Google Vertex AI omitting Claude models) while preserving unlisted custom-model failover on open-catalog runtimes
  /// like Codex.
  private liveCheckOmitsModel(p: Profile, runtime: RuntimeKind, model: string | null | undefined): boolean {
    if (runtime !== "agy" || !model) return false;
    const chk = this.health(p.id).check;
    if (chk?.state !== "ok" || !Array.isArray(chk.models) || chk.models.length === 0) return false;
    return !runs({ ...p, models: chk.models }, model);
  }

  /// The profiles session `row` could go on on other than its own, left to the station: those of its runtime allowed in
  /// its workspace (and in its chosen set, when kept to several) that run its model, or, when none does, all of them (as
  /// `runOn` and `spend`). Kept to one: none.
  private others(row: SessionRow): Profile[] {
    const runtime = runtimeNamed(row.runtime);
    if (!runtime || row.profilePinned) return [];
    const workspaceAll = this.deps.config().profiles.filter((p) => p.runtimes.includes(runtime) && this.allows(row.key, p));
    const [all] = this.poolFor(row, workspaceAll);
    return all.filter((p) => p.id !== row.profile && fitsModel(all, p, row.model) && !this.liveCheckOmitsModel(p, runtime, row.model));
  }

  /// When the model group of `model` (null: profile `id`'s default) ran into its allowance on `id`'s account, while it
  /// is passed over (as `spent`: until its allowance is read again, or for SPENT_FOR_MS); undefined on an account whose
  /// windows are not split by group.
  private scopeSpentAt(id: string, model: string | null | undefined, health = this.healthOf(id)): number | undefined {
    if (!this.hasAgyScopes(id, health.quota)) return undefined;
    const chosen = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    const k = `${this.accountKey(id, health)}\0${agyScopeForModel(chosen)}`;
    const at = this.scopeSpent.get(k);
    if (at === undefined) return undefined;
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const checked = health.quota?.state === "ok" ? health.quota.checkedAt : undefined;
    const scopedQuota = this.quotaForModel(id, health.quota, chosen);
    if ((typeof checked === "number" && checked > at && hasHeadroom(scopedQuota, now)) || now - at > SPENT_FOR_MS) {
      this.scopeSpent.delete(k);
      return undefined;
    }
    return at;
  }

  /// When `model` (null: profile `id`'s default) ran into its own limit on `id`'s account, while it is passed over: for
  /// SPENT_FOR_MS, or until its allowance read again says that model's own window (`scoped`) has headroom.
  private modelSpentAt(id: string, model: string | null | undefined, health = this.healthOf(id)): number | undefined {
    const key = this.accountKey(id, health);
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const quota = health.quota;
    const readSince = (s: { named: string; at: number }) =>
      quota?.state === "ok" &&
      typeof quota.checkedAt === "number" &&
      quota.checkedAt > s.at &&
      Array.isArray(quota.scoped) &&
      quota.scoped.some((w: any) => typeof w?.scope === "string" && sameWords(w.scope, s.named) && hasHeadroom({ state: "ok", windows: [w] }, now));
    const kept = (this.modelSpent.get(key) ?? []).filter((s) => now - s.at <= SPENT_FOR_MS && !readSince(s));
    if (kept.length > 0) this.modelSpent.set(key, kept);
    else this.modelSpent.delete(key);
    const runs = model ?? this.deps.config().profiles.find((p) => p.id === id)?.model ?? null;
    // The runtime names it in words ("Fable" for claude-fable-5-1); one run by its default, unknown, is the same default.
    const named = (s: { named: string; ran: string | null }) =>
      runs === null ? s.ran === null : (s.ran !== null && sameModel(runs, s.ran)) || modelWords(s.named).every((w) => modelWords(modelKey(runs)).includes(w));
    return kept.filter(named).at(-1)?.at;
  }

  /// Whether a turn runs on profile `id` here now (`active`, else every session with a process).
  profileActive(id: string): boolean {
    return (this.deps.active ? this.deps.active() : this.deps.running()).includes(id);
  }

  /// Effective configured concurrency cap across all profiles sharing the same underlying account as `id`:
  /// the minimum configured positive integer cap, or undefined if none is configured (unlimited).
  accountMaxSessions(id: string): number | undefined {
    const key = this.accountKey(id);
    let minCap: number | undefined;
    for (const p of this.deps.config().profiles) {
      if (this.accountKey(p.id) !== key) continue;
      for (const cap of [p.maxConcurrentSessions, this.deps.remoteCap?.(p.id)]) {
        if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) {
          if (minCap === undefined || cap < minCap) minCap = cap;
        }
      }
    }
    return minCap;
  }

  /// Whether the effective concurrency cap for `id` (or its shared underlying account) comes from a profile in new-account protection.
  accountInProtection(id: string): boolean {
    const minCap = this.accountMaxSessions(id);
    if (minCap === undefined) return false;
    const key = this.accountKey(id);
    for (const p of this.deps.config().profiles) {
      if (this.accountKey(p.id) !== key) continue;
      if (p.maxConcurrentSessions === minCap && p.newAccountProtection === true) return true;
    }
    return false;
  }

  private countByAccount(profiles: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const id of profiles) {
      const key = this.accountKey(id);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  private addRemoteActive(counts: Map<string, number>): Map<string, number> {
    if (!this.deps.remoteActive) return counts;
    const remoteByKey = new Map<string, number>();
    for (const p of this.deps.config().profiles) {
      const n = this.deps.remoteActive(p.id);
      if (n > 0) {
        const key = this.accountKey(p.id);
        const prev = remoteByKey.get(key) ?? 0;
        if (n > prev) remoteByKey.set(key, n);
      }
    }
    for (const [key, n] of remoteByKey) counts.set(key, (counts.get(key) ?? 0) + n);
    return counts;
  }

  private loadMap(except?: string): Map<string, number> {
    return this.addRemoteActive(this.countByAccount(this.deps.running(except)));
  }

  private activeMap(except?: string): Map<string, number> {
    const list = this.deps.active ? this.deps.active(except) : this.deps.running(except);
    return this.addRemoteActive(this.countByAccount(list));
  }

  /// Chooses the profile a session runs on (pool.ts); `except`: the session it is chosen for, whose own process is not
  /// counted.
  pick(candidates: Profile[], model: string | null | undefined, strict: boolean, except?: string, excludeCapped?: ReadonlySet<string>): Profile {
    const load = this.loadMap(except);
    const active = this.activeMap(except);
    const profile = pickProfile(
      candidates,
      model,
      {
        health: (id) => this.healthFor(id, model),
        load: (id) => load.get(this.accountKey(id)) ?? 0,
        active: (id) => {
          const base = active.get(this.accountKey(id)) ?? 0;
          if (excludeCapped?.has(id)) {
            const cap = this.accountMaxSessions(id);
            if (cap !== undefined) return Math.max(base, cap);
          }
          return base;
        },
        lastPicked: (id) => this.picked.get(this.accountKey(id)) ?? 0,
        now: () => this.deps.clock.currentTimeMillisUnsafe(),
        maxSessions: (id) => this.accountMaxSessions(id),
      },
      strict,
    );
    this.picked.set(this.accountKey(profile.id), this.deps.clock.currentTimeMillisUnsafe());
    return profile;
  }

  /// Whether session `key` may run on `profile` (its workspace's).
  allows(key: string, profile: Profile): boolean {
    return profile.enabled !== false && (this.deps.allows?.(key, profile) ?? true);
  }

  /// The profile a session's runtime starts on, asked again before each turn: its own while usable (on another it goes
  /// on afresh, afresh.ts), else the one the pool picks among those of its runtime allowed in its workspace. One billed
  /// per use it leaves before the next turn for one paid for already that can run it (without waiting for
  /// `cheapToLeave`); one whose included windows are used up it leaves for one paid for alike that is not only when that
  /// loses little (pool.ts `cheapToLeave`: its context was just compacted, or is about to be). Neither moves while its
  /// process has work going in the background (`holding`: commands and subagents, which end with it). Its own unable to
  /// run it and no other able either (every allowance used up), it stays where it is and waits there (`refillsAt`); its
  /// own unable even to sign in, it moves once to one that signs in. A move is told (`moved`, said in its chat) unless
  /// `quiet`: a change by hand says its own. `across` (before a turn): none of its runtime's able to run it now, it
  /// goes on on another runtime's that runs its model and can, as `spend` moves it when a turn ran into the allowance
  /// (`takeAcross`), rather than first running a turn into a limit it knows of. `forceCap`: bypasses account
  /// concurrency caps after the user explicitly starts a queued chat.
  runOn(key: string, holding = false, quiet = false, across = false, forceCap = false, excludeCapped?: ReadonlySet<string>): RunOn {
    const { store } = this.deps;
    const row = store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) throw new Error(`session ${key} runs an unknown runtime ${row.runtime}`);
    const config = this.deps.config();
    if (config.disabledRuntimes.includes(runtime)) throw new Error(tr(stationLang(), "station.runtime.disabled", { runtime: runtimeTitle(runtime) }));
    const all = config.profiles.filter((p) => p.runtimes.includes(runtime));
    const workspaceCandidates = all.filter((p) => this.allows(key, p));
    // Left to the station, none of its runtime's able to run its model now: one of another runtime's that can.
    const elsewhere = (kept: string[] | null, onlyPaid = false, avoidCrowdedCapped = false, maxApiPriority?: number): RunOn | null => {
      if (!across || row.profilePinned || kept !== null || row.model === null) return null;
      const next = this.takeAcross(key, row, null, "session taken on by another runtime's profile", quiet, onlyPaid, forceCap, avoidCrowdedCapped, excludeCapped, undefined, maxApiPriority);
      return next ? withSpelling(next) : null;
    };
    if (workspaceCandidates.length === 0) {
      const moved = elsewhere(null);
      if (moved) return moved;
    }
    // Profiles there are, none of them for its workspace: said so, for people to allow one.
    if (workspaceCandidates.length === 0 && all.length > 0) throw new Error(noProfileHere(stationLang(), runtime, all));
    const [pooled, keptProfiles] = this.poolFor(row, workspaceCandidates);
    if (row.speed === "ultrafast" && (pooled.length === 0 || (row.profilePinned && !pooled.some((p) => p.id === row.profile)))) {
      throw new Error(tr(stationLang(), "station.speed.ultrafast_unavailable"));
    }
    // Those whose processes kept missing the station's tools are passed over (FB-66): none other of its runtime's, it goes
    // on on another runtime's paid for already, never one billed per use (as `toolsUnreachable`: what kept them from the
    // tools is seldom the account's, and a key nobody chose for this chat took it, 2026-12-02); none there either, on
    // those it has rather than none.
    const reachable = row.profilePinned ? pooled : pooled.filter((p) => !this.toolsOutOf(p.id, runtime));
    if (reachable.length === 0 && pooled.length > 0) {
      const own = all.find((p) => p.id === row.profile);
      const moved = elsewhere(keptProfiles, own !== undefined ? !billedPerUse(own) : pooled.some((p) => !billedPerUse(p)));
      if (moved) return moved;
    }
    const candidates = reachable.length > 0 ? reachable : pooled;
    // Kept to it by hand: that one, whatever it says. Otherwise its own while it can run it: usable, and with its model
    // enabled.
    const current = candidates.find((p) => p.id === row.profile);
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const active = this.activeMap(key);
    const activeOf = (p: Profile) => active.get(this.accountKey(p.id)) ?? 0;
    const capOf = (p: Profile) => (billedPerUse(p) ? undefined : this.accountMaxSessions(p.id));
    const capped = (p: Profile) => !billedPerUse(p) && (excludeCapped?.has(p.id) === true || isSessionCapped(p, capOf(p), activeOf(p)));
    // Of the windows that weigh on its model alone (an Antigravity account's Claude / GPT ones do not on Gemini).
    const crowded = (p: Profile) => urgency(this.healthFor(p.id, row.model).quota, now).crowded;
    const overage = (p: Profile) => !withinWindows(this.healthFor(p.id, row.model).quota, now);
    // (Its model counts only where one of them has it enabled, as in `spend` and the pool: else each call would move it
    // to the least loaded, its own process counted where it is, back and forth. A profile that explicitly disabled
    // `row.model` — or disabled all models when `row.model` is unset — never fits, even when pinned or unstrict.)
    if (current && row.profilePinned) {
      if (refusesModel(current, row.model)) {
        throw new Error(
          row.model !== null
            ? tr(stationLang(), "station.session.modelOff", { profile: current.name, model: row.model })
            : `profile "${current.name}" has all models disabled; enable a model first`,
        );
      }
      return withSpelling(current);
    }
    const fits = (p: Profile) => fitsModel(candidates, p, row.model) && !this.liveCheckOmitsModel(p, runtime, row.model);
    if (!candidates.some(fits)) {
      const moved = elsewhere(keptProfiles);
      if (moved) return moved;
      throw new Error(
        row.model !== null
          ? tr(stationLang(), "station.session.noProfileForModel", { model: row.model, runtime: runtimeTitle(runtime) })
          : `no profile has any model enabled for ${runtimeTitle(runtime)}; enable a model on a profile first`,
      );
    }
    const keeps = current && this.can(current.id, row.model) && fits(current);
    let among = candidates;
    // Why it moves, should it: said in the log, as each move is a notice in its chat.
    let why = current ? "its own cannot run it" : "its own is not one it may run on";
    if (current && keeps) {
      const paid = (p: Profile) => !billedPerUse(p);
      if (!forceCap && !holding && capped(current)) {
        const uncappedPaid = candidates.filter((p) => p.id !== current.id && fits(p) && this.can(p.id, row.model) && paid(p) && !capped(p));
        if (uncappedPaid.length > 0) {
          among = uncappedPaid;
          why = "its own is at its session cap";
        } else {
          const moved = elsewhere(keptProfiles, true);
          if (moved) return moved;
          throw new AccountCapError(current.name, current.id, activeOf(current), capOf(current)!, this.accountInProtection(current.id));
        }
      } else {
        // It moves from one billed per use to one paid for already on the next turn without waiting for `cheapToLeave`
        // (provided the subscription has headroom below NEAR_EXHAUSTED_PERCENT or usable overage credits, so a dying
        // 96–99% subscription does not yank a warm fallback session back only to hit its limit again), and from a
        // paid-for account whose included windows are used up to one that is not, only when that loses little
        // (`cheapToLeave`); never from one paid for already to one billed per use. Neither a crowded window nor an
        // unreadable allowance (`quota.state === "unavailable"` while the login still checks ok) moves an existing
        // session off its account: transient quota poll failures would otherwise kill live sessions on healthy
        // accounts (2026-12-01), while real auth or rate-limit failures still switch via `auth_retry` and `spend`.
        const unavailable = (p: Profile) => quotaUnavailable(this.healthOf(p.id));
        const higherApiPriority = (p: Profile) => !paid(current) && !paid(p) && apiKeyPriority(p) < apiKeyPriority(current);
        const returnable = (p: Profile) => canReturnToPaid(this.healthFor(p.id, row.model).quota, now);
        const better = (p: Profile) =>
          p.id !== current.id &&
          fits(p) &&
          this.can(p.id, row.model) &&
          (paid(p) === paid(current)
            ? ((!unavailable(p) && overage(current) && !overage(p) && !crowded(p)) || higherApiPriority(p)) && (forceCap || !capped(p))
            : paid(p) && returnable(p) && (capOf(p) === undefined || (!capped(p) && !crowded(p))));
        among = candidates.filter(better);
        why = !paid(current) ? "off a billed-per-use key" : "its own allowance is used up";
        // Billed per use, none of its runtime's paid for able to take it: back to another runtime's paid for that can
        // (or a strictly higher-priority API key on another runtime when cheap to leave / fresh session), as above.
        if (among.length === 0 && !paid(current) && !holding) {
          const curPrio = apiKeyPriority(current);
          const model = row.model;
          const hasHigherElsewhere =
            across &&
            !row.profilePinned &&
            keptProfiles === null &&
            model !== null &&
            config.profiles.some(
              (p) =>
                !p.runtimes.includes(runtime) &&
                billedPerUse(p) &&
                apiKeyPriority(p) < curPrio &&
                runs(p, model) &&
                p.runtimes.some((r) => r !== runtime && !config.disabledRuntimes.includes(r) && !this.liveCheckOmitsModel(p, r, model)) &&
                this.allows(key, p) &&
                this.can(p.id, model),
            );
          const allowHigherKey = hasHigherElsewhere && (row.runtimeSessionId === null || this.cheapToLeave(key));
          const moved = elsewhere(keptProfiles, true, true, allowHigherKey ? curPrio : undefined);
          if (moved) return moved;
        }
        const upgrading = !paid(current) && among.some(paid);
        const freshIncludedOrHigherPriority = row.runtimeSessionId === null && (among.some(higherApiPriority) || (overage(current) && among.some((p) => paid(p) && !overage(p))));
        if (among.length === 0 || holding || (!upgrading && !freshIncludedOrHigherPriority && !this.cheapToLeave(key))) return withSpelling(current);
      }
    } else {
      // It goes to those that can run it now; none can: to those that at least sign in (it waits for their refill).
      // When its own is as good as any, it stays. The pool, given none that can run, picks the one picked least
      // recently, so each asking moved it on to the next spent account (2026-11-10: asked three times before a turn,
      // a session was moved three times in a second, each a notice in its chat, and waited for the refill of the
      // account it ended on, days away, while another's five hours refilled).
      const standing = (p: Profile) => (this.can(p.id, row.model) ? 2 : signsIn(this.healthOf(p.id)) ? 1 : 0);
      const fit = candidates.filter(fits);
      const best = Math.max(...fit.map(standing));
      if (best < 2) {
        const moved = elsewhere(keptProfiles);
        if (moved) return moved;
      }
      if (current && fits(current) && standing(current) >= best) return withSpelling(current);
      if (fit.length > 0) among = fit.filter((p) => standing(p) === best);
      if (best === 2 && !row.profilePinned && !forceCap) {
        const usablePaid = among.filter((p) => !billedPerUse(p));
        if (usablePaid.length > 0 && usablePaid.every(capped)) {
          const moved = elsewhere(keptProfiles, true);
          if (moved) return moved;
          const chosen = this.pick(usablePaid, row.model, false, key, excludeCapped);
          throw new AccountCapError(chosen.name, chosen.id, activeOf(chosen), capOf(chosen) ?? 1, this.accountInProtection(chosen.id));
        }
      }
    }
    if (candidates.length === 0) throw new Error(`session ${key}: no profile runs ${row.runtime}`);
    const next = this.pick(among, row.model, false, key, excludeCapped);
    const keptNow = this.keptPool(row, keptProfiles);
    if (next.id !== row.profile || keptNow !== (row.profiles ?? null)) {
      store.setSessionProfile(key, next.id, false, keptNow);
      if (next.id !== row.profile) {
        log.info("hub", "session taken on by another profile", { session: key, from: row.profile, to: next.id, why });
        if (!quiet) {
          this.deps.moved?.(key, row);
          const prev = current ?? this.deps.config().profiles.find((p) => p.id === row.profile);
          if (billedPerUse(next) && (!prev || !billedPerUse(prev)) && candidates.some((p) => !billedPerUse(p))) {
            this.deps.billedFallback?.({ session: key, workspace: row.ws ?? null, runtime, profile: next });
          }
        }
      }
    }
    return withSpelling(next);
  }

  /// Session `key`, left to the station (or kept to several accounts), has its account picked again now, as a new
  /// session's would be: among those of its runtime allowed in its workspace (and in its chosen set), its own process not
  /// counted on the one it is on (pool.ts). The one it is on stays when it is still the pool's choice; on another it goes
  /// on afresh (afresh.ts).
  repick(key: string): void {
    const { store } = this.deps;
    const row = store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) throw new Error(`session ${key} runs an unknown runtime ${row.runtime}`);
    const config = this.deps.config();
    if (config.disabledRuntimes.includes(runtime)) throw new Error(tr(stationLang(), "station.runtime.disabled", { runtime: runtimeTitle(runtime) }));
    const all = config.profiles.filter((p) => p.runtimes.includes(runtime));
    const workspaceCandidates = all.filter((p) => this.allows(key, p));
    if (workspaceCandidates.length === 0) throw new Error(noProfileHere(stationLang(), runtime, all));
    const [candidates, keptProfiles] = this.poolFor(row.profilePinned ? { ...row, profiles: null } : row, workspaceCandidates);
    if (row.speed === "ultrafast" && candidates.length === 0) throw new Error(tr(stationLang(), "station.speed.ultrafast_unavailable"));
    let pool = candidates;
    // After a failed turn, repick moves off the profile that just failed whenever another healthy, uncapped,
    // same-or-better billing tier profile can serve the model (FB-68: an unrecognized failing account has 0% usage
    // and would otherwise win pickProfile again and again).
    if (row.profile !== "" && store.lastTurn(key)?.outcome === "failed") {
      const current = candidates.find((p) => p.id === row.profile);
      const active = this.activeMap(key);
      const others = candidates.filter((p) => {
        if (p.id === row.profile) return false;
        if (!fitsModel(candidates, p, row.model) || this.liveCheckOmitsModel(p, runtime, row.model)) return false;
        if (!this.can(p.id, row.model) || quotaUnavailable(this.healthOf(p.id)) || this.toolsOutOf(p.id, runtime)) return false;
        if (current && !billedPerUse(current) && billedPerUse(p)) return false;
        const cap = billedPerUse(p) ? undefined : this.accountMaxSessions(p.id);
        return !isSessionCapped(p, cap, active.get(this.accountKey(p.id)) ?? 0);
      });
      if (others.length > 0) pool = others;
    }
    const next = this.pick(pool, row.model, false, key);
    store.setSessionProfile(key, next.id, false, this.keptPool(row, keptProfiles));
    if (next.id !== row.profile) log.info("hub", "session's account picked again", { session: key, from: row.profile, to: next.id });
  }

  /// Whether session `key` loses little by going on afresh on another account (pool.ts `cheapToLeave`).
  private cheapToLeave(key: string): boolean {
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const { store } = this.deps;
    if (store.recentlyCompacted(key)) return true;
    if (!store.compactionsReady()) return cheapToLeave(store.lastContexts(key, CALLS_LOOKED_AT), new Map());
    if (this.compactions === null || now - this.compactions[0] > COMPACTIONS_EVERY_MS) this.compactions = [now, store.compactionPoints(now - COMPACTIONS_OVER_MS)];
    return cheapToLeave(store.lastContexts(key, CALLS_LOOKED_AT), this.compactions[1]);
  }

  /// Profile `id` as a session's runtime runs on it; null when the station no longer has it.
  profile(id: string): RunOn | null {
    const profile = this.deps.config().profiles.find((p) => p.id === id);
    return profile ? withSpelling(profile) : null;
  }

  /// A turn of the session ran into the allowance of `ranOn`, the profile its process was started on (null: the
  /// session's own): that profile is passed over for now, and a session left to the station moves to another of its
  /// runtime's that can run it now; one moved off it while the turn ran (changed by hand, its profile deleted) goes on
  /// where it was moved. `model`: the model whose own limit it was, as the runtime named it (runtime.ts `modelLimitOf`),
  /// which alone is passed over on that account, its other models still run there (#4643). The names of the one left and
  /// the one taken when it moved; null when it is kept to its profile or none other can.
  spend(key: string, ranOn: string | null, model: string | null = null, message = ""): [string, string] | SpendPaused | SpendRetry | null {
    const { store } = this.deps;
    const row = store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    const left = ranOn ?? row.profile;
    const config = this.deps.config();
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const leftProfile = config.profiles.find((p) => p.id === left);
    const creditErr = model === null && leftProfile !== undefined && billedPerUse(leftProfile) && message !== "" && isCreditFailure(message);
    if (creditErr) {
      const acctKey = this.accountKey(left);
      const alreadySpentAt = this.creditSpent.get(acctKey);
      const alreadyDepleted = alreadySpentAt !== undefined && now - alreadySpentAt <= CREDIT_COOLDOWN_MS;
      if (!alreadyDepleted) {
        const prev = this.creditStrikes.get(acctKey);
        if (!prev || now - prev.lastAt > CREDIT_STRIKE_WINDOW_MS) {
          this.creditStrikes.set(acctKey, { count: 1, lastAt: now });
          return { retry: CREDIT_RETRY_DELAYS_S[0], credit: true };
        }
        if (now - prev.lastAt < CREDIT_STRIKE_MIN_GAP_MS) {
          const idx = Math.min(prev.count - 1, CREDIT_RETRY_DELAYS_S.length - 1);
          return { retry: CREDIT_RETRY_DELAYS_S[idx]!, credit: true };
        }
        if (prev.count < CREDIT_RETRY_DELAYS_S.length) {
          const count = prev.count + 1;
          this.creditStrikes.set(acctKey, { count, lastAt: now });
          return { retry: CREDIT_RETRY_DELAYS_S[count - 1]!, credit: true };
        }
        this.creditStrikes.delete(acctKey);
        this.creditSpent.set(acctKey, now);
      }
    } else {
      const ran = row.model ?? leftProfile?.model ?? null;
      const spendModel = (named: string) => this.modelSpent.set(this.accountKey(left), [...(this.modelSpent.get(this.accountKey(left)) ?? []), { named, ran, at: now }]);
      if (model !== null) spendModel(model);
      else {
        // Its words name no model (Antigravity's "Individual quota reached"): the model's own week (`scoped`, a Pro
        // account's Argon) when that is what is used up, else the model's group on an account whose windows are split by
        // group, else the account.
        const q = this.healthOf(left).quota;
        const fresh = (w: any) => (typeof w?.resetsAt === "number" && w.resetsAt <= now ? 0 : Number(w?.usedPercent) || 0);
        const own = ran !== null && q?.state === "ok" && Array.isArray(q.scoped) ? q.scoped.find((w: any) => ownedBy(w, ran)) : undefined;
        const baseUsed = Math.max(0, ...windowsOf(this.quotaForModel(left, q, ran)).map(fresh));
        if (own && (fresh(own) >= 100 || (fresh(own) > baseUsed && baseUsed < 90))) spendModel(own.scope as string);
        else if (this.hasAgyScopes(left, q)) this.scopeSpent.set(`${this.accountKey(left)}\0${agyScopeForModel(ran)}`, now);
        else this.spent.set(this.accountKey(left), now);
      }
    }
    const name = (id: string) => config.profiles.find((p) => p.id === id)?.name ?? id;
    if (row.profile !== left) return [name(left), name(row.profile)];
    if (row.profilePinned) return null;
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) return null;
    // As the pool: those that run its model, or, when none does (a connect's binding from before models were
    // enabled), all of its runtime's.
    const workspaceAll = config.profiles.filter((p) => p.runtimes.includes(runtime) && this.allows(key, p));
    const [all, keptProfiles] = this.poolFor(row, workspaceAll);
    const candidates = all.filter((p) => p.id !== left && fitsModel(all, p, row.model) && !this.liveCheckOmitsModel(p, runtime, row.model) && this.can(p.id, row.model) && !this.toolsOutOf(p.id, runtime));
    const active = this.activeMap(key);
    const activeOf = (p: Profile) => active.get(this.accountKey(p.id)) ?? 0;
    const capOf = (p: Profile) => (billedPerUse(p) ? undefined : this.accountMaxSessions(p.id));
    const capped = (p: Profile) => isSessionCapped(p, capOf(p), activeOf(p));
    const paidCandidates = candidates.filter((p) => !billedPerUse(p));
    const uncappedPaid = paidCandidates.filter((p) => !capped(p));
    if (paidCandidates.length > 0 && uncappedPaid.length === 0) {
      if (keptProfiles === null) {
        const across = this.takeAcross(key, row, left, "allowance ran out; session taken on by another runtime's profile", false, true, false);
        if (across) return [name(left), across.name];
      }
      const chosen = this.pick(paidCandidates, row.model, false, key);
      return { paused: "session_cap", profile: chosen.name, profileId: chosen.id, active: activeOf(chosen), cap: capOf(chosen)!, protection: this.accountInProtection(chosen.id) };
    }
    if (candidates.length === 0) {
      if (keptProfiles !== null) return null;
      const next = this.takeAcross(key, row, left, "allowance ran out; session taken on by another runtime's profile", false, false, false);
      return next ? [name(left), next.name] : null;
    }
    const pickPool = uncappedPaid.length > 0 ? candidates.filter((p) => !capped(p)) : candidates;
    const next = this.pick(pickPool, row.model, false, key);
    store.setSessionProfile(key, next.id, false, this.keptPool(row, keptProfiles));
    log.info("hub", "allowance ran out; session taken on by another profile", { session: key, from: left, to: next.id });
    this.deps.moved?.(key, row);
    const prev = config.profiles.find((p) => p.id === left);
    if (billedPerUse(next) && (!prev || !billedPerUse(prev)) && all.some((p) => !billedPerUse(p))) {
      this.deps.billedFallback?.({ session: key, workspace: row.ws ?? null, runtime, profile: next });
    }
    return [name(left), next.name];
  }

  /// A turn of session `key` failed because `ranOn` (null: its own profile) does not support the session's model
  /// (e.g. a downgraded Codex subscription whose cached `models`/`modelsPlan` was stale). Marks `(left, model)`
  /// temporarily unsupported, triggers a non-revoking background model-list refresh for `left`, and moves an unpinned
  /// session to another eligible profile that supports the model while strictly excluding `tried` and `left` so the
  /// same profile is never retried in a loop. Returns `[fromName, toName]` on switch, `SpendPaused` when only capped
  /// paid accounts remain, or `null` to fail fast immediately.
  modelUnsupported(key: string, ranOn: string | null, tried: readonly string[] = []): [string, string] | SpendPaused | null {
    const { store } = this.deps;
    const row = store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    const left = ranOn ?? row.profile;
    const config = this.deps.config();
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const leftProfile = config.profiles.find((p) => p.id === left);
    const ran = row.model ?? leftProfile?.model ?? null;
    if (left !== "") {
      const acctKey = this.accountKey(left);
      const existing = (this.unsupportedModels.get(acctKey) ?? []).filter(
        (e) => now - e.at <= MODEL_UNSUPPORTED_FOR_MS && !(ran === null ? e.model === null : e.model !== null && sameModel(ran, e.model)),
      );
      existing.push({ model: ran, at: now });
      this.unsupportedModels.set(acctKey, existing);
      try {
        void Promise.resolve(this.refreshModelsFn(left)).catch(() => {});
      } catch {}
    }
    const excluded = new Set<string>(tried);
    if (left !== "") excluded.add(left);
    if (excluded.size > MODEL_UNSUPPORTED_TRIED_MOST) return null;
    const name = (id: string) => config.profiles.find((p) => p.id === id)?.name ?? id;
    if (row.profile !== left && !excluded.has(row.profile) && !this.isModelUnsupported(row.profile, row.model)) {
      return [name(left), name(row.profile)];
    }
    if (row.profilePinned) return null;
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) return null;
    const workspaceAll = config.profiles.filter((p) => p.runtimes.includes(runtime) && this.allows(key, p));
    const [all, keptProfiles] = this.poolFor(row, workspaceAll);
    const candidates = all.filter(
      (p) =>
        !excluded.has(p.id) &&
        fitsModel(all, p, row.model) &&
        !this.liveCheckOmitsModel(p, runtime, row.model) &&
        !this.isModelUnsupported(p.id, row.model) &&
        this.can(p.id, row.model) &&
        !this.toolsOutOf(p.id, runtime),
    );
    const active = this.activeMap(key);
    const activeOf = (p: Profile) => active.get(this.accountKey(p.id)) ?? 0;
    const capOf = (p: Profile) => (billedPerUse(p) ? undefined : this.accountMaxSessions(p.id));
    const capped = (p: Profile) => isSessionCapped(p, capOf(p), activeOf(p));
    const paidCandidates = candidates.filter((p) => !billedPerUse(p));
    const uncappedPaid = paidCandidates.filter((p) => !capped(p));
    if (paidCandidates.length > 0 && uncappedPaid.length === 0) {
      if (keptProfiles === null) {
        const across = this.takeAcross(key, row, left, "model unsupported on profile; session taken on by another runtime's profile", false, true, false, false, undefined, excluded);
        if (across) return [name(left), across.name];
      }
      const chosen = this.pick(paidCandidates, row.model, false, key);
      return { paused: "session_cap", profile: chosen.name, profileId: chosen.id, active: activeOf(chosen), cap: capOf(chosen)!, protection: this.accountInProtection(chosen.id) };
    }
    if (candidates.length === 0) {
      if (keptProfiles !== null) return null;
      const next = this.takeAcross(key, row, left, "model unsupported on profile; session taken on by another runtime's profile", false, false, false, false, undefined, excluded);
      return next ? [name(left), next.name] : null;
    }
    const pickPool = uncappedPaid.length > 0 ? candidates.filter((p) => !capped(p)) : candidates;
    const next = this.pick(pickPool, row.model, false, key);
    store.setSessionProfile(key, next.id, false, this.keptPool(row, keptProfiles));
    log.info("hub", "model unsupported on profile; session taken on by another profile", { session: key, from: left, to: next.id, model: row.model });
    this.deps.moved?.(key, row);
    const prev = config.profiles.find((p) => p.id === left);
    if (billedPerUse(next) && (!prev || !billedPerUse(prev)) && all.some((p) => !billedPerUse(p))) {
      this.deps.billedFallback?.({ session: key, workspace: row.ws ?? null, runtime, profile: next });
    }
    return [name(left), next.name];
  }

  /// Whether profile `id` is passed over for `runtime`, its processes there having kept missing the station's tools in the
  /// last TOOLS_OUT_FOR_MS, or TOOLS_OUT_RUNTIME of that runtime's having (`toolsUnreachable`).
  private toolsOutOf(id: string, runtime: string): boolean {
    if (this.toolsOut.size === 0) return false;
    const now = this.deps.clock.currentTimeMillisUnsafe();
    let own = false;
    let ofRuntime = 0;
    for (const [mark, at] of this.toolsOut) {
      if (now - at > TOOLS_OUT_FOR_MS) {
        this.toolsOut.delete(mark);
        continue;
      }
      const [profile, ran] = mark.split("\0");
      if (ran !== runtime) continue;
      ofRuntime++;
      if (profile === id) own = true;
    }
    return own || ofRuntime >= TOOLS_OUT_RUNTIME;
  }

  /// Session `key`'s processes of `runtime` on `ranOn` (null: the session's own profile) kept missing the station's tools:
  /// three in a row, the last after a backoff longer than a station handover (stillfail-pion `continue_undeclared_end`,
  /// FB-66). That profile is passed over for that runtime (`toolsOutOf`) until a turn on it reaches them (`toolsReached`)
  /// or for TOOLS_OUT_FOR_MS, and a session left to the station goes on on another profile of its runtime that can run
  /// its model, else on another runtime's (`takeAcross`), never from one paid for already to one billed per use. The
  /// names of the one left and the one taken; null when it is kept to its profile or none other can.
  toolsUnreachable(key: string, ranOn: string | null, runtime: string): [string, string] | null {
    const { store } = this.deps;
    const row = store.getSession(key);
    if (!row) return null;
    const left = ranOn ?? row.profile;
    const mark = `${left}\0${runtime}`;
    if (!this.toolsOut.has(mark)) log.warn("hub", "the station's tools out of reach of a profile's processes; passed over for a while", { session: key, profile: left, runtime });
    this.toolsOut.set(mark, this.deps.clock.currentTimeMillisUnsafe());
    const config = this.deps.config();
    const name = (id: string) => config.profiles.find((p) => p.id === id)?.name ?? id;
    // (moved off it while the turn ran, by hand or by the pool: it goes on where it was moved)
    if (row.profile !== left || row.runtime !== runtime) return [name(left), name(row.profile)];
    if (row.profilePinned) return null;
    const kind = runtimeNamed(row.runtime);
    if (!kind) return null;
    const prev = config.profiles.find((p) => p.id === left);
    const paid = prev !== undefined && !billedPerUse(prev);
    const workspaceAll = config.profiles.filter((p) => p.runtimes.includes(kind) && this.allows(key, p));
    const [all, keptProfiles] = this.poolFor(row, workspaceAll);
    const active = this.activeMap(key);
    const candidates = all.filter(
      (p) =>
        p.id !== left &&
        fitsModel(all, p, row.model) &&
        !this.liveCheckOmitsModel(p, kind, row.model) &&
        this.can(p.id, row.model) &&
        !this.toolsOutOf(p.id, kind) &&
        (!paid || !billedPerUse(p)) &&
        (billedPerUse(p) || !isSessionCapped(p, this.accountMaxSessions(p.id), active.get(this.accountKey(p.id)) ?? 0)),
    );
    if (candidates.length > 0) {
      const next = this.pick(candidates, row.model, false, key);
      store.setSessionProfile(key, next.id, false, this.keptPool(row, keptProfiles));
      log.info("hub", "the station's tools out of reach; session taken on by another profile", { session: key, from: left, to: next.id });
      this.deps.moved?.(key, row);
      return [name(left), next.name];
    }
    if (keptProfiles !== null) return null;
    const across = this.takeAcross(key, row, left, "the station's tools out of reach; session taken on by another runtime's profile", false, paid);
    return across ? [name(left), across.name] : null;
  }

  /// A turn of session `key` ended in a state, which it gives through the station's tools: they are in reach of its
  /// profile's processes of its runtime again, which the pool no longer passes over (`toolsUnreachable`).
  toolsReached(key: string): void {
    if (this.toolsOut.size === 0) return;
    const row = this.deps.store.getSession(key);
    if (!row) return;
    if (this.toolsOut.delete(`${row.profile}\0${row.runtime}`)) log.info("hub", "the station's tools in reach of a profile's processes again", { session: key, profile: row.profile, runtime: row.runtime });
  }

  /// Session `row`, left to the station, with no profile of its runtime able to run its model now (`left` the one whose
  /// allowance a turn ran into, null: before a turn, `runOn`): it goes on on a profile of another runtime that runs the
  /// same model and can now (the user, 2026-11-15: 「跨 runtime 自动切」), as a change of runtime by hand does
  /// (lifecycle.ts `configure`): its runtime session kept as one it ran in, the new one started afresh (afresh.ts). Its
  /// effort, speed and most context go along only where the new runtime takes them. Told (`moved`) unless `quiet`. The
  /// profile taken; null when none can.
  /// `returningFromBilled`: returning off a billed-per-use fallback, so skip subscriptions with a concurrency cap
  /// whose windows for the model are crowded and subscriptions too close to exhausted without overage credits, as
  /// `runOn` does within the same runtime.
  private takeAcross(key: string, row: SessionRow, left: string | null, said: string, quiet: boolean, onlyPaid = false, forceCap = false, returningFromBilled = false, excludeCapped?: ReadonlySet<string>, excludeProfiles?: ReadonlySet<string>, maxApiPriority?: number): Profile | null {
    const runtime = runtimeNamed(row.runtime);
    const model = row.model;
    if (!runtime || model === null || row.speed === "ultrafast") return null;
    const config = this.deps.config();
    // (what the config says first, the workspace's allowance and the sessions' counts, which read the store, after: asked
    // before each turn, this reads nothing where no profile of another runtime runs the model)
    // (the runtime it would run there: another enabled runtime that runs the model, one whose processes there kept
    // missing the station's tools passed over, FB-66)
    const targetOf = (p: Profile) =>
      p.runtimes.find(
        (r) => r !== runtime && !config.disabledRuntimes.includes(r) && !this.toolsOutOf(p.id, r) && !this.liveCheckOmitsModel(p, r, model),
      );
    const tierOk = (p: Profile) => !onlyPaid || !billedPerUse(p) || (maxApiPriority !== undefined && apiKeyPriority(p) < maxApiPriority);
    const matching = config.profiles.filter(
      (p) => !p.runtimes.includes(runtime) && !excludeProfiles?.has(p.id) && tierOk(p) && runs(p, model) && targetOf(p) !== undefined && this.allows(key, p) && this.can(p.id, model),
    );
    if (matching.length === 0) return null;
    const active = forceCap ? null : this.activeMap(key);
    const capped = (p: Profile) => active !== null && !billedPerUse(p) && (excludeCapped?.has(p.id) === true || isSessionCapped(p, this.accountMaxSessions(p.id), active.get(this.accountKey(p.id)) ?? 0));
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const crowdedCapped = (p: Profile) => returningFromBilled && this.accountMaxSessions(p.id) !== undefined && urgency(this.healthFor(p.id, model).quota, now).crowded;
    const unreturnablePaid = (p: Profile) => returningFromBilled && !billedPerUse(p) && !canReturnToPaid(this.healthFor(p.id, model).quota, now);
    const candidates = matching.filter((p) => !capped(p) && !crowdedCapped(p) && !unreturnablePaid(p));
    if (candidates.length === 0) return null;
    const next = this.pick(candidates, model, true, key, excludeCapped);
    const target = targetOf(next);
    if (!target) return null;
    const effort = row.effort !== null && this.modelEfforts(target, model, null, (p) => this.allows(key, p)).includes(row.effort) ? row.effort : null;
    const fast = FAST_RUNTIMES.includes(target) ? (row.fast ?? null) : null;
    const context = CONTEXT_RUNTIMES.includes(target) ? (row.context ?? null) : null;
    const { store } = this.deps;
    if (row.runtimeSessionId) store.ranIn(key, row.runtimeSessionId, row.profile);
    store.setSessionRuntime(key, target, next.id, false, model, effort, fast, context, null);
    store.setSessionContextBefore(key, null);
    log.info("hub", said, { session: key, from: left ?? row.profile, to: next.id, runtime: target });
    if (!quiet) {
      this.deps.moved?.(key, row);
      const prev = config.profiles.find((p) => p.id === (left ?? row.profile));
      if (billedPerUse(next) && prev !== undefined && !billedPerUse(prev)) {
        this.deps.billedFallback?.({ session: key, workspace: row.ws ?? null, runtime, profile: next });
      }
    }
    return next;
  }

  /// The profiles of other runtimes session `row` could go on on, left to the station and not kept to a set of its
  /// own: those allowed in its workspace that run its model (`takeAcross`).
  private acrossOthers(row: SessionRow): Profile[] {
    const runtime = runtimeNamed(row.runtime);
    if (!runtime || row.profilePinned || row.model === null || row.speed === "ultrafast") return [];
    const config = this.deps.config();
    const workspaceAll = config.profiles.filter((p) => p.runtimes.includes(runtime) && this.allows(row.key, p));
    if (this.poolFor(row, workspaceAll)[1] !== null) return [];
    return config.profiles.filter(
      (p) =>
        !p.runtimes.includes(runtime) &&
        p.runtimes.some((r) => r !== runtime && !config.disabledRuntimes.includes(r) && !this.liveCheckOmitsModel(p, r, row.model)) &&
        this.allows(row.key, p) &&
        runs(p, row.model!),
    );
  }

  /// When session `key`, which ran into its allowance (or its model into its own limit), is expected to run again: when
  /// its own profile is (`refillOf`), or, left to the station, the first of those it could go on on, another runtime's
  /// too (`runOn` moves it there as it wakes): one that can actually run it now (not tools-out, disabled, or at its
  /// session cap) at once, one that cannot sign in never.
  refillsAt(key: string): number {
    const row = this.deps.store.getSession(key);
    const now = this.deps.clock.currentTimeMillisUnsafe();
    if (!row) return now + SPENT_FOR_MS;
    const own = this.refillOf(row.profile, row.model, this.deps.store.lastTurn(key)?.endedAt ?? now);
    const config = this.deps.config();
    const runtime = runtimeNamed(row.runtime);
    const same = this.others(row).filter((p) => signsIn(this.healthOf(p.id)));
    const across = this.acrossOthers(row).filter((p) => signsIn(this.healthOf(p.id)));
    const active = same.length > 0 || across.length > 0 ? this.activeMap(key) : null;
    const capped = (p: Profile) =>
      active !== null && !billedPerUse(p) && isSessionCapped(p, this.accountMaxSessions(p.id), active.get(this.accountKey(p.id)) ?? 0);
    const sameCanNow = (p: Profile) =>
      runtime !== null && !config.disabledRuntimes.includes(runtime) && this.can(p.id, row.model) && !this.toolsOutOf(p.id, runtime) && !capped(p);
    const acrossCanNow = (p: Profile) =>
      runtime !== null &&
      this.can(p.id, row.model) &&
      p.runtimes.some((r) => r !== runtime && !config.disabledRuntimes.includes(r) && !this.toolsOutOf(p.id, r) && !this.liveCheckOmitsModel(p, r, row.model)) &&
      !capped(p);
    return Math.min(
      own,
      ...same.map((p) => (sameCanNow(p) ? now : this.refillOf(p.id, row.model, now))),
      ...across.map((p) => (acrossCanNow(p) ? now : this.refillOf(p.id, row.model, now))),
    );
  }

  /// When profile `id`, unable to run `model` now, is expected to: the last refill of its used-up windows, or, none
  /// known, when it stops being passed over (`since`: when it ran into its allowance, where that is not kept).
  private refillOf(id: string, model: string | null, since: number): number {
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const quota = this.modelQuota(id, this.healthOf(id).quota, model);
    const full = overageCredits(quota) ? [] : windowsOf(quota).filter((w) => Number(w.usedPercent) >= 100 && typeof w.resetsAt === "number" && w.resetsAt > now);
    if (full.length > 0) return Math.max(...full.map((w) => w.resetsAt as number));
    const creditAt = this.creditSpent.get(this.accountKey(id));
    if (creditAt !== undefined && creditAt + CREDIT_COOLDOWN_MS > now) return creditAt + CREDIT_COOLDOWN_MS;
    const spentAt = this.spent.get(this.accountKey(id)) ?? this.scopeSpentAt(id, model) ?? this.modelSpentAt(id, model);
    if (spentAt !== undefined && spentAt + SPENT_FOR_MS > now) return spentAt + SPENT_FOR_MS;
    return since + SPENT_FOR_MS;
  }

  /// Whether session `row`, waiting for an allowance, could go on once profile `id`'s is reset: on its own account, or,
  /// left to the station, on one it could move to, another runtime's too.
  goesOnWith(row: SessionRow, id: string): boolean {
    return this.sameAccount(id, row.profile) || [...this.others(row), ...this.acrossOthers(row)].some((p) => this.sameAccount(id, p.id));
  }

  /// Whether `id`'s base windows are currently within their included allowance (`usedPercent < 100`).
  isWithinWindows(id: string): boolean {
    const quota = this.healthOf(id).quota;
    return quota?.state === "ok" && withinWindows(quota, this.deps.clock.currentTimeMillisUnsafe());
  }

  /// Active overage-credit state for session `keyOrRow` when its subscription profile has full window(s) and usable credits.
  overageNoticeOf(keyOrRow: string | SessionRow | null | undefined): OverageNoticeInfo | null {
    const row = typeof keyOrRow === "string" ? this.deps.store.getSession(keyOrRow) : keyOrRow;
    if (!row || !row.profile) return null;
    const config = this.deps.config();
    const profile = config.profiles.find((p) => p.id === row.profile);
    if (!profile || billedPerUse(profile)) return null;
    const now = this.deps.clock.currentTimeMillisUnsafe();
    const health = this.healthFor(profile.id, row.model);
    if (!usable(health, now) || withinWindows(health.quota, now) || !overageCredits(health.quota)) return null;
    const quota = health.quota;
    const full = windowsOf(quota).filter((w) => Number(w?.usedPercent) >= 100 && !(typeof w?.resetsAt === "number" && w.resetsAt <= now));
    if (full.length === 0) return null;
    const resets = full.map((w) => (typeof w?.resetsAt === "number" ? String(Math.trunc(w.resetsAt)) : `${w?.label ?? "w"}:none`)).sort();
    const starts = full.map((w) =>
      typeof w?.resetsAt === "number" && typeof w?.minutes === "number" && w.minutes > 0
        ? Math.min(now, Math.max(0, Math.trunc(w.resetsAt - w.minutes * 60_000)))
        : Math.max(0, now - 24 * 60 * 60_000),
    );
    const sinceMs = Math.max(...starts);
    const acctKey = this.accountKey(profile.id, health);
    const sameAccountIds = config.profiles.filter((p) => this.accountKey(p.id) === acctKey).map((p) => p.id);
    if (!sameAccountIds.includes(profile.id)) sameAccountIds.push(profile.id);
    const c = quota?.credits;
    return {
      profileId: profile.id,
      profileName: profile.name || profile.id,
      accountKey: acctKey,
      sameAccountIds,
      epochKey: resets.join(","),
      sinceMs,
      credits: {
        unlimited: c?.unlimited === true,
        balance: typeof c?.balance === "string" ? c.balance : typeof c?.balance === "number" ? String(c.balance) : null,
        ...(c?.overage === true ? { overage: true } : {}),
      },
    };
  }

  /// The reasoning levels every eligible account that has said offers for a model (a pinned account or chosen subset may
  /// offer more): automatic selection must work on every one, quota failover included. `allowed`: the profiles of the
  /// workspace asked for.
  modelEfforts(runtime: RuntimeKind, model: string | null, pinned: string | readonly string[] | null, allowed: (p: Profile) => boolean = () => true): string[] {
    const kept = typeof pinned === "string" ? new Set([pinned]) : Array.isArray(pinned) && pinned.length > 0 ? new Set(pinned) : null;
    const profiles = this.deps
      .config()
      .profiles.filter((p) => p.enabled !== false && p.runtimes.includes(runtime) && allowed(p))
      .filter((p) => kept === null || kept.has(p.id))
      .filter((p) => serves(p, model));
    // One that has reported no levels (its check not done, or failed) is not known to lack any: it does not hold back
    // those that have.
    const catalog = (p: Profile) => this.healthOf(p.id).check?.modelEfforts ?? null;
    const said = profiles.map((p) => reportedEfforts(runtime, model ?? p.model ?? null, catalog(p))).filter((levels) => levels !== null);
    return commonEfforts(said.length > 0 ? said : profiles.map((p) => availableEfforts(runtime, model ?? p.model ?? null, catalog(p))), runtime);
  }

  /// Checks a change (configure) and works out what it makes of the session: its profile(s) (and whether kept to one),
  /// its model and effort. Throws what is wrong with it, in `lang`.
  change(key: string, change: SessionChange, lang: Lang = stationLang()) {
    const { store } = this.deps;
    const t = (k: string, args?: Record<string, unknown>) => tr(lang, k, args);
    const row = store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) throw new Error(`session ${key} runs an unknown runtime ${row.runtime}`);
    const name = runtimeTitle(runtime);
    const config = this.deps.config();
    const nonEmpty = (v: string | null | undefined) => (v === undefined ? undefined : v === null || v === "" ? null : v);
    const normList = change.profiles === undefined
      ? undefined
      : change.profiles === null
        ? null
        : (() => {
            const list = [...new Set(change.profiles.map((x) => x.trim()).filter((x) => x !== ""))];
            return list.length > 0 ? list : null;
          })();
    // Profiles given keep the session to them (one: pinned); null gives the choice back to the station.
    const wantedSingle = change.repick === true && (change.profile === undefined || change.profile === null) && normList === undefined
      ? (row.profilePinned || change.profile === null ? null : undefined)
      : nonEmpty(change.profile);
    const wantedProfiles: string[] | null | undefined =
      normList !== undefined ? normList : wantedSingle !== undefined ? (wantedSingle === null ? null : [wantedSingle]) : undefined;
    const newModel = nonEmpty(change.model);
    const newEffort = nonEmpty(change.effort);
    const allowed = (p: Profile) => this.allows(key, p);
    if (change.runtime !== undefined && change.runtime !== row.runtime) {
      const target = runtimeNamed(change.runtime);
      if (!target) throw new Error(`unknown runtime ${change.runtime}`);
      if (config.disabledRuntimes.includes(target)) throw new Error(t("station.runtime.disabled", { runtime: runtimeTitle(target) }));
      const model = newModel ?? null;
      const all = config.profiles.filter((p) => p.runtimes.includes(target));
      const candidates = all.filter((p) => this.allows(key, p));
      if (candidates.length === 0) throw new Error(noProfileHere(lang, target, all));
      if (!candidates.some((p) => serves(p, model))) {
        throw new Error(model !== null ? t("station.session.noProfileForModel", { model, runtime: runtimeTitle(target) }) : `no profile has any model enabled for ${runtimeTitle(target)}`);
      }
      const pick = (pool: Profile[]) => {
        if (target !== "codex" || change.speed !== "ultrafast") return this.pick(pool, model, true, key);
        const eligible = pool.filter((p) => this.supportsUltrafast(p, model));
        if (eligible.length === 0) throw new Error(t("station.speed.ultrafast_unavailable"));
        return this.pick(eligible, model, true, key);
      };
      let picked: Profile | undefined;
      const nextProfiles = Array.isArray(wantedProfiles) ? wantedProfiles : null;
      if (nextProfiles !== null) {
        const subset: Profile[] = [];
        for (const id of nextProfiles) {
          const found = candidates.find((p) => p.id === id);
          if (!found) throw new Error(`unknown profile ${id}`);
          if (!serves(found, model)) {
            throw new Error(model !== null ? t("station.session.modelOff", { profile: found.name, model }) : `profile "${found.name}" has all models disabled`);
          }
          subset.push(found);
        }
        picked = subset.length === 1 ? subset[0] : pick(subset);
      } else {
        picked = pick(candidates);
      }
      if (!picked) throw new Error(`unknown profile ${nextProfiles?.[0] ?? ""}`);
      const effort = newEffort ?? null;
      if (effort !== null) {
        const efforts = this.modelEfforts(target, model, nextProfiles, allowed);
        if (!efforts.includes(effort)) throw new Error(t("station.profile.efforts", { runtime: runtimeTitle(target), efforts: efforts.join(t("station.list.separator")) }));
      }
      if (change.fast != null && !FAST_RUNTIMES.includes(target)) throw new Error(t("station.session.fastOpenAiOnly"));
      checkContext(target, change.context, lang);
      return { row, runtime: target, model, effort, profile: picked.id, profiles: nextProfiles, pinned: nextProfiles?.length === 1, repick: false };
    }
    if (change.fast !== undefined && change.fast !== null && !FAST_RUNTIMES.includes(runtime)) throw new Error(t("station.session.fastOpenAiOnly"));
    checkContext(runtime, change.context, lang);
    if (Array.isArray(wantedProfiles)) {
      const model = newModel !== undefined ? newModel : row.model;
      for (const id of wantedProfiles) {
        const next = config.profiles.find((p) => p.id === id);
        if (!next) throw new Error(`unknown profile ${id}`);
        if (next.enabled === false) throw new Error(t("station.profile.disabled", { profile: next.name }));
        if (!next.runtimes.includes(runtime)) throw new Error(t("station.profile.cannotRun", { profile: next.name, runtime: name }));
        if (!allowed(next)) throw new Error(t("station.profile.notHere", { profile: next.name }));
        if (!serves(next, model)) {
          throw new Error(model !== null ? t("station.session.modelOff", { profile: next.name, model }) : `profile "${next.name}" has all models disabled`);
        }
      }
    }
    let model = newModel !== undefined ? newModel : row.model;
    // Another spelling of its model is its model.
    const remodel = model !== null && row.model !== null ? !sameModel(model, row.model) : model !== row.model;
    if (!remodel) model = row.model;
    const effort = newEffort !== undefined ? newEffort : remodel ? null : row.effort;
    // What changes is checked; what stays is as it was.
    if (typeof newModel === "string" && model !== null && !config.profiles.some((p) => p.runtimes.includes(runtime) && allowed(p) && runs(p, model!))) {
      throw new Error(t("station.session.noProfileForModel", { model, runtime: name }));
    }
    const remodelProfiles = () => {
      if (row.profilePinned || !row.profiles || row.profiles.length === 0) return null;
      const kept = row.profiles.filter((id) => {
        const p = config.profiles.find((x) => x.id === id);
        return p !== undefined && p.runtimes.includes(runtime) && allowed(p) && serves(p, model);
      });
      return kept.length > 0 ? kept : null;
    };
    const nextProfiles: string[] | null | undefined = wantedProfiles !== undefined ? wantedProfiles : remodel ? remodelProfiles() : undefined;
    if (effort !== null && (newEffort !== undefined || wantedProfiles !== undefined || remodel)) {
      const effectiveProfiles = nextProfiles !== undefined ? nextProfiles : (row.profiles ?? (row.profilePinned ? [row.profile] : null));
      const efforts = this.modelEfforts(runtime, model, effectiveProfiles, allowed);
      if (!efforts.includes(effort)) throw new Error(t("station.profile.efforts", { runtime: name, efforts: efforts.join(t("station.list.separator")) }));
    }
    const profile = nextProfiles === undefined ? undefined : nextProfiles !== null && nextProfiles.length === 1 ? nextProfiles[0]! : null;
    const canRepick = change.repick === true && (nextProfiles === undefined ? !row.profilePinned : nextProfiles === null || nextProfiles.length > 1);
    return { row, runtime, model, effort, profile, profiles: nextProfiles, pinned: undefined, repick: canRepick };
  }
}

/// A model's name in words, as a runtime names it ("Fable") and as its id spells it (claude-fable-5-1).
const modelWords = (m: string) => m.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "");
const sameWords = (a: string, b: string) => modelWords(a).join(" ") === modelWords(b).join(" ");
/// A model's own window (`scoped`) that `model` runs under: its words all in the model's ("Argon" for gemini-4-argon).
const ownedBy = (w: any, model: string) => typeof w?.scope === "string" && modelWords(w.scope).every((x) => modelWords(modelKey(model)).includes(x));
