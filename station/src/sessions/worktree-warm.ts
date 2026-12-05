// Direction 3B: Explicit donor-authorized CoW warm baseline snapshots (`stillfail worktree warm`)
// and `.worktreeinclude` CoW derivation for `stillfail worktree add`.
//
// Security & concurrency invariants:
// 1. Explicit donor only: `worktree add` ONLY consumes immutable generations under `<common_git_dir>/cow/warm/<gen>/`
//    created by `stillfail worktree warm`; never implicitly reads ignored files from a shared/bare repository.
// 2. Explicit intersection: `worktree add` clones ONLY `warm.entries ∩ target(.worktreeinclude)` where each entry
//    is re-validated as relative, non-`.git`, untracked, and git-ignored in the target worktree.
// 3. Strict CoW-only: uses `cloneFileOnly` / `cloneTreeStrict` only (direct `FICLONE` on Linux, direct
//    `clonefile(2)` syscall on macOS); zero physical byte-copy fallback; fails closed on non-CoW volumes & Windows.
// 4. Nested `!` exclusions & safe walk: `O_NOFOLLOW` (`lstat`), same `st_dev`, skips FIFOs/sockets/devices,
//    rejects escaping symlinks, and enforces nested `!` negation rules.
// 5. Lockfile/toolchain invalidation: hashes root lockfiles/toolchain files with SHA-256 and skips warm derivation
//    with a notice when digests differ.
// 6. Reader/cleaner lock protocol (Astra v3 P2):
//    - Readers (`worktree add`) hold non-blocking `LOCK_SH` on `<gen>/lock` while reading & cloning into private
//      staging `<absPath>/.sf-warm-<pid>-<rand>/`, then atomically publish via exclusive `rename`.
//    - Cleaners (`warm` eviction & `warm --clear`) acquire non-blocking `LOCK_EX | LOCK_NB` on `<gen>/lock`
//      BEFORE renaming `<gen>` to `.evicting-<gen>` and deleting; busy generations are left untouched for the
//      in-flight reader to finish and cleaned on the next `warm` or upkeep pass.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { cloneFileOnly, cloneTreeStrict, sameCloneableVolume } from "../ops/clone.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import { removeTree } from "./archive.ts";

const RENAME_NOREPLACE_PY = [
  "import ctypes, errno, os, sys",
  "os_kind, src, dst = sys.argv[1], os.fsencode(sys.argv[2]), os.fsencode(sys.argv[3])",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "if os_kind == 'macos':",
  "  fn = libc.renamex_np",
  "  fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]",
  "  fn.restype = ctypes.c_int",
  "  rc = fn(src, dst, 4)",
  "else:",
  "  fn = libc.renameat2",
  "  fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "  fn.restype = ctypes.c_int",
  "  rc = fn(-100, src, -100, dst, 1)",
  "if rc == 0:",
  "  sys.exit(0)",
  "sys.exit(17 if ctypes.get_errno() == errno.EEXIST else 1)",
].join("\n");

async function renameNoReplaceAtomic(srcPath: string, dstPath: string): Promise<void> {
  if (platform.os === "windows") {
    throw new Error("renameNoReplace unsupported on windows");
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("python3", ["-c", RENAME_NOREPLACE_PY, platform.os, srcPath, dstPath], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(code === 17 ? "EEXIST" : `renameNoReplace failed (${code})`));
    });
  });
}
const WARM_KEEP_GENERATIONS = 2;
const WARM_VERSION = 1;
const HEX40_RE = /^[0-9a-f]{40}$/;

export const WARM_LOCKFILE_NAMES = [
  ".node-version",
  ".nvmrc",
  ".tool-versions",
  "Cargo.lock",
  "Gemfile.lock",
  "bun.lock",
  "bun.lockb",
  "flake.lock",
  "go.sum",
  "moon.mod.json",
  "package-lock.json",
  "pion.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "rust-toolchain.toml",
  "uv.lock",
  "yarn.lock",
] as const;

const REPO_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
] as const;

export type WarmIncludeRule = {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  pattern: string;
  regex: RegExp;
};

export type WarmEntryMeta = {
  path: string;
  kind: "dir" | "file";
  files: number;
  bytes: number;
};

export type WarmMeta = {
  version: number;
  gen: string;
  repoCommonDir: string;
  commit: string;
  lockfileDigests: Record<string, string>;
  entries: WarmEntryMeta[];
  createdAt: number;
};

export type WarmApplyHooks = {
  beforeEntryClone?: (gen: string, rel: string) => Promise<void> | void;
};

export type WarmApplyResult = {
  applied: string[];
  skippedReason: string | null;
  gen: string | null;
};

export type WarmCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
  gen: string | null;
  entries: string[];
};

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of REPO_ENV) delete env[k];
  if (extra) Object.assign(env, extra);
  return env;
}

