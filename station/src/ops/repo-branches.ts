// Daily local branch cleanup for shared clones in `<data>/repos` and 30-day bundle retention in `<data>/repo-bundles`.
// Reclaims branches that are already on a remote, upstream-applied (cherry / merge-tree), process-file-only, or stale
// unpushed (> 14 days, archived into a verified git bundle before deletion). Used both by `Upkeep` (once per day) and
// by `relieveRepos` (unthrottled on candidate clones before checking whether any unpushed branches remain).
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve as absolute } from "node:path";
import { startEnv } from "./agent-env.ts";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";
import { endCommand, startCommand } from "./processes.ts";
import { platform } from "../platform/index.ts";
import { clean, inside } from "./paths.ts";
import { yieldLoop } from "./walk.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/// How often `Upkeep` cleans local branches in shared clones (once per day; also runs on the first round after startup).
export const REPO_BRANCHES_EVERY_MS = DAY;
/// Minimum age since a branch was last touched before it may be pruned (24h, protecting freshly created branches
/// before a session attaches a worktree).
export const BRANCH_MIN_AGE_MS = DAY;
/// Age threshold for archiving and deleting stale unpushed branches without a same-named remote branch (14 days).
export const STALE_BRANCH_MS = 14 * DAY;
/// Retention window for git bundles created from pruned stale unpushed branches (30 days).
export const REPO_BUNDLE_MS = 30 * DAY;
/// Max local branches processed per shared clone per cleanup round; remaining branches continue the next day.
export const REPO_BRANCHES_MAX_PER_REPO = 500;
/// Short deadline for local read-only / ref-update git checks during branch cleanup and low-disk clone reclamation.
export const REPO_GIT_TIMEOUT_MS = 15_000;
/// Deadline for the station's own `git gc --auto` in a shared clone (30 minutes: a first repack of a large clone
/// with many worktrees on a small machine takes minutes; one stopped at the deadline is done again the next round).
export const REPO_GC_TIMEOUT_MS = 30 * 60_000;
/// Maximum discovery depth under `<data>/repos` (covers `<repo>`, `<org>/<repo>`, `<host>/<org>/<repo>`, `<a/b/c/repo>`).
export const MAX_REPO_DISCOVERY_DEPTH = 4;
/// Hard directory-entry budget for `<data>/repos` BFS discovery.
export const MAX_REPO_DISCOVERY_ENTRIES = 4096;

export type DiscoveredClone = {
  /// POSIX-slash relative path under `<data>/repos` (e.g. `"monoid"` or `"AFK-surf/monoid"`).
  name: string;
  /// Resolved `realpath` of the clone directory (strictly inside `realpath(data)`).
  path: string;
  /// Unresolved path joined onto `<data>/repos`.
  rawPath: string;
};

/// Encodes a POSIX relative clone name into a collision-free single-segment directory key under `<data>/repo-bundles/`:
/// - Legacy single-segment names (`!startsWith(".")`, `!includes("/")`, `!includes("\\")`, `<= 200B`)
///   are preserved verbatim (e.g. `"monoid"` -> `"monoid"`, literal `"a%2Fb"` -> `"a%2Fb"`).
/// - Multi-segment, dot-prefixed, or overlong names encode into reserved `".r-" + <ascii_slug_max_120B> + "~" + <sha256_16>`,
///   which legacy `repos/*` discovery never accepted (since dot-prefixed entries are always skipped).
export function repoBundleKey(repoName: string): string {
  const raw = Buffer.from(repoName, "utf8");
  if (
    raw.length > 0 &&
    raw.length <= 200 &&
    !repoName.startsWith(".") &&
    !repoName.includes("/") &&
    !repoName.includes("\\")
  ) {
    return repoName;
  }
  const slugChars: string[] = [];
  const limit = Math.min(raw.length, 120);
  for (let i = 0; i < limit; i++) {
    const b = raw[i]!;
    if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x2e || b === 0x5f || b === 0x2d) {
      slugChars.push(String.fromCharCode(b));
    } else if (b === 0x2f || b === 0x5c) {
      slugChars.push("_");
    } else {
      slugChars.push("-");
    }
  }
  const hash16 = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `.r-${slugChars.join("")}~${hash16}`;
}

