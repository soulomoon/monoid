// Kiro CLI driver: one `kiro-cli acp --trust-all-tools` per session, spoken to in ACP (acp.ts) with one ACP session in
// it.
//
// Behaviour pinned against `kiro-cli` 2.25.0 and 3.7.1, beside what ACP says:
// - `--trust-all-tools` runs without interactive tool approvals and selects the v2 ACP harness consistently across
//   versions (supporting HTTP MCP, `session/load`, `session/set_model`, and `KIRO_HOME/steering/*.md`);
// - the station's instructions go in a session-private `KIRO_HOME` (`steering/stillfail.md`, `inclusion: always`),
//   with the workspace's skills linked at `<sessionKiroHome>/skills`, without writing into the person's project;
// - profile sign-ins live under `<profile.home>/kiro/data/kiro-cli` (`XDG_DATA_HOME` / `KIRO_DATA_DIR` on Linux and
//   Windows; on macOS, where `kiro-cli` ignores XDG variables and reads `$HOME/Library/Application Support/kiro-cli`,
//   via a per-profile `HOME` whose `Library/Application Support/kiro-cli` links to `<profile.home>/kiro/data/kiro-cli`),
//   and `kiro-cli` keeps its own conversation store in SQLite while the station keeps the JSONL transcript
//   (`KeptTranscript`) for history and usage;
// - a session says what it can be set to in one of two shapes, told apart by what `session/new` or `session/load`
//   answers, never by the version:
//   - the commands shape (the v2 harness): `models.availableModelIds`, the model set with `session/set_model`. The
//     current model's effort levels are what `_kiro.dev/commands/options` lists for its `effort` command (the one in
//     use marked `[active]`), and the effort is set with `_kiro.dev/commands/execute`. Its `_kiro.dev/metadata`
//     notifications are not read for them: the first after a `session/set_model` lists no levels whatever the
//     model, and none names the model it is of. Where either request fails (a version without it), no effort is set;
//   - the config-options shape (the v3 harness): `configOptions`, where the option of category `model` lists the
//     models (each with its levels and default in `_meta.kiro`) and the option of category `thought_level` holds the
//     current model's effort. Both are set with `session/set_config_option`, by the option's id (`effortLevel` today:
//     looked up by category, as `thought_level` given as an id is ignored without an error).
import { createHash } from "node:crypto";
import { access, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { keepLocal } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { link } from "../ops/links.ts";
import { log } from "../ops/log.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { platform } from "../platform/index.ts";
import { peerHttpBase } from "../tools/http.ts";
import { AcpDriver, AcpSession, KeptTranscript, acpOutcome, type AcpStart } from "./acp.ts";
import { AGY_LEVELS } from "./agy.ts";
import { parseLine, type Events } from "./own-process.ts";
import { accessKind, expandRoute, profileEnv, profileModel } from "./profiles.ts";
import { cleanEnv, failureOf, uuid, type FailureReason, type OpenOptions, type Profile } from "./runtime.ts";

type Json = any;

/// Inherited variables that would let a session use another Kiro account, home, data store or model than its profile's.
const SCRUBBED = ["KIRO_HOME", "KIRO_DATA_DIR", "KIRO_API_KEY", "KIRO_MODEL", "KIRO_NO_AUTO_UPDATE", "KIRO_DISABLE_AUTO_UPDATE", "XDG_DATA_HOME"];

/// What Kiro keeps of a profile, in its home: the sign-in database (`data/`, its `XDG_DATA_HOME`, also linked from
/// `mac-home/Library/Application Support/kiro-cli` on macOS), the kept transcripts (`sessions/`, shared across profiles
/// by `agent-home.ts`), per-session steering folders (`station/`), and noted account metadata (`account.json`).
export const kiroHome = (home: string) => join(home, "kiro");
export const kiroData = (home: string) => join(kiroHome(home), "data");
export const kiroAccountFile = (home: string) => join(kiroHome(home), "account.json");
/// Minimal per-profile `HOME` for `kiro-cli` auth/whoami/probe on macOS (only links `Library/Application Support/kiro-cli`
/// back to `data/kiro-cli` via a relative symlink, so it stays valid if `home` is renamed and never links outside `home`).
export const kiroMacAuthHome = (home: string) => join(kiroHome(home), "mac-home");
/// Ephemeral per-profile `HOME` shim under `<data>/run/kiro-home/` for live macOS ACP sessions: mirrors the user's real
/// `$HOME` entries so tools (`git`, `ssh`, `gh`, `cargo`, etc.) work normally while isolating `Library/Application Support/kiro-cli`
/// and `.kiro` per profile, without putting symlinks to the user's home inside `<profile.home>`.
export const kiroMacSessionHome = (data: string, home: string) =>
  join(data, "run", "kiro-home", createHash("sha256").update(resolve(home)).digest("hex").slice(0, 16));
export const SESSIONS = "sessions";

const KIRO_MAC_AUTH_LINK = "../../../data/kiro-cli";

const pathExists = (p: string) => access(p).then(() => true, () => false);

/// Whether a macOS Kiro profile is a legacy pre-isolation sign-in: it was already noted or used before per-profile
/// macOS `HOME` isolation (`kiro/account.json` or `kiro/sessions/` exists), has neither its own `kiro/mac-home` nor
/// an isolated `kiro/data/kiro-cli/data.sqlite3` (or set-aside copy), while the shared
/// `$HOME/Library/Application Support/kiro-cli/data.sqlite3` holds its login. Keeping it on the shared `HOME` avoids
/// breaking existing macOS profiles on upgrade or duplicating Kiro's rotating refresh token; re-signing in migrates it
/// cleanly to isolated `kiro/mac-home` + `kiro/data/kiro-cli`.
export async function isLegacyMacKiro(home: string, realHome: string | undefined): Promise<boolean> {
  if (!home || typeof realHome !== "string" || realHome === "" || !isAbsolute(realHome)) return false;
  const cliDir = join(kiroData(home), "kiro-cli");
  const [hasMacHome, hasDb, hasAside, hasAccount, hasSessions, hasSharedDb] = await Promise.all([
    pathExists(kiroMacAuthHome(home)),
    pathExists(join(cliDir, "data.sqlite3")),
    pathExists(join(cliDir, "data.sqlite3.before-sign-in")),
    pathExists(kiroAccountFile(home)),
    pathExists(join(kiroHome(home), SESSIONS)),
    pathExists(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3")),
  ]);
  return !hasMacHome && !hasDb && !hasAside && (hasAccount || hasSessions) && hasSharedDb;
}

const KIRO_DB_FILES = ["data.sqlite3", "data.sqlite3-wal", "data.sqlite3-shm"] as const;

/// If a person ran the manual `loginCommand` before `mac-home` was linked, `kiro-cli` wrote a real directory at
/// `<home>/kiro/mac-home/Library/Application Support/kiro-cli`. Move its SQLite files into `<home>/kiro/data/kiro-cli`
/// before replacing that slot with the symlink so the manual sign-in is preserved.
async function rescueManualKiroDb(realDir: string, cliDir: string): Promise<void> {
  const st = await lstat(realDir).catch(() => null);
  if (!st?.isDirectory() || st.isSymbolicLink()) return;
  const srcDb = join(realDir, KIRO_DB_FILES[0]);
  if (!(await pathExists(srcDb))) return;
  if ((await pathExists(join(cliDir, KIRO_DB_FILES[0]))) || (await pathExists(join(cliDir, `${KIRO_DB_FILES[0]}.before-sign-in`)))) return;
  await rename(srcDb, join(cliDir, KIRO_DB_FILES[0]));
  for (const extra of KIRO_DB_FILES.slice(1)) {
    await rename(join(realDir, extra), join(cliDir, extra)).catch((e: any) => {
      if (e?.code !== "ENOENT") throw e;
    });
  }
}

async function ensureSymlink(target: string, dest: string, rescueToDir?: string): Promise<void> {
  try {
    const existing = await readlink(dest);
    if (existing === target) return;
    await unlink(dest).catch(() => {});
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      // Existing non-symlink entry at the dedicated `kiro-cli` slot: rescue any manual DB first, then replace it.
      if (rescueToDir !== undefined) await rescueManualKiroDb(dest, rescueToDir);
      await rm(dest, { recursive: true, force: true });
    }
  }
  try {
    await symlink(target, dest);
  } catch (e: any) {
    // Another concurrent start created the same link between our check and symlink().
    if (e?.code === "EEXIST" && (await readlink(dest).catch(() => null)) === target) return;
    throw e;
  }
}

/// Prepares the minimal macOS `HOME` inside `<profile.home>/kiro/mac-home` with a relative symlink
/// `Library/Application Support/kiro-cli -> ../../../data/kiro-cli`.
export async function prepareKiroMacAuthHome(home: string): Promise<string> {
  const macHome = kiroMacAuthHome(home);
  const cliDir = join(kiroData(home), "kiro-cli");
  const appSupport = join(macHome, "Library", "Application Support");
  await mkdir(cliDir, { recursive: true, mode: 0o700 });
  await mkdir(appSupport, { recursive: true, mode: 0o700 });
  await ensureSymlink(KIRO_MAC_AUTH_LINK, join(appSupport, "kiro-cli"), cliDir);
  return macHome;
}

/// First path component of `target` under `parent` when `target` lies inside `parent` (used to skip `<data>`'s
/// ancestor segment—e.g. `.stillfail` when `<data>` is `~/.stillfail`—so mirroring `$HOME` never creates a cycle).
function childSegmentIn(parent: string, target: string): string | null {
  const rel = relative(resolve(parent), resolve(target));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const idx = rel.indexOf(sep);
  return idx >= 0 ? rel.slice(0, idx) : rel;
}

/// Shallowly mirrors entries of `srcDir` into `dstDir` as symlinks, skipping `skip`, pruning stale symlinks whose
/// source disappeared, and never touching real files or directories in `dstDir`.
async function mirrorShallowDir(srcDir: string, dstDir: string, skip: ReadonlySet<string>): Promise<void> {
  const [srcNames, dstNames] = await Promise.all([
    readdir(srcDir).catch(() => [] as string[]),
    readdir(dstDir).catch(() => [] as string[]),
  ]);
  const wanted = new Set(srcNames.filter((n) => !skip.has(n)));
  for (const name of dstNames) {
    if (skip.has(name) || wanted.has(name)) continue;
    const dst = join(dstDir, name);
    const st = await lstat(dst).catch(() => null);
    if (st?.isSymbolicLink()) await unlink(dst).catch(() => {});
  }
  for (const name of wanted) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const st = await lstat(dst).catch(() => null);
    if (st === null) {
      await symlink(src, dst).catch(() => {});
    } else if (st.isSymbolicLink()) {
      const cur = await readlink(dst).catch(() => null);
      if (cur !== src) {
        await unlink(dst).catch(() => {});
        await symlink(src, dst).catch(() => {});
      }
    }
  }
}

