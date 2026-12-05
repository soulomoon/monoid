// What the hub reads of config.json (the Rust station's config.rs `Config`, as parse_config fills it in): profiles, connects,
// and the numbers that govern turns, warm processes and archiving. Read on every use (the hub is given a function), so
// edits apply to the next decision. A profile stays config.json's object (the drivers read its access, env, model…),
// its home made absolute and what parse_config derives added: name, runtimes, models, backgroundOnMessage.
import { isAbsolute, join } from "node:path";
import { afreshThreshold } from "../../../client/core-ts/src/cache-policy.ts";
import { agyBaseModel } from "../agents/agy.ts";
import { devinFusionBase, splitDevinFusion } from "../agents/devin.ts";
import { runtimeKind, runtimeLabel, type Profile as RuntimeProfile } from "../agents/runtime.ts";
import { profileRuntimes, profileService, type Runtime } from "../agents/profiles.ts";
import { baseModelKey } from "../accounts/models.ts";
import { modelKey } from "../read/usage.ts";
import { tr, type Lang } from "../ops/i18n.ts";

export type { Runtime };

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
  model?: string;
  /// A message that reaches a running Claude Code turn first moves what it waits on to the background (absent: on).
  backgroundOnMessage: boolean;
  /// Whether Claude Code sessions on this profile may publish claude.ai Artifacts (absent: on).
  claudeArtifacts?: boolean;
  /// An Antigravity CLI subscription's quota: false, asked of its CLI alone, never of Google's API beside it (absent: on).
  directQuota?: boolean;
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
};

export type ConnectMode = "multi-session" | "single-session";

/// What a connect's bot is on: Slack, Feishu (src/feishu; Lark too), Comma (src/comma: Comma's Tasks), or an IM server of
/// AFK-surf/group (src/group: a member of it).
export type ConnectKind = "slack" | "feishu" | "comma" | "group";

export type ConnectBind = { runtime: Runtime; profile?: string; profiles?: string[]; model?: string; effort?: string };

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
  /// One of another station whose chats run here (connects/remote.ts), not config.json's.
  remote?: true;
};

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
function connectBindOf(bind: any): ConnectBind {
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
  };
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
    const maxConcurrentSessions =
      typeof p.maxConcurrentSessions === "number" && Number.isInteger(p.maxConcurrentSessions) && p.maxConcurrentSessions > 0
        ? p.maxConcurrentSessions
        : undefined;
    const priority =
      typeof p.priority === "number" && Number.isInteger(p.priority) && p.priority >= 0
        ? p.priority
        : undefined;
    const allRuntimes = profileRuntimes(base);
    const runtimes = allRuntimes.filter((r) => !disabledSet.has(r));
    const service = profileService(base);
    if (allRuntimes[0] === undefined) delete base.runtime;
    const listed = allRuntimes.length > 0 ? found(String(p.id)) : null;
    // A subscription's check lists what its account's tier runs now (Free or Pro): a model config.json names that the
    // tier does not run (named before a downgrade) is left out, or the pool picks the account for it and its start
    // fails. Only a check that listed models says so: an API key's or gateway's list, or none yet (not checked, or the
    // check failed), says nothing of what it leaves out, so those still run every model named.
    const subscription = p.access !== null && typeof p.access === "object" && p.access.kind === "subscription";
    const allowedList = allowed(String(p.id));
    const offered =
      subscription && listed !== null && listed.length > 0 ? new Set((allowedList ?? listed).map(baseModelKey)) : null;
    const named = offered === null ? models : models.filter((m) => offered.has(baseModelKey(m)));
    const allOffered = new Map<string, string>();
    for (const m of named) {
      const k = modelKey(m);
      if (m !== "" && !allOffered.has(k)) allOffered.set(k, m);
    }
    if (allRuntimes.length > 0) {
      for (const m of listed ?? []) {
        const k = modelKey(m);
        if (m !== "" && !allOffered.has(k)) allOffered.set(k, m);
      }
    }
    // Everything this profile can offer (including allowedModels such as Devin Fusion pairs, plus agy base variants)
    // so disabling a Fusion combination or agy tier variant not listed in check.models is kept rather than dropped.
    const disableable = new Map<string, string>(allOffered);
    if (allRuntimes.length > 0) {
      for (const m of allowedList ?? []) {
        const k = modelKey(m);
        if (m !== "" && !disableable.has(k)) disableable.set(k, m);
      }
    }
    const disableableBases = new Set<string>();
    const disableableAgyBases = new Set<string>();
    const isAgy = allRuntimes.includes("agy");
    const isDevin = allRuntimes.includes("devin");
    for (const m of disableable.values()) {
      disableableBases.add(baseModelKey(m));
      if (isAgy) disableableAgyBases.add(baseModelKey(agyBaseModel(m).model));
    }
    const resolveDisabled = (m: string): string | null => {
      if (disableable.size === 0) return m;
      const k = modelKey(m);
      const exact = disableable.get(k);
      if (exact !== undefined) return exact;
      if (k.includes("[") && disableableBases.has(baseModelKey(m))) return m;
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
    const disabledSeen = new Set<string>();
    const disabledModels: string[] = [];
    for (const rawEntry of Array.isArray(p.disabledModels) ? p.disabledModels : []) {
      const m = String(rawEntry).trim();
      if (m === "") continue;
      const resolved = resolveDisabled(m);
      if (resolved === null) continue;
      const k = modelKey(resolved);
      if (!disabledSeen.has(k)) {
        disabledSeen.add(k);
        disabledModels.push(resolved);
      }
    }
    const isDisabledEntry = (m: string): boolean => {
      const k = modelKey(m);
      if (disabledSeen.has(k)) return true;
      if (k.includes("[") && disabledSeen.has(baseModelKey(m))) return true;
      if (isAgy) {
        const agy = agyBaseModel(m);
        if (agy.effort !== undefined && disabledSeen.has(modelKey(agy.model))) return true;
      }
      return false;
    };
    // Its own default too: a session started without a model would otherwise ask the tier or a disabled model for it.
    const model = nonEmpty(p.model);
    const ownModel =
      model !== undefined && ((offered !== null && !offered.has(baseModelKey(model))) || isDisabledEntry(model))
        ? undefined
        : model;
    const runs: string[] = [];
    for (const [, m] of allOffered) {
      if (!isDisabledEntry(m)) runs.push(m);
    }
    return {
      ...base,
      id: p.id,
      name: (p.machine === true ? machineName(str(p.name)) : str(p.name))?.trim() || p.id,
      ...(allRuntimes[0] !== undefined ? { runtime: allRuntimes[0] } : {}),
      ...(service !== undefined ? { service } : {}),
      runtimes,
      models: runs,
      named,
      ...(disabledModels.length > 0 ? { disabledModels } : {}),
      model: ownModel,
      backgroundOnMessage: p.backgroundOnMessage !== false,
      claudeArtifacts: p.claudeArtifacts !== false,
      enabled: p.enabled !== false,
      ...(Array.isArray(p.withheld) ? { withheld: p.withheld.filter((w: unknown): w is string => typeof w === "string" && w !== "") } : {}),
      ...(maxConcurrentSessions !== undefined ? { maxConcurrentSessions } : {}),
      ...(p.newAccountProtection === true && maxConcurrentSessions !== undefined ? { newAccountProtection: true } : {}),
      ...(priority !== undefined ? { priority } : {}),
    };
  });
  const connects: Connect[] = (Array.isArray(raw?.connects) ? raw.connects : []).map((c: any): Connect => {
    const mode: ConnectMode = c.mode === "single-session" ? "single-session" : "multi-session";
    const kind: ConnectKind = c.kind === "feishu" || c.kind === "comma" || c.kind === "group" ? c.kind : "slack";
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
  };
}