function execGit(repo: string, args: string[], opts?: { input?: Buffer }): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", repo, "-c", "core.fsmonitor=false", ...args], {
      env: cleanGitEnv(),
      stdio: [opts?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => resolvePromise({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(e.message) }));
    child.on("close", (code, sig) =>
      resolvePromise({ code: sig ? 128 : (code ?? 1), stdout: Buffer.concat(out), stderr: Buffer.concat(err) }),
    );
    if (opts?.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

// ---------------------------------------------------------------------------
// Cross-process POSIX `flock(2)` helper (interoperates 1:1 with Rust `sts_flock_*`)
// ---------------------------------------------------------------------------

const FLOCK_PY = [
  "import fcntl, os, stat, sys, errno",
  "path, mode = sys.argv[1], sys.argv[2]",
  "flags = (os.O_RDONLY if mode == 'sh' else os.O_RDWR) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)",
  "try:",
  "  fd = os.open(path, flags)",
  "except OSError as e:",
  "  print('MISSING' if e.errno in (errno.ENOENT, errno.ENOTDIR) else 'ERR', flush=True)",
  "  sys.exit(0)",
  "try:",
  "  if not stat.S_ISREG(os.fstat(fd).st_mode):",
  "    os.close(fd); print('ERR', flush=True); sys.exit(0)",
  "  op = (fcntl.LOCK_SH if mode == 'sh' else fcntl.LOCK_EX) | fcntl.LOCK_NB",
  "  fcntl.flock(fd, op)",
  "except OSError as e:",
  "  os.close(fd)",
  "  print('BUSY' if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN) else 'ERR', flush=True)",
  "  sys.exit(0)",
  "print('OK', flush=True)",
  "try:",
  "  sys.stdin.readline()",
  "except Exception:",
  "  pass",
  "try:",
  "  fcntl.flock(fd, fcntl.LOCK_UN)",
  "finally:",
  "  os.close(fd)",
].join("\n");

type FlockHold = { release(): Promise<void> };

async function acquirePosixFlock(lockPath: string, mode: "sh" | "ex"): Promise<FlockHold | "busy" | "missing" | "error"> {
  if (platform.os === "windows") return "error";
  return await new Promise((resolvePromise) => {
    const child = spawn("python3", ["-c", FLOCK_PY, lockPath, mode], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    let buf = "";
    const finish = (v: FlockHold | "busy" | "missing" | "error") => {
      if (settled) return;
      settled = true;
      resolvePromise(v);
    };
    child.on("error", () => finish("error"));
    child.on("close", () => finish("error"));
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      if (line === "OK") {
        let released = false;
        finish({
          release: () => {
            if (released) return Promise.resolve();
            released = true;
            return new Promise<void>((res) => {
              const done = () => res();
              child.once("close", done);
              try {
                child.stdin?.end("unlock\n");
              } catch {
                try {
                  child.kill();
                } catch {}
                res();
              }
            });
          },
        });
      } else if (line === "BUSY") {
        finish("busy");
      } else if (line === "MISSING") {
        finish("missing");
      } else {
        finish("error");
      }
    });
  });
}

// ---------------------------------------------------------------------------
// `.worktreeinclude` gitignore-style parser & matcher (with nested `!` rules)
// ---------------------------------------------------------------------------

function globToRegexSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:[\\s\\S]*/)?";
          i += 2;
        } else {
          out += "[\\s\\S]*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

export function parseWorktreeInclude(text: string): WarmIncludeRule[] {
  const rules: WarmIncludeRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    }
    if (!pat) continue;
    let dirOnly = false;
    if (pat.endsWith("/")) {
      dirOnly = true;
      pat = pat.replace(/\/+$/, "");
    }
    if (!pat) continue;
    let anchored = false;
    if (pat.startsWith("/")) {
      anchored = true;
      pat = pat.replace(/^\/+/, "");
    } else if (pat.includes("/")) {
      anchored = true;
    }
    if (!pat) continue;
    const body = globToRegexSource(pat);
    // Use Unicode `/u` mode so `?` (`[^/]`) matches one Unicode scalar value (matching Rust `char`).
    const regex = anchored ? new RegExp(`^${body}$`, "u") : new RegExp(`(?:^|/)${body}$`, "u");
    rules.push({ raw: trimmed, negated, dirOnly, anchored, pattern: pat, regex });
  }
  return rules;
}

export type WarmMatchState = "unmatched" | "included" | "excluded";

export function evalRelPathState(rules: readonly WarmIncludeRule[], relPosix: string, isDir: boolean): WarmMatchState {
  let state: WarmMatchState = "unmatched";
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPosix)) {
      state = rule.negated ? "excluded" : "included";
    }
  }
  return state;
}

