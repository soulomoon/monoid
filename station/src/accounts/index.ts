// The station's accounts: its profiles as the pages edit them, their checks and
// allowances, sign-ins, profiles on the machine's own login, the machine login's renewed token, and the models the
// automatic decisions may use (the Rust station's admin/edits.rs and decision.rs, the profile parts of admin/mod.rs and
// views.rs, and what server.rs wires for them).
//
// What changes is pushed: `onChange` hears each change the overview shows (a check, an allowance, a sign-in, the
// machine's logins); config.json's own changes are the ConfigFile's to tell. Kept on a timer only where nothing says
// when it changed:
// - allowances: every 5 minutes, while someone follows the events or a turn runs (`following`); the providers do not
//   tell when an allowance moves, and the pool picks by them. `followed()` asks the stale ones at once when the first
//   follower comes.
// - every profile checked 3 s after start (what changed while the station was off: keys revoked, logins expired).
// - the machine's logins: read again when the overview is read with a reading over 2 minutes old (machine.ts).
// - a sign-in times out after 15 minutes; a finished sign-in for a new profile is kept 15 minutes for its page.
// - an OpenCode Go profile signed in to the OpenCode Console: its token renewed some days before it runs out, looked at
//   shortly after start and every few hours (console.ts).
// - a Kimi Code profile signed in to Kimi: its token (minutes) renewed with half its life left, looked at every minute
//   (kimi.ts).
import { CONTEXT_RUNTIMES, contextAsked, contextDefaultOf } from "../sessions/context-cap.ts";
import { noModelsKey } from "../agents/model-servers.ts";
import { shareRefusal } from "../share/index.ts";
import { HERMES_MODEL_LIMIT } from "../agents/hermes.ts";
import { AgyNoCatalog, agyAccountFile, agyCompany, agyEmailIn, agyToken, classifyFailure as agyClassifyFailure, type AgyCatalog } from "../agents/agy.ts";
import { agyVerify } from "./agy-quota.ts";
import { expandDevinFusion } from "../agents/devin.ts";
import { type KiroMethod, kiroAccountFile, kiroMacSessionHome, kiroMethodNoted, noteKiroAccount } from "../agents/kiro.ts";
import { accountRestricted, failureOf, RUNTIME_KINDS, runtimeKind, runtimeLabel, type Profile as RuntimeProfile } from "../agents/runtime.ts";
import type { Clock } from "effect";
import { acpEnvValid, acpSpec } from "../agents/generic-acp-profile.ts";
import type { AcpProbe } from "../agents/generic-acp.ts";
import { createHash, randomBytes } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { access as accessFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Env, MachineToken } from "../agents/machine-logins.ts";
import { linkCodexAuthSoon } from "../agents/machine-logins.ts";
import { type AccessKind, accessKind, isKimiCode, KIMI_CODE, KIMI_CODE_GLOBAL, kimiSignedIn, profileVia, servedBy, type Runtime, takesFast, fastNeedsCredits, type Via } from "../agents/profiles.ts";
import { cleanEndpoint, endpoints, find, groupOf, LEGACY, SOURCES } from "../agents/providers.ts";
import { type Viewer, managesStation } from "../mesh/credential.ts";
import { pidAlive } from "../ops/group.ts";
import { sees } from "../store/rows.ts";
import { COLAB_SERVICE_ID, type ColabPoolEntry, colabPool, colabPoolActive, colabQuotaWithPool } from "./colab.ts";
import { maskValue, startEnv } from "../ops/agent-env.ts";
import type { ConfigFile } from "../ops/config.ts";
import { LANGS, type Lang, stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { allowedIn, concreteModelKey, hubConfig, modelDisabled, samePoolCopy, type HubConfig, type ModelPolicy, type PoolLocalSettings, type Profile } from "../sessions/config.ts";
import { key as modelKey } from "../../../shared/shapes/model-key.ts";
import { byDecisionPriority, type Capability, DECISION_TRIED, discover as discoverDecisions, fingerprint, profileFilesRead, resolvedModel, supportsDecision } from "../sessions/decision.ts";
import { type ProfileHealth, serves, usable } from "../sessions/pool.ts";
import { profileQuotaHour, type Store } from "../store/store.ts";
import { cacheSees, encodePaceCompact, hashPaceV2, paceCompactFull, paceLogicalCompactJson, paceView, paceViewV2, sameCacheBuckets, sameQuotaHours, sameSpeedQuarters, sameSpendHours, slicePaceTail, type PaceCompactFull, type PaceCompactLogical, type PaceCompactTail, type PaceProfileV2, type PaceResponseV2, type PaceView, type PaceViewV2 } from "./pace.ts";
import { matchesIfNoneMatch, s1aTag, viewerScopeOf } from "../api/s1a-tag.ts";
import { HOUR_MS, PACE_HOURS, SPEED_QUARTER_HOURS, type CacheBucket, type ProfileHoursReadRequest, type ProfileHoursReadResult, type QuotaHour, type SpeedQuarter, type SpendHour } from "../store/profile-hours.ts";
import { joinPath } from "../ops/paths.ts";
import { modelName } from "../ops/model-name.ts";
import { titleOf } from "../read/views.ts";
import { LEGACY_OPTIONS, policyFrom, savePolicy } from "../sessions/archive-policy.ts";
import { Fibers, wall, within } from "../ops/fibers.ts";
import { checkAutomaticDecisions } from "./check.ts";
import { CONSOLE_FILE, type ConsoleLogin, consoleIn, readConsole, RenewRefused, renewToken, writeConsole } from "./console.ts";
import { CURSOR, authFile as cursorAuthFile, cursorIn } from "./cursor.ts";
import { KIMI_AUTH, kimiAuthBase, kimiDue, kimiLoginAuthBase, readKimi, renewKimiToken, writeKimi } from "./kimi.ts";
import { LOGIN_BROWSER_FILE, type LoginCommands, type LoginJob, LoginManager } from "./login.ts";
import { codexAccountIdentity, codexClaimsIn, type MachineLogin, MachineLogins } from "./machine.ts";
import { catalog, facts } from "./catalog.ts";
import { uncheckOutdated } from "./models.ts";
import { type Bound, LEND_BOUND_MS, claudeOAuthToken, claudeTokenLoginIn } from "./oauth.ts";
import { checkedClaudeToken, ClaudeTokenRefused, giveClaudeToken } from "./claude-token.ts";
import { ULTRA_PLAN, noteUltraAccount, resolveUltraAccount, ultraAccountFile, ultraHarness, ultraOf } from "./ultra.ts";
import { accessKinds, checkProfile, devinAccountFile, devinNotedIn, grokAuthFile, grokEmailIn, keyed, loginCommand, needsKey, type ProfileCheck, type ProfileQuota, readKiroAccount, runtimesFor, runtimesOf, URLS, type Urls } from "./profiles.ts";
import { checkQuota, claudeRateLimitQuota, codexUsage, lentCodexUsage, machineUsage } from "./quota.ts";
import { type ClaudeProbe, claudeProbe } from "./claude-probe.ts";
import { claudeResetWith } from "./claude-reset.ts";
import { DEFAULT_SERVICES, serviceOf, type ServiceRegistry } from "./services.ts";
import { Refused as Refusal, codedRefusal, saidRefusal } from "../api/request.ts";
import { type NoticeCode, code, quote } from "../ops/notice-code.ts";

/// How long GET /profiles/pace goes on the last two hours' spending read again each minute before it reads all
/// PACE_HOURS of the spending and the allowances again: what lands in an older hour (the calls from before taken in,
/// usagefill; a home workspace's moved, usage-15m.ts moveUsage15m; a call written late) and what another process wrote
/// (the station before, in a handover) show by then.
const SPEND_FULL_REFRESH_MS = 15 * 60_000;
/// By profile, then hour, as the store's reads give them (store/profile-hours.ts); a stable sort keeps each hour's in theirs.
const byProfileHour = (a: { profile: string; hour: number }, b: { profile: string; hour: number }): number =>
  (a.profile < b.profile ? -1 : a.profile > b.profile ? 1 : 0) || a.hour - b.hour;

type QuotaCacheMutation = { kind: "upsert"; row: QuotaHour } | { kind: "delete"; profile: string };

type PaceReadPlan = {
  initial: boolean;
  minute: number;
  nowHour: number;
  fromHour: number;
  prevFromHour: number;
  nextMinute: boolean;
  full: boolean;
  readQuotas: boolean;
  readSpendFrom: number | null;
  readSpeedFrom: number | null;
  trimQuotasToWindow: boolean;
};

/// Applies a single committed `profile_quota_hours` upsert or profile deletion to a `(profile, hour)`-sorted cache
/// snapshot in O(N), matching `Store.setProfileQuota` and `Store.forgetProfileHours` without rereading SQLite.
function applyQuotaMutation(quotas: QuotaHour[], m: QuotaCacheMutation, fromHour: number): QuotaHour[] {
  if (m.kind === "delete") return quotas.filter((q) => q.profile !== m.profile);
  const row = m.row;
  const minForProfile = Math.max(fromHour, row.hour - PACE_HOURS);
  const out: QuotaHour[] = [];
  let inserted = row.hour < fromHour;
  for (const q of quotas) {
    if (q.profile === row.profile) {
      if (q.hour < minForProfile || q.hour === row.hour) continue;
      if (!inserted && q.hour > row.hour) {
        out.push(row);
        inserted = true;
      }
      out.push(q);
    } else {
      if (!inserted && q.profile > row.profile) {
        out.push(row);
        inserted = true;
      }
      out.push(q);
    }
  }
  if (!inserted) out.push(row);
  return out;
}

export { checkConfig } from "./check.ts";
export { LOGIN_BROWSER_FILE };
export type { LoginJob, MachineLogin, ProfileCheck, ProfileQuota };

type Json = any;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/// How often allowances are asked again while someone follows.
const QUOTA_EVERY_MS = 5 * 60_000;
/// How long an allowance read stands while its provider gives no answer (six rounds): past it the failure is said, so
/// a station long off the network says that, not an allowance of hours ago (the user, 2026-11-11).
const QUOTA_STANDS_MS = 30 * 60_000;
/// How old the allowance of a `claude setup-token` login may grow before a probe asks it again (claude-probe.ts): each
/// probe is a turn of its own on the account, so its rounds, and borrowers asking, do not ask it oftener. The pool
/// passes a profile over as spent as long (sessions/accounts.ts SPENT_FOR_MS).
const PROBE_EVERY_MS = 60 * 60_000;
/// How soon a person asking the same allowance again by hand has it probed again.
const PROBE_AGAIN_MS = 60_000;
/// A Claude token handed to a process (or lent to another station) that cannot renew it is renewed first when it would
/// last less than this, so it is not swapped soon after.
const HANDED_MARGIN_MS = 3600_000;
const CHECK_ON_START_MS = 3_000;
/// How long background profile check/quota DB writes coalesce into one SQLite transaction (burst debouncing).
const STATUS_WRITE_BATCH_MS = 250;
/// Backoff before retrying a failed background profile_status/profile_quota_hours batch commit.
const STATUS_WRITE_RETRY_MS = 1_000;
/// Whether two profile checks carry identical content apart from their `checkedAt` stamp (and `before` was already
/// stamped and kept), so unchanged background rechecks skip redundant SQLite commits and overview pushes.
function sameProfileCheck(before: ProfileCheck | undefined, next: ProfileCheck): boolean {
  if (before === undefined || before.checkedAt <= 0) return false;
  return JSON.stringify({ ...before, checkedAt: 0 }) === JSON.stringify({ ...next, checkedAt: 0 });
}

/// Bucket size for normalizing sub-minute server jitter in quota reset/expiry timestamps (`resetsAt`, `resetExpiries`,
/// `resets[].expiries`) during dedup comparisons (e.g. Anthropic `/api/oauth/usage` jitters `resets_at` by +/-500 ms
/// around exact whole minutes on every 5-minute poll). Raw wire/persisted payloads retain exact upstream ms.
const QUOTA_RESET_BUCKET_MS = 60_000;

function normalizeQuotaResetStamp(v: unknown, refAt?: number): unknown {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return v;
  // Near the reset boundary (`|v - refAt| <= 60s`), keep exact ms so expiry transitions across `now`
  // (e.g. `now - 410ms` vs `now + 504ms` on a 100%-used window) never collapse into the same minute bucket.
  if (typeof refAt === "number" && Number.isFinite(refAt) && Math.abs(v - refAt) <= QUOTA_RESET_BUCKET_MS) {
    return v;
  }
  return `m:${Math.max(1, Math.round(v / QUOTA_RESET_BUCKET_MS))}`;
}

function normalizeQuotaWindows(v: unknown, refAt?: number): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((w) => {
    if (w === null || typeof w !== "object" || Array.isArray(w) || !Object.hasOwn(w, "resetsAt")) return w;
    const rec = w as Record<string, unknown>;
    const norm = normalizeQuotaResetStamp(rec.resetsAt, refAt);
    return norm === rec.resetsAt ? w : { ...rec, resetsAt: norm };
  });
}

function normalizeQuotaResets(v: unknown, refAt?: number): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((r) => {
    if (r === null || typeof r !== "object" || Array.isArray(r) || !Array.isArray((r as Record<string, unknown>).expiries)) return r;
    const rec = r as Record<string, unknown>;
    return { ...rec, expiries: (rec.expiries as unknown[]).map((e) => normalizeQuotaResetStamp(e, refAt)) };
  });
}

function normalizeQuotaComparableFields(quota: Record<string, unknown>, refAt?: number): Record<string, unknown> {
  let copy: Record<string, unknown> | null = null;
  if (Array.isArray(quota.windows)) {
    copy ??= { ...quota };
    copy.windows = normalizeQuotaWindows(quota.windows, refAt);
  }
  if (Array.isArray(quota.scoped)) {
    copy ??= { ...quota };
    copy.scoped = normalizeQuotaWindows(quota.scoped, refAt);
  }
  if (Array.isArray(quota.resetExpiries)) {
    copy ??= { ...quota };
    copy.resetExpiries = quota.resetExpiries.map((e) => normalizeQuotaResetStamp(e, refAt));
  }
  if (Array.isArray(quota.resets)) {
    copy ??= { ...quota };
    copy.resets = normalizeQuotaResets(quota.resets, refAt);
  }
  return copy ?? quota;
}

/// Whether two profile quota readings carry identical content apart from their `checkedAt` stamp (and sub-minute
/// `resetsAt`/expiry jitter away from `now`) within the same hour, and do not flip `quota.checkedAt > check.checkedAt`
/// plan precedence.
function sameProfileQuota(before: ProfileQuota | undefined, next: ProfileQuota, checkAt?: number, now?: number): boolean {
  if (before === undefined || before.checkedAt <= 0) return false;
  if (Math.floor(before.checkedAt / 3_600_000) !== Math.floor(next.checkedAt / 3_600_000)) return false;
  if (typeof checkAt === "number" && (before.checkedAt > checkAt) !== (next.checkedAt > checkAt)) return false;
  const refAt = now ?? next.checkedAt;
  return (
    JSON.stringify({ ...normalizeQuotaComparableFields(before as Record<string, unknown>, refAt), checkedAt: 0 }) ===
    JSON.stringify({ ...normalizeQuotaComparableFields(next as Record<string, unknown>, refAt), checkedAt: 0 })
  );
}

/// How many `share.status` asks go to one host at once: a round over a large pool asked every borrowed account at once,
/// and on a slow relay the host's answers ran past the mesh's 30 s deadline, marking the whole host unreachable.
const BORROWED_ASKS_PER_HOST = 4;
/// How long a host lending a profile waits for its allowance to be read again before telling a borrower the one it has
/// (the read goes on behind for the next ask): a slow provider must not keep the borrower past its 30 s deadline.
const LENT_QUOTA_WAIT_MS = 5_000;
/// How long what a profile's home says (`HomeSays`) is shown as last read before it is read again (off the thread).
const HOMES_EVERY_MS = 10_000;
/// An OpenCode Console token (30 days) is renewed when it has less than this left, looked at this often: renewing ends
/// the token the runtimes were given, so it is done seldom, long before it would run out.
const CONSOLE_RENEW_BEFORE_MS = 7 * 86_400_000;
const CONSOLE_RENEW_EVERY_MS = 6 * 3600_000;
/// How often the Kimi Code sign-ins' tokens (minutes) are looked at (kimi.ts kimiDue says which to renew).
const KIMI_RENEW_EVERY_MS = 60_000;
const PENDING_KEPT_MS = 15 * 60_000;
/// Default active-session cap automatically applied to newly signed-in subscription profiles.
export const DEFAULT_NEW_SUBSCRIPTION_MAX_CONCURRENT_SESSIONS = 8;
/// The checks the policy page counts: of the last days, and the chats it names for each option at most.
const POLICY_DAYS = 7;
const POLICY_CHATS = 20;

/// What the pages are refused, and with which status (admin/mod.rs `http_error`): the routes' own.
export { Refusal };

/// What a check is asked: the account and where it signs in (its home, or a trial one for a key being tried).
export type CheckRequest = { runtime?: Runtime; kind: AccessKind; key: string; via: Via; service?: string; profile?: Profile; home: string; machine: boolean; login?: boolean; recheck?: boolean };

/// The subscription runtimes whose allowance is read (quota.ts): a login of theirs still good answers it.
const QUOTA_RUNTIMES: readonly (Runtime | undefined)[] = ["claude", "codex", "agy", "cursor", "grok"];

/// A subscription's login found over or account restricted here, for the workspace's managers (`station`: the station
/// whose login it is, a borrowed one's host; `restricted`: provider restricted the account, FB-68).
export type LoginLost = { id: string; profile: Profile; station: string | null; restricted?: boolean };

/// The profile's codex app-server, for what only it says (the agents' CodexDriver: rateLimits, resetQuota, models).
export type CodexAccess = {
  rateLimits(profile: Profile): Promise<Json>;
  resetQuota(profile: Profile, key: string): Promise<Json>;
  models(profile: Profile): Promise<{ models: string[]; efforts: Map<string, string[]>; defaults?: Map<string, string>; ultrafastModels?: string[] }>;
  loginChanged?(profileId: string): Promise<void>;
};

export type AccountsDeps = {
  data: string;
  store: Store;
  config: ConfigFile;
  /// Off-main-thread reader for `GET /profiles/pace` (`Readers.profileHours`). Absent in sync unit tests, which fall
  /// back to `store`.
  readProfileHours?: (req: ProfileHoursReadRequest, signal?: AbortSignal) => Promise<ProfileHoursReadResult>;
  /// The hub, whose account pool picks profiles by their checks and allowances (and knows which ran out lately).
  /// Starts reviewing the done chats no decision has answered (review.ts): how many, or null without a usable model.
  reviewUndecided?: () => number | null | Promise<number | null>;
  hub?: {
    accounts: {
      setHealth(health: (id: string) => ProfileHealth): void;
      healthOf(id: string): ProfileHealth;
      healthReader?(): (id: string) => ProfileHealth;
      setRecheck?(recheck: (id: string, force?: boolean, reason?: string) => Promise<unknown>): void;
      setKeyReady?(keyReady: (profile: Profile) => Promise<NoticeCode | null>): void;
      setRefreshModels?(refresh: (id: string) => unknown): void;
      setQuotaAgain?(read: (id: string) => Promise<unknown>): void;
      clearCreditCooldown?(id: string): void;
      resetAllowance?(id: string): void;
      forgetProfileSpent?(id: string, accountKey?: string): void;
      accountKeyOf?(id: string): string;
      /// Whether a turn runs on the profile now.
      profileActive?(id: string): boolean;
    };
    /// A profile was deleted, disabled, or withheld from workspaces: its sessions are taken on by another, or stopped.
    profileGone?(id: string, workspaces?: readonly string[]): Promise<void>;
    /// A manual reset lets sessions waiting on this account continue.
    allowanceReset?(id: string): void | Promise<void>;
    /// A profile's allowance was updated: active sessions that crossed into overage credits are told once.
    quotaUpdated?(id: string): void;
    /// A profile signed in anew (here, or on the station it is borrowed from): its sessions' processes, which keep the
    /// sign-in they started with, are started again (an idle one now, a busy one once its turn is over).
    profileLoginChanged?(id: string): void | Promise<void>;
  };
  /// The codex driver, once there.
  codex?: () => CodexAccess | undefined;
  /// Hermes reports its configured providers and model IDs in ACP session/new (no model turn).
  hermes?: () => { models(profile: Profile): Promise<string[]> } | undefined;
  /// The Antigravity CLI says whether it is signed in, and the models it offers, in ACP session/new (no model turn).
  agy?: () => { models(profile: Profile): Promise<string[]>; catalog?(profile: Profile): Promise<AgyCatalog> } | undefined;
  /// Copilot's SDK lists every model its GitHub account may use (agents/copilot.ts).
  copilot?: () => { models(profile: Profile): Promise<string[]> } | undefined;
  /// Kiro CLI lists its available models via ACP session/new when checking env profiles or fallback.
  kiro?: () => { models(profile: Profile): Promise<string[]>; catalog?(profile: Profile): Promise<{ models: string[]; efforts?: Record<string, string[]>; defaults?: Record<string, string> }> } | undefined;
  /// fx says the models it offers, and the levels of each it sets, in ACP session/new (no model turn).
  acp?: () => { probe(profile: RuntimeProfile): Promise<AcpProbe> } | undefined;
  fx?: () => { catalog(profile: Profile): Promise<{ models: string[]; efforts: Record<string, string[]> }> } | undefined;
  /// CodeBuddy reports its model inventory through ACP without running a model turn.
  codebuddy?: () => { models(profile: Profile): Promise<string[]> } | undefined;
  /// Whether someone follows the events or a turn runs (allowances are asked again on a round only then).
  following?: () => boolean;
  /// The station's environment (where the machine's logins are, and the CLIs found); process.env by default.
  env?: Env;
  /// The installed Claude Code's version (updates.ts), which a Claude subscription's limit resets are asked as.
  claudeVersion?: () => string | null;
  loginCommands?: LoginCommands;
  urls?: Urls;
  /// Tests: how a profile is checked, its allowance read (null: nobody can ask), its reset asked, its decisions found.
  check?: (request: CheckRequest, lang: Lang) => Promise<ProfileCheck>;
  quota?: ((profile: Profile) => Promise<ProfileQuota>) | null;
  /// Tests: what a probe of a `claude setup-token` login's allowance tells (claude-probe.ts).
  claudeProbe?: (profile: Profile) => Promise<ClaudeProbe>;
  resetQuota?: ((profile: Profile, key: string, kind: string | null) => Promise<Json>) | null;
  discover?: (profile: Profile, check: ProfileCheck) => Promise<Capability>;
  /// The machine's logins (null: none to read); read in `env` with their allowances by default.
  machine?: MachineLogins | null;
  /// Check every profile shortly after start (the real station; tests leave it off).
  checkOnStart?: boolean;
  /// Its time (a TestClock in tests).
  clock?: Clock.Clock;
  /// The workspaces the station is in, its home one first; none by default.
  workspaces?: () => string[];
  /// Service profile adapters for non-agent-runtime accounts (`access.kind === "service"`).
  services?: ServiceRegistry;
  /// A subscription's login newly found over (one that had signed in, or a runtime was refused on): the workspace's
  /// managers are told to sign it in again (cloud/notify.ts `notifyProfileLogin`). A borrowed one's only where its host
  /// did not say so itself (a host from before, or one not answering), as the host tells its own.
  loginLost?: (lost: LoginLost) => void;
  /// Its login good again (signed in anew, or checked so): told again at once the next time it is over.
  loginBack?: (id: string) => void;
  /// Profiles other stations share with this one (share/index.ts): how they are doing is their host's to say, and
  /// what the overview says of each profile's sharing. `recheck`: its host asks its provider again first.
  /// The model servers this station starts itself (agents/model-servers.ts): whether one can run here, where it listens
  /// while it runs (never started for a check), and its state for its profiles' rows.
  modelServers?: {
    offered(id: string): boolean;
    missing(id: string, lang?: Lang): Promise<string | null>;
    running(id: string): string | undefined;
    view(id: string, lang?: Lang): { state: string; error?: string } | undefined;
    /// `work` on its address, started first where it is not running and counted as used meanwhile: only for what a
    /// person asks (adding an account on it, pressing its check), never for a check of the station's own.
    use<A>(id: string, work: (address: string) => Promise<A>): Promise<A>;
  };
  shared?: {
    status(profile: Profile, recheck?: boolean, restricted?: string): Promise<{ check: Json; quota: Json; quotaUnanswered?: boolean }>;
    /// `workspace`: the viewer's, whose stations alone it names (null: all).
    view(profile: Json, workspace: string | null): Json | null;
    lendCodex?(profile: Profile, rejected: boolean): Promise<number>;
    /// A borrowed Antigravity CLI subscription's sign-in written with what its host lends now.
    lendAgy?(profile: Profile, rejected: boolean): Promise<number>;
    quotaReset?(profile: Profile, key: string): Promise<void>;
    /// A borrowed Claude subscription's token, lent by its host (to use one of its resets with).
    lendClaude?(profile: Profile, rejected?: string): Promise<MachineToken>;
    /// Whether a borrowed profile's host station did not answer a recent share request.
    isHostUnreachable?(profile: Profile): boolean;
    /// A sign-in changed here: its copies on other stations are told (`profileId`: a profile signed in anew).
    loginUpdated?(profileId?: string): void;
    /// A hosted profile's availability changed (restricted or recovered, FB-68): copies on other stations are told.
    statusUpdated?(profileId: string): void;
    /// Whether the station the profile is another's of did not answer lately.
    hostName?(profile: Json): string | null;
  };
};

/// A sign-in with no profile yet: its runtime, its home while signing in, who started it, what it made.
/// `access`: an OpenCode Go profile signed in to the OpenCode Console, or a Kimi Code one to Kimi (absent: the runtime's
/// subscription). `kiro`: how a Kiro one signs in.
/// `plan`: a subscription's plan where it names one (ultra.ts: the Google AI Ultra plan's), kept in the profile made.
/// `committing`: its profile being made (its home moved, the profile saved): not to be dropped then.
type Pending = { runtime?: Runtime; service?: string; access?: "opencode-go" | "kimi-code" | "kimi-code-global" | "agy-enterprise"; kiro?: KiroMethod; plan?: string; home: string; by: Viewer; created: string | null; error: string | null; committing?: boolean; pool?: boolean };

/// `login.new`'s `access` for each way a Kiro account is signed in to.
const KIRO_ACCESS: Record<string, KiroMethod> = { "kiro-google": "google", "kiro-github": "github", "kiro-builder-id": "builder-id" };

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const manages = managesStation;
export function isHomeManager(viewer: Viewer, homeWorkspace: string | null): boolean {
  return manages(viewer) && viewer.home !== false && (homeWorkspace === null || viewer.workspace === homeWorkspace);
}
const runtimeOf = (v: unknown): Runtime | undefined => runtimeKind(v);
const ACCESS_KINDS: AccessKind[] = ["subscription", "opencode-go", "anthropic-api", "env", "api-provider", "service"];
const accessKindOf = (v: unknown): AccessKind | undefined => (ACCESS_KINDS.includes(v as AccessKind) ? (v as AccessKind) : undefined);
/// admin/mod.rs Input::text: JavaScript's String(x ?? "").
const text = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
const named = (runtime: Runtime) => runtimeLabel(runtime);
/// A copy of a profile another station shares (share/index.ts): edited, checked and signed in only there.
export const borrowed = (p: Json): boolean => isObject(p?.share) && p.share.borrowed === true;

const SUBSCRIPTION_NAME_KEYS: Partial<Record<Runtime, string>> = {
  claude: "station.profile.claudeSubscription",
  codex: "station.profile.chatgptSubscription",
  grok: "station.profile.grokSubscription",
  cursor: "station.profile.cursorSubscription",
  devin: "station.profile.devinSubscription",
  agy: "station.profile.agySubscription",
  kiro: "station.profile.kiroSubscription",
};

/// Whether `p`'s saved name is still one of the generic fallback names written when a subscription sign-in had no
/// email on disk yet (e.g. `Kiro 账号` / `Kiro account` in any supported language), rather than a person's custom name.
export function isDefaultSubscriptionName(p: Json): boolean {
  if (accessKind(p) !== "subscription") return false;
  const name = typeof p?.name === "string" ? p.name : "";
  if (name === "") return false;
  const runtime = runtimeOf(p?.runtime);
  if (runtime === undefined) return false;
  const keys: string[] = [];
  const key = SUBSCRIPTION_NAME_KEYS[runtime];
  if (key !== undefined) keys.push(key);
  if (runtime === "agy" && isObject(p?.access) && p.access.enterprise === true) keys.push("station.profile.agyEnterpriseSubscription");
  // (the Google AI Ultra plan's names its harness: ultra.ts)
  const ultra = ultraOf(runtime, p?.access) !== undefined && LANGS.some((l) => tr(l, "station.profile.ultraSubscription", { runtime: named(runtime) }) === name);
  return ultra || keys.some((k) => LANGS.some((l) => tr(l, k) === name));
}

/// Which login a borrowed Codex process will read, without keeping its tokens in memory or logs.
async function lentLoginVersion(home: string): Promise<string | null> {
  try {
    const tokens = JSON.parse(await readFile(join(home, "auth.json"), "utf8"))?.tokens;
    return createHash("sha256").update(JSON.stringify([tokens?.id_token, tokens?.access_token, tokens?.account_id])).digest("hex");
  } catch {
    return null;
  }
}

/// What a profile's home says, as the overview shows it: whether it is there, and whose account its files say (a
/// subscription's, or a console sign-in's).
type HomeSays = { exists: boolean; email: string | null };

/// What a profile's home is read for: the home, and what in it says whose account it is.
function homeAsked(p: Json): { home: string; runtime?: Runtime; service?: string; files: "account" | "console" | "service" | null } {
  const kind = accessKind(p);
  const service = serviceOf(p);
  const files =
    kind === "service"
      ? (service !== undefined ? "service" : null)
      : kind === "subscription"
        ? (borrowed(p) ? null : "account")
        : isObject(p.access) && p.access.login === true
          ? "console"
          : null;
  return {
    home: String(p.home ?? ""),
    ...(p.runtime !== undefined ? { runtime: p.runtime } : {}),
    ...(service !== undefined ? { service } : {}),
    files,
  };
}

/// `homeAsked`'s answer, read off the thread (fs/promises).
async function homeSaysSoon(p: Json, services: ServiceRegistry = DEFAULT_SERVICES): Promise<HomeSays> {
  const { home, runtime, service, files } = homeAsked(p);
  const email =
    files === "account" && runtime !== undefined
      ? await accountEmailSoon(runtime, home)
      : files === "console"
        ? await emailInSoon([consoleFile(home)])
        : files === "service" && service !== undefined
          ? ((await services.get(service)?.identity(home)) ?? null)
          : null;
  return { exists: await accessFile(home).then(() => true, () => false), email };
}

