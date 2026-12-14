// What this station shares with the other stations of its workspaces, and what it uses of theirs
//. It is between the stations only (the station transport, `share.*`, jobs/remote.ts hands
// them here); still.fail cloud says nothing of it beyond which stations are in each workspace.
//
// - Which stations a share is for: a profile, those of every workspace this station is in
//   that it serves (all but those it is withheld from); a skill, those of the home workspace, whose agents' skills it
//   is. Its `allow` narrows that. A copy of a profile serves only the workspaces its host shares it in (it says which,
//   `share.workspaces`); a copy of a skill is linked into the skills of the workspace it was had in.
//
// - The station that has a profile or a skill (its host) keeps who may use it (`allow`, null: every station) and who
//   has a copy or borrows it (state.json `hosted[id].told`: each station and the version it was told of). It tells
//   each station that may use it, directly, when it is shared, changed, moved or no longer shared (share.changed), the
//   ones that did not answer again later.
// - A station that uses one keeps which station it has it from (`share.host` on its profile, state.json
//   `borrowed[id].host`) and asks that station once a run what it is at (share.version), for what changed while it was
//   away.
// - A key profile and a skill: each station that may use it keeps a copy (config.json, <data>/share/<id>/); the host
//   being offline changes nothing for them.
// - A subscription: only its host keeps the login and renews it (a refresh token is spent when used, so two renewing
//   would sign each other out). The others borrow a short-lived access token for each process they start; with the host
//   offline they cannot.
// - Edits to a skill made where it is copied go to its host, which keeps one order of them; one made on an older copy
//   is kept beside the skill as SKILL.conflict-<station>.md.
// - A profile moves to another whole station of a workspace it serves only from the station that has it (never a copy,
//   never the machine's own login), while both are up (`moveProfile`; the owner, 2026-11-14: 「账号在 station 之间转移也做
//   一下」): its login files (`signInFiles`, those its runtime signs in with, nothing else of its home) are handed over,
//   and this station lets go of them only once the other says it has it, so one station alone ever holds a login. One
//   shared stops lending, keeps a copy borrowed from the new host (where its `allow` lets it) and tells the stations it
//   had told where it went; one not shared is the other's own then, gone from here (its sessions go on on another
//   profile, as one deleted). It keeps its id there where that is free (a session moved with a retired station takes its conversation up on it), and
//   serves there only the workspaces it served here (`withheldFor`; not moved to a station whose home it did not serve).
//   A migration (move/accounts.ts) moves one not shared whose login can be (`shareRefusal`) as a shared one, shared
//   first with the two stations alone (`shareFirst`), so the station it leaves borrows it and nothing there stops; back
//   home, that share is undone where nobody opened it to another station meanwhile (`unshareMoved`).
//
// - Who may use a profile can follow the workspace's whitelist instead of a list (`allowAuto`): every station that
//   takes automatically assigned chats (`acceptAutoChats`, not one only running tasks), its host always, as each says
//   of itself. Each station tells the others as that changes (share.autoChats); a host asks one it has not heard from
//   this run (`describe`) and keeps what it heard in state.json `autoPeers`, a station it never heard of left out. Its
//   `allow` then names only stations a move lent it to besides (`lendTo`), and what the stations are told is the list
//   it makes now, so stations from before follow it as a list.
//
// Config: a shared profile has `share: {id, allow, allowAuto?}` on its host and `share: {id, borrowed: true, host}` where copied
// (`paused`: this station does not use the copy, `hostOff`: its host disabled it; accounts/index.ts putProfile);
// (made and removed only here). Shared skills are config.json `sharedSkills: {name: {id, allow}}`.
import { find as findSource } from "../agents/providers.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { BorrowedCopilotLeases, CopilotLeases, readCopilotLease } from "./copilot.ts";
import { copilotToken, NOT_SIGNED_IN, SCRUBBED } from "../agents/copilot.ts";
import type { Clock } from "effect";
import type { Env, MachineToken } from "../agents/machine-logins.ts";
import { codexAuthFile } from "../agents/machine-logins.ts";
import { CONSOLE_FILE, ProfileLoginOver, RenewRefused, ShareNotLent } from "../accounts/console.ts";
import { authFile as cursorAuthFile } from "../accounts/cursor.ts";
import { KIMI_FILE, KIMI_TOKEN_FILE } from "../accounts/kimi.ts";
import { devinAccountFile, grokAuthFile } from "../accounts/profiles.ts";
import { accountEmailSoon } from "../accounts/index.ts";
import { DEFAULT_SERVICES, defaultServiceShareRefusal, defaultServiceShareRefusalCode, serviceOf, type ServiceRegistry } from "../accounts/services.ts";
import { agyAccountFile, agyExpiryIn, agyLentFile, agyToken } from "../agents/agy.ts";
import { claudeTokenLoginIn, LEND_BOUND_MS } from "../accounts/oauth.ts";
import { platform } from "../platform/index.ts";
import { devinData } from "../agents/devin.ts";
import { kiroAccountFile, kiroData } from "../agents/kiro.ts";
import { kimiSignedIn, machineProxy } from "../agents/profiles.ts";
import type { Cloud } from "../cloud/state.ts";
import { Refused } from "../mesh/bus.ts";
import type { ConfigFile } from "../ops/config.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { PrivateFile, writePrivateSoon } from "../ops/files.ts";
import { FollowedTree } from "../ops/follow.ts";
import { log } from "../ops/log.ts";
import { link } from "../ops/links.ts";
import { joinPath, portableName } from "../ops/paths.ts";
import { profileFetch } from "../ops/agent-env.ts";
import { workspaceAgentHomePath } from "../sessions/agent-home.ts";
import { SKIPPED } from "./memory.ts";
import { MemoryProgram, MemoryProgramStopped } from "./memory-mb.ts";
import { allowedIn, samePoolCopy, sameWorkspaceSet } from "../sessions/config.ts";
import { type Lang, Said, isLang, stationLang, tr } from "../ops/i18n.ts";
import { CodedRefusal, type NoticeCode, code, unitsCut } from "../ops/notice-code.ts";
import { clipped, emptyPool, hostRecordNewer, hostsOf, isZone, legacyHostsOf, POOL_GONE_SETTLED, POOL_HEARD_MOST, POOL_TARGETS_MOST, poolCapped, PoolNotKept, isShareId, isStationId, isWorkspaceId, parsePoolConfig, POOL_CONSUMER_ASKS, POOL_HOST_TELLS, type PoolConfig, type PoolHost, type PoolHostRecord, type PoolHostRecords, PoolConfigError, type PoolKept, poolHealth, quotaSummary, readHostRecords, readPoolKept, hostRecordMessage, hostRecordSigned, POOL_CONSOLES_MOST, POOL_DEFAULT_OWNER, POOL_HOSTS_MOST, POOL_RECORD_AHEAD_MS, workspaceCounts, namedTold, type PoolTarget, poolStateWithin, type SaidTarget, targetKey, targetOf, targetsSaid } from "./pool.ts";
import { ultraOf } from "../accounts/ultra.ts";
import { POOL_LOGINS_FILE, type PoolLoginDeps, PoolLogins } from "./pool-login.ts";
import { verifyMembership } from "../mesh/credential.ts";

type Json = any;

/// What a skill may hold to be shared (sent whole in one request of the station transport, which takes 1 MB).
const MAX_SKILL_BYTES = 512 * 1024;
const MAX_SKILL_FILES = 200;
/// A host lends a Codex token it has for at least this long; one closer to its end is renewed first (when it can be).
const CODEX_LEND_MS = 24 * 3600_000;
const CODEX_MIN_MS = 3600_000;
/// A host lends an Antigravity CLI sign-in it has for at least this long (Google's access tokens last an hour), one
/// closer to its end renewed first; one with less than AGY_MIN_MS waits for its renewal. A borrower asks again as a
/// process opens with 40 minutes left (agents/agy.ts AGY_LENT_RENEW_MS), so what is lent lasts longer than that.
const AGY_LEND_MS = 50 * 60_000;
const AGY_MIN_MS = 42 * 60_000;
/// A login lent before is used again while its host does not answer, if it still has this long.
const KEEP_LENT_MS = 3600_000;
/// How often a pool station looks at its own subscriptions' sign-ins while nothing asks for them (share/pool.ts): each
/// renewed as a lend would renew it (`lendOf`, its one renewal at a time), only when near its end. A login is otherwise
/// renewed only as it is used, and one left idle for days lapses on its pool machine.
const POOL_KEEP_MS = 30 * 60_000;
/// The longest a sign-in lent to an account pool's target may still last as it is lent: what a lent login lasts by its
/// provider (Claude's and the Antigravity CLI's hours, Copilot's minutes; Codex's access token days, renewed here before
/// CODEX_LEND_MS), never a login good for a year (`claude setup-token`) that a lease taken back could not end.
const POOL_LEND_MOST_MS: Record<string, number> = { claude: 24 * 3600_000, agy: 24 * 3600_000, copilot: 24 * 3600_000, codex: 11 * 86_400_000 };
const POOL_TOKEN_LOGIN = "a Claude token from claude setup-token is good for a year and is not lent to an account pool";
const POOL_SELECTOR = "a profile lent by a selector is not lent to an account pool";
const POOL_TOO_LONG = "a sign-in lasting longer than its provider's own is not lent to an account pool";
/// A borrower goes on with the Antigravity CLI sign-in lent before while its host is away, if it lasts this long still
/// (`agy` refuses one with under 5 minutes; a turn begun on it has the rest).
const KEEP_AGY_MS = 10 * 60_000;
/// How long a login wanted waits for the cloud to say the workspace's stations.
const ROSTER_WAIT_MS = 10_000;
/// How long a host waits for another station to say whether it is on the whitelist (`describe`).
const DESCRIBE_MS = 10_000;
/// What a host answers a station whose place on the whitelist it has not heard yet: for now, never NOT_FOR_IT.
const AUTO_UNKNOWN = "this station has not heard yet whether the asking one is on the workspace's whitelist";
/// Edits to a skill are taken once they have settled this long.
const SETTLE_MS = 2000;
/// The most directories of a skill shared from here watched.
const SKILL_DIRS_MOST = 200;
/// What could not be done because another station did not answer is tried again after this, then twice as long each
/// time up to RETRY_MAX_MS (only while there is).
const RETRY_MS = 60_000;
/// (as often as borrowers ask their allowances: a host back sooner is found then, not up to half an hour later)
const RETRY_MAX_MS = 5 * 60_000;
/// How long a remote station's concurrency slot lease lasts without renewal (reclaims crashed borrowers automatically).
const SLOT_LEASE_MS = 5 * 60_000;
/// How often a borrower renews its active concurrency slot leases while holding at least one slot (no timer when idle).
const SLOT_RENEW_MS = 2 * 60_000;
/// How long a turn on a borrowed profile waits for its host to answer `share.slotClaim` before it starts under the
/// local cap. The person's message waits on this, so it is far below the mesh's 30 s ask timeout; the ask goes on.
const SLOT_CLAIM_WAIT_MS = 3000;
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

export type SlotClaimResult =
  | { ok: true; fallback?: true }
  | { ok: false; capped: true; active: number; cap: number; protection: boolean };

export type ShareRole = "host" | "user";
/// What the overview says of a shared profile or skill: for its host also the stations that have it (`users`); for a
/// copy of a profile, that this station pauses it (`pausable`: accounts/index.ts putProfile; absent on a station from
/// before, which refuses it).
/// `allowAuto`: who may use it follows the workspace's whitelist, `allow` then the stations that makes now.
/// `origin`: `pool` for a copy an account pool of another workspace lends (share/pool.ts), with that pool's workspace
/// (`hostWorkspace`) and name (`poolName`). `poolSettings` lets eligible managers edit the copy's local run settings.
export type ShareView = { id: string; role: ShareRole; host: string; allow: string[] | null; allowAuto?: true; reachable: boolean | null; users?: string[]; pausable?: true; origin?: "pool"; hostWorkspace?: string; poolName?: string; poolSettings?: true; poolContextMax?: number; poolSessionMax?: number };
export type ShareKind = "profile" | "skill";

export type SharingDeps = {
  data: string;
  config: ConfigFile;
  /// Which stations are in each of the station's workspaces (cloud.json's rosters), and this one's id.
  cloud: Cloud;
  /// A request to another station of one of the station's workspaces (the station transport), made in `workspace` (null:
  /// the first of the station's, its home one first, that the other is in too).
  ask: (station: string, workspace: string | null, request: Json) => Promise<Json>;
  /// The agents' home (its skills/ directory is where shared skills are linked; a joined workspace's is in it).
  agentHome: () => string;
  /// The station's environment (the machine's own logins are found in it).
  env: Env;
  /// The account of a profile on the machine's login, as read by Accounts.
  machineEmail?: (runtime: string) => string | null;
  /// A Claude profile's current access token, renewed when about to run out (the accounts module's).
  /// `rejected`: the token a borrower was refused with, renewed first if it is still the current one.
  claudeToken: (profile: Json, rejected?: string) => Promise<MachineToken>;
  /// Has the Codex app-server running on a profile here renew its login (it holds the refresh token, which must not be
  /// renewed under it); false: none runs on it.
  codexRenewRunning: (profileId: string) => Promise<boolean>;
  /// Has `agy` renew an Antigravity CLI profile's sign-in here (agents/agy.ts `agyRenew`: it holds the OAuth client).
  agyRenew?: (home: string) => Promise<void>;
  /// A profile's check and allowance as this station has them, its allowance asked again when old (for the stations
  /// borrowing it). `recheck`: a borrower was refused on it, so its login is asked of its provider again first.
  /// `restricted`: a borrower hit a provider account-restriction error (e.g. Anthropic Verification Portal, FB-68).
  status: (profileId: string, recheck?: boolean, restricted?: string) => Promise<{ check: Json; quota: Json; quotaUnanswered?: boolean }>;
  /// A borrowed profile's host said its login is over (LOGIN_OVER): its check here says to sign in again at once.
  loginExpired?: (id: string) => void;
  /// Called when a borrowed profile could not be lent by its host and no cached token remains (`notRenewed`: its host
  /// answered that its login runs out soon and could not be renewed for now).
  borrowUnavailable?: (id: string, notRenewed?: boolean) => void;
  /// Something the overview shows changed.
  changed: () => void;
  /// A host that had not answered answers again: what is borrowed from it is checked again (`host`: that host's alone).
  recheck?: (host?: string) => void;
  /// A shared profile was newly copied onto this station.
  profileAdded?: (id: string) => void;
  /// A copied profile changed on its host; refresh its login and, for a reset, its allowance.
  profileChanged?: (id: string, reset: boolean) => Promise<void>;
  /// A borrower redeemed a reset: read the host's allowance and wake its waiting sessions.
  quotaReset?: (id: string) => Promise<void>;
  /// A profile of this station's moved to another or withdrawn from here: its sessions retire (hub `profileGone`).
  profileGone?: (id: string, workspaces?: readonly string[]) => Promise<void>;
  /// Whether a request naming `station` comes back to this station (mesh/bus.ts `cameHere`: a station retired into this
  /// one, `formerly`): it is neither told nor asked anything, as this station would answer itself.
  itself?: (station: string) => boolean;
  clock?: Clock.Clock;
  /// Signs `message` with this station's key (hex): its records of a workspace's pool hosts (share/pool.ts).
  sign?: (message: string) => string;
  /// Whether this station takes automatically assigned chats (`acceptAutoChats`) and whether it only runs tasks (a rig
  /// in its home workspace): what it tells the others of itself as that changes (share.autoChats).
  autoChats?: () => { accept: boolean; tasksOnly: boolean };
  /// Tests: Codex's token endpoint.
  codexTokenUrl?: string;
  copilotExchange?: typeof profileFetch;
  /// Tests: the reader that reads and writes the skills' files (readerBinary's where none is given).
  binary?: string;
  /// Service profile adapters for non-agent-runtime accounts (`access.kind === "service"`).
  services?: ServiceRegistry;
  /// Canonical account key for a local profile id (e.g. `account:<email>` or `profile:<id>`).
  accountKey?: (profileId: string) => string;
  /// Effective active-session concurrency cap for a local profile id (undefined: unlimited).
  accountCap?: (profileId: string) => number | undefined;
  /// Whether the effective concurrency cap for a local profile id comes from new-account protection.
  accountProtection?: (profileId: string) => boolean;
  /// Locally active sessions on this station for the given canonical `accountKey`.
  localActiveForAccount?: (accountKey: string) => number;
  /// Called when a cross-station concurrency slot frees up so queued local sessions can drain.
  onSlotFreed?: () => void;
  /// A profile's check and allowance as the accounts last found them, never asked anew (the account pool's state,
  /// share/pool.ts).
  poolHealth?: (profileId: string) => { check: Json; quota: Json };
  /// The accounts' sign-ins a pool station's console drives (pool-login.ts; none: no pool sign-in here).
  poolLogins?: Omit<PoolLoginDeps, "isPool" | "now" | "profile" | "file">;
};

/// `dir`: of a skill, its directory's device and inode (`dev:ino`), by which it is found again once renamed.
/// `missing`: the stations that may use it but do not, and why (Missing). `unread`: why what it is cannot be read now
/// (too-large: past what may be shared; unreadable), so its stations keep the last of it.
type Hosted = { version: number; hash: string; kind: ShareKind; name: string; allow: string[] | null; told: Record<string, number>; dir?: string; missing?: Record<string, Missing>; unread?: string; quotaRevision?: number; resetKeys?: string[] };
/// Why a station that may use a share does not: it refused the share's name (name), it has a skill of its own by that
/// name, which wins (same-name), it refused for another reason (refused).
export type Missing = "name" | "same-name" | "refused";
/// `workspace`: of a skill, the workspace it was had in, whose agents' skills it is linked into (absent: the home one's,
/// as files of before have it).
/// `pool`: lent by an account pool of another workspace (share/pool.ts): its host is of `hostWorkspace`, asked as a
/// workspace of this station's it lends to (`as`, the first of `ases`: every one it lends it to, each told apart), and
/// called `poolName` here.
type Borrowed = { version: number; hash: string; kind: ShareKind; name: string; host: string; allow: string[] | null; allowAuto?: boolean; workspace?: string; pending?: boolean; stale?: boolean; quotaRevision?: number; resetPending?: string[]; profileUpdate?: { reset: boolean }; pool?: true; hostWorkspace?: string; as?: string; ases?: string[]; poolName?: string };

/// The workspaces of this station's an account pool's copy is lent to (`Borrowed.ases`, a copy of before: its `as`).
const poolAses = (had: Borrowed): string[] => (Array.isArray(had.ases) ? had.ases : typeof had.as === "string" ? [had.as] : []);
/// A share of this station's: what it is, who may use it, its content's hash (null: unreadable now, `unread` why).
/// `allowAuto`: who may use it follows the workspace's whitelist, `allow` the stations that makes now (autoAllow).
/// `pool`: lent only to an account pool's targets (share/pool.ts), to no station of this one's workspaces.
type Own = { kind: ShareKind; name: string; allow: string[] | null; allowAuto?: boolean; hash: string | null; profile?: Json; skill?: string; unread?: string; pool?: true };
/// A share of this station's as configured, nothing of it read.
type Shared = Omit<Own, "hash" | "unread">;
type State = {
  /// What this station shares: its version (raised when what it is changes) and each station told of it, at which
  /// version (-1: to be told it is not for it, as who may use it changed; forgotten once it is).
  hosted: Record<string, Hosted>;
  /// What it uses of others': from which station, at which version.
  borrowed: Record<string, Borrowed>;
  /// Shares it handed to another station, and the stations still to be told where they went.
  moved: Record<string, { to: string; tell: string[] }>;
  /// Profiles not shared that other stations handed over to this one (`<station>/<their id>` → its id here): one asked
  /// again (its answer lost) is the one taken already.
  taken?: Record<string, string>;
  /// Each other station as it said of itself last (share.autoChats, `describe`): whether it is on the workspace's
  /// whitelist (takes automatically assigned chats, and is not one only running tasks).
  autoPeers?: Record<string, boolean>;
};

/// Whose word a failed request is: the other station's (it answered with a refusal), or this one's (it could not ask, or
/// no answer came).
const whoSaid = (e: unknown) => (e instanceof Refused ? "them" : "here");
/// What a host answers a station a share's `allow` leaves out (NOT_FOR_IT), one in none of the workspaces it is shared
/// in as the cloud's list has it (NOT_THERE), any while that list is not known (STATIONS_UNKNOWN), and one asking of a
/// share it does not have (NOT_SHARED: no longer shared, or moved and forgotten).
const NOT_FOR_IT = "that share is not for this station";
/// How soon an account pool not reached as it was asked what may be borrowed is asked again, doubling to the most.
const POOL_LIST_RETRY_MS = 5_000;
const POOL_LIST_RETRY_MOST_MS = 5 * 60_000;
const NOT_THERE = "that share is not for this station's workspaces";
const STATIONS_UNKNOWN = "this station does not know its workspaces' stations yet";
const NOT_SHARED = "this station does not share that";
const HOST_DISABLED = "this profile is disabled on its host";
const MODEL_POLICY_CAPS = ["modelPolicy"];
const MODEL_POLICY_UPGRADE = "Upgrade the target Station before moving this allowlist account.";
const readsModelPolicy = (msg: Json): boolean => Array.isArray(msg?.caps) && msg.caps.includes("modelPolicy");
const allowlistProfile = (p: Json): boolean => p?.modelPolicy === "allowlist";

/// A borrower must use the current selection, even before share.changed reaches it.
const policyFingerprint = (p: Json): string =>
  allowlistProfile(p) ? hashOf(p.share?.origin === "pool" && Array.isArray(p.upstreamAllowedModels) ? p.upstreamAllowedModels : (p.allowedModels ?? [])) : "";

function profileForBorrower(p: Json, compatible: boolean): Json {
  if (compatible || !allowlistProfile(p)) return portable(p);
  const access = isObject(p.access) ? { ...p.access } : {};
  delete access.key;
  return { name: p.name, runtime: p.runtime, access, enabled: false, models: [], env: {} };
}
/// Whether a host answered that its `allow` leaves this station out (NOT_FOR_IT): the copy it has is not its to keep, as
/// the `gone` its host tells (share.changed) would have said had it got here. Only that, the host's own word: what the
/// cloud's list says (NOT_THERE, STATIONS_UNKNOWN) it can hold back or lose a station of a while, a host that forgot a
/// move answers NOT_SHARED till the new one says it, and a copy taken away loses what was set on it here (`paused`).
const notOurs = (e: unknown) => e instanceof Error && e.message === NOT_FOR_IT;
/// Whether a host answered that it disabled the shared profile (`HOST_DISABLED`): the borrower keeps its copy, stops
/// using cached tokens or local fallback, and pulls the updated hostOff state.
const hostDisabled = (e: unknown) => e instanceof Error && e.message === HOST_DISABLED;
/// What a host answers `share.lend` when its own login of the profile is over (refused by its provider, none kept, run
/// out and not renewed), followed by its words: the host answered, so it is not one that did not (`unreachable`), and
/// nothing lent before is used (it is of the same login), FB-44.
export const LOGIN_OVER = "the host's login has expired: ";
const loginOver = (e: unknown) => e instanceof Error && e.message.includes(LOGIN_OVER);
/// Whether lending failed because the login here is over (none kept, its refresh refused), not for now: a renewal that
/// failed for now (the provider in trouble, the network) leaves a login that runs out soon refused as before (notLent).
const overHere = (e: unknown) => {
  if (e instanceof RenewRefused) return true;
  if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return true;
  const said = e instanceof Error ? e.message : String(e);
  return (["zh", "en"] as const).some((lang) => said === tr(lang, "station.claudeAuth.noCredentials")) ||
    /no refresh token|\binvalid_grant\b|refresh_token_expired|token has been expired or revoked|\boauth token revoked\b|\brenewal was refused\b/i.test(said);
};
/// Whether a host answered that its login of the profile runs out soon and could not be renewed for now (its renewal
/// failed for now: the provider in trouble, the host's network), Codex's, the Antigravity CLI's and (a Pion host's)
/// Claude's: the host answered, so it is not one that did not (`unreachable`), and the person is told that, not that it
/// may be offline (FB-146).
const notRenewedThere = (e: unknown) => e instanceof Error && /\bcannot be renewed now\b/.test(e.message);
/// Whether two of a share's `allow` let the same stations use it (null: every one), in whatever order.
const sameStations = (a: string[] | null, b: string[] | null) =>
  a === null || b === null ? a === b : a.length === b.length && new Set([...a, ...b]).size === new Set(a).size;
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const hashOf = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
const newId = () => `sh-${randomBytes(10).toString("hex")}`;
/// The files a profile's login is in, under its home, by its runtime and how it signs in: what is handed over with it as
/// it moves to another station. Login and identity files alone, never the home's caches, sessions or transcripts. A key
/// profile has none (its key is in the profile).
export function signInFiles(p: Json, services: ServiceRegistry = DEFAULT_SERVICES): string[] {
  const kind = isObject(p?.access) ? p.access.kind : undefined;
  if (kind === "service") {
    const s = serviceOf(p);
    return s !== undefined ? [...(services.get(s)?.signInFiles() ?? [])] : [];
  }
  const out: string[] = [];
  if (kind === "subscription") {
    const ultra = ultraOf(p?.runtime, p?.access);
    if (ultra !== undefined) out.push(...ultra.signInFiles);
    else {
      const r = typeof p.runtime === "string" ? p.runtime : undefined;
      if (r === "claude") out.push(".credentials.json", ".claude.json");
      else if (r === "codex") out.push("auth.json");
      else if (r === "grok") out.push(grokAuthFile(""));
      else if (r === "cursor") out.push(cursorAuthFile(""));
      else if (r === "devin") out.push(join(devinData(""), "devin", "credentials.toml"), devinAccountFile(""));
      else if (r === "agy") out.push(agyToken(""), agyAccountFile(""));
      else if (r === "kiro") out.push(join(kiroData(""), "kiro-cli", "data.sqlite3"), kiroAccountFile(""));
    }
  }
  // (an OpenCode Go profile signed in to the OpenCode Console, a Kimi Code one to Kimi: accounts/console.ts, kimi.ts)
  if (kind === "opencode-go" && p.access.login === true) out.push(CONSOLE_FILE);
  if (kimiSignedIn(p)) out.push(KIMI_FILE, KIMI_TOKEN_FILE);
  return out;
}
const COPILOT_SCRUBBED = new Set(SCRUBBED);
const keyed = (kind: unknown) => kind === "opencode-go" || kind === "anthropic-api" || kind === "api-provider";

/// A profile as another station gets it: what it is, its key when it has one, never where its files are or a login.
export function portable(p: Json, moving = false): Json {
  if (p?.runtime === "acp" || p?.acp !== undefined) throw new Said(code("station.share.acpLocalOnly"));
  const out: Json = {};
  for (const k of ["name", "runtime", "access", "env", "model", "models", "disabledModels", "modelPolicy", "allowedModels", "backgroundOnMessage", "claudeArtifacts", "fast", "enabled", "maxConcurrentSessions", "newAccountProtection", "directQuota", "agyFastReset", "priority", "contextDefault"]) if (p[k] !== undefined) out[k] = structuredClone(p[k]);
  if (isObject(out.access) && !keyed(out.access.kind)) delete out.access.key;
  // A proxy is this machine's, not the profile's: the other station has its own way out, or none.
  if (isObject(out.env)) for (const k of Object.keys(out.env)) if (machineProxy(k)) delete out.env[k];
  if (!moving && p.runtime === "copilot" && isObject(out.env)) {
    // (any GitHub login, provider key or other account the session would take instead; Windows names in any case)
    for (const key of Object.keys(out.env)) if (COPILOT_SCRUBBED.has(key.toUpperCase())) delete out.env[key];
  }
  return out;
}

/// What of an Antigravity CLI sign-in goes to an account pool's target: the access token and when it ends, how it signs in
/// and its tier or project, each named (Pion `agy_pool_lent`); a field its CLI adds later stays here.
const POOL_AGY_TOKEN = ["access_token", "token_type", "expiry", "expires_in"];
const POOL_AGY_STORED = ["auth_method", "user_tier", "tier_display_name", "project_id"];
function poolAgyLent(lent: Json): Json {
  const pick = (from: Json, keys: string[]) => Object.fromEntries(keys.filter((k) => isObject(from) && (typeof from[k] === "string" || typeof from[k] === "number")).map((k) => [k, from[k]]));
  return { runtime: "agy", token: pick(lent?.token, POOL_AGY_TOKEN), email: typeof lent?.email === "string" ? lent.email : null, auth_method: typeof lent?.auth_method === "string" ? lent.auth_method : null, stored: pick(lent?.stored, POOL_AGY_STORED), expiresAt: lent.expiresAt };
}

/// Whether two lists of pool hosts name the same ones (each by station and workspace) with the same names.
function sameHosts(a: PoolHostRecord["hosts"], b: PoolHostRecord["hosts"]): boolean {
  const key = (h: PoolHostRecord["hosts"][number]) => `${h.workspace}/${h.station}/${h.name}`;
  const x = a.map(key).sort();
  const y = b.map(key).sort();
  return x.length === y.length && x.every((k, i) => k === y[i]);
}

/// What both of two pool configs allow (a lease's targets in both, the hosts trusted in both), with `next`'s gones owed
/// and `before`'s revision: what stands when `next` could not be kept.
/// `resign`: a console's record narrowed so, signed anew by this station.
/// (each looked up by key, never by a walk of `before`'s: a lease's first of its share and profile, its targets, a
/// console's hosts and this machine's own each a set)
export function poolMeet(before: PoolKept, next: PoolKept, home: string | null, resign: (ws: string, owner: string, r: PoolHostRecord) => PoolHostRecord): PoolKept {
  const key = (...parts: unknown[]) => JSON.stringify(parts);
  const hadOf = new Map<string, PoolKept["leases"][number]>();
  if (next.role === "pool" && before.role === "pool") {
    for (const b of before.leases) {
      const k = key(b.share_id, b.profile_id);
      if (!hadOf.has(k)) hadOf.set(k, b);
    }
  }
  const targetsOf = new Map<object, Set<string>>();
  const leases = next.role !== "pool" || before.role !== "pool" ? [] : next.leases.flatMap((l) => {
    const had = hadOf.get(key(l.share_id, l.profile_id));
    if (had === undefined) return [];
    let targets = targetsOf.get(had);
    if (targets === undefined) {
      targets = new Set(had.targets.map((x) => key(x.workspace, x.station, x.scope)));
      targetsOf.set(had, targets);
    }
    const kept = targets;
    return [{ ...l, targets: l.targets.filter((t) => kept.has(key(t.workspace, t.station, t.scope))) }];
  });
  // (each workspace's records of its pool hosts: those in both, as `next` dates them)
  // (each workspace's records of its pool hosts: a console's narrowed to those in both, signed anew where narrowed)
  const records: Record<string, PoolHostRecords> = structuredClone(next.records);
  for (const [ws, by] of Object.entries(records)) {
    for (const [owner, r] of Object.entries(by.consoles ?? {})) {
      const was = new Set((before.records[ws]?.consoles?.[owner]?.hosts ?? []).map((b) => key(b.station, b.workspace)));
      const both = r.hosts.filter((h) => was.has(key(h.station, h.workspace)));
      if (both.length < r.hosts.length) by.consoles![owner] = resign(ws, owner, { ...r, hosts: both });
    }
  }
  // (this machine's own hosts in both; paused where either is; nothing borrowed where either is a pool, until a config
  // is written)
  const hadLocal = new Set(before.local.map((b) => key(b.station, b.workspace, b.consumerWorkspace ?? null)));
  const local = next.local.filter((h) => hadLocal.has(key(h.station, h.workspace, h.consumerWorkspace ?? null)));
  const paused = before.paused || next.paused;
  const borrowBlocked = before.role === "pool" || next.role === "pool" || before.borrowBlocked === true;
  const role = next.role === before.role ? next.role : "none";
  return { revision: before.revision, role, leases, hosts: hostsOf({ role, records, local, paused, borrowBlocked }, home), told: next.told, owed: next.owed, heard: next.heard, records, local, paused, owned: before.owned, ...(borrowBlocked ? { borrowBlocked } : {}), ...(before.legacyHosts !== undefined ? { legacyHosts: before.legacyHosts } : {}) };
}

class TooLarge extends Error {}
/// A pool host the machine's agent keeps (`source: "local"`): changed only on the local status socket.
export class PoolHostManaged extends Error {
  constructor() {
    super("this account pool is kept by the machine's own agent, not changed here");
  }
}
const TOO_LARGE = "the skill is too large to share (512 KB, 200 files at most)";

/// Keeps why a station that may use a share does not (null: it does, or may not).
function miss(hosted: Hosted, peer: string, why: Missing | null) {
  if (why !== null) (hosted.missing ??= {})[peer] = why;
  else if (hosted.missing) {
    delete hosted.missing[peer];
    if (Object.keys(hosted.missing).length === 0) delete hosted.missing;
  }
}

/// What is at `path` itself (a link not followed): a link and where it leads, something else, or nothing.
async function entryAt(path: string): Promise<{ link: string } | "other" | null> {
  try {
    if (!(await lstat(path)).isSymbolicLink()) return "other";
    return { link: await readlink(path) };
  } catch {
    return null;
  }
}

/// A directory's device and inode (`dev:ino`), which a rename keeps; null: no directory of its own there. (Node's,
/// in bigints: the shell's lstat says no inode on Windows, and past 2^53 one would not be itself in JSON.)
async function dirKey(dir: string): Promise<string | null> {
  try {
    const meta = await lstat(dir, { bigint: true });
    return meta.isDirectory() ? `${meta.dev}:${meta.ino}` : null;
  } catch {
    return null;
  }
}

