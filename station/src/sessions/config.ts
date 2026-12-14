// What the hub reads of config.json (the Rust station's config.rs `Config`, as parse_config fills it in): profiles, connects,
// and the numbers that govern turns, warm processes and archiving. Read on every use (the hub is given a function), so
// edits apply to the next decision. A profile stays config.json's object (the drivers read its access, env, model…),
// its home made absolute and what parse_config derives added: name, runtimes, models, backgroundOnMessage.
import { isAbsolute, join } from "node:path";
import { afreshThreshold } from "../../../shared/cache-policy.ts";
import { claudeVersionKey } from "../../../shared/shapes/model-key.ts";
import { contextDefaultOf, CONTEXT_RUNTIMES } from "./context-cap.ts";
import { agyBaseModel } from "../agents/agy.ts";
import { devinFusionBase, splitDevinFusion } from "../agents/devin.ts";
import { runtimeKind, runtimeLabel, type Profile as RuntimeProfile } from "../agents/runtime.ts";
import { profileRuntimes, profileService, type Runtime } from "../agents/profiles.ts";
import { baseModelKey } from "../accounts/models.ts";
import { modelKey } from "../read/usage.ts";
import type { Lang } from "../ops/i18n.ts";
import { type NoticeCode, code, render } from "../ops/notice-code.ts";

export type { Runtime };

export type ModelPolicy = "blocklist" | "allowlist";

export type PoolLocalSettings = {
  disabledModels?: string[];
  backgroundOnMessage?: boolean;
  contextDefault?: number;
  maxConcurrentSessions?: number;
};

export type PoolBounds = {
  contextMax?: number;
  sessionMax?: number;
};

export function sameWorkspaceSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const sa = new Set(a.filter((w): w is string => typeof w === "string"));
  const sb = new Set(b.filter((w): w is string => typeof w === "string"));
  return sa.size === sb.size && [...sa].every((w) => sb.has(w));
}

/// Match a receiving station's copy by its share and recipient scope. A previously known email must still match.
export function samePoolCopy(before: any, after: any): boolean {
  const prev = before?.share;
  const next = after?.share;
  return prev?.borrowed === true && prev.origin === "pool" &&
    next?.borrowed === true && next.origin === "pool" &&
    prev.id === next.id && prev.host === next.host &&
    (prev.hostWorkspace ?? undefined) === (next.hostWorkspace ?? undefined) &&
    sameWorkspaceSet(prev.workspaces, next.workspaces) &&
    before.runtime === after.runtime &&
    (!nonEmpty(prev.email) || prev.email === next.email);
}

export type Profile = RuntimeProfile & {
  /// Shown instead of the id.
  name: string;
  /// The runtimes it can run.
  runtimes: Runtime[];
  /// The service id for a non-agent service profile (`access.kind === "service"`).
  service?: string;
  /// Models it runs: those named by hand (`named`), then the rest its check found (each once, in either spelling),
  /// excluding any explicitly disabled on this profile (`disabledModels`).
  models: string[];
  /// Models named in config.json (trimmed, each once): by hand where its provider lists none, or ticked on before every
  /// model its check found ran.
  named: string[];
  /// Models explicitly disabled for this profile (omitted when none).
  disabledModels?: string[];
  /// Locally disabled models for a pool-borrowed profile in blocklist mode (never exposing upstream-disabled models).
  poolViewDisabledModels?: string[];
  /// Locally disabled models for a pool-borrowed profile in allowlist mode (blocks specific variants of an upstream-allowed base).
  poolLocalDisabledModels?: string[];
  /// Upstream upper bounds for a pool-borrowed subscription profile, precomputed for O(1) `profilesView`.
  poolBounds?: PoolBounds;
  modelPolicy?: ModelPolicy;
  allowedModels?: string[];
  /// Raw upstream allowlist preserved in original values and order for pool-borrowed profiles (`share/index.ts` `policyFingerprint`).
  upstreamAllowedModels?: string[];
  /// Catalog entries excluded by the allowlist, for the account view.
  excludedModels?: string[];
  model?: string;
  /// A message that reaches a running Claude Code turn first moves what it waits on to the background (absent: on).
  backgroundOnMessage: boolean;
  /// Whether Claude Code sessions on this profile may publish claude.ai Artifacts (absent: on).
  claudeArtifacts?: boolean;
  /// An Antigravity CLI subscription's quota: false, asked of its CLI alone, never of Google's API beside it (absent: on).
  directQuota?: boolean;
  /// An Antigravity CLI subscription's opt-in local proxy to cut stalled Google upstream streams early (absent/false: off).
  agyFastReset?: boolean;
  /// A stopped profile keeps its credentials and models but cannot be chosen for work.
  enabled?: boolean;
  /// The workspaces kept from it (home or joined): every workspace the station is in runs on it but these.
  withheld?: string[];
  /// Optional active-session concurrency cap for this profile (positive integer; absent/0: unlimited).
  maxConcurrentSessions?: number;
  /// Whether this profile is currently in new-account protection (auto-set on new subscription sign-in).
  newAccountProtection?: boolean;
  /// User-configured priority rank for API key profiles (non-negative integer, smaller = higher priority).
  priority?: number;
  /// The most context a chat on it that chose none runs with, in tokens (context-cap.ts); absent: the model's whole window.
  contextDefault?: number;
};

