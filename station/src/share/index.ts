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
import { basename, dirname, join } from "node:path";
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
import { DEFAULT_SERVICES, defaultServiceShareRefusal, serviceOf, type ServiceRegistry } from "../accounts/services.ts";
import { agyAccountFile, agyExpiryIn, agyLentFile, agyToken } from "../agents/agy.ts";
import { LEND_BOUND_MS } from "../accounts/oauth.ts";
import { devinData } from "../agents/devin.ts";
import { kiroAccountFile, kiroData } from "../agents/kiro.ts";
import { kimiSignedIn, machineProxy } from "../agents/profiles.ts";
import type { Cloud } from "../cloud/state.ts";
import { Refused } from "../mesh/bus.ts";
import type { ConfigFile } from "../ops/config.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile, writePrivateSoon } from "../ops/files.ts";
import { FollowedTree } from "../ops/follow.ts";
import { log } from "../ops/log.ts";
import { link } from "../ops/links.ts";
import { joinPath, portableName } from "../ops/paths.ts";
import { profileFetch } from "../ops/agent-env.ts";
import { workspaceAgentHomePath } from "../sessions/agent-home.ts";
import { SKIPPED } from "./memory.ts";
import { MemoryProgram, MemoryProgramStopped } from "./memory-mb.ts";
import { allowedIn } from "../sessions/config.ts";
import { type Lang, Said, isLang, stationLang, tr } from "../ops/i18n.ts";
import { CodedRefusal, code } from "../ops/notice-code.ts";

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
export type ShareView = { id: string; role: ShareRole; host: string; allow: string[] | null; allowAuto?: true; reachable: boolean | null; users?: string[]; pausable?: true };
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
  /// Called when a borrowed profile could not be lent by its host and no cached token remains.
  borrowUnavailable?: (id: string) => void;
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
  /// A profile of this station's moved to another and gone from here: its sessions go on on another (hub `profileGone`).
  profileGone?: (id: string) => Promise<void>;
  /// Whether a request naming `station` comes back to this station (mesh/bus.ts `cameHere`: a station retired into this
  /// one, `formerly`): it is neither told nor asked anything, as this station would answer itself.
  itself?: (station: string) => boolean;
  clock?: Clock.Clock;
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
type Borrowed = { version: number; hash: string; kind: ShareKind; name: string; host: string; allow: string[] | null; allowAuto?: boolean; workspace?: string; pending?: boolean; stale?: boolean; quotaRevision?: number; resetPending?: string[]; profileUpdate?: { reset: boolean } };
/// A share of this station's: what it is, who may use it, its content's hash (null: unreadable now, `unread` why).
/// `allowAuto`: who may use it follows the workspace's whitelist, `allow` the stations that makes now (autoAllow).
type Own = { kind: ShareKind; name: string; allow: string[] | null; allowAuto?: boolean; hash: string | null; profile?: Json; skill?: string; unread?: string };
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
const NOT_THERE = "that share is not for this station's workspaces";
const STATIONS_UNKNOWN = "this station does not know its workspaces' stations yet";
const NOT_SHARED = "this station does not share that";
const HOST_DISABLED = "this profile is disabled on its host";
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
    /no refresh token|\binvalid_grant\b|refresh_token_expired|token has been expired or revoked|\boauth token revoked\b/i.test(said);
};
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
    const r = typeof p.runtime === "string" ? p.runtime : undefined;
    if (r === "claude") out.push(".credentials.json", ".claude.json");
    else if (r === "codex") out.push("auth.json");
    else if (r === "grok") out.push(grokAuthFile(""));
    else if (r === "cursor") out.push(cursorAuthFile(""));
    else if (r === "devin") out.push(join(devinData(""), "devin", "credentials.toml"), devinAccountFile(""));
    else if (r === "agy") out.push(agyToken(""), agyAccountFile(""));
    else if (r === "kiro") out.push(join(kiroData(""), "kiro-cli", "data.sqlite3"), kiroAccountFile(""));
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
  const out: Json = {};
  for (const k of ["name", "runtime", "access", "env", "model", "models", "disabledModels", "backgroundOnMessage", "claudeArtifacts", "fast", "enabled", "maxConcurrentSessions", "newAccountProtection", "directQuota", "agyFastReset", "priority", "contextDefault"]) if (p[k] !== undefined) out[k] = structuredClone(p[k]);
  if (isObject(out.access) && !keyed(out.access.kind)) delete out.access.key;
  // A proxy is this machine's, not the profile's: the other station has its own way out, or none.
  if (isObject(out.env)) for (const k of Object.keys(out.env)) if (machineProxy(k)) delete out.env[k];
  if (!moving && p.runtime === "copilot" && isObject(out.env)) {
    // (any GitHub login, provider key or other account the session would take instead; Windows names in any case)
    for (const key of Object.keys(out.env)) if (COPILOT_SCRUBBED.has(key.toUpperCase())) delete out.env[key];
  }
  return out;
}