/// Evaluates `relPosix` from worktree root through every ancestor directory down to `relPosix`,
/// inheriting `included` from any matched ancestor directory and pruning immediately on any
/// explicitly `excluded` ancestor (invariant to donor snapshot grouping).
export function evalPathWithAncestors(rules: readonly WarmIncludeRule[], relPosix: string, isDir: boolean): WarmMatchState {
  const segs = relPosix.split("/");
  let state: WarmMatchState = "unmatched";
  let cur = "";
  for (let i = 0; i < segs.length; i++) {
    cur = i === 0 ? segs[0]! : `${cur}/${segs[i]!}`;
    const curIsDir = i + 1 < segs.length ? true : isDir;
    const segState = evalRelPathState(rules, cur, curIsDir);
    if (segState === "excluded") return "excluded";
    if (segState === "included") state = "included";
  }
  return state;
}

export function isRelPathIncluded(rules: readonly WarmIncludeRule[], relPosix: string, isDir: boolean): boolean {
  return evalRelPathState(rules, relPosix, isDir) === "included";
}

/// Evaluates nested `!` exclusions (and any subsequent positive re-inclusions) for a descendant
/// inside an already-included directory entry (`defaultIncluded = true`).
export function isDescendantIncluded(rules: readonly WarmIncludeRule[], relPosix: string, isDir: boolean): boolean {
  let included = true;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPosix)) {
      included = !rule.negated;
    }
  }
  return included;
}

function hasAnyNegationRule(rules: readonly WarmIncludeRule[]): boolean {
  return rules.some((r) => r.negated);
}

export function isSafeRelEntry(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === ".." || p === ".git") return false;
  }
  return true;
}

function normalizeRelEntry(rel: string): string | null {
  const clean = rel.replace(/^\/+/, "").replace(/\/+$/, "");
  return isSafeRelEntry(clean) ? clean : null;
}

function symlinkStaysInside(rootPosixRel: string, target: string): boolean {
  if (!target || target.startsWith("/") || target.startsWith("\\") || /^[a-zA-Z]:/.test(target)) return false;
  const parts = rootPosixRel.split("/");
  parts.pop();
  for (const seg of target.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return false;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return true;
}

export async function computeLockfileDigests(rootDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of WARM_LOCKFILE_NAMES) {
    const abs = join(rootDir, name);
    const st = await lstat(abs).catch(() => null);
    if (st === null || !st.isFile() || st.isSymbolicLink()) continue;
    const data = await readFile(abs).catch(() => null);
    if (data === null) continue;
    out[name] = createHash("sha256").update(data).digest("hex");
  }
  return out;
}

function digestsMatch(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || a[ka[i]!] !== b[kb[i]!]) return false;
  }
  return true;
}

async function listTrackedFiles(repo: string): Promise<Set<string>> {
  const res = await execGit(repo, ["ls-files", "-z"]);
  const out = new Set<string>();
  if (res.code !== 0) return out;
  for (const item of res.stdout.toString("utf8").split("\0")) {
    if (item) out.add(item);
  }
  return out;
}

async function filterIgnoredPaths(repo: string, rels: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (rels.length === 0) return out;
  const res = await execGit(repo, ["check-ignore", "-z", "--stdin"], {
    input: Buffer.from(rels.join("\0") + "\0", "utf8"),
  });
  if (res.code !== 0 && res.code !== 1) return out;
  for (const item of res.stdout.toString("utf8").split("\0")) {
    const norm = normalizeRelEntry(item);
    if (norm) out.add(norm);
  }
  return out;
}

async function verifyNoSymlinkComponents(root: string, rel: string): Promise<boolean> {
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (st === null || st.isSymbolicLink()) return false;
  }
  return true;
}