/// Prepares the live-session macOS `HOME` shim under `<data>/run/kiro-home/<hash>`: redirects only
/// `Library/Application Support/kiro-cli` to `<profile.home>/kiro/data/kiro-cli` (and leaves `.kiro` isolated), while
/// linking the rest of `realHome` so agent shell tools keep access to `~/.ssh`, `~/.gitconfig`, `~/Library/Keychains`, etc.
export async function prepareKiroMacSessionHome(data: string, home: string, realHome: string | undefined): Promise<string> {
  // Ensure `<home>/kiro/mac-home` also exists so this isolated profile is never misclassified as legacy on future opens.
  await prepareKiroMacAuthHome(home);
  const shim = kiroMacSessionHome(data, home);
  const cliDir = resolve(kiroData(home), "kiro-cli");
  const libDir = join(shim, "Library");
  const appSupport = join(libDir, "Application Support");
  await mkdir(cliDir, { recursive: true, mode: 0o700 });
  await mkdir(appSupport, { recursive: true, mode: 0o700 });
  await ensureSymlink(cliDir, join(appSupport, "kiro-cli"));
  if (typeof realHome === "string" && realHome !== "" && isAbsolute(realHome) && resolve(realHome) !== resolve(shim)) {
    const skipRoot = new Set(["Library", ".kiro"]);
    const rootSeg = childSegmentIn(realHome, shim);
    if (rootSeg !== null) skipRoot.add(rootSeg);
    const skipLib = new Set(["Application Support"]);
    const libSeg = childSegmentIn(join(realHome, "Library"), shim);
    if (libSeg !== null) skipLib.add(libSeg);
    const skipApp = new Set(["kiro-cli"]);
    const appSeg = childSegmentIn(join(realHome, "Library", "Application Support"), shim);
    if (appSeg !== null) skipApp.add(appSeg);
    await mirrorShallowDir(realHome, shim, skipRoot);
    await mirrorShallowDir(join(realHome, "Library"), libDir, skipLib);
    await mirrorShallowDir(join(realHome, "Library", "Application Support"), appSupport, skipApp);
  }
  return shim;
}

