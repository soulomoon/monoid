#!/usr/bin/env node
// Check production file names and test hooks in both Pion station workspaces.
//   node scripts/pion-station-hygiene.mjs [--root <repo>] [--base <ref> | --base-ratchet <file>] [--update-ratchet | --init]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCANNED = ["pion/station-main", "pion/station"];
const RATCHET = "pion/station-main/hygiene-exceptions.json";
// A word of a file's name (split at `_`, `-`, `.`) beginning w<digits>, wave, patch or part<digits>, or a name ending
// `_extra`, `_extra2`, … (A word, so `dispatch.pion` is not a patch.)
const WAVE_NAME = /(^|[_.-])(w[0-9]+|wave|patch|part[0-9]+)|_extra[0-9]*\.(pion|c|h)$/i;
const HOOK = /fn .*selftest|fn .*smoke_|fn .*::in_memory|fn in_memory_|fn mem_.*port/;
const SKIPPED_DIRS = new Set(["node_modules", "target", "_build", "out"]);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = value("--root") ?? join(dirname(fileURLToPath(import.meta.url)), "..");
const ratchetPath = join(root, RATCHET);

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIPPED_DIRS.has(e.name)) walk(p, out);
    } else if (e.isFile() && /\.(pion|c|h)$/.test(e.name) && !/_test\.(pion|c|h)$/.test(e.name)) out.push(p);
  }
  return out;
}

// What the tree has now, in the ratchet's shape.
function measure() {
  const now = { wave_files: [], prod_test_hooks: {} };
  for (const top of SCANNED) {
    for (const abs of walk(join(root, top), [])) {
      const file = relative(root, abs).split(sep).join("/");
      if (WAVE_NAME.test(file.slice(file.lastIndexOf("/") + 1))) now.wave_files.push(file);
      if (file.endsWith(".pion")) {
        // (not in a comment: block comments become as many empty lines)
        const code = readFileSync(abs, "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""));
        const hooks = code.split("\n").filter((l) => !/^\s*\/\//.test(l) && HOOK.test(l)).length;
        if (hooks > 0) now.prod_test_hooks[file] = hooks;
      }
    }
  }
  now.wave_files.sort();
  return now;
}

// Why `now` breaks the ratchet `was`, one line each.
function compare(was, now) {
  const bad = [];
  const waves = new Set(was.wave_files ?? []);
  for (const file of now.wave_files) {
    if (!waves.has(file)) bad.push(`name: ${file} is named for a wave or a patch: name it for what it does`);
  }
  for (const [file, n] of Object.entries(now.prod_test_hooks)) {
    const most = was.prod_test_hooks?.[file] ?? 0;
    if (n > most) bad.push(`hooks: ${file} has ${n} production selftest/smoke_/in_memory/mem_*port fns, ratchet ${most}: put tests in *_test.pion`);
  }
  return bad;
}

// Numbers the tree is now under, which `--update-ratchet` would lower.
function slack(was, now) {
  const lower = [];
  for (const file of was.wave_files ?? []) if (!now.wave_files.includes(file)) lower.push(`${file}: gone`);
  for (const [file, most] of Object.entries(was.prod_test_hooks ?? {})) {
    if ((now.prod_test_hooks[file] ?? 0) < most) lower.push(`${file} hooks: ${most} -> ${now.prod_test_hooks[file] ?? 0}`);
  }
  return lower;
}

function write(now) {
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const body = {
    about: "Written by scripts/pion-station-hygiene.mjs --update-ratchet. Every number only goes down; never raise one by hand.",
    wave_files: now.wave_files,
    prod_test_hooks: sorted(now.prod_test_hooks),
  };
  writeFileSync(ratchetPath, JSON.stringify(body, null, 2) + "\n");
}

const validCount = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

// Why the ratchet `was` is not at or under the base's `base`: a number raised or an entry new.
// Files proven by git rename/copy detection (`movedFrom: dst -> src`) to have been moved or extracted from a
// base-listed file share that source's hook budget (remaining hooks in `src` + extracted files <= `base[src]`).
function raised(base, was, getMovedFrom = () => new Map()) {
  const bad = [];
  const over = (what, n, most) => {
    if (!validCount(n)) bad.push(`ratchet: ${what} is invalid (${n}) in ${RATCHET}`);
    else if (typeof most !== "number") bad.push(`ratchet: ${what} is new in ${RATCHET}`);
    else if (!(n <= most)) bad.push(`ratchet: ${what} raised from ${most} to ${n} in ${RATCHET}`);
  };
  const baseHooks = base.prod_test_hooks ?? {};
  const wasHooks = was.prod_test_hooks ?? {};
  const newFiles = Object.entries(wasHooks)
    .filter(([file, n]) => typeof baseHooks[file] !== "number" && validCount(n))
    .map(([file]) => file);
  const movedFrom = newFiles.length > 0 ? getMovedFrom([...new Set([...Object.keys(baseHooks), ...newFiles])]) : new Map();
  const lineageTotals = new Map();
  for (const [file, n] of Object.entries(wasHooks)) {
    if (typeof baseHooks[file] === "number") {
      over(`prod_test_hooks ${file}`, n, baseHooks[file]);
      continue;
    }
    if (!validCount(n)) {
      over(`prod_test_hooks ${file}`, n, undefined);
      continue;
    }
    const src = movedFrom.get(file);
    if (src && typeof baseHooks[src] === "number") {
      const srcRemaining = validCount(wasHooks[src]) ? wasHooks[src] : 0;
      lineageTotals.set(src, (lineageTotals.get(src) ?? srcRemaining) + n);
      continue;
    }
    over(`prod_test_hooks ${file}`, n, undefined);
  }
  for (const [src, total] of lineageTotals) {
    const most = baseHooks[src];
    if (!(total <= most)) {
      bad.push(`ratchet: prod_test_hooks moved from ${src} raised from ${most} to ${total} in ${RATCHET}`);
    }
  }
  const waves = new Set(base.wave_files ?? []);
  for (const file of was.wave_files ?? []) if (!waves.has(file)) bad.push(`ratchet: wave_files ${file} is new in ${RATCHET}`);
  return bad;
}

// Git-verified renames/extractions from `commit` into the working tree limited to `paths` (`dst -> src`).
function gitMovedFrom(git, commit, paths) {
  const moved = new Map();
  if (paths.length === 0) return moved;
  let out = "";
  try {
    out = git("-c", "diff.renameLimit=0", "diff", "-z", "-B", "-M", "-C", "--find-copies-harder", "--name-status", commit, "--", ...paths);
  } catch {
    return moved;
  }
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) break;
    if (status[0] === "R" || status[0] === "C") {
      const src = tokens[i++];
      const dst = tokens[i++];
      if (src && dst) moved.set(dst, src);
    } else {
      i++;
    }
  }
  return moved;
}