async function ensureParentDirsNoSymlink(root: string, rel: string): Promise<boolean> {
  const parts = rel.split("/");
  parts.pop();
  let cur = root;
  for (const seg of parts) {
    cur = join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (st === null) {
      await mkdir(cur, { recursive: false });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
  }
  return true;
}

/// Validates and CoW-clones a single entry (file or directory) with `O_NOFOLLOW`, same `st_dev`,
/// skipping FIFO/socket/device nodes, rejecting escaping symlinks, and applying nested `!` exclusions.
async function cloneEntryStrictCow(
  srcRoot: string,
  rel: string,
  dstPath: string,
  rootDev: number,
  rules: readonly WarmIncludeRule[],
  trackedSet: ReadonlySet<string> | null,
  applyNestedExclusions: boolean,
): Promise<{ kind: "dir" | "file"; files: number; bytes: number }> {
  if (!(await verifyNoSymlinkComponents(srcRoot, rel))) {
    throw new Error(`entry contains symlink component: ${rel}`);
  }
  const srcAbs = join(srcRoot, rel);
  const st = await lstat(srcAbs);
  if (st.dev !== rootDev) {
    throw new Error(`entry crosses filesystem boundary: ${rel}`);
  }
  if (st.isFile()) {
    if (trackedSet && trackedSet.has(rel)) {
      throw new Error(`entry is git-tracked: ${rel}`);
    }
    await mkdir(dirname(dstPath), { recursive: true });
    await cloneFileOnly(srcAbs, dstPath, { excl: true });
    return { kind: "file", files: 1, bytes: st.size };
  }
  if (!st.isDirectory()) {
    throw new Error(`entry is neither regular file nor directory: ${rel}`);
  }

  // First pass: validate entire subtree (no escaping symlinks, no cross-dev, no tracked files inside)
  // and detect whether fast `cloneTree` can be used or filtered per-file CoW walk is needed.
  let canUseFastTree = !applyNestedExclusions || !hasAnyNegationRule(rules);
  let totalFiles = 0;
  let totalBytes = 0;

  async function inspectDir(curSrc: string, curRel: string, depth: number): Promise<void> {
    if (depth > 96) throw new Error(`directory too deep: ${curRel}`);
    const names = await readdir(curSrc);
    for (const name of names) {
      if (name === ".git") {
        canUseFastTree = false;
        continue;
      }
      const childRel = `${curRel}/${name}`;
      const childAbs = join(curSrc, name);
      const cst = await lstat(childAbs);
      if (cst.dev !== rootDev) {
        throw new Error(`cross-device entry inside ${childRel}`);
      }
      if (cst.isSymbolicLink()) {
        const target = await readlink(childAbs);
        if (!symlinkStaysInside(childRel, target)) {
          throw new Error(`escaping symlink inside warm entry: ${childRel} -> ${target}`);
        }
        if (applyNestedExclusions && !isDescendantIncluded(rules, childRel, false)) {
          canUseFastTree = false;
        }
        continue;
      }
      if (cst.isDirectory()) {
        if (applyNestedExclusions && hasAnyNegationRule(rules) && !isDescendantIncluded(rules, childRel, true)) {
          canUseFastTree = false;
          continue;
        }
        await inspectDir(childAbs, childRel, depth + 1);
      } else if (cst.isFile()) {
        if (trackedSet && trackedSet.has(childRel)) {
          throw new Error(`tracked file inside warm entry: ${childRel}`);
        }
        if (applyNestedExclusions && hasAnyNegationRule(rules) && !isDescendantIncluded(rules, childRel, false)) {
          canUseFastTree = false;
          continue;
        }
        totalFiles += 1;
        totalBytes += cst.size;
      } else {
        // FIFO / socket / block / char device: skip safely (cannot use blind `cloneTree`).
        canUseFastTree = false;
      }
    }
  }

  await inspectDir(srcAbs, rel, 0);

  if (canUseFastTree) {
    await cloneTreeStrict(srcAbs, dstPath);
    return { kind: "dir", files: totalFiles, bytes: totalBytes };
  }

  // Filtered strict CoW walk: respects nested `!` exclusions, skips `.git` & special files, strictly CoW-only.
  let clonedFiles = 0;
  let clonedBytes = 0;
  async function walkAndClone(curSrc: string, curDst: string, curRel: string, depth: number): Promise<void> {
    if (depth > 96) throw new Error(`directory too deep: ${curRel}`);
    await mkdir(curDst, { recursive: true });
    const names = await readdir(curSrc);
    for (const name of names) {
      if (name === ".git") continue;
      const childRel = `${curRel}/${name}`;
      const childSrc = join(curSrc, name);
      const childDst = join(curDst, name);
      const cst = await lstat(childSrc);
      if (cst.dev !== rootDev) throw new Error(`cross-device entry inside ${childRel}`);
      if (cst.isSymbolicLink()) {
        if (applyNestedExclusions && !isDescendantIncluded(rules, childRel, false)) continue;
        const target = await readlink(childSrc);
        if (!symlinkStaysInside(childRel, target)) {
          throw new Error(`escaping symlink inside warm entry: ${childRel}`);
        }
        await symlink(target, childDst);
      } else if (cst.isDirectory()) {
        if (applyNestedExclusions && !isDescendantIncluded(rules, childRel, true)) continue;
        await walkAndClone(childSrc, childDst, childRel, depth + 1);
      } else if (cst.isFile()) {
        if (applyNestedExclusions && !isDescendantIncluded(rules, childRel, false)) continue;
        await cloneFileOnly(childSrc, childDst, { excl: true });
        clonedFiles += 1;
        clonedBytes += cst.size;
      }
      // Special nodes (FIFO/socket/device) skipped silently.
    }
  }
  await walkAndClone(srcAbs, dstPath, rel, 0);
  return { kind: "dir", files: clonedFiles, bytes: clonedBytes };
}

/// Discovers candidate paths in `donorRoot` matched by positive rules of `.worktreeinclude` (bounded depth <= 4 for
/// path-prefixed rules like `packages/*/dist` or top-level `node_modules` / `target`).
async function discoverCandidateEntries(donorRoot: string, rules: readonly WarmIncludeRule[]): Promise<string[]> {
  const found = new Set<string>();
  const rootSt = await lstat(donorRoot).catch(() => null);
  if (rootSt === null || !rootSt.isDirectory()) return [];
  const rootDev = rootSt.dev;

  // Determine max directory depth we need to inspect for positive top-level entry roots.
  let maxDepth = 1;
  for (const r of rules) {
    if (r.negated) continue;
    const segs = r.pattern.split("/").length;
    if (r.pattern.includes("**")) {
      maxDepth = Math.max(maxDepth, 4);
    } else {
      maxDepth = Math.max(maxDepth, Math.min(segs, 4));
    }
  }

  async function scan(curAbs: string, curRel: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const names = await readdir(curAbs).catch(() => [] as string[]);
    for (const name of names) {
      if (name === ".git") continue;
      const rel = curRel ? `${curRel}/${name}` : name;
      const abs = join(curAbs, name);
      const st = await lstat(abs).catch(() => null);
      if (st === null || st.isSymbolicLink() || st.dev !== rootDev) continue;
      const isDir = st.isDirectory();
      if (!isDir && !st.isFile()) continue;
      const state = evalRelPathState(rules, rel, isDir);
      if (state === "included") {
        found.add(rel);
        // Once a directory itself is included, nested `!` exclusions apply inside it during cloning.
        continue;
      }
      if (state === "excluded") {
        // Explicitly excluded directory (e.g. `!target/private/`): prune entire subtree immediately.
        continue;
      }
      if (isDir && depth < maxDepth) {
        await scan(abs, rel, depth + 1);
      }
    }
  }

  await scan(donorRoot, "", 1);
  return Array.from(found).sort();
}

/// Acquires `LOCK_EX | LOCK_NB` on `<genDir>/lock` BEFORE renaming to `.evicting-*` and deleting (Astra v3 P2).
async function tryEvictGenerationDir(warmDir: string, dirName: string): Promise<"removed" | "busy"> {
  const fullPath = join(warmDir, dirName);
  const lockPath = join(fullPath, "lock");
  const hold = await acquirePosixFlock(lockPath, "ex");
  if (hold === "busy") return "busy";
  if (hold === "missing") {
    // Incomplete or lockless leftover (e.g. crashed `.evicting-*` after lock was removed): safe to remove if `.evicting-`.
    if (dirName.startsWith(".evicting-") || dirName.startsWith(".tmp-")) {
      await removeTree(fullPath).catch(() => {});
      return "removed";
    }
    return "busy";
  }
  if (hold === "error") return "busy";
  try {
    let evictPath = fullPath;
    if (!dirName.startsWith(".evicting-")) {
      const target = join(warmDir, `.evicting-${dirName}-${randomBytes(3).toString("hex")}`);
      await rename(fullPath, target);
      evictPath = target;
    }
    // Remove everything inside except `lock` while holding `LOCK_EX`, then unlock and remove `lock` + dir.
    const children = await readdir(evictPath).catch(() => [] as string[]);
    for (const c of children) {
      if (c === "lock") continue;
      await removeTree(join(evictPath, c)).catch(() => {});
    }
    await hold.release();
    await rm(join(evictPath, "lock"), { force: true }).catch(() => {});
    await rmdir(evictPath).catch(async () => {
      await removeTree(evictPath).catch(() => {});
    });
    return "removed";
  } catch {
    await hold.release();
    return "busy";
  }
}

async function listWarmGenerationNames(warmDir: string): Promise<string[]> {
  const names = await readdir(warmDir).catch(() => [] as string[]);
  const gens: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (name.startsWith(".tmp-") || name.startsWith(".evicting-")) continue;
    const st = await lstat(join(warmDir, name)).catch(() => null);
    if (st === null || !st.isDirectory() || st.isSymbolicLink()) continue;
    gens.push({ name, mtimeMs: st.mtimeMs });
  }
  gens.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));
  return gens.map((g) => g.name);
}

