// The mesh front is kept across updates (station/native/launcher/src/front.rs): a new release does not restart it, so
// a fix inside the front program reaches running stations only when `GENERATION` there is raised, which makes the
// launcher that takes it up replace a front of an older generation once (its devices dial again). Forgetting the raise
// ships a fix that no kept front ever runs; raising it for nothing drops every device's connection once.
//
// So the front's source closure is recorded with the generation it was last judged under (scripts/front-generation.json,
// one digest per file): a change to the closure must either raise `GENERATION` or say it changes nothing a running
// front does, and either way refresh the record in the same change, where review sees it. The closure:
//
//   - Pion: `pion/station/packages/front` and every workspace package it depends on, transitively (each one's
//     `pion.toml` and sources, tests and docs left out), the external packages among them as `pion/station/pion.lock`
//     pins them, and `pion/station/TOOLCHAIN` (the compiler and runtime the front is built with).
//   - The shell the front runs on (`libstillfail_shell.a`): `client/shell` (its `Cargo.toml` and `src/`, less the
//     modules no front op reaches), `libs/mesh-transport`, the vendored iroh/noq crates (`scripts/native.ts`
//     `VENDORED`), and the iroh/noq packages `client/Cargo.lock` pins (the `[patch.crates-io]` forks included).
//
// Digests are git's blob ids of the working tree (`git hash-object`, line endings normalized as git stores them), so a
// check reads what is about to be committed and gives the same answer on every platform.
//
//   node scripts/front-generation.ts [--check]                 the record matches the closure and GENERATION
//   node scripts/front-generation.ts --update                  record them, after raising GENERATION
//   node scripts/front-generation.ts --update --same-generation  record them, the change altering nothing a running
//                                                              front does (say why in the commit message)
//   --root <dir> works on another checkout (tests).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

export const FRONT_RS = "station/native/launcher/src/front.rs";
export const BASELINE = "scripts/front-generation.json";
const PION_WORKSPACE = "pion/station";
const PION_ROOT_PACKAGE = "front";
const PION_LOCK = "pion/station/pion.lock";
const CARGO_LOCK = "client/Cargo.lock";
/// Cargo.lock packages whose pinned version or source changes what the front's streams do.
const CARGO_LOCKED = /^(iroh|noq)(-|$)/;
/// Shell modules no front op reaches (`sql.*`, `tar.*`, `zstd.*`, adb, image thumbnails) and its unit tests.
const SHELL_UNUSED = ["adb.rs", "image_thumb.rs", "sql.rs", "tar.rs", "tests.rs", "zstd_ops.rs"];
const SHELL_PATHS = [
  "client/shell/Cargo.toml",
  "client/shell/build.rs",
  "client/shell/src",
  ...SHELL_UNUSED.map((f) => `:(exclude)client/shell/src/${f}`),
  "libs/mesh-transport/Cargo.toml",
  "libs/mesh-transport/src",
  // scripts/native.ts VENDORED: the shell's patched iroh and noq crates.
  "vendor/iroh/Cargo.toml",
  "vendor/iroh/src",
  "vendor/iroh-mdns-address-lookup/Cargo.toml",
  "vendor/iroh-mdns-address-lookup/src",
  "vendor/n0-mainline/Cargo.toml",
  "vendor/n0-mainline/src",
  "vendor/netwatch/Cargo.toml",
  "vendor/netwatch/build.rs",
  "vendor/netwatch/src",
  "vendor/noq-udp/Cargo.toml",
  "vendor/noq-udp/build.rs",
  "vendor/noq-udp/src",
  "vendor/swarm-discovery/Cargo.toml",
  "vendor/swarm-discovery/src",
];
const PION_EXCLUDED = /(_test\.(pion|c)|\/(AGENTS|CLAUDE|README)\.md)$/;

export type Record = { generation: number; files: { [path: string]: string } };

/// `GENERATION` as front.rs declares it.
export function generationOf(frontRs: string): number {
  const m = /^pub const GENERATION: u64 = (\d+);$/m.exec(frontRs);
  if (!m) throw new Error(`${FRONT_RS}: no \`pub const GENERATION: u64 = <n>;\` line`);
  return Number(m[1]);
}