/// Deterministic sorted BFS discovery of shared git clones under `<data>/repos` up to depth 4:
/// - rejects a symlinked `<data>/repos` root and constrains all children strictly inside `realpath(<data>/repos)`;
/// - skips dot-entries (`.cloning-*`), symlinks, non-directories, and cross-filesystem mounts;
/// - emits directories whose `.git` child is a real directory (`!isSymbolicLink`) and stops descending;
/// - skips worktree/submodule directories (`.git` file/symlink) and bare repos (`HEAD` file + `objects` dir)
///   and stops descending.
export async function listSharedClones(data: string): Promise<DiscoveredClone[]> {
  const rawRepos = clean(join(data, "repos"));
  const rawRootSt = await lstat(rawRepos).catch(() => null);
  if (rawRootSt === null || !rawRootSt.isDirectory() || rawRootSt.isSymbolicLink()) return [];
  const realData = await realpath(data).catch(() => null);
  if (realData === null) return [];
  const realRepos = await realpath(rawRepos).catch(() => null);
  if (realRepos === null || !inside(realRepos, realData)) return [];
  const rootSt = await lstat(realRepos).catch(() => null);
  if (rootSt === null || !rootSt.isDirectory() || rootSt.isSymbolicLink()) return [];
  const rootDev = Number(rootSt.dev);

  const out: DiscoveredClone[] = [];
  const queue: { rel: string; realDir: string; rawDir: string; depth: number }[] = [
    { rel: "", realDir: realRepos, rawDir: rawRepos, depth: 0 },
  ];
  let qi = 0;
  let visited = 0;

  while (qi < queue.length && visited < MAX_REPO_DISCOVERY_ENTRIES) {
    const cur = queue[qi++]!;
    const entries = (await readdir(cur.realDir).catch(() => [] as string[])).sort();
    for (const entry of entries) {
      if (visited >= MAX_REPO_DISCOVERY_ENTRIES) break;
      visited++;
      if (entry === "" || entry.startsWith(".")) continue;
      const childRealCand = join(cur.realDir, entry);
      const childRaw = join(cur.rawDir, entry);
      const st = await lstat(childRealCand).catch(() => null);
      if (st === null || !st.isDirectory() || st.isSymbolicLink() || Number(st.dev) !== rootDev) continue;
      const realChild = await realpath(childRealCand).catch(() => null);
      if (realChild === null || !inside(realChild, realRepos)) continue;

      const childRel = cur.rel === "" ? entry : `${cur.rel}/${entry}`;
      const gitSt = await lstat(join(realChild, ".git")).catch(() => null);
      if (gitSt !== null) {
        if (gitSt.isDirectory() && !gitSt.isSymbolicLink()) {
          out.push({ name: childRel, path: realChild, rawPath: childRaw });
        }
        continue;
      }

      const [headSt, objSt] = await Promise.all([
        lstat(join(realChild, "HEAD")).catch(() => null),
        lstat(join(realChild, "objects")).catch(() => null),
      ]);
      if (headSt?.isFile() && !headSt.isSymbolicLink() && objSt?.isDirectory() && !objSt.isSymbolicLink()) {
        continue;
      }

      if (cur.depth + 1 < MAX_REPO_DISCOVERY_DEPTH) {
        queue.push({ rel: childRel, realDir: realChild, rawDir: childRaw, depth: cur.depth + 1 });
      }
    }
  }
  return out;
}
/// git's own thresholds, given only to the station's gc (`gc.auto=0` in the clone turns them off for everyone else).
const GC_LOOSE_MOST = 6700;
const GC_PACKS_MOST = 50;
/// Written into every shared clone's config when it is cloned (given after `clone`), as `keepSharedClonePacks` keeps
/// it: no gc or maintenance started by git on its own, none detached, and no reachability bitmaps (partial clones with
/// `core.bare=true` lack full non-promisor object closure, so bitmap writing fails every repack and leaks temp packs).
export const SHARED_REPO_CLONE_CONFIG_ARGS = ["--config", "maintenance.auto=false", "--config", "gc.auto=0", "--config", "gc.autoDetach=false", "--config", "repack.writeBitmaps=false"] as const;
const SHARED_REPO_CONFIG = [["maintenance.auto", "false"], ["gc.auto", "0"], ["gc.autoDetach", "false"], ["repack.writeBitmaps", "false"]] as const;
/// `.tmp-<pid>-pack-*` (pack-objects) and `tmp_*` (index-pack's `tmp_pack_`, `tmp_idx_`, `tmp_rev_`, `tmp_mtimes_`,
/// `tmp_bitmap_`) files a repack or fetch killed midway leaves in `objects/pack`.
const TEMP_PACK_RE = /^(\.tmp-\d+-pack|tmp_)/;
/// Prefix given by `removePack` to quarantined pack files (`.sf-stale-pack-<base>.*`) before unlinking, so daily
/// cleanup can reclaim any quarantined files left by a partial unlink or crash without touching Git's `pack-*.*` space.
const STALE_PACK_PREFIX = ".sf-stale-pack-";

/// Process-file paths created by agents rather than project deliverables (per requester:
/// 「agent自己的历史报告/临时记录/交接账本之类的」). Never includes `.claude`, `.codex`, `docs/`, etc.
export const PROCESS_DIR_SEGMENTS: ReadonlySet<string> = new Set([".agent", "scratch", "scratchpad", "tmp", ".tmp"]);
export const PROCESS_FILE_RE =
  /^(HANDOFF|HANDOVER|LEDGER|NOTES?|REPORT|PLAN|TODO|PROGRESS|STATUS|SUMMARY|JOURNAL|WORKLOG)[-_.A-Za-z0-9]*\.(md|txt|log|json)$/i;

/// Whether a repository-relative path is a temporary/process artifact rather than substantive project content.
export function isProcessFile(relPath: string): boolean {
  const parts = relPath.split(/[/\\]+/).filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) return false;
  for (const seg of parts) {
    if (PROCESS_DIR_SEGMENTS.has(seg)) return true;
  }
  const base = parts[parts.length - 1]!;
  if (base.toLowerCase().endsWith(".log")) return true;
  return PROCESS_FILE_RE.test(base);
}

export type RepoGitResult = { ok: boolean; stdout: string; stderr?: string; code?: number | null; stdoutTruncated?: boolean };
export type RepoGitRun = (dir: string, args: string[], timeoutMs?: number, background?: boolean, input?: string) => Promise<RepoGitResult>;

/// How long git is given to end on SIGTERM past its deadline (removing its temporary packs) before SIGKILL.
const REPO_GIT_TERM_GRACE_MS = 10_000;
const REPO_GIT_STDOUT_MAX = 512 * 1024;
const REPO_GIT_STDERR_MAX = 4096;
const REPO_GIT_ERR_SUMMARY_MAX = 240;

function summarizeGitError(stderr?: string): string {
  if (!stderr) return "";
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return "";
  const keyLines = lines.filter((l) => /^(?:fatal|error):/i.test(l));
  const picked = keyLines.length > 0 ? keyLines.join("; ") : lines[lines.length - 1]!;
  const cleanText = picked.replace(/[^\s'"`()\[\]{}<>,;]*[/\\][^\s'"`()\[\]{}<>,;:]*/g, "<path>").replace(/\s+/g, " ").trim();
  return cleanText.length <= REPO_GIT_ERR_SUMMARY_MAX ? cleanText : `${cleanText.slice(0, REPO_GIT_ERR_SUMMARY_MAX - 3)}...`;
}

/// Git upkeep is capped at `dir` so a broken shared clone cannot fall through to its enclosing repository.
export const runRepoGit: RepoGitRun = (dir, args, timeoutMs = REPO_GIT_TIMEOUT_MS, background = false, input) =>
  runGit(dir, args, timeoutMs, background, input, false);

/// Read-only attachment checks may discover enclosing repositories. Ignore inherited Git overrides.
export function runUploadGit(dir: string, args: string[], timeoutMs: number): Promise<RepoGitResult> {
  return runGit(dir, args, timeoutMs, false, undefined, true);
}

function runGit(dir: string, args: string[], timeoutMs: number, background: boolean, input: string | undefined, uploadLookup: boolean): Promise<RepoGitResult> {
  return new Promise((resolve) => {
    const env = startEnv();
    if (uploadLookup) {
      for (const name of Object.keys(env)) {
        if (name.toUpperCase().startsWith("GIT_")) delete env[name];
      }
      env.LC_ALL = "C";
      env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
    } else {
      env.GIT_CEILING_DIRECTORIES = dirname(absolute(dir));
    }
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_SSH_COMMAND = "ssh -oBatchMode=yes -oStrictHostKeyChecking=accept-new";
    const [program, argv] = background ? platform.backgrounded("git", ["-C", dir, ...args]) : ["git", ["-C", dir, ...args]];
    const child = startCommand(program, argv, { env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== undefined) {
      // (a git that ends before reading it all: its exit says how it went)
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }
    let stdout = "";
    let stdoutTruncated = false;
    let stderr = "";
    let late = false;
    let kill: (() => void) | undefined;
    // timer: a deadline to a process (local git check / bundle / gc given timeoutMs at most)
    const stop = wall.after(timeoutMs, () => {
      late = true;
      endCommand(child, "SIGTERM");
      // timer: a deadline to a process (what git has not ended in its grace after SIGTERM)
      kill = wall.after(REPO_GIT_TERM_GRACE_MS, () => endCommand(child, "SIGKILL"));
    });
    const done = (ok: boolean, code: number | null) => {
      stop();
      kill?.();
      resolve(stdoutTruncated ? { ok, stdout, stderr, code, stdoutTruncated: true } : { ok, stdout, stderr, code });
    };
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    child.on("error", () => done(false, null));
    child.on("close", (code) => done(!late && code === 0, late ? null : code));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      const remaining = REPO_GIT_STDOUT_MAX - stdout.length;
      if (remaining <= 0) {
        stdoutTruncated = true;
      } else if (d.length > remaining) {
        stdout += d.slice(0, remaining);
        stdoutTruncated = true;
      } else {
        stdout += d;
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < REPO_GIT_STDERR_MAX) stderr += d.slice(0, REPO_GIT_STDERR_MAX - stderr.length);
    });
  });
}

export type RepoBranchCleanupSummary = {
  repo: string;
  deletedRemote: number;
  deletedCherry: number;
  deletedMerged: number;
  deletedProcessOnly: number;
  deletedStaleBundled: number;
  bundlePath: string | null;
};

function utcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/:/g, "-").replace(/\.\d{3}Z$/, "Z");
}