/// The session ids Kiro gives: a path segment of the transcript's.
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/// What failed a turn, from what Kiro said of it.
export const classifyFailure = (text: string): FailureReason => failureOf(text);

/// How a prompt's answer ends the turn.
export const outcomeOf = (answer: Json) => acpOutcome(answer, classifyFailure);

/// How a Kiro account is signed in to, of those `kiro-cli login` offers (its menu's order: Builder ID, Google, GitHub;
/// "Your Organization", IAM Identity Center, is not offered here). The same email signed in two ways is two accounts.
export type KiroMethod = "google" | "github" | "builder-id";

/// The sign-in method of an account type `kiro-cli whoami` says (`SocialGoogle` and `BuilderId` seen on 2.25.0 and
/// 3.7.1; GitHub's is taken to be `SocialGithub` or `SocialGitHub`, not seen); null for any other.
export function kiroMethodOf(accountType: unknown): KiroMethod | null {
  if (typeof accountType !== "string") return null;
  const type = accountType.toLowerCase();
  if (type.includes("google")) return "google";
  if (type.includes("github")) return "github";
  if (type.includes("builder")) return "builder-id";
  return null;
}

/// Parses `kiro-cli whoami --format json`: `{ account: null }` when signed out, `{ accountType, email, ... }` when
/// signed in. `method`: how it is signed in (`kiroMethodOf`).
export function kiroWhoami(stdout: string): { loggedIn: boolean; email: string | null; method: KiroMethod | null } {
  const out = { loggedIn: false, email: null, method: null };
  const start = stdout.indexOf("{");
  if (start < 0) return out;
  let parsed: Json;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const rawEmail = typeof parsed.email === "string" ? parsed.email : typeof parsed.account?.email === "string" ? parsed.account.email : "";
  const email = rawEmail.trim() !== "" ? rawEmail.trim() : null;
  if (parsed.account === null && typeof parsed.accountType !== "string" && email === null) return out;
  const loggedIn = typeof parsed.accountType === "string" || email !== null || (parsed.account !== null && typeof parsed.account === "object");
  return { loggedIn, email, method: kiroMethodOf(parsed.accountType ?? parsed.account?.accountType) };
}