export function profileNamed(profiles: Profile[], asked: string): Profile {
  const id = profiles.find((p) => p.id === asked);
  if (id !== undefined) return id;
  const named = profiles.filter((p) => p.name.toLowerCase() === asked.toLowerCase());
  if (named.length > 1) throw new Error(`Several profiles are named "${asked}": pass one of ${named.map((p) => p.id).join(", ")}`);
  if (named.length === 0) throw new Error(`No profile "${asked}" on this station`);
  return named[0]!;
}

export type ConnectMode = "multi-session" | "single-session";

/// What a connect's bot is on: Slack, Feishu (src/feishu; Lark too), Comma (src/comma: Comma's Tasks), an IM server of
/// AFK-surf/group (src/group: a member of it), personal WeChat via ClawBot/iLink (src/weixin), or a Telegram bot (src/telegram).
export type ConnectKind = "slack" | "feishu" | "comma" | "group" | "weixin" | "telegram";

export type ConnectBind = {
  runtime: Runtime;
  profile?: string;
  profiles?: string[];
  model?: string;
  effort?: string;
  /// Its new conversations' run chosen by how demanding their first message is (model-tiers.ts): its runtime, model,
  /// effort and profile(s) above are `medium`'s, as a station or core from before reads them.
  auto?: AutoBind;
};

/// How demanding a new conversation's work is (model-tiers.ts).
export type Tier = "low" | "medium" | "high";
export const TIERS: readonly Tier[] = ["low", "medium", "high"];

/// A connect's automatic run as config.json keeps it: the decision model asked and each tier's run.
export type AutoBind = { decisionModel: string; tiers: Record<Tier, ConnectBind> };

export type Connect = {
  id: string;
  kind: ConnectKind;
  enabled: boolean;
  mode: ConnectMode;
  /// single-session only: whether starting on a new thread needs an @mention (multi-session: always).
  requireMention: boolean;
  slack: { botName?: string; [key: string]: unknown };
  bind: ConnectBind;
  /// A Comma connect's Workers' own run (CMFT `/v1/connect`, comma/cmft.ts): absent, they run as `bind` says, as its
  /// Routers always do.
  workerBind?: ConnectBind;
  /// The workspace it was added in, whose chats its sessions are; absent: the home one.
  workspace?: string;
  /// Whether its new conversations show in the lists (visibility.ts): absent, `show`; `hide` keeps each out of them
  /// (their 「已隐藏」 view) and `auto` asks a decision model of the first message. A Comma connect's Workers' alone.
  defaultVisibility?: DefaultVisibility;
  /// One of another station whose chats run here (connects/remote.ts), not config.json's.
  remote?: true;
};

export type DefaultVisibility = "show" | "hide" | "auto";
export const defaultVisibilityOf = (v: unknown): DefaultVisibility | undefined => (v === "hide" || v === "auto" ? v : undefined);

/// decision.rs `DecisionRule`: the completion review after all_done, and the model it asks.
export type DecisionRule = { enabled: boolean; model: string | null };