/// Whether `profile` has explicitly disabled every model it can run (so even a no-model default cannot run on it).
export const allModelsDisabled = (profile: Profile): boolean =>
  profile.models.length === 0 && profile.model === undefined && (profile.disabledModels?.length ?? 0) > 0;

/// Whether `model` is explicitly disabled on `profile` (in any spelling, including context variants of a disabled base
/// and Antigravity effort variants of a disabled base model).
export function modelDisabled(profile: Profile, model: string): boolean {
  const disabled = profile.disabledModels;
  if (!disabled || disabled.length === 0) return false;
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
  if (modelDisabled(profile, model)) return null;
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
  const share = profile.share as { borrowed?: unknown; workspaces?: unknown } | undefined;
  if (share?.borrowed === true) return at === null || !Array.isArray(share.workspaces) || share.workspaces.includes(at);
  return at === null || !(profile.withheld ?? []).includes(at);
};

/// Why no profile of `runtime` among `all` (those of the station that run it) serves a workspace's chats, said for
/// what to do: each one on (`enabled`) a copy another station lends (share/index.ts), which serves only the workspaces
/// its host is in, so no admin here can allow it; else one withheld from the workspace, for an admin to allow.
export function noProfileHere(lang: Lang, runtime: Runtime, all: Profile[]): string {
  const on = all.filter((p) => p.enabled !== false);
  const lent = on.length > 0 && on.every((p) => (p.share as { borrowed?: unknown } | undefined)?.borrowed === true);
  return lent
    ? tr(lang, "station.session.noProfileLent", { runtime: runtimeLabel(runtime), profiles: on.map((p) => p.name).join(", ") })
    : tr(lang, "station.session.noProfileHere", { runtime: runtimeLabel(runtime) });
}

/// The profiles a connect's sessions can run on: every profile of its runtime allowed in its workspace.
export const profilesFor = (config: HubConfig, connect: Connect, home: string | null = null): Profile[] =>
  config.profiles.filter((p) => p.enabled !== false && p.runtimes.includes(connect.bind.runtime) && allowedIn(p, connect.workspace ?? null, home));

export const runtimeName = (r: Runtime) => r;
export const runtimeNamed = (name: string): Runtime | null => runtimeKind(name) ?? null;
/// How people call a runtime.
export const runtimeTitle = (r: Runtime) => runtimeLabel(r);