export class Accounts {
  readonly logins: LoginManager;
  readonly machine: MachineLogins | null;
  private checks = new Map<string, ProfileCheck>();
  private quotas = new Map<string, ProfileQuota>();
  /// Each Google Colab profile's active/warm pool VMs, as the pool said it when last read (`colabHeldSoon`):
  /// told each viewer of that chat's workspace alone (`profilesView`), never kept with its quota.
  #colabActive = new Map<string, ReadonlyMap<string, ColabPoolEntry>>();
  #colabPoolSig = "";
  #colabActiveIds = new Map<string, string>();
  #colabWatch: FSWatcher | null = null;
  #colabCoalesce: (() => void) | null = null;
  #colabSyncChain: Promise<void> = Promise.resolve();
  private quotaBusy = new Map<string, Promise<void>>();
  /// The checks devices asked that are under way, by what was asked (`askedCheck`).
  private checksAsked = new Map<string, Promise<ProfileCheck>>();
  /// The profiles whose allowance was last asked without an answer while the one read before stood: what was said of
  /// it (told to a person who asks it again: askedQuota) and when (it is not asked again before the next round).
  private quotaUnanswered = new Map<string, { detail: string; at: number }>();
  /// Each profile's checks in the order they started, and the latest kept (`check`).
  private checksStarted = new Map<string, number>();
  private checksKept = new Map<string, number>();
  /// A host on an older version may know the reset count but not the cards' expiries. Try the borrowed login at most
  /// once a round for the same count, including when the provider cannot supply all of the details.
  private resetDetailsAsked = new Map<string, { at: number; count: number }>();
  /// A quota read started before a Codex sign-in must not replace the new login's status.
  private loginGeneration = new Map<string, number>();
  /// The login generation the allowance kept of a `claude setup-token` login (a probe's: #tokenQuota; its turns':
  /// claudeRateLimit) was told of, where not the first: it stands until that login is replaced.
  #toldBy = new Map<string, number>();
  /// Those logins' probes on their way, and when each was last probed (of which login generation).
  #probing = new Set<string>();
  #probedAt = new Map<string, { generation: number; at: number }>();
  /// How many times each such allowance was told: a probe that started before its turns told it is not kept over that.
  #toldCount = new Map<string, number>();
  /// The last changed borrowed login whose app-servers were told to reload it.
  private borrowedLogin = new Map<string, string | null>();
  /// Logins a runtime was refused on and a recheck found over (FB-44), with what is said and the allowance's `checkedAt`
  /// then: kept signed out through checks that say otherwise (a borrowed one's host from before answers what it had)
  /// until it signs in anew, its share changes, or an allowance read after says it works.
  private authRevoked = new Map<string, { detail: string; quota: ProfileQuota | undefined; quotaAt: number }>();
  /// OpenCode Console and Kimi tokens being renewed, by profile (a refresh token is spent once).
  private renewing = new Map<string, Promise<void>>();
  /// Kimi sign-ins whose token file the minute renewal last found unreadable: said once, until one is read again
  /// (`renewKimis`). A home that stays unreadable is one fault, not one a minute.
  private kimiUnreadable = new Set<string>();
  /// The sign-ins for new profiles being settled (pendingChanged), by id: whether it was told again meanwhile.
  private settling = new Map<string, boolean>();
  private pending = new Map<string, Pending>();
  /// Ids of profiles being made (their home moved or linked, not yet saved): taken, as a saved one's.
  private readonly making = new Set<string>();
  /// Profiles whose default placeholder name is being upgraded to their discovered account email.
  private readonly renaming = new Set<string>();
  /// Which Codex account each Codex subscription profile is signed in to, as its auth.json last said (read off the
  /// thread: `codexAccountRead`), and the reads under way.
  private readonly codexAccounts = new Map<string, { home: string; account: string | null }>();
  private readonly codexAccountReads = new Map<string, { home: string; read: Promise<void> }>();
  private borrowedUnreachableLogged = new Set<string>();
  private borrowFailed = new Set<string>();
  /// The `share.status` asks going to each host now, and those waiting their turn (`BORROWED_ASKS_PER_HOST`).
  private readonly hostAsks = new Map<string, { running: number; waiting: (() => void)[] }>();
  /// Borrowed profiles being checked again after their host answered again (`recheckBorrowed`): not asked twice at once.
  private readonly rechecking = new Set<string>();
  /// What each profile's home said when last read (`HomeSays`), by profile, with what it was read for: the overview is
  /// made again at each change for each viewer, and read every profile's files on the thread each time (a few dozen
  /// calls; seconds on a machine short of memory). Read again off the thread as it is made, at most every
  /// HOMES_EVERY_MS, and as a sign-in ends.
  private homes = new Map<string, { asked: string; says: HomeSays }>();
  private homesRead = 0;
  private homesReading = false;
  /// The reads of a home under way, by profile and what it is read for: begun at `since` (`homeVersion(id)`), and
  /// whether what it finds is to be told (one asked by a view that showed nothing yet).
  private readonly homeReads = new Map<string, { since: number; tell: boolean; read: Promise<void> }>();
  /// Closed: nothing read after is told.
  private closed = false;
  /// Coalesced profile_status / profile_quota_hours DB writes waiting for their single-transaction flush.
  #pendingStatusWrites = new Map<string, { check?: ProfileCheck; quota?: Json; quotaHours?: Map<number, QuotaHour> }>();
  #flushStatusStop: (() => void) | null = null;
  /// Per-profile counter bumped when a sign-in or check changes what that profile's home says, so a reading of that
  /// profile begun before is not kept without invalidating concurrent reads of other profiles.
  private readonly homesChanged = new Map<string, number>();
  private listeners = new Set<() => void>();
  private background: Fibers;
  private stops: (() => void)[] = [];
  private readonly urls: Urls;
  private readonly services: ServiceRegistry;
  private readonly checkFn: (request: CheckRequest, lang: Lang) => Promise<ProfileCheck>;
  private readonly quotaFn: ((profile: Profile) => Promise<ProfileQuota>) | null;
  private readonly probeFn: (profile: Profile) => Promise<ClaudeProbe>;
  private readonly resetFn: ((profile: Profile, key: string, kind: string | null) => Promise<Json>) | null;
  private readonly discoverFn: (profile: Profile, check: ProfileCheck) => Promise<Capability>;

  private deps: AccountsDeps;

  /// The station's environment with the variables set for what it starts for its agents (ops/agent-env.ts): the CLIs
  /// it checks profiles with run in it.
  private get env(): Env {
    return this.deps.env ?? (startEnv() as Env);
  }

  constructor(deps: AccountsDeps) {
    this.deps = deps;
    this.background = new Fibers("accounts", deps.clock);
    this.urls = deps.urls ?? URLS;
    this.services = deps.services ?? DEFAULT_SERVICES;
    // A Cursor sign-in's key is named for this machine in the person's Cursor dashboard (accounts/cursor.ts).
    this.logins = new LoginManager(deps.data, deps.loginCommands, undefined, deps.clock, this.urls.console, this.urls.cursor ?? CURSOR, () => `still.fail · ${hostname()}`, this.urls.kimi ?? KIMI_AUTH);
    this.logins.setStateFile((id) => this.loginStateFile(id));
    this.machine =
      deps.machine !== undefined ? deps.machine : new MachineLogins(this.env, (runtime, env) => machineUsage(runtime, env, this.urls, undefined, deps.claudeVersion?.() ?? null), undefined, deps.clock);
    this.checkFn =
      deps.check ?? ((request, lang) => checkProfile({ ...request, services: this.services, env: this.env, machineToken: (env, rejected) => this.machineToken(env, rejected), urls: this.urls, lang, claudeVersion: deps.claudeVersion?.() ?? null }));
    this.quotaFn =
      deps.quota !== undefined
        ? deps.quota
        : (profile) => {
            const codex = deps.codex?.();
            return checkQuota(profile, this.env, codex ? (p) => codex.rateLimits(p) : undefined, this.urls, stationLang(), deps.claudeVersion?.() ?? null, this.services, deps.data);
          };
    this.probeFn =
      deps.claudeProbe ??
      (async (profile) => {
        const { token } = await this.claudeToken(profile);
        return claudeProbe(this.env, profile.home, token);
      });
    this.resetFn =
      deps.resetQuota !== undefined
        ? deps.resetQuota
        : (profile, key, kind) => {
            if (profile.runtime === "claude") return this.claudeReset(profile, key, kind);
            const codex = deps.codex?.();
            if (!codex) throw new Refusal(503, tr(stationLang(), "station.quota.resetUnsupported"));
            return codex.resetQuota(profile, key);
          };
    this.discoverFn = deps.discover ?? ((profile, check) => discoverDecisions(profile, check, this.background.clock));
    // What the last run learned about profiles shows until they are checked again.
    for (const [id, status] of deps.store.profileStatus()) {
      if (isObject(status.check)) {
        this.checks.set(id, status.check as ProfileCheck);
        this.checksChanged++;
      }
      if (isObject(status.quota)) this.quotas.set(id, status.quota as ProfileQuota);
    }
    if (typeof deps.store.onBeforeProfileStatusRead === "function") {
      this.stops.push(deps.store.onBeforeProfileStatusRead(() => this.flushStatusWrites(true)));
    }
  }

  /// Starts what runs on its own: the pool told of profiles' health, the outdated models unchecked, sign-ins
  /// followed, the checks after start, the allowance rounds, the machine's logins read.
  start() {
    this.deps.hub?.accounts.setHealth((id) => this.health(id));
    // (which Codex account each is on, for the pool's first picks)
    void this.codexAccountsRead().catch(() => {});
    this.deps.hub?.accounts.setRecheck?.((id, force, reason) => this.recheckProfile(id, force === true, reason));
    this.deps.hub?.accounts.setKeyReady?.((profile) => this.keyReady(profile));
    this.deps.hub?.accounts.setRefreshModels?.((id) => this.refreshModels(id));
    // Asked after a turn failed for no reason its words gave: the one on its way waited for, else a new one.
    this.deps.hub?.accounts.setQuotaAgain?.(async (id) => {
      const busy = this.quotaBusy.get(id);
      if (busy) await busy;
      else await this.readQuota(id, false);
    });
    this.#unchecking = this.uncheckOutdated().catch(() => {});
    // A finished sign-in changes what the profile can do; it is checked again right away.
    this.stops.push(
      this.logins.changes((id) => {
        // What its home says, read anew at the next view.
        this.invalidateHome(id);
        const pending = this.pending.has(id);
        const job = this.logins.get(id);
        this.changed();
        if (pending) this.background.spawn(() => this.pendingChanged(id));
        else if (job?.state === "done")
          this.background.spawn(async () => {
            // An OpenCode sign-in of a profile there is: its token is its key from now on, before it is checked.
            if (job.provider === "opencode" && (await this.signedInConsole(id, job.startedAt))) this.changed();
            const existing = this.profile(id);
            const ultra = existing !== undefined ? ultraOf(existing.runtime, existing.access) : undefined;
            if (ultra !== undefined && existing !== undefined) {
              await noteUltraAccount(ultra, existing.home, { signedInAt: this.background.now() }).catch(() => {});
            }
            this.afterSignIn(id, job.startedAt);
          });
      }),
    );
    if (this.machine) {
      // A profile on the machine's login is as that login is: one signed in, out or to another account in a terminal is
      // checked again, so its last check (signed out, say) does not outlive the login it was of. The first reading
      // after start is the start's checks'.
      const said = (runtime: string) => JSON.stringify(this.machine!.get().filter((l) => l.runtime === runtime).map((l) => [l.loggedIn, l.email, l.plan, l.usable]));
      let last: Map<string, string> | null = null;
      this.stops.push(
        this.machine.changes(() => {
          this.changed();
          const before = last;
          last = new Map(["claude", "codex"].map((r) => [r, said(r)]));
          // The first reading can arrive after sharing starts; its identity and later sign-ins must reach borrowers.
          if (before === null || [...last].some(([runtime, value]) => before.get(runtime) !== value)) this.deps.shared?.loginUpdated?.();
          if (before === null) {
            // The first reading can finish after a start-up check. If it knows a more specific tier, recheck that
            // profile so its view and any borrowed copy get the machine login's tier.
            for (const p of this.profiles()) {
              if (p.machine !== true) continue;
              const check = this.checks.get(p.id);
              const login = this.machine!.get().find((l) => l.runtime === p.runtime && l.loggedIn);
              if (check?.state === "ok" && login?.plan && check.plan !== login.plan) this.afterSignIn(p.id);
            }
            return;
          }
          for (const p of this.profiles()) if (p.machine === true && p.runtime !== undefined && before.get(p.runtime) !== last.get(p.runtime)) this.afterSignIn(p.id);
        }),
      );
      this.background.spawn(() => this.machine!.refresh());
    }
    if (this.deps.checkOnStart !== false) {
      this.background.after(CHECK_ON_START_MS, () => {
        for (const p of this.profiles()) if (p.enabled !== false) this.background.spawn(() => this.check(p.id, stationLang(), false, true));
        this.renewConsoles();
      });
    }
    this.background.every(CONSOLE_RENEW_EVERY_MS, () => this.renewConsoles());
    this.background.every(KIMI_RENEW_EVERY_MS, () => this.renewKimis());
    this.background.every(QUOTA_EVERY_MS, () => {
      if (this.deps.following?.() === true) this.refreshQuotas(false);
      // A borrowed account its host could not lend stays out of the pool until asked again: with nobody following (a
      // station serving only Slack or Feishu), nothing else would, and sessions would go on falling over to accounts
      // paid by use.
      else for (const id of this.borrowFailed) this.recheckBorrowedOne(id);
    });
    this.watchColabPool();
    this.background.spawn(() => this.syncColabPool(true).catch(() => undefined));
  }

  async close() {
    this.closed = true;
    this.#paceAbort.abort();
    if (this.#colabCoalesce !== null) {
      this.#colabCoalesce();
      this.#colabCoalesce = null;
    }
    if (this.#colabWatch !== null) {
      try {
        this.#colabWatch.close();
      } catch {}
      this.#colabWatch = null;
    }
    try {
      await this.logins.close();
      await this.background.close();
      await this.#unchecking;
      this.flushStatusWrites(true);
    } finally {
      for (const stop of this.stops.splice(0)) stop();
    }
  }