async function evictOldWarmGenerations(warmDir: string, keepCount: number, keepGen?: string): Promise<{ removed: number; busy: number }> {
  let removed = 0;
  let busy = 0;
  const all = await readdir(warmDir).catch(() => [] as string[]);
  // Retry any leftover `.evicting-*` dirs first.
  for (const name of all) {
    if (name.startsWith(".evicting-")) {
      const r = await tryEvictGenerationDir(warmDir, name);
      if (r === "removed") removed += 1;
      else busy += 1;
    }
  }
  const active = await listWarmGenerationNames(warmDir);
  let kept = 0;
  for (const name of active) {
    if (name === keepGen || kept < keepCount) {
      kept += 1;
      continue;
    }
    const r = await tryEvictGenerationDir(warmDir, name);
    if (r === "removed") removed += 1;
    else busy += 1;
  }
  return { removed, busy };
}

/// CLI handler for `stillfail [-C <repo>] worktree warm [--from <donor>] | --clear`.
export async function runWorktreeWarm(repo: string, warmArgs: readonly string[], callerCwd: string): Promise<WarmCommandResult> {
  let clear = false;
  let fromArg: string | null = null;
  for (let i = 0; i < warmArgs.length; i++) {
    const a = warmArgs[i]!;
    if (a === "--clear") {
      clear = true;
    } else if (a === "--from" && i + 1 < warmArgs.length) {
      fromArg = warmArgs[++i]!;
    } else if (a.startsWith("--from=")) {
      fromArg = a.slice("--from=".length);
    } else {
      return {
        code: 2,
        stdout: "",
        stderr: `stillfail worktree warm: unknown argument '${a}'\nusage: stillfail [-C <repo>] worktree warm [--from <donor>] | --clear\n`,
        gen: null,
        entries: [],
      };
    }
  }

  const commonRes = await execGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (commonRes.code !== 0) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: not a git repository: ${repo}\n`,
      gen: null,
      entries: [],
    };
  }
  const rawCommon = commonRes.stdout.toString("utf8").trim();
  const commonGitDir = await realpath(rawCommon).catch(() => resolve(repo, rawCommon));
  const warmDir = join(commonGitDir, "cow", "warm");

  if (clear) {
    const res = await evictOldWarmGenerations(warmDir, 0);
    return {
      code: 0,
      stdout: `cleared ${res.removed} warm generation(s)${res.busy > 0 ? ` (${res.busy} busy, deferred)` : ""}\n`,
      stderr: "",
      gen: null,
      entries: [],
    };
  }

  const donorInput = fromArg !== null ? resolve(callerCwd, fromArg) : repo;
  const topRes = await execGit(donorInput, ["rev-parse", "--show-toplevel"]);
  if (topRes.code !== 0) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: donor must be an explicit non-bare git worktree: ${donorInput}\n`,
      gen: null,
      entries: [],
    };
  }
  const donorRoot = await realpath(topRes.stdout.toString("utf8").trim()).catch(() => topRes.stdout.toString("utf8").trim());
  const donorCommonRes = await execGit(donorRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const donorCommon =
    donorCommonRes.code === 0 ? await realpath(donorCommonRes.stdout.toString("utf8").trim()).catch(() => "") : "";
  if (donorCommon !== commonGitDir) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: donor '${donorRoot}' does not belong to repository '${commonGitDir}'\n`,
      gen: null,
      entries: [],
    };
  }

  if (platform.os === "windows" || !(await sameCloneableVolume(donorRoot, commonGitDir))) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: requires a copy-on-write filesystem (APFS, Btrfs, or XFS reflink) on the same volume as ${commonGitDir}\n`,
      gen: null,
      entries: [],
    };
  }

  const includePath = join(donorRoot, ".worktreeinclude");
  const incSt = await lstat(includePath).catch(() => null);
  if (incSt === null || !incSt.isFile() || incSt.isSymbolicLink()) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: missing regular .worktreeinclude file in ${donorRoot}\n`,
      gen: null,
      entries: [],
    };
  }
  const rules = parseWorktreeInclude(await readFile(includePath, "utf8"));
  if (rules.length === 0) {
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: .worktreeinclude has no active rules\n`,
      gen: null,
      entries: [],
    };
  }

  const headRes = await execGit(donorRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const commit = headRes.code === 0 ? headRes.stdout.toString("utf8").trim() : "";
  if (!HEX40_RE.test(commit)) {
    return { code: 1, stdout: "", stderr: `stillfail worktree warm: cannot resolve donor HEAD commit\n`, gen: null, entries: [] };
  }

  const trackedSet = await listTrackedFiles(donorRoot);
  const rawCandidates = await discoverCandidateEntries(donorRoot, rules);
  const safeCandidates = rawCandidates.filter((rel) => isSafeRelEntry(rel) && !trackedSet.has(rel));
  const ignoredSet = await filterIgnoredPaths(donorRoot, safeCandidates);
  const authorized = safeCandidates.filter((rel) => ignoredSet.has(rel));

  await mkdir(warmDir, { recursive: true });
  const nowMs = wall.now();
  const gen = `${nowMs}-${randomBytes(4).toString("hex")}`;
  const tmpDir = join(warmDir, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const dataDir = join(tmpDir, "data");
  const donorSt = await lstat(donorRoot);

  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(tmpDir, "lock"), "", { mode: 0o600 });
    const entryMetas: WarmEntryMeta[] = [];
    for (const rel of authorized) {
      const dst = join(dataDir, rel);
      const res = await cloneEntryStrictCow(donorRoot, rel, dst, donorSt.dev, rules, trackedSet, true);
      entryMetas.push({ path: rel, kind: res.kind, files: res.files, bytes: res.bytes });
    }
    const lockfileDigests = await computeLockfileDigests(donorRoot);
    const meta: WarmMeta = {
      version: WARM_VERSION,
      gen,
      repoCommonDir: commonGitDir,
      commit,
      lockfileDigests,
      entries: entryMetas,
      createdAt: wall.now(),
    };
    await writeFile(join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", { mode: 0o600 });
    await rename(tmpDir, join(warmDir, gen));
    await evictOldWarmGenerations(warmDir, WARM_KEEP_GENERATIONS, gen);
    return {
      code: 0,
      stdout: `warm snapshot ${gen}: ${entryMetas.length} entry/entries (${entryMetas.reduce((s, e) => s + e.files, 0)} files)\n`,
      stderr: "",
      gen,
      entries: entryMetas.map((e) => e.path),
    };
  } catch (err) {
    await removeTree(tmpDir).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    return {
      code: 1,
      stdout: "",
      stderr: `stillfail worktree warm: failed: ${msg}\n`,
      gen: null,
      entries: [],
    };
  }
}