export type HubConfig = {
  dataDir: string;
  /// The home workspace's MEMORY.md and skills/, a joined workspace's in workspaces/<ws> (sessions/agent-home.ts).
  agentHome: string;
  connects: Connect[];
  profiles: Profile[];
  /// Runtimes disabled on this station (`disabledRuntimes` in config.json).
  disabledRuntimes: Runtime[];
  /// How many times a turn that ended without a state is nudged before giving up.
  maxNudges: number;
  /// Whether an agent whose turn ends with its chat untitled is asked once to name it.
  askToName: boolean;
  automaticDecisions: { completion: DecisionRule };
  /// Idle claude processes kept alive at most this long (when > 0) before they are evicted.
  warmMs: number;
  /// Maximum number of idle claude processes kept warm; any beyond this count are evicted immediately, oldest first.
  maxWarmClaude: number;
  /// Chats idle this long, and done (auto archive), are archived by the station; 0: never.
  autoArchiveMs: number;
  /// How many conversations of each workspace, the most lately active, the auto archive leaves in the lists however long
  /// they idle (store.ts `recentConversations`), so that it never thins a list below this many; 0: none.
  autoArchiveKeep: number;
  /// Sessions heard only in Slack idle this long are archived even when stopped at a block for someone (nobody sees
  /// those in the station's lists); 0: never.
  slackArchiveMs: number;
  /// Only chats the archive review recommended are archived on their own (none while the review is off); Slack sessions
  /// stopped at a block go after slackArchiveMs all the same.
  autoArchiveReviewed: boolean;
  /// Sessions archived this long keep only the files sent in their chat, their history and transcripts: the rest of
  /// their workspace is removed (cold.ts `expire`); 0: never.
  archivedWorkspaceMs: number;
  /// A message or notice to an agent whose prompt cache is over starts it afresh when its estimated reread cost reaches
  /// the threshold, unless its chat chose otherwise (routes/context.ts).
  afreshWhenCold: boolean;
  /// Estimated USD to reread a cold cache at which the station defaults to starting afresh.
  afreshAbove: number;
  /// An Antigravity CLI chat's cache is taken to be over an hour after its last call (cache-policy.ts `AGY_CACHE_MS`);
  /// off, its cache is never taken to be over (Gemini says nothing of it).
  agyColdAfterHour: boolean;
  /// After a restart that was no update's (a crash, the machine restarted), a turn it cut off is taken up again at once
  /// rather than left for a person, once: one cut off again on that way is left for them (hub.ts `recover`,
  /// routes/context.ts). Off unless set.
  resumeAfterCrash: boolean;
  /// Automatically start afresh on the next idle turn once compactions reach this count; 0 disables it (routes/context.ts).
  afreshAfterCompactions: number;
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const under = (dataDir: string, path: string) => (isAbsolute(path) ? path : join(dataDir, path));

/// A profile on the machine's login as it was named before (「b@x.com（本机）」, "Local Codex"), without the "this machine"
/// it was said with: read from another machine, that was the other machine.
const machineName = (name: string | undefined) => name?.replace(/（本机）$| \(local\)$/, "").replace(/^本机 |^Local /, "");

/// config.json (parsed) as the hub reads it: parse_config's defaults and derivations, without its checks (the config
/// module refuses a config that does not pass them before anything reads it). `found`: the models a profile's last check
/// found (accounts/index.ts), which it runs besides those config.json names; none for one that runs no runtime (a
/// provider of the automatic decisions alone: its models are not chat models). `allowed`: the models that check lets
/// config.json name (`found` and opt-in ones such as Devin Fusion combinations, accounts/index.ts `allowedModels`).
/// A connect's `bind` (or a Comma connect's `workerBind`) as config.json has it: its runtime (Claude if none), model,
/// effort and the profile(s) its sessions keep to.
function connectBindOf(bind: any, withAuto = true): ConnectBind {
  const bindProfiles: string[] = Array.isArray(bind.profiles)
    ? [...new Set<string>(bind.profiles.filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "").map((x: string) => x.trim()))]
    : [];
  const singleProfile = nonEmpty(bind.profile) ?? (bindProfiles.length === 1 ? bindProfiles[0] : undefined);
  return {
    runtime: runtimeKind(bind.runtime) ?? "claude",
    profile: singleProfile,
    ...(bindProfiles.length > 0 ? { profiles: bindProfiles } : singleProfile !== undefined ? { profiles: [singleProfile] } : {}),
    model: nonEmpty(bind.model),
    effort: nonEmpty(bind.effort),
    ...(withAuto ? autoBindOf(bind.auto) : {}),
  };
}

/// `bind.auto` as config.json has it: none unless it names its decision model and every tier's run.
function autoBindOf(auto: any): { auto?: AutoBind } {
  if (auto === null || typeof auto !== "object" || Array.isArray(auto)) return {};
  const decisionModel = nonEmpty(auto.decisionModel);
  const tiers = auto.tiers;
  if (decisionModel === undefined || tiers === null || typeof tiers !== "object") return {};
  const out = {} as Record<Tier, ConnectBind>;
  for (const tier of TIERS) {
    const t = tiers[tier];
    if (t === null || typeof t !== "object" || Array.isArray(t) || runtimeKind(t.runtime) === undefined) return {};
    out[tier] = connectBindOf(t, false);
  }
  return { auto: { decisionModel, tiers: out } };
}