async function uniqueBundleBase(dir: string, ms: number): Promise<string> {
  const base = utcStamp(ms);
  for (let i = 0; i < 100; i++) {
    const stem = i === 0 ? base : `${base}-${i}`;
    const bundle = join(dir, `${stem}.bundle`);
    const txt = join(dir, `${stem}.txt`);
    const [bSt, tSt] = await Promise.all([lstat(bundle).catch(() => null), lstat(txt).catch(() => null)]);
    if (bSt === null && tSt === null) return stem;
  }
  return `${base}-${wall.now()}`;
}

async function branchLastChangedMs(repoPath: string, ref: string, git: RepoGitRun): Promise<number> {
  // Check `git reflog exists` first (`git reflog show` falls back to commit date when no reflog exists),
  // and use `--date=unix --format=%gd` (`<name>@{<unix>}`) because `%ct` prints the commit's committer date,
  // not the reflog entry timestamp when the branch ref was created/updated.
  const hasReflog = await git(repoPath, ["reflog", "exists", ref]);
  if (hasReflog.ok) {
    const reflog = await git(repoPath, ["reflog", "show", "-1", "--date=unix", "--format=%gd", ref]);
    if (reflog.ok) {
      const m = /@\{(\d+)\}/.exec(reflog.stdout);
      if (m) {
        const sec = Number.parseInt(m[1]!, 10);
        if (Number.isFinite(sec) && sec > 0) return sec * 1000;
      }
    }
  }
  const refPath = join(repoPath, ".git", ...ref.split("/"));
  const st = await stat(refPath).catch(() => null);
  if (st !== null) return st.mtimeMs;
  // Packed ref with no reflog: treat as old enough.
  return 0;
}