  /// Hears each change the overview shows of the accounts; gives the function that stops it.
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        log.warn("accounts", "an accounts listener failed", { error: (e as Error).message });
      }
    }
  }

  /// config.json as the hub reads it (parse_config), each profile running the models its check found. Made again only
  /// when the config or a check changed: health, decisionModels, the hub's settings and the overview ask it for every
  /// profile of every viewer, and parsing the config each time held the main thread for seconds on a station of many
  /// profiles and devices.
  private currentSettings() {
    const raw = this.deps.config.raw();
    const made = this.settingsMade;
    if (made !== null && made.raw === raw && made.checks === this.checksChanged) return made;
    const settings = hubConfig(raw, this.deps.data, this.found, this.allowedModels);
    const byId = new Map<string, Profile>();
    for (const p of settings.profiles) if (!byId.has(p.id)) byId.set(p.id, p);
    this.settingsMade = { raw, checks: this.checksChanged, settings, byId };
    return this.settingsMade;
  }
  private settingsMade: { raw: unknown; checks: number; settings: HubConfig; byId: Map<string, Profile> } | null = null;

  settings(): HubConfig {
    return this.currentSettings().settings;
  }

  /// The profiles as the config has them now (`settings`).
  profiles(): Profile[] {
    return this.settings().profiles;
  }
  /// Counts the changes of `checks` (what `found` and `allowedModels` read), for `profiles`.
  private checksChanged = 0;

  /// The models profile `id`'s last check found (null: none listed), which it runs besides those config.json names.
  readonly found = (id: string): readonly string[] | null => this.checks.get(id)?.models ?? null;

  /// The models profile `id`'s last check lets config.json name (null: none listed): those it found and the Devin Fusion
  /// combinations it offers to tick, which are not run unless named.
  readonly allowedModels = (id: string): readonly string[] | null => {
    const c = this.checks.get(id);
    return c?.models ? [...c.models, ...expandDevinFusion(c.fusion)] : null;
  };

  private profile(id: string): Profile | undefined {
    return this.currentSettings().byId.get(id);
  }

  /// How a profile is doing, for the pool: its last check and allowance, and which Codex account the allowance is of.
  health(id: string): ProfileHealth {
    const profile = this.profile(id);
    const account = profile?.runtime === "codex" && accessKind(profile) === "subscription" ? this.codexAccount(profile) : null;
    const hostUnreachable = profile !== undefined && borrowed(profile) && this.deps.shared?.isHostUnreachable?.(profile) === true;
    return {
      check: this.checks.get(id) ?? null,
      quota: this.quotas.get(id) ?? null,
      ...(account === null ? {} : { account: `codex:${account}` }),
      ...(hostUnreachable ? { hostUnreachable: true } : {}),
    };
  }

  /// Which Codex account `profile` is signed in to, as last read; read again off the thread for the next ask (a login
  /// changed under it), the pool's picks never waiting on its file. Not read yet: none said (`codexAccountsRead`).
  private codexAccount(profile: Profile): string | null {
    void this.codexAccountRead(profile);
    const kept = this.codexAccounts.get(profile.id);
    return kept?.home === profile.home ? kept.account : null;
  }

  /// `again`: its login just changed, so one read under way may have read the file before: a read after it, kept last.
  private codexAccountRead(profile: Profile, again = false): Promise<void> {
    const under = this.codexAccountReads.get(profile.id);
    if (under && !again && under.home === profile.home) return under.read;
    const read: Promise<void> = (under?.read ?? Promise.resolve())
      .catch(() => {})
      .then(() => codexAccountIdentity(profile.home))
      .then((account) => void this.codexAccounts.set(profile.id, { home: profile.home, account }))
      .finally(() => {
        if (this.codexAccountReads.get(profile.id)?.read === read) this.codexAccountReads.delete(profile.id);
      });
    this.codexAccountReads.set(profile.id, { home: profile.home, read });
    return read;
  }

  /// Every Codex subscription profile's account read again (the station starting; a test after it changed one).
  async codexAccountsRead(): Promise<void> {
    const codex = this.profiles().filter((p) => p.runtime === "codex" && accessKind(p) === "subscription");
    await Promise.all(codex.map((p) => this.codexAccountRead(p, true)));
  }

  /// Puts back any Kiro sign-in left set aside by a station that ended mid-sign-in, skipping any profile whose
  /// sign-in is under way.
  async restoreKiroSignIns(): Promise<void> {
    const kiro = this.profiles().filter((p) => p.runtime === "kiro" && accessKind(p) === "subscription" && !borrowed(p));
    await Promise.all(kiro.map((p) => this.logins.restoreKiro(p.home)));
  }

  /// How a profile is doing, told to a station borrowing it: its allowance asked again first when older than a round
  /// (the rounds run only while someone follows this station, and the borrower is not someone).
  /// `recheck`: the borrower was refused on it, so it is asked of its provider again first (`recheckProfile`).
  /// `restricted`: a borrower hit a provider account-restriction error (FB-68), so this host marks it blocked at once.
  async lentHealth(id: string, recheck = false, restricted?: string): Promise<ProfileHealth & { quotaUnanswered?: boolean }> {
    if (recheck || (typeof restricted === "string" && restricted !== "")) {
      const outcome = await this.recheckProfile(id, false, restricted).catch(() => undefined);
      return { ...this.health(id), ...(outcome?.quotaUnanswered === true ? { quotaUnanswered: true } : {}) };
    }
    if (!this.quotas.has(id)) await this.refreshQuota(id).catch(() => null);
    else if (this.background.now() - this.quotaAskedAt(id) >= QUOTA_EVERY_MS) {
      const read = this.refreshQuota(id).catch(() => null);
      await within(this.background.clock, LENT_QUOTA_WAIT_MS, read, () => new Error("allowance read still under way")).catch(() => null);
    }
    // Its models read under another plan than its allowance names now: read again before they are lent (a borrower's
    // pick follows them), never by asking its login again (`recheck` revokes it). A check that fails keeps them and
    // their plan, so the next ask tries again.
    if (this.tierStale(id, this.quotas.get(id)?.plan)) await this.check(id).catch(() => undefined);
    return this.health(id);
  }

  /// The machine login's current Claude token, renewed when about to run out (the Claude driver's `machineToken`).
  async machineToken(env: Env = this.env, rejected?: string, lent = false): Promise<MachineToken> {
    const [token, expiresAt] = await claudeOAuthToken(env, null, rejected ?? null, this.urls.claudeToken, stationLang(), HANDED_MARGIN_MS, lent ? this.lendBound() : undefined, this.deps.claudeVersion?.() ?? null);
    return { token, expiresAt };
  }

  /// A Claude profile's current token, renewed when about to run out: handed to its local sessions (`subscriptionToken`)
  /// and lent when another station shares it (`lent`: its renewal waited for LEND_BOUND_MS at most, then the token it has
  /// is lent while it lasts the usual margin, the renewal going on behind).
  async claudeToken(profile: Json, rejected?: string, lent = false): Promise<MachineToken> {
    if (profile.machine === true) return this.machineToken(this.env, rejected, lent);
    const home = String(profile.home ?? "");
    const [token, expiresAt] = await claudeOAuthToken(this.env, joinPath(this.deps.data, home), rejected ?? null, this.urls.claudeToken, stationLang(), HANDED_MARGIN_MS, lent ? this.lendBound() : undefined, this.deps.claudeVersion?.() ?? null);
    return { token, expiresAt };
  }

  private lendBound(): Bound {
    return { ms: LEND_BOUND_MS, after: (ms, f) => this.background.after(ms, f) };
  }

  /// One of a Claude subscription's limit resets used (claude-reset.ts), with its token (a borrowed one's lent by its
  /// host), renewed and asked again once when the provider says it is not good.
  private async claudeReset(profile: Profile, key: string, kind: string | null): Promise<Json> {
    const version = this.deps.claudeVersion?.() ?? null;
    if (version === null) throw new Refusal(503, tr(stationLang(), "station.quota.resetUnsupported"));
    const token = (rejected?: string) => {
      if (!borrowed(profile)) return this.claudeToken(profile, rejected);
      if (!this.deps.shared?.lendClaude) throw new Refusal(503, tr(stationLang(), "station.quota.resetUnsupported"));
      return this.deps.shared.lendClaude(profile, rejected);
    };
    const first = await token();
    const result = await claudeResetWith(this.urls.anthropic, first.token, version, key, kind);
    if (result?.unauthorized !== true) return result;
    const renewed = await token(first.token);
    const again = await claudeResetWith(this.urls.anthropic, renewed.token, version, key, kind);
    if (again?.unauthorized === true) throw new Refusal(502, tr(stationLang(), "station.quota.signInExpired"));
    return again;
  }

  /// Refused for a copy of another station's profile: it is changed there.
  private own(id: string, lang: Lang, errorCode?: NoticeCode) {
    const p = this.rawProfile(id);
    if (p && borrowed(p)) throw new Refusal(409, tr(lang, "station.share.borrowedEdit"), errorCode !== undefined ? { errorCode } : undefined);
  }

  /// Profile `id` as config.json has it (undefined: none).
  private rawProfile(id: string): Json | undefined {
    return (Array.isArray(this.deps.config.raw()?.profiles) ? this.deps.config.raw().profiles : []).find((x: Json) => x?.id === id);
  }

  // ── edits ──

  /// Edits config.json (refused as 400 when the result does not pass), said in the log as `what`.
  private async save(viewer: Viewer, what: string, edit: (raw: Json) => void): Promise<void> {
    try {
      await this.deps.config.updateSoon(edit);
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(400, (e as Error).message);
    }
    log.info("accounts", "config changed from the admin page", { what, by: viewer.email });
  }

  /// Edits config.json durably (serialized behind queued writes, told only once on disk), said in the log as `what`.
  private async saveDurable(viewer: Viewer, what: string, edit: (raw: Json) => void): Promise<void> {
    try {
      await this.deps.config.updateDurable(edit);
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(400, (e as Error).message);
    }
    log.info("accounts", "config changed from the admin page", { what, by: viewer.email });
  }

  /// PUT /profiles/:id: a profile made or edited. Its new state is checked after (in the background). `withheld`:
  /// the workspaces (home or joined) where this profile is disabled on this station ([] or null: none), set by
  /// those who manage the station only; applies to profiles owned by this station. Legacy `workspaces`: the
  /// joined workspaces whose sessions may run on it ([] or null: the home one's only), preserved for older clients.
  async putProfile(id: string, given: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    const checkAcpEdit = (profile: Json | undefined) => {
      if ((given.acp !== undefined || profile?.runtime === "acp" || given.runtime === "acp") &&
          !isHomeManager(viewer, this.deps.workspaces?.()[0] ?? null)) {
        throw saidRefusal(lang, 403, "station.profile.acpManagersOnly");
      }
    };
    checkAcpEdit(this.rawProfile(id));
    if (given.enabled !== undefined && typeof given.enabled !== "boolean") throw new Refusal(400, "enabled must be a boolean");
    const givenWorkspaces = given.workspaces;
    const givenWithheld = given.withheld;
    if (givenWorkspaces !== undefined && givenWithheld !== undefined) throw new Refusal(400, "cannot specify both withheld and workspaces");
    const wsIdOk = (w: unknown): w is string => typeof w === "string" && /^[0-9A-Za-z_-]{1,128}$/.test(w);
    if ((givenWorkspaces !== undefined || givenWithheld !== undefined) && !manages(viewer)) throw new Refusal(403, tr(lang, "station.share.managersOnly"));
    // Whether it is used at all is the managers' to say too, as where is (turning it off and on again clears
    // `withheld`), as on the Pion station (whole_api_admin_ops.pion accounts.profiles.put).
    if (given.enabled !== undefined && !manages(viewer)) throw codedRefusal(403, tr(lang, "station.context.managersOnly"), "station.refused.profile.managersOnly");
    if (givenWorkspaces !== undefined && givenWorkspaces !== null && (!Array.isArray(givenWorkspaces) || !givenWorkspaces.every(wsIdOk))) {
      throw new Refusal(400, "workspaces must be workspace ids");
    }
    if (givenWithheld !== undefined && givenWithheld !== null && (!Array.isArray(givenWithheld) || !givenWithheld.every(wsIdOk))) {
      throw new Refusal(400, "withheld must be workspace ids");
    }
    // Managers can pause a copy here. Home managers can also edit local run settings for pool copies.
    const pausing = Object.keys(given).every((k) => k === "enabled") && given.enabled !== undefined;
    const rawBefore = this.rawProfile(id);
    if (!pausing && rawBefore !== undefined && borrowed(rawBefore) && rawBefore.share.origin === "pool") {
      if (rawBefore.share.policyUpgrade === true || accessKind(rawBefore) !== "subscription") {
        this.own(id, lang);
      }
      await this.putPoolLocalSettings(id, rawBefore, given, viewer, lang);
      return;
    }
    if (!pausing) this.own(id, lang);
    const before = this.profile(id);
    if (given.enabled !== undefined && before?.machine === true) throw codedRefusal(400, "a machine login cannot be paused here", "station.refused.account.machineNoPause");
    if (pausing && before !== undefined && borrowed(this.rawProfile(id))) {
      await this.save(viewer, `profile ${id}`, (raw) => {
        const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
        const existing = list.find((p) => p?.id === id);
        if (!existing) return;
        checkAcpEdit(existing);
        if (!borrowed(existing)) throw new Refusal(409, "The shared profile changed. Retry the edit");
        // Disabled by its host: said so (`hostOff`, share/index.ts placeProfile), or disabled with no pause here, as a
        // copy placed before `hostOff` was written has it (only its host disabled one then).
        const hostOff = existing.share.hostOff === true || (existing.enabled === false && existing.share.paused !== true);
        if (hostOff) existing.share.hostOff = true;
        if (given.enabled === false) existing.share.paused = true;
        else delete existing.share.paused;
        if (given.enabled === false || hostOff) existing.enabled = false;
        else delete existing.enabled;
        raw.profiles = list;
      });
      if (before.enabled !== false && given.enabled === false) {
        this.deps.hub?.profileGone?.(id).catch((error) => log.warn("accounts", "moving sessions off a paused copy failed", { profile: id, error: (error as Error).message }));
      } else if (before.enabled === false && given.enabled === true && this.profile(id)?.enabled !== false) {
        this.deps.loginBack?.(id);
      }
      return;
    }
    const allWorkspaces = this.deps.workspaces?.() ?? [];
    const resolveWithheld = (prev: string[]): string[] => {
      if (givenWithheld === null) return [];
      if (Array.isArray(givenWithheld)) {
        const seen = new Set<string>();
        const cleaned = givenWithheld.filter((w) => !seen.has(w) && (seen.add(w), true));
        return allWorkspaces.length > 0 ? allWorkspaces.filter((w) => seen.has(w)) : cleaned;
      }
      return prev;
    };
    await this.save(viewer, `profile ${id}`, (raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const existing: Json | undefined = list.find((p) => p?.id === id);
      checkAcpEdit(existing);
      const machine = existing?.machine === true;
      // One on the machine's login is the machine's: only which of its models are used, and how it runs, are chosen.
      const get = (key: string): unknown => (machine && !["model", "models", "modelPolicy", "expectedPolicy", "allowedModels", "disabledModels", "addModel", "addModels", "removeModels", "enableModels", "disableModels", "backgroundOnMessage", "claudeArtifacts", "fast", "maxConcurrentSessions", "newAccountProtection", "directQuota", "agyFastReset", "contextDefault"].includes(key) ? undefined : given[key]);
      // env: a string sets the value; null removes the key; an omitted key keeps it (so masked secrets survive edits).
      const env: Record<string, string> = Object.assign(Object.create(null), isObject(existing?.env) ? existing.env : {});
      const givenEnv = get("env");
      const futureRuntime = runtimeOf(get("runtime")) ?? runtimeOf(existing?.runtime);
      if (futureRuntime === "acp" && !acpEnvValid(givenEnv, true)) throw saidRefusal(lang, 400, "station.profile.acpInvalidEnv");
      if (isObject(givenEnv)) {
        for (const [key, value] of Object.entries(givenEnv)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw codedRefusal(400, `invalid environment variable name ${key}`, "station.refused.env.badName", { name: quote(key) });
          if (value === null) delete env[key];
          else if (typeof value === "string") env[key] = value;
        }
      }
      const access = get("access");
      const oldAccess = isObject(existing?.access) ? existing.access : undefined;
      const kind = accessKindOf(isObject(access) ? access.kind : undefined) ?? accessKindOf(oldAccess?.kind);
      const givenKey = isObject(access) && typeof access.key === "string" && access.key.trim() !== "" ? access.key.trim() : undefined;
      const keep = oldAccess !== undefined && oldAccess.kind === kind ? oldAccess : undefined;
      const key: string | undefined = givenKey ?? (typeof keep?.key === "string" ? keep.key : undefined);
      // An API provider stays the one it was made for; its address can be changed.
      const provider: string | undefined = typeof keep?.provider === "string" ? keep.provider : undefined;
      let endpoint: string | undefined = typeof keep?.endpoint === "string" ? keep.endpoint : undefined;
      if (isObject(access) && typeof access.endpoint === "string") {
        endpoint = cleanEndpoint(access.endpoint);
        if (endpoint === undefined) throw new Refusal(400, tr(lang, "station.profile.addressNeeded"));
      }
      const protocol: string | undefined = typeof keep?.protocol === "string" ? keep.protocol : undefined;
      const service: string | undefined =
        typeof keep?.service === "string"
          ? keep.service
          : isObject(access) && typeof access.service === "string" && access.service.trim() !== ""
            ? access.service.trim()
            : undefined;
      const givenName = get("name");
      const name = typeof givenName === "string" ? givenName.trim() : typeof existing?.name === "string" ? existing.name : undefined;
      const givenModel = get("model");
      let model = typeof givenModel === "string" ? givenModel.trim() : givenModel !== undefined ? undefined : typeof existing?.model === "string" ? existing.model : undefined;
      if (model === "") model = undefined;
      const catalog = this.checks.get(id)?.models ?? [];
      const policy = profileModelPolicyPatch(existing, get, catalog, this.allowedModels(id) ?? catalog);
      const { models, disabledModels, allowedModels } = profileModelPatch(policy.base, get, policy.mode);
      if (borrowed(existing)) throw new Refusal(409, "The shared profile changed. Retry the edit");
      const givenFast = get("fast");
      let fast: boolean | undefined;
      if (typeof givenFast === "boolean") fast = givenFast;
      else if (givenFast !== undefined) throw new Refusal(400, "fast must be a boolean");
      else fast = typeof existing?.fast === "boolean" ? existing.fast : undefined;
      const givenBackground = get("backgroundOnMessage");
      const background = typeof givenBackground === "boolean" ? givenBackground : typeof existing?.backgroundOnMessage === "boolean" ? existing.backgroundOnMessage : undefined;
      const givenClaudeArtifacts = get("claudeArtifacts");
      if (givenClaudeArtifacts !== undefined && typeof givenClaudeArtifacts !== "boolean") throw new Refusal(400, "claudeArtifacts must be a boolean");
      const claudeArtifacts = typeof givenClaudeArtifacts === "boolean" ? givenClaudeArtifacts : typeof existing?.claudeArtifacts === "boolean" ? existing.claudeArtifacts : undefined;
      // An Antigravity CLI profile's quota asked of Google's API beside its CLI (agy-quota.ts `agyQuota` `direct`).
      const givenDirect = get("directQuota");
      if (givenDirect !== undefined && typeof givenDirect !== "boolean") throw new Refusal(400, "directQuota must be a boolean");
      const directQuota = typeof givenDirect === "boolean" ? givenDirect : existing?.directQuota === true ? true : undefined;
      // An Antigravity CLI subscription's opt-in local proxy to cut stalled Google upstream streams early.
      const givenAgyFastReset = get("agyFastReset");
      if (givenAgyFastReset !== undefined && typeof givenAgyFastReset !== "boolean") throw new Refusal(400, "agyFastReset must be a boolean");
      const agyFastReset = typeof givenAgyFastReset === "boolean" ? givenAgyFastReset : existing?.agyFastReset === true ? true : undefined;
      const givenMaxSessions = get("maxConcurrentSessions");
      let maxConcurrentSessions: number | undefined;
      if (givenMaxSessions === undefined) {
        maxConcurrentSessions = typeof existing?.maxConcurrentSessions === "number" && Number.isInteger(existing.maxConcurrentSessions) && existing.maxConcurrentSessions > 0 ? existing.maxConcurrentSessions : undefined;
      } else if (givenMaxSessions === null || givenMaxSessions === 0) {
        maxConcurrentSessions = undefined;
      } else if (typeof givenMaxSessions === "number" && Number.isInteger(givenMaxSessions) && givenMaxSessions > 0) {
        maxConcurrentSessions = givenMaxSessions;
      } else {
        throw new Refusal(400, "maxConcurrentSessions must be a positive integer or null");
      }
      // The most context its chats that chose none run with (sessions/context-cap.ts): null clears it.
      const givenMost = get("contextDefault");
      let contextDefault: number | undefined;
      if (givenMost === undefined) contextDefault = contextDefaultOf(existing?.contextDefault) ?? undefined;
      else if (givenMost !== null) {
        try {
          contextDefault = contextAsked(givenMost, lang) ?? undefined;
        } catch (e) {
          throw new Refusal(400, e instanceof Error ? e.message : String(e));
        }
      }
      const givenProtection = get("newAccountProtection");
      let newAccountProtection: boolean | undefined;
      if (givenMaxSessions !== undefined || givenProtection === false) {
        newAccountProtection = undefined;
      } else if (givenProtection === true) {
        newAccountProtection = maxConcurrentSessions !== undefined ? true : undefined;
      } else if (givenProtection !== undefined) {
        throw new Refusal(400, "newAccountProtection must be a boolean");
      } else {
        newAccountProtection = maxConcurrentSessions !== undefined && existing?.newAccountProtection === true ? true : undefined;
      }
      const givenPriority = get("priority");
      let priority: number | undefined;
      if (givenPriority === undefined) {
        priority = typeof existing?.priority === "number" && Number.isInteger(existing.priority) && existing.priority >= 0 ? existing.priority : undefined;
      } else if (givenPriority === null) {
        priority = undefined;
      } else if (typeof givenPriority === "number" && Number.isInteger(givenPriority) && givenPriority >= 0) {
        priority = givenPriority;
      } else {
        throw new Refusal(400, "priority must be a non-negative integer or null");
      }
      const joined = this.joined();
      const homeWs = allWorkspaces[0] ?? null;
      const prevWithheld: string[] = Array.isArray(existing?.withheld) ? existing.withheld : [];
      let withheld: string[] = givenWithheld !== undefined
        ? resolveWithheld(prevWithheld)
        : Array.isArray(givenWorkspaces)
          ? [...(homeWs !== null && prevWithheld.includes(homeWs) ? [homeWs] : []), ...joined.filter((w) => !givenWorkspaces.includes(w))]
          : givenWorkspaces === null
            ? [...(homeWs !== null && prevWithheld.includes(homeWs) ? [homeWs] : []), ...joined]
            : prevWithheld;
      let enabled = (given.enabled ?? existing?.enabled) !== false;
      if (!machine) {
        const allWithheld = allWorkspaces.length > 0 && allWorkspaces.every((w) => withheld.includes(w));
        if (given.enabled === false) {
          enabled = false;
          withheld = [];
        } else if (given.enabled === true) {
          if (allWithheld && (givenWithheld !== undefined || givenWorkspaces !== undefined)) {
            enabled = false;
            withheld = [];
          } else {
            // Turned back on with no word of where: on everywhere (a stale `withheld` kept while it was off is dropped).
            const wasOff = existing?.enabled === false;
            enabled = true;
            if (allWithheld || (wasOff && givenWithheld === undefined && givenWorkspaces === undefined)) withheld = [];
          }
        } else if (enabled && (givenWithheld !== undefined || givenWorkspaces !== undefined) && allWithheld) {
          enabled = false;
          withheld = [];
        } else if (!enabled) {
          withheld = [];
        }
      }
      const givenHome = get("home");
      const home = typeof givenHome === "string" && givenHome.trim() !== "" ? givenHome.trim() : typeof existing?.home === "string" ? existing.home : `homes/${id}`;
      const api = kind === "api-provider";
      const next: Json = { id };
      if (name !== undefined && name !== "") next.name = name;
      const runtime = runtimeOf(get("runtime")) ?? runtimeOf(existing?.runtime);
      if (kind !== "service" && runtime !== undefined) next.runtime = runtime;
      if (runtime === "acp") {
        if (kind !== "env" || machine || existing?.share !== undefined || (access !== undefined && (!isObject(access) || access.kind !== "env"))) {
          throw new Refusal(400, tr(lang, "station.profile.acpInvalidCommand"));
        }
        const said = get("acp") === undefined ? existing?.acp : get("acp");
        const spec = acpSpec(said);
        if (spec === null) throw new Refusal(400, tr(lang, said === undefined ? "station.profile.acpCommandRequired" : "station.profile.acpInvalidCommand"));
        if (!acpEnvValid(env)) throw new Refusal(400, tr(lang, "station.profile.acpInvalidEnv"));
        next.acp = spec;
      } else if (given.acp !== undefined) {
        throw new Refusal(400, tr(lang, "station.profile.acpInvalidCommand"));
      }
      if (kind !== undefined) {
        next.access = { kind };
        if (key !== undefined && runtime !== "acp") next.access.key = key;
        if (api && provider !== undefined) next.access.provider = provider;
        if (api && endpoint !== undefined) next.access.endpoint = endpoint;
        if (api && protocol !== undefined) next.access.protocol = protocol;
        if (kind === "service" && service !== undefined) next.access.service = service;
        // Signed in to the OpenCode Console or to Kimi: still, unless a key was given in place of its token.
        const signsIn = kind === "opencode-go" || (api && isKimiCode(provider));
        if (signsIn && keep?.login === true && givenKey === undefined) next.access.login = true;
      }
      next.home = home;
      next.env = env;
      if (model !== undefined) next.model = model;
      if (models !== undefined) next.models = models;
      if (policy.mode === "allowlist") {
        next.modelPolicy = policy.mode;
        next.allowedModels = allowedModels;
      } else if (disabledModels !== undefined) next.disabledModels = disabledModels;
      if (machine) next.machine = true;
      // Shared with other stations: still (share/index.ts keeps this).
      if (isObject(existing?.share)) next.share = existing.share;
      // Only the default's opposite is written.
      if (background === false) next.backgroundOnMessage = false;
      if (claudeArtifacts === false) next.claudeArtifacts = false;
      if (directQuota === true) next.directQuota = true;
      if (agyFastReset === true) next.agyFastReset = true;
      if (maxConcurrentSessions !== undefined) next.maxConcurrentSessions = maxConcurrentSessions;
      if (newAccountProtection === true && maxConcurrentSessions !== undefined) next.newAccountProtection = true;
      if (priority !== undefined) next.priority = priority;
      if (contextDefault !== undefined) next.contextDefault = contextDefault;
      if (fast === true) next.fast = true;
      if (!enabled) next.enabled = false;
      if (withheld.length > 0) next.withheld = withheld;
      if (existing) {
        const kept = runtimesFor(next.access, next.runtime);
        for (const r of runtimesFor(existing.access, existing.runtime)) if (!kept.includes(r)) lastOfRuntime(raw, r, id, lang);
      }
      raw.profiles = list;
      const at = list.findIndex((p) => p?.id === id);
      if (at >= 0) list[at] = next;
      else list.push(next);
    });
    if (isObject(given.access) && typeof given.access.key === "string" && given.access.key.trim() !== "") {
      this.deps.hub?.accounts.clearCreditCooldown?.(id);
    }
    const after = this.profile(id);
    const wasEnabled = before?.enabled !== false;
    const nowEnabled = after?.enabled !== false;
    if (wasEnabled && !nowEnabled) {
      this.deps.hub?.profileGone?.(id).catch((error) => log.warn("accounts", "moving sessions off a disabled profile failed", { profile: id, error: (error as Error).message }));
    } else {
      if (!wasEnabled && nowEnabled) {
        this.deps.loginBack?.(id);
        if (this.quotaFn) this.background.spawn(() => this.readQuota(id, false).catch(() => undefined));
      }
      if ((givenWithheld !== undefined || givenWorkspaces !== undefined) && wasEnabled && nowEnabled) {
        const prevSet = new Set(before?.withheld ?? []);
        const newlyWithheld = (after?.withheld ?? []).filter((w) => !prevSet.has(w));
        if (newlyWithheld.length > 0) {
          this.deps.hub?.profileGone?.(id, newlyWithheld).catch((error) => log.warn("accounts", "moving sessions off a withheld profile failed", { profile: id, error: (error as Error).message }));
        }
      }
    }
  }

  /// Narrow PUT /profiles/:id entry for a pool-borrowed subscription: home managers may edit four local run
  /// settings (stored under `raw.share.poolLocal`, never mutating upstream fields or relaxing pool limits).
  private async putPoolLocalSettings(
    id: string,
    rawBefore: Json,
    given: Record<string, unknown>,
    viewer: Viewer,
    lang: Lang,
  ): Promise<void> {
    const invalidSettings = () => saidRefusal(lang, 400, "station.refused.profile.poolSettingsInvalid");
    const home = (this.deps.workspaces?.() ?? [])[0] ?? null;
    const joined = viewer.home === false ? viewer.workspace : null;
    const beforeProfile = this.profile(id);
    if (!isHomeManager(viewer, home) || beforeProfile === undefined || !allowedIn(beforeProfile, joined, home ?? viewer.workspace)) {
      throw saidRefusal(lang, 403, "station.refused.profile.poolHomeManagersOnly");
    }
    const keys = Object.keys(given).filter((k) => given[k] !== undefined);
    if (Object.hasOwn(given, "claudeArtifacts")) {
      throw saidRefusal(lang, 400, "station.refused.profile.poolArtifactsUnavailable");
    }
    if (keys.length === 0 || keys.some((k) => !POOL_LOCAL_KEYS.has(k))) {
      throw invalidSettings();
    }
    await this.saveDurable(viewer, `profile ${id}`, (raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const existing: Json | undefined = list.find((p) => p?.id === id);
      if (!isPoolEditable(existing) || !samePoolCopy(rawBefore, existing)) {
        throw saidRefusal(lang, 409, "station.refused.profile.poolSettingsChanged");
      }
      const txHome = (this.deps.workspaces?.() ?? [])[0] ?? null;
      if (!isHomeManager(viewer, txHome)) {
        throw saidRefusal(lang, 403, "station.refused.profile.poolHomeManagersOnly");
      }
      const upstreamRaw: Json = { ...existing, share: { ...existing.share } };
      delete upstreamRaw.share.poolLocal;
      const upstreamProfile = hubConfig({ profiles: [upstreamRaw] }, this.deps.data, this.found, this.allowedModels).profiles[0]!;
      if (!allowedIn(upstreamProfile, joined, txHome ?? viewer.workspace)) {
        throw saidRefusal(lang, 403, "station.refused.profile.poolHomeManagersOnly");
      }
      const nextLocal: PoolLocalSettings = isObject(existing.share.poolLocal) ? structuredClone(existing.share.poolLocal) : {};
      const currentPolicy: ModelPolicy = existing.modelPolicy === "allowlist" ? "allowlist" : "blocklist";
      if (given.expectedPolicy !== undefined) {
        if (given.expectedPolicy !== "blocklist" && given.expectedPolicy !== "allowlist") {
          throw invalidSettings();
        }
        if (given.expectedPolicy !== currentPolicy) {
          throw saidRefusal(lang, 409, "station.refused.profile.poolSettingsChanged");
        }
      }
      if (given.enableModels !== undefined || given.disableModels !== undefined) {
        let enableList: string[];
        let disableList: string[];
        try {
          enableList = given.enableModels === undefined ? [] : profileModelList(given.enableModels, "enableModels");
          disableList = given.disableModels === undefined ? [] : profileModelList(given.disableModels, "disableModels");
        } catch (e) {
          if (e instanceof Refusal && e.status === 400) throw invalidSettings();
          throw e;
        }
        const keyOf = currentPolicy === "allowlist" ? concreteModelKey : modelKey;
        const enableKeys = new Set(enableList.map(keyOf));
        if (disableList.some((m) => enableKeys.has(keyOf(m)))) {
          throw invalidSettings();
        }
        const upstreamToggleable = new Set<string>(
          [
            ...upstreamProfile.models,
            ...upstreamProfile.named,
            ...(currentPolicy === "allowlist" && upstreamProfile.models.length === 0 ? (upstreamProfile.allowedModels ?? []) : []),
          ].map(keyOf),
        );
        for (const m of [...enableList, ...disableList]) {
          if (modelDisabled(upstreamProfile, m) || !upstreamToggleable.has(keyOf(m))) {
            throw saidRefusal(lang, 400, "station.refused.profile.poolModelUnavailable");
          }
        }
        const prev = Array.isArray(nextLocal.disabledModels)
          ? nextLocal.disabledModels.filter((m): m is string => typeof m === "string")
          : [];
        const result = prev.filter((m) => !enableKeys.has(keyOf(m)));
        const seen = new Set(result.map(keyOf));
        for (const m of disableList) {
          const k = keyOf(m);
          if (seen.has(k)) continue;
          seen.add(k);
          result.push(m);
        }
        if (result.length > PROFILE_MODELS_MOST) {
          throw invalidSettings();
        }
        if (result.length > 0) nextLocal.disabledModels = result;
        else delete nextLocal.disabledModels;
      }
      if (given.backgroundOnMessage !== undefined) {
        if (!upstreamProfile.runtimes.includes("claude")) {
          throw invalidSettings();
        }
        const upstreamBackground = existing.backgroundOnMessage !== false;
        if (given.backgroundOnMessage === null) delete nextLocal.backgroundOnMessage;
        else if (typeof given.backgroundOnMessage === "boolean") {
          if (given.backgroundOnMessage === upstreamBackground) delete nextLocal.backgroundOnMessage;
          else nextLocal.backgroundOnMessage = given.backgroundOnMessage;
        } else throw invalidSettings();
      }
      if (given.contextDefault !== undefined) {
        if (!upstreamProfile.runtimes.some((r) => CONTEXT_RUNTIMES.includes(r))) {
          throw invalidSettings();
        }
        if (given.contextDefault === null) delete nextLocal.contextDefault;
        else {
          const asked = contextDefaultOf(given.contextDefault);
          if (asked === null) throw invalidSettings();
          const upstreamMax = contextDefaultOf(existing.contextDefault);
          if (upstreamMax !== null && asked > upstreamMax) {
            throw saidRefusal(lang, 400, "station.refused.profile.poolContextLimit", { max: upstreamMax });
          }
          nextLocal.contextDefault = asked;
        }
      }
      if (given.maxConcurrentSessions !== undefined) {
        if (given.maxConcurrentSessions === null) delete nextLocal.maxConcurrentSessions;
        else if (typeof given.maxConcurrentSessions === "number" && Number.isInteger(given.maxConcurrentSessions) && given.maxConcurrentSessions > 0) {
          const upstreamMax =
            typeof existing.maxConcurrentSessions === "number" &&
            Number.isInteger(existing.maxConcurrentSessions) &&
            existing.maxConcurrentSessions > 0
              ? existing.maxConcurrentSessions
              : undefined;
          if (upstreamMax !== undefined && given.maxConcurrentSessions > upstreamMax) {
            throw saidRefusal(lang, 400, "station.refused.profile.poolConcurrencyLimit", { max: upstreamMax });
          }
          nextLocal.maxConcurrentSessions = given.maxConcurrentSessions;
        } else {
          throw invalidSettings();
        }
      }
      if (Object.keys(nextLocal).length > 0) existing.share.poolLocal = nextLocal;
      else delete existing.share.poolLocal;
      raw.profiles = list;
    });
  }

  /// PUT /profiles/priorities: atomically updates `priority` on owned profiles on this station without re-checking providers.
  async putPriorities(given: unknown, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    if (!isObject(given)) throw new Refusal(400, "priorities must be an object");
    const entries = Object.entries(given);
    if (entries.length === 0) return;
    const updates = new Map<string, number | null>();
    for (const [id, val] of entries) {
      if (val !== null && (typeof val !== "number" || !Number.isInteger(val) || val < 0)) {
        throw new Refusal(400, `priority for ${id} must be a non-negative integer or null`);
      }
      this.own(id, lang);
      updates.set(id, val);
    }
    await this.save(viewer, "profile priorities", (raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      for (const p of list) {
        if (!isObject(p) || typeof p.id !== "string" || !updates.has(p.id)) continue;
        const val = updates.get(p.id)!;
        if (val === null) delete p.priority;
        else p.priority = val;
      }
      raw.profiles = list;
    });
  }

  /// Flushes any coalesced profile check/quota writes in a single SQLite transaction.
  /// When `throwOnError` is true (explicit operations, direct store reads, close), rethrows SQLite failures;
  /// background flushes log and arm a retry timer so queued writes are never stranded.
  flushStatusWrites(throwOnError = false): void {
    const stop = this.#flushStatusStop;
    this.#flushStatusStop = null;
    stop?.();
    if (this.#pendingStatusWrites.size === 0) return;
    const writes = [...this.#pendingStatusWrites.entries()].map(([profile, entry]) => ({
      profile,
      ...(entry.check !== undefined ? { check: entry.check } : {}),
      ...(entry.quota !== undefined ? { quota: entry.quota } : {}),
      quotaHours: entry.quotaHours ? [...entry.quotaHours.values()].sort((a, b) => a.hour - b.hour) : [],
    }));
    try {
      if (typeof this.deps.store.setProfileStatuses === "function") {
        this.deps.store.setProfileStatuses(writes);
      } else {
        for (const w of writes) {
          if (w.check !== undefined) this.deps.store.setProfileCheck(w.profile, w.check);
          if (w.quota !== undefined) this.deps.store.setProfileQuota(w.profile, w.quota);
        }
      }
      this.#pendingStatusWrites.clear();
    } catch (e) {
      log.warn("accounts", "persisting profile status batch failed", { count: writes.length, error: (e as Error).message });
      if (!this.closed && this.#flushStatusStop === null) {
        // timer: retry backoff after failed profile_status/profile_quota_hours SQLite batch commit
        this.#flushStatusStop = this.background.after(STATUS_WRITE_RETRY_MS, () => {
          this.#flushStatusStop = null;
          this.flushStatusWrites(false);
        });
      }
      if (throwOnError) throw e;
    }
  }

  #queueStatusWrite(id: string, patch: { check?: ProfileCheck; quota?: Json; quotaHour?: QuotaHour | null }, immediate: boolean): void {
    const prev = this.#pendingStatusWrites.get(id);
    const next: { check?: ProfileCheck; quota?: Json; quotaHours?: Map<number, QuotaHour> } = prev ? { ...prev } : {};
    if (patch.check !== undefined) next.check = patch.check;
    if (patch.quota !== undefined) next.quota = patch.quota;
    if (patch.quotaHour !== undefined && patch.quotaHour !== null) {
      const hours = next.quotaHours ?? new Map<number, QuotaHour>();
      hours.set(patch.quotaHour.hour, patch.quotaHour);
      next.quotaHours = hours;
    }
    this.#pendingStatusWrites.set(id, next);
    if (immediate || this.closed) {
      this.flushStatusWrites(true);
      return;
    }
    if (this.#flushStatusStop === null) {
      // timer: burst debouncing of profile_status/profile_quota_hours SQLite commits
      this.#flushStatusStop = this.background.after(STATUS_WRITE_BATCH_MS, () => {
        this.#flushStatusStop = null;
        this.flushStatusWrites(false);
      });
    }
  }

  /// An allowance read kept, and as its hour's (store.ts setProfileQuota / setProfileStatuses).
  #keepQuota(id: string, quota: Json, immediate = true, notifyHub = true): void {
    const written = profileQuotaHour(id, quota);
    if (written !== null) this.#applyQuotaMutation({ kind: "upsert", row: written });
    this.#queueStatusWrite(id, { quota, quotaHour: written }, immediate);
    if (notifyHub) this.deps.hub?.quotaUpdated?.(id);
  }

  /// DELETE /profiles/:id. Its home stays. Taken even while sessions or connects use it (the pages say so first): its
  /// sessions go on on another profile of their runtime, or stop when there is none.
  async deleteProfile(id: string, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    const checkAcpDelete = (profile: Json | undefined) => {
      if (profile?.runtime === "acp" && !isHomeManager(viewer, this.deps.workspaces?.()[0] ?? null)) {
        throw saidRefusal(lang, 403, "station.profile.acpManagersOnly");
      }
    };
    checkAcpDelete(this.rawProfile(id));
    this.own(id, lang, code("station.refused.profile.borrowedDelete"));
    const gone = this.profile(id);
    const goneAccount = this.deps.hub?.accounts.accountKeyOf?.(id);
    await this.save(viewer, `delete profile ${id}`, (raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const profile = list.find((p) => p?.id === id);
      if (!profile) throw new Error(`unknown profile ${id}`);
      checkAcpDelete(profile);
      raw.profiles = list.filter((p) => p?.id !== id);
    });
    if (gone?.runtime === "kiro") {
      const home = joinPath(this.deps.data, gone.home);
      void rm(kiroMacSessionHome(this.deps.data, home), { recursive: true, force: true }).catch(() => {});
    }
    this.#pendingStatusWrites.delete(id);
    this.deps.store.forgetProfileHours(id);
    this.deps.store.deleteProfileSpent?.(id);
    this.deps.hub?.accounts.forgetProfileSpent?.(id, goneAccount);
    this.#applyQuotaMutation({ kind: "delete", profile: id });
    this.deps.hub?.profileGone?.(id).catch((error) => log.warn("accounts", "moving sessions off a deleted profile failed", { profile: id, error: (error as Error).message }));
  }

  /// POST /profiles: a new keyed profile, made only once its key is checked and works. Its id.
  async newKeyedProfile(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<string> {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const acp = input.runtime === "acp";
    if ((acp || input.acp !== undefined) && !isHomeManager(viewer, this.deps.workspaces?.()[0] ?? null)) {
      throw saidRefusal(lang, 403, "station.profile.acpManagersOnly");
    }
    const spec = acpSpec(input.acp);
    if (acp && spec === null) throw new Refusal(400, t(input.acp === undefined ? "station.profile.acpCommandRequired" : "station.profile.acpInvalidCommand"));
    if (!acp && input.acp !== undefined) throw new Refusal(400, t("station.profile.acpInvalidCommand"));
    if (acp && !acpEnvValid(input.env)) throw saidRefusal(lang, 400, "station.profile.acpInvalidEnv");
    const access = isObject(input.access) ? input.access : undefined;
    const kind = accessKindOf(access?.kind);
    if (acp && kind !== "env") throw new Refusal(400, t("station.profile.acpInvalidCommand"));
    if (kind === undefined) throw new Refusal(400, `unknown access ${access?.kind === undefined ? "" : JSON.stringify(access.kind)}`);
    if (kind === "subscription") throw new Refusal(400, t("station.profile.subscriptionBySignIn"));
    const field = (k: string) => (typeof access?.[k] === "string" && access[k].trim() !== "" ? (access[k].trim() as string) : undefined);
    const [provider, givenEndpoint, givenProtocol] = [field("provider"), field("endpoint"), field("protocol")];
    // An API provider is the one named, at the address given where the provider has none of its own; the two kinds
    // that came before the list are added as they were.
    let source = undefined as ReturnType<typeof find>;
    if (kind === "api-provider") {
      source = provider !== undefined && !(provider in LEGACY) ? find(provider) : undefined;
      if (!source) throw new Refusal(400, t("station.profile.unknownProvider"));
      const chosen = source.endpointRequired ? (givenProtocol ?? (source.protocols.length === 1 ? source.protocols[0] : undefined)) : undefined;
      if (endpoints(source, givenEndpoint, chosen) === undefined) throw new Refusal(400, t("station.profile.addressNeeded"));
    }
    // (a server the station starts itself takes no address or key from anyone; not made where it cannot run)
    const served = source?.served === true ? source.id : undefined;
    if (served !== undefined) {
      const missing = this.deps.modelServers === undefined ? t("station.modelServer.none") : await this.deps.modelServers.missing(served, lang);
      if (missing !== null) throw new Refusal(400, missing);
    }
    const endpoint = source && served === undefined && givenEndpoint !== undefined ? cleanEndpoint(givenEndpoint) : undefined;
    // Of one at the reader's own address: the protocol it speaks there (the one chosen, else its first).
    const protocol = source?.endpointRequired ? (source.protocols.find((p) => p === givenProtocol) ?? source.protocols[0]) : undefined;
    // A key runs every runtime it can; custom variables are for the runtime given.
    const runtimes: Runtime[] = source ? runtimesFor({ kind, provider: source.id, endpoint, protocol }, undefined) : runtimesOf(kind, runtimeOf(input.runtime));
    if ((runtimes.length === 0 && !source) || !runtimes.every((r) => accessKinds(r).includes(kind))) throw new Refusal(400, `unknown access ${kind}`);
    const runtime = runtimes[0] ?? "claude";
    const key = !acp && served === undefined && typeof access?.key === "string" ? access.key.trim() : "";
    if (needsKey(kind, source?.id) && key === "") throw new Refusal(400, t("station.profile.keyRequired"));
    const homes = join(this.deps.data, "homes");
    const trial = join(homes, `new-${randomBytes(4).toString("hex")}`);
    await mkdir(trial, { recursive: true, ...(acp ? { mode: 0o700 } : {}) });
    // (a person adds it: the server is started this once to read the models it has, used until they are read, then
    // ends as any nobody uses)
    const asked = (at: string | undefined) => this.checkFn({ runtime, kind, key, via: { provider: source?.id, endpoint: served === undefined ? endpoint : at, protocol }, home: trial, machine: false }, lang);
    const probe = acp ? await this.probeAcp({ id: "trial", home: trial, runtime, access: { kind }, acp: spec!, env: input.env }, lang) : null;
    const check = probe !== null ? probe.check : served === undefined ? await asked(undefined) : await this.deps.modelServers!.use(served, asked).catch(async (error) => {
      await rm(trial, { recursive: true, force: true });
      throw new Refusal(400, (error as Error).message);
    });
    if (served !== undefined && (check.state !== "ok" || check.models === null || check.models.length === 0)) {
      await rm(trial, { recursive: true, force: true });
      // Its list not read is not its having no model: each said as it is, with what to do.
      throw new Refusal(400, check.state !== "ok" || check.models === null ? t("station.modelServer.listFailed", { name: source!.name, detail: check.detail }) : t(noModelsKey(served), { name: source!.name }));
    }
    // A provider with no model list leaves its key unchecked (state unknown); a refused key is what stops it.
    const refused = source ? check.state === "failed" : check.state !== "ok" && (acp || keyed(kind));
    if (refused) {
      await rm(trial, { recursive: true, force: true });
      throw new Refusal(400, t("station.profile.checkFailed", { detail: check.detail }));
    }
    const askedName = typeof input.name === "string" ? input.name.trim() : "";
    const label = probe !== null ? askedName || probe.name : source
      ? source.name
      : kind === "opencode-go"
        ? "OpenCode Go"
        : kind === "anthropic-api"
          ? "Anthropic API"
          : t("station.profile.envName", { runtime: named(runtime) });
    const base = source ? source.id : kind === "env" ? `${runtime}-env` : kind;
    // (its id held from the homes' listing to its save: another made meanwhile takes another)
    const id = unique(base, await this.takenIdsSoon());
    this.making.add(id);
    try {
      await rename(trial, join(homes, id));
    } catch (e) {
      this.making.delete(id);
      await rm(trial, { recursive: true, force: true });
      throw e;
    }
    try {
      await this.save(viewer, `profile ${id}`, (raw) => {
        const made: Json = { id, name: label };
        if (kind === "env") made.runtime = runtime;
        made.access = { kind };
        if (key !== "") made.access.key = key;
        if (source) made.access.provider = source.id;
        if (endpoint !== undefined) made.access.endpoint = endpoint;
        if (protocol !== undefined) made.access.protocol = protocol;
        // (the models its server listed are the account's, the first what a chat that names none runs)
        if (served !== undefined && check.models !== null && check.models.length > 0) Object.assign(made, { model: check.models[0], models: check.models });
        Object.assign(made, { home: `homes/${id}`, env: acp ? input.env ?? {} : {} });
        if (acp) made.acp = spec;
        raw.profiles = [...(Array.isArray(raw.profiles) ? raw.profiles : []), made];
      });
    } finally {
      this.making.delete(id);
    }
    this.keepCheck(id, check);
    // All a check finds out beyond its key is found once the profile is made, a request to add not waiting on that: what
    // the automatic decisions can use, and the levels Codex offers on it, without which it holds every other account of
    // those models to the runtime's usual ones.
    const profile = this.profile(id);
    if (profile?.runtime === "hermes") this.afterSignIn(id);
    else if (profile && !acp) this.background.spawn(() => this.check(id, lang).catch(() => undefined));
    return id;
  }

  /// POST /profiles/machine: a profile on the machine's own login of a runtime, when that login is one a profile can
  /// use (kept in a file). Named by its account. Its id.
  async newMachineProfile(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<string> {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const runtime = runtimeOf(input.runtime);
    if (!runtime) throw new Refusal(400, `unknown runtime ${text(input.runtime)}`);
    const id = `machine-${runtime}`;
    // (one being made by another request meanwhile is as one made)
    const used = () => this.making.has(id) || this.profiles().some((p) => p.id === id);
    if (used()) throw new Refusal(409, t("station.machine.alreadyUsed"));
    const machine = this.machine;
    if (!machine) throw new Refusal(400, t("station.machine.unreadable"));
    await machine.refresh();
    const login = machine.get().find((l) => l.runtime === runtime);
    if (!login?.loggedIn) throw new Refusal(400, t("station.machine.notSignedIn", { runtime: named(runtime) }));
    if (!login.usable) throw new Refusal(400, t("station.machine.keychain"));
    if (used()) throw new Refusal(409, t("station.machine.alreadyUsed"));
    this.making.add(id);
    try {
      const home = join(this.deps.data, "homes", id);
      await mkdir(home, { recursive: true });
      if (runtime === "codex") await linkCodexAuthSoon(home, machine.env);
      // Its account, not "this machine": the profile is listed with the workspace's, read from other machines.
      const name = login.email ?? named(runtime);
      log.info("accounts", "profile on the machine's login made", { profile: id, runtime, by: viewer.email });
      await this.save(viewer, `profile ${id} on the machine's login`, (raw) => {
        const made = { id, name, runtime, access: { kind: "subscription" }, home: `homes/${id}`, env: {}, machine: true };
        raw.profiles = [...(Array.isArray(raw.profiles) ? raw.profiles : []), made];
      });
    } finally {
      this.making.delete(id);
    }
    this.afterSignIn(id);
    return id;
  }

  // ── sign-ins ──

  /// Where `id`'s isolated sign-in browser context keeps its cookies and passkeys: inside the profile's own home, or
  /// the pending login's (following its rename once `pendingChanged` creates the profile; null once dropped or failed).
  private loginStateFile(id: string): string | null {
    const profile = this.profile(id);
    if (profile) return profile.machine === true || borrowed(profile) ? null : join(profile.home, LOGIN_BROWSER_FILE);
    const pending = this.pending.get(id);
    if (!pending) return null;
    if (pending.created !== null) {
      const made = this.profile(pending.created);
      return made ? join(made.home, LOGIN_BROWSER_FILE) : null;
    }
    const state = this.logins.get(id)?.state;
    if (state === "failed" || state === "cancelled") return null;
    return join(pending.home, LOGIN_BROWSER_FILE);
  }

  /// POST /profiles/:id/login: a subscription profile signed in (again).
  async startLogin(id: string, viewer: Viewer, lang: Lang = stationLang(), pool = false): Promise<LoginJob> {
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, `unknown profile ${id}`);
    const kind = accessKind(profile);
    const kimi = kimiSignedIn(profile);
    if (kind === "service") {
      if (borrowed(profile)) throw new Refusal(409, tr(lang, "station.share.borrowedEdit"));
      const sid = serviceOf(profile);
      const adapter = sid !== undefined ? this.services.get(sid) : undefined;
      if (!adapter?.login) throw new Refusal(400, tr(lang, "station.admin.loginSubscriptionOnly"));
      log.info("accounts", "service login started from the admin page", { profile: id, service: sid, by: viewer.email });
      const email = await adapter.identity(profile.home).catch(() => null);
      return adapter.login({ id, home: profile.home, email }, { env: this.env, lang, logins: this.logins });
    }
    if (kind !== "subscription" && kind !== "opencode-go" && !kimi) throw new Refusal(400, tr(lang, "station.admin.loginSubscriptionOnly"));
    if (profile.machine === true) throw new Refusal(400, tr(lang, "station.admin.loginOnMachine"));
    if (borrowed(profile)) throw new Refusal(409, tr(lang, "station.share.borrowedEdit"));
    log.info("accounts", "login started from the admin page", { profile: id, by: viewer.email });
    // An OpenCode Go one signs in to the OpenCode Console (its key replaced by the token once it is done).
    if (kind === "opencode-go") return this.logins.startConsole({ id, home: profile.home }, lang);
    if (kimi) {
      const provider = typeof (profile.access as Json)?.provider === "string" ? String((profile.access as Json).provider) : KIMI_CODE;
      const prev = await readKimi(profile.home);
      const authBase = kimiLoginAuthBase(provider, prev?.authBase, this.urls.kimi);
      return this.logins.startKimi({ id, home: profile.home, authBase }, lang);
    }
    if (profile.runtime === "cursor") return this.logins.startCursor({ id, home: profile.home }, lang);
    if (profile.runtime === "copilot") return this.logins.startCopilot({ id, home: profile.home, pool }, lang);
    let email: string | null = null;
    // A company's Google account signs in again the way it did (as it was made, or as its sign-in's file says).
    if (profile.runtime === "agy") {
      const access = profile.access as { enterprise?: unknown } | undefined;
      const enterprise = access?.enterprise === true || agyCompany(await readFile(agyToken(profile.home), "utf8").catch(() => ""));
      return this.logins.start({ id, runtime: "agy", home: profile.home, pool, ...(enterprise ? { enterprise } : {}) }, lang);
    }
    if (profile.runtime === "claude") {
      const fromHome = await accountEmailSoon("claude", profile.home);
      const fallback = EMAIL_RE.test(profile.name.trim()) ? profile.name.trim() : null;
      const candidate = (fromHome ?? fallback)?.trim() ?? "";
      email = EMAIL_RE.test(candidate) ? candidate : null;
    }
    if (profile.runtime === undefined) throw new Refusal(400, tr(lang, "station.admin.loginSubscriptionOnly"));
    // A Kiro account signs in again the way it is signed in (as its check noted: another way is another account).
    if (profile.runtime === "kiro") return this.logins.start({ id, runtime: "kiro", home: profile.home, kiro: await kiroMethodNoted(profile.home) }, lang);
    // (one on the Google AI Ultra plan signs in to it again: ultra.ts)
    const plan = (profile.access as Json)?.plan;
    return this.logins.start({ id, runtime: profile.runtime, home: profile.home, pool, ...(email ? { email } : {}), ...(typeof plan === "string" ? { plan } : {}) }, lang);
  }

  /// POST /logins: signing a subscription in before there is a profile; the profile is made once it succeeds.
  /// `access: "opencode-go"`: an OpenCode Go profile signed in to the OpenCode Console instead (no runtime given);
  /// `access: "kimi-code"`: a Kimi Code profile signed in to Kimi; `access: "agy-enterprise"`: an Antigravity CLI one
  /// signed in to a company's Google account; `access: "kiro-google"`, `"kiro-github"`, `"kiro-builder-id"`: a Kiro one
  /// signed in that way (`runtime: "kiro"` alone, as cores before the choice send: AWS Builder ID). `plan:
  /// "google-ai-ultra"`: the runtime's harness signed in to the Google AI Ultra plan (ultra.ts; a runtime whose only
  /// subscription here is that plan's is signed in to it with none named, as cores before `plan` send).
  async newLogin(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang(), pool = false): Promise<{ id: string; job: LoginJob }> {
    const id = `login-${randomBytes(4).toString("hex")}`;
    const home = join(this.deps.data, "homes", id);
    if (typeof input.service === "string" && input.service !== "") {
      const adapter = this.services.get(input.service);
      if (!adapter?.login) throw new Refusal(400, `unknown service ${text(input.service)}`);
      this.pending.set(id, { service: input.service, home, by: viewer, created: null, error: null });
      log.info("accounts", "service sign-in for a new profile started", { login: id, service: input.service, by: viewer.email });
      return { id, job: await adapter.login({ id, home }, { env: this.env, lang, logins: this.logins }) };
    }
    if (input.access === "opencode-go") {
      this.pending.set(id, { access: "opencode-go", home, by: viewer, created: null, error: null });
      log.info("accounts", "OpenCode sign-in for a new profile started", { login: id, by: viewer.email });
      return { id, job: await this.logins.startConsole({ id, home }, lang) };
    }
    if (input.access === "kimi-code" || input.access === "kimi-code-global") {
      const kimiProvider = input.access === "kimi-code-global" || input.region === "global" ? KIMI_CODE_GLOBAL : KIMI_CODE;
      const authBase = kimiLoginAuthBase(kimiProvider, undefined, this.urls.kimi);
      this.pending.set(id, { access: kimiProvider, home, by: viewer, created: null, error: null });
      log.info("accounts", "Kimi sign-in for a new profile started", { login: id, provider: kimiProvider, by: viewer.email });
      return { id, job: await this.logins.startKimi({ id, home, authBase }, lang) };
    }
    if (input.access === "agy-enterprise") {
      this.pending.set(id, { runtime: "agy", access: "agy-enterprise", home, by: viewer, created: null, error: null, ...(pool === true ? { pool: true } : {}) });
      log.info("accounts", "company Google sign-in for a new profile started", { login: id, by: viewer.email });
      return { id, job: await this.logins.start({ id, runtime: "agy", home, enterprise: true, pool }, lang) };
    }
    const kiro = typeof input.access === "string" ? KIRO_ACCESS[input.access] : undefined;
    if (kiro !== undefined) {
      this.pending.set(id, { runtime: "kiro", kiro, home, by: viewer, created: null, error: null });
      log.info("accounts", "Kiro sign-in for a new profile started", { login: id, method: kiro, by: viewer.email });
      return { id, job: await this.logins.start({ id, runtime: "kiro", home, kiro }, lang) };
    }
    const runtime = runtimeOf(input.runtime);
    if (!runtime) throw new Refusal(400, `unknown runtime ${text(input.runtime)}`);
    const given = input.plan === undefined || input.plan === null ? undefined : input.plan;
    const ultra = ultraOf(runtime, { kind: "subscription", plan: given });
    if (given !== undefined && ultra === undefined) throw new Refusal(400, `unknown plan ${text(given)} for ${runtime}`);
    if (ultra === undefined && !["claude", "codex", "grok", "cursor", "devin", "copilot", "kiro", "agy"].includes(runtime)) throw new Refusal(400, `unknown runtime ${runtime}`);
    const plan = ultra !== undefined ? ULTRA_PLAN : undefined;
    this.pending.set(id, { runtime, home, by: viewer, created: null, error: null, ...(plan !== undefined ? { plan } : {}), ...(pool === true ? { pool: true } : {}) });
    log.info("accounts", "sign-in for a new profile started", { login: id, runtime, by: viewer.email, ...(plan !== undefined ? { plan } : {}) });
    const job = runtime === "cursor" ? await this.logins.startCursor({ id, home }, lang) : runtime === "copilot" ? await this.logins.startCopilot({ id, home, pool }, lang) : await this.logins.start({ id, runtime, home, pool, ...(plan !== undefined ? { plan } : {}) }, lang);
    return { id, job };
  }

  /// The sign-in under `id` as a member is shown it (the profile's page, `GET /profiles/:id/login`): none where the
  /// pool's console runs it (share/pool-login.ts), which a member never sees, cancels or gives a code.
  memberJob(id: string): LoginJob | null {
    if (this.pending.get(id)?.pool === true) return null;
    const job = this.logins.get(id);
    return job?.pool === true ? null : job;
  }

  /// Whether a sign-in for a new profile is under that id.
  hasPending(id: string): boolean {
    return this.pending.has(id);
  }

  /// What came of a sign-in for a new profile (null: none under that id): the profile it made, or why none was.
  pendingOf(id: string): { created: string | null; error: string | null } | null {
    const p = this.pending.get(id);
    return p === undefined ? null : { created: p.created, error: p.error };
  }

  /// A sign-in for a new profile, dropped (DELETE /logins/:id): its command stopped, its home removed unless it made one.
  /// Gone from the list at once; a profile being made of it meanwhile takes its home away itself (`pendingSettled`).
  /// Whether it was dropped (one not known too): not one making its profile now (`committing`), nor one its command is
  /// writing its sign-in for, which end as that does.
  async dropLogin(id: string): Promise<boolean> {
    const pending = this.pending.get(id);
    if (!pending) return true;
    if (pending.committing === true || !this.logins.cancel(id)) return false;
    this.pending.delete(id);
    this.changed();
    if (pending.created === null) await rm(pending.home, { recursive: true, force: true });
    return true;
  }

  /// POST /profiles/claude-token: a Claude subscription made of a token `claude setup-token` made (claude-token.ts),
  /// once Anthropic takes it; no sign-in runs. `login`: a sign-in for a new profile it replaces, dropped once it is made.
  /// Its id.
  async newClaudeTokenProfile(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<string> {
    const token = await this.claudeTokenGiven(input, lang);
    const homes = join(this.deps.data, "homes");
    const trial = join(homes, `new-${randomBytes(4).toString("hex")}`);
    try {
      await giveClaudeToken(trial, token, this.background.now(), lang);
    } catch (e) {
      await rm(trial, { recursive: true, force: true });
      throw new Refusal(500, (e as Error).message);
    }
    // (its id held from the homes' listing to its save: another made meanwhile takes another)
    const id = unique(slug("claude-subscription", 40), await this.takenIdsSoon());
    this.making.add(id);
    try {
      try {
        await rename(trial, join(homes, id));
      } catch (e) {
        await rm(trial, { recursive: true, force: true });
        throw e;
      }
      log.info("accounts", "Claude subscription made of a setup token", { profile: id, by: viewer.email });
      try {
        await this.save(viewer, `profile ${id} of a Claude setup token`, (raw) => {
          const made = { id, name: tr(lang, "station.profile.claudeSubscription"), runtime: "claude", access: { kind: "subscription" }, home: `homes/${id}`, env: {}, maxConcurrentSessions: DEFAULT_NEW_SUBSCRIPTION_MAX_CONCURRENT_SESSIONS, newAccountProtection: true };
          raw.profiles = [...(Array.isArray(raw.profiles) ? raw.profiles : []), made];
        });
      } catch (e) {
        await rm(join(homes, id), { recursive: true, force: true });
        throw e;
      }
    } finally {
      this.making.delete(id);
    }
    // (a sign-in the pool's console runs is none of a member's to drop)
    if (typeof input.login === "string" && this.pending.has(input.login) && this.memberJob(input.login) !== null) await this.dropLogin(input.login);
    this.afterSignIn(id);
    return id;
  }

  /// POST /profiles/:id/login-token: Claude subscription `id` signed in anew by a token `claude setup-token` made, once
  /// Anthropic takes it: a sign-in of it under way is stopped, and what was found of its login before (over, restricted,
  /// an allowance) is of a login it no longer has.
  async giveClaudeTokenTo(id: string, input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, `unknown profile ${id}`);
    if (profile.runtime !== "claude" || accessKind(profile) !== "subscription") throw new Refusal(400, tr(lang, "station.claudeToken.claudeOnly"));
    if (profile.machine === true) throw new Refusal(400, tr(lang, "station.admin.loginOnMachine"));
    if (borrowed(profile)) throw new Refusal(409, tr(lang, "station.share.borrowedEdit"));
    const token = await this.claudeTokenGiven(input, lang);
    this.logins.cancel(id);
    try {
      await giveClaudeToken(profile.home, token, this.background.now(), lang);
    } catch (e) {
      throw new Refusal(500, (e as Error).message);
    }
    log.info("accounts", "Claude subscription signed in by a setup token", { profile: id, by: viewer.email });
    // What was asked of the login before (an allowance, a check) is not taken for this one's: its allowance is not told
    // till this one's is (a probe after its check: afterSignIn), and none from before is kept for it past a restart.
    this.loginGeneration.set(id, (this.loginGeneration.get(id) ?? 0) + 1);
    const notTold = { state: "unsupported", windows: [], detail: tr(lang, "station.quota.claudeTokenUnsupported"), checkedAt: this.background.now() };
    this.quotas.set(id, notTold);
    this.#keepQuota(id, notTold);
    this.quotaUnanswered.delete(id);
    this.invalidateHome(id);
    this.changed();
    this.afterSignIn(id);
  }

  /// The token a request gives (`token`), checked with Anthropic: refused as the check says.
  private async claudeTokenGiven(input: Record<string, unknown>, lang: Lang): Promise<string> {
    const pasted = typeof input.token === "string" ? input.token : "";
    try {
      return await checkedClaudeToken(pasted, this.urls, this.deps.claudeVersion?.() ?? null, lang);
    } catch (e) {
      if (e instanceof ClaudeTokenRefused) throw new Refusal(e.status, e.message);
      throw e;
    }
  }

  /// A sign-in for a new profile moved on: once it succeeds the profile is made, named by the account signed in.
  private async pendingChanged(id: string) {
    // One at a time for an id: told again while its files are read, it would make the profile twice. What it is told
    // meanwhile is settled once the one under way is.
    if (this.settling.has(id)) {
      this.settling.set(id, true);
      return;
    }
    try {
      do {
        this.settling.set(id, false);
        await this.pendingSettled(id);
      } while (this.settling.get(id) === true);
    } finally {
      this.settling.delete(id);
    }
  }

  private async pendingSettled(id: string) {
    const p = this.pending.get(id);
    if (!p) return;
    const state = this.logins.get(id)?.state;
    if (state === "failed" || state === "cancelled") {
      await rm(p.home, { recursive: true, force: true });
      return;
    }
    if (state !== "done" || p.created !== null || p.error !== null) return;
    const lang = stationLang();
    // Dropped, or made, while its files were read: nothing more of it.
    const gone = () => this.pending.get(id) !== p || p.created !== null || p.error !== null;
    const signedIn = p.access === "opencode-go" ? await readConsole(p.home) : null;
    if (gone()) return;
    if (p.access === "opencode-go" && !signedIn) return this.pendingFailed(id, tr(lang, "station.login.consoleUnreadable"));
    const kimi = isKimiCode(p.access);
    const kimiLogin = kimi ? await readKimi(p.home) : null;
    if (gone()) return;
    if (kimi && !kimiLogin) return this.pendingFailed(id, tr(lang, "station.login.kimiUnreadable"));
    let kiroEmail: string | null = null;
    if (p.runtime === "kiro") {
      // Wait for `kiro-cli login` to close its database and drop any set-aside copy, then query `kiro-cli whoami`
      // so the new profile gets its real email for `id`, `name`, and `account.json` right away (`data.sqlite3` has no email).
      await this.logins.restoreKiro(p.home);
      if (gone()) return;
      const who = await readKiroAccount(p.home, this.env, { command: this.deps.loginCommands?.kiro, method: p.kiro }).catch(() => null);
      if (gone()) return;
      if (who?.parsed.loggedIn) kiroEmail = who.parsed.email;
    }
    let ultraEmail: string | null = null;
    const ultra = p.runtime !== undefined ? ultraOf(p.runtime, { kind: "subscription", plan: p.plan }) : undefined;
    if (ultra !== undefined) {
      const acct = await resolveUltraAccount(ultra, p.home, { signedInAt: this.background.now(), userinfoUrl: this.deps.urls?.googleUserinfo }).catch(() => null);
      if (gone()) return;
      if (acct !== null) ultraEmail = acct.email;
    }
    const email = signedIn
      ? signedIn.email
      : kimi
        ? null
        : p.service !== undefined
          ? ((await this.services.get(p.service)?.identity(p.home)) ?? null)
          : p.runtime !== undefined
            ? (kiroEmail ?? ultraEmail ?? (await accountEmailSoon(p.runtime, p.home)))
            : null;
    if (gone()) return;
    const base = signedIn
      ? "opencode-go"
      : kimi
        ? (p.access === KIMI_CODE_GLOBAL ? KIMI_CODE_GLOBAL : KIMI_CODE)
        : p.service !== undefined
          ? (slug(email ?? p.service, 40) || p.service)
          : (slug(email ?? `${p.runtime ?? "account"}-subscription`, 40) || p.runtime || "account");
    const taken = await this.takenIdsSoon();
    if (gone()) return;
    // (its id held from the homes' listing to its save: another made meanwhile takes another)
    const profileId = unique(base, taken);
    const target = join(this.deps.data, "homes", profileId);
    this.making.add(profileId);
    try {
      await this.madeOfLogin(id, p, profileId, target, signedIn, kimi, email, lang, gone);
    } finally {
      this.making.delete(profileId);
    }
  }

  /// `pendingSettled`'s profile `profileId` made of sign-in `id`: its home moved to `target`, the profile saved.
  private async madeOfLogin(id: string, p: Pending, profileId: string, target: string, signedIn: ConsoleLogin | null, kimi: boolean, email: string | null, lang: Lang, gone: () => boolean) {
    if (gone()) return;
    // (one profile or none: a drop meanwhile is refused, never said over a profile that then lands)
    p.committing = true;
    try {
      await this.makeOfLogin(id, p, profileId, target, signedIn, kimi, email, lang, gone);
    } finally {
      p.committing = false;
    }
  }

  private async makeOfLogin(id: string, p: Pending, profileId: string, target: string, signedIn: ConsoleLogin | null, kimi: boolean, email: string | null, lang: Lang, gone: () => boolean) {
    try {
      await rename(p.home, target);
    } catch (e) {
      if (gone()) return;
      log.warn("accounts", "could not move a new profile's home", { login: id, error: (e as Error).message });
      return this.pendingFailed(id, tr(lang, "station.login.homeFailed", { error: (e as Error).message }));
    }
    // Dropped while it moved (`dropLogin` found nothing at its old place): taken away here.
    if (gone()) {
      await rm(target, { recursive: true, force: true });
      return;
    }
    // How a Kiro account was signed in to, noted in its home for signing in again the same way.
    if (p.runtime === "kiro" && p.kiro !== undefined) await noteKiroAccount(target, { method: p.kiro }).catch(() => {});
    const enterprise = p.access === "agy-enterprise";
    const subscriptionName = () => {
      // (no email kept of a Google AI Ultra plan sign-in: the plan and its harness name it)
      if (p.runtime !== undefined && ultraOf(p.runtime, { kind: "subscription", plan: p.plan }) !== undefined) return tr(lang, "station.profile.ultraSubscription", { runtime: named(p.runtime) });
      if (p.runtime === "claude") return tr(lang, "station.profile.claudeSubscription");
      if (p.runtime === "codex") return tr(lang, "station.profile.chatgptSubscription");
      if (p.runtime === "grok") return tr(lang, "station.profile.grokSubscription");
      if (p.runtime === "cursor") return tr(lang, "station.profile.cursorSubscription");
      if (p.runtime === "devin") return tr(lang, "station.profile.devinSubscription");
      if (p.runtime === "agy") return tr(lang, "station.profile.agySubscription");
      if (p.runtime === "kiro") return tr(lang, "station.profile.kiroSubscription");
      return profileId;
    };
    const name = signedIn
      ? (email ?? "OpenCode Go")
      : kimi
        ? "Kimi Code"
        : p.service !== undefined
          ? (email ?? this.services.get(p.service)?.name ?? p.service)
          : enterprise
            ? (email ?? tr(lang, "station.profile.agyEnterpriseSubscription"))
            : (email ?? subscriptionName());
    try {
      await this.save(p.by, `profile ${profileId} from a sign-in`, (raw) => {
        // An OpenCode Go one runs every runtime its key does (it has none of its own).
        // A Kimi Code one runs Claude Code, its token read from its home (kimi.ts), never kept here.
        const maxConcurrentSessions = DEFAULT_NEW_SUBSCRIPTION_MAX_CONCURRENT_SESSIONS;
        const made = signedIn
          ? { id: profileId, name, access: { kind: "opencode-go", key: signedIn.access, login: true }, home: `homes/${profileId}`, env: {}, maxConcurrentSessions, newAccountProtection: true }
          : kimi
            ? { id: profileId, name, access: { kind: "api-provider", provider: p.access === KIMI_CODE_GLOBAL ? KIMI_CODE_GLOBAL : KIMI_CODE, login: true }, home: `homes/${profileId}`, env: {}, maxConcurrentSessions, newAccountProtection: true }
            : p.service !== undefined
              ? { id: profileId, name, access: { kind: "service", service: p.service }, home: `homes/${profileId}`, env: {} }
              : { id: profileId, name, ...(p.runtime !== undefined ? { runtime: p.runtime } : {}), access: enterprise ? { kind: "subscription", enterprise: true } : { kind: "subscription", ...(p.plan !== undefined ? { plan: p.plan } : {}) }, home: `homes/${profileId}`, env: {}, maxConcurrentSessions, newAccountProtection: true };
        raw.profiles = [...(Array.isArray(raw.profiles) ? raw.profiles : []), made];
      });
    } catch (e) {
      log.warn("accounts", "the signed-in profile was not saved", { login: id, error: (e as Error).message });
      // (its home, no profile's, removed wherever it is: where it was moved to, and where it was)
      for (const at of [target, p.home]) await rm(at, { recursive: true, force: true }).catch((err) => log.warn("accounts", "a new profile's home that made none was not removed", { login: id, home: at, error: (err as Error).message }));
      return this.pendingFailed(id, tr(lang, "station.login.saveFailed", { error: (e as Error).message }));
    }
    p.created = profileId;
    this.changed();
    this.afterSignIn(profileId);
    // Kept a while for the page that started it to follow it to the profile.
    this.background.after(PENDING_KEPT_MS, () => void this.dropLogin(id));
  }

  /// A sign-in for a new profile that made none: why kept for its page, its home (no profile's) removed.
  private pendingFailed(id: string, error: string) {
    const p = this.pending.get(id);
    if (p) {
      p.error = error;
      void rm(p.home, { recursive: true, force: true }).catch((e) => log.warn("accounts", "a new profile's home that made none was not removed", { login: id, home: p.home, error: (e as Error).message }));
    }
    this.changed();
  }

  /// An OpenCode Go profile just signed in to the OpenCode Console: the token left in its home is its key now.
  /// Whether its key was set: not once the profile, or the sign-in that started at `startedAt`, changed while its file
  /// was read (edited to another access, deleted, signed in again).
  private async signedInConsole(id: string, startedAt: number): Promise<boolean> {
    const profile = this.profile(id);
    const login = profile ? await readConsole(profile.home) : null;
    const now = this.profile(id);
    const job = this.logins.get(id);
    if (!now || accessKind(now) !== "opencode-go" || job?.state !== "done" || job.startedAt !== startedAt) return false;
    if (!login) {
      log.warn("accounts", "an OpenCode sign-in left no token", { profile: id });
      return false;
    }
    try {
      await this.setConsoleKey(id, login.access, "signed in to OpenCode");
      return true;
    } catch (e) {
      log.warn("accounts", "the OpenCode sign-in was not saved", { profile: id, error: (e as Error).message });
      return false;
    }
  }

  /// The key of a profile signed in to the OpenCode Console, set to its current token (the runtimes are given it).
  private async setConsoleKey(id: string, key: string, why: string): Promise<void> {
    await this.deps.config.updateSoon((raw) => {
      const p = (Array.isArray(raw.profiles) ? raw.profiles : []).find((x: Json) => x?.id === id);
      if (!p) throw new Error(`unknown profile ${id}`);
      p.access = { kind: "opencode-go", key, login: true };
    });
    log.info("accounts", "OpenCode token saved as the profile's key", { profile: id, why });
  }

  /// Each profile signed in to the OpenCode Console whose token runs out within CONSOLE_RENEW_BEFORE_MS, renewed (only
  /// where it is signed in: a copy another station shares gets the new key from it).
  private renewConsoles() {
    for (const p of this.profiles()) {
      if (accessKind(p) !== "opencode-go" || (p.access as Json)?.login !== true || borrowed(p)) continue;
      this.background.spawn(async () => {
        const login = await readConsole(p.home);
        if (!login || login.expiresAt - wall.now() > CONSOLE_RENEW_BEFORE_MS) return;
        await this.renewConsole(p.id);
      });
    }
  }

  /// Renews a profile's OpenCode Console token now (once at a time: its refresh token is spent).
  renewConsole(id: string): Promise<void> {
    const busy = this.renewing.get(id);
    if (busy) return busy;
    const run = (async () => {
      const profile = this.profile(id);
      const login = profile ? await readConsole(profile.home) : null;
      if (!profile || !login) return;
      let token;
      try {
        token = await renewToken(this.urls.console, login.refresh);
      } catch (e) {
        log.warn("accounts", "could not renew an OpenCode token", { profile: id, error: (e as Error).message });
        // Refused: signed out there; its check says it needs signing in again.
        if (e instanceof RenewRefused) await this.check(id).catch(() => undefined);
        return;
      }
      // The refresh token was spent: the new one is written before anything else can fail.
      await writeConsole(profile.home, { ...login, access: token.access, refresh: token.refresh, expiresAt: wall.now() + token.expiresInMs, org: token.org ?? login.org });
      // Given another key, or deleted, while it was renewed: what was given stays.
      const now = this.profile(id);
      if (!now || accessKind(now) !== "opencode-go" || (now.access as Json)?.login !== true) {
        log.info("accounts", "an OpenCode token renewed for a profile no longer signed in to it; its key left as it is", { profile: id });
        return;
      }
      await this.setConsoleKey(id, token.access, "renewed");
    })().finally(() => this.renewing.delete(id));
    this.renewing.set(id, run);
    return run;
  }

  /// Each profile signed in to Kimi whose token is due (kimi.ts kimiDue), renewed (only on its station: it is not lent).
  private renewKimis() {
    for (const p of this.profiles()) {
      if (!kimiSignedIn(p) || borrowed(p) || p.enabled === false) continue;
      this.background.spawn(async () => {
        const login = await readKimi(p.home);
        // Its home not readable: said once, so a station whose minute timer is not the one keeping it current is seen,
        // without a line a minute for a home that stays unreadable (read again and said anew once it is readable).
        if (!login) {
          if (!this.kimiUnreadable.has(p.id)) {
            this.kimiUnreadable.add(p.id);
            log.warn("accounts", "a Kimi sign-in's token cannot be read", { profile: p.id });
          }
          return;
        }
        this.kimiUnreadable.delete(p.id);
        if (!kimiDue(login, wall.now())) return;
        await this.renewKimi(p.id);
      });
    }
  }

  /// A profile's key made current before a runtime is given it: a Kimi sign-in's token, renewed now where it is due.
  /// Its minute timer may not have looked since the machine slept or the station came up, and a runtime is handed the
  /// file's words once (agents/claude.ts `apiKeyHelper`), an expired one failing every request it then makes.
  /// Null when the key is good to give; what a person must do when the sign-in is over or its token could not be renewed.
  async keyReady(profile: Profile): Promise<NoticeCode | null> {
    if (!kimiSignedIn(profile) || borrowed(profile)) return null;
    const again = code("station.profile.kimiSignInAgain");
    let login = await readKimi(profile.home);
    if (!login || login.refresh === "") return again;
    if (!kimiDue(login, wall.now())) return null;
    await this.renewKimi(profile.id);
    login = await readKimi(profile.home);
    return !login || login.refresh === "" || login.expiresAt <= wall.now() ? again : null;
  }

  /// Renews a profile's Kimi token now (once at a time: its refresh token is spent); a token not yet due stays, and one
  /// signed out (its refresh token refused, then dropped) is not asked again until it is signed in again.
  renewKimi(id: string): Promise<void> {
    const busy = this.renewing.get(id);
    if (busy) return busy;
    let refused = false;
    const run = (async () => {
      const profile = this.profile(id);
      const login = profile ? await readKimi(profile.home) : null;
      if (!profile || !login || login.refresh === "" || !kimiDue(login, wall.now())) return;
      let token;
      try {
        const provider = typeof (profile.access as Json)?.provider === "string" ? String((profile.access as Json).provider) : KIMI_CODE;
        const authBase = kimiAuthBase(provider, login.authBase, this.urls.kimi);
        token = await renewKimiToken(authBase, login.refresh, login.deviceId);
      } catch (e) {
        log.warn("accounts", "could not renew a Kimi token", { profile: id, error: (e as Error).message });
        if (e instanceof RenewRefused) {
          await writeKimi(profile.home, { ...login, refresh: "" });
          refused = true;
        }
        return;
      }
      // The refresh token was spent: the new one is written before anything else can fail.
      await writeKimi(profile.home, { ...login, access: token.access, refresh: token.refresh, expiresAt: wall.now() + token.expiresInMs, lifeMs: token.expiresInMs });
    })().finally(() => this.renewing.delete(id));
    this.renewing.set(id, run);
    // Refused: signed out there; its check (which renews first, so not within this) says it needs signing in again.
    return run.then(async () => {
      if (refused) await this.check(id).catch(() => undefined);
    });
  }

  /// A profile just signed in: checked (which lists its models, all of them run) and its allowance read, so its page
  /// shows them at once.
  private afterSignIn(id: string, loginStartedAt?: number) {
    this.authRevoked.delete(id);
    this.deps.hub?.accounts.resetAllowance?.(id);
    if (this.quotas.get(id)?.restricted === true) {
      this.quotas.delete(id);
      this.deps.loginBack?.(id);
    }
    const profile = this.profile(id);
    // A completed Codex sign-in replaces the login which the provider refused. If the allowance service happens to be
    // unreachable now, keep the new sign-in's status; a new refusal will mark it again.
    if (profile?.runtime === "codex" && accessKind(profile) === "subscription") {
      this.loginGeneration.set(id, (this.loginGeneration.get(id) ?? 0) + 1);
      this.codexLogin(id, false);
      // Which account it is on now, for the pool's next pick.
      void this.codexAccountRead(profile, true).catch(() => {});
    }
    // Its copies on other stations take the new sign-in (share/index.ts `loginUpdated`).
    if (profile && accessKind(profile) === "subscription" && !borrowed(profile)) this.deps.shared?.loginUpdated?.(id);
    this.background.spawn(async () => {
      const profile = this.profile(id);
      // A running `agy` never reads its sign-in's file again (agents/agy.ts AGY_LENT_RENEW_MS); a Kiro re-login
      // replaces `data.sqlite3` via rename + unlink (`login.ts` `kiroSetAside` / `kiroDropAside`), so running
      // `kiro-cli acp` processes keep their SQLite pool file descriptors on the deleted old database. Restart their
      // sessions' processes on the new sign-in.
      if (profile?.runtime === "agy" || profile?.runtime === "kiro") {
        try {
          await this.deps.hub?.profileLoginChanged?.(id);
        } catch (e) {
          log.warn("accounts", "could not restart the profile's sessions after sign-in", { profile: id, runtime: profile.runtime, error: (e as Error).message });
        }
      }
      if (profile?.runtime === "codex") {
        try {
          await this.deps.codex?.()?.loginChanged?.(id);
        } catch (e) {
          log.warn("accounts", "could not replace the codex app-server after sign-in", { profile: id, error: (e as Error).message });
        }
      }
      try {
        await this.check(id);
      } catch (e) {
        log.warn("accounts", "check after sign-in failed", { profile: id, error: (e as Error).message });
      }
      // If the post-sign-in check still says this profile needs login (for example an account mismatch or an
      // unreadable token), drop the finished "done" job so the UI leaves "Signed in, adding" and lets the
      // person sign in again instead of spinning indefinitely.
      if (loginStartedAt !== undefined && this.checks.get(id)?.state === "login") {
        this.logins.clearFinished(id, loginStartedAt);
      }
      // A reading started before the new sign-in must finish before its own is asked.
      await this.readQuota(id, true);
    });
  }

  /// The models outdated on this station's profiles (models.ts) unchecked, each once: config.json keeps which were
  /// (`outdatedUnchecked`), so one checked again by hand stays. Worked out at the start and again as a check finds other
  /// models (a newer one offered, an old one gone).
  private async uncheckOutdated(): Promise<void> {
    const unchecked = (raw: Json) => {
      const done = new Set<string>(Array.isArray(raw?.outdatedUnchecked) ? raw.outdatedUnchecked.filter((k: unknown) => typeof k === "string") : []);
      const { changes, unchecked } = uncheckOutdated(raw, this.allowedModels, done);
      return { changes, now: [...new Set([...done, ...unchecked])].sort() };
    };
    // Worked out on a copy first: config.json is written only when something changes.
    if (unchecked(structuredClone(this.deps.config.raw())).changes.length === 0) return;
    let changes: ReturnType<typeof unchecked>["changes"] = [];
    try {
      await this.deps.config.updateSoon((raw) => {
        const done = unchecked(raw);
        changes = done.changes;
        raw.outdatedUnchecked = done.now;
      });
    } catch (e) {
      log.warn("accounts", "could not uncheck the outdated models", { error: (e as Error).message });
      return;
    }
    for (const c of changes) log.info("accounts", "outdated models unchecked", { profile: c.profile, removed: c.removed.join(" "), added: c.added.join(" ") });
  }

  /// The catalog named models it had not (models/module.ts): the profiles whose check found a model of one of their
  /// makers are checked again, so a model a provider has just begun to offer is offered here, and replaces the one before
  /// it, without the station starting again (Fable 5.2 came out with the stations up, 2026-11-09).
  newModels(keys: readonly string[]) {
    const makers = new Set(keys.flatMap((k) => facts(k)?.maker ?? []));
    if (makers.size === 0) return;
    const ids = this.profiles()
      .filter((p) => p.enabled !== false && (this.checks.get(p.id)?.models ?? []).some((m) => makers.has(facts(m)?.maker ?? "")))
      .map((p) => p.id);
    if (ids.length === 0) return;
    log.info("accounts", "new models in the catalog: their makers' profiles checked again", { models: keys.join(" "), profiles: ids.join(" ") });
    this.background.spawn(() => this.checkEach(ids, stationLang()).catch(() => undefined));
  }

  /// What profile `id` can decide with: what was found for the same key, endpoint and models (`fingerprint`) is kept,
  /// and probed again only when a manager asks (`rediscover`), the profile changed, it was signed out, or the provider
  /// now lists other models among those a discovery tries (`sameModelList`). Each probe is a billed completion on the profile's own key (up to 8
  /// models), and checks run on every start, catalog change and recheck: probing on each billed an idle key every day
  /// (beta updates restart a station some 50 times a day).
  /// Whether profile `id` has (or can have) a decision capability that needs re-probing when `disabledModels` changes.
  hasDecisionCapability(id: string): boolean {
    const state = this.checks.get(id)?.decision?.state;
    if (state !== undefined && state !== "unsupported") return true;
    const p = this.profiles().find((x) => x.id === id);
    return p !== undefined && supportsDecision(p);
  }

  private async decisionOf(profile: Profile, check: ProfileCheck, rediscover: boolean): Promise<Capability> {
    const before = this.checks.get(profile.id);
    const kept = before?.decision;
    // (a Codex profile's key and address are in its files: read before its fingerprint is taken, as `discover` does)
    await profileFilesRead(profile);
    const keep =
      !rediscover &&
      check.state !== "login" &&
      check.state !== "failed" &&
      isObject(kept) &&
      typeof kept.state === "string" &&
      // (one from before `reason` may be a sign-out's: found again once)
      typeof kept.reason === "string" &&
      kept.reason !== "signed_out" &&
      kept.fingerprint === fingerprint(profile) &&
      // (a list not read this time says nothing; one read says what can be tried)
      (!Array.isArray(check.models) || sameModelList(check.models, before?.models));
    return keep ? kept! : this.discoverFn(profile, check);
  }

  /// Checks the profiles, four at a time; throws the first refusal once all are done.
  private async checkEach(ids: readonly string[], lang: Lang, rediscover = false) {
    const errors: unknown[] = [];
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        try {
          await this.check(id, lang, false, false, rediscover);
        } catch (e) {
          errors.push(e);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (errors.length > 0) throw errors[0];
  }

  // ── checks and allowances ──

  /// `forced`: a login found over here whatever its check says (`revoke`).
  /// `immediate`: flush to SQLite synchronously (false coalesces background waves into one transaction).
  /// Returns true when the kept check changed; unchanged rechecks skip redundant SQLite commits and overview pushes.
  /// `anew`: a person asked for it (`askedCheck`), so one that says the same is stamped and kept again: when it was
  /// checked is what they pressed to see.
  private keepCheck(id: string, check: ProfileCheck, forced = false, immediate = true, anew = false): boolean {
    const before = this.checks.get(id);
    const revoked = this.authRevoked.get(id);
    if (revoked !== undefined && check.state !== "login" && check.state !== "failed") {
      // Good again only by an allowance read since it was found over (a sign-in anew forgets it: afterSignIn): one read
      // here is one kept since; a borrowed one's host's is one it read later (a host from before answers what it had).
      const quota = this.quotas.get(id);
      const since = quota !== undefined && typeof quota.checkedAt === "number" &&
        (borrowed(this.profile(id)) ? quota.checkedAt > revoked.quotaAt : quota !== revoked.quota && quota.checkedAt >= revoked.quotaAt);
      if (quota?.state === "ok" && since) this.authRevoked.delete(id);
      else {
        check = { ...check, state: "login", detail: revoked.detail };
        forced = true;
      }
    }
    if (!anew && sameProfileCheck(before, check)) {
      check.checkedAt = before!.checkedAt;
      if (immediate && this.#pendingStatusWrites.has(id)) this.flushStatusWrites(true);
      return false;
    }
    check.checkedAt = this.background.now();
    if (check.state === "login" && before?.state !== "login") this.lost(id, before, forced);
    else if (check.state === "ok" && before?.state !== "ok") this.deps.loginBack?.(id);
    const foundBefore = this.found(id);
    const allowedBefore = this.allowedModels(id);
    this.checks.set(id, check);
    // The hub's config takes only the models a check found (`found`) and lets it name (`allowedModels`): a check that
    // found the same keeps it, as one stamped anew on every round made every profile's config again for each overview
    // and pick (0.1.11070).
    if (!sameModels(foundBefore, this.found(id)) || !sameModels(allowedBefore, this.allowedModels(id))) this.checksChanged++;
    this.#queueStatusWrite(id, { check }, immediate);
    // Other models found: one may now replace one the profile names.
    if (
      JSON.stringify(before?.models ?? null) !== JSON.stringify(check.models) ||
      JSON.stringify(before?.fusion ?? null) !== JSON.stringify(check.fusion ?? null)
    ) {
      this.#unchecking = this.uncheckOutdated().catch(() => {});
    }
    this.changed();
    return true;
  }

  /// A subscription's login newly over, told to the managers where it had signed in (or was found over here): a profile
  /// made and never signed in is not. A borrowed one's host tells its own, unless it was found over here alone.
  private lost(id: string, before: ProfileCheck | undefined, forced: boolean) {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false || accessKind(profile) !== "subscription") return;
    if (borrowed(profile) ? !forced : !(forced || before?.state === "ok" || this.quotas.has(id))) return;
    this.deps.loginLost?.({ id, profile, station: borrowed(profile) ? (this.deps.shared?.hostName?.(profile) ?? null) : null });
  }

  /// Its login taken as over (a runtime refused on it, and its recheck found it so; or its host said so): its check says
  /// to sign in again, and the pool passes it over (sessions/pool.ts `signsIn`) until it signs in anew. `seen`: the
  /// newest allowance reading its host gave meanwhile (a borrowed one's), which an allowance must be newer than to undo it.
  private revoke(id: string, notify: boolean, seen = 0) {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false || accessKind(profile) !== "subscription") return;
    const detail = tr(stationLang(), "station.quota.signInExpired");
    const quota = this.quotas.get(id);
    const had = this.authRevoked.get(id)?.quotaAt ?? 0;
    this.authRevoked.set(id, { detail, quota, quotaAt: Math.max(quota?.checkedAt ?? 0, seen, had) });
    const before = this.checks.get(id);
    if (before?.state === "login") return;
    this.keepCheck(id, { ...(before ?? { models: null, checkedAt: 0 }), state: "login", detail, ...(profile.runtime === "codex" ? { codexRevoked: true } : {}) }, notify);
  }

  /// A borrowed profile's host said its login is over (share/index.ts LOGIN_OVER): the host tells its own managers.
  markLoginExpired(id: string) {
    this.borrowFailed.delete(id);
    const profile = this.profile(id);
    this.revoke(id, profile !== undefined && !borrowed(profile));
  }

  /// A borrowed profile's host could not lend a sign-in (share/index.ts `notLent`): mark it unavailable right away
  /// so sessions fail over to another profile without
  /// revoking the login or alerting managers. Cleared once the host answers again. `notRenewed`: the host answered
  /// that its login runs out soon and could not be renewed for now, which its check says rather than that it is away.
  markBorrowUnavailable(id: string, notRenewed = false) {
    const profile = this.profile(id);
    if (!profile || !borrowed(profile)) return;
    const order = this.checkOrder(id);
    this.checkKept(id, order);
    this.borrowFailed.add(id);
    this.borrowedUnreachableLogged.add(id);
    const host = this.deps.shared?.hostName?.(profile) ?? "";
    const previous = this.checks.get(id);
    const check: ProfileCheck = {
      state: "failed",
      detail: notRenewed ? tr(stationLang(), "station.share.notRenewed") : tr(stationLang(), "station.share.hostOffline", { host }),
      models: null,
      checkedAt: 0,
    };
    if (previous !== undefined && previous.models !== null) {
      check.models = previous.models;
      if (previous.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
      if (previous.modelEffortDefaults !== undefined) check.modelEffortDefaults = previous.modelEffortDefaults;
      if (previous.codexUltrafastModels !== undefined) check.codexUltrafastModels = previous.codexUltrafastModels;
      if (previous.fusion !== undefined) check.fusion = previous.fusion;
      if (previous.modelsPlan !== undefined) check.modelsPlan = previous.modelsPlan;
    }
    if (previous?.codexRevoked) check.codexRevoked = true;
    this.keepCheck(id, check);
  }

  /// Marks a profile blocked after a turn hit a provider account-restriction error (e.g. Anthropic Verification
  /// Portal, FB-68) while its usage endpoint still answers ok: kept blocked across background quota rounds until
  /// re-signed in or explicitly checked/refreshed, notified once to workspace managers, and pushed to borrowers.
  private blockRestricted(id: string, reason: string, notify: boolean) {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false) return;
    const cleaned = reason.replace(/^\s*API Error:\s*/i, "").replace(/\s+/g, " ").trim();
    const said = [...cleaned].slice(0, 200).join("");
    const detail = said !== "" ? tr(stationLang(), "station.quota.accountRestrictedSaying", { said }) : tr(stationLang(), "station.quota.accountRestricted");
    const wasBlocked = this.quotas.get(id)?.state === "blocked" && this.quotas.get(id)?.restricted === true;
    const read: ProfileQuota = { state: "blocked", windows: [], detail, checkedAt: this.background.now(), restricted: true };
    this.quotas.set(id, read);
    this.#keepQuota(id, read);
    this.changed();
    if (!wasBlocked && notify) {
      this.deps.loginLost?.({ id, profile, station: borrowed(profile) ? (this.deps.shared?.hostName?.(profile) ?? null) : null, restricted: true });
    }
    if (!wasBlocked && !borrowed(profile)) {
      this.deps.shared?.statusUpdated?.(id);
    }
  }

  /// Profile `id` asked again after a runtime on it was refused (sessions/accounts.ts `recheck`): its login is good only
  /// where its check says so and, for a runtime whose allowance is read, an allowance read now does too (or goes
  /// unanswered — 429/5xx/timeout — while the login was not already revoked); a borrowed one where its host says so
  /// having read it again (a host from before answers what it had: not taken for a reading). Else it is over (`revoke`).
  /// `force`: refused again after a recheck and a retry in the same turn, it is over.
  /// `reason`: the failure message, so an explicit account restriction (FB-68) blocks the profile immediately.
  async recheckProfile(id: string, force = false, reason?: string): Promise<{ quotaUnanswered?: boolean } | void> {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false) return;
    if (borrowed(profile) && this.borrowFailed.has(id) && this.checks.get(id)?.state === "failed" && !(typeof reason === "string" && accountRestricted(reason))) {
      return;
    }
    if (typeof reason === "string" && accountRestricted(reason)) {
      if (this.quotas.get(id)?.state === "blocked" && this.quotas.get(id)?.restricted === true) return;
      if (borrowed(profile) && this.deps.shared) {
        const got = await this.borrowedStatus(profile, true, reason, true).catch(() => null);
        const hostBlocked = isObject(got?.quota) && got.quota.state === "blocked";
        this.blockRestricted(id, reason, !hostBlocked);
        return;
      }
      this.blockRestricted(id, reason, true);
      return;
    }
    if (accessKind(profile) !== "subscription") {
      await this.check(id).catch(() => undefined);
      return;
    }
    const quotaRead = QUOTA_RUNTIMES.includes(profile.runtime);
    const readAt = (got: { quota: Json } | null) => (isObject(got?.quota) && typeof got.quota.checkedAt === "number" ? got.quota.checkedAt : 0);
    const saysOver = (got: { check: Json } | null) => isObject(got?.check) && got.check.state === "login";
    if (borrowed(profile) && this.deps.shared) {
      // What its host has read already (here never asked yet, or asked before the host's own round read it again): a
      // reading after a refusal is one newer than that, never what a host from before answers it had.
      const prior = await this.borrowedStatus(profile, false, undefined, true).catch(() => null);
      const before = Math.max(this.quotas.get(id)?.checkedAt ?? 0, readAt(prior));
      // (the host saying so itself tells its own managers)
      if (force) return this.revoke(id, !saysOver(prior), before);
      const got = await this.borrowedStatus(profile, true, undefined, true).catch(() => null);
      const check = got?.check;
      const quota = got?.quota;
      // (an allowance not told, as a `claude setup-token` login's, read anew is as good as one told: as one here;
      // a transient 429/5xx/timeout on the host's allowance endpoint leaves a valid check standing without revoking)
      const quotaConfirmed = !quotaRead ||
        (isObject(quota) && (quota.state === "ok" || quota.state === "unsupported") && typeof quota.checkedAt === "number" && quota.checkedAt > before);
      const quotaUnanswered = got?.quotaUnanswered === true;
      const good = isObject(check) && check.state === "ok" && (quotaConfirmed || (quotaUnanswered && !this.authRevoked.has(id)));
      if (good) {
        if (quotaConfirmed) this.authRevoked.delete(id);
        await this.checkBorrowed(profile, stationLang()).catch(() => undefined);
        return quotaUnanswered ? { quotaUnanswered: true } : undefined;
      }
      return this.revoke(id, !saysOver(got), Math.max(before, readAt(got)));
    }
    if (force) return this.revoke(id, true);
    const generation = this.loginGeneration.get(id) ?? 0;
    const quotaMeta: { unanswered?: boolean } = {};
    const quota = quotaRead && this.quotaFn ? await this.readQuota(id, true, false, { stands: true, out: quotaMeta }).catch(() => null) : undefined;
    const check = await this.check(id, stationLang(), true).catch(() => null);
    // (signed in anew meanwhile: what was asked is of the login before)
    if ((this.loginGeneration.get(id) ?? 0) !== generation) return;
    const quotaUnanswered = quota !== null && quotaMeta.unanswered === true;
    const quotaConfirmed = quota === undefined || (!quotaUnanswered && (quota?.state === "ok" || quota?.state === "unsupported"));
    const good = check?.state === "ok" && (quotaConfirmed || (quotaUnanswered && !this.authRevoked.has(id)));
    if (good) {
      if (quotaConfirmed) this.authRevoked.delete(id);
      if (this.checks.get(id)?.state !== "ok") this.keepCheck(id, { ...check! });
      return quotaUnanswered ? { quotaUnanswered: true } : undefined;
    }
    this.revoke(id, true);
  }

  /// A Codex provider refusal outlives `codex login status`, which only sees that a local token exists. A successful
  /// provider allowance read clears it. Keep the last known models and capabilities for the account pool.
  private codexLogin(id: string, revoked: boolean, lang: Lang = stationLang()) {
    const before = this.checks.get(id);
    if (revoked) {
      this.keepCheck(id, { ...(before ?? { models: null, checkedAt: 0 }), state: "login", detail: tr(lang, "station.quota.codexLogin"), codexRevoked: true });
    } else if (before?.codexRevoked) {
      const { codexRevoked: _, ...kept } = before;
      this.keepCheck(id, { ...kept, state: "ok", detail: tr(lang, "station.profile.signedIn") });
    }
  }

  /// `check` as a device asks it (POST /profiles/:id/check): asked again while the same is under way for the same
  /// profile and sign-in, the answer is that one's. Every device that sees a profile not checked yet asks at once
  /// (core-ts choose-calls.ts): 20 probes, 20 stored checks and 20 overviews read again for one (2026-11-23).
  /// `byPerson`: a person pressed it (POST /profiles/:id/check), so a model server the station starts itself is started
  /// for it; what the station asks by itself never starts one.
  /// `anew`: a person's, so its answer is stamped as checked now even when it says what the last one did (`keepCheck`);
  /// it joins no check under way that would not be.
  async askedCheck(id: string, lang: Lang = stationLang(), byPerson = false, anew = byPerson, viewer?: Viewer): Promise<ProfileCheck> {
    if (viewer !== undefined && this.rawProfile(id)?.runtime === "acp" && !isHomeManager(viewer, this.deps.workspaces?.()[0] ?? null)) {
      throw saidRefusal(lang, 403, "station.profile.acpManagersOnly");
    }
    const profile = this.profile(id);
    if (!profile || profile.enabled === false) return this.check(id, lang);
    const served = byPerson ? servedBy(profile) : undefined;
    if (served !== undefined && this.deps.modelServers !== undefined) {
      // (started for it and used until it is read; one that does not start says why on its row, `serving`, and the
      // check then asks nothing of it)
      return this.deps.modelServers.use(served, () => this.askedCheck(id, lang, false, anew, viewer)).catch(() => this.askedCheck(id, lang, false, anew, viewer));
    }
    const wasRestricted = this.quotas.get(id)?.restricted === true;
    if (wasRestricted) {
      this.quotas.delete(id);
      this.deps.loginBack?.(id);
    }
    const key = JSON.stringify([id, lang, this.loginGeneration.get(id) ?? 0, fingerprint(profile), anew]);
    const asked = this.checksAsked.get(key);
    if (asked !== undefined) return asked;
    const now = this.check(id, lang, false, false, false, anew);
    this.checksAsked.set(key, now);
    try {
      const done = await now;
      if (done.state === "ok") this.deps.hub?.accounts.clearCreditCooldown?.(id);
      if (wasRestricted && !borrowed(profile)) {
        await this.readQuota(id, true).catch(() => undefined);
        this.deps.shared?.statusUpdated?.(id);
      }
      return done;
    } finally {
      if (this.checksAsked.get(key) === now) this.checksAsked.delete(key);
    }
  }

  private async probeAcp(profile: RuntimeProfile, lang: Lang): Promise<{ name: string; check: ProfileCheck }> {
    const checkedAt = this.background.now();
    try {
      const driver = this.deps.acp?.();
      if (driver === undefined) throw new Error("ACP unavailable");
      const { name, models, efforts } = await driver.probe(profile);
      return { name, check: { state: "ok", detail: tr(lang, "station.profile.works", { n: models.length }), models, modelEfforts: { acp: efforts }, checkedAt } };
    } catch {
      // A harness may echo its environment on startup. A check never sends those bytes to the overview.
      return { name: "ACP", check: { state: "failed", detail: tr(lang, "station.profile.acpInvalidCommand"), models: null, checkedAt } };
    }
  }

  /// POST /profiles/:id/check: asks the provider or runtime whether the profile works, its models, its reasoning levels
  /// (Codex) and what it can decide with.
  /// `recheck`: asked again after a runtime on it was refused (profiles.ts `CheckOptions.recheck`).
  /// `rediscover`: what the profile can decide with is probed again (POST /automatic-decisions/refresh), not kept.
  /// `anew`: a person asked for it (`keepCheck`).
  async check(id: string, lang: Lang = stationLang(), recheck = false, stands = false, rediscover = false, anew = false): Promise<ProfileCheck> {
    const result = await this.#check(id, lang, recheck, stands, rediscover, anew);
    if (!stands && this.#pendingStatusWrites.has(id)) this.flushStatusWrites(true);
    return result;
  }

  async #check(id: string, lang: Lang, recheck: boolean, stands: boolean, rediscover: boolean, anew: boolean): Promise<ProfileCheck> {
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, `unknown profile ${id}`);
    if (profile.enabled === false) throw new Refusal(409, tr(lang, "station.profile.disabled", { profile: profile.name }));
    const kind = accessKind(profile);
    if (borrowed(profile) && kind === "subscription" && this.deps.shared) return this.checkBorrowed(profile, lang, stands, anew);
    // Signed in to Kimi: asked with its current token (renewed first where due), none once signed out.
    // The plan its models are read under: its allowance's as the check starts (an allowance read meanwhile says
    // nothing of a list asked before it), else the one the check itself says.
    const planAtStart = tierOf(this.quotas.get(id)?.plan);
    const order = this.checkOrder(id);
    const kimi = kimiSignedIn(profile);
    if (kimi) await this.renewKimi(id);
    const kimiLogin = kimi ? await readKimi(profile.home) : null;
    const key = kimi ? (kimiLogin?.access ?? "") : String((profile.access as Json)?.key ?? "").trim();
    const signedOut = kimi && (kimiLogin?.refresh ?? "") === "";
    if (profile.runtime === "kiro" && kind === "subscription" && !borrowed(profile)) await this.logins.restoreKiro(profile.home);
    // One on a server the station starts itself is asked at the server's address while it runs, and nothing while it
    // does not (profiles.ts `servedCold`): a check never starts it. The models it listed while it ran are kept.
    const served = servedBy(profile);
    const servedAddress = served === undefined ? undefined : this.deps.modelServers?.running(served);
    const check = profile.runtime === "acp" ? (await this.probeAcp(profile, lang)).check : await this.checkFn(
      { runtime: profile.runtime, kind, key: signedOut ? "" : key, via: served === undefined ? profileVia(profile) : { ...profileVia(profile), endpoint: servedAddress }, service: serviceOf(profile), profile, home: profile.home, machine: profile.machine === true, login: (profile.access as Json)?.login === true, ...(recheck ? { recheck: true } : {}) },
      lang,
    );
    if (served !== undefined && servedAddress === undefined && check.models === null) check.models = this.checks.get(id)?.models ?? null;
    // Codex capabilities kept for each account, including providers whose model ids came from their API.
    const codexSubscription = kind === "subscription" && profile.runtime === "codex";
    // Whether its models are those listed before, not read this time (`modelsPlan` stays theirs).
    let kept = false;
    const codex = this.deps.codex?.();
    if ((check.state === "ok" || check.state === "unknown") && profile.runtimes.includes("codex") && codex) {
      try {
        const catalog = await codex.models(profile);
        if (codexSubscription && check.models === null) check.models = catalog.models;
        check.modelEfforts = { codex: Object.fromEntries(catalog.efforts) };
        if (catalog.defaults !== undefined) check.modelEffortDefaults = { codex: Object.fromEntries(catalog.defaults) };
        if (catalog.ultrafastModels !== undefined) check.codexUltrafastModels = catalog.ultrafastModels;
      } catch (e) {
        // A temporary listing failure does not erase a saved selection in the clients.
        const previous = this.checks.get(id);
        if (previous) {
          if (previous.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
          if (previous.modelEffortDefaults !== undefined) check.modelEffortDefaults = previous.modelEffortDefaults;
          if (previous.codexUltrafastModels !== undefined) check.codexUltrafastModels = previous.codexUltrafastModels;
          if (codexSubscription && check.models === null) {
            check.models = previous.models;
            kept = true;
          }
        }
        check.detail = tr(lang, "station.profile.modelsStale", { detail: check.detail });
        log.warn("accounts", "could not list codex model capabilities", { profile: id, error: (e as Error).message });
      }
    }
    if (profile.runtime === "hermes" && this.deps.hermes?.()) {
      try {
        check.models = await this.deps.hermes()!.models(profile);
        check.state = check.models.length > 0 ? "ok" : "unknown";
        check.detail = tr(lang, check.models.length >= HERMES_MODEL_LIMIT ? "station.profile.hermesModelsLimited" : check.models.length > 0 ? "station.profile.works" : "station.profile.hermesModelsEmpty", { n: check.models.length, limit: HERMES_MODEL_LIMIT });
      } catch (e) {
        check.models = this.checks.get(id)?.models ?? null;
        check.state = "unknown";
        check.detail = tr(lang, "station.profile.hermesModelsFailed", { error: (e as Error).message });
      }
    }
    if (profile.runtime === "codebuddy" && this.deps.codebuddy?.()) {
      try {
        check.models = await this.deps.codebuddy()!.models(profile);
        // A model inventory alone does not prove that the provider will accept this account.
        check.state = "unknown";
      } catch (e) {
        check.models = this.checks.get(id)?.models ?? null;
        const message = e instanceof Error ? e.message : String(e);
        if (failureOf(message) === "auth") {
          check.state = "login";
          check.detail = tr(lang, "station.profile.signedOut");
        } else {
          check.state = "unknown";
          check.detail = tr(lang, "station.profile.modelsStale", { detail: check.detail });
          log.warn("accounts", "could not list CodeBuddy models", { profile: id, error: message });
        }
      }
    }
    // (One signed out of its Google account is said so by its check: no session asked; a subscription whose keychain
    // sign-in was revoked or removed is found signed out here, while an already-failed key check keeps its refusal.)
    if (profile.runtime === "copilot" && this.deps.copilot?.()) {
      try {
        check.models = await this.deps.copilot()!.models(profile);
        check.state = check.models.length > 0 ? "ok" : "login";
        check.detail = check.models.length > 0 ? tr(lang, "station.profile.works", { n: check.models.length }) : tr(lang, "station.profile.signedOut");
      } catch (e) {
        check.models = this.checks.get(id)?.models ?? null;
        check.state = "login";
        check.detail = tr(lang, "station.profile.signedOut");
        log.warn("accounts", "could not list Copilot models", { profile: id, error: (e as Error).message });
      }
    }
    // (an allowance the agy check below read on its way, kept once the check is: `checkStale`)
    let probedQuota: ProfileQuota | null = null;
    if (profile.runtime === "agy" && (check.state === "ok" || check.state === "unknown") && this.deps.agy?.()) {
      try {
        const agy = this.deps.agy()!;
        if (agy.catalog) {
          const catalog = await agy.catalog(profile);
          check.models = catalog.models;
          check.modelEfforts = { agy: catalog.efforts };
          // Its plan as `agy` said it, else as its sign-in's file does (profiles.ts).
          const company = (profile.access as { enterprise?: unknown } | undefined)?.enterprise === true;
          if (catalog.plan !== undefined) check.plan = catalog.plan;
          else if (company && check.plan === undefined) check.plan = "Enterprise";
          if (Object.keys(catalog.defaults).length > 0) check.modelEffortDefaults = { agy: catalog.defaults };
        } else {
          check.models = await agy.models(profile);
        }
        check.state = "ok";
        check.detail = tr(lang, "station.profile.works", { n: check.models.length });
      } catch (e) {
        const error = (e as Error).message;
        check.models = null;
        const verify = kind === "subscription" ? agyVerify(error) : null;
        if (verify !== null) {
          const detail = verify !== "" ? tr(lang, "station.quota.agyVerifyAt", { url: verify }) : tr(lang, "station.quota.agyVerify");
          if (!borrowed(profile)) probedQuota = { state: "blocked", windows: [], detail, checkedAt: this.background.now() };
          check.state = "failed";
          check.detail = detail;
        } else if (kind === "subscription" && agyClassifyFailure(error) === "auth") {
          check.state = "login";
          check.detail = tr(lang, "station.profile.signedOut");
        } else if (kind === "subscription" && !borrowed(profile) && e instanceof AgyNoCatalog && this.quotaFn) {
          const generation = this.loginGeneration.get(id) ?? 0;
          const probed = await this.quotaFn(profile).catch(() => null);
          if ((this.loginGeneration.get(id) ?? 0) !== generation) throw new Refusal(409, tr(lang, "station.profile.changedRecheck"));
          if (probed?.signedOut === true) {
            const { signedOut: _, unanswered: __, recheck: ___, ...asked } = probed;
            probedQuota = { ...asked, checkedAt: this.background.now() };
            check.state = "login";
            check.detail = tr(lang, "station.profile.signedOut");
          } else if (probed?.state === "blocked") {
            const { signedOut: _, unanswered: __, recheck: ___, ...asked } = probed;
            probedQuota = { ...asked, checkedAt: this.background.now() };
            check.state = "failed";
            check.detail = probed.detail || tr(lang, "station.profile.agyFailed", { error });
          } else {
            check.state = "failed";
            check.detail = tr(lang, "station.profile.agyFailed", { error });
          }
        } else {
          check.state = "failed";
          check.detail = tr(lang, "station.profile.agyFailed", { error });
        }
      }
    }
    // (A subscription's models are listed by its CLI already (profiles.ts): its session is asked all the same, as only
    // it says the models' effort levels.)
    if (profile.runtime === "kiro" && (check.state === "ok" || check.state === "unknown") && this.deps.kiro?.()) {
      try {
        const kiro = this.deps.kiro()!;
        const catalog = kiro.catalog ? await kiro.catalog(profile) : check.models === null ? { models: await kiro.models(profile) } : null;
        if (catalog !== null && catalog.models.length > 0) {
          if (check.models === null) check.models = catalog.models;
          if (catalog.efforts !== undefined) check.modelEfforts = { kiro: catalog.efforts };
          if (catalog.defaults !== undefined && Object.keys(catalog.defaults).length > 0) check.modelEffortDefaults = { kiro: catalog.defaults };
          if (check.state === "unknown") {
            check.state = "ok";
            check.detail = tr(lang, "station.profile.works", { n: check.models.length });
          }
        }
      } catch (e) {
        // (its session not opened this time: the levels its models were found to offer stay)
        const previous = this.checks.get(id);
        if (check.state === "unknown") check.models = previous?.models ?? null;
        if (previous?.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
        if (previous?.modelEffortDefaults !== undefined) check.modelEffortDefaults = previous.modelEffortDefaults;
        log.warn("accounts", "could not list Kiro models", { profile: id, error: (e as Error).message });
      }
    }
    // (fx's own check says whether its credential works; only a session opened to ask says its models' levels)
    if (profile.runtime === "fx" && check.state === "ok" && this.deps.fx?.()) {
      try {
        const catalog = await this.deps.fx()!.catalog(profile);
        if (catalog.models.length > 0) {
          if (check.models === null) check.models = catalog.models;
          check.modelEfforts = { fx: catalog.efforts };
        }
      } catch (e) {
        const previous = this.checks.get(id);
        if (previous?.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
        log.warn("accounts", "could not list fx models", { profile: id, error: (e as Error).message });
      }
    }
    if (kind !== "service" && profile.runtime !== "acp") check.decision = await this.decisionOf(profile, check, rediscover);
    // A profile edited during the probe does not inherit the previous account's capabilities.
    const now = this.profile(id);
    if (!now || fingerprint(now) !== fingerprint(profile)) throw new Refusal(409, tr(lang, "station.profile.changedRecheck"));
    // A machine profile's token-only Claude check may omit the specific tier. Read its own login at the end of the
    // check, including when the login is held in the keychain and its first reading finished during the check.
    if (profile.machine === true && kind === "subscription" && check.state === "ok") {
      const login = this.machineLogins().find((l) => l.runtime === profile.runtime && l.loggedIn);
      if (typeof login?.plan === "string" && login.plan.trim() !== "") check.plan = login.plan.trim();
    }
    const previous = this.checks.get(id);
    // A list not read this time (the provider not answering a moment, a check that failed) does not take away the models
    // the profile was found to run: the pickers' liked and frequent models are only those it runs.
    if (check.models === null && previous !== undefined && previous.models !== null) {
      kept = true;
      check.models = previous.models;
      if (check.modelEfforts === undefined && previous.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
      if (check.modelEffortDefaults === undefined && previous.modelEffortDefaults !== undefined) check.modelEffortDefaults = previous.modelEffortDefaults;
      if (check.codexUltrafastModels === undefined && previous.codexUltrafastModels !== undefined) check.codexUltrafastModels = previous.codexUltrafastModels;
      if (check.fusion === undefined && previous.fusion !== undefined) check.fusion = previous.fusion;
    }
    if (codexSubscription && previous?.codexRevoked) {
      check.state = "login";
      check.detail = previous.detail;
      check.codexRevoked = true;
    }
    // A subscription's models read this time are its plan's now (its allowance's plan, else its login's); ones kept
    // from before stay the plan they were read under (`tierStale`).
    if (kind === "subscription") {
      const plan = planAtStart || tierOf(check.plan);
      if (check.state === "ok" && !kept && (check.models?.length ?? 0) > 0 && plan !== "") check.modelsPlan = plan;
      else if (previous?.modelsPlan !== undefined) check.modelsPlan = previous.modelsPlan;
    }
    if (this.checkStale(id, order)) return this.checks.get(id) ?? check;
    this.checkKept(id, order);
    this.keepCheck(id, check, false, !stands, anew);
    // The allowance the agy check read on its way (a verification asked, a login refused), kept with the check it came
    // with: never one a newer check replaced.
    if (probedQuota !== null) {
      this.quotas.set(id, probedQuota);
      this.#keepQuota(id, probedQuota);
    }
    // Checks for Kiro, Devin, Agy and Google AI Ultra note `account.json`: refresh the cached home email now
    // (and upgrade an untouched default placeholder name to that email) instead of waiting for HOMES_EVERY_MS.
    if (
      kind === "subscription" &&
      !borrowed(profile) &&
      (profile.runtime === "kiro" || profile.runtime === "devin" || profile.runtime === "agy" || ultraOf(profile.runtime, profile.access) !== undefined)
    ) {
      this.invalidateHome(id);
      await this.homeRead(profile, true);
    }
    // One never asked yet (just made, however): its allowance now, not at the next round.
    if (check.state === "ok" && !this.quotas.has(id)) this.background.spawn(() => this.refreshQuota(id));
    return check;
  }

  /// Its host's `share.status` of a borrowed profile, asked once fewer than `BORROWED_ASKS_PER_HOST` asks are going to
  /// that host (each host queued apart, so a slow one holds back no other). `urgent`: a turn was refused on it, so it
  /// goes ahead of the background checks waiting.
  private async borrowedStatus(profile: Profile, recheck = false, restricted?: string, urgent = false): Promise<{ check: Json; quota: Json; quotaUnanswered?: boolean }> {
    const host = String((profile.share as Json)?.host ?? "");
    let lane = this.hostAsks.get(host);
    if (!lane) this.hostAsks.set(host, (lane = { running: 0, waiting: [] }));
    if (lane.running < BORROWED_ASKS_PER_HOST) lane.running++;
    else await new Promise<void>((go) => (urgent ? lane!.waiting.unshift(go) : lane!.waiting.push(go)));
    try {
      return await this.deps.shared!.status(profile, recheck, restricted);
    } finally {
      // (its turn handed straight to the next waiting, so none slips in ahead)
      const next = lane.waiting.shift();
      if (next) next();
      else if (--lane.running === 0) this.hostAsks.delete(host);
    }
  }

  /// A copy of another station's subscription: how it is doing is what its host says (background checks keep a prior
  /// ok check when the host does not answer; real lend failures mark it unavailable via `markBorrowUnavailable`).
  private async checkBorrowed(profile: Profile, lang: Lang, stands = false, anew = false): Promise<ProfileCheck> {
    const result = await this.#checkBorrowed(profile, lang, stands, anew);
    if (!stands && this.#pendingStatusWrites.has(profile.id)) this.flushStatusWrites(true);
    return result;
  }

  async #checkBorrowed(profile: Profile, lang: Lang, stands: boolean, anew: boolean): Promise<ProfileCheck> {
    let check: ProfileCheck;
    let quotaUpdated = false;
    const order = this.checkOrder(profile.id);
    // (an answer of its host after a later one was kept is older news: nothing of it is kept, quota or check)
    const older = () => this.checks.get(profile.id) ?? { state: "unknown", detail: "", models: null, checkedAt: 0 };
    try {
      const got = await this.borrowedStatus(profile);
      if (this.checkStale(profile.id, order)) return older();
      this.checkKept(profile.id, order);
      this.borrowedUnreachableLogged.delete(profile.id);
      this.borrowFailed.delete(profile.id);
      check = isObject(got.check) ? (got.check as ProfileCheck) : { state: "unknown", detail: "", models: null, checkedAt: 0 };
      // Unless what the borrowed login read here is newer.
      const local = this.checks.get(profile.id);
      const mine = this.quotas.get(profile.id);
      // Keep a recent detailed reading when an older host can only supply the same reset count. It is refreshed after
      // a reset and every quota round; a host's clock may be ahead of ours.
      const now = this.background.now();
      const completeHere = this.missingBorrowedResetDetails(profile, got.quota) && mine !== undefined &&
        !this.missingBorrowedResetDetails(profile, mine) && mine.resetCount === got.quota.resetCount &&
        mine.checkedAt <= now && now - mine.checkedAt < QUOTA_EVERY_MS;
      // A reading the same as the one kept (rechecks while the host has not read again) is not written again.
      const same = mine !== undefined && JSON.stringify(got.quota) === JSON.stringify(mine);
      const hostBlocked = isObject(got.quota) && got.quota.state === "blocked";
      // Keep a local provider-restriction block across background checks against an older host that still reports ok.
      const locallyRestricted = stands && mine?.state === "blocked" && mine?.restricted === true && !hostBlocked;
      if (isObject(got.quota) && !local?.codexRevoked && !completeHere && !same && !locallyRestricted && (hostBlocked || !(mine !== undefined && Number(got.quota.checkedAt ?? 0) < mine.checkedAt))) {
        const nextQuota = got.quota as ProfileQuota;
        const quotaUnchanged = stands && sameProfileQuota(mine, nextQuota, local?.checkedAt, now);
        this.quotas.set(profile.id, nextQuota);
        this.#keepQuota(profile.id, nextQuota, false, !quotaUnchanged);
        if (!quotaUnchanged) quotaUpdated = true;
        if (mine?.state === "blocked" && nextQuota.state === "ok") this.deps.loginBack?.(profile.id);
      }
      this.refreshMissingBorrowedResetDetails(profile);
    } catch (e) {
      if (this.checkStale(profile.id, order)) return older();
      const host = this.deps.shared!.hostName?.(profile) ?? "";
      const previous = this.checks.get(profile.id);
      // Background checks (5-minute UI quota polls, startup, reconnect) never flip a working borrowed profile to
      // `failed`: unsharing is pushed via `share.changed`, new sessions already steer away via `hostUnreachable`,
      // and existing sessions keep running on their valid lent token until an actual lend/runtime error (`notLent`
      // -> `markBorrowUnavailable`, or `auth_retry`). Explicit manual checks (`stands = false`) still report offline.
      if (stands && previous?.state === "ok" && !previous.codexRevoked) {
        if (!this.borrowedUnreachableLogged.has(profile.id)) {
          this.borrowedUnreachableLogged.add(profile.id);
          log.warn("accounts", "borrowed profile host did not answer; keeping previous check", { profile: profile.id, host, error: e instanceof Error ? e.message : String(e) });
        }
        return previous;
      }
      this.checkKept(profile.id, order);
      check = { state: "failed", detail: tr(lang, "station.share.hostOffline", { host }), models: null, checkedAt: 0 };
      if (previous !== undefined && previous.models !== null) {
        check.models = previous.models;
        if (previous.modelEfforts !== undefined) check.modelEfforts = previous.modelEfforts;
        if (previous.modelEffortDefaults !== undefined) check.modelEffortDefaults = previous.modelEffortDefaults;
        if (previous.codexUltrafastModels !== undefined) check.codexUltrafastModels = previous.codexUltrafastModels;
        if (previous.fusion !== undefined) check.fusion = previous.fusion;
        if (previous.modelsPlan !== undefined) check.modelsPlan = previous.modelsPlan;
      }
    }
    // The host's login can work while this station still has an independently refused borrowed token. Keep that
    // evidence through an offline check as well, so the host coming back cannot make the old token usable again.
    const local = this.checks.get(profile.id);
    if (local?.codexRevoked) {
      check = check.state === "failed"
        ? { ...check, codexRevoked: true }
        : { ...check, state: "login", detail: local.detail, codexRevoked: true };
    }
    const checkChanged = this.keepCheck(profile.id, check, false, !stands, anew);
    if (quotaUpdated && !checkChanged) {
      if (!stands) this.flushStatusWrites(true);
      this.changed();
    }
    return check;
  }

  private missingBorrowedResetDetails(profile: Profile, q: ProfileQuota | null | undefined): boolean {
    return profile.runtime === "codex" && borrowed(profile) && q != null && Number.isInteger(q.resetCount) &&
      q.resetCount! > 0 && (!Array.isArray(q.resetExpiries) || q.resetExpiries.length < q.resetCount!);
  }

  /// An older host's fresh count is not a fresh reading of the expiry details. Read those with the lent login, and
  /// retain the host's count if it cannot be read. In-flight reads also call checkBorrowed on failure, so do not start
  /// another one from that check.
  private refreshMissingBorrowedResetDetails(profile: Profile) {
    const q = this.quotas.get(profile.id);
    if (!this.deps.shared || !this.missingBorrowedResetDetails(profile, q) || this.quotaBusy.has(profile.id)) return;
    const now = this.background.now();
    const count = q!.resetCount!;
    const last = this.resetDetailsAsked.get(profile.id);
    if (last && last.count === count && now - last.at < QUOTA_EVERY_MS) return;
    this.resetDetailsAsked.set(profile.id, { at: now, count });
    this.background.spawn(() => this.refreshQuota(profile.id));
  }

  /// What `claude -p` told of its account's allowance as a turn on profile `id` ran (its `rate_limit_event`'s
  /// `rate_limit_info`, agents/claude.ts): the allowance of a local login that cannot ask it (`claude setup-token`'s,
  /// claude-token.ts), kept as read now. Any other login's is asked as ever (/api/oauth/usage says more: a model's own
  /// week, the resets), and a borrowed one's is its host's.
  async claudeRateLimit(id: string, info: Json): Promise<void> {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false || profile.runtime !== "claude" || accessKind(profile) !== "subscription" || profile.machine === true || borrowed(profile)) return;
    const generation = this.loginGeneration.get(id) ?? 0;
    if (!(await claudeTokenLoginIn(profile.home).catch(() => false))) return;
    if ((this.loginGeneration.get(id) ?? 0) !== generation || this.profile(id) === undefined) return;
    const before = this.quotas.get(id);
    // (one the provider restricted stays so until signed in anew or checked by hand: blockRestricted)
    if (before?.restricted === true) return;
    const told = claudeRateLimitQuota(info, this.#reading(id, generation) ?? null);
    if (told !== null) this.#keepTold(id, generation, told, true);
  }

  /// The allowance told of a `claude setup-token` login (`told`: over what was told of it before, claudeRateLimitQuota)
  /// kept as read now: `seen` in a chat (its turns'), else a probe's.
  #keepTold(id: string, generation: number, told: ProfileQuota, seen: boolean): ProfileQuota {
    const before = this.quotas.get(id);
    const now = this.background.now();
    const read: ProfileQuota = { ...told, checkedAt: now, ...(seen ? { seenAt: now } : {}) };
    this.quotas.set(id, read);
    this.#keepQuota(id, read);
    this.#toldBy.set(id, generation);
    this.#toldCount.set(id, (this.#toldCount.get(id) ?? 0) + 1);
    this.quotaUnanswered.delete(id);
    this.changed();
    // Its copies on other stations told at once where it can be used no longer or again; a window's use otherwise
    // reaches them with their next round.
    const full = (q: ProfileQuota | undefined) => q?.state === "ok" && q.windows.some((w) => w.usedPercent >= 100);
    if (before?.state !== "ok" || full(before) !== full(read)) this.deps.shared?.statusUpdated?.(id);
    return read;
  }

  /// The allowance kept of profile `id`'s `claude setup-token` login now (`generation`), as a probe or its turns told
  /// it; none where none was told of this login (one kept from the last run is of the first).
  #reading(id: string, generation: number): ProfileQuota | undefined {
    const q = this.quotas.get(id);
    return q?.state === "ok" && (this.#toldBy.get(id) ?? 0) === generation ? q : undefined;
  }

  /// The allowance of a local `claude setup-token` login, which cannot ask /api/oauth/usage: what was told of this login
  /// stands (#reading), and Claude Code is asked to tell it again by a probe (claude-probe.ts) only where it is due
  /// (#probeDue). A probe that tells nothing leaves what stands, else says it is not told (`unsupported`, which the pool
  /// runs on as ever); it never counts as a question unanswered, which would take the profile out of the pool's picks
  /// once QUOTA_STANDS_MS passed. One that failed has the login checked (a token revoked says so there).
  async #tokenQuota(profile: Profile, generation: number, manual: boolean): Promise<ProfileQuota | null> {
    const id = profile.id;
    this.quotaUnanswered.delete(id);
    const now = this.background.now();
    if (!this.#probeDue(profile, generation, manual, now)) return this.#reading(id, generation) ?? this.#notTold(id);
    this.#probing.add(id);
    this.#probedAt.set(id, { generation, at: now });
    const count = this.#toldCount.get(id) ?? 0;
    let probe: ClaudeProbe;
    try {
      probe = await this.probeFn(profile);
    } catch {
      probe = { failed: true };
    } finally {
      this.#probing.delete(id);
    }
    // (signed in anew meanwhile, or told since by its turns, newer than the probe)
    if ((this.loginGeneration.get(id) ?? 0) !== generation || !this.profile(id) || (this.#toldCount.get(id) ?? 0) !== count) return this.quotas.get(id) ?? null;
    if ("told" in probe) {
      const told = claudeRateLimitQuota(probe.told, this.#reading(id, generation) ?? null);
      if (told !== null) return this.#keepTold(id, generation, told, false);
    }
    if ("failed" in probe && this.checks.get(id)?.state === "ok") this.background.spawn(() => this.check(id).catch(() => undefined));
    return this.#reading(id, generation) ?? this.#notTold(id);
  }

  /// Whether a `claude setup-token` login's allowance is probed now: never one probed already, signed out, failing its
  /// check or restricted; at once where none was told of this login, unless probed lately (PROBE_EVERY_MS); by hand,
  /// PROBE_AGAIN_MS after the last; otherwise once what stands is PROBE_EVERY_MS old, and not while a turn of its own
  /// runs (which tells it) or a window it says is used up has not reset.
  #probeDue(profile: Profile, generation: number, manual: boolean, now: number): boolean {
    const id = profile.id;
    if (this.#probing.has(id)) return false;
    const check = this.checks.get(id)?.state;
    if (check === "login" || check === "failed" || this.quotas.get(id)?.restricted === true) return false;
    const last = this.#probedAt.get(id);
    const probedAt = last?.generation === generation ? last.at : null;
    if (manual) return probedAt === null || now - probedAt >= PROBE_AGAIN_MS;
    const reading = this.#reading(id, generation);
    if (reading === undefined) return probedAt === null || now - probedAt >= PROBE_EVERY_MS;
    if (now - Math.max(reading.checkedAt, probedAt ?? 0) < PROBE_EVERY_MS) return false;
    if (this.deps.hub?.accounts.profileActive?.(id) === true) return false;
    // (a window used up says when it is back; one that does not is asked again as ever)
    return !reading.windows.some((w) => w.usedPercent >= 100 && typeof w.resetsAt === "number" && w.resetsAt > now);
  }

  /// What a `claude setup-token` login's allowance is where none was told of it: not told (`unsupported`), kept so once.
  /// A restriction stands.
  #notTold(id: string): ProfileQuota | null {
    const q = this.quotas.get(id);
    if (q?.state === "unsupported" || q?.restricted === true) return q;
    const notTold: ProfileQuota = { state: "unsupported", windows: [], detail: tr(stationLang(), "station.quota.claudeTokenUnsupported"), checkedAt: this.background.now() };
    this.quotas.set(id, notTold);
    this.#keepQuota(id, notTold);
    this.changed();
    return notTold;
  }

  /// POST /profiles/:id/quota: a profile's allowance asked again (unless a question is on its way already: then the
  /// last one).
  refreshQuota(id: string): Promise<ProfileQuota | null> {
    return this.readQuota(id, false);
  }

  /// When a profile's allowance was last asked, answered or not (what stands through a question unanswered keeps the
  /// time it was read: askQuota).
  private quotaAskedAt(id: string): number {
    return Math.max(this.quotas.get(id)?.checkedAt ?? 0, this.quotaUnanswered.get(id)?.at ?? 0);
  }

  /// The same asked by a person (the route's), who is told what came of it: the question on its way waited for, and
  /// one that got no answer refused saying so, the allowance read before left standing.
  async askedQuota(id: string): Promise<ProfileQuota | null> {
    const profile = this.profile(id);
    const wasRestricted = this.quotas.get(id)?.restricted === true;
    if (wasRestricted) {
      this.quotas.delete(id);
      this.deps.loginBack?.(id);
    }
    const busy = this.quotaBusy.get(id);
    if (busy && !wasRestricted) await busy;
    else await this.readQuota(id, wasRestricted, true);
    if (wasRestricted && profile && !borrowed(profile)) this.deps.shared?.statusUpdated?.(id);
    const unanswered = this.quotaUnanswered.get(id);
    if (unanswered !== undefined) throw new Refusal(502, unanswered.detail);
    const latest = this.quotas.get(id) ?? null;
    if (latest?.state === "ok") this.deps.hub?.accounts.clearCreditCooldown?.(id);
    if (this.#pendingStatusWrites.has(id)) this.flushStatusWrites(true);
    return latest;
  }

  private readQuota(
    id: string,
    afterReset: boolean,
    manual = false,
    opts?: { stands?: boolean; out?: { unanswered?: boolean } },
  ): Promise<ProfileQuota | null> {
    const busy = this.quotaBusy.get(id);
    if (busy && !afterReset) return Promise.resolve(this.quotas.get(id) ?? null);
    // A read after a reset waits for any older one, so an in-flight snapshot from before cannot win.
    const stands = opts?.stands ?? !afterReset;
    const read = (async () => {
      if (busy) await busy;
      // (asked because it changed, a reset used or signed in anew: what was read before is not what stands)
      return this.askQuota(id, stands, manual, opts?.out);
    })();
    const done: Promise<void> = read.then(
      () => {},
      () => {},
    );
    this.quotaBusy.set(id, done);
    void done.then(() => {
      if (this.quotaBusy.get(id) === done) this.quotaBusy.delete(id);
    });
    return read;
  }

  /// `stands`: whether the allowance read before stands where this question gets no answer. `manual`: a person asks it.
  private async askQuota(id: string, stands: boolean, manual = false, out?: { unanswered?: boolean }): Promise<ProfileQuota | null> {
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, `unknown profile ${id}`);
    if (profile.enabled === false) {
      this.quotaUnanswered.delete(id);
      return this.quotas.get(id) ?? null;
    }
    const generation = this.loginGeneration.get(id) ?? 0;
    // Another station's subscription: a Codex one's is read with the login its host lent while that is good; otherwise
    // (none lent yet, run out, refused) it comes with its host's check.
    if (borrowed(profile) && accessKind(profile) === "subscription" && this.deps.shared) {
      const now = this.background.now();
      let own = profile.runtime === "codex" ? await lentCodexUsage(profile.home, now, this.urls).catch(() => null) : null;
      if (profile.runtime === "codex" && (own === null || own.signedOut) && this.deps.shared.lendCodex) {
        try {
          // A revoked token may still have days until its expiry. Ask the host now, without falling back to that token.
          await this.deps.shared.lendCodex(profile, true);
          const refreshed = await lentCodexUsage(profile.home, this.background.now(), this.urls);
          if (refreshed?.state === "ok") {
            own = refreshed;
            await this.deps.codex?.()?.loginChanged?.(id);
          } else if (refreshed?.signedOut) own = refreshed;
        } catch {
          // Keep a refusal from the token actually used here, even when the host is unavailable.
        }
      }
      if (own?.state === "ok") {
        const before = this.quotas.get(id);
        const { signedOut: _, ...asked } = own;
        const read = { ...asked, checkedAt: now };
        const unchanged = stands && !manual && sameProfileQuota(before, read, this.checks.get(id)?.checkedAt);
        this.quotas.set(id, read);
        this.#keepQuota(id, read, !stands, !unchanged);
        if (profile.runtime === "codex") this.codexLogin(id, false);
        if (!unchanged) this.changed();
        // A plan its lent login reads otherwise: its host's check is asked again for the tier's models.
        if (this.tierStale(id, read.plan)) this.checkTier(profile);
        return read;
      }
      if (own?.signedOut) {
        const before = this.quotas.get(id);
        const { signedOut: _, ...asked } = own;
        const read = { ...asked, checkedAt: this.background.now() };
        const unchanged = stands && !manual && sameProfileQuota(before, read, this.checks.get(id)?.checkedAt);
        this.quotas.set(id, read);
        this.#keepQuota(id, read, !stands, !unchanged);
        this.codexLogin(id, true);
        if (!unchanged) this.changed();
        return read;
      }
      await this.checkBorrowed(profile, stationLang(), stands).catch(() => {});
      return this.quotas.get(id) ?? null;
    }
    if (!this.quotaFn) return this.quotas.get(id) ?? null;
    const existing = this.quotas.get(id);
    // A provider account restriction (e.g. Anthropic Verification Portal, FB-68) stays blocked across routine quota
    // rounds even when `/api/oauth/usage` still answers 200 OK; cleared only by sign-in or explicit user check/refresh.
    if (stands && existing?.state === "blocked" && existing.restricted === true) return existing;
    const { signedOut, unanswered, recheck, ...asked } = await this.quotaFn(profile);
    if ((this.loginGeneration.get(id) ?? 0) !== generation) return this.quotas.get(id) ?? null;
    if (out) out.unanswered = unanswered === true;
    // A login whose allowance cannot be asked of its provider (`claude setup-token`'s, claudeWithRefresh) is told it by
    // Claude Code.
    if (asked.state === "unsupported" && profile.runtime === "claude" && accessKind(profile) === "subscription" && profile.machine !== true && (await claudeTokenLoginIn(profile.home))) {
      if ((this.loginGeneration.get(id) ?? 0) !== generation) return this.quotas.get(id) ?? null;
      return this.#tokenQuota(profile, generation, manual);
    }
    // No answer (the provider not reached, or in trouble itself) says nothing of the allowance: the one read before
    // stands, with when it was read, till an answer comes or it is too old to show. One such miss took every Claude
    // account's allowance and resets off their pages for a round (2026-11-11). Asked again each round as ever: what
    // stands keeps its `checkedAt`.
    const before = this.quotas.get(id);
    if (stands && unanswered === true && before?.state === "ok" && this.background.now() - before.checkedAt < QUOTA_STANDS_MS) {
      if (!this.quotaUnanswered.has(id)) {
        log.warn("accounts", "allowance read unanswered; keeping previous reading", { profile: id, runtime: profile.runtime, detail: asked.detail ?? "" });
      }
      this.quotaUnanswered.set(id, { detail: asked.detail ?? "", at: this.background.now() });
      return before;
    }
    this.quotaUnanswered.delete(id);
    let current = asked;
    let refused = signedOut === true;
    if (profile.runtime === "codex" && accessKind(profile) === "subscription" && refused) {
      // An app-server can still hold the pre-login token. Check the file directly before marking the account unusable.
      const fresh = await codexUsage(join(profile.home, "auth.json"), this.urls).catch(() => null);
      if ((this.loginGeneration.get(id) ?? 0) !== generation) return this.quotas.get(id) ?? null;
      if (fresh?.state === "ok") {
        await this.deps.codex?.()?.loginChanged?.(id);
        if ((this.loginGeneration.get(id) ?? 0) !== generation) return this.quotas.get(id) ?? null;
        current = fresh;
        refused = false;
      }
    }
    const read = { ...current, checkedAt: this.background.now() };
    const unchanged = stands && !manual && sameProfileQuota(before, read, this.checks.get(id)?.checkedAt);
    this.quotas.set(id, read);
    this.#keepQuota(id, read, !stands, !unchanged);
    if ((read.state === "unavailable" || read.state === "blocked") && (before?.state !== read.state || before?.detail !== read.detail)) {
      log.warn("accounts", "allowance read failed", { profile: id, runtime: profile.runtime, state: read.state, detail: read.detail ?? "" });
    }
    if (before?.state === "blocked" && read.state === "ok") this.deps.loginBack?.(id);
    if (!unchanged) this.changed();
    // A subscription's plan said otherwise (Pro to Free, say): its tier's models are checked again, so the hub stops
    // picking it for a model config.json names that the new tier does not run (sessions/config.ts `hubConfig`). Asked
    // again on each allowance read until such a check answers.
    const planChanged = accessKind(profile) === "subscription" && read.state === "ok" && this.tierStale(id, read.plan);
    // Its login found over: its check says so, and the pool passes it over (as a Console or Kimi sign-in refused).
    if (profile.runtime === "codex" && accessKind(profile) === "subscription") {
      if (refused) this.codexLogin(id, true);
      else if (read.state === "ok") {
        this.codexLogin(id, false);
        if (planChanged) this.checkTier(profile);
      }
    } else if (planChanged && !signedOut) {
      this.checkTier(profile);
    } else if (signedOut && this.checks.get(id)?.state !== "login") {
      if (profile.runtime === "agy" && accessKind(profile) === "subscription") {
        // `agy -p /usage` already asked Google with its refreshed token and was refused; `agy acp` cannot renew it
        // further and reports an empty model catalog (`AgyNoCatalog`), so mark the login expired directly while
        // preserving known models for the pool.
        const before = this.checks.get(id);
        this.keepCheck(id, {
          ...(before ?? { models: null, checkedAt: 0 }),
          state: "login",
          detail: read.detail ?? tr(stationLang(), "station.quota.signInExpired"),
        });
      } else {
        // Checked before this answers (asked again with its login renewed), so a host lending it says it signed out with
        // the allowance that found it so, never `ok` from before (share/index.ts `share.status`).
        await this.check(id, stationLang(), true).catch(() => undefined);
      }
    } else if (recheck && this.checks.get(id)?.state === "ok") {
      this.background.spawn(() => this.check(id).catch(() => undefined));
    } else if (
      (profile.runtime !== "codex" || this.authRevoked.has(id)) &&
      accessKind(profile) === "subscription" &&
      read.state === "ok" &&
      (this.checks.get(id)?.state === "failed" || this.checks.get(id)?.state === "login")
    ) {
      this.background.spawn(() => this.check(id).catch(() => undefined));
    }
    return read;
  }

  /// A check of profile `id` starting: its order among the profile's checks, local or its host's.
  private checkOrder(id: string): number {
    const order = (this.checksStarted.get(id) ?? 0) + 1;
    this.checksStarted.set(id, order);
    return order;
  }

  /// Whether the check of `order` answering now is older news: one started after it was kept already (a list asked
  /// under Pro answering after a Free one).
  private checkStale(id: string, order: number): boolean {
    return order < (this.checksKept.get(id) ?? 0);
  }

  /// The check of `order` is kept (only as something of it is: one answering with what stood before keeps nothing).
  private checkKept(id: string, order: number) {
    this.checksKept.set(id, order);
  }

  /// Whether subscription `id`'s models were read under another plan than the one an allowance names now: its check's
  /// `modelsPlan` alone (kept with it, so a restart or a check that kept the models of before still says so; its
  /// login's `plan` says nothing of the list). One without it (from before the field, or never read under a known
  /// plan) is read again. A check listing no models has nothing a tier leaves out (sessions/config.ts `hubConfig`).
  private tierStale(id: string, plan: string | undefined): boolean {
    const now = tierOf(plan);
    const check = this.checks.get(id);
    if (now === "" || (check?.models?.length ?? 0) === 0) return false;
    return tierOf(check?.modelsPlan) !== now;
  }

  /// Checks a subscription again for its tier's models; a copy of another station's asks its host, which reads them
  /// again itself when stale (`lentHealth`; never `recheck`, which revokes the host's login). Until one reads them under
  /// the plan named now, every allowance read asks again (`tierStale`).
  private checkTier(profile: Profile) {
    if (borrowed(profile) && this.deps.shared) {
      this.background.spawn(() => this.checkBorrowed(profile, stationLang()).catch(() => undefined));
    } else this.background.spawn(() => this.check(profile.id).catch(() => undefined));
  }

  /// Re-queries a profile's model list in the background after a runtime reports `model_unsupported`, so stale
  /// `models` / `modelsPlan` caches converge quickly without revoking a valid login. Single-flighted via `askedCheck`.
  refreshModels(id: string): void {
    const profile = this.profile(id);
    if (!profile || profile.enabled === false) return;
    if (borrowed(profile) && accessKind(profile) === "subscription" && this.deps.shared) {
      this.background.spawn(() => this.checkBorrowed(profile, stationLang()).catch(() => undefined));
    } else {
      this.background.spawn(() => this.askedCheck(profile.id, stationLang()).catch(() => undefined));
    }
  }

  /// Asks again every profile's allowance older than a round (all of them, `all`).
  refreshQuotas(all: boolean) {
    if (!this.quotaFn) return;
    const now = this.background.now();
    for (const p of this.profiles()) {
      if (p.enabled === false) continue;
      const fresh = this.quotas.has(p.id) && now - this.quotaAskedAt(p.id) < QUOTA_EVERY_MS - 1000;
      if (fresh && !all) {
        this.refreshMissingBorrowedResetDetails(p);
        continue;
      }
      this.background.spawn(() => this.refreshQuota(p.id));
    }
  }

  /// Copies of other stations' subscriptions checked again (their host answers again, or may); `host`: only those
  /// borrowed from it.
  recheckBorrowed(host?: string) {
    for (const p of this.profiles()) {
      if (host === undefined || (p.share as Json)?.host === host) this.recheckBorrowedOne(p.id);
    }
  }

  private recheckBorrowedOne(id: string) {
    const p = this.profile(id);
    if (!p || !borrowed(p) || accessKind(p) !== "subscription" || p.enabled === false || this.rechecking.has(id)) return;
    this.rechecking.add(id);
    this.background.spawn(() => this.check(id, stationLang(), false, true).catch(() => {}).finally(() => this.rechecking.delete(id)));
  }

  /// A shared profile newly copied onto this station: check it once so its models and status appear without a restart.
  sharedAdded(id: string): void {
    const profile = this.profile(id);
    if (!profile || !borrowed(profile) || profile.enabled === false) return;
    this.background.spawn(() => this.check(id, stationLang(), false, true).catch(() => undefined));
  }

  /// A shared profile changed on its host. Get the new login even when the old access token has not expired yet, and
  /// retire app-servers that cached it after their current turns. A reset also wakes sessions once its allowance is read.
  async sharedChanged(id: string, reset: boolean): Promise<void> {
    // (changed on its host, signed in anew or restricted/recovered there: what its host says is asked again)
    this.authRevoked.delete(id);
    if (this.quotas.get(id)?.restricted === true) this.quotas.delete(id);
    const profile = this.profile(id);
    if (profile?.enabled === false) {
      await this.deps.hub?.profileGone?.(id);
      return;
    }
    if (!profile || !borrowed(profile)) return;
    if (accessKind(profile) !== "subscription") {
      await this.check(id, stationLang()).catch(() => undefined);
      return;
    }
    if (!this.deps.shared) return;
    // A host that signed out or marked the account restricted may have no usable login to lend; its status must still reach the copy.
    await this.checkBorrowed(profile, stationLang(), false);
    if (this.quotas.get(id)?.state === "blocked") return;
    if (profile.runtime === "codex" && this.deps.shared.lendCodex) {
      const before = this.borrowedLogin.has(id) ? this.borrowedLogin.get(id) : await lentLoginVersion(profile.home);
      if (!this.borrowedLogin.has(id)) this.borrowedLogin.set(id, before ?? null);
      await this.deps.shared.lendCodex(profile, true);
      const after = await lentLoginVersion(profile.home);
      if (before !== after) {
        this.loginGeneration.set(id, (this.loginGeneration.get(id) ?? 0) + 1);
        await this.codexAccountRead(profile, true).catch(() => {});
        await this.deps.codex?.()?.loginChanged?.(id);
      }
      this.borrowedLogin.set(id, after);
      await this.readQuota(id, true);
      if (reset) await this.deps.hub?.allowanceReset?.(id);
    }
    // What the host lends now written to its file; its sessions' processes, which never read it again (agents/agy.ts
    // AGY_LENT_RENEW_MS), start again on it: another account signed in on the host is used from their next turn.
    if (profile.runtime === "agy" && this.deps.shared.lendAgy) {
      await this.deps.shared.lendAgy(profile, true).catch(() => {});
      await this.deps.hub?.profileLoginChanged?.(id);
    }
    await this.checkBorrowed(profile, stationLang(), true);
  }

  /// Another station redeemed a reset on a subscription hosted here.
  async sharedQuotaReset(id: string): Promise<void> {
    await this.readQuota(id, true);
    await this.deps.hub?.allowanceReset?.(id);
  }

  /// The first follower of the events came: allowances older than a round are asked again now.
  followed() {
    this.refreshQuotas(false);
  }

  /// POST /profiles/:id/reset-quota: a subscription's rate-limit reset redeemed (OpenAI's, Claude's), under the request's
  /// key; `kind`, of the allowance's `resets` (none: any, as a core from before kinds asks).
  async resetQuota(id: string, key: string, lang: Lang = stationLang(), kind: string | null = null): Promise<Json> {
    const t = (k: string) => tr(lang, k);
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, t("station.profile.notFound"));
    if ((profile.runtime !== "codex" && profile.runtime !== "claude") || accessKind(profile) !== "subscription") throw new Refusal(400, t("station.quota.resetSubscriptionOnly"));
    if (!this.resetFn) throw new Refusal(503, t("station.quota.resetUnsupported"));
    // A token `claude setup-token` made may not read the allowance, nor so redeem its resets (claude-token.ts).
    if (profile.runtime === "claude" && profile.machine !== true && !borrowed(profile) && (await claudeTokenLoginIn(profile.home))) throw new Refusal(409, t("station.quota.claudeTokenNoReset"));
    const result = await this.resetFn(profile, key, kind);
    const quota = await this.readQuota(id, true).catch((error) => {
      log.warn("accounts", "could not read the allowance after a reset", { profile: id, error: (error as Error).message });
      return null;
    });
    const outcome = result?.outcome;
    if (outcome === "reset" || outcome === "alreadyRedeemed") {
      // An old idempotency key may be replayed after the account has run out again.
      if (outcome === "reset" || (quota?.state === "ok" && quota.windows.every((w) => w.usedPercent < 100))) {
        await this.deps.shared?.quotaReset?.(profile, key).catch((error) => {
          log.warn("accounts", "could not record a shared allowance reset", { profile: id, error: (error as Error).message });
        });
        await this.deps.hub?.allowanceReset?.(id);
      }
      return result;
    }
    if (outcome === "nothingToReset") throw new Refusal(409, t("station.quota.nothingToReset"));
    if (outcome === "noCredit") throw new Refusal(409, t("station.quota.noCredit"));
    if (outcome === "unavailable") throw new Refusal(409, t("station.quota.resetUnavailable"));
    throw new Refusal(502, t("station.quota.resetUnconfirmed"));
  }

  // ── the automatic decisions ──

  /// The models the decisions may ask: each a usable profile's verified one, with the profiles that have it. With
  /// `workspace` (a connect's automatic run, sessions/model-tiers.ts), only of profiles that workspace may use.
  decisionModels(workspace?: string | null): { id: string; name: string; profiles: string[] }[] {
    const models = new Map<string, Set<string>>();
    const home = this.deps.workspaces?.()[0] ?? null;
    const pool = this.deps.hub?.accounts;
    const read = pool?.healthReader?.() ?? ((id: string) => pool?.healthOf(id) ?? this.health(id));
    for (const profile of this.profiles()) {
      if (profile.enabled === false) continue;
      if (workspace !== undefined && !allowedIn(profile, workspace, home)) continue;
      const health = read(profile.id);
      if (!usable(health)) continue;
      const capability: Capability | undefined = health.check?.decision;
      if (!capability) continue;
      for (const model of [...(capability.models ?? []), ...(capability.model ? [capability.model] : [])]) {
        if (!resolvedModel(profile, capability, model)) continue;
        const names = models.get(model) ?? new Set<string>();
        names.add(profile.name);
        models.set(model, names);
      }
    }
    return [...models.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, profiles]) => ({ id, name: modelName(id), profiles: [...profiles] }));
  }

  /// PUT /automatic-decisions (a workspace manager's).
  async putAutomaticDecisions(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.decisions.managersOnly"));
    try {
      checkAutomaticDecisions(input);
    } catch {
      throw new Refusal(400, tr(lang, "station.decisions.badSettings"));
    }
    const rule: Json = isObject(input.completion) ? input.completion : {};
    const config = { completion: { enabled: rule.enabled === true, model: typeof rule.model === "string" ? rule.model : null } };
    if (config.completion.enabled && !this.decisionModels().some((m) => m.id === config.completion.model)) {
      throw new Refusal(400, tr(lang, "station.decisions.pickVerified"));
    }
    await this.save(viewer, "automatic decisions", (raw) => {
      raw.automaticDecisions = config;
    });
  }

  /// PUT /archiving (a workspace manager's): how chats go to the archive on their own (sessions/lifecycle.ts
  /// autoArchive): `days` idle (0: never), `slackDays` for Slack's sessions stopped at a block, and `reviewed`: only
  /// those the archive review recommended.
  async putArchiving(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.archiving.managersOnly"));
    const days = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 365;
    if (!days(input.days) || !days(input.slackDays) || typeof input.reviewed !== "boolean") throw new Refusal(400, tr(lang, "station.archiving.badSettings"));
    const { days: idle, slackDays, reviewed } = input;
    await this.save(viewer, "archiving", (raw) => {
      raw.autoArchiveDays = idle;
      raw.slackArchiveDays = slackDays;
      raw.autoArchiveReviewed = reviewed;
    });
  }

  /// PUT /auto-chats (a workspace manager's): whether this station accepts automatically assigned new chats and presets
  /// (`acceptAutoChats` in config.json; opt-in, defaults to false).
  async putAutoChats(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.autoChats.managersOnly"));
    if (typeof input.enabled !== "boolean") throw new Refusal(400, tr(lang, "station.autoChats.badSettings"));
    const enabled = input.enabled;
    await this.saveDurable(viewer, "auto chats", (raw) => {
      raw.acceptAutoChats = enabled;
    });
  }

  /// PUT /runtimes (a workspace manager's): enable or disable a runtime on this station
  /// (`disabledRuntimes` in config.json).
  async putDisabledRuntimes(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()): Promise<void> {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.runtimes.managersOnly"));
    const runtime = runtimeKind(input.runtime);
    if (runtime === undefined || typeof input.enabled !== "boolean") throw new Refusal(400, tr(lang, "station.runtimes.badSettings"));
    const enabled = input.enabled;
    await this.save(viewer, `runtime ${runtime}`, (raw) => {
      const current = new Set<Runtime>(
        Array.isArray(raw.disabledRuntimes)
          ? raw.disabledRuntimes.map((r: unknown) => runtimeKind(r)).filter((r: Runtime | undefined): r is Runtime => r !== undefined)
          : [],
      );
      if (enabled) current.delete(runtime);
      else current.add(runtime);
      const next = RUNTIME_KINDS.filter((k) => current.has(k));
      if (next.length === 0) delete raw.disabledRuntimes;
      else raw.disabledRuntimes = next;
    });
  }

  /// POST /automatic-decisions/review: the done chats no decision has answered, reviewed now in the background; how many.
  async reviewUndecided(viewer: Viewer, lang: Lang = stationLang()): Promise<number> {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.decisions.managersOnlyReview"));
    const review = this.deps.reviewUndecided;
    if (!review) throw new Refusal(503, tr(lang, "station.decisions.reviewUnsupported"));
    if (!this.settings().automaticDecisions.completion.enabled) throw new Refusal(409, tr(lang, "station.decisions.enableFirst"));
    const queued = await review();
    if (!this.settings().automaticDecisions.completion.enabled) throw new Refusal(409, tr(lang, "station.decisions.enableFirst"));
    if (queued === null) throw new Refusal(409, tr(lang, "station.decisions.modelUnavailable"));
    return queued;
  }

  /// POST /automatic-decisions/refresh: every profile checked again (four at a time), its decision models probed anew.
  async refreshDecisionModels(viewer: Viewer, lang: Lang = stationLang()) {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.decisions.managersOnlyRefresh"));
    await this.checkEach(this.profiles().filter((p) => p.enabled !== false).map((p) => p.id), lang, true);
  }

  // ── what the overview shows of the accounts ──

  /// What the session's chat is called in the chat list; its key only where it has no chat.
  private chatTitleOf(session: string): string {
    const chat = this.deps.store.sessionChat(session);
    if (chat) return titleOf(chat.thread, chat.firstText, null);
    return this.deps.store.getSession(session)?.title ?? session;
  }

  /// The overview's `automaticDecisions`. A workspace overview supplies its own policy and names, and filters the
  /// already limited recent checks before naming them; direct callers keep the station-wide policy and checks.
  automaticDecisionsView(viewer: Viewer, options: { includePolicy?: boolean; visible?: (session: string) => boolean; title?: (session: string) => string } = {}): Json {
    if (!manages(viewer)) return { canEdit: false, settings: {}, models: [], recent: [] };
    const lang = stationLang();
    const titles = new Map<string, string>();
    const title = (session: string) => {
      let t = titles.get(session);
      if (t === undefined) titles.set(session, (t = options.title?.(session) ?? this.chatTitleOf(session)));
      return t;
    };
    // For pages from before the policy: the checks one by one.
    const recent = this.deps.store.recentDecisions().filter((row: Json) => options.visible?.(typeof row.session === "string" ? row.session : "") ?? true).map((row: Json) => {
      const d = row.detail ?? {};
      const session = typeof row.session === "string" ? row.session : "";
      return {
        id: row.id, session, title: title(session), at: row.at, label: checkLabel(d, lang),
        accepted: d.accepted ?? null, model: d.model ?? null, profile: d.profile ?? null, elapsedMs: d.elapsedMs ?? null, error: d.error ?? null,
      };
    });
    const settings = this.deps.config.raw()?.automaticDecisions;
    const completion = isObject(settings?.completion) ? settings.completion : {};
    return {
      canEdit: true,
      canReview: this.deps.reviewUndecided !== undefined,
      settings: { completion: { enabled: completion.enabled === true, model: typeof completion.model === "string" ? completion.model : null } },
      models: this.decisionModels(),
      recent,
      ...(options.includePolicy === false ? {} : { policy: this.policyView(title) }),
    };
  }

  /// The archive policy as the pages show it: its words, its options each with the chats the checks of the last days
  /// put there (by their latest check), who changed it last, and how many checks failed.
  private policyView(title: (session: string) => string): Json {
    const store = this.deps.store;
    const saved = store.archivePolicy();
    const policy = policyFrom(saved);
    const latest = new Map<string, Json>();
    for (const row of store.latestDecisionsSince(store.now() - POLICY_DAYS * 86_400_000)) if (typeof row.session === "string") latest.set(row.session, row);
    const byOption = new Map<string, Json[]>();
    let failed = 0;
    for (const [session, row] of [...latest.entries()].reverse()) {
      const picked = pickedOf(row.detail);
      if (picked === null) {
        failed++;
        continue;
      }
      const list = byOption.get(picked) ?? [];
      list.push({ session, at: row.at, recommended: row.detail?.accepted === true });
      byOption.set(picked, list);
    }
    const by = saved?.change.by;
    return {
      text: policy.policy,
      options: policy.options.map((o) => {
        const chats = byOption.get(o.id) ?? [];
        // Named only as shown: each name is a lookup of the chat's (a week's checks came to many chats on a station).
        return { ...o, count: chats.length, chats: chats.slice(0, POLICY_CHATS).map(({ session, ...c }) => ({ session, title: title(session), ...c })) };
      }),
      days: POLICY_DAYS,
      checked: latest.size,
      failed,
      edited: saved !== null,
      change: saved
        ? { at: saved.change.at, summary: saved.change.summary, by: by?.kind === "agent" ? { kind: "agent", session: by.session, title: title(by.session), runtime: store.getSession(by.session)?.runtime ?? null } : { kind: "person", email: by?.email ?? null, name: by?.name ?? null } }
        : null,
    };
  }

  /// PUT /automatic-decisions/policy (a workspace manager's): the policy in words and its options; the done chats are
  /// checked again under it.
  putArchivePolicy(input: Record<string, unknown>, viewer: Viewer, lang: Lang = stationLang()) {
    if (!manages(viewer)) throw new Refusal(403, tr(lang, "station.decisions.managersOnlyPolicy"));
    let changed: string | null;
    try {
      changed = savePolicy(this.deps.store, input, { kind: "person", email: viewer.email, name: viewer.name || null }, null, lang);
    } catch (e) {
      throw new Refusal(400, (e as Error).message);
    }
    if (changed !== null) this.deps.reviewUndecided?.();
  }

  /// The overview's `profiles`: the station's own to the members of every workspace it is in alike (`serves` says
  /// whether the viewer's may run on each, so a manager can still turn a withheld one on), and a copy of another
  /// station's only to the workspaces that station lends it in: its account is not theirs to see elsewhere.
  /// `workspaces` says which joined ones' chats run on each. With no viewer, all of them.
  profilesView(viewer?: Viewer): Json[] {
    const config = this.settings();
    const joined = viewer !== undefined && viewer.home === false ? viewer.workspace : null;
    const allWorkspaces = this.deps.workspaces?.() ?? [];
    const home = allWorkspaces[0] ?? null;
    const others = this.joined();
    const canManage = viewer === undefined || manages(viewer);
    const viewerWs = viewer?.workspace ?? home;
    const visible = viewer === undefined
      ? config.profiles
      : config.profiles.filter((p) => (viewer.home !== false || p.runtime !== "acp") &&
        (!borrowed(p) || allowedIn(p, joined, home ?? viewer.workspace)));
    this.readHomesSoon(visible);
    const views = visible.map((p) => {
      const says = this.homeSays(p);
      const kind = accessKind(p);
      const a: Json = isObject(p.access) ? p.access : {};
      const via = profileVia(p);
      const custom: Record<string, string> = isObject(p.env) ? (p.env as Record<string, string>) : {};
      const env = Object.keys(custom)
        .sort()
        .map((key) => ({ key, secret: p.runtime === "acp" || secretKey(key), value: p.runtime === "acp" ? "••••" : secretKey(key) ? mask(custom[key]!) : custom[key] }));
      const check = this.checks.get(p.id);
      let checkView: Json = null;
      if (check) {
        // A copy of its top alone, what is left out taken off it (made for each viewer each time the overview is: a deep
        // copy of every profile's models held the main thread, 2026-11-23); what it shares is never written in place.
        const { fusion: _, ...shown } = check as Json;
        checkView = shown;
        if (isObject(checkView.decision)) {
          const { fingerprint: _fingerprint, ...decision } = checkView.decision;
          checkView.decision = decision;
        }
        if (check.decision && check.decision.fingerprint !== fingerprint(p)) checkView.decision = { state: "pending", detail: "Profile 已修改，等待自动检查", reason: "changed" };
      }
      const email = kind === "subscription" ? this.email(p, says) : kind === "service" || a.login === true ? says.email : null;
      const name = email !== null && email !== "" && !borrowed(p) && p.machine !== true && isDefaultSubscriptionName(p) ? email : p.name;
      return {
        id: p.id, name, runtime: p.runtime ?? null, service: p.service ?? null, runtimes: p.runtimes,
        ...(p.runtime === "acp" && p.acp !== undefined ? { acp: p.acp } : {}),
        email,
        // A provider's key says `env` where an older core reads it; the provider next to it tells a newer core it is not.
        access: {
          kind: kind === "api-provider" ? "env" : kind, key: mask(String(a.key ?? "").trim()),
          provider: via.provider ?? null, endpoint: via.endpoint ?? null, protocol: via.protocol ?? null,
          service: p.service ?? null,
          // Its key is the token of a sign-in to the OpenCode Console or to Kimi (signed in again, not replaced).
          login: (kind === "opencode-go" || kimiSignedIn(p)) && a.login === true,
        },
        home: p.home, homeExists: says.exists, model: p.model ?? null,
        // What it runs, and of those what config.json names (by hand where its provider lists none: those can be taken off),
        // plus any models explicitly disabled on this profile.
        models: p.models, named: p.named,
        ...(p.modelPolicy === "allowlist" ? { modelPolicy: p.modelPolicy } : {}),
        ...(() => {
          const shownDisabled = p.poolViewDisabledModels ?? p.excludedModels ?? p.disabledModels;
          return shownDisabled?.length ? { disabledModels: shownDisabled } : {};
        })(),
        env,
        // Connects whose sessions can run on it: of its runtime, its models, and allowed in its workspace.
        usedBy: p.enabled === false ? [] : config.connects.filter((c) => p.runtimes.includes(c.bind.runtime) && serves(p, c.bind.model) && allowedIn(p, c.workspace ?? null, home)).map((c) => c.id),
        loginCommand: kind === "subscription" ? loginCommand(p.runtime, p.home, p.machine === true, undefined, (p.access as Json)?.plan) : "",
        machine: p.machine === true,
        enabled: p.enabled !== false,
        backgroundOnMessage: p.backgroundOnMessage,
        ...(p.runtimes.includes("claude") ? { claudeArtifacts: p.claudeArtifacts !== false } : {}),
        // Whether its quota is asked of Google's API beside the CLI: an Antigravity CLI subscription's alone.
        ...(kind === "subscription" && p.runtime === "agy" ? { directQuota: p.directQuota === true, agyFastReset: p.agyFastReset === true } : {}),
        ...(p.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: p.maxConcurrentSessions } : {}),
        ...(p.newAccountProtection === true && p.maxConcurrentSessions !== undefined ? { newAccountProtection: true } : {}),
        ...(p.priority !== undefined ? { priority: p.priority } : {}),
        // The most context its chats that chose none run with, where its runtimes take one (sessions/context-cap.ts):
        // 0 for the model's whole window, so a client knows this station takes it.
        ...(p.runtimes.some((r) => CONTEXT_RUNTIMES.includes(r)) ? { contextDefault: contextDefaultOf(p.contextDefault) ?? 0 } : {}),
        fast: takesFast(p) && (!fastNeedsCredits(p) || this.quotas.get(p.id)?.extraUsage === true) ? p.fast === true : null,
        check: checkView,
        // One on a model server the station starts itself: the server's state (absent for every other profile).
        ...(servedBy(p) !== undefined ? { serving: this.deps.modelServers?.view(servedBy(p)!) ?? { state: "cold" } } : {}),
        login: viewer !== undefined ? this.memberJob(p.id) : this.logins.get(p.id),
        quota: this.quotaSeen(p.id, viewer),
        // Shared with the workspace's other stations, or another station's (absent: neither; old clients ignore it).
        share: (() => {
          const baseShare = this.deps.shared?.view(p, viewer?.workspace ?? null) ?? null;
          if (
            viewer === undefined ||
            baseShare === null ||
            baseShare.role !== "user" ||
            baseShare.origin !== "pool" ||
            !borrowed(p) ||
            (isObject(p.share) && p.share.policyUpgrade === true) ||
            kind !== "subscription" ||
            !isHomeManager(viewer, home) ||
            !allowedIn(p, joined, home ?? viewer.workspace)
          ) {
            return baseShare;
          }
          const bounds = p.poolBounds;
          return {
            ...baseShare,
            poolSettings: true as const,
            ...(bounds?.contextMax !== undefined ? { poolContextMax: bounds.contextMax } : {}),
            ...(bounds?.sessionMax !== undefined ? { poolSessionMax: bounds.sessionMax } : {}),
          };
        })(),
        ...(isObject(p.share) && p.share.policyUpgrade === true ? { sharePolicyUpgrade: true } : {}),
        // Whether its login can be lent to the workspace's other stations (share/index.ts shareRefusal): its page says
        // so where it cannot, rather than a switch that is refused.
        shareable: shareRefusal(p, this.services) === null,
        // The joined workspaces whose sessions may run on it (legacy), workspaces withheld from it, and whether the viewer's may.
        workspaces: others.filter((w) => allowedIn(p, w, home)),
        ...(() => {
          if (borrowed(p) || p.enabled === false) return {};
          const rawW = (p.withheld ?? []).filter((w) => allWorkspaces.length === 0 || allWorkspaces.includes(w));
          const shownW = canManage ? rawW : rawW.filter((w) => w === viewerWs);
          return shownW.length > 0 ? { withheld: shownW } : {};
        })(),
        serves: allowedIn(p, joined, home ?? viewer?.workspace ?? null),
      };
    });
    if (joined === null) return views;
    // The connects it runs of the viewer's workspace (those of others are not shown there).
    const connects = new Set(config.connects.filter((c) => c.workspace === joined).map((c) => c.id));
    return views.map((v) => ({ ...v, usedBy: v.usedBy.filter((c: string) => connects.has(c)) }));
  }

  /// GET /profiles/pace: the hours of the accounts the viewer's workspace may run on (as `serves` says in profilesView).
  /// What it read is kept (`#paceRead`): an allowance kept or a profile deleted updates `#paceRead.quotas` in memory;
  /// the calls' are read again once a minute at most, the last two hours of them (what is still written to); both all
  /// PACE_HOURS every SPEND_FULL_REFRESH_MS or when the clock goes back.
  paceView(viewer?: Viewer): PaceView {
    this.#refreshPaceRead();
    return this.#paceViewFromCache(viewer);
  }

  /// GET /profiles/pace?v=2[&sinceRev=<rev>]: cached v2 view with profile-level delta support (v1 stays uncached & untouched).
  paceResponse(viewer?: Viewer, opts?: { v?: string; sinceRev?: string }): PaceView | PaceResponseV2 {
    this.#refreshPaceRead();
    return this.#paceResponseFromCache(viewer, opts);
  }

  /// Async GET /profiles/pace entrypoint used by the HTTP route: reads SQLite off the main thread through
  /// `deps.readProfileHours` (`Readers.profileHours`) with single-flight coalescing, falling back to sync `store`
  /// reads when no reader is wired.
  async paceResponseAsync(viewer?: Viewer, opts?: { v?: string; sinceRev?: string }): Promise<PaceView | PaceResponseV2> {
    await this.#refreshPaceReadAsync();
    return this.#paceResponseFromCache(viewer, opts);
  }

  /// HTTP GET /profiles/pace entrypoint supporting conditional ETag/304, compact tuple format (`compact=1`),
  /// cryptographically verified tail increment (`fromHour`/`sinceHour`/`sinceQuarter`/`prefix`), and full legacy
  /// `v=1`/`v=2`/`sinceRev` compatibility.
  async paceHttpResponseAsync(
    viewer: Viewer | undefined,
    headers: Record<string, string>,
    opts?: { v?: string; sinceRev?: string; compact?: string; fromHour?: string; sinceHour?: string; sinceQuarter?: string; prefix?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: PaceView | PaceResponseV2 | PaceCompactFull | PaceCompactTail | null }> {
    await this.#refreshPaceReadAsync();
    const scope = this.#paceScope(viewer);
    const etag = this.#paceEtag(scope, viewer);
    const nowAt = this.deps.store.now();
    if (matchesIfNoneMatch(headers, etag)) {
      return { status: 304, headers: { etag, "x-stillfail-now-at": String(nowAt) }, body: null };
    }
    if (opts?.compact === "1") {
      const rev = etag.slice(1, -1);
      const parseIntParam = (s: string | undefined): number | null => {
        if (s === undefined || !/^-?\d+$/.test(s)) return null;
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : null;
      };
      const reqFromHour = parseIntParam(opts.fromHour);
      const reqSinceHour = parseIntParam(opts.sinceHour);
      const reqSinceQuarter = parseIntParam(opts.sinceQuarter);
      if (reqFromHour !== null && reqSinceHour !== null && reqSinceQuarter !== null && typeof opts.prefix === "string") {
        const tail = slicePaceTail(scope.compact, rev, nowAt, reqFromHour, reqSinceHour, reqSinceQuarter, opts.prefix);
        if (tail !== null) return { status: 200, headers: { etag }, body: tail };
      }
      return { status: 200, headers: { etag }, body: paceCompactFull(scope.compact, rev, nowAt) };
    }
    return { status: 200, headers: { etag }, body: this.#paceResponseFromCache(viewer, opts) };
  }

  #paceEtag(scope: { logicalJson: string; etags: Map<string, string> }, viewer?: Viewer): string {
    const v = viewer ?? {};
    const key = viewerScopeOf(v);
    const cached = scope.etags.get(key);
    if (cached !== undefined) return cached;
    const tag = s1aTag("pace", v, "v2", scope.logicalJson);
    scope.etags.set(key, tag);
    while (scope.etags.size > 16) scope.etags.delete(scope.etags.keys().next().value!);
    return tag;
  }

  #paceViewFromCache(viewer?: Viewer): PaceView {
    const joined = viewer !== undefined && viewer.home === false ? viewer.workspace : null;
    const home = this.deps.workspaces?.()[0] ?? null;
    const config = this.settings();
    const serves = new Set(config.profiles.filter((p) => allowedIn(p, joined, home)).map((p) => p.id as string));
    const kept = this.#paceRead!;
    return paceView(kept.v1Now, kept, (id) => serves.has(id), cacheSees(viewer));
  }

  #paceResponseFromCache(viewer?: Viewer, opts?: { v?: string; sinceRev?: string }): PaceView | PaceResponseV2 {
    if (opts?.v !== "2") return this.#paceViewFromCache(viewer);
    const scope = this.#paceScope(viewer);
    const sinceRev = opts.sinceRev;
    if (sinceRev !== undefined && sinceRev === scope.current.rev) {
      return { unchanged: true, rev: scope.current.rev };
    }
    if (sinceRev !== undefined) {
      const base = scope.history.get(sinceRev);
      if (base !== undefined) {
        const keep: string[] = [];
        const profiles: Record<string, PaceProfileV2> = {};
        for (const [id, hash] of scope.current.profileHashes) {
          if (base.profileHashes.get(id) === hash) keep.push(id);
          else profiles[id] = scope.v2.profiles[id]!;
        }
        return {
          delta: true,
          base: sinceRev,
          rev: scope.current.rev,
          nowAt: scope.v2.nowAt,
          fromHour: scope.v2.fromHour,
          keep,
          profiles,
          ...(scope.current.speedHoursHash !== base.speedHoursHash ? { speedHours: scope.v2.speedHours } : {}),
          ...(scope.current.speedQuartersHash !== base.speedQuartersHash ? { speedQuarters: scope.v2.speedQuarters } : {}),
          ...(scope.current.cacheHoursHash !== base.cacheHoursHash ? { cacheHours: scope.v2.cacheHours } : {}),
          ...(scope.current.cacheQuartersHash !== base.cacheQuartersHash ? { cacheQuarters: scope.v2.cacheQuarters } : {}),
        };
      }
    }
    return scope.v2;
  }

  #applyQuotaMutation(m: QuotaCacheMutation): void {
    if (this.#paceInFlightMutations !== null) this.#paceInFlightMutations.push(m);
    const read = this.#paceRead;
    if (read === null) return;
    const now = this.deps.store.now();
    const nextQuotas = applyQuotaMutation(read.quotas, m, read.quotaHour - PACE_HOURS);
    read.v1Now = now;
    if (!sameQuotaHours(read.quotas, nextQuotas)) {
      read.quotas = nextQuotas;
      read.now = now;
      this.#paceDataVersion++;
    }
  }

  #pacePlan(now: number): PaceReadPlan {
    const minute = Math.floor(now / 60_000);
    const nowHour = Math.floor(now / HOUR_MS);
    const fromHour = nowHour - PACE_HOURS;
    const read = this.#paceRead;
    if (read === null) {
      return {
        initial: true,
        minute,
        nowHour,
        fromHour,
        prevFromHour: fromHour,
        nextMinute: true,
        full: true,
        readQuotas: true,
        readSpendFrom: fromHour,
        readSpeedFrom: (nowHour - SPEED_QUARTER_HOURS) * 4,
        trimQuotasToWindow: false,
      };
    }
    const prevFromHour = read.quotaHour - PACE_HOURS;
    const nextMinute = read.spendMinute !== minute;
    // All PACE_HOURS read again: every SPEND_FULL_REFRESH_MS, and when the clock went back (a jump of two hours on
    // is past SPEND_FULL_REFRESH_MS too).
    const full = nextMinute && (now - read.spendFullAt >= SPEND_FULL_REFRESH_MS || now < read.spendFullAt || nowHour < read.spendHour);
    const readQuotas = full || nowHour < read.quotaHour;
    const trimQuotasToWindow = !readQuotas && nowHour > read.quotaHour;
    const readSpendFrom = nextMinute ? (full ? fromHour : Math.max(fromHour, nowHour - 1)) : null;
    const readSpeedFrom = nextMinute ? (nowHour - SPEED_QUARTER_HOURS) * 4 : null;
    return { initial: false, minute, nowHour, fromHour, prevFromHour, nextMinute, full, readQuotas, readSpendFrom, readSpeedFrom, trimQuotasToWindow };
  }

  #paceCommit(
    now: number,
    plan: PaceReadPlan,
    fetched: ProfileHoursReadResult,
    mutations: readonly QuotaCacheMutation[],
  ): void {
    const read = this.#paceRead;
    if (read === null || plan.initial) {
      let quotas = fetched.quotas ?? [];
      for (const m of mutations) quotas = applyQuotaMutation(quotas, m, plan.fromHour);
      this.#paceRead = {
        now,
        v1Now: now,
        quotaHour: plan.nowHour,
        quotas,
        spendMinute: plan.minute,
        spendHour: plan.nowHour,
        spendFullAt: now,
        spend: fetched.spend ?? [],
        speed: fetched.speed ?? [],
        cacheHours: fetched.cacheHours ?? [],
        cacheQuarters: fetched.cacheQuarters ?? [],
      };
      this.#paceDataVersion++;
      return;
    }
    let nextQuotas = read.quotas;
    let v1Updated = false;
    if (plan.readQuotas) {
      nextQuotas = fetched.quotas ?? [];
      for (const m of mutations) nextQuotas = applyQuotaMutation(nextQuotas, m, plan.fromHour);
      v1Updated = true;
    } else if (plan.trimQuotasToWindow) {
      nextQuotas = read.quotas.filter((q) => q.hour >= plan.fromHour);
      v1Updated = true;
    }
    let nextSpend = read.spend;
    let nextSpeed = read.speed;
    let nextCacheHours = read.cacheHours;
    let nextCacheQuarters = read.cacheQuarters;
    if (plan.nextMinute) {
      if (plan.full) {
        nextSpend = fetched.spend ?? [];
      } else {
        // (the hours before the last two as read, those that are still in PACE_HOURS; the last two read again)
        const tailFrom = plan.readSpendFrom!;
        nextSpend = [...read.spend.filter((s) => s.hour >= plan.fromHour && s.hour < tailFrom), ...(fetched.spend ?? [])].sort(byProfileHour);
      }
      // (the cache statistic's hours as the calls': the last two read again, those before as read)
      nextCacheHours = plan.full ? fetched.cacheHours ?? []
        : [...read.cacheHours.filter((c) => c.at >= plan.fromHour && c.at < plan.readSpendFrom!), ...(fetched.cacheHours ?? [])];
      nextSpeed = fetched.speed ?? [];
      nextCacheQuarters = fetched.cacheQuarters ?? [];
      v1Updated = true;
    }
    const changed =
      plan.fromHour !== plan.prevFromHour ||
      !sameQuotaHours(read.quotas, nextQuotas) ||
      !sameSpendHours(read.spend, nextSpend) ||
      !sameSpeedQuarters(read.speed, nextSpeed) ||
      !sameCacheBuckets(read.cacheHours, nextCacheHours) ||
      !sameCacheBuckets(read.cacheQuarters, nextCacheQuarters);
    read.quotas = nextQuotas;
    read.quotaHour = plan.nowHour;
    if (plan.nextMinute) {
      read.spend = nextSpend;
      read.speed = nextSpeed;
      read.cacheHours = nextCacheHours;
      read.cacheQuarters = nextCacheQuarters;
      read.spendMinute = plan.minute;
      read.spendHour = plan.nowHour;
      if (plan.full) read.spendFullAt = now;
    }
    if (v1Updated) read.v1Now = now;
    if (changed) {
      read.now = now;
      this.#paceDataVersion++;
    }
  }

  #refreshPaceRead(): void {
    const now = this.deps.store.now();
    const plan = this.#pacePlan(now);
    if (plan.initial || plan.readQuotas) this.flushStatusWrites(true);
    if (plan.initial) {
      this.#paceCommit(now, plan, this.deps.store.profileHours(plan.nowHour), []);
      return;
    }
    const fetched: ProfileHoursReadResult = {};
    if (plan.readQuotas) fetched.quotas = this.deps.store.profileQuotaHours(plan.fromHour);
    if (plan.readSpendFrom !== null) fetched.spend = this.deps.store.profileSpendHours(plan.readSpendFrom);
    if (plan.readSpeedFrom !== null) fetched.speed = this.deps.store.profileSpeedQuarters(plan.readSpeedFrom);
    if (plan.readSpendFrom !== null) fetched.cacheHours = this.deps.store.profileCacheHours(plan.readSpendFrom);
    if (plan.readSpeedFrom !== null) fetched.cacheQuarters = this.deps.store.profileCacheQuarters(plan.readSpeedFrom);
    this.#paceCommit(now, plan, fetched, []);
  }

  async #refreshPaceReadAsync(): Promise<void> {
    const reader = this.deps.readProfileHours;
    if (reader === undefined) {
      this.#refreshPaceRead();
      return;
    }
    for (let pass = 0; pass < 2; pass++) {
      if (this.#paceRefreshInFlight !== null) {
        await this.#paceRefreshInFlight;
        continue;
      }
      const now = this.deps.store.now();
      const plan = this.#pacePlan(now);
      if (!plan.readQuotas && plan.readSpendFrom === null && plan.readSpeedFrom === null) {
        if (plan.trimQuotasToWindow) this.#paceCommit(now, plan, {}, []);
        return;
      }
      if (plan.initial || plan.readQuotas) this.flushStatusWrites(true);
      const req: ProfileHoursReadRequest = {
        ...(plan.readQuotas ? { quotaFromHour: plan.fromHour } : {}),
        ...(plan.readSpendFrom !== null ? { spendFromHour: plan.readSpendFrom } : {}),
        ...(plan.readSpeedFrom !== null ? { speedFromQuarter: plan.readSpeedFrom } : {}),
        ...(plan.readSpendFrom !== null ? { cacheFromHour: plan.readSpendFrom } : {}),
        ...(plan.readSpeedFrom !== null ? { cacheFromQuarter: plan.readSpeedFrom } : {}),
      };
      const mutations: QuotaCacheMutation[] = [];
      this.#paceInFlightMutations = mutations;
      const run = (async () => {
        const fetched = await reader(req, this.#paceAbort.signal);
        this.#paceCommit(now, plan, fetched, mutations);
      })();
      this.#paceRefreshInFlight = run;
      try {
        await run;
      } finally {
        if (this.#paceRefreshInFlight === run) this.#paceRefreshInFlight = null;
        if (this.#paceInFlightMutations === mutations) this.#paceInFlightMutations = null;
      }
      return;
    }
  }

  #paceScope(viewer?: Viewer): {
    scopeHash: string;
    dataVersion: number;
    catalogVersion: number;
    servesSig: string;
    v2: PaceViewV2;
    compact: PaceCompactLogical;
    logicalJson: string;
    etags: Map<string, string>;
    current: { rev: string; profileHashes: Map<string, string>; speedHoursHash: string; speedQuartersHash: string; cacheHoursHash: string; cacheQuartersHash: string; fromHour: number };
    history: Map<string, { rev: string; profileHashes: Map<string, string>; speedHoursHash: string; speedQuartersHash: string; cacheHoursHash: string; cacheQuartersHash: string; fromHour: number }>;
  } {
    const joined = viewer !== undefined && viewer.home === false ? viewer.workspace : null;
    const home = this.deps.workspaces?.()[0] ?? null;
    const config = this.settings();
    const serveIds = config.profiles.filter((p) => allowedIn(p, joined, home)).map((p) => p.id as string).sort();
    const servesSig = serveIds.join("\u0000");
    const catalogVersion = catalog().version;
    const workspaceKey = `${joined ?? ""}\u0000${home ?? ""}`;
    const existing = this.#paceScopes.get(workspaceKey);
    if (
      existing !== undefined &&
      existing.dataVersion === this.#paceDataVersion &&
      existing.catalogVersion === catalogVersion &&
      existing.servesSig === servesSig
    ) {
      this.#paceScopes.delete(workspaceKey);
      this.#paceScopes.set(workspaceKey, existing);
      return existing;
    }
    const serves = new Set(serveIds);
    const kept = this.#paceRead!;
    const v1 = paceView(kept.now, kept, (id) => serves.has(id), cacheSees(viewer));
    const v2Base = paceViewV2(v1, "");
    const hashes = hashPaceV2(v2Base);
    const scopeHash = existing?.scopeHash ?? createHash("sha256").update(workspaceKey).digest("hex").slice(0, 8);
    if (existing !== undefined) {
      const cur = existing.current;
      let contentSame =
        cur.fromHour === v1.fromHour &&
        cur.speedHoursHash === hashes.speedHoursHash &&
        cur.speedQuartersHash === hashes.speedQuartersHash &&
        cur.cacheHoursHash === hashes.cacheHoursHash &&
        cur.cacheQuartersHash === hashes.cacheQuartersHash &&
        cur.profileHashes.size === hashes.profileHashes.size;
      if (contentSame) {
        for (const [id, hash] of hashes.profileHashes) {
          if (cur.profileHashes.get(id) !== hash) { contentSame = false; break; }
        }
      }
      if (contentSame) {
        existing.dataVersion = this.#paceDataVersion;
        existing.catalogVersion = catalogVersion;
        existing.servesSig = servesSig;
        this.#paceScopes.delete(workspaceKey);
        this.#paceScopes.set(workspaceKey, existing);
        return existing;
      }
    }
    const seq = ++this.#paceSeq;
    const rev = `${this.#paceBootEpoch}:${scopeHash}:${seq}`;
    const v2: PaceViewV2 = { ...v2Base, rev };
    const compact = encodePaceCompact(v2);
    const logicalJson = paceLogicalCompactJson(compact);
    const snap = { rev, ...hashes, fromHour: v1.fromHour };
    const history = existing?.history ?? new Map();
    history.set(rev, snap);
    while (history.size > 16) history.delete(history.keys().next().value!);
    const entry = { scopeHash, dataVersion: this.#paceDataVersion, catalogVersion, servesSig, v2, compact, logicalJson, etags: new Map<string, string>(), current: snap, history };
    this.#paceScopes.delete(workspaceKey);
    this.#paceScopes.set(workspaceKey, entry);
    while (this.#paceScopes.size > 16) this.#paceScopes.delete(this.#paceScopes.keys().next().value!);
    return entry;
  }

  /// What GET /profiles/pace last read of the store: the allowances' hours as of `quotaHour`, the calls' as of the
  /// minute `spendMinute` (in the hour `spendHour`; all PACE_HOURS of them read at `spendFullAt`), `v1Now` when v1
  /// last refreshed, and `now` when the underlying pace content last changed.
  #paceRead: {
    now: number;
    v1Now: number;
    quotaHour: number;
    quotas: QuotaHour[];
    spendMinute: number;
    spendHour: number;
    spendFullAt: number;
    spend: SpendHour[];
    speed: SpeedQuarter[];
    cacheHours: CacheBucket[];
    cacheQuarters: CacheBucket[];
  } | null = null;
  #paceBootEpoch = randomBytes(4).toString("hex");
  #paceDataVersion = 0;
  #paceSeq = 0;
  #paceScopes = new Map<string, {
    scopeHash: string;
    dataVersion: number;
    catalogVersion: number;
    servesSig: string;
    v2: PaceViewV2;
    compact: PaceCompactLogical;
    logicalJson: string;
    etags: Map<string, string>;
    current: { rev: string; profileHashes: Map<string, string>; speedHoursHash: string; speedQuartersHash: string; cacheHoursHash: string; cacheQuartersHash: string; fromHour: number };
    history: Map<string, { rev: string; profileHashes: Map<string, string>; speedHoursHash: string; speedQuartersHash: string; cacheHoursHash: string; cacheQuartersHash: string; fromHour: number }>;
  }>();
  #paceRefreshInFlight: Promise<void> | null = null;
  #paceInFlightMutations: QuotaCacheMutation[] | null = null;
  #paceAbort = new AbortController();
  /// The outdated models' last unchecking, its config.json edit waited for as the accounts close.
  #unchecking: Promise<void> = Promise.resolve();

  /// GET /profiles/:id/fusion: the Devin Fusion catalog from the profile's last check (null on borrowed or non-Devin profiles).
  fusionView(id: string): Json {
    const profile = this.profile(id);
    if (!profile) throw new Refusal(404, `unknown profile ${id}`);
    if (borrowed(profile)) return null;
    return this.checks.get(id)?.fusion ?? null;
  }

  /// The workspaces the station joined, its home one left out.
  private joined(): string[] {
    return (this.deps.workspaces?.() ?? []).slice(1);
  }

  /// The account a subscription profile is signed in as: a borrowed one's as its host said, one on the machine's login
  /// the machine's (Claude's is in the keychain, not its home), the rest their home's. The workspace's list tells the
  /// same account on several stations by it.
  private email(p: Json, says: HomeSays): string | null {
    if (borrowed(p)) return typeof (p.share as Json)?.email === "string" ? (p.share as Json).email : null;
    if (p.machine === true) return this.machineLogins().find((l) => l.runtime === p.runtime)?.email ?? says.email;
    return says.email;
  }

  /// What profile `p`'s home says, as last read. One not read yet (or since what it is read for changed) is read off the
  /// thread, what it found told (`homesReadSoon`, which the overview waits for first, has it read by then); meanwhile
  /// nothing said of its account, its home taken as there.
  private homeSays(p: Profile): HomeSays {
    const asked = JSON.stringify(homeAsked(p));
    const kept = this.homes.get(p.id);
    if (kept?.asked === asked) return kept.says;
    void this.homeRead(p, true);
    return { exists: true, email: null };
  }

  /// Profile `id`'s allowance as `viewer` is told it: a Colab machine's chat only to a viewer of that chat's workspace
  /// (none told with no viewer).
  private quotaSeen(id: string, viewer: Viewer | undefined): ProfileQuota | null {
    const quota = this.quotas.get(id) ?? null;
    if (quota === null || viewer === undefined) return quota;
    return colabQuotaWithPool(quota, this.#colabActive.get(id), (ws) => sees(viewer, ws));
  }

  /// Active and warm-kept pool VMs of every Google Colab profile on this station, read off the thread:
  /// what the overview waits for before it is made, as it does the homes.
  async colabHeldSoon(): Promise<void> {
    const data = this.deps.data;
    const colabProfiles = this.profiles().filter((p) => p.service === COLAB_SERVICE_ID);
    const read = await Promise.all(
      colabProfiles.map(async (p) => [p.id, await colabPoolActive(colabPool(data), p.id, pidAlive).catch(() => new Map<string, ColabPoolEntry>())] as const),
    );
    this.#colabActive = new Map(read.filter(([, active]) => active.size > 0));
  }

  private colabSnapshot(): { sig: string; ids: Map<string, string> } {
    const ids = new Map<string, string>();
    const sigLines: string[] = [];
    const profileIds = [...this.#colabActive.keys()].sort();
    for (const pid of profileIds) {
      const entries = this.#colabActive.get(pid);
      if (!entries || entries.size === 0) continue;
      const eps = [...entries.keys()].sort();
      ids.set(pid, eps.join(","));
      for (const ep of eps) {
        const e = entries.get(ep)!;
        sigLines.push(`${pid}|${ep}|${e.chat}|${e.ws}|${e.gpu ?? ""}`);
      }
    }
    return { sig: sigLines.join("\n"), ids };
  }

  private watchColabPool(): void {
    if (this.closed || this.#colabWatch !== null) return;
    try {
      const watcher = watch(colabPool(this.deps.data), () => this.colabPoolChanged());
      watcher.unref();
      watcher.on("error", () => {
        if (this.#colabWatch === watcher) this.#colabWatch = null;
        try {
          watcher.close();
        } catch {}
      });
      this.#colabWatch = watcher;
    } catch {
      // Directory does not exist yet; lazily attached once a Colab job creates it.
    }
  }

  /// Called when the Colab pool directory changes, a Colab sandbox job starts/exits, or `reapColab` runs.
  colabPoolChanged(): void {
    if (this.closed) return;
    this.watchColabPool();
    if (this.#colabCoalesce !== null) return;
    // timer: burst debounce
    this.#colabCoalesce = this.background.after(150, () => {
      this.#colabCoalesce = null;
      if (this.closed) return;
      this.background.spawn(() => this.syncColabPool(false).catch(() => undefined));
    });
  }

  private syncColabPool(seedOnly: boolean): Promise<void> {
    const next = this.#colabSyncChain.catch(() => undefined).then(async () => {
      if (this.closed) return;
      await this.colabHeldSoon();
      if (this.closed) return;
      const { sig, ids } = this.colabSnapshot();
      const prevSig = this.#colabPoolSig;
      const prevIds = this.#colabActiveIds;
      this.#colabPoolSig = sig;
      this.#colabActiveIds = ids;
      if (seedOnly) return;
      if (sig !== prevSig) this.changed();
      if (this.quotaFn !== null) {
        const affected = new Set<string>([...prevIds.keys(), ...ids.keys()]);
        for (const pid of affected) {
          if ((prevIds.get(pid) ?? "") !== (ids.get(pid) ?? "")) {
            this.background.spawn(() => this.refreshQuota(pid).catch(() => undefined));
          }
        }
      }
    });
    this.#colabSyncChain = next;
    return next;
  }

  /// The homes of the profiles not read yet (or since what they are read for changed), read off the thread: what the
  /// overview waits for before it is made.
  async homesReadSoon(): Promise<void> {
    const profiles = this.profiles().filter((p) => this.homes.get(p.id)?.asked !== JSON.stringify(homeAsked(p)));
    await Promise.all(profiles.map((p) => this.homeRead(p, false)));
  }

  private homeVersion(id: string): number {
    return this.homesChanged.get(id) ?? 0;
  }

  private invalidateHome(id: string): void {
    this.homes.delete(id);
    this.homesChanged.set(id, this.homeVersion(id) + 1);
  }

  /// Profile `p`'s home read off the thread and kept, unless a sign-in or check changed it meanwhile (read again at the
  /// next view); `tell`: what it found told, as the view that asked showed nothing yet.
  private homeRead(p: Profile, tell: boolean): Promise<void> {
    const asked = JSON.stringify(homeAsked(p));
    const key = `${p.id}\n${asked}`;
    const since = this.homeVersion(p.id);
    const under = this.homeReads.get(key);
    // One begun before a sign-in changed the home finds what is let go: a new one is begun, not waited for.
    if (under && under.since === since) {
      under.tell ||= tell;
      return under.read;
    }
    const entry = { since, tell, read: Promise.resolve() };
    entry.read = homeSaysSoon(p, this.services)
      .then((says) => {
        if (this.homeVersion(p.id) !== since) return;
        this.homes.set(p.id, { asked, says });
        this.upgradeDefaultName(p.id, says.email);
        if (entry.tell && !this.closed) this.changed();
      })
      .catch(() => {})
      .finally(() => {
        if (this.homeReads.get(key) === entry) this.homeReads.delete(key);
      });
    this.homeReads.set(key, entry);
    return entry.read;
  }

  /// Every profile's home read again off the thread, once HOMES_EVERY_MS have passed since the last time; what changed
  /// is told (the overview is made again).
  private readHomesSoon(profiles: Profile[]): void {
    const now = this.background.now();
    if (this.homesReading || now - this.homesRead < HOMES_EVERY_MS) return;
    this.homesReading = true;
    this.homesRead = now;
    void (async () => {
      let changed = false;
      for (const p of profiles) {
        const asked = JSON.stringify(homeAsked(p));
        const since = this.homeVersion(p.id);
        const says = await homeSaysSoon(p, this.services).catch(() => null);
        const kept = this.homes.get(p.id);
        // Not shown yet (read as it is), or changed meanwhile: left as it is.
        if (says === null || kept === undefined || kept.asked !== asked || this.homeVersion(p.id) !== since) continue;
        this.upgradeDefaultName(p.id, says.email);
        if (kept.says.exists === says.exists && kept.says.email === says.email) continue;
        this.homes.set(p.id, { asked, says });
        changed = true;
      }
      return changed;
    })()
      .then((changed) => changed && this.changed())
      .catch(() => {})
      .finally(() => (this.homesReading = false));
  }

  /// Replaces an untouched default subscription fallback name (such as `Kiro 账号`) with the account's email once
  /// discovered from `account.json` or `checkProfile`, preserving any custom name a person set by hand.
  private upgradeDefaultName(id: string, email: string | null): void {
    if (this.closed || email === null || email === "" || this.renaming.has(id)) return;
    const profile = this.profile(id);
    if (!profile || borrowed(profile) || profile.machine === true || !isDefaultSubscriptionName(profile) || profile.name === email) return;
    this.renaming.add(id);
    this.background.spawn(async () => {
      try {
        let updated = false;
        await this.deps.config.updateSoon((raw) => {
          const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
          const entry = list.find((x: Json) => x?.id === id);
          if (!entry || borrowed(entry) || entry.machine === true || !isDefaultSubscriptionName(entry) || entry.name === email) return;
          entry.name = email;
          updated = true;
        });
        if (updated) this.changed();
      } catch (e) {
        log.warn("accounts", "could not update default profile name to email", { profile: id, error: (e as Error).message });
      } finally {
        this.renaming.delete(id);
      }
    });
  }

  /// The overview's `logins`: sign-ins for new profiles.
  loginsView(viewer?: Viewer): Json[] {
    return [...this.pending.entries()].filter(([id, p]) => viewer === undefined || (p.pool !== true && this.logins.get(id)?.pool !== true)).map(([id, p]) => ({ id, runtime: p.runtime ?? null, ...(p.service !== undefined ? { service: p.service } : {}), job: this.logins.get(id), created: p.created, error: p.error }));
  }

  /// The overview's `machineLogins`.
  machineLogins(): MachineLogin[] {
    return this.machine?.get() ?? [];
  }

  /// The overview's `apiProviders`: the providers a key can be added for (not the two kinds from before the list).
  apiProviders(): Json[] {
    // (a server the station starts itself only where it can run: its app installed on this machine)
    return SOURCES.filter((s) => !(s.id in LEGACY) && (!s.served || this.deps.modelServers?.offered(s.id) === true)).map((s) => ({ id: s.id, name: s.name, group: groupOf(s.id) }));
  }

  /// The overview's `profileServices`: the registered non-agent service profile adapters.
  profileServices(): string[] {
    return [...this.services.keys()];
  }

  /// Ids a new profile may not take: the profiles' own, those being made, and every home on disk (a deleted profile's
  /// home stays). The profiles looked at once the homes are listed.
  private async takenIdsSoon(): Promise<Set<string>> {
    const homes = await readdir(join(this.deps.data, "homes")).catch(() => [] as string[]);
    return new Set([...this.profiles().map((p) => p.id), ...this.making, ...homes]);
  }
}

/// Makes the station's accounts (start() it once wired).
export const makeAccounts = (deps: AccountsDeps) => new Accounts(deps);

/// A profile moved to another runtime: refused when it is the last one of a runtime that
/// connects run.
function lastOfRuntime(raw: Json, runtime: Runtime, id: string, lang: Lang) {
  const profiles: Json[] = Array.isArray(raw?.profiles) ? raw.profiles : [];
  if (profiles.some((p) => p?.id !== id && runtimesFor(p?.access, p?.runtime).includes(runtime))) return;
  const users = (Array.isArray(raw?.connects) ? raw.connects : [])
    .filter((c: Json) => c?.bind?.runtime === runtime)
    .map((c: Json) => (typeof c?.slack?.botName === "string" && c.slack.botName !== "" ? c.slack.botName : c.id));
  if (users.length > 0) throw new Error(tr(lang, "station.profile.lastForRuntime", { runtime, users: users.join(tr(lang, "station.list.separator")) }));
}

/// The account a subscription home is signed in as, when its files say (Codex's id token, Claude's account record),
/// read without holding the station's thread (fs/promises), as `emailKept` keeps it.
export const accountEmailSoon = (runtime: Runtime, home: string): Promise<string | null> => emailInSoon(accountFiles(runtime, home));

/// What the first of `files` that names an account says, as `emailKept` keeps it.
async function emailInSoon(files: AccountFile[]): Promise<string | null> {
  for (const file of files) {
    let stamp: string;
    try {
      const st = await stat(file.path);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      continue;
    }
    const kept = emails.get(file.path);
    const text = kept?.stamp === stamp ? null : await readFile(file.path, "utf8").catch(() => null);
    const email = emailKept(file, stamp, () => text ?? "");
    if (email !== null) return email;
  }
  return null;
}

/// Where a home keeps whose account it is signed in to, by its runtime, and how each file says it, in the order looked
/// at.
type AccountFile = { path: string; email: (text: string) => string | null };
/// Where an OpenCode Console sign-in says whose account it is (console.ts).
const consoleFile = (home: string): AccountFile => ({ path: join(home, CONSOLE_FILE), email: (text) => consoleIn(text)?.email ?? null });
function accountFiles(runtime: Runtime, home: string): AccountFile[] {
  if (runtime === "grok") return [{ path: grokAuthFile(home), email: grokEmailIn }];
  if (runtime === "cursor") return [{ path: cursorAuthFile(home), email: (text) => cursorIn(text)?.email ?? null }];
  if (runtime === "devin") return [{ path: devinAccountFile(home), email: devinNotedIn }];
  if (runtime === "agy") return [{ path: agyToken(home), email: agyEmailIn }, { path: agyAccountFile(home), email: devinNotedIn }];
  if (runtime === "kiro") return [{ path: kiroAccountFile(home), email: devinNotedIn }];
  const ultra = ultraHarness(runtime);
  if (ultra !== undefined) return [{ path: ultraAccountFile(ultra, home), email: devinNotedIn }];
  if (runtime === "codex") {
    const email = (text: string) => {
      const claims = codexClaimsIn(text);
      const said = claims?.email ?? claims?.["https://api.openai.com/profile"]?.email;
      return typeof said === "string" ? said : null;
    };
    return [{ path: join(home, "auth.json"), email }];
  }
  const email = (text: string) => {
    const said = JSON.parse(text)?.oauthAccount?.emailAddress;
    return typeof said === "string" ? said : null;
  };
  return [join(home, ".claude.json"), join(home, "claude.json")].map((path) => ({ path, email }));
}

/// What each account file says, read again only once it changed (its size or time): Claude's is megabytes Claude Code
/// rewrites as it goes, and every overview asks it of every profile.
const emails = new Map<string, { stamp: string; email: string | null }>();
function emailKept(file: AccountFile, stamp: string, text: () => string): string | null {
  const kept = emails.get(file.path);
  if (kept?.stamp === stamp) return kept.email;
  let email: string | null = null;
  try {
    email = file.email(text());
  } catch {}
  emails.set(file.path, { stamp, email });
  return email;
}

/// A slug for an id: lower case, runs of anything else as one dash, at most `max` long.
export function slug(text: string, max: number): string {
  let out = "";
  for (const c of text.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (!out.endsWith("-")) out += "-";
  }
  return [...out.replace(/^-+|-+$/g, "")].slice(0, max).join("").replace(/-+$/, "");
}

/// The first of base, base-2, base-3 … not taken.
export function unique(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/// Whether a variable holds a secret (shown masked).
export const secretKey = (key: string) => ["KEY", "TOKEN", "SECRET", "PASSWORD", "AUTH"].some((w) => key.toUpperCase().includes(w));

/// Masks a secret for the pages: its first five and last four characters.
export const mask = maskValue;

/// A check in a line, for the pages that list them one by one: the option the model picked and what came of it, or
/// that it failed. Checks from before the policy had options name the fixed four's.
export function checkLabel(d: Json, lang: Lang): string {
  const selected = typeof d?.result?.selected === "string" ? d.result.selected : null;
  if (selected === null) return tr(lang, "station.decisions.failed");
  const name = typeof d.option?.name === "string" ? d.option.name : (LEGACY_OPTIONS[selected]?.name ?? selected);
  return `${name} · ${tr(lang, d.accepted === true ? "station.decisions.archive" : "station.decisions.keep")}`;
}

/// The id of the option a check picked, null when it failed.
const pickedOf = (d: Json): string | null => (typeof d?.result?.selected === "string" ? d.result.selected : null);

/// A plan as tiers are told apart (case and spaces aside); "" for none.
const tierOf = (plan: unknown): string => (typeof plan === "string" ? plan.trim().toLowerCase() : "");

/// Whether two lists of found models are the same, in order (`Accounts.found`).
const PROFILE_MODELS_MOST = 4096;
const PROFILE_MODEL_UNITS = 200;

function profileModelName(value: unknown, field: string): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "" || name.length > PROFILE_MODEL_UNITS) {
    throw new Refusal(400, field + " needs non-empty model names of at most 200 characters");
  }
  return name;
}