/// The `[[package]]` blocks of a Cargo.lock or pion.lock whose name `keep` takes, each as written (CR dropped), sorted
/// by name and version so the lock's own order never counts.
export function lockBlocks(lock: string, keep: (name: string) => boolean): string {
  const blocks = lock.replace(/\r/g, "").split(/\n(?=\[\[package\]\]\n)/).filter((b) => b.startsWith("[[package]]"));
  const kept = blocks
    .map((b) => ({ b: b.trimEnd(), key: (/^name = "([^"]*)"/m.exec(b)?.[1] ?? "") + "\0" + (/^version = "([^"]*)"/m.exec(b)?.[1] ?? "") }))
    .filter(({ key }) => keep(key.split("\0")[0]!));
  kept.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return kept.map(({ b }) => b + "\n").join("\n");
}

/// The names a `pion.toml` section declares (`name = …` lines up to the next section).
export function tomlSection(toml: string, section: string): Map<string, string> {
  const out = new Map<string, string>();
  let inside = false;
  for (const raw of toml.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) { inside = line === `[${section}]`; continue; }
    if (!inside) continue;
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (m) out.set(m[1]!, m[2]!);
  }
  return out;
}

/// The front's Pion packages: workspace-relative directories of `front` and what it depends on, transitively, and the
/// names of the external (git) packages among its dependencies.
export function pionClosure(read: (path: string) => string): { dirs: string[]; external: string[] } {
  const workspace = tomlSection(read(`${PION_WORKSPACE}/pion.toml`), "workspace.dependencies");
  const pathOf = (name: string): string | undefined => {
    const spec = workspace.get(name);
    const m = spec ? /path\s*=\s*"([^"]+)"/.exec(spec) : null;
    return m ? posix.normalize(posix.join(PION_WORKSPACE, m[1]!)) : undefined;
  };
  const dirs = new Set<string>();
  const external = new Set<string>();
  const queue = [PION_ROOT_PACKAGE];
  while (queue.length > 0) {
    const name = queue.shift()!;
    const dir = pathOf(name);
    if (!dir) {
      if (!workspace.has(name)) throw new Error(`${PION_WORKSPACE}/pion.toml: no workspace dependency \`${name}\``);
      external.add(name);
      continue;
    }
    if (dirs.has(dir)) continue;
    dirs.add(dir);
    for (const dep of tomlSection(read(`${dir}/pion.toml`), "dependencies").keys()) queue.push(dep);
  }
  return { dirs: [...dirs].sort(), external: [...external].sort() };
}

const git = (root: string, args: string[], input?: string): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", input, maxBuffer: 64 << 20 });

const sha256 = (text: string): string => "sha256:" + createHash("sha256").update(text).digest("hex");

/// The front's source closure in the working tree of `root`: each file's git blob id, and one digest for each lock's
/// pinned packages.
export function closure(root: string): { [path: string]: string } {
  const read = (p: string): string => readFileSync(join(root, p), "utf8");
  const pion = pionClosure(read);
  const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pion.dirs, `${PION_WORKSPACE}/TOOLCHAIN`, ...SHELL_PATHS])
    .split("\0")
    .filter((p) => p !== "" && !PION_EXCLUDED.test(p) && existsSync(join(root, p)));
  const paths = [...new Set(listed)].sort();
  const files: { [path: string]: string } = {};
  if (paths.length > 0) {
    const ids = git(root, ["hash-object", "--stdin-paths"], paths.join("\n") + "\n").trim().split("\n");
    paths.forEach((p, i) => { files[p] = ids[i]!; });
  }
  const external = new Set(pion.external);
  files[`${PION_LOCK}#${pion.external.join(",")}`] = sha256(lockBlocks(read(PION_LOCK), (n) => external.has(n)));
  files[`${CARGO_LOCK}#iroh,noq`] = sha256(lockBlocks(read(CARGO_LOCK), (n) => CARGO_LOCKED.test(n)));
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export type Changes = { added: string[]; removed: string[]; changed: string[] };

