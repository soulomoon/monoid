// A Pion part's key (scripts/native.ts `inputs`) must change whenever what its binary is built from changes: main
// publishes each part by key and every release takes the prebuilt one whose key matches, so a package left out of the
// key ships the binary built before a change to it. The station's key once lacked pion/sched's sched_plugin and
// pion/base's wire, both linked into stillfail-station-pion.
//
// What a binary is built from is read here from the manifests alone, never from native.ts's own lists: from the package
// its build script builds, every `[dependencies]` entry with a `path` (directly or through `workspace = true`),
// transitively. A package reached only through `[dev-dependencies]` is built into tests alone and stays out of the key,
// so a change to a test helper never builds a release's binaries again.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tomlSection } from "../scripts/front-generation.ts";
import { inputsOf, partNames, pathspec } from "../scripts/native.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(join(root, p), "utf8");

// Each Pion part: the build script native.ts runs for it and the package that script builds.
const PRODUCTS: { part: string; script: string; pkg: string }[] = [
  { part: "pion-reader", script: "pion/station/scripts/build.sh", pkg: "pion/station/packages/smoke" },
  { part: "station-pion", script: "pion/station-host/scripts/build.sh", pkg: "pion/station-host/host_main" },
  { part: "pion-harness", script: "pion/station-test-harness/build.sh", pkg: "pion/station-test-harness/packages/station_core_harness" },
  { part: "cli", script: "pion/cli/scripts/build.sh", pkg: "pion/cli/packages/stillfail_cli" },
];

// The workspace whose `[workspace.dependencies]` a package's `workspace = true` entries name: the nearest directory
// above it whose pion.toml has a `[workspace…]` table.
function workspaceOf(dir: string): string {
  for (let d = posix.dirname(dir); d !== "." && d !== "/"; d = posix.dirname(d)) {
    const toml = `${d}/pion.toml`;
    if (existsSync(join(root, toml)) && /^\[workspace(\.|\])/m.test(read(toml))) return d;
  }
  throw new Error(`${dir}: no workspace above it`);
}

type Closure = { built: string[]; manifests: string[]; testOnly: string[] };

function closure(pkg: string): Closure {
  const built = new Set<string>(), manifests = new Set<string>(), dev: [string, string, string][] = [];
  // A dependency's directory, or null for a git one (pinned by the workspace's pion.lock).
  const dirOf = (dir: string, name: string, spec: string): string | null => {
    const path = /path\s*=\s*"([^"]+)"/.exec(spec);
    if (path) return posix.normalize(posix.join(dir, path[1]!));
    if (!/workspace\s*=\s*true/.test(spec)) return null;
    const ws = workspaceOf(dir);
    manifests.add(`${ws}/pion.toml`);
    const entry = tomlSection(read(`${ws}/pion.toml`), "workspace.dependencies").get(name);
    assert.ok(entry, `${ws}/pion.toml: no workspace dependency \`${name}\` (${dir})`);
    const wpath = /path\s*=\s*"([^"]+)"/.exec(entry);
    return wpath ? posix.normalize(posix.join(ws, wpath[1]!)) : null;
  };
  const queue = [pkg];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (built.has(dir)) continue;
    built.add(dir);
    const toml = read(`${dir}/pion.toml`);
    for (const [name, spec] of tomlSection(toml, "dependencies")) {
      const next = dirOf(dir, name, spec);
      if (next) queue.push(next);
    }
    for (const [name, spec] of tomlSection(toml, "dev-dependencies")) dev.push([dir, name, spec]);
  }
  const testOnly = new Set<string>();
  for (const [dir, name, spec] of dev) {
    const next = dirOf(dir, name, spec);
    if (next && !built.has(next)) testOnly.add(next);
  }
  return { built: [...built].sort(), manifests: [...manifests].sort(), testOnly: [...testOnly].sort() };
}

// What a package's build reads: its pion.toml and its sources (src/, native/), tests and docs left out.
function buildFiles(dir: string): string[] {
  return execFileSync("git", ["ls-files", "--", `${dir}/pion.toml`, `${dir}/src`, `${dir}/native`], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f !== "" && !/(_test\.(pion|c)|\/(AGENTS|CLAUDE|README)\.md)$/.test(f));
}

for (const { part, script, pkg } of PRODUCTS) {
  test(`${part}: every package its binary builds from, and every workspace manifest resolved on the way, is in its key`, () => {
    assert.match(read(script), new RegExp(`\\b${posix.basename(pkg)}\\b`), `${script} builds ${pkg}`);
    const inKey = pathspec(inputsOf(part));
    assert.ok(inKey, `${part}'s inputs are pathspecs this test reads`);
    const c = closure(pkg);
    const missing = [...c.built.flatMap(buildFiles), ...c.manifests].filter((f) => !inKey(f));
    assert.deepEqual(missing, [], `add these to ${part}'s inputs in scripts/native.ts`);
  });

  test(`${part}: no package only its tests use is in its key`, () => {
    const inKey = pathspec(inputsOf(part))!;
    const c = closure(pkg);
    const keyed = c.testOnly.flatMap(buildFiles).filter((f) => inKey(f));
    assert.deepEqual(keyed, [], `${part}: these are built into tests alone; take them out of its inputs`);
  });
}