function profileModelList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Refusal(400, field + " must be an array of strings");
  if (value.length > PROFILE_MODELS_MOST) throw new Refusal(400, field + " allows at most 4096 models");
  return [...new Set(value.map((m) => profileModelName(m, field)))];
}

/// Snapshot against the current catalog under the same config lock as the edit.
function profileModelPolicyPatch(existing: Json | undefined, get: (field: string) => unknown, listed: readonly string[], offered: readonly string[]) {
  const current: ModelPolicy = existing?.modelPolicy === "allowlist" ? "allowlist" : "blocklist";
  const asked = get("modelPolicy");
  const expected = get("expectedPolicy");
  for (const value of [asked, expected]) {
    if (value !== undefined && value !== "blocklist" && value !== "allowlist") {
      throw new Refusal(400, "modelPolicy and expectedPolicy must be blocklist or allowlist");
    }
  }
  if (expected !== undefined && current !== expected) {
    throw new Refusal(409, "The account's model policy changed. Refresh and retry the edit.");
  }
  const mode: ModelPolicy = asked === "blocklist" || asked === "allowlist" ? asked : current;
  if (current === "allowlist" && asked === undefined && get("disabledModels") !== undefined) {
    throw new Refusal(409, "Upgrade the app to edit an account in allowlist mode.");
  }
  if (get("allowedModels") !== undefined && mode !== "allowlist") {
    throw new Refusal(400, "allowedModels requires allowlist mode");
  }
  if (mode === "allowlist" && get("disabledModels") !== undefined && get("disabledModels") !== null) {
    profileModelList(get("disabledModels"), "disabledModels");
  }
  if (mode === current) return { mode, base: existing };
  const raw = existing ?? {};
  const catalog = new Map<string, string>();
  for (const m of [...(Array.isArray(raw.models) ? raw.models : []), ...offered]) {
    if (typeof m !== "string" || m.trim() === "") continue;
    const key = concreteModelKey(m);
    if (!catalog.has(key)) catalog.set(key, m.trim());
  }
  const profile = hubConfig({ profiles: [raw] }, "", () => listed, () => offered).profiles[0]!;
  const snapshot = [...catalog.values()];
  if (mode === "allowlist") {
    const allowedModels = profileModelList(snapshot.filter((m) => !modelDisabled(profile, m)), "allowedModels");
    return { mode, base: { ...raw, disabledModels: undefined, allowedModels } };
  }
  const allowed = snapshot.filter((m) => !modelDisabled(profile, m));
  const disabledModels = snapshot.filter((m) => modelDisabled(profile, m));
  const blocklist = { ...profile, modelPolicy: undefined, disabledModels };
  if (allowed.some((m) => modelDisabled(blocklist, m))) {
    throw new Refusal(409, "The blocklist cannot preserve different selections for model providers or versions. Align those selections first.");
  }
  return { mode, base: { ...raw, allowedModels: undefined, disabledModels: profileModelList(disabledModels, "disabledModels") } };
}