/// What the memory's program says of a skill's files (stillfail-pion `skill_read`; what it replaced is
/// test/reference/share-skills.ts `readSkill`, `skillHash`): its hash and whether it has its SKILL.md, with `bytes` its
/// files too (path → base64), as another station is sent them.
type SkillRead = { hash: string; hasSkillMd: boolean; files?: Record<string, string> };

/// When a JWT runs out (ms), if it says.
function jwtExpiry(token: unknown): number | null {
  if (typeof token !== "string") return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims?.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/// When the Codex login lent before, kept in a borrowed profile's home, runs out (0 when there is none).
async function keptCodexExpiry(file: string): Promise<number> {
  try {
    return jwtExpiry(JSON.parse(await readFile(file, "utf8"))?.tokens?.access_token) ?? 0;
  } catch {
    return 0;
  }
}

/// Why profile `p`'s login cannot be shared with other stations (null: it can): what `shareProfile` refuses turning a
/// share on, and what a move asks before sharing a login as it moves it (move/accounts.ts), so the two never differ. A
/// copy of another station's is not this station's to share.
export function shareRefusal(p: Json, services: ServiceRegistry = DEFAULT_SERVICES): string | null {
  return whyNotShared(p, services)?.text ?? null;
}

/// `shareRefusal` with the code of its words, when a key names them (`code`: none for the acp, borrowed and an adapter's own
/// words, which no key says).
export function whyNotShared(p: Json, services: ServiceRegistry = DEFAULT_SERVICES): { text: string; code?: NoticeCode } | null {
  const named = (name: string, text: string) => ({ text, code: code("station.refused.share.notYet", { name }) });
  if (p?.runtime === "acp" || p?.acp !== undefined) return { text: tr(stationLang(), "station.share.acpLocalOnly") };
  if (isObject(p?.share) && p.share.borrowed === true) return { text: "this profile is another station's" };
  if (p?.access?.kind === "service") {
    const s = serviceOf(p);
    const adapter = s !== undefined ? services.get(s) : undefined;
    const text = adapter?.shareRefusal ? adapter.shareRefusal() : defaultServiceShareRefusal(s);
    if (text === null) return null;
    return text === defaultServiceShareRefusal(s) ? { text, code: defaultServiceShareRefusalCode(s, adapter?.name) } : { text };
  }
  // A Google AI Ultra plan sign-in is not lent yet (whichever harness's: accounts/ultra.ts).
  if (ultraOf(p?.runtime, p?.access) !== undefined) return named("Google AI Ultra", "a Google AI Ultra sign-in cannot be shared with other stations yet");
  // Grok Build's sign-in is not lent yet (only Claude Code's, Codex's and the Antigravity CLI's are: lendClaude,
  // lendCodex, lendAgy).
  if (p?.access?.kind === "subscription" && p.runtime === "grok") return named("SuperGrok", "a SuperGrok subscription cannot be shared with other stations yet");
  // Nor Cursor's (its key stays where it was minted).
  if (p?.access?.kind === "subscription" && p.runtime === "cursor") return named("Cursor", "a Cursor account cannot be shared with other stations yet");
  // Nor Devin's.
  if (p?.access?.kind === "subscription" && p.runtime === "devin") return named("Devin", "a Devin account cannot be shared with other stations yet");
  // Nor Kiro's.
  if (p?.access?.kind === "subscription" && p.runtime === "kiro") return named("Kiro", "a Kiro account cannot be shared with other stations yet");
  // Nor a Kimi sign-in (its token is renewed every few minutes here, accounts/kimi.ts).
  if ((p?.access?.provider === "kimi-code" || p?.access?.provider === "kimi-code-global") && p?.access?.login === true) return named("Kimi Code", "a Kimi Code sign-in cannot be shared with other stations yet");
  // Nor a model server this station starts itself (agents/model-servers.ts): it runs on this machine, for its sessions.
  if (p?.access?.kind === "api-provider" && typeof p.access.provider === "string" && findSource(p.access.provider)?.served === true) return { text: "a model server this station runs serves this station's sessions alone", code: code("station.refused.share.servedStays") };
  return null;
}

export async function writeMarCodexAccess(home: string, access: string) {
  if (!access || /[\r\n\0]/.test(access)) throw new Error("Invalid Codex execution grant");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writePrivateSoon(join(home, "mar-codex.token"), access);
}

export class Sharing {
  private deps: SharingDeps;
  private time: Fibers;
  private watchers = new Map<string, { close(): void }>();
  private loginDirs = new Map<string, string>();
  private settle = new Map<string, () => void>();
  private retry: (() => void) | null = null;
  private retryMs = RETRY_MS;
  private stops: (() => void)[] = [];
  /// Hosts that did not answer lately, and when (for the overview's `reachable`).
  private unreachable = new Map<string, number>();
  /// Shares this station is handing to another right now: not lent meanwhile.
  private moving = new Set<string>();
  /// Shares made to move a profile (moveProfile `shareFirst`), while it moves: no station is told of them here (the one
  /// it goes to tells them, as their host), so none takes a copy of what goes to that station in a moment.
  private unannounced = new Set<string>();
  private moveDone = new Map<string, Promise<void>>();
  private copilotLeases = new CopilotLeases();
  private borrowedCopilot = new BorrowedCopilotLeases();
  /// The Claude token each borrowed profile was last lent (Codex keeps its own in its home's auth.json).
  private lentClaude = new Map<string, MachineToken>();
  private localSyncing: Promise<void> | null = null;
  private localAgain = false;
  private suppressConfigReconcile = 0;
  private reconcileSeq = 0;
  private outboundChangeSeq = 0;
  private hostChangeSeq = new Map<string, number>();
  private peerFailedSeq = new Map<string, { reconcileSeq: number; changeSeq: number }>();
  private hostFailedSeq = new Map<string, { reconcileSeq: number; changeSeq: number }>();
  private peerLanes = new Map<string, { run: Promise<void>; again: boolean }>();
  private hostLanes = new Map<string, { run: Promise<void>; again: boolean }>();
  private pendingPeers = new Set<string>();
  /// Copies asked about in this run (what changed while this station was away is found that way).
  private checked = new Set<string>();
  /// Stations heard from this run on whether they are on the whitelist (share.autoChats, `describe`): one not heard
  /// from is asked while a profile here follows the whitelist.
  private autoPeersChecked = new Set<string>();
  /// Stations asked that now (one `describe` each at a time).
  private autoAsking = new Map<string, Promise<boolean>>();
  /// Stations still to be told what this station says of itself (share.autoChats): each once a run, again as it
  /// changes, again later where one did not answer.
  private autoUntold = new Set<string>();
  /// The workspaces whose records of their pool hosts each other station is still to be told (`share.poolHosts`).
  private poolHostsUntold = new Map<string, Set<string>>();
  private poolHostsMet = new Set<string>();
  /// How many times each workspace's records of its pool hosts changed here this run (a telling under way when one
  /// changes is told again).
  private poolHostsSeq = new Map<string, number>();
  /// The pools being asked what may be borrowed (`poolListSoon`).
  private poolListing: { run: Promise<void>; again: boolean } | null = null;
  private poolListRetryMs = POOL_LIST_RETRY_MS;
  private poolListRetryStop: (() => void) | null = null;
  /// What this station told of itself last (null: nothing yet this run).
  private autoSaid: string | null = null;
  /// The skills' files read, hashed and written off the station's thread (stillfail-pion), let go idle.
  private program: MemoryProgram;
  /// What reads the skills shared from here and changes `state.hosted` by it (`syncHosted`, `takeEdit`, a skill
  /// sent): one at a time, so that what one read is not written over by another that read before it.
  private hostedTurn: Promise<unknown> = Promise.resolve();
  /// Per-process epoch for cross-station concurrency slots: borrowers re-sync active slots when a host restarts.
  private readonly slotEpoch = randomBytes(6).toString("hex");
  /// Active concurrency slots held by remote borrower stations on profiles hosted here, keyed by `${peer}\0${session}`.
  /// `as`: of an account pool's target, the workspace of its it holds the slot as (share/pool.ts): one workspace's lease
  /// taken back or renewal never lets go of another's.
  private hostedSlots = new Map<string, { peer: string; session: string; shareId: string; profileId: string; accountKey: string; expiresAt: number; as?: string }>();
  /// Earliest-deadline lease expiry timer for `hostedSlots` (null while no remote slots are held).
  private slotExpiryCancel: (() => void) | null = null;
  /// Last `${otherActive}:${cap}` pushed to each borrower (`${shareId}\0${peer}`), to avoid redundant pushes.
  private lastToldSlots = new Map<string, string>();
  /// The stations each hosted share's slot counts were answered to (a claim, a renew, a copy): told as they change,
  /// told of the share or not yet (a claim refused as full is told when a slot opens).
  private slotPeers = new Map<string, Set<string>>();
  /// Cached active session counts on other stations (host + other borrowers) for each borrowed `shareId`.
  private borrowedOtherActive = new Map<string, number>();
  /// Host-reported effective concurrency cap for each borrowed `shareId` (null: unlimited).
  private borrowedHostCap = new Map<string, number | null>();
  /// Active borrowed concurrency slots currently held by local sessions, keyed by local session key.
  /// `as`: of an account pool's copy, the workspace of this station's the session's chat is in, the slot held as it.
  private borrowedHeldSlots = new Map<string, { host: string; shareId: string; profileId: string; as?: string }>();
  /// When each host last answered a share request: a late slot claim failing after it does not mark it unreachable.
  private heardAt = new Map<string, number>();
  /// Last observed `slotEpoch` per host station (detects host restarts to re-register active slots).
  private hostSlotEpoch = new Map<string, string>();
  /// Hosts whose borrowed slot state has been reconciled once in this process run.
  private slotSyncedHosts = new Set<string>();
  /// Heartbeat timer renewing `borrowedHeldSlots` leases while at least one borrowed slot is held (null when idle).
  private slotRenewCancel: (() => void) | null = null;
  /// Older hosts that refused `share.slotClaim` / `share.slotRenew` with `unknown share request`.
  private slotUnsupportedHosts = new Set<string>();
  /// The account pool across workspaces (share/pool.ts): pool.json as kept, read as the station starts.
  private pool: PoolKept = emptyPool();
  private poolFile: PrivateFile | null = null;
  /// Telling the pool's targets (one pass at a time, `again` when asked meanwhile).
  private poolTelling: { run: Promise<void>; again: boolean } | null = null;
  /// The pool's targets not reached on the last pass (told again with the retries).
  private poolPending = false;
  /// Keeping a pool station's subscriptions signed in (`keepPoolSignedIn`): its timer while this station is a pool,
  /// and the round going on.
  private poolKeepStop: (() => void) | null = null;
  private poolKeeping: Promise<void> | null = null;
  /// This station's Claude profiles signed in by a `claude setup-token` token, as last looked at (`notePoolLogins`):
  /// never lent to an account pool.
  private poolTokenLogins = new Set<string>();
  /// Each account pool copy's lease generation here, raised as the copy is taken away (`poolStands`).
  private poolGen = new Map<string, number>();

  /// The console's sign-ins on this pool station (pool-login.ts), none where the accounts are not given; and how often
  /// this station left the pool's role, which a sign-in started across ends by.
  readonly poolLogins: PoolLogins | null;
  private poolLeftGen = 0;

  constructor(deps: SharingDeps) {
    this.deps = deps;
    this.time = new Fibers("share", deps.clock);
    this.poolLogins = deps.poolLogins === undefined ? null : new PoolLogins({ ...deps.poolLogins, file: join(this.root, POOL_LOGINS_FILE), leftGen: () => this.poolLeftGen, isPool: () => this.pool.role === "pool", now: () => this.time.now(), profile: (id) => this.profiles().find((p) => p?.id === id) });
    this.program = new MemoryProgram(this.root, {
      ...(deps.binary === undefined ? {} : { binary: deps.binary }),
    });
    this.readState();
    this.readPool();
    this.armPoolKeep();
  }

  /// The skills' program let go at once if nothing is asked of it: 1, else 0 (the station short of memory).
  trimIdle(): number {
    return this.program.trimIdle();
  }

  private serially<T>(f: () => Promise<T>): Promise<T> {
    const run = this.hostedTurn.then(f, f);
    this.hostedTurn = run.catch(() => {});
    return run;
  }

  /// A skill's files as the program reads them (SkillRead); TooLarge past what may be shared.
  private async readSkill(dir: string, bytes = false): Promise<SkillRead> {
    const r = await this.program.ask("skillRead", { dir, maxBytes: MAX_SKILL_BYTES, maxFiles: MAX_SKILL_FILES, bytes });
    if (r.tooLarge === true) throw new TooLarge(TOO_LARGE);
    return { hash: String(r.hash), hasSkillMd: r.hasSkillMd === true, ...(bytes ? { files: r.files } : {}) };
  }

  private get root() {
    return join(this.deps.data, "share");
  }

  private me(): string | null {
    return this.deps.cloud.state?.station ?? null;
  }

  /// The other stations of the station's workspaces, as the cloud said last (each workspace's as its lock lets it), each
  /// with the workspaces it is in too, the home one first (null: not known now).
  private rosters(): Map<string, string[]> | null {
    const cloud = this.deps.cloud;
    if (!cloud.peersCurrent || cloud.state === null) return null;
    const me = this.me();
    const out = new Map<string, string[]>();
    for (const m of cloud.fullMemberships()) {
      for (const p of m.peers) if (typeof p?.id === "string" && p.id !== me) out.set(p.id, [...(out.get(p.id) ?? []), m.workspace]);
    }
    return out;
  }

  /// Whether a share is for the stations of workspace `ws`: a profile for those of each workspace it serves, a skill for
  /// the home one's.
  private servesIn(share: { kind: ShareKind; profile?: Json }, ws: string): boolean {
    const home = this.deps.cloud.home();
    return share.kind === "profile" ? allowedIn(share.profile, ws, home) : ws === home;
  }

  /// The workspaces of this station's a profile is shared in (what its copies may serve, sessions/config.ts `allowedIn`).
  private sharedIn(profile: Json): string[] {
    return this.deps.cloud.fullMemberships().flatMap((m) => (this.servesIn({ kind: "profile", profile }, m.workspace) ? [m.workspace] : []));
  }

  /// What a shared profile is, hashed: where it is shared too (its copies serve those workspaces only).
  private async profileHash(p: Json): Promise<string> {
    let login: string | null = null;
    if (p.runtime === "codex" && p.access?.kind === "subscription") {
      try { login = hashOf(await readFile(this.codexFile(p), "utf8")); } catch {}
    }
    // A machine login is read outside the profile's home. Include its account so existing copies receive it after an
    // upgrade and again after a different account is signed in.
    const email = p.machine === true && p.access?.kind === "subscription" ? { email: await this.emailOf(p) } : {};
    return hashOf({ ...portable(p), workspaces: this.sharedIn(p), ...email, ...(login === null ? {} : { login }) });
  }

  private codexFile(p: Json): string {
    return p.machine === true ? codexAuthFile(this.deps.env) : join(this.home(p), "auth.json");
  }

  /// The workspace a share reaches `station` in (`rosters`: as they are now): the first both are in that it is for;
  /// null when there is none.
  private reach(share: { kind: ShareKind; profile?: Json }, station: string, rosters = this.rosters()): string | null {
    return rosters?.get(station)?.find((ws) => this.servesIn(share, ws)) ?? null;
  }

  /// Where a copy's host is asked: a skill's in the workspace it was had in; a profile's in any both are in.
  private askIn(had: Borrowed): string | null {
    if (had.pool === true) return had.hostWorkspace ?? null;
    return had.kind === "skill" ? (had.workspace ?? this.deps.cloud.home()) : null;
  }

  /// Whether a copy's host is still one this station has it from: in the workspace a skill was had in, in any of this
  /// station's for a profile.
  private hostThere(had: Borrowed, rosters: Map<string, string[]>): boolean {
    // (an account pool's: its host is of another workspace, kept here as trusted)
    if (had.pool === true) return this.poolTrusted(had).length > 0;
    const where = this.askIn(had);
    const of = rosters.get(had.host);
    return of !== undefined && (where === null || of.includes(where));
  }

  private mayUse(allow: string[] | null, station: string): boolean {
    return allow === null || allow.includes(station);
  }

  /// Who may use a profile that follows the workspace's whitelist (`allowAuto`): this station, each other one that
  /// said it is on it (`autoPeers`), and those a move lent it to besides (`extra`, its config's `allow`).
  private autoAllow(extra: unknown): string[] {
    const out = new Set<string>();
    const me = this.me();
    if (me !== null) out.add(me);
    for (const [station, on] of Object.entries(this.readState().autoPeers ?? {})) if (on === true) out.add(station);
    if (Array.isArray(extra)) for (const s of extra) if (typeof s === "string") out.add(s);
    return [...out];
  }

  /// What another station said of itself (share.autoChats) or answered `describe`: on the whitelist or not, kept. A
  /// change brings the shares in line (who may use those that follow it changed).
  private heardAuto(peer: string, on: boolean) {
    this.autoPeersChecked.add(peer);
    const state = this.readState();
    if ((state.autoPeers ??= {})[peer] === on) return;
    state.autoPeers[peer] = on;
    this.writeState(state);
    log.info("share", "a station's place on the workspace's whitelist heard", { station: peer.slice(0, 8), on });
    void this.reconcile();
  }

  /// Asks station `peer` (in workspace `ws`) whether it is on the workspace's whitelist, as it describes itself; one
  /// question a station at a time, an answer not come in DESCRIBE_MS a failure. True: it is.
  private describeAuto(peer: string, ws: string | null): Promise<boolean> {
    const asking = this.autoAsking.get(peer);
    if (asking !== undefined) return asking;
    const run = (async () => {
      let stop = () => {};
      const late = new Promise<never>((_, reject) => {
        stop = this.time.after(DESCRIBE_MS, () => reject(new Error("no answer to describe"))); // timer: a deadline for an answer
      });
      try {
        const got = await Promise.race([this.deps.ask(peer, ws, { method: "describe", caps: MODEL_POLICY_CAPS, ...(ws === null ? {} : { workspace: ws }) }), late]);
        const on = got?.acceptAutoChats === true && got?.mode !== "tasks" && got?.sessions !== false;
        this.heardAuto(peer, on);
        return on;
      } finally {
        stop();
        this.autoAsking.delete(peer);
      }
    })();
    this.autoAsking.set(peer, run);
    return run;
  }

  /// What this station says of itself to the others (share.autoChats), as its deps say it now (null: none said).
  private autoSelf(): { acceptAutoChats: boolean; tasksOnly: boolean } | null {
    const said = this.deps.autoChats?.();
    return said === undefined ? null : { acceptAutoChats: said.accept, tasksOnly: said.tasksOnly };
  }

  /// Tells every other station of this one's workspaces what it says of itself (share.autoChats), where that changed
  /// since it last told them (and once a run): without waiting on them, one that did not answer told again by a later
  /// pass (`reconcileOnce`, its retries).
  /// `send`: told now (a pass of `reconcileOnce` tells them itself, waiting on them).
  notifyAutoChats(send = true): void {
    const self = this.autoSelf();
    const rosters = this.rosters();
    if (self === null || rosters === null) return;
    const said = JSON.stringify(self);
    if (said === this.autoSaid) return;
    const was = this.autoSaid;
    this.autoSaid = said;
    // (an account pool asked again as this station goes on or off the whitelist: what it lends by it follows)
    if (was !== null && this.pool.hosts.length > 0) this.poolListSoon();
    for (const peer of rosters.keys()) if (this.deps.itself?.(peer) !== true) this.autoUntold.add(peer);
    this.outboundChangeSeq++;
    if (send) void this.tellAuto(rosters);
  }

  /// Tells each station still to be told (`autoUntold`) what this station says of itself; false: one did not answer and
  /// is to be told again (one that refused, a station from before, is not).
  private async tellAuto(rosters: Map<string, string[]>): Promise<boolean> {
    const self = this.autoSelf();
    if (self === null) return true;
    let all = true;
    await Promise.all([...this.autoUntold].map(async (peer) => {
      if (!rosters.has(peer)) {
        this.autoUntold.delete(peer);
        return;
      }
      try {
        await this.deps.ask(peer, null, { method: "share.autoChats", ...self });
        this.autoUntold.delete(peer);
      } catch (e) {
        if (e instanceof Refused) this.autoUntold.delete(peer);
        else all = false;
      }
    }));
    return all;
  }

  // ── state ──

  /// The one copy of state.json in memory (read as the station starts, `constructor`): every change is made to it and
  /// written through, so a request answered while the shares are brought in line changes the same one.
  private state: State | null = null;
  private stateFile: PrivateFile | null = null;
  private lastWrittenState: string | null = null;
  private writingState: string | null = null;
  private stateWriteSeq = 0;

  private readState(): State {
    if (this.state) return this.state;
    try {
      const rawText = readFileSync(join(this.root, "state.json"), "utf8"); // sync: read once, before the station serves
      const s = JSON.parse(rawText);
      this.state = { hosted: isObject(s.hosted) ? s.hosted : {}, borrowed: isObject(s.borrowed) ? s.borrowed : {}, moved: isObject(s.moved) ? s.moved : {}, taken: isObject(s.taken) ? s.taken : {}, ...(isObject(s.autoPeers) ? { autoPeers: s.autoPeers } : {}) };
      const normalized = JSON.stringify(this.state, null, 2);
      if (rawText === normalized) this.lastWrittenState = normalized;
    } catch {
      this.state = { hosted: {}, borrowed: {}, moved: {} };
    }
    return this.state;
  }

  /// Written through off the station's thread, the latest only: a reader reading it from the disk (read/memory.ts) may
  /// find the one before for as long as the write takes.
  /// Once the state asked to be written is (what a reader of its file then finds).
  stateWritten(): Promise<void> {
    return this.stateFile?.written() ?? Promise.resolve();
  }

  private writeState(_s: State = this.readState()): void {
    const text = JSON.stringify(this.readState(), null, 2);
    if ((this.writingState === null && text === this.lastWrittenState) || text === this.writingState) return;
    this.stateFile ??= new PrivateFile(join(this.root, "state.json"));
    const seq = ++this.stateWriteSeq;
    this.lastWrittenState = null;
    this.writingState = text;
    void this.stateFile.write(text)
      .then(() => {
        if (this.stateWriteSeq === seq) {
          this.lastWrittenState = text;
          this.writingState = null;
        }
      })
      .catch((error) => {
        if (this.stateWriteSeq === seq) {
          this.writingState = null;
          this.lastWrittenState = null;
        }
        log.warn("share", "the shares' state not written", { error: (error as Error).message });
      });
  }

  private bumpHostChange(host: string): void {
    this.hostChangeSeq.set(host, (this.hostChangeSeq.get(host) ?? 0) + 1);
  }

  /// Edits config.json on behalf of Sharing's own internal reconcile/placement work without synchronously re-triggering
  /// Sharing's own `config.listen -> reconcile()` loop (other listeners still receive the change as before).
  private async updateOwnConfig(edit: (raw: Json) => void): Promise<void> {
    this.suppressConfigReconcile++;
    let pending: Promise<unknown>;
    try {
      pending = this.deps.config.updateSoon(edit);
    } finally {
      this.suppressConfigReconcile--;
    }
    await pending;
  }

  /// An edit of config.json taken only once it is on disk (`updateDurable`): what an account pool's copy no longer has
  /// here is never answered as done while the file still says it has it.
  private async updateOwnConfigDurable(edit: (raw: Json) => void): Promise<void> {
    this.suppressConfigReconcile++;
    let pending: Promise<unknown>;
    try {
      pending = this.deps.config.updateDurable(edit);
    } finally {
      this.suppressConfigReconcile--;
    }
    await pending;
  }

  private profiles(): Json[] {
    const raw = this.deps.config.raw();
    return Array.isArray(raw?.profiles) ? raw.profiles : [];
  }

  private home(p: Json): string {
    const home = String(p.home ?? `homes/${p.id}`);
    // Relative to the data directory unless rooted (as each machine roots paths: C:\… on Windows).
    return joinPath(this.deps.data, home);
  }

  /// The agents' skills of workspace `ws` (null: the home one's, where this station's own shared skills are): a joined
  /// one's made with its agent home (sessions/agent-home.ts `workspaceAgentHome`), or where a skill is linked into it.
  private skillsDir(ws: string | null = null): string {
    return join(workspaceAgentHomePath(this.deps.agentHome(), ws, this.deps.cloud.home()), "skills");
  }

  /// The skills this station shares: name → id and who may use it (an id alone: every station).
  private sharedSkills(): Record<string, { id: string; allow: string[] | null }> {
    const s = this.deps.config.raw()?.sharedSkills;
    if (!isObject(s)) return {};
    const out: Record<string, { id: string; allow: string[] | null }> = {};
    for (const [name, v] of Object.entries(s)) {
      if (typeof v === "string") out[name] = { id: v, allow: null };
      else if (isObject(v) && typeof v.id === "string") out[name] = { id: v.id, allow: Array.isArray(v.allow) ? v.allow : null };
    }
    return out;
  }

  /// Shared skills whose directory is gone: shared under the name it was renamed to (the same directory), or no longer
  /// once it is deleted. Not while there are no skills to look in (an agents' home moved).
  private async followSkills(state: State) {
    const skills = this.skillsDir();
    let names: string[];
    try {
      names = await readdir(skills);
    } catch {
      return;
    }
    const shared = this.sharedSkills();
    const gone: [string, { id: string; allow: string[] | null }][] = [];
    for (const entry of Object.entries(shared)) {
      try {
        await stat(join(skills, entry[0]));
      } catch {
        gone.push(entry);
      }
    }
    if (gone.length === 0) return;
    const free = new Map<string, string>();
    for (const name of names) {
      const key = name in shared ? null : await dirKey(join(skills, name));
      if (key !== null) free.set(key, name);
    }
    await this.updateOwnConfig((raw) => {
      const to: Json = isObject(raw.sharedSkills) ? raw.sharedSkills : {};
      for (const [name, { id }] of gone) {
        const key = state.hosted[id]?.dir;
        const now = key === undefined ? undefined : free.get(key);
        if (now !== undefined && portableName(now)) {
          to[now] = to[name];
          log.info("share", "a shared skill renamed is shared under its new name", { id, from: name, to: now });
        } else log.info("share", "a shared skill deleted is no longer shared", { id, name });
        delete to[name];
        this.stopWatch(`hosted:${name}`);
      }
      raw.sharedSkills = to;
    });
  }

  /// What this station shares now, by id: what it is and who may use it, as configured (nothing of it read).
  private shares(): Map<string, Shared> {
    const out = new Map<string, Shared>();
    const profiles = this.profiles();
    for (const p of profiles) {
      if (!isObject(p.share) || p.share.borrowed === true || typeof p.share.id !== "string") continue;
      const auto = p.share.allowAuto === true;
      out.set(p.share.id, { kind: "profile", name: String(p.name ?? p.id), allow: auto ? this.autoAllow(p.share.allow) : Array.isArray(p.share.allow) ? p.share.allow : null, ...(auto ? { allowAuto: true } : {}), profile: p });
    }
    for (const [name, { id, allow }] of Object.entries(this.sharedSkills())) out.set(id, { kind: "skill", name, allow, skill: name });
    // A profile an account pool lends and that is shared with no station of this one's workspaces: lent to the
    // pool's targets alone (`externalAllowed`), to none of them (`allow: []`).
    if (this.pool.role === "pool") {
      const byId = new Map(profiles.filter((x) => typeof x?.id === "string").map((x) => [x.id as string, x]));
      for (const lease of this.pool.leases) {
        if (out.has(lease.share_id)) continue;
        const p = byId.get(lease.profile_id);
        if (!p || (isObject(p.share) && typeof p.share.id === "string")) continue;
        out.set(lease.share_id, { kind: "profile", name: String(p.name ?? p.id), allow: [], profile: p, pool: true });
      }
    }
    return out;
  }

  /// What this station shares now, by id, with its content's hash (null: unreadable now), a skill's read by the program.
  private async ownShares(): Promise<Map<string, Own>> {
    const out = new Map<string, Own>();
    for (const [id, share] of this.shares()) {
      if (share.kind === "profile") {
        out.set(id, { ...share, hash: await this.profileHash(share.profile) });
        continue;
      }
      let hash: string | null = null;
      let unread: string | undefined;
      try {
        hash = (await this.readSkill(join(this.skillsDir(), share.skill!))).hash;
      } catch (e) {
        // (the station stopping: nothing is said of the skill)
        if (e instanceof MemoryProgramStopped) throw e;
        unread = e instanceof TooLarge ? "too-large" : "unreadable";
        log.warn("share", "a shared skill could not be read", { name: share.skill, error: (e as Error).message });
      }
      out.set(id, { ...share, hash, unread });
    }
    return out;
  }

  /// Updates `state.hosted` and file watchers for what this station currently shares, writing `state.json` through
  /// when anything changed so callers (`shareProfile`, `shareSkill`, `lendTo`) and `deps.changed()` see the new version
  /// once it is done, without waiting on slow or unanswered peers. One at a time with what else changes it (`serially`).
  private syncHosted(state: State = this.readState()): Promise<Map<string, Own>> {
    return this.serially(() => this.syncHostedNow(state));
  }

  private async syncHostedNow(state: State): Promise<Map<string, Own>> {
    const own = await this.ownShares();
    let dirty = false;
    for (const id of this.loginDirs.keys()) if (!own.has(id)) {
      this.stopWatch(`login:${id}`);
      this.loginDirs.delete(id);
    }
    // (a skill no longer shared: its watch, made again by a pass that read it before it stopped, stops)
    const skills = new Set([...own.values()].flatMap((now) => (now.kind === "skill" ? [`hosted:${now.skill}`] : [])));
    for (const key of [...this.watchers.keys()]) if (key.startsWith("hosted:") && !skills.has(key)) this.stopWatch(key);
    for (const [id, now] of own) {
      if (this.unannounced.has(id)) continue;
      if (now.kind === "skill") await this.watchHosted(now.skill!, join(this.skillsDir(), now.skill!));
      if (now.kind === "profile" && now.profile?.runtime === "codex" && now.profile?.access?.kind === "subscription") this.watchLogin(id, this.codexFile(now.profile));
      else if (this.loginDirs.has(id)) { this.stopWatch(`login:${id}`); this.loginDirs.delete(id); }
      const was = state.hosted[id];
      const hosted: Hosted = was ?? { version: 0, hash: "", kind: now.kind, name: now.name, allow: now.allow, told: {} };
      if (!was) dirty = true;
      if (now.hash === null) {
        if (hosted.unread !== now.unread) {
          hosted.unread = now.unread;
          dirty = true;
        }
        state.hosted[id] = hosted;
        continue;
      }
      if (hosted.unread !== undefined) {
        delete hosted.unread;
        dirty = true;
      }
      // Its name is part of what it is: a skill renamed is linked under its new name where it is copied.
      if (hosted.hash !== now.hash || hosted.name !== now.name) {
        hosted.version += 1;
        hosted.hash = now.hash;
        dirty = true;
      }
      if (now.kind === "skill") {
        const nextDir = (await dirKey(join(this.skillsDir(), now.skill!))) ?? hosted.dir;
        if (hosted.dir !== nextDir) {
          hosted.dir = nextDir;
          dirty = true;
        }
      }
      // Who may use it changed: every station it leaves out now is to be told so (-1), not only those down as told of
      // it: one the cloud's list left out a while is forgotten as told (reconcileOnce), and would keep its copy, told
      // nothing till it asked again (notOurs). Kept as it was till the stations are known, so that they are told then.
      const rosters = this.rosters();
      if (rosters !== null && JSON.stringify(hosted.allow) !== JSON.stringify(now.allow)) {
        if (!sameStations(Array.isArray(hosted.allow) ? hosted.allow : null, now.allow)) {
          for (const peer of rosters.keys()) {
            if (!(peer in hosted.told) && !this.mayUse(now.allow, peer) && this.deps.itself?.(peer) !== true) hosted.told[peer] = -1;
          }
        }
        hosted.allow = now.allow;
        dirty = true;
      }
      if (hosted.name !== now.name) {
        hosted.name = now.name;
        dirty = true;
      }
      state.hosted[id] = hosted;
    }
    // Written before anyone is told, so what they ask for is that version.
    if (dirty) {
      this.outboundChangeSeq++;
      this.writeState(state);
    }
    return own;
  }

  // ── running ──

  start() {
    // (what it says of itself told as it changes: its `acceptAutoChats` in the config, its mode in the cloud's word)
    this.stops.push(this.deps.cloud.listen(() => (this.outboundChangeSeq++, this.notifyAutoChats(), this.reconcile())));
    this.stops.push(this.deps.config.listen(() => {
      if (this.suppressConfigReconcile > 0) return;
      this.outboundChangeSeq++;
      this.notifyAutoChats();
      this.reconcile();
    }));
    this.notifyAutoChats();
    // (a consumer asks its account pools what it may borrow as each membership token comes: its workspaces said, or
    // its word renewed before the pools' copy of it ends, share/pool.ts `heard`)
    this.deps.cloud.onMembership = () => this.poolListSoon();
    this.reconcile();
  }

  /// Closed: nothing is followed from then on (a watch begun before, its directory still being looked at, is not made).
  private closed = false;

  async close() {
    this.closed = true;
    for (const stop of this.stops.splice(0)) stop();
    this.stopWatches();
    this.retry?.();
    this.retry = null;
    this.slotExpiryCancel?.();
    this.slotExpiryCancel = null;
    this.slotRenewCancel?.();
    this.slotRenewCancel = null;
    this.poolKeepStop?.();
    this.poolKeepStop = null;
    this.poolListRetryStop?.();
    this.poolListRetryStop = null;
    await this.poolLogins?.close();
    await this.time.close();
    await this.program.close();
    // (the links' turn, files alone, done; a pass still asking other stations is not waited for, its watches refused)
    await this.linkTurn;
    this.stopWatches();
    await this.stateWritten();
  }

  private stopWatches() {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    this.loginDirs.clear();
  }

  /// Brings what is here in line with what is configured and what the hosts say. Local state and file hashes run first
  /// without network waits; outbound peer notifications and inbound host pulls each run on their own per-station lane so
  /// an unanswered peer never delays updates to or from reachable stations.
  reconcile(): Promise<void> {
    const seq = ++this.reconcileSeq;
    const kicked = this.syncLocal()
      .then(() => {
        this.kickAllLanes(seq);
        this.kickPool();
      })
      .catch((e) => {
        log.warn("share", "bringing shares in line failed", { error: (e as Error).message });
      });
    return kicked.then(() => this.waitLanes());
  }

  private async waitLanes(): Promise<void> {
    while (this.localSyncing !== null || this.peerLanes.size > 0 || this.hostLanes.size > 0 || this.poolTelling !== null) {
      await Promise.all([
        ...(this.localSyncing ? [this.localSyncing] : []),
        ...(this.poolTelling ? [this.poolTelling.run] : []),
        ...[...this.peerLanes.values()].map((l) => l.run),
        ...[...this.hostLanes.values()].map((l) => l.run),
      ]);
    }
  }

  private syncLocal(): Promise<void> {
    if (this.localSyncing) {
      this.localAgain = true;
      return this.localSyncing;
    }
    this.localSyncing = Promise.resolve().then(async () => {
      do {
        this.localAgain = false;
        try {
          await this.syncLocalOnce();
        } catch (e) {
          log.warn("share", "bringing local shares in line failed", { error: (e as Error).message });
          this.scheduleRetry();
          break;
        }
      } while (this.localAgain && !this.closed);
    }).finally(() => (this.localSyncing = null));
    return this.localSyncing;
  }

  private async syncLocalOnce() {
    const me = this.me();
    if (me === null || this.deps.cloud.removed()) return;
    const rosters = this.rosters();
    const state = this.readState();
    await this.followSkills(state);
    if (rosters !== null) {
      if (this.autoSaid === null) this.notifyAutoChats(false);
      for (const peer of Object.keys(state.autoPeers ?? {})) if (!rosters.has(peer)) delete state.autoPeers![peer];
      for (const key of [...this.pendingPeers]) {
        const station = key.slice(key.indexOf(":") + 1);
        if (!rosters.has(station)) this.pendingPeers.delete(key);
      }
      for (const peer of [...this.peerFailedSeq.keys()]) if (!rosters.has(peer)) this.peerFailedSeq.delete(peer);
      for (const host of [...this.hostFailedSeq.keys()]) if (!rosters.has(host)) this.hostFailedSeq.delete(host);
      for (const host of [...this.hostChangeSeq.keys()]) if (!rosters.has(host)) this.hostChangeSeq.delete(host);
    }
    const own = await this.syncHosted(state);
    if (rosters !== null) {
      for (const hosted of Object.values(state.hosted)) {
        for (const peer of Object.keys(hosted.told)) if (!rosters.has(peer)) delete hosted.told[peer];
        for (const peer of Object.keys(hosted.missing ?? {})) if (!rosters.has(peer)) miss(hosted, peer, null);
      }
    }
    const itself = (station: string) => this.deps.itself?.(station) === true;
    for (const [id, hosted] of Object.entries(state.hosted)) {
      if (own.has(id)) continue;
      for (const peer of Object.keys(hosted.told)) {
        if (itself(peer) || (rosters !== null && !rosters.has(peer))) delete hosted.told[peer];
      }
      if (!this.shares().has(id) && Object.keys(hosted.told).length === 0) {
        delete state.hosted[id];
        this.clearHostedSlotsForShare(id);
      }
    }
    for (const [id, moved] of Object.entries(state.moved)) {
      moved.tell = moved.tell.filter((peer) => peer !== moved.to && !itself(peer) && (rosters === null || rosters.has(peer)));
      if (moved.tell.length === 0) delete state.moved[id];
    }
    this.poolLegacy();
    await this.dropUntrustedPool();
    if (rosters !== null) {
      for (const [id, had] of Object.entries(state.borrowed)) {
        if (had.pool === true) continue;
        if (!this.hostThere(had, rosters)) {
          log.info("share", "the station a share was from left the workspace; its copy is taken away", { id, host: had.host });
          delete state.borrowed[id];
          await this.drop(id, had);
        }
      }
    }
    for (const host of [...this.unreachable.keys()]) {
      // (a pool station trusted here is of another workspace, in no roster of this one's: it stays unreachable until
      // it answers)
      if (itself(host) || (rosters !== null && !rosters.has(host) && this.poolHostOf(host) === undefined)) this.unreachable.delete(host);
    }
    this.forgetTaken(state);
    this.writeState(state);
    await this.linkBorrowedSkills(state);
    if (this.pendingPeers.size === 0) this.retryMs = RETRY_MS;
    this.deps.changed();
  }

  private kickAllLanes(seq: number) {
    if (this.closed || this.me() === null || this.deps.cloud.removed()) return;
    const rosters = this.rosters();
    const state = this.readState();
    const itself = (station: string) => this.deps.itself?.(station) === true;
    if (rosters !== null) {
      // (each other station's records of the pool hosts of the workspaces both are in, met once a run where this
      // station keeps any of that workspace: share/pool.ts; one keeping none asks nobody, told by those that keep some)
      for (const [peer, of] of rosters) {
        if (itself(peer)) continue;
        for (const ws of of) {
          const r = this.pool.records[ws];
          if (r === undefined || (r.member === undefined && Object.keys(r.consoles ?? {}).length === 0)) continue;
          // (met for each workspace both are in: one they are in together later is met then)
          if (this.poolHostsMet.has(`${peer}\n${ws}`)) continue;
          this.poolHostsMet.add(`${peer}\n${ws}`);
          (this.poolHostsUntold.get(peer) ?? this.poolHostsUntold.set(peer, new Set()).get(peer)!).add(ws);
        }
      }
      const peers = new Set<string>(rosters.keys());
      for (const hosted of Object.values(state.hosted)) for (const p of Object.keys(hosted.told)) peers.add(p);
      for (const moved of Object.values(state.moved)) for (const p of moved.tell) peers.add(p);
      for (const p of this.autoUntold) peers.add(p);
      for (const p of this.poolHostsUntold.keys()) peers.add(p);
      for (const peer of peers) {
        if (!itself(peer) && rosters.has(peer)) {
          const failed = this.peerFailedSeq.get(peer);
          if (failed && failed.reconcileSeq >= seq && failed.changeSeq === this.outboundChangeSeq) continue;
          this.kickOutboundPeer(peer);
        }
      }
    }
    const hosts = new Set<string>();
    for (const [id, had] of Object.entries(state.borrowed)) {
      if (itself(had.host)) continue;
      if (rosters !== null && !this.hostThere(had, rosters)) continue;
      if (!had.stale && !had.pending && !had.profileUpdate && !had.resetPending?.length && this.checked.has(id)) continue;
      hosts.add(had.host);
    }
    for (const host of this.unreachable.keys()) {
      if (!itself(host)) hosts.add(host);
    }
    for (const host of hosts) {
      const failed = this.hostFailedSeq.get(host);
      if (failed && failed.reconcileSeq >= seq && failed.changeSeq === (this.hostChangeSeq.get(host) ?? 0)) continue;
      this.kickBorrowedHost(host);
    }
  }

  private kickOutboundPeer(peer: string) {
    if (this.closed) return;
    const existing = this.peerLanes.get(peer);
    if (existing) {
      existing.again = true;
      return;
    }
    const lane = { run: Promise.resolve(), again: false };
    lane.run = Promise.resolve().then(async () => {
      do {
        lane.again = false;
        const seqBefore = this.outboundChangeSeq;
        let res: { pending: boolean; progressed: boolean };
        try {
          res = await this.runOutboundPeerOnce(peer);
        } catch (e) {
          log.warn("share", "telling a station of shares failed", { peer: peer.slice(0, 8), error: (e as Error).message });
          this.peerFailedSeq.set(peer, { reconcileSeq: this.reconcileSeq, changeSeq: seqBefore });
          this.notePendingKey(`out:${peer}`, true);
          if (this.outboundChangeSeq === seqBefore) break;
          continue;
        }
        if (res.pending && !res.progressed) {
          this.peerFailedSeq.set(peer, { reconcileSeq: this.reconcileSeq, changeSeq: seqBefore });
          if (this.outboundChangeSeq === seqBefore) break;
        } else {
          this.peerFailedSeq.delete(peer);
        }
      } while (lane.again && !this.closed);
    }).finally(() => {
      if (this.peerLanes.get(peer) === lane) this.peerLanes.delete(peer);
    });
    this.peerLanes.set(peer, lane);
  }

  private kickBorrowedHost(host: string) {
    if (this.closed) return;
    const existing = this.hostLanes.get(host);
    if (existing) {
      existing.again = true;
      return;
    }
    const lane = { run: Promise.resolve(), again: false };
    lane.run = Promise.resolve().then(async () => {
      do {
        lane.again = false;
        const seqBefore = this.hostChangeSeq.get(host) ?? 0;
        let res: { pending: boolean; progressed: boolean };
        try {
          res = await this.runBorrowedHostOnce(host);
        } catch (e) {
          log.warn("share", "bringing borrowed shares from a host in line failed", { host: host.slice(0, 8), error: (e as Error).message });
          this.hostFailedSeq.set(host, { reconcileSeq: this.reconcileSeq, changeSeq: seqBefore });
          this.notePendingKey(`in:${host}`, true);
          if ((this.hostChangeSeq.get(host) ?? 0) === seqBefore) break;
          continue;
        }
        if (res.pending && !res.progressed) {
          this.hostFailedSeq.set(host, { reconcileSeq: this.reconcileSeq, changeSeq: seqBefore });
          if ((this.hostChangeSeq.get(host) ?? 0) === seqBefore) break;
        } else {
          this.hostFailedSeq.delete(host);
        }
      } while (lane.again && !this.closed);
    }).finally(() => {
      if (this.hostLanes.get(host) === lane) this.hostLanes.delete(host);
    });
    this.hostLanes.set(host, lane);
  }

  private notePendingKey(key: string, pending: boolean) {
    if (pending) {
      this.pendingPeers.add(key);
      this.scheduleRetry();
    } else {
      this.pendingPeers.delete(key);
      if (this.pendingPeers.size === 0) this.retryMs = RETRY_MS;
    }
  }

  private async runOutboundPeerOnce(peer: string): Promise<{ pending: boolean; progressed: boolean }> {
    if (this.localSyncing) await this.localSyncing;
    if (this.closed || this.me() === null || this.deps.cloud.removed()) return { pending: false, progressed: false };
    if (this.deps.itself?.(peer) === true) return { pending: false, progressed: false };
    let rosters = this.rosters();
    if (rosters === null || !rosters.has(peer)) {
      this.notePendingKey(`out:${peer}`, false);
      return { pending: false, progressed: false };
    }
    let pending = false;
    let progressed = false;
    if (this.autoUntold.has(peer)) {
      const self = this.autoSelf();
      if (self !== null) {
        try {
          await this.deps.ask(peer, null, { method: "share.autoChats", ...self });
          this.autoUntold.delete(peer);
          progressed = true;
        } catch (e) {
          if (e instanceof Refused) {
            this.autoUntold.delete(peer);
            progressed = true;
          } else pending = true;
        }
      }
    }
    if (this.poolHostsUntold.has(peer)) {
      if (await this.tellPoolHosts(peer, rosters)) progressed = true;
      else pending = true;
    }
    if ([...this.shares().values()].some((x) => x.allowAuto === true) && !this.autoPeersChecked.has(peer)) {
      try {
        await this.describeAuto(peer, rosters.get(peer)?.[0] ?? null);
        progressed = true;
        if (this.localSyncing) await this.localSyncing;
      } catch (e) {
        pending = true;
        log.info("share", "a station did not say whether it is on the workspace's whitelist", { station: peer.slice(0, 8), error: (e as Error).message });
      }
    }
    rosters = this.rosters();
    if (rosters === null || !rosters.has(peer)) {
      this.notePendingKey(`out:${peer}`, false);
      return { pending: false, progressed };
    }
    const state = this.readState();
    const own = this.shares();
    let dirty = false;
    const tell = async (ws: string | null, request: Json, hosted?: Hosted): Promise<Json | Error> => {
      try {
        const answer = (await this.deps.ask(peer, ws, request)) ?? {};
        progressed = true;
        if (hosted) {
          miss(hosted, peer, answer.hidden === true ? "same-name" : null);
          dirty = true;
        }
        return answer;
      } catch (e) {
        pending = true;
        log.info("share", "a station could not be told of a share", { id: request.id, peer, by: whoSaid(e), error: (e as Error).message });
        if (hosted && e instanceof Refused) {
          miss(hosted, peer, /bad skill name/.test(e.message) ? "name" : "refused");
          dirty = true;
        }
        return e as Error;
      }
    };
    const tasks: Promise<void>[] = [];
    for (const [id, now] of own) {
      if (this.unannounced.has(id)) continue;
      const hosted = state.hosted[id];
      if (!hosted || hosted.unread !== undefined) continue;
      const ws = this.reach(now, peer, rosters);
      if (ws !== null && this.mayUse(now.allow, peer)) {
        const version = hosted.version;
        if (hosted.told[peer] === version) continue;
        tasks.push(
          tell(ws, { method: "share.changed", id, kind: now.kind, name: now.name, version, allow: now.allow, ...(now.allowAuto ? { allowAuto: true } : {}) }, hosted).then((r) => {
            if (!(r instanceof Error)) {
              hosted.told[peer] = version;
              dirty = true;
            }
          }),
        );
      } else {
        if (hosted.missing && peer in hosted.missing) {
          miss(hosted, peer, null);
          dirty = true;
        }
        if (peer in hosted.told) {
          tasks.push(
            tell(null, { method: "share.changed", id, gone: true }).then((r) => {
              if (!(r instanceof Error)) {
                delete hosted.told[peer];
                dirty = true;
              }
            }),
          );
        }
      }
    }
    for (const [id, hosted] of Object.entries(state.hosted)) {
      if (own.has(id) || !(peer in hosted.told)) continue;
      tasks.push(
        tell(null, { method: "share.changed", id, gone: true }).then((r) => {
          if (!(r instanceof Error)) {
            delete hosted.told[peer];
            if (!this.shares().has(id) && Object.keys(hosted.told).length === 0) {
              delete state.hosted[id];
              this.clearHostedSlotsForShare(id);
            }
            dirty = true;
          }
        }),
      );
    }
    for (const [id, moved] of Object.entries(state.moved)) {
      if (peer === moved.to || !moved.tell.includes(peer)) continue;
      tasks.push(
        tell(null, { method: "share.changed", id, host: moved.to }).then((r) => {
          if (!(r instanceof Error)) {
            moved.tell = moved.tell.filter((p) => p !== peer);
            if (moved.tell.length === 0) delete state.moved[id];
            dirty = true;
          }
        }),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
    if (dirty) {
      this.writeState(state);
      this.deps.changed();
    }
    this.notePendingKey(`out:${peer}`, pending);
    return { pending, progressed };
  }

  private async runBorrowedHostOnce(host: string): Promise<{ pending: boolean; progressed: boolean }> {
    if (this.localSyncing) await this.localSyncing;
    if (this.closed || this.me() === null || this.deps.cloud.removed()) return { pending: false, progressed: false };
    if (this.deps.itself?.(host) === true) {
      this.unreachable.delete(host);
      this.notePendingKey(`in:${host}`, false);
      return { pending: false, progressed: false };
    }
    const rosters = this.rosters();
    const state = this.readState();
    const wasUnreachable = this.unreachable.has(host);
    let pending = false;
    let progressed = false;
    let hostTransportFailed = false;
    let skillFetched = false;
    let dirty = false;

    for (const [id, had] of Object.entries(state.borrowed)) {
      if (had.host !== host) continue;
      if (rosters !== null && !this.hostThere(had, rosters)) {
        log.info("share", "the station a share was from left the workspace; its copy is taken away", { id, host: had.host });
        delete state.borrowed[id];
        await this.drop(id, had);
        dirty = true;
        progressed = true;
        continue;
      }
      if (!had.stale && !had.pending && !had.profileUpdate && !had.resetPending?.length && this.checked.has(id)) continue;
      try {
        for (const key of [...(had.resetPending ?? [])]) {
          try {
            await this.askHost(had.host, this.askIn(had), { method: "share.quotaReset", id, key });
            had.resetPending = had.resetPending?.filter((p) => p !== key);
            this.writeState(state);
            progressed = true;
          } catch (e) {
            pending = true;
            log.info("share", "an allowance reset could not be sent to its host", { id, host: had.host, by: whoSaid(e), error: (e as Error).message });
            break;
          }
        }
        if (had.pending && had.kind === "skill") {
          await this.sendSkillEdit(id, had);
          dirty = true;
          progressed = true;
        }
        if (!had.stale && !had.profileUpdate) {
          const now = await this.askHost(had.host, this.askIn(had), { method: "share.version", id, ...(had.kind === "skill" ? { hidden: !(await this.skillLinked(id, had)) } : {}) });
          this.unreachable.delete(had.host);
          if (typeof now?.slotEpoch === "string") this.noteHostSlotEpoch(had.host, now.slotEpoch);
          if (typeof now?.moved === "string") {
            had.host = now.moved;
            had.stale = true;
            this.writeState(state);
            this.bumpHostChange(now.moved);
            this.kickBorrowedHost(now.moved);
            progressed = true;
            continue;
          } else if (now?.version === had.version &&
              (now?.modelPolicy !== "allowlist" || had.kind !== "profile" ||
                this.profiles().some((p) => p.share?.id === id && p.share?.borrowed === true && allowlistProfile(p)))) {
            if (had.kind === "profile") this.ensureHostSlotsSynced(had.host);
            if (!this.checked.has(id)) {
              this.checked.add(id);
              progressed = true;
            }
            continue;
          }
        }
        let firstProfile = false;
        if (had.stale || !had.profileUpdate) {
          const got = await this.askHost(had.host, this.askIn(had), { method: "share.get", id });
          this.unreachable.delete(had.host);
          // (heard of again while it was asked for: taken away, or changed, `heard` putting a copy marked stale in its
          // place, which the pass `heard` asks for fetches; what came here is not placed, nor its allowance's reset
          // counted, twice)
          if (state.borrowed[id] !== had) continue;
          if (had.kind === "profile") {
            if (typeof got?.slotEpoch === "string") this.noteHostSlotEpoch(had.host, got.slotEpoch);
            this.applyBorrowedSlotSnapshot(id, got?.otherActive, got?.hostCap);
            this.ensureHostSlotsSynced(had.host);
            await this.placedHome(await this.placeProfile(id, had, got));
            // (lent meanwhile, or heard of again, while it was placed: that one's copy in its place, as above)
            if (state.borrowed[id] !== had) continue;
            const revision = Number(got?.quotaRevision ?? 0);
            if (had.version >= 0) had.profileUpdate = { reset: revision > (had.quotaRevision ?? 0) || had.profileUpdate?.reset === true };
            else firstProfile = true;
            had.quotaRevision = revision;
          } else {
            await this.placeSkill(id, had, got);
            skillFetched = true;
            if (state.borrowed[id] !== had) continue;
          }
          had.version = Number(got?.version ?? 0);
          had.allow = Array.isArray(got?.allow) ? got.allow : null;
          if (got?.allowAuto === true) had.allowAuto = true;
          else delete had.allowAuto;
          had.stale = false;
          this.writeState(state);
          dirty = true;
          progressed = true;
        }
        if (firstProfile) {
          const profile = this.profiles().find((p) => p.share?.id === id && p.share?.borrowed === true);
          if (profile) this.deps.profileAdded?.(String(profile.id));
        }
        if (had.profileUpdate) {
          const profile = this.profiles().find((p) => p.share?.id === id && p.share?.borrowed === true);
          if (profile) await this.deps.profileChanged?.(String(profile.id), had.profileUpdate.reset);
          delete had.profileUpdate;
          this.writeState(state);
          dirty = true;
          progressed = true;
        }
        this.checked.add(id);
      } catch (e) {
        if (notOurs(e)) {
          log.info("share", "its host says a share is not this station's; its copy is taken away", { id, host: had.host });
          this.unreachable.delete(had.host);
          delete state.borrowed[id];
          await this.drop(id, had);
          this.writeState(state);
          dirty = true;
          progressed = true;
          continue;
        }
        pending = true;
        if (!(e instanceof Refused)) hostTransportFailed = true;
        this.unreachable.set(had.host, this.time.now());
        log.info("share", "a share could not be had from its host", { id, host: had.host, by: whoSaid(e), error: (e as Error).message });
      }
    }

    if (this.unreachable.has(host) && !hostTransportFailed) {
      const borrowed = this.profiles().find((p) => this.borrowedSubscription(p) && p.share.host === host);
      if (!borrowed) {
        this.unreachable.delete(host);
      } else {
        try {
          await this.askHost(host, null, { method: "share.status", id: borrowed.share.id });
          this.unreachable.delete(host);
        } catch {
          pending = true;
        }
      }
    }
    if (wasUnreachable && !this.unreachable.has(host)) {
      progressed = true;
      this.deps.recheck?.(host);
    }
    if (dirty) this.writeState(state);
    if (skillFetched) await this.linkBorrowedSkills(state);
    if (dirty || skillFetched || (wasUnreachable && !this.unreachable.has(host))) this.deps.changed();
    this.notePendingKey(`in:${host}`, pending);
    return { pending, progressed };
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry !== null) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    this.retry = this.time.after(wait, () => {
      this.retry = null;
      void this.reconcile();
    });
  }

  // ── copies of others' shares ──

  /// The copy's profile made or changed in config.json, taken at once and written before what its caller changes of
  /// the state: its home, for `placedHome` to make.
  private async placeProfile(id: string, had: Borrowed, got: Json): Promise<string | null> {
    const given = isObject(got?.profile) ? got.profile : null;
    if (!given) throw new Error("the host sent no profile");
    if (given.runtime === "acp" || given.acp !== undefined) throw new Said(code("station.share.acpLocalOnly"));
    this.borrowedCopilot.forget(id);
    await this.updateOwnConfig((raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      // (an account pool's copy is only ever its own: never a profile of this station's that goes by the same share,
      // which keeps its id, home and login; it has an id and home of its own)
      const mine = (p: Json) => isObject(p?.share) && p.share.id === id && (had.pool !== true || (p.share.borrowed === true && p.share.origin === "pool"));
      if (had.pool === true && list.some((p) => isObject(p?.share) && p.share.id === id && !mine(p))) throw new Error("a profile of this station's goes by that share");
      const at = list.findIndex(mine);
      // One kept from before (a station that handed it over keeps its id and home: its chats go on with it).
      // (a pool's copy never takes an id or home a profile here has: `pool-<share>`, then `-2`, `-3`…)
      let fresh = id;
      if (had.pool === true) {
        // (by the directory each home is, rooted or not: two ways of writing one are one)
        const dirOf = (p: Json) => resolve(this.home(p));
        const taken = (x: string) => list.some((p) => String(p?.id) === x || dirOf(p) === dirOf({ id: x, home: `homes/${x}` }));
        fresh = `pool-${id}`;
        for (let n = 2; at < 0 && taken(fresh); n++) fresh = `pool-${id}-${n}`;
      }
      const local = at >= 0 ? String(list[at].id) : fresh;
      const home = at >= 0 && typeof list[at].home === "string" ? list[at].home : `homes/${fresh}`;
      const made: Json = { ...portable(given), id: local, home, share: { id, borrowed: true, host: had.host } };
      // Lent by an account pool of another workspace: said so, serving the workspaces it lends to
      // alone, with no environment of its host's.
      if (had.pool === true) {
        made.share.origin = "pool";
        if (had.hostWorkspace !== undefined) made.share.hostWorkspace = had.hostWorkspace;
        if (had.poolName !== undefined) made.share.poolName = had.poolName;
        made.env = {};
      }
      // Disabled by its host (kept apart from a pause here, so that the host enabling it again does not end the pause);
      // paused on this station (accounts/index.ts putProfile): still, as the host changes it.
      if (given.enabled === false || got.enabled === false) {
        made.share.hostOff = true;
        made.enabled = false;
      }
      if (got.policyUpgrade === true) made.share.policyUpgrade = true;
      if (at >= 0 && isObject(list[at].share) && list[at].share.paused === true) {
        made.share.paused = true;
        made.enabled = false;
      }
      if (typeof got.email === "string") made.share.email = got.email;
      // The workspaces it may serve here (none said: a host of before, as before).
      if (Array.isArray(got.workspaces)) made.share.workspaces = got.workspaces.filter((w: unknown) => typeof w === "string");
      if (had.pool === true) {
        made.share.workspaces = poolAses(had);
        const prev = list[at];
        if (
          got.policyUpgrade !== true &&
          isObject(given.access) &&
          given.access.kind === "subscription" &&
          samePoolCopy(prev, made) &&
          isObject(prev.share.poolLocal)
        ) {
          made.share.poolLocal = structuredClone(prev.share.poolLocal);
        }
      }
      if (!isObject(made.env)) made.env = {};
      if (at >= 0) list[at] = made;
      else list.push(made);
      raw.profiles = list;
    });
    const placed = this.profiles().find((p) => isObject(p.share) && p.share.id === id && (had.pool !== true || p.share.origin === "pool"));
    return placed ? this.home(placed) : null;
  }

  private async placedHome(home: string | null) {
    if (home !== null) await mkdir(home, { recursive: true });
  }

  private mirror(id: string) {
    return join(this.root, id, "skill");
  }

  private async placeSkill(id: string, had: Borrowed, got: Json) {
    if (!isObject(got?.files)) throw new Error("the host sent no files");
    this.stopWatch(`borrowed:${id}`);
    await this.program.ask("skillWrite", { dir: this.mirror(id), files: got.files });
    had.hash = String(got.hash ?? "");
  }

  /// Wait for sessions and shared driver hosts (e.g. Codex app-server) using withdrawn profiles to retire, bounded
  /// so a wedged runtime cannot stall a mesh `share.changed { gone: true }` RPC forever.
  private async retireProfiles(ids: string[], workspaces?: readonly string[]): Promise<void> {
    if (!this.deps.profileGone || ids.length === 0) return;
    let stop: () => void = () => {};
    const done = Promise.all(ids.map((pid) =>
      this.deps.profileGone!(pid, workspaces).catch((error) => log.warn("share", "retiring sessions off a withdrawn profile failed", { profile: pid, error: (error as Error).message })),
    ));
    const bounded = new Promise<boolean>((resolve) => {
      stop = this.time.after(10_000, () => resolve(false)); // timer: a deadline for retiring sessions on a withdrawn profile
    });
    const inTime = await Promise.race([done.then(() => true), bounded]);
    stop();
    if (!inTime) {
      log.warn("share", "retiring sessions off a withdrawn profile timed out; continuing", { profiles: ids, ...(workspaces ? { workspaces: [...workspaces] } : {}) });
    }
  }

  /// A copy taken away (already gone from the state): its profile, or its skill's link and files.
  private async drop(id: string, had: Borrowed) {
    // (what is lent of it from now on is let go of as it comes: `poolStands`)
    if (had.pool === true) this.poolGen.set(id, (this.poolGen.get(id) ?? 0) + 1);
    this.borrowedCopilot.forget(id);
    if (had.kind === "profile" && had.pool === true) await this.purgeLent(id);
    if (had.kind === "profile") {
      this.borrowedOtherActive.delete(id);
      this.borrowedHostCap.delete(id);
      for (const [session, held] of [...this.borrowedHeldSlots.entries()]) {
        if (held.shareId === id) this.releaseBorrowedSlot(session);
      }
      const removedIds: string[] = [];
      // (a pool's copy: taken away on disk before it is said taken away)
      await (had.pool === true ? this.updateOwnConfigDurable.bind(this) : this.updateOwnConfig.bind(this))((raw) => {
        const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
        raw.profiles = list.filter((p: Json) => {
          const match = isObject(p?.share) && p.share.id === id && p.share.borrowed === true && (had.pool !== true || p.share.origin === "pool");
          if (match && typeof p.id === "string" && !removedIds.includes(p.id)) removedIds.push(p.id);
          return !match;
        });
      });
      await this.retireProfiles(removedIds);
      return;
    }
    this.stopWatch(`borrowed:${id}`);
    await this.linking(async () => {
      // (again in its turn: a watch made before it came, by a pass that saw the copy still there, stops too)
      this.stopWatch(`borrowed:${id}`);
      await this.unlinkSkillNow(id, had);
      await rm(join(this.root, id), { recursive: true, force: true });
    });
  }

  /// The slots held here of pool copy `id` as a workspace no longer among `ases`: let go of here, never renewed as another.
  private dropHeldAs(id: string, ases: string[]) {
    for (const [session, held] of [...this.borrowedHeldSlots.entries()]) {
      if (held.shareId === id && held.as !== undefined && !ases.includes(held.as)) this.borrowedHeldSlots.delete(session);
    }
  }

  /// An account pool's copy here serving workspaces `ases` of this station's alone, kept so at once (config.json), not
  /// when it is next fetched.
  private async narrowPoolCopy(id: string, ases: string[]): Promise<void> {
    const affectedIds: string[] = [];
    const removedSet = new Set<string>();
    await this.updateOwnConfigDurable((raw) => {
      raw.profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).map((p: Json) => {
        if (!isObject(p?.share) || p.share.id !== id || p.share.origin !== "pool") return p;
        if (typeof p.id === "string" && !affectedIds.includes(p.id)) affectedIds.push(p.id);
        const prevWs = Array.isArray(p.share.workspaces) ? p.share.workspaces.filter((w: unknown): w is string => typeof w === "string") : [];
        for (const w of prevWs) if (!ases.includes(w)) removedSet.add(w);
        const nextShare = { ...p.share, workspaces: [...ases] };
        if (!sameWorkspaceSet(p.share.workspaces, ases)) delete nextShare.poolLocal;
        return { ...p, share: nextShare };
      });
    });
    if (affectedIds.length > 0 && removedSet.size > 0) {
      await this.retireProfiles(affectedIds, [...removedSet]);
    }
  }

  /// What an account pool lent a copy here, let go with it (its lease taken back): the Claude token kept in memory, a
  /// Codex login and an Antigravity CLI sign-in written into its home, a Copilot credential (`borrowedCopilot`).
  private async purgeLent(id: string) {
    this.borrowedCopilot.forget(id);
    const p = this.profiles().find((x) => isObject(x?.share) && x.share.id === id && x.share.borrowed === true && x.share.origin === "pool");
    if (!p) return;
    this.lentClaude.delete(String(p.id));
    const home = this.home(p);
    await rm(join(home, "mar-codex.token"), { force: true }).catch(() => {});
    await rm(join(home, "auth.json"), { force: true }).catch(() => {});
    await rm(agyToken(home), { force: true }).catch(() => {});
  }

  /// The copied skills' links made and taken away one at a time (`linkBorrowedSkills`, `drop`, `unlinkSkill`), so that
  /// none is made to a copy while it is taken away, each looking at the state as it is when its turn comes.
  private linkTurn: Promise<unknown> = Promise.resolve();

  private linking<T>(f: () => Promise<T>): Promise<T> {
    const run = this.linkTurn.then(f, f);
    this.linkTurn = run.catch(() => {});
    return run;
  }

  /// A copied skill's link under its name, if it is this copy's (`had`: as it was, its name the one it was linked by).
  private unlinkSkill(id: string, had: Borrowed): Promise<void> {
    return this.linking(() => this.unlinkSkillNow(id, had));
  }

  private async unlinkSkillNow(id: string, had: Borrowed) {
    const at = join(this.skillsDir(this.askIn(had)), had.name);
    const now = await entryAt(at);
    if (now !== null && now !== "other" && now.link === this.mirror(id)) await unlink(at).catch(() => {});
  }

  /// Each copied skill linked under its name into the agents' skills of the workspace it was had in, unless one of that
  /// workspace's own has it; edits to the copy followed.
  private linkBorrowedSkills(state: State): Promise<void> {
    return this.linking(async () => {
      for (const id of Object.keys(state.borrowed)) {
        const had = state.borrowed[id];
        if (had?.kind !== "skill") continue;
        const target = this.mirror(id);
        if (!(await stat(target).then(() => true, () => false))) continue;
        try {
          const skills = this.skillsDir(this.askIn(had));
          const at = join(skills, had.name);
          const there = await entryAt(at);
          // (taken away or renamed while its copy was looked at: `drop` or `heard` has it now)
          if (state.borrowed[id] !== had || had.kind !== "skill" || join(skills, had.name) !== at) continue;
          if (there === null) {
            await mkdir(skills, { recursive: true });
            // Where links are refused, a junction will do: its target is the copy's own directory, which stays where it is.
            await link(target, at, { junction: true });
            // Its host hears it is shown here (it may have been told otherwise).
            if (this.checked.delete(id)) {
              this.bumpHostChange(had.host);
              this.kickBorrowedHost(had.host);
            }
          } else if (there === "other" || there.link !== target) continue;
        } catch (e) {
          // This copy's alone: the others are linked all the same.
          log.warn("share", "a shared skill could not be linked", { id, name: had.name, error: (e as Error).message });
          continue;
        }
        await this.watchBorrowed(id, target);
      }
    });
  }

  /// Whether something else is under a copied skill's name here (one of this station's own, or another's copy).
  private async nameTaken(had: Borrowed): Promise<boolean> {
    try {
      return (await entryAt(join(this.skillsDir(this.askIn(had)), had.name))) !== null;
    } catch {
      return false;
    }
  }

  /// Whether a copied skill shows under its name here (one of this station's own of that name wins).
  private async skillLinked(id: string, had: Borrowed): Promise<boolean> {
    try {
      const now = await entryAt(join(this.skillsDir(this.askIn(had)), had.name));
      return now !== null && now !== "other" && now.link === this.mirror(id);
    } catch {
      return false;
    }
  }

  // ── edits followed ──

  private stopWatch(key: string) {
    this.watchers.get(key)?.close();
    this.watchers.delete(key);
  }

  /// `still`: whether it is still to be followed once its directory was looked at (it may have stopped meanwhile).
  private async watchDir(key: string, dir: string, then: () => void, still: () => boolean) {
    if (this.closed || this.watchers.has(key) || !(await stat(dir).then(() => true, () => false))) return;
    // (closed, no longer to be followed, or one begun meanwhile for the same key follows it already)
    if (this.closed || !still() || this.watchers.has(key)) return;
    // Its directories each watched, not what a program made beside its files (ops/follow.ts says why).
    const tree: FollowedTree = new FollowedTree({
      root: dir,
      into: (rel) => rel.split("/").every((n) => !SKIPPED.has(n)),
      most: SKILL_DIRS_MOST,
      changed: () => {
        this.settle.get(key)?.();
        this.settle.set(key, this.time.after(SETTLE_MS, () => (this.settle.delete(key), void tree.scan(), then()))); // timer: a debounce of a burst
      },
      // Failing later (macOS turning it down: EMFILE): dropped, for the next reconcile to follow it again.
      failed: (e) => {
        log.warn("share", "a shared skill's directory no longer followed", { dir, error: e.message });
        if (this.watchers.get(key) === tree) this.stopWatch(key);
      },
    });
    this.watchers.set(key, tree);
    void tree.scan().then((r) => {
      if (r.failed === undefined) return;
      log.warn("share", "a shared skill's directory cannot be followed", { dir, error: r.failed.message });
      if (this.watchers.get(key) === tree) this.stopWatch(key);
    });
  }

  private watchHosted(name: string, dir: string): Promise<void> {
    return this.watchDir(`hosted:${name}`, dir, () => void this.reconcile(), () => name in this.sharedSkills());
  }

  /// Follow the directory, not auth.json itself: Codex replaces the file when it signs in or renews.
  private watchLogin(id: string, file: string) {
    const key = `login:${id}`;
    if (this.closed || (this.loginDirs.get(id) === file && this.watchers.has(key))) return;
    this.stopWatch(key);
    this.loginDirs.delete(id);
    try {
      const w = watch(dirname(file), { persistent: false }, (_event, name) => {
        if (name !== null && String(name) !== basename(file)) return;
        this.settle.get(key)?.();
        this.settle.set(key, this.time.after(SETTLE_MS, () => (this.settle.delete(key), void this.reconcile())));
      });
      w.on("error", () => { if (this.watchers.get(key) === w) this.stopWatch(key); });
      this.watchers.set(key, w);
      this.loginDirs.set(id, file);
    } catch { /* The profile's home may not exist until it is signed in. */ }
  }

  private watchBorrowed(id: string, dir: string): Promise<void> {
    const key = `borrowed:${id}`;
    return this.watchDir(key, dir, () => {
      if (!this.readState().borrowed[id]) return;
      // (read while no new copy is placed: placing one stops this watch first, and what it read then is not an edit)
      const watching = this.watchers.get(key);
      void this.readSkill(dir).then(({ hash }) => {
        const state = this.readState();
        const had = state.borrowed[id];
        if (!had || this.watchers.get(key) !== watching || hash === had.hash) return;
        had.pending = true;
        this.bumpHostChange(had.host);
        this.writeState(state);
        void this.reconcile();
      }, () => {});
    }, () => this.readState().borrowed[id] !== undefined);
  }

  /// An edit made to a copied skill, sent to its host on the version it was made on.
  private async sendSkillEdit(id: string, had: Borrowed) {
    const { hash, files } = await this.readSkill(this.mirror(id), true);
    const answer = await this.deps.ask(had.host, this.askIn(had), { method: "share.put", id, base: had.version, files });
    had.pending = false;
    had.hash = hash;
    if (typeof answer?.version === "number") had.version = answer.version;
    // On an older copy: the host's is fetched, the edit beside it.
    if (answer?.conflict === true) had.stale = true;
  }

  // ── what others ask (share.*) ──

  /// A request of another station of one of the station's workspaces (the transport checked it is one), made in
  /// `workspace` (none said: the home one).
  async handle(peer: string, request: Json, workspace?: string): Promise<Json> {
    const method = String(request?.method ?? "");
    const id = String(request?.id ?? "");
    if (method === "share.copilotInvalidate") {
      if (this.readState().borrowed[id]?.host === peer) this.borrowedCopilot.forget(id);
      return { heard: true };
    }
    if (method === "share.changed") {
      // (one this station is handing over as it is told: heard once the hand-over is done here, so a word of the new
      // host's, its share undone as the login came home, is not heard by the station that still hosts it, then lost)
      const moving = this.moveDone.get(id);
      if (moving !== undefined) await moving;
      return this.heard(peer, id, request, workspace ?? this.deps.cloud.home());
    }
    if (method === "share.take" || method === "share.takeModelPolicy") {
      if (allowlistProfile(request.profile) && method !== "share.takeModelPolicy") throw new Error(MODEL_POLICY_UPGRADE);
      return this.take(peer, request);
    }
    if (method === "share.borrow" || method === "share.borrowModelPolicy") {
      if (allowlistProfile(request.profile) && method !== "share.borrowModelPolicy") throw new Error(MODEL_POLICY_UPGRADE);
      return this.borrow(peer, id, request);
    }
    // Another station says whether it is on the workspace's whitelist (takes automatically assigned chats, and not
    // only tasks), as that changed: who may use what follows the whitelist here changes with it.
    if (method === "share.autoChats") {
      this.heardAuto(peer, request?.acceptAutoChats === true && request?.tasksOnly !== true);
      return { heard: true };
    }
    if (method === "share.slots") return this.heardSlots(peer, id, request);
    if (method === "share.slotRelease") return this.handleSlotRelease(peer, id, request);
    if (method === "share.slotRenew") return this.handleSlotRenew(peer, request);
    // Another station of a workspace says its records of the workspace's pool hosts (share/pool.ts).
    if (method === "share.poolHosts") {
      const ws = typeof request?.workspace === "string" ? request.workspace : workspace ?? this.deps.cloud.home();
      if (ws === null || (workspace !== undefined && workspace !== ws)) throw new Error("not a station of that workspace");
      return this.heardPoolHosts(peer, ws, request);
    }
    const state = this.readState();
    const moved = state.moved[id];
    if (moved && method === "share.version") return { moved: moved.to };
    let own = this.shares().get(id);
    if (!own) throw new Error(NOT_SHARED);
    // One that follows the whitelist, asked by a station not heard from (this station just started, say): that one
    // asked first. Not answered, refused for now (its copy kept), never as not its (NOT_FOR_IT).
    if (own.allowAuto === true && !this.mayUse(own.allow, peer) && state.autoPeers?.[peer] === undefined) {
      try {
        await this.describeAuto(peer, workspace ?? null);
      } catch {
        throw new Error(AUTO_UNKNOWN);
      }
      own = this.shares().get(id);
      if (!own) throw new Error(NOT_SHARED);
    }
    // Who may use it is this station's own word, said as such (a copy is taken away on it, notOurs); where a station
    // is, the cloud's list (not known, or leaving it out a while): refused apart, a copy kept on that.
    if (!this.mayUse(own.allow, peer)) throw new Error(NOT_FOR_IT);
    const rosters = this.rosters();
    if (rosters === null) throw new Error(STATIONS_UNKNOWN);
    if (this.reach(own, peer, rosters) === null) throw new Error(NOT_THERE);
    const version = state.hosted[id]?.version ?? 0;
    if (method === "share.version") {
      // A copy of a skill not shown there, as one of that station's own has its name (or shown again).
      const hosted = state.hosted[id];
      if (hosted && typeof request.hidden === "boolean" && (hosted.missing?.[peer] ?? null) !== (request.hidden ? "same-name" : null)) {
        miss(hosted, peer, request.hidden ? "same-name" : null);
        this.writeState(state);
        this.deps.changed();
      }
      return { version, slotEpoch: this.slotEpoch, ...(allowlistProfile(own.profile) ? { modelPolicy: "allowlist" } : {}) };
    }
    if (own.kind === "profile") return this.answerProfile(peer, id, own, method, request, null);
    {
      const dir = join(this.skillsDir(), own.skill!);
      if (method === "share.get") {
        // (its version as it is when its files are read: not between a change read and its version raised)
        return this.serially(async () => {
          const { hash, files } = await this.readSkill(dir, true);
          const now = state.hosted[id]?.version ?? 0;
          this.told(id, peer, now);
          return { version: now, hash, files, allow: own.allow };
        });
      }
      if (method === "share.put") return this.takeEdit(peer, id, own.skill!, dir, request);
    }
    throw new Error(`unknown share request ${method}`);
  }

  /// What a station that may use profile share `id` asks of it (`own`): a station of this one's workspaces, or a
  /// target of an account pool's lease (`as`: the workspace it borrows for, share/pool.ts), each checked before.
  private async answerProfile(peer: string, id: string, own: Shared, method: string, request: Json, as: string | null): Promise<Json> {
    const state = this.readState();
    const p = own.profile!;
    /// Still lent to `peer` now (asked again after a wait: a lease taken back meanwhile is refused).
    const stillFor = (current: Shared | undefined) =>
      current !== undefined && current.profile?.id === p.id && (as !== null ? this.externalAllowed(id, as, peer) : this.mayUse(current.allow, peer) && this.reach(current, peer) !== null);
    if (method === "share.get") {
      // (its account read first: the rest as it is when this answers, its version and allowance's revision of one
      // moment, not a version from before a reset with the reset's revision)
      const email = p.access?.kind === "subscription" ? await this.emailOf(p) : null;
      const now = this.shares().get(id);
      if (now?.kind !== "profile") throw new Error("this station does not share that");
      if (as !== null && !stillFor(now)) throw new Error(NOT_FOR_IT);
      const at = state.hosted[id]?.version ?? 0;
      const supported = readsModelPolicy(request);
      const sent = profileForBorrower(now.profile, supported);
      const policyOff = !supported && allowlistProfile(now.profile);
      // It has a copy now: it is told when this one changes. (A pool's target is counted as having it only once it says
      // it has put it in place, answering `share.changed`: `tellPoolOnce`.)
      if (as === null) this.told(id, peer, at);
      const accountKey = this.resolveAccountKey(now.profile);
      const hostCap = this.resolveAccountCap(now.profile) ?? null;
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.answeredSlots(id, peer, `${otherActive}:${hostCap ?? ""}`);
      // (to a pool's target: no environment of this station's, the workspace it borrows for alone)
      if (as !== null) return { version: at, profile: { ...sent, env: {} }, ...(policyOff ? { enabled: false, policyUpgrade: true } : {}), email, allow: null, workspaces: [as], quotaRevision: state.hosted[id]?.quotaRevision ?? 0, otherActive, hostCap, slotEpoch: this.slotEpoch };
      return { version: at, profile: sent, ...(policyOff ? { enabled: false, policyUpgrade: true } : {}), email, allow: now.allow, ...(now.allowAuto ? { allowAuto: true } : {}), workspaces: this.sharedIn(now.profile), quotaRevision: state.hosted[id]?.quotaRevision ?? 0, otherActive, hostCap, slotEpoch: this.slotEpoch };
    }
    const currentPolicyAllows = (profile: Json) =>
      !allowlistProfile(profile) || (readsModelPolicy(request) && request.policyFingerprint === policyFingerprint(profile));
    if (method === "share.slotClaim") {
      if (!currentPolicyAllows(p) || p.enabled === false) throw new Error(HOST_DISABLED);
      return this.handleSlotClaim(peer, id, p, request, as);
    }
    if (method === "share.copilotLease") {
      if (!currentPolicyAllows(p)) throw new Error(HOST_DISABLED);
      if (p.runtime !== "copilot" || p.access?.kind !== "subscription" || p.share?.borrowed || p.enabled === false || this.moving.has(id)) throw new Error("Copilot subscription unavailable");
      const login = await copilotToken({ ...p, home: this.home(p) });
      if (!login) throw new Error(NOT_SIGNED_IN);
      const lease = await this.copilotLeases.get(p.id, login, this.time.now(), this.deps.copilotExchange, typeof request.rejected === "string" ? request.rejected : undefined);
      const current = this.shares().get(id);
      if (!currentPolicyAllows(current?.profile)) throw new Error(HOST_DISABLED);
      if (current?.profile?.enabled === false || this.moving.has(id) || !stillFor(current)) throw new Error(NOT_FOR_IT);
      return as !== null ? this.poolLent("copilot", lease) : lease;
    }
    if (method === "share.lend") {
      if (!currentPolicyAllows(p) || p.enabled === false) throw new Error(HOST_DISABLED);
      if (this.moving.has(id)) throw new Error("the login is being moved to another station");
      if (as !== null) {
        await this.notePoolLogins();
        if (this.poolRefusal(p) !== null) throw new Error(NOT_FOR_IT);
      }
      const lent = await this.lend(p, typeof request.rejected === "string" ? request.rejected : undefined);
      if (!currentPolicyAllows(this.shares().get(id)?.profile)) throw new Error(HOST_DISABLED);
      // (a pool's lease taken back while the token was renewed: nothing goes out; one lasting a year never does)
      if (as !== null && !this.externalAllowed(id, as, peer)) throw new Error(NOT_FOR_IT);
      return as !== null ? this.poolLent(p.runtime, lent) : lent;
    }
    if (method === "share.status") {
      // (what an account pool's target says it was refused never marks the pool's account for every target: the pool
      // finds that out by its own check, which the target may ask for)
      const restricted = as === null && typeof request.restricted === "string" && request.restricted !== "" ? request.restricted : undefined;
      return this.deps.status(p.id, request.recheck === true, restricted);
    }
    if (method === "share.quotaReset") {
      const key = typeof request.key === "string" ? request.key : "";
      if (!key || p.runtime !== "codex" || p.access?.kind !== "subscription") throw new Error("invalid allowance reset");
      if (!state.hosted[id]?.resetKeys?.includes(key)) await this.deps.quotaReset?.(p.id);
      await this.quotaReset(p.id, key);
      return { heard: true };
    }
    throw new Error(`unknown share request ${method}`);
  }

  /// Notes that a station has a share at a version (it has fetched it).
  private told(id: string, peer: string, version: number) {
    const state = this.readState();
    const hosted = state.hosted[id];
    if (!hosted) return;
    hosted.told[peer] = version;
    this.writeState(state);
  }

  /// What a host says of one of its shares, in workspace `ws`: there, changed, no longer for this station, or moved to
  /// another station.
  private async heard(peer: string, id: string, request: Json, ws: string | null): Promise<Json> {
    if (!/^sh-[0-9a-z]{10,40}$/.test(id)) throw new Error("bad share id");
    const state = this.readState();
    const had = state.borrowed[id];
    // From another station than the one it was had from: that one handed it over (its word on where may come later).
    if (had && had.host !== peer && request.gone !== true && typeof request.host !== "string") {
      this.bumpHostChange(had.host);
      had.host = peer;
      had.stale = true;
      this.bumpHostChange(peer);
    }
    // The new host's announcement may arrive before the old host's handover notice. A notice naming the host already
    // taken is a harmless retry, so the old host can stop sending it.
    if (had && had.host !== peer && request.host === had.host) return { heard: true };
    if (had && had.host !== peer) throw new Error("only the station that has it says so");
    if (had && (request.gone || request.host || had.stale || had.version !== request.version)) this.borrowedCopilot.forget(id);
    // (the state changed at once, then the files: what reads the state meanwhile finds it as it is now)
    let dropped: Promise<void> | null = null;
    if (request.gone === true) {
      if (had) {
        this.bumpHostChange(had.host);
        delete state.borrowed[id];
        dropped = this.drop(id, had);
      }
    } else if (typeof request.host === "string") {
      if (had) {
        this.bumpHostChange(had.host);
        had.host = request.host;
        had.stale = true;
        this.bumpHostChange(request.host);
      }
    } else if (!had || had.version !== request.version) {
      const kind: ShareKind = request.kind === "skill" ? "skill" : "profile";
      const name = String(request.name ?? id);
      if (kind === "skill" && !portableName(name)) throw new Error("bad skill name");
      // Renamed on its host: no longer linked under the name it had.
      if (had?.kind === "skill" && had.name !== name) dropped = this.unlinkSkill(id, { ...had });
      // A skill of a joined workspace's station: linked into that workspace's skills.
      const where = kind === "skill" && had === undefined && ws !== null && ws !== this.deps.cloud.home() ? { workspace: ws } : {};
      const now: Borrowed = { ...(had ?? { version: -1, hash: "" }), ...where, kind, name, host: peer, allow: Array.isArray(request.allow) ? request.allow : null, stale: true };
      if (request.allowAuto === true) now.allowAuto = true;
      else delete now.allowAuto;
      state.borrowed[id] = now;
      this.bumpHostChange(peer);
    }
    this.writeState(state);
    if (dropped !== null) await dropped;
    void this.reconcile();
    // Not to be shown here, as something of this station's has its name (its own skill wins): said to its host.
    const now = state.borrowed[id];
    if (now?.kind === "skill" && !(await this.skillLinked(id, now)) && (await this.nameTaken(now))) return { heard: true, hidden: true };
    return { heard: true };
  }

  private get services(): ServiceRegistry {
    return this.deps.services ?? DEFAULT_SERVICES;
  }

  private async emailOf(p: Json): Promise<string | null> {
    if (typeof p.share?.email === "string") return p.share.email;
    if (p.machine === true) return this.deps.machineEmail?.(p.runtime) ?? null;
    const home = this.home(p);
    if (p?.access?.kind === "service") {
      const s = serviceOf(p);
      return s !== undefined ? ((await this.services.get(s)?.identity(home)) ?? null) : null;
    }
    // (read again only once its file changed: accounts/index.ts emailKept)
    if (p.runtime === "grok" || p.runtime === "cursor" || p.runtime === "devin" || p.runtime === "agy" || p.runtime === "kiro" || p.runtime === "pi" || p.runtime === "fx") return accountEmailSoon(p.runtime, home);
    if (p.runtime === "codex") {
      try {
        const auth = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
        const claims = JSON.parse(Buffer.from(String(auth?.tokens?.id_token ?? "").split(".")[1] ?? "", "base64url").toString("utf8"));
        const email = claims?.email ?? claims?.["https://api.openai.com/profile"]?.email;
        return typeof email === "string" ? email : null;
      } catch {
        return null;
      }
    }
    if (p.runtime !== "claude") return null;
    for (const file of [join(home, ".claude.json"), join(home, "claude.json")]) {
      try {
        const email = JSON.parse(await readFile(file, "utf8"))?.oauthAccount?.emailAddress;
        if (typeof email === "string") return email;
      } catch {}
    }
    return null;
  }

  /// An edit from a station that copies a skill: taken when made on the current version; else kept beside it.
  private takeEdit(peer: string, id: string, name: string, dir: string, request: Json): Promise<Json> {
    return this.serially(() => this.takeEditNow(peer, id, name, dir, request));
  }

  private async takeEditNow(peer: string, id: string, name: string, dir: string, request: Json): Promise<Json> {
    const state = this.readState();
    const hosted = state.hosted[id];
    const version = hosted?.version ?? 0;
    const files: Record<string, unknown> = isObject(request.files) ? request.files : {};
    const conflict = request.base !== version;
    // Its every file checked by the program before anything is written (a path that leaves the skill, past what may
    // be shared), one made on an older copy too.
    await this.program.ask("skillWrite", { dir, files, most: MAX_SKILL_BYTES, ...(conflict ? { check: true } : {}) });
    const skill = files["SKILL.md"];
    if (conflict && typeof skill === "string") await this.program.ask("skillConflict", { dir, peer, content: skill });
    const next = version + 1;
    if (hosted) {
      hosted.version = next;
      hosted.hash = (await this.readSkill(dir)).hash;
      // The station that sent it has it (unless it conflicted); the others are told.
      if (!conflict) hosted.told[peer] = next;
      this.outboundChangeSeq++;
    }
    this.writeState(state);
    log.info("share", conflict ? "a skill edit on an older copy kept beside it" : "a skill edit taken", { name, from: peer });
    void this.reconcile();
    return { version: next, conflict };
  }

  /// A short-lived access token of a shared subscription, renewed here when needed. Its login over here, it is checked
  /// again (its borrowers, older ones too, read that in `share.status`) and the borrower told so (LOGIN_OVER).
  private async lend(p: Json, rejected?: string): Promise<Json> {
    try {
      return await this.lendOf(p, rejected);
    } catch (e) {
      if (!overHere(e)) throw e;
      void this.deps.status(p.id, true).catch(() => {});
      throw new Error(`${LOGIN_OVER}${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async lendOf(p: Json, rejected?: string): Promise<Json> {
    if (p.access?.kind !== "subscription") throw new Error("only a subscription is lent");
    if (p.runtime === "claude") {
      const t = await this.deps.claudeToken(p, rejected);
      return { runtime: "claude", token: t.token, expiresAt: t.expiresAt };
    }
    if (p.runtime === "agy") return this.lendAgyHere(p);
    if (p.runtime === "copilot") throw new Error("Update the borrowing station to request a Copilot API credential");
    const file = this.codexFile(p);
    let auth = JSON.parse(await readFile(file, "utf8"));
    let expiresAt = jwtExpiry(auth?.tokens?.access_token) ?? 0;
    let over: Error | null = null;
    const startedAt = this.time.now();
    let bounded = false;
    if (expiresAt - startedAt < CODEX_LEND_MS) {
      // By the Codex running on it, asked to (else it would only when its own token runs out, the station's borrowers
      // refused till then), or here where none runs.
      const renewed = this.renewOnce(p, "Codex", expiresAt, async () => {
        if (!(await this.deps.codexRenewRunning(p.id))) await this.renewCodex(file, auth);
        const home = this.home(p);
        if (await stat(join(home, "mar-codex.token")).catch(() => null)) {
          const fresh = JSON.parse(await readFile(file, "utf8"));
          await writeMarCodexAccess(home, fresh.tokens?.access_token);
        }
      });
      // One that still lasts CODEX_MIN_MS waits for its renewal LEND_BOUND_MS at most, then is lent as it is, the renewal
      // going on behind: the station that asked waits 30 s for the answer (mesh/peer.ts ANSWER_MS), as long as the
      // renewal's call may take (Claude's lend, 2026-11-14). One with less waits for it.
      bounded = expiresAt - startedAt >= CODEX_MIN_MS;
      over = bounded ? await this.withinBound(p, "Codex", expiresAt, renewed) : await renewed;
      // Read again either way: Codex may have renewed it and then failed a step after (it answers with that error).
      auth = JSON.parse(await readFile(file, "utf8"));
      expiresAt = jwtExpiry(auth?.tokens?.access_token) ?? 0;
    }
    const now = this.time.now();
    // (its renewal refused for good: the login here is over, LOGIN_OVER; failed for now: refused as before)
    if (expiresAt - now < CODEX_MIN_MS && over !== null) throw over;
    // A token that cleared CODEX_MIN_MS before waiting in `withinBound` stays lendable after LEND_BOUND_MS elapses.
    const refNow = bounded ? startedAt : now;
    if (expiresAt - refNow < CODEX_MIN_MS || expiresAt <= now) throw new Error("the Codex login here runs out soon and cannot be renewed now");
    const tokens = auth.tokens ?? {};
    return { runtime: "codex", tokens: { id_token: tokens.id_token, access_token: tokens.access_token, account_id: tokens.account_id }, expiresAt };
  }

  /// An Antigravity CLI sign-in's access token, renewed first when it has less than AGY_LEND_MS left: one that still
  /// lasts AGY_MIN_MS waits for its renewal LEND_BOUND_MS at most and is lent as it is, the renewal going on behind (as
  /// Codex's). Its refresh token stays here.
  private async lendAgyHere(p: Json): Promise<Json> {
    const file = agyToken(this.home(p));
    let text = await readFile(file, "utf8");
    let expiresAt = agyExpiryIn(text);
    let over: Error | null = null;
    const startedAt = this.time.now();
    let bounded = false;
    if (expiresAt - startedAt < AGY_LEND_MS) {
      const renewed = this.renewOnce(p, "Antigravity CLI", expiresAt, () => {
        if (!this.deps.agyRenew) throw new Error("this station renews no Antigravity CLI sign-in");
        return this.deps.agyRenew(this.home(p));
      });
      bounded = expiresAt - startedAt >= AGY_MIN_MS;
      over = bounded ? await this.withinBound(p, "Antigravity CLI", expiresAt, renewed) : await renewed;
      text = await readFile(file, "utf8");
      expiresAt = agyExpiryIn(text);
    }
    const now = this.time.now();
    if (expiresAt - now < AGY_MIN_MS && over !== null) throw over;
    // A token that cleared AGY_MIN_MS before waiting in `withinBound` stays lendable after LEND_BOUND_MS elapses.
    const refNow = bounded ? startedAt : now;
    if (expiresAt - refNow < AGY_MIN_MS || expiresAt <= now) throw new Error("the Antigravity CLI sign-in here runs out soon and cannot be renewed now");
    const had = JSON.parse(text);
    const { refresh_token: _, ...token } = had.token ?? {};
    // `stored`: the rest of its file (a company's project, region and tier) for the borrower's (agents/agy.ts
    // agyLentFile); the fields beside it for borrowers from before.
    const { token: __, ...rest } = had;
    return { runtime: "agy", token, email: typeof had.id_token_email === "string" ? had.id_token_email : null, auth_method: typeof had.auth_method === "string" ? had.auth_method : null, stored: rest, expiresAt };
  }

  /// `renewed` waited for LEND_BOUND_MS at most: past it, what is lent is the login as it is, which is said. What came of
  /// it in time: its login found over (`renewOnce`), else null.
  private async withinBound(p: Json, what: string, expiresAt: number, renewed: Promise<Error | null>): Promise<Error | null> {
    const began = this.time.now();
    let stop = () => {};
    const bound = new Promise<boolean>((resolve) => (stop = this.time.after(LEND_BOUND_MS, () => resolve(false))));
    const inTime = await Promise.race([renewed.then(() => true), bound]);
    stop();
    if (inTime) return await renewed;
    log.warn("share", `a shared ${what} login's renewal outlasted the lend's bound; the login it has was lent, the renewal goes on`, { profile: p.id, ms: this.time.now() - began, lastsMin: Math.round((expiresAt - this.time.now()) / 60_000) });
    return null;
  }

  /// One renewal of a profile's login at a time (`renew`), what is lent meanwhile waiting on it; a failure is said:
  /// which login, how long it took, how long what it has still lasts. What came of it: the failure where it says the
  /// login is over (`overHere`), else null; never a rejection (one going on behind has no one waiting on it).
  private renewOnce(p: Json, what: string, expiresAt: number, renew: () => Promise<unknown>): Promise<Error | null> {
    const id = String(p.id);
    const going = this.renewing.get(id);
    if (going !== undefined) return going;
    const began = this.time.now();
    const done = Promise.resolve()
      .then(renew)
      .then(
        () => null,
        (e) => {
          log.warn("share", `renewing a shared ${what} login failed`, { profile: p.id, ms: this.time.now() - began, lastsMin: Math.round((expiresAt - this.time.now()) / 60_000), error: (e as Error).message });
          return overHere(e) ? (e instanceof Error ? e : new Error(String(e))) : null;
        },
      )
      .finally(() => this.renewing.delete(id));
    this.renewing.set(id, done);
    return done;
  }

  /// The renewals of shared logins going on, by profile: one at a time, what is lent meanwhile waiting on it.
  private renewing = new Map<string, Promise<Error | null>>();

  /// Once a renewal of profile `id` going on, if any, is over (tests).
  renewedBehind(id: string): Promise<void> {
    return (this.renewing.get(id) ?? Promise.resolve(null)).then(() => {});
  }

  /// Codex's own renewal of its ChatGPT login, done here while no Codex runs on it (it would hold the old refresh token).
  private async renewCodex(file: string, auth: Json): Promise<Json> {
    const refresh = auth?.tokens?.refresh_token;
    if (typeof refresh !== "string" || refresh === "") throw new RenewRefused(null, code("station.quota.codexLogin"), undefined, "no refresh token");
    const response = await profileFetch(this.deps.codexTokenUrl ?? CODEX_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: CODEX_CLIENT_ID, grant_type: "refresh_token", refresh_token: refresh, scope: "openid profile email" }),
      signal: AbortSignal.timeout(30_000),
    });
    // (refused: the login is over; any other answer is the provider's trouble, for now. Its words as before codes: a
    // client of codes says the code's)
    if (response.status === 400 || response.status === 401 || response.status === 403) throw new RenewRefused(response.status, code("station.quota.codexLogin"), undefined, `the token endpoint answered ${response.status}`);
    if (!response.ok) throw new Error(`the token endpoint answered ${response.status}`);
    const got = await response.json();
    const next = structuredClone(auth);
    next.tokens = { ...next.tokens };
    for (const k of ["id_token", "access_token", "refresh_token"]) if (typeof got?.[k] === "string") next.tokens[k] = got[k];
    next.last_refresh = new Date(this.time.now()).toISOString();
    await writePrivateSoon(file, JSON.stringify(next, null, 2));
    return next;
  }

  // ── cross-station concurrency slots ──

  private resolveAccountKey(p: Json): string {
    if (this.deps.accountKey) return this.deps.accountKey(String(p.id));
    if (typeof p?.share?.email === "string" && p.share.email !== "") return `account:${p.share.email}`;
    return `profile:${p.id}`;
  }

  private resolveAccountCap(p: Json): number | undefined {
    if (this.deps.accountCap) return this.deps.accountCap(String(p.id));
    const cap = p?.maxConcurrentSessions;
    return typeof cap === "number" && Number.isInteger(cap) && cap > 0 ? cap : undefined;
  }

  private resolveAccountProtection(p: Json, cap: number | undefined): boolean {
    if (this.deps.accountProtection) return this.deps.accountProtection(String(p.id));
    return cap !== undefined && p?.newAccountProtection === true;
  }

  private pruneExpiredSlots(): string[] {
    const now = this.time.now();
    const freed: string[] = [];
    for (const [slotKey, entry] of [...this.hostedSlots.entries()]) {
      if (entry.expiresAt <= now) {
        this.hostedSlots.delete(slotKey);
        freed.push(entry.accountKey);
      }
    }
    return freed;
  }

  private scheduleSlotExpiry(): void {
    this.slotExpiryCancel?.();
    this.slotExpiryCancel = null;
    if (this.closed || this.hostedSlots.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.hostedSlots.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const wait = Math.max(1, earliest - this.time.now());
    this.slotExpiryCancel = this.time.after(wait, () => {
      this.slotExpiryCancel = null;
      const freed = this.pruneExpiredSlots();
      this.scheduleSlotExpiry();
      if (freed.length > 0) {
        for (const key of new Set(freed)) this.broadcastSlotsForAccount(key);
        this.deps.onSlotFreed?.();
      }
    });
  }

  private hostedRemoteActive(accountKey: string, excludePeer?: string): number {
    const now = this.time.now();
    let count = 0;
    for (const entry of this.hostedSlots.values()) {
      if (entry.accountKey === accountKey && entry.expiresAt > now && (excludePeer === undefined || entry.peer !== excludePeer)) count++;
    }
    return count;
  }

  private hostOtherActiveFor(accountKey: string, peer: string): number {
    return (this.deps.localActiveForAccount?.(accountKey) ?? 0) + this.hostedRemoteActive(accountKey, peer);
  }

  /// The subscription profiles this station hosts a share of, by share id (what `shares()` holds of profiles, without
  /// its skills or automatic allow lists: the slot pushes read only these).
  private hostedProfileShares(): Array<{ id: string; profile: Json }> {
    const out: Array<{ id: string; profile: Json }> = [];
    for (const p of this.profiles()) {
      const id = this.shareIdOf(p);
      if (id !== null) out.push({ id, profile: p });
    }
    return out;
  }

  /// What `peer` was answered of share `id`'s slots, kept as the sig its next change is weighed against.
  private answeredSlots(id: string, peer: string, sig: string): void {
    this.lastToldSlots.set(`${id}\0${peer}`, sig);
    let peers = this.slotPeers.get(id);
    if (!peers) this.slotPeers.set(id, (peers = new Set()));
    peers.add(peer);
  }

  /// Pushes each borrower of `accountKey`'s hosted shares its `otherActive` count if it changed. Its local count is read
  /// once and the remote slots walked once, whatever the number of shares and peers (`hosted`: those shares, when the
  /// caller has them).
  private broadcastSlotsForAccount(accountKey: string, skipPeer?: string, hosted?: Array<{ id: string; profile: Json }>): void {
    if (this.closed) return;
    const state = this.readState();
    const shares = (hosted ?? this.hostedProfileShares()).filter(({ id, profile }) => state.hosted[id] !== undefined && (hosted !== undefined || this.resolveAccountKey(profile) === accountKey));
    if (shares.length === 0) return;
    const localActive = this.deps.localActiveForAccount?.(accountKey) ?? 0;
    const now = this.time.now();
    let remoteTotal = 0;
    const remoteByPeer = new Map<string, number>();
    for (const entry of this.hostedSlots.values()) {
      if (entry.accountKey !== accountKey || entry.expiresAt <= now) continue;
      remoteTotal++;
      remoteByPeer.set(entry.peer, (remoteByPeer.get(entry.peer) ?? 0) + 1);
    }
    for (const { id, profile } of shares) {
      const cap = this.resolveAccountCap(profile) ?? null;
      const allow = this.shares().get(id)?.allow ?? null;
      const peers = new Set(Object.keys(state.hosted[id]!.told));
      for (const peer of this.slotPeers.get(id) ?? []) if (this.mayUse(allow, peer)) peers.add(peer);
      // (and an account pool's targets that have it, share/pool.ts)
      for (const key of Object.keys(this.pool.told[id] ?? {})) {
        const t = targetOf(key);
        if (t !== null && this.externalAllowed(id, t.workspace, t.station)) peers.add(t.station);
      }
      for (const peer of peers) {
        if (peer === skipPeer || this.deps.itself?.(peer) === true) continue;
        const otherActive = localActive + remoteTotal - (remoteByPeer.get(peer) ?? 0);
        const sig = `${otherActive}:${cap ?? ""}`;
        const key = `${id}\0${peer}`;
        if (this.lastToldSlots.get(key) === sig) continue;
        this.lastToldSlots.set(key, sig);
        void this.tellBorrower(peer, id, { method: "share.slots", id, active: otherActive, cap, slotEpoch: this.slotEpoch }).catch(() => {
          if (this.lastToldSlots.get(key) === sig) this.lastToldSlots.delete(key);
        });
      }
    }
  }

  private clearHostedSlotsForShare(shareId: string): void {
    const affected = new Set<string>();
    for (const [slotKey, entry] of [...this.hostedSlots.entries()]) {
      if (entry.shareId === shareId) {
        this.hostedSlots.delete(slotKey);
        affected.add(entry.accountKey);
      }
    }
    for (const key of [...this.lastToldSlots.keys()]) {
      if (key.startsWith(`${shareId}\0`)) this.lastToldSlots.delete(key);
    }
    this.slotPeers.delete(shareId);
    this.scheduleSlotExpiry();
    if (affected.size > 0) {
      for (const key of affected) this.broadcastSlotsForAccount(key);
      this.deps.onSlotFreed?.();
    }
  }

  /// Called by the hub when local active sessions or profile caps change: pushes updated `otherActive` counts to
  /// borrowers of hosted subscription profiles (deduplicated per peer, zero traffic when unchanged), of the accounts
  /// `onlyAccountKeys` names (every hosted one when not given: a config reload).
  localActiveChanged(onlyAccountKeys?: Iterable<string>): void {
    if (this.closed) return;
    const only = onlyAccountKeys === undefined ? null : new Set(onlyAccountKeys);
    if (only !== null && only.size === 0) return;
    const toldShares = new Set<string>();
    for (const k of this.lastToldSlots.keys()) toldShares.add(k.slice(0, k.indexOf("\0")));
    const byAccount = new Map<string, Array<{ id: string; profile: Json }>>();
    for (const share of this.hostedProfileShares()) {
      const accountKey = this.resolveAccountKey(share.profile);
      if (only !== null && !only.has(accountKey)) continue;
      let list = byAccount.get(accountKey);
      if (!list) byAccount.set(accountKey, (list = []));
      list.push(share);
    }
    for (const [accountKey, shares] of byAccount) {
      const wanted = shares.some(({ id, profile }) => this.resolveAccountCap(profile) !== undefined || toldShares.has(id)) || this.hostedRemoteActive(accountKey) > 0;
      if (wanted) this.broadcastSlotsForAccount(accountKey, undefined, shares);
    }
  }

  /// Active sessions on other stations sharing `profileId`'s underlying account:
  /// on a host, the remote borrower slots; on a borrower, the host-reported count of all stations other than this one.
  remoteActive(profileId: string): number {
    const p = this.profiles().find((x) => x.id === profileId);
    if (!p || !isObject(p.share) || typeof p.share.id !== "string") return 0;
    if (p.share.borrowed === true) return this.borrowedOtherActive.get(p.share.id) ?? 0;
    return this.hostedRemoteActive(this.resolveAccountKey(p));
  }

  /// Host-reported effective concurrency cap for a borrowed profile (when known and positive).
  remoteCap(profileId: string): number | undefined {
    const p = this.profiles().find((x) => x.id === profileId);
    if (!p || !this.borrowedSubscription(p) || typeof p.share?.id !== "string") return undefined;
    const cap = this.borrowedHostCap.get(p.share.id);
    return typeof cap === "number" && Number.isInteger(cap) && cap > 0 ? cap : undefined;
  }

  /// Whether starting a turn on `profile` requires an authoritative slot claim on its host station.
  needsRemoteSlot(profile: Json): boolean {
    if (profile?.share?.borrowed === true && allowlistProfile(profile)) return true;
    if (!this.borrowedSubscription(profile)) return false;
    // Only an explicit unsupported reply permits local accounting. A new host epoch clears it.
    if (this.slotUnsupportedHosts.has(profile.share.host)) return false;
    const shareId = typeof profile?.share?.id === "string" ? profile.share.id : null;
    if (shareId === null) return false;
    const cap = profile.maxConcurrentSessions;
    if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) return true;
    const hostCap = this.borrowedHostCap.get(shareId);
    return typeof hostCap === "number" && Number.isInteger(hostCap) && hostCap > 0;
  }

  private handleSlotClaim(peer: string, shareId: string, p: Json, request: Json, as: string | null = null): Json {
    const session = typeof request?.session === "string" ? request.session : "";
    if (session === "") throw new Error("missing session");
    const force = request?.force === true;
    const expired = this.pruneExpiredSlots();
    if (expired.length > 0) {
      for (const k of new Set(expired)) this.broadcastSlotsForAccount(k);
      this.deps.onSlotFreed?.();
    }
    const accountKey = this.resolveAccountKey(p);
    const cap = this.resolveAccountCap(p);
    const protection = this.resolveAccountProtection(p, cap);
    const slotKey = `${peer}\0${session}`;
    const existing = this.hostedSlots.get(slotKey);
    const now = this.time.now();
    if (existing && existing.accountKey === accountKey) {
      existing.shareId = shareId;
      existing.profileId = String(p.id);
      existing.expiresAt = now + SLOT_LEASE_MS;
      this.scheduleSlotExpiry();
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.answeredSlots(shareId, peer, `${otherActive}:${cap ?? ""}`);
      return { ok: true, otherActive, cap: cap ?? null, protection, slotEpoch: this.slotEpoch };
    }
    const localActive = this.deps.localActiveForAccount?.(accountKey) ?? 0;
    const remoteActive = this.hostedRemoteActive(accountKey);
    const totalActive = localActive + remoteActive;
    if (!force && cap !== undefined && cap > 0 && totalActive >= cap) {
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.answeredSlots(shareId, peer, `${otherActive}:${cap}`);
      return { ok: false, capped: true, active: totalActive, otherActive, cap, protection, slotEpoch: this.slotEpoch };
    }
    if (existing) {
      this.hostedSlots.delete(slotKey);
      this.broadcastSlotsForAccount(existing.accountKey);
      this.deps.onSlotFreed?.();
    }
    this.hostedSlots.set(slotKey, { peer, session, shareId, profileId: String(p.id), accountKey, expiresAt: now + SLOT_LEASE_MS, ...(as !== null ? { as } : {}) });
    this.scheduleSlotExpiry();
    const otherActive = this.hostOtherActiveFor(accountKey, peer);
    this.answeredSlots(shareId, peer, `${otherActive}:${cap ?? ""}`);
    this.broadcastSlotsForAccount(accountKey, peer);
    return { ok: true, otherActive, cap: cap ?? null, protection, slotEpoch: this.slotEpoch };
  }

  private handleSlotRelease(peer: string, shareId: string, request: Json): Json {
    const session = typeof request?.session === "string" ? request.session : "";
    if (session === "") return { released: false };
    const slotKey = `${peer}\0${session}`;
    const existing = this.hostedSlots.get(slotKey);
    if (existing && (shareId === "" || existing.shareId === shareId)) {
      this.hostedSlots.delete(slotKey);
      this.scheduleSlotExpiry();
      this.broadcastSlotsForAccount(existing.accountKey);
      this.deps.onSlotFreed?.();
      return { released: true };
    }
    return { released: false };
  }

  /// `as`: an account pool's target renewing (share/pool.ts), its workspace: only the shares lent to it count.
  private handleSlotRenew(peer: string, request: Json, as: string | null = null): Json {
    const activeList = Array.isArray(request?.active) ? request.active : [];
    const now = this.time.now();
    const affected = new Set<string>(this.pruneExpiredSlots());
    let freed = affected.size > 0;
    const ownShares = this.shares();
    const rosters = this.rosters();
    const mayHave = (id: string, own: Shared) => (as !== null ? this.externalAllowed(id, as, peer) : this.mayUse(own.allow, peer) && (rosters === null || this.reach(own, peer, rosters) !== null));
    const wanted = new Map<string, { shareId: string; session: string; profile: Json; accountKey: string }>();
    for (const item of activeList) {
      const id = typeof item?.id === "string" ? item.id : "";
      const session = typeof item?.session === "string" ? item.session : "";
      if (id === "" || session === "") continue;
      const own = ownShares.get(id);
      if (own?.kind === "profile" && own.profile && mayHave(id, own)) {
        wanted.set(`${peer}\0${session}`, { shareId: id, session, profile: own.profile, accountKey: this.resolveAccountKey(own.profile) });
      }
    }
    for (const [slotKey, entry] of [...this.hostedSlots.entries()]) {
      if (entry.peer !== peer) continue;
      // (a pool's target renewing as one of its workspaces: only the slots of what is lent to it there, a renewal as
      // another of them never letting go of those)
      if ((entry.as ?? null) !== as) continue;
      const next = wanted.get(slotKey);
      if (!next || next.accountKey !== entry.accountKey) {
        this.hostedSlots.delete(slotKey);
        affected.add(entry.accountKey);
        freed = true;
      }
    }
    for (const [slotKey, w] of wanted) {
      const prev = this.hostedSlots.get(slotKey);
      this.hostedSlots.set(slotKey, { peer, session: w.session, shareId: w.shareId, profileId: String(w.profile.id), accountKey: w.accountKey, expiresAt: now + SLOT_LEASE_MS, ...(as !== null ? { as } : {}) });
      if (!prev || prev.accountKey !== w.accountKey) affected.add(w.accountKey);
    }
    this.scheduleSlotExpiry();
    for (const key of affected) this.broadcastSlotsForAccount(key, peer);
    if (freed) this.deps.onSlotFreed?.();
    const slots: Record<string, { otherActive: number; cap: number | null }> = {};
    for (const [id, own] of ownShares) {
      if (own.kind !== "profile" || !own.profile || !mayHave(id, own)) continue;
      const accountKey = this.resolveAccountKey(own.profile);
      const cap = this.resolveAccountCap(own.profile) ?? null;
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.answeredSlots(id, peer, `${otherActive}:${cap ?? ""}`);
      slots[id] = { otherActive, cap };
    }
    return { ok: true, slots, slotEpoch: this.slotEpoch };
  }

  private applyBorrowedSlotSnapshot(shareId: string, active: unknown, cap: unknown): boolean {
    const prevActive = this.borrowedOtherActive.get(shareId) ?? 0;
    const prevCap = this.borrowedHostCap.get(shareId);
    let opened = false;
    if (typeof active === "number" && Number.isInteger(active) && active >= 0) {
      this.borrowedOtherActive.set(shareId, active);
      if (active < prevActive) opened = true;
    }
    if (cap === null) {
      this.borrowedHostCap.set(shareId, null);
      if (typeof prevCap === "number") opened = true;
    } else if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) {
      this.borrowedHostCap.set(shareId, cap);
      if (typeof prevCap === "number" && cap > prevCap) opened = true;
    }
    return opened;
  }

  private heardSlots(peer: string, id: string, request: Json): Json {
    const state = this.readState();
    const isHost = state.borrowed[id]?.host === peer || this.profiles().some((p) => p.share?.id === id && p.share?.borrowed === true && p.share?.host === peer);
    if (!isHost) return { heard: false };
    if (typeof request?.slotEpoch === "string") this.noteHostSlotEpoch(peer, request.slotEpoch);
    if (this.applyBorrowedSlotSnapshot(id, request?.active, request?.cap)) this.deps.onSlotFreed?.();
    return { heard: true };
  }

  private noteHostSlotEpoch(host: string, epoch: string): void {
    const prev = this.hostSlotEpoch.get(host);
    this.hostSlotEpoch.set(host, epoch);
    this.slotUnsupportedHosts.delete(host);
    if (prev !== undefined && prev !== epoch) {
      const hasHeld = [...this.borrowedHeldSlots.values()].some((v) => v.host === host);
      if (hasHeld) void this.renewBorrowedSlotsForHost(host);
    }
  }

  private ensureHostSlotsSynced(host: string): void {
    if (this.closed || this.slotSyncedHosts.has(host) || this.slotUnsupportedHosts.has(host)) return;
    this.slotSyncedHosts.add(host);
    void this.renewBorrowedSlotsForHost(host);
  }

  private ensureSlotRenewTimer(): void {
    if (this.closed || this.slotRenewCancel !== null || this.borrowedHeldSlots.size === 0) return;
    // timer: heartbeat renewing active borrowed concurrency slot leases while turns run
    this.slotRenewCancel = this.time.after(SLOT_RENEW_MS, () => {
      this.slotRenewCancel = null;
      void this.renewAllBorrowedSlots().finally(() => this.ensureSlotRenewTimer());
    });
  }

  private async renewAllBorrowedSlots(): Promise<void> {
    if (this.closed) return;
    const hosts = new Set([...this.borrowedHeldSlots.values()].map((v) => v.host));
    await Promise.all([...hosts].map((host) => this.renewBorrowedSlotsForHost(host)));
  }

  private async renewBorrowedSlotsForHost(host: string): Promise<void> {
    if (this.closed || this.slotUnsupportedHosts.has(host)) return;
    const active = [...this.borrowedHeldSlots.entries()]
      .filter(([, v]) => v.host === host)
      .map(([session, v]) => ({ id: v.shareId, session }));
    // (to an account pool: one renewal for each workspace of this station's its copies are lent to, each as that one)
    if (this.rosters()?.has(host) !== true && this.pool.hosts.some((h) => h.station === host)) {
      const by = new Map<string, typeof active>();
      for (const item of active) {
        // (as the workspace each slot is held as, else the copy's first)
        const held = this.borrowedHeldSlots.get(item.session);
        const link = this.poolLinkOf(host, item.id, held?.as);
        // (held as a workspace the copy is no longer lent to: never renewed as another)
        if (link === null || (held?.as !== undefined && link.as !== held.as)) continue;
        by.set(link.as, [...(by.get(link.as) ?? []), item]);
      }
      await Promise.all([...by].map(([as, items]) => this.renewBorrowedSlotsAs(host, { method: "share.slotRenew", active: items, as })));
      return;
    }
    await this.renewBorrowedSlotsAs(host, { method: "share.slotRenew", active });
  }

  private async renewBorrowedSlotsAs(host: string, request: Json): Promise<void> {
    try {
      const got = await this.askHost(host, null, request);
      if (typeof got?.slotEpoch === "string") this.hostSlotEpoch.set(host, got.slotEpoch);
      if (isObject(got?.slots)) {
        let opened = false;
        for (const [shareId, info] of Object.entries(got.slots)) {
          if (this.applyBorrowedSlotSnapshot(shareId, (info as Json)?.otherActive, (info as Json)?.cap)) opened = true;
        }
        if (opened) this.deps.onSlotFreed?.();
      }
    } catch (e) {
      if (e instanceof Refused && /unknown share request/i.test(e.message)) {
        this.slotUnsupportedHosts.add(host);
      }
    }
  }

  private setBorrowedHeldSlot(session: string, next: { host: string; shareId: string; profileId: string }): void {
    const prev = this.borrowedHeldSlots.get(session);
    this.borrowedHeldSlots.set(session, next);
    if (prev && (prev.host !== next.host || prev.shareId !== next.shareId) && !this.slotUnsupportedHosts.has(prev.host)) {
      void this.askHost(prev.host, null, { method: "share.slotRelease", id: prev.shareId, session, ...(prev.as !== undefined ? { as: prev.as } : {}) }).catch(() => {});
    }
    this.ensureSlotRenewTimer();
  }

  /// A borrower's request to `host` was answered. One that had not answered is checked again at once for what is
  /// borrowed from it: accounts marked unavailable meanwhile (`borrowUnavailable`) would otherwise stay out of the pool
  /// until the next retry, and sessions fall over to accounts paid by use.
  private reachable(host: string) {
    this.heardAt.set(host, this.time.now());
    if (!this.unreachable.delete(host)) return;
    this.deps.recheck?.(host);
    this.deps.changed();
  }

  /// Whether a borrowed profile's host station failed to answer a recent share request and is retrying.
  isHostUnreachable(profile: Json): boolean {
    return this.unreachable.has(this.hostOf(profile));
  }

  /// Atomically claims a concurrency slot on `profile`'s host station before starting a turn on a borrowed profile.
  async claimBorrowedSlot(profile: Json, session: string, force = false, ws: string | null = null): Promise<SlotClaimResult> {
    const host = this.hostOf(profile);
    const shareId = String(profile.share.id);
    if (this.slotUnsupportedHosts.has(host)) {
      if (allowlistProfile(profile)) throw new Error(HOST_DISABLED);
      return { ok: true, fallback: true };
    }
    const as = this.slotAs(profile, ws);
    if (this.unreachable.has(host)) {
      if (allowlistProfile(profile)) throw new Error(HOST_DISABLED);
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id), ...as });
      return { ok: true, fallback: true };
    }
    const sentAt = this.time.now();
    const asked = this.askHost(host, null, { method: "share.slotClaim", id: shareId, session, policyFingerprint: policyFingerprint(profile), ...(force ? { force: true } : {}), ...as });
    let stop = () => {};
    const slow = new Promise<"slow">((resolve) => {
      stop = this.time.after(SLOT_CLAIM_WAIT_MS, () => resolve("slow")); // timer: a deadline for the host's answer
    });
    const first = await Promise.race([asked.then(() => "answered" as const, () => "answered" as const), slow]);
    stop();
    if (first === "slow") {
      if (allowlistProfile(profile)) return this.claimAnswered(asked, profile, host, shareId, session, null, as);
      // Start now under the local cap; the late answer or failure is still taken as it comes.
      log.info("share", "host slow to answer concurrency slot claim; starting under the local cap", { profile: profile.id });
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id), ...as });
      void this.claimAnswered(asked, profile, host, shareId, session, sentAt, as).catch(() => {});
      return { ok: true, fallback: true };
    }
    return this.claimAnswered(asked, profile, host, shareId, session, null, as);
  }

  /// The workspace an account pool's copy holds a session's slot as: the one its chat is in (`ws`, null the home one),
  /// sent and kept with it (none for any other copy).
  private slotAs(profile: Json, ws: string | null): { as?: string } {
    if (profile?.share?.origin !== "pool") return {};
    const at = ws ?? this.deps.cloud.home();
    return at === null ? {} : { as: at };
  }

  /// Takes the host's answer to `share.slotClaim`. A `late` one comes after the turn began under the local cap: the
  /// slot is kept only while that turn still holds it, else given back, so a turn ended meanwhile leaves no lease.
  private async claimAnswered(asked: Promise<Json>, profile: Json, host: string, shareId: string, session: string, lateFrom: number | null = null, as: { as?: string } = {}): Promise<SlotClaimResult> {
    const late = lateFrom !== null;
    const hold = () => {
      const held = this.borrowedHeldSlots.get(session);
      if (late && (held?.host !== host || held?.shareId !== shareId)) {
        void this.askHost(host, null, { method: "share.slotRelease", id: shareId, session, ...as }).catch(() => {});
        return;
      }
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id), ...as });
    };
    try {
      const got = await asked;
      this.reachable(host);
      this.applyBorrowedSlotSnapshot(shareId, got?.otherActive, got?.cap);
      if (typeof got?.slotEpoch === "string") this.noteHostSlotEpoch(host, got.slotEpoch);
      if (got?.ok === false && got?.capped === true) {
        return { ok: false, capped: true, active: Number(got.active ?? 0), cap: Number(got.cap ?? 0), protection: got.protection === true };
      }
      hold();
      return { ok: true };
    } catch (e) {
      if (notOurs(e) || hostDisabled(e)) {
        this.askAgain(shareId);
        throw e;
      }
      if (allowlistProfile(profile)) throw e;
      if (e instanceof Refused && /unknown share request/i.test(e.message)) {
        this.slotUnsupportedHosts.add(host);
        return { ok: true, fallback: true };
      }
      // A late claim failing after the host answered something newer (it came back meanwhile) says nothing of it now.
      if (late && (this.heardAt.get(host) ?? -Infinity) > lateFrom) return { ok: true, fallback: true };
      this.unreachable.set(host, this.time.now());
      this.scheduleRetry();
      this.deps.changed();
      log.warn("share", "host did not answer concurrency slot claim; falling back to local cap", { profile: profile.id, error: (e as Error).message });
      if (!late) this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id), ...as });
      return { ok: true, fallback: true };
    }
  }

  /// Registers an already-running session adopted across a station restart/handover and re-syncs with its host.
  adoptBorrowedSlot(profile: Json, session: string, ws: string | null = null): void {
    if (!this.borrowedSubscription(profile)) return;
    const host = this.hostOf(profile);
    const shareId = String(profile.share.id);
    this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id), ...this.slotAs(profile, ws) });
    void this.renewBorrowedSlotsForHost(host);
  }

  hasBorrowedSlot(session: string): boolean {
    return this.borrowedHeldSlots.has(session);
  }

  /// Releases a previously claimed borrowed concurrency slot once its turn ends or open fails.
  releaseBorrowedSlot(session: string): void {
    const held = this.borrowedHeldSlots.get(session);
    if (!held) return;
    this.borrowedHeldSlots.delete(session);
    if (this.borrowedHeldSlots.size === 0) {
      this.slotRenewCancel?.();
      this.slotRenewCancel = null;
    }
    if (!this.slotUnsupportedHosts.has(held.host)) {
      void this.askHost(held.host, null, { method: "share.slotRelease", id: held.shareId, session, ...(held.as !== undefined ? { as: held.as } : {}) }).catch(() => {});
    }
  }

  // ── borrowing (the agents' drivers) ──

  /// Whether a profile is a copy of another station's subscription (its login borrowed for each process).
  borrowedSubscription(profile: Json): boolean {
    return isObject(profile?.share) && profile.share.borrowed === true && profile.access?.kind === "subscription";
  }

  private hostOf(profile: Json): string {
    const host = profile?.share?.host;
    if (typeof host !== "string") throw new Error("this profile is not borrowed from another station");
    return host;
  }

  /// Once the cloud has said the workspace's stations, or ROSTER_WAIT_MS on. A station just started hears them some
  /// 500 ms after what waited for an agent is given one again (2026-11-02), and nothing would try that again until it
  /// next restarts: only what has no login kept to go on with waits here.
  private rosterSaid(): Promise<void> {
    const cloud = this.deps.cloud;
    if (cloud.peersCurrent || cloud.state === null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        stop();
        giveUp();
        resolve();
      };
      const stop = cloud.listen(() => {
        if (cloud.peersCurrent) done();
      });
      const giveUp = this.time.after(ROSTER_WAIT_MS, done);
    });
  }

  /// A copy asked of its host again (reconcile's share.version), as at the start of a run.
  private askAgain(id: string) {
    this.checked.delete(id);
    void this.reconcile();
  }

  async lendCopilot(profile: Json, rejected?: string) {
    if (profile?.runtime !== "copilot" || !this.borrowedSubscription(profile)) throw new Error("No borrowed Copilot subscription");
    const { id, host } = profile.share;
    const share = this.readState().borrowed[id];
    const rosters = this.rosters();
    if (!share || share.host !== host || share.stale || profile.enabled === false || (rosters && !this.hostThere(share, rosters))) {
      this.borrowedCopilot.forget(id);
      throw new Error("The shared Copilot subscription is no longer available");
    }
    const gen = this.poolGenOf(profile);
    return this.borrowedCopilot.get(id, () => this.time.now(), async (refused) => {
      await this.rosterSaid();
      const value = await this.askHost(host, null, { method: "share.copilotLease", id, rejected: refused }).catch((error) => {
        if (/unknown share request/.test(String(error))) throw new Error("Update the station that hosts this Copilot subscription");
        throw error;
      });
      // (a pool's lease taken back while it was asked: what came is let go of, never kept)
      if (!this.poolStands(profile, gen)) throw new Error("The shared Copilot subscription is no longer available");
      return readCopilotLease(value, this.time.now());
    }, rejected);
  }

  /// A borrowed Claude subscription's token, from its host; `rejected`, the one a process here was refused with.
  async lendClaude(profile: Json, rejected?: string): Promise<MachineToken> {
    const host = this.hostOf(profile);
    const before = this.lentClaude.get(profile.id);
    if (!before || before.token === rejected || before.expiresAt - this.time.now() < KEEP_LENT_MS) await this.rosterSaid();
    const gen = this.poolGenOf(profile);
    try {
      const got = await this.askHost(host, null, { method: "share.lend", id: profile.share.id, ...(rejected !== undefined ? { rejected } : {}) });
      this.reachable(host);
      if (typeof got?.token !== "string") throw new Error("the host lent no token");
      // (a pool's lease taken back while it was asked: what came is let go of, never kept)
      if (!this.poolStands(profile, gen)) throw new Error(NOT_FOR_IT);
      const token = { token: got.token, expiresAt: Number(got.expiresAt ?? 0) };
      this.lentClaude.set(profile.id, token);
      return token;
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e, () => this.lentClaude.delete(profile.id));
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): nothing lent before is used, and
      // the copy is asked of again. Its login not renewed there for now (notRenewedThere): the host answered. Any other
      // refusal is the host not answering, as before.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.answeredOrNot(host, e);
      } else {
        this.lentClaude.delete(profile.id);
        this.askAgain(profile.share.id);
      }
      this.deps.changed();
      const kept = ours ? this.lentClaude.get(profile.id) : undefined;
      if (kept && kept.token !== rejected && kept.expiresAt - this.time.now() >= KEEP_LENT_MS) {
        log.warn("share", "the host did not lend a new token; the one lent before is used", { profile: profile.id, error: (e as Error).message });
        return kept;
      }
      log.warn("share", "the host did not lend it", { profile: profile.id, error: (e as Error).message });
      throw this.notLent(profile, e);
    }
  }

  /// A single short-lived Codex execution grant for an admitted session.
  /// Use the same renewal owner as a lend, even without an app-server.
  async codexExecution(profile: Json): Promise<{ account?: string; expiresAt: number }> {
    if (profile.runtime !== "codex" || profile.access?.kind !== "subscription") throw new Error("Codex subscription required");
    const gen = this.poolGenOf(profile);
    const home = this.home(profile);
    const grant = this.borrowedSubscription(profile)
      ? { expiresAt: await this.lendCodex(profile), tokens: JSON.parse(await readFile(join(home, "auth.json"), "utf8")).tokens }
      : await this.lendOf(profile);
    if (!this.poolStands(profile, gen) || typeof grant.tokens?.access_token !== "string" || !(grant.expiresAt > this.time.now())) throw this.notLent(profile);
    await writeMarCodexAccess(home, grant.tokens.access_token);
    if (!this.poolStands(profile, gen)) {
      await rm(join(home, "mar-codex.token"), { force: true });
      throw this.notLent(profile);
    }
    return { account: grant.tokens.account_id, expiresAt: grant.expiresAt };
  }

  /// A borrowed Codex subscription: its home's auth.json written with the host's current tokens (no refresh token, so
  /// Codex never renews it here); when they run out.
  async lendCodex(profile: Json, rejected = false): Promise<number> {
    const host = this.hostOf(profile);
    const home = this.home(profile);
    if ((await keptCodexExpiry(join(home, "auth.json"))) - this.time.now() < KEEP_LENT_MS) await this.rosterSaid();
    const gen = this.poolGenOf(profile);
    let got: Json;
    try {
      got = await this.askHost(host, null, { method: "share.lend", id: profile.share.id });
      this.reachable(host);
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e);
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): nothing lent before is reused,
      // and the on-disk login is removed so a later transient failure cannot fall back to it.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.answeredOrNot(host, e);
      } else {
        await rm(join(home, "mar-codex.token"), { force: true }).catch(() => {});
        await rm(join(home, "auth.json"), { force: true }).catch(() => {});
        this.askAgain(profile.share.id);
      }
      this.deps.changed();
      const kept = ours ? await keptCodexExpiry(join(home, "auth.json")) : 0;
      if (ours && !rejected && kept - this.time.now() >= KEEP_LENT_MS) {
        log.warn("share", "the host did not lend a new login; the one lent before is used", { profile: profile.id, error: (e as Error).message });
        return kept;
      }
      log.warn("share", "the host did not lend it", { profile: profile.id, error: (e as Error).message });
      throw this.notLent(profile, e);
    }
    const auth = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: { ...got.tokens, refresh_token: "lent-by-another-station" },
      last_refresh: new Date(this.time.now()).toISOString(),
    };
    // (a pool's lease taken back while it was asked or written: nothing of it stays)
    if (!this.poolStands(profile, gen)) throw this.notLent(profile);
    await writePrivateSoon(join(home, "auth.json"), JSON.stringify(auth, null, 2));
    if (await stat(join(home, "mar-codex.token")).catch(() => null)) await writeMarCodexAccess(home, got.tokens.access_token);
    if (!this.poolStands(profile, gen)) {
      await rm(join(home, "mar-codex.token"), { force: true }).catch(() => {});
      await rm(join(home, "auth.json"), { force: true }).catch(() => {});
      throw this.notLent(profile);
    }
    return Number(got.expiresAt ?? 0);
  }

  /// A borrowed Antigravity CLI subscription: its home's sign-in file written with the host's current access token (no
  /// refresh token, so `agy` never renews it here); when it runs out. `rejected`: the one there was refused, so it is not
  /// used again while the host is away.
  async lendAgy(profile: Json, rejected = false): Promise<number> {
    const host = this.hostOf(profile);
    const file = agyToken(this.home(profile));
    const kept = () => readFile(file, "utf8").then(agyExpiryIn, () => 0);
    if ((await kept()) - this.time.now() < KEEP_AGY_MS) await this.rosterSaid();
    const gen = this.poolGenOf(profile);
    let got: Json;
    try {
      got = await this.askHost(host, null, { method: "share.lend", id: profile.share.id });
      this.reachable(host);
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e);
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): as lendCodex.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.answeredOrNot(host, e);
      } else {
        await rm(file, { force: true }).catch(() => {});
        this.askAgain(profile.share.id);
      }
      this.deps.changed();
      const until = ours ? await kept() : 0;
      if (ours && !rejected && until - this.time.now() >= KEEP_AGY_MS) {
        log.warn("share", "the host did not lend a new sign-in; the one lent before is used", { profile: profile.id, error: (e as Error).message });
        return until;
      }
      log.warn("share", "the host did not lend it", { profile: profile.id, error: (e as Error).message });
      throw this.notLent(profile, e);
    }
    if (got?.runtime !== "agy" || typeof got?.token?.access_token !== "string") throw this.notLent(profile);
    if (!this.poolStands(profile, gen)) throw this.notLent(profile);
    await writePrivateSoon(file, agyLentFile(got));
    if (!this.poolStands(profile, gen)) {
      await rm(file, { force: true }).catch(() => {});
      throw this.notLent(profile);
    }
    if (typeof got.email === "string" && got.email !== "") await writePrivateSoon(agyAccountFile(this.home(profile)), `${JSON.stringify({ email: got.email })}\n`);
    return Number(got.expiresAt ?? 0);
  }

  /// A borrowed profile's login over on its host (LOGIN_OVER): the host answered, so it is not one that did not; what was
  /// lent before is of that login and not used (`forget`); its check here says to sign in again, and a session that could
  /// not start on it goes on on another (ProfileLoginOver).
  private overThere(profile: Json, e: unknown, forget?: () => void): Error {
    this.reachable(this.hostOf(profile));
    forget?.();
    this.deps.loginExpired?.(profile.id);
    this.deps.changed();
    log.warn("share", "the host's login of a borrowed profile is over", { profile: profile.id, error: (e as Error).message });
    return new ProfileLoginOver(profile.id);
  }

  /// A borrowed profile's host did not lend a sign-in (and no usable cached one remains): mark it unavailable now so
  /// a session that could not start on it goes on on another profile without revoking the login. `e`: why, where the
  /// host said its login runs out soon and could not be renewed for now (notRenewedThere), which is said as that.
  private notLent(profile: Json, e?: unknown): Error {
    const id = String(profile.id);
    const notRenewed = notRenewedThere(e);
    this.deps.borrowUnavailable?.(id, notRenewed);
    return notRenewed ? new ShareNotLent(id, { key: "station.share.notRenewed" }) : new ShareNotLent(id);
  }

  /// A lend refused by `host` for a reason of its own (`e`): one that said its login could not be renewed for now
  /// answered, so it is reachable; any other is the host not answering, as before, asked again later.
  private answeredOrNot(host: string, e: unknown) {
    if (notRenewedThere(e)) {
      this.reachable(host);
      return;
    }
    this.unreachable.set(host, this.time.now());
    this.scheduleRetry();
  }

  /// A borrowed profile's check and allowance, as its host has them; `recheck`: its login asked of its provider again
  /// there first (a host from before asks nothing again: its answer is what it had). `restricted`: the provider
  /// restriction error hit by this borrower, so an upgraded host blocks the account for every borrower at once (FB-68).
  async status(profile: Json, recheck = false, restricted?: string): Promise<{ check: Json; quota: Json; quotaUnanswered?: boolean }> {
    const host = this.hostOf(profile);
    await this.rosterSaid();
    try {
      const got = await this.askHost(host, null, {
        method: "share.status",
        id: profile.share.id,
        ...(recheck ? { recheck: true } : {}),
        ...(typeof restricted === "string" && restricted !== "" ? { restricted } : {}),
      });
      this.reachable(host);
      return { check: got?.check ?? null, quota: got?.quota ?? null, ...(got?.quotaUnanswered === true ? { quotaUnanswered: true } : {}) };
    } catch (e) {
      this.unreachable.set(host, this.time.now());
      this.scheduleRetry();
      throw e;
    }
  }

  /// A hosted profile's availability status changed (for example restricted or recovered after verification, FB-68):
  /// bump its share version so every borrower pulls the updated status right away instead of waiting for its next round.
  statusUpdated(profileId: string): void {
    const profile = this.profiles().find((p) => p.id === profileId);
    const id = this.shareIdOf(profile);
    if (profile && id !== null) {
      const state = this.readState();
      const hosted = state.hosted[id];
      if (hosted) {
        hosted.version++;
        this.outboundChangeSeq++;
        this.writeState(state);
      }
      void this.reconcile();
    }
  }

  /// A sign-in changed on this station. `profileId`: a profile signed in anew, whose copies are told a new version when
  /// it is shared from here, so that each takes the new sign-in (accounts/index.ts `sharedChanged`): a Codex one's
  /// version follows its sign-in's file by itself (`profileHash`), the others' (the Antigravity CLI's, Claude's) only so.
  loginUpdated(profileId?: string): void {
    const profile = profileId === undefined ? undefined : this.profiles().find((p) => p.id === profileId);
    const id = this.shareIdOf(profile);
    if (profile && id !== null && profile.runtime !== "codex") {
      const state = this.readState();
      const hosted = state.hosted[id];
      if (hosted) {
        hosted.version++;
        this.outboundChangeSeq++;
        this.writeState(state);
      }
    }
    void this.reconcile();
  }

  /// A reset made here or by a borrower is sent to every copy, including those currently offline. The redemption key
  /// makes a retry after a lost reply harmless.
  async quotaReset(profileId: string, key: string): Promise<void> {
    const profile = this.profiles().find((p) => p.id === profileId);
    const id = isObject(profile?.share) ? profile.share.id : this.shareIdOf(profile);
    if (typeof id !== "string") return;
    const moving = this.moveDone.get(id);
    if (moving) {
      await moving;
      return this.quotaReset(profileId, key);
    }
    const state = this.readState();
    if (profile.share?.borrowed === true) {
      const had = state.borrowed[id];
      if (!had) return;
      had.resetPending = [...new Set([...(had.resetPending ?? []), key])];
      this.bumpHostChange(had.host);
    } else {
      let hosted = state.hosted[id];
      if (!hosted) {
        await this.syncHosted(state);
        hosted = state.hosted[id];
      }
      if (!hosted || hosted.resetKeys?.includes(key)) return;
      hosted.resetKeys = [...(hosted.resetKeys ?? []), key].slice(-32);
      hosted.quotaRevision = (hosted.quotaRevision ?? 0) + 1;
      hosted.version++;
      this.outboundChangeSeq++;
    }
    this.writeState(state);
    void this.reconcile();
  }

  // ── what the pages ask (this station hosting) ──

  /// A profile shared (with who may use it: null, every station), its stations changed, or no longer shared. `among`:
  /// the stations a person chose from (a page lists those of the workspace it is in, not every one the profile reaches
  /// where this station is in several): `allow` says which of them may use it (none said: all of them) and the others
  /// keep what they had (allowAmong), so a choice made in one workspace never undoes one made in another, as a list made
  /// of one workspace's stations and written whole did (the user, 2026-11-13: 「我明明关掉对几个特定机子的 Profile 分享了，
  /// 但老是莫名其妙就重置了」).
  /// `by`: who asked (said in the log, which is where a change nobody remembers making is found). `allowAuto`: who may use
  /// it follows the workspace's whitelist (autoAllow), `allow` then naming only those a move lent it to besides (none:
  /// null), `among` not read; else a list as before, one that followed the whitelist taken as the stations that made.
  async shareProfile(profileId: string, on: boolean, allow: string[] | null, among: string[] | null = null, by: string | null = null, allowAuto = false) {
    const p = this.profiles().find((x) => x.id === profileId);
    if (!p) throw new Error(`unknown profile ${profileId}`);
    if (isObject(p.share) && p.share.borrowed === true) throw new Error("this profile is another station's");
    if (on && (p.runtime === "acp" || p.acp !== undefined)) throw new Said(code("station.share.acpLocalOnly"));
    const refused = on ? whyNotShared(p, this.services) : null;
    if (refused !== null) throw refused.code !== undefined ? new CodedRefusal(refused.text, { errorCode: refused.code }) : new Error(refused.text);
    // (one an account pool lends keeps the share it is lent as: its targets' copies stay the same share)
    const had = isObject(p.share) && typeof p.share.id === "string" ? (p.share.id as string) : this.shareIdOf(p);
    // (the stations it reaches are said by the cloud: a station just started waits for them, as a login wanted does)
    if (on && among !== null && !allowAuto) await this.rosterSaid();
    const stored: { allow: string[] | null } = { allow: null };
    await this.deps.config.updateSoon((raw) => {
      for (const x of raw.profiles ?? []) {
        if (x.id !== profileId) continue;
        if (!on) {
          delete x.share;
          continue;
        }
        if (allowAuto) {
          stored.allow = allow !== null && allow.length > 0 ? allow : null;
          x.share = { id: had ?? newId(), allow: stored.allow, allowAuto: true };
          continue;
        }
        stored.allow = among === null ? allow : this.allowAmong(x, allow, among);
        x.share = { id: had ?? newId(), allow: stored.allow };
      }
    });
    const who = allowAuto ? `the workspace's whitelist${stored.allow === null ? "" : ` and ${stored.allow.map((s) => s.slice(0, 8)).join(",")}`}` : stored.allow === null ? "every station" : stored.allow.map((s) => s.slice(0, 8)).join(",");
    log.info("share", "who may use a shared profile changed", { profile: profileId, shared: on, allow: on ? who : null, by });
    await this.syncHosted();
    this.deps.changed();
    void this.reconcile();
  }

  /// Who may use profile `p` once a person chose among stations `among` (shareProfile): those of them `allow` names
  /// (null: all of them, including future stations), and every other station as it was. Every station it reaches
  /// allowed so (those of the workspaces it is shared in, as the cloud said last) becomes every station again (null:
  /// those to come too) only when `allow` is null; an explicit station list keeps a fixed list even if it names every
  /// current station, so stations added later are not added automatically. Narrowing or pinning an explicit list where
  /// every station was allowed before needs the reachable stations said (refused till they are).
  private allowAmong(p: Json, allow: string[] | null, among: string[]): string[] | null {
    const me = this.me();
    const shown = new Set(among);
    const yes = new Set(allow ?? among);
    // (one that followed the whitelist: the stations it made, so that another workspace's keep what they had)
    const before: string[] | null = isObject(p.share) && p.share.allowAuto === true ? this.autoAllow(p.share.allow) : isObject(p.share) && Array.isArray(p.share.allow) ? p.share.allow : null;
    const rosters = this.rosters();
    const reached = rosters === null ? null : [...rosters.keys()].filter((peer) => this.reach({ kind: "profile", profile: p }, peer, rosters) !== null);
    if (before === null && allow === null) return null;
    if (before === null && reached === null) throw new Said(code("station.share.stationsUnknown"));
    const next = new Set((before ?? reached!).filter((s) => !shown.has(s)));
    if (me !== null) next.add(me);
    for (const s of among) if (yes.has(s)) next.add(s);
    if (allow === null && reached !== null && reached.every((s) => next.has(s))) return null;
    return [...next];
  }

  /// A skill shared, its stations changed, or no longer shared.
  async shareSkill(name: string, on: boolean, allow: string[] | null) {
    const had = this.sharedSkills()[name]?.id ?? null;
    if (on) {
      const dir = join(this.skillsDir(), name);
      if ((await lstat(dir)).isSymbolicLink()) throw new CodedRefusal("this skill is another station's", { errorCode: code("station.refused.share.skillBorrowed") });
      if (!(await this.readSkill(dir)).hasSkillMd) throw new CodedRefusal("no SKILL.md in that skill", { errorCode: code("station.refused.share.noSkillMd") });
    }
    await this.deps.config.updateSoon((raw) => {
      const skills: Json = isObject(raw.sharedSkills) ? raw.sharedSkills : {};
      if (on) skills[name] = { id: had ?? newId(), allow };
      else delete skills[name];
      raw.sharedSkills = skills;
    });
    if (!on) this.stopWatch(`hosted:${name}`);
    await this.syncHosted();
    this.deps.changed();
    void this.reconcile();
  }

  /// A profile of this station's moved to another whole station of a workspace it serves (`to`): its login handed over
  /// (`signInFiles`), let go of here only once that station says it has it. One shared: this one stops lending, keeps a
  /// copy borrowed from the new host (none where its stations do not include this one: gone from here then, as one not
  /// shared) and tells the stations it had told where it went. One not shared: gone from here,
  /// the other's own, its sessions here going on on another profile. Its id there, said back. Refused in words.
  /// `shareFirst` (a migration's, move/accounts.ts): one not shared whose login can be (`shareRefusal`) is shared first,
  /// with this station and `to` alone (`allow` those two: neither every station nor a third gains anything), no station
  /// told, and moved as a shared one, so that this station borrows it after and its chats here go on. `shareFirst` is
  /// given the share's id before it is made (kept, by the move, as one it made). Where the move fails before the other
  /// took it, the share is undone and the login here is as it was; the login here is let go of only once the other said
  /// it has it (its files written there before it answers), so it is never on neither station. `share`: the share it
  /// moved as.
  async moveProfile(profileId: string, to: string, lang = stationLang(), shareFirst?: (share: string) => Promise<void>): Promise<{ id: string; share?: string }> {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const p = this.profiles().find((x) => x.id === profileId);
    if (!p) throw new Said(code("station.share.moveUnknown"), lang);
    if (p.runtime === "acp" || p.acp !== undefined) throw new Said(code("station.share.acpLocalOnly"), lang);
    if (p.machine === true) throw new Said(code("station.share.moveMachine"), lang);
    if (isObject(p.share) && p.share.borrowed === true) throw new Said(code("station.share.moveBorrowed"), lang);
    if (to === this.me()) return { id: profileId };
    const ws = this.reach({ kind: "profile", profile: p }, to);
    if (ws === null) throw new Said(code("station.share.moveWhere"), lang);
    if (allowlistProfile(p)) {
      const described = await this.deps.ask(to, ws, { method: "describe", workspace: ws, caps: MODEL_POLICY_CAPS });
      if (!readsModelPolicy(described)) throw new Error(MODEL_POLICY_UPGRADE);
    }
    const credentials: Record<string, string> = {};
    const home = this.home(p);
    for (const name of signInFiles(p, this.services)) {
      try {
        const path = join(home, name);
        if (!(await lstat(path)).isSymbolicLink()) credentials[name] = (await readFile(path)).toString("base64");
      } catch {}
    }
    // (its account read while its login is here: the copy kept here is named by it after the login goes)
    const email = await this.emailOf(p);
    const me = this.me();
    const sharing = !isObject(p.share) && shareFirst !== undefined && shareRefusal(p, this.services) === null && me !== null;
    if (!isObject(p.share) && !sharing) return this.moveOwn(p, to, ws, credentials, t, lang);
    const id = sharing ? newId() : (p.share.id as string);
    if (this.moving.has(id)) throw new Said(code("station.share.moving"), lang);
    // (one that follows the whitelist: the stations it makes now, said to the station it goes to with what it follows,
    // and to one from before as the list it is)
    const auto = !sharing && p.share.allowAuto === true;
    const allow: string[] | null = sharing ? [me!, to] : auto ? this.autoAllow(p.share.allow) : Array.isArray(p.share.allow) ? p.share.allow : null;
    const following = auto ? { allowAuto: true, extra: Array.isArray(p.share.allow) ? p.share.allow : null } : {};
    const state = this.readState();
    const was = sharing ? undefined : state.hosted[id];
    const done = Promise.withResolvers<void>();
    this.moving.add(id);
    if (sharing) this.unannounced.add(id);
    this.moveDone.set(id, done.promise);
    let there = profileId;
    let made = false;
    let taken = false;
    let keeps = true;
    try {
      if (sharing) {
        await shareFirst!(id);
        await this.deps.config.updateSoon((raw) => {
          for (const x of raw.profiles ?? []) if (x.id === profileId) x.share = { id, allow };
        });
        made = true;
        log.info("share", "a profile shared as it moves, with this station and the one it goes to only", { profile: profileId, to });
      }
      const answer = await this.deps.ask(to, ws, { method: allowlistProfile(p) ? "share.takeModelPolicy" : "share.take", id, profileId, profile: { ...portable(p, true), access: p.access }, served: this.sharedIn(p), lang, email, credentials, allow, ...following, version: (was?.version ?? 0) + 1, quotaRevision: was?.quotaRevision ?? 0, resetKeys: was?.resetKeys ?? [] });
      taken = true;
      if (typeof answer?.id === "string") there = answer.id;
      // Ours no more: the login forgotten (the new host renews it now), the profile kept as a copy under the same id.
      for (const name of Object.keys(credentials)) await rm(join(home, name), { force: true });
      // (a station its stations do not include keeps no copy: it may not borrow it, and its host's word that it is
      // no longer for it may come before it has one, so it would keep it)
      keeps = allow === null || (me !== null && allow.includes(me));
      await this.deps.config.updateSoon((raw) => {
        if (!keeps) raw.profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).filter((x: Json) => x?.id !== profileId);
        else for (const x of raw.profiles ?? []) if (x.id === profileId) x.share = { id, borrowed: true, host: to, ...(email ? { email } : {}) };
      });
      const after = this.readState();
      delete after.hosted[id];
      this.clearHostedSlotsForShare(id);
      // Fetched from the new host at once: the workspaces it shares it in are its to say now.
      if (keeps) after.borrowed[id] = { version: (was?.version ?? 0) + 1, hash: "", kind: "profile", name: String(p.name ?? p.id), host: to, allow, ...(auto ? { allowAuto: true } : {}), stale: true, quotaRevision: was?.quotaRevision ?? 0 };
      after.moved[id] = { to, tell: Object.keys(was?.told ?? {}) };
      this.outboundChangeSeq++;
      this.writeState(after);
    } catch (e) {
      // (the share this move made, undone while the login is still here alone: as it was)
      if (made && !taken) {
        await this.deps.config.updateSoon((raw) => {
          for (const x of raw.profiles ?? []) if (x.id === profileId && isObject(x.share) && x.share.id === id) delete x.share;
        });
        log.info("share", "a share made to move a profile undone: the move failed", { profile: profileId, to, error: (e as Error).message });
      }
      throw e;
    } finally {
      this.moving.delete(id);
      this.unannounced.delete(id);
      this.moveDone.delete(id);
      done.resolve();
    }
    log.info("share", "a shared profile moved to another station", { profile: profileId, to, ...(keeps ? {} : { copy: "none: this station may not use it" }) });
    if (!keeps) {
      await this.deps.profileGone?.(profileId).catch((error) => log.warn("share", "moving sessions off a profile moved away failed", { profile: profileId, error: (error as Error).message }));
      this.deps.changed();
    }
    await this.reconcile();
    return { id: there, share: id };
  }

  /// Profile `profileId` lent to station `to` for a move's sake, this station staying its host: shared with it (with this
  /// station and `to` alone where it is not shared; `to` added where it is shared with stations it is not among), and
  /// `to` told so directly, answered once it has its copy (`share.borrow`); refused in words where it does not answer,
  /// what was changed here for it undone. What it changed, for `unlend` to undo.
  async lendTo(profileId: string, to: string): Promise<{ share: string; made: boolean; widened: boolean }> {
    const p = this.profiles().find((x) => x.id === profileId);
    if (!p) throw new Error(`unknown profile ${profileId}`);
    if (isObject(p.share) && p.share.borrowed === true) throw new Error("this profile is another station's");
    const me = this.me();
    if (me === null) throw new Error("this station is in no workspace");
    let made = false;
    let widened = false;
    if (!isObject(p.share)) {
      await this.shareProfile(profileId, true, [me, to], null, "a move");
      made = true;
    } else if (p.share.allowAuto === true) {
      // (one that follows the whitelist and leaves `to` out: `to` let besides, the whitelist still followed)
      if (!this.autoAllow(p.share.allow).includes(to)) {
        await this.shareProfile(profileId, true, [...(Array.isArray(p.share.allow) ? p.share.allow : []), to], null, "a move", true);
        widened = true;
      }
    } else if (Array.isArray(p.share.allow) && !p.share.allow.includes(to)) {
      await this.shareProfile(profileId, true, [...p.share.allow, to], null, "a move");
      widened = true;
    }
    const now = this.profiles().find((x) => x.id === profileId)!;
    const share = String(now.share.id);
    const allow = this.shares().get(share)?.allow ?? null;
    // (its account read first: its version and allowance's revision then of one moment)
    const email = now.access?.kind === "subscription" ? await this.emailOf(now) : null;
    const state = this.readState();
    const version = state.hosted[share]?.version ?? 1;
    try {
      const supported = !allowlistProfile(now) || readsModelPolicy(await this.deps.ask(to, null, { method: "describe", caps: MODEL_POLICY_CAPS }));
      await this.deps.ask(to, null, {
        method: allowlistProfile(now) && supported ? "share.borrowModelPolicy" : "share.borrow",
        id: share, version, profile: profileForBorrower(now, supported), email,
        ...(supported ? {} : { enabled: false, policyUpgrade: true }),
        allow, ...(now.share.allowAuto === true ? { allowAuto: true } : {}), workspaces: this.sharedIn(now), quotaRevision: state.hosted[share]?.quotaRevision ?? 0,
      });
      if (!supported) throw new Error(MODEL_POLICY_UPGRADE);
      this.told(share, to, version);
    } catch (e) {
      await this.unlend(share, to, made, widened).catch(() => {});
      throw e;
    }
    return { share, made, widened };
  }

  /// What `lendTo` changed undone, this station its host: the share made for it undone, or `to` taken out of those it
  /// was added to; `to` told so as the sharing tells it (now, or once it is heard from).
  async unlend(share: string, to: string, made: boolean, widened: boolean): Promise<void> {
    const p = this.profiles().find((x) => isObject(x.share) && x.share.id === share && x.share.borrowed !== true);
    if (p === undefined) return;
    if (made) await this.shareProfile(String(p.id), false, null, null, "a move done with it");
    else if (widened && p.share.allowAuto === true) {
      const rest = (Array.isArray(p.share.allow) ? p.share.allow : []).filter((x: string) => x !== to);
      await this.shareProfile(String(p.id), true, rest.length > 0 ? rest : null, null, "a move done with it", true);
    } else if (widened && Array.isArray(p.share.allow)) await this.shareProfile(String(p.id), true, p.share.allow.filter((x: string) => x !== to), null, "a move done with it");
  }

  /// A share lent to this station by its host for a move (`lendTo`): its copy placed here before this answers.
  private async borrow(peer: string, id: string, request: Json): Promise<Json> {
    if (!/^sh-[0-9a-z]{10,40}$/.test(id)) throw new Error("bad share id");
    if (this.shares().has(id)) return { borrowed: true };
    const me = this.me();
    const allow: string[] | null = Array.isArray(request?.allow) ? request.allow : null;
    if (allow !== null && (me === null || !allow.includes(me))) throw new Error("this station is not among those it is shared with");
    const state = this.readState();
    // (a copy put in the place of what was had, never that one changed where it is: a pass of `reconcile` waiting on its
    // host holds it, and finds by that it was taken over, as `heard` does)
    const before = state.borrowed[id];
    // (`heard` may have put a placeholder here first, never placed: still a first copy)
    const first = before === undefined || before.version < 0;
    const had: Borrowed = before
      ? { ...before, host: peer, allow }
      : { version: -1, hash: "", kind: "profile", name: String(request?.profile?.name ?? id), host: peer, allow, stale: true };
    if (request?.allowAuto === true) had.allowAuto = true;
    else delete had.allowAuto;
    const home = await this.placeProfile(id, had, request);
    had.version = Number(request?.version ?? 0);
    had.quotaRevision = Number(request?.quotaRevision ?? 0);
    had.stale = false;
    state.borrowed[id] = had;
    this.writeState(state);
    this.checked.add(id);
    await this.placedHome(home);
    if (first) {
      const profile = this.profiles().find((p) => p.share?.id === id && p.share?.borrowed === true);
      if (profile) this.deps.profileAdded?.(String(profile.id));
    }
    void this.reconcile();
    return { borrowed: true };
  }

  /// A share a move made (`moveProfile` `shareFirst`) undone once its login is home again (move/accounts.ts `back`): no
  /// longer shared, each station told so letting go of its copy, where it is this station's again under that share and
  /// allowed to none but `stations` (the two of the move). One a person opened to another station meanwhile (or to
  /// every station) stays shared, and the log says so: what a person gave is not taken away. True: undone.
  async unshareMoved(share: string, stations: string[]): Promise<boolean> {
    const p = this.profiles().find((x) => isObject(x.share) && x.share.id === share && x.share.borrowed !== true);
    if (p === undefined) {
      log.info("share", "a share a move made is not undone: this station does not host it", { share });
      return false;
    }
    const allow: string[] | null = Array.isArray(p.share.allow) ? p.share.allow : null;
    // (one a person set to follow the whitelist since stays shared too)
    if (p.share.allowAuto === true || allow === null || allow.some((s) => !stations.includes(s))) {
      log.info("share", "a share a move made stays shared: a person allowed other stations since", { profile: p.id, share, allow: allow === null ? "every station" : allow.map((s) => s.slice(0, 8)).join(",") });
      return false;
    }
    await this.shareProfile(String(p.id), false, null, null, "a move back");
    return true;
  }

  /// A profile not shared moved to `to`: the other station takes it as its own, then it is gone from here.
  private async moveOwn(p: Json, to: string, ws: string, credentials: Record<string, string>, t: (key: string, args?: Record<string, unknown>) => string, lang: Lang): Promise<{ id: string }> {
    const key = `own:${p.id}`;
    if (this.moving.has(key)) throw new Said(code("station.share.moving"), lang);
    this.moving.add(key);
    let there: string;
    try {
      const answer = await this.deps.ask(to, ws, { method: allowlistProfile(p) ? "share.takeModelPolicy" : "share.take", own: true, profileId: p.id, profile: { ...portable(p, true), access: p.access }, served: this.sharedIn(p), lang, email: await this.emailOf(p), credentials });
      if (answer?.taken !== true || typeof answer.id !== "string") throw new Said(code("station.share.moveNotTaken"), lang);
      there = answer.id;
      // (the other has it now: the login here goes, so that one station alone renews it)
      const home = this.home(p);
      for (const name of Object.keys(credentials)) await rm(join(home, name), { force: true });
      await this.deps.config.updateSoon((raw) => {
        raw.profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).filter((x: Json) => x?.id !== p.id);
      });
    } finally {
      this.moving.delete(key);
    }
    log.info("share", "a profile moved to another station", { profile: p.id, to, there });
    await this.deps.profileGone?.(p.id).catch((error) => log.warn("share", "moving sessions off a profile moved away failed", { profile: p.id, error: (error as Error).message }));
    this.deps.changed();
    return { id: there };
  }

  /// A profile's id here for one handed over as `wanted` there: that id where it is free, else the next free one of it.
  private idFor(wanted: unknown, fallback: string): string {
    const taken = new Set(this.profiles().map((x) => String(x.id)));
    const base = typeof wanted === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(wanted) ? wanted : fallback;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id;
  }

  /// The workspaces of this station's a profile handed over is withheld from: those of them it did not serve on
  /// the station it came from (`served`, as `sharedIn` says them there), so that it serves here no workspace it did not
  /// serve there (including this station's home workspace). Null where the other station did not say (one from before): as before.
  private withheldFor(served: unknown, _lang: unknown): string[] | null {
    if (!Array.isArray(served)) return null;
    return this.deps.cloud.fullMemberships().map((m) => m.workspace).filter((w) => !served.includes(w));
  }

  /// The login files handed over with a profile, written in its home here (only those its runtime signs in with).
  private async writeSignIns(home: string, given: Json, credentials: unknown) {
    const allowed = new Set(signInFiles(given, this.services));
    for (const [name, data] of Object.entries(isObject(credentials) ? credentials : {})) {
      if (!allowed.has(name) || typeof data !== "string") continue;
      const path = join(home, name);
      try {
        if ((await lstat(path)).isSymbolicLink()) await unlink(path);
      } catch {}
      await writePrivateSoon(path, Buffer.from(data, "base64"));
    }
  }

  /// What `taken` keeps is read by `takeOwn` alone, for the same hand-over asked again (its answer lost), and only while
  /// the profile it names is here: one whose profile is gone (moved on, removed) is over, and goes.
  private forgetTaken(state: State) {
    const ids = new Set(this.profiles().map((x) => x?.id));
    for (const [asked, id] of Object.entries(state.taken ?? {})) if (!ids.has(id)) delete state.taken![asked];
  }

  /// A profile not shared handed over by another station of a workspace both are in: this station's own from now on,
  /// under the id it had there where that is free. One of the same account here already (or taken before, its answer
  /// lost) is the one taken.
  private async takeOwn(peer: string, request: Json): Promise<Json> {
    const given = isObject(request.profile) ? request.profile : null;
    if (!given || typeof given.runtime !== "string" && given.runtime !== undefined) throw new Error("nothing handed over");
    if (given.runtime === "acp" || given.acp !== undefined) throw new Said(code("station.share.acpLocalOnly"));
    const state = this.readState();
    const asked = `${peer}/${String(request.profileId ?? "")}`;
    const before = state.taken?.[asked];
    if (before !== undefined && this.profiles().some((x) => x.id === before)) return { taken: true, id: before };
    const email = typeof request.email === "string" && request.email !== "" ? request.email : null;
    let same: Json | undefined;
    for (const x of email === null ? [] : this.profiles()) {
      if (x.machine !== true && !(isObject(x.share) && x.share.borrowed === true) && x.runtime === given.runtime && x.access?.kind === given.access?.kind && serviceOf(x) === serviceOf(given) && (await this.emailOf(x)) === email) {
        same = x;
        break;
      }
    }
    if (same !== undefined) return { taken: true, id: same.id, had: true };
    const withheld = this.withheldFor(request.served, request.lang);
    const localId = this.idFor(request.profileId, `moved-${randomBytes(4).toString("hex")}`);
    const home = join(this.deps.data, "homes", localId);
    // The login written first, then the profile and what it was taken as, in this share's turn (`serially`): nothing of
    // the shares reads one without the other.
    await mkdir(home, { recursive: true });
    await this.writeSignIns(home, given, request.credentials);
    await this.deps.config.updateSoon((raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const made: Json = { ...portable(given, true), access: given.access, id: localId, home: `homes/${localId}` };
      if (withheld !== null && withheld.length > 0) made.withheld = withheld;
      if (!isObject(made.env)) made.env = {};
      list.push(made);
      raw.profiles = list;
    });
    (state.taken ??= {})[asked] = localId;
    this.forgetTaken(state);
    this.writeState(state);
    log.info("share", "a profile handed over to this station", { id: localId, from: peer });
    this.deps.changed();
    return { taken: true, id: localId };
  }

  /// Told as a shared profile is handed over to this station to host (share `id`, from `peer`): a move's (move/
  /// accounts.ts) undoes the share its trip made once the login is home again, by whatever route it came.
  onHosted: ((id: string, peer: string) => void) | null = null;

  /// A profile handed over by the station that has it (one this station borrows it from, or any station of its
  /// workspaces for one not seen here).
  /// One at a time (`serially`, with what else changes `state.hosted`): what one looked at to decide (its id here, a copy
  /// it had, one of the same account) is as it was when it is written.
  private take(peer: string, request: Json): Promise<Json> {
    return this.serially(() => (request?.own === true ? this.takeOwn(peer, request) : this.takeShared(peer, request)));
  }

  private async takeShared(peer: string, request: Json): Promise<Json> {
    const id = String(request?.id ?? "");
    if (!/^sh-[0-9a-z]{10,40}$/.test(id)) throw new Error("bad share id");
    const state = this.readState();
    const had = state.borrowed[id];
    if (had && had.host !== peer) throw new Error("only the station that has it can hand it over");
    const mine = this.profiles().find((x) => isObject(x.share) && x.share.id === id && x.share.borrowed !== true);
    if (this.shares().has(id)) return { taken: true, ...(mine ? { id: mine.id } : {}) };
    const given = isObject(request.profile) ? request.profile : null;
    if (!given) throw new Error("nothing handed over");
    if (given.runtime === "acp" || given.acp !== undefined) throw new Said(code("station.share.acpLocalOnly"));
    // (the workspaces it served there, and no more, as it is this station's to share now)
    const withheld = this.withheldFor(request.served, request.lang);
    // (the copy here keeps its id; else the id it had there, where that is free here)
    const existing = this.profiles().find((x) => isObject(x.share) && x.share.id === id);
    const localId = existing?.id ?? (typeof request.profileId === "string" ? this.idFor(request.profileId, id) : id);
    const home = join(this.deps.data, "homes", localId);
    // The login written first, then the profile and the share in one step: nothing reads one without the other.
    await mkdir(home, { recursive: true });
    await this.writeSignIns(home, given, request.credentials);
    const allow = Array.isArray(request.allow) ? request.allow : null;
    // (one that follows the whitelist goes on following it here, with those a move lent it to besides)
    const auto = request.allowAuto === true;
    const extra = Array.isArray(request.extra) ? request.extra.filter((s: unknown) => typeof s === "string") : [];
    const made: Json = { ...portable(given, true), access: given.access, id: localId, home: `homes/${localId}`, share: auto ? { id, allow: extra.length > 0 ? extra : null, allowAuto: true } : { id, allow } };
    if (withheld !== null && withheld.length > 0) made.withheld = withheld;
    if (!isObject(made.env)) made.env = {};
    // (hashed as it will be, its login written: the profile, the copy let go and the share then, in this share's turn)
    const hash = await this.profileHash(made);
    await this.deps.config.updateSoon((raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const at = list.findIndex((x) => x.id === localId);
      if (at >= 0) list[at] = made;
      else list.push(made);
      raw.profiles = list;
    });
    const after = this.readState();
    delete after.borrowed[id];
    // The station that handed it over keeps a copy, at this version.
    const version = Number(request.version ?? 1);
    const quotaRevision = Number.isSafeInteger(request.quotaRevision) && request.quotaRevision >= 0 ? request.quotaRevision : 0;
    const resetKeys = Array.isArray(request.resetKeys) ? request.resetKeys.filter((key: unknown): key is string => typeof key === "string").slice(-32) : [];
    after.hosted[id] = { version, hash, kind: "profile", name: String(given.name ?? localId), allow, told: { [peer]: version }, quotaRevision, resetKeys };
    this.writeState(after);
    log.info("share", "a shared profile handed over to this station", { id, from: peer });
    void this.reconcile();
    this.onHosted?.(id, peer);
    return { taken: true, id: localId };
  }

  // ── the account pool across workspaces (share/pool.ts) ──

  private readPool() {
    try {
      this.pool = readPoolKept(JSON.parse(readFileSync(join(this.root, "pool.json"), "utf8"))); // sync: read once, before the station serves
    } catch {
      this.pool = emptyPool();
    }
    // (a pool.json from before `local`: the hosts its machine's agent put are this machine's own)
    if (this.pool.local.length === 0 && Object.keys(this.pool.records).length === 0) this.pool.local = this.pool.hosts.filter((h) => h.source === "local");
    // (its managers' hosts not made a record yet, whatever the role or the other workspaces' records (a Pion station
    // keeps them aside, and its hosts as they came): kept aside to be made one where this station is not known yet)
    const home = this.deps.cloud.home();
    const legacy = legacyHostsOf(this.pool, home);
    if (legacy.length > 0) this.pool.legacyHosts = legacy;
    else delete this.pool.legacyHosts;
    // (made records where this station is known now: `poolLegacy` once it is, else)
    if ((this.pool.legacyHosts ?? []).length > 0 && this.me() !== null && this.deps.sign !== undefined) {
      this.pool.records = this.poolRecords(this.pool);
      // (only those made a record let go: one whose workspace is not known yet kept aside until it is)
      const left = legacyHostsOf(this.pool, home);
      if (left.length > 0) this.pool.legacyHosts = left;
      else delete this.pool.legacyHosts;
    }
    // (the hosts as the records make them now, as the role says: a Pion station before keeps the records level, not
    // the hosts; a pool trusts none, its copies taken back as it starts; a managers' host not made a record yet, this
    // station not known yet, trusted still until it is: `poolLegacy`)
    this.pool.hosts = hostsOf(this.pool, home);
    if (this.pool.role !== "pool" && this.pool.borrowBlocked !== true) for (const h of this.pool.legacyHosts ?? []) if (this.pool.records[h.consumerWorkspace ?? home ?? ""]?.member === undefined && !this.pool.hosts.some((x) => x.station === h.station && x.workspace === h.workspace && x.consumerWorkspace === h.consumerWorkspace)) this.pool.hosts.push(h);
    // (the stations heard whose word ended, or one kept without it, let go as it is read)
    const now = Math.floor(wall.now() / 1000);
    for (const [ws, by] of Object.entries(this.pool.heard)) {
      for (const [station, k] of Object.entries(by)) if (k.exp <= now) delete by[station];
      if (Object.keys(by).length === 0) delete this.pool.heard[ws];
    }
  }

  /// pool.json written through (0600), the latest only.
  private writePool(): Promise<void> {
    // (what the pool is as its turn comes, after any config or host put before it: never an older one over theirs)
    return this.poolSerial(() => this.keepPool(this.pool)).catch((error) => {
      log.warn("share", "the account pool's state not written", { error: (error as Error).message });
    });
  }

  /// pool.json made `pool` (throws if it is not written). Only in a turn of `poolSerial`.
  private keepPool(pool: PoolKept): Promise<void> {
    this.poolFile ??= new PrivateFile(join(this.root, "pool.json"));
    return this.poolFile.write(JSON.stringify(pool, null, 2));
  }

  /// The account pool's config puts, its hosts' changes and its writes, one at a time in the order asked: each looks at
  /// the pool as the one before left it, and what it writes is never written over by an older snapshot.
  private poolChain: Promise<unknown> = Promise.resolve();
  private poolSerial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.poolChain.then(f, f);
    this.poolChain = run.catch(() => undefined);
    return run;
  }

  /// Once the pool's targets being told now are, and what that wrote is written (tests).
  async poolTold(): Promise<void> {
    while (this.poolTelling !== null) await this.poolTelling.run;
    await this.poolWritten();
  }

  /// Once what the pool asked to be written is.
  async poolWritten(): Promise<void> {
    await this.poolChain;
    return this.poolFile?.written() ?? Promise.resolve();
  }

  /// Why profile `p` is not lent to an account pool's targets (null: it is): a subscription of this station's own whose
  /// login may be shared (`shareRefusal`) alone, never a key, a copy or a service.
  private poolRefusal(p: Json | undefined): string | null {
    if (!p) return "no such profile on this station";
    if (isObject(p.share) && p.share.borrowed === true) return "this profile is another station's";
    if (p.access?.kind !== "subscription") return "only a subscription is lent to an account pool";
    if (isObject(p.share) && p.share.selector != null) return POOL_SELECTOR;
    if (p.runtime === "claude" && this.poolTokenLogins.has(String(p.id))) return POOL_TOKEN_LOGIN;
    return shareRefusal(p, this.services);
  }

  /// Which Claude profiles of this station's are a `claude setup-token` token (`poolTokenLogins`), looked at again.
  private async notePoolLogins(): Promise<void> {
    const found = new Set<string>();
    for (const p of this.profiles()) {
      if (!isObject(p) || p.runtime !== "claude" || p.access?.kind !== "subscription" || (isObject(p.share) && p.share.borrowed === true)) continue;
      const dir = p.machine === true ? join(platform.home(this.deps.env) ?? ".", ".claude") : this.home(p);
      if (await claudeTokenLoginIn(dir)) found.add(String(p.id));
    }
    this.poolTokenLogins = found;
  }

  /// What is lent to an account pool's target, as it goes out: refused when it lasts longer than its provider's own
  /// sign-in would (a year-long token), whatever let it through before.
  private poolLent(runtime: unknown, lent: Json): Json {
    const most = POOL_LEND_MOST_MS[String(runtime)] ?? 24 * 3600_000;
    const expiresAt = Number(lent?.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt - this.time.now() > most) throw new Error(POOL_TOO_LONG);
    // (an Antigravity CLI sign-in made of what is named alone, not of its file less what is known to be secret)
    if (runtime === "agy") return poolAgyLent(lent);
    return lent;
  }

  /// The pool's lease of share `id` (none: this station is no pool, or lends no such share).
  private poolLease(id: string) {
    return this.pool.role === "pool" ? this.pool.leases.find((l) => l.share_id === id) : undefined;
  }

  /// The share a profile of this station's goes by: its own (shared with stations of its workspaces), else the pool's
  /// lease of it (null: none).
  private shareIdOf(p: Json | undefined): string | null {
    if (!p) return null;
    if (isObject(p.share)) return p.share.borrowed !== true && typeof p.share.id === "string" ? p.share.id : null;
    return this.pool.role === "pool" ? (this.pool.leases.find((l) => l.profile_id === p.id)?.share_id ?? null) : null;
  }

  /// Whether station `station` of workspace `workspace` may borrow pool share `id` now: a target of its lease (named,
  /// or heard of a whole workspace it names, `poolConcrete`), its profile still one that is lent.
  private externalAllowed(id: string, workspace: string, station: string): boolean {
    const lease = this.poolLease(id);
    return lease !== undefined && this.leaseAllowed(lease, workspace, station);
  }

  /// `externalAllowed` of a lease in hand (`byId`: the profiles by id, read once for a walk of every lease).
  private leaseAllowed(lease: PoolKept["leases"][number], workspace: string, station: string, byId?: Map<string, Json>): boolean {
    if (this.pool.role !== "pool" || !this.poolLends(lease, workspace, station)) return false;
    return this.poolRefusal(byId !== undefined ? byId.get(lease.profile_id) : this.profiles().find((p) => p?.id === lease.profile_id)) === null;
  }

  /// This station's profiles by id, for a walk of every lease.
  private profilesById(): Map<string, Json> {
    const out = new Map<string, Json>();
    for (const p of this.profiles()) if (typeof p?.id === "string") out.set(p.id, p);
    return out;
  }

  /// Whether lease `lease` lends to station `station` of workspace `ws` now, as `poolConcrete` lists it, without
  /// listing the whole workspace.
  private poolLends(lease: PoolKept["leases"][number], ws: string, station: string, pool: PoolKept = this.pool): boolean {
    return lease.targets.some((t) => !isZone(t) && t.workspace === ws && t.station === station) || this.poolZoneLends(lease, ws, station, pool);
  }

  /// Whether a whole workspace's target of lease `lease` lends to station `station` of `ws` now: heard, its word not
  /// ended, on the whitelist where the target lends by it.
  private poolZoneLends(lease: PoolKept["leases"][number], ws: string, station: string, pool: PoolKept = this.pool): boolean {
    const zone = lease.targets.find((t) => isZone(t) && t.workspace === ws);
    const k = pool.heard[ws]?.[station];
    return zone !== undefined && k !== undefined && k.exp > Math.floor(wall.now() / 1000) && (zone.scope === "all" || k.auto);
  }

  /// The stations a lease lends to now: those it names, and each heard of a whole workspace it names whose word has
  /// not ended (`heard`; for a `whitelist` one, each that last said it takes automatically assigned chats).
  private poolConcrete(lease: PoolKept["leases"][number], pool: PoolKept = this.pool): PoolTarget[] {
    const out = lease.targets.filter((t) => !isZone(t));
    const seen = new Set(out.map((t) => targetKey(t)));
    const now = Math.floor(wall.now() / 1000);
    for (const z of lease.targets) {
      if (!isZone(z)) continue;
      for (const [station, k] of Object.entries(pool.heard[z.workspace] ?? {})) {
        const key = targetKey({ workspace: z.workspace, station });
        if (k.exp <= now || !(z.scope === "all" || k.auto) || seen.has(key)) continue;
        seen.add(key);
        out.push({ workspace: z.workspace, station });
      }
    }
    return out;
  }

  /// A consumer's ask as workspace `as` (`askedAsPool`) with the cloud's word that it is one of that workspace's
  /// stations (`proof`, mesh/credential.ts `verifyMembership`, by this station's own grant keys and origin): kept as
  /// heard (`heard`) until its word ends, with whether it takes automatically assigned chats (`accept_auto_chats`), a
  /// target of each lease naming that whole workspace from then on. One heard before that shows no word now, or one
  /// that does not hold (expired, another workspace's, forged), is forgotten and owed its `gone` of what it was lent
  /// so. Whether its word holds now.
  private async poolZoneHeard(peer: string, as: string, request: Json): Promise<boolean> {
    let why: string | null = request?.proof === undefined ? "no membership token" : null;
    let exp = 0;
    if (why === null) try {
      ({ exp } = verifyMembership(request.proof, this.deps.cloud.grantKeys(null), typeof this.deps.cloud.state?.origin === "string" ? this.deps.cloud.state.origin : "", peer, as));
    } catch (e) {
      why = (e as Error).message;
    }
    const auto = request?.accept_auto_chats === true;
    const had = this.pool.heard[as]?.[peer];
    if (why === null) {
      if (had?.auto === auto && had.exp >= exp) return true;
      const lent = this.poolLentTo(as, peer);
      // (kept in the order last heard, the oldest let go past POOL_HEARD_MOST)
      const of = (this.pool.heard[as] ??= {});
      delete of[peer];
      of[peer] = { auto, exp: Math.max(exp, had?.exp ?? 0) };
      this.trimHeard();
      const key = targetKey({ workspace: as, station: peer });
      // (off the whitelist now: owed its gone, told again as it is on it again; on it again: lent, owed no gone)
      this.poolWithdraw(as, peer, lent);
      const byId = this.profilesById();
      for (const l of this.pool.leases) {
        const to = this.pool.owed[l.share_id];
        if (to === undefined || !to.includes(key) || !this.leaseAllowed(l, as, peer, byId)) continue;
        const left = to.filter((k) => k !== key);
        if (left.length > 0) this.pool.owed[l.share_id] = left;
        else delete this.pool.owed[l.share_id];
      }
    } else {
      if (had === undefined) return false;
      this.forgetHeard(as, peer);
    }
    await this.writePool();
    if (this.pool.role === "pool") this.kickPool();
    return why === null;
  }

  /// Whether a lease names station `station` of workspace `ws` itself (never only as one of a whole workspace).
  private poolNamed(ws: string, station: string): boolean {
    return this.pool.leases.some((l) => l.targets.some((t) => !isZone(t) && t.workspace === ws && t.station === station));
  }

  /// Station `station` of workspace `ws` no longer heard: owed its `gone` of each share it was lent so alone.
  private forgetHeard(ws: string, station: string): void {
    const lent = this.poolLentTo(ws, station);
    delete this.pool.heard[ws]?.[station];
    if (this.pool.heard[ws] !== undefined && Object.keys(this.pool.heard[ws]!).length === 0) delete this.pool.heard[ws];
    this.poolWithdraw(ws, station, lent);
  }

  /// The shares station `station` of workspace `ws` has of this pool: lent to it now, told of, or a slot of held.
  private poolLentTo(ws: string, station: string): Set<string> {
    const key = targetKey({ workspace: ws, station });
    const out = new Set<string>();
    if (this.pool.role !== "pool") return out;
    const byId = this.profilesById();
    for (const l of this.pool.leases) if (this.leaseAllowed(l, ws, station, byId) || this.pool.told[l.share_id]?.[key] !== undefined) out.add(l.share_id);
    for (const slot of this.hostedSlots.values()) if (slot.peer === station && slot.as === ws) out.add(slot.shareId);
    return out;
  }

  /// Each of shares `had` station `station` of workspace `ws` is lent no longer: its `gone` owed (kept before
  /// anything else of it is let go), its being told and its slots let go.
  private poolWithdraw(ws: string, station: string, had: Set<string>): void {
    const key = targetKey({ workspace: ws, station });
    for (const id of had) {
      if (this.externalAllowed(id, ws, station)) continue;
      this.owe(id, key);
      delete this.pool.told[id]?.[key];
      this.dropHostedSlots(id, station, ws);
    }
  }

  /// `heard` kept within POOL_HEARD_MOST, the stations heard longest ago let go.
  private trimHeard(): void {
    let n = Object.values(this.pool.heard).reduce((a, by) => a + Object.keys(by).length, 0);
    for (const ws of Object.keys(this.pool.heard)) {
      for (const station of Object.keys(this.pool.heard[ws]!)) {
        if (n <= POOL_HEARD_MOST) return;
        delete this.pool.heard[ws]![station];
        n--;
      }
      if (Object.keys(this.pool.heard[ws]!).length === 0) delete this.pool.heard[ws];
    }
  }

  /// The pool station `station` (of `workspace`, lending to this station's workspace `as`; any where not said) this
  /// station takes leases from.
  private poolHostOf(station: string, workspace?: string, as?: string): PoolHost | undefined {
    const home = this.deps.cloud.home();
    return this.pool.hosts.find((h) => h.station === station && (workspace === undefined || h.workspace === workspace) && (as === undefined || (h.consumerWorkspace ?? home) === as));
  }

  /// Whether this station may ask `target` of workspace `workspace` (another than its own) for the pool (mesh/peer.ts
  /// `Outside`): a pool station it takes leases from, a target of one of its own leases, or one still owed a `gone`.
  reachesOutside(target: string, workspace: string): boolean {
    if (this.poolHostOf(target, workspace) !== undefined) return true;
    if (this.pool.role === "pool") {
      const byId = this.profilesById();
      if (this.pool.leases.some((l) => this.leaseAllowed(l, workspace, target, byId))) return true;
    }
    const key = targetKey({ workspace, station: target });
    return Object.values(this.pool.owed).some((to) => to.includes(key));
  }

  /// Where a copy's host is asked for a pool's lease: in the pool's workspace, as this station's workspace it lends to.
  /// The workspaces of this station's a pool's copy is lent to whose pool is still trusted for them.
  private poolTrusted(had: Borrowed): string[] {
    return poolAses(had).filter((w) => this.poolHostOf(had.host, had.hostWorkspace, w) !== undefined);
  }

  /// Where a request about pool share `id` (or, none named, as workspace `as` of this station's) goes: in the pool's
  /// workspace, as a workspace of this station's it is lent to, each copy by its own lease, never another's.
  private poolLinkOf(host: string, id?: string, as?: string): { hostWorkspace: string; as: string } | null {
    const had = id === undefined ? undefined : this.readState().borrowed[id];
    if (had?.pool === true && had.host === host && typeof had.hostWorkspace === "string") {
      const trusted = this.poolTrusted(had);
      const pick = as !== undefined && trusted.includes(as) ? as : trusted[0];
      if (pick !== undefined) return { hostWorkspace: had.hostWorkspace, as: pick };
    }
    const home = this.deps.cloud.home();
    const h = this.pool.hosts.find((x) => x.station === host && (as === undefined || (x.consumerWorkspace ?? home) === as));
    const at = as ?? (h ? (h.consumerWorkspace ?? home) : null);
    return h && at !== null ? { hostWorkspace: h.workspace, as: at } : null;
  }

  /// A request to the host a copy is had from: an account pool's across workspaces naming the workspace it lends to
  /// (`as`, share/pool.ts: the request's own, else that of the copy it names), any other as before.
  private askHost(host: string, ws: string | null, request: Json): Promise<Json> {
    const profile = ["share.lend", "share.copilotLease"].includes(request?.method)
      ? this.profiles().find((p) => p.share?.id === request.id && p.share?.borrowed === true)
      : undefined;
    request = { ...request, caps: MODEL_POLICY_CAPS, ...(profile ? { policyFingerprint: policyFingerprint(profile) } : {}) };
    const link = this.rosters()?.has(host) === true ? null : this.poolLinkOf(host, typeof request?.id === "string" ? request.id : undefined, typeof request?.as === "string" ? request.as : undefined);
    if (link === null) return this.deps.ask(host, ws, request);
    return this.deps.ask(host, link.hostWorkspace, { ...request, as: link.as, ...this.poolProof() });
  }

  /// The lease generation of an account pool's copy (null: not one): raised as it is taken away (`drop`).
  private poolGenOf(profile: Json): number | null {
    const id = profile?.share?.id;
    return profile?.share?.origin === "pool" && typeof id === "string" ? (this.poolGen.get(id) ?? 0) : null;
  }

  /// Whether what was lent of a pool's copy asked at generation `gen` may still be kept: its lease not taken back since.
  private poolStands(profile: Json, gen: number | null): boolean {
    if (gen === null) return true;
    const id = String(profile.share.id);
    return (this.poolGen.get(id) ?? 0) === gen && this.readState().borrowed[id]?.pool === true;
  }

  /// A notice to a station borrowing a share hosted here: a pool's target in its own workspace, naming the pool's
  /// (`from`, `pool`), any other as before.
  private tellBorrower(peer: string, id: string, request: Json): Promise<Json> {
    const lease = this.poolLease(id);
    const target = lease === undefined ? undefined : this.poolConcrete(lease).find((t) => t.station === peer);
    const home = this.deps.cloud.home();
    if (target === undefined || home === null || this.rosters()?.has(peer) === true) return this.deps.ask(peer, null, request);
    return this.deps.ask(peer, target.workspace, { ...request, from: home, pool: true });
  }

  /// A request of a station of another workspace (mesh/peer.ts `answerPeerRequest`'s outside branch), made in this
  /// station's `workspace`: a pool station's notice to a consumer here (`from`, `pool`), or a consumer's ask of a share
  /// this pool station lends (`as`). Nothing else is answered across workspaces.
  async handleOutside(peer: string, request: Json, workspace?: string): Promise<Json> {
    const method = String(request?.method ?? "");
    const ws = workspace ?? this.deps.cloud.home();
    if (ws === null) throw new Error(NOT_THERE);
    if (POOL_HOST_TELLS.has(method)) {
      if (request?.pool !== true || typeof request?.from !== "string") throw new Error("a notice across workspaces says the pool it is of");
      return this.heardFromPool(peer, method, request, ws);
    }
    if (POOL_CONSUMER_ASKS.has(method)) {
      if (!isWorkspaceId(request?.as)) throw new Error("a request across workspaces says the workspace it is for");
      return this.askedAsPool(peer, method, request, ws, request.as);
    }
    throw new Error(`not answered across workspaces: ${method}`);
  }

  /// A consumer's ask of a share this pool station lends (`as`: its workspace): only a target of the share's lease,
  /// only in the pool's own (home) workspace, only a profile.
  private async askedAsPool(peer: string, method: string, request: Json, ws: string, as: string): Promise<Json> {
    // (a target heard from again, awake or back: what was not told it, a `gone` owed too, is told at once, not after
    // the retries' backoff)
    // (not while telling: a target asking as it is told would have it told again and again)
    if (this.poolPending && this.poolTelling === null) this.kickPool();
    const proven = ws === this.deps.cloud.home() ? await this.poolZoneHeard(peer, as, request) : false;
    if (this.pool.role !== "pool" || ws !== this.deps.cloud.home()) throw new Error(NOT_FOR_IT);
    // A station no lease names itself is lent on the word it shows with this very ask alone, whatever was heard of it
    // before, and only where a lease lends to it by that word (a whitelist's by its `accept_auto_chats` now).
    const asked = typeof request?.id === "string" ? request.id : "";
    if (!this.poolNamed(as, peer) && (!proven || !(asked !== "" ? this.externalAllowed(asked, as, peer) : this.pool.leases.some((l) => this.leaseAllowed(l, as, peer, this.profilesById()))))) throw new Error(NOT_FOR_IT);
    if (method === "share.list") return { shares: this.poolListFor(peer, as) };
    if (method === "share.slotRenew") return this.handleSlotRenew(peer, request, as);
    const id = String(request?.id ?? "");
    // (letting go of a slot is never refused: it only frees one)
    if (method === "share.slotRelease") return this.handleSlotRelease(peer, id, request);
    if (!this.externalAllowed(id, as, peer)) throw new Error(NOT_FOR_IT);
    const own = this.shares().get(id);
    if (own?.kind !== "profile") throw new Error(NOT_FOR_IT);
    if (method === "share.version") return { version: this.readState().hosted[id]?.version ?? 0, slotEpoch: this.slotEpoch };
    return this.answerProfile(peer, id, own, method, request, as);
  }

  /// What a consumer `peer` of workspace `as` may borrow of this pool now (`share.list`): each share lent to it, at
  /// its version, by its name.
  private poolListFor(peer: string, as: string): Json[] {
    const out: Json[] = [];
    const state = this.readState();
    const own = this.shares();
    const byId = this.profilesById();
    for (const lease of this.pool.leases) {
      if (!this.leaseAllowed(lease, as, peer, byId)) continue;
      const now = own.get(lease.share_id);
      const hosted = state.hosted[lease.share_id];
      if (now?.kind !== "profile" || hosted === undefined || hosted.unread !== undefined) continue;
      out.push({ id: lease.share_id, version: hosted.version, name: now.name });
    }
    return out;
  }

  /// A pool station's notice to this one, in workspace `ws` of this station's: heard only from a pool host kept for it
  /// (`poolHosts`), of a profile alone; a share it gave and takes back is taken away here at once with what was lent.
  private async heardFromPool(peer: string, method: string, request: Json, ws: string): Promise<Json> {
    const host = this.poolHostOf(peer, request.from, ws);
    if (host === undefined) throw new Error("this station takes no account pool's word from that station");
    const id = String(request?.id ?? "");
    const state = this.readState();
    const had = state.borrowed[id];
    if (had !== undefined && (had.pool !== true || had.host !== peer)) throw new Error("only the station that has it says so");
    // (a share of this station's own of that id, or a profile of its own going by it: never taken for a pool's copy)
    if (had === undefined && (state.hosted[id] !== undefined || this.profiles().some((p) => isObject(p?.share) && p.share.id === id && p.share.origin !== "pool"))) throw new Error("this station has a share of that id of its own");
    if (method === "share.copilotInvalidate") {
      if (had !== undefined) this.borrowedCopilot.forget(id);
      return { heard: true };
    }
    if (method === "share.slots") return had === undefined ? { heard: false } : this.heardSlots(peer, id, request);
    if (!isShareId(id)) throw new Error("bad share id");
    // (one at a time with the pool's other changes here: two workspaces' gones at once never write back what the
    // other took away)
    if (request.gone === true) return this.poolSerial(() => this.poolGone(peer, id, ws));
    if (request.kind !== "profile") throw new Error("an account pool lends profiles alone");
    if (typeof request.host === "string") throw new Error("an account pool's lease does not move");
    const version = Number(request.version ?? 0);
    // (read and written in a turn of the pool's changes here, as `poolGone`)
    const fresh = await this.poolSerial(async () => {
      const kept = this.readState();
      const was = kept.borrowed[id];
      if (was !== undefined && (was.pool !== true || was.host !== peer)) throw new Error("only the station that has it says so");
      if (was !== undefined && was.version === version && was.stale !== true && poolAses(was).includes(ws)) return false;
      const ases = [...new Set([...(was !== undefined ? poolAses(was) : []), ws])];
      this.borrowedCopilot.forget(id);
      const now: Borrowed = { ...(was ?? { version: -1, hash: "" }), kind: "profile", name: String(request.name ?? id), host: peer, allow: null, stale: true, pool: true, hostWorkspace: host.workspace, as: ases[0]!, ases };
      if (host.name !== "") now.poolName = host.name;
      else delete now.poolName;
      kept.borrowed[id] = now;
      this.bumpHostChange(peer);
      this.writeState(kept);
      return true;
    });
    if (!fresh) return { heard: true };
    // Heard only once the copy is in place at that version (the pool counts it lent by this answer, and the console
    // as delivered): one not placed is refused, and told again.
    await this.reconcile();
    for (let lane = this.hostLanes.get(peer); lane !== undefined; lane = this.hostLanes.get(peer)) await lane.run;
    const placed = this.readState().borrowed[id];
    if (placed?.pool !== true || placed.stale === true || placed.version !== version || !poolAses(placed).includes(ws)) throw new Error("the lease's copy is not in place here yet");
    if (!this.profiles().some((p) => isObject(p?.share) && p.share.id === id && p.share.origin === "pool")) throw new Error("the lease's copy is not in place here yet");
    return { heard: true };
  }

  /// A pool station's `gone` of share `id` for workspace `ws` of this station's (`heardFromPool`), in a turn of
  /// `poolSerial`: the copy as it is now narrowed to the workspaces left, or taken away.
  private async poolGone(peer: string, id: string, ws: string): Promise<Json> {
    const had = this.readState().borrowed[id];
    if (had !== undefined && (had.pool !== true || had.host !== peer)) throw new Error("only the station that has it says so");
    if (had !== undefined) {
      // (taken back for this workspace of this station's alone: the copy stays for another it is still lent to)
      const left = poolAses(had).filter((w) => w !== ws);
      this.bumpHostChange(peer);
      if (left.length > 0) {
        log.info("share", "an account pool took its lease back for one workspace; the copy serves the others", { id, host: peer.slice(0, 8) });
        // (no longer serving that workspace here, kept so on disk before anything else, whatever the pool says after;
        // the slots its sessions held as it let go of here, the pool having let go of them)
        await this.narrowPoolCopy(id, left);
        const after = this.readState();
        after.borrowed[id] = { ...had, as: left[0]!, ases: left, stale: true };
        this.writeState(after);
        this.dropHeldAs(id, left);
        void this.reconcile();
        return { heard: true };
      }
      log.info("share", "an account pool took its lease back; the copy and what was lent are taken away", { id, host: peer.slice(0, 8) });
      // (its copy taken out of config.json first: one not written there fails this, and the gone is told again,
      // the copy still known here to be taken away then)
      await this.drop(id, had);
      const after = this.readState();
      delete after.borrowed[id];
      this.writeState(after);
      this.deps.changed();
    } else if (this.profiles().some((p) => isObject(p?.share) && p.share.id === id && p.share.borrowed === true && p.share.origin === "pool")) {
      // (a copy left in config.json by a taking away that failed there: taken away now)
      await this.drop(id, { version: 0, hash: "", kind: "profile", name: id, host: peer, allow: null, pool: true });
      this.deps.changed();
    }
    return { heard: true };
  }

  /// Copies an account pool lent whose host is no longer kept here: taken away at once, with what was lent.
  private async dropUntrustedPool(): Promise<boolean> {
    const state = this.readState();
    let dropped = false;
    for (const [id, had] of Object.entries(state.borrowed)) {
      if (had.pool !== true) continue;
      const trusted = this.poolTrusted(had);
      if (trusted.length === poolAses(had).length && trusted.length > 0) continue;
      if (trusted.length > 0) {
        // (no longer trusted for some workspaces of this station's: the copy serves the rest, from now)
        // (written to config.json first: one not written fails here and is tried again, the copy still known to serve them)
        await this.narrowPoolCopy(id, trusted);
        const after = this.readState();
        after.borrowed[id] = { ...had, as: trusted[0]!, ases: trusted, stale: true };
        this.writeState(after);
        this.dropHeldAs(id, trusted);
        dropped = true;
        continue;
      }
      log.info("share", "an account pool is no longer trusted; its copy and what was lent are taken away", { id, host: had.host.slice(0, 8) });
      // (taken out of config.json first: kept known here, to be taken away again, while that fails)
      await this.drop(id, had);
      const after = this.readState();
      delete after.borrowed[id];
      this.writeState(after);
      dropped = true;
    }
    return dropped;
  }

  /// Leases whose profile is no longer lent (gone, a key now, a copy): the targets told of it are owed a `gone`.
  private settlePool(): boolean {
    if (this.pool.role !== "pool") return false;
    let changed = false;
    const byId = this.profilesById();
    for (const lease of this.pool.leases) {
      if (this.poolRefusal(byId.get(lease.profile_id)) === null) continue;
      const told = this.pool.told[lease.share_id];
      if (told === undefined) continue;
      for (const key of Object.keys(told)) changed = this.owe(lease.share_id, key) || changed;
      delete this.pool.told[lease.share_id];
      changed = true;
    }
    // (a station told of a lease, or holding a slot of it, that it lends to no longer, its whitelist off, its word
    // ended or let go: owed its gone, its slots let go)
    const slotsOf = new Map<string, Set<string>>();
    for (const slot of this.hostedSlots.values()) if (slot.as !== undefined) (slotsOf.get(slot.shareId) ?? slotsOf.set(slot.shareId, new Set()).get(slot.shareId)!).add(targetKey({ workspace: slot.as, station: slot.peer }));
    for (const lease of this.pool.leases) {
      const id = lease.share_id;
      const had = new Set([...Object.keys(this.pool.told[id] ?? {}), ...(slotsOf.get(id) ?? [])]);
      for (const key of had) {
        const t = targetOf(key);
        if (t === null || this.leaseAllowed(lease, t.workspace, t.station, byId)) continue;
        this.owe(id, key);
        delete this.pool.told[id]?.[key];
        this.dropHostedSlots(id, t.station, t.workspace);
        changed = true;
      }
    }
    return changed;
  }

  /// Target `key` owed a `gone` of share `id`.
  private owe(id: string, key: string): boolean {
    const to = (this.pool.owed[id] ??= []);
    if (to.includes(key)) return false;
    to.push(key);
    return true;
  }

  /// Tells the pool's targets what changed (`share.changed` at each share's version) and those taken off a lease that
  /// it is gone, one pass at a time; one that did not answer is told again with the retries.
  private kickPool() {
    if (this.closed) return;
    if (this.poolTelling !== null) {
      this.poolTelling.again = true;
      return;
    }
    const lane = { run: Promise.resolve(), again: false };
    lane.run = (async () => {
      do {
        lane.again = false;
        try {
          await this.tellPoolOnce();
        } catch (e) {
          this.poolPending = true;
          log.warn("share", "telling an account pool's targets failed", { error: (e as Error).message });
        }
      } while (lane.again && !this.closed);
      if (this.poolPending) this.scheduleRetry();
    })().finally(() => {
      if (this.poolTelling === lane) this.poolTelling = null;
    });
    this.poolTelling = lane;
  }

  private async tellPoolOnce(): Promise<void> {
    if (this.localSyncing) await this.localSyncing;
    if (this.pool.role === "pool") await this.notePoolLogins();
    const home = this.deps.cloud.home();
    if (this.closed || home === null || this.me() === null) return;
    let pending = false;
    let dirty = this.settlePool();
    const tasks: Promise<void>[] = [];
    for (const [id, to] of Object.entries(this.pool.owed)) {
      for (const key of [...to]) {
        const t = targetOf(key);
        const done = () => {
          const left = (this.pool.owed[id] ?? []).filter((k) => k !== key);
          if (left.length > 0) this.pool.owed[id] = left;
          else delete this.pool.owed[id];
          dirty = true;
        };
        if (t === null) {
          done();
          continue;
        }
        tasks.push(this.deps.ask(t.station, t.workspace, { method: "share.changed", id, gone: true, from: home, pool: true }).then(done, (e) => {
          // (one that answered it keeps nothing of the pool's to take away; one refusing for now, starting, is told again)
          if (e instanceof Refused && POOL_GONE_SETTLED.test(e.message)) done();
          else pending = true;
        }));
      }
    }
    if (this.pool.role === "pool") {
      const state = this.readState();
      const own = this.shares();
      for (const lease of this.pool.leases) {
        const now = own.get(lease.share_id);
        const hosted = state.hosted[lease.share_id];
        if (now?.kind !== "profile" || hosted === undefined || hosted.unread !== undefined) continue;
        if (this.poolRefusal(now.profile) !== null) continue;
        const version = hosted.version;
        for (const t of this.poolConcrete(lease)) {
          const key = targetKey(t);
          if (this.pool.told[lease.share_id]?.[key] === version || this.pool.owed[lease.share_id]?.includes(key)) continue;
          tasks.push(this.deps.ask(t.station, t.workspace, { method: "share.changed", id: lease.share_id, kind: "profile", name: now.name, version, allow: null, from: home, pool: true }).then(() => {
            (this.pool.told[lease.share_id] ??= {})[key] = version;
            dirty = true;
          }, (e) => {
            // (a station of a whole workspace that keeps no word of this pool's, or is gone from it: no longer lent
            // to, until it shows the cloud's word again)
            if (e instanceof Refused && POOL_GONE_SETTLED.test(e.message) && !lease.targets.some((x) => !isZone(x) && targetKey(x) === key)) {
              this.forgetHeard(t.workspace, t.station);
              dirty = true;
              return;
            }
            pending = true;
            log.info("share", "an account pool's target could not be told of its lease", { id: lease.share_id, station: t.station.slice(0, 8), by: whoSaid(e), error: (e as Error).message });
          }));
        }
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
    this.poolPending = pending;
    if (dirty) {
      await this.writePool();
      this.deps.changed();
    }
  }

  /// PUT /v1/pool/config on the local status socket (api/status.ts): the desired state the machine's agent puts, taken
  /// whole (one of an older revision is not: what stands is answered), its effects at once: a target taken off a lease
  /// refused from now and told it is gone, a pool host no longer trusted dropped with what it lent.
  /// Its `login` then (pool-login.ts `configured`), unless the put was of an older revision; the station out of the
  /// pool's role ends a sign-in under way whatever came of the put.
  async putPoolConfig(given: PoolConfig): Promise<Json> {
    if (given.role === "pool") await this.notePoolLogins();
    // (one at a time: a put of an older revision that waited never goes over one taken meanwhile)
    let login: PoolConfig["login"];
    let gen: number | undefined;
    let pool: boolean | undefined;
    try {
      await this.poolSerial(async () => {
        const stale = given.revision < this.pool.revision;
        await this.putPoolConfigNow(given);
        if (!stale) login = given.login;
        gen = this.poolLeftGen;
        pool = this.pool.role === "pool";
      });
    } finally {
      await this.poolLogins?.configured(login, gen, pool);
    }
    return this.poolState();
  }

  private async putPoolConfigNow(given: PoolConfig): Promise<void> {
    if (given.revision < this.pool.revision) return;
    const before = this.pool;
    const profiles = this.profiles();
    const leases: PoolKept["leases"] = [];
    const ids = new Set<string>();
    for (const l of given.role === "pool" ? given.leases : []) {
      const p = profiles.find((x) => x?.id === l.profile_id);
      const own = p !== undefined && isObject(p.share) && p.share.borrowed !== true && typeof p.share.id === "string" ? (p.share.id as string) : null;
      const kept = before.leases.find((x) => x.profile_id === l.profile_id)?.share_id ?? null;
      const share = own ?? l.share_id ?? kept ?? newId();
      const other = profiles.find((x) => x?.id !== l.profile_id && isObject(x?.share) && x.share.id === share);
      if (ids.has(share) || other !== undefined) throw new PoolConfigError(`share ${share} is another profile's`);
      ids.add(share);
      leases.push({ ...(l.lease_id !== undefined ? { lease_id: l.lease_id } : {}), profile_id: l.profile_id, share_id: share, targets: l.targets.map((t) => ({ ...t })) });
    }
    const told = structuredClone(before.told);
    const owed = structuredClone(before.owed);
    const after = { ...before, role: given.role, leases };
    const revoked: { id: string; station: string; workspace: string }[] = [];
    for (const old of before.role === "pool" ? before.leases : []) {
      const now = leases.find((l) => l.share_id === old.share_id);
      // (each it lent to, told of it or holding a slot of it, named or of a whole workspace, that it lends to no
      // longer: owed its `gone`, a word that ended before it was let go too)
      const had = new Map(this.poolConcrete(old, before).map((t) => [targetKey(t), t]));
      for (const key of Object.keys(before.told[old.share_id] ?? {})) {
        const t = targetOf(key);
        if (t !== null) had.set(key, t);
      }
      for (const slot of this.hostedSlots.values()) if (slot.shareId === old.share_id && slot.as !== undefined) had.set(targetKey({ workspace: slot.as, station: slot.peer }), { workspace: slot.as, station: slot.peer });
      for (const [key, t] of had) {
        if (now !== undefined && this.poolLends(now, t.workspace, t.station, after)) continue;
        if (!(owed[old.share_id] ??= []).includes(key)) owed[old.share_id]!.push(key);
        delete told[old.share_id]?.[key];
        revoked.push({ id: old.share_id, station: t.station, workspace: t.workspace });
      }
      if (now === undefined) delete told[old.share_id];
    }
    // (a target put back on its lease is lent again, owed nothing)
    for (const l of leases) {
      const to = owed[l.share_id];
      if (to === undefined) continue;
      const lent = this.poolConcrete(l, after);
      const left = to.filter((key) => !lent.some((t) => targetKey(t) === key));
      if (left.length > 0) owed[l.share_id] = left;
      else delete owed[l.share_id];
    }
    // The console's record of each workspace's pool hosts (`share.poolHosts`, by its owner: another console's stands
    // beside it), only where `workspace_trusted_hosts` is said (an empty one too): each workspace's whole, the home
    // one's always; one this station wrote before and the console no longer names, emptied; one it names as it stands,
    // kept; each kept as this machine's own, never taken from another station. Not said (a console from before, or one
    // that paused this machine): the records stand as they are.
    const home = this.deps.cloud.home();
    const records = structuredClone(this.poolRecords(before));
    const owned = structuredClone(before.owned);
    const owner = given.workspace_trusted_hosts_owner ?? POOL_DEFAULT_OWNER;
    const wanted = new Map<string, PoolHostRecord["hosts"]>();
    const me = this.me();
    if (given.workspace_trusted_hosts !== undefined) {
      if (home !== null) wanted.set(home, []);
      for (const h of given.workspace_trusted_hosts) {
        const ws = h.consumer_workspace ?? home;
        if (ws === null) throw new PoolConfigError("this station is in no workspace yet");
        const to = wanted.get(ws) ?? [];
        if (!to.some((x) => x.station === h.station && x.workspace === h.workspace)) to.push({ station: h.station, workspace: h.workspace, name: h.name ?? "" });
        wanted.set(ws, to);
      }
      for (const [ws, by] of Object.entries(records)) if (me !== null && by.consoles?.[owner]?.station === me && !wanted.has(ws)) wanted.set(ws, []);
    }
    const recorded: string[] = [];
    for (const [ws, hosts] of wanted) {
      if (me === null) throw new PoolConfigError("this station is in no workspace yet");
      // (a machine's console is one owner's at a time: one taking it over lets another station's word of the one before
      // stand here again)
      owned[ws] = [owner];
      const was = records[ws]?.consoles?.[owner];
      if (was !== undefined && sameHosts(was.hosts, hosts)) continue;
      if (was === undefined && hosts.length === 0) continue;
      ((records[ws] ??= {}).consoles ??= {})[owner] = this.signedRecord(ws, "console", owner, Math.max(wall.now(), (was?.at ?? 0) + 1), hosts);
      recorded.push(ws);
    }
    // This machine's own hosts (`trusted_hosts`), never told; paused by its console (`role` none, nothing said of its
    // workspace's), it borrows from none of its workspace's consoles' record, the other stations going on.
    const local: PoolHost[] = given.role === "consumer" ? given.trusted_hosts.map((h) => ({ station: h.station, workspace: h.workspace, name: h.name ?? "", source: "local" as const, ...(h.consumer_workspace !== undefined ? { consumerWorkspace: h.consumer_workspace } : {}) })) : [];
    const paused = given.revision > 0 && given.role === "none" && given.workspace_trusted_hosts === undefined;
    const next: PoolKept = { revision: given.revision, role: given.role, leases, hosts: hostsOf({ role: given.role, records, local, paused }, home), told, owed, heard: before.heard, records, local, paused, owned, ...(before.legacyHosts !== undefined ? { legacyHosts: before.legacyHosts } : {}) };
    // Kept before it is said taken: one not written stands only as far as it takes away (what both allow, its gones
    // owed), its revision not confirmed (500), so a station started again never lends what was taken back here.
    let kept = true;
    try {
      await this.keepPool(next);
    } catch (error) {
      kept = false;
      log.warn("share", "the account pool's config not written; only what it takes away stands", { error: (error as Error).message });
    }
    this.pool = kept ? next : poolMeet(before, next, home, (ws, owner, r) => this.signedRecord(ws, "console", owner, r.at, r.hosts));
    if (before.role === "pool" && this.pool.role !== "pool") {
      this.poolLeftGen++;
      this.poolLogins?.roleLost();
    }
    if (kept) this.poolHostsChanged(recorded);
    // (no longer paused, no longer a pool, or a config written after one that was not: its workspace's pools asked at
    // once, whatever changed of their records)
    if (kept && ((before.paused && !next.paused) || (before.role === "pool" && next.role !== "pool") || before.borrowBlocked === true)) this.poolListSoon();
    this.armPoolKeep();
    for (const r of revoked) this.dropHostedSlots(r.id, r.station, r.workspace);
    if (await this.dropUntrustedPool()) this.deps.changed();
    log.info("share", "the account pool's config put", { revision: given.revision, role: given.role, leases: leases.length, hosts: local.length, revoked: revoked.length, kept });
    void this.reconcile();
    if (!kept) throw new PoolNotKept();
  }

  /// A pool station's sign-ins looked at as it becomes one and every POOL_KEEP_MS while it is, none otherwise.
  private armPoolKeep() {
    if (this.pool.role !== "pool" || this.closed) {
      this.poolKeepStop?.();
      this.poolKeepStop = null;
      return;
    }
    if (this.poolKeepStop !== null) return;
    // (a provider's sign-in runs out with no push of it, an external system: renewed only near its end)
    this.poolKeepStop = this.time.every(POOL_KEEP_MS, () => this.keepPoolSignedIn()); // timer: an external system's expiry
    // (and once as it becomes a pool: a station started after days off renews what ran out meanwhile)
    this.time.spawn(() => this.keepPoolSignedIn());
  }

  /// Every subscription of this pool station's own (lent or not, paused or not) kept signed in: renewed as a lend would
  /// renew it, only when near its end, through the one renewal of each login there is (`lendOf`: Claude's lock,
  /// `renewOnce` for Codex and the Antigravity CLI), so it never races a lend or a session's own renewal. What is got is
  /// dropped here; a login found over is checked again (`lend`), so the pool's state says it needs signing in.
  keepPoolSignedIn(): Promise<void> {
    if (this.poolKeeping !== null) return this.poolKeeping;
    const run = (async () => {
      for (const p of this.profiles()) {
        if (this.closed || this.pool.role !== "pool") return;
        if (!isObject(p) || p.access?.kind !== "subscription" || (isObject(p.share) && p.share.borrowed === true)) continue;
        if (p.runtime !== "claude" && p.runtime !== "codex" && p.runtime !== "agy") continue;
        try {
          await this.lend(p);
        } catch (e) {
          log.info("share", "a pool station's sign-in was not kept", { profile: p.id, error: (e as Error).message });
        }
      }
    })().finally(() => {
      if (this.poolKeeping === run) this.poolKeeping = null;
    });
    this.poolKeeping = run;
    return run;
  }

  /// The slots station `station` holds of share `id` as workspace `as` let go (that lease taken back).
  private dropHostedSlots(id: string, station: string, as: string) {
    const affected = new Set<string>();
    for (const [key, entry] of [...this.hostedSlots.entries()]) {
      if (entry.shareId !== id || entry.peer !== station || entry.as !== as) continue;
      this.hostedSlots.delete(key);
      affected.add(entry.accountKey);
    }
    this.lastToldSlots.delete(`${id}\0${station}`);
    if (affected.size === 0) return;
    this.scheduleSlotExpiry();
    for (const key of affected) this.broadcastSlotsForAccount(key);
    this.deps.onSlotFreed?.();
  }

  /// GET /v1/pool/state on the local status socket (§2.3): what this station lends or borrows of an account pool, never
  /// a credential. A pool station says every profile of its own (lent or why not); others none, so the console never
  /// reads a customer's own accounts.
  async poolState(): Promise<Json> {
    if (this.pool.role === "pool") await this.notePoolLogins();
    const state = this.readState();
    const accounts: Json[] = [];
    const zoneSaid = new Map<Json, { named: SaidTarget[]; zone: SaidTarget[] }>();
    if (this.pool.role === "pool") {
      for (const p of this.profiles()) {
        if (!isObject(p) || typeof p.id !== "string" || (isObject(p.share) && p.share.borrowed === true)) continue;
        const lease = this.pool.leases.find((l) => l.profile_id === p.id);
        const share = lease?.share_id ?? this.shareIdOf(p);
        const refusal = this.poolRefusal(p);
        const health = this.deps.poolHealth?.(p.id) ?? { check: null, quota: null };
        const said = poolHealth(health.check, health.quota);
        const plan = [health.quota?.plan, health.check?.plan].find((v) => typeof v === "string" && v.trim() !== "");
        let email: string | null = null;
        try {
          email = await this.emailOf(p);
        } catch {}
        accounts.push({
          profile_id: p.id,
          share_id: share,
          // (always strings, never null, within what the console takes: one with no runtime of its own said by its
          // provider or kind, "" where the profile says none of them)
          runtime: clipped([p.runtime, p.access?.provider, p.access?.kind].find((v) => typeof v === "string" && v !== ""), 32),
          access_kind: clipped(p.access?.kind, 32),
          label: clipped(typeof p.name === "string" && p.name !== "" ? p.name : p.id, 200),
          email: email === null ? null : clipped(email, 320),
          enabled: p.enabled !== false,
          lendable: refusal === null,
          refusal: refusal === null ? null : clipped(refusal, 300),
          health: said,
          check_text: said !== "ok" && isObject(health.check) && typeof health.check.detail === "string" && health.check.detail !== "" ? clipped(health.check.detail, 500) : null,
          quota_summary: quotaSummary(health.quota),
          ...(plan ? { plan: unitsCut(plan.trim(), 64) } : {}),
          active_targets: [] as SaidTarget[],
        });
        // (the stations it lends to: those named, and those of a whole workspace heard as targets, never "*", within
        // what the console takes: targetsSaid, and the whole state's budget below)
        if (lease !== undefined && refusal === null && share !== null) {
          const said = (t: PoolTarget): SaidTarget => ({ workspace: t.workspace, station: t.station, told_version: this.pool.told[share]?.[targetKey(t)] ?? null, ...(this.poolZoneLends(lease, t.workspace, t.station) ? { via_workspace: true as const } : {}) });
          const all = this.poolConcrete(lease).map(said);
          const named = all.filter((t) => this.poolNamedIn(lease, t));
          const zone = all.filter((t) => !this.poolNamedIn(lease, t));
          const account = accounts[accounts.length - 1]!;
          account.active_targets = targetsSaid(named, zone);
          const counts = workspaceCounts(all);
          if (counts !== undefined) account.workspace_counts = counts;
          const bits = namedTold(lease.targets.filter((t) => !isZone(t)).map(said));
          if (bits !== undefined) account.named_told = bits;
          zoneSaid.set(account, { named, zone });
        }
      }
    }
    const borrowed: Json[] = [];
    for (const [id, had] of Object.entries(state.borrowed)) {
      if (had.pool !== true) continue;
      // (only a copy in place here, with its runtime: one not fetched yet is no lease delivered)
      const p = this.profiles().find((x) => isObject(x?.share) && x.share.id === id && x.share.borrowed === true && x.share.origin === "pool");
      if (typeof p?.runtime !== "string" || p.runtime === "") continue;
      borrowed.push({ share_id: id, host: had.host, host_workspace: had.hostWorkspace ?? null, runtime: clipped(p.runtime, 32), reachable: !this.unreachable.has(had.host) });
    }
    const seenRev = new Set<string>();
    const pendingRevocations: { share_id: string; workspace: string; station: string }[] = [];
    for (const [shareId, keys] of Object.entries(this.pool.owed)) {
      for (const key of keys) {
        const t = targetOf(key);
        if (t === null) continue;
        const dedup = `${shareId}\0${t.workspace}\0${t.station}`;
        if (seenRev.has(dedup)) continue;
        seenRev.add(dedup);
        pendingRevocations.push({ share_id: shareId, workspace: t.workspace, station: t.station });
      }
    }
    pendingRevocations.sort((a, b) =>
      a.share_id < b.share_id ? -1 : a.share_id > b.share_id ? 1 :
      a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 :
      a.station < b.station ? -1 : a.station > b.station ? 1 : 0,
    );
    const cappedRevocations = pendingRevocations.slice(0, POOL_TARGETS_MOST);
    const c = this.deps.cloud.state;
    const workspace = typeof c?.workspace === "string" && c.workspace !== "" && c.removed_at === undefined ? c.workspace : null;
    const name = workspace && typeof c?.workspace_name === "string" ? c.workspace_name.trim() : "";
    const out = {
      supported: true,
      // (this station borrows from a pool too; a Pion station says false)
      consumer_supported: true,
      // (a lease may name a whole workspace, `station: "*"` with its `scope`: share/pool.ts)
      workspace_targets_supported: true,
      ...(this.pool.role === "pool" ? { browser_supported: true } : {}),
      revision: this.pool.revision,
      role: this.pool.role,
      station: typeof c?.station === "string" ? c.station : null,
      workspace,
      ...(name ? { workspace_name: unitsCut(name, 200) } : {}),
      origin: typeof c?.origin === "string" ? c.origin : null,
      accounts: poolCapped(accounts, (a) => (a.active_targets.length > 0 ? 0 : a.lendable ? 1 : 2)),
      trusted_hosts: this.pool.local.map((h) => ({ station: h.station, workspace: h.workspace, name: h.name })),
      borrowed_leases: poolCapped(borrowed, () => 0),
      ...(cappedRevocations.length > 0 ? { pending_revocations: cappedRevocations } : {}),
      error: null,
      // (the console's sign-in on this pool station, as pool-login.ts says it: never a credential)
      login: this.poolLogins?.said() ?? null,
    };
    // (within POOL_STATE_BUDGET, every account and count kept: pool.ts `poolStateWithin`)
    poolStateWithin(out, zoneSaid);
    return out;
  }

  /// Whether lease `lease` names target `t` itself.
  private poolNamedIn(lease: PoolKept["leases"][number], t: PoolTarget): boolean {
    return lease.targets.some((x) => !isZone(x) && x.workspace === t.workspace && x.station === t.station);
  }

  /// GET /pool/hosts: the pool stations workspace `as` of this station's takes leases from (both sources).
  poolHosts(as: string): PoolHost[] {
    const home = this.deps.cloud.home();
    return this.pool.hosts.filter((h) => (h.consumerWorkspace ?? home) === as).map((h) => ({ ...h }));
  }

  /// PUT /pool/hosts by a manager of workspace `as`: it takes leases from pool station `station` of `workspace`. One the
  /// machine's agent keeps (`local`) is its own, never changed here.
  async putPoolHost(as: string, given: { station: unknown; workspace: unknown; name?: unknown }): Promise<PoolHost[]> {
    if (!isStationId(given.station)) throw new PoolConfigError("station must be a 64-hex station id");
    if (!isWorkspaceId(given.workspace)) throw new PoolConfigError("workspace must be a workspace id");
    if (given.workspace === as || this.deps.cloud.membership(given.workspace) !== null) throw new PoolConfigError("an account pool is of another workspace");
    const name = given.name === undefined || given.name === null ? "" : given.name;
    if (typeof name !== "string" || name.length > 120) throw new PoolConfigError("name must be a string of at most 120 characters");
    const station = given.station;
    const workspace = given.workspace;
    const home = this.deps.cloud.home();
    // (kept before it is taken: one not written is not trusted, and the error says so)
    await this.poolSerial(async () => {
      const local = this.pool.hosts.find((h) => h.source === "local" && h.station === station && (h.consumerWorkspace ?? home) === as);
      if (local !== undefined) throw new PoolHostManaged();
      const was = this.poolRecords(this.pool)[as]?.member?.hosts ?? [];
      const next = this.withMemberHosts(as, [...was.filter((h) => h.station !== station), { station, workspace, name }]);
      await this.keepPool(next).catch((error) => {
        log.warn("share", "a pool host not written; not trusted", { error: (error as Error).message });
        throw new PoolNotKept();
      });
      this.pool = next;
    });
    this.poolHostsChanged([as]);
    if (await this.dropUntrustedPool()) this.deps.changed();
    void this.reconcile();
    return this.poolHosts(as);
  }

  /// DELETE /pool/hosts/:station by a manager of workspace `as`: no longer taken leases from, what it lent taken away at
  /// once. One the machine's agent keeps (`local`) is refused.
  async deletePoolHost(as: string, station: string): Promise<PoolHost[]> {
    const home = this.deps.cloud.home();
    const mine = (h: PoolHost) => h.station === station && (h.consumerWorkspace ?? home) === as;
    // (no longer trusted at once, written or not; one not written fails, so the manager knows a restart would bring it
    // back and asks again)
    let error: unknown = null;
    await this.poolSerial(async () => {
      if (this.pool.hosts.some((h) => mine(h) && h.source === "local")) throw new PoolHostManaged();
      const was = this.poolRecords(this.pool)[as]?.member?.hosts ?? [];
      this.pool = this.withMemberHosts(as, was.filter((h) => h.station !== station));
      await this.keepPool(this.pool).catch((e) => void (error = e));
    });
    this.poolHostsChanged([as]);
    if (await this.dropUntrustedPool()) this.deps.changed();
    void this.reconcile();
    if (error !== null) throw new PoolNotKept();
    return this.poolHosts(as);
  }

  /// The pool with workspace `as`'s managers' record of its pool hosts made `hosts`, by this station now.
  private withMemberHosts(as: string, hosts: PoolHostRecord["hosts"]): PoolKept {
    const me = this.me();
    if (me === null) throw new PoolConfigError("this station is in no workspace yet");
    if (hosts.length > POOL_HOSTS_MOST) throw new PoolConfigError(`a workspace's managers keep at most ${POOL_HOSTS_MOST} pool hosts`);
    const records = structuredClone(this.poolRecords(this.pool));
    const was = records[as]?.member;
    (records[as] ??= {}).member = this.signedRecord(as, "member", "", Math.max(wall.now(), (was?.at ?? 0) + 1), hosts);
    return { ...this.pool, records, hosts: hostsOf({ ...this.pool, records }, this.deps.cloud.home()) };
  }

  /// A record of workspace `ws`'s pool hosts by this station, signed with its key (pool.ts `hostRecordMessage`).
  private signedRecord(ws: string, kind: "console" | "member", owner: string, at: number, hosts: PoolHostRecord["hosts"]): PoolHostRecord {
    const station = this.me();
    if (station === null || this.deps.sign === undefined) throw new PoolConfigError("this station is in no workspace yet");
    return { at, station, hosts, sig: this.deps.sign(hostRecordMessage(ws, kind, owner, { at, station, hosts })) };
  }

  /// A pool.json from before records read while this station was not known yet: its managers' hosts made a record
  /// once it is, told to the workspace's stations.
  private poolLegacy(): void {
    if ((this.pool.legacyHosts ?? []).length === 0 || this.me() === null || this.deps.sign === undefined) return;
    const records = this.poolRecords(this.pool);
    const made = Object.keys(records).filter((ws) => this.pool.records[ws]?.member === undefined && records[ws]!.member !== undefined);
    // (only those made a record let go: one whose workspace is not known yet kept aside until it is)
    const home = this.deps.cloud.home();
    const { legacyHosts: had, ...rest } = this.pool;
    const left = legacyHostsOf({ ...rest, records }, home);
    if (made.length === 0 && left.length === had!.length) return;
    this.pool = { ...rest, records, ...(left.length > 0 ? { legacyHosts: left } : {}) };
    this.pool.hosts = hostsOf(this.pool, home);
    void this.writePool();
    this.poolHostsChanged(made);
  }

  /// Each workspace's records of its pool hosts (`records`); a pool.json from before them made into them (its managers'
  /// hosts, by this station at time 0: any other station's record stands over it; its machine's own are `local`).
  private poolRecords(pool: PoolKept): Record<string, PoolHostRecords> {
    const legacy = pool.legacyHosts ?? [];
    const me = this.me();
    const home = this.deps.cloud.home();
    if (legacy.length === 0 || me === null || this.deps.sign === undefined) return pool.records;
    // (into each workspace with no managers' record yet, whatever else is kept of it: another station's console's)
    const made: Record<string, PoolHostRecord["hosts"]> = {};
    for (const h of legacy) {
      const ws = h.consumerWorkspace ?? home;
      if (ws === null || pool.records[ws]?.member !== undefined) continue;
      const to = (made[ws] ??= []);
      if (!to.some((x) => x.station === h.station && x.workspace === h.workspace)) to.push({ station: h.station, workspace: h.workspace, name: h.name });
    }
    if (Object.keys(made).length === 0) return pool.records;
    const records = structuredClone(pool.records);
    for (const [ws, hosts] of Object.entries(made)) (records[ws] ??= {}).member = this.signedRecord(ws, "member", "", 0, hosts);
    return records;
  }

  /// Workspaces `wss`' records of their pool hosts changed here: told to each other station of each, and the pools now
  /// trusted asked what may be borrowed.
  private poolHostsChanged(wss: string[]): void {
    if (wss.length === 0) return;
    for (const ws of wss) this.poolHostsSeq.set(ws, (this.poolHostsSeq.get(ws) ?? 0) + 1);
    const rosters = this.rosters();
    for (const [peer, of] of rosters ?? []) {
      if (this.deps.itself?.(peer) === true) continue;
      for (const ws of wss) if (of.includes(ws)) (this.poolHostsUntold.get(peer) ?? this.poolHostsUntold.set(peer, new Set()).get(peer)!).add(ws);
    }
    this.outboundChangeSeq++;
    for (const peer of this.poolHostsUntold.keys()) this.kickOutboundPeer(peer);
    this.poolListSoon();
  }

  /// `share.poolHosts` of a station of workspace `ws`: its records of the workspace's pool hosts, each taken where it
  /// stands over this station's; answered with this station's as they then are (the other takes what stands there).
  private async heardPoolHosts(peer: string, ws: string, request: Json): Promise<Json> {
    if (this.rosters()?.get(peer)?.includes(ws) !== true) throw new Error("not a station of that workspace");
    const given = readHostRecords(isObject(request?.records) ? request.records : {});
    // (a record is taken only as written by a whole station of the workspace its lock lets in, signed by it, not dated
    // ahead of this station's clock; a console's this machine's own keeps, never)
    const writer = (r: PoolHostRecord) => (r.station === this.me() || this.rosters()?.get(r.station)?.includes(ws) === true) && r.at <= wall.now() + POOL_RECORD_AHEAD_MS;
    const changed = await this.poolSerial(async () => {
      const records = structuredClone(this.poolRecords(this.pool));
      const owned = this.pool.owned[ws] ?? [];
      let took = false;
      for (const [owner, r] of Object.entries(given.consoles ?? {})) {
        if (owned.includes(owner) || !writer(r) || !hostRecordSigned(ws, "console", owner, r) || !hostRecordNewer(r, records[ws]?.consoles?.[owner])) continue;
        ((records[ws] ??= {}).consoles ??= {})[owner] = r;
        took = true;
      }
      const m = given.member;
      if (m !== undefined && writer(m) && hostRecordSigned(ws, "member", "", m) && hostRecordNewer(m, records[ws]?.member)) {
        (records[ws] ??= {}).member = m;
        took = true;
      }
      if (!took) return false;
      // (at most POOL_CONSOLES_MOST consoles' records, those written longest ago let go, never this machine's own)
      const consoles = records[ws]?.consoles ?? {};
      const others = Object.keys(consoles).filter((o) => !owned.includes(o)).sort((a, b) => consoles[a]!.at - consoles[b]!.at);
      while (Object.keys(consoles).length > POOL_CONSOLES_MOST && others.length > 0) delete consoles[others.shift()!];
      const next = { ...this.pool, records, hosts: hostsOf({ ...this.pool, records }, this.deps.cloud.home()) };
      // (taken only once written: one not written is told again by the other)
      await this.keepPool(next);
      this.pool = next;
      return true;
    });
    if (changed) {
      log.info("share", "a workspace's pool hosts heard from another of its stations", { workspace: ws, station: peer.slice(0, 8) });
      // (told on to the workspace's other stations, the asker answering as it stands with this one)
      this.poolHostsChanged([ws]);
      this.poolHostsUntold.get(peer)?.delete(ws);
      if (await this.dropUntrustedPool()) this.deps.changed();
      void this.reconcile();
    }
    return { records: this.poolRecords(this.pool)[ws] ?? {} };
  }

  /// Tells `peer` this station's records of the pool hosts of each workspace both are in still to be told
  /// (`poolHostsUntold`), taking what stands in its answer; false: it did not answer and is told again.
  private async tellPoolHosts(peer: string, rosters: Map<string, string[]>): Promise<boolean> {
    const wss = this.poolHostsUntold.get(peer);
    if (wss === undefined) return true;
    let all = true;
    for (const ws of [...wss]) {
      if (rosters.get(peer)?.includes(ws) !== true) {
        wss.delete(ws);
        continue;
      }
      // (told only once its answer is taken here and nothing changed meanwhile: else told again with the retries)
      const seq = this.poolHostsSeq.get(ws) ?? 0;
      try {
        const answer = await this.deps.ask(peer, ws, { method: "share.poolHosts", workspace: ws, records: this.poolRecords(this.pool)[ws] ?? {} });
        if (isObject(answer?.records)) await this.heardPoolHosts(peer, ws, { records: answer.records });
        if ((this.poolHostsSeq.get(ws) ?? 0) === seq) wss.delete(ws);
        else all = false;
      } catch (e) {
        // (a station from before keeps no records: not told again; any other refusal, told again)
        if (e instanceof Refused && /unknown share request/.test(e.message)) wss.delete(ws);
        else all = false;
      }
    }
    if (wss.size === 0) this.poolHostsUntold.delete(peer);
    return all;
  }

  /// The pools this station trusts asked what it may borrow (`share.list`), soon and once for all that asked.
  private poolListSoon(): void {
    // (a pool borrows nothing)
    if (this.closed || this.pool.role === "pool") return;
    if (this.poolListing !== null) {
      this.poolListing.again = true;
      return;
    }
    const lane = { run: Promise.resolve(), again: false };
    lane.run = (async () => {
      do {
        lane.again = false;
        await this.poolListOnce().catch((e) => log.warn("share", "asking the account pools what may be borrowed failed", { error: (e as Error).message }));
      } while (lane.again && !this.closed);
    })().finally(() => {
      if (this.poolListing === lane) this.poolListing = null;
    });
    this.poolListing = lane;
  }

  /// Once the pools were asked what may be borrowed and what that brought is in place (tests).
  async poolListed(): Promise<void> {
    while (this.poolListing !== null) await this.poolListing.run;
    await this.poolTold();
  }

  /// Each pool this station trusts, for each workspace of its it is trusted for, asked what may be borrowed: a share
  /// listed and not here (or here at another version, or not for that workspace) taken as if told of it; one of that
  /// pool's here for that workspace and not listed taken back for it. A pool not answering, or one from before
  /// (`unknown share request`), changes nothing; one no longer a pool lends nothing.
  private async poolListOnce(): Promise<void> {
    const full = new Set(this.deps.cloud.fullMemberships().map((m) => m.workspace));
    const home = this.deps.cloud.home();
    let failed = false;
    for (const h of [...this.pool.hosts]) {
      const as = h.consumerWorkspace ?? home;
      if (as === null || !full.has(as) || this.closed) continue;
      let listed: Json[];
      try {
        const answer = await this.deps.ask(h.station, h.workspace, { method: "share.list", as, ...this.poolProof() });
        if (!Array.isArray(answer?.shares)) continue;
        listed = answer.shares.filter((x: Json) => isShareId(x?.id) && Number.isSafeInteger(x?.version));
      } catch (e) {
        if (!(e instanceof Refused)) failed = true;
        if (!(e instanceof Refused) || !e.message.includes(NOT_FOR_IT)) continue;
        listed = [];
      }
      if (this.poolHostOf(h.station, h.workspace, as) === undefined) continue;
      for (const x of listed) {
        const had = this.readState().borrowed[x.id];
        if (had?.pool === true && had.host === h.station && had.version === x.version && had.stale !== true && poolAses(had).includes(as)) continue;
        try {
          await this.heardFromPool(h.station, "share.changed", { method: "share.changed", id: x.id, kind: "profile", name: typeof x.name === "string" ? x.name : x.id, version: x.version, from: h.workspace, pool: true }, as);
        } catch (e) {
          log.info("share", "a share an account pool lists could not be taken", { id: x.id, host: h.station.slice(0, 8), error: (e as Error).message });
        }
      }
      for (const [id, had] of Object.entries(this.readState().borrowed)) {
        if (had.pool !== true || had.host !== h.station || !poolAses(had).includes(as) || listed.some((x) => x.id === id)) continue;
        await this.poolSerial(() => this.poolGone(h.station, id, as));
      }
    }
    // (a pool not reached asked again with a backoff, POOL_LIST_RETRY_MS doubling to POOL_LIST_RETRY_MOST_MS; all
    // reached, the backoff starts over)
    this.poolListRetryStop?.();
    this.poolListRetryStop = null;
    if (!failed) {
      this.poolListRetryMs = POOL_LIST_RETRY_MS;
      return;
    }
    const wait = this.poolListRetryMs;
    this.poolListRetryMs = Math.min(wait * 2, POOL_LIST_RETRY_MOST_MS);
    if (!this.closed) this.poolListRetryStop = this.time.after(wait, () => this.poolListSoon()); // timer: a retry with backoff
  }

  /// What a consumer shows an account pool with each ask: the cloud's word of the workspaces it is in (its membership
  /// token, while unexpired) and whether it takes automatically assigned chats (share/pool.ts).
  private poolProof(): Json {
    const m = this.deps.cloud.membershipToken ?? null;
    const self = this.autoSelf();
    return { ...(m !== null && m.expiresAt * 1000 > wall.now() ? { proof: m.token } : {}), accept_auto_chats: self !== null && self.acceptAutoChats && !self.tasksOnly };
  }

  // ── the overview ──

  /// What the overview says of a profile's sharing (null: not shared). `workspace`: the viewer's; the stations it names
  /// (`users`, `allow`) are this one and those of that workspace only, so a member never sees a station of a workspace of
  /// this station's they are not in, which they could only show by its id (null: all of them).
  profileView(p: Json, workspace: string | null = null): ShareView | null {
    if (!isObject(p?.share) || typeof p.share.id !== "string") return null;
    const id = p.share.id as string;
    const me = this.me();
    const rosters = workspace === null ? null : this.rosters();
    const seen = (station: string) => rosters === null || station === me || rosters.get(station)?.includes(workspace!) === true;
    if (p.share.borrowed === true) {
      // The allowance is the host's, naming the stations of each of its workspaces: only this one's and the viewer's.
      const host = String(p.share.host ?? "");
      const had = this.readState().borrowed[id];
      const hostOff = p.share.hostOff === true || (p.enabled === false && p.share.paused !== true);
      // (an account pool's: its host is of another workspace, lending to this station alone)
      if (had?.pool === true || p.share.origin === "pool") {
        const hostWorkspace = had?.hostWorkspace ?? (typeof p.share.hostWorkspace === "string" ? p.share.hostWorkspace : undefined);
        const poolName = had?.poolName ?? (typeof p.share.poolName === "string" ? p.share.poolName : undefined);
        return { id, role: "user", host, allow: null, reachable: !this.unreachable.has(host), ...(hostOff ? {} : { pausable: true as const }), origin: "pool", ...(hostWorkspace !== undefined ? { hostWorkspace } : {}), ...(poolName !== undefined ? { poolName } : {}) };
      }
      return { id, role: "user", host, allow: had?.allow?.filter(seen) ?? null, ...(had?.allowAuto === true ? { allowAuto: true as const } : {}), reachable: !this.unreachable.has(host), ...(hostOff ? {} : { pausable: true as const }) };
    }
    const told = this.readState().hosted[id]?.told ?? {};
    const users = Object.entries(told).filter(([k, v]) => v >= 0 && seen(k)).map(([k]) => k);
    // (one that follows the whitelist: always a list, the stations it makes now, for apps from before that read it so)
    if (p.share.allowAuto === true) return { id, role: "host", host: me ?? "", allow: this.autoAllow(p.share.allow).filter(seen), allowAuto: true, reachable: null, users };
    return { id, role: "host", host: me ?? "", allow: Array.isArray(p.share.allow) ? p.share.allow.filter(seen) : null, reachable: null, users };
  }

  /// What the memory page says of a skill's sharing (null: not shared): by its name in the agents' skills.
  async skillView(name: string): Promise<ShareView | null> {
    const hosted = this.sharedSkills()[name];
    if (hosted) return { id: hosted.id, role: "host", host: this.me() ?? "", allow: hosted.allow, reachable: null };
    for (const [id, had] of Object.entries(this.readState().borrowed)) {
      if (had.kind !== "skill" || had.name !== name || !(await this.skillLinked(id, had))) continue;
      return { id, role: "user", host: had.host, allow: had.allow, reachable: !this.unreachable.has(had.host) };
    }
    return null;
  }
}