/// Cleans eligible local branches in one shared clone `repoPath` under `<data>/repos/<repoName>`.
/// Returns `null` if git enumeration fails (fail closed: nothing deleted).
export async function pruneRepoBranchesIn(
  data: string,
  repoName: string,
  repoPath: string,
  now: number,
  options?: { git?: RepoGitRun; maxBranches?: number; minAgeMs?: number; staleMs?: number },
): Promise<RepoBranchCleanupSummary | null> {
  const git = options?.git ?? runRepoGit;
  const maxBranches = options?.maxBranches ?? REPO_BRANCHES_MAX_PER_REPO;
  const minAgeMs = options?.minAgeMs ?? BRANCH_MIN_AGE_MS;
  const staleMs = options?.staleMs ?? STALE_BRANCH_MS;

  // 2. Protected branches: every branch checked out by any registered worktree (including missing/locked) + main HEAD.
  const wtRes = await git(repoPath, ["worktree", "list", "--porcelain"]);
  if (!wtRes.ok) return null;
  const protectedRefs = new Set<string>();
  for (const line of wtRes.stdout.split(/\r?\n/)) {
    if (line.startsWith("branch refs/heads/")) {
      protectedRefs.add(line.slice("branch ".length).trim());
    }
  }
  const headRes = await git(repoPath, ["symbolic-ref", "-q", "HEAD"]);
  if (headRes.ok) {
    const headRef = headRes.stdout.trim();
    if (headRef.startsWith("refs/heads/")) protectedRefs.add(headRef);
  }

  // Enumerate local branches with tip sha and committer unix timestamp.
  const refsRes = await git(repoPath, ["for-each-ref", "--format=%(refname)\t%(objectname)\t%(committerdate:unix)", "refs/heads"]);
  if (!refsRes.ok) return null;
  const branches: { ref: string; shortName: string; sha: string; commitMs: number }[] = [];
  for (const line of refsRes.stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const [ref, sha, secStr] = line.split("\t");
    if (!ref || !sha || !ref.startsWith("refs/heads/")) continue;
    const sec = Number.parseInt(secStr ?? "", 10);
    branches.push({
      ref,
      shortName: ref.slice("refs/heads/".length),
      sha,
      commitMs: Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0,
    });
  }

  // Enumerate remote branch names once for step 7 (fail closed if listing fails).
  const remoteRefsRes = await git(repoPath, ["for-each-ref", "--format=%(refname)", "refs/remotes"]);
  const remoteListOk = remoteRefsRes.ok;
  const remoteBranchNames = new Set<string>();
  if (remoteListOk) {
    for (const line of remoteRefsRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith("refs/remotes/")) continue;
      const rest = line.slice("refs/remotes/".length);
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const name = rest.slice(slash + 1);
      if (name !== "" && name !== "HEAD") remoteBranchNames.add(name);
    }
  }

  // 4. Default branch: refs/remotes/origin/HEAD, else origin/main, else origin/master.
  let defaultBranch: string | null = null;
  const symOrigin = await git(repoPath, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (symOrigin.ok && symOrigin.stdout.trim() !== "") {
    defaultBranch = symOrigin.stdout.trim();
  } else if ((await git(repoPath, ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"])).ok) {
    defaultBranch = "origin/main";
  } else if ((await git(repoPath, ["rev-parse", "--verify", "-q", "refs/remotes/origin/master"])).ok) {
    defaultBranch = "origin/master";
  }
  let defaultTree: string | null = null;
  if (defaultBranch !== null) {
    const treeRes = await git(repoPath, ["rev-parse", "-q", `${defaultBranch}^{tree}`]);
    if (treeRes.ok && treeRes.stdout.trim() !== "") defaultTree = treeRes.stdout.trim();
  }

  const summary: RepoBranchCleanupSummary = {
    repo: repoName,
    deletedRemote: 0,
    deletedCherry: 0,
    deletedMerged: 0,
    deletedProcessOnly: 0,
    deletedStaleBundled: 0,
    bundlePath: null,
  };

  const staleBatch: { ref: string; shortName: string; sha: string }[] = [];
  let processed = 0;

  for (const b of branches) {
    if (processed >= maxBranches) break;
    if (protectedRefs.has(b.ref)) continue;
    processed++;

    // 3. Too fresh (< 24h) -> skip.
    const lastChanged = await branchLastChangedMs(repoPath, b.ref, git);
    if (now - lastChanged < minAgeMs) continue;

    // 5a. Tip already on a remote.
    const onRemote = await git(repoPath, ["rev-list", "--count", "-n", "1", b.ref, "--not", "--remotes"]);
    if (onRemote.ok && onRemote.stdout.trim() === "0") {
      if ((await git(repoPath, ["update-ref", "-d", b.ref, b.sha])).ok) summary.deletedRemote++;
      continue;
    }

    // 5b-d require a known default branch.
    if (defaultBranch !== null) {
      // 5b. Patch already upstream (no '+' lines from git cherry).
      const cherry = await git(repoPath, ["cherry", defaultBranch, b.ref]);
      if (cherry.ok) {
        const hasUnapplied = cherry.stdout.split(/\r?\n/).some((l) => l.startsWith("+"));
        if (!hasUnapplied) {
          if ((await git(repoPath, ["update-ref", "-d", b.ref, b.sha])).ok) summary.deletedCherry++;
          continue;
        }
      }

      // 5c. Merge-tree produces identical tree to default branch.
      if (defaultTree !== null) {
        const mergeTree = await git(repoPath, ["merge-tree", "--write-tree", defaultBranch, b.ref]);
        if (mergeTree.ok && (mergeTree.stdout.split(/\r?\n/)[0]?.trim() ?? "") === defaultTree) {
          if ((await git(repoPath, ["update-ref", "-d", b.ref, b.sha])).ok) summary.deletedMerged++;
          continue;
        }
      }

      // 5d. Empty diff or only process files since merge-base with default branch.
      const mb = await git(repoPath, ["merge-base", defaultBranch, b.ref]);
      const baseSha = mb.ok ? mb.stdout.trim() : "";
      if (baseSha !== "") {
        const diff = await git(repoPath, ["-c", "core.quotepath=false", "diff", "--name-only", baseSha, b.ref]);
        if (diff.ok) {
          const paths = diff.stdout.split(/\r?\n/).filter((l) => l !== "");
          if (paths.length === 0 || paths.every(isProcessFile)) {
            if ((await git(repoPath, ["update-ref", "-d", b.ref, b.sha])).ok) summary.deletedProcessOnly++;
            continue;
          }
        }
      }
    }

    // 7. Stale unpushed branch (> 14 days, no same-named remote branch) -> archive into bundle before deleting.
    if (remoteListOk && !remoteBranchNames.has(b.shortName) && b.commitMs > 0 && now - b.commitMs >= staleMs) {
      staleBatch.push({ ref: b.ref, shortName: b.shortName, sha: b.sha });
    }
  }

  // Create & verify one bundle per clone per round for all stale unpushed branches; delete only if create + verify + txt succeed.
  if (staleBatch.length > 0) {
    const bKey = repoBundleKey(repoName);
    const bundleDir = join(data, "repo-bundles", bKey);
    let bundleFile = "";
    let manifestFile = "";
    try {
      await mkdir(bundleDir, { recursive: true });
      const stem = await uniqueBundleBase(bundleDir, now);
      bundleFile = join(bundleDir, `${stem}.bundle`);
      manifestFile = join(bundleDir, `${stem}.txt`);
      const createRes = await git(repoPath, ["bundle", "create", bundleFile, ...staleBatch.map((b) => b.ref), "--not", "--remotes"]);
      if (!createRes.ok) {
        log.warn("upkeep", "creating git bundle for stale branches failed; keeping branches", { repo: repoName, count: staleBatch.length });
        await rm(bundleFile, { force: true }).catch(() => undefined);
      } else {
        const verifyRes = await git(repoPath, ["bundle", "verify", bundleFile]);
        if (!verifyRes.ok) {
          log.warn("upkeep", "verifying git bundle for stale branches failed; keeping branches", { repo: repoName, bundle: bundleFile });
          await rm(bundleFile, { force: true }).catch(() => undefined);
        } else {
          const lines = [
            ...(bKey !== repoName ? [`# Clone: ${repoName}`] : []),
            ...staleBatch.map((b) => `${b.shortName} ${b.sha}`),
            `# Restore: git fetch ${bundleFile} 'refs/heads/*:refs/heads/*'`,
          ];
          await writeFile(manifestFile, `${lines.join("\n")}\n`, "utf8");
          summary.bundlePath = bundleFile;
          for (const b of staleBatch) {
            if ((await git(repoPath, ["update-ref", "-d", b.ref, b.sha])).ok) summary.deletedStaleBundled++;
          }
        }
      }
    } catch (error) {
      log.warn("upkeep", "archiving stale branches into bundle failed; keeping branches", { repo: repoName, error: (error as Error).message });
      if (bundleFile !== "") await rm(bundleFile, { force: true }).catch(() => undefined);
      if (manifestFile !== "") await rm(manifestFile, { force: true }).catch(() => undefined);
    }
  }

  const totalDeleted =
    summary.deletedRemote +
    summary.deletedCherry +
    summary.deletedMerged +
    summary.deletedProcessOnly +
    summary.deletedStaleBundled;

  // 8. One info log per clone summarizing counts and bundle path (the clone's gc is `keepSharedClonePacks`, each `Upkeep` round).
  if (totalDeleted > 0) {
    log.info("upkeep", "cleaned local branches in shared clone", {
      repo: repoName,
      remote: summary.deletedRemote,
      cherry: summary.deletedCherry,
      merged: summary.deletedMerged,
      processOnly: summary.deletedProcessOnly,
      staleBundled: summary.deletedStaleBundled,
      bundle: summary.bundlePath ?? "",
    });
  }

  return summary;
}

/// Cleans local branches across all shared clones in `<data>/repos` (up to depth 4, skipping symlinks,
/// dotfiles / `.cloning-*`, and whenever a clone is in progress). Yields between clones.
export async function pruneAllRepoBranches(
  data: string,
  now: number,
  options?: {
    clonesActive?: () => boolean;
    pruneWorktrees?: (data: string) => Promise<unknown>;
    git?: RepoGitRun;
    maxBranches?: number;
    minAgeMs?: number;
    staleMs?: number;
  },
): Promise<RepoBranchCleanupSummary[]> {
  if (options?.clonesActive?.()) return [];
  const clones = await listSharedClones(data);
  if (clones.length === 0) return [];

  if (options?.pruneWorktrees) await options.pruneWorktrees(data);

  const results: RepoBranchCleanupSummary[] = [];
  for (const clone of clones) {
    if (options?.clonesActive?.()) break;
    const summary = await pruneRepoBranchesIn(data, clone.name, clone.path, now, options);
    if (summary !== null) results.push(summary);
    await yieldLoop();
  }
  return results;
}

async function ensureSharedCloneConfigAndTempPacks(
  repoName: string,
  repoPath: string,
  daily: boolean,
  git: RepoGitRun,
  now: number,
): Promise<void> {
  for (const [key, value] of SHARED_REPO_CONFIG) {
    const has = await git(repoPath, ["config", "--local", "--get-all", key]);
    const lines = has.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    if (has.ok && lines.length === 1 && lines[0] === value) continue;
    if (!(await git(repoPath, ["config", "--local", "--replace-all", key, value])).ok) {
      log.warn("upkeep", "could not turn off git's automatic maintenance in shared clone", { repo: repoName, key });
    }
  }
  if (daily) {
    const gone = await pruneStaleTempPacksIn(repoPath, now);
    if (gone.length > 0) log.info("upkeep", "removed stale temporary packs in shared clone", { repo: repoName, count: gone.length });
  }
}

/// The memory a repack the station runs may take, given on its command line: `pack-objects` maps every pack it reads,
/// and one of a clone of 2,474 packs and 57k loose objects went past 2 GB within a minute without these (0.7 GB with them).
export const REPACK_MEMORY_ARGS = ["-c", "pack.threads=1", "-c", "pack.windowMemory=64m", "-c", "core.packedGitWindowSize=16m", "-c", "core.packedGitLimit=256m", "-c", "core.deltaBaseCacheLimit=32m", "-c", "repack.writeBitmaps=false"] as const;
/// A clone failing its maintenance this many times in a row is told as an error, then once a day at most.
export const REPO_GC_FAILURES_TOLD = 3;

/// A shared clone whose maintenance keeps failing, kept in `upkeep-state.json` across restarts (`repoGcFailures`, by
/// clone path): how many times in a row, since when, the last error, and when it was last told as an error.
export type RepoGcFailure = { count: number; firstAt: number; error: string; errorAt: number | null };

/// Loose objects as git's `gc --auto` estimates them: those in `objects/17`, times 256 (SHA-1: 38 hex, SHA-256: 62 hex).
async function looseEstimated(repoPath: string): Promise<number> {
  const names = await readdir(join(repoPath, ".git", "objects", "17")).catch(() => [] as string[]);
  return names.filter((n) => /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(n)).length * 256;
}

function isConfigLookupError(got: { ok: boolean; stderr?: string; code?: number | null; stdoutTruncated?: boolean }): boolean {
  if (got.stdoutTruncated) return true;
  if (got.ok) return false;
  if ((got.stderr ?? "").trim() !== "") return true;
  return got.code !== undefined && got.code !== 1;
}

/// A partial clone (a promisor remote) lacks objects on purpose: only the roll-up is run on it.
/// Fails closed (returns true) on any config lookup/parse error so a partial clone is never sent to plain `git gc`.
async function isPartialClone(repoPath: string, git: RepoGitRun): Promise<boolean> {
  const promisor = await git(repoPath, ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"]);
  if (isConfigLookupError(promisor)) return true;
  if (promisor.ok) {
    for (const raw of promisor.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "") continue;
      const sp = line.lastIndexOf(" ");
      const value = (sp >= 0 ? line.slice(sp + 1) : "").trim().toLowerCase();
      if (value === "true") return true;
    }
  }
  const ext = await git(repoPath, ["config", "--get-regexp", "^extensions\\.partialclone$"]);
  if (isConfigLookupError(ext)) return true;
  if (ext.ok) {
    for (const raw of ext.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "") continue;
      const sp = line.indexOf(" ");
      if (sp > 0 && line.slice(sp + 1).trim() !== "") return true;
    }
  }
  const filter = await git(repoPath, ["config", "--get-regexp", "^remote\\..*\\.partialclonefilter$"]);
  if (isConfigLookupError(filter)) return true;
  if (filter.ok) {
    for (const raw of filter.stdout.split(/\r?\n/)) {
      if (raw.trim() !== "") return true;
    }
  }
  return false;
}

/// The first git whose `pack-objects` takes `--stdin-packs`, which the roll-up needs.
const STDIN_PACKS_GIT = "2.32";
/// What a pack is made of on disk, its index first: git no longer reads a pack once its index is gone.
const PACK_EXTS = [".idx", ".pack", ".rev", ".bitmap", ".promisor", ".mtimes"] as const;

/// The packs a roll-up may take, read once as it starts (a pack a fetch or a lazy fetch adds meanwhile is not touched):
/// those with both `.pack` and `.idx`, no `.keep` and not cruft (`.mtimes`), promisor ones (`.promisor`) apart.
async function packsToRollUp(packDir: string): Promise<{ promisor: string[]; other: string[] }> {
  const names = new Set(await readdir(packDir).catch(() => [] as string[]));
  const promisor: string[] = [];
  const other: string[] = [];
  for (const name of [...names].sort()) {
    const m = /^(pack-[0-9a-f]+)\.pack$/.exec(name);
    if (m === null) continue;
    const base = m[1]!;
    if (!names.has(`${base}.idx`) || names.has(`${base}.keep`) || names.has(`${base}.mtimes`)) continue;
    (names.has(`${base}.promisor`) ? promisor : other).push(base);
  }
  return { promisor, other };
}

/// Whether the clone holds any loose object.
async function hasLoose(repoPath: string): Promise<boolean> {
  const objects = join(repoPath, ".git", "objects");
  for (const dir of await readdir(objects).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{2}$/.test(dir)) continue;
    if ((await readdir(join(objects, dir)).catch(() => [] as string[])).some((n) => /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(n))) return true;
  }
  return false;
}