// The base's ratchet: of --base-ratchet, of --base's commit (none when it has none), or none.
function baseRatchet() {
  if (value("--base-ratchet")) return { ratchet: JSON.parse(readFileSync(value("--base-ratchet"), "utf8")), getMovedFrom: () => new Map() };
  const ref = value("--base");
  if (!ref) return undefined;
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let commit;
  try {
    commit = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).trim();
  } catch {
    console.error(`--base ${ref} is not a commit here`);
    process.exit(2);
  }
  try {
    git("cat-file", "-e", `${commit}:${RATCHET}`);
  } catch {
    return undefined;
  }
  return { ratchet: JSON.parse(git("show", `${commit}:${RATCHET}`)), getMovedFrom: (paths) => gitMovedFrom(git, commit, paths) };
}

const now = measure();
if (flag("--init")) {
  if (existsSync(ratchetPath)) {
    console.error(`${RATCHET} exists: lower it with --update-ratchet`);
    process.exit(1);
  }
  write(now);
  console.log(`wrote ${RATCHET}`);
  process.exit(0);
}
if (!existsSync(ratchetPath)) {
  console.error(`${RATCHET} is missing`);
  process.exit(1);
}
const was = JSON.parse(readFileSync(ratchetPath, "utf8"));
const base = baseRatchet();
const bad = [...(base ? raised(base.ratchet, was, base.getMovedFrom) : []), ...compare(was, now)];
if (bad.length > 0) {
  console.error(`pion station hygiene: ${bad.length} problem(s)${flag("--update-ratchet") ? "; the ratchet is not raised" : ""}`);
  for (const b of bad) console.error("  " + b);
  process.exit(1);
}
const lower = slack(was, now);
if (flag("--update-ratchet")) {
  write(now);
  console.log(lower.length > 0 ? `lowered ${RATCHET}:\n  ${lower.join("\n  ")}` : `${RATCHET} already matches the tree`);
} else if (lower.length > 0) {
  console.log(`pion station hygiene: ok; ${lower.length} number(s) can be lowered, run with --update-ratchet:\n  ${lower.join("\n  ")}`);
} else {
  console.log("pion station hygiene: ok");
}