/// What a profile's `account.json` notes of its Kiro account: whose it is, and how it is signed in (absent in one
/// written before the method was noted, and for a kind of account not offered here).
export function kiroNotedIn(text: string): { email: string | null; method: KiroMethod | null } {
  let noted: Json = null;
  try {
    noted = JSON.parse(text);
  } catch {}
  const email = typeof noted?.email === "string" && noted.email !== "" ? noted.email : null;
  const method = noted?.method === "google" || noted?.method === "github" || noted?.method === "builder-id" ? noted.method : null;
  return { email, method };
}

/// Notes a profile's Kiro account in its home: what is given replaces what was noted, the rest stays.
export async function noteKiroAccount(home: string, account: { email?: string; method?: KiroMethod }): Promise<void> {
  const before = kiroNotedIn(await readFile(kiroAccountFile(home), "utf8").catch(() => ""));
  const email = account.email ?? before.email;
  const method = account.method ?? before.method;
  await mkdir(kiroHome(home), { recursive: true });
  await writeFile(kiroAccountFile(home), `${JSON.stringify({ ...(email !== null ? { email } : {}), ...(method !== null ? { method } : {}) })}\n`);
}

/// How a profile signs in again: as its account was noted, AWS Builder ID where it was not (what `kiro-cli login`
/// chose by itself before the method could be chosen).
export async function kiroMethodNoted(home: string): Promise<KiroMethod> {
  return kiroNotedIn(await readFile(kiroAccountFile(home), "utf8").catch(() => "")).method ?? "builder-id";
}

/// Parses `kiro-cli chat --list-models --format json` (`{ models: [{ model_id, ... }], default_model }`).
export function kiroListedModels(listed: Json): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") out.add(value.trim());
  };
  for (const m of Array.isArray(listed?.models) ? listed.models : []) {
    add(m?.model_id ?? m?.modelId ?? m?.id);
  }
  add(listed?.default_model ?? listed?.defaultModel);
  return [...out];
}

/// The models ACP `session/new` or `session/load` reports (`result.models`), current first.
export function kiroCatalog(catalog: Json): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") out.add(value.trim());
  };
  add(catalog?.currentModelId);
  for (const id of Array.isArray(catalog?.availableModelIds) ? catalog.availableModelIds : []) add(id);
  for (const m of Array.isArray(catalog?.availableModels) ? catalog.availableModels : []) {
    add(m?.modelId);
  }
  return [...out];
}

/// The models an account runs, each one's effort levels (`[]`: it has none; no entry: not said) and the level a model
/// runs at when none is chosen, as the account's check keeps them (`modelEfforts`, `modelEffortDefaults`).
export type KiroCatalog = { models: string[]; efforts: Record<string, string[]>; defaults: Record<string, string> };

/// Effort levels as the station names and orders them (agy.ts `AGY_LEVELS`); a name it does not know is left out.
export function kiroLevels(listed: unknown): string[] {
  const said = new Set((Array.isArray(listed) ? listed : []).filter((v): v is string => typeof v === "string").map((v) => v.trim()));
  return AGY_LEVELS.filter((level) => said.has(level));
}

/// The config option of `category` among a session's `configOptions` (null: none). An option is known by its category:
/// its id is Kiro's own to change.
export function kiroOption(configOptions: Json, category: string): Json | null {
  const options: Json[] = Array.isArray(configOptions) ? configOptions : [];
  return options.find((o) => o?.category === category && typeof o?.id === "string" && o.id !== "") ?? null;
}

/// The choices of a select option, those of its groups too.
export function kiroChoices(option: Json): Json[] {
  const listed: Json[] = Array.isArray(option?.options) ? option.options : [];
  return listed.flatMap((o) => (Array.isArray(o?.options) ? o.options : [o])).filter((o) => typeof o?.value === "string" && o.value !== "");
}