const nonEmptyFile = (path: string) => stat(path).then((st) => st.isFile() && st.size > 0, () => false);

/// Removes a pack a roll-up has in another, as git's `repack -d` does (builtin/repack.c `remove_redundant_pack`): a
/// multi-pack-index naming it goes first (midx.c `clear_midx_file`: the index, its `.bitmap` and `.rev`, an incremental
/// chain). Not reading which packs one names, the station removes it whenever it removes a pack: git reads the packs
/// without it. Its `.idx`, `.pack`, and any present sidecars are atomically renamed into `.sf-stale-pack-<base>.*`
/// quarantine before unlinking: if `.idx` cannot be renamed, the pack stays whole (`"kept"`); if `.pack` cannot be
/// renamed, `.idx` is immediately rolled back (`"kept"` if rollback succeeds, `"partial"` otherwise); if unlinking any
/// quarantined file fails, it stays under `.sf-stale-pack-*` for daily cleanup (`"partial"`).
async function removePack(
  packDir: string,
  base: string,
  remove: (path: string) => Promise<boolean>,
  renameFile: (from: string, to: string) => Promise<boolean> = renamePath,
): Promise<"removed" | "kept" | "partial"> {
  for (const name of await readdir(packDir).catch(() => [] as string[])) {
    if (name === "multi-pack-index" || /^multi-pack-index-[0-9a-f]+\.(bitmap|rev)$/.test(name)) await remove(join(packDir, name));
    if (name === "multi-pack-index.d") await rm(join(packDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
  const idxPath = join(packDir, `${base}.idx`);
  const staleIdx = join(packDir, `${STALE_PACK_PREFIX}${base}.idx`);
  if (!(await renameFile(idxPath, staleIdx))) return "kept";
  const packPath = join(packDir, `${base}.pack`);
  const stalePack = join(packDir, `${STALE_PACK_PREFIX}${base}.pack`);
  if (!(await renameFile(packPath, stalePack))) {
    return (await renameFile(staleIdx, idxPath)) ? "kept" : "partial";
  }
  const quarantined = [staleIdx, stalePack];
  let all = true;
  for (const ext of PACK_EXTS.slice(2)) {
    const sidePath = join(packDir, base + ext);
    const staleSide = join(packDir, `${STALE_PACK_PREFIX}${base}${ext}`);
    if (await renameFile(sidePath, staleSide)) {
      quarantined.push(staleSide);
    } else if (await lstat(sidePath).then(() => true, (err: NodeJS.ErrnoException) => err?.code !== "ENOENT")) {
      all = false;
      await remove(sidePath);
    }
  }
  for (const q of quarantined) {
    if (!(await remove(q))) all = false;
  }
  return all ? "removed" : "partial";
}

const removeFile = (path: string) => rm(path, { force: true }).then(() => true, () => false);
const renamePath = (from: string, to: string) => rename(from, to).then(() => true, () => false);

/// Rolls a clone's packs up, walking nothing and deleting no object: the promisor packs into one promisor pack, the
/// others with the loose objects into one more (`pack-objects --stdin-packs [--unpacked]`, as git's geometric repack
/// does, which git before 2.53 refuses in a partial clone), then `prune-packed`. In a partial clone git's own gc
/// (`repack --cruft` with `--exclude-promisor-objects`) was seen to delete objects still reached from refs and worktree
/// indexes, then fail on them every round after, so a partial clone gets only this; a whole clone gets it after its gc
/// fails. Every promisor object stays in a promisor pack throughout: a group's packs go only once its new pack and index
/// are written and marked, and never the new one where it bears an old one's name; a step failing removes nothing more.
/// Failed, or the clone still past the pack limit (a pack in use not removed), is told as its gc failing would be.
export async function rollUpPacks(
  repoPath: string,
  git: RepoGitRun,
  timeoutMs: number,
  remove: (path: string) => Promise<boolean> = removeFile,
  readClock: () => number = () => wall.now(),
  renameFile: (from: string, to: string) => Promise<boolean> = renamePath,
): Promise<{ ok: boolean; stderr?: string }> {
  const deadlineMs = readClock() + timeoutMs;
  const remainingMs = () => deadlineMs - readClock();
  const packDir = join(repoPath, ".git", "objects", "pack");
  const taken = await packsToRollUp(packDir);
  const loose = await hasLoose(repoPath);
  let failed: string | null = null;
  const published = new Set<string>();
  for (const [promisor, groupPacks] of [[true, taken.promisor], [false, taken.other]] as const) {
    const packs = promisor ? groupPacks : groupPacks.filter((b) => !published.has(b));
    if (packs.length < 2 && (promisor || !loose)) continue;
    const rem = remainingMs();
    if (rem <= 0) {
      failed = "fatal: roll-up timed out";
      break;
    }
    const made = await git(
      repoPath,
      [...REPACK_MEMORY_ARGS, "pack-objects", "--stdin-packs", ...(promisor ? [] : ["--unpacked"]), "--local", "--delta-base-offset", "--non-empty", "--quiet", join(packDir, "pack")],
      rem,
      true,
      packs.map((b) => `${b}.pack\n`).join(""),
    );
    if (made.stdoutTruncated) {
      failed = "fatal: pack-objects output exceeded capture limit";
      break;
    }
    const names = made.stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    if (!made.ok || names.length === 0 || names.some((n) => !/^[0-9a-f]{40,64}$/.test(n))) {
      const refused = /stdin-packs/.test(made.stderr ?? "") && /unknown option|usage:/.test(made.stderr ?? "");
      failed = refused ? `fatal: pack-objects takes no --stdin-packs: git ${STDIN_PACKS_GIT} or newer is needed` : (made.stderr || "fatal: pack-objects made no pack");
      break;
    }
    const newBases = new Set(names.map((n) => `pack-${n}`));
    let allWhole = true;
    for (const base of newBases) {
      if (!(await nonEmptyFile(join(packDir, `${base}.pack`))) || !(await nonEmptyFile(join(packDir, `${base}.idx`)))) {
        allWhole = false;
        break;
      }
    }
    if (!allWhole) {
      failed = "fatal: pack-objects left no whole pack";
      break;
    }
    if (promisor) {
      let allMarked = true;
      for (const base of newBases) {
        if (!(await writeFile(join(packDir, `${base}.promisor`), "").then(() => true, () => false))) {
          allMarked = false;
          break;
        }
      }
      if (!allMarked) {
        failed = "fatal: could not mark the rolled-up pack a promisor pack";
        break;
      }
    }
    for (const base of newBases) published.add(base);
    for (const old of packs) {
      if (newBases.has(old) || published.has(old)) continue;
      if ((await removePack(packDir, old, remove, renameFile)) === "partial") {
        failed = "fatal: could not remove an old pack";
      }
    }
    if (failed !== null) break;
  }
  if (failed === null) {
    const rem = remainingMs();
    if (rem <= 0) {
      failed = "fatal: roll-up timed out";
    } else {
      const pruned = await git(repoPath, ["prune-packed", "--quiet"], rem, true);
      if (!pruned.ok) failed = pruned.stderr || "fatal: prune-packed failed";
    }
  }
  if (failed === null) {
    const left = await packsCounted(repoPath);
    if (left > GC_PACKS_MOST) failed = `fatal: still ${left} packs after rolling them up`;
  }
  return failed === null ? { ok: true } : { ok: false, stderr: failed };
}

/// Keeps one clone's objects in bounds when past git's limits (`daily`: a whole clone's `gc --auto` checks them
/// itself). A clone whose maintenance failed (`failures`) is tried again only on the daily round; a whole one past the
/// limits is meanwhile kept by the roll-up (`rollUpPacks`). Whether it ran, and whether it succeeded (`failures` updated).
async function keepCloneObjects(
  clone: DiscoveredClone,
  daily: boolean,
  git: RepoGitRun,
  deadlineMs: number,
  readClock: () => number,
  now: number,
  failures: Map<string, RepoGcFailure> | undefined,
): Promise<{ ran: boolean; ok: boolean }> {
  const remainingMs = () => deadlineMs - readClock();
  const packs = await packsCounted(clone.path);
  const loose = await looseEstimated(clone.path);
  const over = packs > GC_PACKS_MOST || loose > GC_LOOSE_MOST;
  const partial = await isPartialClone(clone.path, git);
  const failing = failures?.has(clone.path) ?? false;
  if (!over && (partial || !daily)) return { ran: false, ok: true };
  if (failing && !daily) {
    if (partial || !over) return { ran: false, ok: false };
    const rem = remainingMs();
    if (rem <= 0) return { ran: true, ok: false };
    const kept = await rollUpPacks(clone.path, git, rem, removeFile, readClock);
    return { ran: true, ok: kept.ok };
  }
  let done: { ok: boolean; stderr?: string };
  let what: string;
  if (partial) {
    const rem = remainingMs();
    done = rem <= 0 ? { ok: false, stderr: "fatal: roll-up timed out" } : await rollUpPacks(clone.path, git, rem, removeFile, readClock);
    what = "rolling up the packs failed in shared clone";
  } else {
    const rem = remainingMs();
    if (rem <= 0) {
      done = { ok: false, stderr: "fatal: git gc timed out" };
    } else {
      done = await git(
        clone.path,
        ["-c", `gc.auto=${GC_LOOSE_MOST}`, "-c", `gc.autoPackLimit=${GC_PACKS_MOST}`, "-c", "gc.autoDetach=false", "-c", "maintenance.auto=false", "-c", "repack.writeBitmaps=false", "gc", "--auto", "--quiet"],
        rem,
        true,
      );
    }
    what = "git gc --auto failed in shared clone";
    if (!done.ok) {
      const remAfter = remainingMs();
      if (remAfter > 0) await rollUpPacks(clone.path, git, remAfter, removeFile, readClock);
    }
  }
  if (done.ok) {
    if (failures?.delete(clone.path)) log.info("upkeep", "shared clone maintenance succeeded again", { repo: clone.name });
    return { ran: true, ok: true };
  }
  const error = summarizeGitError(done.stderr);
  const was = failures?.get(clone.path);
  const failure: RepoGcFailure = { count: (was?.count ?? 0) + 1, firstAt: was?.firstAt ?? now, error, errorAt: was?.errorAt ?? null };
  if (failure.count < REPO_GC_FAILURES_TOLD) {
    log.warn("upkeep", what, error ? { repo: clone.name, error } : { repo: clone.name });
  } else if (failure.errorAt === null || now - failure.errorAt >= DAY) {
    failure.errorAt = now;
    log.error("upkeep", "shared clone maintenance keeps failing", {
      repo: clone.name,
      failures: failure.count,
      since: failure.firstAt,
      packs: (await packsCounted(clone.path)),
      loose: (await looseEstimated(clone.path)),
      error,
    });
  }
  failures?.set(clone.path, failure);
  return { ran: true, ok: false };
}

/// `keepSharedClonePacks` for every shared clone in `<data>/repos` (up to depth 4):
/// - Pass 1 configures `SHARED_REPO_CONFIG` and prunes day-old temporary packs across ALL clones first;
/// - Pass 2 keeps each clone's objects in bounds (`keepCloneObjects`) within `roundBudgetMs` (default
///   `REPO_GC_TIMEOUT_MS` = 30m) with a round-robin `cursor` and per-clone `dailyPending` tracking so budget-truncated
///   daily rounds resume without re-running already-finished clones. `failures` (what `Upkeep` keeps in
///   `upkeep-state.json`) drops clones no longer found.
export async function keepAllSharedClonePacks(
  data: string,
  options?: {
    daily?: boolean;
    dailySeedPending?: { value: boolean };
    dailyPending?: Set<string>;
    now?: number;
    failures?: Map<string, RepoGcFailure>;
    clonesActive?: () => boolean;
    git?: RepoGitRun;
    roundBudgetMs?: number;
    cursor?: { index: number };
    elapsedMs?: () => number;
  },
): Promise<boolean> {
  if (options?.daily && options.dailySeedPending) options.dailySeedPending.value = true;
  if (options?.clonesActive?.()) return false;
  const clones = await listSharedClones(data);
  const failures = options?.failures;
  if (failures) {
    const found = new Set(clones.map((c) => c.path));
    for (const path of [...failures.keys()]) if (!found.has(path)) failures.delete(path);
  }
  if (clones.length === 0) {
    if (options?.dailySeedPending) options.dailySeedPending.value = false;
    options?.dailyPending?.clear();
    return true;
  }

  const seedDaily = (options?.daily ?? false) || (options?.dailySeedPending?.value ?? false);
  const dailyPending = options?.dailyPending;
  if (seedDaily) {
    if (dailyPending) {
      for (const c of clones) dailyPending.add(c.path);
    }
    if (options?.dailySeedPending) options.dailySeedPending.value = false;
  }
  const daily = seedDaily;
  const git = options?.git ?? runRepoGit;
  const now = options?.now ?? wall.now();

  // Pass 1: fast config enforcement + daily stale temp pack cleanup across all clones.
  for (const clone of clones) {
    if (options?.clonesActive?.()) return false;
    const cloneDaily = daily || (dailyPending?.has(clone.path) ?? false);
    await ensureSharedCloneConfigAndTempPacks(clone.name, clone.path, cloneDaily, git, now);
    await yieldLoop();
  }

  // Pass 2: each clone's objects, bounded by round wall-clock budget and round-robin cursor.
  const roundBudgetMs = options?.roundBudgetMs ?? REPO_GC_TIMEOUT_MS;
  const readClock = options?.elapsedMs ?? (() => wall.now());
  const startWall = readClock();
  const roundDeadlineMs = startWall + roundBudgetMs;
  const startIdx = options?.cursor ? options.cursor.index % clones.length : 0;
  let gcRanCount = 0;

  for (let offset = 0; offset < clones.length; offset++) {
    if (options?.clonesActive?.()) return false;
    const idx = (startIdx + offset) % clones.length;
    const clone = clones[idx]!;
    const cloneDaily = dailyPending ? dailyPending.has(clone.path) : daily;
    const nowClock = readClock();
    const remainingBudget = roundDeadlineMs - nowClock;
    if (gcRanCount > 0 && remainingBudget <= 0) {
      if (options?.cursor) options.cursor.index = idx;
      return false;
    }
    const cloneDeadlineMs = Math.min(roundDeadlineMs, nowClock + REPO_GC_TIMEOUT_MS);
    const { ran } = await keepCloneObjects(clone, cloneDaily, git, cloneDeadlineMs, readClock, now, failures);
    if (ran) gcRanCount++;
    dailyPending?.delete(clone.path);
    if (options?.cursor) options.cursor.index = (idx + 1) % clones.length;
    await yieldLoop();
  }
  return true;
}

/// The packs of a clone git counts toward `gc.autoPackLimit`: its `pack-*.pack` without a `.keep` (never a
/// temporary pack a killed repack left, which would have the gc run every round).
async function packsCounted(repoPath: string): Promise<number> {
  const names = await readdir(join(repoPath, ".git", "objects", "pack")).catch(() => [] as string[]);
  const kept = new Set(names.filter((n) => n.endsWith(".keep")).map((n) => n.slice(0, -".keep".length)));
  return names.filter((n) => n.startsWith("pack-") && n.endsWith(".pack") && !kept.has(n.slice(0, -".pack".length))).length;
}

/// Removes temporary pack files (`.tmp-<pid>-pack*` / `tmp_*`) and quarantined stale pack files (`.sf-stale-pack-*`
/// left by an interrupted or partially failed `removePack`) in the clone's `.git/objects/pack` untouched for `maxAgeMs`
/// (a day: a repack or fetch still running writes its own every few seconds), never touching any `pack-*.*` file in
/// Git's public namespace and never through a `.git` or `objects` linked outside the clone. The names removed.
export async function pruneStaleTempPacksIn(repoPath: string, now: number, maxAgeMs = DAY): Promise<string[]> {
  const dirSt = await lstat(join(repoPath, ".git", "objects", "pack")).catch(() => null);
  if (dirSt === null || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return [];
  const realRepo = await realpath(repoPath).catch(() => null);
  const packDir = await realpath(join(repoPath, ".git", "objects", "pack")).catch(() => null);
  if (realRepo === null || packDir === null || !inside(packDir, realRepo)) return [];
  const entries = await readdir(packDir).catch(() => [] as string[]);
  const gone: string[] = [];
  for (const name of entries) {
    if (!TEMP_PACK_RE.test(name) && !name.startsWith(STALE_PACK_PREFIX)) continue;
    const full = join(packDir, name);
    const st = await lstat(full).catch(() => null);
    if (st === null || !st.isFile() || st.isSymbolicLink()) continue;
    if (now - st.mtimeMs < maxAgeMs) continue;
    if (await rm(full, { force: true }).then(() => true, () => false)) gone.push(name);
  }
  gone.sort();
  return gone;
}

/// Keeps a shared clone's objects in bounds with maintenance run by the station, and none run by git on its own.
///
/// Every worktree of a shared clone shares its object store, and git starts `git maintenance run --auto --detach` (a
/// detached `gc --auto`) after a commit, fetch, merge or rebase in any of them. Once the clone is past `gc.autoPackLimit`
/// (50 packs; each fetch adds one) every such command starts another full cruft repack, none waiting for the one before:
/// on a 16 GB machine dozens of them (several hundred MB each) swapped it until its station stopped answering. So the
/// clone's own config turns git's automatic maintenance off (`maintenance.auto=false`, `gc.auto=0`, inherited by every
/// worktree), and the station keeps its objects itself (`keepCloneObjects`), in the foreground under a deadline, as
/// background work. Whether that, if it ran, succeeded.
/// A key set more than once (which a plain `git config` refuses to write) is made the one value. `daily` also removes
/// day-old temporary packs (`pruneStaleTempPacksIn`).
export async function keepSharedClonePacks(
  repoName: string,
  repoPath: string,
  daily = true,
  git: RepoGitRun = runRepoGit,
  now: number = wall.now(),
): Promise<boolean> {
  await ensureSharedCloneConfigAndTempPacks(repoName, repoPath, daily, git, now);
  const readClock = () => wall.now();
  return (await keepCloneObjects({ name: repoName, path: repoPath, rawPath: repoPath }, daily, git, readClock() + REPO_GC_TIMEOUT_MS, readClock, now, undefined)).ok;
}

/// Removes `.bundle` and `.txt` files under `<data>/repo-bundles/<clone>` older than `maxAgeMs` (30 days),
/// and removes empty `<clone>` subdirectories via non-recursive `rmdir`.
export async function pruneExpiredRepoBundles(data: string, now: number, maxAgeMs = REPO_BUNDLE_MS): Promise<string[]> {
  const realData = await realpath(data).catch(() => null);
  if (realData === null) return [];
  const bundlesDir = join(realData, "repo-bundles");
  const bundlesSt = await lstat(bundlesDir).catch(() => null);
  if (bundlesSt === null || !bundlesSt.isDirectory() || bundlesSt.isSymbolicLink()) return [];

  const gone: string[] = [];
  for (const cloneName of await readdir(bundlesDir).catch(() => [] as string[])) {
    if (cloneName.startsWith(".") && !cloneName.startsWith(".r-")) continue;
    const cloneDir = join(bundlesDir, cloneName);
    const cloneSt = await lstat(cloneDir).catch(() => null);
    if (cloneSt === null || !cloneSt.isDirectory() || cloneSt.isSymbolicLink()) continue;
    const entries = await readdir(cloneDir).catch(() => [] as string[]);
    let remaining = entries.length;
    for (const fileName of entries) {
      if (!fileName.endsWith(".bundle") && !fileName.endsWith(".txt")) continue;
      const filePath = join(cloneDir, fileName);
      const st = await lstat(filePath).catch(() => null);
      if (st === null || !st.isFile() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      const removed = await rm(filePath, { force: true }).then(() => true, () => false);
      if (removed) {
        gone.push(`${cloneName}/${fileName}`);
        remaining--;
      }
    }
    if (remaining <= 0) {
      const after = await readdir(cloneDir).catch(() => null);
      if (after !== null && after.length === 0) {
        await rmdir(cloneDir).catch(() => undefined);
      }
    }
  }
  gone.sort();
  return gone;
}