/// Applies instructions to the latest config. Untouched entries keep their original spelling and order.
function profileModelPatch(existing: Json | undefined, get: (field: string) => unknown, mode: ModelPolicy) {
  const keyOf = mode === "allowlist" ? concreteModelKey : modelKey;
  const legacy = (field: string): string[] => {
    const value = get(field);
    if (value === undefined) return Array.isArray(existing?.[field]) ? existing[field] : [];
    return value === null && field !== "allowedModels" ? [] : profileModelList(value, field);
  };
  const delta = (field: string) => {
    const value = get(field);
    return value === undefined ? [] : profileModelList(value, field);
  };
  const add = delta("addModels");
  const remove = new Set(delta("removeModels").map(keyOf));
  const enabled = delta("enableModels");
  const enable = new Set(enabled.map(keyOf));
  const disable = delta("disableModels");
  if (disable.some((m) => enable.has(keyOf(m)))) {
    throw new Refusal(400, "enableModels and disableModels overlap");
  }
  const single = get("addModel");
  if (single !== undefined) {
    const model = profileModelName(single, "addModel");
    add.unshift(model);
    enable.add(keyOf(model));
  }
  const apply = (base: string[], additions: string[], removed: Set<string>) => {
    if (mode === "blocklist" && additions.length === 0 && removed.size === 0) return base.length === 0 ? undefined : base;
    const result = base.filter((m) => typeof m !== "string" || !removed.has(keyOf(m)));
    const seen = new Set<string>();
    if (mode === "allowlist") {
      for (let i = 0; i < result.length;) {
        const m = result[i];
        if (typeof m !== "string" || seen.has(keyOf(m))) result.splice(i, 1);
        else { seen.add(keyOf(m)); i++; }
      }
    } else for (const m of result) if (typeof m === "string") seen.add(keyOf(m));
    for (const model of additions) {
      const key = keyOf(model);
      if (seen.has(key) || removed.has(key)) continue;
      seen.add(key);
      result.push(model);
    }
    return result.length === 0 ? undefined : result;
  };
  const models = apply(legacy("models"), add, remove);
  // Explicit delta disable takes precedence over the implicit enable from legacy addModel.
  const disabled = new Set(disable.map(keyOf));
  for (const key of disabled) enable.delete(key);
  for (const key of remove) enable.add(key);
  const disabledModels = mode === "blocklist" ? apply(legacy("disabledModels"), disable, enable) : undefined;
  const allowedModels = mode === "allowlist"
    ? profileModelList(apply(legacy("allowedModels"), [...add, ...enabled], new Set([...disabled, ...remove])) ?? [], "allowedModels")
    : undefined;
  if (add.length > 0 && (models?.length ?? 0) > PROFILE_MODELS_MOST) {
    throw new Refusal(400, "models allows at most 4096 models");
  }
  if (disable.length > 0 && (disabledModels?.length ?? 0) > PROFILE_MODELS_MOST) {
    throw new Refusal(400, "disabledModels allows at most 4096 models");
  }
  return { models, disabledModels, allowedModels };
}

const POOL_LOCAL_KEYS = new Set([
  "enableModels",
  "disableModels",
  "expectedPolicy",
  "backgroundOnMessage",
  "contextDefault",
  "maxConcurrentSessions",
]);

function isPoolEditable(p: Json | undefined): boolean {
  return (
    isObject(p) &&
    isObject(p.share) &&
    p.share.borrowed === true &&
    p.share.origin === "pool" &&
    p.share.policyUpgrade !== true &&
    isObject(p.access) &&
    p.access.kind === "subscription"
  );
}

function sameModels(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  return a.every((m, i) => m === b[i]);
}

/// Whether two checks list the same models `discover` would try first, in any order: an aggregator listing hundreds of
/// models changes some of them most days, which is no cause to probe again.
function sameModelList(a: readonly string[], b: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(b)) return false;
  const tried = (list: readonly string[]) => new Set([...new Set(list)].sort(byDecisionPriority).slice(0, DECISION_TRIED));
  const [x, y] = [tried(a), tried(b)];
  return x.size === y.size && [...x].every((m) => y.has(m));
}