/// What a session's `configOptions` say of the account's models (the config-options shape): the `model` option's
/// choices, current first, each with the levels and default its `_meta.kiro` says. Null: no `model` option.
export function kiroOptionCatalog(configOptions: Json): KiroCatalog | null {
  const option = kiroOption(configOptions, "model");
  if (option === null) return null;
  const models = new Set<string>();
  if (typeof option.currentValue === "string" && option.currentValue !== "") models.add(option.currentValue);
  const efforts: Record<string, string[]> = {};
  const defaults: Record<string, string> = {};
  for (const choice of kiroChoices(option)) {
    const model: string = choice.value;
    models.add(model);
    const meta = choice._meta?.kiro;
    if (meta === null || typeof meta !== "object") continue;
    if (meta.hasEffort === false) efforts[model] = [];
    else if (meta.hasEffort === true || Array.isArray(meta.effortLevels)) {
      efforts[model] = kiroLevels(meta.effortLevels);
      if (typeof meta.defaultEffortLevel === "string" && efforts[model]!.includes(meta.defaultEffortLevel)) defaults[model] = meta.defaultEffortLevel;
    }
  }
  return { models: [...models], efforts, defaults };
}

/// What `_kiro.dev/commands/options` answers for the `effort` command (the commands shape): the current model's
/// levels, and the one in use (its label ends `[active]`; null: none marked). Null: it lists no options at all.
export function kiroEffortOptions(result: Json): { levels: string[]; active: string | null } | null {
  if (!Array.isArray(result?.options)) return null;
  const listed: Json[] = result.options.filter((o: Json) => typeof o?.value === "string");
  const active = listed.find((o) => typeof o.label === "string" && o.label.includes("[active]"))?.value;
  const levels = kiroLevels(listed.map((o) => o.value));
  return { levels, active: typeof active === "string" && levels.includes(active.trim()) ? active.trim() : null };
}

/// The requests of the commands shape: the levels of the current model's effort asked, and an effort set.
export const kiroEffortAsked = (sessionId: string) => ({ method: "_kiro.dev/commands/options", params: { sessionId, command: "effort" } });
export const kiroEffortSet = (sessionId: string, effort: string) => ({ method: "_kiro.dev/commands/execute", params: { sessionId, command: { command: "effort", args: { value: effort } } } });

/// A turn's token usage from ACP `session/prompt` answer, if reported.
export function turnUsage(answer: Json): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } | null {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    inputTokens: n(u.inputTokens),
    cacheReadTokens: n(u.cachedReadTokens),
    cacheWriteTokens: n(u.cachedWriteTokens),
    outputTokens: n(u.outputTokens),
  };
}

/// Session-private `KIRO_HOME` folder carrying `steering/stillfail.md` (`inclusion: always`) and linked workspace
/// skills (`skills/`), keeping the station's instructions out of the user's project directory.
export async function kiroSteeringFolder(home: string, key: string, instructions: string, skills?: string): Promise<string> {
  const dir = join(kiroHome(home), "station", createHash("sha256").update(key).digest("hex").slice(0, 16));
  const steering = join(dir, "steering");
  await mkdir(steering, { recursive: true });
  const ruleFile = join(steering, "stillfail.md");
  if (instructions.trim() !== "") {
    await writeFile(ruleFile, `---\ninclusion: always\n---\n${instructions}\n`);
  } else {
    await rm(ruleFile, { force: true });
  }
  if (skills !== undefined && (await access(skills).then(() => true, () => false))) {
    const dest = join(dir, "skills");
    await rm(dest, { recursive: true, force: true });
    try {
      await link(skills, dest, { junction: true, copy: true });
    } catch (e) {
      log.warn("agents::kiro", "the workspace's skills not linked for Kiro", { path: dest, error: (e as Error).message });
    }
  }
  return dir;
}

export type KiroDriverOptions = {
  /// The station's data directory: runners live in <data>/run/runners.
  data: string;
  /// The CLI, by name on the agent's PATH or a path.
  command?: string;
  /// Puts back a Kiro sign-in left set aside by a station that ended mid-sign-in, unless one is under way.
  restoreSignIn?: (home: string) => Promise<void>;
  /// Host OS (`platform.os` by default; overridden in tests).
  os?: string;
};

/// How long one request is waited for as an account's models are walked for their effort levels, how many models are
/// walked at most, and how many in a row may say no levels before the walk ends (a version that does not say them).
const KIRO_WALK_MS = 30_000;
const KIRO_WALK_MOST = 64;
const KIRO_WALK_MISSES = 2;