// The files a build script hands the C compiler or linker itself, not through a package's pion.toml: each
// `"$<DIR>/….c|.h|.o|.a|.rs"` whose directory variable names a place in the repository (`VAR="$ROOT/<path>"`, the
// script's own directory or its parent through `dirname "$0"`), then every `#include "…"` they reach. The toolchain's
// runtime ($PION_RT_DIR: the pinned TOOLCHAIN) and what the build made or fetched ($work, the shell's library: another
// part, its key in the recipe) are no files of the repository.
function scriptFiles(script: string): string[] {
  const text = read(script);
  const dirs = new Map<string, string>();
  for (const m of text.matchAll(/^([A-Z_]+_DIR)="\$ROOT\/([^"]+)"$/gm)) dirs.set(m[1]!, m[2]!);
  for (const m of text.matchAll(/^([A-Z_]+_DIR)="\$\(cd "\$\(dirname "\$0"\)(\/\.\.)?" && pwd\)"$/gm)) {
    dirs.set(m[1]!, m[2] ? posix.dirname(posix.dirname(script)) : posix.dirname(script));
  }
  for (const m of text.matchAll(/^([A-Z_]+_DIR)="\$\(cd "\$([A-Z_]+_DIR)\/\.\." && pwd\)"$/gm)) {
    const base = dirs.get(m[2]!);
    if (base) dirs.set(m[1]!, posix.dirname(base));
  }
  const found = new Set<string>();
  for (const m of text.matchAll(/"\$([A-Za-z_]+)\/([^"$]+\.(?:c|h|o|a|rs))"/g)) {
    if (m[1] === "PION_RT_DIR" || m[1] === "work" || m[1] === "shell_dir") continue;
    const dir = dirs.get(m[1]!);
    assert.ok(dir, `${script}: $${m[1]} names no directory this test knows; teach scriptFiles it`);
    found.add(posix.join(dir, m[2]!));
  }
  const queue = [...found];
  while (queue.length > 0) {
    const f = queue.shift()!;
    assert.ok(existsSync(join(root, f)), `${script}: ${f} is not in the repository`);
    if (!/\.[ch]$/.test(f)) continue;
    for (const m of read(f).matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)) {
      const next = posix.normalize(posix.join(posix.dirname(f), m[1]!));
      if (existsSync(join(root, next)) && !found.has(next)) {
        found.add(next);
        queue.push(next);
      }
    }
  }
  return [...found].sort();
}

for (const { part, script } of PRODUCTS) {
  test(`${part}: every file its build script compiles or links itself, and what those include, is in its key`, () => {
    const inKey = pathspec(inputsOf(part))!;
    assert.deepEqual(scriptFiles(script).filter((f) => !inKey(f)), [], `add these to ${part}'s inputs in scripts/native.ts`);
  });
}

test("the scripts' own C files are seen: the harness links the replica carry's", () => {
  const harness = scriptFiles("pion/station-test-harness/build.sh");
  for (const f of [
    "pion/station/packages/builders_replica/native/carry_fs.c",
    "pion/station/packages/builders_replica/native/carry_fs.h",
    "pion/station/packages/host_shim/native/job_memory_fence.h",
  ]) assert.ok(harness.includes(f), f);
});

test("the walk sees what the station's key once lacked, and what only tests use", () => {
  for (const pkg of ["pion/station/packages/smoke", "pion/station-host/host_main"]) {
    assert.ok(closure(pkg).built.includes("pion/rules/packages/usage_summary"), `${pkg} builds the shared usage rollup`);
  }
  const station = closure("pion/station-host/host_main");
  for (const d of ["pion/sched/packages/sched_plugin", "pion/base/packages/wire"]) assert.ok(station.built.includes(d), `${d} is built into the station`);
  assert.ok(station.testOnly.includes("pion/base/packages/prop"), "prop is a test dependency alone");
  assert.ok(!station.built.includes("pion/base/packages/prop"), "prop is never built into the station");
});

test("a change to one of what the station's key took in deploys it and runs its platform checks", () => {
  const station = closure("pion/station-host/host_main");
  const files = [
    ...station.manifests,
    "pion/sched/packages/sched_plugin/src/runtime.pion",
    "pion/base/packages/wire/src/wire.pion",
  ];
  for (const m of ["pion/base/pion.toml", "pion/plugin_registry/pion.toml", "pion/sched/pion.toml", "pion/station/pion.toml"]) {
    assert.ok(station.manifests.includes(m), `${m} is a manifest the station's build resolves through`);
  }
  for (const f of files) {
    const r = spawnSync("bash", ["scripts/plan.sh"], { cwd: root, encoding: "utf8", input: `${f}\n`, env: { ...process.env, GITHUB_REF: "refs/heads/x", GITHUB_EVENT_NAME: "push" } });
    assert.equal(r.status, 0, r.stderr);
    for (const k of ["station", "station_host_macos", "station_host_sessions"]) assert.match(r.stdout, new RegExp(`^${k}=true$`, "m"), `${f}: ${k}`);
  }
});

test("pion-station-main.yml's planner runs the host's checks for every package and manifest the station builds from", () => {
  const station = closure("pion/station-host/host_main");
  const paths = [...station.built.map((d) => `${d}/pion.toml`), ...station.manifests];
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('planner', 'pion/station-main/scripts/ci_plan_pion_station_main.py')",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(json.dumps([p for p in json.load(sys.stdin) if not all(m.plan_paths([p])[k] for k in m.HOST_RUNTIME_KEYS)]))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", script], { cwd: root, encoding: "utf8", input: JSON.stringify(paths) });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [], "pion/station-main/scripts/ci_plan_pion_station_main.py runs no host check for these");
});

test("every part whose inputs name Pion packages is walked here", () => {
  const walked = new Set(PRODUCTS.map((p) => p.part));
  const pion = partNames().filter((p) => inputsOf(p).some((i) => /^pion\/.+\/(packages|pion\.toml$)|^pion\/(station-host|station-main|cli)(\/|$)/.test(i)));
  assert.deepEqual(pion.filter((p) => !walked.has(p)), [], "add these parts to PRODUCTS");
});