/// Best-effort consumer invoked after `worktree add` completes `git reset --hard`.
/// Never fails `worktree add` itself; skips silently on non-CoW/Windows or missing `.worktreeinclude`/warm snapshot.
export async function applyWarmSnapshot(
  commonGitDir: string,
  absPath: string,
  hooks?: WarmApplyHooks,
): Promise<WarmApplyResult> {
  if (platform.os === "windows") return { applied: [], skippedReason: "unsupported-platform", gen: null };
  const targetInclude = join(absPath, ".worktreeinclude");
  const incSt = await lstat(targetInclude).catch(() => null);
  if (incSt === null || !incSt.isFile() || incSt.isSymbolicLink()) {
    return { applied: [], skippedReason: "no-worktreeinclude", gen: null };
  }
  const canonicalCommon = await realpath(commonGitDir).catch(() => commonGitDir);
  const warmDir = join(canonicalCommon, "cow", "warm");
  const warmSt = await lstat(warmDir).catch(() => null);
  if (warmSt === null || !warmSt.isDirectory() || warmSt.isSymbolicLink()) {
    return { applied: [], skippedReason: "no-warm-snapshot", gen: null };
  }
  if (!(await sameCloneableVolume(warmDir, absPath))) {
    return { applied: [], skippedReason: "non-cow-or-cross-volume", gen: null };
  }

  const targetRules = parseWorktreeInclude(await readFile(targetInclude, "utf8").catch(() => ""));
  if (targetRules.length === 0) return { applied: [], skippedReason: "empty-worktreeinclude", gen: null };

  const targetDigests = await computeLockfileDigests(absPath);
  const targetTracked = await listTrackedFiles(absPath);
  const gens = await listWarmGenerationNames(warmDir);
  if (gens.length === 0) return { applied: [], skippedReason: "no-warm-snapshot", gen: null };

  let lastReason = "no-matching-generation";
  for (const gen of gens) {
    const genDir = join(warmDir, gen);
    const lockHold = await acquirePosixFlock(join(genDir, "lock"), "sh");
    if (lockHold === "busy" || lockHold === "missing" || lockHold === "error") {
      lastReason = "generation-busy";
      continue;
    }
    try {
      const metaRaw = await readFile(join(genDir, "meta.json"), "utf8").catch(() => null);
      if (metaRaw === null) {
        lastReason = "missing-meta";
        continue;
      }
      const meta = JSON.parse(metaRaw) as Partial<WarmMeta>;
      if (
        meta.version !== WARM_VERSION ||
        meta.repoCommonDir !== canonicalCommon ||
        !Array.isArray(meta.entries) ||
        typeof meta.lockfileDigests !== "object" ||
        meta.lockfileDigests === null
      ) {
        lastReason = "invalid-meta";
        continue;
      }
      if (!digestsMatch(meta.lockfileDigests as Record<string, string>, targetDigests)) {
        lastReason = "lockfile-mismatch";
        process.stderr.write(`stillfail worktree: skipping warm snapshot ${gen} (lockfile/toolchain digest changed)\n`);
        continue;
      }

      const dataRoot = join(genDir, "data");
      const dataSt = await lstat(dataRoot).catch(() => null);
      if (dataSt === null || !dataSt.isDirectory() || dataSt.isSymbolicLink()) {
        lastReason = "missing-data";
        continue;
      }

      // Compute explicit authorized intersection: `warm.entries ∩ target(.worktreeinclude)`
      // Includes narrowed subpaths (e.g. donor has `target/`, target narrows to `target/debug/`).
      // Re-validate relative safety, non-`.git`, untracked, and git-ignored in target worktree!
      type DerivedCandidate = { path: string; kind: "dir" | "file"; expectedFiles: number | null };
      const candidateEntries: DerivedCandidate[] = [];
      const seenCand = new Set<string>();
      let maxPosDepth = 1;
      for (const r of targetRules) {
        if (r.negated) continue;
        const segs = r.pattern.split("/").length;
        maxPosDepth = Math.max(maxPosDepth, r.pattern.includes("**") ? 6 : Math.min(segs, 6));
      }
      const collectNarrowed = async (curAbs: string, curRel: string, depth: number): Promise<void> => {
        if (depth >= maxPosDepth) return;
        const names = await readdir(curAbs).catch(() => [] as string[]);
        names.sort();
        for (const name of names) {
          if (name === ".git") continue;
          const rel = `${curRel}/${name}`;
          const abs = join(curAbs, name);
          const st = await lstat(abs).catch(() => null);
          if (st === null || st.isSymbolicLink() || st.dev !== dataSt.dev) continue;
          const isDir = st.isDirectory();
          if (!isDir && !st.isFile()) continue;
          const stState = evalRelPathState(targetRules, rel, isDir);
          if (stState === "included") {
            if (isSafeRelEntry(rel) && !targetTracked.has(rel) && !seenCand.has(rel)) {
              seenCand.add(rel);
              candidateEntries.push({ path: rel, kind: isDir ? "dir" : "file", expectedFiles: null });
            }
            continue;
          }
          if (stState === "excluded") {
            // Explicitly excluded directory (e.g. `!target/private/`): never recurse into it!
            continue;
          }
          if (isDir && depth + 1 < maxPosDepth) {
            await collectNarrowed(abs, rel, depth + 1);
          }
        }
      };
      for (const e of meta.entries) {
        if (typeof e?.path !== "string" || (e.kind !== "dir" && e.kind !== "file") || typeof e.files !== "number") continue;
        if (!isSafeRelEntry(e.path)) continue;
        const topState = evalPathWithAncestors(targetRules, e.path, e.kind === "dir");
        if (topState === "included" && !targetTracked.has(e.path)) {
          if (!seenCand.has(e.path)) {
            seenCand.add(e.path);
            candidateEntries.push({ path: e.path, kind: e.kind, expectedFiles: e.files });
          }
        } else if (topState === "unmatched" && e.kind === "dir") {
          await collectNarrowed(join(dataRoot, e.path), e.path, e.path.split("/").length);
        }
      }
      const ignoredInTarget = await filterIgnoredPaths(
        absPath,
        candidateEntries.map((e) => (e.kind === "dir" ? `${e.path}/` : e.path)),
      );
      const authorizedEntries = candidateEntries.filter((e) => ignoredInTarget.has(e.path));

      // Atomic whole-object no-replace publish:
      // - File: kernel-atomic `link(2)` + `unlink` (NEVER overwrites existing file/dir/symlink).
      // - Directory: single kernel-atomic `renameat2(RENAME_NOREPLACE)` / `renamex_np(RENAME_EXCL)` of
      //   the complete staged tree (NEVER overwrites existing empty/non-empty dir, NEVER exposes partial tree).
      const publishExclusiveNoReplace = async (srcPath: string, dstPath: string, kind: "dir" | "file"): Promise<void> => {
        if (kind === "file") {
          await link(srcPath, dstPath);
          await unlink(srcPath).catch(() => {});
          return;
        }
        await renameNoReplaceAtomic(srcPath, dstPath);
      };

      const applied: string[] = [];
      for (const ent of authorizedEntries) {
        const finalDst = join(absPath, ent.path);
        const existingDst = await lstat(finalDst).catch(() => null);
        if (existingDst !== null) continue;

        if (hooks?.beforeEntryClone) {
          await hooks.beforeEntryClone(gen, ent.path);
        }

        const stageDir = join(absPath, `.sf-warm-${process.pid}-${randomBytes(4).toString("hex")}`);
        const stageItem = join(stageDir, "item");
        try {
          await mkdir(stageDir, { recursive: true });
          const cloned = await cloneEntryStrictCow(
            dataRoot,
            ent.path,
            stageItem,
            dataSt.dev,
            targetRules,
            targetTracked,
            hasAnyNegationRule(targetRules),
          );
          if (!hasAnyNegationRule(targetRules) && ent.expectedFiles !== null && cloned.files !== ent.expectedFiles) {
            throw new Error(`warm entry file count mismatch for ${ent.path}: expected ${ent.expectedFiles}, got ${cloned.files}`);
          }
          if (!(await ensureParentDirsNoSymlink(absPath, ent.path))) {
            throw new Error(`unsafe parent directory for ${ent.path}`);
          }
          await publishExclusiveNoReplace(stageItem, finalDst, ent.kind);
          await removeTree(stageDir).catch(() => {});
          applied.push(ent.path);
        } catch {
          // On ANY error (EEXIST race, ENOSPC, busy, integrity check, non-CoW), discard entire staging dir.
          await removeTree(stageDir).catch(() => {});
        }
      }
      return { applied, skippedReason: null, gen };
    } finally {
      await lockHold.release();
    }
  }
  return { applied: [], skippedReason: lastReason, gen: null };
}