class TooLarge extends Error {}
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
  if (isObject(p?.share) && p.share.borrowed === true) return "this profile is another station's";
  if (p?.access?.kind === "service") {
    const s = serviceOf(p);
    const adapter = s !== undefined ? services.get(s) : undefined;
    return adapter?.shareRefusal ? adapter.shareRefusal() : defaultServiceShareRefusal(s);
  }
  // Grok Build's sign-in is not lent yet (only Claude Code's, Codex's and the Antigravity CLI's are: lendClaude,
  // lendCodex, lendAgy).
  if (p?.access?.kind === "subscription" && p.runtime === "grok") return "a SuperGrok subscription cannot be shared with other stations yet";
  // Nor Cursor's (its key stays where it was minted).
  if (p?.access?.kind === "subscription" && p.runtime === "cursor") return "a Cursor account cannot be shared with other stations yet";
  // Nor Devin's.
  if (p?.access?.kind === "subscription" && p.runtime === "devin") return "a Devin account cannot be shared with other stations yet";
  // Nor Kiro's.
  if (p?.access?.kind === "subscription" && p.runtime === "kiro") return "a Kiro account cannot be shared with other stations yet";
  // Nor a Kimi sign-in (its token is renewed every few minutes here, accounts/kimi.ts).
  if (p?.access?.provider === "kimi-code" && p?.access?.login === true) return "a Kimi Code sign-in cannot be shared with other stations yet";
  // Nor a model server this station starts itself (agents/model-servers.ts): it runs on this machine, for its sessions.
  if (p?.access?.kind === "api-provider" && typeof p.access.provider === "string" && findSource(p.access.provider)?.served === true) return "a model server this station runs serves this station's sessions alone";
  return null;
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
  private hostedSlots = new Map<string, { peer: string; session: string; shareId: string; profileId: string; accountKey: string; expiresAt: number }>();
  /// Earliest-deadline lease expiry timer for `hostedSlots` (null while no remote slots are held).
  private slotExpiryCancel: (() => void) | null = null;
  /// Last `${otherActive}:${cap}` pushed to each borrower (`${shareId}\0${peer}`), to avoid redundant pushes.
  private lastToldSlots = new Map<string, string>();
  /// Cached active session counts on other stations (host + other borrowers) for each borrowed `shareId`.
  private borrowedOtherActive = new Map<string, number>();
  /// Host-reported effective concurrency cap for each borrowed `shareId` (null: unlimited).
  private borrowedHostCap = new Map<string, number | null>();
  /// Active borrowed concurrency slots currently held by local sessions, keyed by local session key.
  private borrowedHeldSlots = new Map<string, { host: string; shareId: string; profileId: string }>();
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

  constructor(deps: SharingDeps) {
    this.deps = deps;
    this.time = new Fibers("share", deps.clock);
    this.program = new MemoryProgram(this.root, {
      ...(deps.binary === undefined ? {} : { binary: deps.binary }),
    });
    this.readState();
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
    return had.kind === "skill" ? (had.workspace ?? this.deps.cloud.home()) : null;
  }

  /// Whether a copy's host is still one this station has it from: in the workspace a skill was had in, in any of this
  /// station's for a profile.
  private hostThere(had: Borrowed, rosters: Map<string, string[]>): boolean {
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
        const got = await Promise.race([this.deps.ask(peer, ws, { method: "describe", ...(ws === null ? {} : { workspace: ws }) }), late]);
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
    this.autoSaid = said;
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
    for (const p of this.profiles()) {
      if (!isObject(p.share) || p.share.borrowed === true || typeof p.share.id !== "string") continue;
      const auto = p.share.allowAuto === true;
      out.set(p.share.id, { kind: "profile", name: String(p.name ?? p.id), allow: auto ? this.autoAllow(p.share.allow) : Array.isArray(p.share.allow) ? p.share.allow : null, ...(auto ? { allowAuto: true } : {}), profile: p });
    }
    for (const [name, { id, allow }] of Object.entries(this.sharedSkills())) out.set(id, { kind: "skill", name, allow, skill: name });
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
      .then(() => this.kickAllLanes(seq))
      .catch((e) => {
        log.warn("share", "bringing shares in line failed", { error: (e as Error).message });
      });
    return kicked.then(() => this.waitLanes());
  }

  private async waitLanes(): Promise<void> {
    while (this.localSyncing !== null || this.peerLanes.size > 0 || this.hostLanes.size > 0) {
      await Promise.all([
        ...(this.localSyncing ? [this.localSyncing] : []),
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
    if (rosters !== null) {
      for (const [id, had] of Object.entries(state.borrowed)) {
        if (!this.hostThere(had, rosters)) {
          log.info("share", "the station a share was from left the workspace; its copy is taken away", { id, host: had.host });
          delete state.borrowed[id];
          await this.drop(id, had);
        }
      }
    }
    for (const host of [...this.unreachable.keys()]) {
      if (itself(host) || (rosters !== null && !rosters.has(host))) this.unreachable.delete(host);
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
      const peers = new Set<string>(rosters.keys());
      for (const hosted of Object.values(state.hosted)) for (const p of Object.keys(hosted.told)) peers.add(p);
      for (const moved of Object.values(state.moved)) for (const p of moved.tell) peers.add(p);
      for (const p of this.autoUntold) peers.add(p);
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
            await this.deps.ask(had.host, this.askIn(had), { method: "share.quotaReset", id, key });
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
          const now = await this.deps.ask(had.host, this.askIn(had), { method: "share.version", id, ...(had.kind === "skill" ? { hidden: !(await this.skillLinked(id, had)) } : {}) });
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
          } else if (now?.version === had.version) {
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
          const got = await this.deps.ask(had.host, this.askIn(had), { method: "share.get", id });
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
          await this.deps.ask(host, null, { method: "share.status", id: borrowed.share.id });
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
    this.borrowedCopilot.forget(id);
    await this.updateOwnConfig((raw) => {
      const list: Json[] = Array.isArray(raw.profiles) ? raw.profiles : [];
      const at = list.findIndex((p) => isObject(p?.share) && p.share.id === id);
      // One kept from before (a station that handed it over keeps its id and home: its chats go on with it).
      const local = at >= 0 ? String(list[at].id) : id;
      const home = at >= 0 && typeof list[at].home === "string" ? list[at].home : `homes/${id}`;
      const made: Json = { ...portable(given), id: local, home, share: { id, borrowed: true, host: had.host } };
      // Disabled by its host (kept apart from a pause here, so that the host enabling it again does not end the pause);
      // paused on this station (accounts/index.ts putProfile): still, as the host changes it.
      if (given.enabled === false) made.share.hostOff = true;
      if (at >= 0 && isObject(list[at].share) && list[at].share.paused === true) {
        made.share.paused = true;
        made.enabled = false;
      }
      if (typeof got.email === "string") made.share.email = got.email;
      // The workspaces it may serve here (none said: a host of before, as before).
      if (Array.isArray(got.workspaces)) made.share.workspaces = got.workspaces.filter((w: unknown) => typeof w === "string");
      if (!isObject(made.env)) made.env = {};
      if (at >= 0) list[at] = made;
      else list.push(made);
      raw.profiles = list;
    });
    const placed = this.profiles().find((p) => isObject(p.share) && p.share.id === id);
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

  /// A copy taken away (already gone from the state): its profile, or its skill's link and files.
  private async drop(id: string, had: Borrowed) {
    this.borrowedCopilot.forget(id);
    if (had.kind === "profile") {
      this.borrowedOtherActive.delete(id);
      this.borrowedHostCap.delete(id);
      for (const [session, held] of [...this.borrowedHeldSlots.entries()]) {
        if (held.shareId === id) this.releaseBorrowedSlot(session);
      }
      await this.updateOwnConfig((raw) => {
        raw.profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).filter((p: Json) => !(isObject(p?.share) && p.share.id === id && p.share.borrowed === true));
      });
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
    if (method === "share.take") return this.take(peer, request);
    if (method === "share.borrow") return this.borrow(peer, id, request);
    // Another station says whether it is on the workspace's whitelist (takes automatically assigned chats, and not
    // only tasks), as that changed: who may use what follows the whitelist here changes with it.
    if (method === "share.autoChats") {
      this.heardAuto(peer, request?.acceptAutoChats === true && request?.tasksOnly !== true);
      return { heard: true };
    }
    if (method === "share.slots") return this.heardSlots(peer, id, request);
    if (method === "share.slotRelease") return this.handleSlotRelease(peer, id, request);
    if (method === "share.slotRenew") return this.handleSlotRenew(peer, request);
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
      return { version, slotEpoch: this.slotEpoch };
    }
    if (own.kind === "profile") {
      const p = own.profile!;
      if (method === "share.get") {
        // (its account read first: the rest as it is when this answers, its version and allowance's revision of one
        // moment, not a version from before a reset with the reset's revision)
        const email = p.access?.kind === "subscription" ? await this.emailOf(p) : null;
        const now = this.shares().get(id);
        if (now?.kind !== "profile") throw new Error("this station does not share that");
        const at = state.hosted[id]?.version ?? 0;
        // It has a copy now: it is told when this one changes.
        this.told(id, peer, at);
        const accountKey = this.resolveAccountKey(now.profile);
        const hostCap = this.resolveAccountCap(now.profile) ?? null;
        const otherActive = this.hostOtherActiveFor(accountKey, peer);
        this.lastToldSlots.set(`${id}\0${peer}`, `${otherActive}:${hostCap ?? ""}`);
        return { version: at, profile: portable(now.profile), email, allow: now.allow, ...(now.allowAuto ? { allowAuto: true } : {}), workspaces: this.sharedIn(now.profile), quotaRevision: state.hosted[id]?.quotaRevision ?? 0, otherActive, hostCap, slotEpoch: this.slotEpoch };
      }
      if (method === "share.slotClaim") {
        if (p.enabled === false) throw new Error(HOST_DISABLED);
        return this.handleSlotClaim(peer, id, p, request);
      }
      if (method === "share.copilotLease") {
        if (p.runtime !== "copilot" || p.access?.kind !== "subscription" || p.share?.borrowed || p.enabled === false || this.moving.has(id)) throw new Error("Copilot subscription unavailable");
        const login = await copilotToken({ ...p, home: this.home(p) });
        if (!login) throw new Error(NOT_SIGNED_IN);
        const lease = await this.copilotLeases.get(p.id, login, this.time.now(), this.deps.copilotExchange, typeof request.rejected === "string" ? request.rejected : undefined);
        const current = this.shares().get(id);
        if (!current || current.profile?.id !== p.id || current.profile?.enabled === false || this.moving.has(id) || !this.mayUse(current.allow, peer) || this.reach(current, peer) === null) throw new Error(NOT_FOR_IT);
        return lease;
      }
      if (method === "share.lend") {
        if (p.enabled === false) throw new Error(HOST_DISABLED);
        if (this.moving.has(id)) throw new Error("the login is being moved to another station");
        return this.lend(p, typeof request.rejected === "string" ? request.rejected : undefined);
      }
      if (method === "share.status") {
        const restricted = typeof request.restricted === "string" && request.restricted !== "" ? request.restricted : undefined;
        return this.deps.status(p.id, request.recheck === true, restricted);
      }
      if (method === "share.quotaReset") {
        const key = typeof request.key === "string" ? request.key : "";
        if (!key || p.runtime !== "codex" || p.access?.kind !== "subscription") throw new Error("invalid allowance reset");
        if (!state.hosted[id]?.resetKeys?.includes(key)) await this.deps.quotaReset?.(p.id);
        await this.quotaReset(p.id, key);
        return { heard: true };
      }
    } else {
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
    if (p.runtime === "grok" || p.runtime === "cursor" || p.runtime === "devin" || p.runtime === "agy" || p.runtime === "kiro") return accountEmailSoon(p.runtime, home);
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
      if (!isObject(p.share) || p.share.borrowed === true || typeof p.share.id !== "string") continue;
      out.push({ id: p.share.id, profile: p });
    }
    return out;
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
      for (const peer of Object.keys(state.hosted[id]!.told)) {
        if (peer === skipPeer || this.deps.itself?.(peer) === true) continue;
        const otherActive = localActive + remoteTotal - (remoteByPeer.get(peer) ?? 0);
        const sig = `${otherActive}:${cap ?? ""}`;
        const key = `${id}\0${peer}`;
        if (this.lastToldSlots.get(key) === sig) continue;
        this.lastToldSlots.set(key, sig);
        void this.deps.ask(peer, null, { method: "share.slots", id, active: otherActive, cap, slotEpoch: this.slotEpoch }).catch(() => {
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
    if (!this.borrowedSubscription(profile)) return false;
    const shareId = typeof profile?.share?.id === "string" ? profile.share.id : null;
    if (shareId === null) return false;
    const cap = profile.maxConcurrentSessions;
    if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) return true;
    const hostCap = this.borrowedHostCap.get(shareId);
    return typeof hostCap === "number" && Number.isInteger(hostCap) && hostCap > 0;
  }

  private handleSlotClaim(peer: string, shareId: string, p: Json, request: Json): Json {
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
      this.lastToldSlots.set(`${shareId}\0${peer}`, `${otherActive}:${cap ?? ""}`);
      return { ok: true, otherActive, cap: cap ?? null, protection, slotEpoch: this.slotEpoch };
    }
    const localActive = this.deps.localActiveForAccount?.(accountKey) ?? 0;
    const remoteActive = this.hostedRemoteActive(accountKey);
    const totalActive = localActive + remoteActive;
    if (!force && cap !== undefined && cap > 0 && totalActive >= cap) {
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.lastToldSlots.set(`${shareId}\0${peer}`, `${otherActive}:${cap}`);
      return { ok: false, capped: true, active: totalActive, otherActive, cap, protection, slotEpoch: this.slotEpoch };
    }
    if (existing) {
      this.hostedSlots.delete(slotKey);
      this.broadcastSlotsForAccount(existing.accountKey);
      this.deps.onSlotFreed?.();
    }
    this.hostedSlots.set(slotKey, { peer, session, shareId, profileId: String(p.id), accountKey, expiresAt: now + SLOT_LEASE_MS });
    this.scheduleSlotExpiry();
    const otherActive = this.hostOtherActiveFor(accountKey, peer);
    this.lastToldSlots.set(`${shareId}\0${peer}`, `${otherActive}:${cap ?? ""}`);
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

  private handleSlotRenew(peer: string, request: Json): Json {
    const activeList = Array.isArray(request?.active) ? request.active : [];
    const now = this.time.now();
    const affected = new Set<string>(this.pruneExpiredSlots());
    let freed = affected.size > 0;
    const ownShares = this.shares();
    const rosters = this.rosters();
    const wanted = new Map<string, { shareId: string; session: string; profile: Json; accountKey: string }>();
    for (const item of activeList) {
      const id = typeof item?.id === "string" ? item.id : "";
      const session = typeof item?.session === "string" ? item.session : "";
      if (id === "" || session === "") continue;
      const own = ownShares.get(id);
      if (own?.kind === "profile" && own.profile && this.mayUse(own.allow, peer) && (rosters === null || this.reach(own, peer, rosters) !== null)) {
        wanted.set(`${peer}\0${session}`, { shareId: id, session, profile: own.profile, accountKey: this.resolveAccountKey(own.profile) });
      }
    }
    for (const [slotKey, entry] of [...this.hostedSlots.entries()]) {
      if (entry.peer !== peer) continue;
      const next = wanted.get(slotKey);
      if (!next || next.accountKey !== entry.accountKey) {
        this.hostedSlots.delete(slotKey);
        affected.add(entry.accountKey);
        freed = true;
      }
    }
    for (const [slotKey, w] of wanted) {
      const prev = this.hostedSlots.get(slotKey);
      this.hostedSlots.set(slotKey, { peer, session: w.session, shareId: w.shareId, profileId: String(w.profile.id), accountKey: w.accountKey, expiresAt: now + SLOT_LEASE_MS });
      if (!prev || prev.accountKey !== w.accountKey) affected.add(w.accountKey);
    }
    this.scheduleSlotExpiry();
    for (const key of affected) this.broadcastSlotsForAccount(key, peer);
    if (freed) this.deps.onSlotFreed?.();
    const slots: Record<string, { otherActive: number; cap: number | null }> = {};
    for (const [id, own] of ownShares) {
      if (own.kind !== "profile" || !own.profile || !this.mayUse(own.allow, peer)) continue;
      if (rosters !== null && this.reach(own, peer, rosters) === null) continue;
      const accountKey = this.resolveAccountKey(own.profile);
      const cap = this.resolveAccountCap(own.profile) ?? null;
      const otherActive = this.hostOtherActiveFor(accountKey, peer);
      this.lastToldSlots.set(`${id}\0${peer}`, `${otherActive}:${cap ?? ""}`);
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
    try {
      const got = await this.deps.ask(host, null, { method: "share.slotRenew", active });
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
      void this.deps.ask(prev.host, null, { method: "share.slotRelease", id: prev.shareId, session }).catch(() => {});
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
  async claimBorrowedSlot(profile: Json, session: string, force = false): Promise<SlotClaimResult> {
    const host = this.hostOf(profile);
    const shareId = String(profile.share.id);
    if (this.slotUnsupportedHosts.has(host)) return { ok: true, fallback: true };
    if (this.unreachable.has(host)) {
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id) });
      return { ok: true, fallback: true };
    }
    const sentAt = this.time.now();
    const asked = this.deps.ask(host, null, { method: "share.slotClaim", id: shareId, session, ...(force ? { force: true } : {}) });
    let stop = () => {};
    const slow = new Promise<"slow">((resolve) => {
      stop = this.time.after(SLOT_CLAIM_WAIT_MS, () => resolve("slow")); // timer: a deadline for the host's answer
    });
    const first = await Promise.race([asked.then(() => "answered" as const, () => "answered" as const), slow]);
    stop();
    if (first === "slow") {
      // Start now under the local cap; the late answer or failure is still taken as it comes.
      log.info("share", "host slow to answer concurrency slot claim; starting under the local cap", { profile: profile.id });
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id) });
      void this.claimAnswered(asked, profile, host, shareId, session, sentAt).catch(() => {});
      return { ok: true, fallback: true };
    }
    return this.claimAnswered(asked, profile, host, shareId, session);
  }

  /// Takes the host's answer to `share.slotClaim`. A `late` one comes after the turn began under the local cap: the
  /// slot is kept only while that turn still holds it, else given back, so a turn ended meanwhile leaves no lease.
  private async claimAnswered(asked: Promise<Json>, profile: Json, host: string, shareId: string, session: string, lateFrom: number | null = null): Promise<SlotClaimResult> {
    const late = lateFrom !== null;
    const hold = () => {
      const held = this.borrowedHeldSlots.get(session);
      if (late && (held?.host !== host || held?.shareId !== shareId)) {
        void this.deps.ask(host, null, { method: "share.slotRelease", id: shareId, session }).catch(() => {});
        return;
      }
      this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id) });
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
      if (!late) this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id) });
      return { ok: true, fallback: true };
    }
  }

  /// Registers an already-running session adopted across a station restart/handover and re-syncs with its host.
  adoptBorrowedSlot(profile: Json, session: string): void {
    if (!this.borrowedSubscription(profile)) return;
    const host = this.hostOf(profile);
    const shareId = String(profile.share.id);
    this.setBorrowedHeldSlot(session, { host, shareId, profileId: String(profile.id) });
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
      void this.deps.ask(held.host, null, { method: "share.slotRelease", id: held.shareId, session }).catch(() => {});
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
    return this.borrowedCopilot.get(id, () => this.time.now(), async (refused) => {
      await this.rosterSaid();
      const value = await this.deps.ask(host, null, { method: "share.copilotLease", id, rejected: refused }).catch((error) => {
        if (/unknown share request/.test(String(error))) throw new Error("Update the station that hosts this Copilot subscription");
        throw error;
      });
      return readCopilotLease(value, this.time.now());
    }, rejected);
  }

  /// A borrowed Claude subscription's token, from its host; `rejected`, the one a process here was refused with.
  async lendClaude(profile: Json, rejected?: string): Promise<MachineToken> {
    const host = this.hostOf(profile);
    const before = this.lentClaude.get(profile.id);
    if (!before || before.token === rejected || before.expiresAt - this.time.now() < KEEP_LENT_MS) await this.rosterSaid();
    try {
      const got = await this.deps.ask(host, null, { method: "share.lend", id: profile.share.id, ...(rejected !== undefined ? { rejected } : {}) });
      this.reachable(host);
      if (typeof got?.token !== "string") throw new Error("the host lent no token");
      const token = { token: got.token, expiresAt: Number(got.expiresAt ?? 0) };
      this.lentClaude.set(profile.id, token);
      return token;
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e, () => this.lentClaude.delete(profile.id));
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): nothing lent before is used, and
      // the copy is asked of again. Any other refusal is the host not answering, as before.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.unreachable.set(host, this.time.now());
        this.scheduleRetry();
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
      throw this.notLent(profile);
    }
  }

  /// A borrowed Codex subscription: its home's auth.json written with the host's current tokens (no refresh token, so
  /// Codex never renews it here); when they run out.
  async lendCodex(profile: Json, rejected = false): Promise<number> {
    const host = this.hostOf(profile);
    const home = this.home(profile);
    if ((await keptCodexExpiry(join(home, "auth.json"))) - this.time.now() < KEEP_LENT_MS) await this.rosterSaid();
    let got: Json;
    try {
      got = await this.deps.ask(host, null, { method: "share.lend", id: profile.share.id });
      this.reachable(host);
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e);
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): nothing lent before is reused,
      // and the on-disk login is removed so a later transient failure cannot fall back to it.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.unreachable.set(host, this.time.now());
        this.scheduleRetry();
      } else {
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
      throw this.notLent(profile);
    }
    const auth = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: { ...got.tokens, refresh_token: "lent-by-another-station" },
      last_refresh: new Date(this.time.now()).toISOString(),
    };
    await writePrivateSoon(join(home, "auth.json"), JSON.stringify(auth, null, 2));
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
    let got: Json;
    try {
      got = await this.deps.ask(host, null, { method: "share.lend", id: profile.share.id });
      this.reachable(host);
    } catch (e) {
      if (loginOver(e)) throw this.overThere(profile, e);
      // Left out by who may use it (notOurs) or disabled on its host (hostDisabled): as lendCodex.
      const ours = !notOurs(e) && !hostDisabled(e);
      if (ours) {
        this.unreachable.set(host, this.time.now());
        this.scheduleRetry();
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
      throw this.notLent(profile);
    }
    if (got?.runtime !== "agy" || typeof got?.token?.access_token !== "string") throw this.notLent(profile);
    await writePrivateSoon(file, agyLentFile(got));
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
  /// a session that could not start on it goes on on another profile without revoking the login.
  private notLent(profile: Json): Error {
    const id = String(profile.id);
    this.deps.borrowUnavailable?.(id);
    return new ShareNotLent(id);
  }

  /// A borrowed profile's check and allowance, as its host has them; `recheck`: its login asked of its provider again
  /// there first (a host from before asks nothing again: its answer is what it had). `restricted`: the provider
  /// restriction error hit by this borrower, so an upgraded host blocks the account for every borrower at once (FB-68).
  async status(profile: Json, recheck = false, restricted?: string): Promise<{ check: Json; quota: Json; quotaUnanswered?: boolean }> {
    const host = this.hostOf(profile);
    await this.rosterSaid();
    try {
      const got = await this.deps.ask(host, null, {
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
    const id = profile?.share?.id;
    if (profile && typeof id === "string" && profile.share.borrowed !== true) {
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
    const id = profile?.share?.id;
    if (profile && typeof id === "string" && profile.runtime !== "codex" && profile.share.borrowed !== true) {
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
    const id = profile?.share?.id;
    if (typeof id !== "string") return;
    const moving = this.moveDone.get(id);
    if (moving) {
      await moving;
      return this.quotaReset(profileId, key);
    }
    const state = this.readState();
    if (profile.share.borrowed === true) {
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
    const refused = on ? shareRefusal(p, this.services) : null;
    if (refused !== null) throw new Error(refused);
    const had = isObject(p.share) && typeof p.share.id === "string" ? (p.share.id as string) : null;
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
    if (p.machine === true) throw new Said(code("station.share.moveMachine"), lang);
    if (isObject(p.share) && p.share.borrowed === true) throw new Said(code("station.share.moveBorrowed"), lang);
    if (to === this.me()) return { id: profileId };
    const ws = this.reach({ kind: "profile", profile: p }, to);
    if (ws === null) throw new Said(code("station.share.moveWhere"), lang);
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
      const answer = await this.deps.ask(to, ws, { method: "share.take", id, profileId, profile: { ...portable(p, true), access: p.access }, served: this.sharedIn(p), lang, email, credentials, allow, ...following, version: (was?.version ?? 0) + 1, quotaRevision: was?.quotaRevision ?? 0, resetKeys: was?.resetKeys ?? [] });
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
      await this.deps.ask(to, null, {
        method: "share.borrow", id: share, version, profile: portable(now), email,
        allow, ...(now.share.allowAuto === true ? { allowAuto: true } : {}), workspaces: this.sharedIn(now), quotaRevision: state.hosted[share]?.quotaRevision ?? 0,
      });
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
      const answer = await this.deps.ask(to, ws, { method: "share.take", own: true, profileId: p.id, profile: { ...portable(p, true), access: p.access }, served: this.sharedIn(p), lang, email: await this.emailOf(p), credentials });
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