/// How its process is started: `--trust-all-tools` runs with no approvals asked and selects the v2 harness in every
/// version.
export function kiroArgs(): string[] {
  return ["acp", "--trust-all-tools"];
}

export function kiroEnv(options: OpenOptions, steeringHome: string, macHome?: string): Record<string, string> {
  const fromProfile = expandRoute(profileEnv(options.profile, "kiro"), options.route);
  const env: Record<string, string> = keepLocal({ ...cleanEnv(SCRUBBED), ...fromProfile });
  env.KIRO_HOME = steeringHome;
  env.XDG_DATA_HOME ??= kiroData(options.profile.home);
  env.KIRO_DATA_DIR ??= join(env.XDG_DATA_HOME, "kiro-cli");
  if (macHome !== undefined && fromProfile.HOME === undefined) env.HOME = macHome;
  env.KIRO_NO_AUTO_UPDATE = "1";
  env.KIRO_DISABLE_TELEMETRY = "1";
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  applyGitIdentityEnv(env, options.gitIdentity);
  return env;
}

export class KiroDriver extends AcpDriver<KiroSession> {
  protected readonly keepsTranscript = true;
  private readonly dataDir: string;
  private readonly command: string;
  private readonly restoreSignIn?: (home: string) => Promise<void>;
  private readonly os: string;

  constructor(options: KiroDriverOptions) {
    super(options.data);
    this.dataDir = options.data;
    this.command = options.command ?? "kiro-cli";
    this.restoreSignIn = options.restoreSignIn;
    this.os = options.os ?? platform.os;
  }

  runtime(): "kiro" {
    return "kiro";
  }