export function hubConfig(
  raw: any,
  dataDir: string,
  found: (id: string) => readonly string[] | null = () => null,
  allowed: (id: string) => readonly string[] | null = found,
): HubConfig {
  const disabledRuntimes: Runtime[] = Array.isArray(raw?.disabledRuntimes)
    ? [...new Set<Runtime>(raw.disabledRuntimes.map((r: unknown) => runtimeKind(r)).filter((r: Runtime | undefined): r is Runtime => r !== undefined))]
    : [];
  const disabledSet = new Set<Runtime>(disabledRuntimes);
  const profiles: Profile[] = (Array.isArray(raw?.profiles) ? raw.profiles : []).map((p: any): Profile => {
    const seen = new Set<string>();
    const models: string[] = (Array.isArray(p.models) ? p.models : [])
      .map((m: unknown) => String(m).trim())
      .filter((m: string) => m !== "" && !seen.has(m) && (seen.add(m), true));
    const base: RuntimeProfile = { ...p, home: under(dataDir, String(p.home ?? "")) };
    delete (base as any).maxConcurrentSessions;
    delete (base as any).priority;
    delete (base as any).disabledModels;
    delete (base as any).contextDefault;
    const isPoolBorrowed =
      p.share !== null &&
      typeof p.share === "object" &&
      p.share.borrowed === true &&
      p.share.origin === "pool";
    const isPoolSub =
      isPoolBorrowed &&
      p.share.policyUpgrade !== true &&
      p.access !== null &&
      typeof p.access === "object" &&
      p.access.kind === "subscription";
    const poolLocal: PoolLocalSettings | null =
      isPoolSub && p.share.poolLocal !== null && typeof p.share.poolLocal === "object" && !Array.isArray(p.share.poolLocal)
        ? p.share.poolLocal
        : null;
    const upstreamContextDefault = contextDefaultOf(p.contextDefault);
    const localContextDefault = poolLocal !== null ? contextDefaultOf(poolLocal.contextDefault) : null;
    const contextDefault =
      upstreamContextDefault !== null && localContextDefault !== null
        ? Math.min(upstreamContextDefault, localContextDefault)
        : (localContextDefault ?? upstreamContextDefault);
    const upstreamMaxSessions =
      typeof p.maxConcurrentSessions === "number" && Number.isInteger(p.maxConcurrentSessions) && p.maxConcurrentSessions > 0
        ? p.maxConcurrentSessions
        : undefined;
    const localMaxSessions =
      poolLocal !== null &&
      typeof poolLocal.maxConcurrentSessions === "number" &&
      Number.isInteger(poolLocal.maxConcurrentSessions) &&
      poolLocal.maxConcurrentSessions > 0
        ? poolLocal.maxConcurrentSessions
        : undefined;
    const maxConcurrentSessions =
      upstreamMaxSessions !== undefined && localMaxSessions !== undefined
        ? Math.min(upstreamMaxSessions, localMaxSessions)
        : (localMaxSessions ?? upstreamMaxSessions);
    const priority =
      typeof p.priority === "number" && Number.isInteger(p.priority) && p.priority >= 0
        ? p.priority
        : undefined;
    const allRuntimes = profileRuntimes(base);
    const runtimes = allRuntimes.filter((r) => !disabledSet.has(r));
    const service = profileService(base);
    if (allRuntimes[0] === undefined) delete base.runtime;
    const listed = allRuntimes.length > 0 ? found(String(p.id)) : null;
    // A subscription's check lists what its account's tier runs now (Free or Pro), and a closed-catalog agy-only
    // profile's check (e.g. Google Vertex AI via `agy acp`) lists the exact models available to that credential:
    // a model config.json names that the check omits is left out, or the pool picks the account for it and its start
    // fails. Only a check that listed models says so: other API keys' or gateways' lists, or none yet (not checked,
    // or the check failed), say nothing of what they leave out, so those still run every model named.
    const closedCatalog =
      (p.access !== null && typeof p.access === "object" && p.access.kind === "subscription") ||
      (allRuntimes.length === 1 && allRuntimes[0] === "agy");
    const isAcp = allRuntimes.includes("acp");
    const allowlist = p.modelPolicy === "allowlist";
    const localRawDisabled: string[] =
      poolLocal !== null && Array.isArray(poolLocal.disabledModels)
        ? poolLocal.disabledModels.filter((m: unknown): m is string => typeof m === "string" && m.trim() !== "").map((m: string) => m.trim())
        : [];
    const upstreamAllowedModels = allowlist && Array.isArray(p.allowedModels)
      ? p.allowedModels.filter((m: unknown): m is string => typeof m === "string" && m.trim() !== "" && m.trim().length <= 200)
      : [];
    const rawUpstreamAllowed = allowlist && isPoolBorrowed ? (Array.isArray(p.allowedModels) ? [...p.allowedModels] : []) : undefined;
    const upstreamExactAllow = new Set<string>(upstreamAllowedModels.map(concreteModelKey));
    const localDisabledExact = new Set<string>(localRawDisabled.map(concreteModelKey));
    const allowedModels =
      allowlist && poolLocal !== null
        ? upstreamAllowedModels.filter((m: string) => !concreteModelKeys(allRuntimes, m).some((k) => localDisabledExact.has(k)))
        : upstreamAllowedModels;
    const exactAllow = new Set<string>(allowedModels.map(concreteModelKey));
    const keyOf = (m: string) => (allowlist ? concreteModelKey(m) : isAcp ? m : modelKey(m));
    const baseKeyOf = (m: string) => (isAcp ? m : baseModelKey(m));
    const isAgy = allRuntimes.includes("agy");
    const isDevin = allRuntimes.includes("devin");
    const allowedList = allowed(String(p.id));
    const offeredSource = closedCatalog && listed !== null && listed.length > 0 ? (allowedList ?? listed) : null;
    const offered = offeredSource !== null ? new Set(offeredSource.map(baseKeyOf)) : null;
    const offeredAgyBases = isAgy && offeredSource !== null ? new Set(offeredSource.map((m) => baseModelKey(agyBaseModel(m).model))) : null;
    const isOffered = (m: string): boolean => {
      if (offered === null) return true;
      if (offered.has(baseKeyOf(m))) return true;
      if (offeredAgyBases !== null && offeredAgyBases.has(baseModelKey(agyBaseModel(m).model))) return true;
      return false;
    };
    const named = offered === null ? models : models.filter(isOffered);
    const allOffered = new Map<string, string>();
    for (const m of named) {
      const k = keyOf(m);
      if (m !== "" && !allOffered.has(k)) allOffered.set(k, m);
    }
    if (allRuntimes.length > 0) {
      for (const m of listed ?? []) {
        const k = keyOf(m);
        if (m !== "" && !allOffered.has(k)) allOffered.set(k, m);
      }
    }
    // Everything this profile can offer (including allowedModels such as Devin Fusion pairs, plus agy base variants)
    // so disabling a Fusion combination or agy tier variant not listed in check.models is kept rather than dropped.
    const disableable = new Map<string, string>(allOffered);
    if (allRuntimes.length > 0) {
      for (const m of allowedList ?? []) {
        const k = keyOf(m);
        if (m !== "" && !disableable.has(k)) disableable.set(k, m);
      }
    }
    const disableableBases = new Set<string>();
    const disableableAgyBases = new Set<string>();
    for (const m of disableable.values()) {
      disableableBases.add(baseKeyOf(m));
      if (isAgy) disableableAgyBases.add(baseModelKey(agyBaseModel(m).model));
    }
    const resolveDisabled = (m: string): string | null => {
      if (disableable.size === 0) return m;
      const k = keyOf(m);
      const exact = disableable.get(k);
      if (exact !== undefined) return exact;
      if (!isAcp && k.includes("[") && disableableBases.has(baseModelKey(m))) return m;
      if (isDevin) {
        const split = splitDevinFusion(m);
        if (split !== null) {
          const base = `fusion-${split.lead}-sidekick-${split.side}`;
          const baseHit = disableable.get(modelKey(base));
          if (baseHit !== undefined) return split.effort !== undefined ? m : baseHit;
          if (disableable.has(modelKey(split.lead))) return m;
        }
      }
      if (isAgy) {
        const agy = agyBaseModel(m);
        if (disableableAgyBases.has(baseModelKey(agy.model))) return m;
      }
      return null;
    };
    const isDisabledBySet = (m: string, set: Set<string>): boolean => {
      if (isAcp) return set.has(m);
      const k = modelKey(m);
      if (set.has(k)) return true;
      if (k.includes("[") && set.has(baseModelKey(m))) return true;
      if (isAgy) {
        const agy = agyBaseModel(m);
        if (agy.effort !== undefined && set.has(modelKey(agy.model))) return true;
      }
      return false;
    };
    const upstreamDisabledSeen = new Set<string>();
    const upstreamDisabledModels: string[] = [];
    for (const rawEntry of !allowlist && Array.isArray(p.disabledModels) ? p.disabledModels : []) {
      const m = String(rawEntry).trim();
      if (m === "") continue;
      const resolved = resolveDisabled(m);
      if (resolved === null) continue;
      const k = isAcp ? resolved : modelKey(resolved);
      if (!upstreamDisabledSeen.has(k)) {
        upstreamDisabledSeen.add(k);
        upstreamDisabledModels.push(resolved);
      }
    }
    const localDisabledSeen = new Set<string>();
    const localDisabledModels: string[] = [];
    if (!allowlist && poolLocal !== null) {
      for (const m of localRawDisabled) {
        const resolved = resolveDisabled(m);
        if (resolved === null) continue;
        if (isDisabledBySet(resolved, upstreamDisabledSeen)) continue;
        const k = isAcp ? resolved : modelKey(resolved);
        if (!localDisabledSeen.has(k)) {
          localDisabledSeen.add(k);
          localDisabledModels.push(resolved);
        }
      }
    }
    const disabledSeen = new Set<string>([...upstreamDisabledSeen, ...localDisabledSeen]);
    const disabledModels: string[] = [...upstreamDisabledModels, ...localDisabledModels];
    const isUpstreamDisabledEntry = (m: string): boolean => {
      if (allowlist) return !concreteModelKeys(allRuntimes, m).some((k) => upstreamExactAllow.has(k));
      return isDisabledBySet(m, upstreamDisabledSeen);
    };
    const isDisabledEntry = (m: string): boolean => {
      if (allowlist) {
        const keys = concreteModelKeys(allRuntimes, m);
        if (poolLocal !== null && keys.some((k) => localDisabledExact.has(k))) return true;
        return !keys.some((k) => exactAllow.has(k));
      }
      return isDisabledBySet(m, disabledSeen);
    };
    // Its own default too: a session started without a model would otherwise ask the tier or a disabled model for it.
    const model = nonEmpty(p.model);
    const ownModel =
      model !== undefined && (!isOffered(model) || isDisabledEntry(model))
        ? undefined
        : model;
    const runs: string[] = [];
    const excludedModels: string[] = [];
    for (const m of allOffered.values()) {
      if (isPoolBorrowed && isUpstreamDisabledEntry(m)) continue;
      if (!isDisabledEntry(m)) runs.push(m);
      else if (allowlist) excludedModels.push(m);
    }
    const visibleNamed = isPoolBorrowed ? named.filter((m) => !isUpstreamDisabledEntry(m)) : named;
    const backgroundOnMessage =
      poolLocal !== null && typeof poolLocal.backgroundOnMessage === "boolean"
        ? poolLocal.backgroundOnMessage
        : p.backgroundOnMessage !== false;
    const poolBounds: PoolBounds | undefined = isPoolSub
      ? {
          ...(allRuntimes.some((r) => CONTEXT_RUNTIMES.includes(r)) && upstreamContextDefault !== null ? { contextMax: upstreamContextDefault } : {}),
          ...(upstreamMaxSessions !== undefined ? { sessionMax: upstreamMaxSessions } : {}),
        }
      : undefined;
    return {
      ...base,
      id: p.id,
      name: (p.machine === true ? machineName(str(p.name)) : str(p.name))?.trim() || p.id,
      ...(allRuntimes[0] !== undefined ? { runtime: allRuntimes[0] } : {}),
      ...(service !== undefined ? { service } : {}),
      runtimes,
      models: runs,
      named: visibleNamed,
      ...(disabledModels.length > 0 ? { disabledModels } : {}),
      ...(isPoolBorrowed && !allowlist ? { poolViewDisabledModels: localDisabledModels } : {}),
      ...(allowlist && poolLocal !== null && localRawDisabled.length > 0 ? { poolLocalDisabledModels: localRawDisabled } : {}),
      ...(poolBounds !== undefined ? { poolBounds } : {}),
      ...(allowlist ? { modelPolicy: "allowlist", allowedModels, excludedModels, ...(rawUpstreamAllowed !== undefined ? { upstreamAllowedModels: rawUpstreamAllowed } : {}) } : {}),
      model: allowlist ? (runs.length > 0 ? ownModel ?? runs[0] : undefined) : ownModel,
      backgroundOnMessage,
      claudeArtifacts: !(isPoolBorrowed && allRuntimes.includes("claude")) && p.claudeArtifacts !== false,
      enabled: p.enabled !== false,
      ...(Array.isArray(p.withheld) ? { withheld: p.withheld.filter((w: unknown): w is string => typeof w === "string" && w !== "") } : {}),
      ...(maxConcurrentSessions !== undefined ? { maxConcurrentSessions } : {}),
      ...(p.newAccountProtection === true && maxConcurrentSessions !== undefined ? { newAccountProtection: true } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(contextDefault !== null ? { contextDefault } : {}),
    };
  });
  const connects: Connect[] = (Array.isArray(raw?.connects) ? raw.connects : []).map((c: any): Connect => {
    const mode: ConnectMode = c.mode === "single-session" ? "single-session" : "multi-session";
    const kind: ConnectKind = c.kind === "feishu" || c.kind === "comma" || c.kind === "group" || c.kind === "weixin" || c.kind === "telegram" ? c.kind : "slack";
    const workerBind = kind === "comma" && c.workerBind !== null && typeof c.workerBind === "object" ? connectBindOf(c.workerBind) : undefined;
    return {
      id: c.id,
      kind,
      enabled: c.enabled !== false,
      mode,
      requireMention: mode === "multi-session" ? true : c.requireMention !== false,
      slack: { ...(c.slack ?? {}), botName: nonEmpty(c.slack?.botName) },
      bind: connectBindOf(c.bind ?? {}),
      ...(workerBind !== undefined ? { workerBind } : {}),
      ...(nonEmpty(c.workspace) !== undefined ? { workspace: nonEmpty(c.workspace) } : {}),
      ...(defaultVisibilityOf(c.defaultVisibility) !== undefined ? { defaultVisibility: defaultVisibilityOf(c.defaultVisibility) } : {}),
    };
  });
  const completion = raw?.automaticDecisions?.completion ?? {};
  return {
    dataDir,
    agentHome: under(dataDir, str(raw?.agentHome) ?? "agent"),
    connects,
    profiles,
    disabledRuntimes,
    maxNudges: typeof raw?.maxNudges === "number" ? raw.maxNudges : 2,
    askToName: raw?.askToName !== false,
    automaticDecisions: { completion: { enabled: completion.enabled === true, model: str(completion.model) ?? null } },
    warmMs: Math.trunc((typeof raw?.warmMinutes === "number" ? raw.warmMinutes : 30) * 60_000),
    maxWarmClaude: typeof raw?.maxWarmClaude === "number" ? raw.maxWarmClaude : 4,
    autoArchiveMs: Math.trunc(Math.max(0, typeof raw?.autoArchiveDays === "number" ? raw.autoArchiveDays : 1) * 86_400_000),
    autoArchiveKeep: typeof raw?.autoArchiveKeep === "number" && Number.isFinite(raw.autoArchiveKeep) ? Math.max(0, Math.trunc(raw.autoArchiveKeep)) : 20,
    slackArchiveMs: Math.trunc(Math.max(0, typeof raw?.slackArchiveDays === "number" ? raw.slackArchiveDays : 3) * 86_400_000),
    autoArchiveReviewed: raw?.autoArchiveReviewed === true,
    archivedWorkspaceMs: Math.trunc(Math.max(0, typeof raw?.archivedWorkspaceDays === "number" ? raw.archivedWorkspaceDays : 7) * 86_400_000),
    afreshWhenCold: raw?.afreshWhenCold === true,
    afreshAbove: afreshThreshold(raw?.afreshAbove),
    agyColdAfterHour: raw?.agyColdAfterHour === true,
    resumeAfterCrash: raw?.resumeAfterCrash === true,
    afreshAfterCompactions: typeof raw?.afreshAfterCompactions === "number" && Number.isInteger(raw.afreshAfterCompactions) && raw.afreshAfterCompactions >= 0 && raw.afreshAfterCompactions <= 2147483647 ? raw.afreshAfterCompactions : 0,
  };
}

/// Whether `profile` has explicitly disabled every model it can run (so even a no-model default cannot run on it).
export const allModelsDisabled = (profile: Profile): boolean =>
  profile.models.length === 0 && (profile.modelPolicy === "allowlist" ||
    (profile.model === undefined && (profile.disabledModels?.length ?? 0) > 0));

export const concreteModelKey = (model: string): string => model.trim().toLowerCase();

function concreteModelKeys(runtimes: readonly Runtime[], model: string): string[] {
  const exact = concreteModelKey(model);
  if (runtimes.includes("acp")) return [exact];
  const base = exact.endsWith("[1m]") ? exact.slice(0, -4) : exact;
  const keys = [exact, base];
  if (runtimes.includes("agy")) keys.push(agyBaseModel(base).model);
  if (runtimes.includes("devin")) keys.push(devinFusionBase(base).model);
  return keys;
}

/// Whether `model` is explicitly disabled on `profile` (in any spelling, including context variants of a disabled base
/// and Antigravity effort variants of a disabled base model).
export function modelDisabled(profile: Profile, model: string): boolean {
  if (profile.modelPolicy === "allowlist") {
    const keys = concreteModelKeys(profile.runtimes, model);
    if ((profile.poolLocalDisabledModels ?? []).some((d) => keys.includes(concreteModelKey(d)))) return true;
    return !(profile.allowedModels ?? []).some((allowed) => keys.includes(concreteModelKey(allowed)));
  }
  const disabled = profile.disabledModels;
  if (!disabled || disabled.length === 0) return false;
  if (profile.runtime === "acp" || (profile.runtimes.length === 1 && profile.runtimes[0] === "acp")) {
    return disabled.some((d) => d === model);
  }
  if (disabled.some((d) => sameModel(d, model))) return true;
  const k = modelKey(model);
  if (k.includes("[")) {
    const base = baseModelKey(model);
    if (disabled.some((d) => sameModel(d, base))) return true;
  }
  if (profile.runtimes.includes("agy")) {
    const agy = agyBaseModel(model);
    if (agy.effort !== undefined && disabled.some((d) => sameModel(d, agy.model))) return true;
  }
  if (profile.runtimes.includes("devin")) {
    const split = splitDevinFusion(model);
    if (split !== null) {
      const base = `fusion-${split.lead}-sidekick-${split.side}`;
      if (disabled.some((d) => sameModel(d, base) || sameModel(devinFusionBase(d).model, base))) return true;
    }
  }
  return false;
}

/// Whether `profile` explicitly refuses `model` via `disabledModels` (either `model` itself is disabled, or no model
/// was chosen and every model on `profile` is disabled).
export function refusesModel(profile: Profile, model: string | null | undefined): boolean {
  if (model === null || model === undefined || model === "") return allModelsDisabled(profile);
  return modelDisabled(profile, model);
}

/// Its own spelling of a model it runs, however the model is spelled (gpt-6-astra here may be
/// openai/gpt-6-astra there).
export function spelling(profile: Profile, model: string): string | null {
  if (profile.modelPolicy === "allowlist") {
    const exact = concreteModelKey(model);
    const same = profile.models.find((m) => concreteModelKey(m) === exact && !modelDisabled(profile, m));
    if (same !== undefined) return same;
    const variants = concreteModelKeys(profile.runtimes, model);
    if (!modelDisabled(profile, model) && profile.models.some((m) => variants.includes(concreteModelKey(m)))) return model.trim();
    if (exact.includes("/")) return null;
    // Provider-free spelling may normalize Claude's version dots. Keep any other qualifier intact.
    const bare = claudeVersionKey(exact);
    const aliases = profile.models.filter((m) =>
      claudeVersionKey(concreteModelKey(m).split("/").at(-1)!) === bare && !modelDisabled(profile, m),
    );
    return aliases.length === 1 ? aliases[0]! : null;
  }
  if (modelDisabled(profile, model)) return null;
  if (profile.runtime === "acp" || (profile.runtimes.length === 1 && profile.runtimes[0] === "acp")) {
    return profile.models.find((m) => m === model) ?? null;
  }
  const direct = profile.models.find((m) => m === model) ?? profile.models.find((m) => sameModel(m, model));
  if (direct !== undefined) return direct;
  if (profile.runtimes.includes("agy")) {
    const base = agyBaseModel(model).model;
    return profile.models.find((m) => m === base || sameModel(m, base) || agyBaseModel(m).model === base) ?? null;
  }
  if (profile.runtimes.includes("devin")) {
    const split = splitDevinFusion(model);
    if (split !== null) {
      const base = `fusion-${split.lead}-sidekick-${split.side}`;
      const match = profile.models.find((m) => m === base || sameModel(m, base) || devinFusionBase(m).model === base);
      if (match !== undefined) return base;
      if (profile.models.some((m) => m === split.lead || sameModel(m, split.lead))) return base;
    }
  }
  return null;
}

/// Whether it runs a model, in any spelling.
export const runs = (profile: Profile, model: string): boolean => spelling(profile, model) !== null;

/// shapes model.rs `same`: two spellings are one model.
export const sameModel = (a: string, b: string): boolean => a === b || modelKey(a) === modelKey(b);

/// Borrowed profiles follow their host's workspace list. The owner of a profile may withhold it in any workspace,
/// including home (a null workspace denotes home).
export const allowedIn = (profile: Profile, ws: string | null, home: string | null): boolean => {
  const at = ws ?? home;
  if (profile.runtime === "acp" && at !== null && (home === null || at !== home)) return false;
  const share = profile.share as { borrowed?: unknown; workspaces?: unknown } | undefined;
  if (share?.borrowed === true) return at === null || !Array.isArray(share.workspaces) || share.workspaces.includes(at);
  return at === null || !(profile.withheld ?? []).includes(at);
};

/// Why no profile of `runtime` among `all` (those of the station that run it) serves a workspace's chats, said for
/// what to do: enable one if all are disabled; ask the host to share again if every enabled profile is a borrowed
/// copy whose host does not serve this workspace; otherwise ask an admin to allow a profile here.
export const noProfileHere = (lang: Lang, runtime: Runtime, all: Profile[]): string => render(noProfileHereCode(runtime, all), lang);

/// `noProfileHere` as the code it says: the same choice of key and words, so `render` of it is that text.
export function noProfileHereCode(runtime: Runtime, all: Profile[]): NoticeCode {
  const on = all.filter((p) => p.enabled !== false);
  if (all.length > 0 && on.length === 0) return code("station.session.allProfilesDisabled", { runtime: runtimeLabel(runtime) });
  const lent = on.length > 0 && on.every((p) => (p.share as { borrowed?: unknown } | undefined)?.borrowed === true);
  return lent
    ? code("station.session.noProfileLent", { runtime: runtimeLabel(runtime), profiles: on.map((p) => p.name).join(", ") })
    : code("station.session.noProfileHere", { runtime: runtimeLabel(runtime) });
}

/// The profiles a connect's sessions can run on: every profile of its runtime allowed in its workspace.
export const profilesFor = (config: HubConfig, connect: Connect, home: string | null = null): Profile[] =>
  config.profiles.filter((p) => p.enabled !== false && p.runtimes.includes(connect.bind.runtime) && allowedIn(p, connect.workspace ?? null, home));

export const runtimeName = (r: Runtime) => r;
export const runtimeNamed = (name: string): Runtime | null => runtimeKind(name) ?? null;
/// How people call a runtime.
export const runtimeTitle = (r: Runtime) => runtimeLabel(r);
