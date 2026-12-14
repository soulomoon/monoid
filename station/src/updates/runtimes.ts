// Claude Code, Codex, DeepSeek Harness, Grok Build, Devin and Pi on this machine (Cursor's and Copilot's SDKs: updates.ts readSdk): where the station's PATH finds
// them, how each is updated the way it was installed (`claude update`, `pi update`, Devin's installer, npm, Homebrew, winget, Vite+, Codex's
// standalone installer) or installed when it is not there, and running those commands.
import { existsSync, lstatSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { type Lang, tr } from "../ops/i18n.ts";
import { wall } from "../ops/fibers.ts";
import { endCommand, startCommand } from "../ops/processes.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { type Found as PlatformFound, type NodeBuild, platform } from "../platform/index.ts";
import { RUNTIME_KINDS, runtimeLabel, type RuntimeKind } from "../agents/runtime.ts";

/// The environment commands run in: the station's own (its PATH says where the runtimes are).
export type Env = Record<string, string | undefined>;

export type Kind = "station" | Exclude<RuntimeKind, "acp" | "mar">;
export const RUNTIMES = RUNTIME_KINDS.filter((runtime) => runtime !== "acp" && runtime !== "mar");
export const KINDS: Kind[] = ["station", ...RUNTIMES];

export const kindName = (k: Kind) => (k === "station" ? "Station" : runtimeLabel(k));
export const kindCommand = (k: Kind) => (k === "station" ? "stillfail-station" : k === "kiro" ? "kiro-cli" : k);
/// Where the latest is said: the npm registry's latest of the runtime's package (none for Devin: its manifest says it,
/// DEVIN_MANIFEST).
export const kindPackage = (k: Kind) => (k === "claude" ? "@anthropic-ai/claude-code" : k === "codex" ? "@openai/codex" : k === "dsh" ? "@deepseek-ai/dsh" : k === "grok" ? "@xai-official/grok" : k === "cursor" ? "@cursor/sdk" : k === "copilot" ? "@microsoft/copilot-sdk" : k === "pi" ? "@earendil-works/pi-coding-agent" : "");

/// Where fx's installer reads its latest version (`v0.0.20`).
export const FX_LATEST = "https://releases.fx.sh/latest.txt";

/// Whether `fx status --json` printed (`stdout`) is Vercel's fx: another `fx` (a JSON viewer of the same name) says no
/// status of fx's.
export function isVercelFx(stdout: string): boolean {
  // (its one line of JSON, whatever is said beside it on stderr and whatever its exit code)
  return stdout.split("\n").some((line) => {
    try {
      const said = JSON.parse(line);
      return said?.kind === "status" && typeof said.fx_home === "string";
    } catch {
      return false;
    }
  });
}

/// The environment the station asks fx in apart from a session (`--version`, `status`): fx never upgrades itself in
/// the background (it does only in its terminal app, `FX_AUTO_UPGRADE` turns that off), nor reads the system keychain.
export function fxProbeEnv(env: Env): Env {
  return { ...env, FX_AUTO_UPGRADE: "0", FX_DISABLE_KEYCHAIN: "1" };
}

/// Where the Devin CLI's installer reads the latest build ({version, platforms}).
export const DEVIN_MANIFEST = "https://static.devin.ai/cli/current/manifest.json";

/// How an update is done: a program and its arguments; for an npm install on a machine that has no npm, the Node it is
/// done with, installed first; the exit code with which the program says it has no update it can apply (winget's), not
/// that it failed.
export type How = { program: string; args: string[]; node?: OwnNode; noUpdate?: number };

/// A Node as nodejs.org builds it, for what npm installs where the machine has none (as Zed does for its language
/// servers): `version` (the one the station runs on), unpacked at `at` (<data>/node/<dist>), its commands in `bin`.
/// Nothing of the person's is touched: `bin` goes last on the station's own PATH (putOwnNodes), which what the station
/// starts takes; its npm installs a runtime into it (`--prefix` it), and the runtime, a Node script, runs on the Node
/// PATH finds first (the machine's own, where it has one).
export type OwnNode = { version: string; build: NodeBuild; at: string; bin: string };

/// Where the station keeps the Nodes it installs.
export const ownNodeHome = (data: string) => join(data, "node");

/// The Node the station installs for npm where the machine has none; none where nodejs.org has no build for it.
export function ownNode(data: string, version: string): OwnNode | null {
  const build = platform.nodeBuild(version);
  if (build === null) return null;
  const at = join(ownNodeHome(data), build.dist);
  return { version, build, at, bin: join(at, build.bin) };
}

/// Each Node the station installed (<data>/node/<dist>, its npm there), newest first, put last on `env`'s PATH, in
/// place: what they installed is found, and what the station starts has them, behind anything of the machine's. Read
/// as the station starts (Updates' constructor); once it serves, `putOwnNodesSoon`.
export function putOwnNodes(env: Env, data: string) {
  const build = platform.nodeBuild("0");
  if (build === null) return;
  let names: string[];
  try {
    names = readdirSync(ownNodeHome(data)).filter((n) => n.startsWith("node-v")); // sync: as Updates is made, before the station serves
  } catch {
    return;
  }
  for (const name of names.sort().reverse()) {
    const bin = join(ownNodeHome(data), name, build.bin);
    if (existsSync(join(bin, build.npm))) platform.appendPath(env, bin); // sync: as above
  }
}

/// `putOwnNodes` off the station's thread (a Node installed while it serves: Updates' installNode).
export async function putOwnNodesSoon(env: Env, data: string) {
  const build = platform.nodeBuild("0");
  if (build === null) return;
  const names = await readdir(ownNodeHome(data)).then((all) => all.filter((n) => n.startsWith("node-v")), () => null);
  if (names === null) return;
  for (const name of names.sort().reverse()) {
    const bin = join(ownNodeHome(data), name, build.bin);
    if (await exists(join(bin, build.npm))) platform.appendPath(env, bin);
  }
}

/// The links 0.1.4393 made into ~/.local/bin to a Node the station installed and what its npm installed there (node,
/// npm, npx, a runtime's command), removed: that Node is on the station's PATH now, not the person's.
export function removeOwnNodeLinks(env: Env, data: string) {
  const home = platform.home(env);
  if (!home) return;
  const bin = join(home, ".local", "bin");
  const own = `${ownNodeHome(data)}${sep}`;
  for (const name of ["node", "npm", "npx", ...RUNTIMES.map(kindCommand)]) {
    const link = join(bin, name);
    try {
      if (lstatSync(link).isSymbolicLink() && readlinkSync(link).startsWith(own)) unlinkSync(link); // sync: as Updates is made, before the station serves
    } catch {}
  }
}

/// The prefetched build's version in place of `@latest`, keeping the destination and other options; `online`, npm's
/// package index revalidated (for a cached index from before this release, which rejects the pinned version: npm then
/// downloads the builds again too, as its HTTP cache does not have them by their address).
export function pinNpmVersion(how: How, pkg: string, version: string, online = false): How {
  return { program: how.program, args: [...how.args.map((a) => (a === `${pkg}@latest` ? `${pkg}@${version}` : a)), ...(online ? ["--prefer-online"] : [])] };
}

/// Whether what npm said of an install is that the registry index it read has no such version (ETARGET).
export const noSuchVersion = (said: string): boolean => /\bETARGET\b|No matching version found/.test(said);

/// A command as the station's PATH finds it: where it was found (the link on PATH) and what that is.
export type Found = PlatformFound;

const real = (p: string): Promise<string | null> => realpath(p).catch(() => null);
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

/// A command on `env`'s PATH as a shell finds it (platform.findCommandSoon), off the station's thread.
export const findCommandSoon = (name: string, env: Env): Promise<Found | null> => platform.findCommandSoon(name, env);

/// Why a runtime cannot be updated from here: said in the language it is read in.
export class Unable {
  readonly key: string;
  readonly args: Record<string, unknown>;
  constructor(key: string, args: Record<string, unknown> = {}) {
    this.key = key;
    this.args = args;
  }
  say(lang: Lang) {
    return tr(lang, this.key, this.args);
  }
}

/// How a runtime installed as `found` is updated, or why it cannot be from here (what it looks at on the disk read off
/// the station's thread).
export async function howToUpdateSoon(kind: Kind, found: Found, env: Env): Promise<How | Unable> {
  // The markers below are written with `/`: a path whose machine separates otherwise too is read with them (it has
  // the same length, so where a marker is found is where it is in found.real).
  const realPath = found.real.split(platform.paths.separator).join("/");
  const name = kindName(kind);
  if (kind === "station") return new Unable("");
  if (kind === "codebuddy") return new Unable("station.updates.codebuddyExternal");
  // The Antigravity CLI updates itself on asking (it would in the background too, which its sessions here are kept from).
  if (kind === "agy") return { program: found.onPath, args: ["update"] };
  // Kiro CLI updates itself natively (`kiro-cli update`).
  if (kind === "kiro") return { program: found.onPath, args: ["update"] };
  // fx updates itself the way its installer put it (`fx upgrade`).
  if (kind === "fx") return { program: found.onPath, args: ["upgrade"] };
  if (kind === "hermes") return new Unable("station.updates.hermesExternal");
  // The Devin CLI's installer keeps its versions under its data directory (devin/cli/_versions), the command a link to
  // the current one: the installer again fetches the latest and switches it (`devin update` wants a terminal: without
  // one it ends at once, nothing done).
  if (kind === "devin") return realPath.includes("/devin/cli/_versions/") ? platform.devinInstall : new Unable("station.updates.devinElsewhere", { path: realPath });
  // Pi installed by its own installer (pi.dev's, Nix, a wrapper) updates itself the way it was installed (`pi update`
  // runs its installer's command, PI_SELF_UPDATE_COMMAND); one npm installed, by npm, below.
  if (kind === "pi" && !realPath.includes("/lib/node_modules/")) return { program: found.onPath, args: ["update"] };
  // A package manager's of this machine's kind (Windows: winget's, Vite+'s shim beside vp.exe, npm's .cmd in its prefix).
  const shim = await platform.shimUpdate(found, kindPackage(kind), env);
  if (shim === "no-npm") return new Unable("station.updates.noNpm", { name });
  if (shim !== null) return shim;
  // Vite+ global commands are shims pointing to vp itself. Its packages are separate from npm's; `claude update` can
  // report success after updating a different installation.
  if (basename(realPath) === "vp") {
    const beside = join(dirname(found.onPath), "vp");
    let vp: string | null = (await real(beside)) === realPath ? beside : null;
    if (vp === null) {
      const other = await findCommandSoon("vp", env);
      if (other !== null && other.real === realPath) vp = other.onPath;
    }
    if (vp === null) return new Unable("station.updates.noVp", { name });
    return { program: vp, args: ["install", "-g", `${kindPackage(kind)}@latest`] };
  }
  const brew = () => brewOf(env, name);
  const using = (program: string | Unable, args: string[]): How | Unable => (program instanceof Unable ? program : { program, args });
  const pkg = `${kindPackage(kind)}@latest`;
  // Homebrew has Claude Code and Codex (DeepSeek Harness, Grok Build and Pi are npm's only here).
  const npmOnly = kind === "dsh" || kind === "grok" || kind === "pi";
  if (!npmOnly && realPath.includes("/Caskroom/")) return using(await brew(), ["upgrade", "--cask", kind === "claude" ? "claude-code" : "codex"]);
  if (!npmOnly && realPath.includes("/Cellar/")) return using(await brew(), ["upgrade", kind === "claude" ? "claude-code" : "codex"]);
  if (realPath.includes("/node_modules/")) {
    // npm's shebang uses PATH's node; even the right npm can therefore choose another Node's global prefix. Explicitly
    // target the installation the station actually uses.
    const prefix = npmPrefixOf(found, realPath);
    if (prefix === null) return new Unable("station.updates.npmRootUnknown", { path: realPath });
    return using(await npmOf(found, realPath, env, name), ["install", "-g", pkg, "--prefix", prefix]);
  }
  if (kind === "claude") return { program: found.onPath, args: ["update"] };
  if (npmOnly) return new Unable("station.updates.codexElsewhere", { path: realPath });
  // Its installer is a shell script (install.sh): where the platform runs it.
  if (platform.codexStandalone && realPath.includes("/packages/standalone/releases/")) return standaloneCodexUpdate(found);
  return new Unable("station.updates.codexElsewhere", { path: realPath });
}

/// Homebrew as the station's PATH finds it, else why a runtime it installed (`name`) cannot be changed from here.
const brewOf = async (env: Env, name: string): Promise<string | Unable> => (await findCommandSoon("brew", env))?.onPath ?? new Unable("station.updates.noBrew", { name });

/// The global prefix npm installed `found` in (…/lib/node_modules/… → …), as the machine writes it (`realPath` is
/// found.real with `/` separators, the same length); none where it is not under one.
function npmPrefixOf(found: Found, realPath: string): string | null {
  const at = realPath.indexOf("/lib/node_modules/");
  return at < 0 ? null : found.real.slice(0, at);
}

/// The npm of the Node `found` is installed in (…/lib/node_modules/… → …/bin/npm): the link on PATH can sit beside
/// another Node's npm (~/.local/bin with links into two Nodes), which works where PATH does not look. Else the npm
/// beside the link, else PATH's.
async function npmOf(found: Found, realPath: string, env: Env, name: string): Promise<string | Unable> {
  const prefix = npmPrefixOf(found, realPath);
  const own = prefix !== null ? join(prefix, "bin/npm") : null;
  if (own !== null && (await exists(own))) return own;
  const beside = join(dirname(found.onPath), "npm");
  if (await exists(beside)) return beside;
  return (await findCommandSoon("npm", env))?.onPath ?? new Unable("station.updates.noNpm", { name });
}

/// Where Claude Code's own installer keeps its builds (~/.local/share/claude/versions/<version>), the command on PATH a
/// link to one of them (code.claude.com/docs/en/setup, Uninstall a native installation).
const CLAUDE_VERSIONS = "/.local/share/claude/versions/";

/// A runtime's Homebrew package as its path says it (…/Caskroom/claude-code@latest/…, …/Cellar/codex/…): one of
/// Claude Code's or Codex's, else `fallback`.
function brewPackageIn(realPath: string, marker: string, fallback: string): string {
  const at = realPath.indexOf(marker);
  const name = realPath.slice(at + marker.length).split("/")[0] ?? "";
  return /^(claude-code|codex)(@[\w.-]+)?$/.test(name) ? name : fallback;
}

/// How a runtime installed as `found` is removed from this machine, the way it was installed (found as
/// `howToUpdateSoon` finds that), or why it cannot be from here and how to remove it on the machine. Only the
/// installation the station uses is removed; its accounts, settings and chats are left (~/.claude, ~/.codex…), so it
/// can be installed again.
export async function howToUninstallSoon(kind: Kind, found: Found, env: Env): Promise<How | Unable> {
  const realPath = found.real.split(platform.paths.separator).join("/");
  const name = kindName(kind);
  const elsewhere = new Unable("station.updates.uninstallElsewhere", { name, path: realPath });
  if (kind === "codebuddy") return elsewhere;
  if (kind === "station") return new Unable("");
  if (kind === "hermes") return new Unable("station.updates.uninstallHermes");
  // The Antigravity CLI says no way to remove it (docs: antigravity.google/docs/cli).
  if (kind === "agy") return new Unable("station.updates.uninstallAgy", { path: realPath });
  // Kiro CLI does not provide a non-interactive uninstall command here.
  if (kind === "kiro") return new Unable("station.updates.uninstallKiro", { path: realPath });
  // Nor fx (its installer puts one file on the PATH, its data in ~/.fx).
  if (kind === "fx") return new Unable("station.updates.uninstallFx", { path: realPath });
  // The Devin CLI's installer's, removed by itself (docs.devin.ai/cli/reference/commands: `--force` asks nothing, and
  // without `--clean` its sign-in and history stay).
  if (kind === "devin") return realPath.includes("/devin/cli/_versions/") ? { program: found.onPath, args: ["uninstall", "--force"] } : elsewhere;
  // Pi's own installer removes it only as a person picks that in its menu, in a terminal (pi.dev/install.sh).
  if (kind === "pi" && !realPath.includes("/lib/node_modules/")) return new Unable("station.updates.uninstallPi", { path: realPath });
  const pkg = kindPackage(kind);
  // A package manager's of this machine's kind (Windows: winget's, Vite+'s shim beside vp.exe, npm's .cmd in its prefix).
  const shim = await platform.shimUninstall(found, pkg, env);
  if (shim === "no-npm") return new Unable("station.updates.noNpm", { name });
  if (shim !== null) return shim;
  // Vite+'s (viteplus.dev/guide/install: `vp uninstall -g`), by the vp the command is a shim of.
  if (basename(realPath) === "vp") {
    const beside = join(dirname(found.onPath), "vp");
    let vp: string | null = (await real(beside)) === realPath ? beside : null;
    if (vp === null) {
      const other = await findCommandSoon("vp", env);
      if (other !== null && other.real === realPath) vp = other.onPath;
    }
    if (vp === null) return new Unable("station.updates.noVp", { name });
    return { program: vp, args: ["uninstall", "-g", pkg] };
  }
  const using = (program: string | Unable, args: string[]): How | Unable => (program instanceof Unable ? program : { program, args });
  const npmOnly = kind === "dsh" || kind === "grok" || kind === "pi";
  const formula = kind === "claude" ? "claude-code" : "codex";
  if (!npmOnly && realPath.includes("/Caskroom/")) return using(await brewOf(env, name), ["uninstall", "--cask", brewPackageIn(realPath, "/Caskroom/", formula)]);
  if (!npmOnly && realPath.includes("/Cellar/")) return using(await brewOf(env, name), ["uninstall", brewPackageIn(realPath, "/Cellar/", formula)]);
  if (realPath.includes("/node_modules/")) {
    // The prefix the station's copy is in, whichever Node's npm runs (as the update does it).
    const prefix = npmPrefixOf(found, realPath);
    if (prefix === null) return new Unable("station.updates.npmRootUnknown", { path: realPath });
    return using(await npmOf(found, realPath, env, name), ["uninstall", "-g", pkg, "--prefix", prefix]);
  }
  if (kind === "claude" && realPath.includes(CLAUDE_VERSIONS)) return claudeNativeUninstall(found, realPath, env);
  // Codex's standalone installer says no way to remove what it installed.
  if (kind === "codex" && realPath.includes("/packages/standalone/releases/")) return new Unable("station.updates.uninstallCodexStandalone", { path: realPath });
  return elsewhere;
}

/// Claude Code from its own installer, removed as its docs say (the launcher and the builds): the builds' directory
/// (~/.local/share/claude/versions) and each link into it, the one on PATH and the installer's own
/// (~/.local/bin/claude); never a file that is not a link into it (a launcher of the person's own stays theirs).
/// Done by the station's Node, the same on every machine.
async function claudeNativeUninstall(found: Found, realPath: string, env: Env): Promise<How> {
  const versions = found.real.slice(0, realPath.indexOf(CLAUDE_VERSIONS) + CLAUDE_VERSIONS.length - 1);
  const home = platform.home(env);
  const places = [...new Set([found.onPath, ...(home ? [join(home, ".local", "bin", platform.exe("claude"))] : [])])];
  const links: string[] = [];
  for (const place of places) {
    const link = await lstat(place).then((s) => s.isSymbolicLink(), () => false);
    if (link && (await real(place))?.startsWith(`${versions}${sep}`)) links.push(place);
  }
  return { program: process.execPath, args: ["-e", REMOVE_CLAUDE, versions, ...links] };
}

/// What `claudeNativeUninstall` runs: its first argument a directory removed whole, the rest links removed.
const REMOVE_CLAUDE = "const fs=require('fs');const [dir,...links]=process.argv.slice(1);for(const l of links)fs.rmSync(l,{force:true});fs.rmSync(dir,{recursive:true,force:true})"; // sync: run by a Node process of its own, never the station's thread

/// Codex's standalone install, updated by its own installer (its checksums, versioned releases and atomic link
/// switch), keeping both the package home and the visible command where this station has them.
function standaloneCodexUpdate(found: Found): How | Unable {
  const invalid = new Unable("station.updates.standaloneUnknown", { path: found.onPath });
  const marker = "/packages/standalone/releases/";
  const at = found.real.lastIndexOf(marker);
  if (at < 0) return invalid;
  const home = found.real.slice(0, at);
  const release = found.real.slice(at + marker.length);
  const slash = release.indexOf("/");
  if (slash < 0) return invalid;
  const binary = release.slice(slash + 1);
  const bin = dirname(found.onPath);
  const standalone = join(home, "packages/standalone");
  // Never replace a binary inside an immutable release, or make current/bin link into itself.
  if (!(binary === "bin/codex" || binary === "codex") || bin === standalone || bin.startsWith(`${standalone}/`)) return invalid;
  const script = `set -eu
installer=$(curl -fsSL https://chatgpt.com/codex/install.sh)
CODEX_HOME="$1" CODEX_INSTALL_DIR="$2" CODEX_NON_INTERACTIVE=1 sh -c "$installer" -- --release latest`;
  return { program: "/bin/sh", args: ["-c", script, "stillfail-codex-update", home, bin] };
}

/// How a runtime the machine has not is installed, or why it cannot be from here: Claude Code by its own installer
/// (into ~/.local/bin, on the station's PATH as install.ts sets it), Codex by npm, else its own installer (into
/// ~/.local/bin too; where that is not run, `node`'s npm), DeepSeek Harness, Grok Build and Pi by npm (where the machine has
/// none, `node`'s: installed first), Devin and the Antigravity CLI by their own installers (into ~/.local/bin too). PATH
/// looked at off the station's thread.
export async function howToInstallSoon(kind: Kind, env: Env, node: OwnNode | null = null): Promise<How | Unable> {
  if (kind === "station") return new Unable("");
  if (kind === "codebuddy") return new Unable("station.updates.codebuddyExternal");
  if (kind === "hermes") return new Unable("station.updates.hermesExternal");
  if (kind === "claude") return platform.claudeInstall;
  if (kind === "agy") return platform.agyInstall;
  if (kind === "kiro") return platform.kiroInstall ?? new Unable("station.updates.kiroUnsupported");
  if (kind === "fx") return platform.fxInstall ?? new Unable("station.updates.fxUnsupported");
  if (kind === "devin") return platform.devinInstall;
  // DeepSeek Harness is an npm package (it runs on the Node npm is of: 22.19 or newer), Pi too (22.19 too; it needs none
  // of its dependencies' install scripts, which it says to leave out).
  if (kind === "dsh" || kind === "grok") return npmInstallSoon(env, node, ["install", "-g", `${kindPackage(kind)}@latest`], kindName(kind));
  if (kind === "pi") return npmInstallSoon(env, node, ["install", "-g", "--ignore-scripts", `${kindPackage(kind)}@latest`], kindName(kind));
  const args = ["install", "-g", "@openai/codex@latest"];
  const npm = await findCommandSoon("npm", env);
  if (npm) return { program: npm.onPath, args };
  if (platform.codexStandalone) return standaloneCodexInstall();
  const brew = await findCommandSoon("brew", env);
  if (brew) return { program: brew.onPath, args: ["install", "--cask", "codex"] };
  return npmInstallSoon(env, node, args, kindName(kind));
}

/// npm running `args`: the machine's, else `node`'s (installed first; into that Node, unless `args` give a prefix),
/// else why it cannot be from here. PATH looked at off the station's thread.
export async function npmInstallSoon(env: Env, node: OwnNode | null, args: string[], name: string): Promise<How | Unable> {
  const npm = await findCommandSoon("npm", env);
  if (npm) return { program: npm.onPath, args };
  if (node) return { program: join(node.bin, node.build.npm), args: args.includes("--prefix") ? args : [...args, "--prefix", node.at], node };
  return new Unable("station.updates.noNpmInstall", { name });
}

/// Codex by its own installer where the machine has no npm: into ~/.local/bin, its package in ~/.codex (as a person
/// running it gets it; standaloneCodexUpdate updates it there).
function standaloneCodexInstall(): How {
  const script = `set -eu
installer=$(curl -fsSL https://chatgpt.com/codex/install.sh)
CODEX_NON_INTERACTIVE=1 sh -c "$installer" -- --release latest`;
  return { program: "/bin/sh", args: ["-c", script, "stillfail-codex-install"] };
}

/// Whether `how` is npm installing a package.
export const isNpmInstall = (how: How) => /^npm(\.cmd)?$/i.test(basename(how.program)) && how.args[0] === "install";

/// After an npm install that left `kind`'s command off the station's PATH: the command as npm put it in its global
/// prefix's bin, linked beside that npm (on PATH: it was found there). So with a Node unpacked somewhere and only its
/// node and npm linked into ~/.local/bin, whose global bin PATH does not have. Whether it was linked.
export async function linkBesideNpm(kind: Kind, how: How, env: Env): Promise<boolean> {
  if (!isNpmInstall(how) || how.args.includes("--prefix")) return false;
  const [ok, , out] = await runBoth(how.program, ["prefix", "-g"], env, 20_000, () => {}, "en");
  const prefix = out.trim().split("\n").at(-1)?.trim();
  if (!ok || !prefix) return false;
  const found = await platform.findCommandSoon(kindCommand(kind), { ...env, PATH: join(prefix, "bin") });
  return found !== null && (await platform.linkCommand(found.onPath, dirname(how.program)));
}

/// A command that did not end in time.
export class NotFinished extends Error {}

/// Runs a command to its end: whether it succeeded, and what it said (stdout and stderr), each line told as it is said.
/// Out of any repository (npm and claude look around them) and in its own process group (npm's children end with it
/// when it runs too long). The environment is exactly `env`.
/// Its exit code too (none for a signal), unsigned as Windows has it (winget's 0x8A15002B, not negative).
export function runLines(program: string, args: string[], env: Env, timeoutMs: number, onLine: (line: string) => void = () => {}, lang: Lang = "zh"): Promise<[boolean, string, number | null]> {
  return runBoth(program, args, env, timeoutMs, onLine, lang).then(([ok, said, , , code]) => [ok, said, code === null ? null : code >>> 0]);
}

/// Runs a command to its end as `runLines` does; what it said as `run` has it: stdout, then stderr.
export function run(program: string, args: string[], env: Env, timeoutMs: number, lang: Lang = "zh"): Promise<[boolean, string]> {
  return runBoth(program, args, env, timeoutMs, () => {}, lang).then(([ok, , out, err]) => [ok, out + err]);
}

async function runBoth(program: string, args: string[], env: Env, timeoutMs: number, onLine: (line: string) => void, lang: Lang): Promise<[boolean, string, string, string, number | null]> {
  env = await withShellCommand(program, env);
  return new Promise((resolve, reject) => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
    // On Windows under `stillfail-runner --job`: what npm starts ends with it, and a .cmd (npm's) is run through cmd,
    // escaped, by the runner.
    const child = startCommand(program, args, { env: clean, cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    const whole = ["", ""];
    const take = (stream: NodeJS.ReadableStream, which: 0 | 1) => {
      let carry = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        whole[which] += chunk;
        carry += chunk;
        for (let at = carry.indexOf("\n"); at >= 0; at = carry.indexOf("\n")) {
          const line = carry.slice(0, at);
          carry = carry.slice(at + 1);
          onLine(line);
          said += `${line}\n`;
        }
      });
      return new Promise<void>((done) =>
        stream.on("end", () => {
          if (carry !== "") {
            onLine(carry);
            said += `${carry}\n`;
          }
          done();
        }),
      );
    };
    const timer = wall.after(timeoutMs, () => {
      endCommand(child, "SIGKILL");
      reject(new NotFinished(tr(lang, "station.updates.notFinished", { program })));
    });
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    child.on("error", (e) => {
      timer();
      reject(e);
    });
    child.on("close", (code) => {
      timer();
      void ends.then(() => resolve([code === 0, said, whole[0]!, whole[1]!, code]));
    });
    const ends = Promise.all([child.stdout ? take(child.stdout, 0) : undefined, child.stderr ? take(child.stderr, 1) : undefined]);
  });
}