  /// A session opened only to read what the profile's Kiro CLI offers: no tools of the station's, nothing of it kept.
  private async probing(profile: Profile): Promise<KiroSession> {
    await mkdir(profile.home, { recursive: true });
    return this.begin(
      { key: `models-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" },
      () => {},
      true,
    );
  }

  /// The models a profile's Kiro CLI offers: a probe session opened only to read `session/new` models.
  async models(profile: Profile): Promise<string[]> {
    const session = await this.probing(profile);
    try {
      return session.availableModels;
    } finally {
      await session.dispose();
    }
  }

  /// The models a profile's Kiro CLI offers with each one's effort levels, read in one probe session and with no
  /// prompt: from its config options where it has them, else by setting each model in turn and asking its levels.
  async catalog(profile: Profile): Promise<KiroCatalog> {
    const session = await this.probing(profile);
    try {
      return await session.catalog();
    } finally {
      await session.dispose();
    }
  }

  protected session(options: OpenOptions, events: Events) {
    return new KiroSession(this, events, options);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<AcpStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid Kiro session id");
    const home = options.profile.home;
    const fromProfile = expandRoute(profileEnv(options.profile, "kiro"), options.route);
    const baseEnv = cleanEnv(SCRUBBED);
    // Check legacy pre-isolation status BEFORE creating `kiro/sessions` so a brand-new profile is never treated as legacy.
    const legacyMac = this.os === "macos" && fromProfile.HOME === undefined && (await isLegacyMacKiro(home, baseEnv.HOME));
    const sessions = join(kiroHome(home), SESSIONS);
    await mkdir(sessions, { recursive: true });
    await mkdir(kiroData(home), { recursive: true });
    if (accessKind(options.profile) === "subscription") await this.restoreSignIn?.(home);
    // Not one the station kept.
    if (options.resume !== undefined && !(await access(join(sessions, `${options.resume}.jsonl`)).then(() => true, () => false))) {
      throw new Error(`no Kiro session ${options.resume}`);
    }
    const steeringHome = probe ? kiroHome(home) : await kiroSteeringFolder(home, options.key, options.instructions, options.skills);
    let macHome: string | undefined;
    if (this.os === "macos" && fromProfile.HOME === undefined && !legacyMac) {
      macHome = probe
        ? await prepareKiroMacAuthHome(home)
        : await prepareKiroMacSessionHome(this.dataDir, home, baseEnv.HOME);
    }
    const rawEnv = kiroEnv(options, steeringHome, macHome);
    const env = macHome !== undefined ? ((await withShellCommand(this.command, rawEnv, baseEnv)) as Record<string, string>) : rawEnv;
    return { command: this.command, args: kiroArgs(), env };
  }

  protected async ready(session: KiroSession, options: OpenOptions, probe: boolean) {
    if (probe) return;
    const model = options.model ?? profileModel(options.profile);
    const target = model ?? session.currentModelId ?? undefined;
    if (target === undefined) return;
    await session.set(target, options.effort);
    if (model !== undefined) session.model = model;
  }
}

export class KiroSession extends AcpSession {
  /// What `session/new` or `session/load` said it offers.
  availableModels: string[] = [];
  /// The ACP `modelId` currently active in the process.
  currentModelId: string | null = null;
  /// Its config options as last said (a result's `configOptions`, a `config_option_update`); null where it has said
  /// none (the commands shape).
  configOptions: Json[] | null = null;
  /// The effort levels of the models it has said them of (`[]`: none), and the level a model runs at by itself.
  levels: Record<string, string[]> = {};
  defaults: Record<string, string> = {};
  /// The context its last call had and the model's window, as `usage_update` says them.
  private context = { used: 0, size: 0 };
  /// Its model and effort being set between turns (`retune`): a prompt waits for it.
  #tuning: Promise<void> | null = null;

  constructor(driver: KiroDriver, events: Events, options: OpenOptions) {
    super(driver, events, new KeptTranscript("kiro", join(kiroHome(options.profile.home), SESSIONS)));
    this.model = options.model ?? profileModel(options.profile) ?? null;
  }

  /// The effort levels of the model it runs on now, as far as it has said them.
  get thoughtLevels(): string[] {
    return this.currentModelId !== null ? (this.levels[this.currentModelId] ?? []) : [];
  }

  /// The arguments its process was started with.
  spawned(): string[] {
    return [...this.proc.info.args];
  }

  /// Whether it is of the config-options shape: its model is one of its config options.
  optioned(): boolean {
    return kiroOption(this.configOptions, "model") !== null;
  }

  named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid Kiro session id");
    super.named(id);
  }

  opened(result: Json, resumed = false) {
    super.opened(result, resumed);
    const models = kiroCatalog(result?.models);
    if (models.length > 0) this.availableModels = models;
    const current = result?.models?.currentModelId;
    if (typeof current === "string" && current.trim() !== "") this.currentModelId = current.trim();
    this.absorb(result?.configOptions);
    if (this.model === null) this.model = this.currentModelId;
  }

  /// Its config options said anew: the models and their levels, the model it runs on, and that model's effort option
  /// (absent: the model has none).
  private absorb(configOptions: Json) {
    if (!Array.isArray(configOptions)) return;
    this.configOptions = configOptions;
    const catalog = kiroOptionCatalog(configOptions);
    if (catalog === null) return;
    this.availableModels = catalog.models;
    Object.assign(this.levels, catalog.efforts);
    Object.assign(this.defaults, catalog.defaults);
    const current = kiroOption(configOptions, "model")?.currentValue;
    if (typeof current !== "string" || current === "") return;
    this.currentModelId = current;
    const thought = kiroOption(configOptions, "thought_level");
    this.levels[current] = thought === null ? [] : kiroLevels(kiroChoices(thought).map((o) => o.value));
  }

  /// Its config options are read here beside what the protocol's own reading makes of the line: in any answer, and in
  /// a `config_option_update` (the program gives this those lines of a Kiro session: stillfail-pion `kiro_tunes`).
  protected heard(line: string) {
    const message = parseLine(this.kind, line);
    if (message !== undefined) {
      if (message.method === undefined) this.absorb(message.result?.configOptions);
      else if (message.method === "session/update" && message.params?.update?.sessionUpdate === "config_option_update") {
        const from = message.params.sessionId;
        if (typeof from !== "string" || this.sessionId === "" || from === this.sessionId) this.absorb(message.params.update.configOptions);
      }
    }
    super.heard(line);
  }

  /// The commands shape: the levels of the model it runs on now and the one in use, asked of it. Null: it does not say
  /// (the request refused or unanswered in `ms`).
  private async levelsAsked(ms?: number): Promise<{ levels: string[]; active: string | null } | null> {
    const ask = kiroEffortAsked(this.sessionId);
    try {
      const said = kiroEffortOptions((await this.request(`effort:${uuid()}`, ask.method, ask.params, ms))?.result);
      if (said !== null && this.currentModelId !== null) this.levels[this.currentModelId] = said.levels;
      return said;
    } catch (e) {
      log.info("agents::kiro", "its effort levels were not said", { session: this.sessionId, error: (e as Error).message });
      return null;
    }
  }

  /// The models it offers and their effort levels (KiroDriver `catalog`), no prompt given. The commands shape says
  /// only the current model's levels: the one it opened on is asked first, then each other is set and asked in turn.
  /// One that does not say has none recorded; after `KIRO_WALK_MISSES` in a row the walk ends.
  async catalog(): Promise<KiroCatalog> {
    const said = kiroOptionCatalog(this.configOptions);
    if (said !== null) return said;
    const efforts: Record<string, string[]> = {};
    let missed = 0;
    // (kiroCatalog: the one it opened on is first)
    for (const model of this.availableModels.slice(0, KIRO_WALK_MOST)) {
      if (missed >= KIRO_WALK_MISSES) break;
      let levels: string[] | null = null;
      try {
        if (model !== this.currentModelId) {
          await this.request(`model:${uuid()}`, "session/set_model", { sessionId: this.sessionId, modelId: model }, KIRO_WALK_MS);
          this.currentModelId = model;
        }
        levels = (await this.levelsAsked(KIRO_WALK_MS))?.levels ?? null;
      } catch {}
      if (levels === null) missed++;
      else {
        missed = 0;
        efforts[model] = levels;
      }
    }
    return { models: [...this.availableModels], efforts, defaults: {} };
  }

  /// Sets `model`, then `effort` where the model then offers it, each the way of its shape. An effort the model does
  /// not list, or one of a model whose levels it does not say, is not sent. No effort asked for: the model's own level
  /// where its config options say it; the commands shape says none, and the effort stays as it is.
  async set(model: string, effort: string | undefined) {
    const sessionId = this.sessionId;
    const picker = kiroOption(this.configOptions, "model");
    if (picker !== null) {
      if (picker.currentValue !== model) {
        await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: picker.id, value: model });
        this.currentModelId = model;
      }
      const thought = kiroOption(this.configOptions, "thought_level");
      const level = effort ?? this.defaults[model];
      if (thought === null || level === undefined || thought.currentValue === level) return;
      if (!kiroChoices(thought).some((o) => o.value === level)) return;
      await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: thought.id, value: level });
      return;
    }
    if (model !== this.currentModelId) {
      await this.request(`model:${uuid()}`, "session/set_model", { sessionId, modelId: model });
      this.currentModelId = model;
    }
    if (effort === undefined) return;
    const said = await this.levelsAsked();
    if (said === null || !said.levels.includes(effort) || said.active === effort) return;
    const change = kiroEffortSet(sessionId, effort);
    try {
      const answer = await this.request(`effort:${uuid()}`, change.method, change.params);
      if (answer?.result?.success !== true) log.warn("agents::kiro", "its effort was not set", { session: sessionId, effort, said: answer?.result?.message ?? null });
    } catch (e) {
      log.warn("agents::kiro", "its effort was not set", { session: sessionId, effort, error: (e as Error).message });
    }
  }

  protected kept() {
    return {
      availableModels: this.availableModels,
      currentModelId: this.currentModelId,
      configOptions: this.configOptions,
      levels: this.levels,
      defaults: this.defaults,
      context: this.context,
    };
  }

  protected taken(snapshot: Json) {
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === "string") : []);
    this.availableModels = strings(snapshot.availableModels);
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : null;
    this.configOptions = Array.isArray(snapshot.configOptions) ? snapshot.configOptions : null;
    this.levels = {};
    for (const [model, levels] of Object.entries(snapshot.levels ?? {})) this.levels[model] = strings(levels);
    this.defaults = {};
    for (const [model, level] of Object.entries(snapshot.defaults ?? {})) if (typeof level === "string") this.defaults[model] = level;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    this.context = { used: n(snapshot.context?.used), size: n(snapshot.context?.size) };
  }

  protected updated(update: Json, _owner: string | null) {
    if (update?.sessionUpdate !== "usage_update") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    if (n(update.used) > 0) this.context.used = n(update.used);
    if (n(update.size) > 0) this.context.size = n(update.size);
  }

  protected ending(id: string, answer: Json) {
    const usage = turnUsage(answer);
    if (usage !== null) {
      this.transcript?.keep(this.sessionId, {
        type: "usage",
        run: id.slice(id.indexOf(":") + 1),
        model: this.model,
        usage,
        calls: 1,
        context: this.context.used,
        window: this.context.size,
      });
    }
  }

  /// Its model and effort are set, as far as `retune` asked.
  async tuned() {
    if (this.#tuning !== null) await this.#tuning;
  }

  /// A prompt is given once its model and effort are set (`retune`).
  async prompt(text: string) {
    await this.tuned();
    return super.prompt(text);
  }

  /// Between turns, another model and effort are set in the running process (`set`), read from its next turn on: its
  /// next prompt waits for them. A model it does not offer is not set: false, so that its process is started again.
  retune(options: OpenOptions) {
    if (this.turn.closed || this.turn.busy || this.sessionId === "") return false;
    const model = options.model ?? profileModel(options.profile);
    if (model === undefined) return false;
    if (this.availableModels.length > 0 && !this.availableModels.includes(model)) return false;
    const next: Promise<void> = (this.#tuning ?? Promise.resolve())
      .then(() => this.set(model, options.effort))
      .catch((e) => log.warn("agents::kiro", "its model or effort was not set", { session: this.sessionId, model, error: (e as Error).message }));
    this.#tuning = next;
    void next.then(() => {
      if (this.#tuning === next) this.#tuning = null;
    });
    this.model = model;
    return true;
  }
}