export function changes(recorded: { [path: string]: string }, now: { [path: string]: string }): Changes {
  const added = Object.keys(now).filter((p) => !(p in recorded));
  const removed = Object.keys(recorded).filter((p) => !(p in now));
  const changed = Object.keys(now).filter((p) => p in recorded && recorded[p] !== now[p]);
  return { added, removed, changed };
}

const none = (c: Changes): boolean => c.added.length + c.removed.length + c.changed.length === 0;

function listChanges(c: Changes): string {
  const most = 20;
  const lines = [...c.changed.map((p) => `  changed  ${p}`), ...c.added.map((p) => `  added    ${p}`), ...c.removed.map((p) => `  removed  ${p}`)];
  return lines.slice(0, most).join("\n") + (lines.length > most ? `\n  … and ${lines.length - most} more` : "");
}

/// What the check says of the record against the closure and front.rs's GENERATION: nothing when they agree.
export function judge(record: Record, now: { [path: string]: string }, generation: number): string | undefined {
  const c = changes(record.files, now);
  if (generation < record.generation) {
    return `${FRONT_RS} GENERATION is ${generation}, below ${record.generation} recorded in ${BASELINE}: a generation never goes back (a front of the higher one would never be replaced by this one's launcher).`;
  }
  if (generation > record.generation) {
    return `${FRONT_RS} GENERATION was raised to ${generation} (${BASELINE} says ${record.generation}). Record it with the closure it was raised for:\n  node scripts/front-generation.ts --update`;
  }
  if (none(c)) return undefined;
  return [
    `The mesh front's source closure changed, but ${FRONT_RS} GENERATION is still ${generation}:`,
    listChanges(c),
    `A front is kept across updates, so a running one never takes this change up unless GENERATION is raised. Either:`,
    `  - raise it to ${generation + 1} in ${FRONT_RS} (adding to its comment what ${generation + 1} brings), then run`,
    `      node scripts/front-generation.ts --update`,
    `  - or, if the change alters nothing a running front does (comments, code only builders or tests reach), run`,
    `      node scripts/front-generation.ts --update --same-generation`,
    `    and say why in the commit message: raising it drops every device's connection once.`,
  ].join("\n");
}

export function render(record: Record): string {
  return JSON.stringify(record, null, 2) + "\n";
}

function main(argv: string[]): number {
  let root = resolve(import.meta.dirname, "..");
  let update = false;
  let same = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") continue;
    else if (a === "--update") update = true;
    else if (a === "--same-generation") same = true;
    else if (a === "--root" && i + 1 < argv.length) root = resolve(argv[++i]!);
    else { console.error("usage: node scripts/front-generation.ts [--check | --update [--same-generation]] [--root <dir>]"); return 2; }
  }
  if (same && !update) { console.error("--same-generation goes with --update"); return 2; }
  const generation = generationOf(readFileSync(join(root, FRONT_RS), "utf8"));
  const now = closure(root);
  const path = join(root, BASELINE);
  const record: Record | undefined = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  if (update) {
    if (record) {
      if (generation < record.generation) { console.error(judge(record, now, generation)); return 1; }
      const c = changes(record.files, now);
      if (generation === record.generation && !none(c) && !same) { console.error(judge(record, now, generation)); return 1; }
      if (generation > record.generation && same) { console.error(`--same-generation: GENERATION was raised to ${generation}; leave the flag out.`); return 2; }
    }
    const next: Record = { generation, files: now };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, render(next));
    console.log(`${BASELINE}: generation ${generation}, ${Object.keys(now).length} entries`);
    return 0;
  }
  if (!record) { console.error(`${BASELINE} is missing: node scripts/front-generation.ts --update`); return 1; }
  const said = judge(record, now, generation);
  if (said) { console.error(said); return 1; }
  if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== render(record)) { console.error(`${BASELINE} is not as --update writes it: node scripts/front-generation.ts --update`); return 1; }
  console.log(`front generation ${generation}: ${Object.keys(now).length} closure entries as recorded`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
